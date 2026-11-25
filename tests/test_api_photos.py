"""사진 API의 입력·인증 경계. 생성 이미지이며 현장 자료 검증을 대신하지 않는다."""
from __future__ import annotations

import hashlib
import io
import json
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import Mock

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from firelane_api.app import create_app
from firelane_api.features.photos import (
    REAL_CAMERA_SITES_NAME,
    load_camera_ids,
    load_real_camera_ids,
    parse_metadata,
    router,
    write_router,
)
from firelane_api.storage import ObjectStorage, StorageUnavailable
from firelane_api.testing import MemoryObjectStore
from tests.test_api_postgres import HTTP_HEADERS, operator_registry

CAMERA_ID = "CCTV-bb4556ad6cd45db78cdcbecacce7bc1c"
METADATA = {
    "road_segment_id": "road-photo-test", "camera_id": CAMERA_ID, "source_kind": "field_photo",
    "label": "시험 사진", "captured_at": None, "captured_date": "2026-10-23",
    "masking_status": "not_required", "privacy_review_ref": "synthetic-test-only",
}


def image_bytes(*, color="red", size=(8, 6), orientation=None):
    buffer = io.BytesIO()
    exif = Image.Exif()
    if orientation is not None:
        exif[274] = orientation
    Image.new("RGB", size, color).save(buffer, format="PNG", exif=exif)
    return buffer.getvalue()


@pytest.fixture
def client():
    storage = ObjectStorage(store=MemoryObjectStore(), connection_factory=lambda: None,
                            max_bytes={"photo": 1024, "manifest": 1024},
                            privacy_verifier=lambda *_: True)
    app = create_app(token_registry=operator_registry(), object_storage=storage,
                     feature_routers=[router, write_router])
    app.state.photo_max_pixels = 48
    app.state.photo_camera_ids = frozenset({CAMERA_ID})
    with TestClient(app) as result:
        yield result


def upload(client, metadata=None, content=None, *, headers=None):
    return client.post("/api/v1/photos", headers=HTTP_HEADERS if headers is None else headers,
                       data={"metadata": json.dumps(METADATA if metadata is None else metadata)},
                       files={"file": ("synthetic.png", image_bytes() if content is None else content,
                                       "image/png")})


def test_real_camera_catalog():
    ids = load_camera_ids(Path(__file__).resolve().parents[1] / "web/data/cctv.geojson")
    assert CAMERA_ID in ids
    assert "not-a-camera" not in ids


def test_real_added_sites_are_separate_from_the_public_catalog(tmp_path):
    web = Path(__file__).resolve().parents[1] / "web"
    added = load_real_camera_ids(web / REAL_CAMERA_SITES_NAME)
    assert "CCTV-b2353ec753b15bbb98ab7609644b2641" in added
    assert not added & load_camera_ids(web / "data/cctv.geojson")
    assert load_real_camera_ids(tmp_path / "missing.geojson") == frozenset()
    empty = tmp_path / "empty.geojson"
    empty.write_text('{"type":"FeatureCollection","features":[]}', encoding="utf-8")
    assert load_real_camera_ids(empty) == frozenset()
    empty.write_text('{"features":[{"properties":{}}]}', encoding="utf-8")
    with pytest.raises(ValueError):
        load_real_camera_ids(empty)


