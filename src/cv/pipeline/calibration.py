"""로컬 작업공간의 캘리브레이션 결과를 참조하는 연결 계층."""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import cv2
import numpy as np

from cv.paths import CALIBRATION_ARTIFACT_DIR

DEFAULT_CONFIG_PATH = Path(__file__).with_name("pipeline.json")


class CalibrationIntegrationError(ValueError):
    """캘리브레이션 설정 또는 입력 사진이 호환되지 않을 때 발생한다."""


@dataclass(frozen=True)
class CalibrationArtifact:
    profile_name: str
    path: Path
    payload: dict[str, Any]

    @property
    def image_size(self) -> tuple[int, int]:
        size = self.payload["image_size"]
        return int(size["width_px"]), int(size["height_px"])

    @property
    def camera_matrix(self) -> np.ndarray:
        return np.asarray(self.payload["camera_matrix"], dtype=np.float64)

    @property
    def dist_coeffs(self) -> np.ndarray:
        return np.asarray(self.payload["dist_coeffs"], dtype=np.float64)

    @property
    def new_camera_matrix(self) -> np.ndarray:
        matrix = self.payload.get("undistortion", {}).get("new_camera_matrix")
        if matrix is None:
            return self.camera_matrix
        return np.asarray(matrix, dtype=np.float64)


def _read_json(path: Path, label: str) -> dict[str, Any]:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise CalibrationIntegrationError(f"{label} 파일이 없습니다: {path}") from exc
    except json.JSONDecodeError as exc:
        raise CalibrationIntegrationError(f"{label} JSON 형식이 올바르지 않습니다: {path}") from exc


def _validate_artifact(profile: dict[str, Any], payload: dict[str, Any], path: Path) -> None:
    required = ("camera", "image_size", "camera_matrix", "dist_coeffs", "quality")
    missing = [key for key in required if key not in payload]
    if missing:
        raise CalibrationIntegrationError(
            f"캘리브레이션 JSON 필수 항목이 없습니다: {', '.join(missing)}"
        )

    if payload["quality"].get("status") != "pass":
        raise CalibrationIntegrationError(f"품질이 pass가 아닌 캘리브레이션입니다: {path}")

    expected = {
        "owner": profile["owner"],
        "device": profile["device"],
        "lens": profile["lens"],
        "capture_mode": profile["capture_mode"],
    }
    actual_camera = payload["camera"]
    mismatches = [
        f"{key}={actual_camera.get(key)!r} (설정값 {value!r})"
        for key, value in expected.items()
        if actual_camera.get(key) != value
    ]

    actual_size = payload["image_size"]
    if int(actual_size.get("width_px", -1)) != int(profile["width_px"]):
        mismatches.append("width_px 불일치")
    if int(actual_size.get("height_px", -1)) != int(profile["height_px"]):
        mismatches.append("height_px 불일치")

    if mismatches:
        raise CalibrationIntegrationError(
            "설정과 캘리브레이션 JSON이 일치하지 않습니다: " + "; ".join(mismatches)
        )


def load_active_calibration(
    config_path: str | Path = DEFAULT_CONFIG_PATH,
) -> CalibrationArtifact:
    """활성 프로필의 캘리브레이션 결과를 상대경로로 찾아 검증한다."""

    config_file = Path(config_path).resolve()
    config = _read_json(config_file, "파이프라인 설정")
    profile_name = config.get("active_calibration_profile")
    profiles = config.get("calibration_profiles", {})
    if not profile_name or profile_name not in profiles:
        raise CalibrationIntegrationError("활성 캘리브레이션 프로필을 찾을 수 없습니다.")

    profile = profiles[profile_name]
    artifact_name = profile.get("artifact_name")
    if artifact_name:
        artifact_path = (CALIBRATION_ARTIFACT_DIR / artifact_name).resolve()
    else:
        artifact_path = (config_file.parent / profile["artifact_path"]).resolve()
    payload = _read_json(artifact_path, "캘리브레이션")
    _validate_artifact(profile, payload, artifact_path)
    return CalibrationArtifact(profile_name, artifact_path, payload)


def undistort_image(
    image: np.ndarray,
    calibration: CalibrationArtifact,
) -> np.ndarray:
    """입력 크기를 확인하고 좌표계를 유지한 채 전체 사진의 왜곡을 보정한다."""

    if image is None or image.ndim not in (2, 3):
        raise CalibrationIntegrationError("유효한 이미지 배열이 필요합니다.")

    actual_size = (int(image.shape[1]), int(image.shape[0]))
    if actual_size != calibration.image_size:
        raise CalibrationIntegrationError(
            "입력 사진 해상도가 캘리브레이션과 다릅니다: "
            f"입력 {actual_size[0]}x{actual_size[1]}, "
            f"기준 {calibration.image_size[0]}x{calibration.image_size[1]}"
        )

    return cv2.undistort(
        image,
        calibration.camera_matrix,
        calibration.dist_coeffs,
        None,
        calibration.new_camera_matrix,
    )
