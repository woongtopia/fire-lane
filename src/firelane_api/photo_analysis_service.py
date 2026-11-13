"""Persist and run the saved-photo analysis requested by the 3D client.

The request transaction only queues a job. A background task claims that durable
row, loads the stored photo, runs the existing automatic ROI pipeline and then
publishes only if this is still the newest input for the road and vehicle.
One run judges the requested vehicle and every other registered team vehicle loaded
for the road with the same width estimate; each vehicle row keeps its own sequence.


같은 CCTV의 직전 접수 사진과 바이트(sha256)가 같은 새 사진은 다시 분석하지 않는다.
다음 사진이 전달되지 않아 직전 사진이 다시 들어온 경우로 보고, 직전 성공 결과의 폭을
재사용한다. 최신 입력이면 새 사진의 결과를 게시해 GIS의 대기 상태도 완료한다.
같은 사진 ID의 재분석 요청(사진창 'AI 다시 분석')은 의도한 재실행이라 그대로 분석한다.

바이트가 다르면 같은 CCTV의 마지막 성공 사진(기준)과 화면을 비교한다(tools/frame_change.py).
- 무변화: AI를 실행하지 않고 기준 결과의 폭을 재사용한다(frame_unchanged). 최신 입력이면
  새 사진 결과를 게시하되 비교 기준 사진은 유지한다.
- 변화·비교 불가: AI로 다시 측정한다. 성공하면 평소처럼 게시해 기준을 바꾼다.
  실패하면 과거 성공값을 현재 통과값으로 남기지 않도록 도로 상태를 missing으로 비운다.
"""
from __future__ import annotations

import functools
import hashlib
import inspect
import math
import secrets
import threading
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path
from typing import Any

import psycopg
from psycopg import sql
from psycopg.pq import TransactionStatus
from psycopg.types.json import Jsonb

from contracts.analysis_models import ACTIVE_CONFIG_IDS, DACUP_CONFIG_ID, is_b2_preview
from contracts.analysis_models import CONFIG_ID as CONFIG_ID
from contracts.api_v1 import MASKING_STATUSES
from contracts.navigation import TEAM_VEHICLE_WIDTHS_M
from firelane.db_config import API_ROLE
from firelane_api import audit, incident_frames, incident_judgments, manual_judgments
from firelane_api.analysis_runtime import (
    AnalysisRuntimeError,
    WidthEstimate,
    analyze_photo,
    analyze_photos,
    compare_frames,
)
from firelane_api.auth import RequestContext
from firelane_api.errors import ApiError
from firelane_api.idempotency import ScopedTransaction
from firelane_api.photo_frame_comparison import observation_change
from firelane_api.photo_repository import get_photo_revision
from firelane_api.scenario_repository import lock_for_scenario_write
from firelane_api.storage import ObjectStorage, StorageUnavailable

PREVIEW_SCHEMA = "firelane.segmentation-preview.v1"
MEASUREMENT_SCHEMA = "firelane.photo-width.v2"
OBSTACLE_SCHEMA = "firelane.obstacle-mask.v1"
MAX_OUTSTANDING_JOBS = 4
# 묶음 분석(#418): 측정이 필요한 사진을 잠깐 모아 SegFormer 작업자에 한 번에 넘긴다.
# 한 묶음의 상한은 한 데이터셋의 접수 한도와 같게 시작한다. 모음통은 real·simulation이 함께 쓰므로
# 그보다 많이 들어오면 다음 묶음으로 넘긴다. 대기 한도는 같은 회차의 다른 사진이 비교를 마치고
# 도착할 시간이다. 두 숫자는 EC2 측정 뒤 확정한다(DECISIONS §417).
# 앞 묶음이 SegFormer 작업자를 쓰는 동안에는 이 대기 한도와 관계없이 다음 묶음을 꺼내지 않는다(같은 절 2026-11-13 보완).
BATCH_MAX_PHOTOS = MAX_OUTSTANDING_JOBS
BATCH_WAIT_SECONDS = 0.4
MAX_ATTEMPTS = 3
LEASE_SECONDS = 45
HEARTBEAT_SECONDS = 10
_METER = Decimal("0.000000001")
# 변화·비교 불가 뒤 측정에 실패해 그 차량의 현재 관측을 비운 실패 결과의 게시 사유.
# 공통 도로 상태는 이때 missing이 된다. 시나리오별 조회와 시나리오 삭제 뒤 복원도 이 실패를
# 가장 최근 관측으로 읽어 과거 성공값을 되살리지 않는다(DECISIONS §412).
OBSERVATION_CLEARED = "observation_cleared"
# 실패했지만 도로 상태를 바꾸지 않은 결과(기준 사진이 없었거나 더 새 입력·버전이 있었다).
OBSERVATION_KEPT = "observation_kept"
# 2026-11-05 이전 코드는 위 두 경우를 가리지 않고 모든 실패를 이 값으로 저장했다. 그 실패가 도로
# 상태를 비웠는지는 남지 않았으므로 비웠을 수도 있는 관측으로 다룬다(DECISIONS §412).
LEGACY_FAILURE = "analysis_failed"
# 도로 상태를 바꾼(또는 바꿨는지 알 수 없는) 결과: 게시된 성공, 관측을 비운 실패, 이전 형식 실패.
# 시나리오별 조회와 삭제 뒤 복원은 이 중 가장 최근 것이 게시 성공일 때만 현재 결과로 쓰고, 실패면
# missing으로 둔다. 그래서 근거가 부족한 이전 실패 뒤의 과거 성공을 통행 가능으로 확정하지 않는다.
# a는 analysis_result 별칭이다. _finish가 도로·차량 행을 잠근 채 finished_at을 찍으므로, 같은
# 도로·차량 안에서는 finished_at 순서가 도로 상태에 반영된 순서다.
STATUS_CHANGING_RESULT = sql.SQL(
    "(a.publication_status = 'published' OR a.publication_reason_code IN ({}, {}))").format(
    sql.Literal(OBSERVATION_CLEARED), sql.Literal(LEGACY_FAILURE))


@dataclass(frozen=True)
class _Claim:
    photo_ref: tuple
    reference_width_m: float | None
    attempt_no: int
    worker_id: str
    token: str
    # 직전 같은 CCTV 사진과 같은 바이트일 때 재사용할 (분석 결과 ID, 차감 전 폭).
    reused: tuple[str, float] | None = None
    # 같은 관측 문맥의 마지막 성공 사진: (사진 참조 6항목, 분석 결과 ID, 차감 전 폭).
    baseline: tuple[tuple, str, float] | None = None
    # 작업 설정이 SegFormer + DaCUP이면 분석기에 DaCUP 실행을 요청한다(§396).
    dacup: bool = False
    # 이 작업을 집을 때 같은 데이터셋에 대기·실행 중이던 다른 작업 수. 0이면 묶음을 기다리지 않는다.
    others_pending: int = 0
    photo_version: int = 1
    # 기존 도로 관측을 무효화할 성공 이력이 있는가. 비교·재사용할 사진의 문맥과 분리한다.
    invalidate_on_failure: bool = False

    @property
    def token_hash(self) -> str:
        return hashlib.sha256(self.token.encode("ascii")).hexdigest()


def _utc(value: datetime) -> str:
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


