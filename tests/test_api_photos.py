"""사진 API의 입력·인증 경계. 생성 이미지이며 현장 자료 검증을 대신하지 않는다."""
from __future__ import annotations

import io
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from firelane_api.app import create_app
from firelane_api.features.photos import load_camera_ids, parse_metadata, router, write_router
from firelane_api.storage import ObjectStorage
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
