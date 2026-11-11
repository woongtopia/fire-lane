"""출동의 한 CCTV 방향에서 본 색과 경로에 쓸 확정 색을 촬영 순으로 계산한다."""
from __future__ import annotations

from psycopg import sql

from firelane_api.photo_repository import get_photo_revision

COLOR_RANK = {"green": 0, "yellow": 1, "red": 2}


def advance(confirmed, temporarily_excluded, previous, color, comparison):
    """같은 방향의 직전 사진과 비교해 확정 색과 첫 불가로 인한 임시 제외를 갱신한다."""
    if color is None:
        return confirmed, temporarily_excluded
    if color == previous == "red" and comparison == "unchanged":
        return "red", False
    if temporarily_excluded or confirmed == "red":
        if color == previous == "green":
            return "green", False
        return confirmed, temporarily_excluded
    if confirmed is None and color == "red":
        return None, True
    if confirmed is None or COLOR_RANK[color] <= COLOR_RANK[confirmed] or (
            previous == color and comparison == "unchanged"):
        return color, False
    return confirmed, False


def _compare_pair(tx, compare, previous, current, previous_color, current_color, previous_result):
    if previous_color == current_color == "red" and previous["sha256"] != current["sha256"]:
        # 직전 사진의 막혔던 위치를 고정한다. 새 사진에서 가장 좁은 곳은 다른 위치일 수 있다.
        evidence = tx.execute(sql.SQL("""SELECT measurement_evidence,segmentation_preview
            FROM {} WHERE id=%s""").format(tx.table("analysis_result")), (previous_result,)).fetchone()
        if not evidence or None in evidence:
            return "unavailable"
        return compare(previous, current, bottleneck=evidence)
    return compare(previous, current)


def record(tx, incident_id, direction_id, photo, result, compare):
    """호출자가 출동 잠금을 잡는다. 늦게 끝난 작업은 두 이웃의 비교와 이후 확정만 갱신한다."""
    camera, road = photo["camera_id"], photo["road_segment_id"]
    color = result["ai_color"] if result else None
    if not camera or not direction_id or (result and color not in COLOR_RANK):
        return
    table = tx.table("incident_frame")
    photo_id, version = photo["id"], photo["version"]
    at = photo["captured_at"] or photo["received_at"]
    scope = (incident_id, camera, direction_id, road)
    restriction = sql.SQL("incident_id=%s AND camera_id=%s AND direction_id=%s AND road_segment_id=%s")
    inserted = tx.execute(sql.SQL("""INSERT INTO {} AS old(incident_id,camera_id,direction_id,road_segment_id,
        photo_id,photo_version,frame_at,result_id,free_width_m,ai_color,comparison,temporarily_excluded)
        VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,'unavailable',false)
        ON CONFLICT (incident_id,photo_id) DO UPDATE SET result_id=EXCLUDED.result_id,
            ai_color=EXCLUDED.ai_color,free_width_m=EXCLUDED.free_width_m
        WHERE old.result_id IS NULL AND EXCLUDED.result_id IS NOT NULL AND old.photo_version=EXCLUDED.photo_version
          AND old.direction_id=EXCLUDED.direction_id AND old.road_segment_id=EXCLUDED.road_segment_id""").format(table),
        (*scope, photo_id, version, at, result["analysis_result_id"] if result else None,
         result["free_width_m"] if result else None, color)).rowcount
    if not inserted:
        return
    before = tx.execute(sql.SQL("""SELECT photo_id,photo_version,ai_color,confirmed_color,temporarily_excluded,result_id FROM {}
        WHERE {} AND (frame_at,photo_id)<(%s,%s)
        ORDER BY frame_at DESC,photo_id DESC LIMIT 1""").format(table, restriction), (*scope, at, photo_id)).fetchone()
    after = tx.execute(sql.SQL("""SELECT photo_id,photo_version,ai_color,comparison,result_id FROM {}
        WHERE {} AND (frame_at,photo_id)>=(%s,%s) ORDER BY frame_at,photo_id""").format(
        table, restriction), (*scope, at, photo_id)).fetchall()
    previous_id, previous_version, previous_color, confirmed, temporarily_excluded, previous_result = (
        before or (None, None, None, None, False, None))
    for index, (current_id, current_version, current_color, comparison, current_result) in enumerate(after):
        # 앞 프레임이 바뀐 사진은 삽입 사진과 바로 다음 사진 둘뿐이다.
        if index < 2 and previous_id is not None:
            previous_photo = photo if previous_id == photo_id else get_photo_revision(tx, previous_id, previous_version)
            current_photo = photo if current_id == photo_id else get_photo_revision(tx, current_id, current_version)
            comparison = _compare_pair(tx, compare, previous_photo, current_photo,
                                       previous_color, current_color, previous_result)
        confirmed, temporarily_excluded = advance(
            confirmed, temporarily_excluded, previous_color, current_color, comparison)
        tx.execute(sql.SQL("""UPDATE {} SET comparison=%s,confirmed_color=%s,temporarily_excluded=%s
            WHERE incident_id=%s AND photo_id=%s""").format(table),
            (comparison, confirmed, temporarily_excluded, incident_id, current_id))
        previous_id, previous_version, previous_color = current_id, current_version, current_color
        previous_result = current_result


def snapshot(latest):
    directions, roads = [], {}
    pending = set()
    for camera, direction, road, observed, confirmed, photo_id, version, result_id, width, excluded in latest:
        directions.append({"camera_id": camera, "direction_id": direction, "road_segment_id": road,
                           "ai_color": observed, "photo_id": photo_id, "photo_version": version,
                           "analysis_result_id": result_id, "free_width_m": width})
        if confirmed is not None and (road not in roads or COLOR_RANK[confirmed] > COLOR_RANK[roads[road]]):
            roads[road] = confirmed
        if excluded:
            pending.add(road)
    return {"direction_observations": directions, "pending_blocked_road_ids": sorted(pending),
            "confirmed_roads": [{"road_segment_id": road, "color": roads[road]} for road in sorted(roads)]}
