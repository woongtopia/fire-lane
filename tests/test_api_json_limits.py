"""JSON 해석기 한도 초과와 기능 코드의 실패를 구분하는 합성 HTTP 회귀 검사."""
from __future__ import annotations

import hashlib
import json
import logging
import sys

import pytest
from fastapi.testclient import TestClient

from contracts.api_v1 import API_PREFIX, OPERATE, REQUEST_ID_HEADER
from firelane_api import audit
from firelane_api.app import create_app
from firelane_api.auth import TokenRegistry
from firelane_api.routing import api_router
from firelane_api.validation import parse_json_body


@pytest.fixture
def json_client():
    """실제 기능·DB에 연결하지 않고 처리기 진입 여부만 기록한다."""
    registry = TokenRegistry.from_config({"tokens": [{
        "token_id": "json-limits-test",
        "token_sha256": hashlib.sha256(b"json-limits-test-token").hexdigest(),
        "actor_id": "json-limits-actor", "role": "operator", "datasets": ["real"],
        "expires_at": "2099-01-01T00:00:00Z",
    }]})
    router = api_router(permission=OPERATE)
    calls = []

    @router.post("/_test/json-limits")
    def echo(body: dict) -> dict:
        calls.append(body)
        return body

    @router.post("/_test/handler-error/{kind}")
    def handler_error(kind: str, body: dict) -> dict:
        error_type = {"value": ValueError, "recursion": RecursionError}[kind]
        raise error_type("HANDLER-SECRET")

    with TestClient(
        create_app(token_registry=registry, feature_routers=[router]),
        headers={
            "Authorization": "Bearer json-limits-test-token", "X-Dataset-Id": "real",
            "Idempotency-Key": "json-limits-key", "Content-Type": "application/json",
        },
        raise_server_exceptions=False,
    ) as client:
        yield client, calls


def _over_limit_body(kind: str) -> bytes:
    if kind == "integer":
        digit_limit = sys.get_int_max_str_digits()
        if digit_limit == 0:
            pytest.skip("이 Python 실행 환경은 정수 문자열 자리수 제한을 사용하지 않습니다")
        value = b"9" * (digit_limit + 1)
    else:
        value = b"[" * 10000 + b"0" + b"]" * 10000
    return b'{"secret":"INPUT-SECRET","value":' + value + b"}"


@pytest.mark.parametrize("kind", ["integer", "nesting"])
def test_json_parser_limits_are_400_before_handler_and_next_request_succeeds(
    json_client, caplog, kind,
):
    caplog.set_level(logging.INFO, logger=audit.AUDIT_LOGGER)
    client, calls = json_client
    response = client.post(f"{API_PREFIX}/_test/json-limits", content=_over_limit_body(kind))

    assert response.status_code == 400
    error = response.json()["error"]
    assert error["code"] == "malformed_request"
    assert error["fields"] == {}
    assert error["request_id"] == response.headers[REQUEST_ID_HEADER]
    assert calls == []
    assert "INPUT-SECRET" not in response.text + caplog.text
    assert "event=api_error" not in caplog.text
    assert f"request_id={error['request_id']}" in caplog.text
    assert "status=400" in caplog.text

    body = {"message": "정상 한글 😀", "😀": ["다음 요청", 12]}
    followup = client.post(f"{API_PREFIX}/_test/json-limits", json=body)
    assert followup.status_code == 200
    assert followup.json() == body
    assert calls == [body]
    assert followup.headers[REQUEST_ID_HEADER] != error["request_id"]


@pytest.mark.parametrize("kind", ["integer", "nesting"])
def test_parser_limit_exception_has_no_original_body(kind):
    with pytest.raises(json.JSONDecodeError) as caught:
        parse_json_body(_over_limit_body(kind))
    assert caught.value.doc == ""
    assert "INPUT-SECRET" not in str(caught.value)


def test_non_finite_json_number_remains_422(json_client, caplog):
    caplog.set_level(logging.INFO, logger=audit.AUDIT_LOGGER)
    client, calls = json_client
    response = client.post(
        f"{API_PREFIX}/_test/json-limits", content=b'{"secret":"INPUT-SECRET","value":1e999}',
    )
    assert response.status_code == 422
    error = response.json()["error"]
    assert error["code"] == "invalid_input"
    assert "유한" in error["fields"]["body"]
    assert error["request_id"] == response.headers[REQUEST_ID_HEADER]
    assert calls == []
    assert "INPUT-SECRET" not in response.text + caplog.text
    assert "event=api_error" not in caplog.text


@pytest.mark.parametrize("kind", ["value", "recursion"])
def test_same_exception_from_feature_handler_remains_500(json_client, caplog, kind):
    caplog.set_level(logging.INFO, logger=audit.AUDIT_LOGGER)
    client, _ = json_client
    response = client.post(f"{API_PREFIX}/_test/handler-error/{kind}", json={})

    assert response.status_code == 500
    error = response.json()["error"]
    assert error["code"] == "internal_error"
    assert error["request_id"] == response.headers[REQUEST_ID_HEADER]
    assert "HANDLER-SECRET" not in response.text + caplog.text
    assert "event=api_error" in caplog.text
    assert f"request_id={error['request_id']}" in caplog.text
