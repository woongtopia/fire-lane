"""Local capture persistence tests use synthetic PNGs and temporary directories only."""
from __future__ import annotations

import base64
import errno
import hashlib
import io
import json
import os
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace

import pytest
import scene3d_capture as capture
from PIL import Image
from scene3d_capture import CaptureError, CaptureStore


@pytest.fixture(scope="module")
def png_bytes():
    output = io.BytesIO()
    Image.new("RGBA", capture.RESOLUTION, (90, 120, 150, 255)).save(output, format="PNG")
    return output.getvalue()


@pytest.fixture
def payload(png_bytes):
    return {
        "gctv_number": 3,
        "image_base64": base64.b64encode(png_bytes).decode("ascii"),
        "metadata": {
            "source_kind": "simulation", "scene_id": "synthetic-capture-test",
            "camera": {"height_m": 5, "heading_deg": 90},
            "obstacles": [{"shape": "cube", "dimensions_m": {"length": 2, "width": 2, "height": 2}}],
            "note": "합성 촬영 저장 검증", "unverified": None,
        },
    }


def expect_error(status, action):
    with pytest.raises(CaptureError) as failure:
        action()
    assert failure.value.status == status
    return failure.value


def test_store_writes_matching_png_and_metadata_without_modifying_payload(tmp_path, payload, png_bytes):
    directory = tmp_path / "captures"
    store = CaptureStore(directory)
    original = json.loads(json.dumps(payload))
    assert store.info()["available"] is True
    assert not directory.exists(), "reading storage information does not create directories"
    result = store.save(payload)
    assert result["relative_path"] == "GCTV3/GCTV3_1.png"
    assert result["metadata_filename"] == "GCTV3_1.json"
    assert result["directory"] == str(directory)
    assert (result["width"], result["height"]) == capture.RESOLUTION
    image = directory / result["relative_path"]
    assert image.read_bytes() == png_bytes
    sidecar = image.with_suffix(".json")
    document = json.loads(sidecar.read_text(encoding="utf-8"))
    assert document["schema"] == "firelane.local-cctv-capture.v1"
    assert document["source_kind"] == "simulation"
    assert document["gctv_number"] == 3
    assert document["filename"] == image.name
    assert document["image_sha256"] == result["image_sha256"] == hashlib.sha256(png_bytes).hexdigest()
    assert (document["width"], document["height"]) == capture.RESOLUTION
    assert datetime.fromisoformat(document["saved_at"]).utcoffset() == UTC.utcoffset(None)
    assert document["metadata"] == payload["metadata"]
    assert "합성 촬영" in sidecar.read_text(encoding="utf-8")
    assert payload == original


def test_numbers_resume_after_restart_and_skip_existing_png_and_json(tmp_path, payload):
    directory = tmp_path / "captures"
    first = CaptureStore(directory).save(payload)
    original_png = (directory / first["relative_path"]).read_bytes()
    folder = directory / "GCTV3"
    (folder / "GCTV3_7.json").write_text("orphan metadata", encoding="utf-8")
    (folder / "GCTV3_9.PNG").write_bytes(b"existing unmatched image")
    (folder / "unrelated_999.png").write_bytes(b"unrelated")
    (folder / "GCTV3_999.png.tmp").write_bytes(b"incomplete temporary file")
    restarted = CaptureStore(directory)
    assert restarted.save(payload)["filename"] == "GCTV3_10.png"
    assert CaptureStore(directory).save(payload)["filename"] == "GCTV3_11.png"
    assert restarted.save({**payload, "gctv_number": 4})["filename"] == "GCTV4_1.png"
    assert (directory / first["relative_path"]).read_bytes() == original_png
    assert (folder / "GCTV3_7.json").read_text(encoding="utf-8") == "orphan metadata"
    assert (folder / "GCTV3_9.PNG").read_bytes() == b"existing unmatched image"


