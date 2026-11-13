"""Saved-photo APIs with synthetic uploads, guarded PostgreSQL tests, and no AI model."""
from __future__ import annotations

import hashlib
import io
import json
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import psycopg
import pytest
import segment_photo
from fastapi.testclient import TestClient
from PIL import Image
from psycopg import sql

from contracts.navigation import NARROW_VEHICLE_ID, TEAM_VEHICLE_WIDTHS_M
from contracts.navigation import TEMPORARY_VEHICLE_ID as VEHICLE_ID
from firelane_api.analysis_runtime import AnalysisRuntimeError, WidthEstimate
from firelane_api.app import create_app
from firelane_api.auth import TokenRegistry, hash_password, resolve_context
from firelane_api.features import analysis_jobs
from firelane_api.idempotency import PostgresIdempotencyExecutor, ScopedTransaction
from firelane_api.photo_analysis_service import (
    CONFIG_ID,
    DACUP_CONFIG_ID,
    PhotoAnalysisService,
    classify_width,
)
from firelane_api.reads import PostgresReadExecutor
from firelane_api.storage import ObjectStorage
from firelane_api.testing import MemoryObjectStore

pytest_plugins = ("tests.test_api_postgres",)

TOKEN = "synthetic-photo-analysis-token"
HEADERS = {
    "Authorization": f"Bearer {TOKEN}",
    "X-Dataset-Id": "simulation",
    "Idempotency-Key": "synthetic-request-1",
}
NOW = datetime(2026, 10, 23, 1, 2, 3, tzinfo=UTC)
PHOTO_ID = "photo-synthetic"
CAMERA_ID = "CCTV-synthetic"
RUN_ID = "3d-run-synthetic"
ROAD_ID = "DM-synthetic"


def client(**dependencies) -> TestClient:
    registry = TokenRegistry.from_config({"tokens": [{
        "token_id": TOKEN, "actor_id": "synthetic-operator", "role": "operator",
        "token_sha256": hashlib.sha256(TOKEN.encode()).hexdigest(),
        "datasets": ["simulation", "real"],
        "expires_at": (datetime.now(UTC) + timedelta(hours=1)).isoformat(),
    }]})
    dependencies.setdefault("photo_camera_ids", frozenset({CAMERA_ID}))
    return TestClient(create_app(token_registry=registry, **dependencies))


def image_bytes(fmt: str = "PNG") -> bytes:
    output = io.BytesIO()
    Image.new("RGB", (8, 6), (20, 40, 60)).save(output, format=fmt)
    return output.getvalue()


# A real-format SegFormer record for the 8 x 6 synthetic photo: the lower half is road.
PREVIEW = segment_photo.build_preview(
    {"sha256": hashlib.sha256(image_bytes()).hexdigest(), "width": 8, "height": 6},
    [13] * 24 + [0] * 24, 0.01,
)
# The width calculator's record for the same run (§395); the server stores it unchanged.
MEASUREMENT = {"schema": "firelane.photo-width.v2", "source": PREVIEW["source"],
               "status": "estimated", "width_m": 2.8, "ratio": 0.5, "reason": "synthetic corridor"}
# The DaCUP mask a SegFormer + DaCUP run removed from the corridor (§396).
OBSTACLES = {"schema": "firelane.obstacle-mask.v1", "source": PREVIEW["source"],
             "model": "DaCUP-woinpaint", "threshold": 0.5,
             "mask": {"width": 8, "height": 6, "runs": [[0, 40], [1, 8]]}}


def metadata() -> dict:
    return {
        "road_segment_id": ROAD_ID, "camera_id": CAMERA_ID, "source_kind": "simulation",
        "captured_at": "2026-10-23T01:00:00Z", "masking_status": "not_required",
        "privacy_review_ref": "synthetic-reviewed", "scenario_id": "scene-test",
        "scene_version": "capture-v1",
    }


def upload(*, photo: bytes | None = None, manifest: bytes = b'{"expected_result":{"color":"red"}}',
           info: dict | None = None) -> dict:
    return {
        "data": {"metadata": json.dumps(metadata() if info is None else info)},
        "files": {
            "file": ("capture.png", image_bytes() if photo is None else photo, "image/png"),
            "experiment_manifest": ("experiment_manifest.json", manifest, "application/json"),
        },
        "headers": HEADERS,
    }


class Cursor:
    def __init__(self, row):
        self.row = row

    def fetchone(self):
        return self.row

    def fetchall(self):
        return self.row


def object_storage(verified=None):
    def verify(context, status, ref):
        if verified is not None:
            verified.append((context.dataset_id, status, ref))
        return status == "not_required" and ref == "synthetic-reviewed"

    return ObjectStorage(
        store=MemoryObjectStore(), connection_factory=lambda: None,
        max_bytes={"photo": 64 * 1024, "manifest": 64 * 1024},
        privacy_verifier=verify,
    )


@pytest.fixture
def photo_registration_db(pg):
    """Use real transactions in the disposable DB; only object bytes are in memory."""
    with psycopg.connect(pg.admin_dsn) as admin:
        admin.execute("INSERT INTO simulation.road_node (id) VALUES ('photo-a'), ('photo-b')")
        admin.execute("""INSERT INTO simulation.road_segment
            (id, from_node_id, to_node_id, length_m, direction, reference_width_m)
            VALUES (%s, 'photo-a', 'photo-b', 10, 'both', 6.2)""", (ROAD_ID,))
    factory = lambda: psycopg.connect(pg.api_dsn)  # noqa: E731
    store = MemoryObjectStore(versioned=True)
    verified = []

    def verify(context, status, ref):
        verified.append((context.dataset_id, status, ref))
        return status == "not_required" and ref == "synthetic-reviewed"

    storage = ObjectStorage(
        store=store, connection_factory=factory,
        max_bytes={"photo": 64 * 1024, "manifest": 64 * 1024}, privacy_verifier=verify,
    )
    with client(
        object_storage=storage,
        idempotency_executor=PostgresIdempotencyExecutor(factory, claim_timeout_ms=10_000),
        read_executor=PostgresReadExecutor(factory),
    ) as api:
        yield api, store, verified


def test_photo_route_validates_upload_and_passes_both_objects_to_common_storage(
    pg, photo_registration_db,
):
    api, store, verified = photo_registration_db
    info = metadata() | {"label": "통합 사진 등록 검사", "captured_date": "2026-10-23"}
    manifest = b'{"expected_result":{"color":"red"}}'
    response = api.post("/api/v1/photos", **upload(info=info, manifest=manifest))
    assert response.status_code == 201, response.text
    body = response.json()
    assert body["photo_id"].startswith("photo-")
    for key, value in info.items():
        assert body[key] == value
    assert body["version"] == 1
    assert body["reference_width_m"] == 6.2
    assert (body["image_width"], body["image_height"], body["image_orientation"]) == (8, 6, 1)
    assert body["media_type"] == "image/png"
    assert body["size_bytes"] == len(image_bytes())
    assert body["sha256"] == hashlib.sha256(image_bytes()).hexdigest()
    assert body["storage_status"] == "available" and body["has_experiment_manifest"] is True
    assert body["source_photo_ref"] is None
    assert body["content_path"] == f'/api/v1/photos/{body["photo_id"]}/content?version=1'
    received = datetime.fromisoformat(body["received_at"])
    assert datetime.fromisoformat(body["updated_at"]) == received
    assert datetime.fromisoformat(body["retention_until"]) - received == timedelta(days=5)
    assert not {"object_key", "object_version_id", "experiment_manifest_key",
                "created_by", "updated_by", "expected_result"} & body.keys()
    assert verified == [("simulation", "not_required", "synthetic-reviewed")]

    # The current row and initial revision preserve the integrated photo columns.
    with psycopg.connect(pg.readonly_dsn) as connection:
        columns = "version, label, captured_date, image_width, image_height, reference_width_m, " \
                  "scenario_id, scene_version, object_key, object_version_id, experiment_manifest_key"
        current = connection.execute(
            "SELECT " + columns + " FROM simulation.photo WHERE id=%s", (body["photo_id"],),
        ).fetchone()
        revision = connection.execute(
            "SELECT " + columns + " FROM simulation.photo_revision WHERE photo_id=%s",
            (body["photo_id"],),
        ).fetchone()
        assert current == revision
        assert current[:2] == (1, info["label"])
        assert current[2].isoformat() == info["captured_date"]
        assert current[3:8] == (8, 6, 6.2, info["scenario_id"], info["scene_version"])
        assert connection.execute("SELECT count(*) FROM simulation.storage_object").fetchone() == (2,)
    image_key, image_version, manifest_key = current[8:]
    assert store.objects[image_key].content == image_bytes()
    assert store.objects[image_key].version_id == image_version
    assert json.loads(store.objects[manifest_key].content) == json.loads(manifest)
    assert len(store.objects) == 2

    fetched = api.get(f'/api/v1/photos/{body["photo_id"]}', headers=HEADERS)
    assert fetched.status_code == 200 and fetched.json() == body
    content = api.get(body["content_path"], headers=HEADERS)
    assert content.status_code == 200 and content.content == image_bytes()
    hidden = api.get(f'/api/v1/photos/{body["photo_id"]}',
                     headers={**HEADERS, "X-Dataset-Id": "real"})
    assert hidden.status_code == 404

    replay = api.post("/api/v1/photos", **upload(info=info, manifest=manifest))
    assert replay.status_code == 201 and replay.json() == body
    assert len(store.objects) == 2
    assert len([call for call in store.calls if call[0] == "put"]) == 2
    with psycopg.connect(pg.readonly_dsn) as connection:
        assert connection.execute("SELECT count(*) FROM simulation.photo").fetchone() == (1,)
        assert connection.execute("SELECT count(*) FROM simulation.photo_revision").fetchone() == (1,)
        assert connection.execute("SELECT count(*) FROM simulation.storage_object").fetchone() == (2,)
        assert connection.execute("SELECT count(*) FROM simulation.analysis_job").fetchone() == (0,)


@pytest.mark.parametrize(("change", "expected_status"), [
    ({"photo": image_bytes("JPEG")}, 415),
    ({"manifest": b'{"expected_result": NaN}'}, 422),
    ({"info": metadata() | {"measurement_input": {"roi": []}}}, 422),
])
def test_photo_rejects_invalid_multipart_before_object_write(
    pg, photo_registration_db, change, expected_status,
):
    api, store, _verified = photo_registration_db
    response = api.post("/api/v1/photos", **upload(**change))
    assert response.status_code == expected_status, response.text
    assert not store.objects
    assert not store.calls
    with psycopg.connect(pg.readonly_dsn) as connection:
        for table in ("photo", "photo_revision", "storage_object", "analysis_job", "analysis_result"):
            count = connection.execute(sql.SQL("SELECT count(*) FROM {}").format(
                sql.Identifier("simulation", table),
            )).fetchone()
            assert count == (0,), table


class QueueTransaction:
    def __init__(self):
        self.calls = []
        self.retire_calls = []
        # Admission lock, run-id replay, photo lookup and locked reread (no scenario),
        # config, team vehicle status rows, queue count, job insert and sequence update.
        self.rows = iter([
            None, None, (ROAD_ID, "available", "simulation", None),
            (ROAD_ID, "available", "simulation", None, CAMERA_ID), (0.3, 0.3),
            [(VEHICLE_ID, 0, 0, 2.5)], (0,), (NOW,), None,
        ])
        self.context = None

    @staticmethod
    def table(name):
        return sql.Identifier("simulation", name)

    def execute(self, query, params=()):
        if "WHERE NOT (config_id = ANY(%s))" in query.as_string():
            self.retire_calls.append((query.as_string(), params))
            return SimpleNamespace(rowcount=0)
        self.calls.append((query.as_string(), params))
        return Cursor(next(self.rows))


class JobTransaction:
    def __init__(self):
        self.row = None
        self.job_id = None

    @staticmethod
    def table(name):
        return sql.Identifier("simulation", name)

    def execute(self, query, params):
        assert 'FROM "simulation"."analysis_job"' in query.as_string()
        assert params == (self.job_id,)
        return Cursor(self.row)


def job_row(job_id, status, *, width=None):
    values = classify_width(width, 0.3, 2.5, 0.3) if width is not None else None
    done = status in {"succeeded", "failed"}
    return (
        job_id, RUN_ID, PHOTO_ID, ROAD_ID, CONFIG_ID, VEHICLE_ID, status,
        NOW, NOW if status != "queued" else None, NOW if done else None,
        "width_unavailable" if status == "failed" else None,
        "result-synthetic" if done else None,
        status if done else None,
        "published" if status == "succeeded" else "history_only" if done else None,
        None if status == "succeeded" else "analysis_failed" if done else None,
        values["raw_free_width_m"] if values else None,
        values["free_width_m"] if values else None,
        values["vehicle_width_m"] if values else None,
        values["margin_m"] if values else None,
        values["color"] if values else None,
        "applied" if values else "unresolved" if done else None,
        "confirmed" if values else "unresolved" if done else None,
        "width_unavailable" if status == "failed" else None,
        1 if status == "succeeded" else None,
        0.3,
        "synthetic missing width" if status == "failed" else None,
        1, True if status == "queued" else False,
    )


