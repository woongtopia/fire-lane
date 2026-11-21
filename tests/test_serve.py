"""tools/serve.py --scene3d 가 3D 골격과 앱이 읽는 계약 초안만 내주는가.

★ 3D 앱은 계약 정본(src/contracts)을 읽어야 해서 저장소 루트를 기준으로
  연다. 허용 목록이 무너지면 .env·원천 자료·도구가 그대로 열린다.
"""
from __future__ import annotations

import http.client
import http.server
import re
import socket
import threading
import urllib.error
import urllib.request
from contextlib import contextmanager
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest
import serve


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


@contextmanager
def _running(handler_cls, directory):
    server_cls = serve.Scene3DHTTPServer if issubclass(handler_cls, serve.Scene3DHandler) else ThreadingHTTPServer
    httpd = server_cls(("127.0.0.1", 0), partial(handler_cls, directory=str(directory)))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{httpd.server_address[1]}"
    finally:
        httpd.shutdown()
        httpd.server_close()


@pytest.fixture()
def base_url():
    with _running(serve.Scene3DHandler, serve.REPO) as url:
        yield url


def _open(url: str):
    """(상태, 헤더) 를 돌려준다. 리다이렉트는 따라가지 않는다."""
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(url, timeout=5) as r:
            return r.status, r.headers
    except urllib.error.HTTPError as e:
        return e.code, e.headers


def _status(url: str) -> int:
    return _open(url)[0]


@pytest.fixture(autouse=True)
def no_existing_dev_server(monkeypatch):
    """main 검사가 이 PC에서 실행 중인 다른 서버(8000 등)에 영향받지 않게 한다.
    같은 포트 감지 자체는 tests/test_serve_port_guard.py가 확인한다."""
    monkeypatch.setattr(serve, "find_existing_server", lambda port, mode: None)


@pytest.fixture()
def tmp_repo(tmp_path, monkeypatch):
    """서버가 보는 저장소를 임시 트리로 바꾼다. 실제 저장소에는 파일을 만들지 않는다."""
    repo = tmp_path / "repo"
    (repo / "scene3d").mkdir(parents=True)
    (repo / "scene3d" / "index.html").write_text("<p>scene3d</p>", encoding="utf-8")
    contracts = repo / "src" / "contracts"
    contracts.mkdir(parents=True)
    for name in ("scene_package_draft.json", "placement_policy_draft.json"):
        (contracts / name).write_text("{}", encoding="utf-8")
    monkeypatch.setattr(serve, "SCENE3D", (repo / "scene3d").resolve())
    monkeypatch.setattr(serve, "CONTRACTS", contracts.resolve())
    monkeypatch.setattr(serve, "CONTRACT_FILES", tuple(
        (contracts / name).resolve() for name in ("scene_package_draft.json", "placement_policy_draft.json")))
    return repo


def test_scene3d_and_contract_draft_are_served(base_url):
    assert _status(f"{base_url}/scene3d/") == 200
    assert _status(f"{base_url}/scene3d/app/main.js") == 200
    assert _status(f"{base_url}/scene3d/fixtures/synthetic-straight-road.scene.json") == 200
    assert _status(f"{base_url}/src/contracts/scene_package_draft.json") == 200
    assert _status(f"{base_url}/src/contracts/placement_policy_draft.json") == 200
    assert _status(f"{base_url}/") == 302


@pytest.mark.parametrize("path", [
    "/README.md",
    "/.env.example",
    "/sources.yaml",
    "/src/contracts/__init__.py",
    "/src/contracts/",
    "/src/firelane/paths.py",
    "/web/index.html",
    "/tools/serve.py",
    "/scene3d/../README.md",
    "/scene3d/%2e%2e/README.md",
    "/src/contracts/../../README.md",
    # 테스트 이름이 환경변수에 들어가므로 긴 경로에는 짧은 이름을 붙인다.
    pytest.param("/scene3d/" + "b" * 40000, id="path-too-long"),
])
def test_paths_outside_the_allow_list_are_not_served(base_url, path):
    assert _status(f"{base_url}{path}") == 404


