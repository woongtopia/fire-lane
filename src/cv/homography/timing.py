from __future__ import annotations

import json
import logging
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass

from cv.timing import (
    StageTiming,
    TimingCategory,
    TimingReport,
    TimingStatus,
    elapsed_ms,
    monotonic_ns,
)


@dataclass(frozen=True)
class StageSpec:
    name: str
    category: TimingCategory


class TimingRecorder:
    """공통 timing 계약을 단조 시계로 기록한다."""

    def __init__(self) -> None:
        self._started_ns = monotonic_ns()
        self._records: dict[str, StageTiming] = {}

    @contextmanager
    def stage(self, spec: StageSpec) -> Iterator[None]:
        started_ns = monotonic_ns()
        try:
            yield
        except (KeyboardInterrupt, SystemExit):
            self._record(spec, "aborted", started_ns)
            raise
        except BaseException:
            self._record(spec, "failed", started_ns)
            raise
        else:
            self._record(spec, "success", started_ns)

    def skip(self, spec: StageSpec) -> None:
        self._records[spec.name] = StageTiming(
            name=spec.name,
            category=spec.category,
            status="skipped",
            duration_ms=0.0,
        )

    def _record(self, spec: StageSpec, status: TimingStatus, started_ns: int) -> None:
        self._records[spec.name] = StageTiming(
            name=spec.name,
            category=spec.category,
            status=status,
            duration_ms=elapsed_ms(started_ns),
        )

    def to_dict(self, planned: Sequence[StageSpec]) -> dict[str, object]:
        total_ms = elapsed_ms(self._started_ns)
        stages = []
        for spec in planned:
            record = self._records.get(spec.name)
            if record is None:
                record = StageTiming(
                    name=spec.name,
                    category=spec.category,
                    status="skipped",
                    duration_ms=0.0,
                )
            stages.append(record)
        return TimingReport(total_ms=total_ms, stages=tuple(stages)).to_dict()


def log_timing(
    logger: logging.Logger,
    *,
    operation: str,
    outcome: str,
    timing: dict[str, object],
) -> None:
    log = logger.info if outcome == "success" else logger.warning
    log(
        "homography_timing operation=%s outcome=%s timing=%s",
        operation,
        outcome,
        json.dumps(timing, ensure_ascii=False, separators=(",", ":")),
    )
