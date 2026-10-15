"""실제 PostgreSQL에서 중복 요청·복구를 검사한다. 합성 자료만 사용하는 별도 DB 전용.

FIRELANE_API_TEST_ADMIN_DSN / FIRELANE_API_TEST_API_DSN을 설정하면 실행한다.
두 연결은 같은 firelane_api_test_* DB여야 하고 real/simulation/firelane_meta 스키마가
없어야 한다. fixture는 실제 마이그레이션으로 표를 만들고 자신이 만든 스키마만 정리한다.
기존 firelane DB에서는 거부한다. 비밀번호/DSN은 출력하지 않는다.
"""
from __future__ import annotations

import hashlib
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
from psycopg import sql
from pydantic import StrictInt
from starlette.requests import Request
from starlette.responses import JSONResponse

from contracts.api_v1 import OPERATE
from firelane_api.app import create_app
from firelane_api.auth import Principal, RequestContext, TokenRegistry
from firelane_api.errors import ApiError
from firelane_api.health import HealthService, postgres_probe
from firelane_api.idempotency import (
    PostgresIdempotencyExecutor,
    StoredResponse,
    canonical_json,
    execute_idempotent,
)
from firelane_api.routing import api_router
from firelane_api.validation import RequestModel

ROOT = Path(__file__).resolve().parents[1]
SCHEMAS = ("real", "simulation", "firelane_meta")
OPERATION = "POST /api/v1/test-resources"


@dataclass(frozen=True)
class PgTestDatabase:
    # pytest가 실패한 함수의 인자를 표시하더라도 연결 비밀번호를 노출하지 않는다.
    admin_dsn: str = field(repr=False)
    api_dsn: str = field(repr=False)

    def __getitem__(self, index):
        return (self.admin_dsn, self.api_dsn)[index]


@pytest.fixture(scope="module")
def pg_database():
    admin_dsn = os.environ.get("FIRELANE_API_TEST_ADMIN_DSN")
    api_dsn = os.environ.get("FIRELANE_API_TEST_API_DSN")
    if not admin_dsn and not api_dsn:
        pytest.skip("별도 PostgreSQL 시험 DB DSN 미설정: 실제 DB 검사는 실행하지 않음")
    if not admin_dsn or not api_dsn:
        pytest.fail("두 FIRELANE_API_TEST_*_DSN을 모두 설정해야 합니다.")
    with psycopg.connect(admin_dsn, autocommit=True) as admin:
        location = admin.execute("SELECT current_database(), inet_server_addr(), inet_server_port()").fetchone()
        if re.fullmatch(r"firelane_api_test_[a-z0-9_]+", location[0]) is None:
            pytest.fail("안전을 위해 firelane_api_test_* 전용 DB만 허용합니다.")
        with psycopg.connect(api_dsn) as api:
            assert api.execute("SELECT current_database(), inet_server_addr(), inet_server_port()").fetchone() == location
            assert api.execute("SELECT current_user").fetchone() == ("firelane_api",)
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
                                     "afc9f701b31e_grant_runtime_role_privileges.py"):
                            runpy.run_path(str(ROOT / "migrations" / "versions" / name))["upgrade"]()
            finally:
                engine.dispose()
            for schema in ("real", "simulation"):
                table = sql.Identifier(schema, "test_resource")
                admin.execute(sql.SQL("CREATE TABLE {} (id text PRIMARY KEY, value integer NOT NULL)").format(table))
                admin.execute(sql.SQL("GRANT SELECT, INSERT ON {} TO firelane_api").format(table))
            yield PgTestDatabase(admin_dsn, api_dsn)
        finally:
            for schema in reversed(created):
                admin.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))


@pytest.fixture
def pg(pg_database):
    admin_dsn = pg_database.admin_dsn
    # 위 fixture가 만든 합성 시험 표에만 적용한다. 일반 실행에서는 이 정리 코드가 없다.
    with psycopg.connect(admin_dsn) as admin:
        for schema in ("real", "simulation"):
            for table in ("api_request", "test_resource"):
                admin.execute(sql.SQL("TRUNCATE TABLE {}").format(sql.Identifier(schema, table)))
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


def http_app(engine, *, action=create_resource, lose_first_response=False):
    """이 파일에만 있는 합성 기능. 공통 인증/오류/재전송과 실제 DB를 함께 검사한다."""
    registry = TokenRegistry.from_config({"tokens": [{
        "token_id": "synthetic-http-token", "actor_id": "operator-a", "role": "operator",
        "token_sha256": hashlib.sha256(b"synthetic-http-token").hexdigest(),
        "datasets": ["real", "simulation"],
        "expires_at": (datetime.now(UTC) + timedelta(hours=1)).isoformat(),
    }]})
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
