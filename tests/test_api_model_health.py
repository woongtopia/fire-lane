"""Model readiness reports checked state, without claiming an analysis worker exists."""
from __future__ import annotations

import hashlib
import json
import logging
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from firelane_api import __main__ as cli
from firelane_api import model_health
from firelane_api.app import create_app
from firelane_api.auth import TokenRegistry
from firelane_api.health import HealthService
from firelane_api.model_health import ModelReadinessProbe

COMMAND = ["/private/ai-python", "-B", "/private/check.py", "--model-dir", "/private/model"]
READY = b'{"schema":"firelane.model-readiness.v1","ready":true,"reason":"ready"}'


@pytest.fixture(autouse=True)
def isolated_model_environment(monkeypatch):
    for name in (
        "FIRELANE_MODEL_HEALTH_CHECK", "FIRE_LANE_SEGMENT_PYTHON",
        "FIRE_LANE_SEGFORMER_MODEL", "FIRELANE_STORAGE_CONFIG",
    ):
        monkeypatch.delenv(name, raising=False)


def process_result(stdout=READY, returncode=0):
    return subprocess.CompletedProcess(COMMAND, returncode, stdout=stdout)


def token_config():
    return {"tokens": [{
        "token_id": "model-health-test",
        "token_sha256": hashlib.sha256(b"model-health-test-token").hexdigest(),
        "actor_id": "model-health-test", "role": "viewer", "datasets": ["real"],
        "expires_at": "2099-01-01T00:00:00Z",
    }]}


def test_probe_runs_without_shell_or_child_stdin_and_with_a_timeout(monkeypatch):
    calls = []

    def run(command, **options):
        calls.append((command, options))
        return process_result()

    monkeypatch.setattr(model_health.subprocess, "run", run)
    assert ModelReadinessProbe(COMMAND, timeout_seconds=7.0)() == "ready"
    command, options = calls[0]
    assert list(command) == COMMAND
    assert options["stdin"] == subprocess.DEVNULL
    assert options["stdout"] == subprocess.PIPE
    assert options["stderr"] == subprocess.DEVNULL
    assert options["timeout"] == 7.0
    assert options["check"] is False
    assert not options.get("shell", False)


@pytest.mark.parametrize("stdout", [
    b"", b"not-json", b"[]", b"null", b"\xff",
    b'{"schema":"other","ready":true}',
    b'{"schema":"firelane.model-readiness.v1"}',
    b'{"schema":"firelane.model-readiness.v1","ready":false}',
    b'{"schema":"firelane.model-readiness.v1","ready":1}',
    b'{"schema":"firelane.model-readiness.v1","ready":"true"}',
    b'{"schema":"firelane.model-readiness.v1","ready":true,"extra":"value"}',
    b'{"schema":"firelane.model-readiness.v1","ready":true,"reason":"inference_failed"}',
    b'{"schema":"firelane.model-readiness.v1","ready":false,"reason":"ready"}',
    b'{"schema":"firelane.model-readiness.v1","ready":false,"reason":["private"]}',
])
def test_probe_rejects_incomplete_or_unexpected_protocol_output(monkeypatch, stdout):
    monkeypatch.setattr(model_health.subprocess, "run", lambda *_, **__: process_result(stdout))
    assert ModelReadinessProbe(COMMAND)() == "unavailable"


def test_successful_json_cannot_override_process_failure(monkeypatch):
    monkeypatch.setattr(
        model_health.subprocess, "run", lambda *_, **__: process_result(returncode=1),
    )
    assert ModelReadinessProbe(COMMAND)() == "unavailable"


@pytest.mark.parametrize("failure", [
    subprocess.TimeoutExpired(COMMAND, 30, output=b"private-model-information"),
    FileNotFoundError("private-interpreter-path"),
    PermissionError("private-interpreter-path"),
])
def test_child_failure_is_unavailable_without_private_error_output(monkeypatch, capsys, caplog, failure):
    def run(*_, **__):
        raise failure

    monkeypatch.setattr(model_health.subprocess, "run", run)
    assert ModelReadinessProbe(COMMAND)() == "unavailable"
    captured = capsys.readouterr()
    assert "private" not in captured.out + captured.err + caplog.text