@pytest.mark.parametrize(("final_status", "width"), [
    ("succeeded", 3.1), ("failed", None),
])
def test_four_field_job_request_and_queued_to_terminal_api_shape(
    monkeypatch, final_status, width,
):
    queued = QueueTransaction()
    read = JobTransaction()
    dispatched = []
    service = PhotoAnalysisService(lambda: None, object_storage())
    monkeypatch.setattr(service, "run_job", lambda context, job_id:
                        dispatched.append((context.dataset_id, job_id)))

    def save(request, *, payload, action):
        queued.context = resolve_context(request)
        assert set(payload) == {"client_run_id", "photo_id", "config_id", "vehicle_profile_id"}
        return action(queued)

    monkeypatch.setattr(analysis_jobs, "execute_idempotent", save)
    monkeypatch.setattr(analysis_jobs, "read_scoped", lambda _request, action: action(read))
    api = client(photo_analysis_service=service)
    request_body = {
        "client_run_id": RUN_ID, "photo_id": PHOTO_ID,
        "config_id": CONFIG_ID, "vehicle_profile_id": VEHICLE_ID,
    }
    accepted = api.post("/api/v1/analysis-jobs", json=request_body, headers=HEADERS)
    assert accepted.status_code == 202, accepted.text
    job_id = accepted.json()["job_id"]
    read.job_id = job_id
    assert job_id.startswith("job-")
    assert accepted.json() == {
        "job_id": job_id, "client_run_id": RUN_ID,
        "photo_id": PHOTO_ID, "status": "queued",
        "requested_at": "2026-10-23T01:02:03Z", "result": None,
        "status_path": f"/api/v1/analysis-jobs/{job_id}",
    }
    assert len(queued.calls) == 9
    assert queued.calls[-1][1][0] == 1  # latest input sequence advanced once
    assert dispatched == [("simulation", job_id)]

    # GET uses the same job ID; a queued row has no premature result.
    read.row = job_row(job_id, "queued")
    pending = api.get(f"/api/v1/analysis-jobs/{job_id}", headers=HEADERS)
    assert pending.status_code == 200
    assert pending.json()["status"] == "queued" and pending.json()["result"] is None

    read.row = job_row(job_id, final_status, width=width)
    completed = api.get(f"/api/v1/analysis-jobs/{job_id}", headers=HEADERS)
    assert completed.status_code == 200, completed.text
    body = completed.json()
    assert body["job_id"] == job_id and body["client_run_id"] == RUN_ID
    assert body["photo_id"] == PHOTO_ID and body["status"] == final_status
    assert body["requested_at"] == "2026-10-23T01:02:03Z"
    result = body["result"]
    assert result["analysis_result_id"] == "result-synthetic"
    assert (result["road_segment_id"], result["config_id"],
            result["vehicle_profile_id"]) == (ROAD_ID, CONFIG_ID, VEHICLE_ID)
    if final_status == "succeeded":
        assert body["reason_code"] is None
        assert result | {"analysis_result_id": None, "road_segment_id": None,
                         "config_id": None, "vehicle_profile_id": None} == {
            "analysis_result_id": None, "status": "succeeded",
            "publication_status": "published", "publication_reason_code": None,
            "road_segment_id": None, "vehicle_profile_id": None, "config_id": None,
            "raw_free_width_m": 3.1, "passage_deduction_m": 0.3,
            "passage_deduction_state": "applied", "free_width_m": 2.8,
            "vehicle_width_m": 2.5, "vehicle_width_state": "confirmed",
            "margin_m": 0.3, "color": "yellow", "road_status_version": 1,
            "reason_code": None, "reason_message": None,
        }
    else:
        assert body["reason_code"] == "width_unavailable"
        assert result["status"] == "failed" and result["reason_code"] == "width_unavailable"
        assert body["reason_message"] == result["reason_message"] == "synthetic missing width"
        assert result["color"] is None and result["margin_m"] is None
        assert result["road_status_version"] is None
    assert len(dispatched) == 2  # queued GET may re-kick, terminal GET cannot

    invalid = api.post("/api/v1/analysis-jobs", json=request_body | {
        "measurement_input": {"reference_width_m": 3.56},
    }, headers=HEADERS)
    assert invalid.status_code == 422
    assert len(queued.calls) == 9


@pytest.mark.parametrize("source_kind", ["simulation", "field_photo", "saved_video_frame"])
@pytest.mark.parametrize(("estimate", "expected_status", "expected_color"), [
    (WidthEstimate("estimated", 3.1, 0.5, "synthetic corridor", PREVIEW), "succeeded", "yellow"),
    (WidthEstimate("unavailable", None, None, "synthetic missing width", PREVIEW), "failed", None),
])
def test_saved_photo_to_published_road_with_disposable_postgres(
    pg, estimate, expected_status, expected_color, source_kind,
):
    """Use the guarded disposable DB fixture; the analyzer and object store are synthetic."""
    schema = "simulation" if source_kind == "simulation" else "real"
    headers = {**HEADERS, "X-Dataset-Id": schema}
    with psycopg.connect(pg.admin_dsn) as admin:
        admin.execute(f"""INSERT INTO {schema}.road_node (id) VALUES
            ('synthetic-node-a'), ('synthetic-node-b')""")
        admin.execute(f"""INSERT INTO {schema}.road_segment
            (id, from_node_id, to_node_id, length_m, direction, reference_width_m)
            VALUES (%s, 'synthetic-node-a', 'synthetic-node-b', 10.0, 'both', 6.2)""",
            (ROAD_ID,))
        admin.execute(f"""INSERT INTO {schema}.vehicle_profile
            (id, name, input_width_m, width_basis)
            VALUES (%s, 'Synthetic pumper', 2.5, 'mirror_included')""", (VEHICLE_ID,))
        admin.execute(f"""INSERT INTO {schema}.road_status
            (road_segment_id, vehicle_profile_id, observation_state)
            VALUES (%s, %s, 'missing')""", (ROAD_ID, VEHICLE_ID))

    factory = lambda: psycopg.connect(pg.api_dsn)  # noqa: E731
    stored = MemoryObjectStore()
    storage = ObjectStorage(
        store=stored, connection_factory=factory,
        max_bytes={"photo": 64 * 1024, "manifest": 64 * 1024},
        privacy_verifier=lambda _context, status, ref:
            status == "not_required" and ref == "synthetic-reviewed",
    )
    actual_analyzer_inputs = []

    def analyze(data, reference_width_m, *, model_dir=None):
        actual_analyzer_inputs.append((data, reference_width_m, model_dir))
        return estimate

    service = PhotoAnalysisService(factory, storage, analyzer=analyze)
    api = client(
        idempotency_executor=PostgresIdempotencyExecutor(factory, claim_timeout_ms=10_000),
        read_executor=PostgresReadExecutor(factory), object_storage=storage,
        photo_analysis_service=service,
    )
    with api:
        args = upload()
        args["headers"] = headers
        if source_kind != "simulation":
            info = metadata()
            info["source_kind"] = source_kind
            info.pop("scenario_id")
            info.pop("scene_version")
            args["data"]["metadata"] = json.dumps(info)
            args["files"].pop("experiment_manifest")
        registered = api.post("/api/v1/photos", **args)
        assert registered.status_code == 201, registered.text
        photo_id = registered.json()["photo_id"]
        assert registered.json()["content_path"] == f"/api/v1/photos/{photo_id}/content?version=1"
        assert registered.json()["camera_id"] == CAMERA_ID
        assert registered.json()["has_experiment_manifest"] is (source_kind == "simulation")

        requested = api.post("/api/v1/analysis-jobs", headers={**headers,
            "Idempotency-Key": "synthetic-job-1"}, json={
                "client_run_id": RUN_ID, "photo_id": photo_id,
                "config_id": CONFIG_ID, "vehicle_profile_id": VEHICLE_ID,
            })
        assert requested.status_code == 202, requested.text
        assert requested.json()["status"] == "queued"
        job_id = requested.json()["job_id"]
        completed = api.get(f"/api/v1/analysis-jobs/{job_id}", headers=headers)
        assert completed.status_code == 200, completed.text
        body = completed.json()
        assert body["status"] == expected_status
        assert body["photo_id"] == photo_id and body["client_run_id"] == RUN_ID

        road = api.get("/api/v1/roads/status", headers=headers,
                       params={"vehicle_profile_id": VEHICLE_ID,
                               "road_segment_id": ROAD_ID})
        assert road.status_code == 200, road.text
        [state] = road.json()["items"]
        assert state["road_segment_id"] == ROAD_ID
        photo_path = f"/api/v1/photos/{photo_id}"
        assert "published_analysis" not in api.get(photo_path, headers=headers).json()
        params = {"vehicle_profile_id": VEHICLE_ID}
        with_source = api.get(photo_path, params=params, headers=headers)
        assert with_source.status_code == 200, with_source.text
        proof = with_source.json()["published_analysis"]
        assert api.get(photo_path, params={"vehicle_profile_id": "other-truck"}, headers=headers
                       ).json()["published_analysis"] is None
        if expected_status == "succeeded":
            result = body["result"]
            assert proof == {"analysis_result_id": result["analysis_result_id"], "photo_id": photo_id,
                             "photo_version": 1, "road_segment_id": ROAD_ID, "vehicle_profile_id": VEHICLE_ID}
            assert result["publication_status"] == "published"
            assert result["raw_free_width_m"] == 3.1
            assert (result["free_width_m"], result["margin_m"], result["color"]) == (
                2.8, 0.3, expected_color)
            assert result["road_status_version"] == state["version"] == 1
            assert state["analysis_result_id"] == result["analysis_result_id"]
            assert (state["observation_state"], state["ai_color"],
                    state["effective_passability"]) == ("current", expected_color, "passable")
        else:
            assert proof is None
            assert body["reason_code"] == "width_unavailable"
            assert body["reason_message"] == body["result"]["reason_message"] == estimate.reason
            with psycopg.connect(pg.readonly_dsn) as connection:
                saved = connection.execute(sql.SQL(
                    "SELECT reason_code, reason_message FROM {} WHERE analysis_job_id=%s"
                ).format(sql.Identifier(schema, "analysis_result")), (job_id,)).fetchone()
            assert saved == ("width_unavailable", estimate.reason)
            assert body["result"]["color"] is None and body["result"]["margin_m"] is None
            assert (state["observation_state"], state["version"],
                    state["analysis_result_id"]) == ("missing", 0, None)

        # Both datasets keep the SegFormer record, also when the ROI found no width (§382).
        result_path = (f"/api/v1/analysis-results/{body['result']['analysis_result_id']}"
                       "/segmentation")
        segmentation = api.get(result_path, headers=headers)
        assert segmentation.status_code == 200, segmentation.text
        assert segmentation.json() == PREVIEW
        other = "real" if schema == "simulation" else "simulation"
        hidden = api.get(result_path, headers={**headers, "X-Dataset-Id": other})
        assert (hidden.status_code, hidden.json()["error"]["code"]) == (404, "not_found")

        # 같은 파일로 설명만 수정해도 이전 버전에 게시한 결과를 새 버전 근거로 쓸 수 없다.
        if source_kind == "field_photo" and expected_status == "succeeded":
            changed = api.put(photo_path, headers={**headers, "Idempotency-Key": "edit-photo-label"},
                              data={"metadata": json.dumps({**info, "expected_version": 1, "label": "revised"})})
            assert changed.status_code == 200, changed.text
            assert api.get(photo_path, params=params, headers=headers).json()["published_analysis"] is None

    assert actual_analyzer_inputs == [(image_bytes(), 6.2, None)]
    assert len(stored.objects) == (2 if source_kind == "simulation" else 1)  # PNG and separate manifest; no result object fabricated


