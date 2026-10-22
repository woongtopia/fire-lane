"""Estimate a small current-to-reference transform from verified static background.

Masks mark fixed structures (walls, buildings, signs), not a fresh road class mask.
A failed quality gate returns no usable transform; callers must treat it as uncertain.
All thresholds are provisional experiment settings in 480-pixel work coordinates.
"""
from __future__ import annotations

from dataclasses import dataclass
from numbers import Real
from typing import Any

import cv2
import numpy as np


@dataclass(frozen=True)
class RegistrationConfig:
    max_corners: int = 500
    quality_level: float = 0.01
    min_distance_px: float = 7.0
    mask_erode_px: int = 2
    lk_window_px: int = 21
    lk_pyramid_levels: int = 3
    max_forward_back_error_px: float = 1.25
    # Area is only a minimum sample guard; support/geometry/residual gates establish quality.
    # Small, separated wall patches can be valid (6% discarded strong tracks at 5.988%).
    min_background_fraction: float = 0.01
    min_tracked_points: int = 35
    min_inliers: int = 25
    min_inlier_fraction: float = 0.60
    min_span_x_fraction: float = 0.25
    min_span_y_fraction: float = 0.25
    min_occupied_grid_cells: int = 3
    min_hull_area_fraction: float = 0.03
    ransac_threshold_px: float = 2.0
    max_median_residual_px: float = 0.80
    max_p90_residual_px: float = 1.80
    max_center_displacement_px: float = 12.0
    max_corner_displacement_px: float = 18.0
    max_rotation_deg: float = 2.0
    min_scale: float = 0.97
    max_scale: float = 1.03
    min_image_overlap: float = 0.92
    min_static_overlap: float = 0.75
    min_background_ncc: float = 0.65


def _valid_config(config: RegistrationConfig) -> bool:
    integer_bounds = {
        "max_corners": (3, 10000),
        "mask_erode_px": (0, 15),
        "lk_window_px": (3, 63),
        "lk_pyramid_levels": (0, 5),
        "min_tracked_points": (3, 10000),
        "min_inliers": (3, 10000),
        "min_occupied_grid_cells": (1, 9),
    }
    for name, (low, high) in integer_bounds.items():
        value = getattr(config, name)
        if type(value) is not int or not low <= value <= high:
            return False
    if config.lk_window_px % 2 == 0:
        return False
    if (config.min_tracked_points > config.max_corners
            or config.min_inliers > config.max_corners):
        return False
    numeric_names = (
        "quality_level", "min_distance_px", "max_forward_back_error_px",
        "min_background_fraction", "min_inlier_fraction",
        "min_span_x_fraction", "min_span_y_fraction",
        "min_hull_area_fraction", "ransac_threshold_px",
        "max_median_residual_px", "max_p90_residual_px",
        "max_center_displacement_px", "max_corner_displacement_px",
        "max_rotation_deg", "min_scale", "max_scale",
        "min_image_overlap", "min_static_overlap", "min_background_ncc",
    )
    for name in numeric_names:
        value = getattr(config, name)
        if isinstance(value, bool) or not isinstance(value, Real) or not np.isfinite(value):
            return False
    return (
        0 < config.quality_level <= 1
        and config.min_distance_px > 0
        and config.max_forward_back_error_px > 0
        and 0 < config.min_background_fraction <= 1
        and 0 < config.min_inlier_fraction <= 1
        and 0 <= config.min_span_x_fraction <= 1
        and 0 <= config.min_span_y_fraction <= 1
        and 0 <= config.min_hull_area_fraction <= 1
        and config.ransac_threshold_px > 0
        and config.max_median_residual_px > 0
        and config.max_p90_residual_px > 0
        and config.max_center_displacement_px >= 0
        and config.max_corner_displacement_px >= 0
        and config.max_rotation_deg >= 0
        and 0 < config.min_scale <= config.max_scale
        and 0 <= config.min_image_overlap <= 1
        and 0 <= config.min_static_overlap <= 1
        and -1 <= config.min_background_ncc <= 1
    )


def _out(success: bool, code: str, metrics: dict[str, Any],
         matrix: np.ndarray | None = None,
         aligned_gray: np.ndarray | None = None,
         valid_mask: np.ndarray | None = None) -> dict[str, Any]:
    return {
        "success": success,
        "code": code,
        "metrics": metrics,
        "matrix": matrix,
        "aligned_gray": aligned_gray,
        "valid_mask": valid_mask,
    }


def _gray(value: Any) -> np.ndarray | None:
    try:
        array = np.asarray(value)
        if array.ndim != 2 or array.dtype.kind not in "uif" or not np.isfinite(array).all():
            return None
        if array.min() < 0 or array.max() > 255:
            return None
        return np.ascontiguousarray(array, dtype=np.float32)
    except (TypeError, ValueError):
        return None


def _mask(value: Any, shape: tuple[int, int]) -> np.ndarray | None:
    try:
        array = np.asarray(value)
        if array.shape != shape or array.dtype.kind not in "buif":
            return None
        if not np.isfinite(array).all():
            return None
        return np.ascontiguousarray(array > 0, dtype=np.uint8)
    except (TypeError, ValueError):
        return None


