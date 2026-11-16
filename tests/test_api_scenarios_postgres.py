"""시험 전용 PostgreSQL에서 시나리오 보관·조회·재전송·실패 보상을 검증한다.

별도 FIRELANE_API_TEST_* DSN이 없으면 건너뛴다. PNG는 합성이며, 메모리 저장소와 임시 폴더를 쓴다.
이 검사를 실제 팀 서버·S3·브라우저 장면 복원 검수로 보고하지 않는다.
"""
from __future__ import annotations

import hashlib
import io
import json
import logging
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from pathlib import Path

import psycopg
import pytest
import segment_photo
from fastapi.testclient import TestClient
from PIL import Image
from psycopg import sql

from contracts.navigation import TEAM_VEHICLE_WIDTHS_M
from contracts.navigation import TEMPORARY_VEHICLE_ID as VEHICLE_ID
from firelane_api import audit, capture_requests
from firelane_api.analysis_runtime import WidthEstimate
from firelane_api.app import create_app
from firelane_api.features import photos as photo_routes
from firelane_api.features.scenarios import read_router, write_router
from firelane_api.idempotency import ScopedTransaction
from firelane_api.local_store import MARKER_NAME, LocalObjectStore
from firelane_api.navigation_db import PostgresNavigationSource
from firelane_api.photo_analysis_service import CONFIG_ID, PhotoAnalysisService
from firelane_api.reads import PostgresReadExecutor
from firelane_api.storage import ObjectStorage
from firelane_api.testing import MemoryObjectStore
from tests.test_api_postgres import (
    HTTP_HEADERS,
    PHOTO_TABLES,
    ROAD_TABLES,
    ROUTE_TABLES,
    context,
    executor,
    operator_registry,
    pg_database,  # noqa: F401 — 모듈마다 독립 스키마를 만드는 기존 안전 fixture.
)
from tests.test_api_scenarios import (
    DOCUMENT_LIMIT,
    HEADERS,
    THUMBNAIL_LIMIT,
    changed_document,
    scenario_document,
    thumbnail,
    upload,
)


@pytest.fixture(scope="module")
def scenario_database(pg_database):  # noqa: F811
    # 공통 fixture가 시나리오 migration까지 적용하므로 중복 생성하지 않는다.
    return pg_database


@pytest.fixture
def scenario_pg(scenario_database):
    with psycopg.connect(scenario_database.admin_dsn) as admin:
        for schema in ("real", "simulation"):
            # route_query 등 기존 표도 공통 객체 장부를 참조하므로 같은 문장에서 비운다.
            tables = ("scenario_deletion", "virtual_camera", "scenario", "capture_request",
                      "manual_judgment", *PHOTO_TABLES, *ROUTE_TABLES, *ROAD_TABLES,
                      "storage_object", "api_request")
            admin.execute(sql.SQL("TRUNCATE TABLE {} RESTART IDENTITY").format(
                sql.SQL(", ").join(sql.Identifier(schema, table)
                                   for table in tables)))
    return scenario_database


def scenario_app(pg, store=None):
    store = store or MemoryObjectStore(versioned=True)
    storage = ObjectStorage(store=store, connection_factory=lambda: psycopg.connect(pg.api_dsn),
                            max_bytes={"photo": THUMBNAIL_LIMIT, "manifest": DOCUMENT_LIMIT},
                            privacy_verifier=lambda *_: True)
    app = create_app(token_registry=operator_registry(), object_storage=storage,
                     idempotency_executor=executor(pg),
                     read_executor=PostgresReadExecutor(lambda: psycopg.connect(pg.api_dsn)),
                     feature_routers=[read_router, write_router])
    return app, store


def test_save_replay_roundtrip_and_no_gis_photo_pollution(scenario_pg):
    app, store = scenario_app(scenario_pg)
    with TestClient(app) as client:
        response = upload(client, key="save-scene")
        assert response.status_code == 201, response.text
        saved = response.json()
        assert saved["name"] == "시나리오 1"
        assert saved["scene_fingerprint"] == "a" * 64
        assert saved["summary"] == {"object_count": 1, "virtual_camera_count": 1,
                                     "period": "evening", "weather": "snow"}
        assert saved["created_at"].endswith("Z")
        assert set(saved) == {"scenario_id", "name", "created_at", "scene_fingerprint",
                              "summary", "content_path", "thumbnail_path"}
        assert upload(client, key="save-scene").json() == saved
        assert len(store.objects) == 1, "재전송은 미리보기 객체를 다시 저장하지 않는다."
        document = client.get(saved["content_path"], headers=HEADERS)
        assert document.status_code == 200, document.text
        assert document.json() == scenario_document()
        preview = client.get(saved["thumbnail_path"], headers=HEADERS)
        assert preview.status_code == 200
        assert preview.content == thumbnail()
        assert preview.headers["content-type"] == "image/png"
        assert preview.headers["cache-control"] == "private, no-store"
        assert upload(client, key="save-scene", document=changed_document()).status_code == 409
        assert upload(client, key="save-scene", content=thumbnail(color="blue")).status_code == 409
        assert len(store.objects) == 1
        assert client.get(saved["content_path"], headers={}).status_code == 401
        assert client.get(saved["thumbnail_path"], headers=HTTP_HEADERS).status_code == 403
        assert client.get(saved["content_path"], headers=HTTP_HEADERS).status_code == 403
        listing = client.get("/api/v1/scenarios", headers=HEADERS)
        assert listing.json() == {"items": [saved], "next_cursor": None}
        for hidden in ("object_key", "created_by", "private-preview", "private-scene",
                       "Authorization", "placements", "synthetic-http-token"):
            assert hidden not in listing.text
    with psycopg.connect(scenario_pg.admin_dsn) as admin:
        assert admin.execute("SELECT created_by FROM simulation.scenario").fetchall() == [("operator-a",)]
        assert admin.execute("SELECT count(*) FROM simulation.photo").fetchone() == (0,)
        assert admin.execute("SELECT count(*) FROM real.scenario").fetchone() == (0,)
        assert admin.execute("SELECT state FROM simulation.storage_object").fetchall() == [("linked",)]


@pytest.mark.parametrize("cleanup_fails", [False, True], ids=["delete", "cleanup-retry"])
def test_delete_removes_local_file_and_reconciles_failed_cleanup(
    scenario_pg, tmp_path, monkeypatch, caplog, cleanup_fails,
):
    """실제 임시 PNG를 지우며, 주입한 파일 삭제 거절은 장부에 남겨 기존 재처리로 복구한다."""
    (tmp_path / MARKER_NAME).touch()
    app, _ = scenario_app(scenario_pg, store=LocalObjectStore(tmp_path))
    with TestClient(app) as client:
        saved = upload(client, key="local-save")
        assert saved.status_code == 201, saved.text
        item = saved.json()
        with psycopg.connect(scenario_pg.admin_dsn) as admin:
            [(object_key, state)] = admin.execute(
                "SELECT object_key, state FROM simulation.storage_object").fetchall()
        object_path = tmp_path / object_key
        assert state == "linked" and object_path.read_bytes() == thumbnail()
        url = f"/api/v1/scenarios/{item['scenario_id']}"
        headers = {**HEADERS, "Idempotency-Key": "local-delete"}
        unlink = Path.unlink

        def deny_object_unlink(path, *args, **kwargs):
            if path == object_path:
                raise PermissionError("synthetic local object deletion denial")
            return unlink(path, *args, **kwargs)

        with monkeypatch.context() as blocked:
            if cleanup_fails:
                blocked.setattr(Path, "unlink", deny_object_unlink)
            with caplog.at_level(logging.INFO, logger=audit.AUDIT_LOGGER):
                removed = client.delete(url, headers=headers)
        assert removed.status_code == 200, removed.text
        assert removed.json()["deleted"]["objects"] == 1
        assert object_path.exists() is cleanup_fails
        replay = client.delete(url, headers=headers)
        assert replay.status_code == 200 and replay.json() == removed.json()
        assert client.get("/api/v1/scenarios", headers=HEADERS).json() == {"items": [], "next_cursor": None}
        assert client.get(item["thumbnail_path"], headers=HEADERS).status_code == 404
        with psycopg.connect(scenario_pg.admin_dsn) as admin:
            assert admin.execute("SELECT count(*) FROM simulation.scenario").fetchone() == (0,)
            assert admin.execute("SELECT count(*) FROM simulation.scenario_deletion").fetchone() == (1,)
            [ledger] = admin.execute("""SELECT state, reason_code, cleanup_attempts
                FROM simulation.storage_object""").fetchall()
        expected = ("cleanup_failed", "delete_failed", 1) if cleanup_fails else (
            "discarded", "scenario_deleted", 1)
        assert ledger == expected
        [event] = [record.getMessage() for record in caplog.records
                   if record.name == audit.AUDIT_LOGGER and "event=scenario_deletion" in record.getMessage()]
        assert f"files_failed={int(cleanup_fails)}" in event
        assert f"outcome={'cleanup_incomplete' if cleanup_fails else 'succeeded'}" in event
        if cleanup_fails:
            # 같은 삭제 응답의 재전송은 파일을 재정리하지 않는다. 기존 장부 재처리가 맡는다.
            assert object_path.read_bytes() == thumbnail()
            assert app.state.object_storage.reconcile(
                "simulation", older_than=timedelta(microseconds=1), limit=1) == {"discarded": 1}
            with psycopg.connect(scenario_pg.admin_dsn) as admin:
                assert admin.execute("""SELECT state, reason_code, cleanup_attempts
                    FROM simulation.storage_object""").fetchall() == [("discarded", "orphan_reconciled", 2)]
        assert not object_path.exists()
        assert [path for path in tmp_path.rglob("*") if path.is_file()] == [tmp_path / MARKER_NAME]


