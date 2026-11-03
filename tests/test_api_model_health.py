"""Model readiness reports checked state, without claiming an analysis worker exists."""
from __future__ import annotations

import hashlib
import json
import logging
import os
import signal
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event
from time import monotonic
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from contracts.analysis_models import B2_MODEL_ID, B2_MODEL_REVISION, B2_WEIGHTS_SHA256
from firelane_api import __main__ as cli
from firelane_api import model_health
from firelane_api.app import create_app
from firelane_api.auth import TokenRegistry
from firelane_api.health import HealthService
from firelane_api.model_health import ModelInferenceProbe

COMMAND = ["/private/ai-python", "-B", "/private/check.py", "--model-dir", "/private/model"]
READY = json.dumps({"schema": "firelane.model-readiness.v1", "ready": True, "reason": "ready",
                    "model": {"id": B2_MODEL_ID, "revision": B2_MODEL_REVISION,
                              "weights_sha256": B2_WEIGHTS_SHA256}}).encode()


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

    class Process:
        args, returncode, pid = COMMAND, 0, 424242  # 합성 값. 실제 프로세스를 만들지 않는다.

        def __init__(self, command, **options):
            calls.append((command, options))

        def communicate(self, timeout=None):
            calls.append(("communicate", timeout))
            return READY, None

    monkeypatch.setattr(model_health.subprocess, "Popen", Process)
    assert ModelInferenceProbe(COMMAND, timeout_seconds=7.0)() == "ready"
    (command, options), waited = calls
    assert list(command) == COMMAND
    assert options["stdin"] == subprocess.DEVNULL
    assert options["stdout"] == subprocess.PIPE
    assert options["stderr"] == subprocess.DEVNULL
    assert not options.get("shell", False)
    # POSIX는 실행기와 자식을 한 묶음으로 끝내도록 따로 세션을 만든다(#317 검토).
    assert options["start_new_session"] is (os.name == "posix")
    assert waited == ("communicate", 7.0)


def _watch_child(pid_file: Path):
    """합성 실행기가 남긴 검사 자식을 붙잡는다. Windows는 핸들로 PID 재사용을 피한다."""
    deadline = monotonic() + 10
    while not (pid_file.exists() and pid_file.read_text(encoding="ascii")):
        assert monotonic() < deadline, "합성 실행기가 자식 PID를 남기지 않았다"
        time.sleep(0.01)
    pid = int(pid_file.read_text(encoding="ascii"))
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes

        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
        kernel.WaitForSingleObject.restype = wintypes.DWORD
        kernel.TerminateProcess.argtypes = (wintypes.HANDLE, wintypes.UINT)
        handle = kernel.OpenProcess(0x00100001, False, pid)  # SYNCHRONIZE | TERMINATE
        assert handle, "검사 자식이 시간 초과 전에 끝났다"

        def stopped(seconds):
            return kernel.WaitForSingleObject(handle, int(seconds * 1000)) == 0

        def kill():
            kernel.TerminateProcess(handle, 1)
        return stopped, kill

    def alive():
        try:
            os.kill(pid, 0)
            if sys.platform == "linux":  # 회수 전 좀비는 끝난 것으로 본다
                return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] != "Z"
        except (ProcessLookupError, FileNotFoundError):
            return False
        return True

    def stopped(seconds):
        end = monotonic() + seconds
        while alive():
            if monotonic() > end:
                return False
            time.sleep(0.05)
        return True

    def kill():
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    return stopped, kill


def test_launcher_timeout_stops_the_actual_check_child_within_the_limit(tmp_path, caplog):
    # 진욱 검토(#317): Windows venv·py 실행기처럼 실제 검사 Python을 자식으로 띄우는 실행기.
    pid_file = tmp_path / "synthetic-check-child.pid"
    launcher = tmp_path / "synthetic-launcher.py"
    launcher.write_text(
        "import subprocess, sys\n"
        "from pathlib import Path\n"
        "child = subprocess.Popen([sys._base_executable, '-B', '-c', 'import time; time.sleep(60)'])\n"
        "Path(sys.argv[1]).write_text(str(child.pid), encoding='ascii')\n"
        "child.wait()\n",
        encoding="utf-8",
    )
    probe = ModelInferenceProbe([sys.executable, "-B", str(launcher), str(pid_file)], timeout_seconds=2.0)
    caplog.set_level(logging.INFO, logger="firelane_api.audit")
    outcome = {}

    def check():
        started = monotonic()
        outcome["status"] = probe()
        outcome["elapsed"] = monotonic() - started

    thread = threading.Thread(target=check)
    thread.start()
    stopped, kill = _watch_child(pid_file)
    try:
        thread.join(timeout=20)
        assert not thread.is_alive(), "시간 초과 뒤 health가 응답하지 않았다"
        assert outcome["status"] == "unavailable"
        assert outcome["elapsed"] < 2.0 + model_health.CLEANUP_SECONDS
        assert "error=probe_timeout" in caplog.text
        assert stopped(5), "시간 초과 뒤 실제 검사 자식이 남았다"
    finally:
        kill()  # 실패해도 합성 자식을 남기지 않는다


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
    monkeypatch.setattr(model_health, "run_probe", lambda *_, **__: process_result(stdout))
    assert ModelInferenceProbe(COMMAND)() == "unavailable"