def same_frame_reuse(photo_id: str, sha256: str,
                     previous: tuple | None) -> tuple[str, float] | None:
    """직전 같은 CCTV 작업이 같은 바이트의 다른 사진으로 성공했을 때만 재사용 값을 돌려준다.

    previous는 (작업 상태, 사진 ID, 사진 sha256, 결과 ID, 결과 상태, 차감 전 폭)이다.
    직전 작업이 실패·진행 중이면 재사용하지 않고 새로 분석한다.
    """
    if previous is None:
        return None
    job_status, prior_photo, prior_sha, result_id, result_status, raw = previous
    if (job_status != "succeeded" or result_status != "succeeded" or raw is None
            or prior_photo == photo_id or prior_sha != sha256):
        return None
    return result_id, raw


def _simulation_reuse_candidates(tx: ScopedTransaction, job_id: str) -> list[str] | None:
    """회차가 보고한 유일한 사진 문맥으로 비교한다. real의 출동 방향 계약은 그대로 둔다.

    simulation job.direction_id는 incident_id와 함께 null이어야 하므로 이 열에 가상
    방향을 넣지 않는다. 등록 직후 보고한 items에서만 방향을 읽고, 사진/실행 ID가
    등장했지만 연결이 불완전하거나 중복이면 수동 사진으로 간주하지 않는다.
    회차 기록이 전혀 없는 수동 사진끼리만 기존 재사용을 같은 시나리오 안에서 유지한다.
    """
    if tx.context.dataset_id != "simulation":
        return None
    # 후보를 먼저 한정하고 회차 JSON/현재 문맥을 한 번 계산한다. previous/base가 같은
    # 허용 집합을 공유하며 후보마다 DB 왕복하거나 두 조회에서 JSON을 반복 검색하지 않는다.
    rows = tx.execute(sql.SQL("""WITH eligible AS MATERIALIZED (
        SELECT pj.id, pj.client_run_id, pj.vehicle_profile_id, pj.config_id,
            pj.road_segment_id AS job_road, pp.id AS photo_id, pp.camera_id,
            pp.road_segment_id, pp.scenario_id, pp.source_kind, pp.received_at
        FROM {job} j JOIN {photo} p ON p.id=j.photo_id
        JOIN {job} pj ON pj.road_segment_id=j.road_segment_id
            AND pj.incident_id IS NOT DISTINCT FROM j.incident_id
            AND pj.direction_id IS NOT DISTINCT FROM j.direction_id
            AND pj.vehicle_profile_id=j.vehicle_profile_id AND pj.config_id=j.config_id
            AND pj.input_sequence<=j.input_sequence
        JOIN {photo} pp ON pp.id=pj.photo_id AND pp.camera_id=p.camera_id
        WHERE j.id=%s
    ), reports AS MATERIALIZED (
        SELECT c.status, c.scenario_id, c.vehicle_profile_id, c.config_id, c.created_at, i
        FROM {capture} c CROSS JOIN LATERAL jsonb_array_elements(c.items) i
        WHERE EXISTS (SELECT 1 FROM eligible e
            WHERE i->>'photo_id'=e.photo_id OR i->>'client_run_id'=e.client_run_id)
    ), scopes AS MATERIALIZED (
        SELECT e.id, e.scenario_id, count(r.i) AS reported,
            count(*) FILTER (WHERE r.status IN ('running', 'completed', 'partial', 'failed')
                AND r.scenario_id=e.scenario_id AND e.source_kind='simulation'
                AND r.vehicle_profile_id=e.vehicle_profile_id AND r.config_id=e.config_id
                AND r.i->>'photo_id'=e.photo_id AND r.i->>'client_run_id'=e.client_run_id
                AND r.i->>'camera_id'=e.camera_id AND r.i->>'road_segment_id'=e.road_segment_id
                AND e.road_segment_id=e.job_road AND e.received_at>=r.created_at
                AND jsonb_typeof(r.i->'direction_id')='string'
                AND length(btrim(r.i->>'direction_id'))>0) AS verified,
            min(r.i->>'direction_id') AS direction_id
        FROM eligible e LEFT JOIN reports r
            ON r.i->>'photo_id'=e.photo_id OR r.i->>'client_run_id'=e.client_run_id
        GROUP BY e.id, e.scenario_id
    ) SELECT prior.id FROM scopes current_scope CROSS JOIN scopes prior
        WHERE current_scope.id=%s AND prior.id<>current_scope.id
          AND prior.scenario_id IS NOT DISTINCT FROM current_scope.scenario_id
          AND ((current_scope.reported=0 AND prior.reported=0)
            OR (current_scope.reported=1 AND current_scope.verified=1
                AND prior.reported=1 AND prior.verified=1
                AND current_scope.direction_id=prior.direction_id))""").format(
                    job=tx.table("analysis_job"), photo=tx.table("photo"),
                    capture=tx.table("capture_request")), (job_id, job_id)).fetchall()
    return [row[0] for row in rows]


def classify_width(raw: float, deduction: float, vehicle: float, yellow_upper: float) -> dict[str, Any]:
    """Apply the persisted policy after rounding meter values to 1e-9."""
    values = (raw, deduction, vehicle, yellow_upper)
    if any(type(value) not in (int, float) or not math.isfinite(value) for value in values):
        raise ValueError("width policy needs finite numbers")
    if raw < 0 or deduction < 0 or vehicle <= 0 or yellow_upper < 0:
        raise ValueError("width policy has invalid values")
    raw_d = Decimal(str(raw)).quantize(_METER, rounding=ROUND_HALF_UP)
    deduction_d = Decimal(str(deduction)).quantize(_METER, rounding=ROUND_HALF_UP)
    vehicle_d = Decimal(str(vehicle)).quantize(_METER, rounding=ROUND_HALF_UP)
    upper_d = Decimal(str(yellow_upper)).quantize(_METER, rounding=ROUND_HALF_UP)
    free_d = (raw_d - deduction_d).quantize(_METER, rounding=ROUND_HALF_UP)
    margin_d = (free_d - vehicle_d).quantize(_METER, rounding=ROUND_HALF_UP)
    color = "red" if margin_d < 0 else "yellow" if margin_d <= upper_d else "green"
    return {
        "raw_free_width_m": float(raw_d), "free_width_m": float(free_d),
        "vehicle_width_m": float(vehicle_d), "margin_m": float(margin_d), "color": color,
    }


class _BatchEntry:
    __slots__ = ("done", "item", "outcome")

    def __init__(self, item):
        self.item = item
        self.outcome = None
        self.done = False


