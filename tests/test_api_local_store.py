"""로컬 시연용 폴더 저장소와 로컬 저장 설정을 DB·AWS 없이 확인한다(DECISIONS §318).

임시 폴더만 쓴다. 장부·실패 보상과 함께 도는 실제 흐름은 tests/test_api_postgres.py가 확인한다.
이 검사의 통과를 S3 검증으로 보지 않는다.
"""
from __future__ import annotations

import hashlib
import io
import json
from datetime import UTC, datetime, timedelta

import pytest
from PIL import Image

from firelane_api import storage_config
from firelane_api.auth import Principal, RequestContext
from firelane_api.errors import ApiError
from firelane_api.local_store import MARKER_NAME, LocalObjectStore
from firelane_api.storage import READ_CHUNK_BYTES, StorageUnavailable

KEY = "real/photo/" + "a" * 32


def png(color=(1, 2, 3), size=(8, 6)) -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", size, color).save(buffer, format="PNG")
    return buffer.getvalue()


def put(store, key=KEY, content=None, media_type="image/png"):
    content = png() if content is None else content
    return store.put(key, content, media_type=media_type, sha256=hashlib.sha256(content).hexdigest())


def marked(folder):
    """설정할 때 한 번 만드는 표시 파일을 둔 사진 폴더."""
    folder.mkdir(exist_ok=True)
    (folder / MARKER_NAME).touch()
    return folder


def test_round_trip_places_the_file_at_the_server_key(tmp_path):
    store = LocalObjectStore(marked(tmp_path))
    content = png()
    assert put(store, content=content) is None  # 버전 관리 없음
    assert (tmp_path / "real" / "photo" / ("a" * 32)).read_bytes() == content
    stat = store.stat(KEY)
    assert (stat.size_bytes, stat.sha256, stat.media_type, stat.version_id) == (
        len(content), hashlib.sha256(content).hexdigest(), "image/png", None)
    opened = store.open(KEY)
    assert opened.stat == stat and b"".join(opened.chunks) == content
    store.delete(KEY)
    assert store.stat(KEY) is None and store.open(KEY) is None
    store.delete(KEY)  # 없는 객체를 지워도 성공이다