def test_other_contract_files_are_not_served_even_if_added(tmp_repo):
    """계약 폴더에 다른 JSON 이 생겨도 자동으로 열리지 않는다(최소 권한)."""
    contracts = tmp_repo / "src" / "contracts"
    (contracts / "route_draft.json").write_text('{"secret": 1}', encoding="utf-8")
    (contracts / "SCENE_PACKAGE_DRAFT.JSON.bak").write_text("{}", encoding="utf-8")
    with _running(serve.Scene3DHandler, tmp_repo) as url:
        assert _status(f"{url}/src/contracts/scene_package_draft.json") == 200
        assert _status(f"{url}/src/contracts/placement_policy_draft.json") == 200
        assert _status(f"{url}/src/contracts/route_draft.json") == 404
        assert _status(f"{url}/src/contracts/SCENE_PACKAGE_DRAFT.JSON.bak") == 404
        assert _status(f"{url}/src/contracts/") == 404


def test_backslash_segment_does_not_leak_outside_files(base_url):
    """`%5c` 가 든 구간이 README 를 열면 안 된다. 어떤 응답이든 README 내용이 나오면 안 된다.

    ★ 응답 상태는 운영체제마다 다르다. Windows 는 `\\` 를 경로 구분자로 봐 그 구간을
      버리고 scene3d/ 의 index 를 내준다(200). Linux 는 보통 글자로 봐 없는 파일이다(404).
    """
    readme = (serve.REPO / "README.md").read_text(encoding="utf-8").splitlines()[0]
    try:
        with urllib.request.urlopen(f"{base_url}/scene3d/%2e%2e%5cREADME.md", timeout=5) as r:
            status, body = r.status, r.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        status, body = e.code, e.read().decode("utf-8", errors="replace")
    assert status in (200, 404), status
    assert readme not in body
    if status == 200:
        assert "FireLane 3D" in body, "200 이면 scene3d/ 의 index 여야 한다"


def test_directory_requests_do_not_need_python_312_index_pages(tmp_repo, monkeypatch):
    """CI·Docker 기준인 Python 3.11 의 표준 처리기에는 `index_pages` 가 없다(3.12 에서 생김).

    3.12 개발 PC 에서도 3.11 에서 깨지는 것을 잡도록 그 속성을 지우고 디렉터리를 요청한다.
    """
    monkeypatch.delattr(http.server.SimpleHTTPRequestHandler, "index_pages", raising=False)
    with _running(serve.Scene3DHandler, tmp_repo) as url:
        assert _status(f"{url}/scene3d/") == 200
        assert _status(f"{url}/src/contracts/") == 404


def test_index_file_link_leaving_the_allow_list_is_not_served(tmp_repo, tmp_path):
    """디렉터리 요청 때 표준 처리기가 고르는 index.html 도 링크를 푼 경로로 본다."""
    sub = tmp_repo / "scene3d" / "sub"
    sub.mkdir()
    secret = tmp_path / "secret.txt"
    secret.write_text("outside", encoding="utf-8")
    try:
        (sub / "index.html").symlink_to(secret)
    except OSError as e:
        pytest.skip(f"이 기계에서 심볼릭 링크를 만들 수 없다: {e}")
    with _running(serve.Scene3DHandler, tmp_repo) as url:
        assert _status(f"{url}/scene3d/sub/") == 404
        assert _status(f"{url}/scene3d/sub/index.html") == 404


def _raw_get(base_url: str, path: str, host: str | None):
    """Host 헤더를 직접 정해 보낸다. None 이면 Host 없이 보낸다."""
    port = int(base_url.rsplit(":", 1)[1])
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.putrequest("GET", path, skip_host=True)
        if host is not None:
            conn.putheader("Host", host)
        conn.endheaders()
        r = conn.getresponse()
        r.read()
        return r.status, r.headers
    finally:
        conn.close()


@pytest.mark.parametrize("host", [
    "attacker.example",
    "attacker.example:{port}",
    "127.0.0.1:1",
    "localhost.attacker.example:{port}",
    None,
])
def test_foreign_host_header_is_rejected(base_url, host):
    """DNS 리바인딩으로 들어온 요청(다른 이름·다른 포트·Host 없음)은 421 이다."""
    port = base_url.rsplit(":", 1)[1]
    status, headers = _raw_get(base_url, "/scene3d/app/main.js", None if host is None else host.format(port=port))
    assert status == 421
    assert headers.get("X-Content-Type-Options") == "nosniff"