def test_team_login_registers_reads_and_analyzes_a_photo_without_a_token(pg):
    """DECISIONS §399: 팀 화면 로그인 한 번 뒤 Authorization 없이 사진 등록·조회·분석을 한다.

    로그인 비밀번호·분석기·객체 저장소는 합성이고 DB 표·권한·재전송 처리는 임시 PostgreSQL이다.
    """
    with psycopg.connect(pg.admin_dsn) as admin:
        admin.execute("INSERT INTO simulation.road_node (id) VALUES ('login-a'), ('login-b')")
        admin.execute("""INSERT INTO simulation.road_segment
            (id, from_node_id, to_node_id, length_m, direction, reference_width_m)
            VALUES (%s, 'login-a', 'login-b', 10.0, 'both', 6.2)""", (ROAD_ID,))
        admin.execute("""INSERT INTO simulation.vehicle_profile (id, name, input_width_m, width_basis)
            VALUES (%s, 'Synthetic pumper', 2.5, 'mirror_included')""", (VEHICLE_ID,))
        admin.execute("""INSERT INTO simulation.road_status
            (road_segment_id, vehicle_profile_id, observation_state) VALUES (%s, %s, 'missing')""",
            (ROAD_ID, VEHICLE_ID))
    factory = lambda: psycopg.connect(pg.api_dsn)  # noqa: E731
    storage = ObjectStorage(
        store=MemoryObjectStore(), connection_factory=factory,
        max_bytes={"photo": 64 * 1024, "manifest": 64 * 1024},
        privacy_verifier=lambda _context, status, ref:
            status == "not_required" and ref == "synthetic-reviewed",
    )
    service = PhotoAnalysisService(factory, storage, analyzer=lambda *_args, **_kwargs:
                                   WidthEstimate("estimated", 3.1, 0.5, "synthetic corridor", PREVIEW))
    registry = TokenRegistry.from_config({"tokens": [{
        "token_id": TOKEN, "actor_id": "synthetic-operator", "role": "operator",
        "token_sha256": hashlib.sha256(TOKEN.encode()).hexdigest(), "datasets": ["simulation"],
        "expires_at": (datetime.now(UTC) + timedelta(hours=1)).isoformat(),
        "login_id": "synthetic-login", "password_scrypt": hash_password("synthetic-password"),
    }]})
    app = create_app(
        token_registry=registry, photo_camera_ids=frozenset({CAMERA_ID}), object_storage=storage,
        idempotency_executor=PostgresIdempotencyExecutor(factory, claim_timeout_ms=10_000),
        read_executor=PostgresReadExecutor(factory), photo_analysis_service=service,
    )
    dataset = {"X-Dataset-Id": "simulation"}
    with TestClient(app, base_url="https://testserver") as api:
        assert api.post("/api/v1/photos", **upload()).status_code == 201  # 기존 Bearer 방식도 유지
        assert api.get("/api/v1/photos", headers=dataset).status_code == 401
        signed_in = api.post("/api/v1/session",
                             json={"login_id": "synthetic-login", "password": "synthetic-password"})
        assert signed_in.status_code == 200, signed_in.text

        args = upload()
        args["headers"] = {**dataset, "Idempotency-Key": "login-photo-1"}
        registered = api.post("/api/v1/photos", **args)
        assert registered.status_code == 201, registered.text
        photo = registered.json()
        listed = api.get("/api/v1/photos", headers=dataset, params={"camera_id": CAMERA_ID})
        assert listed.status_code == 200 and photo["photo_id"] in {item["photo_id"] for item in listed.json()["items"]}
        assert api.get(f'/api/v1/photos/{photo["photo_id"]}', headers=dataset).json() == photo
        content = api.get(photo["content_path"], headers=dataset)
        assert content.status_code == 200 and content.content == image_bytes()

        requested = api.post("/api/v1/analysis-jobs", headers={**dataset, "Idempotency-Key": "login-job-1"},
                             json={"client_run_id": "login-run", "photo_id": photo["photo_id"],
                                   "config_id": CONFIG_ID, "vehicle_profile_id": VEHICLE_ID})
        assert requested.status_code == 202, requested.text
        completed = api.get(requested.json()["status_path"], headers=dataset)
        assert completed.status_code == 200 and completed.json()["status"] == "succeeded"
        road = api.get("/api/v1/roads/status", headers=dataset,
                       params={"vehicle_profile_id": VEHICLE_ID, "road_segment_id": ROAD_ID})
        assert road.status_code == 200 and road.json()["items"][0]["ai_color"] == "yellow"

        assert api.delete("/api/v1/session").status_code == 204
        assert api.get(f'/api/v1/photos/{photo["photo_id"]}', headers=dataset).status_code == 401
        retry = api.post("/api/v1/analysis-jobs", headers={**dataset, "Idempotency-Key": "login-job-2"},
                         json={"client_run_id": "login-run-2", "photo_id": photo["photo_id"],
                               "config_id": CONFIG_ID, "vehicle_profile_id": VEHICLE_ID})
        assert retry.status_code == 401

    # 서버가 저장한 작업 주체는 로그인한 토큰의 actor_id다.
    with psycopg.connect(pg.readonly_dsn) as connection:
        assert connection.execute(
            "SELECT created_by FROM simulation.photo WHERE id=%s", (photo["photo_id"],),
        ).fetchone() == ("synthetic-operator",)
        assert connection.execute(
            "SELECT requested_by FROM simulation.analysis_job WHERE client_run_id='login-run'",
        ).fetchone() == ("synthetic-operator",)


def test_cross_road_admission_never_exceeds_dataset_limit(pg, monkeypatch):
    """Two real API transactions compete for the last slot; no AI is executed.

    Hold the first COUNT for the other request to reach COUNT too. Without the
    dataset lock both read three and the assertions fail (202, 202; five jobs).
    With the lock the first barrier times out, commits, and the waiter reads four.
    The barrier changes scheduling only; SQL, roles and idempotency remain real.
    """
    with psycopg.connect(pg.admin_dsn) as admin:
        admin.execute("INSERT INTO simulation.road_node (id) VALUES ('a'), ('b')")
        admin.execute("""INSERT INTO simulation.vehicle_profile
            (id, name, input_width_m, width_basis)
            VALUES (%s, 'Synthetic pumper', 2.5, 'mirror_included')""", (VEHICLE_ID,))
        for road in ('seed', 'first', 'second'):
            admin.execute("""INSERT INTO simulation.road_segment
                (id, from_node_id, to_node_id, length_m, direction, reference_width_m)
                VALUES (%s, 'a', 'b', 10, 'both', 6.2)""", (road,))
            admin.execute("""INSERT INTO simulation.road_status
                (road_segment_id, vehicle_profile_id, observation_state)
                VALUES (%s, %s, 'missing')""", (road, VEHICLE_ID))
    factory = lambda: psycopg.connect(pg.api_dsn)  # noqa: E731
    storage = ObjectStorage(
        store=MemoryObjectStore(), connection_factory=factory,
        max_bytes={'photo': 65536, 'manifest': 65536},
        privacy_verifier=lambda *_args: True,
    )
    service = PhotoAnalysisService(factory, storage)
    monkeypatch.setattr(service, 'run_job', lambda *_args: None)
    api = client(idempotency_executor=PostgresIdempotencyExecutor(factory, claim_timeout_ms=10_000),
                 object_storage=storage, photo_analysis_service=service)
    with api:
        photo_ids = {}
        for road in ('seed', 'first', 'second'):
            data = upload(info=metadata() | {'road_segment_id': road})
            data['headers'] = HEADERS | {'Idempotency-Key': 'photo-' + road}
            response = api.post('/api/v1/photos', **data)
            assert response.status_code == 201, response.text
            photo_ids[road] = response.json()['photo_id']

        def submit(road, key):
            return api.post('/api/v1/analysis-jobs',
                            headers=HEADERS | {'Idempotency-Key': key}, json={
                                'client_run_id': key, 'photo_id': photo_ids[road],
                                'config_id': CONFIG_ID, 'vehicle_profile_id': VEHICLE_ID,
                            })

        for i in range(3):
            response = submit('seed', f'seed-{i}')
            assert response.status_code == 202, response.text
        barrier = threading.Barrier(2)
        execute = ScopedTransaction.execute

        def synchronized_count(tx, query, params=()):
            cursor = execute(tx, query, params)
            if 'SELECT count(*)' in query.as_string() and 'analysis_job' in query.as_string():
                try:
                    barrier.wait(timeout=2)
                except threading.BrokenBarrierError:
                    pass
            return cursor

        with monkeypatch.context() as scheduling:
            scheduling.setattr(ScopedTransaction, 'execute', synchronized_count)
            with ThreadPoolExecutor(max_workers=2) as pool:
                futures = [pool.submit(submit, road, 'concurrent-' + road)
                           for road in ('first', 'second')]
                responses = [future.result(timeout=15) for future in futures]
        assert sorted(r.status_code for r in responses) == [202, 429]
        rejected = next(r for r in responses if r.status_code == 429)
        assert rejected.json()['error']['code'] == 'capacity_exceeded'
        winner = ('first', 'second')[next(i for i, r in enumerate(responses) if r.status_code == 202)]
        replay = submit(winner, 'concurrent-' + winner)
        assert replay.status_code == 202
        assert replay.json() == next(r.json() for r in responses if r.status_code == 202)
    with psycopg.connect(pg.admin_dsn) as admin:
        assert admin.execute("""SELECT count(*) FROM simulation.analysis_job
            WHERE status IN ('queued', 'running')""").fetchone() == (4,)
        rows = admin.execute("""SELECT latest_input_sequence FROM simulation.road_status
            WHERE road_segment_id IN ('first', 'second') ORDER BY latest_input_sequence""").fetchall()
        assert rows == [(0,), (1,)]


def two_vehicle_api(pg, analyze):
    """Synthetic simulation road with both team vehicles loaded (DECISIONS §372·§373)."""
    with psycopg.connect(pg.admin_dsn) as admin:
        admin.execute("INSERT INTO simulation.road_node (id) VALUES ('team-a'), ('team-b')")
        admin.execute("""INSERT INTO simulation.road_segment
            (id, from_node_id, to_node_id, length_m, direction, reference_width_m)
            VALUES (%s, 'team-a', 'team-b', 10, 'both', 6.2)""", (ROAD_ID,))
        for vehicle, width in TEAM_VEHICLE_WIDTHS_M.items():
            admin.execute("""INSERT INTO simulation.vehicle_profile
                (id, name, input_width_m, width_basis) VALUES (%s, 'Synthetic pumper', %s, 'unknown')""",
                (vehicle, width))
            admin.execute("""INSERT INTO simulation.road_status
                (road_segment_id, vehicle_profile_id, observation_state)
                VALUES (%s, %s, 'missing')""", (ROAD_ID, vehicle))
    factory = lambda: psycopg.connect(pg.api_dsn)  # noqa: E731
    storage = ObjectStorage(
        store=MemoryObjectStore(), connection_factory=factory,
        max_bytes={"photo": 64 * 1024, "manifest": 64 * 1024},
        privacy_verifier=lambda *_args: True,
    )
    service = PhotoAnalysisService(factory, storage, analyzer=analyze)
    api = client(idempotency_executor=PostgresIdempotencyExecutor(factory, claim_timeout_ms=10_000),
                 read_executor=PostgresReadExecutor(factory), object_storage=storage,
                 photo_analysis_service=service)
    return service, api


def team_states(api):
    states = {}
    for vehicle in TEAM_VEHICLE_WIDTHS_M:
        response = api.get("/api/v1/roads/status", headers=HEADERS, params={
            "vehicle_profile_id": vehicle, "road_segment_id": ROAD_ID})
        assert response.status_code == 200, response.text
        [states[vehicle]] = response.json()["items"]
    return states


@pytest.mark.parametrize(("raw", "midsize", "narrow"), [
    (2.2, "red", "yellow"), (2.6, "red", "green"), (2.8, "yellow", "green"),
])
def test_one_analysis_publishes_every_team_vehicle_from_one_model_run(pg, raw, midsize, narrow):
    """The 3D client still sends one vehicle; the other team vehicle is judged from the same run."""
    runs = []

    def analyze(data, reference_width_m, *, model_dir=None):
        runs.append(reference_width_m)
        return WidthEstimate("estimated", raw, 0.5, "synthetic corridor", PREVIEW)

    _, api = two_vehicle_api(pg, analyze)
    with api:
        registered = api.post("/api/v1/photos", **upload())
        assert registered.status_code == 201, registered.text
        body = {"client_run_id": RUN_ID, "photo_id": registered.json()["photo_id"],
                "config_id": CONFIG_ID, "vehicle_profile_id": VEHICLE_ID}
        requested = api.post("/api/v1/analysis-jobs", json=body,
                             headers=HEADERS | {"Idempotency-Key": "team-job-1"})
        assert requested.status_code == 202, requested.text
        job_id = requested.json()["job_id"]
        job = api.get(f"/api/v1/analysis-jobs/{job_id}", headers=HEADERS).json()
        states = team_states(api)
        # Same run ID with a new request key replays the job without another sequence.
        replay = api.post("/api/v1/analysis-jobs", json=body,
                          headers=HEADERS | {"Idempotency-Key": "team-job-2"})
        assert (replay.status_code, replay.json()["job_id"]) == (202, job_id)

    assert runs == [6.2]  # the model ran once for both vehicles
    result = job["result"]
    assert (job["status"], result["vehicle_profile_id"], result["color"]) == (
        "succeeded", VEHICLE_ID, midsize)
    assert {vehicle: state["ai_color"] for vehicle, state in states.items()} == {
        VEHICLE_ID: midsize, NARROW_VEHICLE_ID: narrow}
    assert all((state["observation_state"], state["version"], state["raw_free_width_m"])
               == ("current", 1, raw) for state in states.values())
    assert states[VEHICLE_ID]["analysis_result_id"] == result["analysis_result_id"]
    assert states[NARROW_VEHICLE_ID]["analysis_result_id"] != result["analysis_result_id"]
    assert states[VEHICLE_ID]["effective_passability"] == (
        "impassable" if midsize == "red" else "passable")
    assert states[NARROW_VEHICLE_ID]["effective_passability"] == "passable"
    with psycopg.connect(pg.admin_dsn) as admin:
        assert admin.execute("SELECT count(*) FROM simulation.analysis_job").fetchone() == (1,)
        assert admin.execute("""SELECT vehicle_profile_id, publication_status, vehicle_width_m
            FROM simulation.analysis_result WHERE analysis_job_id = %s
            ORDER BY vehicle_profile_id""", (job_id,)).fetchall() == [
            (VEHICLE_ID, "published", 2.5), (NARROW_VEHICLE_ID, "published", 1.9)]
        assert admin.execute("""SELECT vehicle_profile_id, latest_input_sequence
            FROM simulation.road_status ORDER BY vehicle_profile_id""").fetchall() == [
            (VEHICLE_ID, 1), (NARROW_VEHICLE_ID, 1)]


