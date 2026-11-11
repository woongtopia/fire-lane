"""신고별 관제 기록. 도로·차량마다 버전이 증가하며 등록·철회·재검토를 추가 전용으로 기록한다.

전역 도로 상태의 AI 색·폭·판단은 건드리지 않는다. 복원·다른 PC의 경로는 같은 신고의
최신 active만 적용한다. 신고별 트랜잭션 잠금과 기대 판단 ID/버전으로 늦은 변경을 막는다.
"""
from __future__ import annotations

from datetime import UTC, datetime
from functools import partial
from uuid import uuid4

from psycopg import sql
from psycopg.types.json import Jsonb

from firelane_api import incident_frames
from firelane_api.errors import ApiError
from firelane_api.idempotency import ScopedTransaction
from firelane_api.incident_frame_evidence import (
    _comparison,
    _reported_photo,
    confirm_persistent_change,
    verified_capture_result,
)
from firelane_api.photo_repository import get_photo, get_photo_revision, published_photo_analysis
from firelane_api.scenario_repository import lock_for_scenario_write

# 이전 신고 기록에 없는 재검토 근거는 명시적으로 null로 돌려준다.
_EMPTY_REVIEW = dict.fromkeys(("review_photo_id", "review_photo_version", "review_request_id",
                               "review_analysis_result_id", "review_ai_color", "review_free_width_m"))


def _conflict():
    return ApiError("version_conflict", "신고·판단 또는 도로 근거가 바뀌었습니다. 다시 확인하세요.")


def _lock(tx, incident_id):
    tx.execute(sql.SQL("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))"),
               (f"incident/{tx.context.dataset_id}/{incident_id}",))


def _definition(tx, incident_id):
    row = tx.execute(sql.SQL("SELECT definition FROM {} WHERE id=%s").format(tx.table("incident")),
                     (incident_id,)).fetchone()
    if row is None:
        raise ApiError("not_found", "이 데이터셋에서 출동 신고를 찾을 수 없습니다.")
    return {**row[0], "incident_id": incident_id, "dataset": tx.context.dataset_id}


def _current_rows(tx, incident_id):
    return [row[0] for row in tx.execute(sql.SQL("""SELECT DISTINCT ON (road_segment_id, vehicle_profile_id)
        document FROM {} WHERE incident_id=%s ORDER BY road_segment_id, vehicle_profile_id, version DESC""").format(
        tx.table("incident_judgment")), (incident_id,)).fetchall()]


def get(tx: ScopedTransaction, incident_id: str) -> dict:
    definition = _definition(tx, incident_id)
    # 회차와 판단을 같은 SQL 문으로 읽어 완료 회차는 그 회차가 바꾼 판단과 함께 보이게 한다.
    row = tx.execute(sql.SQL("""SELECT COALESCE((SELECT jsonb_agg(document ORDER BY road_segment_id, vehicle_profile_id)
        FROM (SELECT DISTINCT ON (road_segment_id, vehicle_profile_id) road_segment_id, vehicle_profile_id, document
        FROM {} WHERE incident_id=%s ORDER BY road_segment_id, vehicle_profile_id, version DESC) AS current_rows), '[]'::jsonb),
        (SELECT jsonb_build_object('capture_request_id',id,'context_id',context_id,'version',version)
        FROM {} WHERE incident_id=%s ORDER BY created_at DESC,id DESC LIMIT 1),
        (SELECT COALESCE(jsonb_agg(jsonb_build_array(camera_id,direction_id,road_segment_id,
            ai_color,confirmed_color,photo_id,photo_version,result_id,free_width_m,temporarily_excluded)
            ORDER BY camera_id,direction_id,road_segment_id),'[]')
         FROM (SELECT DISTINCT ON (camera_id,direction_id,road_segment_id) * FROM {} WHERE incident_id=%s
               ORDER BY camera_id,direction_id,road_segment_id,frame_at DESC,photo_id DESC) latest)""").format(
        tx.table("incident_judgment"), tx.table("capture_request"), tx.table("incident_frame")),
        (incident_id, incident_id, incident_id)).fetchone()
    return {**definition, "judgments": [_EMPTY_REVIEW | judgment for judgment in row[0]], "latest_capture": row[1],
            **incident_frames.snapshot(row[2])}