def test_local_host_names_are_accepted(base_url):
    port = base_url.rsplit(":", 1)[1]
    for host in (f"127.0.0.1:{port}", f"localhost:{port}", f"LOCALHOST:{port}"):
        assert _raw_get(base_url, "/scene3d/app/main.js", host)[0] == 200, host


def test_directory_listing_is_disabled(base_url):
    assert _status(f"{base_url}/scene3d/fixtures/") == 404
    assert _status(f"{base_url}/scene3d/app/") == 404
    assert _status(f"{base_url}/scene3d/") == 200  # index.html 은 그대로 준다


@pytest.mark.parametrize("path, status", [
    ("/scene3d/app/main.js", 200),
    ("/README.md", 404),
    ("/scene3d/fixtures/", 404),
    ("/", 302),
])
def test_security_headers_on_every_scene3d_response(base_url, path, status):
    got, headers = _open(f"{base_url}{path}")
    assert got == status
    for keyword, value in serve.SCENE3D_HEADERS:
        assert headers.get(keyword) == value, keyword


@pytest.mark.parametrize("path, mime", [
    ("/scene3d/app/main.js", "text/javascript"),
    ("/scene3d/index.html", "text/html"),
    ("/scene3d/style.css", "text/css"),
    ("/scene3d/fixtures/synthetic-straight-road.scene.json", "application/json"),
    ("/src/contracts/scene_package_draft.json", "application/json"),
])
def test_content_types_are_fixed_for_nosniff(base_url, path, mime):
    """nosniff 아래에서 MIME 이 틀리면 모듈이 막힌다. 운영체제 매핑에 기대지 않는다."""
    _, headers = _open(f"{base_url}{path}")
    assert headers.get_content_type() == mime


def test_web_mode_is_unchanged():
    """기존 web/ 모드에는 scene3d 전용 헤더·MIME 을 붙이지 않는다."""
    with _running(serve.NoCacheHandler, serve.ROOT) as url:
        status, headers = _open(f"{url}/index.html")
    assert status == 200
    assert headers.get("X-Frame-Options") is None
    assert serve.NoCacheHandler.extensions_map is not serve.Scene3DHandler.extensions_map


def test_app_reads_the_same_contract_file_the_server_allows():
    """앱의 계약 경로와 서버의 허용 파일이 같은 파일을 가리킨다(한쪽만 바꾸면 실패)."""
    main_js = (serve.SCENE3D / "app" / "main.js").read_text(encoding="utf-8")
    found = re.findall(r'new URL\("\.\./(src/contracts/[^"]+)"', main_js)
    assert sorted(found) == sorted(f.relative_to(serve.REPO).as_posix() for f in serve.CONTRACT_FILES)


def test_scene3d_and_web_modes_default_to_this_pc_only():
    """dev의 로컬 AI 연결이 web 기본을 loopback으로 바꿨고 3D도 계속 로컬 전용이다."""
    address, handler, banner = serve.build(["--scene3d", "8123"])
    assert address == ("127.0.0.1", 8123)
    assert handler.func is serve.Scene3DHandler
    assert handler.keywords["directory"] == str(serve.REPO)
    banner.encode("cp949")  # Windows 기본 콘솔에서도 안내문을 찍을 수 있다
    address, handler, _ = serve.build(["8124"])
    assert address == ("127.0.0.1", 8124)
    assert handler.func is serve.NoCacheHandler
    assert handler.keywords["directory"] == str(serve.ROOT)


def test_web_cli_keeps_explicit_host_and_scene3d_cli_accepts_loopback():
    address, handler, banner = serve.build(["--host", "0.0.0.0", "8124"])
    assert address == ("0.0.0.0", 8124)
    assert handler.func is serve.NoCacheHandler
    assert "http://localhost:8124" in banner
    address, handler, _ = serve.build(["8125", "--scene3d", "--host", "127.0.0.1"])
    assert address == ("127.0.0.1", 8125)
    assert handler.func is serve.Scene3DHandler


@pytest.mark.parametrize("args", [
    ["--scene3d", "--host", "0.0.0.0"],
    ["--scene3d", "--host", "192.0.2.1"],
    ["--scene3d", "--model-dir", "unused-model"],
])
def test_scene3d_cli_rejects_nonlocal_binding_and_ai_configuration(args):
    with pytest.raises(SystemExit) as error:
        serve.build(args)
    assert error.value.code == 2


