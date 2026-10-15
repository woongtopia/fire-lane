"""합성 토큰과 임시 설정 파일로 API 인증·데이터셋·worker 접근 경계를 검사한다.

작업 소유권 콜백은 실제 analysis_job 구현 전의 시험 어댑터다. 실제 기능 DB 연결의
증거로 사용하지 않는다.
"""
from __future__ import annotations

import hashlib
import json
import threading
from dataclasses import FrozenInstanceError, replace
from datetime import UTC, datetime, timedelta

import pytest
from fastapi import Depends
from fastapi.testclient import TestClient

from contracts.api_v1 import OPERATE, READ, REVIEW, WORK
from firelane_api.app import create_app
from firelane_api.auth import (
    FileTokenRegistry,
    RequestContext,
    TokenRegistry,
    WorkerPhotoGrant,
    check_resource_dataset,
    check_resource_owner,
    require_permission,
)
from firelane_api.errors import ApiError
from firelane_api.routing import api_router
from firelane_api.validation import RequestModel

READ_CONTEXT = Depends(require_permission(READ))
OPERATE_CONTEXT = Depends(require_permission(OPERATE))


def token_entry(role="viewer", **changes):
    """운영 토큰이 아닌 합성 시험 설정. 만료 시각은 시험에서만 명시한다."""
    return {
        "token_id": f"test-{role}", "actor_id": f"actor-{role}", "role": role,
        "datasets": ["real"], "expires_at": "2099-01-01T00:00:00Z",
        "token_sha256": hashlib.sha256(f"synthetic-{role}".encode()).hexdigest(),
        **changes,
    }


def registry():
    return TokenRegistry.from_config({"tokens": [token_entry(role) for role in (
        "viewer", "operator", "reviewer", "worker",
    )]})


def headers(role="viewer", dataset="real"):
    return {
        "Authorization": f"Bearer synthetic-{role}", "X-Dataset-Id": dataset,
        "Idempotency-Key": "synthetic-auth-test-key",
    }


class WriteInput(RequestModel):
    value: int


def auth_app(provider=None, *, worker_photo_authorizer=None):
    routers = []
    for permission in (READ, OPERATE, REVIEW, WORK):
        router = api_router(permission=permission)
        permission_dependency = Depends(require_permission(permission))

        def endpoint(context: RequestContext = permission_dependency):
            return {"actor_id": context.actor_id, "dataset_id": context.dataset_id}

        prefix = "/internal" if permission == WORK else ""
        router.add_api_route(f"{prefix}/__auth_test/{permission}", endpoint, methods=["GET"])
        routers.append(router)
    writer = api_router(permission=OPERATE)

    @writer.post("/__auth_test/write")
    def write(body: WriteInput, context: RequestContext = OPERATE_CONTEXT):
        return {"actor_id": context.actor_id, "value": body.value}

    reader = api_router(permission=READ)

    @reader.get("/__auth_test/resource/{resource_id}")
    def resource(resource_id: str, context: RequestContext = READ_CONTEXT):
        # 다른 영역의 자료와 아예 없는 자료는 같은 404 응답을 낸다.
        known = {"real-item": "real", "simulation-item": "simulation"}
        check_resource_dataset(context, known.get(resource_id, "missing"))
        return {"id": resource_id, "schema": context.schema_name}

    photos = api_router(permission=READ, worker_photo_param="photo_id")

    @photos.get("/__auth_test/photos/{photo_id}/content")
    def photo(photo_id: str):
        return {"photo_id": photo_id}

    return create_app(
        token_registry=provider if provider is not None else registry(),
        feature_routers=[*routers, writer, reader, photos],
        worker_photo_authorizer=worker_photo_authorizer,
    )


@pytest.fixture
def client():
    with TestClient(auth_app(), raise_server_exceptions=False) as client:
        yield client


