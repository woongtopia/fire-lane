from __future__ import annotations

import math
from collections import deque
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol

import numpy as np

from cv.perception._timing import (
    StageTiming,
    TimedPerceptionError,
    TimingReport,
    empty_timing,
    finish_timing,
    replace_last_status,
    run_timed_step,
)
from cv.timing import monotonic_ns

COORDINATE_SPACE = "masked_reference_image_px"


class RoadSegmentationError(TimedPerceptionError):
    """도로 분할 입력 또는 예측 결과가 유효하지 않을 때 발생한다."""


class RoadProbabilityPredictor(Protocol):
    """기준 원본과 같은 크기의 도로 확률 맵을 반환하는 모델 인터페이스."""

    def predict(self, image: np.ndarray) -> Any: ...


@dataclass(frozen=True)
class RoadSegmentationConfig:
    threshold: float = 0.5
    min_confidence: float = 0.55
    min_area_ratio: float = 0.01
    keep_largest_component: bool = True

    def __post_init__(self) -> None:
        for name, value in (
            ("threshold", self.threshold),
            ("min_confidence", self.min_confidence),
            ("min_area_ratio", self.min_area_ratio),
        ):
            if not math.isfinite(value) or not 0.0 <= value <= 1.0:
                raise RoadSegmentationError(f"{name} must be between 0 and 1.")


@dataclass(frozen=True)
class RoadSegmentationResult:
    road_mask: np.ndarray
    status: Literal["ok", "uncertain", "failed"]
    reason_code: str
    confidence: float
    image_size_px: tuple[int, int]
    area_ratio: float
    metadata: Mapping[str, Any] = field(default_factory=dict)
    timing: TimingReport = field(default_factory=empty_timing)

    def to_dict(self) -> dict[str, Any]:
        """통합 파이프라인에서 사용할 내부 전달 형식으로 변환한다."""

        width, height = self.image_size_px
        return {
            "status": self.status,
            "reason_code": self.reason_code,
            "confidence": self.confidence,
            "coordinate_space": COORDINATE_SPACE,
            "image_size_px": {"width": width, "height": height},
            "road_mask": self.road_mask,
            "area_ratio": self.area_ratio,
            "metadata": dict(self.metadata),
            "timing": self.timing.to_dict(),
        }


def _validate_image(image: np.ndarray) -> tuple[int, int]:
    if not isinstance(image, np.ndarray):
        raise RoadSegmentationError("image must be a numpy array.")
    if image.ndim not in {2, 3}:
        raise RoadSegmentationError("image must have shape HxW or HxWxC.")
    height, width = image.shape[:2]
    if height < 1 or width < 1:
        raise RoadSegmentationError("image cannot be empty.")
    if image.ndim == 3 and image.shape[2] not in {1, 3, 4}:
        raise RoadSegmentationError("image channels must be 1, 3, or 4.")
    if not np.issubdtype(image.dtype, np.number) and image.dtype != np.bool_:
        raise RoadSegmentationError("image must contain numeric pixels.")
    return width, height


def _call_predictor(
    predictor: RoadProbabilityPredictor | Callable[[np.ndarray], Any], image: np.ndarray
) -> Any:
    if hasattr(predictor, "predict"):
        return predictor.predict(image)  # type: ignore[union-attr]
    if callable(predictor):
        return predictor(image)
    raise RoadSegmentationError("predictor must be callable or provide predict(image).")


def _prediction_array(prediction: Any) -> tuple[np.ndarray, float | None, dict[str, Any]]:
    reported_confidence: float | None = None
    metadata: dict[str, Any] = {}
    raw = prediction
    if isinstance(prediction, Mapping):
        if "road_probability" in prediction:
            raw = prediction["road_probability"]
        elif "road_mask" in prediction:
            raw = prediction["road_mask"]
        else:
            raise RoadSegmentationError(
                "prediction mapping must contain road_probability or road_mask."
            )
        if prediction.get("confidence") is not None:
            try:
                reported_confidence = float(prediction["confidence"])
            except (TypeError, ValueError) as exc:
                raise RoadSegmentationError("prediction confidence must be numeric.") from exc
            if not math.isfinite(reported_confidence) or not 0.0 <= reported_confidence <= 1.0:
                raise RoadSegmentationError("prediction confidence must be between 0 and 1.")
        raw_metadata = prediction.get("metadata", {})
        if isinstance(raw_metadata, Mapping):
            metadata = dict(raw_metadata)

    array = np.asarray(raw)
    if array.ndim == 3 and array.shape[-1] == 1:
        array = array[..., 0]
    if array.ndim != 2:
        raise RoadSegmentationError("road prediction must have shape HxW or HxWx1.")
    if array.dtype != np.bool_:
        if not np.issubdtype(array.dtype, np.number):
            raise RoadSegmentationError("road prediction must be boolean or numeric.")
        array = array.astype(np.float64, copy=False)
        if not np.isfinite(array).all():
            raise RoadSegmentationError("road prediction contains NaN or infinity.")
        if np.any((array < 0.0) | (array > 1.0)):
            raise RoadSegmentationError("road probability values must be between 0 and 1.")
    return array, reported_confidence, metadata