def test_late_job_cannot_overwrite_a_newer_result_for_any_team_vehicle(pg, monkeypatch):
    """A newer input published first; the older job keeps history only for each vehicle row."""
    widths = iter([3.5, 2.6])  # the newer job runs first

    def analyze(data, reference_width_m, *, model_dir=None):
        return WidthEstimate("estimated", next(widths), 0.5, "synthetic corridor", PREVIEW)

    service, api = two_vehicle_api(pg, analyze)
    with api:
        registered = api.post("/api/v1/photos", **upload())
        photo_id = registered.json()["photo_id"]
        job_ids = []
        with monkeypatch.context() as queued_only:
            queued_only.setattr(service, "run_job", lambda *_args: None)  # keep both jobs queued
            for run, vehicle in (("run-old", NARROW_VEHICLE_ID), ("run-new", VEHICLE_ID)):
                response = api.post("/api/v1/analysis-jobs",
                                    headers=HEADERS | {"Idempotency-Key": run},
                                    json={"client_run_id": run, "photo_id": photo_id,
                                          "config_id": CONFIG_ID, "vehicle_profile_id": vehicle})
                assert response.status_code == 202, response.text
                job_ids.append(response.json()["job_id"])
        old_job, new_job = job_ids
        # GET re-kicks a queued job. The newer input runs first, then the older one finishes late.
        for job_id in (new_job, old_job):
            assert api.get(f"/api/v1/analysis-jobs/{job_id}", headers=HEADERS).status_code == 200
        states = team_states(api)

    with psycopg.connect(pg.admin_dsn) as admin:
        rows = admin.execute("""SELECT analysis_job_id, vehicle_profile_id, id,
            publication_status, publication_reason_code FROM simulation.analysis_result
            ORDER BY analysis_job_id, vehicle_profile_id""").fetchall()
        sequences = admin.execute("""SELECT vehicle_profile_id, latest_input_sequence, version
            FROM simulation.road_status ORDER BY vehicle_profile_id""").fetchall()
    results = {(job, vehicle): (result_id, status, reason) for job, vehicle, result_id, status, reason in rows}
    for vehicle in TEAM_VEHICLE_WIDTHS_M:
        assert results[(new_job, vehicle)][1:] == ("published", None)
        assert results[(old_job, vehicle)][1:] == ("history_only", "superseded_input")
        assert states[vehicle]["analysis_result_id"] == results[(new_job, vehicle)][0]
        assert (states[vehicle]["ai_color"], states[vehicle]["raw_free_width_m"]) == ("green", 3.5)
    assert sequences == [(VEHICLE_ID, 2, 1), (NARROW_VEHICLE_ID, 2, 1)]


@pytest.mark.parametrize("outcome", ["estimated", "runtime_error", "wrong_model", "missing_model"])
def test_every_vehicle_result_of_one_run_serves_the_same_segmentation(pg, outcome):
    """One model run, one stored record per vehicle row; a run without SegFormer has none."""
    def analyze(data, reference_width_m, *, model_dir=None):
        if outcome == "runtime_error":
            raise AnalysisRuntimeError("dependency_unavailable")
        if outcome in {"wrong_model", "missing_model"}:
            preview = None if outcome == "missing_model" else {
                **PREVIEW, "model": {**PREVIEW["model"], "id": "nvidia/segformer-b0-finetuned-cityscapes-1024-1024"}}
            return WidthEstimate("estimated", 2.8, 0.5, "synthetic stale worker", preview)
        return WidthEstimate("estimated", 2.8, 0.5, "synthetic corridor", PREVIEW, MEASUREMENT)

    _, api = two_vehicle_api(pg, analyze)
    with api:
        registered = api.post("/api/v1/photos", **upload())
        assert registered.status_code == 201, registered.text
        requested = api.post("/api/v1/analysis-jobs", headers=HEADERS | {"Idempotency-Key": "seg-1"},
                             json={"client_run_id": RUN_ID, "photo_id": registered.json()["photo_id"],
                                   "config_id": CONFIG_ID, "vehicle_profile_id": VEHICLE_ID})
        assert requested.status_code == 202, requested.text
        job_id = requested.json()["job_id"]
        assert api.get(f"/api/v1/analysis-jobs/{job_id}", headers=HEADERS).status_code == 200
        with psycopg.connect(pg.readonly_dsn) as connection:
            result_ids = [row[0] for row in connection.execute(
                "SELECT id FROM simulation.analysis_result WHERE analysis_job_id = %s",
                (job_id,)).fetchall()]
        assert len(result_ids) == len(TEAM_VEHICLE_WIDTHS_M)
        responses = [api.get(f"/api/v1/analysis-results/{result_id}/segmentation", headers=HEADERS)
                     for result_id in result_ids]
        measurements = [api.get(f"/api/v1/analysis-results/{result_id}/measurement", headers=HEADERS)
                        for result_id in result_ids]
        unknown = api.get("/api/v1/analysis-results/analysis-unknown/segmentation", headers=HEADERS)
        unknown_measurement = api.get("/api/v1/analysis-results/analysis-unknown/measurement",
                                      headers=HEADERS)

    if outcome == "estimated":
        assert [(r.status_code, r.json()) for r in responses] == [(200, PREVIEW)] * len(result_ids)
        assert [(r.status_code, r.json()) for r in measurements] == [(200, MEASUREMENT)] * len(result_ids)
    else:
        assert all(r.status_code == 404 for r in responses + measurements)
        assert {r.json()["error"]["message"] for r in responses} == {
            "이 분석 결과에는 저장된 분석 그림이 없습니다."}
        assert {r.json()["error"]["message"] for r in measurements} == {
            "이 분석 결과에는 저장된 측정 근거가 없습니다."}
    for response in (unknown, unknown_measurement):
        assert response.status_code == 404
        assert response.json()["error"]["message"] == "분석 결과를 찾을 수 없습니다."


@pytest.mark.parametrize("config_id", [CONFIG_ID, DACUP_CONFIG_ID])
def test_active_segformer_and_stored_dacup_keep_separate_evidence(pg, monkeypatch, config_id):
    """DaCUP 신규 접수는 막되 과거 결과·마스크 조회와 SegFormer 분석은 보존한다(#436)."""
    import firelane_api.photo_analysis_service as module

    calls = []

    def analyze(data, reference_width_m, *, model_dir=None, with_obstacles=False):
        calls.append(with_obstacles)
        return WidthEstimate("estimated", 2.8, 0.5, "synthetic corridor", PREVIEW, MEASUREMENT,
                             OBSTACLES if with_obstacles else None)

    _, api = two_vehicle_api(pg, analyze)
    with api:
        registered = api.post("/api/v1/photos", **upload())
        body = {"client_run_id": RUN_ID, "photo_id": registered.json()["photo_id"],
                "config_id": config_id, "vehicle_profile_id": VEHICLE_ID}
        # DaCUP 결과만 비활성화 전 실행을 재현한다. 조회 전에 현재 정책을 복구한다.
        with monkeypatch.context() as before:
            if config_id == DACUP_CONFIG_ID:
                before.setattr(module, "ACTIVE_CONFIG_IDS", (DACUP_CONFIG_ID,))
            requested = api.post("/api/v1/analysis-jobs",
                                 headers=HEADERS | {"Idempotency-Key": "dacup-1"}, json=body)
        assert requested.status_code == 202, requested.text
        job = api.get(requested.json()["status_path"], headers=HEADERS).json()
        assert (job["status"], job["result"]["config_id"]) == ("succeeded", config_id)
        response = api.get(f"/api/v1/analysis-results/{job['result']['analysis_result_id']}/obstacles",
                           headers=HEADERS)
        if config_id == DACUP_CONFIG_ID:
            rejected = api.post("/api/v1/analysis-jobs",
                                headers=HEADERS | {"Idempotency-Key": "new-dacup-request"},
                                json=body | {"client_run_id": "new-dacup-run"})
            assert rejected.status_code == 422, rejected.text
            assert rejected.json()["error"]["code"] == "invalid_input"
            assert api.get(requested.json()["status_path"], headers=HEADERS).json() == job
            with psycopg.connect(pg.readonly_dsn) as connection:
                assert connection.execute("SELECT count(*) FROM simulation.analysis_job").fetchone() == (1,)
    assert calls == [config_id == DACUP_CONFIG_ID]
    if config_id == DACUP_CONFIG_ID:
        assert (response.status_code, response.json()) == (200, OBSTACLES)
    else:
        assert response.status_code == 404
        assert response.json()["error"]["message"] == "이 분석 결과에는 DaCUP 장애물 마스크가 없습니다."


@pytest.mark.parametrize("preview", [PREVIEW, None], ids=["stored-preview", "no-preview"])
def test_same_frame_reuse_preserves_segmentation_for_every_vehicle(pg, preview):
    """Identical-photo reuse keeps existing evidence without inventing missing records."""
    analyzed = []

    def analyze(data, reference_width_m, *, model_dir=None):
        analyzed.append(data)
        # An older run without evidence has neither record; reuse must not invent either one.
        return WidthEstimate("estimated", 2.8, 0.5, "synthetic corridor", PREVIEW, MEASUREMENT)

    _, api = two_vehicle_api(pg, analyze)
    results = []
    with api:
        for index in range(2):
            args = upload()
            args["headers"] = HEADERS | {"Idempotency-Key": f"seg-photo-{index}"}
            registered = api.post("/api/v1/photos", **args)
            assert registered.status_code == 201, registered.text
            requested = api.post("/api/v1/analysis-jobs",
                headers=HEADERS | {"Idempotency-Key": f"seg-job-{index}"},
                json={"client_run_id": f"seg-run-{index}", "photo_id": registered.json()["photo_id"],
                      "config_id": CONFIG_ID, "vehicle_profile_id": VEHICLE_ID})
            assert requested.status_code == 202, requested.text
            job = api.get(requested.json()["status_path"], headers=HEADERS).json()
            assert job["status"] == "succeeded"
            results.append(job["result"])
            assert job["result"]["publication_status"] == "published"
            assert job["result"]["publication_reason_code"] == ("same_frame" if index else None)
            if preview is None and index == 0:
                # Simulate historical missing evidence; new B2 inference requires identity.
                with psycopg.connect(pg.admin_dsn) as admin:
                    admin.execute("UPDATE simulation.analysis_result SET segmentation_preview=NULL, measurement_evidence=NULL")
            states = team_states(api)
            for state in states.values():
                assert state["version"] == index + 1
                response = api.get(
                    f"/api/v1/analysis-results/{state['analysis_result_id']}/segmentation", headers=HEADERS)
                measurement = api.get(
                    f"/api/v1/analysis-results/{state['analysis_result_id']}/measurement", headers=HEADERS)
                if preview is None:
                    assert response.status_code == 404
                    assert response.json()["error"]["message"] == "이 분석 결과에는 저장된 분석 그림이 없습니다."
                    assert measurement.status_code == 404
                    assert measurement.json()["error"]["message"] == "이 분석 결과에는 저장된 측정 근거가 없습니다."
                else:
                    assert response.status_code == 200, response.text
                    assert response.json() == preview
                    assert (measurement.status_code, measurement.json()) == (200, MEASUREMENT)
    assert len(analyzed) == 1
    assert results[0]["analysis_result_id"] != results[1]["analysis_result_id"]


