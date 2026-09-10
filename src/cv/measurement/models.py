from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Literal

Point = tuple[float, float]
ObjectCategory = Literal["vehicle", "hard", "soft", "other"]
GeometrySource = Literal["detected", "registered_static"]
QualityStatus = Literal["ok", "low", "invalid"]


class WidthJudgmentError(ValueError):
    """Raised when width-judgment input is missing or geometrically invalid."""

    def __init__(self, message: str, *, timing: dict[str, Any] | None = None):
        super().__init__(message)
        self.timing = timing


def _finite_point(value: Any, field_name: str) -> Point:
    try:
        point = tuple(float(item) for item in value)
    except (TypeError, ValueError) as exc:
        raise WidthJudgmentError(f"{field_name} must be a two-number coordinate.") from exc
    if len(point) != 2 or not all(math.isfinite(item) for item in point):
        raise WidthJudgmentError(f"{field_name} must be a finite [x, y] coordinate.")
    return point[0], point[1]


def _point_list(value: Any, field_name: str) -> tuple[Point, ...]:
    if not isinstance(value, (list, tuple)) or len(value) < 2:
        raise WidthJudgmentError(f"{field_name} must contain at least two coordinates.")
    return tuple(_finite_point(point, field_name) for point in value)


@dataclass(frozen=True)
class DetectedObstacle:
    object_id: str
    object_type: str
    category: ObjectCategory
    geometry_source: GeometrySource
    bbox_px: tuple[float, float, float, float] | None
    confidence: float
    ground_contact_px: tuple[Point, Point] | None
    ground_contact: tuple[Point, Point] | None
    ground_footprint: tuple[Point, ...] | None

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> DetectedObstacle:
        try:
            object_id = str(payload["object_id"]).strip()
            object_type = str(payload["object_type"]).strip()
            category = str(payload.get("category", "other")).strip().lower()
            geometry_source = str(payload.get("geometry_source", "detected")).strip().lower()
        except (KeyError, TypeError, ValueError) as exc:
            raise WidthJudgmentError("An obstacle record is missing a required field.") from exc

        if not object_id or not object_type:
            raise WidthJudgmentError("object_id and object_type cannot be empty.")
        if category not in {"vehicle", "hard", "soft", "other"}:
            raise WidthJudgmentError(
                "category must be one of vehicle, hard, soft, or other."
            )
        if geometry_source not in {"detected", "registered_static"}:
            raise WidthJudgmentError(
                "geometry_source must be detected or registered_static."
            )

        bbox = None
        px_points = None
        if geometry_source == "detected":
            try:
                bbox = tuple(float(item) for item in payload["bbox_px"])
                px = payload["ground_contact_px"]
                px_points = (
                    _finite_point(px["left"], "ground_contact_px.left"),
                    _finite_point(px["right"], "ground_contact_px.right"),
                )
            except (KeyError, TypeError, ValueError) as exc:
                raise WidthJudgmentError(
                    "A detected obstacle requires bbox_px and ground_contact_px."
                ) from exc
            if len(bbox) != 4 or not all(math.isfinite(item) for item in bbox):
                raise WidthJudgmentError("bbox_px must be a finite [x1, y1, x2, y2].")
            if bbox[0] > bbox[2] or bbox[1] > bbox[3]:
                raise WidthJudgmentError("bbox_px coordinates are reversed.")

        confidence_raw = payload.get("confidence", 1.0 if geometry_source == "registered_static" else None)
        try:
            confidence = float(confidence_raw)
        except (TypeError, ValueError) as exc:
            raise WidthJudgmentError("confidence is required and must be numeric.") from exc
        if not math.isfinite(confidence) or not 0.0 <= confidence <= 1.0:
            raise WidthJudgmentError("confidence must be between 0 and 1.")

        ground_contact = None
        ground_footprint = None
        if payload.get("ground_contact_ground") is not None:
            ground = payload["ground_contact_ground"]
            try:
                ground_contact = (
                    _finite_point(ground["left"], "ground_contact_ground.left"),
                    _finite_point(ground["right"], "ground_contact_ground.right"),
                )
            except (KeyError, TypeError) as exc:
                raise WidthJudgmentError(
                    "ground_contact_ground requires left and right coordinates."
                ) from exc
        if payload.get("ground_footprint_ground") is not None:
            footprint = payload["ground_footprint_ground"]
            if not isinstance(footprint, (list, tuple)) or len(footprint) < 3:
                raise WidthJudgmentError(
                    "ground_footprint_ground must contain at least three coordinates."
                )
            ground_footprint = tuple(
                _finite_point(point, "ground_footprint_ground") for point in footprint
            )
            closed = ground_footprint + (ground_footprint[0],)
            area_twice = abs(
                sum(
                    start[0] * end[1] - end[0] * start[1]
                    for start, end in zip(closed, closed[1:], strict=False)
                )
            )
            if area_twice <= 1e-12:
                raise WidthJudgmentError(
                    "ground_footprint_ground must form a non-zero-area polygon."
                )
        if (ground_contact is None) == (ground_footprint is None):
            raise WidthJudgmentError(
                "Provide exactly one of ground_contact_ground or ground_footprint_ground."
            )

        return cls(
            object_id=object_id,
            object_type=object_type,
            category=category,  # type: ignore[arg-type]
            geometry_source=geometry_source,  # type: ignore[arg-type]
            bbox_px=None if bbox is None else (bbox[0], bbox[1], bbox[2], bbox[3]),
            confidence=confidence,
            ground_contact_px=px_points,
            ground_contact=ground_contact,
            ground_footprint=ground_footprint,
        )