def test_new_save_is_immutable_snapshot_and_pagination_is_newest_first(scenario_pg):
    app, store = scenario_app(scenario_pg)
    with TestClient(app) as client:
        first = upload(client, key="first").json()
        second = upload(client, key="second", document=changed_document()).json()
        third = upload(client, key="third").json()
        assert [row["name"] for row in (first, second, third)] == ["시나리오 1", "시나리오 2", "시나리오 3"]
        assert len({row["scenario_id"] for row in (first, second, third)}) == 3
        page = client.get("/api/v1/scenarios?limit=2", headers=HEADERS).json()
        assert page["items"] == [third, second]
        assert isinstance(page["next_cursor"], str) and page["next_cursor"]
        following = client.get("/api/v1/scenarios", headers=HEADERS,
                               params={"limit": 2, "cursor": page["next_cursor"]}).json()
        assert following == {"items": [first], "next_cursor": None}
        assert client.get(first["content_path"], headers=HEADERS).json() == scenario_document()
        assert client.get(second["content_path"], headers=HEADERS).json() == changed_document()
        assert len(store.objects) == 3
        assert client.get("/api/v1/scenarios/scenario-missing/content", headers=HEADERS).status_code == 404
        assert client.get("/api/v1/scenarios/scenario-missing/thumbnail", headers=HEADERS).status_code == 404


def test_lost_upload_response_rolls_back_and_retry_succeeds(scenario_pg):
    app, store = scenario_app(scenario_pg)
    store.fail("put", after=True)
    with TestClient(app) as client:
        failed = upload(client, key="retry-storage")
        assert failed.status_code == 503, failed.text
        assert not store.objects
        assert client.get("/api/v1/scenarios", headers=HEADERS).json() == {"items": [], "next_cursor": None}
        with psycopg.connect(scenario_pg.admin_dsn) as admin:
            assert admin.execute("SELECT count(*) FROM simulation.scenario").fetchone() == (0,)
            assert admin.execute("SELECT state FROM simulation.storage_object").fetchall() == [("discarded",)]
        response = upload(client, key="retry-storage")
        assert response.status_code == 201, response.text
        assert len(store.objects) == 1
        assert upload(client, key="retry-storage").json() == response.json()


def test_parallel_saves_have_distinct_server_names(scenario_pg):
    app, _ = scenario_app(scenario_pg)

    def save(index):
        with TestClient(app) as client:
            response = upload(client, key=f"parallel-{index}")
            assert response.status_code == 201, response.text
            return response.json()

    with ThreadPoolExecutor(max_workers=3) as pool:
        saved = list(pool.map(save, range(3)))
    assert {item["name"] for item in saved} == {"시나리오 1", "시나리오 2", "시나리오 3"}
    assert len({item["scenario_id"] for item in saved}) == 3


def test_runtime_roles_cannot_mutate_saved_rows(scenario_pg):
    app, _ = scenario_app(scenario_pg)
    with TestClient(app) as client:
        response = upload(client, key="immutable")
        assert response.status_code == 201, response.text
    with psycopg.connect(scenario_pg.api_dsn, autocommit=True) as api:
        # 저장본은 고치지 못한다. 삭제 권한은 시나리오 전체 삭제(09 §2.1)를 위해 API 계정에 있다.
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            api.execute("UPDATE simulation.scenario SET created_at=statement_timestamp()")
    with psycopg.connect(scenario_pg.readonly_dsn, autocommit=True) as readonly:
        assert readonly.execute("SELECT count(*) FROM simulation.scenario").fetchone() == (1,)
        for statement in ("DELETE FROM simulation.scenario", "DELETE FROM simulation.virtual_camera",
                          "INSERT INTO simulation.scenario_deletion (id) VALUES ('x')"):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                readonly.execute(statement)


# ── 가상 CCTV 등록·시나리오별 조회·전체 삭제(09 §2.1, #370) ─────────────────────

CAMERA_ID = "CCTV-synthetic"
ROAD_A = "DM-synthetic-a"
ROAD_B = "DM-synthetic-b"
ROAD_SOURCE_REF = "segments.geojson sha256:" + "a" * 64
VIRTUAL = {"camera_id": "virtual-cctv-session-1-7", "display_number": 1,
           "longitude": 126.92676, "latitude": 35.14899, "heading_deg": 90.0,
           "road_segment_id": ROAD_A}


def seed_roads(pg):
    with psycopg.connect(pg.admin_dsn) as admin:
        admin.execute("INSERT INTO simulation.road_node (id) VALUES ('n-a'), ('n-b'), ('n-c')")
        # source_ref는 서버 경로 계산이 도로망 한 판인지 확인하는 값이다(합성 해시).
        admin.execute("""INSERT INTO simulation.road_segment
            (id, from_node_id, to_node_id, length_m, direction, reference_width_m, source_ref)
            VALUES (%s, 'n-a', 'n-b', 10, 'both', 6.2, %s), (%s, 'n-b', 'n-c', 12, 'both', 5.0, %s)""",
            (ROAD_A, ROAD_SOURCE_REF, ROAD_B, ROAD_SOURCE_REF))
        for vehicle, width in TEAM_VEHICLE_WIDTHS_M.items():
            admin.execute("""INSERT INTO simulation.vehicle_profile
                (id, name, input_width_m, width_basis) VALUES (%s, 'Synthetic pumper', %s, 'unknown')""",
                (vehicle, width))
            for road in (ROAD_A, ROAD_B):
                admin.execute("""INSERT INTO simulation.road_status
                    (road_segment_id, vehicle_profile_id, observation_state)
                    VALUES (%s, %s, 'missing')""", (road, vehicle))


def full_app(pg, widths: dict[str, float | None], comparer=None):
    """사진·분석·도로 상태·시나리오 라우터를 모두 꽂은 앱. 분석기는 사진 sha256별 고정 폭을 돌려준다.

    폭이 None인 사진은 폭 산출 실패(unavailable)다. comparer를 주면 같은 CCTV 기준 사진 비교를 바꾼다.
    """
    store = MemoryObjectStore(versioned=True)
    factory = lambda: psycopg.connect(pg.api_dsn)  # noqa: E731
    storage = ObjectStorage(store=store, connection_factory=factory,
                            max_bytes={"photo": THUMBNAIL_LIMIT, "manifest": DOCUMENT_LIMIT},
                            privacy_verifier=lambda *_: True)

    def analyze(data, reference_width_m, *, model_dir=None):
        width = widths[hashlib.sha256(data).hexdigest()]
        if width is None:
            return WidthEstimate("unavailable", None, None, "synthetic missing")
        preview = segment_photo.build_preview(
            {"sha256": hashlib.sha256(data).hexdigest(), "width": 8, "height": 6},
            [13] * 24 + [0] * 24, 0.01)
        return WidthEstimate("estimated", width, 0.5, "synthetic corridor", preview)

    extra = {"comparer": comparer} if comparer is not None else {}
    service = PhotoAnalysisService(factory, storage, analyzer=analyze, **extra)
    app = create_app(token_registry=operator_registry(), object_storage=storage,
                     idempotency_executor=executor(pg), read_executor=PostgresReadExecutor(factory),
                     photo_analysis_service=service, photo_camera_ids=frozenset({CAMERA_ID}))
    return app, store


def photo_png(color) -> bytes:
    output = io.BytesIO()
    Image.new("RGB", (8, 6), color).save(output, format="PNG")
    return output.getvalue()


def register_photo(client, *, key, png, scenario_id, camera_id, road_id):
    info = {"road_segment_id": road_id, "camera_id": camera_id, "source_kind": "simulation",
            "captured_at": "2026-11-05T01:00:00Z", "masking_status": "not_required",
            "privacy_review_ref": "simulation-test", "scenario_id": scenario_id,
            "scene_version": "capture-v1"}
    return client.post("/api/v1/photos", headers={**HEADERS, "Idempotency-Key": key},
                       data={"metadata": json.dumps(info)},
                       files={"file": ("capture.png", png, "image/png"),
                              "experiment_manifest": ("m.json", b'{"expected_result":{"color":"green"}}',
                                                      "application/json")})


def request_analysis(client, *, key, photo_id):
    return client.post("/api/v1/analysis-jobs", headers={**HEADERS, "Idempotency-Key": key}, json={
        "client_run_id": key, "photo_id": photo_id, "config_id": CONFIG_ID,
        "vehicle_profile_id": VEHICLE_ID})


def analysis_job(client, *, key, photo_id):
    requested = request_analysis(client, key=key, photo_id=photo_id)
    assert requested.status_code == 202, requested.text
    return client.get(f"/api/v1/analysis-jobs/{requested.json()['job_id']}", headers=HEADERS).json()


def analyze_photo(client, *, key, photo_id):
    job = analysis_job(client, key=key, photo_id=photo_id)
    assert job["status"] == "succeeded", job
    assert job["result"]["publication_status"] == "published", job
    return job["result"]


