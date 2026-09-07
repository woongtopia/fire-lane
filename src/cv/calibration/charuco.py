from __future__ import annotations

import logging
import re
from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import datetime

import cv2
import numpy as np

from cv.timing import StageTiming, TimingReport, elapsed_ms, monotonic_ns

from .models import BoardSpec, CameraMetadata, validate_current_capture_profile

LOGGER = logging.getLogger(__name__)


def _timing(started: int, stage_started: int, name: str, status: str) -> dict[str, object]:
    report = TimingReport(
        total_ms=elapsed_ms(started),
        stages=(StageTiming(name, "processing", status, elapsed_ms(stage_started)),),
    ).to_dict()
    LOGGER.info("timing=%s", report)
    return report

MAX_IMAGES = 30
MIN_VALID_IMAGES = 8
DEFAULT_MIN_CORNERS = 6
RMS_PASS_THRESHOLD_PX = 1.0


class CalibrationError(ValueError):
    """Raised when calibration input cannot produce a trustworthy result."""


@dataclass(frozen=True)
class ImageInput:
    name: str
    data: bytes


@dataclass
class DetectionResult:
    name: str
    image_size: tuple[int, int] | None
    marker_count: int = 0
    charuco_count: int = 0
    charuco_corners: np.ndarray | None = field(default=None, repr=False)
    charuco_ids: np.ndarray | None = field(default=None, repr=False)
    marker_corners: tuple[np.ndarray, ...] = field(default_factory=tuple, repr=False)
    marker_ids: np.ndarray | None = field(default=None, repr=False)
    accepted: bool = False
    reason: str = ""
    view_rmse_px: float | None = None
    preview_jpeg: bytes | None = field(default=None, repr=False)

    def row(self) -> dict[str, object]:
        return {
            "file": self.name,
            "image_size": None if self.image_size is None else f"{self.image_size[0]}x{self.image_size[1]}",
            "status": "accepted" if self.accepted else "rejected",
            "markers": self.marker_count,
            "charuco_corners": self.charuco_count,
            "view_rmse_px": None if self.view_rmse_px is None else round(self.view_rmse_px, 4),
            "reason": self.reason,
        }


@dataclass
class ImageAnalysis:
    detections: list[DetectionResult]
    target_image_size: tuple[int, int]
    board_spec: BoardSpec
    min_corners: int
    timing: dict[str, object] | None = None

    @property
    def accepted(self) -> list[DetectionResult]:
        return [item for item in self.detections if item.accepted]


@dataclass
class CalibrationRun:
    analysis: ImageAnalysis
    payload: dict[str, object]


def _dictionary(spec: BoardSpec):
    try:
        dictionary_id = getattr(cv2.aruco, spec.dictionary_name)
    except AttributeError as exc:
        raise CalibrationError(f"OpenCV does not provide {spec.dictionary_name}.") from exc
    return cv2.aruco.getPredefinedDictionary(dictionary_id)


def create_board(spec: BoardSpec):
    spec.validate()
    dictionary = _dictionary(spec)
    if hasattr(cv2.aruco, "CharucoBoard"):
        return cv2.aruco.CharucoBoard(
            (spec.squares_x, spec.squares_y),
            spec.square_length_m,
            spec.marker_length_m,
            dictionary,
        )
    return cv2.aruco.CharucoBoard_create(
        spec.squares_x,
        spec.squares_y,
        spec.square_length_m,
        spec.marker_length_m,
        dictionary,
    )


def _decode_image(data: bytes) -> np.ndarray | None:
    encoded = np.frombuffer(data, dtype=np.uint8)
    if encoded.size == 0:
        return None
    return cv2.imdecode(encoded, cv2.IMREAD_COLOR)