def test_team_added_site_is_accepted_in_both_datasets_without_mixing_photos(client, monkeypatch):
    from firelane_api.auth import resolve_context
    from firelane_api.features import photos

    added = "CCTV-b2353ec753b15bbb98ab7609644b2641"
    query = {"camera_id": added}
    simulation = {**HTTP_HEADERS, "X-Dataset-Id": "simulation"}

    def camera_rejected(response):
        return response.status_code == 422 and "metadata.camera_id" in response.json()["error"].get("fields", {})

    # 추가 파일을 연결하지 않은 서버는 두 데이터셋 모두 대장 밖 ID를 거절한다.
    for request_headers in (HTTP_HEADERS, simulation):
        assert camera_rejected(client.get("/api/v1/photos", headers=request_headers, params=query))
    client.app.state.real_camera_ids = frozenset({added})
    real_metadata = {**METADATA, "camera_id": added}
    simulation_metadata = {**real_metadata, "source_kind": "simulation",
                           "scenario_id": "scenario-added-site", "scene_version": "scene-current"}
    # 실제 요청 경로에서 지점 검사를 통과하고 사진 형식 검사까지 도달한다. DB 저장은 실행하지 않는다.
    assert upload(client, real_metadata, content=b"not a photo").status_code == 415
    assert upload(client, simulation_metadata, content=b"not a photo", headers=simulation).status_code == 415
    assert upload(client, real_metadata, headers=simulation).status_code == 422
    assert upload(client, simulation_metadata).status_code == 422
    no_scenario = {**simulation_metadata, "scenario_id": None}
    assert upload(client, no_scenario, headers=simulation).status_code == 422

    observed = []

    class ReadTx:
        def __init__(self, context):
            self.context = context

        def table(self, name):
            from psycopg import sql
            return sql.Identifier(self.context.schema_name, name)

        def execute(self, statement, params):
            observed.append((self.context.schema_name, statement.as_string(), params))
            return self

        def fetchall(self):
            return []

    # DB 조회만 대역. 실제 camera_id·scenario_id 필터와 데이터셋 선택을 검증한다.
    monkeypatch.setattr(photos, "read_scoped", lambda request, query: query(ReadTx(resolve_context(request))))
    assert client.get("/api/v1/photos", headers=HTTP_HEADERS, params=query).status_code == 200
    assert client.get("/api/v1/photos", headers=simulation,
                      params={**query, "scenario_id": "scenario-added-site"}).status_code == 200
    assert observed[0][0] == "real" and added in observed[0][2]
    assert observed[1][0] == "simulation" and added in observed[1][2]
    assert '"simulation"."photo"' in observed[1][1]
    assert 'scenario_id = %s' in observed[1][1] and "scenario-added-site" in observed[1][2]
    assert client.get("/api/v1/photos", headers=HTTP_HEADERS,
                      params={**query, "scenario_id": "scenario-added-site"}).status_code == 422


def test_captured_date_does_not_invent_midnight():
    body = parse_metadata(json.dumps(METADATA))
    assert body.captured_at is None
    assert body.captured_date.isoformat() == "2026-10-23"


@pytest.mark.parametrize("change", [
    {"camera_id": "unknown"}, {"source_kind": "simulation"}, {"label": "x" * 2001},
    {"captured_at": "2026-10-23T12:00:00+09:00"}, {"captured_date": "2026-02-30"},
    {"captured_date": 12345}, {"captured_date": "20261023"},
    {"captured_at": "2026-10-22T00:00:00Z"}, {"actor_id": "client-injected"},
])
def test_metadata_rejected_before_storage(client, change):
    response = upload(client, {**METADATA, **change})
    assert response.status_code == 422, response.text
    assert response.json()["error"]["code"] == "invalid_input"


@pytest.mark.parametrize("raw", ["{", "[]", '{"label":"a","label":"b"}', '{"label":NaN}'])
def test_malformed_metadata(client, raw):
    response = client.post("/api/v1/photos", headers=HTTP_HEADERS, data={"metadata": raw},
                           files={"file": ("test.png", image_bytes(), "image/png")})
    assert response.status_code == 400


def test_real_content_and_limits(client):
    assert upload(client, content=b"not a photo").status_code == 415
    assert upload(client, content=b"x" * 1025).status_code == 413
    assert upload(client, content=image_bytes(size=(9, 6))).status_code == 413
    assert upload(client, content=image_bytes(orientation=9)).status_code == 422


def test_authentication_and_idempotency_required_before_upload(client):
    assert upload(client, headers={}).status_code == 401
    headers = {key: value for key, value in HTTP_HEADERS.items() if key != "Idempotency-Key"}
    assert upload(client, headers=headers).status_code == 400
    assert upload(client, headers={**HTTP_HEADERS, "X-Dataset-Id": "not-a-dataset"}).status_code == 403
    assert upload(client, headers={**HTTP_HEADERS, "X-Dataset-Id": "simulation"}).status_code == 422


@pytest.mark.parametrize("version", [None, True, "1", 0])
def test_update_requires_strict_positive_version(client, version):
    response = client.put("/api/v1/photos/photo-test", headers=HTTP_HEADERS,
                          data={"metadata": json.dumps({**METADATA, "expected_version": version})})
    assert response.status_code == 422


@pytest.mark.parametrize("source", ["https://outside.test/p.jpg", "../photo.jpg",
                                    "assets/demo/cctv/photo-4777.jpg?token=x",
                                    "assets/demo/cctv/../photo.jpg", "assets/demo/cctv/photo-4777.jpg"])
def test_source_reference_rejects_unknown_paths_and_other_camera(client, source):
    response = upload(client, {**METADATA, "source_photo_ref": source})
    assert response.status_code == 422
    assert response.json()["error"]["fields"]["metadata.source_photo_ref"]


