"""tools/infra_preflight.py 검사. 임시 저장소 폴더와 가짜 docker 응답을 쓴다.

프로젝트 이름 검사 하나만 실제 `docker compose config`로 `.env` 해석을 대조한다(Docker 없으면 건너뜀).
"""
from __future__ import annotations

import json
import shutil
import socket
import subprocess
from pathlib import Path

import infra_preflight
import pytest

from firelane_api.local_store import MARKER_NAME


@pytest.fixture
def repo(tmp_path, monkeypatch):
    """비밀 파일을 합성값으로 채운 임시 저장소. 실제 .secrets를 읽지 않는다."""
    secrets = tmp_path / ".secrets"
    secrets.mkdir()
    for index, name in enumerate(("postgres_admin_password.txt", "postgres_api_password.txt",
                                  "postgres_migration_password.txt", "postgres_readonly_password.txt")):
        (secrets / name).write_bytes(str(index).encode() * 32 + b"\n")
    (secrets / "api_tokens.json").write_text(json.dumps({"tokens": [{
        "token_id": "t1", "token_sha256": "1" * 64, "actor_id": "a", "role": "viewer",
        "datasets": ["simulation"], "expires_at": "2099-01-01T00:00:00Z",
    }]}), encoding="utf-8")
    versions = tmp_path / "migrations" / "versions"
    versions.mkdir(parents=True)
    (versions / "aaa_first.py").write_text('revision: str = "aaa"\ndown_revision: str | None = None\n',
                                           encoding="utf-8")
    (versions / "bbb_second.py").write_text('revision: str = "bbb"\ndown_revision: str | None = "aaa"\n',
                                            encoding="utf-8")
    monkeypatch.setattr(infra_preflight, "ROOT", tmp_path)
    monkeypatch.setattr(infra_preflight, "SECRETS", secrets)
    monkeypatch.setenv("FIRELANE_API_IDEMPOTENCY_WAIT_MS", "1000")
    monkeypatch.delenv("FIRELANE_API_PORT", raising=False)
    monkeypatch.delenv("COMPOSE_PROJECT_NAME", raising=False)
    return tmp_path


def fake_docker(*, engine=True, config_error=b"", publish=None, volume=True, project="fire-lane",
                environment=None):
    publish = publish or {}

    def run(args, timeout=30):
        if args[:2] == ["docker", "version"]:
            return subprocess.CompletedProcess(args, 0 if engine else 1, b"29.6.1\n", b"")
        if "--environment" in args:  # Compose가 보간에 쓰는 값. 기본은 모름 → 셸 환경으로 본다.
            if environment is None:
                return subprocess.CompletedProcess(args, 1, b"", b"unknown flag: --environment")
            lines = "".join(f"{key}={value}\n" for key, value in environment.items())
            return subprocess.CompletedProcess(args, 0, lines.encode(), b"")
        if "--no-interpolate" in args:  # -p 없는 Compose가 고른 프로젝트 이름
            found = project is not None
            return subprocess.CompletedProcess(args, 0 if found else 1,
                                               json.dumps({"name": project}).encode() if found else b"", b"")
        if "config" in args:
            return subprocess.CompletedProcess(args, 1 if config_error else 0, b"", config_error)
        if args[:2] == ["docker", "ps"] and "--filter" in args and args[3].startswith("publish="):
            port = int(args[3].split("=")[1])
            return subprocess.CompletedProcess(args, 0, publish.get(port, b""), b"")
        if args[:2] == ["docker", "ps"]:
            return subprocess.CompletedProcess(args, 0, b"db|running|Up 1 minute (healthy)\n", b"")
        if args[:3] == ["docker", "volume", "inspect"]:
            return subprocess.CompletedProcess(args, 0 if volume else 1, b"2026-10-12T04:46:37Z\n", b"")
        raise AssertionError(args)

    return run


