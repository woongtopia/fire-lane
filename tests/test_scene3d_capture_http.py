"""Loopback HTTP capture API tests with synthetic images and temporary storage."""
from __future__ import annotations

import base64
import errno
import hashlib
import http.client
import io
import json
import os
import socket
import threading
from contextlib import contextmanager
from functools import partial
from pathlib import Path
from types import SimpleNamespace

import pytest
import scene3d_capture as capture
import serve
from PIL import Image
from scene3d_capture import (
    CAPTURE_API,
    MAX_OPEN_FOLDER_REQUEST_BYTES,
    MAX_REQUEST_BYTES,
    OPEN_FOLDER_API,
    CaptureStore,
)


@contextmanager
def running(store):
    server = serve.Scene3DHTTPServer(
        ("127.0.0.1", 0), partial(serve.Scene3DHandler, directory=str(serve.REPO)),
    )
    server.capture_store = store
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
def server(tmp_path):
    with running(CaptureStore(tmp_path / "images")) as live:
        yield live


@pytest.fixture(scope="module")
def capture_body():
    stream = io.BytesIO()
    Image.new("RGBA", (1920, 1080), (30, 60, 90, 255)).save(stream, format="PNG")
    return json.dumps({
        "gctv_number": 3, "image_base64": base64.b64encode(stream.getvalue()).decode("ascii"),
        "metadata": {"source_kind": "simulation", "test": "loopback capture"},
    }).encode("utf-8")


@pytest.fixture(scope="module")
def paired_body(capture_body):
    picture = Image.new("RGBA", (1920, 1080), (0, 0, 0, 255))
    picture.paste((255, 255, 255, 255), (800, 200, 1200, 1080))
    stream = io.BytesIO()
    picture.save(stream, format="PNG")
    payload = json.loads(capture_body)
    payload["road_mask_base64"] = base64.b64encode(stream.getvalue()).decode("ascii")
    payload["metadata"]["road_mask"] = {"visibility": "VISIBLE_ONLY"}
    return json.dumps(payload).encode("utf-8")


def post_headers(server, body):
    host = f"127.0.0.1:{server.server_port}"
    return [("Host", host), ("Origin", f"http://{host}"), ("Content-Type", "application/json"),
            ("Content-Length", str(len(body))), ("Sec-Fetch-Site", "same-origin")]


def request(server, method, *, path=CAPTURE_API, body=b"", headers=None):
    if headers is None:
        headers = post_headers(server, body) if method == "POST" else [("Host", f"127.0.0.1:{server.server_port}")]
    connection = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
    try:
        connection.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
        for key, value in headers:
            connection.putheader(key, value)
        connection.endheaders(body)
        response = connection.getresponse()
        return response.status, response.headers, response.read()
    finally:
        connection.close()


def test_get_storage_info_and_same_origin_post_save_real_files(server, capture_body):
    status, headers, body = request(server, "GET")
    assert status == 200
    info = json.loads(body)
    assert info["available"] is True
    assert (info["width"], info["height"]) == (1920, 1080)
    assert info["filename_scheme"] == "gctv-direction-v1"
    assert info["directory"] == str(server.capture_store.root)
    assert not server.capture_store.root.exists()
    assert headers["Content-Type"].startswith("application/json")
    status, headers, body = request(server, "POST", body=capture_body)
    assert status == 201
    result = json.loads(body)
    image = server.capture_store.root / result["relative_path"]
    assert result["filename"] == "GCTV3_1.png"
    assert image.read_bytes() == base64.b64decode(json.loads(capture_body)["image_base64"])
    metadata = json.loads(image.with_suffix(".json").read_text(encoding="utf-8"))
    assert metadata["metadata"] == json.loads(capture_body)["metadata"]
    assert metadata["image_sha256"] == result["image_sha256"]
    assert headers["X-Content-Type-Options"] == "nosniff"
    assert headers["Cross-Origin-Resource-Policy"] == "same-origin"
    assert headers["Access-Control-Allow-Origin"] is None
    assert headers["Connection"] == "close"
    second = json.loads(request(server, "POST", body=capture_body)[2])
    assert second["filename"] == "GCTV3_2.png"


