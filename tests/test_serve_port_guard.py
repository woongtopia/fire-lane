"""tools/serve.py의 같은 포트 중복 실행 방지(#217 R11, #256).

R11: 예전 8000 서버가 남아 있는데 새 서버를 켜자 Windows에서 둘 다 바인딩됐고, 요청이
옛 서버로 가서 새 API가 404·501로 보였다. 원인은 http.server의 SO_REUSEADDR다.
"""
from __future__ import annotations

import errno
import http.server
import os
import socket
import threading
from contextlib import contextmanager
from functools import partial

import pytest
import serve


def _listener(option: str = "reuseaddr") -> socket.socket:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    if option == "reuseaddr":
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", 0))
    sock.listen(5)
    return sock


@contextmanager
def _http_server(handler, server_cls=http.server.ThreadingHTTPServer):
    server = server_cls(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield server.server_address[1]
    finally:
        server.shutdown()
        server.server_close()


@pytest.mark.skipif(os.name != "nt", reason="Windows의 SO_REUSEADDR 중복 바인딩 재현")
def test_windows_default_http_server_could_bind_twice():
    """수정 전 동작의 재현. 표준 http.server는 같은 주소에 두 번째 서버를 바인딩한다."""
    old = _listener("reuseaddr")
    try:
        duplicate = http.server.ThreadingHTTPServer(("127.0.0.1", old.getsockname()[1]),
                                                    http.server.BaseHTTPRequestHandler)
        duplicate.server_close()
    finally:
        old.close()


@pytest.mark.parametrize("server_cls", [serve.LocalWebServer, serve.Scene3DHTTPServer])
def test_dev_servers_refuse_a_port_held_by_an_old_server(server_cls):
    old = _listener("reuseaddr")
    try:
        with pytest.raises(OSError):
            server_cls(("127.0.0.1", old.getsockname()[1]), http.server.BaseHTTPRequestHandler)
    finally:
        old.close()


def test_exclusive_server_blocks_a_later_duplicate():
    server = serve.ExclusivePortServer(("127.0.0.1", 0), http.server.BaseHTTPRequestHandler)
    try:
        port = server.server_address[1]
        later = socket.socket()
        later.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        with pytest.raises(OSError):
            later.bind(("127.0.0.1", port))
        later.close()
    finally:
        server.server_close()


def test_find_existing_server_reports_none_for_free_port():
    probe = socket.socket()
    probe.bind(("127.0.0.1", 0))
    port = probe.getsockname()[1]
    probe.close()
    assert serve.find_existing_server(port) is None


def test_find_existing_server_recognises_same_code(tmp_path):
    (tmp_path / "index.html").write_text("ok", encoding="utf-8")
    with _http_server(partial(serve.NoCacheHandler, directory=str(tmp_path))) as port:
        assert serve.find_existing_server(port) == "same_code"


def test_find_existing_server_recognises_other_code_and_unmarked():
    class OtherCode(http.server.BaseHTTPRequestHandler):
        def do_HEAD(self):
            self.send_response(200)
            self.send_header(serve.DEV_SERVER_HEADER, "serve.py; code=000000000000")
            self.end_headers()

        def log_message(self, *args):
            pass

    class Unmarked(OtherCode):
        def do_HEAD(self):
            self.send_response(404)
            self.end_headers()

    with _http_server(OtherCode) as port:
        assert serve.find_existing_server(port) == "other_code"
    with _http_server(Unmarked) as port:
        assert serve.find_existing_server(port) == "unmarked"


def test_find_existing_server_tells_web_and_scene3d_apart():
    """같은 코드라도 GIS 웹 서버를 3D 서버로 쓰라고 안내하지 않는다(둘 다 기본 8000)."""
    scene3d = partial(serve.Scene3DHandler, directory=str(serve.REPO))
    with _http_server(scene3d, serve.Scene3DHTTPServer) as port:
        assert serve.find_existing_server(port, "scene3d") == "same_code"
        assert serve.find_existing_server(port, "web") == "other_mode"


def test_find_existing_server_reports_another_worktree():
    class OtherFolder(http.server.BaseHTTPRequestHandler):
        def do_HEAD(self):
            self.send_response(200)
            marker = serve.dev_server_marker("web").replace(serve.FOLDER_FINGERPRINT, "f" * 12)
            self.send_header(serve.DEV_SERVER_HEADER, marker)
            self.end_headers()

        def log_message(self, *args):
            pass

    with _http_server(OtherFolder) as port:
        assert serve.find_existing_server(port, "web") == "other_folder"


def test_main_scene3d_explains_mode_conflict_with_scene3d_command(monkeypatch, capsys):
    monkeypatch.setattr(serve, "find_existing_server", lambda port, mode: "other_mode")
    monkeypatch.setattr(serve.sys, "argv", ["serve.py", "--scene3d", "8125"])
    with pytest.raises(SystemExit) as caught:
        serve.main()
    assert caught.value.code == 1
    err = capsys.readouterr().err
    assert "다른 모드" in err and "tools/serve.py --scene3d <빈 포트>" in err


def test_find_existing_server_reports_non_http_listener():
    old = _listener("default")
    try:
        assert serve.find_existing_server(old.getsockname()[1]) == "unknown"
    finally:
        old.close()


def test_main_does_not_start_or_stop_when_port_is_taken(monkeypatch, capsys):
    old = _listener("reuseaddr")
    port = old.getsockname()[1]
    monkeypatch.setattr(serve, "make_server", lambda *a, **k: pytest.fail("겹쳐서 서버 생성"))
    monkeypatch.setattr(serve.sys, "argv", ["serve.py", str(port)])
    try:
        with pytest.raises(SystemExit) as caught:
            serve.main()
        assert caught.value.code == 1
        err = capsys.readouterr().err
        assert "종료하지 않았습니다" in err and "Get-NetTCPConnection" in err
        socket.create_connection(("127.0.0.1", port), timeout=1).close()  # 기존 서버는 그대로다
    finally:
        old.close()


def test_main_explains_bind_refusal(monkeypatch, capsys):
    monkeypatch.setattr(serve, "find_existing_server", lambda port, mode: None)

    def refused(*args, **kwargs):
        raise OSError(errno.EADDRINUSE, "address in use")

    monkeypatch.setattr(serve, "make_server", refused)
    monkeypatch.setattr(serve.sys, "argv", ["serve.py", "8125"])
    with pytest.raises(SystemExit) as caught:
        serve.main()
    assert caught.value.code == 1
    assert "바인딩을 거절" in capsys.readouterr().err


def test_main_does_not_blame_the_port_for_other_errors(monkeypatch, capsys):
    """분석 서비스 준비 중의 파일 오류 등을 포트 문제로 잘못 안내하지 않는다."""
    monkeypatch.setattr(serve, "find_existing_server", lambda port, mode: None)

    def missing(*args, **kwargs):
        raise FileNotFoundError(errno.ENOENT, "synthetic missing worker")

    monkeypatch.setattr(serve, "make_server", missing)
    monkeypatch.setattr(serve.sys, "argv", ["serve.py", "8125"])
    with pytest.raises(FileNotFoundError):
        serve.main()
    assert "바인딩을 거절" not in capsys.readouterr().err


def test_responses_carry_code_fingerprint(tmp_path):
    (tmp_path / "index.html").write_text("ok", encoding="utf-8")
    with _http_server(partial(serve.NoCacheHandler, directory=str(tmp_path))) as port:
        import http.client

        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        connection.request("GET", "/")
        response = connection.getresponse()
        assert response.getheader(serve.DEV_SERVER_HEADER) == serve.dev_server_marker("web")
        response.read()
        connection.close()
    assert len(serve.CODE_FINGERPRINT) == 12
    assert str(serve.REPO) not in serve.dev_server_marker("web")  # 폴더는 지문만 보낸다
