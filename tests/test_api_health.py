"""준비 상태·시작 설정 검사. 가짜 probe는 상태 전이 검사에만 쓴다."""
from __future__ import annotations

import hashlib
import json
import logging
from datetime import UTC, datetime

import pytest
from botocore.exceptions import ClientError
from fastapi.testclient import TestClient

from contracts.api_v1 import HEALTH_DEPENDENCIES
from firelane_api.__main__ import main
from firelane_api.app import create_app
from firelane_api.auth import TokenRegistry
from firelane_api.health import HealthService, postgres_probe
from firelane_api.s3 import S3ObjectStore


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

    caplog.set_level(logging.INFO, logger="firelane_api.audit")
    service = HealthService({"db": fail, "storage": lambda: "SECRET_PATH_TOKEN"})
    with client_for(service) as client:
        response = client.get("/api/v1/health")
    assert response.status_code == 503
    assert response.json()["dependencies"]["db"] == "unavailable"
    assert response.json()["dependencies"]["storage"] == "unavailable"
    assert "SECRET_PATH_TOKEN" not in response.text + caplog.text
    events = [record.message for record in caplog.records if record.message.startswith("event=dependency_check ")]
    assert len(events) == 2
    assert "reason=db error=probe_exception" in events[0]
    assert "reason=storage error=probe_invalid_result" in events[1]
    assert all(f"request_id={response.headers['X-Request-Id']}" in event for event in events)


@pytest.mark.parametrize(("state", "error"), [
    ("unavailable", "probe_unavailable"),
    ("unknown", "probe_unknown"),
    ([], "probe_invalid_result"),
])
def test_returned_nonready_state_leaves_one_safe_dependency_event(caplog, state, error):
    caplog.set_level(logging.INFO, logger="firelane_api.audit")
    service = HealthService({"db": lambda: state})
    with client_for(service) as client:
        response = client.get("/api/v1/health")
    assert response.status_code == 503
    events = [record.message for record in caplog.records if record.message.startswith("event=dependency_check ")]
    assert len(events) == 1
    assert "reason=db" in events[0]
    assert f"error={error}" in events[0]
    assert f"request_id={response.headers['X-Request-Id']}" in events[0]


def test_health_rechecks_after_dependency_recovers():
    state = {"db": "unavailable"}
    service = HealthService({"db": lambda: state["db"]}, required=frozenset({"api", "db"}))
    with client_for(service) as client:
        assert client.get("/api/v1/health").status_code == 503
        state["db"] = "ready"
        assert client.get("/api/v1/health").status_code == 200


def test_storage_health_rechecks_s3_after_failure_without_claiming_model_ready(caplog):
    bucket = "firelane-health-synthetic"
    owner = "123456789012"
    state = {"available": False}
    calls = []
    detail = f"synthetic-health-secret: bucket={bucket}"

    class Client:
        def head_bucket(self, **target):
            calls.append(target)
            if not state["available"]:
                raise ClientError({
                    "Error": {"Code": "403", "Message": detail},
                    "ResponseMetadata": {"HTTPStatusCode": 403},
                }, "HeadBucket")
            return {}

    store = S3ObjectStore(Client(), bucket, expected_bucket_owner=owner)
    service = HealthService({"db": lambda: "ready", "storage": store.check_bucket})
    with client_for(service) as client:
        failed = client.get("/api/v1/health")
        state["available"] = True
        recovered = client.get("/api/v1/health")

    assert failed.status_code == recovered.status_code == 503
    assert failed.json()["dependencies"]["storage"] == "unavailable"
    assert recovered.json()["dependencies"] == {
        "api": "ready", "db": "ready", "storage": "ready",
        "worker": "unknown", "model": "unknown",
    }
    assert recovered.json()["status"] == "unavailable"
    assert calls == [{"Bucket": bucket, "ExpectedBucketOwner": owner}] * 2
    for secret in (bucket, detail):
        assert secret not in failed.text + recovered.text + caplog.text


def test_health_requires_user_read_permission():
    calls = []

    class Client:
        def head_bucket(self, **target):
            calls.append(target)
            return {}

    store = S3ObjectStore(Client(), "firelane-health-synthetic")
    service = HealthService({"storage": store.check_bucket})
    with client_for(service, role="worker") as client:
        assert client.get("/api/v1/health").status_code == 403
        client.headers.pop("Authorization")
        assert client.get("/api/v1/health").status_code == 401
    assert calls == []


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
    monkeypatch.setattr(cli, "serve", lambda app, host, port: called.append((app, {"host": host, "port": port})))
    password = tmp_path / "api-password"
    password.write_bytes(b"a" * 32 + b"\n")
    assert main([
        "--token-file", str(config), "--port", "8765", "--idempotency-wait-ms", "1234",
        "--db-password-file", str(password),
    ]) == 0
    app, kwargs = called[0]
    # 기본 주소는 이 PC의 loopback이다. access log 끄기는 test_api_cli의 serve 검사가 확인한다.
    assert kwargs == {"host": "127.0.0.1", "port": 8765}
    assert app.state.token_registry is not None
    assert executor_calls == [{"claim_timeout_ms": 1234}]


@pytest.mark.parametrize("wait_args", [
    [], ["--idempotency-wait-ms", "0"], ["--idempotency-wait-ms", "-1"],
    ["--idempotency-wait-ms", "2147483648"], ["--idempotency-wait-ms", "1.5"],
])
def test_cli_requires_explicit_valid_idempotency_wait(tmp_path, monkeypatch, wait_args):
    from firelane_api import __main__ as cli

    config = tmp_path / "test-tokens.json"
    config.write_text(json.dumps(registry_config()), encoding="utf-8")
    monkeypatch.setattr(cli, "serve", lambda *args, **kwargs: pytest.fail("잘못된 설정으로 서버 시작"))
    with pytest.raises(SystemExit) as result:
        main(["--token-file", str(config), *wait_args])
    assert result.value.code == 2
