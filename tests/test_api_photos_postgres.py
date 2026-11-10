"""실제 PostgreSQL의 사진 버전·FK·재전송·보상. 합성 이미지와 시험 전용 DB만 사용한다."""
from __future__ import annotations

import json
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

import psycopg
import pytest
from fastapi.testclient import TestClient
from psycopg import sql

from contracts.navigation import TEAM_VEHICLE_WIDTHS_M
from contracts.navigation import TEMPORARY_VEHICLE_ID as VEHICLE_ID
from firelane_api.app import create_app
from firelane_api.features import photos as photo_routes
from firelane_api.features.photos import router, write_router
from firelane_api.idempotency import StoredResponse
from firelane_api.photo_analysis_service import CONFIG_ID, PhotoAnalysisService
from firelane_api.reads import PostgresReadExecutor
from firelane_api.storage import ObjectStorage
from firelane_api.testing import MemoryObjectStore
from tests.test_api_photos import CAMERA_ID, METADATA, image_bytes
from tests.test_api_postgres import (
    HTTP_HEADERS,
    ROAD_TABLES,
    ROUTE_TABLES,
    context,
    executor,
    operator_registry,
    pg_database,  # noqa: F401 — 공유 fixture는 이 모듈 범위에서 독립 DB 스키마를 만든다.
)
from tests.test_api_scenarios_postgres import wait_for_row_lock_waiter

# 통합 마이그레이션(DECISIONS §346)의 사진·분석 표. 공유 fixture(pg_database)가 이미 적용하므로
# 여기서 다시 올리지 않고, FK 순서대로 비우기만 한다.
PHOTO_TABLES = ("analysis_job_vehicle", "analysis_result", "analysis_job", "photo_revision", "photo")


@pytest.fixture(scope="module")
def photo_database(pg_database):  # noqa: F811
    return pg_database


@pytest.fixture
def photo_pg(photo_database):
    with psycopg.connect(photo_database.admin_dsn) as admin:
        for schema in ("real", "simulation"):
            tables = ("virtual_camera", "scenario", "manual_judgment", *PHOTO_TABLES, *ROUTE_TABLES,
                      *ROAD_TABLES, "storage_object", "api_request")
            admin.execute(sql.SQL("TRUNCATE TABLE {}").format(sql.SQL(", ").join(
                sql.Identifier(schema, table) for table in tables)))
            admin.execute(sql.SQL("INSERT INTO {} (id) VALUES ('photo-n1'), ('photo-n2')").format(
                sql.Identifier(schema, "road_node")))
            admin.execute(sql.SQL("""INSERT INTO {} (id, from_node_id, to_node_id, length_m,
                              direction, reference_width_m)
                VALUES ('road-photo-test', 'photo-n1', 'photo-n2', 5, 'both', 4.47)""").format(
                    sql.Identifier(schema, "road_segment")))
    return photo_database


def photo_app(pg, store=None):
    store = store or MemoryObjectStore(versioned=True)
    storage = ObjectStorage(store=store, connection_factory=lambda: psycopg.connect(pg.api_dsn),
                            max_bytes={"photo": 65536, "manifest": 65536},
                            privacy_verifier=lambda *_: True)
    app = create_app(token_registry=operator_registry(), object_storage=storage,
                     idempotency_executor=executor(pg),
                     read_executor=PostgresReadExecutor(lambda: psycopg.connect(pg.api_dsn)),
                     feature_routers=[router, write_router])
    app.state.photo_max_pixels = 1_000_000
    app.state.photo_camera_ids = frozenset({CAMERA_ID})
    return app, store


def save(client, *, key="create-photo", metadata=None, content=None, photo_id=None):
    files = {} if content is False else {
        "file": ("private-name.png", image_bytes() if content is None else content, "image/png")}
    payload = json.dumps(METADATA if metadata is None else metadata)
    headers = {**HTTP_HEADERS, "Idempotency-Key": key}
    if photo_id is None:
        return client.post("/api/v1/photos", headers=headers, data={"metadata": payload}, files=files)
    return client.put(f"/api/v1/photos/{photo_id}", headers=headers,
                      data={"metadata": payload}, files=files)


