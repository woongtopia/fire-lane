"""3D 시나리오 보관 API의 입력·인증 경계. 합성 장면/PNG이며 GPU 검수가 아니다."""
from __future__ import annotations

import copy
import io
import json

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from firelane_api.app import create_app
from firelane_api.auth import TokenRegistry
from firelane_api.features.scenarios import read_router, write_router
from firelane_api.storage import ObjectStorage
from firelane_api.testing import MemoryObjectStore
from tests.test_api_auth import token_entry
from tests.test_api_postgres import HTTP_HEADERS, operator_registry

HEADERS = {**HTTP_HEADERS, "X-Dataset-Id": "simulation"}
DOCUMENT_LIMIT = 2 * 1024 * 1024
THUMBNAIL_LIMIT = 512 * 1024


def scenario_document():
    """기존 브라우저 scenario-session v1이 내보내는 최소 재현 장면."""
    return {
        "format": "firelane.scene3d-scenario", "version": 1,
        "scene_fingerprint": "a" * 64, "saved_at": "2026-10-29T01:02:03.000Z",
        "placements": [{"id": "trial-obstacle-1", "center_m": [4, 5], "heading_deg": 20,
                        "dimensions_m": {"length": 2, "width": 2, "height": 2}}],
        "virtual_cameras": [{"id": "virtual-cctv-test-105", "number": 105, "display_number": 1,
                             "position": [8, 9], "heading_deg": 60, "session_id": "test"}],
        "environment": {"appearance": "realistic", "period": "evening", "weather": {
            "weather": {"mode": "snow", "strength": 0.5, "phase_s": 1.25},
            "preferredStrength": 0.5, "animated": False}},
        "view": {"mode": "perspective", "position": [12, 20, 15], "target": [4, 0, 5],
                 "up": [0, 1, 0]},
        "faults": [{"site_id": "gis-cctv-site-3", "direction_id": "direction-3-1",
                    "mode": "lens_obscured"}],
        "selection": {"direction_id": "direction-3-1", "object_id": "trial-obstacle-1"},
        "panels": {"sidebar_collapsed": True, "top_collapsed": False,
                   "preview_collapsed": False, "objects_open": True},
    }


def thumbnail(*, size=(16, 9), fmt="PNG", color="gray"):
    output = io.BytesIO()
    Image.new("RGB", size, color).save(output, format=fmt)
    return output.getvalue()


def upload(client, *, document=None, content=None, headers=None, key=None):
    raw = (document if isinstance(document, bytes) else
           json.dumps(scenario_document() if document is None else document,
                      ensure_ascii=False).encode("utf-8"))
    request_headers = dict(HEADERS if headers is None else headers)
    if key is not None:
        request_headers["Idempotency-Key"] = key
    return client.post("/api/v1/scenarios", headers=request_headers, files={
        "document": ("private-scene.json", raw, "application/json"),
        "thumbnail": ("private-preview.png", thumbnail() if content is None else content, "image/png"),
    })


@pytest.fixture
def client():
    store = MemoryObjectStore()
    storage = ObjectStorage(store=store, connection_factory=lambda: None,
                            max_bytes={"photo": 2 * THUMBNAIL_LIMIT, "manifest": DOCUMENT_LIMIT},
                            privacy_verifier=lambda *_: True)
    app = create_app(token_registry=operator_registry(), object_storage=storage,
                     feature_routers=[read_router, write_router])
    with TestClient(app) as result:
        yield result
    assert not store.objects, "DB 미설정 검사는 실제 저장 성공을 만들지 않는다."


def test_valid_scene_requires_actual_database_and_preserves_shared_error_shape(client):
    response = upload(client)
    assert response.status_code == 503, response.text
    error = response.json()["error"]
    assert error["code"] == "dependency_unavailable"
    assert error["request_id"] == response.headers["x-request-id"]
    assert "private-scene" not in response.text