@pytest.mark.parametrize("authorization", [
    None, "", "Basic synthetic-viewer", "Bearer", "Bearer unknown-token",
    "Bearer synthetic-viewer extra", "Bearer synthetic-viewer\t", "Bearer synthetic-viewer,",
])
def test_missing_invalid_unknown_token_is_401(client, authorization):
    request_headers = {"X-Dataset-Id": "real"}
    if authorization is not None:
        request_headers["Authorization"] = authorization
    response = client.get("/api/v1/__auth_test/read", headers=request_headers)
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "authentication_required"
    assert response.headers["WWW-Authenticate"] == "Bearer"
    assert "synthetic" not in response.text


def test_bearer_scheme_is_case_insensitive(client):
    response = client.get(
        "/api/v1/__auth_test/read",
        headers={**headers(), "Authorization": "bEaReR synthetic-viewer"},
    )
    assert response.status_code == 200


@pytest.mark.parametrize("change", [
    {"expires_at": "2000-01-01T00:00:00Z"}, {"revoked": True}, {"disabled": True},
])
def test_expired_revoked_disabled_token_is_401(change):
    provider = TokenRegistry.from_config({"tokens": [token_entry(**change)]})
    with TestClient(auth_app(provider)) as client:
        response = client.get("/api/v1/__auth_test/read", headers=headers())
    assert response.status_code == 401


def test_exact_expiry_boundary_is_not_valid():
    provider = registry()
    with pytest.raises(ApiError) as error:
        provider.authenticate("Bearer synthetic-viewer", now=datetime(2099, 1, 1, tzinfo=UTC))
    assert error.value.status_code == 401


@pytest.mark.parametrize("role,allowed", [
    ("viewer", {READ}), ("operator", {READ, OPERATE}),
    ("reviewer", {READ, OPERATE, REVIEW}), ("worker", {WORK}),
])
def test_role_permission_matrix(client, role, allowed):
    for permission in (READ, OPERATE, REVIEW, WORK):
        prefix = "/internal" if permission == WORK else ""
        response = client.get(f"/api/v1{prefix}/__auth_test/{permission}", headers=headers(role))
        assert response.status_code == (200 if permission in allowed else 403), response.text


def test_authentication_and_permission_precede_body_parsing(client):
    for request_headers, expected in (
        ({"X-Dataset-Id": "real"}, 401), (headers("viewer"), 403),
        (headers("operator"), 400),
    ):
        response = client.post(
            "/api/v1/__auth_test/write", content=b"{broken",
            headers={**request_headers, "Content-Type": "application/json"},
        )
        assert response.status_code == expected, response.text


def test_actor_is_derived_from_token_and_cannot_be_supplied_in_body(client):
    path = "/api/v1/__auth_test/write"
    response = client.post(path, headers=headers("operator"), json={"value": 1})
    assert response.status_code == 200
    assert response.json()["actor_id"] == "actor-operator"
    forged = client.post(path, headers=headers("operator"), json={"value": 1, "actor_id": "victim"})
    assert forged.status_code == 422


@pytest.mark.parametrize("dataset", ["simulation", "unknown", "real;DROP SCHEMA real", "../real"])
def test_unauthorized_or_unknown_dataset_is_403(client, dataset):
    response = client.get("/api/v1/__auth_test/read", headers=headers(dataset=dataset))
    assert response.status_code == 403
    assert dataset not in response.json()["error"]["message"]


def test_dataset_is_required_and_duplicate_headers_are_rejected(client):
    response = client.get("/api/v1/__auth_test/read", headers={"Authorization": "Bearer synthetic-viewer"})
    assert response.status_code == 400
    response = client.get("/api/v1/__auth_test/read", headers=[
        ("Authorization", "Bearer synthetic-viewer"),
        ("X-Dataset-Id", "real"), ("X-Dataset-Id", "simulation"),
    ])
    assert response.status_code == 400
    response = client.get("/api/v1/__auth_test/read", headers=[
        ("Authorization", "Bearer synthetic-viewer"),
        ("Authorization", "Bearer synthetic-operator"), ("X-Dataset-Id", "real"),
    ])
    assert response.status_code == 401