@pytest.mark.parametrize("column", ["segmentation_preview", "measurement_evidence", "obstacle_mask"])
@pytest.mark.parametrize("stored", ["{}", '{"schema": null}', '{"schema": "other"}', "[]", '"text"'])
def test_database_rejects_a_stored_record_that_is_not_a_segmentation_preview(pg, stored, column):
    """schema 키가 없어 ->> 비교가 NULL이 되는 값도 CHECK가 거절한다(§382·§395·§396)."""
    def analyze(data, reference_width_m, *, model_dir=None):
        return WidthEstimate("estimated", 2.8, 0.5, "synthetic corridor", PREVIEW, MEASUREMENT)

    _, api = two_vehicle_api(pg, analyze)
    with api:
        registered = api.post("/api/v1/photos", **upload())
        requested = api.post("/api/v1/analysis-jobs", headers=HEADERS | {"Idempotency-Key": "check-1"},
                             json={"client_run_id": RUN_ID, "photo_id": registered.json()["photo_id"],
                                   "config_id": CONFIG_ID, "vehicle_profile_id": VEHICLE_ID})
        assert api.get(requested.json()["status_path"], headers=HEADERS).json()["status"] == "succeeded"
    with psycopg.connect(pg.admin_dsn) as admin:
        with pytest.raises(psycopg.errors.CheckViolation):
            admin.execute(f"UPDATE simulation.analysis_result SET {column} = '{stored}'::jsonb")


class SegmentationTransaction:
    def __init__(self, row):
        self.row = row
        self.params = []

    @staticmethod
    def table(name):
        return sql.Identifier("real", name)

    def execute(self, query, params):
        assert 'FROM "real"."analysis_result"' in query.as_string()
        self.params.append(params)
        return Cursor(self.row)


@pytest.mark.parametrize(("kind", "record", "missing"), [
    ("segmentation", PREVIEW, "이 분석 결과에는 저장된 분석 그림이 없습니다."),
    ("measurement", MEASUREMENT, "이 분석 결과에는 저장된 측정 근거가 없습니다."),
    ("obstacles", OBSTACLES, "이 분석 결과에는 DaCUP 장애물 마스크가 없습니다."),
])
@pytest.mark.parametrize(("found", "status"), [("record", 200), ("empty", 404), ("absent", 404)])
def test_segmentation_route_returns_the_stored_record_without_a_database(
    monkeypatch, kind, record, missing, found, status,
):
    """The route only reads one scoped row; real is served too and hidden by the screen."""
    tx = SegmentationTransaction({"record": (record,), "empty": (None,), "absent": None}[found])
    monkeypatch.setattr(analysis_jobs, "read_scoped", lambda _request, action: action(tx))
    api = client(photo_analysis_service=PhotoAnalysisService(lambda: None, object_storage()))
    response = api.get(f"/api/v1/analysis-results/analysis-synthetic/{kind}",
                       headers={**HEADERS, "X-Dataset-Id": "real"})
    assert response.status_code == status, response.text
    assert tx.params == [("analysis-synthetic",)]
    message = missing if found == "empty" else "분석 결과를 찾을 수 없습니다."
    if status == 200:
        assert response.json() == record
    else:
        assert response.json()["error"]["code"] == "not_found"
        assert response.json()["error"]["message"] == message


@pytest.mark.parametrize("record", [None, {"schema": "other"}, "not-a-record"])
def test_finish_stores_only_a_segmentation_preview_record(record):
    """An analyzer without SegFormer·measurement evidence leaves the columns empty."""
    estimate = WidthEstimate("estimated", 2.8, 0.5, "synthetic corridor", record, record, record)
    with pytest.raises(AnalysisRuntimeError, match="dependency_unavailable"):
        finish_inserted_preview(estimate)


def test_finish_stores_the_segmentation_preview_record():
    preview, measurement, obstacles = finish_inserted_preview(
        WidthEstimate("estimated", 2.8, 0.5, "synthetic", PREVIEW, MEASUREMENT, OBSTACLES))
    assert (preview.obj, measurement.obj, obstacles.obj) == (PREVIEW, MEASUREMENT, OBSTACLES)


@pytest.mark.parametrize("field", ["id", "revision", "weights_sha256"])
def test_finish_rejects_a_worker_model_that_does_not_match_b2(field):
    preview = {**PREVIEW, "model": {**PREVIEW["model"], field: "stale-b0"}}
    with pytest.raises(AnalysisRuntimeError, match="dependency_unavailable"):
        finish_inserted_preview(WidthEstimate("estimated", 2.8, 0.5, "synthetic", preview))


@pytest.mark.parametrize("status", ["queued", "expired", "live"])
def test_b0_backlog_is_retired_before_b2_admission_without_old_polling(pg, monkeypatch, status):
    _, api = two_vehicle_api(pg, lambda *_a, **_kw: pytest.fail("No inference in admission test"))
    monkeypatch.setattr(api.app.state.photo_analysis_service, "run_job", lambda *_args: None)
    with api:
        photo = api.post("/api/v1/photos", **upload()).json()["photo_id"]

        def submit(key):
            return api.post("/api/v1/analysis-jobs", headers=HEADERS | {"Idempotency-Key": key},
                            json={"client_run_id": key, "photo_id": photo,
                                  "config_id": CONFIG_ID, "vehicle_profile_id": VEHICLE_ID})

        for index in range(4):
            assert submit(f"before-{index}").status_code == 202
        with psycopg.connect(pg.admin_dsn) as admin:
            admin.execute("UPDATE simulation.analysis_job SET config_id='cfg-segformer-b0-corridor-v1'")
            if status != "queued":
                seconds = -60 if status == "expired" else 600
                admin.execute("""UPDATE simulation.analysis_job SET status='running',
                    worker_id='old-worker', claim_token_hash=%s,
                    lease_until=clock_timestamp() + (%s * INTERVAL '1 second')""", ("a" * 64, seconds))
        for index in range(2):
            response = submit(f"after-{index}")
            assert response.status_code == (429 if status == "live" else 202), response.text
    with psycopg.connect(pg.readonly_dsn) as connection:
        rows = connection.execute("""SELECT status, reason_code FROM simulation.analysis_job
            WHERE config_id='cfg-segformer-b0-corridor-v1'""").fetchall()
        assert rows == [("running", None) if status == "live" else
                        ("failed", "dependency_unavailable")] * 4


def finish_inserted_preview(estimate):
    """Run _finish against scripted rows; return the values sent for the two evidence columns."""
    claim = SimpleNamespace(attempt_no=1, worker_id="worker", token_hash="hash", reused=None)
    inserted = []

    class FinishTransaction:
        rows = iter([
            (ROAD_ID, VEHICLE_ID, PHOTO_ID, CONFIG_ID, 1, 0, "running", 1, "worker", "hash", True, None, None),
            # road_status: version, latest_input_sequence, 적용 판단 없음(DECISIONS §410)
            (0.3, 0.3), [], (2.5,), (0, 1, None),
        ])

        @staticmethod
        def table(name):
            return sql.Identifier("simulation", name)

        def execute(self, query, params=()):
            if "INSERT INTO" in query.as_string() and "analysis_result" in query.as_string():
                inserted.append(params)
                return Cursor(None)
            if query.as_string().lstrip().startswith("UPDATE"):
                return Cursor(None)
            return Cursor(next(self.rows))

    service = PhotoAnalysisService(lambda: None, object_storage())
    service._write = lambda _context, action: action(FinishTransaction())
    assert service._finish(None, "job-synthetic", claim, estimate=estimate, failure=None)
    [params] = inserted
    return params[-3], params[-2], params[-1]


@pytest.mark.parametrize(("source_kind", "dataset"), [
    ("field_photo", "simulation"), ("saved_video_frame", "simulation"),
    ("simulation", "real"), ("unknown", "real"),
])
def test_analysis_rejects_photo_dataset_mismatch(source_kind, dataset):
    from firelane_api.errors import ApiError

    tx = QueueTransaction()
    tx.context = SimpleNamespace(dataset_id=dataset, actor_id="synthetic-operator")
    tx.rows = iter([None, None, (ROAD_ID, "available", source_kind, None),
                    (ROAD_ID, "available", source_kind, None, CAMERA_ID)])
    service = PhotoAnalysisService(lambda: None, object_storage())
    with pytest.raises(ApiError):
        service.enqueue(tx, client_run_id=RUN_ID, photo_id=PHOTO_ID,
                        config_id=CONFIG_ID, vehicle_profile_id=VEHICLE_ID)
    assert len(tx.calls) == 4  # Admission lock, replay lookup and locked photo reread.


def test_explicit_old_photo_reanalysis_runs_ai_after_identical_new_photo(pg):
    """A→동일 바이트 B→A 재분석에서도 새 사진 재사용과 의도한 재실행을 구분한다."""
    analyzed = []

    def analyze(data, reference_width_m, *, model_dir=None):
        analyzed.append(data)
        return WidthEstimate("estimated", 3.1 if len(analyzed) == 1 else 3.5,
                             0.5, "synthetic corridor", PREVIEW)

    _, api = two_vehicle_api(pg, analyze)

    def register(key):
        args = upload()
        args["headers"] = HEADERS | {"Idempotency-Key": key}
        response = api.post("/api/v1/photos", **args)
        assert response.status_code == 201, response.text
        return response.json()["photo_id"]

    def run(photo_id, key):
        response = api.post("/api/v1/analysis-jobs",
            headers=HEADERS | {"Idempotency-Key": key},
            json={"client_run_id": key, "photo_id": photo_id,
                  "config_id": CONFIG_ID, "vehicle_profile_id": VEHICLE_ID})
        assert response.status_code == 202, response.text
        finished = api.get(response.json()["status_path"], headers=HEADERS)
        assert finished.status_code == 200, finished.text
        job = finished.json()
        assert job["status"] == "succeeded", job
        return job["result"]

    with api:
        photo_a = register("older-photo-a")
        first = run(photo_a, "older-run-a")
        assert len(analyzed) == 1 and first["publication_reason_code"] is None

        photo_b = register("older-photo-b")
        assert photo_a != photo_b
        second = run(photo_b, "older-run-b")
        assert len(analyzed) == 1 and second["publication_reason_code"] == "same_frame"

        repeated = run(photo_a, "older-run-a-again")
        assert len(analyzed) == 2
        assert repeated["publication_status"] == "published"
        assert repeated["publication_reason_code"] is None
        assert repeated["raw_free_width_m"] == 3.5
        assert all(state["version"] == 3 for state in team_states(api).values())


@pytest.fixture
def scoped_capture_reuse(pg, monkeypatch):
    """기존 회차·사진 HTTP 경로와 실제 PostgreSQL. 모델/비교기만 합성 입력을 사용한다."""
    from tests import test_api_capture_requests as capture

    analyzed, compared = [], []
    comparison = {"action": "reuse", "code": "synthetic_unchanged"}
    frames = []
    for red in (20, 70, 120):
        stream = io.BytesIO()
        Image.new("RGB", (8, 6), (red, 40, 60)).save(stream, "PNG")
        frames.append(stream.getvalue())

    def analyze(data, reference_width_m, *, model_dir=None):
        analyzed.append(data)
        preview = segment_photo.build_preview(
            {"sha256": hashlib.sha256(data).hexdigest(), "width": 8, "height": 6},
            [13] * 24 + [0] * 24, 0.01)
        width = {1: 2.0, 2: 5.0}.get(len(analyzed), 3.0)
        measurement = MEASUREMENT | {"source": preview["source"], "width_m": width}
        return WidthEstimate("estimated", width, 0.5, "synthetic", preview, measurement=measurement)

    def compare(before, after):
        compared.append((before, after))
        return comparison.copy()

    with capture.api(pg) as api:
        service = api.app.state.photo_analysis_service
        monkeypatch.setattr(service, "_analyzer", analyze)
        monkeypatch.setattr(service, "_comparer", compare)

        def run_round(frames, *, scenario="scenario-test", corrupt=None):
            key = uuid.uuid4().hex
            created = capture.create(api, key=key, scenario_id=scenario)
            assert created.status_code == 201, created.text
            request_id = created.json()["capture_request_id"]
            items = [capture.item(direction, client_run_id=str(uuid.uuid4())) for direction, _ in frames]
            claimed = capture.put(api, request_id, capture.report(1, items))
            assert claimed.status_code == 200, claimed.text
            version, jobs = claimed.json()["version"], []
            for index, (direction, content) in enumerate(frames):
                photo = capture.register_photo(api, content=content, scenario_id=scenario)
                items[index] = capture.photographed(photo, direction,
                    client_run_id=items[index]["client_run_id"])
                registered = capture.put(api, request_id, capture.report(version, items))
                assert registered.status_code == 200, registered.text
                version = registered.json()["version"]
                if corrupt is not None:
                    # 불완전/모호한 기존 저장 기록은 HTTP가 만들지 못한다. 관리자 fixture로만 구성한다.
                    with psycopg.connect(pg.admin_dsn) as admin:
                        altered = corrupt(json.loads(json.dumps(items)))
                        admin.execute("UPDATE simulation.capture_request SET items=%s::jsonb WHERE id=%s",
                                      (json.dumps(altered), request_id))
                job = capture.analyze(api, photo["photo_id"], items[index]["client_run_id"])
                jobs.append(job)
                items[index] = capture.analysed(photo, job, direction) | {
                    "client_run_id": items[index]["client_run_id"]}
            if corrupt is None:
                finished = capture.put(api, request_id, capture.report(version, items, "completed"))
                assert finished.status_code == 200, finished.text
            return jobs

        def manual(content, *, scenario="scenario-test"):
            photo = capture.register_photo(api, content=content, scenario_id=scenario)
            return capture.analyze(api, photo["photo_id"], str(uuid.uuid4()))

        def evidence(job):
            path = f"/api/v1/analysis-results/{job['result']['analysis_result_id']}"
            responses = [api.get(f"{path}/{kind}", headers=capture.headers(capture.SCENE3D))
                         for kind in ("segmentation", "measurement")]
            assert all(response.status_code == 200 for response in responses)
            return [response.json() for response in responses]

        yield SimpleNamespace(run_round=run_round, manual=manual, analyzed=analyzed,
                              compared=compared, comparison=comparison, frames=frames, evidence=evidence)


