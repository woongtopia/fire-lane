"""Worker ownership and stored-byte checks without a live database or model."""
from __future__ import annotations

import hashlib
import logging
import threading
from types import SimpleNamespace

import pytest
from psycopg import sql

from firelane_api import audit
from firelane_api.photo_analysis_service import (
    PhotoAnalysisService,
    _Claim,
    classify_width,
    same_frame_reuse,
)
from firelane_api.storage import StorageUnavailable

PHOTO = ("simulation/photo/" + "a" * 32, None, "image/png", 4, "", "available")
PHOTO_VERSION = 2
CONTEXT = SimpleNamespace(dataset_id="simulation")


@pytest.mark.parametrize(("raw", "margin", "color"), [
    (2.799999999, -0.000000001, "red"),
    (2.8, 0.0, "yellow"),
    (3.1, 0.3, "yellow"),
    (3.1000000004, 0.3, "yellow"),
    (3.100000001, 0.300000001, "green"),
])
def test_width_color_boundaries_after_nine_digit_rounding(raw, margin, color):
    result = classify_width(raw, 0.3, 2.5, 0.3)

    assert result["margin_m"] == margin
    assert result["color"] == color


class Cursor:
    def __init__(self, row=None, *, rowcount=0):
        self.row = row
        self.rowcount = rowcount

    def fetchone(self):
        return self.row

    def fetchall(self):
        return self.row


class Transaction:
    def __init__(self, job, *, others_pending=0):
        self.job = job
        self.others_pending = others_pending
        self.calls = []
        self.context = CONTEXT

    def audit_after_commit(self, event, **fields):
        self.pending_audit = (event, fields)

    @staticmethod
    def table(name):
        return sql.Identifier("simulation", name)

    def execute(self, query, params):
        rendered = query.as_string()
        self.calls.append((rendered, params))
        if "SELECT photo_id, road_segment_id, status" in rendered:
            return Cursor(self.job)
        if 'SELECT object_key, object_version_id' in rendered:
            assert "storage_status, version FROM" in rendered
            return Cursor((*PHOTO, PHOTO_VERSION))
        if 'SELECT reference_width_m' in rendered:
            return Cursor((6.2,))
        if rendered.startswith("WITH eligible AS MATERIALIZED"):
            return Cursor([])  # 별도 PostgreSQL 회귀에서 방향별 실제 연결을 검사한다.
        if "SELECT pj.status, pp.id, CASE" in rendered:
            return Cursor(None)
        if rendered.startswith("WITH measured AS MATERIALIZED"):
            return Cursor((False, *([None] * 8)))
        if 'SELECT count(*) FROM "simulation"."analysis_job"' in rendered:
            return Cursor((self.others_pending,))  # 묶음 분석(#418): 함께 묶일 다른 대기·실행 작업 수
        if rendered.startswith('UPDATE "simulation"."analysis_job"'):
            return Cursor(rowcount=1)
        raise AssertionError(f"unexpected query: {rendered}")


def service(monkeypatch, tx, storage=None):
    instance = PhotoAnalysisService(lambda: None, storage or SimpleNamespace())
    monkeypatch.setattr(instance, "_write", lambda _context, action: action(tx))
    return instance


@pytest.mark.parametrize(("status", "attempt", "expired", "expected"), [
    ("queued", 1, True, 1),
    ("running", 1, True, 2),
    ("running", 2, True, 3),
    ("running", 2, False, None),
    ("succeeded", 1, True, None),
])
def test_claim_only_queues_or_reclaims_expired_work(monkeypatch, status, attempt,
                                                    expired, expected):
    tx = Transaction(("photo-1", "road-1", status, attempt, expired, "cfg-segformer-b2-corridor-v1"))
    claim = service(monkeypatch, tx)._claim(CONTEXT, "job-1")
    updates = [(query, params) for query, params in tx.calls if query.startswith("UPDATE")]
    if expected is None:
        assert claim is None and updates == []
    else:
        assert claim is not None
        assert claim.photo_ref == PHOTO
        assert claim.photo_version == PHOTO_VERSION
        assert claim.attempt_no == expected and claim.reference_width_m == 6.2
        assert len(updates) == 1
        assert updates[0][1][0] == expected
        assert updates[0][1][2] == claim.token_hash
        assert "lease_until=clock_timestamp()" in updates[0][0]


