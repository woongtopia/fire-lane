"""Synthetic HTTP/worker boundaries; real DB persistence has separate integration tests."""
from __future__ import annotations

import copy
import hashlib
import json
from contextlib import contextmanager
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from psycopg import sql

from firelane_api import photo_analysis as module
from firelane_api.app import create_app
from firelane_api.auth import Principal, RequestContext, TokenRegistry
from firelane_api.errors import ApiError
from firelane_api.features.photo_analysis import read_router, write_router
from firelane_api.idempotency import PostgresIdempotencyExecutor, ScopedTransaction, canonical_json
from firelane_api.photo_analysis import PhotoAnalysisService, ProcessPhotoWidthEngine, public_job
from firelane_api.photo_repository import PHOTO_COLUMNS

DATA = b"synthetic photo bytes, not an actual inference sample"
DIGEST = hashlib.sha256(DATA).hexdigest()
NOW = datetime.now(UTC)


class MemoryIdempotency(PostgresIdempotencyExecutor):
    """HTTP replay test double only, not a database substitute in production."""
    def __init__(self):
        self.saved = {}

    def execute(self, context, *, method, path, key, payload, action):
        identity = (context.actor_id, context.dataset_id, method, path, key)
        fingerprint = canonical_json(payload)
        if identity in self.saved:
            prior, response = self.saved[identity]
            if prior != fingerprint:
                raise ApiError("idempotency_conflict", "내용이 다른 재전송입니다.")
            return replace(copy.deepcopy(response), replayed=True)
        result = action(ScopedTransaction(None, context))
        self.saved[identity] = (fingerprint, copy.deepcopy(result))
        return result


def registry():
    return TokenRegistry.from_config({"tokens": [{
        "token_id": role, "token_sha256": hashlib.sha256(f"synthetic-{role}".encode()).hexdigest(),
        "actor_id": f"actor-{role}", "role": role, "datasets": ["real"],
        "expires_at": "2099-01-01T00:00:00Z",
    } for role in ("operator", "viewer")]})


def headers(role="operator", key="synthetic-key"):
    return {"Authorization": f"Bearer synthetic-{role}", "X-Dataset-Id": "real", "Idempotency-Key": key}


class StubAnalysis:
    def __init__(self):
        self.calls = []
        self.ready = True

    def ensure_ready(self):
        if not self.ready:
            raise ApiError("dependency_unavailable", "사진은 저장됐지만 분석기는 준비되지 않았습니다.")

    def enqueue(self, tx, photo_id, version, client_run_id):
        self.calls.append((photo_id, version, client_run_id, tx.context.dataset_id))
        return {"job_id": "synthetic-job", "version": version, "status": "queued",
                "status_path": "/api/v1/photo-analysis-jobs/synthetic-job"}

    def process(self, context, job_id):
        pass

    def get_current(self, context, photo_id):
        return {"status": "not_requested", "result": None, "version": 1}

    def get_job(self, context, job_id):
        return {"status": "succeeded", "is_current": False, "result": None}


@pytest.fixture
def http():
    service = StubAnalysis()
    app = create_app(token_registry=registry(), idempotency_executor=MemoryIdempotency(),
                     feature_routers=(read_router, write_router))
    app.state.photo_analysis_service = service
    with TestClient(app) as client:
        yield client, service


def test_request_and_replay_do_not_reenqueue_when_model_later_unavailable(http):
    client, service = http
    body = {"expected_version": 3, "client_run_id": "run-1"}
    first = client.post("/api/v1/photos/p1/analyze", json=body, headers=headers())
    assert first.status_code == 202
    service.ready = False
    replay = client.post("/api/v1/photos/p1/analyze", json=body, headers=headers())
    assert replay.status_code == 202
    assert replay.json() == first.json()
    assert service.calls == [("p1", 3, "run-1", "real")]


def test_missing_engine_does_not_claim_photo_saved_or_create_job(http):
    client, service = http
    service.ready = False
    response = client.post("/api/v1/photos/p1/analyze", headers=headers(),
                           json={"expected_version": 1, "client_run_id": "run-1"})
    assert response.status_code == 503
    assert service.calls == []