def test_authentication_dataset_and_idempotency_are_checked(client):
    assert upload(client, headers={}).status_code == 401
    assert upload(client, headers={**HEADERS, "X-Dataset-Id": "unknown"}).status_code == 403
    assert upload(client, headers=HTTP_HEADERS).status_code == 403
    no_key = {key: value for key, value in HEADERS.items() if key != "Idempotency-Key"}
    assert upload(client, headers=no_key).status_code == 400
    assert client.get("/api/v1/scenarios", headers={}).status_code == 401


def test_viewer_can_read_but_cannot_save():
    registry = TokenRegistry.from_config({"tokens": [token_entry(datasets=["simulation"])]})
    app = create_app(token_registry=registry, feature_routers=[read_router, write_router])
    headers = {**HEADERS, "Authorization": "Bearer synthetic-viewer"}
    with TestClient(app) as client:
        assert upload(client, headers=headers).status_code == 403
        assert client.get("/api/v1/scenarios", headers=headers).status_code == 503


@pytest.mark.parametrize("change", [
    {"format": "other"}, {"version": 2}, {"version": True},
    {"scene_fingerprint": "not-a-fingerprint"}, {"saved_at": "not-a-date"},
    {"placements": {}}, {"virtual_cameras": [None]}, {"faults": [{}] * 1001},
    {"environment": []}, {"view": None}, {"selection": None}, {"panels": None},
    {"token": "synthetic-must-not-save"}, {"apiBase": "https://secret.invalid"},
])
def test_invalid_or_injected_document_is_rejected(client, change):
    response = upload(client, document={**scenario_document(), **change})
    assert response.status_code == 422, response.text
    assert response.json()["error"]["code"] == "invalid_input"
    assert "synthetic-must-not-save" not in response.text


@pytest.mark.parametrize("field", ["environment", "view", "selection", "panels"])
def test_nested_credentials_are_not_persisted(client, field):
    document = scenario_document()
    document[field]["token"] = "synthetic-must-not-save"
    response = upload(client, document=document)
    assert response.status_code == 422, response.text
    assert "synthetic-must-not-save" not in response.text


@pytest.mark.parametrize("field", ["period", "appearance", "mode"])
def test_container_values_in_environment_return_validation_error(client, field):
    document = scenario_document()
    if field == "mode":
        document["environment"]["weather"]["weather"][field] = {}
    else:
        document["environment"][field] = []
    response = upload(client, document=document)
    assert response.status_code == 422, response.text
    assert response.json()["error"]["code"] == "invalid_input"


@pytest.mark.parametrize("invalid_field", ["nested_nul", "naive_saved_at"])
def test_database_incompatible_text_and_naive_timestamp_are_rejected(client, invalid_field):
    document = scenario_document()
    if invalid_field == "nested_nul":
        document["placements"][0]["label"] = "bad\u0000label"
    else:
        document["saved_at"] = "2026-10-29+00:00"
    response = upload(client, document=document)
    assert response.status_code == 422, response.text
    assert response.json()["error"]["code"] == "invalid_input"


@pytest.mark.parametrize("raw", [b"{", b"[]", b"null", b'{"version":1,"version":2}',
                                  b'{"version":NaN}', b"\xff"])
def test_malformed_document_never_reaches_storage(client, raw):
    response = upload(client, document=raw)
    assert response.status_code in {400, 422}, response.text
    assert response.json()["error"]["code"] in {"malformed_request", "invalid_input"}


def test_upload_boundaries_and_real_image_type(client):
    assert upload(client, document=b" " * (DOCUMENT_LIMIT + 1)).status_code == 413
    assert upload(client, content=b"x" * (THUMBNAIL_LIMIT + 1)).status_code == 413
    assert upload(client, content=b"not-a-png").status_code == 415
    assert upload(client, content=thumbnail(fmt="JPEG")).status_code == 415
    assert upload(client, content=thumbnail(size=(641, 2))).status_code == 413
    assert upload(client, content=thumbnail(size=(2, 641))).status_code == 413
    assert upload(client, content=thumbnail(size=(640, 640))).status_code == 503


