"""채팅99 timing 계약: 단조 시계 측정과 민감정보 없는 시간 로그."""

from __future__ import annotations

import json
import logging
from contextvars import ContextVar
from dataclasses import replace
from functools import wraps

from cv.timing import StageTiming, TimingReport, elapsed_ms, monotonic_ns

_stages: ContextVar[list | None] = ContextVar("privacy_timing_stages", default=None)
_logger = logging.getLogger(__name__)


def timed_stage(name, category):
    def decorate(function):
        @wraps(function)
        def wrapped(*args, **kwargs):
            started = monotonic_ns()
            status = "success"
            try:
                return function(*args, **kwargs)
            except BaseException as exc:
                status = "failed" if isinstance(exc, Exception) else "aborted"
                raise
            finally:
                stages = _stages.get()
                if stages is not None:
                    stages.append({"name": name, "category": category, "status": status,
                                   "duration_ms": elapsed_ms(started, monotonic_ns())})
        return wrapped
    return decorate


def measured_call(name, category, function, *args, **kwargs):
    return timed_stage(name, category)(function)(*args, **kwargs)


def timed_result(name, planned_stages):
    """중단은 전파하되 예외의 timing과 안전한 로그에 중단까지의 시간을 남긴다."""
    def decorate(function):
        @wraps(function)
        def wrapped(*args, **kwargs):
            started = monotonic_ns()
            stages = []
            token = _stages.set(stages)
            status = "success"
            result = None
            error = None
            try:
                result = function(*args, **kwargs)
                outcome = getattr(result, "masking_status", getattr(result, "upload_status", None))
                status = {"failed": "failed", "disabled": "skipped"}.get(outcome, "success")
            except BaseException as exc:
                status = "failed" if isinstance(exc, Exception) else "aborted"
                error = exc
                raise
            finally:
                elapsed = elapsed_ms(started, monotonic_ns())
                _stages.reset(token)
                seen = {stage["name"] for stage in stages}
                for stage_name, category in planned_stages:
                    if stage_name not in seen:
                        stages.append({"name": stage_name, "category": category,
                                       "status": "skipped", "duration_ms": 0.0})
                stages.append({"name": name, "category": "processing", "status": status,
                               "duration_ms": elapsed})
                timing = TimingReport(elapsed, tuple(StageTiming(**stage) for stage in stages)).to_dict()
                parent = _stages.get()
                if parent is not None:
                    parent.extend(stages)
                if error is not None:
                    error.timing = timing
                # 예외 문자열·입력·경로·이미지·버킷 이름은 로그에 포함하지 않는다.
                _logger.info("%s", json.dumps({"timing": timing}, allow_nan=False))
            return replace(result, timing=timing)
        return wrapped
    return decorate
