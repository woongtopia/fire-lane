"""준비 상태·시작 설정 검사. 가짜 probe는 상태 전이 검사에만 쓴다."""
from __future__ import annotations

import hashlib
import json
from datetime import UTC, datetime

import pytest
from fastapi.testclient import TestClient

from contracts.api_v1 import HEALTH_DEPENDENCIES
from firelane_api.__main__ import main
from firelane_api.app import create_app
from firelane_api.auth import TokenRegistry
from firelane_api.health import HealthService, postgres_probe


def registry_config(role="viewer"):
    return {"tokens": [{
        "token_id": "health-test", "token_sha256": hashlib.sha256(b"health-test-token").hexdigest(),
        "actor_id": "health-test", "role": role, "datasets": ["real"],
        "expires_at": "2099-01-01T00:00:00Z",
    }]}


def client_for(service=None, role="viewer"):
    return TestClient(create_app(
        token_registry=TokenRegistry.from_config(registry_config(role)), health_service=service,
    ), headers={"Authorization": "Bearer health-test-token", "X-Dataset-Id": "real"})


def test_unconnected_dependencies_are_unknown_and_503():
    with client_for() as client:
        response = client.get("/api/v1/health")
    assert response.status_code == 503
    body = response.json()
    assert body["status"] == "unavailable"
    assert body["dependencies"] == {name: "ready" if name == "api" else "unknown" for name in HEALTH_DEPENDENCIES}
    assert datetime.fromisoformat(body["checked_at"]).tzinfo == UTC
    assert response.headers["X-Request-Id"]


def test_all_dependencies_checked_ready_is_200():
    service = HealthService({name: lambda: "ready" for name in HEALTH_DEPENDENCIES})
    with client_for(service) as client:
        response = client.get("/api/v1/health")
    assert response.status_code == 200
    assert response.json()["status"] == "ready"


@pytest.mark.parametrize("name", HEALTH_DEPENDENCIES)
@pytest.mark.parametrize("state", ["unavailable", "unknown"])
def test_each_required_dependency_blocks_readiness(name, state):
    probes = {item: lambda: "ready" for item in HEALTH_DEPENDENCIES}
    probes[name] = lambda: state
    with client_for(HealthService(probes)) as client:
        response = client.get("/api/v1/health")
    assert response.status_code == 503
    assert response.json()["dependencies"][name] == state


def test_explicit_optional_dependency_failure_is_degraded():
    service = HealthService({"db": lambda: "ready"}, required=frozenset({"api", "db"}))
    with client_for(service) as client:
        response = client.get("/api/v1/health")
    assert response.status_code == 200
    assert response.json()["status"] == "degraded"
    assert response.json()["dependencies"]["model"] == "unknown"


def test_probe_exception_and_invalid_state_do_not_leak_secret(caplog):
    def fail():
        raise OSError("password=SECRET_PATH_TOKEN")

    service = HealthService({"db": fail, "storage": lambda: "SECRET_PATH_TOKEN"})
    with client_for(service) as client:
        response = client.get("/api/v1/health")
    assert response.status_code == 503
    assert response.json()["dependencies"]["db"] == "unavailable"
    assert response.json()["dependencies"]["storage"] == "unavailable"
    assert "SECRET_PATH_TOKEN" not in response.text + caplog.text


def test_health_rechecks_after_dependency_recovers():
    state = {"db": "unavailable"}
    service = HealthService({"db": lambda: state["db"]}, required=frozenset({"api", "db"}))
    with client_for(service) as client:
        assert client.get("/api/v1/health").status_code == 503
        state["db"] = "ready"
        assert client.get("/api/v1/health").status_code == 200


def test_health_requires_user_read_permission():
    with client_for(role="worker") as client:
        assert client.get("/api/v1/health").status_code == 403
        client.headers.pop("Authorization")
        assert client.get("/api/v1/health").status_code == 401


def test_unknown_dependency_or_missing_api_requirement_is_config_error():
    with pytest.raises(ValueError):
        HealthService({"typo": lambda: "ready"})
    with pytest.raises(ValueError):
        HealthService(required=frozenset({"db"}))


@pytest.mark.parametrize("timeout", [0, -1, True, 1.5, "5000", 2_147_483_648])
def test_postgres_probe_rejects_invalid_timeout(timeout):
    with pytest.raises(ValueError):
        postgres_probe(lambda: None, statement_timeout_ms=timeout)


def test_cli_refuses_missing_or_invalid_token_file(tmp_path, capsys):
    with pytest.raises(SystemExit) as result:
        main([])
    assert result.value.code == 2
    with pytest.raises(SystemExit) as result:
        main(["--token-file", str(tmp_path / "SECRET_FILE_PATH"), "--idempotency-wait-ms", "1000"])
    assert result.value.code == 2
    assert "SECRET_FILE_PATH" not in capsys.readouterr().err


def test_cli_configures_loopback_without_raw_url_access_log(tmp_path, monkeypatch):
    import uvicorn

    from firelane_api import __main__ as cli

    config = tmp_path / "test-tokens.json"
    config.write_text(json.dumps(registry_config()), encoding="utf-8")
    called = []
    executor_calls = []
    original_executor = cli.PostgresIdempotencyExecutor

    def configured_executor(factory, **kwargs):
        executor_calls.append(kwargs)
        return original_executor(factory, **kwargs)

    monkeypatch.setattr(cli, "PostgresIdempotencyExecutor", configured_executor)
    monkeypatch.setattr(uvicorn, "run", lambda app, **kwargs: called.append((app, kwargs)))
    assert main([
        "--token-file", str(config), "--port", "8765", "--idempotency-wait-ms", "1234",
    ]) == 0
    app, kwargs = called[0]
    assert kwargs == {"host": "127.0.0.1", "port": 8765, "access_log": False}
    assert app.state.token_registry is not None
    assert executor_calls == [{"claim_timeout_ms": 1234}]


@pytest.mark.parametrize("wait_args", [
    [], ["--idempotency-wait-ms", "0"], ["--idempotency-wait-ms", "-1"],
    ["--idempotency-wait-ms", "2147483648"], ["--idempotency-wait-ms", "1.5"],
])
def test_cli_requires_explicit_valid_idempotency_wait(tmp_path, monkeypatch, wait_args):
    import uvicorn

    config = tmp_path / "test-tokens.json"
    config.write_text(json.dumps(registry_config()), encoding="utf-8")
    monkeypatch.setattr(uvicorn, "run", lambda *args, **kwargs: pytest.fail("잘못된 설정으로 서버 시작"))
    with pytest.raises(SystemExit) as result:
        main(["--token-file", str(config), *wait_args])
    assert result.value.code == 2
