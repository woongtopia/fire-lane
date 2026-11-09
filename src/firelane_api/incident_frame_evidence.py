"""서버에 실제 수령한 연속 촬영 두 건과 관제자가 본 사진을 대조한다."""
from __future__ import annotations

from datetime import datetime
from math import isfinite

from psycopg import sql
from psycopg.types.json import Jsonb

from contracts.api_v1 import MASKING_STATUSES
from firelane_api import audit, capture_requests
from firelane_api.errors import ApiError
from firelane_api.photo_frame_comparison import compare_photo_rows
from firelane_api.photo_repository import get_photo, get_photo_revision


def _time(value):
    return datetime.fromisoformat(value) if isinstance(value, str) else value


def _comparison(request, reference, current):
    # 서버의 사진 비교 의존성이 없을 때도 3D의 회차 보고를 완료하고, 기존 판단을 유지한다.
    try:
        return compare_photo_rows(request, reference, current)
    except ApiError as error:
        if error.code != "dependency_unavailable":
            raise
        audit.emit("incident_frame_comparison", outcome="unavailable", reason=error.code)
        return "unavailable"


def _frame_item(capture, judgment):
    matches = [item for item in capture["items"] if
               (item["camera_id"], item["road_segment_id"], item["direction_id"]) ==
               (judgment["camera_id"], judgment["road_segment_id"], judgment["direction_id"])]
    return matches[0] if len(matches) == 1 and matches[0]["photo_id"] else None


def _reported_photo(tx, item, capture):
    photo = get_photo(tx, item["photo_id"])
    if (photo["scenario_id"] != capture["scenario_id"] or photo["source_kind"] != "simulation"
            or photo["camera_id"] != item["camera_id"] or photo["road_segment_id"] != item["road_segment_id"]
            or photo["scene_version"] != item["scene_version"] or photo["captured_at"] != _time(item["captured_at"])
            or photo["updated_at"] > _time(capture["updated_at"])):
        return None
    return photo


def _matches_analysis_version(photo, result_sha):
    # 원본 지문이 없는 분석도 사진 ID가 최초 버전을 특정할 때는 사용할 수 있다.
    if result_sha is None:
        return photo["version"] == 1
    return photo["sha256"] == result_sha


def _reused_source_matches(tx, request, item, capture, current, result_sha):
    """재사용 폭의 원본이 현재 사진과 같은 화면인지 판별한다. 다른 신고의 같은 시나리오 원본도 확인한다."""
    source_id = item["analysis_photo_id"]
    if not source_id or source_id == current["id"]:
        return False
    try:
        source = get_photo(tx, source_id)
    except ApiError as error:
        if error.code == "not_found":
            return False
        raise
    if not _matches_analysis_version(source, result_sha):
        return False
    if (any(source[k] != current[k] for k in ("camera_id", "road_segment_id", "scenario_id", "source_kind",
                                              "image_orientation", "image_width", "image_height"))
            or any(p["storage_status"] != "available" or p["masking_status"] not in MASKING_STATUSES
                   or not p["privacy_review_ref"] for p in (source, current))):
        return False
    # 사진 표에는 촬영 방향이 없다. 성공 보고가 있으면 실제 원본을 다른 방향에서 분석한
    # 것으로 확인되는 경우는 배제한다. 해시가 다르면 같은 방향의 원본 작업까지 특정해야 한다.
    reports = tx.execute(sql.SQL("""SELECT vehicle_profile_id,config_id,items FROM {} WHERE scenario_id=%s
        AND created_at<=%s AND updated_at>=%s AND items @> %s""").format(tx.table("capture_request")), (
        capture["scenario_id"], source["received_at"], source["received_at"],
        Jsonb([{"photo_id": source_id, "analysis_status": "succeeded"}]))).fetchall()
    known_source = False
    for vehicle_id, config_id, items in reports:
        for prior in items:
            if prior["photo_id"] != source_id or prior["analysis_status"] != "succeeded":
                continue
            if any(prior[k] != item[k] for k in ("camera_id", "direction_id", "road_segment_id")):
                return False
            if (vehicle_id == capture["vehicle_profile_id"] and config_id == capture["config_id"]
                    and prior["analysis_photo_id"] == source_id and prior["job_id"] == item["job_id"]
                    and prior["analysis_result_id"] == item["analysis_result_id"]
                    and prior["scene_version"] == source["scene_version"]
                    and _time(prior["captured_at"]) == source["captured_at"]):
                known_source = True
    if source["sha256"] == current["sha256"]:
        return True
    return known_source and _comparison(request, source, current) == "unchanged"