def test_cross_dataset_resource_is_indistinguishable_from_missing(client):
    other = client.get("/api/v1/__auth_test/resource/simulation-item", headers=headers())
    missing = client.get("/api/v1/__auth_test/resource/missing-item", headers=headers())
    assert other.status_code == missing.status_code == 404
    assert other.json()["error"]["message"] == missing.json()["error"]["message"]
    assert client.get("/api/v1/__auth_test/resource/real-item", headers=headers()).json()["schema"] == "real"


def test_authorized_dataset_selects_fixed_mapping():
    principal = TokenRegistry.from_config({"tokens": [token_entry(datasets=["real", "simulation"])]}).authenticate("Bearer synthetic-viewer")
    for dataset in ("real", "simulation"):
        context = RequestContext(principal, dataset)
        assert context.schema_name == dataset
    with pytest.raises(ApiError):
        RequestContext(principal, "public")
    with pytest.raises(FrozenInstanceError):
        principal.actor_id = "other"
    with pytest.raises(FrozenInstanceError):
        context.dataset_id = "real"
    check_resource_owner(context, "actor-viewer")
    with pytest.raises(ApiError) as error:
        check_resource_owner(context, "other")
    assert error.value.status_code == 404


def test_file_provider_revocation_and_invalid_update_take_effect_without_restart(tmp_path):
    path = tmp_path / "token-secret.json"
    path.write_text(json.dumps({"tokens": [token_entry()]}), encoding="utf-8")
    provider = FileTokenRegistry(path)
    with TestClient(auth_app(provider)) as client:
        assert client.get("/api/v1/__auth_test/read", headers=headers()).status_code == 200
        path.write_text(json.dumps({"tokens": [token_entry(revoked=True)]}), encoding="utf-8")
        assert client.get("/api/v1/__auth_test/read", headers=headers()).status_code == 401
        path.write_text("{broken", encoding="utf-8")
        response = client.get("/api/v1/__auth_test/read", headers=headers())
        assert response.status_code == 503
        assert str(path) not in response.text
        path.unlink()
        assert client.get("/api/v1/__auth_test/read", headers=headers()).status_code == 503


@pytest.mark.parametrize("change", [
    {"expires_at": None}, {"expires_at": "2099-01-01"},
    {"expires_at": "2099-01-01T09:00:00+09:00"}, {"expires_at": "2099-01-01T00:00:00"},
    {"role": "admin"}, {"datasets": []}, {"datasets": ["public"]},
    {"datasets": ["real", "real"]}, {"datasets": "real"}, {"datasets": [1]},
    {"token_sha256": "synthetic-viewer"}, {"revoked": "false"},
    {"disabled": 0}, {"actor_id": "\n"}, {"unexpected": "secret"},
])
def test_invalid_config_does_not_echo_secrets(change):
    with pytest.raises(ValueError) as error:
        TokenRegistry.from_config({"tokens": [token_entry(**change)]})
    assert str(error.value) == "API token configuration is invalid or unreadable."


def test_ambiguous_token_config_is_rejected(tmp_path):
    with pytest.raises(ValueError):
        TokenRegistry.from_config({"tokens": [token_entry(), token_entry(actor_id="other")]})
    path = tmp_path / "ambiguous.json"
    path.write_text('{"tokens": [], "tokens": []}', encoding="utf-8")
    with pytest.raises(ValueError):
        FileTokenRegistry(path)
    with pytest.raises(ValueError):
        TokenRegistry.from_config({"tokens": [{"role": "viewer"}]})