def _raw_request(base_url: str, requestline: str, *, host: str | None = None) -> bytes:
    """잘못된 요청 줄도 실제 HTTP 처리기에 보내고 응답 끝까지 읽는다."""
    port = int(base_url.rsplit(":", 1)[1])
    headers = (f"{requestline}\r\nHost: {host or f'127.0.0.1:{port}'}\r\n"
               "Authorization: Bearer AUTH_SECRET\r\nConnection: close\r\n\r\n")
    with socket.create_connection(("127.0.0.1", port), timeout=5) as conn:
        conn.sendall(headers.encode("ascii"))
        chunks = []
        while chunk := conn.recv(65536):
            chunks.append(chunk)
    return b"".join(chunks)


@pytest.mark.parametrize("method,path,status", [
    ("GET", serve.API_PATH + "/status", 404),
    ("HEAD", serve.API_PATH + "/status", 404),
    ("POST", serve.API_PATH, 501),
    ("GET", serve.WIDTH_API_PATH, 404),
    ("HEAD", serve.WIDTH_API_PATH, 404),
    ("POST", serve.WIDTH_API_PATH + "/analyze", 501),
    ("GET", serve.PHOTO_MODE_PATH, 404),
    ("HEAD", serve.PHOTO_MODE_PATH, 404),
])
def test_scene3d_does_not_inherit_or_expose_the_web_ai_endpoint(base_url, monkeypatch, method, path, status):
    def unexpected(_handler):
        pytest.fail("scene3d must not invoke the web analysis handler")

    monkeypatch.setattr(serve.NoCacheHandler, "do_GET", unexpected)
    monkeypatch.setattr(serve.NoCacheHandler, "do_POST", unexpected)
    response = _raw_request(base_url, f"{method} {path} HTTP/1.1")
    assert response.startswith(f"HTTP/1.0 {status} ".encode("ascii"))
    assert b"application/json" not in response
    assert b"X-Content-Type-Options: nosniff" in response


_PRIVATE_REQUEST = "/PATH_SECRET?X-Amz-Signature=QUERY_SECRET&X-Amz-Credential=CREDENTIAL_SECRET"
_ACCESS_CASES = [
    pytest.param(f"GET {_PRIVATE_REQUEST} HTTP/1.1", None, 404, "GET", "NOT_FOUND", id="missing"),
    pytest.param(f"GET {_PRIVATE_REQUEST} HTTP/1.1", "HOST_SECRET.invalid", 421,
                 "GET", "MISDIRECTED_REQUEST", id="foreign-host"),
    pytest.param(f"GET {_PRIVATE_REQUEST} EXTRA_SECRET HTTP/1.1", None, 400,
                 "UNKNOWN", "BAD_REQUEST", id="bad-requestline"),
    pytest.param(f"METHOD_SECRET {_PRIVATE_REQUEST} HTTP/1.1", None, 501,
                 "UNKNOWN", "NOT_IMPLEMENTED", id="unknown-method"),
    pytest.param(f"POST {_PRIVATE_REQUEST} HTTP/1.1", None, 501,
                 "POST", "NOT_IMPLEMENTED", id="known-unsupported-method"),
    pytest.param("GET http://[TARGET_SECRET]/?sig=QUERY_SECRET HTTP/1.1", None, 400,
                 "GET", "BAD_REQUEST", id="malformed-absolute-get"),
    pytest.param("HEAD http://[TARGET_SECRET]/?sig=QUERY_SECRET HTTP/1.1", None, 400,
                 "HEAD", "BAD_REQUEST", id="malformed-absolute-head"),
]


@pytest.mark.parametrize("requestline,host,status,method,reason", _ACCESS_CASES)
def test_scene3d_access_log_redacts_request_values(base_url, capsys, requestline, host, status, method, reason):
    """파싱 실패·거부·미지원도 코드만 한 번 기록하고 URL·Host·원문은 버린다."""
    response = _raw_request(base_url, requestline, host=host)
    assert response.startswith(f"HTTP/1.0 {status} ".encode("ascii"))
    captured = capsys.readouterr()
    assert captured.out == ""
    assert captured.err == f"event=scene3d_http_response method={method} status={status} reason={reason}\n"
    assert re.fullmatch(r"[\x20-\x7e]+\n", captured.err)
    captured.err.encode("cp949")
    assert not any(value in captured.err for value in (
        "SECRET", "X-Amz", "Authorization", "Bearer", "HTTP/1.1", "127.0.0.1", "/PATH",
    ))


