from __future__ import annotations

import json
import logging
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import cv2
import numpy as np

from cv.timing import StageTiming, TimingReport, elapsed_ms, monotonic_ns

LOGGER = logging.getLogger(__name__)
TimingSink = Any


def _publish_timing(started: int, stage_started: int, name: str, status: str, sink=None):
    timing = TimingReport(elapsed_ms(started), (
        StageTiming(name, "processing", status, elapsed_ms(stage_started)),
    )).to_dict()
    LOGGER.info("timing=%s", timing)
    if sink is not None:
        sink(timing)
    return timing

SUPPORTED_DISTORTION_MODEL = "opencv_k1_k2_p1_p2_k3"
CALIBRATION_RMS_PASS_THRESHOLD_PX = 1.0
MIN_VALID_CALIBRATION_IMAGES = 8
INPUT_ROTATIONS = (
    "auto",
    "clockwise_90",
    "counterclockwise_90",
    "rotate_180",
)


class UndistortionError(ValueError):
    """Raised when calibration data or an input photo is not safe to use."""


@dataclass(frozen=True)
class UndistortionCalibration:
    calib_id: str
    device: str
    lens: str
    capture_mode: str
    fps: float | None
    image_size: tuple[int, int]
    camera_matrix: np.ndarray
    dist_coeffs: np.ndarray
    new_camera_matrix: np.ndarray
    valid_roi_xywh: tuple[int, int, int, int]


def _mapping(value: object, field: str) -> Mapping[str, Any]:
    if not isinstance(value, Mapping):
        raise UndistortionError(f"{field} must be a JSON object.")
    return value


def _positive_int(value: object, field: str) -> int:
    if isinstance(value, bool):
        raise UndistortionError(f"{field} must be a positive integer.")
    try:
        parsed = int(value)  # type: ignore[arg-type]
    except (TypeError, ValueError) as exc:
        raise UndistortionError(f"{field} must be a positive integer.") from exc
    if parsed <= 0 or parsed != value:
        raise UndistortionError(f"{field} must be a positive integer.")
    return parsed


def _non_negative_float(value: object, field: str) -> float:
    if isinstance(value, bool):
        raise UndistortionError(f"{field} must be a non-negative finite number.")
    try:
        parsed = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError) as exc:
        raise UndistortionError(
            f"{field} must be a non-negative finite number."
        ) from exc
    if not np.isfinite(parsed) or parsed < 0:
        raise UndistortionError(f"{field} must be a non-negative finite number.")
    return parsed


