"""Synthetic deployment failures verify guards/rollback without AWS or Docker.

The injected runner captures the real command/environment choices. On Windows
configuration links are represented by markers; no server/data is changed.
"""
from __future__ import annotations

import io
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tarfile
import threading
import time
from email.message import Message
from pathlib import Path
from types import SimpleNamespace

import deploy_ec2_release as deployer
import fetch_dev_release as fetcher
import pytest
import yaml
from package_ec2_team import _copy_sources

OLD = "a" * 40
NEW = "b" * 40


def sources():
    return {
        **dict.fromkeys(deployer.COMPOSE_FILES, b"services: {}\n"),
        "alembic.ini": b"[alembic]\n",
        "migrations/env.py": b"# schema environment\n",
        "migrations/versions/one.py": b"revision = 'one'\n",
        "pyproject.toml": b"[project]\nname = 'test'\n",
        "uv.lock": b"version = 1\n",
        ".dockerignore": b".secrets\n",
        "src/api.py": b"# API\n",
        "tools/worker.py": b"# worker\n",
        "infra/api/Dockerfile": b"FROM scratch\n",
        "web/data/roads.geojson": b"{}\n",
        "web/index.html": b"old page\n",
        **dict.fromkeys(deployer.AI_SHARED_JS, b"// shared AI module\n"),
    }


