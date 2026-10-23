"""Real PostgreSQL analysis lifecycle; synthetic photo/model output, not model accuracy."""
from __future__ import annotations

import hashlib

import psycopg
from fastapi.testclient import TestClient

from firelane_api.features.photo_analysis import read_router, write_router
from firelane_api.idempotency import StoredResponse
from firelane_api.photo_analysis import PhotoAnalysisService
from tests.test_api_photos import METADATA, image_bytes
from tests.test_api_photos_postgres import (
    photo_app,
    photo_database,  # noqa: F401
    photo_pg,  # noqa: F401
    save,
)
from tests.test_api_postgres import (
    HTTP_HEADERS,
    context,
    executor,
    pg_database,  # noqa: F401
)


class SyntheticEngine:
    def __init__(self, *, fail=False):
        self.calls = []
        self.fail = fail

    def ensure_ready(self):
        pass

    def analyze(self, data, width, sha):
        assert hashlib.sha256(data).hexdigest() == sha
        self.calls.append((sha, width))
        if self.fail:
            raise ValueError("Synthetic model failure")
        return {
            "schema": "firelane.photo-width.v2", "source": {"sha256": sha, "width": 8, "height": 6},
            "reference_width_m": width, "width_m": width * .5, "ratio": .5,
            "status": "estimated", "reason": "Synthetic complete corridor",
            "method": "connected-road-minimum-v1", "human_confirmed": False, "review_required": True,
            "whole_road_minimum_width_m": None, "passability": None,
            "measurement_kind": "image_roi_minimum", "selection_policy": "widest_complete_corridor",
            "scan": {"mask_y_start": 0, "mask_y_end": 5, "rows_checked": 6,
                     "roi_points": [{"x": 0, "y": 0.5}, {"x": 8, "y": 0.5},
                                    {"x": 8, "y": 5.5}, {"x": 0, "y": 5.5}]},
            "bottleneck": {"kind": "row", "mask_y": 0, "mask_y_other": None,
                           "reference_line": [{"x": 0, "y": .5}, {"x": 8, "y": .5}],
                           "free_line": [{"x": 0, "y": .5}, {"x": 4, "y": .5}],
                           "total_px": 8, "free_px": 4, "ratio": .5},
            "diagnostics": {"branch_rows": 0, "dead_end_runs": 0, "far_endpoint_count": 1,
                            "multiple_complete_paths": False},
        }


def analysis_app(pg, engine):
    app, store = photo_app(pg)
    service = PhotoAnalysisService(lambda: psycopg.connect(pg.api_dsn), app.state.object_storage, engine)
    app.state.photo_analysis_service = service
    app.include_router(read_router)
    app.include_router(write_router)
    return app, store, service


def analyze(client, photo, *, key="analyze", version=1):
    return client.post(f"/api/v1/photos/{photo['photo_id']}/analyze",
                       headers={**HTTP_HEADERS, "Idempotency-Key": key},
                       json={"expected_version": version, "client_run_id": "synthetic-run"})


def test_saved_photo_survives_unconfigured_model(photo_pg):  # noqa: F811
    app, _, _ = analysis_app(photo_pg, None)
    with TestClient(app) as client:
        photo = save(client).json()
        response = analyze(client, photo)
        assert response.status_code == 503
        assert client.get(photo["content_path"], headers=HTTP_HEADERS).content == image_bytes()
    with psycopg.connect(photo_pg.admin_dsn) as db:
        assert db.execute("SELECT count(*) FROM real.photo").fetchone() == (1,)
        assert db.execute("SELECT count(*) FROM real.photo_analysis_job").fetchone() == (0,)


def test_job_persists_exact_revision_and_replay_does_not_reinfer(photo_pg):  # noqa: F811
    engine = SyntheticEngine()
    app, _, _ = analysis_app(photo_pg, engine)
    with TestClient(app) as client:
        photo = save(client).json()
        accepted = analyze(client, photo)
        assert accepted.status_code == 202, accepted.text
        finished = client.get(accepted.json()["status_path"], headers=HTTP_HEADERS).json()
        assert finished["status"] == "succeeded" and finished["version"] == 1
        assert finished["result"]["width_m"] == 4.47 * .5
        assert finished["result"]["reference_width_m"] == 4.47
        assert finished["result"]["source"]["sha256"] == photo["sha256"]
        assert analyze(client, photo).json() == accepted.json()
        assert len(engine.calls) == 1
        isolated = {**HTTP_HEADERS, "X-Dataset-Id": "simulation"}
        assert client.get(accepted.json()["status_path"], headers=isolated).status_code == 404
        snapshot = client.get("/api/v1/photo-road-widths", headers=HTTP_HEADERS).json()
        observation = snapshot["roads"][0]["observations"][0]
        assert observation["status"] == "estimated"
        assert observation["photo_url"] == photo["content_path"]
    with psycopg.connect(photo_pg.admin_dsn) as db:
        assert db.execute("SELECT photo_version, source_sha256, attempts, status FROM real.photo_analysis_job").fetchone() == (
            1, photo["sha256"], 1, "succeeded")


