from __future__ import annotations

import time
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime

import cv2
import numpy as np

from .models import CalibrationData, HomographyError, MarkerLayout

MIN_MARKERS = 4
RECOMMENDED_MARKERS = 6
DEFAULT_RANSAC_THRESHOLD_M = 0.05
GROUND_RMS_PASS_M = 0.05


@dataclass(frozen=True)
class MarkerDetection:
    marker_id: int
    corners_px: np.ndarray
    center_px: tuple[float, float]


@dataclass
class HomographyRun:
    payload: dict[str, object]
    preview_jpeg: bytes
    bev_jpeg: bytes


def decode_image(data: bytes) -> np.ndarray:
    encoded = np.frombuffer(data, dtype=np.uint8)
    image = cv2.imdecode(encoded, cv2.IMREAD_COLOR)
    if image is None:
        raise HomographyError("이미지 파일을 읽을 수 없습니다.")
    return image


def _dictionary(dictionary_name: str):
    try:
        dictionary_id = getattr(cv2.aruco, dictionary_name)
    except AttributeError as exc:
        raise HomographyError(f"OpenCV가 {dictionary_name} dictionary를 지원하지 않습니다.") from exc
    return cv2.aruco.getPredefinedDictionary(dictionary_id)


def detect_markers(image: np.ndarray, dictionary_name: str) -> list[MarkerDetection]:
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    dictionary = _dictionary(dictionary_name)
    if hasattr(cv2.aruco, "ArucoDetector"):
        detector = cv2.aruco.ArucoDetector(dictionary)
        corners, ids, _ = detector.detectMarkers(gray)
    else:
        corners, ids, _ = cv2.aruco.detectMarkers(gray, dictionary)
    if ids is None:
        return []

    detections: list[MarkerDetection] = []
    for marker_id, marker_corners in zip(ids.reshape(-1), corners, strict=True):
        points = np.asarray(marker_corners, dtype=np.float32).reshape(4, 2)
        center = points.mean(axis=0)
        detections.append(
            MarkerDetection(
                marker_id=int(marker_id),
                corners_px=points,
                center_px=(float(center[0]), float(center[1])),
            )
        )
    return detections


def undistort_pixel_points(
    points_px: np.ndarray,
    calibration: CalibrationData | None,
) -> np.ndarray:
    points = np.asarray(points_px, dtype=np.float64).reshape(-1, 1, 2)
    if calibration is None:
        return points.reshape(-1, 2).astype(np.float32)
    corrected = cv2.undistortPoints(
        points,
        calibration.camera_matrix,
        calibration.dist_coeffs,
        P=calibration.camera_matrix,
    )
    return corrected.reshape(-1, 2).astype(np.float32)


def transform_points(points_xy: Sequence[Sequence[float]], matrix: np.ndarray) -> np.ndarray:
    points = np.asarray(points_xy, dtype=np.float64).reshape(-1, 1, 2)
    return cv2.perspectiveTransform(points, np.asarray(matrix, dtype=np.float64)).reshape(-1, 2)


def _jpeg(image: np.ndarray, max_side: int = 1600) -> bytes:
    height, width = image.shape[:2]
    scale = min(1.0, max_side / max(height, width))
    if scale < 1.0:
        image = cv2.resize(image, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
    ok, encoded = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 88])
    if not ok:
        raise HomographyError("검증 이미지를 인코딩하지 못했습니다.")
    return encoded.tobytes()


def _draw_preview(
    image: np.ndarray,
    detections: list[MarkerDetection],
    matched_ids: set[int],
    inlier_ids: set[int],
) -> bytes:
    canvas = image.copy()
    if detections:
        cv2.aruco.drawDetectedMarkers(
            canvas,
            [item.corners_px.reshape(1, 4, 2) for item in detections],
            np.asarray([item.marker_id for item in detections], dtype=np.int32).reshape(-1, 1),
        )
    for detection in detections:
        center = tuple(int(round(value)) for value in detection.center_px)
        if detection.marker_id in inlier_ids:
            color = (0, 200, 0)
        elif detection.marker_id in matched_ids:
            color = (0, 165, 255)
        else:
            color = (0, 0, 255)
        cv2.circle(canvas, center, 12, color, -1)
        cv2.putText(
            canvas,
            str(detection.marker_id),
            (center[0] + 14, center[1] - 14),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.8,
            color,
            2,
            cv2.LINE_AA,
        )
    return _jpeg(canvas)


def _make_bev(
    image: np.ndarray,
    matrix_px_to_ground: np.ndarray,
    layout: MarkerLayout,
    *,
    padding_m: float = 0.5,
    pixels_per_meter: float = 100.0,
) -> bytes:
    ground = np.asarray([marker.center_m for marker in layout.markers], dtype=np.float64)
    min_x, min_y = ground.min(axis=0) - padding_m
    max_x, max_y = ground.max(axis=0) + padding_m
    width_m = max_x - min_x
    height_m = max_y - min_y
    if width_m <= 0 or height_m <= 0:
        raise HomographyError("BEV 범위를 계산할 수 없습니다.")
    scale = min(pixels_per_meter, 2200.0 / width_m, 2200.0 / height_m)
    width_px = max(1, int(round(width_m * scale)))
    height_px = max(1, int(round(height_m * scale)))
    ground_to_bev = np.asarray(
        [
            [scale, 0.0, -min_x * scale],
            [0.0, -scale, max_y * scale],
            [0.0, 0.0, 1.0],
        ],
        dtype=np.float64,
    )
    bev_matrix = ground_to_bev @ matrix_px_to_ground
    bev = cv2.warpPerspective(image, bev_matrix, (width_px, height_px))
    return _jpeg(bev, max_side=1800)