@pytest.mark.parametrize("others", [0, 3])
def test_claim_counts_the_other_waiting_jobs_so_a_lone_photo_skips_the_batch_wait(monkeypatch, others):
    """묶음 분석(#418): 다른 대기·실행 작업이 없으면 모음통에서 기다리지 않도록 그 수를 함께 집는다."""
    tx = Transaction(("photo-1", "road-1", "queued", 1, True, "cfg-segformer-b2-corridor-v1"),
                     others_pending=others)
    claim = service(monkeypatch, tx)._claim(CONTEXT, "job-1")
    assert claim is not None and claim.others_pending == others
    counts = [params for query, params in tx.calls if "SELECT count(*)" in query]
    assert counts == [("job-1",)], "자기 작업은 세지 않는다"


def test_expired_third_attempt_marks_job_failed_without_fourth_run(monkeypatch):
    tx = Transaction(("photo-1", "road-1", "running", 3, True, "cfg-segformer-b2-corridor-v1"))
    assert service(monkeypatch, tx)._claim(CONTEXT, "job-1") is None
    assert len(tx.calls) == 2
    assert "status='failed'" in tx.calls[1][0]
    assert "reason_code='internal_error'" in tx.calls[1][0]
    assert "claim_token_hash=NULL" in tx.calls[1][0]


@pytest.mark.parametrize("config_id", ["cfg-segformer-b0-corridor-v1", "cfg-segformer-dacup-corridor-v1"])
def test_retired_b0_job_never_runs_or_reuses_b2(monkeypatch, config_id):
    tx = Transaction(("photo-1", "road-1", "queued", 1, True, config_id))
    assert service(monkeypatch, tx)._claim(CONTEXT, "job-1") is None
    assert len(tx.calls) == 2
    assert "reason_code='dependency_unavailable'" in tx.calls[1][0]
    assert "status='failed'" in tx.calls[1][0]


def test_heartbeat_is_guarded_by_current_attempt_worker_and_token(monkeypatch):
    tx = Transaction(None)
    claim = _Claim(PHOTO, 6.2, 2, "worker-2", "secret-token")
    assert service(monkeypatch, tx)._renew(CONTEXT, "job-1", claim) is True
    [(_query, params)] = tx.calls
    assert params[1:] == ("job-1", 2, "worker-2", claim.token_hash)
    assert "secret-token" not in repr(tx.calls)


def test_heartbeat_failure_keeps_job_id_outside_request_context(monkeypatch, caplog):
    analysis = PhotoAnalysisService(lambda: None, SimpleNamespace())
    job_id = "job-" + "a" * 32
    claim = _Claim(PHOTO, 6.2, 2, "worker-2", "secret-token")

    def unavailable(*_args):
        raise OSError("secret-database-address")

    monkeypatch.setattr(analysis, "_renew", unavailable)
    caplog.set_level(logging.INFO, logger=audit.AUDIT_LOGGER)
    request_context = audit.CURRENT_REQUEST_ID.set("req-original-http-request")
    try:
        worker = threading.Thread(target=analysis._keep_lease,
                                  args=(CONTEXT, job_id, claim, SimpleNamespace(wait=lambda _: False)))
        worker.start()
        worker.join(timeout=2)
        assert not worker.is_alive()
    finally:
        audit.CURRENT_REQUEST_ID.reset(request_context)
    [event] = [record.getMessage() for record in caplog.records if record.name == audit.AUDIT_LOGGER]
    assert f"job_id={job_id}" in event
    assert "reason=heartbeat_unavailable" in event
    assert "request_id=" not in event
    assert "secret-" not in event


def test_result_storage_failures_distinguish_jobs_and_http_retries(monkeypatch, caplog):
    analysis = PhotoAnalysisService(lambda: None, SimpleNamespace())
    claim = _Claim(PHOTO, 6.2, 1, "worker-1", "secret-token",
                   reused=("analysis-previous", 3.1))
    monkeypatch.setattr(analysis, "_claim", lambda *_args: claim)

    def unavailable(*_args, **_kwargs):
        raise OSError("secret-database-address")

    monkeypatch.setattr(analysis, "_finish", unavailable)
    caplog.set_level(logging.INFO, logger=audit.AUDIT_LOGGER)
    attempts = [("job-" + "a" * 32, "req-post"),
                ("job-" + "b" * 32, "req-another-job"),
                ("job-" + "a" * 32, "req-get-retry")]
    for job_id, request_id in attempts:
        request_context = audit.CURRENT_REQUEST_ID.set(request_id)
        try:
            analysis.run_job(CONTEXT, job_id)
        finally:
            audit.CURRENT_REQUEST_ID.reset(request_context)
    events = [record.getMessage() for record in caplog.records if record.name == audit.AUDIT_LOGGER]
    assert len(events) == len(attempts)
    for event, (job_id, request_id) in zip(events, attempts, strict=True):
        assert f"job_id={job_id}" in event
        assert f"request_id={request_id}" in event
        assert "outcome=failed reason=persistence_unavailable" in event
        assert "secret-" not in event


