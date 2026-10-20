"""PC·컨테이너 실행 설정 검사. 비밀번호와 토큰은 합성 시험값만 쓴다."""
from __future__ import annotations

import hashlib
import json

import psycopg
import pytest
import uvicorn
from botocore.exceptions import (
    NoCredentialsError,
    PartialCredentialsError,
    ProfileNotFound,
    TokenRetrievalError,
)

from firelane_api import __main__ as cli
from firelane_api.storage import StorageUnavailable


@pytest.fixture(autouse=True)
def isolated_storage_environment(monkeypatch):
    """PC의 S3 실행 설정을 검사에 섞지 않는다. 실제 AWS 설정은 읽지 않는다."""
    monkeypatch.delenv("FIRELANE_STORAGE_CONFIG", raising=False)


def test_default_connection_keeps_local_api_account_and_authentication(tmp_path, monkeypatch):
    # 기본 비밀번호 경로도 임시 저장소로 바꿔 실제 .secrets를 읽지 않는다.
    monkeypatch.setattr(cli, "__file__", str(tmp_path / "src/firelane_api/__main__.py"))
    secret_dir = tmp_path / ".secrets"
    secret_dir.mkdir()
    password = "a" * 32
    (secret_dir / "postgres_api_password.txt").write_bytes(password.encode("ascii") + b"\n")
    calls = []
    connection = object()

    def connect(**options):
        calls.append(options)
        return connection

    monkeypatch.setattr(psycopg, "connect", connect)
    assert cli.local_connection_factory()() is connection
    assert calls == [{
        "host": "127.0.0.1", "port": 15432, "dbname": "firelane",
        "user": "firelane_api", "password": password,
        "connect_timeout": 5, "require_auth": "scram-sha-256",
    }]


def test_container_connection_reads_selected_password_file_on_each_connection(tmp_path, monkeypatch):
    password_path = tmp_path / "api-password"
    password_path.write_bytes(b"a" * 32)
    calls = []
    monkeypatch.setattr(psycopg, "connect", lambda **options: calls.append(options))
    factory = cli.local_connection_factory(host="db", port=5432, password_path=password_path)

    factory()
    password_path.write_bytes(b"b" * 32 + b"\n")
    factory()

    assert [options["password"] for options in calls] == ["a" * 32, "b" * 32]
    for options in calls:
        assert options["host"] == "db"
        assert options["port"] == 5432
        assert options["dbname"] == "firelane"
        assert options["user"] == "firelane_api"
        assert options["require_auth"] == "scram-sha-256"
        assert options["connect_timeout"] == 5


@pytest.mark.parametrize("storage_environment", [None, ""])
def test_cli_connects_container_settings_to_health_and_request_storage(
    tmp_path, monkeypatch, storage_environment,
):
    if storage_environment is not None:
        monkeypatch.setenv("FIRELANE_STORAGE_CONFIG", storage_environment)
    config = tmp_path / "tokens.json"
    config.write_text(json.dumps({"tokens": [{
        "token_id": "cli-test", "token_sha256": hashlib.sha256(b"cli-test-token").hexdigest(),
        "actor_id": "cli-test", "role": "viewer", "datasets": ["real"],
        "expires_at": "2099-01-01T00:00:00Z",
    }]}), encoding="utf-8")
    password_path = tmp_path / "api-password"
    factory_calls = []
    probe_calls = []
    executor_calls = []
    server_calls = []
    factory = lambda: None
    executor = object()

    def connection_factory(**options):
        factory_calls.append(options)
        return factory

    def probe(connection_factory):
        probe_calls.append(connection_factory)
        return lambda: "ready"

    def request_executor(connection_factory, **options):
        executor_calls.append((connection_factory, options))
        return executor

    monkeypatch.setattr(cli, "local_connection_factory", connection_factory)
    monkeypatch.setattr(cli, "postgres_probe", probe)
    monkeypatch.setattr(cli, "PostgresIdempotencyExecutor", request_executor)
    monkeypatch.setattr(
        cli, "load_object_storage", lambda *args: pytest.fail("S3 설정 생략 시 클라이언트 생성"),
    )
    monkeypatch.setattr(uvicorn, "run", lambda app, **options: server_calls.append((app, options)))

    assert cli.main([
        "--token-file", str(config), "--host", "0.0.0.0", "--port", "8765",
        "--db-host", "db", "--db-port", "5432", "--db-password-file", str(password_path),
        "--idempotency-wait-ms", "1234",
    ]) == 0

    assert factory_calls == [{"host": "db", "port": 5432, "password_path": password_path}]
    assert probe_calls == [factory]
    assert executor_calls == [(factory, {"claim_timeout_ms": 1234})]
    app, options = server_calls[0]
    assert options == {"host": "0.0.0.0", "port": 8765, "access_log": False}
    assert app.state.idempotency_executor is executor
    assert app.state.object_storage is None
    status, health = app.state.health_service.check()
    assert status == 503
    assert health["dependencies"] == {
        "api": "ready", "db": "ready", "storage": "unknown",
        "worker": "unknown", "model": "unknown",
    }


