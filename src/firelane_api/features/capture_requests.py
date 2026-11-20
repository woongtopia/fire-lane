"""도착지 촬영 요청 API (09 §2.2, DECISIONS §383·§418).

GIS가 도착지 반경 안 CCTV로 회차를 만들고, 지정 3D 탭이 목록에서 회차를 찾아 PUT으로 수령·진행·
종료를 보고한다. 사진·분석은 기존 /photos·/analysis-jobs가 만든다. simulation 데이터셋만 쓴다.
GIS가 안전 경로의 도로를 road_segment_ids로 보내면 3D는 그 도로를 찍는 방향만 촬영한다(§418).
"""
from __future__ import annotations

from typing import Annotated, Literal, Self

from fastapi import Query
from pydantic import Field, StrictInt, StrictStr, model_validator
from starlette.requests import Request
from starlette.responses import JSONResponse

from contracts.api_v1 import OPERATE, READ
from contracts.cctv import DESTINATION_CAPTURE_RADIUS_M
from contracts.navigation import TEAM_VEHICLE_WIDTHS_M
from firelane_api import audit, capture_requests
from firelane_api.auth import resolve_context
from firelane_api.errors import ApiError
from firelane_api.features.photos import registered_camera_ids
from firelane_api.idempotency import ScopedTransaction, StoredResponse, execute_idempotent
from firelane_api.reads import read_scoped
from firelane_api.routing import api_router
from firelane_api.validation import FiniteFloat, RequestModel, UtcDateTime

# 식별자에는 제어 문자를 받지 않는다. NUL은 PostgreSQL이 거절해 500이 되기 때문이다.
Text = Annotated[StrictStr, Field(min_length=1, max_length=200, pattern=r"^[^\x00-\x1f\x7f]+$")]
# context_id·촬영 대상 client_run_id는 UUID다(09 §2.2). 다른 식별자는 불투명 문자열로 둔다(09 §1).
UuidId = Annotated[StrictStr, Field(pattern=r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-"
                                               r"[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")]
Status = Literal["pending", "running", "completed", "partial", "failed", "cancelled", "expired"]
# 브라우저가 잰 단계별 ms. 미측정은 null이며 서버 회차의 KPI 시간과 구분한다.
StageMs = Annotated[StrictInt, Field(ge=0, le=3_600_000)]
_ITEM_TIMING_FIELDS = ("capture_ms", "registration_ms", "analysis_ms")


class DestinationIn(RequestModel):
    lon: Annotated[FiniteFloat, Field(ge=-180, le=180)]
    lat: Annotated[FiniteFloat, Field(ge=-90, le=90)]


class CreateCaptureRequestIn(RequestModel):
    context_id: UuidId
    incident_id: UuidId | None = None
    executor_tab_id: Text
    scenario_id: Text
    destination: DestinationIn
    radius_m: FiniteFloat
    camera_ids: Annotated[list[Text], Field(min_length=1, max_length=100)]
    vehicle_profile_id: Text
    config_id: Text
    # 선택. 이번 회차에 찍을 도로(안전 경로의 도로). 없으면 요청 CCTV의 모든 방향을 찍는다(§418).
    road_segment_ids: Annotated[list[Text], Field(min_length=1, max_length=200)] | None = None

    @model_validator(mode="after")
    def agreed_values(self) -> Self:
        if self.radius_m != DESTINATION_CAPTURE_RADIUS_M:
            raise ApiError("invalid_input", f"촬영 대상 반경은 {DESTINATION_CAPTURE_RADIUS_M}m입니다.",
                           fields={"radius_m": "합의한 반경과 다릅니다."})
        if len(set(self.camera_ids)) != len(self.camera_ids):
            raise ApiError("invalid_input", "같은 CCTV를 두 번 보낼 수 없습니다.", fields={"camera_ids": "중복"})
        if self.road_segment_ids is not None and len(set(self.road_segment_ids)) != len(self.road_segment_ids):
            raise ApiError("invalid_input", "같은 도로를 두 번 보낼 수 없습니다.",
                           fields={"road_segment_ids": "중복"})
        # Active model policy belongs to create(), after idempotent replay lookup.
        if self.vehicle_profile_id not in TEAM_VEHICLE_WIDTHS_M:
            raise ApiError("invalid_input", "catalog에 등록된 차량과 분석 설정을 선택해 주세요.")
        return self