def estimate_homography(
    image_bytes: bytes,
    layout: MarkerLayout,
    calibration: CalibrationData | None,
    *,
    ransac_threshold_m: float = DEFAULT_RANSAC_THRESHOLD_M,
) -> HomographyRun:
    started = time.perf_counter()
    image = decode_image(image_bytes)
    height, width = image.shape[:2]
    if calibration is not None and calibration.image_size != (width, height):
        raise HomographyError(
            "사진 해상도와 캘리브레이션 해상도가 다릅니다: "
            f"사진 {width}x{height}, 캘리브레이션 "
            f"{calibration.image_size[0]}x{calibration.image_size[1]}"
        )

    detections = detect_markers(image, layout.dictionary_name)
    layout_centers = layout.centers_by_id
    matched = [item for item in detections if item.marker_id in layout_centers]
    if len(matched) < MIN_MARKERS:
        detected_ids = sorted(item.marker_id for item in detections)
        expected_ids = sorted(layout_centers)
        raise HomographyError(
            f"레이아웃과 일치하는 마커가 {len(matched)}개입니다. 최소 {MIN_MARKERS}개가 필요합니다. "
            f"검출 ID={detected_ids}, 레이아웃 ID={expected_ids}"
        )

    raw_image_points = np.asarray([item.center_px for item in matched], dtype=np.float32)
    image_points = undistort_pixel_points(raw_image_points, calibration)
    ground_points = np.asarray(
        [layout_centers[item.marker_id] for item in matched],
        dtype=np.float32,
    )
    matrix, inlier_mask = cv2.findHomography(
        image_points,
        ground_points,
        method=cv2.RANSAC,
        ransacReprojThreshold=float(ransac_threshold_m),
    )
    if matrix is None or inlier_mask is None:
        raise HomographyError("호모그래피 행렬을 계산하지 못했습니다.")
    inliers = inlier_mask.reshape(-1).astype(bool)
    if int(inliers.sum()) < MIN_MARKERS:
        raise HomographyError("RANSAC 인라이어가 4개 미만이라 결과를 신뢰할 수 없습니다.")

    projected_ground = transform_points(image_points, matrix)
    ground_delta = projected_ground - ground_points
    ground_errors = np.linalg.norm(ground_delta, axis=1)
    inverse = np.linalg.inv(matrix)
    projected_image = transform_points(ground_points, inverse)
    image_errors = np.linalg.norm(projected_image - image_points, axis=1)
    ground_rms = float(np.sqrt(np.mean(np.square(ground_errors[inliers]))))
    image_rms = float(np.sqrt(np.mean(np.square(image_errors[inliers]))))
    inlier_ids = {matched[index].marker_id for index, value in enumerate(inliers) if value}
    matched_ids = {item.marker_id for item in matched}

    undistorted_image = image
    if calibration is not None:
        undistorted_image = cv2.undistort(
            image,
            calibration.camera_matrix,
            calibration.dist_coeffs,
            None,
            calibration.camera_matrix,
        )

    quality_status = (
        "pass"
        if int(inliers.sum()) >= RECOMMENDED_MARKERS and ground_rms <= GROUND_RMS_PASS_M
        else "review"
    )
    elapsed_ms = (time.perf_counter() - started) * 1000.0
    calib_id = calibration.calib_id if calibration is not None else "uncalibrated-test"
    h_id = f"{layout.layout_id}__{calib_id}"
    payload: dict[str, object] = {
        "schema_version": 1,
        "h_id": h_id,
        "created_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "calib_id": calib_id,
        "layout_id": layout.layout_id,
        "dictionary": layout.dictionary_name,
        "coordinate_unit": "m",
        "coordinate_domain": "undistorted_pixel_to_ground_meter",
        "image_size": {"width_px": width, "height_px": height},
        "detected_marker_ids": sorted(item.marker_id for item in detections),
        "matched_marker_ids": sorted(matched_ids),
        "inlier_marker_ids": sorted(inlier_ids),
        "matched_markers": len(matched),
        "inlier_markers": int(inliers.sum()),
        "h_matrix": matrix.tolist(),
        "h_inverse": inverse.tolist(),
        "quality": {
            "status": quality_status,
            "recommended_markers": RECOMMENDED_MARKERS,
            "ransac_threshold_m": float(ransac_threshold_m),
            "ground_rms_m": ground_rms,
            "max_ground_error_m": float(np.max(ground_errors[inliers])),
            "image_rms_px": image_rms,
            "max_image_error_px": float(np.max(image_errors[inliers])),
        },
        "processing_ms": elapsed_ms,
        "points": [
            {
                "marker_id": item.marker_id,
                "raw_center_px": [float(value) for value in raw_image_points[index]],
                "undistorted_center_px": [float(value) for value in image_points[index]],
                "ground_m": [float(value) for value in ground_points[index]],
                "ground_error_m": float(ground_errors[index]),
                "inlier": bool(inliers[index]),
            }
            for index, item in enumerate(matched)
        ],
    }
    return HomographyRun(
        payload=payload,
        preview_jpeg=_draw_preview(image, detections, matched_ids, inlier_ids),
        bev_jpeg=_make_bev(undistorted_image, matrix, layout),
    )