@pytest.mark.parametrize("query", ["limit=0", "limit=101", "limit=word", "cursor=%%%",
                                    "cursor=", "cursor=MQ==junk"])
def test_invalid_pagination_does_not_read_database(client, query):
    response = client.get(f"/api/v1/scenarios?{query}", headers=HEADERS)
    assert response.status_code in {400, 422}, response.text


def test_missing_multipart_parts_and_no_update_surface(client):
    response = client.post("/api/v1/scenarios", headers=HEADERS,
                           files={"thumbnail": ("preview.png", thumbnail(), "image/png")})
    assert response.status_code == 422
    # 삭제 경로는 있지만 수정(PUT)은 제공하지 않는다.
    assert client.put("/api/v1/scenarios/scenario-unknown", headers=HEADERS, json={}).status_code == 405


# ── 가상 CCTV·삭제(09 §2.1)의 DB 없는 경계 ───────────────────────────────────

CAMERA = {"camera_id": "virtual-cctv-session-a-7", "display_number": 1,
          "longitude": 126.92676, "latitude": 35.14899, "heading_deg": 90.0,
          "road_segment_id": "DM-synthetic"}
CAMERAS_PATH = "/api/v1/scenarios/scenario-unknown/virtual-cameras"


def test_delete_and_virtual_camera_need_simulation_key_and_database(client):
    no_key = {key: value for key, value in HEADERS.items() if key != "Idempotency-Key"}
    assert client.delete("/api/v1/scenarios/scenario-unknown", headers=no_key).status_code == 400
    assert client.delete("/api/v1/scenarios/scenario-unknown", headers=HTTP_HEADERS).status_code == 403
    assert client.delete("/api/v1/scenarios/scenario-unknown", headers={}).status_code == 401
    # DB가 없으면 삭제를 성공으로 꾸미지 않는다.
    response = client.delete("/api/v1/scenarios/scenario-unknown", headers=HEADERS)
    assert (response.status_code, response.json()["error"]["code"]) == (503, "dependency_unavailable")
    assert client.post(CAMERAS_PATH, headers=no_key, json=CAMERA).status_code == 400
    assert client.post(CAMERAS_PATH, headers=HTTP_HEADERS, json=CAMERA).status_code == 403
    assert client.post(CAMERAS_PATH, headers=HEADERS, json=CAMERA).status_code == 503
    assert client.get(CAMERAS_PATH, headers=HEADERS).status_code == 503
    assert client.get(CAMERAS_PATH, headers=HTTP_HEADERS).status_code == 403


@pytest.mark.parametrize("change", [
    {"camera_id": "CCTV-3e3901698cac531b95efc23c717fac6a"}, {"camera_id": "virtual-cctv-a-0"},
    {"camera_id": "virtual-cctv--3"}, {"camera_id": "virtual-cctv-a-1234567"},
    {"display_number": 0}, {"display_number": "1"}, {"longitude": 181}, {"latitude": -91},
    {"heading_deg": 360}, {"heading_deg": -1}, {"heading_deg": "90"}, {"road_segment_id": ""},
    {"extra": True},
])
def test_virtual_camera_shape_is_checked_before_the_database(client, change):
    body = {**CAMERA, **change}
    response = client.post(CAMERAS_PATH, headers=HEADERS, json=body)
    assert response.status_code == 422, response.text


def test_virtual_camera_without_road_is_a_valid_shape(client):
    body = {**CAMERA, "road_segment_id": None}
    # 형식은 통과하고 저장소가 없어 503이다. 도로 미지정은 허용한다(CONNECT §5.2 3번).
    assert client.post(CAMERAS_PATH, headers=HEADERS, json=body).status_code == 503


def changed_document():
    document = copy.deepcopy(scenario_document())
    document["environment"]["period"] = "night"
    return document
