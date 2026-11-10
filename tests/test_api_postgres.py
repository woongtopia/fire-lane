"""실제 PostgreSQL에서 중복 요청·복구와 파일 저장 장부·보상 처리, 도로 상태 기준 표와
GET /roads/status(#250 1단계)를 검사한다.

합성 자료만 사용하는 별도 DB 전용이다. 파일 저장소는 시험 전용 MemoryObjectStore이며
실제 S3 권한·암호화 검증이 아니다.

FIRELANE_API_TEST_ADMIN_DSN / FIRELANE_API_TEST_API_DSN / FIRELANE_API_TEST_READONLY_DSN이 필요하다.
세 연결은 같은 firelane_api_test_* DB여야 하고 real/simulation/firelane_meta 스키마가
없어야 한다. fixture는 실제 마이그레이션으로 표를 만들고 자신이 만든 스키마만 정리한다.
기존 firelane DB에서는 거부한다. 비밀번호/DSN은 출력하지 않는다.
"""
from __future__ import annotations

import hashlib
import io
import os
import re
import runpy
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path

import psycopg
import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations
from fastapi.testclient import TestClient
from PIL import Image
from psycopg import sql
from pydantic import StrictInt
from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import JSONResponse

from contracts.api_v1 import OPERATE
from firelane.db_config import ADMIN_ROLE, API_ROLE, READONLY_ROLE
from firelane_api.app import create_app
from firelane_api.auth import Principal, RequestContext, TokenRegistry, resolve_context
from firelane_api.errors import ApiError
from firelane_api.health import HealthService, postgres_probe
from firelane_api.idempotency import (
    PostgresIdempotencyExecutor,
    StoredResponse,
    canonical_json,
    execute_idempotent,
)
from firelane_api.local_store import MARKER_NAME, LocalObjectStore
from firelane_api.navigation_db import (
    PostgresNavigationRepository,
    PostgresNavigationSource,
    RouteRecovery,
    decode_snapshot,
)
from firelane_api.navigation_service import NavigationService
from firelane_api.reads import PostgresReadExecutor
from firelane_api.routing import api_router
from firelane_api.storage import (
    ObjectStat,
    ObjectStorage,
    count_unresolved,
    execute_idempotent_with_objects,
    new_object_key,
)
from firelane_api.testing import MemoryObjectStore
from firelane_api.validation import RequestModel

ROOT = Path(__file__).resolve().parents[1]
SCHEMAS = ("real", "simulation", "firelane_meta")
OPERATION = "POST /api/v1/test-resources"
ROAD_MIGRATION = "08cd76afdc45_create_road_status_base_tables.py"
ROAD_TABLES = ("road_status", "road_segment", "road_node", "vehicle_profile")
ROUTE_MIGRATION = "1196c86d82e2_create_route_query_tables.py"
RETRY_MIGRATION = "0d7afd4c24c8_grant_route_retry_count.py"
ROUTE_TABLES = ("route_segment", "route_candidate", "route_query", "control_session")
PHOTO_MIGRATION = "c3d4e5f6a7b8_create_photo_and_analysis_tables.py"
# photo_revision이 photo를 참조하므로 한 TRUNCATE 문장에 함께 둔다(DECISIONS §346).
PHOTO_TABLES = ("analysis_job_vehicle", "analysis_result", "analysis_job", "photo_revision", "photo")


@dataclass(frozen=True)
class PgTestDatabase:
    # pytest가 실패한 함수의 인자를 표시하더라도 연결 비밀번호를 노출하지 않는다.
    admin_dsn: str = field(repr=False)
    api_dsn: str = field(repr=False)
    readonly_dsn: str = field(repr=False)

    def __getitem__(self, index):
        return (self.admin_dsn, self.api_dsn, self.readonly_dsn)[index]


@pytest.fixture(scope="module")
def pg_database():
    admin_dsn = os.environ.get("FIRELANE_API_TEST_ADMIN_DSN")
    api_dsn = os.environ.get("FIRELANE_API_TEST_API_DSN")
    readonly_dsn = os.environ.get("FIRELANE_API_TEST_READONLY_DSN")
    if not any((admin_dsn, api_dsn, readonly_dsn)):
        pytest.skip("별도 PostgreSQL 시험 DB DSN 미설정: 실제 DB 검사는 실행하지 않음")
    if not all((admin_dsn, api_dsn, readonly_dsn)):
        pytest.fail("FIRELANE_API_TEST_ADMIN_DSN / API_DSN / READONLY_DSN을 모두 설정해야 합니다.")
    with psycopg.connect(admin_dsn, autocommit=True) as admin:
        location = admin.execute("SELECT current_database(), inet_server_addr(), inet_server_port()").fetchone()
        if re.fullmatch(r"firelane_api_test_[a-z0-9_]+", location[0]) is None:
            pytest.fail("안전을 위해 firelane_api_test_* 전용 DB만 허용합니다.")
        assert admin.execute("SELECT current_user").fetchone() == (ADMIN_ROLE,)
        for role, dsn in ((API_ROLE, api_dsn), (READONLY_ROLE, readonly_dsn)):
            with psycopg.connect(dsn) as runtime:
                assert runtime.execute(
                    "SELECT current_database(), inet_server_addr(), inet_server_port()"
                ).fetchone() == location
                assert runtime.execute("SELECT current_user").fetchone() == (role,)
        assert not admin.execute(
            "SELECT nspname FROM pg_namespace WHERE nspname = ANY(%s)", (list(SCHEMAS),)
        ).fetchall(), "전용 시험 DB에도 기존 스키마가 있으면 덮어쓰지 않습니다."
        created = []
        try:
            for schema in SCHEMAS:
                admin.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
                created.append(schema)
            admin.execute("CREATE TABLE firelane_meta.alembic_version (version_num varchar(32))")
            engine = sa.create_engine("postgresql+psycopg://", creator=lambda: psycopg.connect(admin_dsn))
            try:
                with engine.begin() as connection:
                    with Operations.context(MigrationContext.configure(connection)):
                        for name in ("eb65b28d537d_create_api_request_tables.py",
                                     "afc9f701b31e_grant_runtime_role_privileges.py",
                                     "f27a539f0009_create_storage_object_tables.py",
                                     ROAD_MIGRATION, ROUTE_MIGRATION, RETRY_MIGRATION,
                                     PHOTO_MIGRATION, "d4e5f6a7b8c9_add_analysis_reason_message.py",
                                     "e5f6a7b8c9d0_add_analysis_job_vehicles.py",
                                     "f6a7b8c9d0e1_create_scenario_tables.py",
                                     "a7b8c9d0e1f2_merge_analysis_and_scenario_heads.py",
                                     "7c2d91e4a6b8_add_analysis_segmentation_preview.py",
                                     "bf8dfba43a6e_create_capture_request.py",
                                     "209d16c24e17_add_analysis_measurement_evidence.py",
                                     "b250c46c0794_add_dacup_analysis_config.py",
                                     "c361d57d1805_add_segformer_b2_configs.py",
                                     "91d4e68c0a2f_create_incident_judgments.py",
                                     "fa99c51b9ed0_create_manual_judgment.py",
                                     "d2e3f4a5b6c7_create_virtual_camera_and_scenario_deletion.py",
                                     "8f31c74b6ea2_merge_incident_and_scenario_heads.py",
                                     "e7c41a9d3b52_add_capture_request_roads.py"):
                            runpy.run_path(str(ROOT / "migrations" / "versions" / name))["upgrade"]()
            finally:
                engine.dispose()
            for schema in ("real", "simulation"):
                table = sql.Identifier(schema, "test_resource")
                admin.execute(sql.SQL("CREATE TABLE {} (id text PRIMARY KEY, value integer NOT NULL)").format(table))
                admin.execute(sql.SQL("GRANT SELECT, INSERT ON {} TO firelane_api").format(table))
                # 사진 기능 표(#254)가 아닌 합성 표. 공통 저장 흐름만 검사한다.
                photo = sql.Identifier(schema, "test_photo")
                admin.execute(sql.SQL(
                    "CREATE TABLE {} (id text PRIMARY KEY, object_key text NOT NULL UNIQUE, sha256 text NOT NULL)"
                ).format(photo))
                admin.execute(sql.SQL("GRANT SELECT, INSERT ON {} TO firelane_api").format(photo))
            yield PgTestDatabase(admin_dsn, api_dsn, readonly_dsn)
        finally:
            for schema in reversed(created):
                admin.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))


@pytest.fixture
def pg(pg_database):
    admin_dsn = pg_database.admin_dsn
    # 위 fixture가 만든 합성 시험 표에만 적용한다. 일반 실행에서는 이 정리 코드가 없다.
    with psycopg.connect(admin_dsn) as admin:
        for schema in ("real", "simulation"):
            for table in ("api_request", "test_resource", "test_photo"):
                admin.execute(sql.SQL("TRUNCATE TABLE {}").format(sql.Identifier(schema, table)))
            # 외래키로 묶인 분석·경로·도로 표와 객체 장부는 한 문장으로 함께 비운다.
            admin.execute(sql.SQL("TRUNCATE TABLE {}").format(sql.SQL(", ").join(
                sql.Identifier(schema, table)
                for table in ("capture_request", "incident_judgment", "incident", "scenario_deletion", "virtual_camera", "scenario",
                              "manual_judgment", *PHOTO_TABLES, *ROUTE_TABLES, *ROAD_TABLES,
                              "storage_object"))))
    return pg_database


def context(actor="operator-a", dataset="real"):
    return RequestContext(Principal(
        actor_id=actor, role="operator", datasets=frozenset({"real", "simulation"}),
        expires_at=datetime.now(UTC) + timedelta(hours=1), token_id="synthetic-token",
    ), dataset)


def executor(pg, *, on_connect=None, claim_timeout_ms=10_000, statement_timeout_ms=0):
    def connect():
        # 이 값들은 합성 DB 검사의 제어 조건이며 서비스의 운영 기본값이 아니다.
        connection = psycopg.connect(pg[1], options=f"-c statement_timeout={statement_timeout_ms}")
        if on_connect:
            on_connect(connection)
        return connection
    return PostgresIdempotencyExecutor(connect, claim_timeout_ms=claim_timeout_ms)


def create_resource(tx, resource="r-1"):
    tx.execute(sql.SQL("INSERT INTO {} (id, value) VALUES (%s, %s)").format(tx.table("test_resource")),
               (resource, 42))
    return StoredResponse(201, {"id": resource, "value": 42}, resource)


def execute(engine, *, ctx=None, key="key-1", payload=None, action=create_resource,
            method="POST", path="/api/v1/test-resources"):
    return engine.execute(ctx or context(), method=method, path=path, key=key,
                          payload={"value": 42} if payload is None else payload, action=action)


def count_resources(pg, dataset="real"):
    with psycopg.connect(pg[0]) as admin:
        return admin.execute(sql.SQL("SELECT count(*) FROM {}").format(
            sql.Identifier(dataset, "test_resource"))).fetchone()[0]


def must_not_run(_):
    pytest.fail("동일 재전송은 기능 저장 callback을 다시 실행하면 안 됩니다.")


def test_response_loss_then_new_executor_replays_persistent_result(pg):
    # 최초 HTTP 응답이 전달되지 않은 상황: DB 확정 뒤 응답을 버리고 새 executor로 재전송.
    execute(executor(pg))
    result = execute(executor(pg), action=must_not_run)
    assert result == StoredResponse(201, {"id": "r-1", "value": 42}, "r-1", replayed=True)
    assert count_resources(pg) == 1


def test_different_body_conflicts_without_changing_resource(pg):
    execute(executor(pg))
    with pytest.raises(ApiError) as error:
        execute(executor(pg), payload={"value": 43}, action=must_not_run)
    assert error.value.code == "idempotency_conflict"
    assert count_resources(pg) == 1


