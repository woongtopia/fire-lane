"""Loopback tests for the #347 capture-request list (GIS puts, 3D polls, memory only)."""
from __future__ import annotations

import http.client
import json
import threading
from contextlib import contextmanager
from functools import partial

import pytest
import serve
from serve import CAPTURE_REQUEST_API, CAPTURE_REQUEST_TTL_SECONDS, CaptureRequestQueue


class FakeClock:
    """Monotonic stand-in so expiry is tested without sleeping 30 seconds."""

    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


@contextmanager
def running(clock):
    server = serve.Scene3DHTTPServer(
        ("127.0.0.1", 0), partial(serve.Scene3DHandler, directory=str(serve.REPO)),
    )
    server.capture_requests = CaptureRequestQueue(clock=clock)
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        assert not thread.is_alive()


@pytest.fixture
def clock():
    return FakeClock()


@pytest.fixture
def server(clock):
    with running(clock) as live:
        yield live


def request(server, method, path=CAPTURE_REQUEST_API, payload=None, *, origin=True):
    host = f"127.0.0.1:{server.server_port}"
    headers = [("Host", host), ("Sec-Fetch-Site", "same-origin")]
    body = b""
    if payload is not None:
        body = json.dumps(payload).encode("utf-8")
        headers += [("Content-Type", "application/json"), ("Content-Length", str(len(body)))]
    if origin and method != "GET":
        headers.append(("Origin", f"http://{host}"))
    connection = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
    try:
        connection.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
        for key, value in headers:
            connection.putheader(key, value)
        connection.endheaders(body)
        response = connection.getresponse()
        raw = response.read()
        is_json = response.headers.get("Content-Type", "").startswith("application/json")
        return response.status, (json.loads(raw) if raw and is_json else None)
    finally:
        connection.close()


def gis_request(run="run-001", **changes):
    body = {"camera_id": "CCTV-3e3901698cac531b95efc23c717fac6a", "road_segment_id": "DM-193325-283628-1GLE",
            "requested_by": "gis-control-tab", "client_run_id": run}
    body.update(changes)
    return body


def test_put_request_returns_pending_record_and_requires_same_origin(server):
    status, record = request(server, "POST", payload=gis_request())
    assert status == 201
    assert record["status"] == "pending" and record["request_id"].startswith("capreq-")
    assert record["camera_id"] == "CCTV-3e3901698cac531b95efc23c717fac6a"
    assert record["road_segment_id"] == "DM-193325-283628-1GLE"
    assert record["requested_by"] == "gis-control-tab" and record["client_run_id"] == "run-001"
    assert record["requested_at"].endswith("Z") and record["expires_at"].endswith("Z")
    assert record["done_at"] is None and record["photo_path"] is None

    # The capture-save origin rule is reused: a POST without Origin is refused and not stored.
    status, body = request(server, "POST", payload=gis_request(run="run-foreign"), origin=False)
    assert status == 403 and "3D 화면" in body["error"]
    # Field set is fixed; extra or missing keys are rejected before storing.
    status, body = request(server, "POST", payload={**gis_request(run="run-extra"), "note": "x"})
    assert status == 400
    status, body = request(server, "POST", payload=gis_request(run="run-blank", camera_id=" "))
    assert status == 400 and "camera_id" in body["error"]
    assert [item["client_run_id"] for item in request(server, "GET")[1]["items"]] == ["run-001"]


def test_list_pending_is_what_the_3d_screen_polls(server):
    first = request(server, "POST", payload=gis_request("run-a"))[1]
    second = request(server, "POST", payload=gis_request("run-b", camera_id="CCTV-1198976540e158cf8d32e5a83a5ca80e"))[1]

    status, body = request(server, "GET", CAPTURE_REQUEST_API + "?status=pending")
    assert status == 200
    assert body["ttl_seconds"] == CAPTURE_REQUEST_TTL_SECONDS and body["server_time"].endswith("Z")
    assert [item["request_id"] for item in body["items"]] == [first["request_id"], second["request_id"]]
    assert {item["status"] for item in body["items"]} == {"pending"}

    status, body = request(server, "GET", CAPTURE_REQUEST_API + "?status=done")
    assert status == 200 and body["items"] == []
    status, body = request(server, "GET", CAPTURE_REQUEST_API + "?status=unknown")
    assert status == 400 and "status" in body["error"]
    status, body = request(server, "GET", CAPTURE_REQUEST_API + "?status=pending&camera=1")
    assert status == 400


