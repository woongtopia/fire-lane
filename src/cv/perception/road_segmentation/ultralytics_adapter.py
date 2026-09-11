from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

import numpy as np

from .core import RoadSegmentationError


def _as_numpy(value: Any) -> np.ndarray:
    for method in ("detach", "cpu"):
        if hasattr(value, method):
            value = getattr(value, method)()
    if hasattr(value, "numpy"):
        value = value.numpy()
    return np.asarray(value)


def _resize_nearest(array: np.ndarray, shape: tuple[int, int]) -> np.ndarray:
    if array.shape == shape:
        return array
    source_height, source_width = array.shape
    target_height, target_width = shape
    rows = np.minimum(
        (np.arange(target_height) * source_height // target_height), source_height - 1
    )
    columns = np.minimum(
        (np.arange(target_width) * source_width // target_width), source_width - 1
    )
    return array[rows[:, None], columns[None, :]]


def _restore_letterboxed_mask(mask: np.ndarray, shape: tuple[int, int]) -> np.ndarray:
    """Ultralytics 추론 크기의 마스크를 입력 이미지 좌표로 복원한다."""

    if mask.shape == shape:
        return mask
    mask_height, mask_width = mask.shape
    target_height, target_width = shape
    gain = min(mask_height / target_height, mask_width / target_width)
    pad_width = (mask_width - target_width * gain) / 2
    pad_height = (mask_height - target_height * gain) / 2
    top = max(0, int(round(pad_height - 0.1)))
    bottom = min(mask_height, int(round(mask_height - pad_height + 0.1)))
    left = max(0, int(round(pad_width - 0.1)))
    right = min(mask_width, int(round(mask_width - pad_width + 0.1)))
    cropped = mask[top:bottom, left:right]
    if cropped.size == 0:
        raise RoadSegmentationError("Ultralytics mask padding produced an empty crop.")
    return _resize_nearest(cropped, shape)


def _class_name(names: Mapping[int, str] | Sequence[str], class_id: int) -> str:
    if isinstance(names, Mapping):
        return str(names.get(class_id, class_id)).strip().lower()
    return str(names[class_id]).strip().lower() if 0 <= class_id < len(names) else str(class_id)


@dataclass
class UltralyticsRoadPredictor:
    """외부에서 주입한 Ultralytics 세그멘테이션 모델을 도로 확률 인터페이스로 변환한다."""

    model: Any
    road_class_names: frozenset[str] = frozenset(
        {"road", "drivable", "drivable_area", "drivable area"}
    )
    road_class_ids: frozenset[int] | None = None

    def predict(self, image: np.ndarray) -> dict[str, Any]:
        results = self.model.predict(source=image, verbose=False)
        if not results:
            raise RoadSegmentationError("Ultralytics returned no result.")
        result = results[0]
        if getattr(result, "masks", None) is None or getattr(result, "boxes", None) is None:
            raise RoadSegmentationError("Ultralytics road model must return masks and boxes.")
        masks = _as_numpy(result.masks.data)
        class_ids = _as_numpy(result.boxes.cls).astype(int).reshape(-1)
        confidences = _as_numpy(result.boxes.conf).astype(float).reshape(-1)
        if masks.ndim != 3 or len(masks) != len(class_ids) or len(class_ids) != len(confidences):
            raise RoadSegmentationError("Ultralytics mask, class, and confidence counts differ.")
        names = getattr(result, "names", getattr(self.model, "names", {}))
        selected = [
            index
            for index, class_id in enumerate(class_ids)
            if (
                class_id in self.road_class_ids
                if self.road_class_ids is not None
                else _class_name(names, int(class_id)) in self.road_class_names
            )
        ]
        if not selected:
            return {
                "road_probability": np.zeros(image.shape[:2], dtype=np.float32),
                "confidence": 0.0,
                "metadata": {"adapter": "ultralytics", "selected_instances": 0},
            }
        combined = np.max(masks[selected].astype(np.float32), axis=0)
        combined = _restore_letterboxed_mask(combined, image.shape[:2])
        return {
            "road_probability": combined,
            "confidence": float(np.mean(confidences[selected])),
            "metadata": {
                "adapter": "ultralytics",
                "selected_instances": len(selected),
            },
        }
