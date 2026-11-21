"""출동 신고 링크와 그 신고에만 유효한 관제 판단. 판단 쓰기는 reviewer, 조회는 viewer다."""
from __future__ import annotations

from typing import Annotated, Literal, Self
from uuid import UUID

from pydantic import Field, StrictInt, StringConstraints, model_validator
from starlette.requests import Request
from starlette.responses import JSONResponse

from contracts.api_v1 import OPERATE, READ, REVIEW
from firelane_api import incident_judgments as service
from firelane_api.idempotency import StoredResponse, execute_idempotent
from firelane_api.reads import read_scoped
from firelane_api.routing import api_router
from firelane_api.validation import FiniteFloat, RequestModel, UtcDateTime

Label = Annotated[str, StringConstraints(strict=True, strip_whitespace=True, min_length=1, max_length=200,
                                       pattern=r"^[^\x00-\x1f\x7f]+$")]
Reason = Annotated[str, StringConstraints(strict=True, strip_whitespace=True, min_length=1, max_length=1000,
                                        pattern=r"^[^\x00]+$")]
Coordinate = tuple[Annotated[FiniteFloat, Field(ge=-180, le=180)], Annotated[FiniteFloat, Field(ge=-90, le=90)]]
Version = Annotated[StrictInt, Field(ge=0)]
PositiveVersion = Annotated[StrictInt, Field(ge=1)]


class Incident(RequestModel):
    origin: Coordinate
    destination: Coordinate
    origin_name: Label | None = None
    destination_name: Label | None = None
    origin_road: Coordinate | None = None
    destination_road: Coordinate | None = None
    origin_complex_id: Label | None = None
    origin_apartment_id: Label | None = None
    destination_complex_id: Label | None = None
    destination_apartment_id: Label | None = None
    scenario_id: Label | None
    vehicle_profile_id: Label

    @model_validator(mode="after")
    def complete_apartment(self) -> Self:
        if ((self.origin_complex_id is None) != (self.origin_apartment_id is None)
                or (self.destination_complex_id is None) != (self.destination_apartment_id is None)):
            raise ValueError("선택한 아파트 단지와 동을 함께 지정하세요.")
        return self


class Judgment(RequestModel):
    road_segment_id: Label
    vehicle_profile_id: Label
    photo_id: Label
    photo_version: PositiveVersion
    expected_status_version: Version
    based_on_analysis_result_id: Label | None
    expected_judgment_id: Label | None
    expected_version: Version
    decision: Literal["passable", "impassable"]
    reason: Reason
    observation_scope: Reason
    observed_at: UtcDateTime | None
    capture_request_id: Label | None
    direction_id: Label | None

    @model_validator(mode="after")
    def paired(self) -> Self:
        if ((self.capture_request_id is not None and self.direction_id is None)
                or (self.expected_judgment_id is None) != (self.expected_version == 0)):
            raise ValueError("촬영 회차와 방향, 이전 판단 ID와 버전을 함께 확인하세요.")
        return self


class Revocation(RequestModel):
    expected_version: PositiveVersion
    reason: Reason


class Recheck(RequestModel):
    expected_version: PositiveVersion
    candidate_request_id: Label
    current_request_id: Label


read_router = api_router(permission=READ, tags=["incidents"])
operate_router = api_router(permission=OPERATE, tags=["incidents"])
review_router = api_router(permission=REVIEW, tags=["incidents"])


def _write(request, body, action, status=200):
    values = body.model_dump(mode="json")
    result = execute_idempotent(request, payload=values, action=lambda tx: StoredResponse(status, action(tx, values)))
    return JSONResponse(result.body, status_code=result.status_code)


@operate_router.put("/incidents/{incident_id}")
def put_incident(request: Request, incident_id: UUID, body: Incident):
    return _write(request, body, lambda tx, values: service.create(tx, str(incident_id), values))


@read_router.get("/incidents/{incident_id}")
def get_incident(request: Request, incident_id: UUID):
    return read_scoped(request, lambda tx: service.get(tx, str(incident_id)))


@review_router.post("/incidents/{incident_id}/judgments", status_code=201)
def register(request: Request, incident_id: UUID, body: Judgment):
    return _write(request, body, lambda tx, values: service.register(tx, request, str(incident_id), values), 201)


@review_router.post("/incidents/{incident_id}/judgments/{judgment_id}/revocation")
def revoke(request: Request, incident_id: UUID, judgment_id: UUID, body: Revocation):
    return _write(request, body, lambda tx, values: service.revoke(tx, str(incident_id), str(judgment_id), values))


@review_router.post("/incidents/{incident_id}/judgments/{judgment_id}/recheck")
def recheck(request: Request, incident_id: UUID, judgment_id: UUID, body: Recheck):
    return _write(request, body, lambda tx, values: service.recheck(tx, request, str(incident_id), str(judgment_id), values))
