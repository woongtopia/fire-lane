from __future__ import annotations

import math
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol

import numpy as np

from cv.perception._timing import (
    StageTiming,
    TimedPerceptionError,
    TimingReport,
    empty_timing,
    finish_timing,
    run_timed_step,
)
from cv.timing import monotonic_ns

COORDINATE_SPACE = "masked_reference_image_px"
Point = tuple[float, float]
BBox = tuple[float, float, float, float]
ObjectCategory = Literal["vehicle", "hard", "soft", "other"]

DEFAULT_CATEGORY_BY_TYPE: dict[str, ObjectCategory] = {
    "car": "vehicle",
    "truck": "vehicle",
    "bus": "vehicle",
    "motorcycle": "vehicle",
    "parked_car": "vehicle",
    "utility_pole": "hard",
    "pole": "hard",
    "bollard": "hard",
    "large_waste_container": "soft",
    "waste_container": "soft",
    "clothing_bin": "soft",
}


class ObstacleDetectionError(TimedPerceptionError):
    """장애물 탐지 입력 또는 모델 출력이 유효하지 않을 때 발생한다."""


class ObstaclePredictor(Protocol):
    """장애물 후보 mapping들의 iterable을 반환하는 모델 인터페이스."""

    def predict(self, image: np.ndarray) -> Iterable[Mapping[str, Any]]: ...


@dataclass(frozen=True)
class DetectionConfig:
    min_confidence: float = 0.35
    nms_iou_threshold: float = 0.5
    contact_bottom_fraction: float = 0.1
    allowed_object_types: frozenset[str] | None = None
    category_by_type: Mapping[str, ObjectCategory] = field(
        default_factory=lambda: dict(DEFAULT_CATEGORY_BY_TYPE)
    )

    def __post_init__(self) -> None:
        for name, value in (
            ("min_confidence", self.min_confidence),
            ("nms_iou_threshold", self.nms_iou_threshold),
            ("contact_bottom_fraction", self.contact_bottom_fraction),
        ):
            if not math.isfinite(value) or not 0.0 <= value <= 1.0:
                raise ObstacleDetectionError(f"{name} must be between 0 and 1.")
        invalid = set(self.category_by_type.values()) - {"vehicle", "hard", "soft", "other"}
        if invalid:
            raise ObstacleDetectionError("category_by_type contains an unsupported category.")


@dataclass(frozen=True)
class ObstacleDetection:
    object_id: str
    object_type: str
    category: ObjectCategory
    confidence: float
    bbox_px: BBox
    ground_contact_px: tuple[Point, Point]
    contact_source: Literal["instance_mask", "bbox_bottom"]

    def to_dict(self) -> dict[str, Any]:
        left, right = self.ground_contact_px
        return {
            "object_id": self.object_id,
            "object_type": self.object_type,
            "category": self.category,
            "confidence": self.confidence,
            "bbox_px": list(self.bbox_px),
            "ground_contact_px": {"left": list(left), "right": list(right)},
            "contact_source": self.contact_source,
        }


@dataclass(frozen=True)
class ObstacleDetectionResult:
    objects: tuple[ObstacleDetection, ...]
    status: Literal["ok", "uncertain", "failed"]
    reason_code: str
    confidence: float | None
    image_size_px: tuple[int, int]
    ignored: tuple[Mapping[str, Any], ...] = ()
    metadata: Mapping[str, Any] = field(default_factory=dict)
    timing: TimingReport = field(default_factory=empty_timing)

    def to_dict(self) -> dict[str, Any]:
        width, height = self.image_size_px
        return {
            "status": self.status,
            "reason_code": self.reason_code,
            "confidence": self.confidence,
            "coordinate_space": COORDINATE_SPACE,
            "image_size_px": {"width": width, "height": height},
            "objects": [item.to_dict() for item in self.objects],
            "ignored": [dict(item) for item in self.ignored],
            "metadata": dict(self.metadata),
            "timing": self.timing.to_dict(),
        }


def _validate_image(image: np.ndarray) -> tuple[int, int]:
    if not isinstance(image, np.ndarray) or image.ndim not in {2, 3}:
        raise ObstacleDetectionError("image must be a numpy array with shape HxW or HxWxC.")
    height, width = image.shape[:2]
    if height < 1 or width < 1:
        raise ObstacleDetectionError("image cannot be empty.")
    if image.ndim == 3 and image.shape[2] not in {1, 3, 4}:
        raise ObstacleDetectionError("image channels must be 1, 3, or 4.")
    return width, height


