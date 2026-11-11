"""신고 뒤 같은 CCTV 방향에 들어온 사진을 순서대로 모아 확정 규칙(#448)에 넘긴다.

규칙 자체는 contracts.frame_confirmation에 있고, 이 파일은 서버 기록에서 프레임을 읽기만 한다.
아무것도 저장하지 않는다. 신고를 조회할 때마다 같은 기록에서 같은 답을 다시 계산한다.

- simulation: 이 신고의 촬영 회차가 보고한 방향별 항목이 프레임이다(방향 ID가 있다).
- real: 촬영 회차가 없다. 신고가 만들어진 뒤 접수한 같은 CCTV·도로의 분석이 프레임이다.

관제자가 판단해 둔 도로의 재확인(incident_judgments)은 이 계산과 따로 그대로 동작한다.
"""
from __future__ import annotations

from psycopg import sql

from contracts.frame_confirmation import confirm_frames

# 서버가 직전 측정 사진과 화면이 같다고 보고 AI 없이 결과를 재사용한 분석(photo_analysis_service).
_UNCHANGED_REASONS = ("same_frame", "frame_unchanged")
# 차량 폭과 통행 차감을 적용해 색을 확정한 성공 결과만 프레임으로 쓴다.
_USABLE = sql.SQL("""r.status='succeeded' AND r.vehicle_width_state='confirmed'
    AND r.passage_deduction_state='applied'""")


def _frame(photo_id, result_id, color, free_width, unchanged):
    return {"photo_id": photo_id, "analysis_result_id": result_id, "color": color,
            "free_width_m": free_width, "unchanged": unchanged}


def _simulation_frames(tx, incident):
    rounds = tx.execute(sql.SQL("""SELECT items FROM {} WHERE incident_id=%s
        ORDER BY created_at,id""").format(tx.table("capture_request")), (incident["incident_id"],)).fetchall()
    items = [item for (round_items,) in rounds for item in round_items
             if item["analysis_status"] in ("succeeded", "reused") and item["analysis_result_id"]]
    results = {row[0]: row[1:] for row in tx.execute(sql.SQL("""SELECT r.id,r.color,r.free_width_m,
        r.publication_reason_code FROM {} r WHERE r.id=ANY(%s) AND r.vehicle_profile_id=%s AND """).format(
        tx.table("analysis_result")) + _USABLE,
        ([item["analysis_result_id"] for item in items], incident["vehicle_profile_id"])).fetchall()}
    frames, sources = {}, {}
    for item in items:
        result = results.get(item["analysis_result_id"])
        if result is None:
            continue
        key = (item["road_segment_id"], item["camera_id"], item["direction_id"])
        color, free_width, reason = result
        if item["analysis_status"] == "reused":
            # 3D가 앞 사진의 분석을 다시 썼다. 그 원본이 이 방향의 바로 앞 프레임일 때만 '그대로'다.
            # 더 옛 사진으로 돌아간 것이면 화면이 다시 바뀐 것이므로 변화로 센다.
            unchanged = item["analysis_photo_id"] == sources.get(key)
        else:
            unchanged = reason in _UNCHANGED_REASONS
        sources[key] = item["analysis_photo_id"]
        frames.setdefault(key, []).append(_frame(item["photo_id"], item["analysis_result_id"],
                                                 color, free_width, unchanged))
    return frames


def _real_frames(tx, incident):
    rows = tx.execute(sql.SQL("""SELECT j.road_segment_id,p.camera_id,p.id,r.id,r.color,r.free_width_m,
        r.publication_reason_code FROM {job} j JOIN {photo} p ON p.id=j.photo_id
        JOIN {result} r ON r.analysis_job_id=j.id AND r.vehicle_profile_id=%s
        WHERE p.camera_id IS NOT NULL AND p.scenario_id IS NULL
        AND j.requested_at>=(SELECT created_at FROM {incident} WHERE id=%s) AND """).format(
        job=tx.table("analysis_job"), photo=tx.table("photo"), result=tx.table("analysis_result"),
        incident=tx.table("incident")) + _USABLE + sql.SQL(" ORDER BY j.requested_at,j.id"),
        (incident["vehicle_profile_id"], incident["incident_id"])).fetchall()
    frames = {}
    for road, camera, photo_id, result_id, color, free_width, reason in rows:
        sequence = frames.setdefault((road, camera, None), [])
        # 같은 사진의 'AI 다시 분석'은 새 프레임이 아니다. 처음 분석만 센다.
        if sequence and sequence[-1]["photo_id"] == photo_id:
            continue
        sequence.append(_frame(photo_id, result_id, color, free_width, reason in _UNCHANGED_REASONS))
    return frames


def for_incident(tx, incident) -> list[dict]:
    """CCTV 방향별 확정 상태. 도로·CCTV·방향 순으로 정렬한다."""
    frames = _simulation_frames(tx, incident) if incident["dataset"] == "simulation" else _real_frames(tx, incident)
    found = []
    for (road, camera, direction), sequence in sorted(frames.items(), key=lambda entry: tuple(map(str, entry[0]))):
        state = confirm_frames(sequence)
        if state is not None:
            found.append({"road_segment_id": road, "camera_id": camera, "direction_id": direction, **state})
    return found