def test_callback_failure_rolls_back_resource_and_claim_then_retry_succeeds(pg):
    def failing(tx):
        create_resource(tx)
        raise RuntimeError("synthetic failure after insert")

    with pytest.raises(RuntimeError):
        execute(executor(pg), action=failing)
    assert count_resources(pg) == 0
    with psycopg.connect(pg[0]) as admin:
        assert admin.execute("SELECT count(*) FROM real.api_request").fetchone() == (0,)
    assert execute(executor(pg)).replayed is False
    assert count_resources(pg) == 1


def test_invalid_response_rolls_back_all_writes(pg):
    def failing(tx):
        create_resource(tx)
        return StoredResponse(500, {"error": "must not commit"})

    with pytest.raises(ValueError):
        execute(executor(pg), action=failing)
    assert count_resources(pg) == 0
    assert execute(executor(pg)).status_code == 201


def _wait_until_db_lock(pg, backend_pid):
    deadline = time.monotonic() + 10
    with psycopg.connect(pg[0], autocommit=True) as admin:
        while time.monotonic() < deadline:
            row = admin.execute("SELECT wait_event_type FROM pg_stat_activity WHERE pid = %s", (backend_pid,)).fetchone()
            if row and row[0] == "Lock":
                return
            time.sleep(0.02)
    pytest.fail("두 번째 실제 DB 연결이 고유 키 잠금을 기다리는지 확인하지 못했습니다.")


@pytest.mark.parametrize("first_fails", [False, True])
def test_concurrent_connections_wait_for_commit_or_rollback(pg, first_fails):
    entered = threading.Event()
    release = threading.Event()
    second_connected = threading.Event()
    second_pid = []

    def first_action(tx):
        result = create_resource(tx)
        entered.set()
        assert release.wait(15)
        if first_fails:
            raise RuntimeError("synthetic transaction interruption")
        return result

    def connected(connection):
        second_pid.append(connection.info.backend_pid)
        second_connected.set()

    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(execute, executor(pg), action=first_action)
        try:
            assert entered.wait(10)
            second = pool.submit(execute, executor(pg, on_connect=connected))
            assert second_connected.wait(10)
            _wait_until_db_lock(pg, second_pid[0])
        finally:
            release.set()
        if first_fails:
            with pytest.raises(RuntimeError):
                first.result(timeout=10)
        else:
            assert first.result(timeout=10).replayed is False
        assert second.result(timeout=10).replayed is (not first_fails)
    assert count_resources(pg) == 1


def test_connection_termination_before_commit_is_recoverable(pg):
    pid = []

    def interrupted(tx):
        create_resource(tx)
        with psycopg.connect(pg[0], autocommit=True) as admin:
            assert admin.execute("SELECT pg_terminate_backend(%s)", (pid[0],)).fetchone() == (True,)
        return StoredResponse(201, {"id": "r-1"}, "r-1")

    with pytest.raises(ApiError) as error:
        execute(executor(pg, on_connect=lambda conn: pid.append(conn.info.backend_pid)), action=interrupted)
    assert error.value.code == "dependency_unavailable"
    assert error.value.status_code == 503
    assert count_resources(pg) == 0
    assert execute(executor(pg)).replayed is False
    assert count_resources(pg) == 1


def test_actor_dataset_method_and_concrete_path_are_separate_keys(pg):
    engine = executor(pg)
    execute(engine)
    execute(engine, ctx=context(actor="operator-b"), action=lambda tx: create_resource(tx, "r-2"))
    execute(engine, ctx=context(dataset="simulation"))
    execute(engine, method="PUT", action=lambda tx: create_resource(tx, "r-3"))
    execute(engine, path="/api/v1/test-resources/another", action=lambda tx: create_resource(tx, "r-4"))
    assert count_resources(pg) == 4
    assert count_resources(pg, "simulation") == 1


@pytest.mark.parametrize("state,code", [("processing", "request_in_progress"), ("failed", "job_not_ready")])
def test_existing_incomplete_record_requires_explicit_recovery(pg, state, code):
    fingerprint = hashlib.sha256(canonical_json({"value": 42}).encode()).hexdigest()
    with psycopg.connect(pg[0]) as admin:
        admin.execute("""INSERT INTO real.api_request
            (actor_id, operation, request_key, request_fingerprint, state, created_at)
            VALUES (%s, %s, %s, %s, %s, CURRENT_TIMESTAMP)""",
                      (context().actor_id, OPERATION, "key-1", fingerprint, state))
    with pytest.raises(ApiError) as error:
        execute(executor(pg), action=must_not_run)
    assert error.value.code == code
    assert count_resources(pg) == 0


def test_admin_connection_is_rejected(pg):
    with pytest.raises(RuntimeError, match="DB role"):
        execute(PostgresIdempotencyExecutor(lambda: psycopg.connect(pg[0]), claim_timeout_ms=100))
    assert count_resources(pg) == 0


def test_existing_transaction_is_rejected(pg):
    def active_connection():
        connection = psycopg.connect(pg[1])
        connection.execute("SELECT 1")
        return connection

    with pytest.raises(RuntimeError, match="fresh connection"):
        execute(PostgresIdempotencyExecutor(active_connection, claim_timeout_ms=100))
    assert count_resources(pg) == 0


class HttpResourceIn(RequestModel):
    value: StrictInt


HTTP_HEADERS = {
    "Authorization": "Bearer synthetic-http-token", "X-Dataset-Id": "real",
    "Idempotency-Key": "http-key-1",
}


def operator_registry():
    return TokenRegistry.from_config({"tokens": [{
        "token_id": "synthetic-http-token", "actor_id": "operator-a", "role": "operator",
        "token_sha256": hashlib.sha256(b"synthetic-http-token").hexdigest(),
        "datasets": ["real", "simulation"],
        "expires_at": (datetime.now(UTC) + timedelta(hours=1)).isoformat(),
    }]})


def http_app(engine, *, action=create_resource, lose_first_response=False):
    """이 파일에만 있는 합성 기능. 공통 인증/오류/재전송과 실제 DB를 함께 검사한다."""
    registry = operator_registry()
    router = api_router(permission=OPERATE)

    @router.post("/test-resources")
    def endpoint(body: HttpResourceIn, request: Request):
        result = execute_idempotent(request, payload=body.model_dump(mode="json"), action=action)
        if lose_first_response and not result.replayed:
            raise RuntimeError("synthetic response delivery failure after DB commit")
        return JSONResponse(result.body, status_code=result.status_code)

    return create_app(token_registry=registry, feature_routers=[router], idempotency_executor=engine)


def test_http_replay_and_conflict_share_contract_and_keep_new_request_ids(pg):
    with TestClient(http_app(executor(pg))) as client:
        first = client.post("/api/v1/test-resources", headers=HTTP_HEADERS, json={"value": 42})
        replay = client.post("/api/v1/test-resources", headers=HTTP_HEADERS, json={"value": 42})
        conflict = client.post("/api/v1/test-resources", headers=HTTP_HEADERS, json={"value": 43})
    assert first.status_code == replay.status_code == 201
    assert first.json() == replay.json() == {"id": "r-1", "value": 42}
    assert first.headers["X-Request-Id"] != replay.headers["X-Request-Id"]
    assert conflict.status_code == 409
    assert conflict.json()["error"]["code"] == "idempotency_conflict"
    assert conflict.json()["error"]["request_id"] == conflict.headers["X-Request-Id"]
    assert count_resources(pg) == 1


def test_http_failure_after_commit_can_recover_without_second_insert(pg):
    with TestClient(http_app(executor(pg), lose_first_response=True)) as client:
        failed_delivery = client.post("/api/v1/test-resources", headers=HTTP_HEADERS, json={"value": 42})
    assert failed_delivery.status_code == 500
    # 클라이언트는 성공 응답을 받지 못했지만 DB는 확정됐다. 서버 객체를 다시 만들고 재전송.
    with TestClient(http_app(executor(pg), action=must_not_run)) as restarted:
        recovered = restarted.post("/api/v1/test-resources", headers=HTTP_HEADERS, json={"value": 42})
    assert recovered.status_code == 201
    assert recovered.json() == {"id": "r-1", "value": 42}
    assert count_resources(pg) == 1


def test_http_concurrent_requests_return_same_response_after_one_insert(pg):
    entered = threading.Event()
    release = threading.Event()
    second_connected = threading.Event()
    backend_pids = []

    def connected(connection):
        backend_pids.append(connection.info.backend_pid)
        if len(backend_pids) == 2:
            second_connected.set()

    def action(tx):
        result = create_resource(tx)
        entered.set()
        assert release.wait(15)
        return result

    app = http_app(executor(pg, on_connect=connected), action=action)

    def send():
        with TestClient(app) as client:
            return client.post("/api/v1/test-resources", headers=HTTP_HEADERS, json={"value": 42})

    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(send)
        try:
            assert entered.wait(10)
            second = pool.submit(send)
            assert second_connected.wait(10)
            _wait_until_db_lock(pg, backend_pids[1])
        finally:
            release.set()
        responses = [first.result(timeout=10), second.result(timeout=10)]
    assert [response.status_code for response in responses] == [201, 201]
    assert responses[0].json() == responses[1].json() == {"id": "r-1", "value": 42}
    assert responses[0].headers["X-Request-Id"] != responses[1].headers["X-Request-Id"]
    assert count_resources(pg) == 1


@pytest.mark.parametrize("first_fails", [False, True])
@pytest.mark.parametrize("claim_timeout_ms,statement_timeout_ms", [(100, 0), (60_000, 100)])
def test_http_claim_wait_timeout_preserves_first_request_and_same_key_retry(
    pg, first_fails, claim_timeout_ms, statement_timeout_ms,
):
    entered = threading.Event()
    release = threading.Event()

    def first_action(tx):
        result = create_resource(tx)
        entered.set()
        assert release.wait(15)
        if first_fails:
            raise RuntimeError("synthetic first request rollback")
        return result

    first_app = http_app(executor(pg), action=first_action)
    waiting_app = http_app(executor(
        pg, claim_timeout_ms=claim_timeout_ms, statement_timeout_ms=statement_timeout_ms,
    ), action=must_not_run)

    def send(app):
        with TestClient(app) as client:
            return client.post("/api/v1/test-resources", headers=HTTP_HEADERS, json={"value": 42})

    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(send, first_app)
        try:
            assert entered.wait(10)
            waiting = pool.submit(send, waiting_app)
            # 100ms는 테스트 전용 값이다. 설정이 빠지거나 기존 100ms를 60초로 완화하면
            # 선행 요청을 해제하기 전 결과를 못 받아 이 검사가 실패한다.
            timed_out = waiting.result(timeout=5)
            assert timed_out.status_code == 503
            error = timed_out.json()["error"]
            assert error["code"] == "dependency_unavailable"
            assert error["request_id"] == timed_out.headers["X-Request-Id"]
            assert "같은 키" in error["message"]
            assert not first.done(), "후행 요청의 timeout이 선행 요청을 취소하면 안 됩니다."
            assert count_resources(pg) == 0
            with psycopg.connect(pg[0]) as admin:
                assert admin.execute("SELECT count(*) FROM real.api_request").fetchone() == (0,)
        finally:
            release.set()
        first_response = first.result(timeout=10)
    assert first_response.status_code == (500 if first_fails else 201)
    assert count_resources(pg) == (0 if first_fails else 1)

    retry = send(http_app(executor(pg), action=create_resource if first_fails else must_not_run))
    assert retry.status_code == 201
    assert retry.json() == {"id": "r-1", "value": 42}
    assert len({response.headers["X-Request-Id"] for response in (
        timed_out, first_response, retry,
    )}) == 3
    assert send(http_app(executor(pg), action=must_not_run)).status_code == 201
    assert count_resources(pg) == 1
    with psycopg.connect(pg[0]) as admin:
        assert admin.execute("SELECT state FROM real.api_request").fetchall() == [("completed",)]