def replace_file(client, *, key, photo_id, png, scenario_id, camera_id, road_id):
    """PUT /photos로 파일을 바꾼다. 이전 파일은 photo_revision에만 남는다."""
    info = {"road_segment_id": road_id, "camera_id": camera_id, "source_kind": "simulation",
            "captured_at": "2026-11-05T01:00:00Z", "masking_status": "not_required",
            "privacy_review_ref": "simulation-test", "scenario_id": scenario_id,
            "scene_version": "capture-v1", "expected_version": 1}
    return client.put(f"/api/v1/photos/{photo_id}", headers={**HEADERS, "Idempotency-Key": key},
                      data={"metadata": json.dumps(info)},
                      files={"file": ("capture.png", png, "image/png")})


def wait_for_lock_waiter(pg, timeout=5.0) -> bool:
    """이 시험 DB에서 조언 잠금을 기다리는 세션이 생길 때까지 기다린다(동시 요청 순서 고정용)."""
    deadline = time.monotonic() + timeout
    with psycopg.connect(pg.admin_dsn, autocommit=True) as admin:
        while time.monotonic() < deadline:
            waiting = admin.execute("""SELECT count(*) FROM pg_locks l JOIN pg_database d ON d.oid = l.database
                WHERE l.locktype = 'advisory' AND NOT l.granted AND d.datname = current_database()""").fetchone()[0]
            if waiting:
                return True
            time.sleep(0.02)
    return False


def road_status(client, *, road, scenario_id=None, vehicle=VEHICLE_ID, dataset="simulation"):
    params = {"vehicle_profile_id": vehicle, "road_segment_id": road}
    if scenario_id is not None:
        params["scenario_id"] = scenario_id
    response = client.get("/api/v1/roads/status", headers={**HEADERS, "X-Dataset-Id": dataset}, params=params)
    assert response.status_code == 200, response.text
    [item] = response.json()["items"]
    return item


def test_virtual_camera_registration_is_scoped_to_one_scenario(scenario_pg):
    seed_roads(scenario_pg)
    app, _ = full_app(scenario_pg, {})
    with TestClient(app) as client:
        first = upload(client, key="save-1").json()["scenario_id"]
        second = upload(client, key="save-2").json()["scenario_id"]
        path = f"/api/v1/scenarios/{first}/virtual-cameras"
        created = client.post(path, headers={**HEADERS, "Idempotency-Key": "cam-1"}, json=VIRTUAL)
        assert created.status_code == 201, created.text
        item = created.json()
        assert item["display_name"] == "가상 CCTV 1" and item["camera_id"] == VIRTUAL["camera_id"]
        assert item["scenario_id"] == first and item["road_segment_id"] == ROAD_A
        assert set(item) == {"camera_id", "scenario_id", "display_name", "display_number", "longitude",
                             "latitude", "heading_deg", "road_segment_id", "created_at"}
        # 같은 키 재전송은 같은 응답, 다른 키로 같은 값은 기존 등록(200)이다.
        assert client.post(path, headers={**HEADERS, "Idempotency-Key": "cam-1"}, json=VIRTUAL).json() == item
        again = client.post(path, headers={**HEADERS, "Idempotency-Key": "cam-1b"}, json=VIRTUAL)
        assert (again.status_code, again.json()) == (200, item)
        # 옮긴 CCTV는 새 ID여야 한다. 같은 ID·다른 위치는 409다.
        moved = client.post(path, headers={**HEADERS, "Idempotency-Key": "cam-2"},
                            json={**VIRTUAL, "longitude": 126.93})
        assert (moved.status_code, moved.json()["error"]["code"]) == (409, "version_conflict")
        taken = client.post(path, headers={**HEADERS, "Idempotency-Key": "cam-3"},
                            json={**VIRTUAL, "camera_id": "virtual-cctv-session-1-8"})
        assert (taken.status_code, taken.json()["error"]["code"]) == (409, "version_conflict")
        bad_road = client.post(path, headers={**HEADERS, "Idempotency-Key": "cam-4"},
                               json={**VIRTUAL, "camera_id": "virtual-cctv-session-1-8",
                                     "display_number": 2, "road_segment_id": "DM-missing"})
        assert (bad_road.status_code, bad_road.json()["error"]["code"]) == (422, "invalid_input")
        no_road = client.post(path, headers={**HEADERS, "Idempotency-Key": "cam-5"},
                              json={**VIRTUAL, "camera_id": "virtual-cctv-session-1-8",
                                    "display_number": 2, "road_segment_id": None})
        assert no_road.status_code == 201, no_road.text
        unknown = client.post("/api/v1/scenarios/scenario-missing/virtual-cameras",
                              headers={**HEADERS, "Idempotency-Key": "cam-6"}, json=VIRTUAL)
        assert unknown.status_code == 404
        # 다른 시나리오는 같은 카메라 ID를 다시 등록할 수 있다(장면 재저장).
        other = client.post(f"/api/v1/scenarios/{second}/virtual-cameras",
                            headers={**HEADERS, "Idempotency-Key": "cam-7"}, json=VIRTUAL)
        assert other.status_code == 201, other.text
        listing = client.get(path, headers=HEADERS).json()
        assert [row["camera_id"] for row in listing["items"]] == [
            VIRTUAL["camera_id"], "virtual-cctv-session-1-8"] and listing["next_cursor"] is None
        assert [row["display_name"] for row in listing["items"]] == ["가상 CCTV 1", "가상 CCTV 2"]
        assert len(client.get(f"/api/v1/scenarios/{second}/virtual-cameras", headers=HEADERS).json()["items"]) == 1
        assert client.get(path, headers=HTTP_HEADERS).status_code == 403
        assert client.get("/api/v1/scenarios/scenario-missing/virtual-cameras", headers=HEADERS).status_code == 404
        assert "operator-a" not in listing and "created_by" not in json.dumps(listing)
    with psycopg.connect(scenario_pg.admin_dsn) as admin:
        assert admin.execute("SELECT count(*) FROM simulation.virtual_camera").fetchone() == (3,)
        assert admin.execute("SELECT count(*) FROM real.virtual_camera").fetchone() == (0,)