class AnalysisBatcher:
    """Collect photos that need a measurement and hand them to the analyzer together.

    A job thread calls submit() only after same-frame and frame-unchanged reuse are ruled
    out, so reused photos never enter a batch. The oldest waiting thread leads: it runs the
    batch when it holds max_size photos, when a photo whose job was admitted alone arrived
    (no other queued or running job can join), or when wait_seconds have passed since it
    arrived. Every thread then finishes its own job with its own outcome, so publication,
    stale-attempt and failure handling stay exactly as they were for one photo.

    Only one batch uses the segmentation worker at a time. The worker handles one exchange
    at a time, so a second batch taken while the first is still being segmented would only
    wait for the worker with whatever it held at that moment. Photos that arrive meanwhile
    keep joining the waiting list instead, and the next leader takes them together when the
    worker is free (EXP-20261113-08: four photos 0.67 s apart ran as 1 + 2 + 1, DECISIONS §417).

    The worker is free as soon as segmentation ends, while width measurement and DaCUP of
    that batch still run per photo. An analyzer that takes a ``segmented`` keyword is given a
    callback to say so, and the next batch starts then. An analyzer without it (a test
    double, a one-photo analyzer called in turn) holds the worker until it returns.
    """

    def __init__(self, analyze_many: Callable[[list], list], *, max_size: int = BATCH_MAX_PHOTOS,
                 wait_seconds: float = BATCH_WAIT_SECONDS, clock: Callable[[], float] = time.monotonic) -> None:
        if not isinstance(max_size, int) or max_size < 1:
            raise ValueError("max_size must be a positive integer")
        if not wait_seconds >= 0:
            raise ValueError("wait_seconds must not be negative")
        self._analyze_many = analyze_many
        self._signals_segmented = _accepts_segmented(analyze_many)
        self._max = max_size
        self._wait = wait_seconds
        self._clock = clock
        self._condition = threading.Condition()
        self._waiting: list[_BatchEntry] = []
        self._hurry = False
        self._running = False

    def submit(self, item, *, alone: bool = False):
        """Return this photo's WidthEstimate, or raise what the analyzer raised for it."""
        entry = _BatchEntry(item)
        with self._condition:
            self._waiting.append(entry)
            if alone:
                self._hurry = True
            deadline = self._clock() + self._wait
            self._condition.notify_all()
            while not entry.done:
                first = self._waiting[0] if self._waiting else None
                # 앞 묶음이 작업자를 쓰는 동안에는 꺼내지 않는다. 그 사이 도착한 사진이 계속 모인다.
                if first is entry and not self._running and (
                        len(self._waiting) >= self._max or self._hurry or self._clock() >= deadline):
                    batch = self._waiting[:self._max]
                    del self._waiting[:len(batch)]
                    self._hurry = False
                    self._running = True
                    # 남은 대기자 중 맨 앞이 새 선두가 되어 자기 기한을 다시 본다.
                    self._condition.notify_all()
                    break
                if first is entry and not self._running:
                    self._condition.wait(max(deadline - self._clock(), 0.0))
                else:
                    # 선두가 아니거나 앞 묶음이 작업자를 쓰는 중이다. 작업자가 비면 notify_all로 깨운다.
                    self._condition.wait()
            else:
                return self._deliver(entry)
        released = False

        def release() -> None:
            # 이 묶음이 잡은 작업자만 한 번 푼다. 분할 뒤 이미 풀었으면, 그사이 시작한 다음 묶음의 표시는 건드리지 않는다.
            nonlocal released
            with self._condition:
                if not released:
                    released = True
                    self._running = False
                    self._condition.notify_all()

        try:
            items = [waiting.item for waiting in batch]
            outcomes = list(self._analyze_many(items, segmented=release) if self._signals_segmented
                            else self._analyze_many(items))
            if len(outcomes) != len(batch):
                raise AnalysisRuntimeError("internal_error")
        except Exception as exc:  # 묶음 전체의 실패는 묶인 작업 모두의 실패다.
            outcomes = [exc] * len(batch)
        finally:
            # 분할 완료를 알리지 않는 분석기, 실패, BaseException에서도 다음 묶음이 영영 기다리지 않게 푼다.
            release()
        with self._condition:
            for waiting, outcome in zip(batch, outcomes, strict=True):
                waiting.outcome = outcome
                waiting.done = True
            self._condition.notify_all()
        return self._deliver(entry)

    @staticmethod
    def _deliver(entry: _BatchEntry):
        outcome = entry.outcome
        if isinstance(outcome, AnalysisRuntimeError):
            raise AnalysisRuntimeError(outcome.reason_code)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome


def _accepts_segmented(function: Callable[..., Any]) -> bool:
    """Whether a many-photo analyzer takes the ``segmented`` callback (analyze_photos does)."""
    try:
        parameters = inspect.signature(function).parameters
    except (TypeError, ValueError):
        return False
    return "segmented" in parameters


def _batch_analyzer_for(analyzer: Callable[..., WidthEstimate], batch_analyzer: Callable[..., list] | None,
                        model_dir: Path | None) -> Callable[..., list]:
    """What the batcher calls: the given many-photo analyzer, or an injected single-photo one, one by one.

    The returned callable takes (items, segmented=None). The callback reaches the many-photo
    analyzer only when that analyzer takes it; otherwise it is dropped and the batcher frees
    the worker when the call returns.

    The server passes analyze_photos itself (__main__). With the default single-photo analyzer
    and nothing else given, analyze_photos is used; a test that injects only a single-photo
    analyzer gets it called once per photo, so its per-photo results and errors are unchanged.
    """
    if batch_analyzer is None and analyzer is analyze_photo:
        batch_analyzer = analyze_photos
    if batch_analyzer is not None:
        if _accepts_segmented(batch_analyzer):
            return functools.partial(batch_analyzer, model_dir=model_dir)
        return lambda items, segmented=None: batch_analyzer(items, model_dir=model_dir)

    def one_by_one(items: list, segmented: Callable[[], None] | None = None) -> list:
        outcomes: list = []
        for data, reference_width_m, with_obstacles in items:
            options = {"with_obstacles": True} if with_obstacles else {}
            try:
                outcomes.append(analyzer(data, reference_width_m, model_dir=model_dir, **options))
            except AnalysisRuntimeError as exc:
                outcomes.append(exc)
        return outcomes

    return one_by_one


