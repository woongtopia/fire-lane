from __future__ import annotations

from dataclasses import dataclass

import cv2
import numpy as np

from .config import MeasurementConfig
from .geometry import (
    Detection,
    PassageMeasurement,
    measure_passage,
    tint_mask,
    transform_footprints,
)
from .homography import build_manual_homography, estimate_road_homography
from .vision import detect_obstacles, segment_road


@dataclass
class AnalysisResult:
    measurement: PassageMeasurement
    annotated_image: np.ndarray
    birdseye_image: np.ndarray | None
    road_confidence: float
    detections: list[Detection]
    homography_mode: str
    homography_matrix: np.ndarray | None = None
    homography_reference_size: tuple[int, int] | None = None


def undistort_image(image_rgb: np.ndarray, config: MeasurementConfig) -> np.ndarray:
    height, width = image_rgb.shape[:2]
    matrix = config.scaled_camera_matrix((width, height))
    return cv2.undistort(image_rgb, matrix, config.dist_coeffs)


def _draw_detections(image_rgb: np.ndarray, detections: list[Detection]) -> np.ndarray:
    output = image_rgb.copy()
    for index, detection in enumerate(detections, start=1):
        x1, y1, x2, y2 = (int(round(value)) for value in detection.box)
        cv2.rectangle(output, (x1, y1), (x2, y2), (255, 80, 40), 2)
        text = f"O{index} {detection.score:.0%}"
        cv2.putText(
            output,
            text,
            (x1, max(18, y1 - 7)),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.55,
            (255, 80, 40),
            2,
            cv2.LINE_AA,
        )
    return output


def _draw_homography_quad(image_rgb: np.ndarray, quad: np.ndarray) -> np.ndarray:
    output = image_rgb.copy()
    points = np.round(quad).astype(np.int32).reshape((-1, 1, 2))
    cv2.polylines(output, [points], True, (230, 80, 255), 3, cv2.LINE_AA)
    for index, point in enumerate(points[:, 0], start=1):
        x, y = int(point[0]), int(point[1])
        cv2.circle(output, (x, y), 6, (230, 80, 255), -1, cv2.LINE_AA)
        cv2.putText(
            output,
            f"H{index}",
            (x + 8, y - 8),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.55,
            (230, 80, 255),
            2,
            cv2.LINE_AA,
        )
    return output


def _draw_birdseye(
    image_rgb: np.ndarray,
    road_mask: np.ndarray,
    measurement: PassageMeasurement,
) -> np.ndarray:
    output = tint_mask(image_rgb, road_mask)
    return _draw_measurement_lines(output, measurement)


def _labelled_width_line(
    image_rgb: np.ndarray,
    x1: float,
    x2: float,
    y: int,
    color: tuple[int, int, int],
    label: str,
) -> None:
    height, width = image_rgb.shape[:2]
    left = int(np.clip(round(x1), 0, width - 1))
    right = int(np.clip(round(x2), 0, width - 1))
    y = int(np.clip(y, 0, height - 1))
    cv2.line(image_rgb, (left, y), (right, y), color, 4, cv2.LINE_AA)
    tick = max(7, int(height * 0.012))
    cv2.line(image_rgb, (left, y - tick), (left, y + tick), color, 3, cv2.LINE_AA)
    cv2.line(image_rgb, (right, y - tick), (right, y + tick), color, 3, cv2.LINE_AA)

    font_scale = max(0.48, min(0.85, width / 1100.0))
    thickness = 2
    (text_width, text_height), baseline = cv2.getTextSize(
        label, cv2.FONT_HERSHEY_SIMPLEX, font_scale, thickness
    )
    text_x = int(np.clip((left + right - text_width) / 2, 2, max(2, width - text_width - 2)))
    text_y = max(text_height + 5, y - tick - 7)
    cv2.rectangle(
        image_rgb,
        (text_x - 4, text_y - text_height - 4),
        (text_x + text_width + 4, text_y + baseline + 3),
        (20, 20, 20),
        -1,
    )
    cv2.putText(
        image_rgb,
        label,
        (text_x, text_y),
        cv2.FONT_HERSHEY_SIMPLEX,
        font_scale,
        color,
        thickness,
        cv2.LINE_AA,
    )