class CaptureItemIn(RequestModel):
    """한 촬영 대상(방향). 단계 시간만 생략 가능하며 기존 키는 모두 필요하다(09 §1·§2.2)."""

    camera_id: Text
    direction_id: Text | None
    road_segment_id: Text | None
    client_run_id: UuidId
    analysis_status: Literal["pending", "succeeded", "reused", "failed"]
    photo_id: Text | None
    captured_at: UtcDateTime | None
    scene_version: Text | None
    analysis_photo_id: Text | None
    job_id: Text | None
    analysis_result_id: Text | None
    reason_code: Text | None
    reason_message: Annotated[StrictStr, Field(max_length=500, pattern=r"^[^\x00]*$")] | None
    capture_ms: StageMs | None = None
    registration_ms: StageMs | None = None
    analysis_ms: StageMs | None = None

    @model_validator(mode="after")
    def consistent(self) -> Self:
        status = self.analysis_status
        mapped = self.direction_id is not None and self.road_segment_id is not None
        if not mapped and (status != "failed" or self.reason_code is None):
            raise ValueError("방향·도로를 정하지 못한 대상은 failed와 reason_code로 보고합니다.")
        if self.direction_id is None and self.road_segment_id is not None:
            raise ValueError("방향 없이 도로만 보고할 수 없습니다.")
        if self.photo_id is not None and (self.captured_at is None or self.scene_version is None):
            raise ValueError("사진을 보고하면 실제 촬영 시각과 scene_version도 보냅니다.")
        done = status in ("succeeded", "reused")
        if done != (self.analysis_result_id is not None) or done != (self.analysis_photo_id is not None):
            raise ValueError("성공·재사용만 analysis_photo_id와 analysis_result_id를 가집니다.")
        if done and (self.photo_id is None or self.job_id is None):
            raise ValueError("성공·재사용에는 이번 사진과 분석 작업 번호가 필요합니다.")
        if status == "succeeded" and self.analysis_photo_id != self.photo_id:
            raise ValueError("새 분석 성공은 이번 사진을 분석한 결과입니다.")
        if status == "reused" and self.analysis_photo_id == self.photo_id:
            raise ValueError("재사용은 이전에 분석한 다른 사진의 결과를 가리킵니다.")
        if status == "failed" and self.reason_code is None:
            raise ValueError("실패에는 reason_code가 필요합니다.")
        return self


class UpdateCaptureRequestIn(RequestModel):
    expected_version: Annotated[StrictInt, Field(ge=1)]
    status: Literal["running", "completed", "partial", "failed", "cancelled"]
    executor_tab_id: Text | None = None
    items: Annotated[list[CaptureItemIn], Field(max_length=500)] | None = None

    @model_validator(mode="after")
    def shape(self) -> Self:
        if self.status == "cancelled":
            if self.executor_tab_id is not None or self.items is not None:
                raise ValueError("취소에는 expected_version과 status만 보냅니다.")
        elif self.executor_tab_id is None or self.items is None:
            raise ValueError("3D 보고에는 executor_tab_id와 items가 필요합니다.")
        return self


def _update_values(body: UpdateCaptureRequestIn, *, mode: Literal["python", "json"] = "python",
                   for_idempotency: bool = False) -> dict:
    """옛 항목의 생략은 보존하고, 재전송 비교에서만 새 시간의 null과 생략을 같은 값으로 본다."""
    values = body.model_dump(mode=mode)
    for value, item in zip(values["items"] or [], body.items or [], strict=True):
        for name in _ITEM_TIMING_FIELDS:
            if name not in item.model_fields_set or (for_idempotency and value[name] is None):
                value.pop(name)
    # 기존 nullable 필드까지 제외하면 이미 저장된 요청의 지문이 달라지므로 그대로 둔다.
    return values


# GIS가 잰 경과 ms. 한 회차는 만료 시간 안에 끝나므로 한 시간을 넘는 값은 잘못 잰 것으로 본다.
DisplayMs = Annotated[StrictInt, Field(ge=0, le=3_600_000)]


