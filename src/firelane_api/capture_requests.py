"""도착지 촬영 요청 한 회차의 저장·수령·진행·취소(09 §2.2, DECISIONS §383·§418).

GIS가 도착지 반경 안 CCTV로 회차를 만들고, 지정 3D 탭이 수령해 방향별 사진·분석 진행을 보고한다.
사진 등록·분석은 기존 /photos·/analysis-jobs가 하고 이 모듈은 회차 상태와 보고의 정합만 지킨다.
같은 데이터셋에는 미종료 회차가 하나뿐이고, 만료는 저장하지 않고 조회 시각으로 판정한다.
삭제된 시나리오의 회차는 사진 등록과 같은 시나리오 잠금·삭제 기록 확인으로 접수 단계에서
거절한다(DECISIONS §416).
회차에 도로 목록(road_segment_ids)이 있으면 3D는 그 도로를 찍는 방향만 보고한다(§418).
어느 방향이 어느 도로인지는 3D의 대응표가 정하므로 서버는 보고한 도로가 목록 안인지만 본다.
대상 CCTV에는 CCTV 대장의 지점과 이 회차의 시나리오에 등록한 가상 CCTV를 함께 받는다(이슈 #482).

IN    GIS의 회차 생성 값, 3D·GIS의 상태 변경(PUT)
OUT   데이터셋 스키마의 capture_request 행과 그 공개 자원
PARAM PENDING_TIMEOUT_SECONDS, RUNNING_TIMEOUT_SECONDS(연결 기본값, CONNECT §6)
"""
from __future__ import annotations

import base64
import binascii
import json
import re
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from psycopg import sql
from psycopg.types.json import Jsonb

from contracts.analysis_models import ACTIVE_CONFIG_IDS
from firelane_api.errors import ApiError
from firelane_api.idempotency import ScopedTransaction
from firelane_api.scenario_repository import (
    get_virtual_camera,
    is_virtual_camera_id,
    lock_for_scenario_write,
)

# 3D가 회차를 수령할 때까지와 수령 뒤 회차를 끝낼 때까지의 기한. 판정 숫자가 아니라 연결
# 기본값이며 다방향 촬영·분석을 실측한 뒤 조정한다(CONNECT §6).
PENDING_TIMEOUT_SECONDS = 120
RUNNING_TIMEOUT_SECONDS = 600
ACTIVE = ("pending", "running")
FINISHED = ("completed", "partial", "failed")
LIMIT_DEFAULT = 50
LIMIT_MAX = 100
_COLUMNS = ("id", "context_id", "executor_tab_id", "scenario_id", "destination_lon",
            "destination_lat", "radius_m", "camera_ids", "vehicle_profile_id", "config_id",
            "requested_by", "status", "version", "items", "claimed_by", "claimed_at",
            "created_at", "updated_at", "expires_at", "incident_id", "road_segment_ids")


_ROUND_ID = re.compile(r"capture-request-[0-9a-f]{32}")


def is_round_id(value: str) -> bool:
    """서버가 만든 회차 번호 모양인가. 경로·커서의 다른 값은 DB에 보내기 전에 거절한다."""
    return _ROUND_ID.fullmatch(value) is not None


def _now() -> datetime:
    # 회차 시각은 사진의 received_at과 같은 API 시계로 잰다. 사진이 이번 회차 뒤에 들어왔는지를
    # 두 시각의 비교로 확인하기 때문이다.
    return datetime.now(UTC)


def _utc(value: datetime | None) -> str | None:
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z") if value else None


def _select(tx: ScopedTransaction) -> sql.Composed:
    return sql.SQL("SELECT {} FROM {}").format(
        sql.SQL(", ").join(map(sql.Identifier, _COLUMNS)), tx.table("capture_request"))


def _effective_status(row: dict[str, Any], now: datetime) -> str:
    return "expired" if row["status"] in ACTIVE and now >= row["expires_at"] else row["status"]