@pytest.mark.parametrize("previous_timeout_ms", [0, 80, 10_000])
def test_claim_timeout_restores_database_setting_before_action_and_replay(pg, monkeypatch, previous_timeout_ms):
    observed = []
    setting_query = sql.SQL("SELECT setting::integer FROM pg_settings WHERE name = 'statement_timeout'")

    def action(tx):
        observed.append(("action", tx.execute(setting_query).fetchone()[0]))
        if previous_timeout_ms == 0:
            # INSERT 제한 100ms가 업무 쿼리에 남으면 이 200ms 합성 쿼리가 실패한다.
            tx.execute(sql.SQL("SELECT pg_sleep(0.2)"))
        return create_resource(tx)

    original_replay = PostgresIdempotencyExecutor._replay

    def replay(cursor, table, identity, fingerprint):
        observed.append(("replay", cursor.execute(setting_query).fetchone()[0]))
        return original_replay(cursor, table, identity, fingerprint)

    monkeypatch.setattr(PostgresIdempotencyExecutor, "_replay", staticmethod(replay))
    engine = executor(pg, claim_timeout_ms=100, statement_timeout_ms=previous_timeout_ms)
    assert execute(engine, action=action).replayed is False
    assert execute(engine, action=must_not_run).replayed is True
    assert observed == [("action", previous_timeout_ms), ("replay", previous_timeout_ms)]
    assert count_resources(pg) == 1


def test_postgres_health_queries_real_tables_with_api_role(pg):
    probe = postgres_probe(lambda: psycopg.connect(pg[1]))
    assert probe() == "ready"


def test_postgres_health_times_out_on_exclusive_lock_then_recovers(pg):
    # db 이외 미연결 구성은 unknown 그대로 둔다. 이 시험에서 필수인 api/db만 판정한다.
    service = HealthService(
        {"db": postgres_probe(lambda: psycopg.connect(pg[1]), statement_timeout_ms=100)},
        required=frozenset({"api", "db"}),
    )
    status, body = service.check()
    assert status == 200
    assert body["dependencies"]["db"] == "ready"

    with psycopg.connect(pg[0]) as admin:
        admin.execute("LOCK TABLE real.api_request IN ACCESS EXCLUSIVE MODE")
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(service.check)
            try:
                # timeout 처리가 다시 빠지더라도 시험 자체가 무한 대기하지 않게 한다.
                status, body = pending.result(timeout=5)
            finally:
                admin.rollback()
    assert status == 503
    assert body["status"] == "unavailable"
    assert body["dependencies"]["db"] == "unavailable"

    status, body = service.check()
    assert status == 200
    assert body["dependencies"]["db"] == "ready"
    assert body["dependencies"]["model"] == "unknown"


# ── 공통 저장 기반(#251): 장부·보상·재처리 ───────────────────────────────
# S3 대신 시험 전용 MemoryObjectStore를 쓴다. 실제 S3의 권한·암호화 검증이 아니다.
# 크기 상한은 시험 조건이며 운영 업로드 정책이 아니다.

STORAGE_LIMITS = {"photo": 64 * 1024, "manifest": 64 * 1024}
PHOTO_HEADERS = {
    **HTTP_HEADERS, "Idempotency-Key": "photo-key-1", "Content-Type": "application/octet-stream",
}


def png(color=(10, 20, 30)) -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", (8, 6), color).save(buffer, format="PNG")
    return buffer.getvalue()


def ledger_rows(pg, dataset="real"):
    with psycopg.connect(pg[0]) as admin:
        return admin.execute(sql.SQL("""SELECT object_key, object_kind, state, reason_code,
            cleanup_attempts, object_version_id, created_by, request_id
            FROM {} ORDER BY created_at, object_key""").format(
            sql.Identifier(dataset, "storage_object"))).fetchall()


def photo_rows(pg, dataset="real"):
    with psycopg.connect(pg[0]) as admin:
        return admin.execute(sql.SQL("SELECT id, object_key, sha256 FROM {} ORDER BY id").format(
            sql.Identifier(dataset, "test_photo"))).fetchall()


def object_storage(pg, store, *, ledger_down=None):
    """장부 연결은 API 계정이다. ledger_down["on"]이 참이면 장부 연결 장애를 흉내 낸다."""
    def connect():
        if ledger_down is not None and ledger_down["on"]:
            raise psycopg.OperationalError("synthetic ledger outage")
        return psycopg.connect(pg[1])

    return ObjectStorage(store=store, connection_factory=connect, max_bytes=STORAGE_LIMITS,
                         privacy_verifier=lambda *_: True)


def save_photo(tx, writer):
    stored = writer.put("file")
    tx.execute(sql.SQL("INSERT INTO {} (id, object_key, sha256) VALUES (%s, %s, %s)").format(
        tx.table("test_photo")), ("photo-1", stored.object_key, stored.sha256))
    return StoredResponse(201, {"photo_id": "photo-1"}, "photo-1")


def photo_app(pg, store=None, *, storage=None, save=save_photo, file_names=("file",)):
    """합성 사진 등록 라우트. 공통 저장·재전송·실제 DB를 함께 검사한다."""
    storage = storage or object_storage(pg, store)
    router = api_router(permission=OPERATE)

    def register(request, content):
        photo = storage.prepare_photo(resolve_context(request), content, masking_status="masked",
                                      privacy_review_ref="review-source-001")
        return execute_idempotent_with_objects(
            request, payload={"road_segment_id": "road-001"},
            objects={name: photo for name in file_names}, action=save,
        )

    @router.post("/test-photos")
    async def endpoint(request: Request):
        result = await run_in_threadpool(register, request, await request.body())
        return JSONResponse(result.body, status_code=result.status_code)

    return create_app(token_registry=operator_registry(), feature_routers=[router],
                      idempotency_executor=executor(pg), object_storage=storage)


def post_photo(app, content=None, **headers):
    with TestClient(app) as client:
        return client.post("/api/v1/test-photos", headers={**PHOTO_HEADERS, **headers},
                           content=png() if content is None else content)


def fail_after_upload(tx, writer):
    writer.put("file")
    raise RuntimeError("synthetic DB registration failure after S3 upload")


def test_storage_success_links_ledger_object_and_feature_row(pg):
    store = MemoryObjectStore(versioned=True)
    response = post_photo(photo_app(pg, store))
    assert response.status_code == 201
    assert response.json() == {"photo_id": "photo-1"}
    [(key, kind, state, reason, attempts, version, actor, request_id)] = ledger_rows(pg)
    assert (kind, state, reason, attempts, version, actor) == ("photo", "linked", None, 0, "v1", "operator-a")
    assert request_id == response.headers["X-Request-Id"]
    assert key.startswith("real/photo/") and key not in response.text
    assert photo_rows(pg) == [("photo-1", key, hashlib.sha256(png()).hexdigest())]
    assert list(store.objects) == [key]


def test_storage_replay_reuses_response_without_second_upload(pg):
    store = MemoryObjectStore()
    first = post_photo(photo_app(pg, store))
    replay = post_photo(photo_app(pg, store, save=must_not_run))
    conflict = post_photo(photo_app(pg, store, save=must_not_run), png((1, 2, 3)))
    assert first.status_code == replay.status_code == 201
    assert first.json() == replay.json()
    assert conflict.status_code == 409
    assert conflict.json()["error"]["code"] == "idempotency_conflict"
    assert [operation for operation, _ in store.calls].count("put") == 1
    assert len(ledger_rows(pg)) == 1 and len(store.objects) == 1


def test_db_failure_after_upload_removes_object_then_same_key_retry_succeeds(pg):
    store = MemoryObjectStore()
    failed = post_photo(photo_app(pg, store, save=fail_after_upload))
    assert failed.status_code == 500
    assert failed.json()["error"]["code"] == "internal_error"
    assert store.objects == {} and photo_rows(pg) == []
    [(_, _, state, reason, attempts, *_)] = ledger_rows(pg)
    assert (state, reason, attempts) == ("discarded", "registration_failed", 1)
    with psycopg.connect(pg[0]) as admin:
        assert admin.execute("SELECT count(*) FROM real.api_request").fetchone() == (0,)

    retried = post_photo(photo_app(pg, store))
    assert retried.status_code == 201
    assert [row[2] for row in ledger_rows(pg)] == ["discarded", "linked"]
    assert len(store.objects) == 1


def test_local_folder_store_runs_the_same_ledger_flow(pg, tmp_path):
    """로컬 시연용 폴더 저장소(DECISIONS §318)도 같은 장부·확인·실패 보상 흐름을 탄다."""
    (tmp_path / MARKER_NAME).touch()  # 설정할 때 한 번 만드는 표시 파일
    store = LocalObjectStore(tmp_path)
    failed = post_photo(photo_app(pg, store, save=fail_after_upload))
    assert failed.status_code == 500
    [(_, _, state, reason, attempts, *_)] = ledger_rows(pg)
    assert (state, reason, attempts) == ("discarded", "registration_failed", 1)
    assert not (tmp_path / "real" / "photo").exists() or not any((tmp_path / "real" / "photo").iterdir())

    stored = post_photo(photo_app(pg, store))
    assert stored.status_code == 201
    [_, (key, kind, state, _, _, version, *_)] = ledger_rows(pg)
    assert (kind, state, version) == ("photo", "linked", None)
    assert (tmp_path / key).read_bytes() == png() and key not in stored.text
    assert photo_rows(pg)[0][1:] == (key, hashlib.sha256(png()).hexdigest())


class MismatchedStore(MemoryObjectStore):
    """업로드 뒤 확인한 해시가 다른 저장소(전송 중 손상·잘못된 저장)."""

    def stat(self, key, *, version_id=None):
        stat = super().stat(key, version_id=version_id)
        return stat and ObjectStat(stat.size_bytes, "0" * 64, stat.media_type, stat.version_id)


@pytest.mark.parametrize(("make_store", "operation", "after"), [
    (MemoryObjectStore, "put", False),   # 저장 전에 실패
    (MemoryObjectStore, "put", True),    # 저장됐지만 응답 유실
    (MemoryObjectStore, "stat", False),  # 존재 확인 실패
    (MismatchedStore, None, False),      # 존재하지만 해시 불일치
])
def test_storage_step_failures_return_503_and_leave_no_object(pg, make_store, operation, after):
    store = make_store()
    if operation:
        store.fail(operation, "connection_failed", after=after)
    response = post_photo(photo_app(pg, store))
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "dependency_unavailable"
    assert store.objects == {} and photo_rows(pg) == []
    [(_, _, state, reason, *_)] = ledger_rows(pg)
    assert (state, reason) == ("discarded", "registration_failed")
    # 같은 키 재전송은 처음부터 다시 처리된다(이전 요청 기록이 확정되지 않았다).
    assert post_photo(photo_app(pg, MemoryObjectStore())).status_code == 201


def test_cleanup_failure_is_recorded_then_reconcile_retries(pg):
    store = MemoryObjectStore()
    store.fail("delete", "access_denied")
    assert post_photo(photo_app(pg, store, save=fail_after_upload)).status_code == 500
    [(key, _, state, reason, attempts, *_)] = ledger_rows(pg)
    assert (state, reason, attempts) == ("cleanup_failed", "access_denied", 1)
    assert key in store.objects

    storage = object_storage(pg, store)
    assert storage.reconcile("real", older_than=timedelta(microseconds=1), limit=10) == {"discarded": 1}
    [(_, _, state, reason, attempts, *_)] = ledger_rows(pg)
    assert (state, reason, attempts) == ("discarded", "orphan_reconciled", 2)
    assert store.objects == {}


def test_ledger_outage_defers_cleanup_until_reconcile(pg):
    store = MemoryObjectStore()
    down = {"on": False}

    def fail_and_lose_ledger(tx, writer):
        writer.put("file")
        down["on"] = True  # 이후 장부 연결이 끊긴다(업무 트랜잭션 연결은 별도)
        raise RuntimeError("synthetic failure while the ledger is unreachable")

    storage = object_storage(pg, store, ledger_down=down)
    assert post_photo(photo_app(pg, storage=storage, save=fail_and_lose_ledger)).status_code == 500
    [(key, _, state, reason, attempts, *_)] = ledger_rows(pg)
    assert (state, reason, attempts) == ("pending", None, 0)
    assert key in store.objects, "확정 여부를 확인하지 못하면 지우지 않는다"

    down["on"] = False
    assert storage.reconcile("real", older_than=timedelta(microseconds=1), limit=10) == {"discarded": 1}
    assert store.objects == {}