class PhotoAnalysisService:
    def __init__(
        self,
        connection_factory: Callable[[], psycopg.Connection],
        storage: ObjectStorage,
        *,
        analyzer: Callable[..., WidthEstimate] = analyze_photo,
        comparer: Callable[[bytes, bytes], dict[str, str]] = compare_frames,
        model_dir: Path | None = None,
        batch_analyzer: Callable[..., list] | None = None,
        batch_max_photos: int = BATCH_MAX_PHOTOS,
        batch_wait_seconds: float = BATCH_WAIT_SECONDS,
    ) -> None:
        self._connection_factory = connection_factory
        self._storage = storage
        self._analyzer = analyzer
        self._comparer = comparer
        self._model_dir = model_dir
        self._batch_analyzer = batch_analyzer
        # 묶음 분석(#418): 여러 장을 한 번에 분석하는 함수. 서버는 analyze_photos를 직접 넘긴다.
        # 어떤 분석기를 쓸지는 호출 때마다 고른다. 검사가 서비스를 만든 뒤 _analyzer를 바꿔 끼워도 따라간다.
        self._batcher = AnalysisBatcher(self._analyze_many, max_size=batch_max_photos,
                                        wait_seconds=batch_wait_seconds)

    def _analyze_many(self, items: list, segmented: Callable[[], None] | None = None) -> list:
        """모음통이 부르는 묶음 분석. 현재 _analyzer·batch_analyzer로 그때그때 고른다."""
        return _batch_analyzer_for(self._analyzer, self._batch_analyzer, self._model_dir)(items, segmented=segmented)

    def enqueue(self, tx: ScopedTransaction, *, client_run_id: str, photo_id: str,
                config_id: str, vehicle_profile_id: str, incident_id: str | None = None,
                direction_id: str | None = None) -> dict[str, Any]:
        # Serialize admission across roads in this dataset until commit/rollback.
        # The count is a separate READ COMMITTED statement after acquiring the lock,
        # so a waiter sees the preceding admission before checking the shared limit.
        tx.execute(sql.SQL("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))"),
                   (f"firelane:photo-analysis-admission:{tx.context.dataset_id}",))
        existing = tx.execute(sql.SQL("""SELECT id, photo_id, config_id, vehicle_profile_id,
            requested_at,incident_id,direction_id FROM {} WHERE requested_by = %s AND client_run_id = %s""").format(
            tx.table("analysis_job")), (tx.context.actor_id, client_run_id)).fetchone()
        if existing is not None:
            job_id, prior_photo, prior_config, prior_vehicle, requested_at, prior_incident, prior_direction = existing
            if (prior_photo, prior_config, prior_vehicle, prior_incident, prior_direction) != (
                    photo_id, config_id, vehicle_profile_id, incident_id, direction_id):
                raise ApiError("idempotency_conflict", "같은 실행 ID에 다른 분석 입력을 사용할 수 없습니다.")
            return self._queued_response(job_id, client_run_id, photo_id, requested_at)
        if config_id not in ACTIVE_CONFIG_IDS or vehicle_profile_id not in TEAM_VEHICLE_WIDTHS_M:
            raise ApiError("invalid_input", "등록된 분석 설정과 차량을 선택해 주세요.")
        if incident_id is not None:
            if tx.context.dataset_id != "real":
                raise ApiError("invalid_input", "3D 출동 사진은 지정된 촬영 회차에서 연결합니다.")
            incident = incident_judgments._definition(tx, incident_id)
            if incident["vehicle_profile_id"] != vehicle_profile_id:
                raise ApiError("invalid_input", "출동에 지정한 차량으로 분석을 요청하세요.")
        photo = tx.execute(sql.SQL("""SELECT p.road_segment_id, p.storage_status,
            p.source_kind, p.scenario_id FROM {} p WHERE p.id = %s""").format(tx.table("photo")),
            (photo_id,)).fetchone()
        if photo is None:
            raise ApiError("not_found", "사진을 찾을 수 없습니다.")
        scenario_id = photo[3]
        # 같은 시나리오의 전체 삭제와 줄 세운다. 삭제가 먼저 끝났으면 404, 이 접수가 먼저면
        # 삭제가 이 작업을 보고 409 job_not_ready를 돌려준다(DECISIONS §412).
        lock_for_scenario_write(tx, scenario_id)
        # 도로 수정과 분석 접수는 같은 사진 행으로 순서를 정한다. 시나리오 잠금을 먼저
        # 얻어 삭제와의 잠금 순서를 유지하고, 먼저 끝난 수정의 도로를 다시 읽는다.
        photo = tx.execute(sql.SQL("""SELECT p.road_segment_id, p.storage_status,
            p.source_kind, p.scenario_id, p.camera_id FROM {} p WHERE p.id = %s FOR KEY SHARE""").format(
            tx.table("photo")), (photo_id,)).fetchone()
        if photo is None:
            raise ApiError("not_found", "사진을 찾을 수 없습니다.")
        road_id, storage_status, source_kind, scenario_id, camera_id = photo
        if incident_id is not None and not camera_id:
            raise ApiError("invalid_input", "출동 관측에 사용할 사진에는 CCTV ID가 필요합니다.")
        if storage_status != "available":
            raise ApiError("storage_unavailable", "사용할 수 없는 사진입니다.")
        expected_dataset = {"field_photo": "real", "saved_video_frame": "real",
                            "simulation": "simulation"}.get(source_kind)
        if expected_dataset is None or tx.context.dataset_id != expected_dataset:
            raise ApiError("invalid_input", "사진 출처와 데이터셋이 일치해야 합니다.")
        config = tx.execute(sql.SQL("""SELECT passage_deduction_m, yellow_upper_m
            FROM {} WHERE id = %s""").format(tx.table("analysis_config")),
            (config_id,)).fetchone()
        if config != (0.3, 0.3):
            raise ApiError("policy_unresolved", "분석 설정 또는 차량 판정 폭을 확인할 수 없습니다.")
        # Reclaim retired work without requiring the old browser to poll its job.
        # Do this before road row locks: workers lock jobs before road states.
        self._retire_jobs(tx)
        # One run judges every registered team vehicle loaded for this road (DECISIONS §373).
        # Lock their status rows in vehicle-id order; _finish locks them in the same order.
        states = tx.execute(sql.SQL("""SELECT s.vehicle_profile_id, s.version,
            s.latest_input_sequence, v.input_width_m FROM {} s JOIN {} v
            ON v.id = s.vehicle_profile_id WHERE s.road_segment_id = %s
            AND s.vehicle_profile_id = ANY(%s) ORDER BY s.vehicle_profile_id COLLATE "C"
            FOR UPDATE OF s""").format(tx.table("road_status"), tx.table("vehicle_profile")),
            (road_id, sorted(TEAM_VEHICLE_WIDTHS_M))).fetchall()
        if vehicle_profile_id not in {row[0] for row in states}:
            raise ApiError("invalid_input", "도로와 차량의 상태를 찾을 수 없습니다.")
        if any(width != TEAM_VEHICLE_WIDTHS_M[vehicle] for vehicle, _, _, width in states):
            raise ApiError("policy_unresolved", "분석 설정 또는 차량 판정 폭을 확인할 수 없습니다.")
        count = tx.execute(sql.SQL("""SELECT count(*) FROM {} WHERE status IN
            ('queued', 'running')""").format(tx.table("analysis_job"))).fetchone()[0]
        if count >= MAX_OUTSTANDING_JOBS:
            raise ApiError("capacity_exceeded", "분석 대기 작업이 가득 찼습니다.")
        job_id = f"job-{uuid.uuid4().hex}"
        # Each vehicle keeps its own input sequence and publish base version.
        inputs = {vehicle: (latest + 1, version) for vehicle, version, latest, _ in states}
        sequence, base_version = inputs[vehicle_profile_id]
        row = tx.execute(sql.SQL("""INSERT INTO {} (id, client_run_id, requested_by,
            photo_id, road_segment_id, config_id, vehicle_profile_id, input_sequence,
            publish_base_version, incident_id,direction_id,status) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,'queued')
            RETURNING requested_at""").format(tx.table("analysis_job")),
            (job_id, client_run_id, tx.context.actor_id, photo_id, road_id,
             config_id, vehicle_profile_id, sequence, base_version, incident_id, direction_id)).fetchone()
        for vehicle, (other_sequence, other_base) in inputs.items():
            if vehicle != vehicle_profile_id:
                tx.execute(sql.SQL("""INSERT INTO {} (analysis_job_id, vehicle_profile_id,
                    input_sequence, publish_base_version) VALUES (%s,%s,%s,%s)""").format(
                    tx.table("analysis_job_vehicle")), (job_id, vehicle, other_sequence, other_base))
        for vehicle, (vehicle_sequence, _) in inputs.items():
            tx.execute(sql.SQL("""UPDATE {} SET latest_input_sequence = %s
                WHERE road_segment_id = %s AND vehicle_profile_id = %s""").format(
                tx.table("road_status")), (vehicle_sequence, road_id, vehicle))
        return self._queued_response(job_id, client_run_id, photo_id, row[0])

    @staticmethod
    def _queued_response(job_id: str, run_id: str, photo_id: str, requested_at: datetime) -> dict:
        return {
            "job_id": job_id, "client_run_id": run_id, "photo_id": photo_id,
            "status": "queued", "requested_at": _utc(requested_at), "result": None,
            "status_path": f"/api/v1/analysis-jobs/{job_id}",
        }

    def get_job(self, tx: ScopedTransaction, job_id: str) -> dict[str, Any]:
        row = tx.execute(sql.SQL("""SELECT j.id, j.client_run_id, j.photo_id, j.road_segment_id,
            j.config_id, j.vehicle_profile_id, j.status, j.requested_at, j.started_at,
            j.finished_at, j.reason_code, r.id, r.status, r.publication_status,
            r.publication_reason_code, r.raw_free_width_m, r.free_width_m,
            r.vehicle_width_m, r.margin_m, r.color, r.passage_deduction_state,
            r.vehicle_width_state, r.reason_code, r.road_status_version,
            c.passage_deduction_m, r.reason_message, j.attempt_no,
            (j.lease_until IS NULL OR j.lease_until <= clock_timestamp()) AS lease_expired
            FROM {} j JOIN {} c ON c.id = j.config_id
            LEFT JOIN {} r ON r.analysis_job_id = j.id
                AND r.vehicle_profile_id = j.vehicle_profile_id
            WHERE j.id = %s""").format(
            tx.table("analysis_job"), tx.table("analysis_config"),
            tx.table("analysis_result")), (job_id,)).fetchone()
        if row is None:
            raise ApiError("not_found", "분석 작업을 찾을 수 없습니다.")
        (actual_id, run_id, photo_id, road_id, config_id, vehicle_id, status,
         requested_at, started_at, finished_at, reason_code, result_id, result_status,
         publication_status, publication_reason, raw, free, vehicle_width, margin, color,
         deduction_state, vehicle_state, result_reason, status_version, deduction,
         reason_message, attempt_no, lease_expired) = row
        result = None
        if result_id is not None:
            result = {
                "analysis_result_id": result_id, "status": result_status,
                "publication_status": publication_status,
                "publication_reason_code": publication_reason,
                "road_segment_id": road_id, "vehicle_profile_id": vehicle_id,
                "config_id": config_id, "raw_free_width_m": raw,
                "passage_deduction_m": deduction,
                "passage_deduction_state": deduction_state, "free_width_m": free,
                "vehicle_width_m": vehicle_width, "vehicle_width_state": vehicle_state,
                "margin_m": margin, "color": color,
                "road_status_version": status_version, "reason_code": result_reason,
                "reason_message": reason_message,
            }
        return {
            "job_id": actual_id, "client_run_id": run_id, "photo_id": photo_id,
            "status": status, "requested_at": _utc(requested_at),
            "started_at": _utc(started_at) if started_at else None,
            "finished_at": _utc(finished_at) if finished_at else None,
            "reason_code": reason_code, "reason_message": reason_message, "result": result,
            "_retryable": status == "queued" or (status == "running" and lease_expired),
        }

    def get_segmentation(self, tx: ScopedTransaction, analysis_result_id: str) -> dict[str, Any]:
        """Return the stored SegFormer record of one result in this dataset (DECISIONS §382)."""
        row = tx.execute(sql.SQL("SELECT segmentation_preview FROM {} WHERE id = %s").format(
            tx.table("analysis_result")), (analysis_result_id,)).fetchone()
        if row is None:
            raise ApiError("not_found", "분석 결과를 찾을 수 없습니다.")
        if row[0] is None:
            # Results from before this column, or a run that failed before SegFormer finished.
            raise ApiError("not_found", "이 분석 결과에는 저장된 분석 그림이 없습니다.")
        return row[0]

    def get_measurement(self, tx: ScopedTransaction, analysis_result_id: str) -> dict[str, Any]:
        """Return the stored width-calculator record (ROI·측정선) of one result (DECISIONS §395)."""
        row = tx.execute(sql.SQL("SELECT measurement_evidence FROM {} WHERE id = %s").format(
            tx.table("analysis_result")), (analysis_result_id,)).fetchone()
        if row is None:
            raise ApiError("not_found", "분석 결과를 찾을 수 없습니다.")
        if row[0] is None:
            # Results from before this column, or a run that failed before the width tool finished.
            raise ApiError("not_found", "이 분석 결과에는 저장된 측정 근거가 없습니다.")
        return row[0]

    def get_obstacles(self, tx: ScopedTransaction, analysis_result_id: str) -> dict[str, Any]:
        """Return the DaCUP mask a SegFormer + DaCUP run removed from the corridor (§396)."""
        row = tx.execute(sql.SQL("SELECT obstacle_mask FROM {} WHERE id = %s").format(
            tx.table("analysis_result")), (analysis_result_id,)).fetchone()
        if row is None:
            raise ApiError("not_found", "분석 결과를 찾을 수 없습니다.")
        if row[0] is None:
            # SegFormer-only config results, results before this column, or a failed run.
            raise ApiError("not_found", "이 분석 결과에는 DaCUP 장애물 마스크가 없습니다.")
        return row[0]

    def _write(self, context: RequestContext, action: Callable[[ScopedTransaction], Any]) -> Any:
        with self._connection_factory() as connection:
            if connection.info.transaction_status != TransactionStatus.IDLE:
                raise RuntimeError("Analysis needs a fresh database connection")
            with connection.transaction():
                cursor = connection.cursor()
                cursor.execute("SELECT current_user")
                if cursor.fetchone() != (API_ROLE,):
                    raise RuntimeError("Analysis needs the API database role")
                tx = ScopedTransaction(connection, context)
                result = action(tx)
        tx.emit_committed_audits()
        return result

    def _claim(self, context: RequestContext, job_id: str) -> _Claim | None:
        token = secrets.token_urlsafe(32)
        worker_id = f"analysis-worker-{uuid.uuid4().hex}"
        token_hash = hashlib.sha256(token.encode("ascii")).hexdigest()

        def action(tx: ScopedTransaction) -> _Claim | None:
            row = tx.execute(sql.SQL("""SELECT photo_id, road_segment_id, status,
                attempt_no, (lease_until IS NULL OR lease_until <= clock_timestamp()), config_id
                FROM {} WHERE id=%s FOR UPDATE""").format(tx.table("analysis_job")),
                (job_id,)).fetchone()
            if row is None:
                return None
            photo_id, road_id, status, attempt_no, lease_expired, config_id = row
            if config_id not in ACTIVE_CONFIG_IDS and (status == "queued" or
                    (status == "running" and lease_expired)):
                # A deployment must never run B2 under a queued B0 config ID.
                self._retire_jobs(tx, job_id=job_id)
                return None
            if status == "queued":
                next_attempt = attempt_no
            elif status == "running" and lease_expired:
                if attempt_no >= MAX_ATTEMPTS:
                    tx.execute(sql.SQL("""UPDATE {} SET status='failed', reason_code='internal_error',
                        finished_at=clock_timestamp(), lease_until=NULL, worker_id=NULL,
                        claim_token_hash=NULL WHERE id=%s""").format(tx.table("analysis_job")),
                        (job_id,))
                    return None
                next_attempt = attempt_no + 1
            else:
                return None
            tx.execute(sql.SQL("""UPDATE {} SET status='running', attempt_no=%s,
                started_at=clock_timestamp(), finished_at=NULL, reason_code=NULL,
                worker_id=%s, claim_token_hash=%s,
                lease_until=clock_timestamp() + (%s * INTERVAL '1 second')
                WHERE id=%s""").format(tx.table("analysis_job")),
                (next_attempt, worker_id, token_hash, LEASE_SECONDS, job_id))
            photo = tx.execute(sql.SQL("""SELECT object_key, object_version_id,
                media_type, size_bytes, sha256, storage_status, version FROM {} WHERE id=%s""").format(
                tx.table("photo")), (photo_id,)).fetchone()
            width = tx.execute(sql.SQL("SELECT reference_width_m FROM {} WHERE id=%s").format(
                tx.table("road_segment")), (road_id,)).fetchone()
            if photo is None or width is None:
                raise RuntimeError("An accepted job lost its input")
            reuse_candidates = _simulation_reuse_candidates(tx, job_id)
            reuse_scope = sql.SQL(" AND pj.id = ANY(%s)") if reuse_candidates is not None else sql.SQL("")
            reuse_params = (width[0], job_id) + ((reuse_candidates,) if reuse_candidates is not None else ())
            # 같은 도로·차량·설정에서 이 작업 바로 앞에 접수된 같은 CCTV 사진의 작업 하나.
            # 이미 분석을 요청한 사진의 재분석은 중간에 다른 사진이 들어와도 AI를 다시 실행한다.
            previous = tx.execute(sql.SQL("""SELECT pj.status, pp.id, CASE WHEN pp.version = 1 AND p.version = 1
                    AND pp.road_segment_id = pj.road_segment_id
                    AND pp.reference_width_m = %s THEN pp.sha256 END, pr.id,
                pr.status, pr.raw_free_width_m
                FROM {job} j JOIN {photo} p ON p.id = j.photo_id
                JOIN {job} pj ON pj.road_segment_id = j.road_segment_id
                    AND pj.incident_id IS NOT DISTINCT FROM j.incident_id AND pj.direction_id IS NOT DISTINCT FROM j.direction_id
                    AND pj.vehicle_profile_id = j.vehicle_profile_id
                    AND pj.config_id = j.config_id AND pj.input_sequence < j.input_sequence
                JOIN {photo} pp ON pp.id = pj.photo_id AND pp.camera_id = p.camera_id
                LEFT JOIN {result} pr ON pr.analysis_job_id = pj.id
                    AND pr.vehicle_profile_id = j.vehicle_profile_id
                WHERE j.id = %s AND NOT EXISTS (SELECT 1 FROM {job} oj
                    WHERE oj.photo_id = j.photo_id AND oj.id <> j.id)
                {reuse_scope}
                ORDER BY pj.input_sequence DESC LIMIT 1""").format(
                job=tx.table("analysis_job"), photo=tx.table("photo"),
                result=tx.table("analysis_result"), reuse_scope=reuse_scope), reuse_params).fetchone()
            # 기존 성공 이력은 실패 무효화 자격에도 사용한다. 그 존재와 실제 비교 사진을
            # 분리해 다른 시나리오/방향의 RGB·폭은 재사용하지 않되 실패 처리 계약은 유지한다.
            # 재분석·사진 수정·참고 폭 변경 제외 조건도 원형 그대로 두 조회에 함께 적용한다.
            base = tx.execute(sql.SQL("""WITH measured AS MATERIALIZED (
                SELECT pj.id, pj.input_sequence, pp.object_key, pp.object_version_id,
                pp.media_type, pp.size_bytes, pp.sha256, pp.storage_status, pr.id AS result_id,
                pr.raw_free_width_m
                FROM {job} j JOIN {photo} p ON p.id = j.photo_id
                JOIN {job} pj ON pj.road_segment_id = j.road_segment_id
                    AND pj.incident_id IS NOT DISTINCT FROM j.incident_id AND pj.direction_id IS NOT DISTINCT FROM j.direction_id
                    AND pj.vehicle_profile_id = j.vehicle_profile_id
                    AND pj.config_id = j.config_id AND pj.input_sequence < j.input_sequence
                    AND pj.status = 'succeeded'
                JOIN {photo} pp ON pp.id = pj.photo_id AND pp.camera_id = p.camera_id
                    AND pp.id <> p.id AND pp.version = 1 AND p.version = 1
                    AND pp.road_segment_id = pj.road_segment_id
                    AND pp.reference_width_m = %s
                JOIN {result} pr ON pr.analysis_job_id = pj.id AND pr.status = 'succeeded'
                    AND pr.vehicle_profile_id = j.vehicle_profile_id
                    AND pr.publication_reason_code IS DISTINCT FROM 'same_frame'
                    AND pr.publication_reason_code IS DISTINCT FROM 'frame_unchanged'
                    AND pr.raw_free_width_m IS NOT NULL
                WHERE j.id = %s AND NOT EXISTS (SELECT 1 FROM {job} oj
                    WHERE oj.photo_id = j.photo_id AND oj.id <> j.id)
                ) SELECT EXISTS (SELECT 1 FROM measured), b.object_key, b.object_version_id,
                    b.media_type, b.size_bytes, b.sha256, b.storage_status, b.result_id,
                    b.raw_free_width_m
                FROM (VALUES (1)) anchor(value) LEFT JOIN LATERAL (
                    SELECT * FROM measured pj WHERE true {reuse_scope}
                    ORDER BY pj.input_sequence DESC LIMIT 1
                ) b ON true""").format(
                job=tx.table("analysis_job"), photo=tx.table("photo"),
                result=tx.table("analysis_result"), reuse_scope=reuse_scope), reuse_params).fetchone()
            baseline = (tuple(base[1:7]), base[7], base[8]) if base[7] is not None else None
            # 함께 묶일 수 있는 다른 작업이 있는지. 없으면 모음통에서 기다리지 않는다.
            others = tx.execute(sql.SQL("""SELECT count(*) FROM {} WHERE status IN
                ('queued', 'running') AND id <> %s""").format(tx.table("analysis_job")),
                (job_id,)).fetchone()[0]
            return _Claim(photo[:6], width[0], next_attempt, worker_id, token,
                          same_frame_reuse(photo_id, photo[4], previous), baseline,
                          dacup=config_id == DACUP_CONFIG_ID, others_pending=others, photo_version=photo[6],
                          invalidate_on_failure=base[0])

        return self._write(context, action)

    @staticmethod
    def _retire_jobs(tx: ScopedTransaction, *, job_id: str | None = None) -> None:
        restriction = sql.SQL(" AND id=%s") if job_id is not None else sql.SQL("")
        retired = tx.execute(sql.SQL("""UPDATE {} SET status='failed',
            reason_code='dependency_unavailable', finished_at=clock_timestamp(),
            lease_until=NULL, worker_id=NULL, claim_token_hash=NULL
            WHERE NOT (config_id = ANY(%s)) AND (status='queued' OR
                (status='running' AND (lease_until IS NULL OR lease_until <= clock_timestamp())))
            """).format(tx.table("analysis_job")) + restriction,
            (list(ACTIVE_CONFIG_IDS),) + ((job_id,) if job_id is not None else ()))
        if retired.rowcount:
            tx.audit_after_commit("analysis_job", dataset=tx.context.dataset_id, outcome="failed",
                                  reason="retired_model_config", count=retired.rowcount)

    def _renew(self, context: RequestContext, job_id: str, claim: _Claim) -> bool:
        def action(tx: ScopedTransaction) -> bool:
            updated = tx.execute(sql.SQL("""UPDATE {} SET
                lease_until=clock_timestamp() + (%s * INTERVAL '1 second')
                WHERE id=%s AND status='running' AND attempt_no=%s AND worker_id=%s
                AND claim_token_hash=%s AND lease_until > clock_timestamp()""").format(
                tx.table("analysis_job")),
                (LEASE_SECONDS, job_id, claim.attempt_no, claim.worker_id, claim.token_hash))
            return updated.rowcount == 1

        return self._write(context, action)

    def _keep_lease(self, context: RequestContext, job_id: str, claim: _Claim,
                    stop: threading.Event) -> None:
        while not stop.wait(HEARTBEAT_SECONDS):
            try:
                if not self._renew(context, job_id, claim):
                    return
            except Exception:
                audit.emit("analysis_job", dataset=context.dataset_id, job_id=job_id, outcome="failed",
                           reason="heartbeat_unavailable")
                return

    def _read_photo(self, claimed: _Claim | tuple) -> bytes:
        ref = claimed.photo_ref if isinstance(claimed, _Claim) else claimed
        key, version, media_type, size, digest, status = ref
        if status != "available":
            raise StorageUnavailable("photo_unavailable")
        opened = self._storage.store.open(key, version_id=version)
        if opened is None:
            raise StorageUnavailable("photo_missing")
        try:
            if (opened.stat.media_type, opened.stat.size_bytes, opened.stat.sha256) != (
                media_type, size, digest,
            ):
                raise StorageUnavailable("photo_mismatch")
            data = b"".join(opened.chunks)
            if len(data) != size or hashlib.sha256(data).hexdigest() != digest:
                raise StorageUnavailable("photo_mismatch")
            return data
        finally:
            opened.close()

    def _finish(self, context: RequestContext, job_id: str, claim: _Claim, *,
                estimate: WidthEstimate | None, failure: str | None,
                reuse: tuple[str, float, str] | None = None,
                clear_on_failure: bool = False) -> bool:
        """reuse=(기준 결과 ID, 차감 전 폭, 사유)면 AI 없이 그 폭으로 기록한다.

        clear_on_failure는 원형 성공 이력이 있어 실패 시 관측을 무효화할 자격이다.
        다른 문맥이라 비교할 사진이 없어도 이 자격은 유지한다. 실제 무효화는 아래에서
        최신 입력·차량별 버전이 일치할 때만 하며, 첫 사진 실패는 관측을 비우지 않는다.
        """
        def action(tx: ScopedTransaction) -> bool:
            job = tx.execute(sql.SQL("""SELECT road_segment_id, vehicle_profile_id,
                photo_id, config_id, input_sequence, publish_base_version, status,
                attempt_no, worker_id, claim_token_hash,
                lease_until > clock_timestamp(),incident_id,direction_id
                FROM {} WHERE id=%s FOR UPDATE""").format(tx.table("analysis_job")),
                (job_id,)).fetchone()
            if (job is None or job[6] != "running" or job[7] != claim.attempt_no
                    or job[8] != claim.worker_id or job[9] != claim.token_hash
                    or job[10] is not True):
                return False
            road_id, vehicle_id, photo_id, config_id, sequence, base_version = job[:6]
            incident_id, direction_id = job[11:13]
            if incident_id:
                # 관제 판단도 신고 잠금 뒤 도로 행을 잠근다.
                incident_judgments._lock(tx, incident_id)
            if estimate is not None and (estimate.status == "estimated" or estimate.preview is not None):
                if config_id not in ACTIVE_CONFIG_IDS or not is_b2_preview(estimate.preview):
                    raise AnalysisRuntimeError("dependency_unavailable")
            config = tx.execute(sql.SQL("""SELECT passage_deduction_m, yellow_upper_m
                FROM {} WHERE id=%s""").format(tx.table("analysis_config")),
                (config_id,)).fetchone()
            if config is None:
                raise RuntimeError("An accepted job lost its policy")
            # The requested vehicle plus the team vehicles accepted with it (DECISIONS §373).
            # Jobs accepted before that change have no extra rows and judge one vehicle.
            inputs = {vehicle_id: (sequence, base_version)} | {
                row[0]: (row[1], row[2]) for row in tx.execute(sql.SQL("""SELECT
                    vehicle_profile_id, input_sequence, publish_base_version FROM {}
                    WHERE analysis_job_id=%s""").format(tx.table("analysis_job_vehicle")),
                    (job_id,)).fetchall()}
            reused = reuse
            succeeded = reused is not None or (failure is None and estimate is not None
                                                and estimate.status == "estimated")
            raw = reused[1] if reused is not None else estimate.width_m if succeeded else None
            reason = None if succeeded else (failure or "width_unavailable")
            # Only trusted ROI explanations, never exception text or storage/model paths.
            reason_message = (estimate.reason if failure is None and estimate is not None
                              and estimate.status == "unavailable" else None)
            # Keep the SegFormer record behind this width, also when the ROI found no width,
            # so a screen can show why (DECISIONS §382). Every vehicle row gets the same value.
            preview = estimate.preview if failure is None and estimate is not None else None
            # The width calculator's own ROI·scan·bottleneck record is kept the same way (§395).
            measurement = estimate.measurement if failure is None and estimate is not None else None
            # The DaCUP mask the width tool removed from the corridor (SegFormer + DaCUP config, §396).
            obstacles = estimate.obstacles if failure is None and estimate is not None else None
            if reused is not None and reused[2] == "same_frame":
                # Identical bytes reuse the width and its existing SegFormer·measurement·DaCUP evidence.
                # frame_unchanged has different bytes, so the baseline's pictures are not copied.
                source = tx.execute(sql.SQL("""SELECT segmentation_preview, measurement_evidence,
                    obstacle_mask FROM {} WHERE id = %s""").format(
                    tx.table("analysis_result")), (reused[0],)).fetchone()
                preview, measurement, obstacles = source if source is not None else (None, None, None)
            preview = (preview if isinstance(preview, dict)
                       and preview.get("schema") == PREVIEW_SCHEMA else None)
            measurement = (measurement if isinstance(measurement, dict)
                           and measurement.get("schema") == MEASUREMENT_SCHEMA else None)
            obstacles = (obstacles if isinstance(obstacles, dict)
                         and obstacles.get("schema") == OBSTACLE_SCHEMA else None)
            # Same lock order as enqueue. Each vehicle publishes only if its own status row
            # is still at the version and newest input recorded when the job was accepted.
            for vehicle in sorted(inputs):
                vehicle_sequence, vehicle_base = inputs[vehicle]
                width = tx.execute(sql.SQL("SELECT input_width_m FROM {} WHERE id=%s").format(
                    tx.table("vehicle_profile")), (vehicle,)).fetchone()
                locked = tx.execute(sql.SQL("""SELECT version, latest_input_sequence,
                    active_manual_judgment_id FROM {}
                    WHERE road_segment_id=%s AND vehicle_profile_id=%s FOR UPDATE""").format(
                    tx.table("road_status")), (road_id, vehicle)).fetchone()
                if width is None or locked is None:
                    raise RuntimeError("An accepted job lost its policy")
                state, judgment_id = tuple(locked[:2]), locked[2]
                values = (classify_width(raw, config[0], width[0], config[1])
                          if succeeded else None)
                published = succeeded and state == (vehicle_base, vehicle_sequence)
                # 변화 뒤 측정 실패: 과거 성공값을 현재 통과값으로 내지 않는다(PLAN #96).
                clears = clear_on_failure and not succeeded and state == (vehicle_base, vehicle_sequence)
                publication = "published" if published else "history_only"
                publication_reason = reused[2] if reused is not None else None if published else (
                    "superseded_input" if succeeded and state[1] != vehicle_sequence else
                    "status_version_changed" if succeeded else
                    OBSERVATION_CLEARED if clears else OBSERVATION_KEPT
                )
                status_version = state[0] + 1 if published else None
                result_id = f"analysis-{uuid.uuid4().hex}"
                tx.execute(sql.SQL("""INSERT INTO {} (id, analysis_job_id, photo_id,
                    config_id, vehicle_profile_id, status, publication_status,
                    publication_reason_code, raw_free_width_m, free_width_m,
                    vehicle_width_m, margin_m, color, passage_deduction_state,
                    vehicle_width_state, reason_code, reason_message, finished_at,
                    road_status_version, segmentation_preview, measurement_evidence, obstacle_mask)
                    VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,
                        clock_timestamp(),%s,%s,%s,%s)""").format(tx.table("analysis_result")),
                    (result_id, job_id, photo_id, config_id, vehicle,
                     "succeeded" if succeeded else "failed", publication, publication_reason,
                     values["raw_free_width_m"] if values else None,
                     values["free_width_m"] if values else None,
                     values["vehicle_width_m"] if values else None,
                     values["margin_m"] if values else None,
                     values["color"] if values else None,
                     "applied" if succeeded else "unresolved",
                     "confirmed" if succeeded else "unresolved", reason, reason_message,
                     status_version, Jsonb(preview) if preview is not None else None,
                     Jsonb(measurement) if measurement is not None else None,
                     Jsonb(obstacles) if obstacles is not None else None))
                if published:
                    # 새 관측이 게시되면 이전 관측을 보고 내린 사람 판단은 재검토로 돌린다(09 §4.1).
                    tx.execute(sql.SQL("""UPDATE {} SET analysis_result_id=%s,
                        observation_state='current', version=%s, active_manual_judgment_id=NULL,
                        updated_at=clock_timestamp() WHERE road_segment_id=%s
                        AND vehicle_profile_id=%s""").format(tx.table("road_status")),
                        (result_id, status_version, road_id, vehicle))
                    manual_judgments.invalidate_for_new_observation(tx, judgment_id)
                elif clears:
                    cleared = tx.execute(sql.SQL("""UPDATE {} SET analysis_result_id=NULL,
                        observation_state='missing', version=version + 1,
                        active_manual_judgment_id=NULL,
                        updated_at=clock_timestamp() WHERE road_segment_id=%s
                        AND vehicle_profile_id=%s AND observation_state <> 'missing'""").format(
                        tx.table("road_status")), (road_id, vehicle)).rowcount
                    if cleared:
                        manual_judgments.invalidate_for_new_observation(tx, judgment_id)
                if incident_id and vehicle == vehicle_id:
                    photo = get_photo_revision(tx, photo_id, claim.photo_version)
                    if photo["road_segment_id"] == road_id:
                        proof = ({"ai_color": values["color"], "analysis_result_id": result_id,
                                  "free_width_m": values["free_width_m"]} if succeeded else None)
                        incident_frames.record(tx, incident_id, direction_id, photo, proof, self._compare_observations)
                        incident_judgments.recheck_real_frames(tx, incident_id, photo, direction_id,
                                                             vehicle_id, self._compare_observations)
            tx.execute(sql.SQL("""UPDATE {} SET status=%s, reason_code=%s,
                finished_at=clock_timestamp(), lease_until=NULL, worker_id=NULL,
                claim_token_hash=NULL WHERE id=%s""").format(tx.table("analysis_job")),
                ("succeeded" if succeeded else "failed", reason, job_id))
            return True
        return self._write(context, action)

    def _compare_observations(self, previous, current):
        fields = ("camera_id", "road_segment_id", "source_kind", "image_orientation", "image_width", "image_height")
        if (any(previous[key] != current[key] for key in fields)
                or any(photo["masking_status"] not in MASKING_STATUSES or not photo["privacy_review_ref"]
                       for photo in (previous, current))):
            return "unavailable"
        ref_fields = ("object_key", "object_version_id", "media_type", "size_bytes", "sha256", "storage_status")
        try:
            images = [self._read_photo(tuple(photo[field] for field in ref_fields)) for photo in (previous, current)]
            comparison = self._comparer(*images)
        except (StorageUnavailable, ValueError, OSError):
            return "unavailable"
        return observation_change(comparison)

    def run_job(self, context: RequestContext, job_id: str) -> None:
        """Run after the 202 response; a later worker can reclaim an expired lease."""
        claim = None
        stop = None
        heartbeat = None
        comparison = None
        try:
            claim = self._claim(context, job_id)
            if claim is None:
                return
            if claim.reused is not None:
                # AI를 다시 실행하지 않고 직전 같은 사진의 폭을 새 사진 결과로 게시한다.
                if self._finish(context, job_id, claim, estimate=None, failure=None,
                                reuse=(*claim.reused, "same_frame")):
                    audit.emit("analysis_job", dataset=context.dataset_id, job_id=job_id, outcome="reused",
                               reason="same_frame")
                else:
                    audit.emit("analysis_job", dataset=context.dataset_id, job_id=job_id, outcome="ignored",
                               reason="stale_attempt")
                return
            stop = threading.Event()
            heartbeat = threading.Thread(
                target=self._keep_lease, args=(context, job_id, claim, stop), daemon=True,
            )
            heartbeat.start()
            data = self._read_photo(claim)
            comparison = self._compare(claim, data) if claim.baseline is not None else None
            if comparison is not None and comparison["action"] == "reuse":
                _ref, base_result, base_raw = claim.baseline
                if self._finish(context, job_id, claim, estimate=None, failure=None,
                                reuse=(base_result, base_raw, "frame_unchanged")):
                    audit.emit("analysis_job", dataset=context.dataset_id, job_id=job_id, outcome="reused",
                               reason="frame_unchanged", comparison=comparison["code"])
                else:
                    audit.emit("analysis_job", dataset=context.dataset_id, job_id=job_id, outcome="ignored",
                               reason="stale_attempt")
                return
            # 기존 설정의 호출은 그대로 두고, DaCUP 설정 작업에만 장애물 분석을 요청한다.
            # 측정이 필요한 사진은 모음통에서 같은 회차의 다른 사진과 묶여 분석된다(#418).
            estimate = self._batcher.submit((data, claim.reference_width_m, claim.dacup),
                                            alone=claim.others_pending == 0)
            if self._finish(context, job_id, claim, estimate=estimate, failure=None,
                            clear_on_failure=claim.invalidate_on_failure):
                audit.emit("analysis_job", dataset=context.dataset_id, job_id=job_id, outcome=estimate.status,
                           comparison=comparison["code"] if comparison else "no_baseline")
            else:
                audit.emit("analysis_job", dataset=context.dataset_id, job_id=job_id, outcome="ignored",
                           reason="stale_attempt")
        except AnalysisRuntimeError as exc:
            self._finish_safely(context, job_id, claim, exc.reason_code,
                                clear_on_failure=claim is not None and claim.invalidate_on_failure)
        except StorageUnavailable:
            self._finish_safely(context, job_id, claim, "storage_unavailable",
                                clear_on_failure=claim is not None and claim.invalidate_on_failure)
        except Exception:
            self._finish_safely(context, job_id, claim, "internal_error",
                                clear_on_failure=claim is not None and claim.invalidate_on_failure)
        finally:
            if stop is not None:
                stop.set()
            if heartbeat is not None:
                heartbeat.join(timeout=1)

    def _compare(self, claim: _Claim, data: bytes) -> dict[str, str]:
        """기준 사진과 비교한다. 읽기·비교에 실패하면 '비교 불가'로 보고 다시 측정한다."""
        try:
            reference = self._read_photo(claim.baseline[0])
            result = self._comparer(reference, data)
            if result.get("action") in {"reuse", "measure"} and isinstance(result.get("code"), str):
                return {"action": result["action"], "code": result["code"]}
        except Exception:
            pass
        return {"action": "measure", "code": "comparison_failed"}

    def _finish_safely(self, context: RequestContext, job_id: str,
                       claim: _Claim | None, reason: str, *,
                       clear_on_failure: bool = False) -> None:
        if claim is None:
            audit.emit("analysis_job", dataset=context.dataset_id, job_id=job_id, outcome="failed",
                       reason="claim_unavailable")
            return
        try:
            completed = self._finish(context, job_id, claim, estimate=None, failure=reason,
                                     clear_on_failure=clear_on_failure)
        except Exception:
            audit.emit("analysis_job", dataset=context.dataset_id, job_id=job_id, outcome="failed",
                       reason="persistence_unavailable")
            return
        audit.emit("analysis_job", dataset=context.dataset_id, job_id=job_id,
                   outcome="failed" if completed else "ignored",
                   reason=reason if completed else "stale_attempt")