def test_scenario_photos_status_and_full_delete_restore_previous_result(scenario_pg, caplog):
    seed_roads(scenario_pg)
    png_a, png_b = photo_png("red"), photo_png("blue")
    app, store = full_app(scenario_pg, {hashlib.sha256(png_a).hexdigest(): 4.0,
                                        hashlib.sha256(png_b).hexdigest(): 2.0})
    with TestClient(app) as client:
        scenario_a = upload(client, key="save-a").json()["scenario_id"]
        scenario_b = upload(client, key="save-b", document=changed_document()).json()["scenario_id"]
        cameras = f"/api/v1/scenarios/{scenario_a}/virtual-cameras"
        assert client.post(cameras, headers={**HEADERS, "Idempotency-Key": "cam-a"}, json=VIRTUAL).status_code == 201
        # 등록되지 않은 시나리오의 가상 CCTV 사진은 받지 않는다.
        rejected = register_photo(client, key="photo-x", png=png_a, scenario_id=scenario_b,
                                  camera_id=VIRTUAL["camera_id"], road_id=ROAD_A)
        assert (rejected.status_code, rejected.json()["error"]["code"]) == (422, "invalid_input")
        photo_a = register_photo(client, key="photo-a", png=png_a, scenario_id=scenario_a,
                                 camera_id=VIRTUAL["camera_id"], road_id=ROAD_A)
        assert photo_a.status_code == 201, photo_a.text
        photo_b = register_photo(client, key="photo-b", png=png_b, scenario_id=scenario_b,
                                 camera_id=CAMERA_ID, road_id=ROAD_A)
        assert photo_b.status_code == 201, photo_b.text
        result_a = analyze_photo(client, key="job-a", photo_id=photo_a.json()["photo_id"])
        result_b = analyze_photo(client, key="job-b", photo_id=photo_b.json()["photo_id"])
        assert (result_a["road_status_version"], result_b["road_status_version"]) == (1, 2)

        # 공통 현재본은 B, 시나리오별 조회는 각자의 결과만 본다.
        current = road_status(client, road=ROAD_A)
        assert (current["analysis_result_id"], current["raw_free_width_m"]) == (result_b["analysis_result_id"], 2.0)
        by_a = road_status(client, road=ROAD_A, scenario_id=scenario_a)
        assert (by_a["observation_state"], by_a["analysis_result_id"], by_a["raw_free_width_m"],
                by_a["version"]) == ("current", result_a["analysis_result_id"], 4.0, 2)
        by_b = road_status(client, road=ROAD_A, scenario_id=scenario_b)
        assert (by_b["analysis_result_id"], by_b["ai_color"]) == (result_b["analysis_result_id"], "red")
        assert road_status(client, road=ROAD_B, scenario_id=scenario_a)["observation_state"] == "missing"
        other = road_status(client, road=ROAD_A, scenario_id="scenario-none")
        assert (other["observation_state"], other["analysis_result_id"]) == ("missing", None)
        on_real = client.get("/api/v1/roads/status", headers={**HEADERS, "X-Dataset-Id": "real"},
                             params={"vehicle_profile_id": VEHICLE_ID, "scenario_id": scenario_a})
        assert on_real.status_code == 422 and "query.scenario_id" in on_real.json()["error"]["fields"]
        # 시나리오별 사진 목록과 가상 CCTV 사진 조회.
        photos_a = client.get("/api/v1/photos", headers=HEADERS, params={"scenario_id": scenario_a}).json()
        assert [row["photo_id"] for row in photos_a["items"]] == [photo_a.json()["photo_id"]]
        by_camera = client.get("/api/v1/photos", headers=HEADERS, params={"camera_id": VIRTUAL["camera_id"]}).json()
        assert [row["camera_id"] for row in by_camera["items"]] == [VIRTUAL["camera_id"]]
        objects_before = len(store.objects)

        # B 삭제: 공통 현재본이 A의 결과로 돌아가고 바뀐 도로가 응답에 담긴다.
        with caplog.at_level(logging.INFO, logger=audit.AUDIT_LOGGER):
            removed = client.delete(f"/api/v1/scenarios/{scenario_b}",
                                    headers={**HEADERS, "Idempotency-Key": "del-b"})
        assert removed.status_code == 200, removed.text
        # 삭제 사건은 어느 시나리오를 지웠고 파일 정리가 끝났는지 남긴다(허용 키 밖이면 dropped).
        [event] = [record.getMessage() for record in caplog.records
                   if record.name == audit.AUDIT_LOGGER and "event=scenario_deletion" in record.getMessage()]
        assert f"scenario_id={scenario_b}" in event and "outcome=succeeded" in event
        assert "count=3" in event and "files_failed=0" in event and "dropped" not in event
        body = removed.json()
        assert body["scenario_id"] == scenario_b and body["name"] == "시나리오 2"
        assert body["deleted"] == {"analysis_results": 2, "analysis_jobs": 1, "photos": 1,
                                   "virtual_cameras": 0, "objects": 3}
        changed = {(row["road_segment_id"], row["vehicle_profile_id"]): row for row in body["changed_roads"]}
        assert set(changed) == {(ROAD_A, vehicle) for vehicle in TEAM_VEHICLE_WIDTHS_M}
        assert (changed[(ROAD_A, VEHICLE_ID)]["analysis_result_id"], changed[(ROAD_A, VEHICLE_ID)]["version"],
                changed[(ROAD_A, VEHICLE_ID)]["raw_free_width_m"]) == (result_a["analysis_result_id"], 3, 4.0)
        assert client.delete(f"/api/v1/scenarios/{scenario_b}", headers={**HEADERS, "Idempotency-Key": "del-b"}).json() == body
        again = client.delete(f"/api/v1/scenarios/{scenario_b}", headers={**HEADERS, "Idempotency-Key": "del-b2"})
        assert again.status_code == 404
        assert road_status(client, road=ROAD_A) == changed[(ROAD_A, VEHICLE_ID)]
        # 서버 경로 계산도 이전 게시 결과로 되돌린 도로를 현재본으로 읽는다(DECISIONS §411).
        with psycopg.connect(scenario_pg.api_dsn) as connection:
            snapshot = PostgresNavigationSource(lambda: connection).snapshot(
                ScopedTransaction(connection, context(dataset="simulation")), VEHICLE_ID)
        states = {state.road_segment_id: state for state in snapshot.states}
        assert (states[ROAD_A].analysis_state, states[ROAD_A].analysis_result_id, states[ROAD_A].version) == (
            "succeeded", result_a["analysis_result_id"], 3)
        assert client.get(f"/api/v1/photos/{photo_b.json()['photo_id']}", headers=HEADERS).status_code == 404
        assert client.get(f"/api/v1/scenarios/{scenario_b}/content", headers=HEADERS).status_code == 404
        assert client.get(f"/api/v1/analysis-results/{result_b['analysis_result_id']}/segmentation",
                          headers=HEADERS).status_code == 404
        assert len(store.objects) == objects_before - 3, "사진·manifest·미리보기 파일을 지운다."
        assert client.get(f"/api/v1/analysis-results/{result_a['analysis_result_id']}/segmentation",
                          headers=HEADERS).status_code == 200
        assert [row["scenario_id"] for row in client.get("/api/v1/scenarios", headers=HEADERS).json()["items"]] == [scenario_a]

        # A까지 지우면 도로는 missing으로 돌아간다.
        removed_a = client.delete(f"/api/v1/scenarios/{scenario_a}", headers={**HEADERS, "Idempotency-Key": "del-a"}).json()
        assert removed_a["deleted"]["virtual_cameras"] == 1 and removed_a["deleted"]["photos"] == 1
        missing = road_status(client, road=ROAD_A)
        assert (missing["observation_state"], missing["version"], missing["analysis_result_id"]) == ("missing", 4, None)
        assert client.get(cameras, headers=HEADERS).status_code == 404
    with psycopg.connect(scenario_pg.admin_dsn) as admin:
        assert admin.execute("""SELECT scenario_name, photo_count, analysis_result_count, object_count,
            deleted_by, jsonb_array_length(changed_roads) FROM simulation.scenario_deletion
            ORDER BY deleted_at""").fetchall() == [("시나리오 2", 1, 2, 3, "operator-a", 2),
                                                   ("시나리오 1", 1, 2, 3, "operator-a", 2)]
        for table in ("photo", "photo_revision", "analysis_job", "analysis_result", "virtual_camera", "scenario"):
            assert admin.execute(f"SELECT count(*) FROM simulation.{table}").fetchone() == (0,), table
        assert admin.execute("SELECT state, reason_code FROM simulation.storage_object").fetchall() == [
            ("discarded", "scenario_deleted")] * 6
        assert admin.execute("""SELECT road_segment_id, observation_state, version FROM simulation.road_status
            WHERE vehicle_profile_id = %s ORDER BY road_segment_id""", (VEHICLE_ID,)).fetchall() == [
            (ROAD_A, "missing", 4), (ROAD_B, "missing", 0)]


def test_delete_refuses_running_analysis_and_active_capture(scenario_pg):
    seed_roads(scenario_pg)
    png_a = photo_png("green")
    app, _ = full_app(scenario_pg, {hashlib.sha256(png_a).hexdigest(): 4.0})
    with TestClient(app) as client:
        scenario = upload(client, key="save").json()["scenario_id"]
        photo = register_photo(client, key="photo", png=png_a, scenario_id=scenario,
                               camera_id=CAMERA_ID, road_id=ROAD_A).json()["photo_id"]
        result = analyze_photo(client, key="job", photo_id=photo)
        headers = {**HEADERS, "Idempotency-Key": "del-1"}
        with psycopg.connect(scenario_pg.admin_dsn) as admin:
            admin.execute("""INSERT INTO simulation.analysis_job (id, client_run_id, requested_by, photo_id,
                road_segment_id, config_id, vehicle_profile_id, input_sequence, publish_base_version, status)
                VALUES ('job-busy', 'run-busy', 'operator-a', %s, %s, %s, %s, 9, 1, 'queued')""",
                (photo, ROAD_A, CONFIG_ID, VEHICLE_ID))
        busy = client.delete(f"/api/v1/scenarios/{scenario}", headers=headers)
        assert (busy.status_code, busy.json()["error"]["code"]) == (409, "job_not_ready")
        with psycopg.connect(scenario_pg.admin_dsn) as admin:
            admin.execute("DELETE FROM simulation.analysis_job WHERE id = 'job-busy'")
            admin.execute("""INSERT INTO simulation.capture_request (id, context_id, executor_tab_id, scenario_id,
                destination_lon, destination_lat, radius_m, camera_ids, vehicle_profile_id, config_id,
                requested_by, status, version, items, created_at, updated_at, expires_at)
                VALUES ('cap-1', 'ctx-1', 'tab-demo-1', %s, 126.9, 35.1, 150, '["CCTV-synthetic"]',
                %s, %s, 'operator-a', 'pending', 1, '[]', statement_timestamp(), statement_timestamp(),
                statement_timestamp() + interval '120 seconds')""", (scenario, VEHICLE_ID, CONFIG_ID))
        capturing = client.delete(f"/api/v1/scenarios/{scenario}", headers={**headers, "Idempotency-Key": "del-2"})
        assert (capturing.status_code, capturing.json()["error"]["code"]) == (409, "job_not_ready")
        with psycopg.connect(scenario_pg.admin_dsn) as admin:
            admin.execute("UPDATE simulation.capture_request SET status = 'cancelled' WHERE id = 'cap-1'")
        # 아직 지우지 않았으므로 사진·결과는 그대로다.
        assert client.get(f"/api/v1/photos/{photo}", headers=HEADERS).status_code == 200
        assert road_status(client, road=ROAD_A)["analysis_result_id"] == result["analysis_result_id"]
        done = client.delete(f"/api/v1/scenarios/{scenario}", headers={**headers, "Idempotency-Key": "del-3"})
        assert done.status_code == 200, done.text
        assert road_status(client, road=ROAD_A)["observation_state"] == "missing"