def statuses(capsys) -> dict[str, str]:
    out = capsys.readouterr().out
    result = {}
    for line in out.splitlines():
        if line.startswith("event=preflight_check"):
            fields = dict(part.split("=", 1) for part in line.split()[1:])
            result[fields["name"]] = fields["status"]
    return result


@pytest.fixture
def free_ports(monkeypatch):
    monkeypatch.setattr(infra_preflight, "listening", lambda port: False)


def test_ready_environment_passes_and_hides_secret_values(repo, free_ports, capsys):
    assert infra_preflight.main([], run=fake_docker()) == 0
    out = capsys.readouterr()
    assert "0" * 32 not in out.out + out.err and "1" * 64 not in out.out + out.err
    assert "event=preflight_summary pass=" in out.out and "fail=0" in out.out


def test_missing_secrets_and_tokens_are_named_with_fix(repo, free_ports, capsys):
    (repo / ".secrets" / "postgres_api_password.txt").unlink()
    (repo / ".secrets" / "api_tokens.json").write_text('{"tokens": []}', encoding="utf-8")
    assert infra_preflight.main([], run=fake_docker()) == 1
    result = statuses(capsys)
    assert result["secret_postgres_api_password"] == "fail"
    assert result["secret_api_tokens"] == "warn"


def test_crlf_password_file_is_rejected_like_the_api(repo, free_ports, capsys):
    (repo / ".secrets" / "postgres_admin_password.txt").write_bytes(b"a" * 32 + b"\r\n")
    infra_preflight.main([], run=fake_docker())
    assert statuses(capsys)["secret_postgres_admin_password"] == "fail"


def test_expired_and_revoked_tokens_do_not_count(repo, free_ports, capsys):
    (repo / ".secrets" / "api_tokens.json").write_text(json.dumps({"tokens": [
        {"token_id": "old", "token_sha256": "2" * 64, "actor_id": "a", "role": "viewer",
         "datasets": ["real"], "expires_at": "2020-01-01T00:00:00Z"},
        {"token_id": "gone", "token_sha256": "3" * 64, "actor_id": "a", "role": "viewer",
         "datasets": ["real"], "expires_at": "2099-01-01T00:00:00Z", "revoked": True},
    ]}), encoding="utf-8")
    infra_preflight.main([], run=fake_docker())
    assert statuses(capsys)["secret_api_tokens"] == "warn"


def test_docker_down_fails_and_skips_container_checks(repo, free_ports, capsys):
    assert infra_preflight.main([], run=fake_docker(engine=False)) == 1
    result = statuses(capsys)
    assert result["docker_engine"] == "fail"
    assert "compose_config" not in result and "db_volume" not in result


def test_missing_model_variable_is_reported_from_compose(repo, free_ports, capsys, monkeypatch):
    monkeypatch.delenv("FIRELANE_AI_MODEL_DIR", raising=False)
    error = b"required variable FIRELANE_AI_MODEL_DIR is missing a value"
    assert infra_preflight.main(["--with", "ai"], run=fake_docker(config_error=error)) == 1
    out = capsys.readouterr()
    assert "FIRELANE_AI_MODEL_DIR" in out.err
    assert "status=fail reason=unset" in out.out


def test_storage_option_requires_complete_config_and_temporary_credentials(repo, free_ports, capsys):
    (repo / ".secrets" / "storage.json").write_text(json.dumps({
        "profile_name": "firelane-storage", "expected_account_id": "123456789012",
        "region": "ap-northeast-2", "bucket": "firelane-test-bucket", "connect_timeout_s": 3.0,
        "read_timeout_s": None, "total_attempts": 2, "max_bytes": {"photo": 1, "manifest": 1},
    }), encoding="utf-8")
    assert infra_preflight.main(["--with", "storage"], run=fake_docker()) == 1
    result = statuses(capsys)
    assert result["secret_storage_config"] == "fail"  # null 제한값은 API 시작이 거부된다
    assert result["secret_aws_credentials"] == "fail"