def largest_connected_component(mask: np.ndarray) -> np.ndarray:
    """4-연결 기준으로 가장 큰 도로 후보 영역만 남긴다."""

    binary = np.asarray(mask, dtype=bool)
    if binary.ndim != 2:
        raise RoadSegmentationError("mask must have shape HxW.")
    # 실사용 4K 프레임은 OpenCV 경로로 처리한다. OpenCV가 없는 최소 테스트
    # 환경에서도 계약 검증을 할 수 있도록 아래에 순수 numpy/Python 대체 경로를 둔다.
    try:
        import cv2
    except ImportError:
        cv2 = None
    if cv2 is not None:
        label_count, labels, stats, _ = cv2.connectedComponentsWithStats(
            binary.astype(np.uint8), connectivity=4
        )
        if label_count <= 1:
            return np.zeros_like(binary, dtype=bool)
        largest_label = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
        return labels == largest_label

    height, width = binary.shape
    visited = np.zeros_like(binary, dtype=bool)
    largest: list[tuple[int, int]] = []

    for start_y, start_x in np.argwhere(binary):
        y, x = int(start_y), int(start_x)
        if visited[y, x]:
            continue
        visited[y, x] = True
        queue: deque[tuple[int, int]] = deque([(y, x)])
        component: list[tuple[int, int]] = []
        while queue:
            current_y, current_x = queue.popleft()
            component.append((current_y, current_x))
            for next_y, next_x in (
                (current_y - 1, current_x),
                (current_y + 1, current_x),
                (current_y, current_x - 1),
                (current_y, current_x + 1),
            ):
                if (
                    0 <= next_y < height
                    and 0 <= next_x < width
                    and binary[next_y, next_x]
                    and not visited[next_y, next_x]
                ):
                    visited[next_y, next_x] = True
                    queue.append((next_y, next_x))
        if len(component) > len(largest):
            largest = component

    result = np.zeros_like(binary, dtype=bool)
    if largest:
        rows, columns = zip(*largest, strict=True)
        result[np.asarray(rows), np.asarray(columns)] = True
    return result


def _estimated_confidence(probability: np.ndarray, mask: np.ndarray) -> float:
    if probability.dtype == np.bool_:
        return 1.0
    road_scores = probability[mask]
    background_scores = 1.0 - probability[~mask]
    parts = [scores for scores in (road_scores, background_scores) if scores.size]
    return float(np.mean([float(scores.mean()) for scores in parts])) if parts else 0.0


def segment_road(
    image: np.ndarray,
    predictor: RoadProbabilityPredictor | Callable[[np.ndarray], Any],
    config: RoadSegmentationConfig | None = None,
) -> RoadSegmentationResult:
    """도로 확률 모델을 실행해 기준 원본과 같은 크기의 ``road_mask``를 만든다.

    모델 가중치는 이 패키지에서 관리하지 않는다. 호출자는 ``predict(image)`` 또는
    callable 인터페이스로 HxW 확률 맵(0~1)이나 bool 마스크를 제공해야 한다.
    """

    total_started_ns = monotonic_ns()
    stages: list[StageTiming] = []
    try:
        settings = config or RoadSegmentationConfig()
        width, height = run_timed_step(
            stages,
            name="road_input_validation",
            category="processing",
            action=lambda: _validate_image(image),
        )
        def infer() -> tuple[np.ndarray, float | None, dict[str, Any]]:
            try:
                raw_prediction = _call_predictor(predictor, image)
                return _prediction_array(raw_prediction)
            except RoadSegmentationError:
                raise
            except Exception as exc:
                raise RoadSegmentationError(
                    f"road predictor failed: {type(exc).__name__}"
                ) from exc

        probability, reported_confidence, metadata = run_timed_step(
            stages,
            name="road_model_inference",
            category="inference",
            action=infer,
        )

        def postprocess() -> tuple[
            np.ndarray,
            float,
            float,
            Literal["ok", "uncertain", "failed"],
            str,
        ]:
            if probability.shape != (height, width):
                raise RoadSegmentationError(
                    "road prediction shape must match the masked reference image."
                )
            mask = (
                probability.copy()
                if probability.dtype == np.bool_
                else probability >= settings.threshold
            )
            if settings.keep_largest_component:
                mask = largest_connected_component(mask)
            else:
                mask = np.asarray(mask, dtype=bool).copy()
            area_ratio = float(mask.mean())
            confidence = (
                reported_confidence
                if reported_confidence is not None
                else _estimated_confidence(probability, mask)
            )
            if not mask.any():
                status: Literal["ok", "uncertain", "failed"] = "failed"
                reason_code = "road_area_not_found"
                confidence = 0.0
            elif area_ratio < settings.min_area_ratio:
                status = "uncertain"
                reason_code = "road_area_too_small"
            elif confidence < settings.min_confidence:
                status = "uncertain"
                reason_code = "low_segmentation_confidence"
            else:
                status = "ok"
                reason_code = "road_segmented"
            mask.setflags(write=False)
            return mask, area_ratio, confidence, status, reason_code

        mask, area_ratio, confidence, status, reason_code = run_timed_step(
            stages,
            name="road_postprocessing",
            category="processing",
            action=postprocess,
        )
        if status == "failed":
            replace_last_status(stages, "failed")
        metadata.update(
            {
                "threshold": settings.threshold,
                "keep_largest_component": settings.keep_largest_component,
            }
        )
    except RoadSegmentationError as exc:
        exc.attach_timing(finish_timing(total_started_ns, stages))
        raise
    except BaseException as exc:
        exc.timing = finish_timing(total_started_ns, stages)
        raise

    timing = finish_timing(total_started_ns, stages)
    return RoadSegmentationResult(
        road_mask=mask,
        status=status,
        reason_code=reason_code,
        confidence=confidence,
        image_size_px=(width, height),
        area_ratio=area_ratio,
        metadata=metadata,
        timing=timing,
    )