def write_package(path, files=None, *, manifest_commit=NEW, member_type=None):
    files = sources() if files is None else files
    path.mkdir()
    with tarfile.open(path / "source.tar.gz", "w:gz") as archive:
        for name, data in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            if member_type:
                info.type = member_type
                info.linkname = "/outside"
                info.size = 0
            archive.addfile(info, io.BytesIO(data))
    manifest = {
        "schema": "firelane.ec2-team-package/1",
        "commit": manifest_commit,
        "source_archive": {"sha256": deployer.sha((path / "source.tar.gz").read_bytes())},
        "files": [{"path": name, "bytes": len(data), "sha256": deployer.sha(data)}
                  for name, data in files.items()],
    }
    (path / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    write_sums(path)
    return path


def write_sums(path):
    (path / "SHA256SUMS").write_text("".join(
        f"{deployer.sha((path / name).read_bytes())}  {name}\n"
        for name in ("source.tar.gz", "manifest.json")
    ), encoding="ascii")


@pytest.fixture
def installation(tmp_path, monkeypatch):
    root = tmp_path / "releases"
    previous = root / OLD / "code"
    for name, data in sources().items():
        target = previous / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    configuration = tmp_path / "configuration"
    configuration.mkdir()
    (configuration / ".env").write_text("COMPOSE_PROJECT_NAME=existing-project\n", encoding="utf-8")
    (configuration / ".secrets").mkdir()
    state = {"commit": OLD, "release": str(previous), "image": "firelane-api-ai:" + OLD}
    state_file = tmp_path / "state.json"
    state_file.write_text(json.dumps(state), encoding="utf-8")
    config = {
        "release_root": str(root), "state_file": str(state_file),
        "env_file": str(configuration / ".env"), "secrets_dir": str(configuration / ".secrets"),
        "project": "existing-project",
    }
    links = {}

    def record_link(path, target, target_is_directory=False):
        links[path.name] = str(target)
        path.touch()

    # Unit tests check link ownership/targets without Windows symlink privileges.
    monkeypatch.setattr(Path, "symlink_to", record_link)
    monkeypatch.setattr(deployer.time, "sleep", lambda _: None)
    monkeypatch.setattr(deployer.shutil, "disk_usage", lambda _: SimpleNamespace(free=20 * 1024 ** 3))
    return SimpleNamespace(root=root, previous=previous, state=state, state_file=state_file,
                           config=config, links=links, tmp=tmp_path)


class Runner:
    def __init__(self, fail_new=False, fail_rollback=False):
        self.calls = []
        self.timeouts = []
        self.fail_new = fail_new
        self.fail_rollback = fail_rollback

    def __call__(self, args, *, cwd=None, env=None, timeout=120):
        self.calls.append((args, cwd, dict(env or {})))
        self.timeouts.append(timeout)
        if args[:2] == ["docker", "ps"]:
            return b"existing-db-container\n"
        if "up" in args and ((NEW in str(cwd) and self.fail_new)
                             or (OLD in str(cwd) and self.fail_rollback)):
            raise deployer.DeployError("synthetic_compose_failed")
        return b""


def test_verified_package_roundtrip(tmp_path):
    package = write_package(tmp_path / "package")
    assert deployer.verified_members(package, NEW) == sources()


@pytest.mark.parametrize("name", ["../escape.py", "/absolute.py", "src\\escape.py", "C:/escape.py",
                                  ".secrets/token", "models/weights", "raw/source", "src/./escape.py",
                                  "src/bad\nfile.py", "src/bad\x7ffile.py"])
def test_archive_paths_cannot_escape_or_include_private_data(tmp_path, name):
    package = write_package(tmp_path / "package", {**sources(), name: b"danger"})
    with pytest.raises(deployer.DeployError, match="unsafe_archive_member"):
        deployer.verified_members(package, NEW)


@pytest.mark.parametrize("member_type", [tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.DIRTYPE])
def test_archive_links_and_nonfiles_are_refused(tmp_path, member_type):
    package = write_package(tmp_path / "package", member_type=member_type)
    with pytest.raises(deployer.DeployError, match="unsafe_archive_member"):
        deployer.verified_members(package, NEW)


def test_archive_checksum_is_verified_before_extraction(tmp_path):
    package = write_package(tmp_path / "package")
    (package / "source.tar.gz").write_bytes(b"corrupted")
    with pytest.raises(deployer.DeployError, match="package_checksum_mismatch"):
        deployer.verified_members(package, NEW)


def test_member_checksum_and_manifest_commit_are_independently_verified(tmp_path):
    package = write_package(tmp_path / "wrong-commit", manifest_commit=OLD)
    with pytest.raises(deployer.DeployError, match="manifest_commit_mismatch"):
        deployer.verified_members(package, NEW)
    package = write_package(tmp_path / "wrong-member")
    manifest = json.loads((package / "manifest.json").read_bytes())
    manifest["files"][0]["sha256"] = "0" * 64
    (package / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    write_sums(package)
    with pytest.raises(deployer.DeployError, match="member_checksum_mismatch"):
        deployer.verified_members(package, NEW)


def test_schema_change_refuses_before_writes_or_container_changes(installation):
    installed = installation
    package = write_package(installed.tmp / "package", {
        **sources(), "migrations/versions/two.py": b"revision = 'two'\n",
    })
    runner = Runner()
    before = installed.state_file.read_bytes()
    with pytest.raises(deployer.DeployError, match="schema_changed_manual_backup_migration_required"):
        deployer.deploy(package, NEW, installed.config, runner=runner, checker=lambda _: None)
    assert not runner.calls
    assert not (installed.root / NEW).exists()
    assert installed.state_file.read_bytes() == before


def test_static_only_success_reuses_image_and_records_exact_commit(installation):
    installed = installation
    package = write_package(installed.tmp / "package", {**sources(), "web/index.html": b"new page\n"})
    runner = Runner()
    result = deployer.deploy(package, NEW, installed.config, runner=runner, checker=lambda _: None)
    assert result["commit"] == NEW
    assert result["image"] == installed.state["image"]
    assert result["previous"] == installed.state
    assert json.loads(installed.state_file.read_bytes()) == result
    assert installed.links == {".env": installed.config["env_file"], ".secrets": installed.config["secrets_dir"]}
    assert not any("build" in args for args, _, _ in runner.calls)
    switches = [call for call in runner.calls if "up" in call[0]]
    assert len(switches) == 1
    assert switches[0][0][-7:] == ["up", "-d", "--no-deps", "--no-build", "--force-recreate", "api", "edge"]
    assert switches[0][2]["FIRELANE_API_AI_IMAGE"] == installed.state["image"]
    assert "existing-project" in switches[0][0]


def test_api_change_builds_sha_tag_before_switch(installation):
    installed = installation
    package = write_package(installed.tmp / "package", {**sources(), "src/api.py": b"# changed API\n"})
    runner = Runner()
    result = deployer.deploy(package, NEW, installed.config, runner=runner, checker=lambda _: None)
    build = next(call for call in runner.calls if "build" in call[0])
    switch = next(call for call in runner.calls if "up" in call[0])
    assert runner.calls.index(build) < runner.calls.index(switch)
    assert result["image"] == "firelane-api-ai:" + NEW
    assert build[2]["FIRELANE_API_AI_IMAGE"] == result["image"]


def test_shared_ai_js_change_also_builds_new_image(installation):
    installed = installation
    package = write_package(installed.tmp / "package", {
        **sources(), "web/js/road-minimum.js": b"// changed width calculation\n",
    })
    runner = Runner()
    result = deployer.deploy(package, NEW, installed.config, runner=runner, checker=lambda _: None)
    assert result["image"] == "firelane-api-ai:" + NEW
    assert any("build" in args for args, _, _ in runner.calls)


def test_team_cctv_site_change_also_builds_new_image(installation):
    # API 이미지에 복사한 팀 추가 지점이 바뀌면 옛 이미지를 재사용하지 않는다(DECISIONS §453).
    installed = installation
    package = write_package(installed.tmp / "package", {
        **sources(), "web/real-cctv-sites.geojson": b'{"type":"FeatureCollection","features":[]}\n',
    })
    runner = Runner()
    result = deployer.deploy(package, NEW, installed.config, runner=runner, checker=lambda _: None)
    assert result["image"] == "firelane-api-ai:" + NEW
    assert any("build" in args for args, _, _ in runner.calls)


def test_all_docker_copied_web_modules_are_fingerprinted():
    dockerfile = Path(__file__).resolve().parents[1] / "infra/api/Dockerfile"
    copied = _copy_sources(dockerfile.read_bytes())
    web_js = {name for name in copied if name.startswith("web/js/")}
    assert web_js == set(deployer.AI_SHARED_JS)
    # web/data는 폴더째 지문에 들어간다. 그 밖의 web 자료는 API_WEB_FILES로 지문에 넣는다.
    web_files = {name for name in copied if name.startswith("web/")
                 and not name.startswith(("web/js/", "web/data/"))}
    assert web_files == set(deployer.API_WEB_FILES)


def test_low_build_disk_space_refuses_before_build_or_switch(installation, monkeypatch):
    installed = installation
    package = write_package(installed.tmp / "package", {**sources(), "src/api.py": b"# changed API\n"})
    monkeypatch.setattr(deployer.shutil, "disk_usage", lambda _: SimpleNamespace(free=1024))
    runner = Runner()
    before = installed.state_file.read_bytes()
    with pytest.raises(deployer.DeployError, match="insufficient_build_disk_space"):
        deployer.deploy(package, NEW, installed.config, runner=runner, checker=lambda _: None)
    assert not any("build" in args or "up" in args for args, _, _ in runner.calls)
    assert installed.state_file.read_bytes() == before


def test_static_only_update_does_not_require_image_build_space(installation, monkeypatch):
    installed = installation
    package = write_package(installed.tmp / "package", {**sources(), "web/index.html": b"new static page\n"})
    monkeypatch.setattr(deployer.shutil, "disk_usage", lambda _: pytest.fail("Static update queried build space"))
    result = deployer.deploy(package, NEW, installed.config, runner=Runner(), checker=lambda _: None)
    assert result["image"] == installed.state["image"]


def test_partial_compose_failure_rolls_back_without_changing_state(installation, capsys):
    installed = installation
    package = write_package(installed.tmp / "package", {**sources(), "src/api.py": b"# changed\n"})
    runner = Runner(fail_new=True)
    before = installed.state_file.read_bytes()
    with pytest.raises(deployer.DeployError, match="synthetic_compose_failed"):
        deployer.deploy(package, NEW, installed.config, runner=runner, checker=lambda _: None)
    switches = [call for call in runner.calls if "up" in call[0]]
    assert len(switches) == 2
    assert switches[-1][1] == installed.previous
    assert switches[-1][2]["FIRELANE_API_AI_IMAGE"] == installed.state["image"]
    assert all("--no-deps" in args and "--no-build" in args and "db" not in args
               for args, _, _ in switches)
    assert installed.state_file.read_bytes() == before
    assert "outcome=rolled_back" in capsys.readouterr().out


def test_failed_rollback_requires_explicit_manual_recovery(installation, capsys):
    installed = installation
    package = write_package(installed.tmp / "package")
    runner = Runner(fail_new=True, fail_rollback=True)
    before = installed.state_file.read_bytes()
    with pytest.raises(deployer.DeployError, match="rollback_failed_manual_recovery_required"):
        deployer.deploy(package, NEW, installed.config, runner=runner, checker=lambda _: None)
    assert installed.state_file.read_bytes() == before
    assert "outcome=rollback_failed" in capsys.readouterr().out


def test_post_switch_service_failure_restores_previous_release(installation):
    installed = installation
    old_page = installed.previous / "infra/web/api-check.html"
    old_page.parent.mkdir(parents=True, exist_ok=True)
    old_page.write_text("legacy check page", encoding="utf-8")
    package = write_package(installed.tmp / "package")
    runner = Runner()
    checks = []

    def checker(config):
        checks.append(config)
        if 2 <= len(checks) <= 1 + deployer.SERVICE_CHECK_ATTEMPTS:
            raise deployer.DeployError("new_service_failed")

    before = installed.state_file.read_bytes()
    with pytest.raises(deployer.DeployError, match="service_verification_failed"):
        deployer.deploy(package, NEW, installed.config, runner=runner, checker=checker)
    switches = [call for call in runner.calls if "up" in call[0]]
    assert len(switches) == 2
    assert switches[-1][1] == installed.previous
    assert len(checks) == deployer.SERVICE_CHECK_ATTEMPTS + 2
    assert [check["local_tools_public"] for check in checks] == [
        True, *([False] * deployer.SERVICE_CHECK_ATTEMPTS), True]
    assert installed.state_file.read_bytes() == before


def test_removed_tools_policy_follows_release_on_switch_and_same_commit_check(installation):
    installed = installation
    old_page = installed.previous / "infra/web/api-check.html"
    old_page.parent.mkdir(parents=True, exist_ok=True)
    old_page.write_text("legacy check page", encoding="utf-8")
    package = write_package(installed.tmp / "package")
    checks = []
    checker = lambda config: checks.append(config["local_tools_public"])
    deployer.deploy(package, NEW, installed.config, runner=Runner(), checker=checker)
    assert checks == [True, False]
    deployer.deploy(package, NEW, installed.config, runner=Runner(), checker=checker)
    assert checks == [True, False, False]
    assert "local_tools_public" not in installed.config


def test_release_path_with_linked_ancestor_is_refused(installation, monkeypatch):
    installed = installation
    package = write_package(installed.tmp / "package")
    linked = installed.root / NEW / "code"
    original = Path.resolve

    def resolve(path, *args, **kwargs):
        if path == linked:
            return installed.tmp / "outside"
        return original(path, *args, **kwargs)

    monkeypatch.setattr(Path, "resolve", resolve)
    runner = Runner()
    with pytest.raises(deployer.DeployError, match="linked_release_refused"):
        deployer.deploy(package, NEW, installed.config, runner=runner, checker=lambda _: None)
    assert not runner.calls


def test_run_command_does_not_expose_secret_stderr(capsys):
    with pytest.raises(deployer.DeployError, match=r"^command_failed$"):
        deployer.run_command([sys.executable, "-c",
                              "import sys; print('secret-token'); sys.exit('secret-token')"])
    captured = capsys.readouterr()
    assert "secret-token" not in captured.out + captured.err


@pytest.mark.skipif(os.name != "posix", reason="EC2 process groups require POSIX")
@pytest.mark.parametrize("interruption", ["timeout", "sigterm", "keyboard"])
def test_child_process_stops_before_rollback(installation, monkeypatch, interruption):
    installed = installation
    ready, changed = installed.tmp / "child-ready", installed.tmp / "child-changed"
    child = (
        "import os,signal,time; from pathlib import Path; "
        "signal.signal(signal.SIGTERM, signal.SIG_IGN); "
        f"Path({str(ready)!r}).write_text(str(os.getpid())); "
        f"time.sleep(0.6); Path({str(changed)!r}).touch()"
    )
    parent = "import subprocess,sys; subprocess.Popen([sys.executable,'-c',sys.argv[1]]).wait()"
    original_popen = subprocess.Popen
    processes = []

    def popen(*args, **kwargs):
        process = original_popen(*args, **kwargs)
        processes.append(process)
        communicate = process.communicate
        first = True

        def interrupt_after_child_starts(*args, **kwargs):
            nonlocal first
            if first:
                first = False
                deadline = time.monotonic() + 5
                while not ready.exists() and time.monotonic() < deadline:
                    threading.Event().wait(0.01)
                assert ready.exists(), "The real child must start before testing interruption"
                if interruption == "sigterm":
                    raise deployer.DeployError("interrupted")  # main's SIGTERM handler
                if interruption == "keyboard":
                    raise KeyboardInterrupt
                kwargs["timeout"] = 0.05
            return communicate(*args, **kwargs)

        process.communicate = interrupt_after_child_starts
        return process

    monkeypatch.setattr(subprocess, "Popen", popen)
    runner = Runner()
    rollback_started = []

    def run(args, **kwargs):
        if "up" in args and NEW in str(kwargs.get("cwd")):
            return deployer.run_command([sys.executable, "-c", parent, child], timeout=5)
        if "up" in args:
            assert processes[0].poll() is not None
            assert not changed.exists(), "The timed-out plugin acted before rollback"
            rollback_started.append(True)
        return runner(args, **kwargs)

    expected = KeyboardInterrupt if interruption == "keyboard" else deployer.DeployError
    try:
        package = write_package(installed.tmp / "package")
        with pytest.raises(expected):
            deployer.deploy(package, NEW, installed.config, runner=run, checker=lambda _: None)
        assert rollback_started == [True]
        threading.Event().wait(0.8)
        assert not changed.exists(), "The timed-out plugin acted after rollback"
        assert json.loads(installed.state_file.read_bytes()) == installed.state
    finally:
        # Also clean up when this regression is run against the old implementation.
        for process in processes:
            if process.poll() is None:
                process.kill()
            process.wait(timeout=5)
        if ready.exists():
            try:
                os.kill(int(ready.read_text()), signal.SIGKILL)
            except ProcessLookupError:
                pass


def test_cleanup_failure_does_not_start_overlapping_rollback(installation):
    installed = installation
    runner = Runner()

    def run(args, **kwargs):
        runner(args, **kwargs)
        if "up" in args:
            raise deployer.CommandCleanupFailed("command_cleanup_failed_manual_recovery_required")
        return b"existing-db-container\n"

    package = write_package(installed.tmp / "package")
    with pytest.raises(deployer.CommandCleanupFailed):
        deployer.deploy(package, NEW, installed.config, runner=run, checker=lambda _: None)
    assert len([args for args, _, _ in runner.calls if "up" in args]) == 1
    assert json.loads(installed.state_file.read_bytes()) == installed.state


def test_cleanup_failure_does_not_retry_service_check():
    calls = []

    def check(_):
        calls.append(True)
        raise deployer.CommandCleanupFailed("command_cleanup_failed_manual_recovery_required")

    with pytest.raises(deployer.CommandCleanupFailed):
        deployer.wait_for_service({}, check)
    assert calls == [True]


def test_cleanup_wait_has_deadline(monkeypatch):
    process = SimpleNamespace(pid=123, poll=lambda: 0)
    timeouts = []

    def communicate(*, timeout):
        timeouts.append(timeout)
        raise subprocess.TimeoutExpired("test-child", timeout)

    process.communicate = communicate
    if os.name == "posix":
        monkeypatch.setattr(os, "killpg", lambda *_: None)
    with pytest.raises(deployer.CommandCleanupFailed):
        deployer._stop_command(process)
    assert len(timeouts) == 1
    assert 0 <= timeouts[0] <= deployer.COMMAND_CLEANUP_SECONDS


@pytest.fixture
def service_checks(monkeypatch):
    config = {"project": "existing-project", "public_host": "team.example.invalid"}
    requests = []
    commands = []
    timeouts = []
    dependencies = {"api": "ready", "db": "ready", "storage": "ready", "model": "ready", "worker": "unknown"}

    def runner(args, **kwargs):
        commands.append(args)
        timeouts.append(kwargs.get("timeout"))
        if args[:2] == ["docker", "ps"]:
            return (b"api-container\n" if args[-1].endswith("=api") else b"edge-container\n")
        if args[:3] == ["docker", "exec", "api-container"]:
            return json.dumps(dependencies).encode()
        assert args == ["docker", "exec", "edge-container", "nginx", "-t"]
        return b""

    def urlopen(request, timeout):
        assert 0 < timeout <= deployer.SERVICE_HTTP_SECONDS
        requests.append(request)
        assert {name.lower() for name, _ in request.header_items()} <= {"host", "user-agent"}, \
            "No credentials may be forwarded by deployment checks"
        if (not config.get("local_tools_public", True)
                and request.full_url.removeprefix("https://team.example.invalid") in deployer.LOCAL_TOOL_URLS):
            return deployer.urllib.error.HTTPError(request.full_url, 404, "not found", {}, io.BytesIO(b""))
        body = {"error": {"code": "authentication_required"}} if request.full_url.endswith("/health") else {}
        return deployer.urllib.error.HTTPError(request.full_url, 401, "unauthorized", {},
                                               io.BytesIO(json.dumps(body).encode()))

    # Replace only transport, keeping urllib's real status/redirect processing.
    monkeypatch.setattr(deployer.urllib.request.HTTPHandler, "http_open",
                        lambda self, request: urlopen(request, request.timeout))
    monkeypatch.setattr(deployer.urllib.request.HTTPSHandler, "https_open",
                        lambda self, request: urlopen(request, request.timeout))
    monkeypatch.setattr(deployer.urllib.request, "_opener",
                        deployer.urllib.request.build_opener(deployer.urllib.request.ProxyHandler({})))
    return SimpleNamespace(config=config, requests=requests, commands=commands, runner=runner,
                           dependencies=dependencies, timeouts=timeouts)


def test_no_secret_health_reuses_production_probes_and_checks_auth(service_checks):
    checks = service_checks
    deployer.verify_service(checks.config, runner=checks.runner)
    assert len(checks.requests) == 4
    assert [request.full_url for request in checks.requests] == [
        "http://127.0.0.1:8001/api/v1/health", "https://team.example.invalid/",
        "https://team.example.invalid/scene3d/integrated/", "https://team.example.invalid/api-check.html",
    ]
    assert "label=com.docker.compose.project=existing-project" in checks.commands[0]
    probe_command = next(command for command in checks.commands if "-c" in command)
    assert "local_connection_factory" in probe_command[-1]
    assert "HealthService" in probe_command[-1]
    assert "ModelReadinessProbe" in probe_command[-1]
    assert "load_object_storage" in probe_command[-1]
    assert "FIRELANE_STORAGE_CONFIG" in probe_command[-1]
    assert ["docker", "exec", "edge-container", "nginx", "-t"] in checks.commands
    assert checks.timeouts == [deployer.SERVICE_COMMAND_SECONDS, deployer.SERVICE_COMMAND_SECONDS,
                               deployer.SERVICE_PROBE_SECONDS, deployer.SERVICE_COMMAND_SECONDS]


def test_protected_release_keeps_api_auth_checks_when_local_tools_are_removed(service_checks):
    checks = service_checks
    checks.config["local_tools_public"] = False
    deployer.verify_service(checks.config, runner=checks.runner)
    assert [request.full_url for request in checks.requests] == [
        "http://127.0.0.1:8001/api/v1/health", "https://team.example.invalid/",
        "https://team.example.invalid/scene3d/integrated/",
        *("https://team.example.invalid" + path for path in deployer.LOCAL_TOOL_URLS),
    ]


@pytest.fixture
def public_service_checks(service_checks, monkeypatch):
    checks = service_checks
    checks.dependencies["_public_demo"] = "true"
    checks.overrides = {}

    def urlopen(request, timeout):
        assert 0 < timeout <= deployer.SERVICE_HTTP_SECONDS
        checks.requests.append(request)
        headers = dict(request.header_items())
        assert not headers.get("Cookie")
        path = request.full_url.removeprefix("https://team.example.invalid")
        status, response_headers = 200, {"Content-Type": "application/json"}
        if headers.get("Authorization"):
            assert headers["Authorization"] == "Bearer deployment-invalid-token"
            status, body = 401, {"error": {"code": "authentication_required"}}
        elif path == "/api/photo-mode":
            body = {"mode": "shared", "auth": "public"}
        elif path == "/api/v1/session":
            body = {"actor_id": "public-demo", "role": "reviewer", "datasets": ["real", "simulation"],
                    "expires_at": None, "access_mode": "public"}
        elif path == "/api/v1/catalog":
            body = {"dataset_id": headers["X-dataset-id"]}
        elif path in deployer.LOCAL_TOOL_URLS and not checks.config.get("local_tools_public", True):
            status, response_headers, body = 404, {"Content-Type": "text/html"}, b"not found"
        else:
            assert path in ("/", "/scene3d/integrated/", "/api-check.html")
            response_headers = {"Content-Type": "text/html"}
            body = b"<!doctype html><html>public page</html>"
        status, response_headers, body = checks.overrides.get(path, (status, response_headers, body))
        raw = body if isinstance(body, bytes) else json.dumps(body).encode()
        return deployer.urllib.error.HTTPError(request.full_url, status, "test", response_headers, io.BytesIO(raw))

    monkeypatch.setattr(deployer.urllib.request.HTTPSHandler, "https_open",
                        lambda self, request: urlopen(request, request.timeout))
    return checks


def test_public_deployment_checks_both_datasets_pages_and_invalid_bearer(public_service_checks):
    checks = public_service_checks
    deployer.verify_service(checks.config, runner=checks.runner)
    assert len(checks.requests) == 8
    catalogs = [r for r in checks.requests if r.full_url.endswith("/catalog")]
    assert [r.get_header("X-dataset-id") for r in catalogs] == ["real", "simulation", "simulation"]
    assert catalogs[-1].get_header("Authorization") == "Bearer deployment-invalid-token"


def test_public_deployment_keeps_real_api_checks_and_requires_removed_tools_404(public_service_checks):
    checks = public_service_checks
    checks.config["local_tools_public"] = False
    deployer.verify_service(checks.config, runner=checks.runner)
    paths = [r.full_url.removeprefix("https://team.example.invalid") for r in checks.requests]
    assert paths == ["/api/photo-mode", "/api/v1/session", "/api/v1/catalog", "/api/v1/catalog",
                     *deployer.LOCAL_TOOL_URLS, "/", "/scene3d/integrated/", "/api/v1/catalog"]
    catalogs = [r for r in checks.requests if r.full_url.endswith("/catalog")]
    assert [r.get_header("X-dataset-id") for r in catalogs] == ["real", "simulation", "simulation"]
    assert catalogs[-1].get_header("Authorization") == "Bearer deployment-invalid-token"


@pytest.mark.parametrize("path", deployer.LOCAL_TOOL_URLS)
@pytest.mark.parametrize("status", [200, 302, 401])
def test_removed_tool_returning_anything_except_404_fails_deployment(public_service_checks, path, status):
    checks = public_service_checks
    checks.config["local_tools_public"] = False
    checks.overrides[path] = (status, {"Content-Type": "text/html"}, b"unexpected page")
    with pytest.raises(deployer.DeployError, match="public_demo_boundary_changed"):
        deployer.verify_service(checks.config, runner=checks.runner)


@pytest.mark.parametrize("public_mode", [False, True], ids=["protected", "public"])
@pytest.mark.parametrize("path", deployer.LOCAL_TOOL_URLS)
@pytest.mark.parametrize("initial_status", [404, 302], ids=["direct-404", "redirect-to-404"])
def test_removed_tools_require_initial_404_with_real_urllib_redirects(
    request, monkeypatch, public_mode, path, initial_status,
):
    checks = request.getfixturevalue("public_service_checks" if public_mode else "service_checks")
    checks.config["local_tools_public"] = False
    original_transport = deployer.urllib.request.HTTPSHandler.https_open
    visited = []

    def transport(handler, http_request):
        requested_path = http_request.full_url.removeprefix("https://team.example.invalid")
        if requested_path not in (path, "/gone"):
            return original_transport(handler, http_request)
        visited.append(requested_path)
        status = initial_status if requested_path == path else 404
        headers = Message()
        headers["Content-Type"] = "text/html"
        if status == 302:
            headers["Location"] = "/gone"
        return deployer.urllib.error.HTTPError(
            http_request.full_url, status, "test", headers, io.BytesIO(b"not found"),
        )

    monkeypatch.setattr(deployer.urllib.request.HTTPSHandler, "https_open", transport)
    # Demonstrate that the normal urllib opener follows this real 302 chain.
    with pytest.raises(deployer.urllib.error.HTTPError) as result:
        deployer.urllib.request.urlopen("https://team.example.invalid" + path,
                                       timeout=deployer.SERVICE_HTTP_SECONDS)
    assert result.value.code == 404
    result.value.close()
    assert visited == ([path, "/gone"] if initial_status == 302 else [path])
    visited.clear()

    if initial_status == 404:
        deployer.verify_service(checks.config, runner=checks.runner)
    else:
        boundary = "public_demo_boundary_changed" if public_mode else "authentication_boundary_changed"
        with pytest.raises(deployer.DeployError, match=boundary):
            deployer.verify_service(checks.config, runner=checks.runner)
    assert visited == [path], "Deployment must check the initial response without following Location"


@pytest.mark.parametrize("path,status,headers,body", [
    ("/api/photo-mode", 200, {}, {"mode": "shared", "auth": "login"}),
    ("/api/v1/session", 200, {}, {"access_mode": "login"}),
    ("/api/v1/session", 200, {"Set-Cookie": "synthetic-visitor"}, {}),
    ("/api/v1/catalog", 200, {}, {"dataset_id": "simulation"}),
    ("/scene3d/integrated/", 401, {}, {}),
    ("/", 200, {"Content-Type": "text/html"}, b'<form id="login-form"></form>'),
    ("/", 200, {"Content-Type": "application/json"}, {}),
])
def test_public_deployment_rejects_broken_public_connections(public_service_checks, path, status, headers, body):
    checks = public_service_checks
    checks.overrides[path] = (status, headers, body)
    with pytest.raises(deployer.DeployError):
        deployer.verify_service(checks.config, runner=checks.runner)


def test_public_deployment_rejects_silently_accepted_invalid_bearer(public_service_checks, monkeypatch):
    checks = public_service_checks
    original = deployer.urllib.request.urlopen

    def response(request, timeout):
        if request.get_header("Authorization"):
            return deployer.urllib.error.HTTPError(request.full_url, 200, "test", {}, io.BytesIO(b"{}"))
        return original(request, timeout=timeout)

    monkeypatch.setattr(deployer.urllib.request, "urlopen", response)
    with pytest.raises(deployer.DeployError, match="public_demo_boundary_changed"):
        deployer.verify_service(checks.config, runner=checks.runner)


@pytest.mark.parametrize("setting", ["", "TRUE", "1"])
def test_verification_rejects_unknown_public_mode(service_checks, setting):
    checks = service_checks
    checks.dependencies["_public_demo"] = setting
    with pytest.raises(deployer.DeployError, match="invalid_public_demo_setting"):
        deployer.verify_service(checks.config, runner=checks.runner)
    assert not checks.requests


@pytest.mark.parametrize("dependency", ["api", "db", "storage", "model"])
def test_no_secret_health_rejects_unready_dependency_before_http(service_checks, dependency):
    checks = service_checks
    checks.dependencies[dependency] = "unavailable"
    with pytest.raises(deployer.DeployError, match="required_dependencies_not_ready"):
        deployer.verify_service(checks.config, runner=checks.runner)
    assert not checks.requests


@pytest.mark.parametrize("public_status", [200, 403, 404, 502])
def test_public_authentication_must_remain_enabled(service_checks, monkeypatch, public_status):
    checks = service_checks
    original = deployer.urllib.request.urlopen

    def response(request, timeout):
        if request.full_url.startswith("https://"):
            error = deployer.urllib.error.HTTPError(request.full_url, public_status, "test", {}, io.BytesIO(b"{}"))
            return error
        return original(request, timeout=timeout)

    monkeypatch.setattr(deployer.urllib.request, "urlopen", response)
    with pytest.raises(deployer.DeployError, match="authentication_boundary_changed"):
        deployer.verify_service(checks.config, runner=checks.runner)


def test_nginx_configuration_failure_is_not_reported_as_success(service_checks):
    checks = service_checks

    def runner(args, **kwargs):
        if args[-2:] == ["nginx", "-t"]:
            raise deployer.DeployError("command_failed")
        return checks.runner(args, **kwargs)

    with pytest.raises(deployer.DeployError, match="command_failed"):
        deployer.verify_service(checks.config, runner=runner)
    assert not checks.requests


def test_service_checks_share_one_deadline_instead_of_full_timeout_per_call(service_checks, monkeypatch):
    checks = service_checks
    clock = [0]
    monkeypatch.setattr(deployer.time, "monotonic", lambda: clock[0])

    def runner(args, **kwargs):
        timeout = kwargs["timeout"]
        if args[:2] == ["docker", "ps"]:
            assert timeout == deployer.SERVICE_COMMAND_SECONDS
            clock[0] += timeout
        elif "-c" in args:
            assert timeout == deployer.SERVICE_PROBE_SECONDS
            clock[0] += timeout - 1
        else:
            assert timeout == 1
            clock[0] += 1
        return checks.runner(args, **kwargs)

    with pytest.raises(deployer.DeployError, match="service_check_deadline_exceeded"):
        deployer.verify_service(checks.config, runner=runner)
    assert clock[0] == deployer.SERVICE_CHECK_SECONDS
    assert not checks.requests


def test_transfer_build_check_and_rollback_budget_fits_remote_and_workflow_timeouts():
    root = Path(__file__).resolve().parents[1]
    dispatcher = (root / "tools/dispatch_ec2_deploy.py").read_text(encoding="utf-8")
    workflow = yaml.load((root / ".github/workflows/pr-conflict.yml").read_text(encoding="utf-8"),
                         Loader=yaml.BaseLoader)
    remote_seconds = int(re.search(r'"executionTimeout":\s*\["(\d+)"\]', dispatcher)[1])
    poll_seconds = int(re.search(r"POLL_SECONDS = (\d+)", dispatcher)[1])
    workflow_seconds = int(workflow["jobs"]["ec2-dev"]["timeout-minutes"]) * 60
    retry_checks = (deployer.SERVICE_CHECK_ATTEMPTS * deployer.SERVICE_CHECK_SECONDS
                    + (deployer.SERVICE_CHECK_ATTEMPTS - 1) * deployer.SERVICE_RETRY_SECONDS)
    worst_case = (fetcher.CONTAINER_LOOKUP_SECONDS + len(fetcher.FILES) * fetcher.OBJECT_TRANSFER_SECONDS
                  + deployer.CONTAINER_LOOKUP_SECONDS + deployer.COMPOSE_CONFIG_SECONDS
                  + deployer.IMAGE_BUILD_SECONDS + deployer.SERVICE_CHECK_SECONDS
                  + 2 * deployer.COMPOSE_SWITCH_SECONDS + 2 * retry_checks)
    # lookup/config/build + precheck + switch/rollback + both sets of health retries.
    cleanup_commands = 3 + 1 + 2 + 2 * deployer.SERVICE_CHECK_ATTEMPTS
    worst_case += cleanup_commands * deployer.COMMAND_CLEANUP_SECONDS
    assert worst_case + 100 <= remote_seconds, "SSM must leave time for rollback plus file I/O reserve"
    assert remote_seconds + 60 <= poll_seconds, "Dispatcher must not cancel while SSM can still roll back"
    assert poll_seconds + 300 <= workflow_seconds, "Workflow needs runner setup/upload/cleanup reserve"


def test_real_deploy_command_timeouts_match_the_rollback_budget(installation):
    installed = installation
    package = write_package(installed.tmp / "package", {**sources(), "src/api.py": b"# changed API\n"})
    runner = Runner(fail_new=True)
    with pytest.raises(deployer.DeployError, match="synthetic_compose_failed"):
        deployer.deploy(package, NEW, installed.config, runner=runner, checker=lambda _: None)
    assert runner.timeouts == [deployer.CONTAINER_LOOKUP_SECONDS, deployer.COMPOSE_CONFIG_SECONDS,
                               deployer.IMAGE_BUILD_SECONDS, deployer.COMPOSE_SWITCH_SECONDS,
                               deployer.COMPOSE_SWITCH_SECONDS]


@pytest.mark.parametrize("field,value", [("project", "other project;exit"), ("public_host", "user:password@host"),
                                         ("public_host", "host/path"), ("public_host", "host:443")])
def test_service_verification_refuses_unsafe_project_or_host(service_checks, field, value):
    checks = service_checks
    checks.config[field] = value
    with pytest.raises(deployer.DeployError, match="invalid_verification_target"):
        deployer.verify_service(checks.config, runner=checks.runner)
    assert not checks.commands
    assert not checks.requests


@pytest.fixture
def transfer(tmp_path, monkeypatch):
    stage = tmp_path / "firelane-dev-deploy.ab12CD34"
    stage.mkdir()
    monkeypatch.setattr(fetcher, "STAGING_ROOT", tmp_path)
    # Linux production checks root owner + mode 0700; Windows cannot express it.
    monkeypatch.setattr(fetcher, "_private_directory", lambda _: True)
    config = {"bucket": "existing-private-bucket", "project": "existing-project", "account_id": "123456789012"}
    return stage, config


@pytest.mark.parametrize("bucket,prefix", [("wrong-bucket", f"deploy/dev/{NEW}/123-1"),
                                          ("existing-private-bucket", f"real/photo/{NEW}/123-1"),
                                          ("existing-private-bucket", f"deploy/dev/{NEW}/../escape")])
def test_fetch_refuses_untrusted_bucket_or_keys_before_docker(transfer, monkeypatch, bucket, prefix):
    stage, config = transfer
    monkeypatch.setattr(fetcher.subprocess, "run", lambda *args, **kwargs: pytest.fail("Docker called"))
    with pytest.raises(ValueError, match="untrusted_transfer_target"):
        fetcher.fetch(bucket, prefix, stage, config)


def test_fetch_uses_only_unique_configured_project_and_expected_bucket_owner(transfer, monkeypatch):
    stage, config = transfer
    calls = []
    timeouts = []

    def run(args, **kwargs):
        calls.append(args)
        timeouts.append(kwargs["timeout"])
        if args[:2] == ["docker", "ps"]:
            return SimpleNamespace(stdout=b"api-container\n", returncode=0)
        kwargs["stdout"].write(b"downloaded bytes")
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(fetcher.subprocess, "run", run)
    fetcher.fetch(config["bucket"], f"deploy/dev/{NEW}/123-1", stage, config)
    assert "label=com.docker.compose.project=existing-project" in calls[0]
    assert "label=com.docker.compose.service=api" in calls[0]
    assert len(calls) == 5
    assert timeouts == [fetcher.CONTAINER_LOOKUP_SECONDS, *([fetcher.OBJECT_TRANSFER_SECONDS] * 4)]
    for args in calls[1:]:
        assert args[:3] == ["docker", "exec", "api-container"]
        assert "ExpectedBucketOwner" in args[5]
        assert args[-1] == config["account_id"]
    assert {path.name for path in stage.iterdir()} == set(fetcher.FILES)


def test_fetch_refuses_nonempty_or_nonprivate_stage(transfer, monkeypatch):
    stage, config = transfer
    (stage / "previous-file").write_bytes(b"preserve")
    with pytest.raises(ValueError, match="unsafe_transfer_destination"):
        fetcher.fetch(config["bucket"], f"deploy/dev/{NEW}/123-1", stage, config)
    (stage / "previous-file").unlink()
    monkeypatch.setattr(fetcher, "_private_directory", lambda _: False)
    with pytest.raises(ValueError, match="unsafe_transfer_destination"):
        fetcher.fetch(config["bucket"], f"deploy/dev/{NEW}/123-1", stage, config)


def test_fetch_failure_does_not_emit_sdk_secret_details(transfer, monkeypatch, capsys):
    stage, config = transfer
    calls = iter([SimpleNamespace(stdout=b"api-one\n", returncode=0),
                  SimpleNamespace(returncode=1, stderr=b"private-token-and-url")])
    monkeypatch.setattr(fetcher.subprocess, "run", lambda *args, **kwargs: next(calls))
    with pytest.raises(ValueError, match=r"^transfer_failed$"):
        fetcher.fetch(config["bucket"], f"deploy/dev/{NEW}/123-1", stage, config)
    assert "private-token-and-url" not in capsys.readouterr().out


def test_fetch_requires_unique_api_not_an_unrelated_container(transfer, monkeypatch):
    stage, config = transfer
    monkeypatch.setattr(fetcher.subprocess, "run", lambda *args, **kwargs:
                        SimpleNamespace(stdout=b"api-one\napi-two\n", returncode=0))
    with pytest.raises(ValueError, match="existing_api_not_unique"):
        fetcher.fetch(config["bucket"], f"deploy/dev/{NEW}/123-1", stage, config)
    assert not list(stage.iterdir())


@pytest.mark.parametrize("fault", [None, "dacup_photo.py", "estimate_photo_width.mjs", "broken_import"])
def test_api_and_deployment_check_the_same_installed_workers(fault, tmp_path, service_checks):
    root = Path(__file__).resolve().parents[1]
    workers = tmp_path / "tools"
    workers.mkdir()
    for name in ("serve.py", "road_width_service.py", "segment_photo.py", "dacup_photo.py",
                 "scene3d_capture.py", "photo_api_proxy.py", "prepare_scene3d.py", "estimate_photo_width.mjs"):
        if name != fault:
            shutil.copyfile(root / "tools" / name, workers / name)
    if fault == "broken_import":
        (workers / "dacup_photo.py").write_text("raise ImportError('broken worker')", encoding="utf-8")

    # Execute the deployed Python command in a clean interpreter. The other tools directory
    # on PYTHONPATH must not repair this installation. Only external services and inference
    # are stubbed; both entry points execute the production worker loader.
    setup = """
from pathlib import Path
from types import SimpleNamespace
import json, os
from firelane_api import __main__ as cli, health, model_health, storage_config
cli.local_connection_factory = lambda **kwargs: None
cli.postgres_probe = health.postgres_probe = lambda factory: lambda: 'ready'
storage_config.load_object_storage = cli.load_object_storage = lambda *args: SimpleNamespace(
    store=SimpleNamespace(check_bucket=lambda: 'ready'))
model_health.ModelInferenceProbe.__call__ = lambda self: 'ready'
cli.FileTokenRegistry = lambda path: SimpleNamespace(authenticate=lambda *_: None)
cli.serve = lambda app, *_: print(json.dumps(app.state.health_service.check()[1]['dependencies']))
"""
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(map(str, (root / "src", root / "tools"))),
           "FIRELANE_STORAGE_CONFIG": str(tmp_path / "storage.json"),
           "FIRELANE_MODEL_HEALTH_CHECK": str(workers / "check_model_readiness.py"),
           "FIRE_LANE_SEGMENT_PYTHON": sys.executable, "FIRE_LANE_SEGFORMER_MODEL": str(tmp_path)}

    def run(code):
        return subprocess.check_output([sys.executable, "-c", setup + code], cwd=tmp_path, env=env, timeout=30)

    api = json.loads(run("cli.main(['--token-file', 'test', '--idempotency-wait-ms', '1000'])"))
    assert api["model"] == ("unavailable" if fault else "ready")

    def docker(args, **kwargs):
        if args[:3] == ["docker", "exec", "api-container"]:
            return run(args[-1])
        return service_checks.runner(args, **kwargs)

    if fault:
        with pytest.raises(deployer.DeployError, match="required_dependencies_not_ready"):
            deployer.verify_service(service_checks.config, runner=docker)
    else:
        deployer.verify_service(service_checks.config, runner=docker)