def count_active_for_scenario(tx: ScopedTransaction, scenario_id: str) -> int:
    """시나리오 삭제를 막는 회차 수. 조회 응답과 같이 기한이 지난 pending·running은 세지 않는다."""
    return int(tx.execute(sql.SQL("""SELECT count(*) FROM {} WHERE scenario_id = %s
        AND status IN ('pending', 'running') AND expires_at > %s""").format(
        tx.table("capture_request")), (scenario_id, _now())).fetchone()[0])


def public(row: dict[str, Any], now: datetime) -> dict[str, Any]:
    """GET·PUT의 전체 회차 자원. 요청자·수령 주체는 내보내지 않는다."""
    return {
        "capture_request_id": row["id"], "context_id": row["context_id"],
        **({"incident_id": row["incident_id"]} if row.get("incident_id") else {}),
        "status": _effective_status(row, now), "version": row["version"],
        "status_path": f"/api/v1/capture-requests/{row['id']}",
        "executor_tab_id": row["executor_tab_id"], "scenario_id": row["scenario_id"],
        "destination": {"lon": row["destination_lon"], "lat": row["destination_lat"]},
        "radius_m": row["radius_m"], "camera_ids": row["camera_ids"],
        "road_segment_ids": row["road_segment_ids"],
        "vehicle_profile_id": row["vehicle_profile_id"], "config_id": row["config_id"],
        "created_at": _utc(row["created_at"]), "updated_at": _utc(row["updated_at"]),
        "expires_at": _utc(row["expires_at"]), "items": row["items"],
    }


def create(tx: ScopedTransaction, values: dict[str, Any]) -> dict[str, Any]:
    """새 회차. 미종료 회차가 있으면 409, 지운 시나리오면 404다. 201 응답은 09 §2.2의 최소 필드만 준다."""
    now = _now()
    # 같은 시나리오의 전체 삭제와 줄 세우고, 이미 지운 시나리오면 사진 등록과 같이 404로 거절한다.
    # 접수만 되고 사진 등록에서 404가 나는 회차가 데이터셋의 다음 회차를 막지 않게 한다(DECISIONS §416).
    lock_for_scenario_write(tx, values["scenario_id"])
    # 같은 데이터셋의 회차 만들기를 한 줄로 세운다. 아래 유일 색인이 마지막 방어선이다.
    tx.execute(sql.SQL("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))"),
               (f"firelane:capture-request:{tx.context.dataset_id}",))
    tx.execute(sql.SQL("""UPDATE {} SET status = 'expired', version = version + 1, updated_at = %s
        WHERE status IN ('pending', 'running') AND expires_at <= %s""").format(
        tx.table("capture_request")), (now, now))
    active = tx.execute(sql.SQL("SELECT id, status FROM {} WHERE status IN ('pending', 'running')").format(
        tx.table("capture_request"))).fetchone()
    if active is not None:
        raise ApiError("version_conflict", "끝나지 않은 촬영 회차가 있습니다. 끝나거나 취소된 뒤 다시 요청해 주세요.",
                       fields={"capture_request_id": active[0], "status": active[1]})
    vehicle = tx.execute(sql.SQL("SELECT 1 FROM {} WHERE id = %s").format(tx.table("vehicle_profile")),
                         (values["vehicle_profile_id"],)).fetchone()
    config = tx.execute(sql.SQL("SELECT 1 FROM {} WHERE id = %s").format(tx.table("analysis_config")),
                        (values["config_id"],)).fetchone()
    if vehicle is None or config is None or values["config_id"] not in ACTIVE_CONFIG_IDS:
        raise ApiError("invalid_input", "catalog에 등록된 차량과 분석 설정을 선택해 주세요.")
    incident_id = values.get("incident_id")
    if incident_id:
        incident = tx.execute(sql.SQL("SELECT definition FROM {} WHERE id = %s").format(
            tx.table("incident")), (incident_id,)).fetchone()
        if incident is None:
            raise ApiError("not_found", "촬영할 출동 신고를 찾을 수 없습니다.")
        definition = incident[0]
        if (definition["vehicle_profile_id"] != values["vehicle_profile_id"]
                or definition["scenario_id"] != values["scenario_id"]
                or definition["destination"] != [values["destination"]["lon"], values["destination"]["lat"]]):
            raise ApiError("invalid_input", "촬영 대상의 신고·차량·시나리오·도착지가 일치해야 합니다.")
    roads = values.get("road_segment_ids")
    if roads is not None:
        known = {found for (found,) in tx.execute(sql.SQL("SELECT id FROM {} WHERE id = ANY(%s)").format(
            tx.table("road_segment")), (roads,)).fetchall()}
        unknown = [road for road in roads if road not in known]
        if unknown:
            raise ApiError("invalid_input", "도로 대장에 없는 도로 ID가 있습니다.",
                           fields={"road_segment_ids": unknown[:10]})
    # 가상 CCTV는 같은 ID가 여러 시나리오에 있을 수 있으므로 이 회차의 시나리오에 등록한 것만 받는다.
    # 사진 등록(features/photos.py)과 같은 기준이다(이슈 #482).
    unregistered = [camera for camera in values["camera_ids"] if is_virtual_camera_id(camera)
                    and get_virtual_camera(tx, values["scenario_id"], camera) is None]
    if unregistered:
        raise ApiError("invalid_input", "이 시나리오에 등록된 가상 CCTV가 아닙니다.",
                       fields={"camera_ids": unregistered[:10]})
    request_id = f"capture-request-{uuid.uuid4().hex}"
    tx.execute(sql.SQL("""INSERT INTO {} (id, context_id, executor_tab_id, scenario_id,
        destination_lon, destination_lat, radius_m, camera_ids, road_segment_ids, vehicle_profile_id,
        config_id, requested_by, status, version, items, created_at, updated_at, expires_at, incident_id)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, 'pending', 1, '[]', %s, %s, %s, %s)""").format(
        tx.table("capture_request")),
        (request_id, values["context_id"], values["executor_tab_id"], values["scenario_id"],
         values["destination"]["lon"], values["destination"]["lat"], values["radius_m"],
         Jsonb(values["camera_ids"]), None if roads is None else Jsonb(roads),
         values["vehicle_profile_id"], values["config_id"],
         tx.context.actor_id, now, now, now + timedelta(seconds=PENDING_TIMEOUT_SECONDS), incident_id))
    return {"capture_request_id": request_id, "context_id": values["context_id"],
            "status": "pending", "version": 1, "status_path": f"/api/v1/capture-requests/{request_id}"}


