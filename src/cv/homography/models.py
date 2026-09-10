from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Any

import numpy as np


class HomographyError(ValueError):
    """Raised when homography input is missing or geometrically invalid."""

    def __init__(self, message: str, *, timing: dict[str, Any] | None = None):
        super().__init__(message)
        self.timing = timing


@dataclass(frozen=True)
class CalibrationData:
    calib_id: str
    camera_matrix: np.ndarray
    dist_coeffs: np.ndarray
    image_size: tuple[int, int]
    camera_metadata: dict[str, Any] = field(default_factory=dict)
    quality: dict[str, Any] | None = None
    calibration_rms_px: Any = None
    valid_images: Any = None
    source_payload: dict[str, Any] | None = field(default=None, repr=False, compare=False)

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
        camera_metadata = payload.get("camera", {})
        if camera_metadata is None:
            camera_metadata = {}
        if not isinstance(camera_metadata, dict):
            raise HomographyError("캘리브레이션 camera 정보는 객체여야 합니다.")
        quality = payload.get("quality")
        if quality is not None and not isinstance(quality, dict):
            raise HomographyError("캘리브레이션 quality 정보는 객체여야 합니다.")
        return cls(
            calib_id,
            camera_matrix,
            dist_coeffs,
            image_size,
            dict(camera_metadata),
            None if quality is None else dict(quality),
            payload.get("calibration_rms_px"),
            payload.get("valid_images"),
            dict(payload),
        )


_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_POSE_SOURCES = {"measured", "sensor", "manual", "unknown", "test", "not_applicable"}


@dataclass(frozen=True)
class CaptureMetadata:
    """H가 유효한 촬영 세션과 삼각대 자세를 기록한다."""

    session_id: str
    camera_height_m: float | None
    pitch_deg: float | None
    roll_deg: float | None
    yaw_deg: float | None
    pose_source: str
    input_masked: bool
    tripod_locked: bool

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> CaptureMetadata:
        if not isinstance(payload, dict):
            raise HomographyError("촬영 자세 정보는 객체여야 합니다.")
        try:
            session_id = str(payload["session_id"]).strip()
            camera_height_m = cls._optional_float(payload.get("camera_height_m"))
            pitch_deg = cls._optional_float(payload.get("pitch_deg"))
            roll_deg = cls._optional_float(payload.get("roll_deg"))
            yaw_deg = cls._optional_float(payload.get("yaw_deg"))
            pose_source = str(payload.get("pose_source", "not_applicable")).strip().lower()
            input_masked = payload["input_masked"]
            tripod_locked = payload["tripod_locked"]
        except (KeyError, TypeError, ValueError) as exc:
            raise HomographyError("촬영 세션·높이·각도 정보가 올바르지 않습니다.") from exc

        if not _SESSION_ID_RE.fullmatch(session_id):
            raise HomographyError(
                "session_id는 영문·숫자로 시작하고 영문·숫자·점·밑줄·하이픈만 사용해야 합니다."
            )
        values = tuple(
            value
            for value in (camera_height_m, pitch_deg, roll_deg, yaw_deg)
            if value is not None
        )
        if not all(math.isfinite(value) for value in values):
            raise HomographyError("카메라 높이와 각도는 유한한 값이어야 합니다.")
        if camera_height_m is not None and camera_height_m <= 0:
            raise HomographyError("카메라 렌즈 중심 높이는 0m보다 커야 합니다.")
        if pitch_deg is not None and not -90.0 <= pitch_deg <= 90.0:
            raise HomographyError("pitch_deg는 -90도 이상 90도 이하여야 합니다.")
        if (roll_deg is not None and not -180.0 <= roll_deg <= 180.0) or (
            yaw_deg is not None and not -180.0 <= yaw_deg <= 180.0
        ):
            raise HomographyError("roll_deg와 yaw_deg는 -180도 이상 180도 이하여야 합니다.")
        if pose_source not in _POSE_SOURCES:
            raise HomographyError(
                "pose_source 값이 지원 목록에 없습니다."
            )
        if type(input_masked) is not bool or type(tripod_locked) is not bool:
            raise HomographyError("input_masked와 tripod_locked는 true 또는 false여야 합니다.")
        return cls(
            session_id=session_id,
            camera_height_m=camera_height_m,
            pitch_deg=pitch_deg,
            roll_deg=roll_deg,
            yaw_deg=yaw_deg,
            pose_source=pose_source,
            input_masked=input_masked,
            tripod_locked=tripod_locked,
        )

    @staticmethod
    def _optional_float(value: Any) -> float | None:
        if value is None:
            return None
        return float(value)

    @classmethod
    def one_time_session(
        cls,
        session_id: str,
        *,
        input_masked: bool,
        tripod_locked: bool,
    ) -> CaptureMetadata:
        """자세 수치를 사용하지 않는 일회성 ArUco 촬영 정보를 만든다."""
        return cls.from_dict(
            {
                "session_id": session_id,
                "camera_height_m": None,
                "pitch_deg": None,
                "roll_deg": None,
                "yaw_deg": None,
                "pose_source": "not_applicable",
                "input_masked": input_masked,
                "tripod_locked": tripod_locked,
            }
        )

    @classmethod
    def test_fixture(cls, session_id: str = "test-synthetic-session") -> CaptureMetadata:
        return cls(
            session_id=session_id,
            camera_height_m=1.8,
            pitch_deg=20.0,
            roll_deg=0.0,
            yaw_deg=0.0,
            pose_source="test",
            input_masked=True,
            tripod_locked=True,
        )

    def to_dict(self) -> dict[str, object]:
        return {
            "session_id": self.session_id,
            "camera_height_m": self.camera_height_m,
            "pitch_deg": self.pitch_deg,
            "roll_deg": self.roll_deg,
            "yaw_deg": self.yaw_deg,
            "pose_source": self.pose_source,
            "input_masked": self.input_masked,
            "tripod_locked": self.tripod_locked,
        }