def test_successful_json_cannot_override_process_failure(monkeypatch):
    monkeypatch.setattr(
        model_health, "run_probe", lambda *_, **__: process_result(returncode=1),
    )
    assert ModelInferenceProbe(COMMAND)() == "unavailable"


@pytest.mark.parametrize("failure", [
    subprocess.TimeoutExpired(COMMAND, 30, output=b"private-model-information"),
    FileNotFoundError("private-interpreter-path"),
    PermissionError("private-interpreter-path"),
])
def test_child_failure_is_unavailable_without_private_error_output(monkeypatch, capsys, caplog, failure):
    def run(*_, **__):
        raise failure

    monkeypatch.setattr(model_health, "run_probe", run)
    assert ModelInferenceProbe(COMMAND)() == "unavailable"
    captured = capsys.readouterr()
    assert "private" not in captured.out + captured.err + caplog.text


@pytest.mark.parametrize(("failure", "error"), [
    (FileNotFoundError("secret-interpreter-path"), "interpreter_missing"),
    (PermissionError("secret-interpreter-path"), "probe_start_failed"),
    (subprocess.TimeoutExpired(COMMAND, 30, output=b"secret-output"), "probe_timeout"),
    (model_health.ProbeCleanupFailed("secret-cleanup"), "probe_cleanup_failed"),
    (subprocess.SubprocessError("secret-process-error"), "probe_process_failed"),
])
def test_model_failure_logs_safe_diagnosis_with_request_id(monkeypatch, caplog, failure, error):
    def run(*_, **__):
        raise failure

    monkeypatch.setattr(model_health, "run_probe", run)
    caplog.set_level(logging.INFO, logger="firelane_api.audit")
    app = create_app(
        token_registry=TokenRegistry.from_config(token_config()),
        health_service=HealthService({"model": ModelInferenceProbe(COMMAND)}),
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
        model_health, "run_probe", lambda *_, **__: process_result(stdout, returncode),
    )
    assert ModelInferenceProbe(COMMAND)() == "unavailable"
    assert f"error={error}" in caplog.text
    assert "secret" not in caplog.text


