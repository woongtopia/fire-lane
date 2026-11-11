"""신고 뒤 같은 CCTV 방향에 들어온 사진을 순서대로 모아 확정 규칙(#448)에 넘긴다.

규칙 자체는 contracts.frame_confirmation에 있고, 이 파일은 서버 기록에서 프레임을 읽기만 한다.
아무것도 저장하지 않는다. 신고를 조회할 때마다 같은 기록에서 같은 답을 다시 계산한다.

- simulation: 이 신고의 촬영 회차가 보고한 방향별 항목이 프레임이다(방향 ID가 있다).
- real: 촬영 회차가 없다. 신고가 만들어진 뒤 접수한 같은 CCTV·도로의 분석이 프레임이다.

"화면이 그대로"는 이 순서의 바로 앞 프레임과 같다는 뜻이어야 한다. 분석 서비스의 재사용 표시
(same_frame·frame_unchanged)는 그 작업을 요청한 차량·설정의 기준 사진과 같다는 뜻이고, 그 기준이
이 순서의 바로 앞 프레임이라는 보장이 없다(PR #449 리뷰 2번). 그래서 재사용 표시가 있어도 그
결과의 색과 차감 전 폭이 바로 앞 프레임과 같을 때만 그대로로 본다. 다른 옛 사진의 결과를 다시
쓴 것이면 값이 달라지므로 화면이 바뀐 사진으로 센다.

관제자가 판단해 둔 도로의 재확인(incident_judgments)은 이 계산과 따로 그대로 동작한다.
"""
from __future__ import annotations

from psycopg import sql

from contracts.frame_confirmation import confirm_frames

# 서버가 기준 사진과 화면이 같다고 보고 AI 없이 결과를 재사용한 분석(photo_analysis_service).
_REUSED_REASONS = ("same_frame", "frame_unchanged")
# 차량 폭과 통행 차감을 적용해 색을 확정한 성공 결과만 프레임으로 쓴다.
_USABLE = sql.SQL("""r.status='succeeded' AND r.vehicle_width_state='confirmed'
    AND r.passage_deduction_state='applied'""")


def _append(sequence, photo_id, result_id, color, free_width, raw_width, reused):
    """재사용 결과는 바로 앞 프레임과 같은 측정값일 때만 '그대로'다."""
    previous = sequence[-1] if sequence else None
    unchanged = bool(reused and previous and (previous["color"], previous["raw_width"]) == (color, raw_width))
    sequence.append({"photo_id": photo_id, "analysis_result_id": result_id, "color": color,
                     "free_width_m": free_width, "raw_width": raw_width, "unchanged": unchanged})


def _simulation_frames(tx, incident):
    rounds = tx.execute(sql.SQL("""SELECT items FROM {} WHERE incident_id=%s
        ORDER BY created_at,id""").format(tx.table("capture_request")), (incident["incident_id"],)).fetchall()
    items = [item for (round_items,) in rounds for item in round_items
             if item["analysis_status"] in ("succeeded", "reused") and item["analysis_result_id"]]
    results = {row[0]: row[1:] for row in tx.execute(sql.SQL("""SELECT r.id,r.color,r.free_width_m,
        r.raw_free_width_m,r.publication_reason_code FROM {} r WHERE r.id=ANY(%s)
        AND r.vehicle_profile_id=%s AND """).format(tx.table("analysis_result")) + _USABLE,
        ([item["analysis_result_id"] for item in items], incident["vehicle_profile_id"])).fetchall()}
    frames, sources = {}, {}
    for item in items:
        result = results.get(item["analysis_result_id"])
        if result is None:
            continue
        key = (item["road_segment_id"], item["camera_id"], item["direction_id"])
        color, free_width, raw_width, reason = result
        if item["analysis_status"] == "reused":
            # 3D가 앞 사진의 분석을 다시 썼다. 그 원본이 이 방향의 바로 앞 프레임일 때만 '그대로'다.
            # 더 옛 사진으로 돌아간 것이면 화면이 다시 바뀐 것이므로 변화로 센다.
            reused = item["analysis_photo_id"] == sources.get(key)
        else:
            reused = reason in _REUSED_REASONS
        sources[key] = item["analysis_photo_id"]
        _append(frames.setdefault(key, []), item["photo_id"], item["analysis_result_id"],
                color, free_width, raw_width, reused)
    return frames


def _real_frames(tx, incident):
    rows = tx.execute(sql.SQL("""SELECT j.road_segment_id,p.camera_id,p.id,r.id,r.color,r.free_width_m,
        r.raw_free_width_m,r.publication_reason_code,r.segmentation_preview->'source'->>'sha256'
        FROM {job} j JOIN {photo} p ON p.id=j.photo_id
        JOIN {result} r ON r.analysis_job_id=j.id AND r.vehicle_profile_id=%s
        WHERE p.camera_id IS NOT NULL AND p.scenario_id IS NULL
        AND j.requested_at>=(SELECT created_at FROM {incident} WHERE id=%s) AND """).format(
        job=tx.table("analysis_job"), photo=tx.table("photo"), result=tx.table("analysis_result"),
        incident=tx.table("incident")) + _USABLE + sql.SQL(" ORDER BY j.requested_at,j.id"),
        (incident["vehicle_profile_id"], incident["incident_id"])).fetchall()
    return real_frames_from_rows(rows)


def real_frames_from_rows(rows) -> dict:
    """접수 순서의 분석 행을 CCTV·도로별 프레임으로 묶는다. 같은 원본의 재분석은 한 장으로 센다."""
    frames, counted = {}, {}
    for road, camera, photo_id, result_id, color, free_width, raw_width, reason, analysed_sha in rows:
        key = (road, camera, None)
        # 같은 원본을 다시 분석한 것은 순서와 상관없이 새 프레임이 아니다(PR #449 리뷰 1번).
        # 분석이 기록한 원본 지문으로 구분하므로, 같은 사진 ID의 파일을 바꿔 올린 뒤의 분석은
        # 새 프레임이다. 화면 비교로 재사용한 결과에는 지문이 없어, 그런 사진은 ID로만 구분한다.
        seen = counted.setdefault(key, {}).setdefault(photo_id, set())
        if analysed_sha in seen or (seen and None in seen | {analysed_sha}):
            continue
        seen.add(analysed_sha)
        _append(frames.setdefault(key, []), photo_id, result_id, color, free_width, raw_width,
                reason in _REUSED_REASONS)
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