def test_http_direction_captures_number_each_view_and_pair_the_saved_files(server, paired_body):
    filenames = []
    for direction in [1, 2, 1]:
        payload = json.loads(paired_body)
        payload["metadata"]["camera"] = {
            "gctv_number": 3, "direction_number": direction,
            "direction_id": f"gis-3:direction-{direction}", "display_label": f"GCTV 3-{direction}",
        }
        status, _, response = request(server, "POST", body=json.dumps(payload).encode("utf-8"))
        assert status == 201
        result = json.loads(response)
        filenames.append(result["filename"])
        image = server.capture_store.root / result["relative_path"]
        metadata = json.loads(image.with_suffix(".json").read_text(encoding="utf-8"))
        assert metadata["metadata"]["camera"] == payload["metadata"]["camera"]
        assert result["metadata_filename"] == image.with_suffix(".json").name
        assert result["road_mask"]["filename"] == f"{image.stem}_road_mask.png"
        assert (image.parent / result["road_mask"]["filename"]).is_file()
    assert filenames == ["GCTV3-1_0001.png", "GCTV3-2_0001.png", "GCTV3-1_0002.png"]


@pytest.mark.parametrize("camera", [
    {"gctv_number": 3, "direction_number": "../other"},
    {"gctv_number": 3, "direction_number": True},
    {"gctv_number": 4, "direction_number": 1},
])
def test_http_inconsistent_direction_metadata_is_rejected_without_files(server, capture_body, camera):
    payload = json.loads(capture_body)
    payload["metadata"]["camera"] = camera
    status, _, body = request(server, "POST", body=json.dumps(payload).encode("utf-8"))
    assert status == 400
    assert json.loads(body)["error"]
    assert not server.capture_store.root.exists()


def test_http_saves_rgb_label_mask_and_sidecar_as_one_numbered_capture(server, paired_body):
    info = json.loads(request(server, "GET")[2])
    assert info["road_mask"]["label_space"] == "firelane.visible-road.binary.v2"
    assert info["road_mask"]["labels"] == {"nonroad": 0, "road": 255}
    status, headers, response = request(server, "POST", body=paired_body)
    assert status == 201
    assert headers["Content-Type"].startswith("application/json")
    result = json.loads(response)
    descriptor = result["road_mask"]
    image = server.capture_store.root / result["relative_path"]
    mask = server.capture_store.root / descriptor["relative_path"]
    document = json.loads(image.with_suffix(".json").read_text(encoding="utf-8"))
    assert document["schema"] == "firelane.local-cctv-capture.v2"
    assert document["road_mask"] == descriptor
    assert descriptor["sha256"] == hashlib.sha256(mask.read_bytes()).hexdigest()
    assert descriptor["paired_image_sha256"] == hashlib.sha256(image.read_bytes()).hexdigest()
    assert descriptor["transport_sha256"] == hashlib.sha256(base64.b64decode(json.loads(paired_body)["road_mask_base64"])).hexdigest()
    with Image.open(mask) as labels:
        assert labels.mode == "L" and labels.size == (1920, 1080)
        assert labels.getpixel((799, 500)) == 0
        assert labels.getpixel((800, 500)) == 255
    assert sorted(path.name for path in image.parent.iterdir()) == [
        "GCTV3_1.json", "GCTV3_1.png", "GCTV3_1_road_mask.png",
    ]


@pytest.mark.parametrize("case,status", [("invalid-mask", 422), ("missing-mask", 400)])
def test_http_mask_failure_never_saves_a_partial_rgb_capture(server, paired_body, case, status):
    payload = json.loads(paired_body)
    if case == "invalid-mask":
        payload["road_mask_base64"] = base64.b64encode(b"not a PNG").decode("ascii")
    else:
        del payload["road_mask_base64"]
    response_status, _, response = request(server, "POST", body=json.dumps(payload).encode("utf-8"))
    assert response_status == status
    assert "마스크" in json.loads(response)["error"]
    assert not server.capture_store.root.exists()


def test_http_failed_mask_flush_reports_storage_reason_and_can_retry_the_same_number(server, paired_body, monkeypatch):
    original_fsync = capture.os.fsync
    count = 0

    def fail_mask(fd):
        nonlocal count
        count += 1
        if count == 2:
            raise OSError(errno.ENOSPC, "private low disk diagnostic")
        return original_fsync(fd)

    with monkeypatch.context() as patch:
        patch.setattr(capture.os, "fsync", fail_mask)
        status, _, response = request(server, "POST", body=paired_body)
    assert status == 500
    assert "여유 공간" in json.loads(response)["error"]
    assert "private" not in json.loads(response)["error"]
    assert list((server.capture_store.root / "GCTV3").iterdir()) == []
    status, _, response = request(server, "POST", body=paired_body)
    assert status == 201
    assert json.loads(response)["filename"] == "GCTV3_1.png"