def create(tx: ScopedTransaction, incident_id: str, values: dict) -> dict:
    _lock(tx, incident_id)
    if tx.context.dataset_id == "real" and values["scenario_id"] is not None:
        raise ApiError("invalid_input", "현장 신고에는 가상 시나리오를 지정할 수 없습니다.")
    if tx.context.dataset_id == "simulation" and values["scenario_id"] is None:
        raise ApiError("invalid_input", "가상 신고에는 촬영할 시나리오를 지정하세요.")
    lock_for_scenario_write(tx, values["scenario_id"])
    if tx.execute(sql.SQL("SELECT 1 FROM {} WHERE id=%s").format(tx.table("vehicle_profile")),
                  (values["vehicle_profile_id"],)).fetchone() is None:
        raise ApiError("invalid_input", "등록된 차량을 선택하세요.")
    tx.execute(sql.SQL("""INSERT INTO {} (id,definition,created_by) VALUES(%s,%s,%s)
        ON CONFLICT (id) DO NOTHING""").format(tx.table("incident")), (incident_id, Jsonb(values), tx.context.actor_id))
    snapshot = get(tx, incident_id)
    if any(snapshot[key] != value for key, value in values.items()):
        raise _conflict()
    return snapshot


def _latest(tx, incident_id, road, vehicle):
    row = tx.execute(sql.SQL("""SELECT document FROM {} WHERE incident_id=%s AND road_segment_id=%s
        AND vehicle_profile_id=%s ORDER BY version DESC LIMIT 1""").format(tx.table("incident_judgment")),
        (incident_id, road, vehicle)).fetchone()
    return row[0] if row else None


def _event(tx, incident_id, row):
    row = _EMPTY_REVIEW | row
    tx.execute(sql.SQL("""INSERT INTO {} (incident_id,road_segment_id,vehicle_profile_id,version,judgment_id,document)
        VALUES(%s,%s,%s,%s,%s,%s)""").format(tx.table("incident_judgment")),
        (incident_id, row["road_segment_id"], row["vehicle_profile_id"], row["version"], row["judgment_id"], Jsonb(row)))
    tx.audit_after_commit("incident_judgment", dataset=tx.context.dataset_id, outcome=row["status"])
    return row


