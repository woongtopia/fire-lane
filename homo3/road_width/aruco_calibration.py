from __future__ import annotations

from dataclasses import dataclass

import cv2
import numpy as np


ARUCO_DICTIONARIES = {
    "4x4_50": cv2.aruco.DICT_4X4_50,
    "5x5_50": cv2.aruco.DICT_5X5_50,
    "6x6_50": cv2.aruco.DICT_6X6_50,
}


@dataclass(frozen=True)
class ArucoScaleCalibration:
    meters_per_pixel: float
    sample_values: tuple[float, ...]
    detected_markers: int
    relative_spread: float


def _detect_marker_corners(
    image_rgb: np.ndarray, dictionary_name: str
) -> list[np.ndarray]:
    if dictionary_name not in ARUCO_DICTIONARIES:
        raise ValueError(f"지원하지 않는 ArUco 사전입니다: {dictionary_name}")
    gray = cv2.cvtColor(image_rgb, cv2.COLOR_RGB2GRAY)
    dictionary = cv2.aruco.getPredefinedDictionary(
        ARUCO_DICTIONARIES[dictionary_name]
    )
    parameters = cv2.aruco.DetectorParameters()
    if hasattr(cv2.aruco, "ArucoDetector"):
        detector = cv2.aruco.ArucoDetector(dictionary, parameters)
        corners, _ids, _rejected = detector.detectMarkers(gray)
    else:  # OpenCV 4.6 and earlier
        corners, _ids, _rejected = cv2.aruco.detectMarkers(
            gray, dictionary, parameters=parameters
        )
    return [np.asarray(corner, dtype=np.float32).reshape(4, 2) for corner in corners]


def _horizontal_marker_width_px(projected: np.ndarray) -> float | None:
    """Return the median length of the two marker edges aligned across the road."""
    next_points = np.roll(projected, -1, axis=0)
    deltas = next_points - projected
    lengths = np.linalg.norm(deltas, axis=1)
    horizontal_ratio = np.abs(deltas[:, 0]) / np.maximum(lengths, 1e-6)
    indices = np.argsort(horizontal_ratio)[-2:]
    if np.min(horizontal_ratio[indices]) < 0.70:
        return None
    widths = np.abs(deltas[indices, 0])
    if np.min(widths) < 5.0:
        return None
    return float(np.median(widths))


def calibrate_aruco_scale(
    images_rgb: list[np.ndarray],
    homography: np.ndarray,
    homography_reference_size: tuple[int, int],
    marker_size_m: float,
    dictionary_name: str = "4x4_50",
    minimum_samples: int = 3,
) -> ArucoScaleCalibration:
    """Estimate the transverse BEV scale from 3+ fixed-camera ArUco frames.

    One marker edge must be aligned with the road-width direction. Images may
    have a different resolution from the reference image, but the camera pose,
    crop, zoom and rotation must remain unchanged.
    """
    if marker_size_m <= 0:
        raise ValueError("ArUco 마커 실제 한 변 길이는 양수여야 합니다.")
    if homography.shape != (3, 3):
        raise ValueError("유효한 3x3 호모그래피 행렬이 필요합니다.")

    reference_width, reference_height = homography_reference_size
    sample_values: list[float] = []
    detected_markers = 0
    for image in images_rgb:
        height, width = image.shape[:2]
        current_to_reference = np.asarray(
            [
                [reference_width / width, 0.0, 0.0],
                [0.0, reference_height / height, 0.0],
                [0.0, 0.0, 1.0],
            ],
            dtype=np.float64,
        )
        adjusted_homography = homography @ current_to_reference
        per_image: list[float] = []
        corners = _detect_marker_corners(image, dictionary_name)
        detected_markers += len(corners)
        for marker_corners in corners:
            projected = cv2.perspectiveTransform(
                marker_corners.reshape(1, 4, 2), adjusted_homography
            )[0]
            width_px = _horizontal_marker_width_px(projected)
            if width_px is not None:
                per_image.append(marker_size_m / width_px)
        if per_image:
            sample_values.append(float(np.median(per_image)))

    if len(sample_values) < minimum_samples:
        raise ValueError(
            f"유효한 보정 사진이 {len(sample_values)}장입니다. "
            f"마커가 선명하게 보이는 사진을 최소 {minimum_samples}장 사용하고, "
            "마커 한 변을 도로 폭 방향과 평행하게 놓아주세요."
        )

    values = np.asarray(sample_values, dtype=np.float64)
    median = float(np.median(values))
    mad = float(np.median(np.abs(values - median)))
    relative_spread = (1.4826 * mad / median) if median > 0 else float("inf")
    return ArucoScaleCalibration(
        meters_per_pixel=median,
        sample_values=tuple(float(value) for value in values),
        detected_markers=detected_markers,
        relative_spread=relative_spread,
    )