@pytest.mark.parametrize("path", [CAPTURE_API, OPEN_FOLDER_API])
@pytest.mark.parametrize("case,expected", [
    ("other-origin", 403), ("missing-origin", 403), ("duplicate-origin", 403),
    ("rebinding-host", 403), ("duplicate-host", 403), ("missing-host", 403),
    ("wrong-port", 403), ("cross-site", 403), ("transfer-encoding", 400),
    ("missing-length", 411), ("duplicate-length", 411), ("negative-length", 411),
    ("non-numeric-length", 411), ("zero-length", 413), ("oversize", 413),
    ("malformed-json", 400), ("invalid-utf8", 400),
    ("wrong-mimetype", 415), ("duplicate-mimetype", 415), ("missing-mimetype", 415),
])
def test_invalid_capture_requests_are_denied_without_files(server, capture_body, case, expected, path):
    valid_body = b'{"gctv_number":3}' if path == OPEN_FOLDER_API else capture_body
    body = b"{" if case == "malformed-json" else b"\xff" if case == "invalid-utf8" else valid_body
    headers = post_headers(server, body)

    def replace(key, value):
        nonlocal headers
        headers = [(name, old) for name, old in headers if name.lower() != key.lower()]
        if value is not None:
            headers.append((key, value))

    replacements = {
        "other-origin": ("Origin", "https://other.example"),
        "missing-origin": ("Origin", None),
        "rebinding-host": ("Host", f"other.example:{server.server_port}"),
        "missing-host": ("Host", None), "wrong-port": ("Host", "127.0.0.1:1"),
        "cross-site": ("Sec-Fetch-Site", "cross-site"),
        "missing-length": ("Content-Length", None), "negative-length": ("Content-Length", "-1"),
        "non-numeric-length": ("Content-Length", "1e4"), "zero-length": ("Content-Length", "0"),
        "oversize": ("Content-Length", str(MAX_REQUEST_BYTES + 1)),
        "wrong-mimetype": ("Content-Type", "text/plain"), "missing-mimetype": ("Content-Type", None),
    }
    if case in replacements:
        replace(*replacements[case])
    if case == "transfer-encoding":
        headers.append(("Transfer-Encoding", "chunked"))
    for scenario, key in [("duplicate-host", "Host"), ("duplicate-origin", "Origin"),
                          ("duplicate-length", "Content-Length"), ("duplicate-mimetype", "Content-Type")]:
        if case == scenario:
            headers.append(next(item for item in headers if item[0] == key))
    status, response_headers, response_body = request(server, "POST", path=path, body=body, headers=headers)
    assert status == expected
    assert json.loads(response_body)["error"]
    assert response_headers["Access-Control-Allow-Origin"] is None
    assert not server.capture_store.root.exists()


def test_short_body_is_reported_without_waiting_for_the_read_timeout(server):
    host = f"127.0.0.1:{server.server_port}"
    raw = (f"POST {CAPTURE_API} HTTP/1.1\r\nHost: {host}\r\nOrigin: http://{host}\r\n"
           "Content-Type: application/json\r\nContent-Length: 100\r\n\r\n{}").encode("ascii")
    with socket.create_connection(server.server_address, timeout=5) as connection:
        connection.sendall(raw)
        connection.shutdown(socket.SHUT_WR)
        response = http.client.HTTPResponse(connection)
        response.begin()
        assert response.status == 400
        assert json.loads(response.read())["error"]
    assert not server.capture_store.root.exists()


def test_get_info_rejects_foreign_origin(server):
    headers = [("Host", f"127.0.0.1:{server.server_port}"), ("Origin", "https://other.example")]
    status, _, body = request(server, "GET", headers=headers)
    assert status == 403
    assert json.loads(body)["error"]
    assert not server.capture_store.root.exists()


