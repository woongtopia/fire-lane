from __future__ import annotations

import logging

from .models import CaptureMetadata, HomographyError, PoseTolerances, PoseValidation
from .timing import StageSpec, TimingRecorder, log_timing

DEFAULT_POSE_TOLERANCES = PoseTolerances()
LOGGER = logging.getLogger(__name__)
POSE_STAGES = (StageSpec("camera_pose_validation", "processing"),)


def _angle_difference_deg(reference: float, current: float) -> float:
    """Return the shortest unsigned angular difference in degrees."""
    return abs((current - reference + 180.0) % 360.0 - 180.0)


def _optional_difference(reference: float | None, current: float | None) -> float | None:
    if reference is None or current is None:
        return None
    return abs(current - reference)


def _optional_angle_difference(reference: float | None, current: float | None) -> float | None:
    if reference is None or current is None:
        return None
    return _angle_difference_deg(reference, current)


def validate_camera_pose(
    reference: CaptureMetadata,
    current: CaptureMetadata,
    *,
    tolerances: PoseTolerances = DEFAULT_POSE_TOLERANCES,
) -> PoseValidation:
    """Decide whether a saved H may be reused for the current capture pose."""
    recorder = TimingRecorder()
    try:
        with recorder.stage(POSE_STAGES[0]):
            differences = {
                "height_m": _optional_difference(
                    reference.camera_height_m, current.camera_height_m
                ),
                "pitch_deg": _optional_difference(reference.pitch_deg, current.pitch_deg),
                "roll_deg": _optional_angle_difference(reference.roll_deg, current.roll_deg),
                "yaw_deg": _optional_angle_difference(reference.yaw_deg, current.yaw_deg),
            }
            reasons: list[str] = []
            if current.session_id != reference.session_id:
                reasons.append(
                    f"촬영 세션이 다릅니다: 기준={reference.session_id}, 현재={current.session_id}"
                )
            if not current.input_masked:
                reasons.append("마스킹 완료가 확인되지 않은 입력에는 H를 적용할 수 없습니다.")
            if not current.tripod_locked:
                reasons.append("현재 촬영에서 삼각대 고정이 확인되지 않았습니다.")
            if reference.camera_height_m is not None and current.camera_height_m is None:
                reasons.append("현재 렌즈 중심 높이가 기록되지 않았습니다.")
            elif (
                differences["height_m"] is not None
                and differences["height_m"] > tolerances.height_m
            ):
                reasons.append(
                    f"렌즈 중심 높이 차가 허용값을 초과했습니다: "
                    f"{differences['height_m']:.3f}m > {tolerances.height_m:.3f}m"
                )
            for key, label in (
                ("pitch_deg", "pitch"),
                ("roll_deg", "roll"),
                ("yaw_deg", "yaw"),
            ):
                reference_value = getattr(reference, key)
                current_value = getattr(current, key)
                if reference_value is not None and current_value is None:
                    reasons.append(f"현재 {label} 값이 기록되지 않았습니다.")
                elif differences[key] is not None and differences[key] > getattr(
                    tolerances, key
                ):
                    reasons.append(
                        f"{label} 차가 허용값을 초과했습니다: "
                        f"{differences[key]:.3f}° > {getattr(tolerances, key):.3f}°"
                    )
    except (KeyboardInterrupt, SystemExit):
        timing = recorder.to_dict(POSE_STAGES)
        log_timing(LOGGER, operation="validate_camera_pose", outcome="aborted", timing=timing)
        raise
    except Exception as exc:
        timing = recorder.to_dict(POSE_STAGES)
        log_timing(LOGGER, operation="validate_camera_pose", outcome="failed", timing=timing)
        if isinstance(exc, HomographyError):
            exc.timing = timing
            raise
        raise HomographyError("카메라 자세 검증 중 오류가 발생했습니다.", timing=timing) from exc

    timing = recorder.to_dict(POSE_STAGES)
    log_timing(LOGGER, operation="validate_camera_pose", outcome="success", timing=timing)
    reusable = not reasons
    return PoseValidation(
        status="pass" if reusable else "reject",
        reusable=reusable,
        differences=differences,
        reasons=tuple(reasons),
        timing=timing,
    )
