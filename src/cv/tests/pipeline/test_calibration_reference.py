from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np
import pytest

import cv.pipeline.calibration as calibration_module
from cv.pipeline import (
    CalibrationIntegrationError,
    load_active_calibration,
    undistort_image,
)


@pytest.fixture
def synthetic_active_calibration(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> tuple[str, dict[str, Any], Path, dict[str, Any]]:
    """실측값이 아닌, 활성 설정 연결만 검증하는 결정적 합성 artifact를 만든다."""

    config = json.loads(
        calibration_module.DEFAULT_CONFIG_PATH.read_text(encoding="utf-8")
    )
    profile_name = config["active_calibration_profile"]
    profile = config["calibration_profiles"][profile_name]
    width = int(profile["width_px"])
    height = int(profile["height_px"])
    camera_matrix = [
        [2000.0, 0.0, width / 2.0],
        [0.0, 2000.0, height / 2.0],
        [0.0, 0.0, 1.0],
    ]
    payload: dict[str, Any] = {
        "schema_version": 1,
        "calib_id": "synthetic-ci-active-calibration",
        "camera": {
            "owner": profile["owner"],
            "device": profile["device"],
            "lens": profile["lens"],
            "capture_mode": profile["capture_mode"],
        },
        "image_size": {"width_px": width, "height_px": height},
        "valid_images": 20,
        "calibration_rms_px": 0.3,
        "quality": {
            "status": "pass",
            "rms_pass_threshold_px": 1.0,
            "mean_view_rmse_px": 0.2,
            "max_view_rmse_px": 0.4,
            "min_charuco_corners_per_image": 6,
        },
        "camera_matrix": camera_matrix,
        "dist_coeffs": [0.0, 0.0, 0.0, 0.0, 0.0],
        "distortion_model": "opencv_k1_k2_p1_p2_k3",
        "undistortion": {
            "alpha": 0.0,
            "new_camera_matrix": camera_matrix,
            "valid_roi_xywh": [0, 0, width, height],
        },
    }

    artifact_dir = tmp_path / "artifacts" / "calibration"
    artifact_dir.mkdir(parents=True)
    artifact_path = artifact_dir / profile["artifact_name"]
    artifact_path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    monkeypatch.setattr(
        calibration_module,
        "CALIBRATION_ARTIFACT_DIR",
        artifact_dir,
    )
    return profile_name, profile, artifact_path, payload


def test_active_calibration_loads_configured_synthetic_artifact(
    synthetic_active_calibration: tuple[str, dict[str, Any], Path, dict[str, Any]],
) -> None:
    profile_name, profile, artifact_path, payload = synthetic_active_calibration

    calibration = load_active_calibration()

    assert calibration.profile_name == profile_name
    assert calibration.path == artifact_path.resolve()
    assert calibration.path.name == profile["artifact_name"]
    assert calibration.image_size == (profile["width_px"], profile["height_px"])
    assert calibration.payload == payload
    assert calibration.payload["quality"]["status"] == "pass"
    assert calibration.payload["calib_id"].startswith("synthetic-ci-")


def test_wrong_image_size_is_rejected_before_undistortion(
    synthetic_active_calibration: tuple[str, dict[str, Any], Path, dict[str, Any]],
) -> None:
    calibration = load_active_calibration()
    wrong_size_image = np.zeros((1080, 1920, 3), dtype=np.uint8)

    with pytest.raises(CalibrationIntegrationError, match="해상도"):
        undistort_image(wrong_size_image, calibration)


def test_missing_configured_calibration_artifact_is_rejected(
    synthetic_active_calibration: tuple[str, dict[str, Any], Path, dict[str, Any]],
) -> None:
    _, _, artifact_path, _ = synthetic_active_calibration
    artifact_path.unlink()

    with pytest.raises(CalibrationIntegrationError, match="캘리브레이션 파일이 없습니다"):
        load_active_calibration()
