"""Local-only HTTP boundary and subprocess limits; no model downloads or real inference."""
from __future__ import annotations

import hashlib
import http.client
import json
import sys
import threading
import time
from contextlib import contextmanager
from functools import partial

import dacup_photo
import pytest
import segment_photo
import serve


class FakeService:
    def __init__(self):
        self.busy = threading.Lock()
        self.received = []

    def check_ready(self):
        return True, "준비 완료"

    def analyze(self, data):
        self.received.append(data)
        source = {"sha256": hashlib.sha256(data).hexdigest(), "width": 2, "height": 2}
        return segment_photo.build_preview(source, [0, 0, 13, 13], 0.01)


@contextmanager
def running_server(tmp_path, host="127.0.0.1"):
    class CompletionHandler(serve.NoCacheHandler):
        def do_POST(self):
            try:
                super().do_POST()
            finally:
                # Reading a response does not mean do_POST's cleanup finished.
                completed = self.server.completed_requests.get(self.client_address)
                if completed is not None:
                    completed.set()

    (tmp_path / "index.html").write_text("GIS test", encoding="utf-8")
    with serve.make_server(host, 0, directory=tmp_path) as server:
        server.RequestHandlerClass = partial(CompletionHandler, directory=str(tmp_path))
        server.completed_requests = {}
        server.segmentation = FakeService()
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join(timeout=5)


def request(server, method="POST", path=serve.API_PATH, body=b"private image bytes", headers=None):
    authority = "127.0.0.1:" + str(server.server_port)
    selected_headers = {"Origin": "http://" + authority, "Content-Type": "application/octet-stream"}
    selected_headers.update(headers or {})
    selected_headers = {key: value for key, value in selected_headers.items() if value is not None}
    connection = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
    request_address = None
    try:
        connection.connect()
        completed = threading.Event() if method == "POST" else None
        if completed is not None:
            request_address = connection.sock.getsockname()
            server.completed_requests[request_address] = completed
        connection.request(method, path, body=body, headers=selected_headers)
        response = connection.getresponse()
        result = response.status, dict(response.getheaders()), response.read()
        if completed is not None:
            assert completed.wait(timeout=5), "POST handler did not finish after its response"
        return result
    finally:
        connection.close()
        if request_address is not None:
            server.completed_requests.pop(request_address, None)


def test_raw_body_returns_same_schema_hash_and_never_writes_photo(tmp_path):
    with running_server(tmp_path) as server:
        status, headers, body = request(server)
        assert status == 200
        payload = json.loads(body)
        assert payload["source"]["sha256"] == hashlib.sha256(b"private image bytes").hexdigest()
        assert payload["schema"] == segment_photo.SCHEMA
        assert payload["width_m"] is None and payload["passability"] is None
        assert server.segmentation.received == [b"private image bytes"]
        assert headers["Cache-Control"].startswith("no-store")
        assert "Access-Control-Allow-Origin" not in headers
        assert sorted(path.name for path in tmp_path.iterdir()) == ["index.html"]


def obstacle_result(data):
    return {"schema": "firelane.obstacle-mask.v1",
            "source": {"sha256": hashlib.sha256(data).hexdigest(), "width": 2, "height": 2},
            "model": "DaCUP-woinpaint", "threshold": dacup_photo.THRESHOLD,
            "weights": dacup_photo.HASHES,
            "mask": {"width": 2, "height": 2, "runs": [[0, 1], [1, 1], [0, 2]]}}