def worker_grant(**changes):
    return WorkerPhotoGrant(
        **{
            "actor_id": "actor-worker", "dataset_id": "real", "photo_id": "photo-1",
            "job_id": "job-1", "attempt_no": 1,
            "lease_until": datetime.now(UTC) + timedelta(minutes=1), "running": True,
            **changes,
        }
    )


def test_worker_photo_access_is_closed_until_job_adapter_exists(client):
    path = "/api/v1/__auth_test/photos/photo-1/content"
    assert client.get(path, headers=headers("worker")).status_code == 404
    assert client.get(path, headers=headers("viewer")).status_code == 200


@pytest.mark.parametrize("change", [
    {"actor_id": "other-worker"}, {"dataset_id": "simulation"}, {"photo_id": "other-photo"},
    {"job_id": ""}, {"attempt_no": 0}, {"attempt_no": True}, {"running": False},
    {"lease_until": datetime(2000, 1, 1, tzinfo=UTC)},
    {"lease_until": datetime(2099, 1, 1, tzinfo=UTC).replace(tzinfo=None)},
])
def test_worker_cannot_read_wrong_finished_or_expired_job(change):
    grant = replace(worker_grant(), **change)
    with TestClient(auth_app(worker_photo_authorizer=lambda context, photo_id: grant)) as client:
        response = client.get("/api/v1/__auth_test/photos/photo-1/content", headers=headers("worker"))
    assert response.status_code == 404


def test_worker_can_read_only_current_job_and_callback_failure_is_sanitized():
    grants = [worker_grant()]

    async def authorizer(context, photo_id):
        assert context.actor_id == "actor-worker"
        assert photo_id == "photo-1"
        return grants[0]

    path = "/api/v1/__auth_test/photos/photo-1/content"
    with TestClient(auth_app(worker_photo_authorizer=authorizer)) as client:
        assert client.get(path, headers=headers("worker")).status_code == 200
        grants[0] = replace(grants[0], running=False)
        assert client.get(path, headers=headers("worker")).status_code == 404

    def broken(context, photo_id):
        raise RuntimeError("secret database address")

    with TestClient(auth_app(worker_photo_authorizer=broken)) as client:
        response = client.get(path, headers=headers("worker"))
    assert response.status_code == 503
    assert "secret" not in response.text


def test_auth_logs_and_object_repr_do_not_include_token_or_digest(client, caplog):
    import logging

    caplog.set_level(logging.INFO, logger="firelane_api.audit")
    response = client.get("/api/v1/__auth_test/read", headers=headers())
    assert response.status_code == 200
    rendered = caplog.text + repr(registry())
    assert "synthetic-viewer" not in rendered
    assert token_entry()["token_sha256"] not in rendered
    assert "role=viewer" in rendered
    assert "dataset=real" in rendered


@pytest.mark.parametrize("permission,path,method", [
    (READ, "/misconfigured", "POST"),
    (WORK, "/misconfigured", "GET"),
    (OPERATE, "/internal/misconfigured", "POST"),
])
def test_invalid_method_or_internal_permission_is_rejected_at_startup(permission, path, method):
    router = api_router(permission=permission)
    router.add_api_route(path, lambda: {}, methods=[method])
    with pytest.raises(ValueError):
        create_app(token_registry=registry(), feature_routers=[router])


def test_sync_worker_authorizer_runs_outside_request_event_loop():
    adapter_threads = []
    request_threads = []

    def authorizer(context, photo_id):
        adapter_threads.append(threading.get_ident())
        return worker_grant()

    app = auth_app(worker_photo_authorizer=authorizer)

    @app.middleware("http")
    async def record_thread(request, call_next):
        request_threads.append(threading.get_ident())
        return await call_next(request)

    with TestClient(app) as client:
        response = client.get(
            "/api/v1/__auth_test/photos/photo-1/content", headers=headers("worker"),
        )
    assert response.status_code == 200
    assert len(adapter_threads) == len(request_threads) == 1
    assert adapter_threads[0] != request_threads[0]
