from __future__ import annotations

from dataclasses import dataclass, field
from typing import Iterable

import cv2
import numpy as np


@dataclass(frozen=True)
class Detection:
    label: str
    score: float
    box: tuple[float, float, float, float]


@dataclass(frozen=True)
class ProjectedObstacle:
    label: str
    score: float
    x1: float
    x2: float
    y: float


@dataclass
class PassageMeasurement:
    road_width_px: float | None = None
    passage_width_px: float | None = None
    road_width_m: float | None = None
    passage_width_m: float | None = None
    left_obstacle: str | None = None
    right_obstacle: str | None = None
    reference_vehicle_width_m: float = 2.5
    can_pass: bool | None = None
    metric_available: bool = False
    meters_per_pixel: float | None = None
    metric_scale_source: str = "none"
    line_y_px: int | None = None
    road_line_x1_px: float | None = None
    road_line_x2_px: float | None = None
    passage_line_x1_px: float | None = None
    passage_line_x2_px: float | None = None
    warnings: list[str] = field(default_factory=list)


def transform_footprints(
    detections: Iterable[Detection], homography: np.ndarray | None
) -> list[ProjectedObstacle]:
    projected: list[ProjectedObstacle] = []
    for detection in detections:
        x1, _y1, x2, y2 = detection.box
        points = np.array([[[x1, y2], [x2, y2]]], dtype=np.float32)
        if homography is not None:
            points = cv2.perspectiveTransform(points, homography)
        left, right = sorted(float(v) for v in points[0, :, 0])
        y = float(np.mean(points[0, :, 1]))
        projected.append(
            ProjectedObstacle(detection.label, detection.score, left, right, y)
        )
    return projected


def _largest_run(row: np.ndarray) -> tuple[int, int] | None:
    padded = np.pad(row.astype(np.int8), (1, 1))
    changes = np.diff(padded)
    starts = np.flatnonzero(changes == 1)
    ends = np.flatnonzero(changes == -1)
    if not len(starts):
        return None
    index = int(np.argmax(ends - starts))
    return int(starts[index]), int(ends[index] - 1)


def road_bounds_at(mask: np.ndarray, y: float, search_radius: int = 8) -> tuple[int, int] | None:
    height = mask.shape[0]
    center_y = int(np.clip(round(y), 0, height - 1))
    for offset in range(search_radius + 1):
        candidates = [center_y] if offset == 0 else [center_y - offset, center_y + offset]
        for candidate in candidates:
            if 0 <= candidate < height:
                run = _largest_run(mask[candidate])
                if run is not None:
                    return run
    return None


def measure_passage(
    road_mask: np.ndarray,
    obstacles: Iterable[ProjectedObstacle],
    meters_per_pixel: float | None = None,
    reference_vehicle_width_m: float = 2.5,
    assumed_road_width_m: float | None = None,
    metric_scale_source: str = "none",
) -> PassageMeasurement:
    """Measure a conservative longitudinal corridor bounded by road and obstacles."""
    mask = road_mask.astype(bool)
    height, width = mask.shape
    samples: list[tuple[int, float, float]] = []
    for y in np.linspace(height * 0.25, height * 0.95, 80):
        bounds = road_bounds_at(mask, y, search_radius=0)
        if bounds and bounds[1] - bounds[0] >= max(8, width * 0.02):
            samples.append((int(round(y)), float(bounds[0]), float(bounds[1])))

    result = PassageMeasurement(reference_vehicle_width_m=reference_vehicle_width_m)
    if len(samples) < 8:
        result.warnings.append("신뢰할 수 있는 도로 경계를 충분히 찾지 못했습니다.")
        return result

    widths = np.array([right - left for _y, left, right in samples], dtype=float)
    road_width_px = float(np.median(widths))
    representative = samples[int(np.argmin(np.abs(widths - road_width_px)))]
    line_y, left_boundary, right_boundary = representative
    road_width_px = right_boundary - left_boundary
    left_edge = left_boundary
    right_edge = right_boundary
    left_candidates: list[ProjectedObstacle] = []
    right_candidates: list[ProjectedObstacle] = []

    for obstacle in obstacles:
        bounds = road_bounds_at(mask, obstacle.y)
        if bounds is None:
            continue
        road_left, road_right = bounds
        overlap_left = max(obstacle.x1, road_left)
        overlap_right = min(obstacle.x2, road_right)
        if overlap_right <= overlap_left:
            continue
        obstacle_center = (overlap_left + overlap_right) / 2.0
        local_road_center = (road_left + road_right) / 2.0
        if obstacle_center <= local_road_center:
            left_candidates.append(obstacle)
            left_edge = max(left_edge, overlap_right)
        else:
            right_candidates.append(obstacle)
            right_edge = min(right_edge, overlap_left)

    passage_width_px = max(0.0, right_edge - left_edge)
    result.road_width_px = road_width_px
    result.passage_width_px = passage_width_px
    result.line_y_px = line_y
    result.road_line_x1_px = left_boundary
    result.road_line_x2_px = right_boundary
    result.passage_line_x1_px = left_edge
    result.passage_line_x2_px = right_edge
    if left_candidates:
        result.left_obstacle = max(left_candidates, key=lambda item: item.x2).label
    if right_candidates:
        result.right_obstacle = min(right_candidates, key=lambda item: item.x1).label

    if meters_per_pixel is None and assumed_road_width_m is not None:
        meters_per_pixel = assumed_road_width_m / road_width_px
        metric_scale_source = "provisional"

    if meters_per_pixel is not None:
        result.metric_available = True
        result.meters_per_pixel = meters_per_pixel
        result.metric_scale_source = metric_scale_source
        result.road_width_m = road_width_px * meters_per_pixel
        result.passage_width_m = passage_width_px * meters_per_pixel
        result.can_pass = result.passage_width_m >= reference_vehicle_width_m
    else:
        result.warnings.append(
            "실제 축척(m/px)이 없어 m 단위 값은 계산하지 않았습니다."
        )
    return result


def tint_mask(image_rgb: np.ndarray, mask: np.ndarray) -> np.ndarray:
    overlay = image_rgb.copy()
    color = np.zeros_like(overlay)
    color[:, :, 1] = 210
    selected = mask.astype(bool)
    overlay[selected] = cv2.addWeighted(overlay, 0.55, color, 0.45, 0)[selected]
    return overlay