class DisplayReportIn(RequestModel):
    """GIS가 한 회차의 결과와 경로를 화면에 표시했는지와 그때까지 걸린 시간(09 §7.1, DECISIONS §430).

    시간은 모두 GIS가 촬영 요청을 보낸 순간부터 같은 브라우저 시계로 잰 값이다. 서버는 범위와 앞뒤만
    확인하고 로그로 남긴다. 모든 키가 필요하며 표시하지 못한 회차는 표시 시각이 null이다.
    """

    outcome: Literal["displayed", "cancelled", "expired", "superseded", "failed"]
    gis_displayed_at: UtcDateTime | None
    elapsed_ms: DisplayMs | None
    results_ms: DisplayMs | None
    route_ms: DisplayMs | None

    @model_validator(mode="after")
    def consistent(self) -> Self:
        if self.outcome != "displayed":
            if self.gis_displayed_at is not None:
                raise ValueError("표시하지 못한 회차는 gis_displayed_at을 null로 보냅니다.")
            return self
        if self.gis_displayed_at is None or self.elapsed_ms is None or self.results_ms is None:
            raise ValueError("displayed에는 gis_displayed_at·elapsed_ms·results_ms가 필요합니다.")
        # 끝은 결과 반영과 경로 다시 그리기 중 늦은 쪽이다. 경로를 다시 그리지 않았으면 route_ms는 null이다.
        if self.elapsed_ms < max(self.results_ms, self.route_ms or 0):
            raise ValueError("elapsed_ms는 results_ms·route_ms보다 작을 수 없습니다.")
        return self


read_router = api_router(permission=READ, tags=["capture-requests"])
write_router = api_router(permission=OPERATE, tags=["capture-requests"])


# 3D의 종료 보고와 GIS의 취소. 만료는 요청 없이 시간이 지나 생기므로 여기서 기록하지 않는다.
_ENDED = (*capture_requests.FINISHED, "cancelled")


def _trace(request: Request, capture_request_id: str) -> None:
    """이 요청의 api_request 로그에 회차 번호를 붙인다. 주소의 틀만으로는 회차를 구분할 수 없다."""
    request.scope.setdefault(audit.AUDIT_SCOPE_KEY, {})["capture_request_id"] = capture_request_id


def _simulation_only(request: Request) -> None:
    if resolve_context(request).dataset_id != "simulation":
        raise ApiError("invalid_input", "촬영 요청은 simulation 데이터셋에서만 씁니다.",
                       fields={"X-Dataset-Id": "simulation이어야 합니다."})


@write_router.post("/capture-requests", status_code=201)
def create_capture_request(request: Request, body: CreateCaptureRequestIn) -> JSONResponse:
    _simulation_only(request)
    unknown = sorted(set(body.camera_ids) - registered_camera_ids(request))
    if unknown:
        raise ApiError("invalid_input", "CCTV 대장에 없는 ID가 있습니다.", fields={"camera_ids": unknown[:10]})
    values = body.model_dump(mode="python")

    def save(tx: ScopedTransaction) -> StoredResponse:
        result = capture_requests.create(tx, values)
        return StoredResponse(201, result, resource_id=result["capture_request_id"])

    # 도로 목록이나 신고 ID가 없는 요청은 그 필드를 추가하기 전과 같은 재전송 본문으로 비교한다.
    # 빠진 것과 null은 같은 뜻이다. 이 모델의 다른 필드는 null을 받지 않는다.
    result = execute_idempotent(request, payload=body.model_dump(mode="json", exclude_none=True), action=save)
    _trace(request, result.body["capture_request_id"])
    return JSONResponse(result.body, status_code=result.status_code)


@read_router.get("/capture-requests")
def list_capture_requests(
    request: Request,
    executor_tab_id: Annotated[str, Query(min_length=1, max_length=200, pattern=r"^[^\x00-\x1f\x7f]+$")],
    status: Status | None = None,
    limit: Annotated[int, Query(ge=1, le=capture_requests.LIMIT_MAX)] = capture_requests.LIMIT_DEFAULT,
    cursor: Annotated[str | None, Query(min_length=1, max_length=512)] = None,
) -> dict:
    """지정 3D 탭의 회차 목록. 다른 탭의 회차는 주지 않으며 조회로 작업을 확보하지 않는다."""
    _simulation_only(request)
    return read_scoped(request, lambda tx: capture_requests.list_for_tab(
        tx, executor_tab_id=executor_tab_id, status=status, limit=limit, cursor=cursor))