@pytest.mark.parametrize("error_number,reason", [
    (errno.EACCES, "쓸 권한이 없거나 읽기 전용"),
    (errno.ENOSPC, "여유 공간 또는 계정의 저장 할당량"),
    (errno.ENOTDIR, "저장 경로를 만들거나 열 수 없습니다"),
])
def test_save_failure_returns_actionable_json_with_configured_directory(
    server, capture_body, monkeypatch, error_number, reason,
):
    directory = server.capture_store.root
    original_mkdir = Path.mkdir

    def fail_destination(path, *args, **kwargs):
        if path == directory:
            raise OSError(error_number, "private raw storage diagnostic")
        return original_mkdir(path, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "mkdir", fail_destination)
        status, headers, body = request(server, "POST", body=capture_body)
    assert status == 500
    assert headers["Content-Type"].startswith("application/json")
    message = json.loads(body)["error"]
    assert reason in message
    assert str(directory) in message
    assert "private raw" not in message
    assert server.capture_store.root == directory
    assert not directory.exists()


def test_save_permission_failure_then_missing_folder_recovers_without_changing_destination(
    server, capture_body, monkeypatch,
):
    directory = server.capture_store.root
    folder = directory / "GCTV3"
    open_body = b'{"gctv_number":3}'
    opened = []
    # Keep actual file writes/fsync; substitute only the Windows platform/desktop launcher.
    monkeypatch.setattr(capture, "os", SimpleNamespace(
        name="nt", fsync=os.fsync, startfile=lambda *args: opened.append(args),
    ))
    original_mkdir = Path.mkdir

    def denied_destination(path, *args, **kwargs):
        if path == directory:
            raise PermissionError(errno.EACCES, "simulated inaccessible capture directory")
        return original_mkdir(path, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "mkdir", denied_destination)
        status, _, response = request(server, "POST", body=capture_body)
        assert status == 500
        assert "쓸 권한" in json.loads(response)["error"]
        assert str(directory) in json.loads(response)["error"]
        status, _, response = request(server, "POST", path=OPEN_FOLDER_API, body=open_body)
        assert status == 404
        assert "먼저 저장" in json.loads(response)["error"]
        assert str(folder) in json.loads(response)["error"]
    assert opened == []
    assert not directory.exists()
    assert server.capture_store.root == directory

    # Restoring permission is enough: same running server, store and configured directory.
    status, _, response = request(server, "POST", body=capture_body)
    assert status == 201
    first = json.loads(response)
    assert first["filename"] == "GCTV3_1.png", "a failed attempt must not consume a number"
    image = directory / first["relative_path"]
    sidecar = image.with_suffix(".json")
    original_files = {path: path.read_bytes() for path in (image, sidecar)}
    assert original_files[image] == base64.b64decode(json.loads(capture_body)["image_base64"])
    metadata = json.loads(original_files[sidecar])
    assert metadata["filename"] == first["filename"]
    assert metadata["metadata"] == json.loads(capture_body)["metadata"]
    assert metadata["image_sha256"] == first["image_sha256"]

    status, _, response = request(server, "POST", path=OPEN_FOLDER_API, body=open_body)
    assert status == 200
    assert json.loads(response) == {"opened": True, "gctv_number": 3, "directory": str(folder)}
    assert opened == [(str(folder), "explore")]
    assert {path.name for path in folder.iterdir()} == {"GCTV3_1.png", "GCTV3_1.json"}

    status, _, response = request(server, "POST", body=capture_body)
    assert status == 201
    second = json.loads(response)
    assert second["filename"] == "GCTV3_2.png"
    second_image = directory / second["relative_path"]
    assert second_image.is_file()
    assert json.loads(second_image.with_suffix(".json").read_text(encoding="utf-8"))["filename"] == "GCTV3_2.png"
    for path, contents in original_files.items():
        assert path.read_bytes() == contents, "opening the folder or saving again must preserve the first pair"
    assert server.capture_store.root == directory
    assert opened == [(str(folder), "explore")], "saving must not launch Explorer"


def test_captured_png_and_metadata_are_not_served_as_static_assets(server, capture_body):
    status, _, body = request(server, "POST", body=capture_body)
    assert status == 201
    result = json.loads(body)
    for path in [
        "/images/" + result["relative_path"],
        CAPTURE_API + "/" + result["relative_path"],
        "/" + result["relative_path"],
        "/images/" + result["relative_path"].replace(".png", ".json"),
    ]:
        assert request(server, "GET", path=path)[0] == 404
    assert (server.capture_store.root / result["relative_path"]).exists()