@pytest.mark.parametrize("invalid_args", [
    ["--port", "0"], ["--port", "65536"],
    ["--db-port", "0"], ["--db-port", "-1"], ["--db-port", "65536"],
    ["--db-port", "1.5"], ["--db-host", ""], ["--db-host", "   "],
    ["--host", "127.0.0.2"],
])
def test_cli_rejects_invalid_addresses_before_server_start(tmp_path, monkeypatch, invalid_args):
    monkeypatch.setattr(
        cli, "FileTokenRegistry", lambda path: pytest.fail("잘못된 연결 설정으로 인증 설정 읽기"),
    )
    monkeypatch.setattr(
        uvicorn, "run", lambda *args, **kwargs: pytest.fail("잘못된 설정으로 서버 시작"),
    )
    with pytest.raises(SystemExit) as result:
        cli.main([
            "--token-file", str(tmp_path / "unused-tokens.json"),
            "--idempotency-wait-ms", "1000", *invalid_args,
        ])
    assert result.value.code == 2


@pytest.mark.parametrize(("storage_environment", "explicit_path"), [
    (None, True), ("selected", False), ("selected", True), ("   ", True),
])
def test_cli_passes_selected_storage_file_and_existing_db_factory(
    tmp_path, monkeypatch, storage_environment, explicit_path,
):
    token_file = tmp_path / "tokens.json"
    token_file.write_text('{"tokens": []}', encoding="utf-8")
    storage_file = tmp_path / "cli-storage.json"
    environment_file = tmp_path / "environment-storage.json"
    if storage_environment is not None:
        monkeypatch.setenv(
            "FIRELANE_STORAGE_CONFIG",
            str(environment_file) if storage_environment == "selected" else storage_environment,
        )
    storage = object()
    factory = lambda: pytest.fail("CLI 설정 연결 검사에서 실제 DB 연결")
    storage_calls = []
    server_calls = []

    def load_storage(path, connection_factory):
        storage_calls.append((path, connection_factory))
        return storage

    monkeypatch.setattr(cli, "local_connection_factory", lambda **_: factory)
    monkeypatch.setattr(cli, "load_object_storage", load_storage)
    monkeypatch.setattr(cli, "postgres_probe", lambda _: lambda: "ready")
    monkeypatch.setattr(uvicorn, "run", lambda app, **_: server_calls.append(app))

    args = ["--token-file", str(token_file), "--idempotency-wait-ms", "1234"]
    if explicit_path:
        args.extend(["--storage-config", str(storage_file)])
    assert cli.main(args) == 0
    assert storage_calls == [(storage_file if explicit_path else environment_file, factory)]
    app = server_calls[0]
    assert app.state.object_storage is storage
    status, health = app.state.health_service.check()
    # 서비스 주입은 실제 S3 준비 상태 확인을 대신하지 않는다.
    assert status == 503
    assert health["dependencies"]["storage"] == "unknown"


@pytest.mark.parametrize("exception", [
    ValueError("synthetic-secret-invalid-setting"),
    OSError("synthetic-secret-file-path"),
    NoCredentialsError(),
    PartialCredentialsError(provider="synthetic-secret-provider", cred_var="synthetic-secret-key"),
    ProfileNotFound(profile="synthetic-secret-profile"),
    TokenRetrievalError(provider="synthetic-secret-provider", error_msg="synthetic-secret-expired"),
    StorageUnavailable("credentials_rejected"),
    StorageUnavailable("synthetic-secret-client-error"),
])
def test_cli_storage_failure_prevents_server_start_without_printing_raw_error(
    tmp_path, monkeypatch, capsys, exception,
):
    token_file = tmp_path / "tokens.json"
    token_file.write_text('{"tokens": []}', encoding="utf-8")

    def load_storage(*_):
        raise exception

    monkeypatch.setattr(cli, "local_connection_factory", lambda **_: lambda: None)
    monkeypatch.setattr(cli, "load_object_storage", load_storage)
    monkeypatch.setattr(
        uvicorn, "run", lambda *args, **kwargs: pytest.fail("실패한 S3 설정으로 서버 시작"),
    )
    with pytest.raises(SystemExit) as caught:
        cli.main([
            "--token-file", str(token_file), "--idempotency-wait-ms", "1234",
            "--storage-config", str(tmp_path / "storage.json"),
        ])
    assert caught.value.code == 2
    output = capsys.readouterr()
    assert "API 설정을 확인" in output.err
    assert "synthetic-secret" not in output.out + output.err


@pytest.mark.parametrize("blank", [" ", "   ", "\t\n"])
def test_cli_rejects_whitespace_storage_environment_before_storage_or_server_start(
    tmp_path, monkeypatch, capsys, blank,
):
    token_file = tmp_path / "tokens.json"
    token_file.write_text('{"tokens": []}', encoding="utf-8")
    monkeypatch.setenv("FIRELANE_STORAGE_CONFIG", blank)
    monkeypatch.setattr(cli, "local_connection_factory", lambda **_: lambda: None)
    monkeypatch.setattr(
        cli, "load_object_storage", lambda *args: pytest.fail("공백만 있는 설정 경로로 S3 연결"),
    )
    monkeypatch.setattr(
        uvicorn, "run", lambda *args, **kwargs: pytest.fail("공백만 있는 설정으로 서버 시작"),
    )
    with pytest.raises(SystemExit) as caught:
        cli.main(["--token-file", str(token_file), "--idempotency-wait-ms", "1234"])
    assert caught.value.code == 2
    assert "API 설정을 확인" in capsys.readouterr().err