def _detect(gray: np.ndarray, board, dictionary):
    if hasattr(cv2.aruco, "CharucoDetector"):
        detector = cv2.aruco.CharucoDetector(board)
        charuco_corners, charuco_ids, marker_corners, marker_ids = detector.detectBoard(gray)
        if charuco_corners is not None:
            charuco_corners = np.asarray(charuco_corners, dtype=np.float32).reshape(-1, 1, 2)
        if charuco_ids is not None:
            charuco_ids = np.asarray(charuco_ids, dtype=np.int32).reshape(-1, 1)
        if marker_ids is not None:
            marker_ids = np.asarray(marker_ids, dtype=np.int32).reshape(-1, 1)
        return charuco_corners, charuco_ids, tuple(marker_corners), marker_ids

    marker_corners, marker_ids, _ = cv2.aruco.detectMarkers(gray, dictionary)
    if marker_ids is None or len(marker_ids) == 0:
        return None, None, tuple(marker_corners), marker_ids
    _, charuco_corners, charuco_ids = cv2.aruco.interpolateCornersCharuco(
        marker_corners,
        marker_ids,
        gray,
        board,
    )
    if charuco_corners is not None:
        charuco_corners = np.asarray(charuco_corners, dtype=np.float32).reshape(-1, 1, 2)
    if charuco_ids is not None:
        charuco_ids = np.asarray(charuco_ids, dtype=np.int32).reshape(-1, 1)
    if marker_ids is not None:
        marker_ids = np.asarray(marker_ids, dtype=np.int32).reshape(-1, 1)
    return charuco_corners, charuco_ids, tuple(marker_corners), marker_ids