def _known_round(capture_request_id: str) -> None:
    # 서버가 만든 번호 모양이 아니면 DB·재전송 기록에 닿기 전에 없는 회차로 답한다.
    if not capture_requests.is_round_id(capture_request_id):
        raise ApiError("not_found", "촬영 요청을 찾을 수 없습니다.")


@read_router.get("/capture-requests/{capture_request_id}")
def get_capture_request(request: Request, capture_request_id: str) -> dict:
    _simulation_only(request)
    _known_round(capture_request_id)
    _trace(request, capture_request_id)
    return read_scoped(request, lambda tx: capture_requests.get(tx, capture_request_id))


@write_router.put("/capture-requests/{capture_request_id}")
def update_capture_request(request: Request, capture_request_id: str,
                           body: UpdateCaptureRequestIn) -> JSONResponse:
    _simulation_only(request)
    _known_round(capture_request_id)
    _trace(request, capture_request_id)
    change = _update_values(body)

    def save(tx: ScopedTransaction) -> StoredResponse:
        result = capture_requests.update(tx, capture_request_id, change)
        if result.get("incident_id") and result["status"] in {"completed", "partial", "failed"}:
            from firelane_api.incident_judgments import recheck_completed_round

            recheck_completed_round(tx, request, result)
        if result["status"] in _ENDED:
            # 회차 하나의 서버 기준 시간. 같은 PUT을 다시 보내면 저장된 응답만 돌려주므로 한 번만 남는다.
            # count는 방향 수다. 방향을 찾지 못한 CCTV의 실패 항목(direction_id=None)은 방향이 아니므로 세지 않는다.
            # 방향이 정해진 뒤 촬영·분석에 실패한 항목은 한 방향으로 센다.
            tx.audit_after_commit("capture_round", dataset=tx.context.dataset_id,
                                  capture_request_id=capture_request_id, outcome=result["status"],
                                  count=sum(1 for item in result["items"] if item.get("direction_id")),
                                  **capture_requests.timing(tx, capture_request_id))
            for item in result["items"]:
                # 실패해 사진이 없거나 측정하지 않은 단계는 null(로그에서는 생략)로 보존한다.
                # 재전송은 이 action을 실행하지 않으며 트랜잭션 성공 뒤에만 사건을 남긴다.
                tx.audit_after_commit("capture_photo_timing", dataset=tx.context.dataset_id,
                                      capture_request_id=capture_request_id, outcome=result["status"],
                                      camera_id=item["camera_id"], direction_id=item["direction_id"],
                                      client_run_id=item["client_run_id"], photo_id=item["photo_id"],
                                      analysis_status=item["analysis_status"], reason_code=item["reason_code"],
                                      **{name: item.get(name) for name in _ITEM_TIMING_FIELDS})
        return StoredResponse(200, result, resource_id=capture_request_id)

    result = execute_idempotent(request, payload=_update_values(body, mode="json", for_idempotency=True),
                                action=save)
    return JSONResponse(result.body, status_code=result.status_code)


@write_router.post("/capture-requests/{capture_request_id}/display")
def report_display(request: Request, capture_request_id: str, body: DisplayReportIn) -> JSONResponse:
    """GIS의 화면 표시 보고. DB에 저장하지 않고 capture_display 로그 한 줄로 남긴다(DECISIONS §430)."""
    _simulation_only(request)
    _known_round(capture_request_id)
    _trace(request, capture_request_id)
    payload = body.model_dump(mode="json")

    def save(tx: ScopedTransaction) -> StoredResponse:
        capture_requests.get(tx, capture_request_id)  # 없는 회차는 404로 답하고 남기지 않는다
        # 같은 키의 재전송은 저장된 응답만 돌려주므로 한 번만 남는다. display_ms는 GIS 시계의 값이라
        # 서버 시계로 잰 capture_round의 elapsed_ms와 키를 나눈다.
        tx.audit_after_commit("capture_display", dataset=tx.context.dataset_id,
                              capture_request_id=capture_request_id, outcome=body.outcome,
                              gis_displayed_at=payload["gis_displayed_at"],
                              display_ms=body.elapsed_ms, results_ms=body.results_ms, route_ms=body.route_ms)
        return StoredResponse(200, {"capture_request_id": capture_request_id, "outcome": body.outcome,
                                    "recorded": True}, resource_id=capture_request_id)

    result = execute_idempotent(request, payload=payload, action=save)
    return JSONResponse(result.body, status_code=result.status_code)