@pytest.mark.skipif(os.name == "nt", reason="Windows has an explicitly documented default capture directory")
def test_cloud_default_get_reports_unavailable_and_post_returns_503(capture_body):
    with running(CaptureStore()) as server:
        status, _, body = request(server, "GET")
        assert status == 200
        assert json.loads(body)["available"] is False
        status, _, body = request(server, "POST", body=capture_body)
        assert status == 503
        assert json.loads(body)["error"]


def test_cli_help_displays_current_windows_account_default(capsys):
    with pytest.raises(SystemExit) as result:
        serve._parse_args(["--help"])
    assert result.value.code == 0
    assert capture.DEFAULT_WINDOWS_ROOT in capsys.readouterr().out


def test_cli_capture_directory_is_only_absolute_outside_repo_in_scene3d_mode(tmp_path):
    outside = tmp_path / "images"
    args = serve._parse_args(["--scene3d", "--capture-dir", str(outside), "8011"])
    assert args.capture_dir == outside
    assert args.scene3d is True
    assert args.port == 8011
    assert not outside.exists()
    for invalid in [
        ["--capture-dir", str(outside)],
        ["--scene3d", "--capture-dir", "relative-images"],
        ["--scene3d", "--capture-dir", str(serve.REPO)],
        ["--scene3d", "--capture-dir", str(serve.REPO / "scene3d" / "captures")],
    ]:
        with pytest.raises(SystemExit) as failure:
            serve._parse_args(invalid)
        assert failure.value.code == 2


def test_cli_resolves_symlinks_before_rejecting_repository_storage(tmp_path):
    link = tmp_path / "repository-link"
    link.symlink_to(serve.REPO, target_is_directory=True)
    with pytest.raises(SystemExit) as failure:
        serve._parse_args(["--scene3d", "--capture-dir", str(link / "captures")])
    assert failure.value.code == 2
    assert not (serve.REPO / "captures").exists()


def test_open_folder_requires_an_explicit_post_and_opens_only_the_configured_gctv(server, monkeypatch):
    folder = server.capture_store.root / "GCTV14"
    folder.mkdir(parents=True)
    calls = []
    monkeypatch.setattr(capture, "os", SimpleNamespace(name="nt", startfile=lambda *args: calls.append(args)))
    assert request(server, "GET")[0] == 200
    assert request(server, "GET", path=OPEN_FOLDER_API)[0] == 404
    assert request(server, "HEAD", path=OPEN_FOLDER_API)[0] == 404
    assert calls == []
    body = json.dumps({"gctv_number": 14}).encode("utf-8")
    status, headers, response = request(server, "POST", path=OPEN_FOLDER_API, body=body)
    assert status == 200
    assert json.loads(response) == {"opened": True, "gctv_number": 14, "directory": str(folder)}
    assert headers["Access-Control-Allow-Origin"] is None
    assert calls == [(str(folder), "explore")]


@pytest.mark.parametrize("payload,expected", [
    ({"gctv_number": 3}, 404), ({"gctv_number": True}, 400),
    ({"gctv_number": 3, "path": "C:\\Windows"}, 400),
])
def test_open_folder_invalid_or_missing_target_never_launches_or_creates_files(server, monkeypatch, payload, expected):
    calls = []
    monkeypatch.setattr(capture, "os", SimpleNamespace(name="nt", startfile=lambda *args: calls.append(args)))
    status, _, response = request(server, "POST", path=OPEN_FOLDER_API, body=json.dumps(payload).encode("utf-8"))
    assert status == expected
    assert json.loads(response)["error"]
    assert calls == []
    assert not server.capture_store.root.exists()


def test_open_folder_body_has_a_small_independent_size_limit(server):
    body = b" " * (MAX_OPEN_FOLDER_REQUEST_BYTES + 1)
    status, _, response = request(server, "POST", path=OPEN_FOLDER_API, body=body)
    assert status == 413
    assert "1 KiB" in json.loads(response)["error"]
    assert not server.capture_store.root.exists()


@pytest.mark.skipif(os.name == "nt", reason="Linux cannot open the user's Windows Explorer")
def test_cloud_open_folder_returns_explicit_unsupported_json(server):
    status, _, response = request(server, "POST", path=OPEN_FOLDER_API, body=b'{"gctv_number":3}')
    assert status == 501
    assert "Windows PC" in json.loads(response)["error"]
    assert not server.capture_store.root.exists()
