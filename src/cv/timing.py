"""CV 기능이 공통으로 사용하는 실제 실행 시간 직렬화 계약."""

from __future__ import annotations

import math
import time
from dataclasses import dataclass
from typing import Literal

TimingCategory = Literal[
    "file_io",
    "model_initialization",
    "inference",
    "processing",
    "s3_transfer",
    "other",
]
TimingStatus = Literal["success", "failed", "aborted", "skipped"]


def monotonic_ns() -> int:
    """시스템 시각 변경의 영향을 받지 않는 현재 단조 시각을 반환한다."""

    return time.perf_counter_ns()


def elapsed_ms(started_ns: int, ended_ns: int | None = None) -> float:
    """두 단조 시각 사이의 실제 경과 시간을 밀리초로 반환한다."""

    end = monotonic_ns() if ended_ns is None else ended_ns
    if end < started_ns:
        raise ValueError("단조 시계 종료값은 시작값보다 빠를 수 없습니다.")
    return (end - started_ns) / 1_000_000.0


def _milliseconds(value: float) -> float:
    number = float(value)
    if not math.isfinite(number) or number < 0:
        raise ValueError("실행 시간은 0 이상의 유한한 밀리초 값이어야 합니다.")
    return round(number, 3)


def _seconds_from_ms(value: float) -> float:
    return round(_milliseconds(value) / 1000.0, 3)


@dataclass(frozen=True)
class StageTiming:
    """기능 내부의 한 실행 단계 시간."""

    name: str
    category: TimingCategory
    status: TimingStatus
    duration_ms: float

    @property
    def duration_s(self) -> float:
        """사용자 표시와 외부 직렬화에 사용하는 초 단위 경과 시간."""

        return _seconds_from_ms(self.duration_ms)

    def to_dict(self) -> dict[str, str | float]:
        return {
            "name": self.name,
            "category": self.category,
            "status": self.status,
            "duration_s": self.duration_s,
        }


@dataclass(frozen=True)
class TimingReport:
    """모든 CV 산출물의 ``timing`` 필드에 쓰는 공통 형식."""

    total_ms: float
    stages: tuple[StageTiming, ...] = ()
    unit: Literal["s"] = "s"
    clock: Literal["monotonic"] = "monotonic"

    @property
    def total_s(self) -> float:
        """사용자 표시와 외부 직렬화에 사용하는 초 단위 전체 시간."""

        return _seconds_from_ms(self.total_ms)

    def to_dict(self) -> dict[str, object]:
        return {
            "unit": self.unit,
            "clock": self.clock,
            "total_s": self.total_s,
            "stages": [stage.to_dict() for stage in self.stages],
        }