@pytest.mark.parametrize("job", [
    None,
    ("road-1", "vehicle-1", "photo-1", "config-1", 1, 0,
     "running", 2, "worker-2", "other-token-hash", True),
    ("road-1", "vehicle-1", "photo-1", "config-1", 1, 0,
     "running", 2, "worker-2", "token-hash", False),
])
def test_stale_worker_cannot_publish_or_finish(monkeypatch, job):
    class FinishTransaction(Transaction):
        def execute(self, query, params):
            rendered = query.as_string()
            self.calls.append((rendered, params))
            assert "FROM \"simulation\".\"analysis_job\"" in rendered
            return Cursor(self.job)

    tx = FinishTransaction(job)
    claim = _Claim(PHOTO, 6.2, 2, "worker-2", "secret-token")
    assert service(monkeypatch, tx)._finish(
        CONTEXT, "job-1", claim, estimate=None, failure="width_unavailable",
    ) is False
    assert len(tx.calls) == 1


def test_photo_read_hashes_actual_bytes_even_when_object_stat_matches():
    original, altered = b"good", b"evil"
    digest = hashlib.sha256(original).hexdigest()
    closed = []
    opened = SimpleNamespace(
        stat=SimpleNamespace(media_type="image/png", size_bytes=4, sha256=digest),
        chunks=iter([altered]), close=lambda: closed.append(True),
    )
    store = SimpleNamespace(open=lambda _key, *, version_id: opened)
    analysis = PhotoAnalysisService(lambda: None, SimpleNamespace(store=store))
    claim = _Claim(("key", None, "image/png", 4, digest, "available"),
                   6.2, 1, "worker-1", "secret-token")

    with pytest.raises(StorageUnavailable, match="photo_mismatch"):
        analysis._read_photo(claim)
    assert closed == [True]


SHA = "a" * 64


@pytest.mark.parametrize(("previous", "expected"), [
    (None, None),
    (("succeeded", "photo-0", SHA, "analysis-0", "succeeded", 3.1), ("analysis-0", 3.1)),
    (("succeeded", "photo-0", "b" * 64, "analysis-0", "succeeded", 3.1), None),
    (("succeeded", "photo-1", SHA, "analysis-0", "succeeded", 3.1), None),
    (("failed", "photo-0", SHA, "analysis-0", "failed", None), None),
    (("running", "photo-0", SHA, None, None, None), None),
])
def test_same_frame_reuses_only_previous_successful_identical_bytes(previous, expected):
    """다음 사진 대신 직전 사진이 다시 오면 재사용하고, 같은 사진 ID 재분석·실패 뒤에는 새로 분석한다."""
    assert same_frame_reuse("photo-1", SHA, previous) == expected


def test_runtime_frame_comparison_never_reuses_what_it_cannot_compare():
    """실제 tools/frame_change.py로 비교한다. 같은 장면만 재사용하고 나머지는 다시 측정한다."""
    import io

    from PIL import Image, ImageDraw

    from firelane_api.analysis_runtime import compare_frames

    def frame(box=None, fmt="PNG"):
        image = Image.new("RGB", (640, 480), (120, 110, 100))
        draw = ImageDraw.Draw(image)
        for x in range(0, 640, 40):
            draw.line([(x, 0), (x, 480)], fill=(80, 90, 100), width=3)
        if box:
            draw.rectangle(box, fill=(30, 30, 200))
        output = io.BytesIO()
        image.save(output, format=fmt, **({"quality": 95} if fmt == "JPEG" else {}))
        return output.getvalue()

    base = frame()
    assert compare_frames(base, base) == {"action": "reuse", "code": "identical"}
    assert compare_frames(base, frame(fmt="JPEG"))["action"] == "reuse"
    assert compare_frames(base, frame((200, 200, 320, 320)))["action"] == "measure"
    assert compare_frames(base, b"not an image") == {"action": "measure", "code": "invalid"}