def _anchor(tx, request, incident, values, photo, state):
    if tx.context.dataset_id == "real":
        if values["capture_request_id"] is not None or photo["source_kind"] not in ("field_photo", "saved_video_frame"):
            raise ApiError("invalid_input", "현장 신고의 CCTV 사진을 확인하세요.")
        if values["direction_id"] is not None:
            latest = tx.execute(sql.SQL("""SELECT photo_id,photo_version,result_id,ai_color FROM {}
                WHERE incident_id=%s AND camera_id=%s AND direction_id=%s AND road_segment_id=%s
                ORDER BY frame_at DESC,photo_id DESC LIMIT 1""").format(tx.table("incident_frame")),
                (incident["incident_id"], photo["camera_id"], values["direction_id"], photo["road_segment_id"])).fetchone()
            if not latest or latest[:3] != (photo["id"], photo["version"], values["based_on_analysis_result_id"]):
                raise _conflict()
            return None, latest[3]
        if state[1] != values["based_on_analysis_result_id"]:
            raise _conflict()
        if values["based_on_analysis_result_id"] is not None:
            proof = published_photo_analysis(tx, photo, values["vehicle_profile_id"])
            if proof is None or proof["analysis_result_id"] != values["based_on_analysis_result_id"]:
                raise _conflict()
        return None, state[3]
    row = tx.execute(sql.SQL("""SELECT id,context_id,items,config_id,status,scenario_id,vehicle_profile_id,updated_at
        FROM {} WHERE incident_id=%s ORDER BY created_at DESC,id DESC LIMIT 1""").format(
        tx.table("capture_request")), (incident["incident_id"],)).fetchone()
    if (row is None or row[0] != values["capture_request_id"] or row[4] not in ("running", "partial", "completed")
            or row[5] != incident["scenario_id"] or row[6] != values["vehicle_profile_id"]
            or photo["source_kind"] != "simulation" or photo["scenario_id"] != incident["scenario_id"]
            or photo["updated_at"] > row[7] or not values["based_on_analysis_result_id"]):
        raise ApiError("invalid_input", "이 신고·시나리오의 검증된 촬영 회차를 확인하세요.")
    items = [item for item in row[2] if item["road_segment_id"] == photo["road_segment_id"]]
    matches = [item for item in items if item["photo_id"] == photo["id"] and item["camera_id"] == photo["camera_id"]
               and item["direction_id"] == values["direction_id"]
               and item["analysis_result_id"] == values["based_on_analysis_result_id"]
               and item["analysis_status"] in ("succeeded", "reused") and item["scene_version"] == photo["scene_version"]
               and datetime.fromisoformat(item["captured_at"]) == photo["captured_at"]]
    if len(matches) != 1:
        raise _conflict()
    item = matches[0]
    if any(sum(other[field] == item[field] for other in items) != 1
           for field in ("photo_id", "analysis_result_id", "client_run_id")):
        raise _conflict()
    result = verified_capture_result(tx, request, item,
                                     {"config_id": row[3], "scenario_id": row[5], "vehicle_profile_id": row[6]}, photo)
    if result is None or result["ai_color"] not in ("red", "yellow", "green"):
        raise _conflict()
    # 같은 도로의 여러 방향 중 먼저 끝난 결과도 이번 회차의 근거다. 다른 회차나 독립
    # 분석이 도로의 최신 입력을 차지했다면 그 결과로 옛 사진을 승인하지 않는다.
    if item["analysis_result_id"] != state[1]:
        if len(items) < 2:
            raise _conflict()
        jobs = [other["job_id"] for other in items if other["job_id"]]
        # 회차 방향은 그 작업이 요청한 차량으로 분석한다. 그 차량의 입력 순번은
        # analysis_job에 있고, 함께 판정한 다른 차량만 analysis_job_vehicle에 기록된다.
        current_input = tx.execute(sql.SQL("""SELECT 1 FROM {} WHERE id=ANY(%s)
            AND road_segment_id=%s AND vehicle_profile_id=%s AND input_sequence=%s""").format(tx.table("analysis_job")),
            (jobs, photo["road_segment_id"], row[6], state[2])).fetchone()
        if current_input is None:
            raise _conflict()
    # 회차 사진은 최초 등록본을 참조한다. 수정본에는 같은 ID의 다른 바이트가 들어갈 수 있다.
    if photo["version"] != 1:
        raise _conflict()
    return row[1], result["ai_color"]


def _was_blocked(previous, color):
    """같은 신고·도로·차량의 차단 이력은 판단을 재확인할 때 이어지고, 철회하면 끝난다."""
    if previous.get("status") in ("active", "needs_review") and (
            previous["decision"] == "impassable" or previous.get("was_blocked") is True):
        return True
    return color == "red" if color is not None else None