@pytest.mark.parametrize(("failure", "error"), [
    (FileNotFoundError("secret-interpreter-path"), "interpreter_missing"),
    (PermissionError("secret-interpreter-path"), "probe_start_failed"),
    (subprocess.TimeoutExpired(COMMAND, 30, output=b"secret-output"), "probe_timeout"),
    (subprocess.SubprocessError("secret-process-error"), "probe_process_failed"),
])
def test_model_failure_logs_safe_diagnosis_with_request_id(monkeypatch, caplog, failure, error):
    def run(*_, **__):
        raise failure

    monkeypatch.setattr(model_health.subprocess, "run", run)
    caplog.set_level(logging.INFO, logger="firelane_api.audit")
    app = create_app(
        token_registry=TokenRegistry.from_config(token_config()),
        health_service=HealthService({"model": ModelReadinessProbe(COMMAND)}),
    )
    with TestClient(app) as client:
        response = client.get("/api/v1/health", headers={
            "Authorization": "Bearer model-health-test-token", "X-Dataset-Id": "real",
        })
    assert response.status_code == 503
    assert response.json()["dependencies"]["model"] == "unavailable"
    events = [record.message for record in caplog.records if record.message.startswith("event=model_check ")]
    assert len(events) == 1
    assert f"error={error}" in events[0]
    assert f"request_id={response.headers['X-Request-Id']}" in events[0]
    assert "secret" not in caplog.text + response.text
    assert error not in response.text  # Internal diagnosis is not a new HTTP field.


@pytest.mark.parametrize(("stdout", "returncode", "error"), [
    (b'{"schema":"firelane.model-readiness.v1","ready":false,"reason":"model_files_invalid"}', 1, "model_files_invalid"),
    (b'{"schema":"firelane.model-readiness.v1","ready":false,"reason":"inference_failed"}', 1, "inference_failed"),
    (b'{"schema":"firelane.model-readiness.v1","ready":false,"reason":"secret-path"}', 1, "probe_response_invalid"),
    (b'{"schema":"firelane.model-readiness.v1","ready":false,"reason":[]}', 1, "probe_response_invalid"),
    (b"secret-not-json", 1, "probe_response_invalid"),
    (b"x" * 1025, 0, "probe_response_invalid"),
    (READY, -9, "probe_process_failed"),
    (READY, 1, "probe_response_invalid"),
])
def test_child_diagnosis_is_allowlisted_and_checked_against_exit_status(
    monkeypatch, caplog, stdout, returncode, error,
):
    caplog.set_level(logging.INFO, logger="firelane_api.audit")
    monkeypatch.setattr(
        model_health.subprocess, "run", lambda *_, **__: process_result(stdout, returncode),
    )
    assert ModelReadinessProbe(COMMAND)() == "unavailable"
    assert f"error={error}" in caplog.text
    assert "secret" not in caplog.text


def test_cached_model_failure_records_each_health_failure_without_rerunning_model(monkeypatch, caplog):
    calls = []

    def run(*_, **__):
        calls.append(None)
        raise FileNotFoundError("secret-interpreter")

    monkeypatch.setattr(model_health.subprocess, "run", run)
    caplog.set_level(logging.INFO, logger="firelane_api.audit")
    service = HealthService({"model": ModelReadinessProbe(COMMAND)})
    assert service.check()[0] == 503
    assert service.check()[0] == 503
    assert len(calls) == 1
    assert sum(record.message.startswith("event=model_check ") for record in caplog.records) == 1
    assert sum(record.message.startswith("event=dependency_check ") for record in caplog.records) == 2
    assert "secret" not in caplog.text


def test_actual_child_model_failure_reaches_http_audit_without_exposing_model_path(monkeypatch, caplog):
    root = Path(__file__).resolve().parents[1]
    model_dir = root / "private-model-not-present-for-audit-test"
    monkeypatch.setenv("PYTHONPATH", str(root / "src"))
    caplog.set_level(logging.INFO, logger="firelane_api.audit")
    app = create_app(
        token_registry=TokenRegistry.from_config(token_config()),
        health_service=HealthService({"model": ModelReadinessProbe([
            sys.executable, "-B", str(root / "tools" / "check_model_readiness.py"),
            "--model-dir", str(model_dir),
        ], timeout_seconds=15)}),
    )
    with TestClient(app) as client:
        response = client.get("/api/v1/health", headers={
            "Authorization": "Bearer model-health-test-token", "X-Dataset-Id": "real",
        })
    assert response.status_code == 503
    assert response.json()["dependencies"]["model"] == "unavailable"
    events = [record.message for record in caplog.records if record.message.startswith("event=model_check ")]
    assert len(events) == 1
    assert "error=model_files_invalid" in events[0]
    assert f"request_id={response.headers['X-Request-Id']}" in events[0]
    assert "private-model" not in caplog.text + response.text