def _call_predictor(
    predictor: ObstaclePredictor | Callable[[np.ndarray], Any], image: np.ndarray
) -> Any:
    if hasattr(predictor, "predict"):
        return predictor.predict(image)  # type: ignore[union-attr]
    if callable(predictor):
        return predictor(image)
    raise ObstacleDetectionError("predictor must be callable or provide predict(image).")


def _finite_bbox(value: Any, width: int, height: int) -> BBox:
    try:
        bbox = tuple(float(item) for item in value)
    except (TypeError, ValueError) as exc:
        raise ObstacleDetectionError("bbox_px must contain four numeric values.") from exc
    if len(bbox) != 4 or not all(math.isfinite(item) for item in bbox):
        raise ObstacleDetectionError("bbox_px must be finite [x1, y1, x2, y2].")
    x1, y1, x2, y2 = bbox
    if x1 > x2 or y1 > y2:
        raise ObstacleDetectionError("bbox_px coordinates are reversed.")
    x1 = min(max(x1, 0.0), float(width - 1))
    x2 = min(max(x2, 0.0), float(width - 1))
    y1 = min(max(y1, 0.0), float(height - 1))
    y2 = min(max(y2, 0.0), float(height - 1))
    if x2 <= x1 or y2 <= y1:
        raise ObstacleDetectionError("bbox_px is outside the reference image or has zero area.")
    return x1, y1, x2, y2


def _mask_contact(mask_value: Any, bbox: BBox, image_shape: tuple[int, int], fraction: float) -> tuple[Point, Point] | None:
    if mask_value is None:
        return None
    mask = np.asarray(mask_value, dtype=bool)
    if mask.shape != image_shape:
        raise ObstacleDetectionError("instance_mask must match the reference image size.")
    y_indices, x_indices = np.nonzero(mask)
    if not x_indices.size:
        return None
    x1, y1, x2, y2 = bbox
    inside = (
        (x_indices >= math.floor(x1))
        & (x_indices <= math.ceil(x2))
        & (y_indices >= math.floor(y1))
        & (y_indices <= math.ceil(y2))
    )
    x_indices = x_indices[inside]
    y_indices = y_indices[inside]
    if not x_indices.size:
        return None
    cutoff = float(np.quantile(y_indices, max(0.0, 1.0 - fraction)))
    bottom = y_indices >= cutoff
    bottom_x = x_indices[bottom]
    bottom_y = y_indices[bottom]
    left_x, right_x = int(bottom_x.min()), int(bottom_x.max())
    left_y = int(bottom_y[bottom_x == left_x].max())
    right_y = int(bottom_y[bottom_x == right_x].max())
    return (float(left_x), float(left_y)), (float(right_x), float(right_y))


def _iou(first: BBox, second: BBox) -> float:
    left = max(first[0], second[0])
    top = max(first[1], second[1])
    right = min(first[2], second[2])
    bottom = min(first[3], second[3])
    intersection = max(0.0, right - left) * max(0.0, bottom - top)
    first_area = (first[2] - first[0]) * (first[3] - first[1])
    second_area = (second[2] - second[0]) * (second[3] - second[1])
    union = first_area + second_area - intersection
    return intersection / union if union > 0.0 else 0.0


def _non_maximum_suppression(
    detections: Sequence[ObstacleDetection], threshold: float
) -> tuple[ObstacleDetection, ...]:
    kept: list[ObstacleDetection] = []
    for candidate in sorted(detections, key=lambda item: item.confidence, reverse=True):
        if all(
            candidate.object_type != accepted.object_type
            or _iou(candidate.bbox_px, accepted.bbox_px) <= threshold
            for accepted in kept
        ):
            kept.append(candidate)
    return tuple(kept)