def test_delete_sends_active_judgment_to_review_and_scenario_view_keeps_its_own(scenario_pg):
    # 관제자 판단(DECISIONS §410)과의 연결(DECISIONS §411). 판단 행은 시험 준비로 직접 넣는다.
    seed_roads(scenario_pg)
    png_a, png_b = photo_png("olive"), photo_png("navy")
    app, _ = full_app(scenario_pg, {hashlib.sha256(png_a).hexdigest(): 4.0,
                                    hashlib.sha256(png_b).hexdigest(): 2.0})
    with TestClient(app) as client:
        scenario_a = upload(client, key="save-a").json()["scenario_id"]
        scenario_b = upload(client, key="save-b", document=changed_document()).json()["scenario_id"]
        photo_a = register_photo(client, key="photo-a", png=png_a, scenario_id=scenario_a,
                                 camera_id=CAMERA_ID, road_id=ROAD_A).json()["photo_id"]
        photo_b = register_photo(client, key="photo-b", png=png_b, scenario_id=scenario_b,
                                 camera_id=CAMERA_ID, road_id=ROAD_A).json()["photo_id"]
        result_a = analyze_photo(client, key="job-a", photo_id=photo_a)
        result_b = analyze_photo(client, key="job-b", photo_id=photo_b)
        judgment_id = "judgment-" + "1" * 32
        with psycopg.connect(scenario_pg.admin_dsn) as admin:
            admin.execute("""INSERT INTO simulation.manual_judgment (id, road_segment_id, vehicle_profile_id,
                based_on_analysis_result_id, based_on_status_version, decision, reason, evidence_ref,
                observation_scope, expires_at, actor_id, created_at, status)
                VALUES (%s, %s, %s, %s, 2, 'passable', '현장 확인', 'synthetic-evidence', '전 구간',
                statement_timestamp() + interval '1 hour', 'reviewer-a', statement_timestamp(), 'active')""",
                (judgment_id, ROAD_A, VEHICLE_ID, result_b["analysis_result_id"]))
            admin.execute("""UPDATE simulation.road_status SET active_manual_judgment_id = %s
                WHERE road_segment_id = %s AND vehicle_profile_id = %s""", (judgment_id, ROAD_A, VEHICLE_ID))
        current = road_status(client, road=ROAD_A)
        assert (current["manual_judgment"]["judgment_id"], current["effective_passability"]) == (
            judgment_id, "passable")
        # 시나리오별 조회는 그 시나리오 결과를 보고 내린 판단만 붙인다.
        assert road_status(client, road=ROAD_A, scenario_id=scenario_b)["manual_judgment"]["judgment_id"] == judgment_id
        by_a = road_status(client, road=ROAD_A, scenario_id=scenario_a)
        assert (by_a["analysis_result_id"], by_a["manual_judgment"], by_a["effective_passability"]) == (
            result_a["analysis_result_id"], None, "passable")
        removed = client.delete(f"/api/v1/scenarios/{scenario_b}", headers={**HEADERS, "Idempotency-Key": "del-b"})
        assert removed.status_code == 200, removed.text
        [changed] = [row for row in removed.json()["changed_roads"] if row["vehicle_profile_id"] == VEHICLE_ID]
        assert (changed["analysis_result_id"], changed["manual_judgment"]) == (result_a["analysis_result_id"], None)
        assert road_status(client, road=ROAD_A)["manual_judgment"] is None
    with psycopg.connect(scenario_pg.admin_dsn) as admin:
        assert admin.execute("SELECT status, review_reason FROM simulation.manual_judgment").fetchall() == [
            ("needs_review", "new_observation")]
        assert admin.execute("""SELECT active_manual_judgment_id FROM simulation.road_status
            WHERE road_segment_id = %s AND vehicle_profile_id = %s""", (ROAD_A, VEHICLE_ID)).fetchone() == (None,)


# ── PR #414 리뷰 반영(DECISIONS §412) ────────────────────────────────────────

def always_changed(reference, current):
    """기준 사진과 달라졌다고 보고 다시 재게 한다(장면 변경)."""
    return {"action": "measure", "code": "changed"}


@pytest.mark.parametrize("stored_format", ["current", "legacy"])
def test_failed_remeasure_is_missing_in_both_views_and_after_deleting_a_newer_scenario(scenario_pg, stored_format):
    """성공 → 장면 변경 → 재측정 실패면 공통·시나리오 조회 모두 미확인이고, 삭제 뒤 복원도 되살리지 않는다.

    legacy는 11/5 수정 전 코드가 저장한 형식이다. 그때는 관측을 비운 실패도 analysis_failed로 남았다.
    실패 뒤 새로 성공한 결과는 두 형식 모두 정상으로 current가 된다(DECISIONS §412).
    """
    seed_roads(scenario_pg)
    png_ok, png_fail, png_other, png_new = (photo_png("lime"), photo_png("maroon"), photo_png("silver"),
                                            photo_png("navy"))
    app, _ = full_app(scenario_pg, {hashlib.sha256(png_ok).hexdigest(): 4.0,
                                    hashlib.sha256(png_fail).hexdigest(): None,
                                    hashlib.sha256(png_other).hexdigest(): 2.0,
                                    hashlib.sha256(png_new).hexdigest(): 4.5}, comparer=always_changed)
    with TestClient(app) as client:
        scenario_a = upload(client, key="save-a").json()["scenario_id"]
        scenario_b = upload(client, key="save-b", document=changed_document()).json()["scenario_id"]

        def photo(key, png, scenario):
            registered = register_photo(client, key=key, png=png, scenario_id=scenario,
                                        camera_id=CAMERA_ID, road_id=ROAD_A)
            assert registered.status_code == 201, registered.text
            return registered.json()["photo_id"]

        passed = analyze_photo(client, key="job-ok", photo_id=photo("photo-ok", png_ok, scenario_a))
        assert passed["color"] == "green"
        failed = analysis_job(client, key="job-fail", photo_id=photo("photo-fail", png_fail, scenario_a))
        assert failed["status"] == "failed", failed
        assert (failed["result"]["publication_status"], failed["result"]["publication_reason_code"]) == (
            "history_only", "observation_cleared")
        if stored_format == "legacy":
            # 수정 전 코드가 남긴 기록과 같게 사유만 analysis_failed로 되돌린다(운영 DB가 아닌 시험 DB).
            with psycopg.connect(scenario_pg.admin_dsn) as admin:
                rewritten = admin.execute("""UPDATE simulation.analysis_result
                    SET publication_reason_code = 'analysis_failed'
                    WHERE publication_reason_code = 'observation_cleared'""").rowcount
            assert rewritten == len(TEAM_VEHICLE_WIDTHS_M)
            assert client.get(f"/api/v1/analysis-jobs/{failed['job_id']}",
                              headers=HEADERS).json()["result"]["publication_reason_code"] == "analysis_failed"
        for view in (road_status(client, road=ROAD_A), road_status(client, road=ROAD_A, scenario_id=scenario_a)):
            assert (view["observation_state"], view["analysis_result_id"], view["effective_passability"],
                    view["version"]) == ("missing", None, "review_required", 2)

        # 다른 시나리오의 새 성공이 공통 현재본이 되어도 A의 최신 관측은 여전히 실패다.
        newer = analyze_photo(client, key="job-other", photo_id=photo("photo-other", png_other, scenario_b))
        assert road_status(client, road=ROAD_A)["analysis_result_id"] == newer["analysis_result_id"]
        assert road_status(client, road=ROAD_A, scenario_id=scenario_a)["observation_state"] == "missing"

        # B를 지우면 남은 최신 관측(A의 실패)으로 되돌린다. 그보다 오래된 A의 성공을 되살리지 않는다.
        removed = client.delete(f"/api/v1/scenarios/{scenario_b}", headers={**HEADERS, "Idempotency-Key": "del-b"})
        assert removed.status_code == 200, removed.text
        [changed] = [row for row in removed.json()["changed_roads"] if row["vehicle_profile_id"] == VEHICLE_ID]
        assert (changed["observation_state"], changed["analysis_result_id"], changed["version"]) == (
            "missing", None, 4)
        for view in (road_status(client, road=ROAD_A), road_status(client, road=ROAD_A, scenario_id=scenario_a)):
            assert (view["observation_state"], view["effective_passability"]) == ("missing", "review_required")

        # 실패 뒤 A에서 다시 잰 성공은 두 조회 모두 정상 current다.
        recovered = analyze_photo(client, key="job-new", photo_id=photo("photo-new", png_new, scenario_a))
        for view in (road_status(client, road=ROAD_A), road_status(client, road=ROAD_A, scenario_id=scenario_a)):
            assert (view["observation_state"], view["analysis_result_id"], view["ai_color"],
                    view["effective_passability"], view["version"]) == (
                "current", recovered["analysis_result_id"], "green", "passable", 5)


def test_failure_that_kept_the_road_status_does_not_hide_the_scenario_success(scenario_pg):
    """기준 사진이 없는 CCTV의 실패는 도로 상태를 바꾸지 않는다(observation_kept). 과거 성공은 그대로 현재다."""
    seed_roads(scenario_pg)
    png_ok, png_fail = photo_png("lime"), photo_png("maroon")
    app, _ = full_app(scenario_pg, {hashlib.sha256(png_ok).hexdigest(): 4.0,
                                    hashlib.sha256(png_fail).hexdigest(): None})
    with TestClient(app) as client:
        scenario = upload(client, key="save").json()["scenario_id"]
        cameras = f"/api/v1/scenarios/{scenario}/virtual-cameras"
        assert client.post(cameras, headers={**HEADERS, "Idempotency-Key": "cam"}, json=VIRTUAL).status_code == 201
        passed = analyze_photo(client, key="job-ok", photo_id=register_photo(
            client, key="photo-ok", png=png_ok, scenario_id=scenario, camera_id=CAMERA_ID,
            road_id=ROAD_A).json()["photo_id"])
        # 다른 CCTV(가상 CCTV)의 첫 사진이라 비교할 기준이 없다.
        failed = analysis_job(client, key="job-fail", photo_id=register_photo(
            client, key="photo-fail", png=png_fail, scenario_id=scenario, camera_id=VIRTUAL["camera_id"],
            road_id=ROAD_A).json()["photo_id"])
        assert (failed["status"], failed["result"]["publication_reason_code"]) == ("failed", "observation_kept")
        for view in (road_status(client, road=ROAD_A), road_status(client, road=ROAD_A, scenario_id=scenario)):
            assert (view["observation_state"], view["analysis_result_id"], view["effective_passability"]) == (
                "current", passed["analysis_result_id"], "passable")