def test_create_replay_content_and_dataset_isolation(photo_pg):
    app, store = photo_app(photo_pg)
    with TestClient(app) as client:
        response = save(client)
        assert response.status_code == 201, response.text
        body = response.json()
        assert body["version"] == 1
        assert body["captured_at"] is None and body["captured_date"] == "2026-10-23"
        assert body["reference_width_m"] == 4.47
        assert body["image_width"] == 8 and body["image_height"] == 6
        assert "object_key" not in body and "private-name.png" not in response.text
        assert save(client).json() == body
        assert len(store.objects) == 1
        assert save(client, content=image_bytes(color="blue")).status_code == 409
        content = client.get(body["content_path"], headers=HTTP_HEADERS)
        assert content.content == image_bytes()
        assert content.headers["cache-control"] == "private, no-store"
        path = f"/api/v1/photos/{body['photo_id']}"
        assert client.get(path, headers=HTTP_HEADERS).json() == body
        isolated = {**HTTP_HEADERS, "X-Dataset-Id": "simulation"}
        assert client.get(path, headers=isolated).status_code == 404
        assert client.get(body["content_path"], headers=isolated).status_code == 404
    with psycopg.connect(photo_pg.admin_dsn) as admin:
        row = admin.execute("SELECT created_by, retention_until-received_at FROM real.photo").fetchone()
        assert row == ("operator-a", timedelta(days=5))
        assert admin.execute("SELECT count(*) FROM real.photo_revision").fetchone() == (1,)


def test_replace_keeps_original_and_conflict_does_not_upload(photo_pg):
    app, store = photo_app(photo_pg)
    with TestClient(app) as client:
        first = save(client).json()
        update = {**METADATA, "expected_version": 1, "label": "교체 설명"}
        response = save(client, key="replace", metadata=update,
                        content=image_bytes(color="blue"), photo_id=first["photo_id"])
        assert response.status_code == 200, response.text
        second = response.json()
        assert second["version"] == 2 and second["sha256"] != first["sha256"]
        assert len(store.objects) == 2
        assert client.get(first["content_path"], headers=HTTP_HEADERS).status_code == 409
        assert client.get(second["content_path"], headers=HTTP_HEADERS).content == image_bytes(color="blue")
        conflict = save(client, key="stale", metadata=update, photo_id=first["photo_id"])
        assert conflict.status_code == 409
        assert conflict.json()["error"]["code"] == "version_conflict"
        assert len(store.objects) == 2
        replay = save(client, key="replace", metadata=update,
                      content=image_bytes(color="blue"), photo_id=first["photo_id"])
        assert replay.json() == second
        with psycopg.connect(photo_pg.admin_dsn) as admin:
            rows = admin.execute("SELECT version, sha256, object_key FROM real.photo_revision ORDER BY version").fetchall()
            assert [row[:2] for row in rows] == [(1, first["sha256"]), (2, second["sha256"])]
            assert rows[0][2] != rows[1][2]


def test_metadata_edit_does_not_extend_file_retention(photo_pg):
    app, store = photo_app(photo_pg)
    with TestClient(app) as client:
        first = save(client).json()
        update = {**METADATA, "expected_version": 1, "label": "날짜 수정", "captured_date": "2026-10-22"}
        response = save(client, key="edit", metadata=update, content=False, photo_id=first["photo_id"])
        assert response.status_code == 200, response.text
        second = response.json()
        assert second["version"] == 2 and second["label"] == "날짜 수정"
        assert second["captured_at"] is None and second["captured_date"] == "2026-10-22"
        assert second["retention_until"] == first["retention_until"]
        assert second["sha256"] == first["sha256"] and len(store.objects) == 1
        update.update(expected_version=2, privacy_review_ref="changed")
        assert save(client, key="privacy-edit", metadata=update, content=False,
                    photo_id=first["photo_id"]).status_code == 422