def test_scene3d_server_error_log_uses_status_not_error_message(capsys):
    class FailingHandler(serve.Scene3DHandler):
        def do_GET(self):
            self.send_error(500, "MESSAGE_SECRET", "https://EXPLANATION_SECRET.invalid/?token=TOKEN_SECRET")

    with _running(FailingHandler, serve.REPO) as url:
        response = _raw_request(url, f"GET {_PRIVATE_REQUEST} HTTP/1.1")
    assert response.startswith(b"HTTP/1.0 500 ")
    assert capsys.readouterr().err == (
        "event=scene3d_http_response method=GET status=500 reason=INTERNAL_SERVER_ERROR\n"
    )


@pytest.mark.parametrize("requestline,host,status,method,reason", _ACCESS_CASES)
def test_scene3d_failed_log_sink_does_not_interrupt_error_response(
    base_url, monkeypatch, requestline, host, status, method, reason,
):
    class BrokenSink:
        def write(self, text):
            raise OSError("LOG_SINK_SECRET")

    with monkeypatch.context() as patch:
        patch.setattr(serve.sys, "stderr", BrokenSink())
        response = _raw_request(base_url, requestline, host=host)
    assert response.startswith(f"HTTP/1.0 {status} ".encode("ascii"))


def test_scene3d_free_form_diagnostics_are_fixed_and_sink_failure_is_isolated(capsys, monkeypatch):
    handler = object.__new__(serve.Scene3DHandler)
    handler.command = "METHOD_SECRET"
    handler.log_message("RAW_MESSAGE_SECRET %s", "한글 https://URL_SECRET.invalid")
    handler.log_error("Request timed out: %r", TimeoutError("TIMEOUT_SECRET"))
    handler.log_error("RAW_ERROR_SECRET %s", "ERROR_SECRET")
    assert capsys.readouterr().err.splitlines() == [
        "event=scene3d_http_diagnostic method=UNKNOWN status=UNKNOWN reason=SERVER_MESSAGE",
        "event=scene3d_http_diagnostic method=UNKNOWN status=UNKNOWN reason=REQUEST_TIMEOUT",
        "event=scene3d_http_diagnostic method=UNKNOWN status=UNKNOWN reason=SERVER_ERROR",
    ]

    class BrokenSink:
        def write(self, text):
            raise UnicodeEncodeError("cp949", "\U0001f600", 0, 1, "not encodable")

    with monkeypatch.context() as patch:
        patch.setattr(serve.sys, "stderr", BrokenSink())
        handler.log_message("RAW_MESSAGE_SECRET")
        handler.log_error("RAW_ERROR_SECRET")
        handler.log_request(500)


def test_scene3d_success_is_quiet_and_web_access_logging_is_unchanged(base_url, capsys):
    assert _status(f"{base_url}/scene3d/") == 200
    assert capsys.readouterr().err == ""
    with _running(serve.NoCacheHandler, serve.ROOT) as url:
        assert _status(f"{url}/missing?WEB_MODE_SENTINEL") == 404
    assert "/missing?WEB_MODE_SENTINEL" in capsys.readouterr().err


@pytest.mark.parametrize("method", ["GET", "HEAD"])
def test_scene3d_malformed_absolute_target_is_a_safe_bad_request(base_url, capsys, method):
    response = _raw_request(base_url, f"{method} http://[TARGET_SECRET]/?sig=QUERY_SECRET HTTP/1.1")
    assert response.startswith(b"HTTP/1.0 400 ")
    assert b"TARGET_SECRET" not in response
    assert b"QUERY_SECRET" not in response
    captured = capsys.readouterr()
    assert captured.err == (
        f"event=scene3d_http_response method={method} status=400 reason=BAD_REQUEST\n"
    )
    assert "Traceback" not in captured.err