def get(tx: ScopedTransaction, request_id: str) -> dict[str, Any]:
    return public(_row(tx, request_id), _now())


def round_timing(row: dict[str, Any]) -> dict[str, int | None]:
    """접수부터 3D 수령·마지막 갱신까지의 서버 기준 경과 ms. 수령 전에 끝난 회차는 claim_ms가 None이다.

    세 시각은 모두 이 서버가 회차 행에 적은 값이라 기기 간 시계 차이가 없다. GIS가 완료를 확인하고
    화면에 그리는 시간은 여기에 없다.
    """
    created = row["created_at"]

    def since(end: datetime | None) -> int | None:
        return None if end is None else max(0, round((end - created).total_seconds() * 1000))

    return {"claim_ms": since(row.get("claimed_at")), "elapsed_ms": since(row["updated_at"])}


def timing(tx: ScopedTransaction, request_id: str) -> dict[str, int | None]:
    return round_timing(_row(tx, request_id))


def _encode_cursor(row: dict[str, Any]) -> str:
    raw = json.dumps([_utc(row["created_at"]), row["id"]], separators=(",", ":"))
    return base64.urlsafe_b64encode(raw.encode()).decode().rstrip("=")


def _decode_cursor(cursor: str) -> tuple[datetime, str]:
    # 손으로 만든 커서(깊은 중첩·짝 없는 서로게이트·다른 ID 모양)도 500이 아니라 422로 답한다.
    try:
        created, request_id = json.loads(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
        if not isinstance(created, str) or not isinstance(request_id, str) or not is_round_id(request_id):
            raise ValueError
        moment = datetime.fromisoformat(created)
        if moment.tzinfo is None:
            raise ValueError
        return moment, request_id
    except (ValueError, TypeError, UnicodeError, RecursionError, binascii.Error):
        raise ApiError("invalid_input", "이전 응답의 next_cursor를 보내 주세요.",
                       fields={"query.cursor": "올바르지 않은 커서입니다."}) from None


def list_for_tab(tx: ScopedTransaction, *, executor_tab_id: str, status: str | None,
                 limit: int, cursor: str | None) -> dict[str, Any]:
    """지정 3D 탭의 회차를 오래된 것부터. 조회만 하며 작업을 확보하지 않는다."""
    now = _now()
    clauses = [sql.SQL("executor_tab_id = %s")]
    params: list[Any] = [executor_tab_id]
    if status == "expired":
        clauses.append(sql.SQL("(status = 'expired' OR (status IN ('pending', 'running') AND expires_at <= %s))"))
        params.append(now)
    elif status in ACTIVE:
        clauses.append(sql.SQL("status = %s AND expires_at > %s"))
        params += [status, now]
    elif status is not None:
        clauses.append(sql.SQL("status = %s"))
        params.append(status)
    if cursor is not None:
        clauses.append(sql.SQL("(created_at, id) > (%s, %s)"))
        params += list(_decode_cursor(cursor))
    rows = tx.execute(sql.SQL("{} WHERE {} ORDER BY created_at, id LIMIT %s").format(
        _select(tx), sql.SQL(" AND ").join(clauses)), (*params, limit + 1)).fetchall()
    found = [dict(zip(_COLUMNS, row, strict=True)) for row in rows]
    page = found[:limit]
    return {"items": [public(row, now) for row in page],
            "next_cursor": _encode_cursor(page[-1]) if len(found) > limit else None}


def _row(tx: ScopedTransaction, request_id: str, *, lock: bool = False) -> dict[str, Any]:
    row = tx.execute(sql.SQL("{} WHERE id = %s{}").format(
        _select(tx), sql.SQL(" FOR UPDATE") if lock else sql.SQL("")), (request_id,)).fetchone()
    if row is None:
        raise ApiError("not_found", "촬영 요청을 찾을 수 없습니다.")
    return dict(zip(_COLUMNS, row, strict=True))


def update(tx: ScopedTransaction, request_id: str, change: dict[str, Any]) -> dict[str, Any]:
    """3D의 수령·진행·종료 또는 요청한 GIS의 취소. 버전·상태·주체를 한 번에 검사한다."""
    now = _now()
    row = _row(tx, request_id, lock=True)
    current = _effective_status(row, now)
    target = change["status"]
    if current not in ACTIVE:
        raise ApiError("version_conflict", "이미 끝났거나 취소·만료된 촬영 회차입니다. 다시 조회해 주세요.",
                       fields={"status": current, "current_version": row["version"]})
    if change["expected_version"] != row["version"]:
        raise ApiError("version_conflict", "촬영 회차가 바뀌었습니다. 다시 조회한 뒤 보내 주세요.",
                       fields={"current_version": row["version"]})
    actor = tx.context.actor_id
    if target == "cancelled":
        if actor != row["requested_by"]:
            raise ApiError("forbidden", "촬영 요청을 만든 사람만 취소할 수 있습니다.")
        return _save(tx, row, now, status="cancelled", items=row["items"])
    if change["executor_tab_id"] != row["executor_tab_id"]:
        raise ApiError("forbidden", "이 회차를 받을 3D 탭이 아닙니다.")
    if current == "pending":
        if target != "running":
            raise ApiError("version_conflict", "먼저 running으로 회차를 수령해 주세요.",
                           fields={"status": current, "current_version": row["version"]})
        items = _checked_items(tx, row, change["items"], claiming=True, finishing=False)
        return _save(tx, row, now, status="running", items=items, claim=actor,
                     expires_at=now + timedelta(seconds=RUNNING_TIMEOUT_SECONDS))
    if actor != row["claimed_by"]:
        raise ApiError("forbidden", "이 회차를 수령한 3D만 진행을 보고할 수 있습니다.")
    items = _checked_items(tx, row, change["items"], claiming=False, finishing=target in FINISHED)
    if target in FINISHED:
        _check_outcome(target, items)
    return _save(tx, row, now, status=target, items=items)


def _save(tx: ScopedTransaction, row: dict[str, Any], now: datetime, *, status: str,
          items: list[dict[str, Any]], claim: str | None = None,
          expires_at: datetime | None = None) -> dict[str, Any]:
    stored = tx.execute(sql.SQL("""UPDATE {} SET status = %s, version = version + 1, items = %s,
        claimed_by = COALESCE(%s, claimed_by), claimed_at = COALESCE(%s, claimed_at),
        updated_at = %s, expires_at = COALESCE(%s, expires_at) WHERE id = %s
        RETURNING {}""").format(tx.table("capture_request"), sql.SQL(", ").join(map(sql.Identifier, _COLUMNS))),
        (status, Jsonb(items), claim, now if claim else None, now, expires_at, row["id"])).fetchone()
    return public(dict(zip(_COLUMNS, stored, strict=True)), now)


def _check_outcome(status: str, items: list[dict[str, Any]]) -> None:
    """모든 방향이 성공·재사용이면 completed, 일부면 partial, 하나도 없으면 failed다."""
    good = sum(item["analysis_status"] in ("succeeded", "reused") for item in items)
    expected = "completed" if good == len(items) else "partial" if good else "failed"
    if status != expected:
        raise ApiError("invalid_input", f"보고한 결과로는 {expected} 회차입니다.",
                       fields={"status": f"방향 {len(items)}개 중 성공·재사용 {good}개"})


def _checked_items(tx: ScopedTransaction, row: dict[str, Any], items: list[dict[str, Any]], *,
                   claiming: bool, finishing: bool) -> list[dict[str, Any]]:
    """보고한 대상 목록을 회차의 CCTV·고정 대상·기존 사진/분석 기록과 대조한다."""
    cameras = set(row["camera_ids"])
    keys = [(item["camera_id"], item["direction_id"]) for item in items]
    if len(set(keys)) != len(keys) or len({item["client_run_id"] for item in items}) != len(items):
        raise ApiError("invalid_input", "같은 방향이나 같은 client_run_id를 두 번 보낼 수 없습니다.")
    if {camera for camera, _ in keys} != cameras:
        raise ApiError("invalid_input", "요청한 CCTV마다 방향 항목을 하나 이상, 요청 밖 CCTV 없이 보내 주세요.",
                       fields={"items": "camera_ids와 같은 CCTV만 보고합니다."})
    for camera in cameras:
        if (camera, None) in keys and sum(key[0] == camera for key in keys) != 1:
            raise ApiError("invalid_input", "방향을 정하지 못한 CCTV는 실패 항목 하나로만 보고합니다.")
    if row["road_segment_ids"] is not None:
        # 요청 도로를 찍는 방향이 없는 CCTV는 방향·도로 null의 실패 항목 하나로 보고한다(위 규칙).
        roads = set(row["road_segment_ids"])
        outside = sorted({item["road_segment_id"] for item in items
                          if item["road_segment_id"] is not None and item["road_segment_id"] not in roads})
        if outside:
            raise ApiError("invalid_input", "이번 회차에 요청한 도로를 찍는 방향만 보고해 주세요.",
                           fields={"items": f"road_segment_ids 밖 도로: {', '.join(outside[:10])}"})
    # 사진 한 장·결과 하나로 두 방향을 채워 completed를 만들지 못하게 한다.
    for name in ("photo_id", "analysis_photo_id", "analysis_result_id"):
        reported = [item[name] for item in items if item[name] is not None]
        if len(reported) != len(set(reported)):
            raise ApiError("invalid_input", "방향마다 다른 사진·분석 결과를 보고해 주세요.",
                           fields={"items": f"{name} 중복"})
    if claiming:
        if any(item["analysis_status"] not in ("pending", "failed") or item["photo_id"] is not None
               or item["job_id"] is not None for item in items):
            raise ApiError("invalid_input", "수령 때는 촬영 전 대상(pending)이나 실패 사유만 보냅니다.")
    else:
        fixed = {(item["camera_id"], item["direction_id"]): item for item in row["items"]}
        if set(fixed) != set(keys):
            raise ApiError("invalid_input", "수령 때 고정한 방향 목록을 그대로 보고해 주세요.")
        for item in items:
            before = fixed[(item["camera_id"], item["direction_id"])]
            if (item["client_run_id"], item["road_segment_id"]) != (before["client_run_id"], before["road_segment_id"]):
                raise ApiError("invalid_input", "수령 때 정한 방향의 도로·client_run_id는 바꿀 수 없습니다.")
            if before["photo_id"] is not None and item["photo_id"] != before["photo_id"]:
                raise ApiError("invalid_input", "이미 보고한 사진 번호는 바꿀 수 없습니다.")
    if finishing and any(item["analysis_status"] == "pending" for item in items):
        raise ApiError("invalid_input", "분석이 남은 방향이 있으면 running으로 보고해 주세요.")
    for item in items:
        _check_references(tx, row, item)
    return [{**item, "captured_at": _utc(item["captured_at"])} for item in items]


def _check_references(tx: ScopedTransaction, row: dict[str, Any], item: dict[str, Any]) -> None:
    """사진·작업·결과 번호가 같은 데이터셋에 있고 이 대상·차량·설정과 맞는지 확인한다."""
    if item["photo_id"] is not None:
        photo = tx.execute(sql.SQL("""SELECT camera_id, road_segment_id, source_kind, received_at
            FROM {} WHERE id = %s""").format(tx.table("photo")), (item["photo_id"],)).fetchone()
        if (photo is None or photo[:3] != (item["camera_id"], item["road_segment_id"], "simulation")
                or photo[3] < row["created_at"]):
            raise ApiError("invalid_input", "이번 회차 뒤 이 CCTV·도로로 등록한 3D 사진이 아닙니다.",
                           fields={"photo_id": item["photo_id"]})
        # 가상 CCTV ID는 시나리오마다 다시 쓰이므로 다른 시나리오의 같은 ID 사진을 받지 않는다.
        if is_virtual_camera_id(item["camera_id"]):
            scenario = tx.execute(sql.SQL("SELECT scenario_id FROM {} WHERE id = %s").format(
                tx.table("photo")), (item["photo_id"],)).fetchone()
            if scenario is None or scenario[0] != row["scenario_id"]:
                raise ApiError("invalid_input", "이 회차의 시나리오에 등록한 가상 CCTV 사진이 아닙니다.",
                               fields={"photo_id": item["photo_id"]})
    if item["job_id"] is not None:
        job = tx.execute(sql.SQL("SELECT photo_id, client_run_id, vehicle_profile_id FROM {} WHERE id = %s").format(
            tx.table("analysis_job")), (item["job_id"],)).fetchone()
        if job is None or (job[0], job[2]) != (
                item["analysis_photo_id"] or item["photo_id"], row["vehicle_profile_id"]):
            raise ApiError("invalid_input", "이 사진·차량의 분석 작업이 아닙니다.", fields={"job_id": item["job_id"]})
        # 재사용은 과거 실행을 참조하지만 새 분석은 수령 때 고정한 실행과 같아야 한다.
        if item["analysis_status"] == "succeeded" and job[1] != item["client_run_id"]:
            raise ApiError("invalid_input", "이 촬영 대상의 실행 ID로 요청한 분석 작업이 아닙니다.",
                           fields={"job_id": item["job_id"]})
    if item["analysis_result_id"] is not None:
        result = tx.execute(sql.SQL("""SELECT r.analysis_job_id, r.photo_id, r.vehicle_profile_id, r.config_id,
            r.status, p.camera_id, p.road_segment_id, j.road_segment_id
            FROM {} r JOIN {} p ON p.id = r.photo_id JOIN {} j ON j.id = r.analysis_job_id
            WHERE r.id = %s""").format(tx.table("analysis_result"), tx.table("photo"), tx.table("analysis_job")),
            (item["analysis_result_id"],)).fetchone()
        expected = (item["job_id"], item["analysis_photo_id"], row["vehicle_profile_id"], row["config_id"],
                    "succeeded", item["camera_id"], item["road_segment_id"], item["road_segment_id"])
        if result is None or tuple(result) != expected:
            raise ApiError("invalid_input", "이 대상·차량·분석 설정의 성공 결과가 아닙니다.",
                           fields={"analysis_result_id": item["analysis_result_id"]})