@dataclass(frozen=True)
class PoseTolerances:
    height_m: float = 0.03
    pitch_deg: float = 0.2
    roll_deg: float = 0.5
    yaw_deg: float = 1.0

    def __post_init__(self) -> None:
        values = (self.height_m, self.pitch_deg, self.roll_deg, self.yaw_deg)
        if not all(math.isfinite(value) and value >= 0 for value in values):
            raise HomographyError("자세 허용 오차는 0 이상의 유한한 값이어야 합니다.")

    def to_dict(self) -> dict[str, float]:
        return {
            "height_m": self.height_m,
            "pitch_deg": self.pitch_deg,
            "roll_deg": self.roll_deg,
            "yaw_deg": self.yaw_deg,
        }


@dataclass(frozen=True)
class PoseValidation:
    status: str
    reusable: bool
    differences: dict[str, float | None]
    reasons: tuple[str, ...]
    timing: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, object]:
        return {
            "status": self.status,
            "reusable": self.reusable,
            "differences": dict(self.differences),
            "reasons": list(self.reasons),
            "timing": dict(self.timing),
        }


@dataclass(frozen=True)
class HomographyApplication:
    input_points_px: np.ndarray
    undistorted_points_px: np.ndarray
    ground_points_m: np.ndarray
    inside_valid_region: np.ndarray
    pose_validation: PoseValidation
    timing: dict[str, Any]

    def to_dict(self) -> dict[str, object]:
        return {
            "input_points_px": self.input_points_px.tolist(),
            "undistorted_points_px": self.undistorted_points_px.tolist(),
            "ground_points_m": self.ground_points_m.tolist(),
            "inside_valid_region": self.inside_valid_region.tolist(),
            "pose_validation": self.pose_validation.to_dict(),
            "timing": dict(self.timing),
        }


@dataclass(frozen=True)
class HomographyCompatibility:
    """저장된 H와 현재 캘리브레이션·촬영 상태의 호환성 결과."""

    status: str
    reusable: bool
    checks: dict[str, bool]
    reasons: tuple[str, ...]
    pose_validation: PoseValidation
    timing: dict[str, Any]

    def to_dict(self) -> dict[str, object]:
        return {
            "status": self.status,
            "reusable": self.reusable,
            "checks": dict(self.checks),
            "reasons": list(self.reasons),
            "pose_validation": self.pose_validation.to_dict(),
            "timing": dict(self.timing),
        }


