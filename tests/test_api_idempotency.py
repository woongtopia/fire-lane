"""재전송 입력의 단위 검사. 실제 DB의 동시성 증거는 test_api_postgres.py가 제공한다."""
import hashlib
from datetime import UTC, datetime, timedelta

import psycopg
import pytest
from fastapi.testclient import TestClient
from psycopg import sql
from starlette.requests import Request

from contracts.api_v1 import OPERATE
from firelane_api.app import create_app
from firelane_api.auth import Principal, RequestContext, TokenRegistry
from firelane_api.errors import ApiError
from firelane_api.idempotency import (
    PostgresIdempotencyExecutor,
    ScopedTransaction,
    StoredResponse,
    canonical_json,
    execute_idempotent,
    request_operation,
    require_idempotency_key,
    validate_idempotency_key,
)
from firelane_api.routing import api_router


@pytest.mark.parametrize("timeout", [None, True, False, 0, -1, 1.5, "100", 2_147_483_648])
def test_claim_timeout_requires_explicit_positive_postgres_milliseconds(timeout):
    with pytest.raises(ValueError, match="claim timeout"):
        PostgresIdempotencyExecutor(lambda: None, claim_timeout_ms=timeout)


def test_claim_timeout_has_no_unagreed_default():
    with pytest.raises(TypeError, match="claim_timeout_ms"):
        PostgresIdempotencyExecutor(lambda: None)


@pytest.mark.parametrize("key", [None, "", " ", "has space", "line\nbreak", "한글", "a" * 129])
def test_key_rejects_missing_or_ambiguous_header(key):
    with pytest.raises(ApiError) as error:
        validate_idempotency_key(key)
    assert error.value.code == "malformed_request"


@pytest.mark.parametrize("key", ["run-1", "a" * 128, "550e8400-e29b-41d4-a716-446655440000"])
def test_key_accepts_stable_ascii_identity(key):
    assert validate_idempotency_key(key) == key


def test_duplicate_header_is_rejected_even_if_values_match():
    request = Request({"type": "http", "headers": [
        (b"idempotency-key", b"request-1"), (b"idempotency-key", b"request-1"),
    ]})
    with pytest.raises(ApiError):
        require_idempotency_key(request)


def test_fingerprint_input_ignores_object_order_but_preserves_arrays_and_null():
    assert canonical_json({"b": 2, "a": {"second": 2, "first": 1}}) == canonical_json(
        {"a": {"first": 1, "second": 2}, "b": 2}
    )
    assert canonical_json([1, 2]) != canonical_json([2, 1])
    assert canonical_json({}) != canonical_json({"value": None})
    assert canonical_json({"file_sha256": "a"}) != canonical_json({"file_sha256": "b"})


@pytest.mark.parametrize("value", [float("nan"), float("inf"), -float("inf"),
                                  {1: "not a JSON key"}, (1, 2), {"nested": [float("nan")]},
                                  {"not-json"}, "\ud800", {"name": "\udfff"},
                                  {"\ud800": "value"}, {"items": [{"\udc00": "value"}]}])
def test_fingerprint_rejects_non_json_values_without_silent_conversion(value):
    with pytest.raises(ApiError) as error:
        canonical_json(value)
    assert error.value.code == "invalid_input"


def test_canonical_json_preserves_valid_unicode_as_utf8():
    value = {"이름": "한글 😀", "😀": ["한글", "😀"]}
    expected = '{"이름":"한글 😀","😀":["한글","😀"]}'
    assert canonical_json(value).encode("utf-8") == expected.encode("utf-8")


@pytest.mark.parametrize("method,path", [
    ("GET", "/api/v1/photos"), ("post", "/api/v1/photos"),
    ("POST", "/other/photos"), ("POST", "/api/v1/photos/{photo_id}"),
    ("POST", "/api/v1/photos?replace=true"), ("POST", "/api/v1/photos#fragment"),
    ("POST", "/api/v1/../photos"), ("POST", "/api/v1//photos"),
    ("POST", "/api/v1/internal/jobs"), ("POST", "/api/v1/photos\n"),
])
def test_operation_requires_concrete_unambiguous_public_path(method, path):
    with pytest.raises(ValueError):
        request_operation(method, path)


def test_operation_keeps_resource_identity_and_method():
    assert request_operation("PUT", "/api/v1/photos/p-1") == "PUT /api/v1/photos/p-1"
    assert request_operation("PUT", "/api/v1/photos/p-1") != request_operation(
        "PUT", "/api/v1/photos/p-2"
    )
    assert request_operation("PUT", "/api/v1/photos/p-1") != request_operation(
        "POST", "/api/v1/photos/p-1"
    )


@pytest.mark.parametrize("response", [StoredResponse(500, {}), StoredResponse(204, {}),
    StoredResponse(201, {"bad": float("inf")}), StoredResponse(201, {}, replayed=True),
    StoredResponse(201, {"items": [{"name": "\ud800"}]}),
    StoredResponse(201, {"items": [{"\udc00": "value"}]})])
def test_success_storage_rejects_invalid_response(response):
    with pytest.raises((ValueError, ApiError)):
        PostgresIdempotencyExecutor._validate_response(response)


