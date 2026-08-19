from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path
from typing import Any

import numpy as np


@dataclass(frozen=True)
class MeasurementConfig:
    """One-camera calibration and road-plane measurement settings."""

    camera_matrix: np.ndarray
    dist_coeffs: np.ndarray
    homography: np.ndarray
    image_size: tuple[int, int]
    output_size: tuple[int, int]
    meters_per_pixel: float
    reference_vehicle_width_m: float = 2.5

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> "MeasurementConfig":
        required = {
            "camera_matrix",
            "dist_coeffs",
            "homography",
            "image_size",
            "output_size",
            "meters_per_pixel",
        }
        missing = sorted(required - raw.keys())
        if missing:
            raise ValueError(f"측정 설정에 필수 항목이 없습니다: {', '.join(missing)}")

        camera_matrix = np.asarray(raw["camera_matrix"], dtype=np.float64)
        dist_coeffs = np.asarray(raw["dist_coeffs"], dtype=np.float64).reshape(-1)
        homography = np.asarray(raw["homography"], dtype=np.float64)
        image_size = tuple(int(v) for v in raw["image_size"])
        output_size = tuple(int(v) for v in raw["output_size"])
        meters_per_pixel = float(raw["meters_per_pixel"])
        reference_width = float(raw.get("reference_vehicle_width_m", 2.5))

        if camera_matrix.shape != (3, 3):
            raise ValueError("camera_matrix는 3x3 행렬이어야 합니다.")
        if homography.shape != (3, 3):
            raise ValueError("homography는 3x3 행렬이어야 합니다.")
        if len(image_size) != 2 or min(image_size) <= 0:
            raise ValueError("image_size는 [width, height] 형식이어야 합니다.")
        if len(output_size) != 2 or min(output_size) <= 0:
            raise ValueError("output_size는 [width, height] 형식이어야 합니다.")
        if meters_per_pixel <= 0 or reference_width <= 0:
            raise ValueError("meters_per_pixel과 기준 차량 폭은 양수여야 합니다.")

        return cls(
            camera_matrix=camera_matrix,
            dist_coeffs=dist_coeffs,
            homography=homography,
            image_size=(image_size[0], image_size[1]),
            output_size=(output_size[0], output_size[1]),
            meters_per_pixel=meters_per_pixel,
            reference_vehicle_width_m=reference_width,
        )

    @classmethod
    def from_json(cls, source: str | bytes | Path) -> "MeasurementConfig":
        if isinstance(source, Path):
            raw = json.loads(source.read_text(encoding="utf-8"))
        elif isinstance(source, bytes):
            raw = json.loads(source.decode("utf-8"))
        else:
            raw = json.loads(source)
        return cls.from_dict(raw)

    def scaled_camera_matrix(self, current_size: tuple[int, int]) -> np.ndarray:
        width, height = current_size
        calibration_width, calibration_height = self.image_size
        scale_x = width / calibration_width
        scale_y = height / calibration_height
        matrix = self.camera_matrix.copy()
        matrix[0, 0] *= scale_x
        matrix[0, 2] *= scale_x
        matrix[1, 1] *= scale_y
        matrix[1, 2] *= scale_y
        return matrix

    def homography_for_size(self, current_size: tuple[int, int]) -> np.ndarray:
        """Return H mapping the current-resolution image into configured BEV pixels."""
        width, height = current_size
        calibration_width, calibration_height = self.image_size
        current_to_calibration = np.array(
            [
                [calibration_width / width, 0.0, 0.0],
                [0.0, calibration_height / height, 0.0],
                [0.0, 0.0, 1.0],
            ],
            dtype=np.float64,
        )
        return self.homography @ current_to_calibration