@pytest.mark.parametrize("versioned", [False, True])
@pytest.mark.parametrize("recovery", ["immediate", "ledger_outage", "delete_retry"])
def test_late_upload_after_discard_is_removed_after_connection_loss(pg, monkeypatch, versioned, recovery):
    """DB 잠금이 풀린 뒤 먼저 끝난 정리와 늦은 업로드를 실제 DB에서 순서대로 재현한다."""
    store = MemoryObjectStore(versioned=versioned)
    down = {"on": False}
    storage = object_storage(pg, store, ledger_down=down)
    backend_pid = []
    original_put = store.put

    def delayed_put(key, content, *, media_type, sha256):
        with psycopg.connect(pg[0], autocommit=True) as admin:
            # 종료 완료까지 기다려 업무 트랜잭션의 행 잠금이 실제로 해제되게 한다.
            assert admin.execute("SELECT pg_terminate_backend(%s, 5000)", (backend_pid[0],)).fetchone() == (True,)
        assert storage.reconcile("real", older_than=timedelta(microseconds=1), limit=1) == {"discarded": 1}
        assert ledger_rows(pg)[0][2] == "discarded" and key not in store.objects
        # 정리 시점에는 없던 파일이 이제 저장된다. 다음 DB UPDATE는 끊긴 연결이라 실패한다.
        version = original_put(key, content, media_type=media_type, sha256=sha256)
        if recovery == "ledger_outage":
            down["on"] = True  # 요청의 즉시 보상을 실행할 장부 연결도 얻지 못한다.
        elif recovery == "delete_retry":
            store.fail("delete", "access_denied")
        return version

    monkeypatch.setattr(store, "put", delayed_put)

    def save_with_backend_pid(tx, writer):
        backend_pid.append(tx.execute(sql.SQL("SELECT pg_backend_pid()")).fetchone()[0])
        return save_photo(tx, writer)

    failed = post_photo(photo_app(pg, storage=storage, save=save_with_backend_pid))
    assert failed.status_code == 503
    assert failed.json()["error"]["code"] == "dependency_unavailable"
    assert photo_rows(pg) == []
    with psycopg.connect(pg[0]) as admin:
        assert admin.execute("SELECT count(*) FROM real.api_request").fetchone() == (0,)
    [(key, _, state, reason, attempts, *_)] = ledger_rows(pg)
    if recovery == "immediate":
        assert (state, reason, attempts) == ("discarded", "registration_failed", 2)
    else:
        assert key in store.objects
        if recovery == "ledger_outage":
            assert (state, reason, attempts) == ("discarded", "orphan_reconciled", 1)
        else:
            assert (state, reason, attempts) == ("cleanup_failed", "access_denied", 2)
        down["on"] = False
        assert storage.reconcile("real", older_than=timedelta(microseconds=1), limit=1) == {"discarded": 1}
        [(_, _, state, reason, later_attempts, *_)] = ledger_rows(pg)
        assert (state, reason, later_attempts) == ("discarded", "orphan_reconciled", attempts + 1)
    assert store.objects == {}


def test_ledger_outage_before_upload_returns_503_without_s3_write(pg):
    store = MemoryObjectStore()
    storage = object_storage(pg, store, ledger_down={"on": True})
    response = post_photo(photo_app(pg, storage=storage))
    assert response.status_code == 503
    assert store.calls == [] and ledger_rows(pg) == []


def insert_leftover(pg, store, *, dataset="real"):
    """업로드 뒤 확정 전에 서버가 멈춘 상황: pending 장부와 객체만 남는다."""
    key = new_object_key(context(dataset=dataset), "photo")
    content = png()
    digest = hashlib.sha256(content).hexdigest()
    store.put(key, content, media_type="image/png", sha256=digest)
    with psycopg.connect(pg[0]) as admin:
        admin.execute(sql.SQL("""INSERT INTO {} (object_key, object_kind, media_type, size_bytes,
            sha256, state, created_by, request_id, created_at, updated_at)
            VALUES (%s, 'photo', 'image/png', %s, %s, 'pending', 'operator-a', 'req-crash',
            clock_timestamp(), clock_timestamp())""").format(sql.Identifier(dataset, "storage_object")),
            (key, len(content), digest))
    return key


@pytest.mark.parametrize("dataset", ["real", "simulation"])
@pytest.mark.parametrize("force_index", [False, True], ids=["default-plan", "index-path"])
def test_reconcile_candidates_can_use_ordered_partial_index(pg, dataset, force_index):
    """아직 정리할 기록이 없으면 최근 discarded 2만 행을 읽어 거르지 않아야 한다."""
    table = sql.Identifier(dataset, "storage_object")
    with psycopg.connect(pg[0]) as admin:
        assert admin.execute(sql.SQL("""INSERT INTO {} (object_key, object_kind, media_type,
            size_bytes, sha256, state, reason_code, created_by, request_id, created_at, updated_at)
            SELECT %s || lpad(to_hex(n), 32, '0'), 'photo', 'image/png', 1, repeat('a', 64),
                'discarded', 'synthetic_cleanup', 'index-test', 'recent-cleanup',
                statement_timestamp(), statement_timestamp()
            FROM generate_series(1, 20000) AS n""").format(table),
            (f"{dataset}/photo/",)).rowcount == 20000
        admin.execute(sql.SQL("ANALYZE {}").format(table))
    plans = []

    class ExplainCursor(psycopg.Cursor):
        def execute(self, query, params=None, **kwargs):
            if isinstance(query, sql.Composed) and query.as_string(self.connection).startswith(
                "SELECT object_key FROM "
            ):
                super().execute(sql.SQL("EXPLAIN (ANALYZE, FORMAT JSON) ") + query, params, **kwargs)
                plans.extend(self.fetchone()[0])
            return super().execute(query, params, **kwargs)

    def connect():
        # 기본 계획과 인덱스 경로를 각각 확인한다. 시험 연결 외의 설정은 바꾸지 않는다.
        options = "-c enable_seqscan=off -c enable_bitmapscan=off" if force_index else ""
        return psycopg.connect(
            pg[1], cursor_factory=ExplainCursor, options=options,
        )

    storage = ObjectStorage(
        store=MemoryObjectStore(), connection_factory=connect, max_bytes=STORAGE_LIMITS,
    )
    assert storage.reconcile(dataset, older_than=timedelta(hours=1), limit=1) == {}
    assert len(plans) == 1
    nodes = [plans[0]["Plan"]]
    for node in nodes:
        nodes.extend(node.get("Plans", []))
    index_ranges = [
        (node.get("Index Cond", ""), node.get("Rows Removed by Filter", 0))
        for node in nodes if node.get("Index Name") == "ix_storage_object_unresolved"
    ]
    assert index_ranges, plans
    assert all("updated_at <" in condition and removed == 0 for condition, removed in index_ranges), index_ranges
    assert not any(node["Node Type"] in {"Sort", "Incremental Sort"} for node in nodes), plans


def test_reconcile_respects_age_and_rows_locked_by_running_requests(pg):
    store = MemoryObjectStore()
    key = insert_leftover(pg, store)
    storage = object_storage(pg, store)
    assert storage.reconcile("real", older_than=timedelta(hours=1), limit=10) == {}

    with psycopg.connect(pg[0]) as admin:
        admin.execute("SELECT 1 FROM real.storage_object WHERE object_key = %s FOR UPDATE", (key,))
        # 처리 중인 업무 트랜잭션이 잡은 행은 판단을 미루고 지우지 않는다.
        assert storage.reconcile("real", older_than=timedelta(microseconds=1), limit=10) == {"deferred": 1}
        assert key in store.objects
    assert storage.reconcile("real", older_than=timedelta(microseconds=1), limit=10) == {"discarded": 1}
    assert store.objects == {}


def test_count_unresolved_sees_reconcile_candidates_without_changing_them(pg):
    """운영 명령의 --dry-run은 reconcile과 같은 대상을 세기만 하고 파일·장부를 바꾸지 않는다."""
    store = MemoryObjectStore()
    key = insert_leftover(pg, store)
    def connect():
        return psycopg.connect(pg[1])
    assert count_unresolved(connect, "real", older_than=timedelta(hours=1)) == {}
    assert count_unresolved(connect, "real", older_than=timedelta(microseconds=1)) == {"pending": 1}
    assert count_unresolved(connect, "simulation", older_than=timedelta(microseconds=1)) == {}
    assert key in store.objects
    with psycopg.connect(pg[0]) as admin:
        assert admin.execute("SELECT state FROM real.storage_object WHERE object_key = %s",
                             (key,)).fetchone() == ("pending",)
    storage = object_storage(pg, store)
    assert storage.reconcile("real", older_than=timedelta(microseconds=1), limit=10) == {"discarded": 1}
    # 정리 뒤 늦게 끝난 업로드를 다시 보도록 discarded도 대상에 남는다.
    assert count_unresolved(connect, "real", older_than=timedelta(microseconds=1)) == {"discarded": 1}
    with pytest.raises(ValueError):
        count_unresolved(connect, "real", older_than=timedelta(0))


def test_reconcile_rechecks_discarded_without_delete_and_advances_limited_batch(pg):
    store = MemoryObjectStore()
    storage = object_storage(pg, store)
    discarded = insert_leftover(pg, store)
    assert storage.compensate("real", discarded, reason="registration_failed") == "discarded"
    pending = insert_leftover(pg, store)
    old = datetime(2020, 1, 1, tzinfo=UTC)
    with psycopg.connect(pg[0]) as admin:
        for key, checked_at in ((discarded, old), (pending, old + timedelta(seconds=1))):
            admin.execute("UPDATE real.storage_object SET updated_at = %s WHERE object_key = %s",
                          (checked_at, key))
    store.calls.clear()

    # limit=1이어도 가장 오래 전에 확인한 discarded를 다시 확인하고 뒤로 보낸다.
    assert storage.reconcile("real", older_than=timedelta(microseconds=1), limit=1) == {"discarded": 1}
    assert store.calls == [("stat", discarded)], "이미 없는 파일에는 불필요한 삭제를 보내지 않는다"
    assert ledger_rows(pg)[0][4] == 1, "존재 여부 재확인을 삭제 시도 횟수로 세지 않는다"
    assert pending in store.objects
    with psycopg.connect(pg[0]) as admin:
        checked_at, = admin.execute(
            "SELECT updated_at FROM real.storage_object WHERE object_key = %s", (discarded,),
        ).fetchone()
        assert checked_at > old + timedelta(seconds=1)

    # 다음 실행이 같은 discarded에 머물지 않고 미처리 pending을 정리한다.
    assert storage.reconcile("real", older_than=timedelta(microseconds=1), limit=1) == {"discarded": 1}
    assert store.objects == {}
    assert ("delete", pending) in store.calls and ("delete", discarded) not in store.calls


def test_discarded_probe_failure_records_retry_without_counting_a_delete(pg):
    store = MemoryObjectStore()
    storage = object_storage(pg, store)
    key = insert_leftover(pg, store)
    assert storage.compensate("real", key, reason="registration_failed") == "discarded"
    store.calls.clear()
    store.fail("stat", "connection_failed")

    assert storage.reconcile("real", older_than=timedelta(microseconds=1), limit=1) == {"cleanup_failed": 1}
    [(_, _, state, reason, attempts, *_)] = ledger_rows(pg)
    assert (state, reason, attempts) == ("cleanup_failed", "connection_failed", 1)
    assert store.calls == [("stat", key)], "조회 실패를 파일 없음이나 삭제 시도로 기록하지 않는다"

    assert storage.reconcile("real", older_than=timedelta(microseconds=1), limit=1) == {"discarded": 1}
    assert ledger_rows(pg)[0][2:4] == ("discarded", "orphan_reconciled")
    assert store.objects == {}


