"""Numerically stable planar homography utilities.

Image coordinates are pixels (u, v). World coordinates are metres (X, Y) on
the road plane. No pixel-to-metre heuristic is used anywhere in this module.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable

import numpy as np


class HomographyError(ValueError):
    """Raised when a valid planar homography cannot be estimated."""


@dataclass(frozen=True)
class HomographyResult:
    matrix: np.ndarray
    rmse_m: float
    max_error_m: float
    condition_number: float
    image_hull_area_px2: float
    world_hull_area_m2: float
    point_count: int


@dataclass(frozen=True)
class CrossSectionResult:
    width_m: float
    y_m: float
    world_points: np.ndarray
    image_points: np.ndarray


def _as_points(points: Iterable[Iterable[float]], name: str) -> np.ndarray:
    values = np.asarray(list(points), dtype=float)
    if values.ndim != 2 or values.shape[1] != 2:
        raise HomographyError(f"{name} must have shape (N, 2)")
    if not np.all(np.isfinite(values)):
        raise HomographyError(f"{name} contains a non-finite value")
    return values


def _convex_hull_area(points: np.ndarray) -> float:
    unique = sorted(set(map(tuple, points.tolist())))
    if len(unique) < 3:
        return 0.0

    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

    lower = []
    for p in unique:
        while len(lower) >= 2 and cross(lower[-2], lower[-1], p) <= 0:
            lower.pop()
        lower.append(p)
    upper = []
    for p in reversed(unique):
        while len(upper) >= 2 and cross(upper[-2], upper[-1], p) <= 0:
            upper.pop()
        upper.append(p)
    hull = lower[:-1] + upper[:-1]
    return abs(sum(hull[i][0] * hull[(i + 1) % len(hull)][1]
                   - hull[(i + 1) % len(hull)][0] * hull[i][1]
                   for i in range(len(hull))) / 2.0)


def _normalization(points: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    center = points.mean(axis=0)
    shifted = points - center
    mean_distance = np.linalg.norm(shifted, axis=1).mean()
    if mean_distance < 1e-12:
        raise HomographyError("correspondence points have no spatial spread")
    scale = np.sqrt(2.0) / mean_distance
    transform = np.array([
        [scale, 0.0, -scale * center[0]],
        [0.0, scale, -scale * center[1]],
        [0.0, 0.0, 1.0],
    ])
    homogeneous = np.column_stack([points, np.ones(len(points))])
    normalized = (transform @ homogeneous.T).T[:, :2]
    return normalized, transform


def transform_points(matrix: np.ndarray, points: Iterable[Iterable[float]]) -> np.ndarray:
    pts = _as_points(points, "points")
    matrix = np.asarray(matrix, dtype=float)
    if matrix.shape != (3, 3):
        raise HomographyError("homography matrix must have shape (3, 3)")
    homogeneous = np.column_stack([pts, np.ones(len(pts))])
    projected = (matrix @ homogeneous.T).T
    denominator = projected[:, 2]
    if np.any(np.abs(denominator) < 1e-12):
        raise HomographyError("a point maps to infinity")
    return projected[:, :2] / denominator[:, None]


def estimate_homography(
    image_points: Iterable[Iterable[float]],
    world_points: Iterable[Iterable[float]],
) -> HomographyResult:
    """Estimate an image-to-road-plane homography using normalized DLT."""
    image = _as_points(image_points, "image_points")
    world = _as_points(world_points, "world_points")
    if len(image) != len(world):
        raise HomographyError("image and world point counts differ")
    if len(image) < 4:
        raise HomographyError("at least four correspondences are required")

    image_area = _convex_hull_area(image)
    world_area = _convex_hull_area(world)
    if image_area < 1e-6 or world_area < 1e-10:
        raise HomographyError("correspondences are collinear or nearly collinear")

    src, t_src = _normalization(image)
    dst, t_dst = _normalization(world)
    rows = []
    for (u, v), (x, y) in zip(src, dst):
        rows.append([-u, -v, -1.0, 0.0, 0.0, 0.0, x * u, x * v, x])
        rows.append([0.0, 0.0, 0.0, -u, -v, -1.0, y * u, y * v, y])
    design = np.asarray(rows)
    _, singular_values, vt = np.linalg.svd(design)
    h_normalized = vt[-1].reshape(3, 3)
    matrix = np.linalg.inv(t_dst) @ h_normalized @ t_src
    if abs(matrix[2, 2]) > 1e-12:
        matrix /= matrix[2, 2]
    else:
        matrix /= np.linalg.norm(matrix)

    predicted = transform_points(matrix, image)
    errors = np.linalg.norm(predicted - world, axis=1)
    smallest = singular_values[-1]
    condition = float(np.inf if smallest < 1e-15 else singular_values[0] / smallest)
    return HomographyResult(
        matrix=matrix,
        rmse_m=float(np.sqrt(np.mean(errors ** 2))),
        max_error_m=float(errors.max()),
        condition_number=condition,
        image_hull_area_px2=float(image_area),
        world_hull_area_m2=float(world_area),
        point_count=len(image),
    )


def measure_distance(matrix: np.ndarray, first: Iterable[float], second: Iterable[float]) -> tuple[float, np.ndarray]:
    """Return road-plane distance in metres and the two transformed points."""
    world = transform_points(matrix, [first, second])
    return float(np.linalg.norm(world[1] - world[0])), world


def _polyline_x_at_y(points: np.ndarray, target_y: float) -> float:
    """Interpolate X where an ordered world-plane polyline crosses target Y."""
    if len(points) < 2:
        raise HomographyError("each road boundary needs at least two points")
    candidates: list[float] = []
    for first, second in zip(points[:-1], points[1:]):
        y1, y2 = first[1], second[1]
        if abs(y2 - y1) < 1e-10:
            if abs(target_y - y1) < 1e-8:
                candidates.append(float((first[0] + second[0]) / 2.0))
            continue
        if min(y1, y2) - 1e-10 <= target_y <= max(y1, y2) + 1e-10:
            ratio = (target_y - y1) / (y2 - y1)
            candidates.append(float(first[0] + ratio * (second[0] - first[0])))
    if not candidates:
        raise HomographyError("clicked section is outside the registered road boundaries")
    if max(candidates) - min(candidates) > 0.25:
        raise HomographyError("a boundary crosses this section more than once; register it in road order")
    return float(np.mean(candidates))


def measure_cross_section(
    matrix: np.ndarray,
    left_boundary_image: Iterable[Iterable[float]],
    right_boundary_image: Iterable[Iterable[float]],
    clicked_image_point: Iterable[float],
) -> CrossSectionResult:
    """Measure road width at the world Y coordinate selected by one image click.

    The road coordinate convention is X=cross-road and Y=along-road. Boundaries
    are piecewise-linear traces on the road plane.
    """
    left_image = _as_points(left_boundary_image, "left_boundary_image")
    right_image = _as_points(right_boundary_image, "right_boundary_image")
    clicked = _as_points([clicked_image_point], "clicked_image_point")
    left_world = transform_points(matrix, left_image)
    right_world = transform_points(matrix, right_image)
    clicked_world = transform_points(matrix, clicked)[0]
    target_y = float(clicked_world[1])
    left_x = _polyline_x_at_y(left_world, target_y)
    right_x = _polyline_x_at_y(right_world, target_y)
    if abs(right_x - left_x) < 1e-8:
        raise HomographyError("the two boundaries meet at the selected section")
    world_points = np.array([[left_x, target_y], [right_x, target_y]], dtype=float)
    try:
        inverse = np.linalg.inv(np.asarray(matrix, dtype=float))
    except np.linalg.LinAlgError as exc:
        raise HomographyError("homography matrix is singular") from exc
    image_points = transform_points(inverse, world_points)
    return CrossSectionResult(
        width_m=abs(right_x - left_x),
        y_m=target_y,
        world_points=world_points,
        image_points=image_points,
    )