def prepare_photo_analysis(pg, app):
    """도로 수정·분석 접수의 실제 FK와 잠금만 검사한다. 모델은 실행하지 않는다."""
    with psycopg.connect(pg.admin_dsn) as admin:
        admin.execute("""INSERT INTO real.road_segment
            (id, from_node_id, to_node_id, length_m, direction, reference_width_m)
            VALUES ('road-photo-other', 'photo-n1', 'photo-n2', 7, 'both', 5.0)""")
        for vehicle, width in TEAM_VEHICLE_WIDTHS_M.items():
            admin.execute("""INSERT INTO real.vehicle_profile (id, name, input_width_m, width_basis)
                VALUES (%s, 'Synthetic pumper', %s, 'unknown')""", (vehicle, width))
            for road in ("road-photo-test", "road-photo-other"):
                admin.execute("""INSERT INTO real.road_status
                    (road_segment_id, vehicle_profile_id, observation_state)
                    VALUES (%s, %s, 'missing')""", (road, vehicle))
    return PhotoAnalysisService(lambda: psycopg.connect(pg.api_dsn), app.state.object_storage)


def enqueue_photo(pg, service, photo_id, *, key="photo-analysis"):
    def action(tx):
        body = service.enqueue(tx, client_run_id=key, photo_id=photo_id,
                               config_id=CONFIG_ID, vehicle_profile_id=VEHICLE_ID)
        return StoredResponse(202, body, body["job_id"])

    return executor(pg).execute(context(), method="POST", path="/api/v1/analysis-jobs",
                                key=key, payload={"photo_id": photo_id}, action=action)


@pytest.mark.parametrize("status", ["queued", "succeeded", "failed"])
@pytest.mark.parametrize("with_file", [False, True])
def test_road_edit_after_analysis_is_explained_without_changing_photo(photo_pg, status, with_file):
    app, store = photo_app(photo_pg)
    service = prepare_photo_analysis(photo_pg, app)
    with TestClient(app) as client:
        first = save(client).json()
        job = enqueue_photo(photo_pg, service, first["photo_id"])
        with psycopg.connect(photo_pg.admin_dsn) as admin:
            admin.execute("UPDATE real.analysis_job SET status = %s WHERE id = %s",
                          (status, job.resource_id))
        before_puts = len([call for call in store.calls if call[0] == "put"])
        update = {**METADATA, "expected_version": 1, "road_segment_id": "road-photo-other"}
        response = save(client, key="change-road", metadata=update,
                        content=image_bytes(color="blue") if with_file else False,
                        photo_id=first["photo_id"])
        assert response.status_code == 422, response.text
        error = response.json()["error"]
        assert error["code"] == "invalid_input" and "metadata.road_segment_id" in error["fields"]
        assert "새 사진" in error["message"]
        assert client.get(f"/api/v1/photos/{first['photo_id']}", headers=HTTP_HEADERS).json() == first
        assert len(store.objects) == 1
        assert len([call for call in store.calls if call[0] == "put"]) == before_puts
        # 분석이 있어도 같은 도로의 설명·파일 수정은 기존대로 가능하다.
        same_road = save(client, key="same-road", photo_id=first["photo_id"],
                         metadata={**METADATA, "expected_version": 1, "label": "설명 수정"},
                         content=image_bytes(color="blue") if with_file else False)
        assert same_road.status_code == 200, same_road.text
    with psycopg.connect(photo_pg.admin_dsn) as admin:
        assert admin.execute("SELECT version, road_segment_id FROM real.photo_revision ORDER BY version").fetchall() == [
            (1, "road-photo-test"), (2, "road-photo-test")]


def test_road_edit_before_analysis_keeps_replay_and_uses_new_road(photo_pg):
    app, _ = photo_app(photo_pg)
    service = prepare_photo_analysis(photo_pg, app)
    with TestClient(app) as client:
        first = save(client).json()
        update = {**METADATA, "expected_version": 1, "road_segment_id": "road-photo-other"}
        changed = save(client, key="change-road", metadata=update, content=False, photo_id=first["photo_id"])
        assert changed.status_code == 200, changed.text
        assert (changed.json()["version"], changed.json()["reference_width_m"]) == (2, 5.0)
        assert save(client, key="change-road", metadata=update, content=False,
                    photo_id=first["photo_id"]).json() == changed.json()
        job = enqueue_photo(photo_pg, service, first["photo_id"])
    with psycopg.connect(photo_pg.admin_dsn) as admin:
        assert admin.execute("SELECT road_segment_id FROM real.analysis_job WHERE id = %s",
                             (job.resource_id,)).fetchone() == ("road-photo-other",)


