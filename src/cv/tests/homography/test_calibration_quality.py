from __future__ import annotations

import copy
import json

import pytest

from cv.homography import (
    HomographyError,
    load_calibration,
    validate_calibration_for_homography,
)


def _payload() -> dict[str, object]:
    return {
        "schema_version": 1,
        "calib_id": "field-calibration-001",
        "distortion_model": "opencv_k1_k2_p1_p2_k3",
        "camera": {
            "device": "iPhone 15",
            "lens": "1x main 26mm f/1.6",
            "capture_mode": "photo",
        },
        "image_size": {"width_px": 4284, "height_px": 5712},
        "camera_matrix": [[3000.0, 0.0, 2142.0], [0.0, 3000.0, 2856.0], [0.0, 0.0, 1.0]],
        "dist_coeffs": [0.0, 0.0, 0.0, 0.0, 0.0],
        "undistortion": {
            "new_camera_matrix": [
                [3000.0, 0.0, 2142.0],
                [0.0, 3000.0, 2856.0],
                [0.0, 0.0, 1.0],
            ],
            "valid_roi_xywh": [0, 0, 4284, 5712],
        },
        "valid_images": 10,
        "calibration_rms_px": 0.75,
        "quality": {
            "status": "pass",
            "rms_pass_threshold_px": 1.0,
            "mean_view_rmse_px": 0.7,
            "max_view_rmse_px": 1.5,
            "min_charuco_corners_per_image": 12,
        },
    }


def _load(payload: dict[str, object]):
    return load_calibration(json.dumps(payload).encode("utf-8"))


def test_loader_preserves_quality_without_approving_review() -> None:
    payload = _payload()
    payload["quality"]["status"] = "review"  # type: ignore[index]
    calibration = _load(payload)

    assert calibration.quality == payload["quality"]
    assert calibration.calibration_rms_px == 0.75
    assert calibration.valid_images == 10
    with pytest.raises(HomographyError, match="pass"):
        validate_calibration_for_homography(calibration)


def test_operational_validator_accepts_consistent_pass_quality() -> None:
    validate_calibration_for_homography(_load(_payload()))


@pytest.mark.parametrize(
    ("mutation", "message"),
    [
        (lambda payload: payload.pop("quality"), "quality"),
        (lambda payload: payload.update(calibration_rms_px=float("nan")), "calibration_rms_px"),
        (lambda payload: payload.update(valid_images=True), "valid_images"),
        (lambda payload: payload.update(valid_images=7), "at least 8"),
        (
            lambda payload: payload["quality"].update(rms_pass_threshold_px=0.9),  # type: ignore[union-attr]
            "project threshold",
        ),
        (
            lambda payload: payload["quality"].update(mean_view_rmse_px=-0.1),  # type: ignore[union-attr]
            "mean_view_rmse_px",
        ),
        (
            lambda payload: payload["quality"].update(min_charuco_corners_per_image=0),  # type: ignore[union-attr]
            "positive integer",
        ),
    ],
)
def test_operational_validator_rejects_missing_or_abnormal_quality(mutation, message) -> None:
    payload = copy.deepcopy(_payload())
    mutation(payload)
    with pytest.raises(HomographyError, match=message):
        validate_calibration_for_homography(_load(payload))


def test_operational_validator_rejects_pass_with_excessive_rms() -> None:
    payload = _payload()
    payload["calibration_rms_px"] = 99.0

    with pytest.raises(HomographyError, match="cannot exceed RMS"):
        validate_calibration_for_homography(_load(payload))


def test_loader_rejects_non_object_quality() -> None:
    payload = _payload()
    payload["quality"] = "pass"

    with pytest.raises(HomographyError, match="quality 정보는 객체"):
        _load(payload)
