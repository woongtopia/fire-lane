"""시험 전용 PostgreSQL에서 시나리오 보관·조회·재전송·실패 보상을 검증한다.

별도 FIRELANE_API_TEST_* DSN이 없으면 건너뛴다. PNG와 객체 저장소는 합성이며
이 검사를 실제 팀 서버·S3·브라우저 장면 복원 검수로 보고하지 않는다.
"""
from __future__ import annotations

import runpy
from concurrent.futures import ThreadPoolExecutor

import psycopg
import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations
from fastapi.testclient import TestClient
from psycopg import sql

from firelane_api.app import create_app
from firelane_api.features.scenarios import read_router, write_router
from firelane_api.reads import PostgresReadExecutor
from firelane_api.storage import ObjectStorage
from firelane_api.testing import MemoryObjectStore
from tests.test_api_postgres import (
    HTTP_HEADERS,
    PHOTO_TABLES,
    ROAD_TABLES,
    ROOT,
    ROUTE_TABLES,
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
    engine = sa.create_engine("postgresql+psycopg://",
                              creator=lambda: psycopg.connect(pg_database.admin_dsn))
    try:
        with engine.begin() as connection, Operations.context(MigrationContext.configure(connection)):
            path = ROOT / "migrations/versions/f6a7b8c9d0e1_create_scenario_tables.py"
            runpy.run_path(str(path))["upgrade"]()
    finally:
        engine.dispose()
    return pg_database


@pytest.fixture
def scenario_pg(scenario_database):
    with psycopg.connect(scenario_database.admin_dsn) as admin:
        for schema in ("real", "simulation"):
            # route_query 등 기존 표도 공통 객체 장부를 참조하므로 같은 문장에서 비운다.
            tables = ("scenario", *PHOTO_TABLES, *ROUTE_TABLES, *ROAD_TABLES,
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
        for statement in ("DELETE FROM simulation.scenario",
                          "UPDATE simulation.scenario SET created_at=statement_timestamp()"):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                api.execute(statement)
    with psycopg.connect(scenario_pg.readonly_dsn, autocommit=True) as readonly:
        assert readonly.execute("SELECT count(*) FROM simulation.scenario").fetchone() == (1,)
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            readonly.execute("DELETE FROM simulation.scenario")