def test_linked_objects_are_never_removed_by_compensation(pg):
    store = MemoryObjectStore()
    assert post_photo(photo_app(pg, store)).status_code == 201
    [(key, *_)] = ledger_rows(pg)
    storage = object_storage(pg, store)
    assert storage.compensate("real", key, reason="manual_check") == "linked"
    assert storage.reconcile("real", older_than=timedelta(microseconds=1), limit=10) == {}
    assert key in store.objects and ledger_rows(pg)[0][2] == "linked"


@pytest.mark.parametrize("failure_stage", ["put", "ledger"])
def test_callback_cannot_commit_after_swallowing_storage_failure(pg, failure_stage):
    store = MemoryObjectStore()
    down = {"on": failure_stage == "ledger"}
    storage = object_storage(pg, store, ledger_down=down)
    if failure_stage == "put":
        store.fail("put", "connection_failed", after=True)

    def careless_save(tx, writer):
        create_resource(tx)
        try:
            writer.put("file")
        except ApiError:
            pass  # 잘못된 기능 코드: 저장 실패를 삼키고 성공을 반환한다
        return StoredResponse(201, {"photo_id": "photo-x"}, "photo-x")

    failed = post_photo(photo_app(pg, storage=storage, save=careless_save))
    assert failed.status_code == 503
    assert failed.json()["error"]["code"] == "dependency_unavailable"
    assert store.objects == {} and photo_rows(pg) == [] and count_resources(pg) == 0
    with psycopg.connect(pg[0]) as admin:
        assert admin.execute("SELECT count(*) FROM real.api_request").fetchone() == (0,)
    if failure_stage == "put":
        [(_, _, state, reason, *_)] = ledger_rows(pg)
        assert (state, reason) == ("discarded", "registration_failed")
    else:
        assert ledger_rows(pg) == [] and store.calls == []

    down["on"] = False
    assert post_photo(photo_app(pg, storage=storage)).status_code == 201
    [(photo_id, key, digest)] = photo_rows(pg)
    assert (photo_id, digest) == ("photo-1", hashlib.sha256(png()).hexdigest())
    assert key in store.objects
    assert ledger_rows(pg)[-1][2] == "linked"


def test_unstored_prepared_file_rolls_back_all_rows_and_objects_then_retries(pg):
    store = MemoryObjectStore()
    names = ("file", "second")
    failed = post_photo(photo_app(pg, store, file_names=names))
    assert failed.status_code == 500
    assert store.objects == {} and photo_rows(pg) == []
    [(_, _, state, reason, *_)] = ledger_rows(pg)
    assert (state, reason) == ("discarded", "registration_failed")
    with psycopg.connect(pg[0]) as admin:
        assert admin.execute("SELECT count(*) FROM real.api_request").fetchone() == (0,)

    def save_both(tx, writer):
        result = save_photo(tx, writer)
        writer.put("second")
        return result

    assert post_photo(photo_app(pg, store, file_names=names, save=save_both)).status_code == 201
    assert len(photo_rows(pg)) == 1 and len(store.objects) == 2
    assert [row[2] for row in ledger_rows(pg)] == ["discarded", "linked", "linked"]


@pytest.mark.parametrize("invalid_name", ["file", "other"])
def test_swallowed_duplicate_or_unlisted_put_rolls_back_completed_upload(pg, invalid_name):
    store = MemoryObjectStore()

    def careless_save(tx, writer):
        result = save_photo(tx, writer)
        try:
            writer.put(invalid_name)
        except ValueError:
            pass
        return result

    assert post_photo(photo_app(pg, store, save=careless_save)).status_code == 500
    assert store.objects == {} and photo_rows(pg) == []
    [(_, _, state, reason, *_)] = ledger_rows(pg)
    assert (state, reason) == ("discarded", "registration_failed")
    with psycopg.connect(pg[0]) as admin:
        assert admin.execute("SELECT count(*) FROM real.api_request").fetchone() == (0,)


def test_double_put_or_unlisted_name_rolls_back_and_cleans_up(pg):
    store = MemoryObjectStore()

    def double_put(tx, writer):
        writer.put("file")
        writer.put("file")

    assert post_photo(photo_app(pg, store, save=double_put)).status_code == 500
    assert store.objects == {} and [row[2] for row in ledger_rows(pg)] == ["discarded"]
    assert post_photo(photo_app(pg, store, save=lambda tx, writer: writer.put("other")),
                      **{"Idempotency-Key": "photo-key-2"}).status_code == 500
    assert len(ledger_rows(pg)) == 1


def test_dataset_prefix_and_ledger_follow_the_authorized_dataset(pg):
    store = MemoryObjectStore()
    response = post_photo(photo_app(pg, store), **{"X-Dataset-Id": "simulation"})
    assert response.status_code == 201
    [(key, *_)] = ledger_rows(pg, "simulation")
    assert key.startswith("simulation/photo/")
    assert ledger_rows(pg) == [] and photo_rows(pg) == []
    with pytest.raises(ValueError):
        object_storage(pg, store).compensate("real", key, reason="cross_dataset")


@pytest.mark.parametrize("statement", [
    "DELETE FROM real.storage_object",
    "TRUNCATE real.storage_object",
    "UPDATE real.storage_object SET object_key = object_key",
    "UPDATE real.storage_object SET sha256 = sha256",
    "UPDATE real.storage_object SET size_bytes = size_bytes",
    "UPDATE real.storage_object SET created_by = created_by",
    "UPDATE real.storage_object SET request_id = request_id",
])
def test_api_role_cannot_rewrite_or_erase_ledger_evidence(pg, statement):
    with psycopg.connect(pg[1]) as api:
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            api.execute(statement)


@pytest.mark.parametrize("schema", ["real", "simulation"])
@pytest.mark.parametrize("role", [API_ROLE, READONLY_ROLE])
def test_privilege_tool_checks_match_migrated_grants_and_leave_no_probes(pg, schema, role):
    """실제 두 계정으로 권한 점검 도구의 허용·거부와 임시 기록 취소를 함께 확인한다."""
    from db_check_privileges import (  # tools/
        DENIED,
        PROBE_KEY,
        PROBE_WHERE,
        STORAGE_PROBE_SUFFIX,
        analysis_table_checks,
        capture_table_checks,
        road_table_checks,
        run_check,
        scenario_table_checks,
        storage_table_checks,
        table_checks,
    )

    dsn = pg.api_dsn if role == API_ROLE else pg.readonly_dsn
    with psycopg.connect(dsn, autocommit=True) as connection:
        with connection.transaction(force_rollback=True):
            checks = (table_checks(role, schema) + storage_table_checks(role, schema)
                      + road_table_checks(role, schema) + analysis_table_checks(role, schema)
                      + capture_table_checks(role, schema) + scenario_table_checks(role, schema))
            for name, expect, statement, params, keep in checks:
                result, rows = run_check(connection, statement, params, keep)
                if expect == "allow":
                    ok = (result, rows) == ("ok", 1)
                elif expect == "allow_empty":
                    ok = (result, rows) == ("ok", 0)
                else:
                    ok = result == DENIED
                assert ok, f"{role} {name}: expected {expect}, got {result}"
        assert connection.execute(
            sql.SQL("SELECT count(*) FROM {}" + PROBE_WHERE).format(sql.Identifier(schema, "api_request")),
            PROBE_KEY,
        ).fetchone() == (0,)
        assert connection.execute(
            sql.SQL("SELECT count(*) FROM {} WHERE object_key = %s").format(
                sql.Identifier(schema, "storage_object")
            ),
            (f"{schema}/{STORAGE_PROBE_SUFFIX}",),
        ).fetchone() == (0,)
        assert connection.execute("SELECT to_regclass(%s)", (f"{schema}.privilege_check_probe",)).fetchone() == (None,)


@pytest.mark.parametrize(("key", "kind", "state", "reason"), [
    ("simulation/photo/" + "a" * 32, "photo", "pending", None),   # 다른 데이터셋의 키
    ("real/photo/IMG_4777.jpg", "photo", "pending", None),         # 사용자 파일명
    ("real/photo/" + "a" * 32, "manifest", "pending", None),       # 키와 종류 불일치
    ("real/photo/" + "a" * 32, "photo", "discarded", None),        # 정리 이유 없음
    ("real/photo/" + "a" * 32, "photo", "lost", None),             # 정의되지 않은 상태
])
def test_ledger_constraints_reject_inconsistent_rows(pg, key, kind, state, reason):
    with psycopg.connect(pg[0]) as admin:
        with pytest.raises(psycopg.errors.CheckViolation):
            admin.execute("""INSERT INTO real.storage_object (object_key, object_kind, media_type,
                size_bytes, sha256, state, reason_code, created_by, request_id, created_at, updated_at)
                VALUES (%s, %s, 'image/png', 1, %s, %s, %s, 'a', 'r', now(), now())""",
                          (key, kind, "b" * 64, state, reason))


# ── 도로 상태 기준 표와 GET /roads/status(#250 1단계, DECISIONS §315) ──────────

ROAD_TOKEN = "synthetic-road-token"
ROAD_HEADERS = {"Authorization": f"Bearer {ROAD_TOKEN}", "X-Dataset-Id": "real"}
TEAM_VEHICLE = "vehicle-midsize-pumper-team-v1"
NARROW_VEHICLE = "vehicle-narrow-pumper-team-v1"
STATUS_KEYS = {
    "road_segment_id", "vehicle_profile_id", "version", "observation_state", "has_cctv",
    "captured_at", "updated_at", "analysis_result_id", "ai_color", "raw_free_width_m",
    "free_width_m", "manual_judgment", "effective_passability", "reason_code",
}


@pytest.fixture(scope="module")
def road_source():
    """실제 발행 GIS와 3D 소방차 프로필. 파일 읽기·좌표 변환은 모듈에서 한 번만 한다."""
    from db_load_roads import build_network, read_vehicles  # tools/

    return build_network(), read_vehicles()


def load_roads(pg, road_source, schemas=("real", "simulation"), vehicles=None):
    from db_load_roads import load  # tools/

    network, profiles = road_source
    with psycopg.connect(pg.admin_dsn) as admin:
        return load(admin, network, vehicles or profiles, schemas)


def road_counts(pg, schema="real"):
    with psycopg.connect(pg.admin_dsn) as admin:
        return {table: admin.execute(sql.SQL("SELECT count(*) FROM {}").format(
            sql.Identifier(schema, table))).fetchone()[0] for table in ROAD_TABLES}


def road_client(pg, *, role="viewer", datasets=("real", "simulation")):
    registry = TokenRegistry.from_config({"tokens": [{
        "token_id": ROAD_TOKEN, "actor_id": "viewer-a", "role": role,
        "token_sha256": hashlib.sha256(ROAD_TOKEN.encode()).hexdigest(),
        "datasets": list(datasets),
        "expires_at": (datetime.now(UTC) + timedelta(hours=1)).isoformat(),
    }]})
    reader = PostgresReadExecutor(lambda: psycopg.connect(pg.api_dsn))
    return TestClient(create_app(token_registry=registry, read_executor=reader))


def get_status(client, headers=None, **params):
    return client.get("/api/v1/roads/status", params=params, headers=headers or ROAD_HEADERS)


