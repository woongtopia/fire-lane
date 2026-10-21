"""tools/infra_preflight.py 검사. 임시 저장소 폴더와 가짜 docker 응답만 쓴다."""
from __future__ import annotations

import json
import socket
import subprocess
from pathlib import Path

import infra_preflight
import pytest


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
    return tmp_path


def fake_docker(*, engine=True, config_error=b"", publish=None, volume=True):
    publish = publish or {}

    def run(args, timeout=30):
        if args[:2] == ["docker", "version"]:
            return subprocess.CompletedProcess(args, 0 if engine else 1, b"29.6.1\n", b"")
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