def _matrix(value: object, field: str) -> np.ndarray:
    try:
        matrix = np.asarray(value, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise UndistortionError(f"{field} must contain numeric values.") from exc
    if matrix.shape != (3, 3) or not np.isfinite(matrix).all():
        raise UndistortionError(f"{field} must be a finite 3x3 matrix.")
    if matrix[0, 0] <= 0 or matrix[1, 1] <= 0:
        raise UndistortionError(f"{field} focal lengths must be positive.")
    if not np.allclose(matrix[2], (0.0, 0.0, 1.0), atol=1e-9):
        raise UndistortionError(f"{field} has an invalid final row.")
    return matrix


def _dist_coeffs(value: object) -> np.ndarray:
    try:
        coeffs = np.asarray(value, dtype=np.float64).reshape(-1)
    except (TypeError, ValueError) as exc:
        raise UndistortionError("dist_coeffs must contain numeric values.") from exc
    if coeffs.shape != (5,) or not np.isfinite(coeffs).all():
        raise UndistortionError("dist_coeffs must contain five finite coefficients.")
    return coeffs


def calibration_from_payload(
    payload: Mapping[str, Any],
    *,
    expected_device: str | None = None,
    expected_lens: str | None = None,
    expected_capture_mode: str | None = "photo",
    require_quality_pass: bool = True,
) -> UndistortionCalibration:
    if payload.get("schema_version") != 1:
        raise UndistortionError("Only calibration schema_version 1 is supported.")

    calib_id = payload.get("calib_id")
    if not isinstance(calib_id, str) or not calib_id.strip():
        raise UndistortionError("calib_id is missing.")

    if payload.get("distortion_model") != SUPPORTED_DISTORTION_MODEL:
        raise UndistortionError(
            f"Only distortion_model={SUPPORTED_DISTORTION_MODEL!r} is supported."
        )

    camera = _mapping(payload.get("camera"), "camera")
    device = camera.get("device")
    lens = camera.get("lens")
    capture_mode = camera.get("capture_mode")
    if not all(isinstance(value, str) and value for value in (device, lens, capture_mode)):
        raise UndistortionError("camera.device, camera.lens, and camera.capture_mode are required.")
    assert isinstance(device, str)
    assert isinstance(lens, str)
    assert isinstance(capture_mode, str)

    fps_value = camera.get("fps")
    fps: float | None = None
    if fps_value is not None:
        try:
            fps = float(fps_value)
        except (TypeError, ValueError) as exc:
            raise UndistortionError("camera.fps must be a positive number or null.") from exc
        if not np.isfinite(fps) or fps <= 0:
            raise UndistortionError("camera.fps must be a positive number or null.")

    if expected_device is not None and device != expected_device:
        raise UndistortionError(
            f"Device mismatch: calibration={device!r}, expected={expected_device!r}."
        )
    if expected_lens is not None and lens != expected_lens:
        raise UndistortionError(
            f"Lens mismatch: calibration={lens!r}, expected={expected_lens!r}."
        )
    if expected_capture_mode is not None and capture_mode != expected_capture_mode:
        raise UndistortionError(
            "Capture mode mismatch: "
            f"calibration={capture_mode!r}, expected={expected_capture_mode!r}."
        )

    quality = _mapping(payload.get("quality"), "quality")
    quality_status = quality.get("status")
    if quality_status not in {"pass", "review"}:
        raise UndistortionError(
            "quality.status must be exactly 'pass' or 'review'."
        )
    calibration_rms = _non_negative_float(
        payload.get("calibration_rms_px"), "calibration_rms_px"
    )
    valid_images = _positive_int(payload.get("valid_images"), "valid_images")
    rms_threshold = _non_negative_float(
        quality.get("rms_pass_threshold_px"), "quality.rms_pass_threshold_px"
    )
    _non_negative_float(quality.get("mean_view_rmse_px"), "quality.mean_view_rmse_px")
    _non_negative_float(quality.get("max_view_rmse_px"), "quality.max_view_rmse_px")
    _positive_int(
        quality.get("min_charuco_corners_per_image"),
        "quality.min_charuco_corners_per_image",
    )
    if not np.isclose(rms_threshold, CALIBRATION_RMS_PASS_THRESHOLD_PX):
        raise UndistortionError(
            "quality.rms_pass_threshold_px must match the project threshold 1.0."
        )
    if require_quality_pass and quality_status != "pass":
        raise UndistortionError(
            f"Calibration quality must be 'pass'; received {quality_status!r}."
        )
    if require_quality_pass and calibration_rms > CALIBRATION_RMS_PASS_THRESHOLD_PX:
        raise UndistortionError("A pass calibration cannot exceed RMS 1.0 px.")
    if require_quality_pass and valid_images < MIN_VALID_CALIBRATION_IMAGES:
        raise UndistortionError("A pass calibration requires at least 8 valid images.")

    image_size = _mapping(payload.get("image_size"), "image_size")
    width = _positive_int(image_size.get("width_px"), "image_size.width_px")
    height = _positive_int(image_size.get("height_px"), "image_size.height_px")

    camera_matrix = _matrix(payload.get("camera_matrix"), "camera_matrix")
    dist_coeffs = _dist_coeffs(payload.get("dist_coeffs"))
    undistortion = _mapping(payload.get("undistortion"), "undistortion")
    new_camera_matrix = _matrix(
        undistortion.get("new_camera_matrix"),
        "undistortion.new_camera_matrix",
    )

    roi_value = undistortion.get("valid_roi_xywh")
    if not isinstance(roi_value, (list, tuple)) or len(roi_value) != 4:
        raise UndistortionError("undistortion.valid_roi_xywh must contain four integers.")
    if any(isinstance(value, bool) for value in roi_value):
        raise UndistortionError("undistortion.valid_roi_xywh must contain four integers.")
    try:
        roi = tuple(int(value) for value in roi_value)
    except (TypeError, ValueError) as exc:
        raise UndistortionError(
            "undistortion.valid_roi_xywh must contain four integers."
        ) from exc
    if any(parsed != original for parsed, original in zip(roi, roi_value, strict=True)):
        raise UndistortionError("undistortion.valid_roi_xywh must contain four integers.")
    x, y, roi_width, roi_height = roi
    if x < 0 or y < 0 or roi_width <= 0 or roi_height <= 0:
        raise UndistortionError("undistortion.valid_roi_xywh is invalid.")
    if x + roi_width > width or y + roi_height > height:
        raise UndistortionError("undistortion.valid_roi_xywh exceeds the calibrated image size.")

    return UndistortionCalibration(
        calib_id=calib_id,
        device=device,
        lens=lens,
        capture_mode=capture_mode,
        fps=fps,
        image_size=(width, height),
        camera_matrix=camera_matrix,
        dist_coeffs=dist_coeffs,
        new_camera_matrix=new_camera_matrix,
        valid_roi_xywh=roi,
    )


def load_calibration(
    path: str | Path,
    *,
    expected_device: str | None = None,
    expected_lens: str | None = None,
    expected_capture_mode: str | None = "photo",
    require_quality_pass: bool = True,
) -> UndistortionCalibration:
    calibration_path = Path(path)
    try:
        data = calibration_path.read_bytes()
    except OSError as exc:
        raise UndistortionError(
            f"Could not read calibration JSON: {calibration_path}"
        ) from exc
    return load_calibration_bytes(
        data,
        expected_device=expected_device,
        expected_lens=expected_lens,
        expected_capture_mode=expected_capture_mode,
        require_quality_pass=require_quality_pass,
    )


def load_calibration_bytes(
    data: bytes,
    *,
    expected_device: str | None = None,
    expected_lens: str | None = None,
    expected_capture_mode: str | None = "photo",
    require_quality_pass: bool = True,
) -> UndistortionCalibration:
    try:
        payload = json.loads(data.decode("utf-8-sig"))
    except UnicodeDecodeError as exc:
        raise UndistortionError("Calibration JSON must be UTF-8 encoded.") from exc
    except json.JSONDecodeError as exc:
        raise UndistortionError("Invalid calibration JSON data.") from exc
    return calibration_from_payload(
        _mapping(payload, "calibration"),
        expected_device=expected_device,
        expected_lens=expected_lens,
        expected_capture_mode=expected_capture_mode,
        require_quality_pass=require_quality_pass,
    )


def undistort_image(
    image: np.ndarray,
    calibration: UndistortionCalibration,
    *,
    crop_to_valid_roi: bool = False,
    field_of_view_alpha: float | None = None,
) -> np.ndarray:
    if not isinstance(image, np.ndarray) or image.size == 0:
        raise UndistortionError("Input image must be a non-empty NumPy array.")
    if image.ndim not in (2, 3):
        raise UndistortionError("Input image must be grayscale or multi-channel.")

    height, width = image.shape[:2]
    if (width, height) != calibration.image_size:
        raise UndistortionError(
            "Image size mismatch: "
            f"input={width}x{height}, calibration="
            f"{calibration.image_size[0]}x{calibration.image_size[1]}."
        )

    if field_of_view_alpha is None:
        new_camera_matrix = calibration.new_camera_matrix
        valid_roi = calibration.valid_roi_xywh
    else:
        try:
            alpha = float(field_of_view_alpha)
        except (TypeError, ValueError) as exc:
            raise UndistortionError("field_of_view_alpha must be between 0 and 1.") from exc
        if not np.isfinite(alpha) or not 0.0 <= alpha <= 1.0:
            raise UndistortionError("field_of_view_alpha must be between 0 and 1.")
        new_camera_matrix, roi = cv2.getOptimalNewCameraMatrix(
            calibration.camera_matrix,
            calibration.dist_coeffs,
            calibration.image_size,
            alpha,
            calibration.image_size,
        )
        valid_roi = tuple(int(value) for value in roi)

    corrected = cv2.undistort(
        np.ascontiguousarray(image),
        calibration.camera_matrix,
        calibration.dist_coeffs,
        None,
        new_camera_matrix,
    )
    if crop_to_valid_roi:
        x, y, roi_width, roi_height = valid_roi
        corrected = corrected[y : y + roi_height, x : x + roi_width]
    return corrected


def _undistort_points_impl(
    points: object,
    calibration: UndistortionCalibration,
    *,
    input_size: tuple[int, int],
) -> np.ndarray:
    """원본 이미지의 픽셀 점을 왜곡 보정된 픽셀 좌표로 변환한다.

    반환 좌표는 캘리브레이션 JSON의 ``new_camera_matrix``를 사용하므로,
    같은 행렬로 정의한 호모그래피에 바로 전달할 수 있다. 전체 이미지를
    리매핑하지 않고 필요한 점만 변환하기 위한 공통 좌표 처리용 API다.
    """
    if not isinstance(input_size, (tuple, list)) or len(input_size) != 2:
        raise UndistortionError("input_size must be a (width, height) pair.")
    width = _positive_int(input_size[0], "input_size.width")
    height = _positive_int(input_size[1], "input_size.height")
    if (width, height) != calibration.image_size:
        raise UndistortionError(
            "Point coordinate image size mismatch: "
            f"input={width}x{height}, calibration="
            f"{calibration.image_size[0]}x{calibration.image_size[1]}."
        )

    try:
        pixel_points = np.asarray(points, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise UndistortionError("points must contain numeric pixel coordinates.") from exc
    if pixel_points.size == 0:
        return np.empty((0, 2), dtype=np.float64)
    if pixel_points.ndim != 2 or pixel_points.shape[1:] != (2,):
        raise UndistortionError("points must have shape (N, 2).")
    if not np.isfinite(pixel_points).all():
        raise UndistortionError("points must contain only finite pixel coordinates.")

    corrected = cv2.undistortPoints(
        np.ascontiguousarray(pixel_points).reshape(-1, 1, 2),
        calibration.camera_matrix,
        calibration.dist_coeffs,
        P=calibration.new_camera_matrix,
    )
    return np.asarray(corrected, dtype=np.float64).reshape(-1, 2)


def undistort_points(
    points: object,
    calibration: UndistortionCalibration,
    *,
    input_size: tuple[int, int],
    timing_callback: TimingSink | None = None,
) -> np.ndarray:
    started = stage_started = monotonic_ns()
    try:
        result = _undistort_points_impl(points, calibration, input_size=input_size)
    except BaseException as exc:
        status = "aborted" if isinstance(exc, (KeyboardInterrupt, SystemExit)) else "failed"
        exc.timing = _publish_timing(started, stage_started, "point_undistortion", status, timing_callback)  # type: ignore[attr-defined]
        raise
    _publish_timing(started, stage_started, "point_undistortion", "success", timing_callback)
    return result


def _undistort_image_bytes_impl(
    data: bytes,
    calibration: UndistortionCalibration,
    *,
    output_extension: str = ".jpg",
    input_rotation: str = "auto",
    crop_to_valid_roi: bool = False,
    field_of_view_alpha: float | None = None,
    jpeg_quality: int = 95,
) -> bytes:
    encoded_input = np.frombuffer(data, dtype=np.uint8)
    # IMREAD_COLOR applies JPEG EXIF orientation. Calibration image_size uses
    # the displayed orientation because the calibration detector decodes the
    # source photos with the same OpenCV behavior.
    image = cv2.imdecode(encoded_input, cv2.IMREAD_COLOR)
    if image is None:
        raise UndistortionError("Could not decode input image data.")
    if input_rotation == "clockwise_90":
        image = cv2.rotate(image, cv2.ROTATE_90_CLOCKWISE)
    elif input_rotation == "counterclockwise_90":
        image = cv2.rotate(image, cv2.ROTATE_90_COUNTERCLOCKWISE)
    elif input_rotation == "rotate_180":
        image = cv2.rotate(image, cv2.ROTATE_180)
    elif input_rotation != "auto":
        raise UndistortionError(
            f"input_rotation must be one of {', '.join(INPUT_ROTATIONS)}."
        )

    corrected = undistort_image(
        image,
        calibration,
        crop_to_valid_roi=crop_to_valid_roi,
        field_of_view_alpha=field_of_view_alpha,
    )
    suffix = output_extension.lower()
    if suffix not in {".jpg", ".jpeg", ".png", ".bmp", ".tif", ".tiff", ".webp"}:
        raise UndistortionError(f"Unsupported output image extension: {suffix or '<none>'}")
    encode_suffix = ".jpg" if suffix == ".jpeg" else suffix
    params: list[int] = []
    if encode_suffix == ".jpg":
        if not 0 <= jpeg_quality <= 100:
            raise UndistortionError("jpeg_quality must be between 0 and 100.")
        params = [cv2.IMWRITE_JPEG_QUALITY, jpeg_quality]
    ok, encoded_output = cv2.imencode(encode_suffix, corrected, params)
    if not ok:
        raise UndistortionError(f"Could not encode output image as {suffix}.")
    return encoded_output.tobytes()


def undistort_image_bytes(
    data: bytes,
    calibration: UndistortionCalibration,
    *,
    output_extension: str = ".jpg",
    input_rotation: str = "auto",
    crop_to_valid_roi: bool = False,
    field_of_view_alpha: float | None = None,
    jpeg_quality: int = 95,
    timing_callback: TimingSink | None = None,
) -> bytes:
    started = stage_started = monotonic_ns()
    try:
        result = _undistort_image_bytes_impl(
            data, calibration, output_extension=output_extension,
            input_rotation=input_rotation, crop_to_valid_roi=crop_to_valid_roi,
            field_of_view_alpha=field_of_view_alpha, jpeg_quality=jpeg_quality,
        )
    except BaseException as exc:
        status = "aborted" if isinstance(exc, (KeyboardInterrupt, SystemExit)) else "failed"
        exc.timing = _publish_timing(started, stage_started, "image_undistortion", status, timing_callback)  # type: ignore[attr-defined]
        raise
    _publish_timing(started, stage_started, "image_undistortion", "success", timing_callback)
    return result


def undistort_image_file(
    input_path: str | Path,
    output_path: str | Path,
    calibration: UndistortionCalibration,
    *,
    input_rotation: str = "auto",
    crop_to_valid_roi: bool = False,
    field_of_view_alpha: float | None = None,
    jpeg_quality: int = 95,
    timing_callback: TimingSink | None = None,
) -> Path:
    source = Path(input_path)
    destination = Path(output_path)
    if source.resolve() == destination.resolve():
        raise UndistortionError("Input and output paths must be different.")
    try:
        source_bytes = source.read_bytes()
    except OSError as exc:
        raise UndistortionError(f"Could not read input image: {source}") from exc
    suffix = destination.suffix.lower()
    output_bytes = undistort_image_bytes(
        source_bytes,
        calibration,
        output_extension=suffix,
        input_rotation=input_rotation,
        crop_to_valid_roi=crop_to_valid_roi,
        field_of_view_alpha=field_of_view_alpha,
        jpeg_quality=jpeg_quality,
        timing_callback=timing_callback,
    )
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_bytes(output_bytes)
    return destination
