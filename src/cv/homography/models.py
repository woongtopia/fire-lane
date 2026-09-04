from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

import numpy as np


class HomographyError(ValueError):
    """Raised when homography input is missing or geometrically invalid."""


@dataclass(frozen=True)
class CalibrationData:
    calib_id: str
    camera_matrix: np.ndarray
    dist_coeffs: np.ndarray
    image_size: tuple[int, int]

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> CalibrationData:
        try:
            calib_id = str(payload["calib_id"])
            camera_matrix = np.asarray(payload["camera_matrix"], dtype=np.float64)
            dist_coeffs = np.asarray(payload["dist_coeffs"], dtype=np.float64).reshape(-1)
            image_size = (
                int(payload["image_size"]["width_px"]),
                int(payload["image_size"]["height_px"]),
            )
        except (KeyError, TypeError, ValueError) as exc:
            raise HomographyError("캘리브레이션 JSON 형식이 올바르지 않습니다.") from exc

        if not calib_id.strip():
            raise HomographyError("캘리브레이션 JSON에 calib_id가 없습니다.")
        if camera_matrix.shape != (3, 3) or not np.isfinite(camera_matrix).all():
            raise HomographyError("camera_matrix는 유한한 3x3 행렬이어야 합니다.")
        if dist_coeffs.size < 4 or not np.isfinite(dist_coeffs).all():
            raise HomographyError("dist_coeffs에는 최소 4개의 유한한 값이 필요합니다.")
        if image_size[0] <= 0 or image_size[1] <= 0:
            raise HomographyError("캘리브레이션 image_size가 올바르지 않습니다.")
        return cls(calib_id, camera_matrix, dist_coeffs, image_size)


@dataclass(frozen=True)
class MarkerReference:
    marker_id: int
    center_m: tuple[float, float]


@dataclass(frozen=True)
class MarkerLayout:
    layout_id: str
    dictionary_name: str
    markers: tuple[MarkerReference, ...]
    description: str = ""

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> MarkerLayout:
        try:
            layout_id = str(payload["layout_id"]).strip()
            dictionary_name = str(payload.get("dictionary", "DICT_4X4_50")).strip()
            raw_markers = payload["markers"]
        except (KeyError, TypeError) as exc:
            raise HomographyError("마커 레이아웃 JSON 형식이 올바르지 않습니다.") from exc

        if not layout_id:
            raise HomographyError("레이아웃 JSON에 layout_id가 필요합니다.")
        if not isinstance(raw_markers, list):
            raise HomographyError("markers는 마커 목록이어야 합니다.")

        markers: list[MarkerReference] = []
        seen_ids: set[int] = set()
        for item in raw_markers:
            try:
                marker_id = int(item["id"])
                center = tuple(float(value) for value in item["center_m"])
            except (KeyError, TypeError, ValueError) as exc:
                raise HomographyError("각 마커에는 정수 id와 center_m [x, y]가 필요합니다.") from exc
            if marker_id < 0 or marker_id in seen_ids:
                raise HomographyError("마커 ID는 중복되지 않는 0 이상의 정수여야 합니다.")
            if len(center) != 2 or not all(math.isfinite(value) for value in center):
                raise HomographyError("center_m은 유한한 [x, y] 좌표여야 합니다.")
            markers.append(MarkerReference(marker_id, (center[0], center[1])))
            seen_ids.add(marker_id)

        if len(markers) < 4:
            raise HomographyError("자동 호모그래피에는 서로 다른 마커가 최소 4개 필요합니다.")
        points = np.asarray([marker.center_m for marker in markers], dtype=np.float32)
        if np.linalg.matrix_rank(points - points.mean(axis=0)) < 2:
            raise HomographyError("마커 지면 좌표가 한 직선 위에 있으면 안 됩니다.")
        return cls(
            layout_id=layout_id,
            dictionary_name=dictionary_name,
            markers=tuple(markers),
            description=str(payload.get("description", "")),
        )

    @property
    def centers_by_id(self) -> dict[int, tuple[float, float]]:
        return {marker.marker_id: marker.center_m for marker in self.markers}