def estimate_test_corner_homography(
    image_bytes: bytes,
    calibration: CalibrationData | None,
    *,
    width_m: float = 4.0,
    length_m: float = 10.0,
    inset_ratio: float = 0.05,
) -> HomographyRun:
    """Create a clearly-labelled dummy H without ArUco for UI/pipeline tests only."""
    started = time.perf_counter()
    if width_m <= 0 or length_m <= 0:
        raise HomographyError("테스트 평면의 폭과 길이는 0보다 커야 합니다.")
    if not 0.0 <= inset_ratio < 0.45:
        raise HomographyError("이미지 안쪽 여백 비율이 올바르지 않습니다.")

    image = decode_image(image_bytes)
    height, width = image.shape[:2]
    if calibration is not None and calibration.image_size != (width, height):
        raise HomographyError(
            "사진 해상도와 캘리브레이션 해상도가 다릅니다: "
            f"사진 {width}x{height}, 캘리브레이션 "
            f"{calibration.image_size[0]}x{calibration.image_size[1]}"
        )

    inset_x = width * inset_ratio
    inset_y = height * inset_ratio
    raw_points = np.asarray(
        [
            [inset_x, inset_y],
            [width - inset_x, inset_y],
            [width - inset_x, height - inset_y],
            [inset_x, height - inset_y],
        ],
        dtype=np.float32,
    )
    image_points = undistort_pixel_points(raw_points, calibration)
    ground_points = np.asarray(
        [[0.0, 0.0], [width_m, 0.0], [width_m, length_m], [0.0, length_m]],
        dtype=np.float32,
    )
    matrix = cv2.getPerspectiveTransform(image_points, ground_points)
    inverse = np.linalg.inv(matrix)

    undistorted_image = image
    if calibration is not None:
        undistorted_image = cv2.undistort(
            image,
            calibration.camera_matrix,
            calibration.dist_coeffs,
            None,
            calibration.camera_matrix,
        )

    preview = image.copy()
    polygon = np.round(raw_points).astype(np.int32).reshape(-1, 1, 2)
    cv2.polylines(preview, [polygon], True, (255, 0, 255), 5, cv2.LINE_AA)
    for index, point in enumerate(np.round(raw_points).astype(int)):
        cv2.circle(preview, tuple(point), 12, (255, 0, 255), -1)
        cv2.putText(
            preview,
            f"TEST P{index + 1}",
            (int(point[0]) + 15, int(point[1]) - 15),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.8,
            (255, 0, 255),
            2,
            cv2.LINE_AA,
        )

    pixels_per_meter = min(100.0, 1800.0 / width_m, 1800.0 / length_m)
    bev_width = max(1, int(round(width_m * pixels_per_meter)))
    bev_height = max(1, int(round(length_m * pixels_per_meter)))
    ground_to_bev = np.asarray(
        [[pixels_per_meter, 0.0, 0.0], [0.0, pixels_per_meter, 0.0], [0.0, 0.0, 1.0]],
        dtype=np.float64,
    )
    bev = cv2.warpPerspective(
        undistorted_image,
        ground_to_bev @ matrix,
        (bev_width, bev_height),
    )

    calib_id = calibration.calib_id if calibration is not None else "uncalibrated-test"
    elapsed_ms = (time.perf_counter() - started) * 1000.0
    payload: dict[str, object] = {
        "schema_version": 1,
        "test_only": True,
        "h_id": f"test-image-corners__{calib_id}",
        "created_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "calib_id": calib_id,
        "layout_id": "test-auto-image-corners",
        "method": "test_image_corners_without_aruco",
        "coordinate_unit": "m",
        "coordinate_domain": "undistorted_pixel_to_dummy_ground_meter",
        "image_size": {"width_px": width, "height_px": height},
        "dummy_plane": {"width_m": float(width_m), "length_m": float(length_m)},
        "h_matrix": matrix.tolist(),
        "h_inverse": inverse.tolist(),
        "quality": {
            "status": "test_only",
            "warning": "No measured references or ArUco markers were used.",
        },
        "processing_ms": elapsed_ms,
        "points": [
            {
                "test_point": index + 1,
                "raw_px": [float(value) for value in raw_points[index]],
                "undistorted_px": [float(value) for value in image_points[index]],
                "dummy_ground_m": [float(value) for value in ground_points[index]],
            }
            for index in range(4)
        ],
    }
    return HomographyRun(payload=payload, preview_jpeg=_jpeg(preview), bev_jpeg=_jpeg(bev))