def register(tx: ScopedTransaction, request, incident_id: str, values: dict) -> dict:
    _lock(tx, incident_id)
    incident = _definition(tx, incident_id)
    # 삭제가 이 판단을 보거나, 삭제가 먼저 끝나면 아래 사진·도로 행을 잠그기 전에 거절한다.
    lock_for_scenario_write(tx, incident["scenario_id"])
    road, vehicle = values["road_segment_id"], values["vehicle_profile_id"]
    if vehicle != incident["vehicle_profile_id"]:
        raise ApiError("invalid_input", "신고에서 선택한 차량으로 판단을 기록하세요.")
    previous = _latest(tx, incident_id, road, vehicle) or {"version": 0, "judgment_id": None}
    if (previous["version"], previous["judgment_id"]) != (values["expected_version"], values["expected_judgment_id"]):
        raise _conflict()
    # 분석 접수도 시나리오 → 사진 → 도로 순서로 잠근다. 판단이 도로를 먼저 잡으면
    # 분석이 사진을 잡은 동시 실행에서 서로의 다음 행 잠금을 기다릴 수 있다.
    photo = get_photo(tx, values["photo_id"], lock=True)
    state = tx.execute(sql.SQL("""SELECT s.version,s.analysis_result_id,s.latest_input_sequence,r.color
        FROM {} s LEFT JOIN {} r ON r.id=s.analysis_result_id AND r.vehicle_profile_id=s.vehicle_profile_id
        WHERE s.road_segment_id=%s AND s.vehicle_profile_id=%s FOR SHARE OF s""").format(
        tx.table("road_status"), tx.table("analysis_result")), (road, vehicle)).fetchone()
    if state is None:
        raise ApiError("invalid_input", "등록된 도로·차량의 상태가 필요합니다.")
    if state[0] != values["expected_status_version"]:
        raise _conflict()
    if (photo["road_segment_id"] != road or photo["version"] != values["photo_version"]
            or not photo["camera_id"] or photo["storage_status"] != "available"):
        raise _conflict()
    context_id, color = _anchor(tx, request, incident, values, photo, state)
    now = datetime.now(UTC).isoformat()
    row = {key: value for key, value in values.items() if not key.startswith("expected_")}
    return _event(tx, incident_id, {**row, "judgment_id": str(uuid4()), "version": previous["version"] + 1,
                  "camera_id": photo["camera_id"], "context_id": context_id, "status": "active",
                  "based_on_status_version": state[0], "was_blocked": _was_blocked(previous, color),
                  "actor_id": tx.context.actor_id, "created_at": now, "updated_at": now})


def _target(tx, incident_id, judgment_id, expected_version):
    _lock(tx, incident_id)
    key = tx.execute(sql.SQL("SELECT road_segment_id,vehicle_profile_id FROM {} WHERE incident_id=%s AND judgment_id=%s LIMIT 1")
                     .format(tx.table("incident_judgment")), (incident_id, judgment_id)).fetchone()
    if key is None:
        raise ApiError("not_found", "이 신고의 판단을 찾을 수 없습니다.")
    row = _latest(tx, incident_id, *key)
    if row["judgment_id"] != judgment_id or row["version"] != expected_version or row["status"] == "revoked":
        raise _conflict()
    return row


def revoke(tx, incident_id, judgment_id, values):
    row = _target(tx, incident_id, judgment_id, values["expected_version"])
    return _event(tx, incident_id, {**row, "status": "revoked", "version": row["version"] + 1,
                  "updated_at": datetime.now(UTC).isoformat(), "revoked_by": tx.context.actor_id,
                  "revoke_reason": values["reason"]})


def _recheck(tx, request, incident, row, candidate, current):
    if incident["dataset"] != "simulation" or not row.get("capture_request_id"):
        return None
    proof = confirm_persistent_change(tx, request, incident, row, candidate, current)
    if not proof:
        return None
    return _event(tx, incident["incident_id"], {**row, **proof, "status": "needs_review",
                  "review_reason": "persistent_frame_change", "version": row["version"] + 1,
                  "updated_at": datetime.now(UTC).isoformat()})


def recheck(tx, request, incident_id, judgment_id, values):
    row = _target(tx, incident_id, judgment_id, values["expected_version"])
    if row["status"] != "active":
        raise _conflict()
    result = _recheck(tx, request, _definition(tx, incident_id), row,
                      values["candidate_request_id"], values["current_request_id"])
    if result is None:
        raise ApiError("invalid_input", "같은 변화가 연속된 두 회차에서 확인되지 않았습니다.")
    return result