def test_large_file_is_measured_and_streamed_in_chunks(tmp_path):
    store = LocalObjectStore(marked(tmp_path))
    noise = bytes(range(256)) * (READ_CHUNK_BYTES // 128)
    content = png(size=(4, 4)) + noise  # PNG 표식 뒤에 큰 꼬리
    put(store, content=content)
    opened = store.open(KEY)
    parts = list(opened.chunks)
    assert len(parts) > 1 and b"".join(parts) == content
    assert opened.stat.sha256 == hashlib.sha256(content).hexdigest()


def test_closing_without_reading_releases_the_file(tmp_path):
    store = LocalObjectStore(marked(tmp_path))
    put(store)
    store.open(KEY).close()
    store.delete(KEY)  # Windows에서도 열린 핸들이 남아 있으면 지워지지 않는다
    assert store.stat(KEY) is None


def test_existing_key_is_never_overwritten(tmp_path):
    store = LocalObjectStore(marked(tmp_path))
    put(store)
    with pytest.raises(StorageUnavailable) as caught:
        put(store, content=png((9, 9, 9)))
    assert caught.value.reason == "already_exists"
    assert store.stat(KEY).sha256 == hashlib.sha256(png()).hexdigest()


def test_checksum_mismatch_writes_nothing(tmp_path):
    store = LocalObjectStore(marked(tmp_path))
    with pytest.raises(StorageUnavailable) as caught:
        store.put(KEY, png(), media_type="image/png", sha256="0" * 64)
    assert caught.value.reason == "checksum_mismatch"
    assert store.stat(KEY) is None


@pytest.mark.parametrize("key", [
    "real/photo/../../outside", "real/photo/IMG_4777.jpg", "other/photo/" + "a" * 32,
    "/real/photo/" + "a" * 32, "real\\photo\\" + "a" * 32, "real/photo/" + "A" * 32,
])
def test_only_server_issued_keys_map_to_files(tmp_path, key):
    store = LocalObjectStore(marked(tmp_path))
    with pytest.raises(ValueError):
        put(store, key=key)
    assert [path.name for path in tmp_path.iterdir()] == [MARKER_NAME]


def test_specific_versions_do_not_exist_without_versioning(tmp_path):
    store = LocalObjectStore(marked(tmp_path))
    put(store)
    assert store.stat(KEY, version_id="v1") is None
    assert store.open(KEY, version_id="v1") is None
    store.delete(KEY, version_id="v1")
    assert store.stat(KEY) is not None


def test_media_type_comes_from_the_stored_bytes(tmp_path):
    store = LocalObjectStore(marked(tmp_path))
    manifest = "simulation/manifest/" + "b" * 32
    store.put(manifest, b"{}", media_type="application/json", sha256=hashlib.sha256(b"{}").hexdigest())
    assert store.stat(manifest).media_type == "application/json"
    fake = "real/photo/" + "c" * 32
    store.put(fake, b"not an image", media_type="image/png",
              sha256=hashlib.sha256(b"not an image").hexdigest())
    # 형식이 다르면 ObjectWriter의 저장 뒤 확인이 실패해 장부에 linked로 바뀌지 않는다.
    assert store.stat(fake).media_type is None


def test_readiness_needs_the_marked_writable_folder(tmp_path):
    folder = marked(tmp_path / "objects")
    store = LocalObjectStore(folder)
    assert store.check_bucket() == "ready"
    (folder / MARKER_NAME).unlink()
    with pytest.raises(StorageUnavailable):
        store.check_bucket()
    folder.rmdir()
    with pytest.raises(StorageUnavailable):
        store.check_bucket()


@pytest.mark.parametrize("root", ["relative/objects", None])
def test_root_must_be_an_existing_absolute_folder(tmp_path, root):
    with pytest.raises(ValueError):
        LocalObjectStore(root if root else tmp_path / "missing")


def test_folder_without_the_marker_is_refused(tmp_path):
    # 경로 오타로 Docker Desktop이 새로 만든 빈 폴더와 같은 상태다(#317 검토).
    with pytest.raises(ValueError, match="marker"):
        LocalObjectStore(tmp_path)
    (tmp_path / MARKER_NAME).mkdir()  # 같은 이름의 폴더는 표시 파일이 아니다
    with pytest.raises(ValueError, match="marker"):
        LocalObjectStore(tmp_path)


# ── 로컬 저장 설정 ─────────────────────────────────────────────────────


def no_db():
    pytest.fail("설정 검사에서 실제 DB 연결")


def write_settings(tmp_path, **changes):
    # 크기는 이 시험의 조건이며 운영 기본값이 아니다.
    settings = {"backend": "local", "root": str(tmp_path / "objects"),
                "max_bytes": {"photo": 4096, "manifest": 64}, **changes}
    path = tmp_path / "storage.local.json"
    path.write_text(json.dumps(settings), encoding="utf-8")
    return path


def operator(dataset="real"):
    return RequestContext(Principal(
        actor_id="synthetic-operator", role="operator", datasets=frozenset({"real", "simulation"}),
        expires_at=datetime.now(UTC) + timedelta(hours=1), token_id="synthetic-token",
    ), dataset)


def test_local_settings_connect_the_folder_store_without_aws(tmp_path, monkeypatch):
    monkeypatch.setattr(storage_config, "s3_client_from_environment",
                        lambda **_: pytest.fail("로컬 설정으로 AWS 클라이언트 생성"))
    marked(tmp_path / "objects")
    storage = storage_config.load_object_storage(write_settings(tmp_path), no_db)
    assert isinstance(storage.store, LocalObjectStore)
    assert storage.store.check_bucket() == "ready"
    assert storage.prepare_manifest(operator(), b"{}").size_bytes == 2


def test_local_photos_follow_the_same_privacy_switch(tmp_path):
    marked(tmp_path / "objects")
    closed = storage_config.load_object_storage(write_settings(tmp_path), no_db)
    with pytest.raises(ApiError) as caught:
        closed.prepare_photo(operator(), png(), masking_status="masked", privacy_review_ref="r")
    assert (caught.value.code, caught.value.status_code) == ("policy_unresolved", 409)
    trial = storage_config.load_object_storage(
        write_settings(tmp_path, privacy_review="trial_accept_all"), no_db)
    for dataset in ("real", "simulation"):
        prepared = trial.prepare_photo(operator(dataset), png(), masking_status="not_required",
                                       privacy_review_ref="trial-photo")
        assert prepared.sha256 == hashlib.sha256(png()).hexdigest()


@pytest.mark.parametrize("changes", [
    {"root": "relative/objects"},
    {"backend": "s3"},
    {"max_bytes": {"photo": 1}},
    {"max_bytes": {"photo": None, "manifest": None}},
    {"privacy_review": "accept_everything"},
    {"bucket": "not-allowed-here"},
])
def test_incomplete_local_settings_fail_without_detail(tmp_path, changes):
    with pytest.raises(ValueError, match=r"^Local storage settings are invalid$"):
        storage_config.load_object_storage(write_settings(tmp_path, **changes), no_db)


def test_missing_folder_stops_startup(tmp_path):
    with pytest.raises(ValueError):
        storage_config.load_object_storage(write_settings(tmp_path), no_db)


def test_unmarked_folder_stops_startup(tmp_path):
    (tmp_path / "objects").mkdir()  # 폴더는 있지만 표시 파일이 없다
    with pytest.raises(ValueError):
        storage_config.load_object_storage(write_settings(tmp_path), no_db)


def test_example_is_the_trial_setting_for_the_compose_folder():
    from pathlib import Path

    root = Path(__file__).resolve().parents[1]
    example = json.loads((root / "infra/api/storage.local.example.json").read_text(encoding="utf-8"))
    assert example["backend"] == "local" and example["privacy_review"] == "trial_accept_all"
    assert example["root"] == "/var/lib/firelane/objects"  # compose.local-storage.yml의 연결 위치
    assert example["max_bytes"] == {"photo": None, "manifest": None}  # 운영자가 정한다
    compose = (root / "infra/api/compose.local-storage.yml").read_text(encoding="utf-8")
    assert "target: /var/lib/firelane/objects" in compose
