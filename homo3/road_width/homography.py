from __future__ import annotations

from dataclasses import dataclass

import cv2
import numpy as np

from .geometry import road_bounds_at


@dataclass(frozen=True)
class AutoHomography:
    matrix: np.ndarray
    output_size: tuple[int, int]
    source_quad: np.ndarray
    normalized_road_width_px: int


def build_manual_homography(
    source_quad: np.ndarray,
    normalized_road_width_px: int = 600,
    output_height_px: int = 800,
    side_margin_px: int = 50,
) -> AutoHomography:
    """Build a BEV transform from FL, FR, NR, NL road-plane points."""
    source = np.asarray(source_quad, dtype=np.float32)
    if source.shape != (4, 2) or not np.isfinite(source).all():
        raise ValueError("수동 호모그래피 기준점은 유효한 네 개의 (x, y) 좌표여야 합니다.")
    far_left, far_right, near_right, near_left = source
    if far_left[0] >= far_right[0] or near_left[0] >= near_right[0]:
        raise ValueError("왼쪽 기준점은 오른쪽 기준점보다 왼쪽에 있어야 합니다.")
    if (far_left[1] + far_right[1]) / 2 >= (near_left[1] + near_right[1]) / 2:
        raise ValueError("먼 쪽 두 점은 가까운 쪽 두 점보다 위에 있어야 합니다.")
    contour = source.reshape((-1, 1, 2))
    if not cv2.isContourConvex(contour) or abs(cv2.contourArea(contour)) < 100:
        raise ValueError("기준점 네 개가 유효한 볼록 사각형을 만들지 않습니다.")

    output_width = normalized_road_width_px + side_margin_px * 2
    destination = np.asarray(
        [
            [side_margin_px, 0],
            [side_margin_px + normalized_road_width_px - 1, 0],
            [side_margin_px + normalized_road_width_px - 1, output_height_px - 1],
            [side_margin_px, output_height_px - 1],
        ],
        dtype=np.float32,
    )
    matrix = cv2.getPerspectiveTransform(source, destination)
    if not np.isfinite(matrix).all() or abs(np.linalg.det(matrix)) < 1e-10:
        raise ValueError("기준점으로 계산한 호모그래피 행렬이 불안정합니다.")
    return AutoHomography(
        matrix=matrix,
        output_size=(output_width, output_height_px),
        source_quad=source,
        normalized_road_width_px=normalized_road_width_px,
    )


def estimate_road_homography(
    road_mask: np.ndarray,
    normalized_road_width_px: int = 600,
    output_height_px: int = 800,
    side_margin_px: int = 50,
) -> AutoHomography:
    """Estimate a road-plane homography from the segmented road boundaries.

    This rectifies perspective but does not recover an absolute metric scale.
    """
    mask = road_mask.astype(bool)
    height, width = mask.shape
    samples: list[tuple[int, int, int]] = []
    for y in range(max(0, int(height * 0.15)), height):
        bounds = road_bounds_at(mask, y, search_radius=0)
        if bounds is None:
            continue
        left, right = bounds
        if right - left >= max(16, int(width * 0.025)):
            samples.append((y, left, right))

    if len(samples) < max(30, int(height * 0.12)):
        raise ValueError("자동 호모그래피에 필요한 도로 경계를 충분히 찾지 못했습니다.")

    far_index = int(round((len(samples) - 1) * 0.18))
    near_index = int(round((len(samples) - 1) * 0.92))
    far_y, far_left, far_right = samples[far_index]
    near_y, near_left, near_right = samples[near_index]

    if near_y - far_y < height * 0.25:
        raise ValueError("호모그래피를 만들 수 있을 만큼 긴 도로 구간이 보이지 않습니다.")
    if min(far_right - far_left, near_right - near_left) < 16:
        raise ValueError("도로 경계 사이가 너무 좁아 호모그래피가 불안정합니다.")

    source = np.asarray(
        [
            [far_left, far_y],
            [far_right, far_y],
            [near_right, near_y],
            [near_left, near_y],
        ],
        dtype=np.float32,
    )
    return build_manual_homography(
        source,
        normalized_road_width_px=normalized_road_width_px,
        output_height_px=output_height_px,
        side_margin_px=side_margin_px,
    )