def test_viewer_can_read_but_cannot_analyze(http):
    client, service = http
    assert client.get("/api/v1/photos/p1/analysis", headers=headers("viewer")).status_code == 200
    response = client.post("/api/v1/photos/p1/analyze", headers=headers("viewer"),
                           json={"expected_version": 1, "client_run_id": "run-1"})
    assert response.status_code == 403
    assert service.calls == []


@pytest.mark.parametrize("body", [
    {"expected_version": True, "client_run_id": "run"},
    {"expected_version": 0, "client_run_id": "run"},
    {"expected_version": 1, "client_run_id": "https://outside.test/photo"},
    {"expected_version": 1, "client_run_id": "run", "file_path": "C:/private.jpg"},
])
def test_analyze_accepts_only_revision_and_client_run_id(http, body):
    client, service = http
    assert client.post("/api/v1/photos/p1/analyze", headers=headers(), json=body).status_code == 422
    assert service.calls == []


def job(**changes):
    return {"id": "job-1", "photo_id": "photo-1", "photo_version": 1, "source_sha256": DIGEST,
            "reference_width_m": 4.47, "client_run_id": "run-1", "status": "queued", "attempts": 0,
            "claim_token": None, "created_at": NOW, "updated_at": NOW, "started_at": None,
            "finished_at": None, "reason": "대기", "reason_code": None, "result_json": None,
            "created_by": "actor-operator", **changes}


def photo(**changes):
    return {"id": "photo-1", "version": 1, "sha256": DIGEST, "reference_width_m": 4.47,
            "image_width": 20, "image_height": 10, "image_orientation": 1,
            "storage_status": "available", "retention_until": NOW + timedelta(days=1),
            "object_key": "real/photo/" + "a" * 32, **changes}


def estimate(**changes):
    # Engine boundary test evidence only; geometric algorithm is tested by the
    # existing road_width_service/road-minimum tests and real inference separately.
    return {"schema": "firelane.photo-width.v2", "source": {"sha256": DIGEST, "width": 20, "height": 10},
            "reference_width_m": 4.47, "status": "estimated", "width_m": 2.8,
            "human_confirmed": False, "review_required": True, "passability": None,
            "whole_road_minimum_width_m": None, "reason": "Synthetic ROI evidence", **changes}


def context():
    return RequestContext(Principal("operator", "operator", frozenset({"real"}),
                                    NOW + timedelta(days=1), "test-token"), "real")


class ClaimTx:
    def __init__(self, claimed, *, replace_token=False):
        self.claimed, self.replace_token = claimed, replace_token
        self.saved = None

    def table(self, name):
        return sql.Identifier("real", name)

    def execute(self, statement, params=None):
        text = statement.as_string(None)
        if "attempts = attempts + 1" in text:
            row = ("job-1",) if self.claimed else None
            self.claimed = False
        else:
            row = None if self.replace_token else ("job-1",)
            if row:
                self.saved = params
        return SimpleNamespace(fetchone=lambda: row)


def process_service(monkeypatch, *, result=None, stored=DATA, revision=None, claimed=True,
                    replace_token=False):
    tx = ClaimTx(claimed, replace_token=replace_token)
    calls = []
    engine = SimpleNamespace(ensure_ready=lambda: None,
                             analyze=lambda *args: calls.append(args) or result or estimate())
    storage = SimpleNamespace(read_linked=lambda *args, **kwargs: stored)
    service = PhotoAnalysisService(lambda: None, storage, engine)
    @contextmanager
    def write(ctx):
        yield tx
    monkeypatch.setattr(service, "_write", write)
    monkeypatch.setattr(module, "_job", lambda *args: job())
    monkeypatch.setattr(module, "get_photo_revision", lambda *args: revision or photo())
    return service, tx, calls


def test_exact_photo_revision_and_undeducted_width_are_persisted(monkeypatch):
    service, tx, calls = process_service(monkeypatch)
    service.process(context(), "job-1")
    assert calls == [(DATA, 4.47, DIGEST)]
    assert tx.saved[0] == "succeeded"
    assert tx.saved[1].obj["width_m"] == 2.8  # no premature or double 0.3 m deduction


