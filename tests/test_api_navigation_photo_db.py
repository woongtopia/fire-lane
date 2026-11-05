"""게시된 사진 분석 뒤 경로 조회가 현재 도로 상태를 읽는 PostgreSQL 회귀 검사.

test_api_postgres의 일회용 firelane_api_test_* DB와 실제 마이그레이션을 재사용한다.
사진·분석 행은 이 연결 경계만 검증하도록 합성 값으로 넣는다.
"""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import psycopg
from fastapi.testclient import TestClient

from firelane_api.testing import MemoryObjectStore

# tools/test_api_postgres.py has the same module name; load the tests/ fixture explicitly.
_spec = importlib.util.spec_from_file_location(
    "_navigation_photo_pg_support", Path(__file__).with_name("test_api_postgres.py"))
assert _spec is not None and _spec.loader is not None
support = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = support
_spec.loader.exec_module(support)
pg_database = support.pg_database


def _publish_one_simulation_result(pg) -> None:
    with psycopg.connect(pg.admin_dsn) as admin:
        admin.execute("""INSERT INTO simulation.road_node (id, longitude, latitude)
            VALUES ('node-start', 126.9, 35.1), ('node-end', 126.901, 35.101)""")
        admin.execute("""INSERT INTO simulation.road_segment
            (id, name, from_node_id, to_node_id, length_m, direction,
             reference_width_m, source_ref)
            VALUES ('road-current', '합성 도로', 'node-start', 'node-end', 12.5, 'both',
                    3.2, 'segments.geojson sha256:' || repeat('a', 64))""")
        admin.execute("""INSERT INTO simulation.vehicle_profile
            (id, name, input_width_m, width_basis, source_ref)
            VALUES (%s, '합성 펌프차', 2.5, 'unknown', 'synthetic-test')""",
                      (support.TEAM_VEHICLE,))
        admin.execute("""INSERT INTO simulation.road_status
            (road_segment_id, vehicle_profile_id, observation_state)
            VALUES ('road-current', %s, 'missing')""", (support.TEAM_VEHICLE,))
        admin.execute("""INSERT INTO simulation.photo
            (id, version, road_segment_id, camera_id, source_kind, label, received_at, updated_at,
             created_by, updated_by, object_key, media_type, size_bytes, sha256,
             image_width, image_height, image_orientation, masking_status, privacy_review_ref,
             scenario_id, scene_version, experiment_manifest_key, storage_status, retention_until)
            VALUES ('photo-current', 1, 'road-current', 'CCTV-synthetic', 'simulation', '', now(),
                    now(), 'test', 'test', 'simulation/photo/synthetic-current', 'image/png', 1,
                    repeat('b', 64), 1, 1, 1, 'not_required', 'synthetic-review', 'scenario-test',
                    'scene-test', 'simulation/manifest/synthetic-current', 'available',
                    now() + interval '5 days')""")
        admin.execute("""INSERT INTO simulation.analysis_job
            (id, client_run_id, requested_by, photo_id, road_segment_id, config_id,
             vehicle_profile_id, input_sequence, publish_base_version, status)
            VALUES ('job-current', 'run-current', 'operator-a', 'photo-current',
                    'road-current', 'cfg-segformer-b0-corridor-v1', %s, 1, 0,
                    'succeeded')""", (support.TEAM_VEHICLE,))
        admin.execute("""INSERT INTO simulation.analysis_result
            (id, analysis_job_id, photo_id, config_id, vehicle_profile_id,
             status, publication_status, raw_free_width_m, free_width_m,
             vehicle_width_m, margin_m, color, passage_deduction_state,
             vehicle_width_state, road_status_version)
            VALUES ('result-current', 'job-current', 'photo-current',
                    'cfg-segformer-b0-corridor-v1', %s, 'succeeded', 'published',
                    3.2, 2.9, 2.5, 0.4, 'green', 'applied', 'confirmed', 1)""",
                      (support.TEAM_VEHICLE,))
        admin.execute("""UPDATE simulation.road_status
            SET version = 1, latest_input_sequence = 1, observation_state = 'current',
                analysis_result_id = 'result-current'
            WHERE road_segment_id = 'road-current' AND vehicle_profile_id = %s""",
                      (support.TEAM_VEHICLE,))


def test_published_photo_analysis_allows_route_query_and_catalog_config(pg_database):
    _publish_one_simulation_result(pg_database)
    headers = {"Authorization": "Bearer synthetic-http-token", "X-Dataset-Id": "simulation"}
    with TestClient(support.route_app(pg_database, MemoryObjectStore())) as client:
        catalog = client.get("/api/v1/catalog", headers=headers)
        assert catalog.status_code == 200, catalog.text
        assert catalog.json()["analysis_configs"] == [{
            "id": "cfg-segformer-b2-corridor-v1",
            "algorithm_version": "segformer-b2-corridor-v1",
            "passage_deduction_m": 0.3,
            "yellow_upper_m": 0.3,
        }, {
            # SegFormer + DaCUP 설정(DECISIONS §396). 기존 설정과 차감·노랑 상한이 같다.
            "id": "cfg-segformer-b2-dacup-corridor-v1",
            "algorithm_version": "segformer-b2-dacup-woinpaint-corridor-v1",
            "passage_deduction_m": 0.3,
            "yellow_upper_m": 0.3,
        }]

        session = client.post("/api/v1/control-sessions", json={},
                              headers={**headers, "Idempotency-Key": "session-current"})
        assert session.status_code == 201, session.text
        body = {
            "control_session_id": session.json()["session_id"],
            "origin_node_id": "node-start", "destination_node_id": "node-end",
            "vehicle_profile_id": support.TEAM_VEHICLE,
            "analysis_job_id": None,
            "expected_road_versions": [{"road_segment_id": "road-current", "version": 1}],
        }
        accepted = client.post("/api/v1/route-queries", json=body,
                               headers={**headers, "Idempotency-Key": "route-current"})
        assert accepted.status_code == 202, accepted.text
        result = client.get(accepted.json()["status_path"], headers=headers)
        assert result.status_code == 200, result.text
        assert (result.json()["job_status"], result.json()["route_status"]) == (
            "completed", "available")
        [step] = result.json()["candidates"][0]["segments"]
        assert (step["road_segment_id"], step["analysis_state"], step["snapshot_color"],
                step["analysis_result_id"], step["road_status_version"],
                step["effective_passability"]) == (
            "road-current", "succeeded", "green", "result-current", 1, "passable")

        # 작업 ID가 실제로 존재해도 선택적 경로-분석 연결은 아직 구현되지 않았다.
        linked = client.post("/api/v1/route-queries", json={**body, "analysis_job_id": "job-current"},
                             headers={**headers, "Idempotency-Key": "route-linked-current"})
        assert (linked.status_code, linked.json()["error"]["code"]) == (404, "not_found")

    with psycopg.connect(pg_database.admin_dsn) as admin:
        assert admin.execute("""SELECT analysis_result_id, analysis_state, snapshot_color
            FROM simulation.route_segment""").fetchall() == [
            ("result-current", "succeeded", "green")]
