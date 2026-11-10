"""공통 API 기반 — 요청 번호·공통 오류·입력 검사(#247, 09 §1·§1.2).

이 파일의 라우터는 공통 규칙을 확인하려고 여기서만 만든 합성 시험용이다.
실제 기능 API가 아니다.
"""
from __future__ import annotations

import hashlib
import io
import json
import logging
import re
import traceback

import pytest
from fastapi import APIRouter
from fastapi.testclient import TestClient
from pydantic import StrictInt, model_validator
from starlette.background import BackgroundTask
from starlette.responses import JSONResponse

from contracts.api_v1 import API_PREFIX, ERROR_STATUS, OPERATE, REQUEST_ID_HEADER
from firelane_api import audit
from firelane_api.app import create_app
from firelane_api.auth import TokenRegistry
from firelane_api.errors import ApiError
from firelane_api.routing import api_router
from firelane_api.validation import ClientRunId, FiniteFloat, RequestModel, UtcDateTime


class Inner(RequestModel):
    width_m: FiniteFloat


class EchoIn(RequestModel):
    client_run_id: ClientRunId
    width_m: FiniteFloat
    count: StrictInt
    captured_at: UtcDateTime | None  # 필수이고 null 허용
    inner: Inner
    note: str | None = None  # 선택


router = api_router(permission=OPERATE)


def test_registry():
    return TokenRegistry.from_config({"tokens": [{
        "token_id": "common-test", "token_sha256": hashlib.sha256(b"common-test-token").hexdigest(),
        "actor_id": "actor-test", "role": "operator", "datasets": ["real"],
        "expires_at": "2099-01-01T00:00:00Z",
    }]})


test_registry.__test__ = False


@router.post("/_test/echo")
def echo(body: EchoIn) -> dict:
    return body.model_dump(mode="json")


@router.get("/_test/boom")
def boom() -> dict:
    raise RuntimeError("secret-detail-must-not-leak")


VALID = {
    "client_run_id": "run-001",
    "width_m": 4.3,
    "count": 2,
    "captured_at": "2026-10-08T01:00:00Z",
    "inner": {"width_m": 2},
}

REQUEST_ID = re.compile(r"^req-[0-9a-f]{32}$")


@pytest.fixture
def client():
    with TestClient(
        create_app(token_registry=test_registry(), feature_routers=[router]),
        headers={"Authorization": "Bearer common-test-token", "X-Dataset-Id": "real",
                 "Idempotency-Key": "common-test-key"},
        raise_server_exceptions=False,
    ) as c:
        yield c


def post_raw(client: TestClient, raw: bytes, content_type: str | None = "application/json"):
    headers = {} if content_type is None else {"content-type": content_type}
    return client.post(f"{API_PREFIX}/_test/echo", content=raw, headers=headers)


def assert_error(response, code: str) -> dict:
    """공통 오류 모양과 상태 코드, 헤더와 본문의 요청 번호 일치를 확인한다."""
    assert response.status_code == ERROR_STATUS[code], response.text
    body = response.json()
    assert set(body) == {"error"}
    error = body["error"]
    assert set(error) == {"code", "message", "fields", "request_id"}
    assert error["code"] == code
    assert isinstance(error["fields"], dict)
    assert error["message"]
    assert error["request_id"] == response.headers[REQUEST_ID_HEADER]
    return error


# ── 요청 번호 ─────────────────────────────────────────────────


def test_every_response_carries_a_new_server_request_id(client):
    ok = client.post(f"{API_PREFIX}/_test/echo", json=VALID)
    missing = client.get(f"{API_PREFIX}/nowhere")
    assert ok.status_code == 200
    ids = {ok.headers[REQUEST_ID_HEADER], missing.headers[REQUEST_ID_HEADER]}
    assert len(ids) == 2
    assert all(REQUEST_ID.match(value) for value in ids)