def test_road_loader_fills_both_datasets_and_rerun_changes_nothing(pg, road_source):
    network, vehicles = road_source
    first = load_roads(pg, road_source)
    assert {(schema, table, outcome) for schema, table, outcome, _ in first} == {
        (schema, table, "inserted") for schema in ("real", "simulation")
        for table in ("road_node", "road_segment", "vehicle_profile", "road_status")}
    expected = {"road_node": len(network.nodes), "road_segment": len(network.segments),
                "vehicle_profile": 2, "road_status": 2 * len(network.segments)}
    assert road_counts(pg) == road_counts(pg, "simulation") == expected
    assert expected["road_segment"] == 1290 and len(vehicles) == 2

    again = load_roads(pg, road_source)
    assert {outcome for _, _, outcome, _ in again} == {"unchanged"}
    with psycopg.connect(pg.admin_dsn) as admin:
        assert admin.execute(
            "SELECT id, input_width_m, width_basis FROM real.vehicle_profile ORDER BY id"
        ).fetchall() == [(v[0], v[2], "unknown") for v in vehicles]
        assert admin.execute("""SELECT count(*) FROM real.road_segment
            WHERE direction <> 'both' OR from_node_id = to_node_id""").fetchone() == (0,)
        assert admin.execute("""SELECT count(*) FROM real.road_status
            WHERE version <> 0 OR latest_input_sequence <> 0 OR observation_state <> 'missing'""").fetchone() == (0,)


def test_road_loader_refuses_different_rows_and_rolls_back_every_dataset(pg, road_source):
    from db_load_roads import LoadConflict  # tools/

    _, vehicles = road_source
    renamed = [(vehicles[0][0], "다른 이름", *vehicles[0][2:]), *vehicles[1:]]
    load_roads(pg, road_source, schemas=("simulation",), vehicles=renamed)
    with pytest.raises(LoadConflict):
        load_roads(pg, road_source)
    # real을 먼저 채웠더라도 simulation 충돌로 같은 트랜잭션 전체가 취소된다.
    assert set(road_counts(pg).values()) == {0}
    with psycopg.connect(pg.admin_dsn) as admin:
        assert admin.execute("SELECT name FROM simulation.vehicle_profile WHERE id = %s",
                             (vehicles[0][0],)).fetchone() == ("다른 이름",)


def test_road_loader_adds_a_new_vehicle_without_touching_loaded_rows(pg, road_source):
    """중형만 넣은 DB(EC2의 현재 상태)에 경형을 더한다(DECISIONS §372)."""
    from db_load_roads import LoadConflict  # tools/

    network, vehicles = road_source
    midsize, narrow = vehicles
    load_roads(pg, road_source, vehicles=[midsize])
    with psycopg.connect(pg.admin_dsn) as admin:
        # 분석이 바꾼 중형 상태 행이 그대로 남는지 본다.
        admin.execute("""UPDATE real.road_status SET latest_input_sequence = 5
            WHERE road_segment_id = %s AND vehicle_profile_id = %s""", (network.segments[0][0], midsize[0]))
    added = load_roads(pg, road_source)
    assert {(table, outcome, rows) for _, table, outcome, rows in added} == {
        ("road_node", "unchanged", len(network.nodes)), ("road_segment", "unchanged", len(network.segments)),
        ("vehicle_profile", "added", 1), ("road_status", "added", len(network.segments))}
    with psycopg.connect(pg.admin_dsn) as admin:
        assert admin.execute("""SELECT id, name, input_width_m, width_basis, source_ref
            FROM real.vehicle_profile ORDER BY id""").fetchall() == vehicles
        assert admin.execute("""SELECT vehicle_profile_id, count(*), max(latest_input_sequence)
            FROM real.road_status GROUP BY vehicle_profile_id ORDER BY 1""").fetchall() == [
            (midsize[0], len(network.segments), 5), (narrow[0], len(network.segments), 0)]
    assert {outcome for _, _, outcome, _ in load_roads(pg, road_source)} == {"unchanged"}

    # 이미 넣은 차량의 빠진 상태 행은 새 차량 추가로 채우지 않는다. 다른 자료이므로 전체를 취소한다.
    with psycopg.connect(pg.admin_dsn) as admin:
        admin.execute("DELETE FROM simulation.road_status WHERE road_segment_id = %s AND vehicle_profile_id = %s",
                      (network.segments[0][0], midsize[0]))
    with pytest.raises(LoadConflict):
        load_roads(pg, road_source)


def test_road_status_returns_spec_fields_and_pages_by_road_id(pg, road_source):
    load_roads(pg, road_source, schemas=("real",))
    client = road_client(pg)
    first = get_status(client, vehicle_profile_id=TEAM_VEHICLE, limit=2)
    assert first.status_code == 200
    body = first.json()
    assert len(body["items"]) == 2 and body["next_cursor"]
    item = body["items"][0]
    assert set(item) == STATUS_KEYS
    assert item | {"road_segment_id": None, "updated_at": None} == {
        "road_segment_id": None, "vehicle_profile_id": TEAM_VEHICLE, "version": 0,
        "observation_state": "missing", "has_cctv": None, "captured_at": None, "updated_at": None,
        "analysis_result_id": None, "ai_color": None, "raw_free_width_m": None, "free_width_m": None,
        "manual_judgment": None, "effective_passability": "review_required",
        "reason_code": "no_observation",
    }
    assert item["updated_at"].endswith("Z")

    seen, cursor = [], None
    while True:
        page = get_status(client, vehicle_profile_id=TEAM_VEHICLE, limit=100,
                          **({"cursor": cursor} if cursor else {})).json()
        seen += [row["road_segment_id"] for row in page["items"]]
        cursor = page["next_cursor"]
        if cursor is None:
            break
    network, _ = road_source
    assert seen == sorted(segment[0] for segment in network.segments)
    assert seen[:2] == [row["road_segment_id"] for row in body["items"]]


def test_road_status_filters_known_roads_and_rejects_unknown_ids(pg, road_source):
    load_roads(pg, road_source, schemas=("real",))
    network, _ = road_source
    roads = [network.segments[5][0], network.segments[0][0]]
    client = road_client(pg)
    response = get_status(client, vehicle_profile_id=TEAM_VEHICLE, road_segment_id=roads)
    assert response.status_code == 200
    assert [row["road_segment_id"] for row in response.json()["items"]] == sorted(roads)
    unknown_road = get_status(client, vehicle_profile_id=TEAM_VEHICLE, road_segment_id=[roads[0], "DM-NOPE"])
    assert unknown_road.status_code == 422
    assert "query.road_segment_id" in unknown_road.json()["error"]["fields"]
    unknown_vehicle = get_status(client, vehicle_profile_id="no-such-truck")
    assert unknown_vehicle.status_code == 422
    assert unknown_vehicle.json()["error"]["fields"] == {"query.vehicle_profile_id": "등록되지 않은 차량입니다."}


def test_road_status_reads_only_the_authorized_dataset(pg, road_source):
    load_roads(pg, road_source, schemas=("real",))
    simulation = {**ROAD_HEADERS, "X-Dataset-Id": "simulation"}
    # 가상 데이터셋에는 아직 자료가 없다. 실제 데이터셋의 차량을 가져다 보여 주지 않는다.
    assert get_status(road_client(pg), simulation, vehicle_profile_id=TEAM_VEHICLE).status_code == 422
    denied = get_status(road_client(pg, datasets=("real",)), simulation, vehicle_profile_id=TEAM_VEHICLE)
    assert denied.status_code == 403
    assert get_status(road_client(pg, role="worker"), vehicle_profile_id=TEAM_VEHICLE).status_code == 403


def test_road_status_read_creates_and_changes_no_rows(pg, road_source):
    load_roads(pg, road_source, schemas=("real",))

    def snapshot():
        with psycopg.connect(pg.admin_dsn) as admin:
            return (road_counts(pg), admin.execute(
                "SELECT max(version), max(updated_at) FROM real.road_status").fetchone())

    before = snapshot()
    assert get_status(road_client(pg), vehicle_profile_id=TEAM_VEHICLE, limit=100).status_code == 200
    assert snapshot() == before


@pytest.mark.parametrize("statement", [
    "INSERT INTO real.road_node (id, latitude) VALUES ('n9', 91)",
    "INSERT INTO real.road_segment (id, from_node_id, to_node_id, length_m, direction) "
    "VALUES ('s9', 'n1', 'n1', 1, 'both')",
    "INSERT INTO real.road_segment (id, from_node_id, to_node_id, length_m, direction) "
    "VALUES ('s9', 'n1', 'n2', 'NaN', 'both')",
    "INSERT INTO real.road_segment (id, from_node_id, to_node_id, length_m, direction) "
    "VALUES ('s9', 'n1', 'n2', 1, 'reverse')",
    "INSERT INTO real.road_segment (id, from_node_id, to_node_id, length_m, direction, reference_width_m) "
    "VALUES ('s9', 'n1', 'n2', 1, 'both', 0)",
    "INSERT INTO real.vehicle_profile (id, name, width_basis) VALUES ('v9', 'x', 'guess')",
    "INSERT INTO real.vehicle_profile (id, name, width_basis, input_width_m) "
    "VALUES ('v9', 'x', 'unknown', 'Infinity')",
    "INSERT INTO real.road_status (road_segment_id, vehicle_profile_id, observation_state) "
    "VALUES ('s1', 'v1', 'green')",
    "INSERT INTO real.road_status (road_segment_id, vehicle_profile_id, observation_state, version) "
    "VALUES ('s1', 'v1', 'missing', -1)",
])
def test_road_constraints_reject_invalid_rows(pg, statement):
    with psycopg.connect(pg.admin_dsn) as admin:
        admin.execute("INSERT INTO real.road_node (id) VALUES ('n1'), ('n2')")
        admin.execute("""INSERT INTO real.road_segment (id, from_node_id, to_node_id, length_m, direction)
            VALUES ('s1', 'n1', 'n2', 1, 'both')""")
        admin.execute("INSERT INTO real.vehicle_profile (id, name, width_basis) VALUES ('v1', 'x', 'unknown')")
        with pytest.raises(psycopg.errors.CheckViolation):
            admin.execute(statement)


def test_road_migration_downgrade_keeps_changed_status_and_photo_dependencies(pg, road_source):
    """변경 이력과 후속 사진 표가 있는 DB에서는 과거 도로 표를 단독 제거하지 않는다."""
    from alembic.util import CommandError

    module = runpy.run_path(str(ROOT / "migrations" / "versions" / ROAD_MIGRATION))
    # 경로 표(§336)가 도로 표를 가리키므로 함께 내리고 함께 올린다. 경로 기록은 없다.
    route = runpy.run_path(str(ROOT / "migrations" / "versions" / ROUTE_MIGRATION))
    retry = runpy.run_path(str(ROOT / "migrations" / "versions" / RETRY_MIGRATION))
    load_roads(pg, road_source, schemas=("real",))

    def run(step):
        engine = sa.create_engine("postgresql+psycopg://", creator=lambda: psycopg.connect(pg.admin_dsn))
        try:
            with engine.begin() as connection, Operations.context(MigrationContext.configure(connection)):
                if step == "downgrade":
                    retry["downgrade"]()
                    route["downgrade"]()
                module[step]()
                if step == "upgrade":
                    route["upgrade"]()
                    retry["upgrade"]()
        finally:
            engine.dispose()

    with psycopg.connect(pg.admin_dsn) as admin:
        admin.execute("UPDATE real.road_status SET version = 1 WHERE road_segment_id = "
                      "(SELECT min(road_segment_id) FROM real.road_status)")
    with pytest.raises(CommandError):
        run("downgrade")
    assert road_counts(pg)["road_status"] > 0

    with psycopg.connect(pg.admin_dsn) as admin:
        admin.execute("UPDATE real.road_status SET version = 0")
    with pytest.raises(sa.exc.InternalError):
        run("downgrade")
    with psycopg.connect(pg.admin_dsn) as admin:
        assert admin.execute(
            "SELECT to_regclass('real.road_status') IS NOT NULL, "
            "to_regclass('simulation.road_node') IS NOT NULL, "
            "to_regclass('real.analysis_result') IS NOT NULL"
        ).fetchone() == (True, True, True)
    assert road_counts(pg)["road_status"] > 0
    with psycopg.connect(pg.api_dsn) as api:
        assert api.execute("SELECT count(*) FROM simulation.road_status").fetchone() == (0,)


# ── 경로 API의 DB·근거 파일 연결(DECISIONS §336) ─────────────────────────

ROUTE_HEADERS = {"Authorization": "Bearer synthetic-http-token", "X-Dataset-Id": "real"}


