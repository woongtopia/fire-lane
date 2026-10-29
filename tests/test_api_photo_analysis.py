"""Saved-photo APIs with synthetic uploads, guarded PostgreSQL tests, and no AI model."""
from __future__ import annotations

import hashlib
import io
import json
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import psycopg
import pytest
from fastapi.testclient import TestClient
from PIL import Image
from psycopg import sql

from firelane_api.analysis_runtime import WidthEstimate
from firelane_api.app import create_app
from firelane_api.auth import TokenRegistry, resolve_context
from firelane_api.features import analysis_jobs
from firelane_api.idempotency import PostgresIdempotencyExecutor, ScopedTransaction
from firelane_api.photo_analysis_service import (
    CONFIG_ID,
    VEHICLE_ID,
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
        self.rows = iter([
            (ROAD_ID, "available", "simulation"), (0.3, 0.3), (2.5,),
            None, (0, 0), None, (0,), (NOW,), None,
        ])
        self.context = None

    @staticmethod
    def table(name):
        return sql.Identifier("simulation", name)

    def execute(self, query, params=()):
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
    (WidthEstimate("estimated", 3.1, 0.5, "synthetic corridor"), "succeeded", "yellow"),
    (WidthEstimate("unavailable", None, None, "synthetic missing width"), "failed", None),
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
        if expected_status == "succeeded":
            result = body["result"]
            assert result["publication_status"] == "published"
            assert result["raw_free_width_m"] == 3.1
            assert (result["free_width_m"], result["margin_m"], result["color"]) == (
                2.8, 0.3, expected_color)
            assert result["road_status_version"] == state["version"] == 1
            assert state["analysis_result_id"] == result["analysis_result_id"]
            assert (state["observation_state"], state["ai_color"],
                    state["effective_passability"]) == ("current", expected_color, "passable")
        else:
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

    assert actual_analyzer_inputs == [(image_bytes(), 6.2, None)]
    assert len(stored.objects) == (2 if source_kind == "simulation" else 1)  # PNG and separate manifest; no result object fabricated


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


@pytest.mark.parametrize(("source_kind", "dataset"), [
    ("field_photo", "simulation"), ("saved_video_frame", "simulation"),
    ("simulation", "real"), ("unknown", "real"),
])
def test_analysis_rejects_photo_dataset_mismatch(source_kind, dataset):
    from firelane_api.errors import ApiError

    tx = QueueTransaction()
    tx.context = SimpleNamespace(dataset_id=dataset)
    tx.rows = iter([(ROAD_ID, "available", source_kind)])
    service = PhotoAnalysisService(lambda: None, object_storage())
    with pytest.raises(ApiError):
        service.enqueue(tx, client_run_id=RUN_ID, photo_id=PHOTO_ID,
                        config_id=CONFIG_ID, vehicle_profile_id=VEHICLE_ID)
    assert len(tx.calls) == 1  # No admission or job write before the source check.


def test_resent_identical_photo_reuses_previous_result_without_ai(pg):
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
        return WidthEstimate("estimated", 3.1 if len(analyzed) == 1 else 3.5, 0.5, "synthetic")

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

        resent_photo = register(first_frame, "frame-2-resent")
        resent = run(resent_photo, "run-2")
        assert len(analyzed) == 1  # 같은 바이트의 새 사진은 AI를 다시 실행하지 않는다.
        assert (resent["publication_status"], resent["publication_reason_code"],
                resent["road_status_version"]) == ("history_only", "same_frame", None)
        assert resent["raw_free_width_m"] == first["raw_free_width_m"]
        assert resent["color"] == first["color"]
        current = road()
        assert (current["version"], current["analysis_result_id"]) == (1, first["analysis_result_id"])

        rerun = run(resent_photo, "run-3")  # 같은 사진 ID 재분석은 사용자가 의도한 재실행이다.
        assert len(analyzed) == 2 and rerun["publication_status"] == "published"

        changed = run(register(other.getvalue(), "frame-3"), "run-4")
        assert len(analyzed) == 3 and changed["publication_status"] == "published"
        assert road()["version"] == 3


def test_frame_comparison_reuses_unchanged_and_clears_failed_change(pg):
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
    estimates = iter([
        WidthEstimate("estimated", 3.1, 0.5, "synthetic"),           # A 첫 사진
        WidthEstimate("unavailable", None, None, "synthetic missing"),  # C 변화 뒤 실패
        WidthEstimate("estimated", 3.5, 0.5, "synthetic"),           # E 비교 불가 → 재측정
        WidthEstimate("estimated", 3.6, 0.5, "synthetic"),           # F 비교 오류 → 재측정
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

    def road():
        return api.get("/api/v1/roads/status", headers=HEADERS, params={
            "vehicle_profile_id": VEHICLE_ID, "road_segment_id": ROAD_ID}).json()["items"][0]

    with api:
        first = run("A")["result"]
        assert first["publication_status"] == "published" and road()["version"] == 1

        unchanged = run("B")["result"]  # 무변화: AI 없이 기준 값 유지, 도로는 그대로
        assert (unchanged["publication_status"], unchanged["publication_reason_code"]) == (
            "history_only", "frame_unchanged")
        assert unchanged["raw_free_width_m"] == 3.1 and road()["version"] == 1

        failed = run("C")  # 변화 뒤 측정 실패: 과거 성공값을 현재 통과값으로 남기지 않는다
        assert failed["status"] == "failed" and failed["result"]["publication_status"] == "history_only"
        cleared = road()
        assert (cleared["observation_state"], cleared["analysis_result_id"], cleared["ai_color"],
                cleared["version"]) == ("missing", None, None, 2)

        restored = run("D")["result"]  # 기준 장면으로 돌아오면 기준 값을 다시 게시한다
        assert restored["publication_status"] == "published" and restored["raw_free_width_m"] == 3.1
        assert (road()["observation_state"], road()["version"]) == ("current", 3)

        moved = run("E")["result"]  # 비교 불가는 무변화로 넘기지 않고 다시 잰다
        assert moved["publication_status"] == "published" and moved["raw_free_width_m"] == 3.5

        retried = run("F")["result"]  # 비교 중 오류도 다시 잰다
        assert retried["raw_free_width_m"] == 3.6 and road()["version"] == 5

    assert analyzed == ["A", "C", "E", "F"]
    # 무변화 재사용과 실패는 기준을 바꾸지 않고, 변화 뒤 성공(E)만 새 기준이 된다.
    assert compared == [("A", "B"), ("A", "C"), ("A", "D"), ("A", "E"), ("E", "F")]