def test_delete_after_file_replacement_discards_every_revision_file_once(scenario_pg, caplog):
    seed_roads(scenario_pg)
    png_v1, png_v2 = photo_png("purple"), photo_png("orange")
    app, store = full_app(scenario_pg, {})
    with TestClient(app) as client:
        scenario = upload(client, key="save").json()["scenario_id"]
        photo = register_photo(client, key="photo-v1", png=png_v1, scenario_id=scenario,
                               camera_id=CAMERA_ID, road_id=ROAD_A).json()["photo_id"]
        replaced = replace_file(client, key="photo-v2", photo_id=photo, png=png_v2, scenario_id=scenario,
                                camera_id=CAMERA_ID, road_id=ROAD_A)
        assert (replaced.status_code, replaced.json()["version"]) == (200, 2), replaced.text
        # 미리보기 + v1 사진 + v2 사진 + manifest(두 버전이 같은 파일).
        assert len(store.objects) == 4
        with caplog.at_level(logging.INFO, logger=audit.AUDIT_LOGGER):
            removed = client.delete(f"/api/v1/scenarios/{scenario}", headers={**HEADERS, "Idempotency-Key": "del"})
        assert removed.status_code == 200, removed.text
        assert removed.json()["deleted"]["photos"] == 1 and removed.json()["deleted"]["objects"] == 4
        [event] = [record.getMessage() for record in caplog.records
                   if record.name == audit.AUDIT_LOGGER and "event=scenario_deletion" in record.getMessage()]
        assert "count=4" in event and "files_failed=0" in event
        assert not store.objects, "교체 전 사진 파일도 지운다."
    with psycopg.connect(scenario_pg.admin_dsn) as admin:
        assert admin.execute("""SELECT state, reason_code, count(*) FROM simulation.storage_object
            GROUP BY state, reason_code""").fetchall() == [("discarded", "scenario_deleted", 4)]
        assert admin.execute("SELECT object_count FROM simulation.scenario_deletion").fetchone() == (4,)
        assert admin.execute("SELECT count(*) FROM simulation.photo_revision").fetchone() == (0,)


def test_expired_capture_round_does_not_block_delete(scenario_pg):
    seed_roads(scenario_pg)
    app, _ = full_app(scenario_pg, {})
    round_id = "capture-request-" + "a" * 32
    with TestClient(app) as client:
        scenario = upload(client, key="save").json()["scenario_id"]
        with psycopg.connect(scenario_pg.admin_dsn) as admin:
            admin.execute("""INSERT INTO simulation.capture_request (id, context_id, executor_tab_id, scenario_id,
                destination_lon, destination_lat, radius_m, camera_ids, vehicle_profile_id, config_id,
                requested_by, status, version, items, created_at, updated_at, expires_at)
                VALUES (%s, 'ctx-1', 'tab-demo-1', %s, 126.9, 35.1, 150, '["CCTV-synthetic"]',
                %s, %s, 'operator-a', 'pending', 1, '[]', statement_timestamp() - interval '10 minutes',
                statement_timestamp() - interval '10 minutes', statement_timestamp() - interval '1 second')""",
                (round_id, scenario, VEHICLE_ID, CONFIG_ID))
        # 저장 상태는 pending이지만 촬영 조회는 이미 expired로 보여 준다. 삭제도 같은 기준이다.
        shown = client.get(f"/api/v1/capture-requests/{round_id}", headers=HEADERS)
        assert (shown.status_code, shown.json()["status"]) == (200, "expired"), shown.text
        removed = client.delete(f"/api/v1/scenarios/{scenario}", headers={**HEADERS, "Idempotency-Key": "del"})
        assert removed.status_code == 200, removed.text
    with psycopg.connect(scenario_pg.admin_dsn) as admin:
        # 촬영 회차 이력은 지우지 않는다(09 §2.1).
        assert admin.execute("SELECT status FROM simulation.capture_request").fetchall() == [("pending",)]


def pause_once(original, entered, waited, pg):
    """처음 한 번만, 상대 요청이 같은 시나리오 잠금을 기다릴 때까지 멈춘 뒤 원래 함수를 부른다."""
    def paused(*args, **kwargs):
        if not entered.is_set():
            entered.set()
            waited.append(wait_for_lock_waiter(pg))
        return original(*args, **kwargs)
    return paused


def run_both(first_name, first, second, entered):
    """first를 먼저 보내고, 그 요청이 멈춘 지점(entered)에 닿은 뒤 second를 보낸다."""
    def late():
        assert entered.wait(10), f"{first_name} 요청이 멈춤 지점에 닿지 않았다."
        return second()

    pool = ThreadPoolExecutor(max_workers=2)
    futures = pool.submit(first), pool.submit(late)
    pool.shutdown(wait=False)  # 결과는 호출 쪽이 순서대로 기다린다.
    return futures


@pytest.mark.parametrize("first", ["delete", "analysis"])
def test_delete_and_analysis_admission_share_the_scenario_lock(scenario_pg, monkeypatch, first):
    """삭제가 먼저면 뒤의 접수는 404, 접수가 먼저면 삭제가 그 작업을 보고 409다. 접수 작업이 사라지지 않는다."""
    seed_roads(scenario_pg)
    png = photo_png("teal")
    app, _ = full_app(scenario_pg, {hashlib.sha256(png).hexdigest(): 4.0})
    release = threading.Event()
    analyzer = app.state.photo_analysis_service._analyzer

    def slow_analyzer(*args, **kwargs):
        release.wait(10)  # 삭제 응답을 받을 때까지 작업을 running으로 둔다.
        return analyzer(*args, **kwargs)

    app.state.photo_analysis_service._analyzer = slow_analyzer
    with TestClient(app) as client:
        scenario = upload(client, key="save").json()["scenario_id"]
        photo = register_photo(client, key="photo", png=png, scenario_id=scenario,
                               camera_id=CAMERA_ID, road_id=ROAD_A).json()["photo_id"]
    entered, waited = threading.Event(), []
    if first == "delete":
        monkeypatch.setattr(capture_requests, "count_active_for_scenario", pause_once(
            capture_requests.count_active_for_scenario, entered, waited, scenario_pg))
    else:
        monkeypatch.setattr(PhotoAnalysisService, "_retire_jobs", staticmethod(pause_once(
            PhotoAnalysisService._retire_jobs, entered, waited, scenario_pg)))

    def delete():
        with TestClient(app) as client:
            return client.delete(f"/api/v1/scenarios/{scenario}", headers={**HEADERS, "Idempotency-Key": "del"})

    def enqueue():
        with TestClient(app) as client:
            return request_analysis(client, key="job-race", photo_id=photo)

    pair = run_both(first, *((delete, enqueue) if first == "delete" else (enqueue, delete)), entered)
    removed = pair[0 if first == "delete" else 1].result(timeout=30)
    release.set()
    requested = pair[1 if first == "delete" else 0].result(timeout=30)
    assert waited == [True], "상대 요청이 같은 시나리오 잠금을 기다렸다."
    with TestClient(app) as client:
        if first == "delete":
            assert removed.status_code == 200, removed.text
            assert (requested.status_code, requested.json()["error"]["code"]) == (404, "not_found")
        else:
            assert (removed.status_code, removed.json()["error"]["code"]) == (409, "job_not_ready")
            assert requested.status_code == 202, requested.text
            job = client.get(f"/api/v1/analysis-jobs/{requested.json()['job_id']}", headers=HEADERS)
            assert (job.status_code, job.json()["status"]) == (200, "succeeded"), job.text
    with psycopg.connect(scenario_pg.admin_dsn) as admin:
        jobs = admin.execute("SELECT count(*) FROM simulation.analysis_job").fetchone()[0]
        photos = admin.execute("SELECT count(*) FROM simulation.photo").fetchone()[0]
    assert (jobs, photos) == ((0, 0) if first == "delete" else (1, 1))