def test_replacement_while_queued_cannot_publish_old_photo_result(photo_pg):  # noqa: F811
    app, _, service = analysis_app(photo_pg, SyntheticEngine())
    with TestClient(app) as client:
        first = save(client).json()
        response = executor(photo_pg).execute(
            context(), method="POST", path=f"/api/v1/photos/{first['photo_id']}/analyze",
            key="queue-only", payload={"expected_version": 1, "client_run_id": "run"},
            action=lambda tx: StoredResponse(202, service.enqueue(tx, first["photo_id"], 1, "run")),
        )
        job_id = response.body["job_id"]
        second = save(client, key="replace", photo_id=first["photo_id"],
                      metadata={**METADATA, "expected_version": 1}, content=image_bytes(color="blue")).json()
        assert second["version"] == 2
        service.process(context(), job_id)
        old = client.get(response.body["status_path"], headers=HTTP_HEADERS).json()
        assert old["status"] == "succeeded" and old["is_current"] is False
        assert old["result"] is None
        current = client.get(f"/api/v1/photos/{first['photo_id']}/analysis", headers=HTTP_HEADERS).json()
        assert current["status"] == "not_requested" and current["version"] == 2
        snapshot = client.get("/api/v1/photo-road-widths", headers=HTTP_HEADERS).json()
        observation = snapshot["roads"][0]["observations"][0]
        assert observation["status"] == "pending" and observation["width_m"] is None
        assert observation["source_sha256"] == second["sha256"]
        assert analyze(client, first, key="stale-new-key").status_code == 409
    with psycopg.connect(photo_pg.admin_dsn) as db:
        result = db.execute("SELECT result_json FROM real.photo_analysis_job WHERE id = %s", (job_id,)).fetchone()[0]
        assert result["source"]["sha256"] == first["sha256"]


def test_failure_retries_are_bounded_and_reason_persists(photo_pg):  # noqa: F811
    engine = SyntheticEngine(fail=True)
    app, _, _ = analysis_app(photo_pg, engine)
    with TestClient(app) as client:
        photo = save(client).json()
        for number in range(3):
            accepted = analyze(client, photo, key=f"attempt-{number}")
            assert accepted.status_code == 202, accepted.text
            status = client.get(accepted.json()["status_path"], headers=HTTP_HEADERS).json()
            assert status["status"] == "failed"
            assert status["attempts"] == number + 1
            assert status["reason_code"] == "analysis_failed"
        assert analyze(client, photo, key="attempt-4").status_code == 409
        assert len(engine.calls) == 3
        assert client.get(photo["content_path"], headers=HTTP_HEADERS).status_code == 200


def test_recovery_reclaims_only_stale_claims_and_respects_attempt_limit(photo_pg):  # noqa: F811
    app, _, service = analysis_app(photo_pg, SyntheticEngine())
    with TestClient(app) as client:
        photo = save(client).json()
        accepted = analyze(client, photo).json()
    job_id = accepted["job_id"]
    with psycopg.connect(photo_pg.admin_dsn) as db:
        db.execute("""UPDATE real.photo_analysis_job SET status = 'running', attempts = 1,
            claim_token = 'interrupted', started_at = now() - interval '11 minutes'
            WHERE id = %s""", (job_id,))
    assert service._reclaim(context()) == [job_id]
    service.process(context(), job_id)
    with psycopg.connect(photo_pg.admin_dsn) as db:
        assert db.execute("SELECT status, attempts FROM real.photo_analysis_job WHERE id = %s", (job_id,)).fetchone() == (
            "succeeded", 2)
        db.execute("""UPDATE real.photo_analysis_job SET status = 'running', attempts = 3,
            claim_token = 'interrupted-again', started_at = now() - interval '11 minutes'
            WHERE id = %s""", (job_id,))
    assert service._reclaim(context()) == []
    with psycopg.connect(photo_pg.admin_dsn) as db:
        assert db.execute("SELECT status, reason_code, claim_token FROM real.photo_analysis_job WHERE id = %s", (job_id,)).fetchone() == (
            "failed", "analysis_interrupted", None)