def _preview(
    image: np.ndarray,
    marker_corners: tuple[np.ndarray, ...],
    marker_ids: np.ndarray | None,
    charuco_corners: np.ndarray | None,
    charuco_ids: np.ndarray | None,
) -> bytes | None:
    canvas = image.copy()
    if marker_ids is not None and len(marker_ids):
        cv2.aruco.drawDetectedMarkers(canvas, list(marker_corners), marker_ids)
    if charuco_ids is not None and charuco_corners is not None and len(charuco_ids):
        cv2.aruco.drawDetectedCornersCharuco(canvas, charuco_corners, charuco_ids, (0, 0, 255))

    height, width = canvas.shape[:2]
    scale = min(1.0, 900.0 / max(height, width))
    if scale < 1.0:
        canvas = cv2.resize(canvas, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
    ok, encoded = cv2.imencode(".jpg", canvas, [cv2.IMWRITE_JPEG_QUALITY, 86])
    return encoded.tobytes() if ok else None


def _analyze_images_impl(
    images: Sequence[ImageInput],
    board_spec: BoardSpec,
    *,
    min_corners: int = DEFAULT_MIN_CORNERS,
    max_images: int = MAX_IMAGES,
) -> ImageAnalysis:
    board_spec.validate()
    if not images:
        raise CalibrationError("At least one image is required.")
    if max_images > MAX_IMAGES:
        raise CalibrationError(f"The application hard limit is {MAX_IMAGES} images.")
    if len(images) > max_images:
        raise CalibrationError(f"At most {max_images} images are accepted; received {len(images)}.")
    if min_corners < 4:
        raise CalibrationError("min_corners must be at least 4.")

    board = create_board(board_spec)
    dictionary = _dictionary(board_spec)
    sizes: list[tuple[int, int]] = []
    for item in images:
        image = _decode_image(item.data)
        if image is not None:
            sizes.append((image.shape[1], image.shape[0]))
    if not sizes:
        raise CalibrationError("None of the supplied files could be decoded as images.")
    target_size = Counter(sizes).most_common(1)[0][0]

    detections: list[DetectionResult] = []
    for item in images:
        image = _decode_image(item.data)
        if image is None:
            detections.append(DetectionResult(name=item.name, image_size=None, reason="decode_failed"))
            continue

        size = (image.shape[1], image.shape[0])
        if size != target_size:
            detections.append(
                DetectionResult(
                    name=item.name,
                    image_size=size,
                    reason=f"resolution_mismatch:{size[0]}x{size[1]}",
                    preview_jpeg=_preview(image, (), None, None, None),
                )
            )
            continue

        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
        charuco_corners, charuco_ids, marker_corners, marker_ids = _detect(gray, board, dictionary)
        marker_count = 0 if marker_ids is None else int(len(marker_ids))
        charuco_count = 0 if charuco_ids is None else int(len(charuco_ids))
        accepted = charuco_count >= min_corners
        reason = "" if accepted else f"insufficient_charuco_corners:{charuco_count}<{min_corners}"
        detections.append(
            DetectionResult(
                name=item.name,
                image_size=size,
                marker_count=marker_count,
                charuco_count=charuco_count,
                charuco_corners=charuco_corners,
                charuco_ids=charuco_ids,
                marker_corners=marker_corners,
                marker_ids=marker_ids,
                accepted=accepted,
                reason=reason,
                preview_jpeg=_preview(
                    image,
                    marker_corners,
                    marker_ids,
                    charuco_corners,
                    charuco_ids,
                ),
            )
        )

    return ImageAnalysis(
        detections=detections,
        target_image_size=target_size,
        board_spec=board_spec,
        min_corners=min_corners,
    )


def analyze_images(
    images: Sequence[ImageInput],
    board_spec: BoardSpec,
    *,
    min_corners: int = DEFAULT_MIN_CORNERS,
    max_images: int = MAX_IMAGES,
) -> ImageAnalysis:
    started = stage_started = monotonic_ns()
    try:
        analysis = _analyze_images_impl(
            images, board_spec, min_corners=min_corners, max_images=max_images
        )
    except BaseException as exc:
        status = "aborted" if isinstance(exc, (KeyboardInterrupt, SystemExit)) else "failed"
        exc.timing = _timing(started, stage_started, "charuco_detection", status)  # type: ignore[attr-defined]
        raise
    analysis.timing = _timing(started, stage_started, "charuco_detection", "success")
    return analysis


def _per_view_rmse(
    object_points: Sequence[np.ndarray],
    image_points: Sequence[np.ndarray],
    rvecs: Sequence[np.ndarray],
    tvecs: Sequence[np.ndarray],
    camera_matrix: np.ndarray,
    dist_coeffs: np.ndarray,
) -> list[float]:
    errors: list[float] = []
    for obj, observed, rvec, tvec in zip(
        object_points, image_points, rvecs, tvecs, strict=True
    ):
        projected, _ = cv2.projectPoints(obj, rvec, tvec, camera_matrix, dist_coeffs)
        delta = observed.reshape(-1, 2) - projected.reshape(-1, 2)
        errors.append(float(np.sqrt(np.mean(np.sum(delta * delta, axis=1)))))
    return errors


def _calibrate_analysis_impl(
    analysis: ImageAnalysis,
    metadata: CameraMetadata,
    calib_id: str,
    *,
    min_valid_images: int = MIN_VALID_IMAGES,
) -> CalibrationRun:
    validate_current_capture_profile(
        metadata,
        [analysis.target_image_size]
        + [item.image_size for item in analysis.detections if item.image_size is not None],
    )
    normalized_calib_id = calib_id.strip()
    if not normalized_calib_id:
        raise CalibrationError("calib_id is required.")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", normalized_calib_id):
        raise CalibrationError(
            "calib_id must be 1-128 ASCII letters, digits, dots, underscores, or hyphens."
        )
    valid = analysis.accepted
    if len(valid) < min_valid_images:
        raise CalibrationError(
            f"At least {min_valid_images} valid images are required; only {len(valid)} passed detection."
        )

    board = create_board(analysis.board_spec)
    board_corners = np.asarray(board.getChessboardCorners(), dtype=np.float32)
    object_points: list[np.ndarray] = []
    image_points: list[np.ndarray] = []
    for detection in valid:
        assert detection.charuco_ids is not None
        assert detection.charuco_corners is not None
        ids = detection.charuco_ids.reshape(-1).astype(np.int32)
        object_points.append(board_corners[ids].reshape(-1, 1, 3))
        image_points.append(detection.charuco_corners.astype(np.float32).reshape(-1, 1, 2))

    criteria = (
        cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER,
        100,
        1e-9,
    )
    rms, camera_matrix, dist_coeffs, rvecs, tvecs = cv2.calibrateCamera(
        object_points,
        image_points,
        analysis.target_image_size,
        None,
        None,
        flags=0,
        criteria=criteria,
    )
    errors = _per_view_rmse(
        object_points,
        image_points,
        rvecs,
        tvecs,
        camera_matrix,
        dist_coeffs,
    )
    for detection, error in zip(valid, errors, strict=True):
        detection.view_rmse_px = error

    new_camera_matrix, roi = cv2.getOptimalNewCameraMatrix(
        camera_matrix,
        dist_coeffs,
        analysis.target_image_size,
        0.0,
        analysis.target_image_size,
    )
    quality_status = "pass" if float(rms) <= RMS_PASS_THRESHOLD_PX else "review"
    rejected = [item for item in analysis.detections if not item.accepted]
    width, height = analysis.target_image_size
    payload: dict[str, object] = {
        "schema_version": 1,
        "calib_id": normalized_calib_id,
        "created_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "camera": metadata.to_dict(),
        "board": analysis.board_spec.to_dict(),
        "image_size": {"width_px": width, "height_px": height},
        "input_images": len(analysis.detections),
        "valid_images": len(valid),
        "rejected_images": len(rejected),
        "calibration_rms_px": float(rms),
        "quality": {
            "status": quality_status,
            "rms_pass_threshold_px": RMS_PASS_THRESHOLD_PX,
            "mean_view_rmse_px": float(np.mean(errors)),
            "max_view_rmse_px": float(np.max(errors)),
            "min_charuco_corners_per_image": analysis.min_corners,
        },
        "camera_matrix": camera_matrix.tolist(),
        "dist_coeffs": dist_coeffs.reshape(-1).tolist(),
        "distortion_model": "opencv_k1_k2_p1_p2_k3",
        "undistortion": {
            "alpha": 0.0,
            "new_camera_matrix": new_camera_matrix.tolist(),
            "valid_roi_xywh": [int(value) for value in roi],
        },
        "images": [item.row() for item in analysis.detections],
    }
    return CalibrationRun(analysis=analysis, payload=payload)


def calibrate_analysis(
    analysis: ImageAnalysis,
    metadata: CameraMetadata,
    calib_id: str,
    *,
    min_valid_images: int = MIN_VALID_IMAGES,
) -> CalibrationRun:
    started = stage_started = monotonic_ns()
    try:
        run = _calibrate_analysis_impl(
            analysis, metadata, calib_id, min_valid_images=min_valid_images
        )
    except BaseException as exc:
        status = "aborted" if isinstance(exc, (KeyboardInterrupt, SystemExit)) else "failed"
        exc.timing = _timing(started, stage_started, "camera_calibration", status)  # type: ignore[attr-defined]
        raise
    calculation_timing = _timing(started, stage_started, "camera_calibration", "success")
    analysis_timing = analysis.timing or {
        "unit": "s", "clock": "monotonic", "total_s": 0.0, "stages": []
    }
    serialized_stages = list(analysis_timing["stages"]) + list(calculation_timing["stages"])
    run.payload["timing"] = TimingReport(
        total_ms=(
            float(analysis_timing["total_s"]) + float(calculation_timing["total_s"])
        ) * 1000.0,
        stages=tuple(
            StageTiming(
                str(stage["name"]),
                stage["category"],
                stage["status"],
                float(stage["duration_s"]) * 1000.0,
            )
            for stage in serialized_stages
        ),
    ).to_dict()
    return run