def route_app(pg, store, registry=None):
    factory = lambda: psycopg.connect(pg.api_dsn)  # noqa: E731
    storage = object_storage(pg, store)
    service = NavigationService(PostgresNavigationSource(factory),
                                PostgresNavigationRepository(factory, storage))
    return create_app(token_registry=registry or operator_registry(), idempotency_executor=executor(pg),
                      read_executor=PostgresReadExecutor(factory), object_storage=storage,
                      navigation_service=service)


def route_rows(pg, schema="real"):
    with psycopg.connect(pg.admin_dsn) as admin:
        return admin.execute(sql.SQL(
            "SELECT id, job_status, route_status, reason_code, state_snapshot_key, claim_token FROM {}"
        ).format(sql.Identifier(schema, "route_query"))).fetchall()


def post_route(client, session_id, origin, destination, key, **body):
    return client.post("/api/v1/route-queries", headers={**ROUTE_HEADERS, "Idempotency-Key": key}, json={
        "control_session_id": session_id, "origin_node_id": origin, "destination_node_id": destination,
        "vehicle_profile_id": TEAM_VEHICLE, "analysis_job_id": None, "expected_road_versions": [],
        **body,
    })


def test_route_query_runs_on_db_and_keeps_snapshot_evidence(pg, road_source):
    """실제 도로 넣기 → catalog·도로망 → 세션 → 경로 접수·계산 → 결과 조회와 근거 파일."""
    load_roads(pg, road_source, schemas=("real",))
    store = MemoryObjectStore()
    with TestClient(route_app(pg, store)) as client:
        catalog = client.get("/api/v1/catalog", headers=ROUTE_HEADERS)
        assert catalog.status_code == 200, catalog.text
        catalog = catalog.json()
        assert catalog["road_data_url"] == "/api/v1/road-graph"
        assert catalog["road_graph_version"] == f"segments-sha256:{road_source[0].graph_sha256}"
        assert [(v["id"], v["input_width_m"], v["width_basis"]) for v in catalog["vehicle_profiles"]] == [
            (TEAM_VEHICLE, 2.5, "unknown"), (NARROW_VEHICLE, 1.9, "unknown")]
        assert catalog["analysis_configs"] == [{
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

        graph = client.get(catalog["road_data_url"], headers=ROUTE_HEADERS).json()
        assert graph["road_graph_version"] == catalog["road_graph_version"]
        segments = [f["properties"] for f in graph["features"] if f["properties"]["kind"] == "road_segment"]
        nodes = [f for f in graph["features"] if f["properties"]["kind"] == "road_node"]
        assert (len(segments), len(nodes)) == (len(road_source[0].segments), len(road_source[0].nodes))
        road = segments[0]

        session = client.post("/api/v1/control-sessions", json={},
                              headers={**ROUTE_HEADERS, "Idempotency-Key": "session-1"})
        assert session.status_code == 201, session.text
        session_id = session.json()["session_id"]

        accepted = post_route(client, session_id, road["from_node_id"], road["to_node_id"], "route-1",
                              expected_road_versions=[{"road_segment_id": road["road_segment_id"],
                                                       "version": 0}])
        assert accepted.status_code == 202, accepted.text
        query_id = accepted.json()["query_id"]
        # 재전송은 같은 조회를 돌려주고 근거 파일·조회를 다시 만들지 않는다.
        again = post_route(client, session_id, road["from_node_id"], road["to_node_id"], "route-1",
                           expected_road_versions=[{"road_segment_id": road["road_segment_id"],
                                                    "version": 0}])
        assert (again.status_code, again.json()["query_id"]) == (202, query_id)

        result = client.get(f"/api/v1/route-queries/{query_id}", headers=ROUTE_HEADERS).json()
    assert (result["job_status"], result["route_status"]) == ("completed", "available")
    assert result["road_graph_version"] == catalog["road_graph_version"]
    candidate = result["candidates"][0]
    assert candidate["distance_m"] > 0 and candidate["guidance_end_node_id"] == road["to_node_id"]
    assert {(s["has_cctv"], s["analysis_state"], s["snapshot_color"], s["effective_passability"])
            for s in candidate["segments"]} == {(False, "no_observation", None, "review_required")}

    [(row_id, job, route, reason, key, claim)] = route_rows(pg)
    assert (row_id, job, route, reason, claim) == (query_id, "completed", "available", None, None)
    evidence = [row for row in ledger_rows(pg) if row[0] == key]
    assert [(row[1], row[2]) for row in evidence] == [("evidence", "linked")]
    assert len(ledger_rows(pg)) == 1
    opened = store.open(key)
    snapshot, command = decode_snapshot(b"".join(opened.chunks), query_id=query_id, dataset_id="real")
    opened.close()
    assert len(snapshot.states) == len(road_source[0].segments)
    assert command.origin_node_id == road["from_node_id"]


def test_narrow_vehicle_route_reads_only_its_own_road_states(pg, road_source):
    """경로 성공률 KPI의 두 번째 차량(DECISIONS §372)도 같은 DB 흐름으로 계산한다."""
    load_roads(pg, road_source, schemas=("real",))
    store = MemoryObjectStore()
    road = road_source[0].segments[0]
    with TestClient(route_app(pg, store)) as client:
        session = client.post("/api/v1/control-sessions", json={},
                              headers={**ROUTE_HEADERS, "Idempotency-Key": "session-narrow"})
        accepted = post_route(client, session.json()["session_id"], road[2], road[3], "route-narrow",
                              vehicle_profile_id=NARROW_VEHICLE)
        assert accepted.status_code == 202, accepted.text
        query_id = accepted.json()["query_id"]
        result = client.get(f"/api/v1/route-queries/{query_id}", headers=ROUTE_HEADERS).json()
    assert (result["job_status"], result["route_status"]) == ("completed", "available")
    [(_, _, _, _, key, _)] = route_rows(pg)
    opened = store.open(key)
    snapshot, command = decode_snapshot(b"".join(opened.chunks), query_id=query_id, dataset_id="real")
    opened.close()
    assert command.vehicle_profile_id == snapshot.vehicle_profile_id == NARROW_VEHICLE
    assert {state.vehicle_profile_id for state in snapshot.states} == {NARROW_VEHICLE}
    assert len(snapshot.states) == len(road_source[0].segments)


def test_route_query_refuses_unbacked_state_analysis_link_and_missing_snapshot(pg, road_source):
    load_roads(pg, road_source, schemas=("real",))
    store = MemoryObjectStore()
    with TestClient(route_app(pg, store)) as client:
        graph = client.get("/api/v1/road-graph", headers=ROUTE_HEADERS).json()
        road = next(f["properties"] for f in graph["features"] if f["properties"]["kind"] == "road_segment")
        session_id = client.post("/api/v1/control-sessions", json={},
                                 headers={**ROUTE_HEADERS, "Idempotency-Key": "session-1"}).json()["session_id"]
        ends = (road["from_node_id"], road["to_node_id"])

        linked = post_route(client, session_id, *ends, "route-analysis", analysis_job_id="job-x")
        assert (linked.status_code, linked.json()["error"]["code"]) == (404, "not_found")

        # 근거 파일을 읽지 못하면 현재 상태로 다시 계산하지 않고 실패로 남긴다.
        store.fail("open", "s3_error")
        failed = post_route(client, session_id, *ends, "route-no-snapshot")
        assert failed.status_code == 202
        result = client.get(f"/api/v1/route-queries/{failed.json()['query_id']}", headers=ROUTE_HEADERS)
        assert (result.json()["job_status"], result.json()["reason_code"]) == ("failed", "snapshot_unavailable")

        # 분석·판단 표가 없는 상태 값은 근거 없이 해석하지 않는다.
        with psycopg.connect(pg.admin_dsn) as admin:
            admin.execute("UPDATE real.road_status SET observation_state = 'current' WHERE road_segment_id = %s",
                          (road["road_segment_id"],))
        unbacked = post_route(client, session_id, *ends, "route-unbacked")
        assert (unbacked.status_code, unbacked.json()["error"]["code"]) == (503, "dependency_unavailable")
    assert [row[1] for row in route_rows(pg)] == ["failed"]


def test_route_query_session_key_reuses_same_body_and_rejects_other_body(pg, road_source):
    """공통 재전송 기록은 주체별이라 다른 운영자의 같은 세션·키는 경로 저장소까지 온다(PR #325 리뷰).

    같은 내용이면 기존 조회를 돌려주고 다른 내용이면 409다(09 §4.3·03 §3.10). 어느 쪽도 조회·근거
    파일을 더 만들지 않는다. 두 운영자의 동시 접수는 시험하지 않는다(DECISIONS §336).
    """
    load_roads(pg, road_source, schemas=("real",))
    expires = (datetime.now(UTC) + timedelta(hours=1)).isoformat()
    registry = TokenRegistry.from_config({"tokens": [{
        "token_id": f"synthetic-{actor}", "actor_id": actor, "role": "operator",
        "token_sha256": hashlib.sha256(f"synthetic-{actor}".encode()).hexdigest(),
        "datasets": ["real"], "expires_at": expires,
    } for actor in ("operator-a", "operator-b")]})
    store = MemoryObjectStore()
    road = road_source[0].segments[0]
    with TestClient(route_app(pg, store, registry)) as client:
        def headers(actor, key):
            return {"Authorization": f"Bearer synthetic-{actor}", "X-Dataset-Id": "real",
                    "Idempotency-Key": key}

        session_id = client.post("/api/v1/control-sessions", json={},
                                 headers=headers("operator-a", "session-1")).json()["session_id"]
        body = {"control_session_id": session_id, "origin_node_id": road[2], "destination_node_id": road[3],
                "vehicle_profile_id": TEAM_VEHICLE, "analysis_job_id": None, "expected_road_versions": []}
        first = client.post("/api/v1/route-queries", json=body, headers=headers("operator-a", "route-1"))
        assert first.status_code == 202, first.text
        query_id = first.json()["query_id"]
        same = client.post("/api/v1/route-queries", json=body, headers=headers("operator-b", "route-1"))
        assert (same.status_code, same.json()["query_id"], same.json()["status_path"]) == (
            202, query_id, f"/api/v1/route-queries/{query_id}")
        seen = client.get(f"/api/v1/route-queries/{query_id}", headers=headers("operator-b", "read-1"))
        assert (seen.status_code, seen.json()["job_status"]) == (200, "completed")
        other = client.post("/api/v1/route-queries", headers=headers("operator-b", "route-1"),
                            json={**body, "origin_node_id": road[3], "destination_node_id": road[2]})
        assert (other.status_code, other.json()["error"]["code"]) == (409, "idempotency_conflict")
    assert [row[0] for row in route_rows(pg)] == [query_id]
    assert [row[1] for row in ledger_rows(pg)] == ["evidence"]


# ── 도로 속성 고치기(DECISIONS §337) ──────────────────────────────────

def segment_widths(pg, schema="real"):
    with psycopg.connect(pg.admin_dsn) as admin:
        return dict(admin.execute(sql.SQL("SELECT id, reference_width_m FROM {}").format(
            sql.Identifier(schema, "road_segment"))).fetchall())


def new_edition(network, change):
    """같은 도로망의 새 판. change(index, segment) → 바꾼 구간 튜플."""
    from dataclasses import replace as replace_dataclass

    return replace_dataclass(network, segments=[change(i, s) for i, s in enumerate(network.segments)])


def test_update_attributes_previews_then_changes_only_segment_attributes(pg, road_source):
    from db_load_roads import update_attributes  # tools/

    network, vehicles = road_source
    load_roads(pg, road_source)
    target = network.segments[0][0]
    # 첫 구간의 기준 폭과 출처(새 발행 파일 지문)만 바뀐 판.
    edition = new_edition(network, lambda i, s: (
        (*s[:7], 9.87, s[8].replace(network.graph_sha256, "f" * 64)) if i == 0 else s))
    before = segment_widths(pg)
    with psycopg.connect(pg.admin_dsn) as admin:
        preview = update_attributes(admin, edition, vehicles, ("real", "simulation"), apply=False)
    assert [(r["dataset"], r["rows"], r["reference_width_m"], r["source_ref"]) for r in preview] == [
        ("real", 1, 1, 1), ("simulation", 1, 1, 1)]
    assert segment_widths(pg) == before

    with psycopg.connect(pg.admin_dsn) as admin:
        update_attributes(admin, edition, vehicles, ("real",), apply=True)
    after = segment_widths(pg)
    assert after[target] == 9.87 and {k: v for k, v in after.items() if k != target} == {
        k: v for k, v in before.items() if k != target}
    assert segment_widths(pg, "simulation") == before
    with psycopg.connect(pg.admin_dsn) as admin:
        assert admin.execute("SELECT count(*), max(version) FROM real.road_status").fetchone() == (
            len(vehicles) * len(network.segments), 0)
        again = update_attributes(admin, edition, vehicles, ("real",), apply=True)
    assert again[0]["rows"] == 0


@pytest.mark.parametrize("change", ["moved_end", "removed", "vehicle", "analysis_table"])
def test_update_attributes_refuses_structure_vehicle_and_dependent_results(pg, road_source, change):
    from db_load_roads import LoadConflict, StructureChanged, update_attributes  # tools/

    network, vehicles = road_source
    load_roads(pg, road_source, schemas=("real",))
    if change == "moved_end":
        edition = new_edition(network, lambda i, s: (*s[:3], network.segments[1][3], *s[4:]) if i == 0 else s)
    elif change == "removed":
        from dataclasses import replace as replace_dataclass
        edition = replace_dataclass(network, segments=network.segments[1:])
    else:
        edition = network
    if change == "vehicle":
        # 차량 수는 그대로 두고 첫 차량의 폭만 바꾼다. 행 수 차이로 거절되면 폭 변경을 검사하지 못한다.
        vehicles = [(*vehicles[0][:2], 2.6, *vehicles[0][3:]), *vehicles[1:]]
    before = segment_widths(pg)
    expected = StructureChanged if change in ("moved_end", "removed") else LoadConflict
    with psycopg.connect(pg.admin_dsn, autocommit=True) as admin:
        if change == "analysis_table":
            road_id, vehicle_id = network.segments[0][0], vehicles[0][0]
            admin.execute("""INSERT INTO real.photo
                (id, version, road_segment_id, source_kind, label, received_at, updated_at,
                 created_by, updated_by, object_key, media_type, size_bytes, sha256,
                 image_width, image_height, image_orientation, masking_status,
                 privacy_review_ref, storage_status, retention_until)
                VALUES ('width-photo', 1, %s, 'field_photo', '', now(), now(), 'test', 'test',
                        'real/photo/width-test', 'image/png', 1, repeat('a', 64), 1, 1, 1,
                        'masked', 'review', 'available', now() + interval '5 days')""",
                (road_id,))
            admin.execute("""INSERT INTO real.analysis_job
                (id, client_run_id, requested_by, photo_id, road_segment_id, config_id,
                 vehicle_profile_id, input_sequence, publish_base_version, status)
                VALUES ('width-job', 'width-run', 'actor', 'width-photo', %s,
                        'cfg-segformer-b0-corridor-v1', %s, 1, 0, 'failed')""",
                (road_id, vehicle_id))
            admin.execute("""INSERT INTO real.analysis_result
                (id, analysis_job_id, photo_id, config_id, vehicle_profile_id, status,
                 publication_status, passage_deduction_state, vehicle_width_state)
                VALUES ('width-result', 'width-job', 'width-photo',
                        'cfg-segformer-b0-corridor-v1', %s, 'failed', 'history_only',
                        'unresolved', 'unresolved')""", (vehicle_id,))
        with pytest.raises(expected):
            update_attributes(admin, edition, vehicles, ("real",), apply=True)
    assert segment_widths(pg) == before


# ── 멈춘 경로 계산 복구(DECISIONS §337) ───────────────────────────────

class AcceptOnlyService:
    """접수만 하고 계산을 시작하지 않는 서비스(접수 확정 직후 서버가 꺼진 상황)."""

    def __init__(self, service):
        self._service = service

    def __getattr__(self, name):
        return getattr(self._service, name)

    def process_query(self, context, query_id):
        return False


def test_route_recovery_resumes_stalled_queries_and_stops_after_two_retries(pg, road_source, caplog):
    load_roads(pg, road_source, schemas=("real",))
    factory = lambda: psycopg.connect(pg.api_dsn)  # noqa: E731
    store = MemoryObjectStore()
    storage = object_storage(pg, store)
    routes = PostgresNavigationRepository(factory, storage)
    service = NavigationService(PostgresNavigationSource(factory), routes)
    app = create_app(token_registry=operator_registry(), idempotency_executor=executor(pg),
                     read_executor=PostgresReadExecutor(factory), object_storage=storage,
                     navigation_service=AcceptOnlyService(service))
    road = road_source[0].segments[0]
    with TestClient(app) as client:
        session_id = client.post("/api/v1/control-sessions", json={},
                                 headers={**ROUTE_HEADERS, "Idempotency-Key": "session-1"}).json()["session_id"]
        ids = [post_route(client, session_id, road[2], road[3], f"route-{n}").json()["query_id"]
               for n in range(4)]
    stalled, fresh, exhausted, waiting = ids
    with psycopg.connect(pg.admin_dsn) as admin:
        # 계산 중 꺼짐(2분 전), 방금 집어 든 계산, 이미 두 번 재시도한 계산, 오래 대기한 접수.
        for query_id, retries, age in ((stalled, 0, "2 minutes"), (fresh, 0, "0 seconds"),
                                       (exhausted, 2, "2 minutes")):
            admin.execute("""UPDATE real.route_query SET job_status = 'running', claim_token = 'dead',
                retry_count = %s, claimed_at = now() - %s::interval WHERE id = %s""", (retries, age, query_id))
        admin.execute("UPDATE real.route_query SET requested_at = now() - interval '2 minutes' WHERE id = %s",
                      (waiting,))

    def rows():
        with psycopg.connect(pg.admin_dsn) as admin:
            return {r[0]: r[1:] for r in admin.execute(
                "SELECT id, job_status, route_status, reason_code, retry_count, claim_token FROM real.route_query")}

    recovery = RouteRecovery(service, routes)
    with caplog.at_level("INFO", logger="firelane_api.audit"):
        assert recovery.sweep(timedelta(seconds=60))["real"] == 2
    events = [r.getMessage() for r in caplog.records if r.getMessage().startswith("event=route_recovery")]
    assert sorted(e.split(" outcome=")[1].split(" ")[0] for e in events) == ["failed", "retrying"]
    assert all("retry_count=" in e and "dropped" not in e for e in events)
    state = rows()
    assert state[stalled] == ("completed", "available", None, 1, None)
    assert state[waiting] == ("completed", "available", None, 0, None)
    assert state[fresh][0] == "running"
    assert state[exhausted] == ("failed", None, "calculation_interrupted", 2, None)

    # 서버가 켜질 때는 이 프로세스가 집어 든 계산이 없으므로 방금의 running도 끊긴 것으로 본다.
    recovery.sweep(timedelta(0))
    assert rows()[fresh] == ("completed", "available", None, 1, None)
    with psycopg.connect(pg.admin_dsn) as admin:
        assert admin.execute("SELECT count(*) FROM real.route_candidate").fetchone() == (3,)


def test_photo_analysis_migration_links_published_result_and_limits_writes(pg):
    """새 표·설정 발급·결과 FK·경계 판정·열 단위 실행 권한을 DB에서 확인한다."""
    engine = sa.create_engine("postgresql+psycopg://", creator=lambda: psycopg.connect(pg.admin_dsn))
    try:
        with engine.connect() as connection:
            transaction = connection.begin()
            try:
                for schema in ("real", "simulation"):
                    config = connection.exec_driver_sql(
                        f"SELECT passage_deduction_m, yellow_upper_m "
                        f"FROM {schema}.analysis_config "
                        "WHERE id = 'cfg-segformer-b0-corridor-v1'"
                    ).one()
                    assert config == (0.3, 0.3)
                    privileges = connection.exec_driver_sql(
                        "SELECT "
                        f"has_table_privilege('firelane_api', '{schema}.photo', 'INSERT'), "
                        f"has_column_privilege('firelane_api', '{schema}.road_status', "
                        "'analysis_result_id', 'UPDATE'), "
                        f"has_column_privilege('firelane_api', '{schema}.road_status', "
                        "'road_segment_id', 'UPDATE'), "
                        f"has_column_privilege('firelane_readonly', '{schema}.road_status', "
                        "'version', 'UPDATE')"
                    ).one()
                    assert privileges == (True, True, False, False)

                connection.exec_driver_sql("INSERT INTO real.road_node (id) VALUES ('n1'), ('n2')")
                connection.exec_driver_sql("""INSERT INTO real.road_segment
                    (id, from_node_id, to_node_id, length_m, direction, reference_width_m)
                    VALUES ('s1', 'n1', 'n2', 4, 'both', 4)""")
                connection.exec_driver_sql("""INSERT INTO real.vehicle_profile
                    (id, name, input_width_m, width_basis)
                    VALUES ('v1', 'team', 2.5, 'unknown')""")
                connection.exec_driver_sql("""INSERT INTO real.road_status
                    (road_segment_id, vehicle_profile_id, observation_state)
                    VALUES ('s1', 'v1', 'missing')""")
                connection.exec_driver_sql("""INSERT INTO real.photo
                    (id, version, road_segment_id, camera_id, source_kind, label, received_at,
                     updated_at, created_by, updated_by, object_key, media_type, size_bytes,
                     sha256, image_width, image_height, image_orientation, masking_status,
                     privacy_review_ref, scenario_id, scene_version, experiment_manifest_key,
                     storage_status, retention_until)
                    VALUES ('p1', 1, 's1', 'CCTV-test', 'simulation', '', now(), now(), 'test',
                            'test', 'real/photo/test', 'image/png', 1, repeat('a', 64), 1, 1, 1,
                            'not_required', 'review-1', 'scenario-1', 'scene-1',
                            'real/manifest/test', 'available', now() + interval '5 days')""")
                connection.exec_driver_sql("""INSERT INTO real.analysis_job
                    (id, client_run_id, requested_by, photo_id, road_segment_id, config_id,
                     vehicle_profile_id, input_sequence, publish_base_version, status)
                    VALUES ('j1', 'run-1', 'actor-1', 'p1', 's1',
                            'cfg-segformer-b0-corridor-v1', 'v1', 1, 0, 'succeeded')""")
                connection.exec_driver_sql("""INSERT INTO real.analysis_result
                    (id, analysis_job_id, photo_id, config_id, vehicle_profile_id, status,
                     publication_status, raw_free_width_m, free_width_m, vehicle_width_m,
                     margin_m, color, passage_deduction_state, vehicle_width_state,
                     road_status_version)
                    VALUES ('r1', 'j1', 'p1', 'cfg-segformer-b0-corridor-v1', 'v1',
                            'succeeded', 'published', 3.1, 2.8, 2.5, 0.3, 'yellow',
                            'applied', 'confirmed', 1)""")
                connection.exec_driver_sql("""UPDATE real.road_status
                    SET analysis_result_id = 'r1', observation_state = 'current', version = 1
                    WHERE road_segment_id = 's1' AND vehicle_profile_id = 'v1'""")
                assert connection.exec_driver_sql(
                    "SELECT analysis_result_id, version FROM real.road_status"
                ).one() == ("r1", 1)
                nested = connection.begin_nested()
                try:
                    with pytest.raises(sa.exc.IntegrityError):
                        connection.exec_driver_sql(
                            "UPDATE real.analysis_result SET color = 'green' WHERE id = 'r1'"
                        )
                finally:
                    nested.rollback()
            finally:
                transaction.rollback()
    finally:
        engine.dispose()
