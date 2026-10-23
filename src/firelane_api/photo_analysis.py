"""Persist automatic photo-ROI estimates without claiming a road passability verdict.

Each job pins a photo revision, source hash and GIS reference width. A replaced
photo cannot receive an older result; interrupted claims have a bounded retry.
The worker reuses tools/road_width_service.py through a byte-only subprocess.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import secrets
import signal
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path

import psycopg
from psycopg import sql
from psycopg.pq import TransactionStatus
from psycopg.rows import tuple_row
from psycopg.types.json import Jsonb

from contracts.api_v1 import DATASETS
from contracts.photo_analysis import PhotoWidthEngine
from firelane.db_config import API_ROLE
from firelane_api import audit
from firelane_api.auth import Principal, RequestContext
from firelane_api.errors import ApiError
from firelane_api.idempotency import ScopedTransaction
from firelane_api.photo_repository import PHOTO_COLUMNS, get_photo, get_photo_revision
from firelane_api.reads import PostgresReadExecutor
from firelane_api.storage import ObjectStorage

MAX_ATTEMPTS = 3  # initial execution plus two retries; API §10
STALE_AFTER = timedelta(minutes=10)  # exceeds the complete worker timeout
WORKER_TIMEOUT_S = 240
JOB_COLUMNS = (
    "id", "photo_id", "photo_version", "source_sha256", "reference_width_m",
    "client_run_id", "status", "attempts", "claim_token", "created_at", "updated_at",
    "started_at", "finished_at", "reason", "reason_code", "result_json", "created_by",
)


def _unavailable() -> ApiError:
    return ApiError("dependency_unavailable", "사진 분석 실행 환경이 준비되지 않았습니다. 저장한 사진은 유지됩니다.")


class ProcessPhotoWidthEngine:
    """Run the production worker with no caller-supplied executable, path or URL."""

    def __init__(self, *, worker_path: Path | None = None, python: str | None = None) -> None:
        configured_worker = os.environ.get("FIRELANE_PHOTO_ANALYSIS_WORKER")
        self.worker_path = worker_path or (Path(configured_worker) if configured_worker else
            Path(__file__).resolve().parents[2] / "tools" / "analyze_registered_photo.py")
        self.python = python or sys.executable
        self._ready_until = 0.0
        self._ready_lock = threading.Lock()

    def _run(self, payload: bytes = b"", *, check: bool = False) -> dict:
        command = [self.python, "-B", str(self.worker_path)] + (["--check-ready"] if check else [])
        options = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {"start_new_session": True}
        try:
            process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                       stderr=subprocess.DEVNULL, **options)
            try:
                output, _ = process.communicate(payload, timeout=30 if check else WORKER_TIMEOUT_S)
            except subprocess.TimeoutExpired:
                try:
                    if os.name == "nt":
                        subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"],
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                       creationflags=subprocess.CREATE_NO_WINDOW, check=False, timeout=10)
                    else:
                        os.killpg(process.pid, signal.SIGKILL)
                finally:
                    # Reap the direct child even if tree cleanup itself fails.
                    process.kill()
                    process.communicate(timeout=5)
                raise _unavailable() from None
            if process.returncode or len(output) > 65536:
                raise _unavailable()
            result = json.loads(output)
            if not isinstance(result, dict):
                raise _unavailable()
            return result
        except (OSError, ValueError, subprocess.SubprocessError):
            raise _unavailable() from None

    def ensure_ready(self) -> None:
        with self._ready_lock:
            if time.monotonic() < self._ready_until:
                return
            if self._run(check=True).get("ready") is not True:
                raise _unavailable()
            self._ready_until = time.monotonic() + 30

    def analyze(self, data: bytes, reference_width_m: float | None, expected_sha256: str) -> dict:
        if hashlib.sha256(data).hexdigest() != expected_sha256:
            raise ValueError("Photo bytes do not match the pinned revision")
        return self._run(json.dumps({
            "content_base64": base64.b64encode(data).decode("ascii"),
            "reference_width_m": reference_width_m, "sha256": expected_sha256,
        }, allow_nan=False).encode("utf-8"))


def _job(tx: ScopedTransaction, job_id: str) -> dict | None:
    row = tx.execute(sql.SQL("SELECT {} FROM {} WHERE id = %s").format(
        sql.SQL(", ").join(map(sql.Identifier, JOB_COLUMNS)), tx.table("photo_analysis_job")),
        (job_id,)).fetchone()
    return dict(zip(JOB_COLUMNS, row, strict=True)) if row else None


def _iso(value: datetime | None) -> str | None:
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z") if value else None


def public_job(job: dict, *, current_version: int) -> dict:
    current = current_version == job["photo_version"]
    return {
        "job_id": job["id"], "photo_id": job["photo_id"], "version": job["photo_version"],
        "current_version": current_version, "is_current": current, "status": job["status"],
        "attempts": job["attempts"], "client_run_id": job["client_run_id"],
        "reason": job["reason"], "reason_code": job["reason_code"],
        "created_at": _iso(job["created_at"]), "finished_at": _iso(job["finished_at"]),
        "result": job["result_json"] if current and job["status"] == "succeeded" else None,
        "status_path": f"/api/v1/photo-analysis-jobs/{job['id']}",
        "review_required": True,
    }


def _available(photo: dict) -> None:
    if photo["storage_status"] != "available":
        raise ApiError("storage_unavailable", "현재 사진 파일을 분석할 수 없습니다.")
    if photo.get("retention_until") and photo["retention_until"] <= datetime.now(UTC):
        raise ApiError("photo_deleted", "사진 보관 기한이 지났습니다. 새 사진을 등록해 주세요.")


class PhotoAnalysisService:
    def __init__(self, connection_factory: Callable[[], psycopg.Connection],
                 storage: ObjectStorage, engine: PhotoWidthEngine | None = None) -> None:
        self._connection_factory = connection_factory
        self._reads = PostgresReadExecutor(connection_factory)
        self.storage, self.engine = storage, engine
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._process_lock = threading.Lock()

    def ensure_ready(self) -> None:
        if self.engine is None:
            raise _unavailable()
        self.engine.ensure_ready()

    @contextmanager
    def _write(self, context: RequestContext) -> Iterator[ScopedTransaction]:
        try:
            with self._connection_factory() as connection:
                if connection.info.transaction_status != TransactionStatus.IDLE:
                    raise RuntimeError("Photo analysis requires a fresh connection")
                with connection.transaction():
                    cursor = connection.cursor(row_factory=tuple_row)
                    cursor.execute("SELECT current_user")
                    if cursor.fetchone() != (API_ROLE,):
                        raise RuntimeError("Photo analysis requires the API role")
                    yield ScopedTransaction(connection, context)
        except (psycopg.OperationalError, psycopg.InterfaceError):
            raise _unavailable() from None

    def enqueue(self, tx: ScopedTransaction, photo_id: str, expected_version: int,
                client_run_id: str) -> dict:
        photo = get_photo(tx, photo_id, lock=True)
        if photo["version"] != expected_version:
            raise ApiError("version_conflict", "사진이 수정됐습니다. 최신 사진을 불러와 주세요.")
        _available(photo)
        existing = tx.execute(sql.SQL(
            "SELECT id FROM {} WHERE photo_id = %s AND photo_version = %s").format(
            tx.table("photo_analysis_job")), (photo_id, expected_version)).fetchone()
        if existing:
            job = _job(tx, existing[0])
            if job["status"] == "failed":
                if job["attempts"] >= MAX_ATTEMPTS:
                    raise ApiError("job_not_ready", "이 사진의 분석 재시도 한도에 도달했습니다. 입력과 실행 환경을 확인해 주세요.")
                tx.execute(sql.SQL("""UPDATE {} SET status = 'queued', reason = %s,
                    reason_code = NULL, claim_token = NULL, result_json = NULL,
                    finished_at = NULL, updated_at = now()
                    WHERE id = %s""").format(tx.table("photo_analysis_job")),
                    ("사진 분석 재시도 대기 중입니다.", job["id"]))
                job = _job(tx, job["id"])
        else:
            job_id = "photo-job-" + secrets.token_hex(16)
            tx.execute(sql.SQL("""INSERT INTO {} (id, photo_id, photo_version, source_sha256,
                reference_width_m, client_run_id, status, attempts, reason, created_by)
                VALUES (%s, %s, %s, %s, %s, %s, 'queued', 0, %s, %s)""").format(
                tx.table("photo_analysis_job")),
                (job_id, photo_id, expected_version, photo["sha256"], photo["reference_width_m"],
                 client_run_id, "사진 분석 대기 중입니다.", tx.context.actor_id))
            job = _job(tx, job_id)
        audit.emit("photo_analysis", dataset=tx.context.dataset_id, job_id=job["id"],
                   outcome="accepted", version=expected_version)
        return public_job(job, current_version=expected_version)

    def get_current(self, context: RequestContext, photo_id: str) -> dict:
        def read(tx):
            photo = get_photo(tx, photo_id)
            found = tx.execute(sql.SQL(
                "SELECT id FROM {} WHERE photo_id = %s AND photo_version = %s").format(
                tx.table("photo_analysis_job")), (photo_id, photo["version"])).fetchone()
            if not found:
                return {"photo_id": photo_id, "version": photo["version"], "status": "not_requested",
                        "job_id": None, "result": None, "review_required": True}
            return public_job(_job(tx, found[0]), current_version=photo["version"])
        return self._reads.read(context, read)

    def get_job(self, context: RequestContext, job_id: str) -> dict:
        def read(tx):
            job = _job(tx, job_id)
            if job is None:
                raise ApiError("not_found", "사진 분석 작업을 찾을 수 없습니다.")
            photo = get_photo(tx, job["photo_id"])
            return public_job(job, current_version=photo["version"])
        return self._reads.read(context, read)

    def road_widths(self, context: RequestContext) -> dict:
        """Current uploaded observations for the existing conservative GIS policy.

        Pending/failed inputs remain present, so consumers cannot substitute a
        mapped road width as if it were a successful image measurement.
        """
        def read(tx):
            names = ("id", *PHOTO_COLUMNS)
            rows = tx.execute(sql.SQL("""SELECT {}, r.name, j.status, j.result_json, j.reason
                FROM {} p JOIN {} r ON r.id = p.road_segment_id
                LEFT JOIN {} j ON j.photo_id = p.id AND j.photo_version = p.version
                WHERE p.storage_status = 'available' AND p.retention_until > now()
                ORDER BY p.road_segment_id, p.id""").format(
                sql.SQL(", ").join(sql.Identifier("p", name) for name in names),
                tx.table("photo"), tx.table("road_segment"), tx.table("photo_analysis_job"),
            )).fetchall()
            roads, running = {}, False
            for row in rows:
                photo = dict(zip(names, row[:len(names)], strict=True))
                road_name, state, result, reason = row[len(names):]
                road_id = photo["road_segment_id"]
                road = roads.setdefault(road_id, {
                    "road_id": road_id, "road_name": road_name or "", "observations": [],
                })
                running = running or state in {"queued", "running"}
                evidence = result if state == "succeeded" and isinstance(result, dict) else {}
                if evidence and (evidence.get("source", {}).get("sha256") != photo["sha256"]
                                 or evidence.get("reference_width_m") != photo["reference_width_m"]):
                    evidence, state, reason = {}, "failed", "현재 사진과 분석 근거가 일치하지 않습니다."
                status = evidence.get("status") or {
                    "queued": "pending", "running": "analyzing", "failed": "failed",
                    "succeeded": "failed",
                }.get(state, "pending")
                road["observations"].append({
                    **evidence, "photo_id": photo["id"], "photo_version": photo["version"],
                    "photo_url": f"/api/v1/photos/{photo['id']}/content?version={photo['version']}",
                    "road_id": road_id, "road_name": road_name or "", "site_id": photo["camera_id"],
                    "label": photo["label"], "captured_at": _iso(photo["captured_at"]),
                    "source_sha256": photo["sha256"], "reference_width_m": photo["reference_width_m"],
                    "mapping_status": "candidate", "human_confirmed": False, "review_required": True,
                    "status": status, "width_m": evidence.get("width_m"),
                    "reason": evidence.get("reason") or reason or "사진 분석을 요청해 주세요.",
                })
            for road in roads.values():
                states = {item["status"] for item in road["observations"]}
                road["status"] = ("analyzing" if "analyzing" in states else
                                  "pending" if "pending" in states else
                                  "ready" if "estimated" in states else
                                  "failed" if "failed" in states else "unavailable")
            return {"schema": "firelane.road-widths.v2", "running": running,
                    "roads": list(roads.values())}
        return self._reads.read(context, read)

    def process(self, context: RequestContext, job_id: str) -> None:
        # Keep other jobs queued while the one local model worker is occupied.
        # DB claiming still protects against duplicate requests/API processes.
        with self._process_lock:
            self._process(context, job_id)

    def _process(self, context: RequestContext, job_id: str) -> None:
        token = secrets.token_hex(16)
        with self._write(context) as tx:
            row = tx.execute(sql.SQL("""UPDATE {} SET status = 'running', attempts = attempts + 1,
                claim_token = %s, started_at = now(), updated_at = now(), reason = %s
                WHERE id = %s AND status = 'queued' AND attempts < %s RETURNING id""").format(
                tx.table("photo_analysis_job")),
                (token, "사진 분석 중입니다.", job_id, MAX_ATTEMPTS)).fetchone()
            if not row:
                return
            job = _job(tx, job_id)
            photo = get_photo_revision(tx, job["photo_id"], job["photo_version"])
        result, status, reason_code = None, "failed", "analysis_failed"
        reason = "사진 분석에 실패했습니다. 저장한 사진은 유지됩니다. 실행 환경을 확인해 주세요."
        try:
            _available(photo)
            if photo["sha256"] != job["source_sha256"]:
                raise ValueError("Pinned photo revision mismatch")
            self.ensure_ready()
            data = self.storage.read_linked(context.dataset_id, photo["object_key"], expected_kind="photo")
            if hashlib.sha256(data).hexdigest() != job["source_sha256"]:
                raise ValueError("Pinned photo bytes mismatch")
            result = self.engine.analyze(data, job["reference_width_m"], job["source_sha256"])
            width, height = photo["image_width"], photo["image_height"]
            if photo.get("image_orientation", 1) in {5, 6, 7, 8}:
                width, height = height, width
            if (result.get("schema") != "firelane.photo-width.v2"
                    or result.get("source", {}).get("sha256") != job["source_sha256"]
                    or result.get("reference_width_m") != job["reference_width_m"]
                    or result.get("source", {}).get("width") != width
                    or result.get("source", {}).get("height") != height
                    or result.get("human_confirmed") is not False
                    or result.get("review_required") is not True
                    or result.get("passability") is not None
                    or result.get("whole_road_minimum_width_m") is not None
                    or result.get("status") not in {"estimated", "unavailable"}):
                raise ValueError("Invalid photo estimate evidence")
            # Successful worker completion may still be an unavailable measurement.
            # No vehicle color, safety allowance or road-level verdict is fabricated.
            status, reason_code, reason = "succeeded", None, result["reason"]
        except Exception as exc:
            result = None
            audit.emit("photo_analysis", dataset=context.dataset_id, job_id=job_id,
                       outcome="failed", error=type(exc).__name__)
        with self._write(context) as tx:
            updated = tx.execute(sql.SQL("""UPDATE {} SET status = %s, result_json = %s,
                reason = %s, reason_code = %s, finished_at = now(), updated_at = now(), claim_token = NULL
                WHERE id = %s AND status = 'running' AND claim_token = %s RETURNING id""").format(
                tx.table("photo_analysis_job")),
                (status, Jsonb(result) if result else None, reason, reason_code, job_id, token)).fetchone()
        audit.emit("photo_analysis", dataset=context.dataset_id, job_id=job_id,
                   outcome=status if updated else "superseded_claim")

    def _reclaim(self, context: RequestContext) -> list[str]:
        with self._write(context) as tx:
            tx.execute(sql.SQL("""UPDATE {} SET
                status = CASE WHEN attempts < %s THEN 'queued' ELSE 'failed' END,
                reason = %s, reason_code = 'analysis_interrupted', claim_token = NULL, result_json = NULL,
                finished_at = CASE WHEN attempts < %s THEN NULL ELSE now() END, updated_at = now()
                WHERE status = 'running' AND started_at < now() - %s""").format(
                tx.table("photo_analysis_job")),
                (MAX_ATTEMPTS, "중단된 사진 분석을 확인했습니다.", MAX_ATTEMPTS, STALE_AFTER))
            return [row[0] for row in tx.execute(sql.SQL(
                "SELECT id FROM {} WHERE status = 'queued' AND attempts < %s ORDER BY created_at LIMIT 20").format(
                tx.table("photo_analysis_job")), (MAX_ATTEMPTS,)).fetchall()]

    def recover(self) -> None:
        for dataset in DATASETS:
            context = RequestContext(Principal(
                actor_id="photo-analysis-recovery", role="worker", datasets=frozenset(DATASETS),
                expires_at=datetime(9999, 12, 31, tzinfo=UTC), token_id="internal-photo-analysis-recovery",
            ), dataset)
            try:
                for job_id in self._reclaim(context):
                    if self._stop.is_set():
                        return
                    self.process(context, job_id)
            except Exception as exc:
                audit.emit("photo_analysis_recovery", dataset=dataset, outcome="failed",
                           error=type(exc).__name__)

    def start(self) -> threading.Thread:
        if self._thread and self._thread.is_alive():
            return self._thread
        self._stop.clear()
        def run():
            self.recover()
            while not self._stop.wait(60):
                self.recover()
        self._thread = threading.Thread(target=run, name="photo-analysis-recovery", daemon=True)
        self._thread.start()
        return self._thread

    def close(self) -> None:
        self._stop.set()