def _normalize_detections(
    raw: Any,
    width: int,
    height: int,
    config: DetectionConfig,
) -> tuple[tuple[ObstacleDetection, ...], tuple[Mapping[str, Any], ...]]:
    if isinstance(raw, Mapping):
        raw = raw.get("objects", raw.get("detections"))
    if raw is None or isinstance(raw, (str, bytes, Mapping)):
        raise ObstacleDetectionError("predictor output must be an iterable of detection mappings.")
    try:
        records = list(raw)
    except TypeError as exc:
        raise ObstacleDetectionError(
            "predictor output must be an iterable of detection mappings."
        ) from exc

    accepted: list[ObstacleDetection] = []
    ignored: list[Mapping[str, Any]] = []
    for index, record in enumerate(records, start=1):
        if not isinstance(record, Mapping):
            raise ObstacleDetectionError("each detection must be a mapping.")
        object_type = str(record.get("object_type", record.get("class_name", ""))).strip().lower()
        if not object_type:
            raise ObstacleDetectionError("each detection requires object_type or class_name.")
        try:
            confidence = float(record["confidence"])
        except (KeyError, TypeError, ValueError) as exc:
            raise ObstacleDetectionError("each detection requires numeric confidence.") from exc
        if not math.isfinite(confidence) or not 0.0 <= confidence <= 1.0:
            raise ObstacleDetectionError("detection confidence must be between 0 and 1.")
        if confidence < config.min_confidence:
            ignored.append(
                {
                    "source_index": index - 1,
                    "object_type": object_type,
                    "confidence": confidence,
                    "reason_code": "below_confidence_threshold",
                }
            )
            continue
        if config.allowed_object_types is not None and object_type not in config.allowed_object_types:
            ignored.append(
                {
                    "source_index": index - 1,
                    "object_type": object_type,
                    "confidence": confidence,
                    "reason_code": "unsupported_object_type",
                }
            )
            continue
        bbox = _finite_bbox(record.get("bbox_px", record.get("bbox")), width, height)
        category_raw = str(
            record.get("category", config.category_by_type.get(object_type, "other"))
        ).lower()
        if category_raw not in {"vehicle", "hard", "soft", "other"}:
            raise ObstacleDetectionError("category must be vehicle, hard, soft, or other.")
        contact = _mask_contact(
            record.get("instance_mask"), bbox, (height, width), config.contact_bottom_fraction
        )
        if contact is None:
            contact = ((bbox[0], bbox[3]), (bbox[2], bbox[3]))
            source: Literal["instance_mask", "bbox_bottom"] = "bbox_bottom"
        else:
            source = "instance_mask"
        object_id = str(record.get("object_id", f"obj-{index:03d}")).strip()
        if not object_id:
            raise ObstacleDetectionError("object_id cannot be empty.")
        accepted.append(
            ObstacleDetection(
                object_id=object_id,
                object_type=object_type,
                category=category_raw,  # type: ignore[arg-type]
                confidence=confidence,
                bbox_px=bbox,
                ground_contact_px=contact,
                contact_source=source,
            )
        )
    return _non_maximum_suppression(accepted, config.nms_iou_threshold), tuple(ignored)


def detect_obstacles(
    image: np.ndarray,
    predictor: ObstaclePredictor | Callable[[np.ndarray], Any],
    config: DetectionConfig | None = None,
) -> ObstacleDetectionResult:
    """탐지 모델 출력을 기준 원본의 bbox·접지점 픽셀 좌표로 정규화한다.

    모델 파일은 저장소에서 관리하지 않는다. 인스턴스 마스크가 있으면 하단 윤곽을
    접지 구간으로 사용하고, 없으면 보수적으로 bbox 하단 좌우점을 사용한다.
    """

    total_started_ns = monotonic_ns()
    stages: list[StageTiming] = []
    try:
        settings = config or DetectionConfig()
        width, height = run_timed_step(
            stages,
            name="obstacle_input_validation",
            category="processing",
            action=lambda: _validate_image(image),
        )

        def infer() -> Any:
            try:
                return _call_predictor(predictor, image)
            except ObstacleDetectionError:
                raise
            except Exception as exc:
                raise ObstacleDetectionError(
                    f"obstacle predictor failed: {type(exc).__name__}"
                ) from exc

        raw = run_timed_step(
            stages,
            name="obstacle_model_inference",
            category="inference",
            action=infer,
        )
        objects, ignored = run_timed_step(
            stages,
            name="obstacle_postprocessing",
            category="processing",
            action=lambda: _normalize_detections(raw, width, height, settings),
        )
    except ObstacleDetectionError as exc:
        exc.attach_timing(finish_timing(total_started_ns, stages))
        raise
    except BaseException as exc:
        exc.timing = finish_timing(total_started_ns, stages)
        raise

    confidence = min((item.confidence for item in objects), default=None)
    reason_code = "obstacles_detected" if objects else "no_obstacles_above_threshold"
    return ObstacleDetectionResult(
        objects=objects,
        status="ok",
        reason_code=reason_code,
        confidence=confidence,
        image_size_px=(width, height),
        ignored=ignored,
        metadata={
            "min_confidence": settings.min_confidence,
            "nms_iou_threshold": settings.nms_iou_threshold,
            "ground_contact_policy": "instance_mask_bottom_or_bbox_bottom",
        },
        timing=finish_timing(total_started_ns, stages),
    )