@pytest.mark.parametrize("separate_stores", [False, True])
def test_concurrent_requests_never_replace_a_capture(tmp_path, payload, png_bytes, separate_stores):
    directory = tmp_path / "captures"
    count = 8
    common = CaptureStore(directory)
    barrier = threading.Barrier(count)

    def save(index):
        store = CaptureStore(directory) if separate_stores else common
        barrier.wait(timeout=10)
        return store.save({**payload, "metadata": {"request_index": index}})

    with ThreadPoolExecutor(max_workers=count) as pool:
        results = list(pool.map(save, range(count)))
    assert {result["filename"] for result in results} == {f"GCTV3_{i}.png" for i in range(1, count + 1)}
    recorded_indices = set()
    for result in results:
        image = directory / result["relative_path"]
        assert image.read_bytes() == png_bytes
        sidecar = json.loads(image.with_suffix(".json").read_text(encoding="utf-8"))
        assert sidecar["filename"] == image.name
        recorded_indices.add(sidecar["metadata"]["request_index"])
    assert recorded_indices == set(range(count))
    assert len(list((directory / "GCTV3").iterdir())) == count * 2


@pytest.mark.parametrize("number", [None, True, False, 0, -1, 1.0, "3", 1_000_000, "../other"])
def test_invalid_gctv_number_does_not_create_storage(tmp_path, payload, number):
    directory = tmp_path / "captures"
    expect_error(400, lambda: CaptureStore(directory).save({**payload, "gctv_number": number}))
    assert not directory.exists()


@pytest.mark.parametrize("invalid", [None, [], "payload", {"unexpected": 1}])
def test_invalid_payload_is_rejected(tmp_path, invalid):
    expect_error(400, lambda: CaptureStore(tmp_path / "captures").save(invalid))
    assert list(tmp_path.iterdir()) == []


