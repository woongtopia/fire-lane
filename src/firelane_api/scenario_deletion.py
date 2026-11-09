"""simulation 시나리오 전체 삭제(09 §2.1, CONNECT §5.2 5번).

한 트랜잭션에서 가상 CCTV·사진·분석 작업·결과·시나리오 행을 지우고, simulation 도로 상태를
남은 결과 중 가장 최근 관측으로 되돌린 뒤 삭제 기록을 남긴다. 되돌리는 도로는 지울 결과를
현재본으로 쓰는 도로와, 지울 측정 실패가 관측을 비워 missing인 도로다(DECISIONS §416). 남은
최근 관측이 측정 실패로 관측을 비운 결과면 missing이다. 파일(교체 전 사진 이력 포함)은
장부(storage_object)를 discarded로 표시해 기존 보상 처리가 지운다. 진행 중인 분석이나 만료 전
촬영 회차, 서버 경로 이력이나 신고별 관제 판단 이력의 참조가 있으면 지우지 않고 409로 알린다. real 데이터셋은 호출
쪽(features.scenarios)이 막는다.

같은 시나리오의 사진 등록·분석 접수·촬영 회차 접수는 scenario_repository.lock_for_scenario_write로
공유 잠금을 잡고, 삭제는 같은 키의 배타 잠금을 잡는다. 삭제가 먼저면 뒤의 등록·접수는 404로
거절되고, 접수가 먼저면 삭제가 그 작업·회차를 보고 409를, 등록이 먼저면 삭제가 그 사진까지
지운다(DECISIONS §412·§416).

같은 도로에 결과를 둔 다른 시나리오의 삭제와는 그 도로의 road_status 행 잠금(_lock_roads)으로 줄을
선다. 복원 대상을 정하기 전에 잠그므로, 먼저 끝난 삭제가 이 시나리오의 결과를 현재본으로 되살렸어도
뒤의 삭제가 그것을 보고 다시 되돌린다. 두 삭제 모두 200이고 남은 관측이 없으면 missing이다(§416).

IN    ScopedTransaction, scenario_id, actor_id
OUT   응답 본문(삭제 건수·바뀐 도로)과 정리할 객체 키 목록
PARAM 없음
"""
from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any

from psycopg import sql
from psycopg.types.json import Jsonb

from firelane_api import capture_requests, manual_judgments
from firelane_api.errors import ApiError
from firelane_api.features.roads import status_item
from firelane_api.idempotency import ScopedTransaction
from firelane_api.photo_analysis_service import STATUS_CHANGING_RESULT
from firelane_api.scenario_repository import lock_scenario


def _utc(value: datetime) -> str:
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _count(tx: ScopedTransaction, query: sql.Composable, params: tuple) -> int:
    return int(tx.execute(query, params).fetchone()[0])


def _lock_roads(tx: ScopedTransaction, scenario_id: str) -> None:
    """이 시나리오 사진이 걸린 도로의 상태 행(모든 차량)을 잠근다. 복원 대상을 정하기 전에 부른다.

    같은 도로를 건드리는 다른 삭제가 끝날 때까지 기다리고, 잠금 뒤의 조회는 그 삭제가 되살린 현재본을
    본다. 현재본이 아닌 결과만 지우는 삭제도 잠그므로, 그사이 다른 삭제가 이 결과를 현재본으로 복원해
    외래 키 때문에 지우지 못하는 일이 없다(§416). 잠그는 순서는 _revert_road_status와 같다.
    """
    tx.execute(sql.SQL("""SELECT s.road_segment_id, s.vehicle_profile_id FROM {} s
        WHERE s.road_segment_id IN (SELECT road_segment_id FROM {} WHERE scenario_id = %s)
        ORDER BY s.road_segment_id, s.vehicle_profile_id FOR UPDATE OF s""").format(
        tx.table("road_status"), tx.table("photo")), (scenario_id,)).fetchall()