@pytest.mark.parametrize("response_started", [False, True])
def test_scene3d_actual_handler_exception_is_sanitized_without_a_second_response(capsys, response_started):
    class RaisingHandler(serve.Scene3DHandler):
        def do_GET(self):
            if response_started:
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"partial body")
                self.wfile.flush()
            raise RuntimeError("HANDLER_SECRET https://URL_SECRET.invalid/?sig=SIGNATURE_SECRET")

    with _running(RaisingHandler, serve.REPO) as url:
        response = _raw_request(url, f"GET {_PRIVATE_REQUEST} HTTP/1.1")
    if response_started:
        assert response.startswith(b"HTTP/1.0 200 ")
        assert response.endswith(b"partial body")
        assert response.count(b"HTTP/1.0 ") == 1
    else:
        assert response == b"", "처리기 밖 경계는 전송 단계를 모르므로 임의 500 응답을 만들지 않는다"
    assert capsys.readouterr().err == (
        "event=scene3d_http_diagnostic method=UNKNOWN status=UNKNOWN reason=REQUEST_HANDLER_FAILED\n"
    )


@pytest.mark.parametrize("cleanup", ["shutdown", "close-once", "close-always"])
@pytest.mark.parametrize("broken_sink", [False, True])
def test_scene3d_worker_boundary_and_socket_cleanup_errors_do_not_escape(capsys, monkeypatch, cleanup, broken_sink):
    class FakeRequest:
        close_calls = 0

        def shutdown(self, how):
            if cleanup == "shutdown":
                raise RuntimeError("SHUTDOWN_SECRET https://URL_SECRET.invalid")

        def close(self):
            self.close_calls += 1
            if cleanup == "close-always" or (cleanup == "close-once" and self.close_calls == 1):
                raise OSError("CLOSE_SECRET")

    class BrokenSink:
        def write(self, text):
            raise UnicodeEncodeError("cp949", "\U0001f600", 0, 1, "SINK_SECRET")

    def fail_handler(request, client_address):
        raise ValueError("HANDLER_SECRET https://URL_SECRET.invalid")

    server = object.__new__(serve.Scene3DHTTPServer)
    server.finish_request = fail_handler
    request = FakeRequest()
    with monkeypatch.context() as patch:
        if broken_sink:
            patch.setattr(serve.sys, "stderr", BrokenSink())
        # 표준 worker의 except(handle_error)와 finally(shutdown_request)를 실제로 거친다.
        server.process_request_thread(request, ("ADDRESS_SECRET", 12345))
    assert request.close_calls == (1 if cleanup == "shutdown" else 2)
    errors = capsys.readouterr().err
    if broken_sink:
        assert errors == ""
    else:
        reasons = ["REQUEST_HANDLER_FAILED", "REQUEST_CLEANUP_FAILED"]
        if cleanup == "close-always":
            reasons.append("REQUEST_CLOSE_FAILED")
        assert errors.splitlines() == [
            f"event=scene3d_http_diagnostic method=UNKNOWN status=UNKNOWN reason={reason}" for reason in reasons
        ]
        errors.encode("cp949")
        assert "SECRET" not in errors
        assert "Traceback" not in errors


def test_web_server_unhandled_exception_logging_is_unchanged(capsys):
    class RaisingWebHandler(serve.NoCacheHandler):
        def do_GET(self):
            raise RuntimeError("WEB_BOUNDARY_SENTINEL")

    with _running(RaisingWebHandler, serve.ROOT) as url:
        assert _raw_request(url, "GET / HTTP/1.1") == b""
    errors = capsys.readouterr().err
    assert "Traceback" in errors
    assert "WEB_BOUNDARY_SENTINEL" in errors