def test_table_helper_cannot_qualify_another_dataset():
    class TestContext:
        schema_name = "real"

    # 순수 이름 조립 검사다. DB 연결/트랜잭션의 대체 검사가 아니다.
    tx = ScopedTransaction(None, TestContext())
    assert tx.table("resource").as_string() == '"real"."resource"'
    for name in ("simulation.resource", "resource;DROP TABLE api_request", 'bad"name'):
        with pytest.raises(ValueError):
            tx.table(name)
    with pytest.raises(TypeError):
        tx.execute("SELECT * FROM simulation.resource")
    assert isinstance(tx.table("resource"), sql.Identifier)


def test_executor_rejects_unauthenticated_context_before_opening_database():
    def must_not_connect():
        pytest.fail("invalid authentication must not reach DB")

    with pytest.raises(TypeError):
        PostgresIdempotencyExecutor(must_not_connect, claim_timeout_ms=100).execute(
            None, method="POST", path="/api/v1/photos", key="key", payload={}, action=lambda _: None
        )


@pytest.mark.parametrize("payload", [
    {"name": "SECRET-INPUT\ud800"}, {"items": [{"SECRET-INPUT\udc00": "value"}]},
])
def test_executor_rejects_invalid_unicode_before_opening_database(payload):
    def must_not_connect():
        pytest.fail("잘못된 유니코드 입력은 DB 연결 전에 거절해야 합니다.")

    context = RequestContext(Principal(
        actor_id="actor-test", role="operator", datasets=frozenset({"real"}),
        expires_at=datetime(2099, 1, 1, tzinfo=UTC), token_id="unicode-test",
    ), "real")
    with pytest.raises(ApiError) as error:
        PostgresIdempotencyExecutor(must_not_connect, claim_timeout_ms=100).execute(
            context, method="POST", path="/api/v1/photos", key="key", payload=payload,
            action=lambda _: pytest.fail("잘못된 입력으로 저장을 실행하면 안 됩니다."),
        )
    assert error.value.code == "invalid_input"
    assert "SECRET-INPUT" not in str(error.value)


@pytest.mark.parametrize("method", ["POST", "PUT"])
@pytest.mark.parametrize("keys", [[], [("Idempotency-Key", "a"), ("Idempotency-Key", "a")]])
def test_public_mutation_requires_exactly_one_key_before_handler(method, keys):
    registry = TokenRegistry.from_config({"tokens": [{
        "token_id": "test-token", "token_sha256": hashlib.sha256(b"synthetic-token").hexdigest(),
        "actor_id": "operator-a", "role": "operator", "datasets": ["real"],
        "expires_at": (datetime.now(UTC) + timedelta(hours=1)).isoformat(),
    }]})
    router = api_router(permission=OPERATE)
    called = []

    @router.api_route("/test-resources", methods=[method])
    def mutation():
        called.append(True)
        return {"created": True}

    with TestClient(create_app(token_registry=registry, feature_routers=[router])) as client:
        response = client.request(method, "/api/v1/test-resources", headers=[
            ("Authorization", "Bearer synthetic-token"), ("X-Dataset-Id", "real"), *keys,
        ])
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "malformed_request"
    assert response.json()["error"]["request_id"] == response.headers["X-Request-Id"]
    assert called == []


@pytest.mark.parametrize("failure,status,code", [
    (None, 503, "dependency_unavailable"),
    (psycopg.OperationalError, 503, "dependency_unavailable"),
    (psycopg.InterfaceError, 503, "dependency_unavailable"),
    (psycopg.ProgrammingError, 500, "internal_error"),
    (psycopg.IntegrityError, 500, "internal_error"),
])
def test_http_helper_reports_missing_or_unavailable_storage_without_secrets(failure, status, code):
    # 연결 오류 유형을 주입하는 단위 검사다. 실제 DB 장애 증거는 PostgreSQL 검사에서 제공한다.
    secret = "postgres://private-user:secret-password@private-host/db"

    def connect():
        raise failure(secret)

    registry = TokenRegistry.from_config({"tokens": [{
        "token_id": "test-token", "token_sha256": hashlib.sha256(b"synthetic-token").hexdigest(),
        "actor_id": "operator-a", "role": "operator", "datasets": ["real"],
        "expires_at": (datetime.now(UTC) + timedelta(hours=1)).isoformat(),
    }]})
    router = api_router(permission=OPERATE)

    @router.post("/test-resources")
    def mutation(request: Request):
        def must_not_save(_):
            pytest.fail("저장소를 사용할 수 없으면 기능 저장을 실행하면 안 됩니다.")

        return execute_idempotent(request, payload={"value": 42}, action=must_not_save)

    engine = PostgresIdempotencyExecutor(connect, claim_timeout_ms=100) if failure else None
    with TestClient(create_app(
        token_registry=registry, feature_routers=[router], idempotency_executor=engine,
    )) as client:
        response = client.post("/api/v1/test-resources", headers={
            "Authorization": "Bearer synthetic-token", "X-Dataset-Id": "real",
            "Idempotency-Key": "key-1",
        })
    assert response.status_code == status
    assert response.json()["error"]["code"] == code
    assert response.json()["error"]["request_id"] == response.headers["X-Request-Id"]
    assert "secret-password" not in response.text
    assert "private-host" not in response.text