def test_capture_reuse_keeps_opposite_directions_separate_across_two_rounds(scoped_capture_reuse):
    test = scoped_capture_reuse
    north, south = test.frames[:2]
    # 비교기가 서로 다른 PNG도 '무변화'라고 해도, 반대 방향을 비교기에 넘기면 안 된다.
    first = test.run_round([("north", north), ("south", south)])
    assert [job["result"]["raw_free_width_m"] for job in first] == [2.0, 5.0]
    assert test.analyzed == [north, south] and test.compared == []
    second = test.run_round([("north", north), ("south", south)])
    assert test.analyzed == [north, south] and test.compared == []
    assert [job["result"]["publication_reason_code"] for job in second] == ["same_frame", "same_frame"]
    assert [job["result"]["raw_free_width_m"] for job in second] == [2.0, 5.0]
    for before, after in zip(first, second, strict=True):
        assert test.evidence(after) == test.evidence(before)


def test_capture_changed_north_compares_only_north_and_runs_analysis(scoped_capture_reuse):
    test = scoped_capture_reuse
    north, south, changed = test.frames
    test.run_round([("north", north), ("south", south)])
    test.comparison.update(action="measure", code="synthetic_changed")
    second = test.run_round([("north", changed), ("south", south)])
    assert test.analyzed == [north, south, changed]
    assert test.compared == [(north, changed)]
    assert second[0]["result"]["raw_free_width_m"] == 3.0
    assert second[1]["result"]["publication_reason_code"] == "same_frame"


@pytest.mark.parametrize("automatic", [False, True])
def test_simulation_reuse_does_not_cross_scenarios(scoped_capture_reuse, automatic):
    test = scoped_capture_reuse
    for scenario in ("scenario-one", "scenario-two"):
        if automatic:
            test.run_round([("north", image_bytes())], scenario=scenario)
        else:
            test.manual(image_bytes(), scenario=scenario)
    assert len(test.analyzed) == 2 and test.compared == []


@pytest.mark.parametrize("case", ["first-photo", "latest", "newer-input", "changed-version"])
def test_failure_invalidation_is_separate_from_cross_scenario_reuse(pg, monkeypatch, case):
    """다른 시나리오의 RGB/폭은 쓰지 않아도 기존 실패 무효화와 경합 보호는 유지한다."""
    analyzed, compared = [], []

    def analyze(data, reference_width_m, *, model_dir=None):
        analyzed.append(data)
        if data == image_bytes() and case != "first-photo":
            return WidthEstimate("estimated", 3.5, 0.5, "synthetic", PREVIEW)
        # _claim 뒤 다른 입력/판단이 앞선 경우를 전용 DB에서 재현한다.
        column = {"newer-input": "latest_input_sequence", "changed-version": "version"}.get(case)
        if column:
            with psycopg.connect(pg.admin_dsn) as admin:
                admin.execute(sql.SQL("UPDATE simulation.road_status SET {c}={c}+1 WHERE road_segment_id=%s").format(
                    c=sql.Identifier(column)), (ROAD_ID,))
        return WidthEstimate("unavailable", None, None, "synthetic missing road")

    service, api = two_vehicle_api(pg, analyze)

    def compare(before, after):
        compared.append((before, after))
        return {"action": "reuse", "code": "synthetic_unchanged"}

    monkeypatch.setattr(service, "_comparer", compare)
    stream = io.BytesIO()
    Image.new("RGB", (8, 6), (100, 40, 60)).save(stream, "PNG")
    changed = stream.getvalue()

    def run(key, scenario, content):
        args = upload(photo=content, info=metadata() | {"scenario_id": scenario})
        args["headers"] = HEADERS | {"Idempotency-Key": f"photo-{key}"}
        photo = api.post("/api/v1/photos", **args)
        assert photo.status_code == 201, photo.text
        queued = api.post("/api/v1/analysis-jobs",
            headers=HEADERS | {"Idempotency-Key": f"job-{key}"},
            json={"client_run_id": f"run-{key}", "photo_id": photo.json()["photo_id"],
                  "config_id": CONFIG_ID, "vehicle_profile_id": VEHICLE_ID})
        assert queued.status_code == 202, queued.text
        return api.get(queued.json()["status_path"], headers=HEADERS).json()

    with api:
        if case != "first-photo":
            assert run("a", "scenario-a", image_bytes())["status"] == "succeeded"
        failed = run("b", "scenario-b", changed)
        assert failed["status"] == "failed" and failed["reason_code"] == "width_unavailable"
        expected = "observation_cleared" if case == "latest" else "observation_kept"
        assert failed["result"]["publication_reason_code"] == expected
        assert failed["result"]["raw_free_width_m"] is None
        # 다른 시나리오 기준은 비교기에도 넘기지 않으며 B는 반드시 직접 분석한다.
        assert compared == []
        assert analyzed == ([changed] if case == "first-photo" else [image_bytes(), changed])
        states = team_states(api)
        for state in states.values():
            if case in ("first-photo", "latest"):
                assert state["observation_state"] == "missing" and state["analysis_result_id"] is None
                assert state["version"] == (0 if case == "first-photo" else 2)
            else:
                assert state["observation_state"] == "current" and state["analysis_result_id"] is not None
                assert state["version"] == (2 if case == "changed-version" else 1)


@pytest.mark.parametrize("automatic_first", [False, True])
def test_manual_and_automatic_simulation_photos_do_not_mix_reuse(scoped_capture_reuse, automatic_first):
    test = scoped_capture_reuse
    for automatic in (automatic_first, not automatic_first):
        if automatic:
            test.run_round([("north", image_bytes())])
        else:
            test.manual(image_bytes())
    assert len(test.analyzed) == 2 and test.compared == []


@pytest.mark.parametrize("bad_scope", ["duplicate", "unreported-photo", "wrong-camera", "wrong-road"])
def test_ambiguous_or_unverified_capture_context_never_reuses(scoped_capture_reuse, bad_scope):
    test = scoped_capture_reuse
    test.run_round([("north", image_bytes())])

    def corrupt(items):
        if bad_scope == "duplicate":
            return items + [items[0] | {"direction_id": "another-direction"}]
        field, value = {"unreported-photo": ("photo_id", None),
                        "wrong-camera": ("camera_id", "another-camera"),
                        "wrong-road": ("road_segment_id", "another-road")}[bad_scope]
        items[0][field] = value
        return items

    test.run_round([("north", image_bytes())], corrupt=corrupt)
    assert len(test.analyzed) == 2 and test.compared == []


def test_legacy_manual_simulation_still_reuses_within_its_scenario(scoped_capture_reuse):
    test = scoped_capture_reuse
    test.manual(image_bytes())
    second = test.manual(image_bytes())
    assert len(test.analyzed) == 1 and test.compared == []
    assert second["result"]["publication_reason_code"] == "same_frame"


def test_legacy_real_photo_reuse_keeps_existing_non_capture_path(pg):
    analyzed = []

    def analyze(data, reference_width_m, *, model_dir=None):
        analyzed.append(data)
        return WidthEstimate("estimated", 2.0, 0.5, "synthetic", PREVIEW)

    _, api = two_vehicle_api(pg, analyze)
    # 전용 fixture DB의 합성 도로/차량만 real에 놓는다. 현장 데이터나 실물 사진은 사용하지 않는다.
    with psycopg.connect(pg.admin_dsn) as admin:
        for table in ("road_node", "road_segment", "vehicle_profile", "road_status"):
            admin.execute(sql.SQL("INSERT INTO real.{} SELECT * FROM simulation.{}").format(
                sql.Identifier(table), sql.Identifier(table)))
    with api:
        results = []
        for number in (1, 2):
            info = metadata() | {"source_kind": "field_photo"}
            info.pop("scenario_id")
            info.pop("scene_version")
            args = upload(info=info)
            args["files"].pop("experiment_manifest")
            args["headers"] = HEADERS | {"X-Dataset-Id": "real", "Idempotency-Key": f"real-photo-{number}"}
            photo = api.post("/api/v1/photos", **args)
            assert photo.status_code == 201, photo.text
            accepted = api.post("/api/v1/analysis-jobs",
                headers=HEADERS | {"X-Dataset-Id": "real", "Idempotency-Key": f"real-job-{number}"},
                json={"client_run_id": f"real-run-{number}", "photo_id": photo.json()["photo_id"],
                      "config_id": CONFIG_ID, "vehicle_profile_id": VEHICLE_ID})
            assert accepted.status_code == 202, accepted.text
            job = api.get(accepted.json()["status_path"], headers=HEADERS | {"X-Dataset-Id": "real"}).json()
            assert job["status"] == "succeeded", job
            results.append(job["result"])
        assert len(analyzed) == 1
        assert results[1]["publication_reason_code"] == "same_frame"
        assert results[1]["raw_free_width_m"] == 2.0


@pytest.mark.parametrize("retired_config", [None, "cfg-segformer-b0-corridor-v1",
                                           "cfg-segformer-dacup-corridor-v1", DACUP_CONFIG_ID])
def test_resent_identical_photo_reuses_previous_result_without_ai(pg, retired_config):
    """직전 사진이 다시 전달되면 AI를 다시 돌리지 않고, 다른 사진·같은 사진 재분석은 새로 분석한다."""
    with psycopg.connect(pg.admin_dsn) as admin:
        admin.execute("INSERT INTO simulation.road_node (id) VALUES ('frame-a'), ('frame-b')")
        admin.execute("""INSERT INTO simulation.road_segment
            (id, from_node_id, to_node_id, length_m, direction, reference_width_m)
            VALUES (%s, 'frame-a', 'frame-b', 10, 'both', 6.2)""", (ROAD_ID,))
        admin.execute("""INSERT INTO simulation.vehicle_profile
            (id, name, input_width_m, width_basis)
            VALUES (%s, 'Synthetic pumper', 2.5, 'mirror_included')""", (VEHICLE_ID,))
        admin.execute("""INSERT INTO simulation.road_status
            (road_segment_id, vehicle_profile_id, observation_state)
            VALUES (%s, %s, 'missing')""", (ROAD_ID, VEHICLE_ID))
    factory = lambda: psycopg.connect(pg.api_dsn)  # noqa: E731
    storage = ObjectStorage(
        store=MemoryObjectStore(), connection_factory=factory,
        max_bytes={"photo": 64 * 1024, "manifest": 64 * 1024},
        privacy_verifier=lambda _context, status, ref:
            status == "not_required" and ref == "synthetic-reviewed",
    )
    analyzed = []

    def analyze(data, reference_width_m, *, model_dir=None):
        analyzed.append(data)
        return WidthEstimate("estimated", 3.1 if len(analyzed) == 1 else 3.5, 0.5, "synthetic", PREVIEW)

    api = client(
        idempotency_executor=PostgresIdempotencyExecutor(factory, claim_timeout_ms=10_000),
        read_executor=PostgresReadExecutor(factory), object_storage=storage,
        photo_analysis_service=PhotoAnalysisService(factory, storage, analyzer=analyze),
    )
    first_frame = image_bytes()
    other = io.BytesIO()
    Image.new("RGB", (8, 6), (200, 40, 60)).save(other, format="PNG")

    def register(data, key):
        args = upload(photo=data)
        args["headers"] = {**HEADERS, "Idempotency-Key": key}
        response = api.post("/api/v1/photos", **args)
        assert response.status_code == 201, response.text
        return response.json()["photo_id"]

    def run(photo_id, key):
        requested = api.post("/api/v1/analysis-jobs", headers={**HEADERS, "Idempotency-Key": key},
                             json={"client_run_id": key, "photo_id": photo_id,
                                   "config_id": CONFIG_ID, "vehicle_profile_id": VEHICLE_ID})
        assert requested.status_code == 202, requested.text
        body = api.get(f"/api/v1/analysis-jobs/{requested.json()['job_id']}", headers=HEADERS).json()
        assert body["status"] == "succeeded" and body["client_run_id"] == key
        return body["result"]

    def road():
        return api.get("/api/v1/roads/status", headers=HEADERS, params={
            "vehicle_profile_id": VEHICLE_ID, "road_segment_id": ROAD_ID}).json()["items"][0]

    with api:
        first = run(register(first_frame, "frame-1"), "run-1")
        assert first["publication_status"] == "published"
        assert road()["version"] == 1

        if retired_config:
            # Simulate preserved pre-upgrade history, without executing a retired model.
            with psycopg.connect(pg.admin_dsn) as admin:
                admin.execute("UPDATE simulation.analysis_job SET config_id=%s", (retired_config,))
                admin.execute("UPDATE simulation.analysis_result SET config_id=%s", (retired_config,))

        resent_photo = register(first_frame, "frame-2-resent")
        resent = run(resent_photo, "run-2")
        if retired_config:
            assert len(analyzed) == 2
            assert resent["raw_free_width_m"] == 3.5
            assert resent["config_id"] == CONFIG_ID
            assert resent["publication_reason_code"] not in ("same_frame", "frame_unchanged")
            return
        assert len(analyzed) == 1  # 같은 바이트의 새 사진은 AI를 다시 실행하지 않는다.
        assert (resent["publication_status"], resent["publication_reason_code"],
                resent["road_status_version"]) == ("published", "same_frame", 2)
        assert resent["raw_free_width_m"] == first["raw_free_width_m"]
        assert resent["color"] == first["color"]
        current = road()
        assert (current["version"], current["analysis_result_id"]) == (2, resent["analysis_result_id"])

        rerun = run(resent_photo, "run-3")  # 같은 사진 ID 재분석은 사용자가 의도한 재실행이다.
        assert len(analyzed) == 2 and rerun["publication_status"] == "published"

        changed = run(register(other.getvalue(), "frame-3"), "run-4")
        assert len(analyzed) == 3 and changed["publication_status"] == "published"
        assert road()["version"] == 4

