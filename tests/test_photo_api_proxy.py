"""Synthetic HTTP endpoints only: no real bearer token, photo, API process or database."""
from __future__ import annotations

import http.client
import json
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import photo_api_proxy
import pytest
import serve
from photo_api_proxy import MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, PhotoApiProxy, PhotoApiProxyError

TOKEN = "synthetic-local-photo-token"


@contextmanager
def running(server):
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


class SyntheticApi(BaseHTTPRequestHandler):
    def handle_api(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        self.server.requests.append((self.command, self.path, dict(self.headers), body))
        reply = self.server.reply
        time.sleep(reply.get("delay", 0))
        self.send_response(reply.get("status", 200))
        self.send_header("Content-Type", reply.get("type", "application/json"))
        data = reply.get("body", b'{"items":[]}')
        self.send_header("Content-Length", str(reply.get("length", len(data))))
        for name, value in reply.get("headers", {}).items():
            self.send_header(name, value)
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    do_GET = handle_api
    do_POST = handle_api
    do_PUT = handle_api

    def log_message(self, *_args):
        pass


@pytest.fixture
def backend():
    server = ThreadingHTTPServer(("127.0.0.1", 0), SyntheticApi)
    server.requests, server.reply = [], {}
    with running(server):
        yield server


@pytest.fixture
def bridge(tmp_path, backend):
    token_file = tmp_path / "synthetic.token"
    token_file.write_text(TOKEN + "\n", encoding="ascii")
    web = tmp_path / "web"
    web.mkdir()
    (web / "index.html").write_text("synthetic GIS", encoding="utf-8")
    proxy = PhotoApiProxy(token_file, backend.server_port, "real")
    with running(serve.make_server("127.0.0.1", 0, directory=web, photo_api=proxy)) as server:
        yield server


def request(server, method="GET", path="/api/v1/photos", *, body=None, headers=None):
    selected = {"Sec-Fetch-Site": "same-origin"}
    if method in {"POST", "PUT"}:
        selected.update({"Origin": f"http://127.0.0.1:{server.server_port}", "Content-Type": "application/json"})
        if body is None:
            body = b"{}"
    selected.update(headers or {})
    selected = {name: value for name, value in selected.items() if value is not None}
    connection = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
    try:
        connection.request(method, path, body=body, headers=selected)
        response = connection.getresponse()
        return response.status, dict(response.getheaders()), response.read()
    finally:
        connection.close()


@pytest.mark.parametrize(("method", "path"), [
    ("GET", "/api/v1/photos/photo-2/frame-comparison?reference_photo_id=photo-1&reference_version=1&current_version=2"),
    ("GET", "/api/v1/photos?camera_id=CCTV-synthetic&cursor=page%2B2"),
    ("POST", "/api/v1/photos"), ("GET", "/api/v1/photos/photo-1"),
    ("PUT", "/api/v1/photos/photo-1"), ("GET", "/api/v1/photos/photo-1/content?version=2"),
    ("POST", "/api/v1/analysis-jobs"), ("GET", "/api/v1/analysis-jobs/job-1"),
    ("GET", "/api/v1/analysis-results/analysis-1/segmentation"),
    ("GET", "/api/v1/analysis-results/analysis-1/measurement"),
    ("GET", "/api/v1/analysis-results/analysis-1/obstacles"),
    ("GET", "/api/v1/capture-requests?executor_tab_id=tab-demo-1&status=pending"),
    ("POST", "/api/v1/capture-requests"), ("GET", "/api/v1/capture-requests/capreq-1"),
    ("PUT", "/api/v1/capture-requests/capreq-1"),
    ("GET", "/api/v1/roads/status?vehicle_profile_id=vehicle-test"), ("GET", "/api/v1/catalog"),
    ("GET", "/api/v1/scenarios?limit=100"),
    ("GET", "/api/v1/scenarios/scenario-test/virtual-cameras"),
    ("POST", "/api/v1/roads/DM-synthetic/manual-judgments"),
    ("GET", "/api/v1/roads/DM-synthetic/manual-judgments?vehicle_profile_id=vehicle-test"),
    ("POST", "/api/v1/manual-judgments/judgment-1/revocation"),
])
def test_allowed_routes_use_only_server_credentials(bridge, backend, method, path):
    status, headers, body = request(bridge, method, path, headers={
        "Authorization": "Bearer browser-supplied-secret", "X-Dataset-Id": "simulation",
        "Cookie": "private=cookie", "X-Other": "do-not-forward", "Idempotency-Key": "synthetic-key",
    })
    assert status == 200 and json.loads(body) == {"items": []}
    actual_method, actual_path, forwarded, payload = backend.requests[-1]
    assert (actual_method, actual_path) == (method, path)
    assert forwarded["Authorization"] == "Bearer " + TOKEN
    assert forwarded["X-Dataset-Id"] == "real"
    assert forwarded["Idempotency-Key"] == "synthetic-key"
    assert not {"Cookie", "X-Other", "Origin", "Sec-Fetch-Site"}.intersection(forwarded)
    assert payload == (b"{}" if method in {"POST", "PUT"} else b"")
    assert TOKEN.encode() not in body
    assert headers["Cross-Origin-Resource-Policy"] == "same-origin"
    assert headers["X-Content-Type-Options"] == "nosniff"
    assert headers["Cache-Control"].startswith("no-store")
    assert "Access-Control-Allow-Origin" not in headers


def test_multipart_post_and_put_forward_photo_bytes_and_boundary(bridge, backend):
    body = b'--synthetic\r\nContent-Disposition: form-data; name="file"\r\n\r\npng-fixture\r\n--synthetic--\r\n'
    content_type = "multipart/form-data; boundary=synthetic"
    for method, path in [("POST", "/api/v1/photos"), ("PUT", "/api/v1/photos/photo-1")]:
        assert request(bridge, method, path, body=body, headers={"Content-Type": content_type})[0] == 200
        assert backend.requests[-1][2]["Content-Type"] == content_type
        assert backend.requests[-1][3] == body


@pytest.mark.parametrize(("method", "path", "payload", "status", "reply"), [
    ("POST", "/api/v1/capture-requests", {"context_id": "00000000-0000-4000-8000-000000000001",
     "executor_tab_id": "tab-demo-1", "scenario_id": "synthetic-scenario",
     "destination": {"lon": 126.93, "lat": 35.15}, "radius_m": 150,
     "camera_ids": ["CCTV-synthetic"], "vehicle_profile_id": "vehicle-test", "config_id": "config-test"},
     201, {"capture_request_id": "capreq-1", "version": 1, "status": "pending"}),
    ("PUT", "/api/v1/capture-requests/capreq-1", {"expected_version": 3, "status": "cancelled"},
     200, {"capture_request_id": "capreq-1", "version": 4, "status": "cancelled"}),
    ("POST", "/api/v1/capture-requests/capreq-1/display",
     {"outcome": "displayed", "gis_displayed_at": "2026-11-13T01:02:04.250Z", "elapsed_ms": 4250,
      "results_ms": 4250, "route_ms": None},
     200, {"capture_request_id": "capreq-1", "outcome": "displayed", "recorded": True}),
])
def test_capture_request_json_and_idempotency_are_forwarded_unchanged(bridge, backend, method, path, payload, status, reply):
    bridge.photo_api.dataset = "simulation"
    backend.reply = {"status": status, "body": json.dumps(reply).encode()}
    body = json.dumps(payload).encode()
    actual_status, _, result = request(bridge, method, path, body=body,
                                     headers={"Idempotency-Key": "synthetic-capture-key", "X-Dataset-Id": "real"})
    assert actual_status == status and json.loads(result) == reply
    forwarded = backend.requests[-1]
    assert forwarded[:2] == (method, path)
    assert forwarded[2]["X-Dataset-Id"] == "simulation"
    assert forwarded[2]["Authorization"] == "Bearer " + TOKEN
    assert forwarded[2]["Idempotency-Key"] == "synthetic-capture-key"
    assert forwarded[3] == body
    assert TOKEN.encode() not in result


@pytest.mark.parametrize(("method", "headers"), [
    ("POST", {"Origin": None}), ("PUT", {"Origin": "null"}),
    ("POST", {"Origin": "http://other.example"}), ("GET", {"Host": "other.example:8010"}),
    ("GET", {"Host": "127.0.0.1:1"}), ("GET", {"Sec-Fetch-Site": "cross-site"}),
    ("POST", {"Sec-Fetch-Site": "same-site"}), ("HEAD", {"Sec-Fetch-Site": "cross-site"}),
    ("DELETE", {"Sec-Fetch-Site": "cross-site"}),
])
def test_local_request_boundary_precedes_upstream(bridge, backend, method, headers):
    assert request(bridge, method, headers=headers)[0] == 403
    assert backend.requests == []


@pytest.mark.parametrize("path", [
    "/api/v1/photos/photo-1/analyze", "/api/v1/photos/photo-1/analysis",
    "/api/v1/photo-analysis-jobs/job-1", "/api/v1/photo-road-widths",
    "/api/v1/tokens", "/api/v1/photos/../tokens", "/api/v1/photos/%2e%2e/tokens",
    "/api/v1/%70hotos", "/api/v1/photos/%252e%252e", "/api/v1/photos//content",
    "/api/v1/photos/photo-1/", "/api/v1/photos/photo-1%2fcontent",
    "http://other.example/api/v1/photos", "/api/v1/photos#fragment",
    "/api/v1/capture-requests/capreq-1/extra", "/api/v1/capture-requests/%2e%2e", "/api/v1/capture-requests/",
    "/api/v1/analysis-results/analysis-1", "/api/v1/analysis-results/analysis-1/photo",
    "/api/v1/analysis-results/%2e%2e/measurement",
])
def test_noncanonical_or_unlisted_targets_are_never_forwarded(bridge, backend, path):
    # Keep the valid local Host even for an absolute-form target, so address
    # validation itself (rather than the independent Host guard) is exercised.
    headers = {"Host": f"127.0.0.1:{bridge.server_port}"}
    assert request(bridge, path=path, headers=headers)[0] in {400, 404}
    assert backend.requests == []


@pytest.mark.parametrize(("method", "path"), [
    ("DELETE", "/api/v1/photos/photo-1"), ("PATCH", "/api/v1/photos/photo-1"),
    ("OPTIONS", "/api/v1/photos"), ("HEAD", "/api/v1/photos"),
    ("PUT", "/api/v1/photos"), ("POST", "/api/v1/roads/status"),
    ("POST", "/api/v1/scenarios"), ("POST", "/api/v1/scenarios/scenario-test/virtual-cameras"),
    ("DELETE", "/api/v1/capture-requests"), ("PATCH", "/api/v1/capture-requests"),
    ("DELETE", "/api/v1/capture-requests/capreq-1"), ("PATCH", "/api/v1/capture-requests/capreq-1"),
    ("PUT", "/api/v1/capture-requests"), ("POST", "/api/v1/capture-requests/capreq-1"),
    ("GET", "/api/v1/capture-requests/capreq-1/display"), ("PUT", "/api/v1/capture-requests/capreq-1/display"),
    ("POST", "/api/v1/analysis-results/analysis-1/segmentation"),
    ("PUT", "/api/v1/analysis-results/analysis-1/measurement"),
    ("DELETE", "/api/v1/roads/DM-synthetic/manual-judgments"),
    ("GET", "/api/v1/manual-judgments/judgment-1/revocation"),
])
def test_method_allowlist_is_enforced(bridge, backend, method, path):
    assert request(bridge, method, path)[0] == 405
    assert backend.requests == []


@pytest.mark.parametrize(("headers", "expected"), [
    ({"Content-Length": str(MAX_REQUEST_BYTES + 1)}, 413),
    ({"Content-Length": "bad"}, 411), ({"Transfer-Encoding": "chunked"}, 400),
    ({"Content-Type": "text/plain"}, 415),
])
def test_invalid_request_body_is_rejected_before_upstream(bridge, backend, headers, expected):
    assert request(bridge, "PUT", "/api/v1/photos/photo-1", body=b"", headers=headers)[0] == expected
    assert backend.requests == []


@pytest.mark.parametrize("name", ["Host", "Origin", "Sec-Fetch-Site", "Content-Length", "Content-Type", "Idempotency-Key"])
def test_duplicate_boundary_headers_are_rejected(bridge, backend, name):
    authority = f"127.0.0.1:{bridge.server_port}"
    values = {"Host": authority, "Origin": "http://" + authority, "Sec-Fetch-Site": "same-origin",
              "Content-Length": "2", "Content-Type": "application/json", "Idempotency-Key": "synthetic"}
    connection = http.client.HTTPConnection("127.0.0.1", bridge.server_port, timeout=5)
    try:
        connection.putrequest("POST", "/api/v1/photos", skip_host=True)
        for key, value in values.items():
            connection.putheader(key, value)
        connection.putheader(name, values[name])
        connection.endheaders(b"{}")
        response = connection.getresponse()
        assert response.status in {400, 403, 411, 415}
        response.read()
    finally:
        connection.close()
    assert backend.requests == []


@pytest.mark.parametrize(("reply", "expected"), [
    ({"status": 401, "body": TOKEN.encode()}, 401),
    ({"status": 403, "body": TOKEN.encode()}, 403),
    ({"status": 409, "body": TOKEN.encode()}, 409),
    ({"status": 500, "body": TOKEN.encode()}, 500),
    ({"status": 307, "headers": {"Location": "http://outside.example/private"}}, 502),
    ({"type": "text/html", "body": TOKEN.encode()}, 502),
    ({"body": b"not-json"}, 502),
    ({"length": MAX_RESPONSE_BYTES + 1}, 502),
])
def test_upstream_failures_are_fixed_json_and_do_not_leak_or_redirect(bridge, backend, capsys, reply, expected):
    backend.reply = reply
    status, headers, body = request(bridge)
    assert status == expected
    assert set(json.loads(body)["error"]) == {"code", "message"}
    assert headers["Content-Type"].startswith("application/json")
    assert "Location" not in headers and TOKEN.encode() not in body
    assert len(backend.requests) == 1
    assert TOKEN not in capsys.readouterr().err


def test_capture_conflict_passes_only_the_active_round(bridge, backend):
    """끝나지 않은 회차의 번호·상태만 넘기고 서버 문구와 그 밖의 값은 넘기지 않는다."""
    bridge.photo_api.dataset = "simulation"
    backend.reply = {"status": 409, "body": json.dumps({"error": {
        "code": "version_conflict", "message": TOKEN, "request_id": TOKEN,
        "fields": {"capture_request_id": "capreq-1", "status": "running", "extra": TOKEN}}}).encode()}
    status, _, body = request(bridge, "POST", "/api/v1/capture-requests", body=b"{}",
                              headers={"Content-Type": "application/json", "Idempotency-Key": "capture-key-1"})
    error = json.loads(body)["error"]
    assert status == 409 and error["code"] == "conflict"
    assert error["fields"] == {"capture_request_id": "capreq-1", "status": "running"}
    assert TOKEN.encode() not in body


@pytest.mark.parametrize(("method", "path", "fields"), [
    ("POST", "/api/v1/capture-requests", {"capture_request_id": "bad id/../x", "status": "running"}),
    ("POST", "/api/v1/capture-requests", {"status": "running"}),
    ("POST", "/api/v1/capture-requests", {"capture_request_id": "x" * 5000}),
    ("PUT", "/api/v1/capture-requests/capreq-1", {"capture_request_id": "capreq-1", "status": "running"}),
    ("POST", "/api/v1/photos", {"capture_request_id": "capreq-1", "status": "running"}),
])
def test_other_conflicts_stay_fixed(bridge, backend, method, path, fields):
    backend.reply = {"status": 409, "body": json.dumps({"error": {"code": "version_conflict", "fields": fields}}).encode()}
    status, _, body = request(bridge, method, path, body=b"{}",
                              headers={"Content-Type": "application/json", "Idempotency-Key": "capture-key-1"})
    assert status == 409 and set(json.loads(body)["error"]) == {"code", "message"}


def test_image_response_is_bounded_and_upstream_cookies_are_not_returned(bridge, backend, monkeypatch):
    backend.reply = {"type": "image/png", "body": b"synthetic-png", "headers": {"Set-Cookie": "private=yes"}}
    status, headers, body = request(bridge, path="/api/v1/photos/photo-1/content")
    assert status == 200 and body == b"synthetic-png" and headers["Content-Type"] == "image/png"
    assert "Set-Cookie" not in headers
    monkeypatch.setattr(photo_api_proxy, "MAX_RESPONSE_BYTES", 4)
    assert request(bridge)[0] == 502


def test_upstream_timeout_is_bounded(bridge, backend):
    bridge.photo_api.timeout = .05
    backend.reply = {"delay": .2}
    status, _, body = request(bridge)
    assert status == 504 and json.loads(body)["error"]["code"] == "upstream_timeout"


@pytest.mark.parametrize("dataset", ["real", "simulation"])
def test_photo_mode_reports_shared_configuration_without_upstream_request(bridge, backend, dataset):
    bridge.photo_api.dataset = dataset
    status, headers, body = request(bridge, path=serve.PHOTO_MODE_PATH)
    assert status == 200 and json.loads(body) == {"mode": "shared", "dataset": dataset}
    assert headers["Cache-Control"].startswith("no-store")
    assert "Access-Control-Allow-Origin" not in headers
    assert not backend.requests


def test_unconfigured_api_fails_clearly_and_static_files_still_work(tmp_path):
    (tmp_path / "index.html").write_text("synthetic GIS", encoding="utf-8")
    with running(serve.make_server("127.0.0.1", 0, directory=tmp_path)) as server:
        status, _, body = request(server)
        assert status == 503 and json.loads(body)["error"]["code"] == "photo_api_not_configured"
        assert request(server, path="/")[2] == b"synthetic GIS"


def test_configuration_is_opt_in_loopback_web_only(tmp_path):
    token_file = tmp_path / "synthetic.token"
    token_file.write_text(TOKEN, encoding="ascii")
    parsed = serve._parse_args(["8010", "--photo-api-token-file", str(token_file), "--photo-api-port", "8001"])
    assert parsed.photo_api_token_file == token_file and parsed.photo_api_dataset == "real"
    for extra in [["--host", "0.0.0.0"], ["--scene3d"], ["--photo-api-port", "8010"]]:
        with pytest.raises(SystemExit):
            serve._parse_args(["8010", "--photo-api-token-file", str(token_file), *extra])
    with pytest.raises(PhotoApiProxyError):
        serve.make_server("0.0.0.0", 0, photo_api=PhotoApiProxy(token_file))
    with pytest.raises(PhotoApiProxyError):
        PhotoApiProxy(tmp_path / "missing-private-file")
    token_file.write_text("bad\ntoken", encoding="ascii")
    with pytest.raises(PhotoApiProxyError):
        PhotoApiProxy(token_file)
    assert "photo_api_proxy.py" in serve._CODE_FILES
    assert MAX_REQUEST_BYTES == 21 * 1024 * 1024 and MAX_RESPONSE_BYTES == 22 * 1024 * 1024