def test_done_report_moves_the_request_out_of_pending(server):
    record = request(server, "POST", payload=gis_request())[1]
    path = f"{CAPTURE_REQUEST_API}/{record['request_id']}"

    status, done = request(server, "PATCH", path, {"status": "done", "photo_path": "GCTV56/GCTV56-1_0003.png"})
    assert status == 200
    assert done["status"] == "done" and done["photo_path"] == "GCTV56/GCTV56-1_0003.png"
    assert done["done_at"].endswith("Z") and done["request_id"] == record["request_id"]

    assert request(server, "GET", CAPTURE_REQUEST_API + "?status=pending")[1]["items"] == []
    assert [item["request_id"] for item in request(server, "GET", CAPTURE_REQUEST_API + "?status=done")[1]["items"]] == [record["request_id"]]

    # Same report again is harmless; a different photo for a finished request is a conflict.
    assert request(server, "PATCH", path, {"status": "done", "photo_path": "GCTV56/GCTV56-1_0003.png"})[0] == 200
    assert request(server, "PATCH", path, {"status": "done", "photo_path": "GCTV56/GCTV56-1_0004.png"})[0] == 409
    assert request(server, "PATCH", f"{CAPTURE_REQUEST_API}/capreq-missing", {"status": "done", "photo_path": "x.png"})[0] == 404
    assert request(server, "PATCH", path, {"status": "failed", "photo_path": "x.png"})[0] == 400
    assert request(server, "PATCH", path, {"status": "done", "photo_path": "x.png"}, origin=False)[0] == 403
    # PATCH is only defined for this list; other paths keep the standard 501.
    assert request(server, "PATCH", "/scene3d/", {"status": "done", "photo_path": "x.png"})[0] == 501


def test_pending_request_expires_after_ttl_and_cannot_be_completed_late(server, clock):
    record = request(server, "POST", payload=gis_request())[1]
    clock.advance(CAPTURE_REQUEST_TTL_SECONDS - 1)
    assert [item["status"] for item in request(server, "GET")[1]["items"]] == ["pending"]

    clock.advance(1)
    status, body = request(server, "GET", CAPTURE_REQUEST_API + "?status=pending")
    assert status == 200 and body["items"] == []
    expired = request(server, "GET", CAPTURE_REQUEST_API + "?status=expired")[1]["items"]
    assert [item["request_id"] for item in expired] == [record["request_id"]]
    assert expired[0]["status"] == "expired" and expired[0]["photo_path"] is None

    status, body = request(server, "PATCH", f"{CAPTURE_REQUEST_API}/{record['request_id']}",
                           {"status": "done", "photo_path": "GCTV56/GCTV56-1_0005.png"})
    assert status == 409 and "만료" in body["error"]
    # A finished request does not expire later.
    fresh = request(server, "POST", payload=gis_request("run-fresh"))[1]
    request(server, "PATCH", f"{CAPTURE_REQUEST_API}/{fresh['request_id']}", {"status": "done", "photo_path": "a.png"})
    clock.advance(CAPTURE_REQUEST_TTL_SECONDS * 2)
    assert [item["status"] for item in request(server, "GET", CAPTURE_REQUEST_API + "?status=done")[1]["items"]] == ["done"]


def test_same_client_run_id_is_accepted_once(server):
    status, first = request(server, "POST", payload=gis_request("run-dup"))
    assert status == 201
    status, again = request(server, "POST", payload=gis_request("run-dup"))
    assert status == 200 and again == first

    status, body = request(server, "POST", payload=gis_request("run-dup", road_segment_id="DM-193292-283547-YR44"))
    assert status == 409 and "client_run_id" in body["error"]
    assert [item["request_id"] for item in request(server, "GET")[1]["items"]] == [first["request_id"]]


def test_queue_keeps_only_pending_when_full():
    queue = CaptureRequestQueue(clock=lambda: 0.0, limit=2)
    _, a = queue.create(gis_request("a"))
    _, b = queue.create(gis_request("b"))
    with pytest.raises(serve.CaptureError) as excinfo:
        queue.create(gis_request("c"))
    assert excinfo.value.status == 503
    queue.complete(a["request_id"], {"status": "done", "photo_path": "a.png"})
    _, c = queue.create(gis_request("c"))
    assert [item["client_run_id"] for item in queue.list()["items"]] == ["b", "c"]
    assert queue.create(gis_request("b"))[1]["request_id"] == b["request_id"]