def test_wrong_stored_bytes_fail_without_running_model(monkeypatch):
    service, tx, calls = process_service(monkeypatch, stored=b"replacement photo")
    service.process(context(), "job-1")
    assert calls == []
    assert tx.saved[0:2] == ("failed", None)


def test_expired_photo_fails_before_running_model(monkeypatch):
    service, tx, calls = process_service(monkeypatch, revision=photo(retention_until=NOW - timedelta(seconds=1)))
    service.process(context(), "job-1")
    assert calls == []
    assert tx.saved[0] == "failed"


def test_duplicate_claim_does_not_run_model(monkeypatch):
    service, tx, calls = process_service(monkeypatch, claimed=False)
    service.process(context(), "job-1")
    assert calls == []
    assert tx.saved is None


def test_superseded_worker_token_cannot_store_late_result(monkeypatch):
    service, tx, _ = process_service(monkeypatch, replace_token=True)
    service.process(context(), "job-1")
    assert tx.saved is None


def test_exif_rotated_source_dimensions_are_checked_after_orientation(monkeypatch):
    result = estimate(source={"sha256": DIGEST, "width": 10, "height": 20})
    service, tx, _ = process_service(monkeypatch, result=result, revision=photo(image_orientation=6))
    service.process(context(), "job-1")
    assert tx.saved[0] == "succeeded"


@pytest.mark.parametrize("result", [
    estimate(source={"sha256": "b" * 64, "width": 20, "height": 10}),
    estimate(reference_width_m=3.56), estimate(human_confirmed=True),
    estimate(passability="passable"), estimate(whole_road_minimum_width_m=2.8),
])
def test_invalid_identity_or_claimed_passability_cannot_be_saved(monkeypatch, result):
    service, tx, _ = process_service(monkeypatch, result=result)
    service.process(context(), "job-1")
    assert tx.saved[0:2] == ("failed", None)


def test_old_version_keeps_job_history_but_never_exposes_current_result():
    old = job(status="succeeded", result_json=estimate())
    response = public_job(old, current_version=2)
    assert response["is_current"] is False
    assert response["status"] == "succeeded"
    assert response["result"] is None


def test_subprocess_worker_does_not_receive_user_paths_or_urls(monkeypatch):
    engine = ProcessPhotoWidthEngine()
    captured = []
    monkeypatch.setattr(engine, "_run", lambda data: captured.append(json.loads(data)) or estimate())
    assert engine.analyze(DATA, 4.47, DIGEST)["status"] == "estimated"
    assert set(captured[0]) == {"content_base64", "reference_width_m", "sha256"}
    with pytest.raises(ValueError, match="pinned revision"):
        engine.analyze(DATA, 4.47, "a" * 64)


def test_installed_api_can_use_an_explicit_server_worker_path(monkeypatch):
    monkeypatch.setenv("FIRELANE_PHOTO_ANALYSIS_WORKER", "/app/tools/analyze_registered_photo.py")
    assert ProcessPhotoWidthEngine().worker_path.as_posix() == "/app/tools/analyze_registered_photo.py"


def test_road_snapshot_keeps_unanalyzed_photos_instead_of_inventing_width():
    values = {name: None for name in PHOTO_COLUMNS}
    values.update(photo(), road_segment_id="road-1", camera_id="camera-1", label="앞방향")
    names = ("id", *PHOTO_COLUMNS)
    row = tuple(values[name] for name in names) + ("도로", None, None, None)
    class Tx:
        table = ClaimTx.table
        def execute(self, statement):
            text = statement.as_string(None)
            assert "j.photo_version = p.version" in text
            return SimpleNamespace(fetchall=lambda: [row])
    service = PhotoAnalysisService(lambda: None, None)
    service._reads = SimpleNamespace(read=lambda ctx, action: action(Tx()))
    value = service.road_widths(context())
    observation = value["roads"][0]["observations"][0]
    assert observation["status"] == "pending"
    assert observation["width_m"] is None
    assert observation["photo_url"].endswith("?version=1")
    assert observation["reference_width_m"] == 4.47