def _draw_measurement_lines(
    image_rgb: np.ndarray, measurement: PassageMeasurement
) -> np.ndarray:
    output = image_rgb.copy()
    values = (
        measurement.line_y_px,
        measurement.road_line_x1_px,
        measurement.road_line_x2_px,
        measurement.passage_line_x1_px,
        measurement.passage_line_x2_px,
        measurement.road_width_px,
        measurement.passage_width_px,
    )
    if any(value is None for value in values):
        return output

    height = output.shape[0]
    road_y = int(measurement.line_y_px)
    gap = max(28, int(height * 0.055))
    passage_y = road_y + gap if road_y + gap < height - 5 else road_y - gap

    road_label = f"Road: {measurement.road_width_px:.0f} px"
    passage_label = f"Free: {measurement.passage_width_px:.0f} px"
    if measurement.metric_available:
        if measurement.road_width_m is not None:
            road_label += f" / {measurement.road_width_m:.2f} m"
        if measurement.passage_width_m is not None:
            passage_label += f" / {measurement.passage_width_m:.2f} m"

    _labelled_width_line(
        output,
        measurement.road_line_x1_px,
        measurement.road_line_x2_px,
        road_y,
        (255, 220, 30),
        road_label,
    )
    _labelled_width_line(
        output,
        measurement.passage_line_x1_px,
        measurement.passage_line_x2_px,
        passage_y,
        (40, 230, 255),
        passage_label,
    )
    return output