@pytest.mark.parametrize("initial", ["ready", "unavailable"])
def test_cache_expires_for_both_success_and_failure(monkeypatch, initial):
    now = [100.0]
    calls = []

    def run(*_, **__):
        calls.append(None)
        return process_result(returncode=0 if initial == "ready" else 1)

    monkeypatch.setattr(model_health, "monotonic", lambda: now[0])
    monkeypatch.setattr(model_health.subprocess, "run", run)
    probe = ModelReadinessProbe(COMMAND)
    assert probe() == initial
    now[0] = 129.0
    assert probe() == initial
    assert len(calls) == 1
    now[0] = 131.0
    assert probe() == initial
    assert len(calls) == 2


def test_previous_success_is_replaced_by_failure_after_cache_expiry(monkeypatch):
    now = [100.0]
    results = iter([process_result(), process_result(returncode=1)])
    monkeypatch.setattr(model_health, "monotonic", lambda: now[0])
    monkeypatch.setattr(model_health.subprocess, "run", lambda *_, **__: next(results))
    probe = ModelReadinessProbe(COMMAND)
    assert probe() == "ready"
    now[0] = 131.0
    assert probe() == "unavailable"
    assert probe() == "unavailable"


def test_concurrent_health_requests_share_one_model_check(monkeypatch):
    started = Event()
    release = Event()
    second_requested = Event()
    calls = []

    def run(*_, **__):
        calls.append(None)
        started.set()
        assert release.wait(5), "test did not release the model probe"
        return process_result()

    monkeypatch.setattr(model_health.subprocess, "run", run)
    probe = ModelReadinessProbe(COMMAND)

    def concurrent_call():
        second_requested.set()
        return probe()

    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(probe)
        try:
            assert started.wait(5)
            second = pool.submit(concurrent_call)
            assert second_requested.wait(5)
        finally:
            release.set()
        assert first.result(timeout=5) == "ready"
        assert second.result(timeout=5) == "ready"
    assert len(calls) == 1


def test_authenticated_health_reports_model_readiness_and_keeps_worker_unknown(monkeypatch):
    calls = []

    def run(*_, **__):
        calls.append(None)
        return process_result()

    monkeypatch.setattr(model_health.subprocess, "run", run)
    service = HealthService({
        "db": lambda: "ready", "storage": lambda: "ready",
        "model": ModelReadinessProbe(COMMAND),
    })
    app = create_app(
        token_registry=TokenRegistry.from_config(token_config()), health_service=service,
    )
    with TestClient(app) as client:
        assert client.get("/api/v1/health", headers={"X-Dataset-Id": "real"}).status_code == 401
        assert calls == []
        response = client.get("/api/v1/health", headers={
            "Authorization": "Bearer model-health-test-token", "X-Dataset-Id": "real",
        })
    assert response.status_code == 503
    assert response.json()["dependencies"] == {
        "api": "ready", "db": "ready", "storage": "ready",
        "model": "ready", "worker": "unknown",
    }
    assert response.headers["X-Request-Id"]
    assert len(calls) == 1
    assert "/private/" not in response.text


def prepare_cli(tmp_path, monkeypatch):
    config = tmp_path / "tokens.json"
    config.write_text(json.dumps(token_config()), encoding="utf-8")
    apps = []
    monkeypatch.setattr(cli, "local_connection_factory", lambda **_: lambda: None)
    monkeypatch.setattr(cli, "postgres_probe", lambda _: lambda: "ready")
    monkeypatch.setattr(cli, "serve", lambda app, *_: apps.append(app))
    return ["--token-file", str(config), "--idempotency-wait-ms", "1000"], apps


@pytest.mark.parametrize("failed", [None, "db", "storage", "model"])
def test_cli_connects_storage_and_model_together_without_hiding_dependency_failures(
    tmp_path, monkeypatch, failed,
):
    args, apps = prepare_cli(tmp_path, monkeypatch)
    checked = []

    def storage_check():
        checked.append("storage")
        return "unavailable" if failed == "storage" else "ready"

    storage = SimpleNamespace(store=SimpleNamespace(check_bucket=storage_check))
    monkeypatch.setattr(cli, "load_object_storage", lambda *_: storage)
    monkeypatch.setattr(cli, "postgres_probe", lambda _: lambda: "unavailable" if failed == "db" else "ready")
    monkeypatch.setenv("FIRE_LANE_SEGMENT_PYTHON", "private-ai-python")
    monkeypatch.setenv("FIRE_LANE_SEGFORMER_MODEL", "private-model")
    monkeypatch.setenv("FIRELANE_MODEL_HEALTH_CHECK", "private-model-check")

    def run(*_, **__):
        checked.append("model")
        return process_result(returncode=-9 if failed == "model" else 0)

    monkeypatch.setattr(model_health.subprocess, "run", run)
    assert cli.main([*args, "--storage-config", str(tmp_path / "synthetic-storage.json")]) == 0
    assert apps[0].state.object_storage is storage
    with TestClient(apps[0]) as client:
        assert client.get("/api/v1/health").status_code == 401
        assert checked == []
        response = client.get("/api/v1/health", headers={
            "Authorization": "Bearer model-health-test-token", "X-Dataset-Id": "real",
        })
    expected = {"api": "ready", "db": "ready", "storage": "ready", "model": "ready", "worker": "unknown"}
    if failed:
        expected[failed] = "unavailable"
    assert response.status_code == 503  # No feature worker is wired yet.
    assert response.json()["dependencies"] == expected
    assert sorted(checked) == ["model", "storage"]
    assert "private" not in response.text