@pytest.mark.parametrize("first_action", ["edit", "analysis"])
def test_road_edit_and_analysis_admission_share_photo_lock(photo_pg, monkeypatch, first_action):
    app, _ = photo_app(photo_pg)
    service = prepare_photo_analysis(photo_pg, app)
    with TestClient(app) as client:
        photo_id = save(client).json()["photo_id"]
    entered, release = threading.Event(), threading.Event()
    if first_action == "edit":
        original = photo_routes.get_photo

        def paused_photo(*args, **kwargs):
            row = original(*args, **kwargs)
            if kwargs.get("lock"):
                entered.set()
                assert release.wait(10)
            return row

        monkeypatch.setattr(photo_routes, "get_photo", paused_photo)
    else:
        original = service.enqueue

        def paused_enqueue(*args, **kwargs):
            result = original(*args, **kwargs)
            entered.set()
            assert release.wait(10)
            return result

        monkeypatch.setattr(service, "enqueue", paused_enqueue)

    def edit():
        with TestClient(app) as client:
            return save(client, key="change-road", photo_id=photo_id, content=False,
                        metadata={**METADATA, "expected_version": 1, "road_segment_id": "road-photo-other"})

    def analyze():
        return enqueue_photo(photo_pg, service, photo_id)

    actions = (edit, analyze) if first_action == "edit" else (analyze, edit)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(actions[0])
        try:
            assert entered.wait(10)
            second = pool.submit(actions[1])
            assert wait_for_row_lock_waiter(photo_pg)
        finally:
            release.set()
        results = [first.result(timeout=20), second.result(timeout=20)]
    edited, accepted = results if first_action == "edit" else results[::-1]
    assert edited.status_code == (200 if first_action == "edit" else 422)
    assert accepted.status_code == 202
    with psycopg.connect(photo_pg.admin_dsn) as admin:
        assert admin.execute("""SELECT p.road_segment_id, j.road_segment_id
            FROM real.photo p JOIN real.analysis_job j ON j.photo_id = p.id""").fetchone() == (
                ("road-photo-other", "road-photo-other") if first_action == "edit"
                else ("road-photo-test", "road-photo-test"))


def test_published_reference_survives_replacement_and_rejects_duplicate(photo_pg):
    app, store = photo_app(photo_pg)
    ref = "assets/demo/cctv/source-fixture.jpg"
    app.state.photo_source_refs = {ref: CAMERA_ID, "assets/demo/cctv/other.jpg": CAMERA_ID}
    with TestClient(app) as client:
        first_response = save(client, metadata={**METADATA, "source_photo_ref": ref})
        assert first_response.status_code == 201, first_response.text
        first = first_response.json()
        assert first["source_photo_ref"] == ref
        duplicate = save(client, key="duplicate", metadata={**METADATA, "source_photo_ref": ref})
        assert duplicate.status_code == 409 and len(store.objects) == 1
        changed = save(client, key="replace-source", photo_id=first["photo_id"],
                       metadata={**METADATA, "expected_version": 1}, content=image_bytes(color="blue"))
        assert changed.status_code == 200, changed.text
        assert changed.json()["source_photo_ref"] == ref
        page = client.get("/api/v1/photos", headers=HTTP_HEADERS).json()
        assert page["items"][0]["source_photo_ref"] == ref
        invalid = save(client, key="change-source", photo_id=first["photo_id"], content=False,
                       metadata={**METADATA, "expected_version": 2,
                                 "source_photo_ref": "assets/demo/cctv/other.jpg"})
        assert invalid.status_code == 422
    with psycopg.connect(photo_pg.admin_dsn) as admin:
        refs = admin.execute("SELECT source_photo_ref FROM real.photo_revision ORDER BY version").fetchall()
        assert refs == [(ref,), (ref,)]