def verified_capture_result(tx, request, frame, capture, current_photo):
    """같은 회차에서 검증된 결과 ID와 저장된 AI 색·차감 후 폭을 돌려준다."""
    if frame["analysis_status"] not in ("succeeded", "reused"):
        return None
    row = tx.execute(sql.SQL("""SELECT r.id,r.color,r.free_width_m,r.segmentation_preview->'source'->>'sha256'
        FROM {} r JOIN {} j ON j.id=r.analysis_job_id
        JOIN {} p ON p.id=r.photo_id WHERE r.id=%s AND j.id=%s AND j.photo_id=p.id
        AND j.status='succeeded' AND r.status='succeeded'
        AND (r.publication_status='published' OR
             (r.publication_status='history_only' AND r.publication_reason_code='superseded_input'))
        AND r.vehicle_width_state='confirmed' AND r.passage_deduction_state='applied'
        AND j.vehicle_profile_id=r.vehicle_profile_id AND j.config_id=r.config_id
        AND r.vehicle_profile_id=%s AND r.config_id=%s AND j.road_segment_id=%s
        AND p.id=%s AND p.camera_id=%s AND p.road_segment_id=%s AND p.scenario_id=%s""").format(
            tx.table("analysis_result"), tx.table("analysis_job"), tx.table("photo")),
        (frame["analysis_result_id"], frame["job_id"], capture["vehicle_profile_id"], capture["config_id"],
         frame["road_segment_id"], frame["analysis_photo_id"] or frame["photo_id"], frame["camera_id"],
         frame["road_segment_id"], capture["scenario_id"])).fetchone()
    if row is None:
        return None
    result_id, color, free_width, result_sha = row
    if frame["analysis_status"] == "reused":
        if not _reused_source_matches(tx, request, frame, capture, current_photo, result_sha):
            return None
    elif frame["analysis_photo_id"] != current_photo["id"] or not _matches_analysis_version(current_photo, result_sha):
        return None
    return {"analysis_result_id": result_id, "ai_color": color,
            "free_width_m": free_width if free_width is not None and isfinite(free_width) else None}


def confirm_persistent_change(tx, request, incident, judgment, candidate_request_id, current_request_id):
    """A→B 변화가 C까지 지속되고 C의 차감 후 폭이 판단 근거 A보다 좁아진 경우 C의 근거를 돌려준다.

    기한이나 브라우저가 보낸 색·비교 결과를 쓰지 않는다. 실패·누락 회차도 순서에 포함한다.
    real 현장 사진에는 연속된 방향별 촬영 회차가 없으므로 정지 사진 판단을 자동 해제하지 않는다.
    """
    if tx.context.dataset_id != "simulation" or not judgment["capture_request_id"]:
        return None
    ids = [judgment["capture_request_id"], candidate_request_id, current_request_id]
    if len(set(ids)) != 3:
        return None
    latest = tx.execute(sql.SQL("""SELECT id FROM {} WHERE incident_id=%s
        ORDER BY created_at DESC,id DESC LIMIT 2""").format(tx.table("capture_request")),
        (incident["incident_id"],)).fetchall()
    if [row[0] for row in latest] != [current_request_id, candidate_request_id]:
        return None
    try:
        anchor, candidate, current = [capture_requests.get(tx, capture_id) for capture_id in ids]
        if any(capture.get("incident_id") != incident["incident_id"]
               or capture["scenario_id"] != incident["scenario_id"]
               or capture["vehicle_profile_id"] != judgment["vehicle_profile_id"]
               or capture["config_id"] != anchor["config_id"] for capture in (anchor, candidate, current)):
            return None
        if (candidate["context_id"] != current["context_id"] or candidate["executor_tab_id"] != current["executor_tab_id"]
                or candidate["status"] not in ("completed", "partial", "failed")
                or current["status"] not in ("completed", "partial")):
            return None
        a, b, c = [_frame_item(capture, judgment) for capture in (anchor, candidate, current)]
        if (not a or not b or not c or a["photo_id"] != judgment["photo_id"]
                or not judgment.get("based_on_analysis_result_id")
                or a["analysis_result_id"] != judgment["based_on_analysis_result_id"]):
            return None
        if (len({item["photo_id"] for item in (a, b, c)}) != 3
                or len({item["client_run_id"] for item in (a, b, c)}) != 3):
            return None
        original = get_photo_revision(tx, judgment["photo_id"], judgment["photo_version"])
        first = _reported_photo(tx, b, candidate)
        second = _reported_photo(tx, c, current)
    except ApiError as exc:
        if exc.code == "not_found":
            return None
        raise
    if not first or not second or not original["captured_at"]:
        return None
    if (first["received_at"] < _time(judgment["created_at"])
            or not original["captured_at"] < first["captured_at"] < second["captured_at"]):
        return None
    baseline = verified_capture_result(tx, request, a, anchor, original)
    result = verified_capture_result(tx, request, c, current, second)
    if (baseline is None or baseline["free_width_m"] is None or result is None
            or result["free_width_m"] is None or result["free_width_m"] >= baseline["free_width_m"]):
        return None
    if _comparison(request, original, first) != "changed" or _comparison(request, first, second) != "unchanged":
        return None
    return {"review_photo_id": second["id"], "review_photo_version": second["version"],
            "review_request_id": current_request_id, "review_analysis_result_id": result["analysis_result_id"],
            "review_ai_color": result["ai_color"], "review_free_width_m": result["free_width_m"]}