def test_source_reference_requires_registered_camera(client):
    response = upload(client, {**METADATA, "camera_id": None,
                               "source_photo_ref": "assets/demo/cctv/missing.jpg"})
    assert response.status_code == 422


def test_frame_comparison_uses_two_scoped_versions_and_distinguishes_measure_from_change(client, monkeypatch):
    from firelane_api.features import photos

    pixels = np.random.default_rng(31).integers(60, 175, (220, 480, 3), dtype=np.uint8)
    files, rows = {}, {}
    for name in ("first", "second", "third"):
        buffer = io.BytesIO()
        Image.fromarray(pixels).save(buffer, "PNG")
        files[name] = buffer.getvalue()
        rows[name] = {**METADATA, "id": name, "object_key": name, "scenario_id": None,
                      "version": 1, "storage_status": "available", "image_width": 480,
                      "image_height": 220, "image_orientation": 1, "size_bytes": len(files[name]),
                      "media_type": "image/png", "sha256": hashlib.sha256(files[name]).hexdigest()}
        pixels[80:140, 120:230] = [38, 45, 63]
        if name == "second":
            pixels[10, 10, 0] ^= 1  # 세 번째 사진의 바이트는 다르지만 화면의 변화는 없다.
    # DB 조회·객체 장부만 대역이다. 요청 권한·사진 검증·프레임 비교기는 실제 경로다.
    monkeypatch.setattr(photos, "read_scoped", lambda request, query: query("real"))
    monkeypatch.setattr(photos, "get_photo", lambda tx, key: rows[key] if tx == "real" else None)

    def read(dataset, key, *, expected_kind, expected_photo_size):
        assert (dataset, expected_kind) == ("real", "photo")
        assert expected_photo_size == rows[key]["size_bytes"]
        return files[key]

    monkeypatch.setattr(client.app.state.object_storage, "read_linked", read)
    client.app.state.photo_max_pixels = 220 * 480
    path = "/api/v1/photos/third/frame-comparison"
    params = {"reference_photo_id": "first", "reference_version": 1, "current_version": 1}

    def compare(current="third", **extra):
        return client.get(f"/api/v1/photos/{current}/frame-comparison", headers=HTTP_HEADERS, params={**params, **extra})

    assert client.get(path, params=params).status_code == 401
    assert compare(reference_version=2).status_code == 409
    assert compare("second").json()["comparison"] == "changed"
    assert compare().json() == {"reference_photo_id": "first", "reference_version": 1, "photo_id": "third",
                                "version": 1, "comparison": "changed"}
    assert files["second"] != files["third"]
    assert compare(reference_photo_id="second").json()["comparison"] == "unchanged"
    rows["first"]["masking_status"] = "unchecked"
    assert compare().json()["comparison"] == "unavailable"
    rows["first"]["masking_status"] = "masked"
    rows["first"]["camera_id"] = "other"
    assert compare().json()["comparison"] == "unavailable"
    rows["first"]["camera_id"] = CAMERA_ID
    files["first"] = b"damaged"
    assert compare().json()["comparison"] == "unavailable"


def test_frame_comparison_work_limit_includes_fixed_width_upscaling():
    from firelane_api.analysis_runtime import compare_frames

    thin = image_bytes(size=(2, 500))
    assert compare_frames(thin, thin, max_work_pixels=10_000)["code"] == "comparison_unavailable"


def test_frame_comparison_checks_linked_photo_size_and_dataset_before_object_read(monkeypatch):
    store = MemoryObjectStore()
    storage = ObjectStorage(store=store, connection_factory=lambda: None,
                            max_bytes={"photo": 32, "manifest": 32})
    key = "real/photo/" + "a" * 32
    cursor = Mock()
    cursor.fetchone.return_value = ("linked", None, "image/png", 100, "0" * 64)
    monkeypatch.setattr(storage, "_ledger", lambda: nullcontext(cursor))
    opener = Mock(side_effect=AssertionError("unexpected object read"))
    monkeypatch.setattr(store, "open", opener)
    for expected in (100, 32):
        with pytest.raises(StorageUnavailable, match="photo_size_mismatch"):
            storage.read_linked("real", key, expected_kind="photo", expected_photo_size=expected)
    with pytest.raises(ValueError, match="dataset"):
        storage.read_linked("simulation", key, expected_kind="photo", expected_photo_size=32)
    opener.assert_not_called()
