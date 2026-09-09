from __future__ import annotations

import math
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any, Literal

import numpy as np

from cv.perception._timing import (
    StageTiming,
    TimedPerceptionError,
    TimingReport,
    empty_timing,
    finish_timing,
    replace_last_status,
    run_timed_step,
)
from cv.perception.road_segmentation import largest_connected_component
from cv.timing import monotonic_ns

COORDINATE_SPACE = "masked_reference_image_px"
Point = tuple[float, float]


class BoundaryExtractionError(TimedPerceptionError):
    """도로 마스크 또는 경계 추출 설정이 유효하지 않을 때 발생한다."""


@dataclass(frozen=True)
class BoundaryExtractionConfig:
    row_step: int = 4
    min_road_width_px: int = 3
    min_boundary_points: int = 2
    smoothing_window: int = 5
    min_confidence: float = 0.55
    keep_largest_component: bool = True

    def __post_init__(self) -> None:
        for name, value in (
            ("row_step", self.row_step),
            ("min_road_width_px", self.min_road_width_px),
            ("min_boundary_points", self.min_boundary_points),
            ("smoothing_window", self.smoothing_window),
        ):
            if isinstance(value, bool) or not isinstance(value, int) or value < 1:
                raise BoundaryExtractionError(f"{name} must be a positive integer.")
        if self.smoothing_window % 2 == 0:
            raise BoundaryExtractionError("smoothing_window must be odd.")
        if not math.isfinite(self.min_confidence) or not 0.0 <= self.min_confidence <= 1.0:
            raise BoundaryExtractionError("min_confidence must be between 0 and 1.")


@dataclass(frozen=True)
class BoundaryExtractionResult:
    left_boundary_px: tuple[Point, ...]
    right_boundary_px: tuple[Point, ...]
    status: Literal["ok", "uncertain", "failed"]
    reason_code: str
    confidence: float
    image_size_px: tuple[int, int]
    metadata: Mapping[str, Any] = field(default_factory=dict)
    timing: TimingReport = field(default_factory=empty_timing)

    def to_dict(self) -> dict[str, Any]:
        width, height = self.image_size_px
        return {
            "status": self.status,
            "reason_code": self.reason_code,
            "confidence": self.confidence,
            "coordinate_space": COORDINATE_SPACE,
            "image_size_px": {"width": width, "height": height},
            "left_boundary_px": [list(point) for point in self.left_boundary_px],
            "right_boundary_px": [list(point) for point in self.right_boundary_px],
            "metadata": dict(self.metadata),
            "timing": self.timing.to_dict(),
        }


def _validated_mask(road_mask: np.ndarray) -> np.ndarray:
    array = np.asarray(road_mask)
    if array.ndim != 2 or array.shape[0] < 1 or array.shape[1] < 1:
        raise BoundaryExtractionError("road_mask must be a non-empty HxW array.")
    if array.dtype != np.bool_:
        if not np.issubdtype(array.dtype, np.number):
            raise BoundaryExtractionError("road_mask must be boolean or binary numeric.")
        if not np.isfinite(array).all() or np.any((array != 0) & (array != 1)):
            raise BoundaryExtractionError("road_mask numeric values must be only 0 or 1.")
    return np.asarray(array, dtype=bool)


def _sample_rows(first_y: int, last_y: int, step: int) -> list[int]:
    rows = list(range(first_y, last_y + 1, step))
    if rows[-1] != last_y:
        rows.append(last_y)
    return rows


def _median_smooth(points: list[Point], window: int) -> tuple[Point, ...]:
    if window == 1 or len(points) < 2:
        return tuple(points)
    radius = window // 2
    smoothed: list[Point] = []
    for index, (_, y) in enumerate(points):
        start = max(0, index - radius)
        end = min(len(points), index + radius + 1)
        x = float(np.median([point[0] for point in points[start:end]]))
        smoothed.append((x, y))
    return tuple(smoothed)