@dataclass(frozen=True)
class HomographyArtifact:
    schema_version: int
    h_id: str
    calib_id: str
    image_size: tuple[int, int]
    matrix: np.ndarray
    inverse: np.ndarray
    capture: CaptureMetadata
    calibration_camera_metadata: dict[str, Any]
    valid_pixel_polygon: np.ndarray
    coordinate_unit: str
    coordinate_domain: str
    test_only: bool

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> HomographyArtifact:
        if not isinstance(payload, dict):
            raise HomographyError("H JSON의 최상위 값은 객체여야 합니다.")
        try:
            schema_version = int(payload["schema_version"])
            h_id = str(payload["h_id"]).strip()
            calib_id = str(payload["calib_id"]).strip()
            image_size = (
                int(payload["image_size"]["width_px"]),
                int(payload["image_size"]["height_px"]),
            )
            matrix = np.asarray(payload["h_matrix"], dtype=np.float64)
            inverse = np.asarray(payload["h_inverse"], dtype=np.float64)
            coordinate_unit = str(payload["coordinate_unit"])
            coordinate_domain = str(payload["coordinate_domain"])
            capture = CaptureMetadata.from_dict(payload["capture"])
            calibration_payload = payload.get("calibration", {})
            if not isinstance(calibration_payload, dict):
                raise TypeError
            calibration_camera_metadata = calibration_payload.get("camera", {})
            if not isinstance(calibration_camera_metadata, dict):
                raise TypeError
            valid_region = payload["valid_region"]
            valid_pixel_polygon = np.asarray(
                valid_region["undistorted_pixel_polygon"], dtype=np.float64
            )
        except (KeyError, TypeError, ValueError) as exc:
            raise HomographyError("H JSON 필수 필드가 없거나 형식이 올바르지 않습니다.") from exc

        if schema_version < 2:
            raise HomographyError("촬영 세션·유효영역이 없는 구형 H JSON은 안전하게 적용할 수 없습니다.")
        if not h_id or not calib_id:
            raise HomographyError("H JSON에는 h_id와 calib_id가 필요합니다.")
        if image_size[0] <= 0 or image_size[1] <= 0:
            raise HomographyError("H JSON의 image_size가 올바르지 않습니다.")
        if matrix.shape != (3, 3) or inverse.shape != (3, 3):
            raise HomographyError("h_matrix와 h_inverse는 3x3 행렬이어야 합니다.")
        if not np.isfinite(matrix).all() or not np.isfinite(inverse).all():
            raise HomographyError("H 행렬에는 유한한 값만 있어야 합니다.")
        if abs(float(np.linalg.det(matrix))) < 1e-12:
            raise HomographyError("h_matrix가 역행렬을 가질 수 없습니다.")
        identity = matrix @ inverse
        identity /= identity[2, 2]
        if not np.allclose(identity, np.eye(3), atol=1e-6):
            raise HomographyError("h_matrix와 h_inverse가 서로 역행렬이 아닙니다.")
        if coordinate_unit != "m":
            raise HomographyError("현재 H 적용은 실제 지면 단위 m만 지원합니다.")
        allowed_domains = {
            "undistorted_pixel_to_ground_meter",
            "undistorted_pixel_to_dummy_ground_meter",
        }
        if coordinate_domain not in allowed_domains:
            raise HomographyError("H 좌표 방향은 왜곡 보정 픽셀 → 지면 미터여야 합니다.")
        if valid_pixel_polygon.ndim != 2 or valid_pixel_polygon.shape[1] != 2:
            raise HomographyError("유효 픽셀 폴리곤은 [[x, y], ...] 형식이어야 합니다.")
        if len(valid_pixel_polygon) < 3 or not np.isfinite(valid_pixel_polygon).all():
            raise HomographyError("유효 픽셀 폴리곤에는 유한한 점이 3개 이상 필요합니다.")
        return cls(
            schema_version=schema_version,
            h_id=h_id,
            calib_id=calib_id,
            image_size=image_size,
            matrix=matrix,
            inverse=inverse,
            capture=capture,
            calibration_camera_metadata=dict(calibration_camera_metadata),
            valid_pixel_polygon=valid_pixel_polygon,
            coordinate_unit=coordinate_unit,
            coordinate_domain=coordinate_domain,
            test_only=bool(payload.get("test_only", False)),
        )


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
                raise HomographyError(
                    "각 마커에는 정수 id와 center_m [x, y]가 필요합니다."
                ) from exc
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