def test_base64_errors_and_encoded_size_limit(tmp_path, payload):
    store = CaptureStore(tmp_path / "captures")
    for invalid in ["not base64!", "", base64.b64encode(b"not a PNG").decode("ascii")]:
        expect_error(422, lambda invalid=invalid: store.save({**payload, "image_base64": invalid}))
    expect_error(413, lambda: store.save({**payload, "image_base64": None}))
    limit = (capture.MAX_PNG_BYTES + 2) // 3 * 4
    expect_error(413, lambda: store.save({**payload, "image_base64": "A" * (limit + 4)}))
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize("kind", ["wrong_dimensions", "jpeg", "animated", "truncated", "bad_crc"])
def test_only_complete_single_frame_full_hd_png_is_accepted(tmp_path, payload, png_bytes, kind):
    stream = io.BytesIO()
    if kind == "wrong_dimensions":
        Image.new("RGB", (960, 540)).save(stream, format="PNG")
    elif kind == "jpeg":
        Image.new("RGB", capture.RESOLUTION).save(stream, format="JPEG")
    elif kind == "animated":
        Image.new("RGBA", capture.RESOLUTION, "red").save(
            stream, format="PNG", save_all=True,
            append_images=[Image.new("RGBA", capture.RESOLUTION, "blue")], duration=100,
        )
    elif kind == "truncated":
        stream.write(png_bytes[: len(png_bytes) // 2])
    else:
        damaged = bytearray(png_bytes)
        damaged[29] ^= 1  # IHDR CRC, keeping image dimensions and the PNG signature intact.
        stream.write(damaged)
    invalid = base64.b64encode(stream.getvalue()).decode("ascii")
    expect_error(422, lambda: CaptureStore(tmp_path / "captures").save({**payload, "image_base64": invalid}))
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize("metadata", [None, [], "text", {"value": float("nan")}, {"value": float("inf")}, {"text": "가" * 90_000}])
def test_metadata_must_be_a_finite_json_object_with_a_utf8_size_limit(tmp_path, payload, metadata):
    expect_error(400, lambda: CaptureStore(tmp_path / "captures").save({**payload, "metadata": metadata}))
    assert list(tmp_path.iterdir()) == []


def test_metadata_omission_is_explicitly_an_empty_object(tmp_path, payload):
    request = {key: value for key, value in payload.items() if key != "metadata"}
    result = CaptureStore(tmp_path).save(request)
    metadata = json.loads((tmp_path / result["relative_path"]).with_suffix(".json").read_text(encoding="utf-8"))
    assert metadata["metadata"] == {}


def test_a_gctv_symlink_cannot_write_outside_the_capture_directory(tmp_path, payload):
    directory, outside = tmp_path / "captures", tmp_path / "outside"
    directory.mkdir(); outside.mkdir()
    (outside / "existing.txt").write_text("preserved", encoding="utf-8")
    (directory / "GCTV3").symlink_to(outside, target_is_directory=True)
    expect_error(403, lambda: CaptureStore(directory).save(payload))
    assert sorted(path.name for path in outside.iterdir()) == ["existing.txt"]


def test_replaced_root_symlink_is_rejected_before_creating_an_outside_folder(tmp_path, payload):
    directory, outside = tmp_path / "captures", tmp_path / "outside"
    directory.mkdir(); outside.mkdir()
    store = CaptureStore(directory)
    directory.rmdir()
    directory.symlink_to(outside, target_is_directory=True)
    expect_error(403, lambda: store.save(payload))
    assert list(outside.iterdir()) == []


@pytest.mark.parametrize("failed_fsync", [1, 2])
def test_failed_image_or_metadata_flush_removes_only_the_new_pair(tmp_path, payload, monkeypatch, failed_fsync):
    store = CaptureStore(tmp_path)
    first = store.save(payload)
    first_image = tmp_path / first["relative_path"]
    preserved = {path: path.read_bytes() for path in [first_image, first_image.with_suffix(".json")]}
    actual_fsync = capture.os.fsync
    count = 0

    def fail_flush(fd):
        nonlocal count
        count += 1
        if count == failed_fsync:
            raise OSError("synthetic storage flush failure")
        return actual_fsync(fd)

    with monkeypatch.context() as patch:
        patch.setattr(capture.os, "fsync", fail_flush)
        expect_error(500, lambda: store.save(payload))
    assert {path.name for path in first_image.parent.iterdir()} == {"GCTV3_1.png", "GCTV3_1.json"}
    for path, content in preserved.items():
        assert path.read_bytes() == content
    assert store.save(payload)["filename"] == "GCTV3_2.png"


def test_metadata_create_failure_rolls_back_png_and_preserves_existing_files(tmp_path, payload, monkeypatch):
    store = CaptureStore(tmp_path)
    first = store.save(payload)
    original_open = Path.open

    def fail_sidecar(path, mode="r", *args, **kwargs):
        if path.name == "GCTV3_2.json" and mode == "x":
            raise PermissionError("synthetic metadata permission failure")
        return original_open(path, mode, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "open", fail_sidecar)
        expect_error(500, lambda: store.save(payload))
    assert (tmp_path / first["relative_path"]).exists()
    assert sorted(path.name for path in (tmp_path / "GCTV3").iterdir()) == ["GCTV3_1.json", "GCTV3_1.png"]


def test_unwritable_root_is_reported_as_storage_failure(tmp_path, payload):
    directory = tmp_path / "existing-file"
    directory.write_text("preserved", encoding="utf-8")
    failure = expect_error(500, lambda: CaptureStore(directory).save(payload))
    assert "저장 경로를 만들거나 열 수 없습니다" in str(failure)
    assert str(directory) in str(failure)
    assert directory.read_text(encoding="utf-8") == "preserved"


@pytest.mark.parametrize("error_number,windows_code,reason", [
    (errno.EACCES, None, "쓸 권한이 없거나 읽기 전용"),
    (errno.EROFS, None, "쓸 권한이 없거나 읽기 전용"),
    (errno.ENOSPC, None, "여유 공간 또는 계정의 저장 할당량"),
    (getattr(errno, "EDQUOT", -1), None, "여유 공간 또는 계정의 저장 할당량"),
    (errno.ENOENT, None, "저장 경로를 만들거나 열 수 없습니다"),
    (errno.ENOTDIR, None, "저장 경로를 만들거나 열 수 없습니다"),
    (errno.ENAMETOOLONG, None, "저장 경로를 만들거나 열 수 없습니다"),
    (0, 5, "쓸 권한이 없거나 읽기 전용"),
    (0, 112, "여유 공간 또는 계정의 저장 할당량"),
    (0, 3, "저장 경로를 만들거나 열 수 없습니다"),
    (errno.EACCES, 32, "다른 프로그램이 촬영 파일 또는 폴더를 사용"),
    (errno.EIO, None, "저장 중 운영체제 오류"),
])
def test_storage_failure_reports_the_actual_destination_and_cause_without_fallback(
    tmp_path, payload, monkeypatch, error_number, windows_code, reason,
):
    directory = tmp_path / "계정 폴더" / "Virtual_Environment_Image"
    store = CaptureStore(directory)
    original_mkdir = Path.mkdir
    error = OSError(error_number, "raw diagnostic that must not leak")
    if windows_code is not None:
        error.winerror = windows_code

    def fail_destination(path, *args, **kwargs):
        if path == directory:
            raise error
        return original_mkdir(path, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "mkdir", fail_destination)
        failure = expect_error(500, lambda: store.save(payload))
    assert reason in str(failure)
    assert str(directory) in str(failure)
    assert "raw diagnostic" not in str(failure)
    assert store.root == directory
    assert list(tmp_path.iterdir()) == []


def test_relative_capture_directory_is_rejected():
    with pytest.raises(ValueError, match="절대 경로"):
        CaptureStore(Path("relative/captures"))


@pytest.mark.parametrize("account", ["aica_", "다른 PC 계정"])
def test_windows_default_uses_current_account_and_preserves_explicit_directory(tmp_path, monkeypatch, account):
    home = tmp_path / account
    home.mkdir()
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    monkeypatch.setattr(capture, "os", SimpleNamespace(name="nt"))
    expected = home / "Virtual_Environment_Image"
    store = CaptureStore()
    assert store.root == expected
    assert store.info()["directory"] == str(expected)
    assert store.info()["available"] is True
    assert not expected.exists(), "reading configuration must not create a folder"
    explicit = tmp_path / "explicit capture folder"
    assert CaptureStore(explicit).root == explicit
    assert not explicit.exists()


def test_windows_default_saves_then_opens_the_same_current_account_folder(tmp_path, monkeypatch, payload, png_bytes):
    home = tmp_path / "aica_"
    home.mkdir()
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    # Only the Windows desktop launch is replaced; PNG/JSON creation uses the real filesystem.
    opened = []
    monkeypatch.setattr(capture, "os", SimpleNamespace(
        name="nt", fsync=os.fsync, startfile=lambda *args: opened.append(args),
    ))
    store = CaptureStore()
    assert opened == []
    first = store.save(payload)
    second = CaptureStore().save(payload)
    folder = home / "Virtual_Environment_Image" / "GCTV3"
    assert first["filename"] == "GCTV3_1.png"
    assert second["filename"] == "GCTV3_2.png"
    assert (folder / first["filename"]).read_bytes() == png_bytes
    assert (folder / second["filename"]).read_bytes() == png_bytes
    assert json.loads((folder / "GCTV3_2.json").read_text(encoding="utf-8"))["gctv_number"] == 3
    assert store.open_folder({"gctv_number": 3})["directory"] == str(folder)
    assert opened == [(str(folder), "explore")]
    assert list(home.iterdir()) == [folder.parent]


def test_capture_store_rejects_effective_root_inside_repository(tmp_path):
    repository = Path(capture.__file__).resolve().parents[1]
    link = tmp_path / "checkout-link"
    link.symlink_to(repository, target_is_directory=True)
    for directory in (repository, repository / "captures", link / "captures"):
        with pytest.raises(ValueError, match="저장소 밖"):
            CaptureStore(directory)


@pytest.mark.skipif(os.name == "nt", reason="Windows intentionally has a configured default directory")
def test_cloud_default_does_not_claim_to_write_to_the_users_windows_pc(payload):
    store = CaptureStore()
    assert store.info()["available"] is False
    assert store.info()["directory"] == capture.DEFAULT_WINDOWS_ROOT
    expect_error(503, lambda: store.save(payload))


@pytest.fixture
def folder_opener(monkeypatch):
    calls = []
    monkeypatch.setattr(capture, "os", SimpleNamespace(name="nt", startfile=lambda *args: calls.append(args)))
    return calls


def test_open_folder_opens_only_the_selected_existing_gctv_directory(tmp_path, folder_opener):
    directory = tmp_path / "한글 계정" / "촬영 저장"
    folder = directory / "GCTV14"
    folder.mkdir(parents=True)
    existing = folder / "GCTV14_1.png"
    existing.write_bytes(b"preserved")
    store = CaptureStore(directory)
    assert store.info()["available"] is True
    assert folder_opener == [], "availability queries never launch a desktop application"
    assert store.open_folder({"gctv_number": 14}) == {
        "opened": True, "gctv_number": 14, "directory": str(folder),
    }
    assert folder_opener == [(str(folder), "explore")]
    assert existing.read_bytes() == b"preserved"
    assert list(directory.iterdir()) == [folder]


@pytest.mark.parametrize("payload", [
    None, [], {}, {"gctv_number": True}, {"gctv_number": 0}, {"gctv_number": 1000000},
    {"gctv_number": 1.5}, {"gctv_number": "../outside"},
    {"gctv_number": 3, "path": "C:\\Windows"},
    {"gctv_number": 3, "directory": "file:///outside"},
])
def test_open_folder_rejects_extra_paths_and_invalid_numbers(tmp_path, folder_opener, payload):
    expect_error(400, lambda: CaptureStore(tmp_path / "captures").open_folder(payload))
    assert folder_opener == []
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize("existing_file", [False, True])
def test_open_folder_missing_directory_does_not_create_it(tmp_path, folder_opener, existing_file):
    directory = tmp_path / "captures"
    folder = directory / "GCTV3"
    if existing_file:
        directory.mkdir()
        folder.write_text("preserved", encoding="utf-8")
    failure = expect_error(404, lambda: CaptureStore(directory).open_folder({"gctv_number": 3}))
    assert "먼저 저장" in str(failure)
    assert str(folder) in str(failure)
    assert folder_opener == []
    if existing_file:
        assert folder.read_text(encoding="utf-8") == "preserved"
    else:
        assert not directory.exists()


@pytest.mark.parametrize("link_kind", ["root", "child-outside", "child-inside"])
def test_open_folder_rejects_changed_root_and_redirected_gctv_folders(tmp_path, folder_opener, link_kind):
    directory, outside = tmp_path / "captures", tmp_path / "outside"
    directory.mkdir(); outside.mkdir()
    store = CaptureStore(directory)
    if link_kind == "root":
        directory.rmdir()
        directory.symlink_to(outside, target_is_directory=True)
    elif link_kind == "child-outside":
        (directory / "GCTV3").symlink_to(outside, target_is_directory=True)
    else:
        (directory / "GCTV4").mkdir()
        (directory / "GCTV3").symlink_to(directory / "GCTV4", target_is_directory=True)
    expect_error(403, lambda: store.open_folder({"gctv_number": 3}))
    assert folder_opener == []
    assert list(outside.iterdir()) == []


def test_open_folder_os_failure_keeps_files_and_reports_the_selected_folder(tmp_path, monkeypatch):
    folder = tmp_path / "GCTV3"
    folder.mkdir()
    existing = folder / "GCTV3_1.png"
    existing.write_bytes(b"preserved")

    def fail_open(*args):
        raise PermissionError("raw operating system detail")

    monkeypatch.setattr(capture, "os", SimpleNamespace(name="nt", startfile=fail_open))
    failure = expect_error(500, lambda: CaptureStore(tmp_path).open_folder({"gctv_number": 3}))
    assert "Windows 탐색기" in str(failure)
    assert str(folder) in str(failure)
    assert "raw operating" not in str(failure)
    assert existing.read_bytes() == b"preserved"


@pytest.mark.skipif(os.name == "nt", reason="Linux cannot open the user's Windows Explorer")
def test_cloud_open_folder_is_explicitly_unsupported_and_creates_nothing(tmp_path):
    directory = tmp_path / "captures"
    failure = expect_error(501, lambda: CaptureStore(directory).open_folder({"gctv_number": 3}))
    assert "Windows PC" in str(failure)
    assert not directory.exists()