def test_cached_model_failure_records_each_health_failure_without_rerunning_model(monkeypatch, caplog):
    calls = []

    def run(*_, **__):
        calls.append(None)
        raise FileNotFoundError("secret-interpreter")

    monkeypatch.setattr(model_health, "run_probe", run)
    caplog.set_level(logging.INFO, logger="firelane_api.audit")
    service = HealthService({"model": ModelInferenceProbe(COMMAND)})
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
        health_service=HealthService({"model": ModelInferenceProbe([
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
    monkeypatch.setattr(model_health, "run_probe", run)
    probe = ModelInferenceProbe(COMMAND)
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
    monkeypatch.setattr(model_health, "run_probe", lambda *_, **__: next(results))
    probe = ModelInferenceProbe(COMMAND)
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

    monkeypatch.setattr(model_health, "run_probe", run)
    probe = ModelInferenceProbe(COMMAND)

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

    monkeypatch.setattr(model_health, "run_probe", run)
    service = HealthService({
        "db": lambda: "ready", "storage": lambda: "ready",
        "model": ModelInferenceProbe(COMMAND),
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
    monkeypatch.setenv("FIRELANE_MODEL_HEALTH_CHECK", str(Path(__file__).resolve().parents[1] / "tools/private-model-check"))

    def run(*_, **__):
        checked.append("model")
        return process_result(returncode=-9 if failed == "model" else 0)

    monkeypatch.setattr(model_health, "run_probe", run)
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
    script = Path(__file__).resolve().parents[1] / "tools/check_model_readiness.py"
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
    storage = SimpleNamespace(store=SimpleNamespace(check_bucket=lambda: "ready"))
    monkeypatch.setattr(cli, "load_object_storage", lambda *_: storage)
    assert cli.main([*args, "--storage-config", str(tmp_path / "storage.json")]) == 0
    service = apps[0].state.photo_analysis_service
    assert service._analyzer.keywords["tools_dir"] == script.parent
    assert service._comparer.keywords["tools_dir"] == script.parent
    assert calls == [[str(interpreter), "-B", str(script), "--model-dir", str(model)]]
    status, health = apps[0].state.health_service.check()
    assert status == 503
    assert health["dependencies"]["model"] == "ready"
    assert health["dependencies"]["worker"] == "unknown"


def test_cli_incomplete_worker_dir_disables_model_even_when_probe_would_pass(tmp_path, monkeypatch):
    args, apps = prepare_cli(tmp_path, monkeypatch)
    for name in ("serve.py", "segment_photo.py", "road_width_service.py", "check.py"):
        (tmp_path / name).touch()
    monkeypatch.setenv("FIRE_LANE_SEGMENT_PYTHON", sys.executable)
    monkeypatch.setenv("FIRE_LANE_SEGFORMER_MODEL", str(tmp_path))
    monkeypatch.setattr(model_health, "run_probe", lambda *_, **__: process_result())
    assert cli.main([*args, "--model-health-check", str(tmp_path / "check.py")]) == 0
    assert apps[0].state.health_service.check()[1]["dependencies"]["model"] == "unavailable"


def test_selected_workers_win_even_when_b0_precedes_b2_on_pythonpath(tmp_path):
    root = Path(__file__).resolve().parents[1]
    selected = root / "tools"
    (tmp_path / "segment_photo.py").write_text("raise RuntimeError('stale worker')", encoding="utf-8")
    program = """
from pathlib import Path
from firelane_api.analysis_runtime import _load_pipeline
import sys
tools = Path(sys.argv[1])
for module in _load_pipeline(tools):
    assert Path(module.__file__).resolve().parent == tools
"""
    subprocess.run([sys.executable, "-c", program, str(selected)], cwd=tmp_path, check=True,
                   env={**os.environ, "PYTHONPATH": os.pathsep.join(map(str, (tmp_path, selected, root / "src")))},
                   timeout=30)


def test_cli_b2_override_analyzes_png_with_ready_model(tmp_path, monkeypatch):
    """Run with local B2 weights and the AI interpreter when provisioned."""
    model = os.environ.get("FIRELANE_TEST_B2_MODEL")
    interpreter = os.environ.get("FIRELANE_TEST_B2_PYTHON")
    if not model or not interpreter:
        pytest.skip("requires local B2 model and AI interpreter")
    from io import BytesIO

    from PIL import Image

    args, apps = prepare_cli(tmp_path, monkeypatch)
    stale = tmp_path / "b0-tools"
    stale.mkdir()
    for name in ("check_model_readiness.py", "serve.py", "segment_photo.py",
                 "road_width_service.py", "estimate_photo_width.mjs"):
        (stale / name).touch()
    monkeypatch.setenv("FIRELANE_MODEL_HEALTH_CHECK", str(stale / "check_model_readiness.py"))
    monkeypatch.setenv("FIRE_LANE_SEGFORMER_MODEL", model)
    monkeypatch.setenv("FIRE_LANE_SEGMENT_PYTHON", interpreter)
    selected = Path(__file__).resolve().parents[1] / "tools/check_model_readiness.py"
    storage = SimpleNamespace(store=SimpleNamespace(check_bucket=lambda: "ready"))
    monkeypatch.setattr(cli, "load_object_storage", lambda *_: storage)
    assert cli.main([*args, "--storage-config", str(tmp_path / "storage.json"),
                     "--model-health-check", str(selected)]) == 0
    with TestClient(apps[0]) as client:
        response = client.get("/api/v1/health", headers={
            "Authorization": "Bearer model-health-test-token", "X-Dataset-Id": "real",
        })
    assert response.json()["dependencies"]["model"] == "ready"
    monkeypatch.syspath_prepend(str(selected.parent))
    monkeypatch.syspath_prepend(str(stale))
    png = BytesIO()
    Image.new("RGB", (32, 24), "gray").save(png, format="PNG")
    service = apps[0].state.photo_analysis_service
    result = service._analyzer(png.getvalue(), 6.0, model_dir=service._model_dir)
    assert Path(sys.modules["segment_photo"].__file__).resolve() == selected.parent / "segment_photo.py"
    assert result.preview["model"]["id"] == B2_MODEL_ID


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


@pytest.mark.parametrize("field", [None, "id", "revision", "weights_sha256"])
def test_ready_requires_the_active_b2_identity(monkeypatch, field):
    payload = json.loads(READY)
    if field is None:
        del payload["model"]  # Older B0 readiness scripts have no model identity.
    else:
        payload["model"][field] = "stale-b0"
    monkeypatch.setattr(model_health, "run_probe", lambda *_a, **_kw:
                        process_result(json.dumps(payload).encode()))
    assert ModelInferenceProbe(COMMAND)() == "unavailable"