def _continuity_score(left: list[Point], right: list[Point], image_width: int) -> float:
    if len(left) < 2:
        return 0.0
    centers = np.asarray(
        [(left_point[0] + right_point[0]) / 2.0 for left_point, right_point in zip(left, right, strict=True)]
    )
    jumps = np.abs(np.diff(centers))
    normalized_jump = float(np.median(jumps)) / max(float(image_width), 1.0)
    return max(0.0, 1.0 - min(1.0, normalized_jump * 4.0))


def extract_road_boundaries(
    road_mask: np.ndarray,
    config: BoundaryExtractionConfig | None = None,
) -> BoundaryExtractionResult:
    """각 표본 행의 도로 좌우 끝을 픽셀 폴리라인으로 추출한다.

    ``road_mask``는 개인정보 마스킹 이미지가 아니라 도로 분할 결과여야 한다.
    가장 큰 연결 영역을 기본으로 사용해 작은 오검출 섬이 경계가 되는 것을 막는다.
    """

    total_started_ns = monotonic_ns()
    stages: list[StageTiming] = []
    try:
        settings = config or BoundaryExtractionConfig()
        mask = run_timed_step(
            stages,
            name="boundary_input_validation",
            category="processing",
            action=lambda: _validated_mask(road_mask),
        )
        height, width = mask.shape

        def process() -> tuple[
            tuple[Point, ...],
            tuple[Point, ...],
            Literal["ok", "uncertain", "failed"],
            str,
            float,
            dict[str, Any],
        ]:
            working = (
                largest_connected_component(mask)
                if settings.keep_largest_component
                else mask
            )
            nonzero_rows = np.flatnonzero(working.any(axis=1))
            if not nonzero_rows.size:
                return (), (), "failed", "road_mask_empty", 0.0, {
                    "valid_rows": 0,
                    "sampled_rows": 0,
                }

            rows = _sample_rows(
                int(nonzero_rows[0]), int(nonzero_rows[-1]), settings.row_step
            )
            left: list[Point] = []
            right: list[Point] = []
            rejected_rows = 0
            for y in rows:
                columns = np.flatnonzero(working[y])
                if not columns.size:
                    rejected_rows += 1
                    continue
                left_x, right_x = int(columns[0]), int(columns[-1])
                if right_x - left_x + 1 < settings.min_road_width_px:
                    rejected_rows += 1
                    continue
                left.append((float(left_x), float(y)))
                right.append((float(right_x), float(y)))

            coverage = len(left) / len(rows)
            continuity = _continuity_score(left, right, width)
            confidence = coverage * continuity
            if len(left) < settings.min_boundary_points:
                status: Literal["ok", "uncertain", "failed"] = "failed"
                reason_code = "insufficient_boundary_points"
            elif confidence < settings.min_confidence:
                status = "uncertain"
                reason_code = "low_boundary_confidence"
            else:
                status = "ok"
                reason_code = "boundaries_extracted"
            return (
                _median_smooth(left, settings.smoothing_window),
                _median_smooth(right, settings.smoothing_window),
                status,
                reason_code,
                confidence,
                {
                    "row_step": settings.row_step,
                    "sampled_rows": len(rows),
                    "valid_rows": len(left),
                    "rejected_rows": rejected_rows,
                    "coverage": coverage,
                    "continuity": continuity,
                    "keep_largest_component": settings.keep_largest_component,
                },
            )

        left, right, status, reason_code, confidence, metadata = run_timed_step(
            stages,
            name="boundary_processing",
            category="processing",
            action=process,
        )
        if status == "failed":
            replace_last_status(stages, "failed")
    except BoundaryExtractionError as exc:
        exc.attach_timing(finish_timing(total_started_ns, stages))
        raise
    except BaseException as exc:
        exc.timing = finish_timing(total_started_ns, stages)
        raise

    return BoundaryExtractionResult(
        left_boundary_px=left,
        right_boundary_px=right,
        status=status,
        reason_code=reason_code,
        confidence=confidence,
        image_size_px=(width, height),
        metadata=metadata,
        timing=finish_timing(total_started_ns, stages),
    )
