"""공용 ``cv.timing`` 계약을 perception 함수 안에서 쓰기 위한 소형 도우미."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from typing import TypeVar

from cv.timing import (
    StageTiming,
    TimingCategory,
    TimingReport,
    TimingStatus,
    elapsed_ms,
    monotonic_ns,
)

T = TypeVar("T")


def empty_timing() -> TimingReport:
    return TimingReport(total_ms=0.0)


def finish_timing(started_ns: int, stages: Sequence[StageTiming]) -> TimingReport:
    return TimingReport(total_ms=elapsed_ms(started_ns), stages=tuple(stages))


def run_timed_step(
    stages: list[StageTiming],
    *,
    name: str,
    category: TimingCategory,
    action: Callable[[], T],
) -> T:
    started_ns = monotonic_ns()
    try:
        value = action()
    except BaseException as exc:
        status: TimingStatus = (
            "aborted" if isinstance(exc, (KeyboardInterrupt, SystemExit, GeneratorExit)) else "failed"
        )
        stages.append(StageTiming(name, category, status, elapsed_ms(started_ns)))
        raise
    stages.append(StageTiming(name, category, "success", elapsed_ms(started_ns)))
    return value


def replace_last_status(stages: list[StageTiming], status: TimingStatus) -> None:
    if not stages:
        return
    current = stages[-1]
    stages[-1] = StageTiming(
        name=current.name,
        category=current.category,
        status=status,
        duration_ms=current.duration_ms,
    )


class TimedPerceptionError(ValueError):
    """실패 시점까지의 공용 TimingReport를 보존하는 오류 기반 클래스."""

    timing: TimingReport | None

    def __init__(self, message: str, *, timing: TimingReport | None = None) -> None:
        super().__init__(message)
        self.timing = timing

    def attach_timing(self, timing: TimingReport) -> TimedPerceptionError:
        self.timing = timing
        return self