def test_client_supplied_request_id_is_not_used(client):
    response = client.post(
        f"{API_PREFIX}/_test/echo", json=VALID, headers={REQUEST_ID_HEADER: "client-chosen"}
    )
    assert response.headers[REQUEST_ID_HEADER] != "client-chosen"
    assert REQUEST_ID.match(response.headers[REQUEST_ID_HEADER])


def test_client_run_id_and_request_id_are_separate(client):
    """같은 실행 ID로 두 번 보내도 HTTP 요청 번호는 매번 새로 붙는다."""
    first = client.post(f"{API_PREFIX}/_test/echo", json=VALID)
    second = client.post(f"{API_PREFIX}/_test/echo", json=VALID)
    assert first.json()["client_run_id"] == second.json()["client_run_id"] == "run-001"
    assert first.headers[REQUEST_ID_HEADER] != second.headers[REQUEST_ID_HEADER]
    assert "run-001" not in (first.headers[REQUEST_ID_HEADER], second.headers[REQUEST_ID_HEADER])


@pytest.mark.parametrize("value", ["-run", "run 001", "run/001", "실행-1", "r" * 129])
def test_client_run_id_is_an_opaque_string(client, value):
    response = client.post(f"{API_PREFIX}/_test/echo", json={**VALID, "client_run_id": value})
    assert response.status_code == 200
    assert response.json()["client_run_id"] == value


# ── 경로와 메서드 ─────────────────────────────────────────────


def test_unknown_path_is_common_404(client):
    assert_error(client.get(f"{API_PREFIX}/nowhere"), "not_found")


def test_trailing_slash_is_not_redirected(client):
    response = client.post(f"{API_PREFIX}/_test/echo/", json=VALID, follow_redirects=False)
    assert_error(response, "not_found")


def test_wrong_method_is_common_405_with_allow(client):
    response = client.get(f"{API_PREFIX}/_test/echo")
    assert_error(response, "method_not_allowed")
    assert response.headers["allow"] == "POST"


def test_docs_are_not_served(client):
    for path in ("/docs", "/redoc", "/openapi.json"):
        assert client.get(path).status_code == 404


# ── JSON 형식(400)과 본문 형식(415) ──────────────────────────


@pytest.mark.parametrize(
    "raw",
    [
        b'{"client_run_id": "run-001",',  # 깨진 JSON
        b'{"width_m": NaN}',
        b'{"width_m": Infinity}',
        b'{"width_m": -Infinity}',
        b'{"count": 1, "count": 2}',  # 같은 키 반복
        '{"note": "한글"}'.encode("cp949"),  # UTF-8 아님
        b'\xef\xbb\xbf{"count": 1}',  # BOM
        b"",  # 본문 없음
        b"[]",  # 객체가 아님
        b"null",
    ],
)
def test_malformed_json_is_400(client, raw):
    error = assert_error(post_raw(client, raw), "malformed_request")
    assert error["fields"] == {}


def test_nan_inside_nested_object_is_400(client):
    raw = b'{"inner": {"width_m": NaN}}'
    assert_error(post_raw(client, raw), "malformed_request")


@pytest.mark.parametrize("raw", [
    b'{"name": "SECRET-INPUT\\ud800"}',
    b'{"name": "SECRET-INPUT\\udfff"}',
    b'{"name": "SECRET-INPUT\\ud800\\ud800"}',
    b'{"name": "SECRET-INPUT\\udc00\\ud800"}',
    b'{"SECRET-INPUT\\ud800": "value"}',
    b'{"items": [{"name": "SECRET-INPUT\\udc00"}]}',
    b'{"items": [{"SECRET-INPUT\\udfff": "value"}]}',
])
def test_invalid_unicode_is_rejected_before_handler_without_exposing_input(raw, caplog):
    caplog.set_level(logging.INFO, logger=audit.AUDIT_LOGGER)
    unicode_router = api_router(permission=OPERATE)
    called = []

    @unicode_router.post("/_test/unicode")
    def unicode_input(body: dict) -> dict:
        called.append(True)
        return body

    with TestClient(
        create_app(token_registry=test_registry(), feature_routers=[unicode_router]),
        raise_server_exceptions=False,
    ) as client:
        response = client.post(f"{API_PREFIX}/_test/unicode", content=raw, headers={
            "Authorization": "Bearer common-test-token", "X-Dataset-Id": "real",
            "Idempotency-Key": "unicode-test", "Content-Type": "application/json",
        })
    error = assert_error(response, "malformed_request")
    assert error["fields"] == {}
    assert called == []
    assert "SECRET-INPUT" not in response.text + caplog.text
    assert "event=api_error" not in caplog.text