@pytest.mark.parametrize("first", ["delete", "upload"])
def test_delete_and_virtual_camera_upload_share_the_scenario_lock(scenario_pg, monkeypatch, first):
    """삭제가 먼저면 뒤의 사진 등록은 404, 등록이 먼저면 삭제가 그 사진까지 지운다. 지운 시나리오에 사진이 남지 않는다."""
    seed_roads(scenario_pg)
    app, store = full_app(scenario_pg, {})
    with TestClient(app) as client:
        scenario = upload(client, key="save").json()["scenario_id"]
        cameras = f"/api/v1/scenarios/{scenario}/virtual-cameras"
        assert client.post(cameras, headers={**HEADERS, "Idempotency-Key": "cam"}, json=VIRTUAL).status_code == 201
    entered, waited = threading.Event(), []
    if first == "delete":
        monkeypatch.setattr(capture_requests, "count_active_for_scenario", pause_once(
            capture_requests.count_active_for_scenario, entered, waited, scenario_pg))
    else:
        # 등록이 가상 CCTV를 확인한 직후(도로 폭 조회)에 멈춘다. 리뷰에서 지적한 지점이다.
        monkeypatch.setattr(photo_routes, "_road_width", pause_once(
            photo_routes._road_width, entered, waited, scenario_pg))

    def delete():
        with TestClient(app) as client:
            return client.delete(f"/api/v1/scenarios/{scenario}", headers={**HEADERS, "Idempotency-Key": "del"})

    def register():
        with TestClient(app) as client:
            return register_photo(client, key="photo-race", png=photo_png("gold"), scenario_id=scenario,
                                  camera_id=VIRTUAL["camera_id"], road_id=ROAD_A)

    pair = run_both(first, *((delete, register) if first == "delete" else (register, delete)), entered)
    first_reply, second_reply = pair[0].result(timeout=30), pair[1].result(timeout=30)
    removed, registered = (first_reply, second_reply) if first == "delete" else (second_reply, first_reply)
    assert waited == [True], "상대 요청이 같은 시나리오 잠금을 기다렸다."
    assert removed.status_code == 200, removed.text
    if first == "delete":
        assert (registered.status_code, registered.json()["error"]["code"]) == (404, "not_found")
        assert removed.json()["deleted"]["photos"] == 0
    else:
        assert registered.status_code == 201, registered.text
        assert removed.json()["deleted"]["photos"] == 1
    with psycopg.connect(scenario_pg.admin_dsn) as admin:
        assert admin.execute("SELECT count(*) FROM simulation.photo").fetchone() == (0,)
        assert admin.execute("SELECT count(*) FROM simulation.storage_object WHERE state = 'linked'").fetchone() == (0,)
    assert not store.objects


# ── PR #414 재리뷰 반영(DECISIONS §416) ──────────────────────────────────────

def test_delete_restores_a_road_the_deleted_scenario_failure_had_cleared(scenario_pg):
    """B의 재측정 실패가 비운 도로는 B를 지우면 남아 있는 A의 초록 결과로 돌아온다.

    도로 B는 A 자신의 실패가 먼저 비운 도로다. B의 실패를 지워도 남은 최신 관측이 A의 실패라
    그대로 missing이고, 버전·변경 목록을 건드리지 않는다(DECISIONS §416).
    """
    seed_roads(scenario_pg)
    pngs = {name: photo_png(color) for name, color in (
        ("a-ok", "lime"), ("b-ok", "silver"), ("b-fail", "maroon"),
        ("a2-ok", "navy"), ("a2-fail", "teal"), ("b2-fail", "olive"))}
    widths = {"a-ok": 4.0, "b-ok": 2.0, "b-fail": None, "a2-ok": 4.5, "a2-fail": None, "b2-fail": None}
    app, _ = full_app(scenario_pg, {hashlib.sha256(pngs[name]).hexdigest(): width
                                    for name, width in widths.items()}, comparer=always_changed)
    with TestClient(app) as client:
        scenario_a = upload(client, key="save-a").json()["scenario_id"]
        scenario_b = upload(client, key="save-b", document=changed_document()).json()["scenario_id"]

        def photo(name, scenario, road):
            registered = register_photo(client, key=f"photo-{name}", png=pngs[name], scenario_id=scenario,
                                        camera_id=CAMERA_ID, road_id=road)
            assert registered.status_code == 201, registered.text
            return registered.json()["photo_id"]

        def failed_and_cleared(key, photo_id):
            job = analysis_job(client, key=key, photo_id=photo_id)
            assert (job["status"], job["result"]["publication_reason_code"]) == ("failed", "observation_cleared"), job

        # 도로 A: A 초록 → B 성공(현재본 교체) → B 재측정 실패(관측 비움, 현재본 없음).
        passed = analyze_photo(client, key="job-a-ok", photo_id=photo("a-ok", scenario_a, ROAD_A))
        assert passed["color"] == "green"
        analyze_photo(client, key="job-b-ok", photo_id=photo("b-ok", scenario_b, ROAD_A))
        failed_and_cleared("job-b-fail", photo("b-fail", scenario_b, ROAD_A))
        before = road_status(client, road=ROAD_A)
        assert (before["observation_state"], before["analysis_result_id"], before["version"]) == ("missing", None, 3)
        # 도로 B: A 성공 → A 실패(관측 비움) → B 실패(이미 missing이라 바뀌지 않음).
        analyze_photo(client, key="job-a2-ok", photo_id=photo("a2-ok", scenario_a, ROAD_B))
        failed_and_cleared("job-a2-fail", photo("a2-fail", scenario_a, ROAD_B))
        failed_and_cleared("job-b2-fail", photo("b2-fail", scenario_b, ROAD_B))
        assert (road_status(client, road=ROAD_B)["observation_state"], road_status(client, road=ROAD_B)["version"]) == (
            "missing", 2)

        removed = client.delete(f"/api/v1/scenarios/{scenario_b}", headers={**HEADERS, "Idempotency-Key": "del-b"})
        assert removed.status_code == 200, removed.text
        changed = {row["road_segment_id"]: row for row in removed.json()["changed_roads"]
                   if row["vehicle_profile_id"] == VEHICLE_ID}
        assert set(changed) == {ROAD_A}, "남은 최신 관측도 실패인 도로 B는 그대로라 변경 목록에 없다."
        assert (changed[ROAD_A]["observation_state"], changed[ROAD_A]["analysis_result_id"],
                changed[ROAD_A]["ai_color"], changed[ROAD_A]["version"]) == (
            "current", passed["analysis_result_id"], "green", 4)
        for view in (road_status(client, road=ROAD_A), road_status(client, road=ROAD_A, scenario_id=scenario_a)):
            assert (view["observation_state"], view["analysis_result_id"], view["effective_passability"]) == (
                "current", passed["analysis_result_id"], "passable")
        after = road_status(client, road=ROAD_B)
        assert (after["observation_state"], after["analysis_result_id"], after["version"]) == ("missing", None, 2)


def test_capture_round_for_a_deleted_scenario_is_rejected_at_admission(scenario_pg):
    """삭제가 끝난 시나리오로는 촬영 회차를 만들지 않는다(404). 다음 회차를 막는 회차가 남지 않는다."""
    seed_roads(scenario_pg)
    app, _ = full_app(scenario_pg, {})
    with TestClient(app) as client:
        deleted = upload(client, key="save-a").json()["scenario_id"]
        kept = upload(client, key="save-b", document=changed_document()).json()["scenario_id"]
        removed = client.delete(f"/api/v1/scenarios/{deleted}", headers={**HEADERS, "Idempotency-Key": "del"})
        assert removed.status_code == 200, removed.text

        def request_round(key, scenario):
            return client.post("/api/v1/capture-requests", headers={**HEADERS, "Idempotency-Key": key}, json={
                "context_id": str(uuid.uuid4()), "executor_tab_id": "tab-demo-1", "scenario_id": scenario,
                "destination": {"lon": 126.92676, "lat": 35.14899}, "radius_m": 150,
                "camera_ids": [CAMERA_ID], "vehicle_profile_id": VEHICLE_ID, "config_id": CONFIG_ID})

        rejected = request_round("round-deleted", deleted)
        assert (rejected.status_code, rejected.json()["error"]["code"]) == (404, "not_found"), rejected.text
        accepted = request_round("round-kept", kept)
        assert (accepted.status_code, accepted.json()["status"]) == (201, "pending"), accepted.text
    with psycopg.connect(scenario_pg.admin_dsn) as admin:
        assert admin.execute("SELECT scenario_id, status FROM simulation.capture_request").fetchall() == [
            (kept, "pending")]


def wait_for_row_lock_waiter(pg, timeout=5.0) -> bool:
    """이 시험 DB에서 행 잠금(조언 잠금이 아닌)을 기다리는 세션이 생길 때까지 기다린다."""
    deadline = time.monotonic() + timeout
    with psycopg.connect(pg.admin_dsn, autocommit=True) as admin:
        while time.monotonic() < deadline:
            waiting = admin.execute("""SELECT count(*) FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'
                  AND wait_event <> 'advisory'""").fetchone()[0]
            if waiting:
                return True
            time.sleep(0.02)
    return False