def test_ports_distinguish_project_container_from_unknown_program(repo, monkeypatch, capsys):
    monkeypatch.setattr(infra_preflight, "listening", lambda port: port in (15432, 8001))
    publish = {15432: b"fire-lane-db-1|fire-lane|db\n"}
    infra_preflight.main([], run=fake_docker(publish=publish))
    result = statuses(capsys)
    assert result["port_db"] == "pass"
    assert result["port_api"] == "warn"  # Docker 밖 프로그램(옛 개발 서버 가능성)
    assert result["port_web"] == "pass"


def test_missing_volume_warns_that_a_new_empty_db_would_start(repo, free_ports, capsys):
    infra_preflight.main([], run=fake_docker(volume=False))
    assert statuses(capsys)["db_volume"] == "warn"


def _recording(run, calls):
    def wrapped(args, timeout=30):
        calls.append(list(args))
        return run(args, timeout=timeout)

    return wrapped


def test_default_project_is_the_name_compose_resolves(repo, free_ports, capsys):
    """fire-lane 고정이면 폴더 이름이 다른 복사본·worktree가 남의 볼륨을 본다."""
    calls = []
    infra_preflight.main(["--with", "ai"], run=_recording(fake_docker(project="firelane_copy"), calls))
    asked = next(call for call in calls if "--no-interpolate" in call)
    assert "-p" not in asked and "infra/api/compose.ai.yml" in asked  # 같은 파일 조합으로 묻는다
    config = next(call for call in calls if "--quiet" in call)
    assert config[config.index("-p") + 1] == "firelane_copy"
    volume = next(call for call in calls if call[:3] == ["docker", "volume", "inspect"])
    assert volume[3] == "firelane_copy_postgres_data"
    assert "'firelane_copy'(docker compose)" in capsys.readouterr().err


def test_explicit_project_is_used_without_asking_compose(repo, free_ports, capsys):
    calls = []
    infra_preflight.main(["--project", "other"], run=_recording(fake_docker(), calls))
    assert not any("--no-interpolate" in call for call in calls)
    assert "'other'(--project)" in capsys.readouterr().err


def test_unresolved_project_warns_and_skips_container_checks(repo, free_ports, capsys):
    calls = []
    infra_preflight.main([], run=_recording(fake_docker(project=None), calls))
    result = statuses(capsys)
    assert result["compose_project"] == "warn"
    assert "db_volume" not in result and "project_containers" not in result
    assert not any("-p" in call for call in calls)


def test_project_name_follows_real_compose_dotenv_parsing(tmp_path, monkeypatch):
    """.env의 주석·export·변수 치환은 Compose가 해석한 그대로 쓴다(직접 해석하면 어긋난다)."""
    if shutil.which("docker") is None or subprocess.run(
            ["docker", "compose", "version"], capture_output=True, check=False).returncode != 0:
        pytest.skip("실제 Compose 해석 확인에는 Docker CLI의 compose가 필요합니다.")
    project = tmp_path / "Some.Clone"
    project.mkdir()
    (project / "docker-compose.yml").write_text("services:\n  web:\n    image: nginx:1\n", encoding="utf-8")
    monkeypatch.setattr(infra_preflight, "ROOT", project)
    monkeypatch.delenv("COMPOSE_PROJECT_NAME", raising=False)
    assert infra_preflight.compose_project(infra_preflight._run, []) == "someclone"
    for dotenv, expected in [("COMPOSE_PROJECT_NAME=fire-lane # local\n", "fire-lane"),
                             ("export COMPOSE_PROJECT_NAME=exported\n", "exported"),
                             ("BASE=sub\nCOMPOSE_PROJECT_NAME=${BASE}-x\n", "sub-x")]:
        (project / ".env").write_text(dotenv, encoding="utf-8")
        assert infra_preflight.compose_project(infra_preflight._run, []) == expected
    monkeypatch.setenv("COMPOSE_PROJECT_NAME", "from-shell")
    assert infra_preflight.compose_project(infra_preflight._run, []) == "from-shell"