@pytest.mark.parametrize("args,expected,address,handler_cls,model_dir", [
    (["--scene3d", "8123"], "scene3d", ("127.0.0.1", 8123), serve.Scene3DHandler, None),
    (["8124"], "web", ("127.0.0.1", 8124), serve.NoCacheHandler, None),
    (["8124", "--host", "0.0.0.0", "--model-dir", "synthetic-model"],
     "web", ("0.0.0.0", 8124), serve.NoCacheHandler, Path("synthetic-model")),
])
def test_main_uses_separate_scene3d_boundary_and_web_ai_service(
    monkeypatch, capsys, args, expected, address, handler_cls, model_dir,
):
    seen = []
    services = []
    width_services = []
    prepared = []

    def fake_prepare(repo):
        assert expected == "scene3d", "Web startup must not prepare 3D expansions"
        prepared.append(repo)
        return ()

    class FakeServer:
        def __init__(self, kind, bound, handler):
            seen.append((kind, bound, handler.func))

        def __enter__(self):
            return self

        def serve_forever(self):
            raise KeyboardInterrupt

        def __exit__(self, *exc):
            seen.append("closed")

    def fake_service(selected_model):
        assert expected == "web", "3D startup must not create an AI service"
        services.append(selected_model)
        return object()

    def fake_width_service(directory, segmentation, worker):
        assert expected == "web", "3D startup must not create a width analysis service"
        assert directory == serve.ROOT and worker is serve.run_worker
        width_services.append(segmentation)
        return object()

    monkeypatch.setattr(serve, "LocalSegmentationService", fake_service)
    monkeypatch.setattr(serve, "RoadWidthService", fake_width_service)
    monkeypatch.setattr(serve, "prepare_scene3d", fake_prepare)
    monkeypatch.setattr(serve, "Scene3DHTTPServer", lambda *a: FakeServer("scene3d", *a))
    monkeypatch.setattr(serve, "LocalWebServer", lambda *a: FakeServer("web", *a))
    monkeypatch.setattr(serve.sys, "argv", ["serve.py", *args])
    serve.main()
    assert seen == [(expected, address, handler_cls), "closed"]
    assert services == ([] if expected == "scene3d" else [model_dir])
    assert len(width_services) == (0 if expected == "scene3d" else 1)
    assert prepared == ([serve.REPO] if expected == "scene3d" else [])
    assert "종료" in capsys.readouterr().out


@pytest.mark.parametrize(("arguments", "address"), [
    ([], ("127.0.0.1", 8000)),
    (["8080"], ("127.0.0.1", 8080)),
    (["8080", "--host", "0.0.0.0"], ("0.0.0.0", 8080)),
])
def test_existing_port_commands_select_web_root_without_starting_a_server(arguments, address):
    actual, handler, banner = serve.build(arguments)
    assert actual == address
    assert handler.func is serve.NoCacheHandler
    assert Path(handler.keywords["directory"]) == serve.ROOT
    assert "web/" in banner and str(address[1]) in banner


def test_model_directory_and_host_reach_server_without_becoming_shell_arguments(monkeypatch, tmp_path):
    calls = []

    class FakeServer:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            calls.append("closed")

        def serve_forever(self):
            raise KeyboardInterrupt

    def factory(host, port, *, model_dir):
        calls.append((host, port, model_dir))
        return FakeServer()

    folder = tmp_path / "model with spaces"
    monkeypatch.setattr(serve, "make_server", factory)
    monkeypatch.setattr(serve.sys, "argv", ["serve.py", "8081", "--host", "127.0.0.1",
                                           "--model-dir", str(folder)])
    serve.main()
    assert calls == [("127.0.0.1", 8081, folder), "closed"]


def test_missing_web_root_fails_before_binding(monkeypatch, tmp_path):
    monkeypatch.setattr(serve, "ROOT", tmp_path / "missing-web")
    with pytest.raises(SystemExit):
        serve.build([])


def test_original_nocache_handler_still_serves_get_head_and_fresh_files(tmp_path):
    page = tmp_path / "index.html"
    page.write_text("first version", encoding="utf-8")
    # Existing callers can still instantiate the handler without AI services.
    with ThreadingHTTPServer(("127.0.0.1", 0), partial(serve.NoCacheHandler, directory=str(tmp_path))) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            for method, expected in [("GET", b"first version"), ("HEAD", b""), ("GET", b"next version")]:
                if expected == b"next version":
                    page.write_text("next version", encoding="utf-8")
                connection = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
                try:
                    connection.request(method, "/", headers={"If-Modified-Since": "Tue, 01 Jan 2030 00:00:00 GMT"})
                    response = connection.getresponse()
                    headers = dict(response.getheaders())
                    assert response.status == 200
                    assert response.read() == expected
                    assert headers["Cache-Control"].startswith("no-store")
                    assert headers["Pragma"] == "no-cache"
                    assert "Last-Modified" not in headers
                finally:
                    connection.close()
        finally:
            server.shutdown()
            thread.join(timeout=5)
