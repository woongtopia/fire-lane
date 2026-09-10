from __future__ import annotations

import json
import logging
from collections.abc import Sequence
from typing import Any

import cv2
import numpy as np

from .core import transform_points, undistort_pixel_points
from .io import validate_calibration_for_homography
from .models import (
    CalibrationData,
    CaptureMetadata,
    HomographyApplication,
    HomographyArtifact,
    HomographyCompatibility,
    HomographyError,
    PoseTolerances,
)
from .pose import DEFAULT_POSE_TOLERANCES, validate_camera_pose
from .timing import StageSpec, TimingRecorder, log_timing

LOGGER = logging.getLogger(__name__)

COMPATIBILITY_STAGES = (
    StageSpec("artifact_validation", "processing"),
    StageSpec("camera_pose_validation", "processing"),
    StageSpec("calibration_compatibility", "processing"),
)
APPLICATION_STAGES = (
    StageSpec("compatibility_validation", "processing"),
    StageSpec("point_input_validation", "processing"),
    StageSpec("point_undistortion", "processing"),
    StageSpec("valid_region_check", "processing"),
    StageSpec("homography_application", "processing"),
)


def load_homography(data: bytes | dict[str, Any]) -> HomographyArtifact:
    """Load and structurally validate an H artifact before application."""
    if isinstance(data, bytes):
        try:
            payload = json.loads(data.decode("utf-8-sig"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise HomographyError("H JSON을 읽을 수 없습니다.") from exc
    else:
        payload = data
    return HomographyArtifact.from_dict(payload)


def _inside_polygon(points: np.ndarray, polygon: np.ndarray) -> np.ndarray:
    contour = np.asarray(polygon, dtype=np.float32).reshape(-1, 1, 2)
    return np.asarray(
        [cv2.pointPolygonTest(contour, tuple(map(float, point)), False) >= 0 for point in points],
        dtype=bool,
    )


def validate_homography_compatibility(
    artifact: HomographyArtifact | dict[str, Any],
    calibration: CalibrationData,
    current_capture: CaptureMetadata,
    *,
    tolerances: PoseTolerances = DEFAULT_POSE_TOLERANCES,
) -> HomographyCompatibility:
    """H 적용 전에 캘리브레이션, 촬영 세션과 선택 자세 정보를 검사한다."""
    recorder = TimingRecorder()
    try:
        with recorder.stage(COMPATIBILITY_STAGES[0]):
            if isinstance(artifact, dict):
                artifact = HomographyArtifact.from_dict(artifact)
            if not isinstance(artifact, HomographyArtifact):
                raise HomographyError("H 결과 형식이 올바르지 않습니다.")

        with recorder.stage(COMPATIBILITY_STAGES[1]):
            pose_validation = validate_camera_pose(
                artifact.capture,
                current_capture,
                tolerances=tolerances,
            )

        with recorder.stage(COMPATIBILITY_STAGES[2]):
            validate_calibration_for_homography(calibration)
            checks = {
                "calib_id": calibration.calib_id == artifact.calib_id,
                "image_size": calibration.image_size == artifact.image_size,
                "camera_device": True,
                "camera_lens": True,
                "capture_mode": True,
                "camera_pose": pose_validation.reusable,
            }
            reasons = list(pose_validation.reasons)
            if not checks["calib_id"]:
                reasons.append(
                    f"H와 캘리브레이션 ID가 다릅니다: H={artifact.calib_id}, "
                    f"현재={calibration.calib_id}"
                )
            if not checks["image_size"]:
                reasons.append(
                    "H 입력 해상도와 캘리브레이션 해상도가 다릅니다: "
                    f"H={artifact.image_size[0]}x{artifact.image_size[1]}, "
                    f"현재={calibration.image_size[0]}x{calibration.image_size[1]}"
                )

            metadata_fields = (
                ("device", "camera_device", "카메라 기기"),
                ("lens", "camera_lens", "렌즈"),
                ("capture_mode", "capture_mode", "촬영 모드"),
            )
            for field_name, check_name, label in metadata_fields:
                reference = artifact.calibration_camera_metadata.get(field_name)
                current = calibration.camera_metadata.get(field_name)
                if reference is not None:
                    checks[check_name] = reference == current
                    if not checks[check_name]:
                        reasons.append(f"{label} 정보가 다릅니다: H={reference}, 현재={current}")
    except (KeyboardInterrupt, SystemExit):
        timing = recorder.to_dict(COMPATIBILITY_STAGES)
        log_timing(
            LOGGER,
            operation="validate_homography_compatibility",
            outcome="aborted",
            timing=timing,
        )
        raise
    except Exception as exc:
        timing = recorder.to_dict(COMPATIBILITY_STAGES)
        log_timing(
            LOGGER,
            operation="validate_homography_compatibility",
            outcome="failed",
            timing=timing,
        )
        if isinstance(exc, HomographyError):
            exc.timing = timing
            raise
        raise HomographyError("H 호환성 검증 중 오류가 발생했습니다.", timing=timing) from exc

    timing = recorder.to_dict(COMPATIBILITY_STAGES)
    log_timing(
        LOGGER,
        operation="validate_homography_compatibility",
        outcome="success",
        timing=timing,
    )
    reusable = all(checks.values())
    return HomographyCompatibility(
        status="pass" if reusable else "reject",
        reusable=reusable,
        checks=checks,
        reasons=tuple(reasons),
        pose_validation=pose_validation,
        timing=timing,
    )


def apply_homography(
    points_xy: Sequence[Sequence[float]],
    artifact: HomographyArtifact | dict[str, Any],
    calibration: CalibrationData,
    current_capture: CaptureMetadata,
    *,
    points_are_undistorted: bool = False,
    tolerances: PoseTolerances = DEFAULT_POSE_TOLERANCES,
    enforce_valid_region: bool = True,
) -> HomographyApplication:
    """Undistort required original pixels once, validate pose, then apply H."""
    recorder = TimingRecorder()
    try:
        with recorder.stage(APPLICATION_STAGES[0]):
            compatibility = validate_homography_compatibility(
                artifact,
                calibration,
                current_capture,
                tolerances=tolerances,
            )
            if isinstance(artifact, dict):
                artifact = HomographyArtifact.from_dict(artifact)
            if not compatibility.reusable:
                raise HomographyError("기존 H 재사용 불가: " + " / ".join(compatibility.reasons))

        with recorder.stage(APPLICATION_STAGES[1]):
            points = np.asarray(points_xy, dtype=np.float64)
            if points.ndim != 2 or points.shape[1] != 2 or len(points) == 0:
                raise HomographyError(
                    "적용할 좌표는 비어 있지 않은 [[x, y], ...] 형식이어야 합니다."
                )
            if not np.isfinite(points).all():
                raise HomographyError("적용할 좌표에는 유한한 값만 사용할 수 있습니다.")
            width, height = artifact.image_size
            if np.any(points[:, 0] < 0) or np.any(points[:, 0] >= width):
                raise HomographyError("입력 x 좌표가 원본 이미지 너비 범위를 벗어났습니다.")
            if np.any(points[:, 1] < 0) or np.any(points[:, 1] >= height):
                raise HomographyError("입력 y 좌표가 원본 이미지 높이 범위를 벗어났습니다.")

        if points_are_undistorted:
            recorder.skip(APPLICATION_STAGES[2])
            corrected = points.astype(np.float32)
        else:
            with recorder.stage(APPLICATION_STAGES[2]):
                corrected = undistort_pixel_points(points, calibration)

        with recorder.stage(APPLICATION_STAGES[3]):
            inside = _inside_polygon(corrected, artifact.valid_pixel_polygon)
            if enforce_valid_region and not bool(np.all(inside)):
                outside_indices = np.flatnonzero(~inside).tolist()
                raise HomographyError(
                    f"H 기준점 유효 영역 밖의 좌표가 있습니다: index={outside_indices}"
                )

        with recorder.stage(APPLICATION_STAGES[4]):
            ground = transform_points(corrected, artifact.matrix)
            if not np.isfinite(ground).all():
                raise HomographyError("H 적용 결과에 유한하지 않은 지면 좌표가 생겼습니다.")
    except (KeyboardInterrupt, SystemExit):
        timing = recorder.to_dict(APPLICATION_STAGES)
        log_timing(LOGGER, operation="apply_homography", outcome="aborted", timing=timing)
        raise
    except Exception as exc:
        timing = recorder.to_dict(APPLICATION_STAGES)
        log_timing(LOGGER, operation="apply_homography", outcome="failed", timing=timing)
        if isinstance(exc, HomographyError):
            exc.timing = timing
            raise
        raise HomographyError("H 적용 중 오류가 발생했습니다.", timing=timing) from exc

    timing = recorder.to_dict(APPLICATION_STAGES)
    log_timing(LOGGER, operation="apply_homography", outcome="success", timing=timing)
    return HomographyApplication(
        input_points_px=points,
        undistorted_points_px=corrected,
        ground_points_m=ground,
        inside_valid_region=inside,
        pose_validation=compatibility.pose_validation,
        timing=timing,
    )