def _revert_road_status(tx: ScopedTransaction, result_ids: list[str]) -> list[dict[str, Any]]:
    """지울 결과가 현재본이거나 관측을 비운 도로를 남은 결과 중 가장 최근 관측이나 missing으로 되돌린다."""
    if not result_ids:
        return []
    # 현재본이 지울 결과인 도로와, 현재본은 없지만(missing) 지울 결과 중 도로 상태를 바꾼 것이 있는
    # 도로. 후자는 이 시나리오의 측정 실패가 관측을 비운 경우라 현재본만 보면 복원에서 빠진다(§416).
    affected = tx.execute(sql.SQL("""SELECT s.road_segment_id, s.vehicle_profile_id,
        s.active_manual_judgment_id, s.observation_state, s.analysis_result_id FROM {} s
        WHERE s.analysis_result_id = ANY(%s)
           OR (s.analysis_result_id IS NULL AND EXISTS (
                SELECT 1 FROM {} a JOIN {} p ON p.id = a.photo_id
                WHERE p.road_segment_id = s.road_segment_id AND a.vehicle_profile_id = s.vehicle_profile_id
                  AND a.id = ANY(%s) AND {}))
        ORDER BY s.road_segment_id, s.vehicle_profile_id FOR UPDATE OF s""").format(
        tx.table("road_status"), tx.table("analysis_result"), tx.table("photo"), STATUS_CHANGING_RESULT),
        (result_ids, result_ids)).fetchall()
    changed = []
    for road_id, vehicle, judgment_id, current_state, current_result in affected:
        # 남은 결과 중 도로 상태를 바꾼 가장 최근 관측. 그것이 관측을 비운(또는 비웠는지 모르는
        # 이전 형식의) 측정 실패면 그보다 오래된 성공값을 되살리지 않고 missing으로 둔다(§412).
        latest = tx.execute(sql.SQL("""SELECT a.id, a.publication_status
            FROM {} a JOIN {} p ON p.id = a.photo_id
            WHERE p.road_segment_id = %s AND a.vehicle_profile_id = %s
              AND {} AND NOT (a.id = ANY(%s))
            ORDER BY a.finished_at DESC, a.id DESC LIMIT 1""").format(
            tx.table("analysis_result"), tx.table("photo"), STATUS_CHANGING_RESULT),
            (road_id, vehicle, result_ids)).fetchone()
        replacement = latest[0] if latest is not None and latest[1] == "published" else None
        state = "current" if replacement else "missing"
        if (state, replacement) == (current_state, current_result):
            # 지울 실패가 비운 도로지만 남은 최신 관측도 실패다. 관측이 그대로라 버전·판단을 두고
            # 변경 목록에도 넣지 않는다.
            continue
        # 관측이 바뀌므로 새 분석 게시와 같이 적용 중인 사람 판단을 재검토로 돌린다(09 §4.1).
        tx.execute(sql.SQL("""UPDATE {} SET analysis_result_id = %s, observation_state = %s,
            version = version + 1, active_manual_judgment_id = NULL, updated_at = clock_timestamp()
            WHERE road_segment_id = %s AND vehicle_profile_id = %s""").format(
            tx.table("road_status")), (replacement, state, road_id, vehicle))
        manual_judgments.invalidate_for_new_observation(tx, judgment_id)
        row = tx.execute(sql.SQL("""SELECT s.road_segment_id, s.vehicle_profile_id, s.version,
                s.observation_state, s.updated_at, s.analysis_result_id,
                a.status, a.publication_status, a.color, a.raw_free_width_m,
                a.free_width_m, p.captured_at, a.vehicle_profile_id, p.road_segment_id
            FROM {} AS s
            LEFT JOIN {} AS a ON a.id = s.analysis_result_id
            LEFT JOIN {} AS p ON p.id = a.photo_id
            WHERE s.road_segment_id = %s AND s.vehicle_profile_id = %s""").format(
            tx.table("road_status"), tx.table("analysis_result"), tx.table("photo")),
            (road_id, vehicle)).fetchone()
        changed.append(status_item(*row))
    return changed