def _point_mask(mask: np.ndarray, points: np.ndarray) -> np.ndarray:
    height, width = mask.shape
    x = np.rint(points[:, 0]).astype(np.intp)
    y = np.rint(points[:, 1]).astype(np.intp)
    inside = (x >= 0) & (x < width) & (y >= 0) & (y < height)
    valid = np.zeros(len(points), dtype=bool)
    valid[inside] = mask[y[inside], x[inside]] > 0
    return valid


def _coverage(points: np.ndarray, width: int, height: int) -> tuple[float, float, int, float]:
    span_x = float(np.ptp(points[:, 0]) / width)
    span_y = float(np.ptp(points[:, 1]) / height)
    columns = np.clip((points[:, 0] * 3 / width).astype(int), 0, 2)
    rows = np.clip((points[:, 1] * 3 / height).astype(int), 0, 2)
    cells = len(set(zip(rows.tolist(), columns.tolist(), strict=True)))
    hull_area = float(cv2.contourArea(cv2.convexHull(points.astype(np.float32))))
    hull_fraction = hull_area / (width * height)
    return span_x, span_y, cells, hull_fraction


def register_background(reference_gray: Any, current_gray: Any,
                        reference_mask: Any, current_mask: Any = None,
                        config: RegistrationConfig | dict[str, Any] | None = None
                        ) -> dict[str, Any]:
    """Return a quality-gated 2x3 matrix mapping CURRENT pixels to REFERENCE.

    Input images are the existing blurred grayscale work frames (nominal width 480).
    Static masks must exclude vehicles, people, road objects, and unstable shadows.
    aligned_gray and valid_mask use reference coordinates and are only set on success.
    """
    metrics: dict[str, Any] = {"matrix_direction": "current_to_reference"}
    if config is None:
        config = RegistrationConfig()
    elif isinstance(config, dict):
        try:
            config = RegistrationConfig(**config)
        except (TypeError, ValueError):
            return _out(False, "invalid_config", metrics)
    if not isinstance(config, RegistrationConfig) or not _valid_config(config):
        return _out(False, "invalid_config", metrics)

    ref = _gray(reference_gray)
    cur = _gray(current_gray)
    if ref is None or cur is None or ref.shape != cur.shape or min(ref.shape) < 96:
        return _out(False, "invalid_input", metrics)
    height, width = ref.shape
    static_ref = _mask(reference_mask, ref.shape)
    static_cur = _mask(current_mask, cur.shape) if current_mask is not None else None
    if static_ref is None or (current_mask is not None and static_cur is None):
        return _out(False, "invalid_mask", metrics)

    cv2.setNumThreads(1)
    cv2.setRNGSeed(0)
    kernel_width = 2 * config.mask_erode_px + 1
    if kernel_width < 1 or kernel_width > 31:
        return _out(False, "invalid_config", metrics)
    kernel = np.ones((kernel_width, kernel_width), dtype=np.uint8)
    static_ref = cv2.erode(static_ref, kernel)
    if static_cur is not None:
        static_cur = cv2.erode(static_cur, kernel)
    metrics["static_reference_fraction"] = float(static_ref.mean())
    if static_ref.mean() < config.min_background_fraction:
        return _out(False, "insufficient_background", metrics)

    ref_u8 = np.rint(ref).astype(np.uint8)
    cur_u8 = np.rint(cur).astype(np.uint8)
    points = cv2.goodFeaturesToTrack(
        ref_u8, maxCorners=config.max_corners, qualityLevel=config.quality_level,
        minDistance=config.min_distance_px, mask=static_ref, blockSize=7,
    )
    metrics["corners"] = 0 if points is None else int(len(points))
    if points is None or len(points) < config.min_tracked_points:
        return _out(False, "insufficient_features", metrics)
    points = points.astype(np.float32)
    flow_args = {
        "winSize": (config.lk_window_px, config.lk_window_px),
        "maxLevel": config.lk_pyramid_levels,
        "criteria": (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 30, 0.01),
    }
    forward, good_forward, _ = cv2.calcOpticalFlowPyrLK(ref_u8, cur_u8, points, None, **flow_args)
    if forward is None or good_forward is None:
        return _out(False, "tracking_failed", metrics)
    backward, good_backward, _ = cv2.calcOpticalFlowPyrLK(
        cur_u8, ref_u8, forward, None, **flow_args
    )
    if backward is None or good_backward is None:
        return _out(False, "tracking_failed", metrics)

    ref_points = points.reshape(-1, 2)
    cur_points = forward.reshape(-1, 2)
    back_points = backward.reshape(-1, 2)
    fb_error = np.linalg.norm(back_points - ref_points, axis=1)
    tracked = (good_forward.reshape(-1) > 0) & (good_backward.reshape(-1) > 0)
    tracked &= np.isfinite(cur_points).all(axis=1) & np.isfinite(back_points).all(axis=1)
    tracked &= fb_error <= config.max_forward_back_error_px
    if static_cur is not None:
        tracked &= _point_mask(static_cur, cur_points)
    ref_points, cur_points = ref_points[tracked], cur_points[tracked]
    metrics["forward_backward_tracks"] = int(len(ref_points))
    if len(ref_points) < config.min_tracked_points:
        return _out(False, "tracking_failed", metrics)

    matrix, inlier_flag = cv2.estimateAffinePartial2D(
        cur_points, ref_points, method=cv2.RANSAC,
        ransacReprojThreshold=config.ransac_threshold_px,
        maxIters=2000, confidence=0.99, refineIters=10,
    )
    if matrix is None or inlier_flag is None or not np.isfinite(matrix).all():
        return _out(False, "model_failed", metrics)
    inliers = inlier_flag.reshape(-1).astype(bool)
    count = int(inliers.sum())
    fraction = count / len(ref_points)
    metrics.update(inliers=count, inlier_fraction=round(fraction, 4))
    if count < config.min_inliers or fraction < config.min_inlier_fraction:
        return _out(False, "low_inlier_support", metrics)

    span_x, span_y, cells, hull_fraction = _coverage(ref_points[inliers], width, height)
    metrics.update(span_x_fraction=round(span_x, 4), span_y_fraction=round(span_y, 4),
                   occupied_grid_cells=cells, hull_area_fraction=round(hull_fraction, 4))
    if (span_x < config.min_span_x_fraction or span_y < config.min_span_y_fraction
            or cells < config.min_occupied_grid_cells
            or hull_fraction < config.min_hull_area_fraction):
        return _out(False, "poor_coverage", metrics)

    predicted = cur_points[inliers] @ matrix[:, :2].T + matrix[:, 2]
    residuals = np.linalg.norm(predicted - ref_points[inliers], axis=1)
    median_residual = float(np.median(residuals))
    p90_residual = float(np.percentile(residuals, 90))
    metrics.update(median_residual_px=round(median_residual, 3),
                   p90_residual_px=round(p90_residual, 3))
    if (median_residual > config.max_median_residual_px
            or p90_residual > config.max_p90_residual_px):
        return _out(False, "large_residual", metrics)

    scale = float(np.hypot(matrix[0, 0], matrix[1, 0]))
    rotation = float(np.degrees(np.arctan2(matrix[1, 0], matrix[0, 0])))
    center = np.array([[width / 2, height / 2]], dtype=np.float64)
    corners = np.array([[0, 0], [width - 1, 0], [0, height - 1],
                        [width - 1, height - 1]], dtype=np.float64)
    def max_displacement(values: np.ndarray) -> float:
        moved = values @ matrix[:, :2].T + matrix[:, 2]
        return float(np.max(np.linalg.norm(moved - values, axis=1)))
    center_shift = max_displacement(center)
    corner_shift = max_displacement(corners)
    metrics.update(scale=round(scale, 5), rotation_deg=round(rotation, 4),
                   center_displacement_px=round(center_shift, 3),
                   max_corner_displacement_px=round(corner_shift, 3))
    if (not config.min_scale <= scale <= config.max_scale
            or abs(rotation) > config.max_rotation_deg
            or center_shift > config.max_center_displacement_px
            or corner_shift > config.max_corner_displacement_px):
        return _out(False, "transform_out_of_range", metrics)

    matrix = matrix.astype(np.float64)
    aligned = cv2.warpAffine(cur, matrix, (width, height), flags=cv2.INTER_LINEAR,
                             borderMode=cv2.BORDER_CONSTANT, borderValue=0)
    valid_fraction = cv2.warpAffine(
        np.ones(ref.shape, dtype=np.float32), matrix, (width, height),
        flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0,
    )
    valid = cv2.erode((valid_fraction >= 0.999).astype(np.uint8),
                      np.ones((3, 3), dtype=np.uint8),
                      borderType=cv2.BORDER_CONSTANT, borderValue=0).astype(bool)
    overlap = float(valid.mean())
    metrics["image_overlap_fraction"] = round(overlap, 4)
    if overlap < config.min_image_overlap:
        return _out(False, "low_overlap", metrics)

    static_valid = (static_ref > 0) & valid
    if static_cur is not None:
        aligned_static_cur = cv2.warpAffine(
            static_cur, matrix, (width, height), flags=cv2.INTER_NEAREST,
            borderMode=cv2.BORDER_CONSTANT, borderValue=0,
        )
        static_valid &= aligned_static_cur > 0
    static_overlap = float(static_valid.sum() / max(int(static_ref.sum()), 1))
    metrics["static_overlap_fraction"] = round(static_overlap, 4)
    if static_overlap < config.min_static_overlap:
        return _out(False, "low_static_overlap", metrics)

    ref_values = ref[static_valid].astype(np.float64)
    aligned_values = aligned[static_valid].astype(np.float64)
    ref_values -= ref_values.mean()
    aligned_values -= aligned_values.mean()
    denominator = float(np.linalg.norm(ref_values) * np.linalg.norm(aligned_values))
    ncc = (float(ref_values @ aligned_values / denominator) if denominator else 0.0)
    metrics["background_ncc"] = round(ncc, 4)
    if ncc < config.min_background_ncc:
        return _out(False, "background_mismatch", metrics)

    return _out(True, "registered", metrics, matrix, aligned, valid)