def test_combined_analysis_reuses_same_bytes_and_holds_lock_until_obstacles_finish(tmp_path, monkeypatch):
    data = b"private image bytes"
    obstacles = obstacle_result(data)
    with running_server(tmp_path) as server:
        def obstacle_worker(_command, received, **options):
            assert received == data and server.segmentation.received == [data]
            assert options["timeout"] == 180 and options["max_output"] == serve.MAX_RESULT_BYTES
            # Single-model and combined requests share one admission lock.
            assert request(server)[0] == 409
            assert request(server, path=serve.PHOTO_ANALYSIS_API_PATH)[0] == 409
            return 0, json.dumps(obstacles).encode()

        monkeypatch.setattr(serve, "run_worker", obstacle_worker)
        status, headers, body = request(server, path=serve.PHOTO_ANALYSIS_API_PATH, body=data)
        assert status == 200
        payload = json.loads(body)
        assert payload["obstacles"] == obstacles
        assert payload["preview"]["source"] == obstacles["source"]
        assert payload["preview"]["schema"] == segment_photo.SCHEMA
        assert headers["Cache-Control"].startswith("no-store")
        assert "Access-Control-Allow-Origin" not in headers
        assert sorted(path.name for path in tmp_path.iterdir()) == ["index.html"]
        # The existing single-model preview endpoint remains available.
        assert request(server)[0] == 200


@pytest.mark.parametrize("mismatch", ["hash", "size", "grid", "model", "weights"])
def test_combined_analysis_rejects_obstacles_from_another_source_or_model(tmp_path, monkeypatch, mismatch):
    result = obstacle_result(b"private image bytes")
    if mismatch == "hash":
        result["source"]["sha256"] = "b" * 64
    elif mismatch == "size":
        result["source"]["width"] = 3
    elif mismatch == "grid":
        result["mask"]["width"] = 3
    elif mismatch == "model":
        result["model"] = "different-model"
    else:
        result["weights"] = {}
    monkeypatch.setattr(serve, "run_worker", lambda *_args, **_kw: (0, json.dumps(result).encode()))
    with running_server(tmp_path) as server:
        status, _, body = request(server, path=serve.PHOTO_ANALYSIS_API_PATH)
        assert status == 502
        assert set(json.loads(body)) == {"error"}
        assert "DaCUP" in json.loads(body)["error"]
        assert not server.segmentation.busy.locked()


@pytest.mark.parametrize("failure", ["inference", "missing", "timeout"])
def test_combined_analysis_does_not_return_segformer_on_obstacle_failure(tmp_path, monkeypatch, failure):
    def fail(*_args, **_kw):
        if failure == "inference":
            return 2, b""
        if failure == "missing":
            raise serve.LocalAnalysisError(503, "AI 실행용 Python을 찾지 못했어요.")
        raise serve.LocalAnalysisError(504, "AI 분석 시간이 초과됐어요.")

    monkeypatch.setattr(serve, "run_worker", fail)
    with running_server(tmp_path) as server:
        status, _, body = request(server, path=serve.PHOTO_ANALYSIS_API_PATH)
        assert status == {"inference": 502, "missing": 503, "timeout": 504}[failure]
        assert set(json.loads(body)) == {"error"}
        assert "DaCUP" in json.loads(body)["error"]
        assert server.segmentation.received == [b"private image bytes"]
        assert not server.segmentation.busy.locked()


def test_combined_analysis_does_not_start_obstacles_after_segmentation_failure(tmp_path, monkeypatch):
    def unexpected(*_args, **_kw):
        pytest.fail("DaCUP must not run without a valid SegFormer result")

    monkeypatch.setattr(serve, "run_worker", unexpected)
    with running_server(tmp_path) as server:
        def fail(_data):
            raise serve.LocalAnalysisError(503, "SegFormer 모델이 없습니다.")

        server.segmentation.analyze = fail
        status, _, body = request(server, path=serve.PHOTO_ANALYSIS_API_PATH)
        assert status == 503 and "error" in json.loads(body)
        assert not server.segmentation.busy.locked()


def test_combined_analysis_rejects_segmentation_for_another_photo_before_dacup(tmp_path, monkeypatch):
    def unexpected(*_args, **_kw):
        pytest.fail("DaCUP must not run on a preview for another photo")

    monkeypatch.setattr(serve, "run_worker", unexpected)
    with running_server(tmp_path) as server:
        analyze = server.segmentation.analyze
        server.segmentation.analyze = lambda _data: analyze(b"another photo")
        status, _, body = request(server, path=serve.PHOTO_ANALYSIS_API_PATH)
        assert status == 502 and set(json.loads(body)) == {"error"}
        assert not server.segmentation.busy.locked()


