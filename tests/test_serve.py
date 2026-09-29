"""Local web server CLI and existing static-file behavior; no model inference."""
from __future__ import annotations

import http.client
import threading
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest
import serve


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


def test_unrequested_scene_mode_is_not_added():
    with pytest.raises(SystemExit) as error:
        serve.build(["--scene3d"])
    assert error.value.code == 2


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