def delete_scenario(tx: ScopedTransaction, scenario_id: str, *, actor_id: str) -> tuple[dict[str, Any], list[str]]:
    # 배타 잠금: 같은 시나리오의 다른 삭제·사진 등록·분석 접수가 끝난 뒤에 아래를 조회한다.
    lock_scenario(tx, scenario_id, shared=False)
    scenario = tx.execute(sql.SQL("SELECT ordinal, object_key FROM {} WHERE id = %s").format(
        tx.table("scenario")), (scenario_id,)).fetchone()
    if scenario is None:
        raise ApiError("not_found", "저장된 시나리오를 찾을 수 없습니다.")
    ordinal, thumbnail_key = scenario
    busy_jobs = _count(tx, sql.SQL("""SELECT count(*) FROM {} j JOIN {} p ON p.id = j.photo_id
        WHERE p.scenario_id = %s AND j.status IN ('queued', 'running')""").format(
        tx.table("analysis_job"), tx.table("photo")), (scenario_id,))
    if busy_jobs:
        raise ApiError("job_not_ready", "이 시나리오의 사진 분석이 아직 진행 중입니다. 끝난 뒤 다시 삭제해 주세요.",
                       fields={"analysis_jobs_in_progress": busy_jobs})
    busy_captures = capture_requests.count_active_for_scenario(tx, scenario_id)
    if busy_captures:
        raise ApiError("job_not_ready", "이 시나리오의 촬영 회차가 진행 중입니다. 취소하거나 끝난 뒤 삭제해 주세요.",
                       fields={"capture_requests_in_progress": busy_captures})
    route_refs = _count(tx, sql.SQL("""SELECT count(*) FROM {} rs JOIN {} a ON a.id = rs.analysis_result_id
        JOIN {} p ON p.id = a.photo_id WHERE p.scenario_id = %s""").format(
        tx.table("route_segment"), tx.table("analysis_result"), tx.table("photo")), (scenario_id,))
    if route_refs:
        raise ApiError("policy_unresolved", "서버 경로 조회 이력이 이 시나리오의 분석 결과를 참조해 삭제할 수 없습니다.",
                       fields={"route_segments": route_refs})
    # 시나리오는 신고를 만들 때 고정된다. 철회·대체된 판단도 당시의 사진 버전과 분석 이력을 참조한다.
    judgment_refs = _count(tx, sql.SQL("""SELECT count(DISTINCT (j.incident_id, j.judgment_id))
        FROM {} j JOIN {} i ON i.id = j.incident_id WHERE i.definition->>'scenario_id' = %s""").format(
        tx.table("incident_judgment"), tx.table("incident")), (scenario_id,))
    if judgment_refs:
        raise ApiError("policy_unresolved", "신고별 관제 판단의 근거 사진과 분석 이력을 보존해야 하므로 삭제할 수 없습니다.",
                       fields={"incident_judgments": judgment_refs})

    photos = tx.execute(sql.SQL("""SELECT id, object_key, experiment_manifest_key FROM {}
        WHERE scenario_id = %s ORDER BY id FOR UPDATE""").format(tx.table("photo")),
        (scenario_id,)).fetchall()
    photo_ids = [row[0] for row in photos]
    # 같은 도로를 건드리는 다른 시나리오 삭제와 줄을 선 뒤에 지울 결과와 복원 대상을 정한다(§416).
    _lock_roads(tx, scenario_id)
    result_ids = [row[0] for row in tx.execute(sql.SQL(
        "SELECT id FROM {} WHERE photo_id = ANY(%s) ORDER BY id").format(
        tx.table("analysis_result")), (photo_ids,)).fetchall()]
    job_ids = [row[0] for row in tx.execute(sql.SQL(
        "SELECT id FROM {} WHERE photo_id = ANY(%s) ORDER BY id").format(
        tx.table("analysis_job")), (photo_ids,)).fetchall()]
    changed_roads = _revert_road_status(tx, result_ids)

    # 교체 전 사진·manifest는 photo_revision에만 남으므로 이력을 지우기 전에 함께 모은다.
    # 같은 파일이 여러 버전에 걸쳐 있으면 한 번만 센다(장부·정리·deleted.objects가 같은 목록).
    revision_keys = [row[0] for row in tx.execute(sql.SQL("""SELECT object_key FROM {}
        WHERE photo_id = ANY(%s) UNION SELECT experiment_manifest_key FROM {}
        WHERE photo_id = ANY(%s)""").format(tx.table("photo_revision"), tx.table("photo_revision")),
        (photo_ids, photo_ids)).fetchall()]
    object_keys = sorted({thumbnail_key, *(key for row in photos for key in row[1:]),
                          *revision_keys} - {None})
    tx.execute(sql.SQL("""UPDATE {} SET state = 'discarded', reason_code = 'scenario_deleted',
        updated_at = clock_timestamp() WHERE object_key = ANY(%s) AND state = 'linked'""").format(
        tx.table("storage_object")), (object_keys,))

    deleted = {}
    deleted["analysis_results"] = tx.execute(sql.SQL("DELETE FROM {} WHERE id = ANY(%s)").format(
        tx.table("analysis_result")), (result_ids,)).rowcount
    tx.execute(sql.SQL("DELETE FROM {} WHERE analysis_job_id = ANY(%s)").format(
        tx.table("analysis_job_vehicle")), (job_ids,))
    deleted["analysis_jobs"] = tx.execute(sql.SQL("DELETE FROM {} WHERE id = ANY(%s)").format(
        tx.table("analysis_job")), (job_ids,)).rowcount
    tx.execute(sql.SQL("DELETE FROM {} WHERE photo_id = ANY(%s)").format(
        tx.table("photo_revision")), (photo_ids,))
    deleted["photos"] = tx.execute(sql.SQL("DELETE FROM {} WHERE id = ANY(%s)").format(
        tx.table("photo")), (photo_ids,)).rowcount
    deleted["virtual_cameras"] = tx.execute(sql.SQL("DELETE FROM {} WHERE scenario_id = %s").format(
        tx.table("virtual_camera")), (scenario_id,)).rowcount
    tx.execute(sql.SQL("DELETE FROM {} WHERE id = %s").format(tx.table("scenario")), (scenario_id,))
    if deleted["photos"] != len(photo_ids) or deleted["analysis_results"] != len(result_ids):
        raise RuntimeError("scenario deletion removed a different number of rows than it locked")

    deleted_at = datetime.now(UTC)
    name = f"시나리오 {ordinal}"
    tx.execute(sql.SQL("""INSERT INTO {} (id, scenario_id, scenario_name, deleted_at, deleted_by,
        virtual_camera_count, photo_count, analysis_job_count, analysis_result_count,
        object_count, changed_roads) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""").format(
        tx.table("scenario_deletion")),
        (f"scenario-deletion-{uuid.uuid4().hex}", scenario_id, name, deleted_at, actor_id,
         deleted["virtual_cameras"], deleted["photos"], deleted["analysis_jobs"],
         deleted["analysis_results"], len(object_keys), Jsonb(changed_roads)))
    body = {
        "scenario_id": scenario_id, "name": name, "deleted_at": _utc(deleted_at),
        "deleted": {**deleted, "objects": len(object_keys)},
        "changed_roads": changed_roads,
    }
    return body, object_keys