@pytest.mark.parametrize("path", [serve.API_PATH, serve.PHOTO_ANALYSIS_API_PATH])
@pytest.mark.parametrize("headers", [
    {"Origin": "http://attacker.example"}, {"Origin": "null"}, {"Origin": None},
    {"Host": "attacker.example:8000"}, {"Host": "127.0.0.1:1"},
    {"Sec-Fetch-Site": "cross-site"},
])
def test_cross_origin_rebinding_or_missing_origin_cannot_start_worker(tmp_path, headers, path):
    with running_server(tmp_path) as server:
        status, _, body = request(server, headers=headers, path=path)
        assert status == 403 and "error" in json.loads(body)
        assert not server.segmentation.received


def test_non_loopback_binding_disables_api_but_preserves_static_files(tmp_path):
    with running_server(tmp_path, "0.0.0.0") as server:
        assert request(server)[0] == 403
        status, headers, body = request(server, "GET", "/", body=None)
        assert status == 200 and body == b"GIS test"
        assert "Last-Modified" not in headers


@pytest.mark.parametrize("path", [serve.API_PATH, serve.PHOTO_ANALYSIS_API_PATH])
@pytest.mark.parametrize(("headers", "body", "expected"), [
    ({"Content-Length": str(segment_photo.MAX_PHOTO_BYTES + 1)}, b"", 413),
    ({"Content-Length": "0"}, b"", 413),
    ({"Content-Length": "garbage"}, b"", 411),
    ({"Content-Type": "application/json"}, b'{"path":"private.jpg"}', 415),
    ({"Transfer-Encoding": "chunked"}, b"0\r\n\r\n", 400),
])
def test_invalid_body_contract_is_rejected_before_analysis(tmp_path, headers, body, expected, path):
    with running_server(tmp_path) as server:
        status, _, response = request(server, headers=headers, body=body, path=path)
        assert status == expected and "error" in json.loads(response)
        assert not server.segmentation.received


def test_busy_rejects_concurrent_request_without_reading_or_starting_inference(tmp_path):
    with running_server(tmp_path) as server:
        server.segmentation.busy.acquire()
        try:
            assert request(server)[0] == 409
            assert not server.segmentation.received
        finally:
            server.segmentation.busy.release()
        assert request(server)[0] == 200


def test_analysis_error_releases_busy_lock_and_does_not_expose_traceback(tmp_path):
    with running_server(tmp_path) as server:
        def fail(_data):
            raise serve.LocalAnalysisError(422, "사진을 확인해 주세요.")

        server.segmentation.analyze = fail
        status, _, body = request(server)
        assert status == 422
        assert json.loads(body) == {"error": "사진을 확인해 주세요."}
        assert server.segmentation.busy.acquire(blocking=False)
        server.segmentation.busy.release()


def test_response_read_waits_for_handler_cleanup_without_releasing_lock_early(tmp_path, monkeypatch):
    completion_wait_started = threading.Event()
    original_response = serve.NoCacheHandler.json_response

    def response_before_cleanup(handler, status, payload):
        completed = handler.server.completed_requests[handler.client_address]
        original_wait = completed.wait

        def observed_wait(timeout=None):
            completion_wait_started.set()
            return original_wait(timeout)

        completed.wait = observed_wait
        original_response(handler, status, payload)
        # Keep the server before its finally block until the client has read
        # the full response and explicitly started waiting for request cleanup.
        assert handler.server.segmentation.busy.locked()
        assert completion_wait_started.wait(timeout=5)

    monkeypatch.setattr(serve.NoCacheHandler, "json_response", response_before_cleanup)
    with running_server(tmp_path) as server:
        def fail(_data):
            raise serve.LocalAnalysisError(422, "사진을 확인해 주세요.")

        server.segmentation.analyze = fail
        status, _, body = request(server)
        assert status == 422 and json.loads(body) == {"error": "사진을 확인해 주세요."}
        assert completion_wait_started.is_set()
        assert not server.segmentation.busy.locked()
        assert not server.completed_requests