@pytest.mark.parametrize("case", ["queued", "replaced"])
def test_reuse_publication_and_replaced_input(pg, monkeypatch, case):
    """직전 사진이 다시 전달되면 AI를 다시 돌리지 않고, 다른 사진·같은 사진 재분석은 새로 분석한다."""
    with psycopg.connect(pg.admin_dsn) as admin:
        admin.execute("INSERT INTO simulation.road_node (id) VALUES ('frame-a'), ('frame-b')")
        admin.execute("""INSERT INTO simulation.road_segment
            (id, from_node_id, to_node_id, length_m, direction, reference_width_m)
            VALUES (%s, 'frame-a', 'frame-b', 10, 'both', 6.2)""", (ROAD_ID,))
        admin.execute("""INSERT INTO simulation.vehicle_profile
            (id, name, input_width_m, width_basis)
            VALUES (%s, 'Synthetic pumper', 2.5, 'mirror_included')""", (VEHICLE_ID,))
        admin.execute("""INSERT INTO simulation.road_status
            (road_segment_id, vehicle_profile_id, observation_state)
            VALUES (%s, %s, 'missing')""", (ROAD_ID, VEHICLE_ID))
    factory = lambda: psycopg.connect(pg.api_dsn)  # noqa: E731
    storage = ObjectStorage(
        store=MemoryObjectStore(), connection_factory=factory,
        max_bytes={"photo": 64 * 1024, "manifest": 64 * 1024},
        privacy_verifier=lambda _context, status, ref:
            status == "not_required" and ref == "synthetic-reviewed",
    )
    analyzed = []

    def analyze(data, reference_width_m, *, model_dir=None):
        analyzed.append(data)
        return WidthEstimate("estimated", 3.1 if len(analyzed) == 1 else 3.5, 0.5, "synthetic", PREVIEW)

    api = client(
        idempotency_executor=PostgresIdempotencyExecutor(factory, claim_timeout_ms=10_000),
        read_executor=PostgresReadExecutor(factory), object_storage=storage,
        photo_analysis_service=PhotoAnalysisService(factory, storage, analyzer=analyze,
            comparer=lambda *_: {"action": "reuse", "code": "unchanged"}),
    )
    first_frame = image_bytes()
    other = io.BytesIO()
    Image.new("RGB", (8, 6), (200, 40, 60)).save(other, format="PNG")

    def register(data, key):
        args = upload(photo=data)
        args["headers"] = {**HEADERS, "Idempotency-Key": key}
        response = api.post("/api/v1/photos", **args)
        assert response.status_code == 201, response.text
        return response.json()["photo_id"]

    def run(photo_id, key):
        requested = api.post("/api/v1/analysis-jobs", headers={**HEADERS, "Idempotency-Key": key},
                             json={"client_run_id": key, "photo_id": photo_id,
                                   "config_id": CONFIG_ID, "vehicle_profile_id": VEHICLE_ID})
        assert requested.status_code == 202, requested.text
        body = api.get(f"/api/v1/analysis-jobs/{requested.json()['job_id']}", headers=HEADERS).json()
        assert body["status"] == "succeeded" and body["client_run_id"] == key
        return body["result"]

    def road():
        return api.get("/api/v1/roads/status", headers=HEADERS, params={
            "vehicle_profile_id": VEHICLE_ID, "road_segment_id": ROAD_ID}).json()["items"][0]

    with api:
        first_photo = register(first_frame, "frame-1")
        if case == "queued":
            service = api.app.state.photo_analysis_service
            real_run = service.run_job
            jobs = []
            monkeypatch.setattr(service, "run_job", lambda context, job_id: jobs.append((context, job_id)))
            for number, photo in enumerate([first_photo, register(first_frame, "frame-2")]):
                response = api.post("/api/v1/analysis-jobs", headers={**HEADERS, "Idempotency-Key": f"q-{number}"},
                    json={"client_run_id": f"q-{number}", "photo_id": photo,
                          "config_id": CONFIG_ID, "vehicle_profile_id": VEHICLE_ID})
                assert response.status_code == 202
            monkeypatch.setattr(service, "run_job", real_run)
            for context, job_id in jobs:
                real_run(context, job_id)
            assert len(analyzed) == 1
            assert road()["observation_state"] == "current"
            assert road()["version"] == 1
            last = api.get(f"/api/v1/analysis-jobs/{jobs[-1][1]}", headers=HEADERS).json()["result"]
            assert road()["analysis_result_id"] == last["analysis_result_id"]
        else:
            run(first_photo, "run-1")
            changed = api.put(f"/api/v1/photos/{first_photo}",
                headers={**HEADERS, "Idempotency-Key": "replace"},
                data={"metadata": json.dumps({**metadata(), "expected_version": 1})},
                files={"file": ("new.png", other.getvalue(), "image/png")})
            assert changed.status_code == 200, changed.text
            result = run(register(other.getvalue(), "frame-2"), "run-2")
            assert len(analyzed) == 2
            assert result["raw_free_width_m"] == 3.5
            assert result["publication_reason_code"] is None


# Team vehicle status rows for the road: (vehicle, version, latest_input_sequence, DB width).
MIDSIZE_STATE = (VEHICLE_ID, 3, 4, 2.5)
NARROW_STATE = (NARROW_VEHICLE_ID, 0, 0, 1.9)


@pytest.mark.parametrize(("vehicle_id", "states", "error"), [
    (NARROW_VEHICLE_ID, [MIDSIZE_STATE, NARROW_STATE], None),
    (VEHICLE_ID, [MIDSIZE_STATE, NARROW_STATE], None),
    (VEHICLE_ID, [MIDSIZE_STATE], None),  # the light pumper is not loaded yet
    # A DB width that differs from the registered team value stops before any write (§372·§373).
    (NARROW_VEHICLE_ID, [MIDSIZE_STATE, (NARROW_VEHICLE_ID, 0, 0, 2.5)], "policy_unresolved"),
    (VEHICLE_ID, [MIDSIZE_STATE, (NARROW_VEHICLE_ID, 0, 0, 2.0)], "policy_unresolved"),
    (NARROW_VEHICLE_ID, [MIDSIZE_STATE], "invalid_input"),
    ("vehicle-unregistered", [MIDSIZE_STATE, NARROW_STATE], "invalid_input"),
])
def test_one_job_takes_its_own_sequence_for_every_loaded_team_vehicle(vehicle_id, states, error):
    """One request queues one job; each team vehicle row gets its own input sequence (§373)."""
    from firelane_api.errors import ApiError

    tx = QueueTransaction()
    tx.context = SimpleNamespace(dataset_id="simulation", actor_id="synthetic-operator")
    tx.rows = iter([None, None, (ROAD_ID, "available", "simulation", None),
                    (ROAD_ID, "available", "simulation", None, CAMERA_ID), (0.3, 0.3), states,
                    (0,), (NOW,), *[None] * (2 * len(states))])
    service = PhotoAnalysisService(lambda: None, object_storage())

    def enqueue():
        return service.enqueue(tx, client_run_id=RUN_ID, photo_id=PHOTO_ID,
                               config_id=CONFIG_ID, vehicle_profile_id=vehicle_id)

    def writes(kind):
        return [params for query, params in tx.calls if query.startswith(kind)]

    if error is not None:
        with pytest.raises(ApiError) as raised:
            enqueue()
        assert raised.value.code == error
        assert writes("INSERT") == writes("UPDATE") == []
        return
    job_id = enqueue()["job_id"]
    assert tx.calls[5][1] == (ROAD_ID, sorted(TEAM_VEHICLE_WIDTHS_M))
    expected = {vehicle: (latest + 1, version) for vehicle, version, latest, _ in states}
    [job, *extras] = writes("INSERT")
    assert job[6:] == (vehicle_id, *expected[vehicle_id], None, None)
    assert sorted(extras) == sorted((job_id, vehicle, *sequence_base)
                                    for vehicle, sequence_base in expected.items()
                                    if vehicle != vehicle_id)
    assert sorted(writes("UPDATE")) == sorted((sequence, ROAD_ID, vehicle)
                                              for vehicle, (sequence, _) in expected.items())
    assert "COLLATE \"C\"" in tx.calls[5][0] and "FOR UPDATE OF s" in tx.calls[5][0]


@pytest.mark.parametrize(("raw", "midsize", "narrow"), [
    (2.19, "red", "red"),
    (2.2, "red", "yellow"),       # light pumper margin 0.0
    (2.6, "red", "green"),
    (2.799999999, "red", "green"),
    (2.8, "yellow", "green"),     # midsize margin 0.0
])
def test_same_width_judges_each_team_vehicle_with_its_own_width(raw, midsize, narrow):
    """Between 2.2m and 2.8m before deduction only the 1.9m light pumper can pass."""
    colors = {vehicle: classify_width(raw, 0.3, width, 0.3)["color"]
              for vehicle, width in TEAM_VEHICLE_WIDTHS_M.items()}
    assert colors == {VEHICLE_ID: midsize, NARROW_VEHICLE_ID: narrow}