@pytest.mark.parametrize("ensure_ascii", [True, False])
def test_valid_unicode_values_and_keys_round_trip(client, ensure_ascii):
    # ASCII JSON의 정상 surrogate pair도 해석 후에는 하나의 이모지다.
    body = {"message": "한글 😀", "😀": ["한글", "😀"]}
    response = client.post(
        f"{API_PREFIX}/_test/free-json",
        content=json.dumps(body, ensure_ascii=ensure_ascii).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    assert response.status_code == 200
    assert response.json() == body


@pytest.mark.parametrize(
    "content_type",
    [None, "text/plain", "application/x-www-form-urlencoded", "application/json; charset=latin-1"],
)
def test_json_routes_require_json_content_type(client, content_type):
    response = post_raw(client, json.dumps(VALID).encode(), content_type)
    assert_error(response, "unsupported_media_type")


def test_json_with_utf8_charset_is_accepted(client):
    response = post_raw(client, json.dumps(VALID).encode(), "application/json; charset=UTF-8")
    assert response.status_code == 200


# ── 값 검사(422) ──────────────────────────────────────────────


def test_valid_body_round_trips_with_utc_z(client):
    response = client.post(f"{API_PREFIX}/_test/echo", json={**VALID, "captured_at": "2026-10-08T01:00:00+00:00"})
    assert response.status_code == 200
    body = response.json()
    assert body["captured_at"] == "2026-10-08T01:00:00Z"
    assert body["inner"]["width_m"] == 2.0
    assert body["note"] is None  # 선택 항목 생략은 null(미지정)이며 0이 아니다


@pytest.mark.parametrize(
    ("patch", "field", "reason"),
    [
        ({"width_m": None}, "body.width_m", "null"),
        ({"count": None}, "body.count", "null"),
        ({"width_m": "4.3"}, "body.width_m", "형식"),
        ({"width_m": True}, "body.width_m", "형식"),
        ({"count": 2.0}, "body.count", "형식"),
        ({"count": "2"}, "body.count", "형식"),
        ({"width_m": 1e400}, "body", "유한"),
        ({"inner": {"width_m": -1e400}}, "body", "유한"),
        ({"captured_at": "2026-10-08T10:00:00+09:00"}, "body.captured_at", "UTC"),
        ({"captured_at": "2026-10-08T01:00:00"}, "body.captured_at", "UTC"),
        ({"captured_at": "2026-10-08"}, "body.captured_at", "UTC"),
        ({"captured_at": "어제"}, "body.captured_at", "UTC"),
        ({"captured_at": 1760000000}, "body.captured_at", "UTC"),
        ({"unknown": 1}, "body.<extra>", "정의되지 않은"),
        ({"inner": {"width_m": 1, "extra": 2}}, "body.inner.<extra>", "정의되지 않은"),
    ],
)
def test_invalid_values_are_422_with_field_reason(client, patch, field, reason):
    # 1e400은 파이썬에서 inf라 json.dumps가 Infinity로 쓴다. JSON 숫자 1e400으로 되돌린다.
    raw = json.dumps({**VALID, **patch}).encode().replace(b"Infinity", b"1e400")
    error = assert_error(post_raw(client, raw), "invalid_input")
    assert reason in error["fields"][field]


@pytest.mark.parametrize("name", ["client_run_id", "width_m", "count", "captured_at", "inner"])
def test_required_keys_must_be_present(client, name):
    """captured_at처럼 null을 허용하는 필수 항목도 키는 있어야 한다."""
    body = {key: value for key, value in VALID.items() if key != name}
    error = assert_error(client.post(f"{API_PREFIX}/_test/echo", json=body), "invalid_input")
    assert error["fields"] == {f"body.{name}": "필수 항목입니다."}


def test_nullable_required_key_accepts_null(client):
    response = client.post(f"{API_PREFIX}/_test/echo", json={**VALID, "captured_at": None})
    assert response.status_code == 200
    assert response.json()["captured_at"] is None


def test_validation_errors_do_not_echo_input(client):
    error = assert_error(
        client.post(f"{API_PREFIX}/_test/echo", json={**VALID, "width_m": "SECRET-INPUT"}),
        "invalid_input",
    )
    assert "SECRET-INPUT" not in str(error)


# ── 처리기 밖 예외(500) ───────────────────────────────────────


def test_unhandled_error_is_500_without_detail(client, caplog):
    caplog.set_level(logging.INFO, logger=audit.AUDIT_LOGGER)
    response = client.get(f"{API_PREFIX}/_test/boom")
    error = assert_error(response, "internal_error")
    assert "secret-detail" not in response.text
    events = [r.getMessage() for r in caplog.records if r.name == audit.AUDIT_LOGGER]
    assert any(e.startswith("event=api_error ") and "error=RuntimeError" in e for e in events)
    assert all("secret-detail" not in e for e in events)
    assert any(f"request_id={error['request_id']}" in e and "status=500" in e for e in events)


# ── 라우터 연결 규칙 ──────────────────────────────────────────


def test_feature_router_must_use_api_router():
    plain = APIRouter(prefix=API_PREFIX)

    @plain.get("/_test/plain")
    def plain_route() -> dict:
        return {}

    with pytest.raises(ValueError, match="ApiRoute"):
        create_app(token_registry=test_registry(), feature_routers=[plain])

    with pytest.raises(ValueError, match="prefix"):
        create_app(token_registry=test_registry(), feature_routers=[APIRouter()])


def test_authentication_is_mandatory_even_without_cli():
    with pytest.raises(ValueError, match="token_registry"):
        create_app()


def test_custom_validation_errors_and_unknown_keys_do_not_expose_values(client):
    response = client.post(f"{API_PREFIX}/_test/echo", json={**VALID, "TOKEN-SECRET": "secret"})
    assert_error(response, "invalid_input")
    assert "TOKEN-SECRET" not in response.text


class CrossFieldInput(RequestModel):
    value: str

    @model_validator(mode="after")
    def validate_combination(self):
        raise ValueError(f"received secret: {self.value}")


@router.post("/_test/cross-field")
def cross_field(body: CrossFieldInput) -> dict:
    return {}


def test_model_level_validation_is_422_and_hides_exception(client):
    response = client.post(f"{API_PREFIX}/_test/cross-field", json={"value": "TOKEN-SECRET"})
    assert_error(response, "invalid_input")
    assert "TOKEN-SECRET" not in response.text


@router.post("/_test/free-json")
def free_json(body: dict) -> dict:
    return body


def test_overflow_in_untyped_nested_json_is_rejected(client):
    response = client.post(
        f"{API_PREFIX}/_test/free-json", content=b'{"nested": {"value": 1e999}}',
        headers={"Content-Type": "application/json"},
    )
    assert_error(response, "invalid_input")


# ── 감사 사건 ─────────────────────────────────────────────────


def test_each_request_leaves_one_audit_line(client, caplog):
    caplog.set_level(logging.INFO, logger=audit.AUDIT_LOGGER)
    response = client.post(f"{API_PREFIX}/_test/echo", json=VALID)
    request_id = response.headers[REQUEST_ID_HEADER]
    lines = [r.getMessage() for r in caplog.records if f"request_id={request_id}" in r.getMessage()]
    assert len(lines) == 1
    assert lines[0].startswith("event=api_request ")
    assert f"route={API_PREFIX}/_test/echo" in lines[0]
    assert "method=POST" in lines[0] and "status=200" in lines[0]
    assert "reason=" not in lines[0]


def test_same_status_errors_keep_distinct_safe_codes_in_request_log(caplog):
    caplog.set_level(logging.INFO, logger=audit.AUDIT_LOGGER)
    failure_router = api_router(permission=OPERATE)
    failure = {"code": "policy_unresolved"}

    @failure_router.get("/_test/conflict")
    def conflict():
        raise ApiError(
            failure["code"], "synthetic-secret-message",
            fields={"synthetic-secret-field": "synthetic-secret-value"},
        )

    with TestClient(
        create_app(token_registry=test_registry(), feature_routers=[failure_router]),
        headers={"Authorization": "Bearer common-test-token", "X-Dataset-Id": "real"},
    ) as client:
        for code in ("policy_unresolved", "storage_unavailable"):
            failure["code"] = code
            response = client.get(f"{API_PREFIX}/_test/conflict")
            error = assert_error(response, code)
            lines = [record.getMessage() for record in caplog.records
                     if record.name == audit.AUDIT_LOGGER
                     and f"request_id={error['request_id']}" in record.getMessage()]
            assert len(lines) == 1
            assert lines[0].startswith("event=api_request ")
            assert "status=409" in lines[0] and f"reason={code}" in lines[0]
    assert "synthetic-secret" not in caplog.text


@pytest.mark.parametrize("method, path, kwargs, code", [
    ("GET", "/nowhere", {}, "not_found"),
    ("GET", "/_test/echo", {}, "method_not_allowed"),
    ("POST", "/_test/echo", {"json": {**VALID, "width_m": "synthetic-secret-input"}}, "invalid_input"),
    ("POST", "/_test/echo", {"content": b"{", "headers": {"Content-Type": "application/json"}},
     "malformed_request"),
    ("POST", "/_test/echo", {"json": []}, "malformed_request"),
    ("POST", "/_test/echo", {"json": VALID, "headers": {"Authorization": "Bearer missing"}},
     "authentication_required"),
    ("GET", "/_test/boom", {}, "internal_error"),
])
def test_common_failure_paths_add_only_safe_code_to_request_log(client, caplog, method, path, kwargs, code):
    caplog.set_level(logging.INFO, logger=audit.AUDIT_LOGGER)
    response = client.request(method, f"{API_PREFIX}{path}", **kwargs)
    error = assert_error(response, code)
    lines = [record.getMessage() for record in caplog.records
             if record.name == audit.AUDIT_LOGGER
             and record.getMessage().startswith("event=api_request ")
             and f"request_id={error['request_id']}" in record.getMessage()]
    assert len(lines) == 1
    assert f"reason={code}" in lines[0]
    assert "synthetic-secret" not in caplog.text


def test_audit_line_keeps_only_known_keys_in_ascii():
    line = audit.format_event(
        "api_request",
        {"reason": "줄\n바꿈 event=fake — 😀", "token": "secret-token", "status": 200},
    )
    assert line.isascii()
    assert "\n" not in line
    assert "secret-token" not in line
    assert line.count(" event=") == 0  # 값 안의 가짜 사건 표기는 인코딩된다
    assert line.endswith("dropped=1")
    line.encode("cp949")  # cp949 콘솔에서도 출력할 수 있다


def test_analysis_job_audit_allows_job_id_but_not_credentials_or_photo_paths():
    job_id = "job-" + "a" * 32
    line = audit.format_event("analysis_job", {
        "job_id": job_id, "reason": "실패\n다음 줄", "outcome": "failed",
        "token": "secret-token", "claim_token_hash": "secret-hash",
        "photo_path": "secret-photo-path", "presigned_url": "secret-signed-url",
    })
    assert f"job_id={job_id}" in line
    assert "secret-" not in line
    assert line.endswith("dropped=4")
    assert line.isascii() and "\n" not in line
    line.encode("cp949")


@router.get("/_test/audit-context")
def audit_context() -> dict:
    audit.emit("feature_saved", outcome="completed")
    return {}


def test_feature_audit_in_threadpool_keeps_current_request_id(client, caplog):
    caplog.set_level(logging.INFO, logger=audit.AUDIT_LOGGER)
    first = client.get(f"{API_PREFIX}/_test/audit-context")
    second = client.get(f"{API_PREFIX}/_test/audit-context")
    events = [record.getMessage() for record in caplog.records if "event=feature_saved" in record.getMessage()]
    assert len(events) == 2
    assert f"request_id={first.headers[REQUEST_ID_HEADER]}" in events[0]
    assert f"request_id={second.headers[REQUEST_ID_HEADER]}" in events[1]
    assert audit.CURRENT_REQUEST_ID.get() is None


def test_exception_after_response_start_does_not_leak_through_server_traceback(caplog):
    caplog.set_level(logging.INFO, logger=audit.AUDIT_LOGGER)
    late_router = api_router(permission=OPERATE)

    def fail_after_response():
        raise OSError("synthetic-late-secret-credential")

    @late_router.get("/_test/late-error")
    def late_error():
        return JSONResponse({}, background=BackgroundTask(fail_after_response))

    with TestClient(create_app(token_registry=test_registry(), feature_routers=[late_router])) as client:
        with pytest.raises(RuntimeError, match="API response interrupted") as error:
            client.get("/api/v1/_test/late-error", headers={
                "Authorization": "Bearer common-test-token", "X-Dataset-Id": "real",
            })
    # Uvicorn의 예외 기록에 쓰이는 표준 traceback까지 원문이 빠져야 한다.
    rendered = "".join(traceback.format_exception(error.value)) + caplog.text
    assert "synthetic-late-secret-credential" not in rendered
    assert "request_id=req-" in rendered
    assert "event=api_error" in rendered
    request_events = [record.getMessage() for record in caplog.records
                      if record.getMessage().startswith("event=api_request ")]
    assert len(request_events) == 1
    assert "status=200" in request_events[0] and "reason=internal_error" in request_events[0]


class _BrokenHandler(logging.Handler):
    def emit(self, record: logging.LogRecord) -> None:
        raise OSError("disk full")

    def handleError(self, record: logging.LogRecord) -> None:
        raise OSError("still broken")


def test_logging_failure_does_not_stop_requests(client):
    logger = logging.getLogger(audit.AUDIT_LOGGER)
    previous = logger.level
    logger.setLevel(logging.INFO)  # INFO를 실제로 내보내야 고장 난 처리기가 불린다
    broken = _BrokenHandler()
    logger.addHandler(broken)
    try:
        assert client.post(f"{API_PREFIX}/_test/echo", json=VALID).status_code == 200
        assert client.get(f"{API_PREFIX}/_test/boom").status_code == 500
    finally:
        logger.removeHandler(broken)
        logger.setLevel(previous)


def test_audit_lines_print_on_cp949_console(client):
    stream = io.TextIOWrapper(io.BytesIO(), encoding="cp949", errors="strict")
    handler = logging.StreamHandler(stream)
    logger = logging.getLogger(audit.AUDIT_LOGGER)
    previous = logger.level
    logger.setLevel(logging.INFO)
    logger.addHandler(handler)
    try:
        response = client.post(f"{API_PREFIX}/_test/echo", json={**VALID, "note": "한글 — 😀"})
        assert response.status_code == 200
        handler.flush()
        stream.seek(0)
        assert "event=api_request" in stream.read()
    finally:
        logger.removeHandler(handler)
        logger.setLevel(previous)