def test_repository_revisions_find_head_from_migration_chain(repo):
    known, heads = infra_preflight.repository_revisions()
    assert known == {"aaa", "bbb"} and heads == {"bbb"}


def test_listening_detects_real_listener():
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    sock.listen(1)
    try:
        assert infra_preflight.listening(sock.getsockname()[1]) is True
    finally:
        sock.close()


def test_repository_keeps_a_single_migration_head():
    """기능 표 마이그레이션을 여러 사람이 추가해도 최신 번호는 하나여야 한다(갈라지면 통합 전 정리)."""
    root = Path(infra_preflight.__file__).resolve().parents[1]
    assert infra_preflight.ROOT == root
    known, heads = infra_preflight.repository_revisions()
    assert known and len(heads) == 1, f"Alembic head가 {sorted(heads)}로 갈라졌다. down_revision을 정리하세요."
    from alembic.script import ScriptDirectory

    scripts = ScriptDirectory(str(root / "migrations"))
    assert known == {item.revision for item in scripts.walk_revisions()}
    assert heads == set(scripts.get_heads())


LOCAL_STORAGE = {"backend": "local", "root": "/var/lib/firelane/objects",
                 "max_bytes": {"photo": 1, "manifest": 1}, "privacy_review": "trial_accept_all"}


def test_local_storage_option_checks_config_and_folder_without_aws(
    repo, free_ports, capsys, monkeypatch, tmp_path_factory,
):
    # 로컬 시연용 사진 저장(DECISIONS §318). 크기 1은 이 시험의 조건이다.
    folder = tmp_path_factory.mktemp("objects")
    (folder / MARKER_NAME).touch()
    (repo / ".secrets" / "storage.local.json").write_text(json.dumps(LOCAL_STORAGE), encoding="utf-8")
    monkeypatch.setenv("FIRELANE_LOCAL_OBJECTS_DIR", str(folder))
    infra_preflight.main(["--with", "local-storage"], run=fake_docker())
    out = capsys.readouterr().out
    result = {fields["name"]: fields["status"] for fields in (
        dict(part.split("=", 1) for part in line.split()[1:])
        for line in out.splitlines() if line.startswith("event=preflight_check"))}
    assert result["secret_local_storage_config"] == "pass"
    assert result["env_local_objects_dir"] == "pass"
    assert "secret_aws_credentials" not in result
    assert str(folder) not in out  # 경로는 출력하지 않는다


def test_local_storage_option_names_missing_config_and_folder(repo, free_ports, capsys, monkeypatch):
    monkeypatch.delenv("FIRELANE_LOCAL_OBJECTS_DIR", raising=False)
    assert infra_preflight.main(["--with", "local-storage"], run=fake_docker()) == 1
    result = statuses(capsys)
    assert result["secret_local_storage_config"] == "fail"
    assert result["env_local_objects_dir"] == "fail"


def test_values_only_in_compose_dotenv_are_checked_like_compose(
    repo, free_ports, capsys, monkeypatch, tmp_path_factory,
):
    # 진욱 검토(#317): 셸에 내보내지 않고 Compose `.env`에만 적어도 Compose는 그 값을 쓴다.
    folder = tmp_path_factory.mktemp("objects")
    (folder / MARKER_NAME).touch()
    (repo / ".secrets" / "storage.local.json").write_text(json.dumps(LOCAL_STORAGE), encoding="utf-8")
    monkeypatch.delenv("FIRELANE_LOCAL_OBJECTS_DIR", raising=False)
    monkeypatch.delenv("FIRELANE_API_IDEMPOTENCY_WAIT_MS", raising=False)
    compose = {"FIRELANE_LOCAL_OBJECTS_DIR": str(folder), "FIRELANE_API_IDEMPOTENCY_WAIT_MS": "1500",
               "SYNTHETIC_OTHER_VALUE": "synthetic-private-value"}
    assert infra_preflight.main(["--with", "local-storage"], run=fake_docker(environment=compose)) == 0
    captured = capsys.readouterr()
    result = {fields["name"]: fields["status"] for fields in (
        dict(part.split("=", 1) for part in line.split()[1:])
        for line in captured.out.splitlines() if line.startswith("event=preflight_check"))}
    assert result["env_local_objects_dir"] == "pass" and result["env_idempotency_wait"] == "pass"
    for private in (str(folder), "synthetic-private-value"):
        assert private not in captured.out + captured.err