@pytest.mark.parametrize("first", ["a_locks_first", "b_restores_first"])
def test_concurrent_deletes_sharing_a_road_both_succeed_and_leave_missing(scenario_pg, monkeypatch, first):
    """같은 도로에 A·B 결과가 있고 B가 현재본일 때 둘을 동시에 지워도 둘 다 200이고 도로는 missing이다.

    a_locks_first: A가 도로 상태 행을 잠근 채 삭제를 진행하고 B는 그 잠금을 기다린 뒤 missing으로 되돌린다.
    b_restores_first: A가 도로를 잠그기 전에 B가 삭제·복원(현재본 → A의 결과)을 끝낸다. 수정 전에는 이
    순서에서 A가 복원을 보지 못한 채 자기 결과를 지우다 외래 키 오류로 500이 났다(DECISIONS §416).
    """
    # 모듈 맨 위에서 import하면 features 패키지보다 먼저 읽혀 순환 import가 난다(features.scenarios가 이 모듈을 쓴다).
    from firelane_api import scenario_deletion

    seed_roads(scenario_pg)
    png_a, png_b = photo_png("gold"), photo_png("indigo")
    app, _ = full_app(scenario_pg, {hashlib.sha256(png_a).hexdigest(): 4.0,
                                    hashlib.sha256(png_b).hexdigest(): 2.0})
    with TestClient(app) as client:
        scenario_a = upload(client, key="save-a").json()["scenario_id"]
        scenario_b = upload(client, key="save-b", document=changed_document()).json()["scenario_id"]
        result_a = analyze_photo(client, key="job-a", photo_id=register_photo(
            client, key="photo-a", png=png_a, scenario_id=scenario_a, camera_id=CAMERA_ID,
            road_id=ROAD_A).json()["photo_id"])
        result_b = analyze_photo(client, key="job-b", photo_id=register_photo(
            client, key="photo-b", png=png_b, scenario_id=scenario_b, camera_id=CAMERA_ID,
            road_id=ROAD_A).json()["photo_id"])
        assert road_status(client, road=ROAD_A)["analysis_result_id"] == result_b["analysis_result_id"]

    def delete(scenario, key):
        with TestClient(app) as client:
            return client.delete(f"/api/v1/scenarios/{scenario}", headers={**HEADERS, "Idempotency-Key": key})

    entered = threading.Event()
    if first == "a_locks_first":
        # A가 도로를 잠그고 자기 결과를 지운 뒤 삭제 기록 직전(_utc)에 멈춰, B가 그 행 잠금을 기다리는지 본다.
        waited = []
        original_utc = scenario_deletion._utc

        def paused_utc(*args, **kwargs):
            if not entered.is_set():
                entered.set()
                waited.append(wait_for_row_lock_waiter(scenario_pg))
            return original_utc(*args, **kwargs)

        monkeypatch.setattr(scenario_deletion, "_utc", paused_utc)
        pair = run_both("delete-a", lambda: delete(scenario_a, "del-a"), lambda: delete(scenario_b, "del-b"), entered)
        removed_a, removed_b = pair[0].result(timeout=30), pair[1].result(timeout=30)
        assert waited == [True], "B 삭제가 A가 잠근 도로 상태 행을 기다렸다."
    else:
        # A가 도로를 잠그기 직전에 멈추고, 그동안 B의 삭제·복원을 끝낸다.
        done = threading.Event()
        original_lock = scenario_deletion._lock_roads

        def paused_lock(*args, **kwargs):
            if not entered.is_set():
                entered.set()
                assert done.wait(30), "B 삭제가 끝나지 않았다."
            return original_lock(*args, **kwargs)

        def delete_b():
            try:
                return delete(scenario_b, "del-b")
            finally:
                done.set()

        monkeypatch.setattr(scenario_deletion, "_lock_roads", paused_lock)
        pair = run_both("delete-a", lambda: delete(scenario_a, "del-a"), delete_b, entered)
        removed_a, removed_b = pair[0].result(timeout=30), pair[1].result(timeout=30)

    assert removed_a.status_code == 200, removed_a.text
    assert removed_b.status_code == 200, removed_b.text
    changed_a = [row for row in removed_a.json()["changed_roads"] if row["vehicle_profile_id"] == VEHICLE_ID]
    [changed_b] = [row for row in removed_b.json()["changed_roads"] if row["vehicle_profile_id"] == VEHICLE_ID]
    if first == "a_locks_first":
        # A의 결과는 현재본이 아니었고, 뒤에 온 B는 남은 관측이 없어 missing으로 되돌린다.
        assert changed_a == []
        assert (changed_b["observation_state"], changed_b["analysis_result_id"], changed_b["version"]) == (
            "missing", None, 3)
    else:
        # B가 먼저 A의 결과로 복원했고(버전 3), A는 그 복원을 보고 missing으로 되돌린다(버전 4).
        assert (changed_b["observation_state"], changed_b["analysis_result_id"], changed_b["version"]) == (
            "current", result_a["analysis_result_id"], 3)
        [changed_a] = changed_a
        assert (changed_a["observation_state"], changed_a["analysis_result_id"], changed_a["version"]) == (
            "missing", None, 4)
    with TestClient(app) as client:
        final = road_status(client, road=ROAD_A)
        assert (final["observation_state"], final["analysis_result_id"], final["effective_passability"]) == (
            "missing", None, "review_required")
    with psycopg.connect(scenario_pg.admin_dsn) as admin:
        assert admin.execute("SELECT count(*) FROM simulation.analysis_result").fetchone() == (0,)
        assert admin.execute("SELECT count(*) FROM simulation.scenario").fetchone() == (0,)
        assert admin.execute("SELECT count(*) FROM simulation.scenario_deletion").fetchone() == (2,)


def capture_round_body(scenario_id, camera_ids, **values):
    return {"context_id": str(uuid.uuid4()), "executor_tab_id": "tab-demo-1", "scenario_id": scenario_id,
            "destination": {"lon": 126.92676, "lat": 35.14899}, "radius_m": 150, "camera_ids": camera_ids,
            "vehicle_profile_id": VEHICLE_ID, "config_id": CONFIG_ID} | values


def test_capture_round_takes_virtual_cameras_registered_in_its_scenario(scenario_pg):
    """이슈 #482: 도착지 촬영 회차가 그 시나리오의 가상 CCTV를 받고, 다른 시나리오의 같은 ID는 받지 않는다."""
    seed_roads(scenario_pg)
    png, other_png = photo_png("green"), photo_png("blue")
    app, _ = full_app(scenario_pg, {hashlib.sha256(png).hexdigest(): 4.0,
                                    hashlib.sha256(other_png).hexdigest(): 4.0})
    virtual = VIRTUAL["camera_id"]

    def post(key, body):
        return client.post("/api/v1/capture-requests", headers={**HEADERS, "Idempotency-Key": key}, json=body)

    def put(key, request_id, body):
        return client.put(f"/api/v1/capture-requests/{request_id}",
                          headers={**HEADERS, "Idempotency-Key": key}, json=body)

    with TestClient(app) as client:
        scenario = upload(client, key="save-1").json()["scenario_id"]
        other = upload(client, key="save-2").json()["scenario_id"]
        # 등록 전에는 가상 CCTV ID 모양이어도 받지 않는다. 대장 CCTV와 섞어 보내도 같다.
        early = post("round-early", capture_round_body(scenario, [CAMERA_ID, virtual]))
        assert (early.status_code, early.json()["error"]["code"]) == (422, "invalid_input"), early.text
        assert early.json()["error"]["fields"] == {"camera_ids": [virtual]}
        for target in (scenario, other):
            created = client.post(f"/api/v1/scenarios/{target}/virtual-cameras",
                                  headers={**HEADERS, "Idempotency-Key": f"cam-{target}"}, json=VIRTUAL)
            assert created.status_code == 201, created.text
        # 대장에 없는 일반 ID는 지금처럼 거절한다.
        unknown = post("round-unknown", capture_round_body(scenario, [virtual, "CCTV-not-listed"]))
        assert unknown.status_code == 422 and unknown.json()["error"]["fields"] == {"camera_ids": ["CCTV-not-listed"]}

        accepted = post("round-1", capture_round_body(scenario, [virtual], road_segment_ids=[ROAD_A]))
        assert accepted.status_code == 201, accepted.text
        request_id = accepted.json()["capture_request_id"]
        run = str(uuid.uuid4())
        target = {"camera_id": virtual, "direction_id": f"{virtual}:{ROAD_A}:east", "road_segment_id": ROAD_A,
                  "client_run_id": run, "analysis_status": "pending", "photo_id": None, "captured_at": None,
                  "scene_version": None, "analysis_photo_id": None, "job_id": None,
                  "analysis_result_id": None, "reason_code": None, "reason_message": None}
        claimed = put("claim", request_id, {"expected_version": 1, "executor_tab_id": "tab-demo-1",
                                            "status": "running", "items": [target]})
        assert claimed.status_code == 200, claimed.text
        assert claimed.json()["camera_ids"] == [virtual]

        # 같은 가상 CCTV ID라도 다른 시나리오에 등록한 사진은 이 회차의 사진으로 보고할 수 없다.
        foreign = register_photo(client, key="photo-other", png=other_png, scenario_id=other,
                                 camera_id=virtual, road_id=ROAD_A).json()
        seen = {"photo_id": foreign["photo_id"], "captured_at": foreign["captured_at"],
                "scene_version": foreign["scene_version"]}
        wrong = put("wrong", request_id, {"expected_version": 2, "executor_tab_id": "tab-demo-1",
                                          "status": "running", "items": [target | seen]})
        assert (wrong.status_code, wrong.json()["error"]["code"]) == (422, "invalid_input"), wrong.text
        assert wrong.json()["error"]["fields"] == {"photo_id": foreign["photo_id"]}

        photo = register_photo(client, key="photo-own", png=png, scenario_id=scenario,
                               camera_id=virtual, road_id=ROAD_A).json()
        # 분석 작업의 client_run_id는 수령 때 고정한 방향의 실행 ID와 같아야 한다.
        job = analysis_job(client, key=run, photo_id=photo["photo_id"])
        assert job["status"] == "succeeded", job
        result = job["result"]
        done = target | {"photo_id": photo["photo_id"], "captured_at": photo["captured_at"],
                         "scene_version": photo["scene_version"], "analysis_status": "succeeded",
                         "analysis_photo_id": photo["photo_id"], "job_id": job["job_id"],
                         "analysis_result_id": result["analysis_result_id"]}
        finished = put("finish", request_id, {"expected_version": 2, "executor_tab_id": "tab-demo-1",
                                              "status": "completed", "items": [done]})
        assert finished.status_code == 200, finished.text
        body = finished.json()
        assert body["status"] == "completed" and body["items"][0]["camera_id"] == virtual
        # 회차 결과는 그 시나리오의 도로 상태로 게시된다.
        assert road_status(client, road=ROAD_A, scenario_id=scenario)["analysis_result_id"] == result["analysis_result_id"]