@dataclass(frozen=True)
class JudgmentConfig:
    required_width: float | None
    section_interval: float
    min_detection_confidence: float
    station_merge_tolerance: float
    params_ver: str

    @classmethod
    def from_dict(cls, payload: dict[str, Any] | None) -> JudgmentConfig:
        payload = payload or {}
        raw_required = payload.get("required_width")
        try:
            required = None if raw_required is None else float(raw_required)
            interval = float(payload.get("section_interval", 0.5))
            confidence = float(payload.get("min_detection_confidence", 0.0))
            merge_tolerance = float(payload.get("station_merge_tolerance", 0.0))
            params_ver = str(payload.get("params_ver", "width-v1")).strip()
        except (TypeError, ValueError) as exc:
            raise WidthJudgmentError("config contains a non-numeric setting.") from exc

        if required is not None and (not math.isfinite(required) or required <= 0):
            raise WidthJudgmentError("required_width must be positive or null.")
        if not math.isfinite(interval) or interval <= 0:
            raise WidthJudgmentError("section_interval must be positive.")
        if not 0.0 <= confidence <= 1.0:
            raise WidthJudgmentError("min_detection_confidence must be between 0 and 1.")
        if not math.isfinite(merge_tolerance) or merge_tolerance < 0:
            raise WidthJudgmentError("station_merge_tolerance cannot be negative.")
        if not params_ver:
            raise WidthJudgmentError("params_ver cannot be empty.")
        return cls(required, interval, confidence, merge_tolerance, params_ver)


@dataclass(frozen=True)
class WidthJudgmentInput:
    left_boundary: tuple[Point, ...]
    right_boundary: tuple[Point, ...]
    objects: tuple[DetectedObstacle, ...]
    coordinate_unit: Literal["m", "mm"]
    config: JudgmentConfig
    bearing_deg: float | None = None
    calib_id: str | None = None
    h_id: str | None = None
    quality_status: QualityStatus = "ok"
    quality_reason_codes: tuple[str, ...] = ()

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> WidthJudgmentInput:
        try:
            unit = str(payload["coordinate_unit"]).strip().lower()
            objects_raw = payload.get("objects", [])
        except (KeyError, TypeError) as exc:
            raise WidthJudgmentError("coordinate_unit is required.") from exc
        if unit not in {"m", "mm"}:
            raise WidthJudgmentError("coordinate_unit must be m or mm.")
        if not isinstance(objects_raw, list):
            raise WidthJudgmentError("objects must be a list.")
        bearing_raw = payload.get("bearing_deg")
        try:
            bearing = None if bearing_raw is None else float(bearing_raw)
        except (TypeError, ValueError) as exc:
            raise WidthJudgmentError("bearing_deg must be numeric or omitted.") from exc
        if bearing is not None and not math.isfinite(bearing):
            raise WidthJudgmentError("bearing_deg must be finite.")

        quality_status = str(payload.get("quality_status", "ok")).strip().lower()
        if quality_status not in {"ok", "low", "invalid"}:
            raise WidthJudgmentError("quality_status must be ok, low, or invalid.")
        quality_reasons_raw = payload.get("quality_reason_codes", [])
        if not isinstance(quality_reasons_raw, list):
            raise WidthJudgmentError("quality_reason_codes must be a list.")
        quality_reasons = tuple(str(item).strip() for item in quality_reasons_raw)
        if any(not item for item in quality_reasons):
            raise WidthJudgmentError("quality_reason_codes cannot contain an empty value.")

        return cls(
            left_boundary=_point_list(payload.get("left_boundary_ground"), "left_boundary_ground"),
            right_boundary=_point_list(payload.get("right_boundary_ground"), "right_boundary_ground"),
            objects=tuple(DetectedObstacle.from_dict(item) for item in objects_raw),
            coordinate_unit=unit,  # type: ignore[arg-type]
            config=JudgmentConfig.from_dict(payload.get("config")),
            bearing_deg=bearing,
            calib_id=(str(payload["calib_id"]) if payload.get("calib_id") is not None else None),
            h_id=(str(payload["h_id"]) if payload.get("h_id") is not None else None),
            quality_status=quality_status,  # type: ignore[arg-type]
            quality_reason_codes=quality_reasons,
        )