def test_unmarked_photo_folder_is_refused(repo, free_ports, capsys, monkeypatch, tmp_path_factory):
    # 경로 오타로 Docker Desktop이 새로 만든 빈 폴더와 같은 상태다(#317 검토).
    folder = tmp_path_factory.mktemp("typo")
    (repo / ".secrets" / "storage.local.json").write_text(json.dumps(LOCAL_STORAGE), encoding="utf-8")
    monkeypatch.setenv("FIRELANE_LOCAL_OBJECTS_DIR", str(folder))
    assert infra_preflight.main(["--with", "local-storage"], run=fake_docker()) == 1
    out = capsys.readouterr().out
    assert "name=env_local_objects_dir status=fail reason=unmarked" in out
    assert str(folder) not in out


def test_local_photo_folder_inside_the_repository_is_refused(repo, free_ports, capsys, monkeypatch):
    inside = repo / "objects"
    inside.mkdir()
    (repo / ".secrets" / "storage.local.json").write_text(json.dumps(LOCAL_STORAGE), encoding="utf-8")
    monkeypatch.setenv("FIRELANE_LOCAL_OBJECTS_DIR", str(inside))
    infra_preflight.main(["--with", "local-storage"], run=fake_docker())
    assert statuses(capsys)["env_local_objects_dir"] == "fail"


def test_local_config_in_the_s3_file_is_named(repo, free_ports, capsys):
    (repo / ".secrets" / "storage.json").write_text(json.dumps(LOCAL_STORAGE), encoding="utf-8")
    infra_preflight.main(["--with", "storage"], run=fake_docker())
    assert statuses(capsys)["secret_storage_config"] == "fail"


@pytest.mark.parametrize(("kind", "expected", "code"), [
    ("same_code", "pass", 0),
    (None, "warn", 0),          # 아직 안 켰다. 웹은 쓰고 촬영 저장만 502다.
    ("other_code", "warn", 0),
    ("other_folder", "warn", 0),
    ("other_mode", "fail", 1),  # 촬영 요청이 3D 모드가 아닌 서버로 간다
    ("unmarked", "fail", 1),
    ("unknown", "fail", 1),
])
def test_scene3d_capture_option_checks_the_serve_py_that_receives_captures(
    repo, free_ports, capsys, monkeypatch, kind, expected, code,
):
    import serve

    calls = []
    monkeypatch.setattr(serve, "find_existing_server", lambda port, mode: calls.append((port, mode)) or kind)
    assert infra_preflight.main(["--with", "scene3d-capture"], run=fake_docker()) == code
    assert statuses(capsys)["scene3d_capture_server"] == expected
    assert calls == [(infra_preflight.SCENE3D_CAPTURE_PORT, "scene3d")]


def test_scene3d_capture_server_is_not_checked_without_the_option(repo, free_ports, capsys, monkeypatch):
    import serve

    monkeypatch.setattr(serve, "find_existing_server", lambda *_: pytest.fail("선택하지 않은 3D 촬영 서버 확인"))
    infra_preflight.main([], run=fake_docker())
    assert "scene3d_capture_server" not in statuses(capsys)
    assert infra_preflight.COMPOSE_FILES["scene3d-capture"] == "infra/web/compose.local-scene3d-capture.yml"