def analyze_image(
    image_rgb: np.ndarray,
    config: MeasurementConfig | None,
    detection_confidence: float = 0.20,
    auto_homography: bool = True,
    manual_homography_points: np.ndarray | None = None,
    known_road_width_m: float | None = None,
    reference_vehicle_width_m: float = 2.5,
    meters_per_pixel_override: float | None = None,
    road_width_is_measured: bool = False,
) -> AnalysisResult:
    working = undistort_image(image_rgb, config) if config else image_rgb.copy()
    road_mask, road_confidence = segment_road(working)
    detections = detect_obstacles(working, confidence=detection_confidence)

    annotated = tint_mask(working, road_mask)
    annotated = _draw_detections(annotated, detections)
    birdseye: np.ndarray | None = None
    homography_mode = "사용 안 함"
    result_homography: np.ndarray | None = None
    homography_reference_size: tuple[int, int] | None = None

    if config is not None:
        height, width = working.shape[:2]
        homography = config.homography_for_size((width, height))
        birdseye = cv2.warpPerspective(working, homography, config.output_size)
        warped_mask = cv2.warpPerspective(
            road_mask,
            homography,
            config.output_size,
            flags=cv2.INTER_NEAREST,
        )
        projected = transform_footprints(detections, homography)
        scale = meters_per_pixel_override or config.meters_per_pixel
        measurement = measure_passage(
            warped_mask,
            projected,
            meters_per_pixel=scale,
            reference_vehicle_width_m=config.reference_vehicle_width_m,
            metric_scale_source="aruco" if meters_per_pixel_override else "config",
        )
        birdseye = _draw_birdseye(birdseye, warped_mask, measurement)
        homography_mode = "캘리브레이션 설정"
        result_homography = homography
        homography_reference_size = (width, height)
    elif manual_homography_points is not None:
        try:
            estimate = build_manual_homography(manual_homography_points)
        except ValueError as error:
            projected = transform_footprints(detections, None)
            measurement = measure_passage(
                road_mask,
                projected,
                reference_vehicle_width_m=reference_vehicle_width_m,
                assumed_road_width_m=known_road_width_m,
            )
            measurement.warnings.append(f"수동 호모그래피 실패: {error}")
            annotated = _draw_measurement_lines(annotated, measurement)
            homography_mode = "수동 기준점 실패"
        else:
            homography = estimate.matrix
            birdseye = cv2.warpPerspective(working, homography, estimate.output_size)
            warped_mask = cv2.warpPerspective(
                road_mask,
                homography,
                estimate.output_size,
                flags=cv2.INTER_NEAREST,
            )
            projected = transform_footprints(detections, homography)
            basis_width_m = known_road_width_m or 5.0
            meters_per_pixel = meters_per_pixel_override or (
                basis_width_m / estimate.normalized_road_width_px
            )
            scale_source = (
                "aruco"
                if meters_per_pixel_override
                else "measured_road" if road_width_is_measured else "provisional"
            )
            measurement = measure_passage(
                warped_mask,
                projected,
                meters_per_pixel=meters_per_pixel,
                reference_vehicle_width_m=reference_vehicle_width_m,
                metric_scale_source=scale_source,
            )
            measurement.warnings.append(
                "사용자가 선택한 네 기준점으로 호모그래피를 적용했습니다."
            )
            annotated = _draw_homography_quad(annotated, estimate.source_quad)
            birdseye = _draw_birdseye(birdseye, warped_mask, measurement)
            homography_mode = "수동 기준점"
            result_homography = homography
            homography_reference_size = (working.shape[1], working.shape[0])
    elif auto_homography:
        try:
            estimate = estimate_road_homography(road_mask)
        except ValueError as error:
            projected = transform_footprints(detections, None)
            measurement = measure_passage(
                road_mask,
                projected,
                reference_vehicle_width_m=reference_vehicle_width_m,
                assumed_road_width_m=known_road_width_m,
            )
            measurement.warnings.append(f"자동 호모그래피 실패: {error}")
            annotated = _draw_measurement_lines(annotated, measurement)
            homography_mode = "자동 추정 실패"
        else:
            homography = estimate.matrix
            birdseye = cv2.warpPerspective(working, homography, estimate.output_size)
            warped_mask = cv2.warpPerspective(
                road_mask,
                homography,
                estimate.output_size,
                flags=cv2.INTER_NEAREST,
            )
            projected = transform_footprints(detections, homography)
            basis_width_m = known_road_width_m or 5.0
            meters_per_pixel = meters_per_pixel_override or (
                basis_width_m / estimate.normalized_road_width_px
            )
            scale_source = (
                "aruco"
                if meters_per_pixel_override
                else "measured_road" if road_width_is_measured else "provisional"
            )
            measurement = measure_passage(
                warped_mask,
                projected,
                meters_per_pixel=meters_per_pixel,
                reference_vehicle_width_m=reference_vehicle_width_m,
                metric_scale_source=scale_source,
            )
            measurement.warnings.append(
                "도로 분할 경계로 호모그래피를 자동 추정했습니다. 정확 측정에는 고정 카메라 설정 JSON을 사용하세요."
            )
            annotated = _draw_homography_quad(annotated, estimate.source_quad)
            birdseye = _draw_birdseye(birdseye, warped_mask, measurement)
            homography_mode = "도로 경계 자동 추정"
            result_homography = homography
            homography_reference_size = (working.shape[1], working.shape[0])
    else:
        projected = transform_footprints(detections, None)
        measurement = measure_passage(
            road_mask,
            projected,
            reference_vehicle_width_m=reference_vehicle_width_m,
            assumed_road_width_m=known_road_width_m,
        )
        annotated = _draw_measurement_lines(annotated, measurement)

    if road_confidence < 0.45:
        measurement.warnings.append(
            f"도로 분할 평균 신뢰도가 낮습니다({road_confidence:.0%}). 결과를 검토하세요."
        )
    if not detections:
        measurement.warnings.append("지정 객체를 탐지하지 못했습니다.")

    return AnalysisResult(
        measurement=measurement,
        annotated_image=annotated,
        birdseye_image=birdseye,
        road_confidence=road_confidence,
        detections=detections,
        homography_mode=homography_mode,
        homography_matrix=result_homography,
        homography_reference_size=homography_reference_size,
    )
