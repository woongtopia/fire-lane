"""PC·컨테이너 실행 설정 검사. 비밀번호와 토큰은 합성 시험값만 쓴다."""
from __future__ import annotations

import hashlib
import http.client
import http.server
import io
import json
import os
import socket
import threading
import urllib.error
from types import SimpleNamespace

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
    monkeypatch.delenv("FIRELANE_MODEL_HEALTH_CHECK", raising=False)
    monkeypatch.delenv("FIRELANE_PHOTO_CAMERA_CATALOG", raising=False)
    monkeypatch.delenv("FIRE_LANE_API_PUBLIC_DEMO", raising=False)


def test_public_cli_starts_without_token_file_only_with_explicit_environment(monkeypatch):
    apps = []
    monkeypatch.setattr(cli, "serve", lambda app, *_: apps.append(app))
    with pytest.raises(SystemExit) as error:
        cli.main(["--idempotency-wait-ms", "1000"])
    assert error.value.code == 2 and apps == []
    monkeypatch.setenv("FIRE_LANE_API_PUBLIC_DEMO", "true")
    assert cli.main(["--idempotency-wait-ms", "1000"]) == 0
    assert apps[0].state.public_demo is True


@pytest.mark.parametrize("setting", ["", "1", "yes", "TRUE", " true "])
def test_cli_rejects_ambiguous_public_mode_before_start(monkeypatch, setting):
    monkeypatch.setenv("FIRE_LANE_API_PUBLIC_DEMO", setting)
    monkeypatch.setattr(cli, "serve", lambda *_: pytest.fail("잘못된 공개 시연 설정으로 시작"))
    with pytest.raises(SystemExit) as error:
        cli.main(["--idempotency-wait-ms", "1000"])
    assert error.value.code == 2


def test_public_cli_still_rejects_invalid_explicit_token_file(tmp_path, monkeypatch):
    monkeypatch.setenv("FIRE_LANE_API_PUBLIC_DEMO", "true")
    monkeypatch.setattr(cli, "serve", lambda *_: pytest.fail("잘못된 토큰 설정으로 시작"))
    with pytest.raises(SystemExit) as error:
        cli.main(["--token-file", str(tmp_path / "missing.json"), "--idempotency-wait-ms", "1000"])
    assert error.value.code == 2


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
    monkeypatch.setattr(cli, "serve", lambda app, host, port: server_calls.append((app, {"host": host, "port": port})))

    assert cli.main([
        "--token-file", str(config), "--host", "0.0.0.0", "--port", "8765",
        "--db-host", "db", "--db-port", "5432", "--db-password-file", str(password_path),
        "--idempotency-wait-ms", "1234",
    ]) == 0

    assert factory_calls == [{"host": "db", "port": 5432, "password_path": password_path}]
    assert probe_calls == [factory]
    assert executor_calls == [(factory, {"claim_timeout_ms": 1234})]
    app, options = server_calls[0]
    assert options == {"host": "0.0.0.0", "port": 8765}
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
        cli, "serve", lambda *args, **kwargs: pytest.fail("잘못된 설정으로 서버 시작"),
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
    bucket_checks = []

    def check_bucket():
        bucket_checks.append(True)
        return "ready"

    storage = SimpleNamespace(store=SimpleNamespace(check_bucket=check_bucket))
    factory = lambda: pytest.fail("CLI 설정 연결 검사에서 실제 DB 연결")
    storage_calls = []
    server_calls = []

    def load_storage(path, connection_factory):
        storage_calls.append((path, connection_factory))
        return storage

    monkeypatch.setattr(cli, "local_connection_factory", lambda **_: factory)
    monkeypatch.setattr(cli, "load_object_storage", load_storage)
    monkeypatch.setattr(cli, "postgres_probe", lambda _: lambda: "ready")
    monkeypatch.setattr(cli, "serve", lambda app, *_: server_calls.append(app))

    args = ["--token-file", str(token_file), "--idempotency-wait-ms", "1234"]
    if explicit_path:
        args.extend(["--storage-config", str(storage_file)])
    assert cli.main(args) == 0
    assert storage_calls == [(storage_file if explicit_path else environment_file, factory)]
    app = server_calls[0]
    assert app.state.object_storage is storage
    # 설정 주입만으로 ready로 정하지 않고, health 조회 때 같은 저장소를 확인한다.
    assert bucket_checks == []
    status, health = app.state.health_service.check()
    assert bucket_checks == [True]
    assert status == 503
    assert health["dependencies"] == {
        "api": "ready", "db": "ready", "storage": "ready",
        "worker": "unknown", "model": "unknown",
    }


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
        cli, "serve", lambda *args, **kwargs: pytest.fail("실패한 S3 설정으로 서버 시작"),
    )
    with pytest.raises(SystemExit) as caught:
        cli.main([
            "--token-file", str(token_file), "--idempotency-wait-ms", "1234",
            "--storage-config", str(tmp_path / "storage.json"),
        ])
    assert caught.value.code == 2
    output = capsys.readouterr()
    assert "API 설정을 확인" in output.err
    assert "storage_config" in output.err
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
        cli, "serve", lambda *args, **kwargs: pytest.fail("공백만 있는 설정으로 서버 시작"),
    )
    with pytest.raises(SystemExit) as caught:
        cli.main(["--token-file", str(token_file), "--idempotency-wait-ms", "1234"])
    assert caught.value.code == 2
    err = capsys.readouterr().err
    assert "API 설정을 확인" in err and "storage_path" in err