@pytest.mark.parametrize("explicit", [True, False])
def test_cli_enables_selected_model_probe_from_option_or_environment(tmp_path, monkeypatch, explicit):
    args, apps = prepare_cli(tmp_path, monkeypatch)
    script = tmp_path / "check-model.py"
    script.write_text("# test placeholder\n", encoding="utf-8")
    model = tmp_path / "model"
    model.mkdir()
    interpreter = tmp_path / "ai-python"
    calls = []
    monkeypatch.setenv("FIRE_LANE_SEGMENT_PYTHON", str(interpreter))
    monkeypatch.setenv("FIRE_LANE_SEGFORMER_MODEL", str(model))
    monkeypatch.setenv("FIRELANE_MODEL_HEALTH_CHECK", str(script))
    if explicit:
        monkeypatch.setenv("FIRELANE_MODEL_HEALTH_CHECK", "environment-path-is-overridden")
        args.extend(["--model-health-check", str(script)])

    def probe(command, **_):
        calls.append(list(command))
        return lambda: "ready"

    monkeypatch.setattr(cli, "ModelReadinessProbe", probe)
    assert cli.main(args) == 0
    assert calls == [[str(interpreter), "-B", str(script), "--model-dir", str(model)]]
    status, health = apps[0].state.health_service.check()
    assert status == 503
    assert health["dependencies"]["model"] == "ready"
    assert health["dependencies"]["worker"] == "unknown"


@pytest.mark.parametrize("unset_name", ["FIRE_LANE_SEGMENT_PYTHON", "FIRE_LANE_SEGFORMER_MODEL"])
@pytest.mark.parametrize("value", [None, "", "   "])
def test_cli_refuses_enabled_probe_without_explicit_runtime_settings(
    tmp_path, monkeypatch, capsys, unset_name, value,
):
    args, apps = prepare_cli(tmp_path, monkeypatch)
    monkeypatch.setenv("FIRE_LANE_SEGMENT_PYTHON", "private-ai-python")
    monkeypatch.setenv("FIRE_LANE_SEGFORMER_MODEL", "private-model-directory")
    if value is None:
        monkeypatch.delenv(unset_name)
    else:
        monkeypatch.setenv(unset_name, value)
    args.extend(["--model-health-check", "private-check-script"])
    with pytest.raises(SystemExit) as result:
        cli.main(args)
    assert result.value.code == 2
    assert apps == []
    assert "private" not in capsys.readouterr().err


def test_basic_api_does_not_start_an_unconfigured_model_probe(tmp_path, monkeypatch):
    args, apps = prepare_cli(tmp_path, monkeypatch)
    monkeypatch.setattr(
        cli, "ModelReadinessProbe", lambda *_, **__: pytest.fail("unconfigured model was checked"),
    )
    assert cli.main(args) == 0
    _, health = apps[0].state.health_service.check()
    assert health["dependencies"]["model"] == "unknown"
    assert health["dependencies"]["worker"] == "unknown"


@pytest.mark.parametrize("script", ["", " ", "\t"])
def test_cli_rejects_explicit_blank_model_check_path(tmp_path, monkeypatch, capsys, script):
    args, apps = prepare_cli(tmp_path, monkeypatch)
    monkeypatch.setenv("FIRE_LANE_SEGMENT_PYTHON", "private-ai-python")
    monkeypatch.setenv("FIRE_LANE_SEGFORMER_MODEL", "private-model-directory")
    with pytest.raises(SystemExit) as result:
        cli.main([*args, "--model-health-check", script])
    assert result.value.code == 2
    assert apps == []
    assert "private" not in capsys.readouterr().err
