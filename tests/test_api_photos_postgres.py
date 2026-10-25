"""실제 PostgreSQL의 사진 버전·FK·재전송·보상. 합성 이미지와 시험 전용 DB만 사용한다."""
from __future__ import annotations

import json
import runpy
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from pathlib import Path

import psycopg
import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations
from fastapi.testclient import TestClient
from psycopg import sql

from firelane_api.app import create_app
from firelane_api.features.photos import router, write_router
from firelane_api.reads import PostgresReadExecutor
from firelane_api.storage import ObjectStorage
from firelane_api.testing import MemoryObjectStore
from tests.test_api_photos import CAMERA_ID, METADATA, image_bytes
from tests.test_api_postgres import (
    HTTP_HEADERS,
    ROAD_TABLES,
    ROUTE_TABLES,
    executor,
    operator_registry,
    pg_database,  # noqa: F401 — 공유 fixture는 이 모듈 범위에서 독립 DB 스키마를 만든다.
)

# 통합 마이그레이션(DECISIONS §346)의 사진·분석 표. FK 순서대로 비운다.
PHOTO_TABLES = ("analysis_result", "analysis_job", "photo_revision", "photo")
PHOTO_MIGRATIONS = ("c3d4e5f6a7b8_create_photo_and_analysis_tables.py",)


@pytest.fixture(scope="module")
def photo_database(pg_database):  # noqa: F811
    engine = sa.create_engine("postgresql+psycopg://",
                              creator=lambda: psycopg.connect(pg_database.admin_dsn))
    try:
        with engine.begin() as connection, Operations.context(MigrationContext.configure(connection)):
            for name in PHOTO_MIGRATIONS:
                path = Path(__file__).resolve().parents[1] / "migrations/versions" / name
                runpy.run_path(str(path))["upgrade"]()
    finally:
        engine.dispose()
    return pg_database


@pytest.fixture
def photo_pg(photo_database):
    with psycopg.connect(photo_database.admin_dsn) as admin:
        for schema in ("real", "simulation"):
            tables = (*PHOTO_TABLES, *ROUTE_TABLES, *ROAD_TABLES, "storage_object", "api_request")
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
            for query in ("UPDATE real.photo_revision SET label='changed'", "DELETE FROM real.photo"):
                with pytest.raises(psycopg.errors.InsufficientPrivilege), connection.transaction():
                    connection.execute(query)
    with psycopg.connect(photo_pg.api_dsn) as connection:
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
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
                actual = (result, rows) == ("ok", 1) if expect == "allow" else result == DENIED
                assert actual, f"{role} {name}: expected {expect}, got {result}, rows={rows}"
        assert connection.execute(sql.SQL("SELECT count(*) FROM {} WHERE id='privilege-check'").format(
            sql.Identifier(schema, "photo"))).fetchone() == (0,)