# --- 시작 단계 안내와 같은 포트 중복 실행 차단(#256, #217 R11) ---------------------

def _listener(option: str) -> socket.socket:
    """옛 개발 서버처럼 127.0.0.1의 빈 포트에 바로 응답 대기하는 소켓."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    if option == "reuseaddr":
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", 0))
    sock.listen(5)
    return sock


@pytest.mark.parametrize("option", ["reuseaddr", "default"])
def test_existing_server_on_same_port_blocks_new_api(option):
    """Windows에서 SO_REUSEADDR 서버 위에 두 번째 서버가 바인딩되던 R11을 재현해 막는다."""
    old = _listener(option)
    port = old.getsockname()[1]
    try:
        with pytest.raises(cli.PortInUseError) as caught:
            cli.bind_listener("127.0.0.1", port)
        assert caught.value.port == port
        assert caught.value.listener in {"unknown_listener", "other_http_server"}
    finally:
        old.close()


class _RaisingOpener:
    def __init__(self, error):
        self.error = error

    def open(self, url, timeout=None):
        raise self.error


class _BrokenBody(io.BytesIO):
    def read(self, *args):
        raise http.client.IncompleteRead(b"")


@pytest.mark.parametrize("make_error", [
    # SSH·TLS처럼 HTTP가 아닌 응답의 상태 줄. 실제 소켓으로 재현하면 연결 리셋(OSError)이
    # 먼저 올 수 있어 수정 전 코드도 통과하므로 예외를 직접 일으킨다.
    lambda: http.client.BadStatusLine("SSH-2.0-OpenSSH_9.6"),
    # 오류 응답의 본문을 읽다 끊긴 경우. HTTPError 처리 안의 read도 같은 안내로 끝나야 한다.
    lambda: urllib.error.HTTPError("http://127.0.0.1/", 400, "Bad Request", None, _BrokenBody()),
], ids=["bad_status_line", "error_body_cut"])
def test_non_http_reply_on_port_is_reported_instead_of_traceback(monkeypatch, make_error):
    old = _listener("default")  # 연결 확인만 통과시키는 대기 소켓
    monkeypatch.setattr(cli.urllib.request, "build_opener", lambda *handlers: _RaisingOpener(make_error()))
    try:
        assert cli.existing_listener(old.getsockname()[1]) == "unknown_listener"
        with pytest.raises(cli.PortInUseError) as caught:
            cli.bind_listener("127.0.0.1", old.getsockname()[1])
        assert caught.value.listener == "unknown_listener"
    finally:
        old.close()


def test_free_port_is_bound_exclusively_on_windows():
    probe = socket.socket()
    probe.bind(("127.0.0.1", 0))
    port = probe.getsockname()[1]
    probe.close()
    sock = cli.bind_listener("127.0.0.1", port)
    try:
        assert sock.getsockname() == ("127.0.0.1", port)
        if os.name == "nt":
            assert sock.getsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE) == 1
            # 배타 바인딩 뒤에는 옛 방식(SO_REUSEADDR)의 두 번째 서버도 같은 주소를 잡지 못한다.
            second = socket.socket()
            second.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            with pytest.raises(OSError):
                second.bind(("127.0.0.1", port))
            second.close()
    finally:
        sock.close()


class _Responder(http.server.BaseHTTPRequestHandler):
    status = 200
    body = b"{}"
    request_id = None

    def do_GET(self):
        self.send_response(self.status)
        if self.request_id:
            self.send_header("X-Request-Id", self.request_id)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args):
        pass


@pytest.mark.parametrize(("status", "body", "request_id", "expected"), [
    (401, b'{"error": {"code": "authentication_required"}}', "req-0123", "firelane_api"),
    (401, b'{"error": {"code": "authentication_required"}}', None, "other_http_server"),
    (404, b"not found", None, "other_http_server"),
])
def test_existing_listener_identifies_common_api_by_unauthenticated_health(
    status, body, request_id, expected,
):
    handler = type("Handler", (_Responder,), {"status": status, "body": body, "request_id": request_id})
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        assert cli.existing_listener(server.server_address[1]) == expected
    finally:
        server.shutdown()
        server.server_close()


def test_port_conflict_stops_without_touching_existing_server(tmp_path, monkeypatch, capsys):
    token_file = tmp_path / "tokens.json"
    token_file.write_text('{"tokens": []}', encoding="utf-8")
    monkeypatch.setattr(cli, "local_connection_factory", lambda **_: lambda: None)
    old = _listener("reuseaddr")
    port = old.getsockname()[1]
    try:
        with pytest.raises(SystemExit) as caught:
            cli.main(["--token-file", str(token_file), "--idempotency-wait-ms", "1000",
                      "--port", str(port)])
        assert caught.value.code == 2
        err = capsys.readouterr().err
        assert f"event=api_start outcome=failed stage=port reason=port_in_use port={port}" in err
        assert "종료하지 않았습니다" in err and "Get-NetTCPConnection" in err
        # 기존 서버는 그대로 연결을 받는다.
        socket.create_connection(("127.0.0.1", port), timeout=1).close()
    finally:
        old.close()


def test_serve_passes_checked_socket_and_disables_raw_access_log(monkeypatch):
    calls = {}
    sentinel = object()
    monkeypatch.setattr(cli, "bind_listener", lambda host, port: sentinel)

    class Server:
        def __init__(self, config):
            calls["config"] = config

        def run(self, sockets):
            calls["sockets"] = sockets

    monkeypatch.setattr(uvicorn, "Server", Server)
    monkeypatch.setattr(uvicorn, "Config", lambda app, **options: options)
    cli.serve(object(), "0.0.0.0", 8765)
    assert calls == {"config": {"host": "0.0.0.0", "port": 8765, "access_log": False},
                     "sockets": [sentinel]}


def test_startup_reports_failed_stage_without_paths(tmp_path, monkeypatch, capsys):
    secret_named = tmp_path / "SECRET_TOKENS.json"
    with pytest.raises(SystemExit):
        cli.main(["--token-file", str(secret_named), "--idempotency-wait-ms", "1000"])
    err = capsys.readouterr().err
    assert "stage=token_file" in err and "api_tokens.py list" in err
    assert "SECRET_TOKENS" not in err



def test_bad_db_password_file_keeps_api_start_and_reports_db_unavailable(tmp_path, monkeypatch, capsys):
    """DB 비밀번호 파일은 연결할 때 읽는다. 없거나 틀려도 401·health를 낼 수 있게 시작한다."""
    token_file = tmp_path / "tokens.json"
    token_file.write_text('{"tokens": []}', encoding="utf-8")
    password = tmp_path / "SECRET_PASSWORD.txt"
    password.write_bytes(b"short\r\n")
    apps = []
    monkeypatch.setattr(cli, "serve", lambda app, *_: apps.append(app))
    assert cli.main(["--token-file", str(token_file), "--idempotency-wait-ms", "1000",
                     "--db-password-file", str(password)]) == 0
    status, health = apps[0].state.health_service.check()
    assert status == 503 and health["dependencies"]["db"] == "unavailable"
    output = capsys.readouterr()
    assert "SECRET_PASSWORD" not in output.out + output.err and "short" not in output.out + output.err


def test_feature_router_mistake_is_named_for_the_developer(tmp_path, monkeypatch, capsys):
    from fastapi import APIRouter

    token_file = tmp_path / "tokens.json"
    token_file.write_text('{"tokens": []}', encoding="utf-8")
    monkeypatch.setattr(cli, "local_connection_factory", lambda **_: lambda: None)
    real_create_app = cli.create_app
    monkeypatch.setattr(cli, "create_app", lambda **kwargs: real_create_app(
        **kwargs, feature_routers=[APIRouter(prefix="/photos")]))
    monkeypatch.setattr(cli, "serve", lambda *args: pytest.fail("잘못된 라우터로 서버 시작"))
    with pytest.raises(SystemExit) as caught:
        cli.main(["--token-file", str(token_file), "--idempotency-wait-ms", "1000"])
    assert caught.value.code == 2
    err = capsys.readouterr().err
    assert "stage=app" in err and "api_router()" in err


@pytest.mark.parametrize("source", ["argument", "environment", "web-root"])
def test_wheel_api_receives_camera_ids_from_selected_catalog(tmp_path, monkeypatch, source):
    # Deliberately use a site-packages layout with no adjacent development web/.
    monkeypatch.setattr(cli, "__file__", str(tmp_path / "venv/lib/python3.12/site-packages/firelane_api/__main__.py"))
    token_file = tmp_path / "tokens.json"
    token_file.write_text('{"tokens": []}', encoding="utf-8")
    web = tmp_path / "published-web"
    (web / "data").mkdir(parents=True)
    (web / "index.html").write_text("<!doctype html><title>Test GIS</title>", encoding="utf-8")
    catalog = web / "data/cctv.geojson"
    catalog.write_text(json.dumps({"type": "FeatureCollection", "features": [
        {"type": "Feature", "properties": {"cctv_site_id": "stable-test-camera"}},
    ]}), encoding="utf-8")
    apps = []
    monkeypatch.setattr(cli, "serve", lambda app, *_: apps.append(app))
    monkeypatch.setattr(cli, "local_connection_factory", lambda **_: lambda: None)
    arguments = ["--token-file", str(token_file), "--idempotency-wait-ms", "1000"]
    if source == "argument":
        monkeypatch.setenv("FIRELANE_PHOTO_CAMERA_CATALOG", "invalid-ignored-default")
        arguments += ["--photo-camera-catalog", str(catalog)]
    elif source == "environment":
        monkeypatch.setenv("FIRELANE_PHOTO_CAMERA_CATALOG", str(catalog))
    else:
        arguments += ["--web-root", str(web)]
    assert cli.main(arguments) == 0
    assert apps[0].state.photo_camera_ids == frozenset({"stable-test-camera"})
    # 팀 추가 지점 파일이 없는 웹 루트·대장 직접 지정은 빈 목록이다(개발 저장소 파일로 대체하지 않는다).
    assert apps[0].state.real_camera_ids == frozenset()
    if source == "web-root":
        assert apps[0].state.photo_source_catalog == web.resolve() / "demo-photo-sites.json"


@pytest.mark.parametrize("content", [None, "{}", '{"features":[null]}',
                                    '{"features":[{"properties":{"cctv_site_id":[]}}]}'])
def test_bad_camera_catalog_stops_cleanly_without_exposing_path(tmp_path, monkeypatch, capsys, content):
    token_file = tmp_path / "tokens.json"
    token_file.write_text('{"tokens": []}', encoding="utf-8")
    catalog = tmp_path / "PRIVATE_CAMERA_CATALOG.json"
    if content is not None:
        catalog.write_text(content, encoding="utf-8")
    monkeypatch.setattr(cli, "serve", lambda *_: pytest.fail("Invalid catalog must not start the API"))
    with pytest.raises(SystemExit) as caught:
        cli.main(["--token-file", str(token_file), "--idempotency-wait-ms", "1000",
                  "--photo-camera-catalog", str(catalog)])
    assert caught.value.code == 2
    message = capsys.readouterr().err
    assert "stage=photo_camera_catalog" in message
    assert "PRIVATE_CAMERA_CATALOG" not in message


def _camera_file(path, *ids):
    path.write_text(json.dumps({"type": "FeatureCollection", "features": [
        {"type": "Feature", "properties": {"cctv_site_id": item}} for item in ids
    ]}), encoding="utf-8")
    return path


@pytest.mark.parametrize("source", ["argument", "environment"])
def test_container_without_web_root_reads_the_selected_team_cctv_sites(tmp_path, monkeypatch, source):
    # EC2 API 컨테이너는 웹 루트 없이 대장과 팀 추가 지점을 이미지 경로로 받는다(DECISIONS §453).
    monkeypatch.setattr(cli, "__file__", str(tmp_path / "venv/lib/python3.12/site-packages/firelane_api/__main__.py"))
    token_file = tmp_path / "tokens.json"
    token_file.write_text('{"tokens": []}', encoding="utf-8")
    catalog = _camera_file(tmp_path / "cctv.geojson", "public-camera")
    sites = _camera_file(tmp_path / "real-cctv-sites.geojson", "team-camera")
    apps = []
    monkeypatch.setattr(cli, "serve", lambda app, *_: apps.append(app))
    monkeypatch.setattr(cli, "local_connection_factory", lambda **_: lambda: None)
    arguments = ["--token-file", str(token_file), "--idempotency-wait-ms", "1000",
                 "--photo-camera-catalog", str(catalog)]
    if source == "argument":
        monkeypatch.setenv("FIRELANE_REAL_CAMERA_SITES", "invalid-ignored-default")
        arguments += ["--real-camera-sites", str(sites)]
    else:
        monkeypatch.setenv("FIRELANE_REAL_CAMERA_SITES", str(sites))
    assert cli.main(arguments) == 0
    assert apps[0].state.photo_camera_ids == frozenset({"public-camera"})
    assert apps[0].state.real_camera_ids == frozenset({"team-camera"})


@pytest.mark.parametrize("problem", ["missing", "duplicate", "invalid"])
def test_bad_team_cctv_sites_stop_cleanly_without_exposing_path(tmp_path, monkeypatch, capsys, problem):
    # 직접 지정한 파일이 없거나 대장과 겹치면 빈 목록으로 조용히 시작하지 않는다.
    token_file = tmp_path / "tokens.json"
    token_file.write_text('{"tokens": []}', encoding="utf-8")
    catalog = _camera_file(tmp_path / "cctv.geojson", "public-camera")
    sites = tmp_path / "PRIVATE_TEAM_SITES.geojson"
    if problem == "duplicate":
        _camera_file(sites, "public-camera")
    elif problem == "invalid":
        sites.write_text('{"features":[{"properties":{}}]}', encoding="utf-8")
    monkeypatch.setattr(cli, "serve", lambda *_: pytest.fail("Invalid team CCTV sites must not start the API"))
    with pytest.raises(SystemExit) as caught:
        cli.main(["--token-file", str(token_file), "--idempotency-wait-ms", "1000",
                  "--photo-camera-catalog", str(catalog), "--real-camera-sites", str(sites)])
    assert caught.value.code == 2
    message = capsys.readouterr().err
    assert "stage=photo_camera_catalog" in message
    assert "PRIVATE_TEAM_SITES" not in message


def test_team_cctv_sites_are_checked_against_the_default_catalog(tmp_path, monkeypatch, capsys):
    # 대장 인자를 생략하면 요청 검사가 개발 저장소 대장을 읽으므로 시작 때도 그 대장과 겹침을 본다(PR #501 리뷰).
    from firelane_api.features.photos import DEVELOPMENT_CAMERA_CATALOG

    token_file = tmp_path / "tokens.json"
    token_file.write_text('{"tokens": []}', encoding="utf-8")
    public_id = json.loads(DEVELOPMENT_CAMERA_CATALOG.read_text(encoding="utf-8"))["features"][0]["properties"]["cctv_site_id"]
    arguments = ["--token-file", str(token_file), "--idempotency-wait-ms", "1000", "--real-camera-sites"]
    apps = []
    monkeypatch.setattr(cli, "serve", lambda app, *_: apps.append(app))
    monkeypatch.setattr(cli, "local_connection_factory", lambda **_: lambda: None)
    distinct = _camera_file(tmp_path / "team.geojson", "team-camera")
    assert cli.main([*arguments, str(distinct)]) == 0
    assert apps[0].state.photo_camera_ids is None
    assert apps[0].state.real_camera_ids == frozenset({"team-camera"})

    duplicate = _camera_file(tmp_path / "PRIVATE_DUPLICATE.geojson", public_id)
    monkeypatch.setattr(cli, "serve", lambda *_: pytest.fail("A repeated public ID must not start the API"))
    with pytest.raises(SystemExit) as caught:
        cli.main([*arguments, str(duplicate)])
    assert caught.value.code == 2
    message = capsys.readouterr().err
    assert "stage=photo_camera_catalog" in message
    assert "PRIVATE_DUPLICATE" not in message
