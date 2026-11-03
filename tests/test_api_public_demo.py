"""공개 공동 시연: 방문자 세션 없이 같은 주체를 쓰고 기존 요청 경계는 유지한다."""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from starlette.requests import Request

from contracts.api_v1 import OPERATE, READ, REVIEW, WORK
from firelane_api.app import create_app
from firelane_api.auth import SESSION_COOKIE, TokenRegistry, check_resource_owner, resolve_context
from firelane_api.login import LoginSessions
from firelane_api.routing import api_router
from tests.test_api_auth import registry
from tests.test_api_login import config


def public_app(**options):
    routers = []
    for permission in (READ, OPERATE, REVIEW, WORK):
        router = api_router(permission=permission)

        def identity(request: Request):
            context = resolve_context(request)
            return {"actor_id": context.actor_id, "token_id": context.principal.token_id,
                    "role": context.principal.role, "dataset": context.dataset_id}

        prefix = "/internal" if permission == WORK else ""
        router.add_api_route(f"{prefix}/probe/{permission}", identity, methods=["GET"])
        routers.append(router)
    writer = api_router(permission=OPERATE)

    @writer.post("/probe/owned/{actor_id}")
    def write(request: Request, actor_id: str):
        context = resolve_context(request)
        check_resource_owner(context, actor_id)
        return {"actor_id": context.actor_id}

    return create_app(public_demo=True, feature_routers=[*routers, writer], **options)


class NoNewSessions(LoginSessions):
    def create(self, principal):
        pytest.fail("공개 시연에서 방문자 세션 생성")


def test_public_session_has_shared_identity_without_cookie_or_session_allocation():
    app = public_app(login_sessions=NoNewSessions())
    with TestClient(app, base_url="https://testserver") as first, TestClient(app) as second:
        # 이전 로그인/깨진 쿠키도 공용 주체를 바꾸거나 401을 만들지 않는다.
        first.cookies.set(SESSION_COOKIE, "a" * 43)
        for client in (first, second):
            response = client.get("/api/v1/session")
            assert response.status_code == 200
            assert response.json() == {"actor_id": "public-demo", "role": "reviewer",
                                       "datasets": ["real", "simulation"], "expires_at": None,
                                       "access_mode": "public"}
            assert "set-cookie" not in response.headers
            for dataset in ("real", "simulation"):
                read = client.get("/api/v1/probe/read", headers={"X-Dataset-Id": dataset})
                assert read.json() == {"actor_id": "public-demo", "token_id": "public-demo",
                                       "role": "reviewer", "dataset": dataset}
                assert "set-cookie" not in read.headers
        assert first.post("/api/v1/session", json={"login_id": "unused", "password": "unused"}).status_code == 403
        assert app.state.login_sessions._items == {}
        logout = first.delete("/api/v1/session")
        assert logout.status_code == 204 and "Max-Age=0" in logout.headers["set-cookie"]
        assert first.get("/api/v1/session").status_code == 200


def test_public_role_dataset_idempotency_and_owner_checks_remain_enforced():
    with TestClient(public_app()) as client:
        for permission in (READ, OPERATE, REVIEW):
            assert client.get(f"/api/v1/probe/{permission}", headers={"X-Dataset-Id": "real"}).status_code == 200
        assert client.get("/api/v1/internal/probe/work", headers={"X-Dataset-Id": "real"}).status_code == 403
        assert client.get("/api/v1/probe/read").status_code == 400
        assert client.get("/api/v1/probe/read", headers={"X-Dataset-Id": "other"}).status_code == 403
        assert client.get("/api/v1/probe/read", headers=[("X-Dataset-Id", "real"), ("X-Dataset-Id", "simulation")]).status_code == 400
        headers = {"X-Dataset-Id": "simulation"}
        assert client.post("/api/v1/probe/owned/public-demo", headers=headers).status_code == 400
        headers["Idempotency-Key"] = "public-write-1"
        assert client.post("/api/v1/probe/owned/public-demo", headers=headers).status_code == 200
        assert client.post("/api/v1/probe/owned/previous-user", headers=headers).status_code == 404


def test_public_mode_ignores_even_a_valid_previous_private_session():
    provider = TokenRegistry.from_config(config())
    sessions = LoginSessions()
    previous, _ = sessions.create(provider.principal_for("token-viewer"))
    with TestClient(public_app(token_registry=provider, login_sessions=sessions),
                    base_url="https://testserver") as client:
        client.cookies.set(SESSION_COOKIE, previous)
        response = client.get("/api/v1/probe/review", headers={"X-Dataset-Id": "simulation"})
        assert response.status_code == 200 and response.json()["actor_id"] == "public-demo"
        assert client.delete("/api/v1/session").status_code == 204
        assert sessions.lookup(previous) is None


@pytest.mark.parametrize("authorization", ["", "Bearer missing", "Basic value", "Bearer"])
def test_explicit_invalid_authorization_never_falls_back_to_public(authorization):
    with TestClient(public_app()) as client:
        headers = {"Authorization": authorization, "X-Dataset-Id": "real"}
        for method, path in (("GET", "/probe/read"), ("GET", "/session"),
                             ("POST", "/session"), ("DELETE", "/session")):
            response = client.request(method, "/api/v1" + path, headers=headers)
            assert response.status_code == 401
            assert response.json()["error"]["code"] == "authentication_required"


def test_explicit_bearer_preserves_role_dataset_and_worker_permissions():
    with TestClient(public_app(token_registry=registry())) as client:
        viewer = {"Authorization": "Bearer synthetic-viewer", "X-Dataset-Id": "real"}
        assert client.get("/api/v1/probe/read", headers=viewer).json()["actor_id"] == "actor-viewer"
        assert client.get("/api/v1/probe/operate", headers=viewer).status_code == 403
        assert client.get("/api/v1/probe/read", headers={**viewer, "X-Dataset-Id": "simulation"}).status_code == 403
        worker = {"Authorization": "Bearer synthetic-worker", "X-Dataset-Id": "real"}
        assert client.get("/api/v1/internal/probe/work", headers=worker).status_code == 200
        assert client.get("/api/v1/probe/read", headers=worker).status_code == 403
        duplicated = [("Authorization", "Bearer synthetic-viewer"), ("Authorization", "Bearer synthetic-worker")]
        assert client.get("/api/v1/session", headers=duplicated).status_code == 401


@pytest.mark.parametrize("role", ["viewer", "operator", "reviewer", "worker"])
def test_public_session_reports_explicit_token_identity_and_expiry(role):
    app = public_app(token_registry=registry(), login_sessions=NoNewSessions())
    with TestClient(app, base_url="https://testserver") as client:
        client.cookies.set(SESSION_COOKIE, "a" * 43)
        response = client.get("/api/v1/session", headers={
            "Authorization": f"Bearer synthetic-{role}",
        })
        assert response.status_code == 200
        assert response.json() == {
            "actor_id": f"actor-{role}", "role": role,
            "datasets": ["real"], "expires_at": "2099-01-01T00:00:00Z",
        }
        assert "set-cookie" not in response.headers
        assert app.state.login_sessions._items == {}


@pytest.mark.parametrize("value", [None, "true", "false", 0, 1])
def test_public_mode_requires_an_explicit_boolean(value):
    with pytest.raises(ValueError, match="public_demo"):
        create_app(public_demo=value)


def test_public_mode_does_not_ignore_a_malformed_supplied_provider():
    with pytest.raises(ValueError, match="token_registry"):
        create_app(public_demo=True, token_registry=object())