def test_invalid_road_and_upload_failure_leave_no_photo(photo_pg):
    app, store = photo_app(photo_pg)
    with TestClient(app) as client:
        response = save(client, metadata={**METADATA, "road_segment_id": "unknown-road"})
        assert response.status_code == 422
        assert not store.objects
        store.fail("put", after=True)
        response = save(client, key="storage-failure")
        assert response.status_code == 503
        assert not store.objects
    with psycopg.connect(photo_pg.admin_dsn) as admin:
        assert admin.execute("SELECT count(*) FROM real.photo").fetchone() == (0,)
        assert admin.execute("SELECT state FROM real.storage_object").fetchone() == ("discarded",)


def test_list_pagination_and_parallel_version_conflict(photo_pg):
    app, store = photo_app(photo_pg)
    with TestClient(app) as client:
        first = save(client).json()
        save(client, key="second")
        page = client.get("/api/v1/photos", headers=HTTP_HEADERS,
                          params={"camera_id": CAMERA_ID, "limit": 1}).json()
        assert len(page["items"]) == 1 and page["next_cursor"]
        page2 = client.get("/api/v1/photos", headers=HTTP_HEADERS,
                           params={"camera_id": CAMERA_ID, "limit": 1, "cursor": page["next_cursor"]}).json()
        assert page2["next_cursor"] is None
        assert page["items"][0]["photo_id"] != page2["items"][0]["photo_id"]

        def replace(key):
            return save(client, key=key, metadata={**METADATA, "expected_version": 1},
                        photo_id=first["photo_id"])

        with ThreadPoolExecutor(max_workers=2) as pool:
            replies = list(pool.map(replace, ["race-a", "race-b"]))
        assert sorted(reply.status_code for reply in replies) == [200, 409]
        assert len(store.objects) == 3


def test_revision_is_immutable_to_api_and_readonly(photo_pg):
    app, _ = photo_app(photo_pg)
    with TestClient(app) as client:
        assert save(client).status_code == 201
    for dsn in (photo_pg.api_dsn, photo_pg.readonly_dsn):
        with psycopg.connect(dsn) as connection:
            # 시나리오 삭제용 DELETE는 simulation에만 있다(DECISIONS §412). real 사진·이력은 못 지운다.
            for query in ("UPDATE real.photo_revision SET label='changed'", "DELETE FROM real.photo",
                          "DELETE FROM real.photo_revision"):
                with pytest.raises(psycopg.errors.InsufficientPrivilege), connection.transaction():
                    connection.execute(query)
    with psycopg.connect(photo_pg.api_dsn) as connection:
        with pytest.raises(psycopg.errors.InsufficientPrivilege), connection.transaction():
            connection.execute("UPDATE real.photo SET created_by='client'")


@pytest.mark.parametrize("schema", ["real", "simulation"])
@pytest.mark.parametrize("role", ["firelane_api", "firelane_readonly"])
def test_photo_privilege_checks_match_actual_grants(photo_pg, schema, role):
    from db_check_privileges import DENIED, photo_table_checks, run_check, storage_table_checks

    dsn = photo_pg.api_dsn if role == "firelane_api" else photo_pg.readonly_dsn
    with psycopg.connect(dsn, autocommit=True) as connection:
        with connection.transaction(force_rollback=True):
            checks = storage_table_checks(role, schema) + photo_table_checks(role, schema)
            for name, expect, statement, params, keep in checks:
                result, rows = run_check(connection, statement, params, keep)
                if expect == "allow":
                    actual = (result, rows) == ("ok", 1)
                elif expect == "allow_empty":
                    actual = (result, rows) == ("ok", 0)
                else:
                    actual = result == DENIED
                assert actual, f"{role} {name}: expected {expect}, got {result}, rows={rows}"
        assert connection.execute(sql.SQL("SELECT count(*) FROM {} WHERE id='privilege-check'").format(
            sql.Identifier(schema, "photo"))).fetchone() == (0,)
