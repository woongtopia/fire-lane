"""HTTP boundary for registered photo analysis; synthetic service, no model inference."""
from __future__ import annotations

import http.client
import json
import threading

import pytest
import serve


class FakeWidths:
    def __init__(self):
        self.starts = 0

    def snapshot(self):
        return {"schema": "firelane.road-widths.v2", "running": False, "roads": []}

    def evidence(self, photo_id):
        return {"schema": "firelane.photo-evidence.v1"} if photo_id == "registered" else None

    def start(self):
        self.starts += 1
        return {**self.snapshot(), "running": True}


@pytest.fixture
def width_server(tmp_path):
    with serve.make_server("127.0.0.1", 0, directory=tmp_path) as server:
        server.road_widths = FakeWidths()
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join(timeout=5)


def request(server, method="POST", body=b"{}", headers=None, path=None):
    authority = "127.0.0.1:" + str(server.server_port)
    request_headers = {"Origin": "http://" + authority, "Content-Type": "application/json"}
    request_headers.update(headers or {})
    request_headers = {k: v for k, v in request_headers.items() if v is not None}
    connection = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
    try:
        connection.request(method, path or serve.WIDTH_API_PATH + "/analyze",
                           body=body, headers=request_headers)
        response = connection.getresponse()
        return response.status, dict(response.getheaders()), json.loads(response.read())
    finally:
        connection.close()


def test_get_only_reads_and_post_starts_registered_analysis(width_server):
    status, headers, body = request(width_server, "GET", body=None, path=serve.WIDTH_API_PATH)
    assert status == 200
    assert body["schema"] == "firelane.road-widths.v2"
    assert width_server.road_widths.starts == 0
    assert headers["Cache-Control"].startswith("no-store")
    status, headers, body = request(width_server)
    assert status == 202 and body["running"] is True
    assert width_server.road_widths.starts == 1
    assert "Access-Control-Allow-Origin" not in headers


@pytest.mark.parametrize(("headers", "body", "expected"), [
    ({"Origin": None}, b"{}", 403),
    ({"Origin": "https://other.example"}, b"{}", 403),
    ({"Host": "other.example"}, b"{}", 403),
    ({"Sec-Fetch-Site": "cross-site"}, b"{}", 403),
    ({"Content-Type": "application/octet-stream"}, b"{}", 415),
    ({"Content-Length": "2048"}, b"", 413),
    ({"Content-Length": "0"}, b"", 413),
    ({"Transfer-Encoding": "chunked"}, b"0\r\n\r\n", 400),
    ({}, b'{"path":"C:/private/photo.jpg"}', 400),
    ({}, b'{"photo_url":"https://other.example/photo.jpg"}', 400),
    ({}, b"[]", 400),
    ({}, b"null", 400),
    ({}, b"{broken", 400),
])
def test_only_same_origin_empty_registered_request_is_allowed(width_server, headers, body, expected):
    status, _, payload = request(width_server, headers=headers, body=body)
    assert status == expected and "error" in payload
    assert width_server.road_widths.starts == 0


def test_unregistered_routes_are_not_executed(width_server):
    status, _, _ = request(width_server, path=serve.WIDTH_API_PATH + "/other")
    assert status == 404
    assert width_server.road_widths.starts == 0


def test_evidence_is_local_read_only_and_registered(width_server):
    path = serve.WIDTH_API_PATH + "/evidence/registered"
    code, headers, body = request(width_server, "GET", body=None, path=path)
    assert code == 200 and body["schema"] == "firelane.photo-evidence.v1"
    assert headers["Cache-Control"].startswith("no-store")
    assert width_server.road_widths.starts == 0
    code, _, _ = request(width_server, "GET", body=None, path=path + "-unknown")
    assert code == 404
    code, _, _ = request(width_server, "GET", body=None, path=path,
                         headers={"Origin": "https://other.example"})
    assert code == 403
