"""팀 화면 로그인 세션(DECISIONS §399). 합성 토큰·비밀번호와 메모리 세션만 사용한다.

로그인 한 번 뒤의 쿠키 요청이 기존 토큰 주체(사용자·역할·데이터셋)를 그대로 쓰는지,
미로그인·실패·만료·로그아웃·회수에서 작업 요청을 거절하는지 확인한다. 실제 사진 등록·
분석 흐름은 tests/test_api_photo_analysis.py의 임시 PostgreSQL 시험이 같은 쿠키로 확인한다.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from starlette.requests import Request

from contracts.api_v1 import OPERATE, READ
from firelane_api.app import create_app
from firelane_api.auth import (
    SESSION_COOKIE,
    FileTokenRegistry,
    TokenRegistry,
    hash_password,
    resolve_context,
)
from firelane_api.errors import ApiError
from firelane_api.login import LoginSessions
from firelane_api.routing import api_router

PASSWORD = "synthetic-login-password"
PASSWORD_HASH = hash_password(PASSWORD)  # scrypt 계산은 한 번만 한다.


def entry(role="operator", **changes):
    """운영 값이 아닌 합성 토큰 항목. worker 외에는 login-<역할> 아이디를 붙인다."""
    item = {
        "token_id": f"token-{role}", "actor_id": f"actor-{role}", "role": role,
        "datasets": ["simulation"], "expires_at": "2099-01-01T00:00:00Z",
        "token_sha256": hashlib.sha256(f"synthetic-{role}".encode()).hexdigest(),
    }
    if role != "worker":
        item |= {"login_id": f"login-{role}", "password_scrypt": PASSWORD_HASH}
    return item | changes


def config(*entries):
    return {"tokens": list(entries) or [entry("viewer"), entry("operator")]}


def probe_routers():
    reader = api_router(permission=READ)
    writer = api_router(permission=OPERATE)

    def identity(request: Request) -> dict:
        context = resolve_context(request)
        return {"actor_id": context.actor_id, "role": context.principal.role, "dataset": context.dataset_id}

    reader.get("/probe")(identity)
    writer.post("/probe")(identity)
    return [reader, writer]


def api(registry=None, **options) -> TestClient:
    app = create_app(token_registry=registry or TokenRegistry.from_config(config()),
                     feature_routers=probe_routers(), **options)
    # 세션 쿠키는 Secure이므로 HTTPS 주소로 시험한다.
    return TestClient(app, base_url="https://testserver")


def login(client, login_id="login-operator", password=PASSWORD):
    return client.post("/api/v1/session", json={"login_id": login_id, "password": password})


WORK = {"X-Dataset-Id": "simulation", "Idempotency-Key": "synthetic-login-write"}


def test_registry_accepts_login_only_for_screen_roles_with_unique_ids():
    TokenRegistry.from_config(config(entry("viewer"), entry("operator"), entry("reviewer"), entry("worker")))
    invalid = [
        entry("worker", login_id="login-worker", password_scrypt=PASSWORD_HASH),
        {key: value for key, value in entry("operator").items() if key != "password_scrypt"},
        entry("operator", password_scrypt="sha256:" + "0" * 64),
        entry("operator", password_scrypt=PASSWORD_HASH.replace(":16384:", ":2:")),
        entry("operator", login_id=" spaced"),
    ]
    for item in invalid:
        with pytest.raises(ValueError):
            TokenRegistry.from_config(config(item))
    with pytest.raises(ValueError):
        TokenRegistry.from_config(config(entry("viewer"), entry("operator", login_id="login-viewer")))
    assert PASSWORD not in PASSWORD_HASH and hash_password(PASSWORD) != PASSWORD_HASH  # 새 salt


def test_login_once_then_work_requests_use_the_token_identity_role_and_dataset():
    client = api()
    response = login(client)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["actor_id"] == "actor-operator" and body["role"] == "operator"
    assert body["datasets"] == ["simulation"]
    expires = datetime.fromisoformat(body["expires_at"].replace("Z", "+00:00"))
    assert timedelta(hours=11) < expires - datetime.now(UTC) <= timedelta(hours=12)
    cookie = response.headers["set-cookie"]
    for part in (f"{SESSION_COOKIE}=", "HttpOnly", "Secure", "SameSite=lax", "Path=/", "Max-Age="):
        assert part in cookie
    assert PASSWORD not in response.text and PASSWORD not in cookie
    assert "token" not in body and "token_sha256" not in json.dumps(body)

    # 이후 요청에는 Authorization이 없다. 브라우저처럼 쿠키만 다시 보낸다.
    assert client.get("/api/v1/session").json()["actor_id"] == "actor-operator"
    read = client.get("/api/v1/probe", headers={"X-Dataset-Id": "simulation"})
    assert read.status_code == 200
    assert read.json() == {"actor_id": "actor-operator", "role": "operator", "dataset": "simulation"}
    assert client.post("/api/v1/probe", headers=WORK).status_code == 200
    # 데이터셋 선택·권한·재전송 키 규칙은 Bearer와 같다.
    assert client.get("/api/v1/probe").status_code == 400
    assert client.get("/api/v1/probe", headers={"X-Dataset-Id": "real"}).status_code == 403
    assert client.post("/api/v1/probe", headers={"X-Dataset-Id": "simulation"}).status_code == 400


def test_each_login_keeps_its_own_role():
    client = api()
    assert login(client, "login-viewer").status_code == 200
    assert client.get("/api/v1/probe", headers={"X-Dataset-Id": "simulation"}).json()["actor_id"] == "actor-viewer"
    denied = client.post("/api/v1/probe", headers=WORK)
    assert denied.status_code == 403 and denied.json()["error"]["code"] == "forbidden"


@pytest.mark.parametrize("change", [
    {"login_id": "login-operator", "password": "wrong-password"},
    {"login_id": "login-missing", "password": PASSWORD},
    {"login_id": "login-expired", "password": PASSWORD},
    {"login_id": "login-revoked", "password": PASSWORD},
    {"login_id": "login-disabled", "password": PASSWORD},
    {"login_id": "login-operator", "password": ""},
    {"login_id": 7, "password": PASSWORD},
])
def test_failed_login_is_one_401_without_a_session(change):
    registry = TokenRegistry.from_config(config(
        entry("operator"),
        entry("viewer", login_id="login-expired", expires_at="2020-01-01T00:00:00Z"),
        entry("reviewer", login_id="login-revoked", revoked=True),
        entry("operator", token_id="token-disabled", actor_id="actor-disabled", login_id="login-disabled",
              disabled=True, token_sha256=hashlib.sha256(b"synthetic-disabled").hexdigest()),
    ))
    client = api(registry)
    response = client.post("/api/v1/session", json=change)
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "authentication_required"
    assert response.json()["error"]["message"] == "아이디·비밀번호가 맞지 않거나 사용 기간이 끝난 계정입니다."
    assert "set-cookie" not in response.headers
    assert client.get("/api/v1/probe", headers={"X-Dataset-Id": "simulation"}).status_code == 401


@pytest.mark.parametrize(("send", "status"), [
    ({"content": b'{"login_id":"login-operator","password":"x"}',
      "headers": {"Content-Type": "application/x-www-form-urlencoded"}}, 415),
    ({"content": b"{", "headers": {"Content-Type": "application/json"}}, 400),
    ({"json": {"login_id": "login-operator"}}, 422),
    ({"json": {"login_id": "login-operator", "password": PASSWORD, "role": "reviewer"}}, 422),
    ({"content": b"x" * 5000, "headers": {"Content-Type": "application/json"}}, 413),
])
def test_login_accepts_only_a_small_json_body(send, status):
    response = api().post("/api/v1/session", **send)
    assert response.status_code == status
    assert "set-cookie" not in response.headers


def test_login_stops_reading_a_split_body_as_soon_as_it_passes_the_limit():
    # TestClient는 본문을 한 번에 보내므로 조각 수를 세려고 ASGI로 직접 호출한다.
    received, sent = 0, []

    async def receive():
        nonlocal received
        received += 1
        return {"type": "http.request", "body": b"x" * 4096, "more_body": received < 256}

    async def send(message):
        sent.append(message)

    scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "POST",
             "scheme": "https", "server": ("testserver", 443), "client": ("testclient", 1),
             "path": "/api/v1/session", "raw_path": b"/api/v1/session", "query_string": b"", "root_path": "",
             "headers": [(b"host", b"testserver"), (b"content-type", b"application/json")]}
    asyncio.run(api().app(scope, receive, send))

    assert sent[0]["status"] == 413
    assert received == 2  # 첫 조각은 한도와 같고 두 번째 조각에서 넘는다. 나머지 254개는 읽지 않는다.


def test_not_logged_in_logout_and_tampered_cookies_are_rejected():
    client = api()
    assert client.get("/api/v1/session").status_code == 401
    assert client.get("/api/v1/probe", headers={"X-Dataset-Id": "simulation"}).status_code == 401
    session_id = login(client).cookies[SESSION_COOKIE]
    logout = client.delete("/api/v1/session")
    assert logout.status_code == 204
    assert f'{SESSION_COOKIE}=""' in logout.headers["set-cookie"] and "Max-Age=0" in logout.headers["set-cookie"]
    # 쿠키를 지우지 않은 브라우저가 옛 값을 다시 보내도 서버 세션이 없어 거절된다.
    replay = TestClient(client.app, base_url="https://testserver")
    for value in (session_id, session_id[:-1] + ("A" if session_id[-1] != "A" else "B"), "short"):
        headers = {"Cookie": f"{SESSION_COOKIE}={value}", **WORK}
        assert replay.get("/api/v1/session", headers=headers).status_code == 401
        assert replay.post("/api/v1/probe", headers=headers).status_code == 401
    assert client.delete("/api/v1/session").status_code == 204  # 이미 로그아웃해도 같은 결과


def test_session_expires_at_its_limit_or_earlier_token_expiry():
    now = [datetime(2026, 10, 30, 0, 0, tzinfo=UTC)]
    sessions = LoginSessions(clock=lambda: now[0])
    registry = TokenRegistry.from_config(config(entry("operator", expires_at="2026-10-30T03:00:00Z")))
    session_id, expires = sessions.create(registry.principal_for("token-operator", now=now[0]))
    assert expires == datetime(2026, 10, 30, 3, 0, tzinfo=UTC)  # 12시간보다 이른 토큰 만료
    assert sessions.lookup(session_id) == ("token-operator", expires)
    now[0] = expires
    assert sessions.lookup(session_id) is None

    later = LoginSessions(clock=lambda: now[0])
    other, until = later.create(TokenRegistry.from_config(config()).principal_for("token-operator"))
    assert until == now[0] + timedelta(hours=12)
    now[0] = until + timedelta(seconds=1)
    assert later.lookup(other) is None


def test_expired_session_is_rejected_over_http():
    now = [datetime.now(UTC)]
    client = api(login_sessions=LoginSessions(clock=lambda: now[0]))
    assert login(client).status_code == 200
    assert client.get("/api/v1/probe", headers={"X-Dataset-Id": "simulation"}).status_code == 200
    now[0] += timedelta(hours=12, seconds=1)
    assert client.get("/api/v1/session").status_code == 401
    assert client.get("/api/v1/probe", headers={"X-Dataset-Id": "simulation"}).status_code == 401


def test_revoking_or_removing_the_login_ends_existing_sessions_on_the_next_request(tmp_path):
    path = tmp_path / "tokens.json"
    path.write_text(json.dumps(config()), encoding="utf-8")
    client = api(FileTokenRegistry(path))
    assert login(client).status_code == 200
    assert client.get("/api/v1/probe", headers={"X-Dataset-Id": "simulation"}).status_code == 200
    path.write_text(json.dumps(config(entry("viewer"), entry("operator", revoked=True))), encoding="utf-8")
    assert client.get("/api/v1/probe", headers={"X-Dataset-Id": "simulation"}).status_code == 401
    path.write_text(json.dumps(config(entry("viewer"), {
        key: value for key, value in entry("operator").items() if key not in {"login_id", "password_scrypt"}
    })), encoding="utf-8")
    assert client.get("/api/v1/probe", headers={"X-Dataset-Id": "simulation"}).status_code == 401
    path.write_text("{broken", encoding="utf-8")
    assert client.get("/api/v1/probe", headers={"X-Dataset-Id": "simulation"}).status_code == 503


def test_bearer_requests_are_unchanged_and_take_precedence_over_a_cookie():
    client = api()
    bearer = {"Authorization": "Bearer synthetic-viewer", **WORK}
    assert client.get("/api/v1/probe", headers=bearer).json()["actor_id"] == "actor-viewer"
    assert login(client).status_code == 200  # 쿠키는 operator
    assert client.post("/api/v1/probe", headers=bearer).status_code == 403  # Bearer viewer를 쓴다
    assert client.get("/api/v1/probe", headers={**bearer, "Authorization": "Bearer wrong"}).status_code == 401


def test_session_table_keeps_only_digests_and_caps_new_logins():
    sessions = LoginSessions(limit=1)
    principal = TokenRegistry.from_config(config()).principal_for("token-operator")
    session_id, _ = sessions.create(principal)
    assert session_id not in repr(sessions._items)
    with pytest.raises(ApiError) as caught:
        sessions.create(principal)
    assert caught.value.code == "capacity_exceeded"
    sessions.delete(session_id)
    assert sessions.lookup(session_id) is None


def test_login_audit_events_omit_password_and_session_values(caplog):
    caplog.set_level(logging.INFO, logger="firelane_api.audit")
    client = api()
    assert login(client, password="wrong-password").status_code == 401
    session_id = login(client).cookies[SESSION_COOKIE]
    client.delete("/api/v1/session")
    events = [record.getMessage() for record in caplog.records]
    assert any(line.startswith("event=api_login ") and "outcome=failed" in line for line in events)
    assert any(line.startswith("event=api_login ") and "outcome=succeeded" in line
               and "actor_id=actor-operator" in line for line in events)
    assert any(line.startswith("event=api_logout ") and "outcome=succeeded" in line for line in events)
    text = "\n".join(events)
    assert PASSWORD not in text and "wrong-password" not in text and session_id not in text