def test_status_exposes_availability_without_model_path_and_static_still_works(tmp_path):
    with running_server(tmp_path) as server:
        status, _, body = request(server, "GET", serve.API_PATH + "/status", body=None,
                                  headers={"Origin": None})
        assert status == 200 and json.loads(body) == {"available": True, "message": "준비 완료"}
        assert request(server, "GET", "/", body=None)[0] == 200
        assert request(server, path="/api/other")[0] == 404


@pytest.mark.parametrize(("path", "headers", "expected"), [
    (serve.API_PATH, {"Origin": None}, 403),
    (serve.API_PATH, {"Content-Type": "application/json"}, 415),
    (serve.API_PATH, {"Transfer-Encoding": "chunked"}, 400),
    ("/api/other", {}, 404),
])
def test_rejected_post_keeps_json_response_when_body_arrives_after_headers(tmp_path, path, headers, expected):
    with running_server(tmp_path) as server:
        connection = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
        try:
            connection.putrequest("POST", path)
            selected_headers = {"Origin": "http://127.0.0.1:" + str(server.server_port),
                                "Content-Type": "application/octet-stream", "Content-Length": "19"}
            selected_headers.update(headers)
            for name, value in selected_headers.items():
                if value is not None:
                    connection.putheader(name, value)
            connection.endheaders()
            # HTTP headers and upload bytes can arrive in different TCP packets.
            time.sleep(0.02)
            connection.send(b"private image bytes")
            time.sleep(0.005)
            response = connection.getresponse()
            assert response.status == expected
            assert "error" in json.loads(response.read())
            assert response.getheader("Connection") == "close"
            assert not server.segmentation.received
        finally:
            connection.close()


def test_worker_uses_stdin_and_bounded_stdout_without_disk(tmp_path):
    code, output = serve.run_worker(
        [sys.executable, "-c", "import sys; data=sys.stdin.buffer.read(); sys.stdout.buffer.write(data)"],
        b"round trip input", timeout=5, max_output=1024,
    )
    assert code == 0 and output == b"round trip input"
    assert not list(tmp_path.iterdir())


def test_worker_timeout_is_bounded_and_safe():
    with pytest.raises(serve.LocalAnalysisError) as error:
        serve.run_worker([sys.executable, "-c", "import time; time.sleep(20)"], timeout=0.1)
    assert error.value.status == 504


def test_worker_output_limit_terminates_worker():
    with pytest.raises(serve.LocalAnalysisError) as error:
        serve.run_worker([sys.executable, "-c", "import sys; sys.stdout.write('x'*50000)"],
                         timeout=5, max_output=1024)
    assert error.value.status == 502


def test_missing_model_does_not_start_runtime_probe(tmp_path, monkeypatch):
    def unexpected(*_args, **_kwargs):
        pytest.fail("Missing model must fail before starting a Python process")

    monkeypatch.setattr(serve, "run_worker", unexpected)
    ready, message = serve.LocalSegmentationService(tmp_path).check_ready()
    assert not ready and "모델" in message
    assert str(tmp_path) not in message


def test_model_and_python_configuration_are_not_shell_commands(tmp_path, monkeypatch):
    monkeypatch.setenv("FIRE_LANE_SEGMENT_PYTHON", "C:/a path/python.exe")
    monkeypatch.setenv("FIRE_LANE_SEGFORMER_MODEL", str(tmp_path / "model"))
    service = serve.LocalSegmentationService()
    assert service.worker[0] == "C:/a path/python.exe"
    assert service.worker[1] == "-B"
    assert service.model_dir == (tmp_path / "model").resolve()