def recheck_real_frames(tx, incident_id, photo, direction, vehicle, compare):
    """현장 판단 사진과 같은 방향의 다음 두 장이 변화·무변화이면 재확인을 요청한다."""
    row = _latest(tx, incident_id, photo["road_segment_id"], vehicle)
    if not row or row["status"] != "active":
        return
    scope = (incident_id, photo["camera_id"], direction, photo["road_segment_id"])
    frames = tx.table("incident_frame")
    anchor = tx.execute(sql.SQL("""SELECT frame_at FROM {} WHERE incident_id=%s AND camera_id=%s
        AND direction_id=%s AND road_segment_id=%s AND photo_id=%s AND photo_version=%s""").format(frames),
        (*scope, row["photo_id"], row["photo_version"])).fetchone()
    if not anchor:
        return
    pair = tx.execute(sql.SQL("""SELECT photo_id,photo_version,comparison,ai_color,result_id,free_width_m,frame_at
        FROM {} WHERE incident_id=%s AND camera_id=%s AND direction_id=%s AND road_segment_id=%s
        AND frame_at>%s ORDER BY frame_at DESC,photo_id DESC LIMIT 2""").format(frames),
        (*scope, anchor[0])).fetchall()
    if len(pair) != 2:
        return
    latest, candidate = pair
    if latest[3] not in ("yellow", "red") or not candidate[3] or candidate[6] >= latest[6]:
        return
    first = get_photo_revision(tx, candidate[0], candidate[1])
    if first["received_at"] < datetime.fromisoformat(row["created_at"]):
        return
    # 연속 빨강의 경로 판정에는 병목만 저장한다. 관제 판단을 다시 열 때는 전체 장면을 비교한다.
    comparison = latest[2]
    if latest[3] == candidate[3] == "red":
        comparison = compare(first, get_photo_revision(tx, latest[0], latest[1]))
    if comparison != "unchanged":
        return
    original = get_photo_revision(tx, row["photo_id"], row["photo_version"])
    if compare(original, first) != "changed":
        return
    _event(tx, incident_id, {**row, "status": "needs_review", "version": row["version"] + 1,
           "direction_id": direction, "review_reason": "persistent_frame_change",
           "review_photo_id": latest[0], "review_photo_version": latest[1], "review_analysis_result_id": latest[4],
           "review_ai_color": latest[3], "review_free_width_m": latest[5], "updated_at": datetime.now(UTC).isoformat()})


def recheck_completed_round(tx, request, round_row):
    """3D가 회차 완료를 게시하는 트랜잭션에서 호출한다. 관제 화면을 닫아도 상태가 남는다."""
    incident_id = round_row.get("incident_id")
    if not incident_id or round_row["status"] not in ("completed", "partial", "failed"):
        return
    current = round_row.get("id") or round_row["capture_request_id"]
    _lock(tx, incident_id)
    for frame in round_row["items"]:
        if not frame.get("photo_id") or not frame.get("direction_id") or not frame.get("road_segment_id"):
            continue
        photo = _reported_photo(tx, frame, round_row)
        if photo and photo["version"] == 1:
            result = verified_capture_result(tx, request, frame, round_row, photo)
            incident_frames.record(tx, incident_id, frame["direction_id"], photo, result,
                                   partial(_comparison, request))
    if round_row["status"] == "failed":
        return
    previous = tx.execute(sql.SQL("""SELECT prev.id FROM {} cur JOIN {} prev
        ON prev.incident_id=cur.incident_id AND prev.context_id=cur.context_id
        AND (prev.created_at,prev.id)<(cur.created_at,cur.id)
        WHERE cur.id=%s AND cur.incident_id=%s ORDER BY prev.created_at DESC,prev.id DESC LIMIT 1""").format(
        tx.table("capture_request"), tx.table("capture_request")), (current, incident_id)).fetchone()
    if previous is None:
        return
    incident = _definition(tx, incident_id)
    for row in _current_rows(tx, incident_id):
        if row["status"] == "active" and row["capture_request_id"] and row["vehicle_profile_id"] == round_row["vehicle_profile_id"]:
            _recheck(tx, request, incident, row, previous[0], current)