@pytest.mark.parametrize("read_failure", [False, True])
def test_frame_comparison_reuses_unchanged_and_clears_failed_change(pg, monkeypatch, read_failure):
    """기준 사진 대비 무변화는 AI 없이 재사용, 변화 뒤 실패는 과거 값을 현재 상태로 남기지 않는다."""
    with psycopg.connect(pg.admin_dsn) as admin:
        admin.execute("INSERT INTO simulation.road_node (id) VALUES ('cmp-a'), ('cmp-b')")
        admin.execute("""INSERT INTO simulation.road_segment
            (id, from_node_id, to_node_id, length_m, direction, reference_width_m)
            VALUES (%s, 'cmp-a', 'cmp-b', 10, 'both', 6.2)""", (ROAD_ID,))
        admin.execute("""INSERT INTO simulation.vehicle_profile
            (id, name, input_width_m, width_basis)
            VALUES (%s, 'Synthetic pumper', 2.5, 'mirror_included')""", (VEHICLE_ID,))
        admin.execute("""INSERT INTO simulation.road_status
            (road_segment_id, vehicle_profile_id, observation_state)
            VALUES (%s, %s, 'missing')""", (ROAD_ID, VEHICLE_ID))
        admin.execute("""INSERT INTO simulation.vehicle_profile (id, name, input_width_m, width_basis)
            VALUES (%s, 'Narrow', 1.9, 'unknown')""", (NARROW_VEHICLE_ID,))
        admin.execute("""INSERT INTO simulation.road_status (road_segment_id, vehicle_profile_id, observation_state)
            VALUES (%s, %s, 'missing')""", (ROAD_ID, NARROW_VEHICLE_ID))
    factory = lambda: psycopg.connect(pg.api_dsn)  # noqa: E731
    storage = ObjectStorage(
        store=MemoryObjectStore(), connection_factory=factory,
        max_bytes={"photo": 64 * 1024, "manifest": 64 * 1024},
        privacy_verifier=lambda _context, status, ref:
            status == "not_required" and ref == "synthetic-reviewed",
    )
    frames = {}
    for name, shade in zip("ABCDEF", (10, 50, 90, 130, 170, 210), strict=True):
        output = io.BytesIO()
        Image.new("RGB", (8, 6), (shade, 40, 60)).save(output, format="PNG")
        frames[name] = output.getvalue()
    name_of = {data: name for name, data in frames.items()}
    reference_preview = segment_photo.build_preview(
        {"sha256": hashlib.sha256(frames["A"]).hexdigest(), "width": 8, "height": 6},
        [13] * 24 + [0] * 24, 0.01,
    )
    estimates = iter([
        WidthEstimate("estimated", 3.1, 0.5, "synthetic", reference_preview),  # A 첫 사진
        *([] if read_failure else [WidthEstimate("unavailable", None, None, "synthetic missing")]),
        WidthEstimate("estimated", 3.5, 0.5, "synthetic", PREVIEW),           # E 비교 불가 → 재측정
        WidthEstimate("estimated", 3.6, 0.5, "synthetic", PREVIEW),           # F 비교 오류 → 재측정
    ])
    analyzed, compared = [], []

    def analyze(data, reference_width_m, *, model_dir=None):
        analyzed.append(name_of[data])
        return next(estimates)

    outcomes = {"B": {"action": "reuse", "code": "unchanged"},
                "C": {"action": "measure", "code": "changed"},
                "D": {"action": "reuse", "code": "unchanged"},
                "E": {"action": "measure", "code": "camera_moved"}}

    def compare(reference, current):
        compared.append((name_of[reference], name_of[current]))
        if name_of[current] == "F":
            raise RuntimeError("synthetic comparison failure")
        return outcomes[name_of[current]]

    api = client(
        idempotency_executor=PostgresIdempotencyExecutor(factory, claim_timeout_ms=10_000),
        read_executor=PostgresReadExecutor(factory), object_storage=storage,
        photo_analysis_service=PhotoAnalysisService(factory, storage, analyzer=analyze,
                                                    comparer=compare),
    )

    original_read = api.app.state.photo_analysis_service._read_photo
    def read_photo(claim):
        data = original_read(claim)
        if read_failure and data == frames["C"]:
            from firelane_api.storage import StorageUnavailable
            raise StorageUnavailable("synthetic unreadable current photo")
        return data
    monkeypatch.setattr(api.app.state.photo_analysis_service, "_read_photo", read_photo)

    def run(name):
        args = upload(photo=frames[name])
        args["headers"] = {**HEADERS, "Idempotency-Key": f"photo-{name}"}
        registered = api.post("/api/v1/photos", **args)
        assert registered.status_code == 201, registered.text
        requested = api.post("/api/v1/analysis-jobs", headers={**HEADERS, "Idempotency-Key": f"job-{name}"},
                             json={"client_run_id": f"run-{name}", "photo_id": registered.json()["photo_id"],
                                   "config_id": CONFIG_ID, "vehicle_profile_id": VEHICLE_ID})
        assert requested.status_code == 202, requested.text
        return api.get(f"/api/v1/analysis-jobs/{requested.json()['job_id']}", headers=HEADERS).json()

    def road(scenario_id=None):
        params = {"vehicle_profile_id": VEHICLE_ID, "road_segment_id": ROAD_ID}
        if scenario_id is not None:
            params["scenario_id"] = scenario_id
        return api.get("/api/v1/roads/status", headers=HEADERS, params=params).json()["items"][0]

    scenario = metadata()["scenario_id"]  # 사진 A~F는 모두 같은 시나리오다.
    with api:
        first = run("A")["result"]
        assert first["publication_status"] == "published" and road()["version"] == 1
        assert road(scenario)["analysis_result_id"] == first["analysis_result_id"]
        evidence = api.get(
            f"/api/v1/analysis-results/{first['analysis_result_id']}/segmentation", headers=HEADERS)
        assert evidence.status_code == 200, evidence.text
        assert evidence.json() == reference_preview

        unchanged = run("B")["result"]  # 무변화: AI 없이 기준 폭을 새 사진 결과로 게시
        assert (unchanged["publication_status"], unchanged["publication_reason_code"]) == (
            "published", "frame_unchanged")
        assert unchanged["raw_free_width_m"] == 3.1 and road()["version"] == 2
        # B는 A와 바이트가 다르다. 폭 재사용이 A의 분석 그림을 B의 그림으로 만들지는 않는다.
        assert frames["A"] != frames["B"]
        evidence = api.get(
            f"/api/v1/analysis-results/{unchanged['analysis_result_id']}/segmentation", headers=HEADERS)
        assert evidence.status_code == 404, evidence.text
        assert evidence.json()["error"]["message"] == "이 분석 결과에는 저장된 분석 그림이 없습니다."

        failed = run("C")  # 변화 뒤 측정 실패: 과거 성공값을 현재 통과값으로 남기지 않는다
        assert failed["status"] == "failed" and failed["result"]["publication_status"] == "history_only"
        assert failed["result"]["publication_reason_code"] == "observation_cleared"
        cleared = road()
        assert (cleared["observation_state"], cleared["analysis_result_id"], cleared["ai_color"],
                cleared["version"]) == ("missing", None, None, 3)
        # 시나리오별 조회도 과거 성공(A·B)을 골라 통행 가능으로 되살리지 않는다(DECISIONS §412).
        by_scenario = road(scenario)
        assert (by_scenario["observation_state"], by_scenario["analysis_result_id"],
                by_scenario["effective_passability"], by_scenario["version"]) == (
            "missing", None, "review_required", 3)

        narrow = api.get("/api/v1/roads/status", headers=HEADERS, params={
            "vehicle_profile_id": NARROW_VEHICLE_ID, "road_segment_id": ROAD_ID}).json()["items"][0]
        assert (narrow["observation_state"], narrow["analysis_result_id"], narrow["version"]) == ("missing", None, 3)

        restored = run("D")["result"]  # 기준 장면으로 돌아오면 기준 값을 다시 게시한다
        assert restored["publication_status"] == "published" and restored["raw_free_width_m"] == 3.1
        assert (road()["observation_state"], road()["version"]) == ("current", 4)
        assert (road(scenario)["observation_state"], road(scenario)["analysis_result_id"]) == (
            "current", restored["analysis_result_id"])

        moved = run("E")["result"]  # 비교 불가는 무변화로 넘기지 않고 다시 잰다
        assert moved["publication_status"] == "published" and moved["raw_free_width_m"] == 3.5

        retried = run("F")["result"]  # 비교 중 오류도 다시 잰다
        assert retried["raw_free_width_m"] == 3.6 and road()["version"] == 6

    assert analyzed == (["A", "E", "F"] if read_failure else ["A", "C", "E", "F"])
    # 무변화 재사용과 실패는 기준을 바꾸지 않고, 변화 뒤 성공(E)만 새 기준이 된다.
    assert compared == [("A", "B"), *([] if read_failure else [("A", "C")]),
                        ("A", "D"), ("A", "E"), ("E", "F")]


@pytest.mark.parametrize("old", ["cfg-segformer-b0-corridor-v1", DACUP_CONFIG_ID])
def test_retired_run_recovers_with_a_new_idempotency_key_after_switch(pg, monkeypatch, old):
    import firelane_api.photo_analysis_service as module

    _, api = two_vehicle_api(pg, lambda *_a, **_kw: pytest.fail("No inference"))
    monkeypatch.setattr(api.app.state.photo_analysis_service, "run_job", lambda *_a: None)
    with api:
        photo = api.post("/api/v1/photos", **upload()).json()["photo_id"]
        body = {"client_run_id": "before-switch", "photo_id": photo,
                "config_id": old, "vehicle_profile_id": VEHICLE_ID}
        with monkeypatch.context() as before:
            before.setattr(module, "ACTIVE_CONFIG_IDS", (old,))
            first = api.post("/api/v1/analysis-jobs", headers=HEADERS, json=body)
        assert first.status_code == 202, first.text
        replay = api.post("/api/v1/analysis-jobs", headers=HEADERS | {
            "Idempotency-Key": "new-recovery-key"}, json=body)
        assert replay.status_code == 202 and replay.json() == first.json()
        changed = api.post("/api/v1/analysis-jobs", headers=HEADERS | {
            "Idempotency-Key": "changed-body-key"}, json=body | {"config_id": CONFIG_ID})
        assert changed.status_code == 409
        new = api.post("/api/v1/analysis-jobs", headers=HEADERS | {
            "Idempotency-Key": "new-b0-key"}, json=body | {"client_run_id": "new-b0-run"})
        assert new.status_code == 422


def test_retirement_audit_is_emitted_only_after_commit(pg, monkeypatch, caplog):
    import logging

    from firelane_api.errors import ApiError

    _, api = two_vehicle_api(pg, lambda *_a, **_kw: pytest.fail("No inference"))
    service = api.app.state.photo_analysis_service
    monkeypatch.setattr(service, "run_job", lambda *_a: None)
    with api:
        photo = api.post("/api/v1/photos", **upload()).json()["photo_id"]
        def submit(key):
            return api.post("/api/v1/analysis-jobs", headers=HEADERS | {"Idempotency-Key": key},
                            json={"client_run_id": key, "photo_id": photo,
                                  "config_id": CONFIG_ID, "vehicle_profile_id": VEHICLE_ID})
        assert submit("old-job").status_code == 202
        with psycopg.connect(pg.admin_dsn) as admin:
            admin.execute("UPDATE simulation.analysis_job SET config_id='cfg-segformer-b0-corridor-v1'")
        original = service.enqueue
        def fail_after_enqueue(*args, **kwargs):
            original(*args, **kwargs)
            raise ApiError("idempotency_conflict", "synthetic rollback")
        caplog.set_level(logging.INFO, logger="firelane_api.audit")
        with monkeypatch.context() as failing:
            failing.setattr(service, "enqueue", fail_after_enqueue)
            assert submit("rollback-job").status_code == 409
        assert not any("retired_model_config" in r.message for r in caplog.records)
        with psycopg.connect(pg.readonly_dsn) as connection:
            assert connection.execute("SELECT status FROM simulation.analysis_job").fetchall() == [("queued",)]
        assert submit("committed-job").status_code == 202
        events = [r.message for r in caplog.records if "retired_model_config" in r.message]
        assert len(events) == 1
        assert "outcome=failed" in events[0] and "count=1" in events[0] and "dropped=" not in events[0]


def test_one_failed_photo_in_a_batch_leaves_the_other_jobs_recorded(pg, monkeypatch):
    """묶음 중 한 장이 실패해도 나머지 작업은 성공으로 기록·게시된다(#418). 실제 PostgreSQL."""
    from firelane_api.photo_analysis_service import AnalysisBatcher
    from tests import test_api_capture_requests as capture
    from tests.test_api_photos import image_bytes as solid

    photos = [solid(color=color) for color in ("green", "red", "blue")]
    calls = []

    def analyze_many(items):
        calls.append(sorted(item[0] for item in items))
        return [AnalysisRuntimeError("internal_error") if data == photos[1]
                else WidthEstimate("estimated", 3.1, 0.5, "synthetic", PREVIEW) for data, *_ in items]

    with capture.api(pg) as client:
        service = client.app.state.photo_analysis_service
        # 세 장이 모두 모여야 실행한다. 기한(30초)에 기대지 않으므로 순서 운에 좌우되지 않는다.
        monkeypatch.setattr(service, "_batcher", AnalysisBatcher(analyze_many, max_size=3, wait_seconds=30))
        real_run, queued = service.run_job, []
        monkeypatch.setattr(service, "run_job", lambda context, job_id: queued.append((context, job_id)))
        for number, photo in enumerate(photos):
            photo_id = capture.register_photo(client, content=photo)["photo_id"]
            accepted = client.post("/api/v1/analysis-jobs", headers=capture.headers(capture.SCENE3D, key=f"batch-{number}"),
                                   json={"client_run_id": f"batch-{number}", "photo_id": photo_id,
                                         "config_id": CONFIG_ID, "vehicle_profile_id": VEHICLE_ID})
            assert accepted.status_code == 202, accepted.text
        monkeypatch.setattr(service, "run_job", real_run)
        with ThreadPoolExecutor(max_workers=3) as pool:
            for future in [pool.submit(real_run, context, job_id) for context, job_id in queued]:
                future.result(timeout=60)
        jobs = [client.get(f"/api/v1/analysis-jobs/{job_id}", headers=capture.headers(capture.SCENE3D)).json()
                for _, job_id in queued]
        assert calls == [sorted(photos)]
        assert [job["status"] for job in jobs] == ["succeeded", "failed", "succeeded"]
        assert jobs[1]["reason_code"] == "internal_error"
        assert [job["result"]["status"] for job in jobs] == ["succeeded", "failed", "succeeded"]
        assert jobs[0]["result"]["raw_free_width_m"] == jobs[2]["result"]["raw_free_width_m"] == 3.1
        # 마지막에 접수한 사진이 도로의 현재 관측이 된다. 가운데 실패가 이를 막지 않는다.
        [status] = client.get("/api/v1/roads/status", headers=capture.headers(), params={
            "vehicle_profile_id": VEHICLE_ID, "road_segment_id": ROAD_ID}).json()["items"]
        assert status["analysis_result_id"] == jobs[2]["result"]["analysis_result_id"]
