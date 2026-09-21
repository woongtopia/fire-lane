from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

import numpy as np

from .core import ObstacleDetectionError


def _as_numpy(value: Any) -> np.ndarray:
    for method in ("detach", "cpu"):
        if hasattr(value, method):
            value = getattr(value, method)()
    if hasattr(value, "numpy"):
        value = value.numpy()
    return np.asarray(value)


def _class_name(names: Mapping[int, str] | Sequence[str], class_id: int) -> str:
    if isinstance(names, Mapping):
        return str(names.get(class_id, class_id)).strip().lower()
    return str(names[class_id]).strip().lower() if 0 <= class_id < len(names) else str(class_id)


def _resize_nearest(mask: np.ndarray, shape: tuple[int, int]) -> np.ndarray:
    if mask.shape == shape:
        return mask
    source_height, source_width = mask.shape
    target_height, target_width = shape
    rows = np.minimum(
        (np.arange(target_height) * source_height // target_height), source_height - 1
    )
    columns = np.minimum(
        (np.arange(target_width) * source_width // target_width), source_width - 1
    )
    return mask[rows[:, None], columns[None, :]]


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
        raise ObstacleDetectionError("Ultralytics mask padding produced an empty crop.")
    return _resize_nearest(cropped, shape)


@dataclass
class UltralyticsObstaclePredictor:
    """외부 Ultralytics 탐지/세그멘테이션 모델 출력을 내부 후보 형식으로 변환한다."""

    model: Any

    def predict(self, image: np.ndarray) -> list[dict[str, Any]]:
        results = self.model.predict(source=image, verbose=False)
        if not results:
            raise ObstacleDetectionError("Ultralytics returned no result.")
        result = results[0]
        boxes = getattr(result, "boxes", None)
        if boxes is None:
            raise ObstacleDetectionError("Ultralytics obstacle model must return boxes.")
        xyxy = _as_numpy(boxes.xyxy).astype(float)
        class_ids = _as_numpy(boxes.cls).astype(int).reshape(-1)
        confidences = _as_numpy(boxes.conf).astype(float).reshape(-1)
        if xyxy.ndim != 2 or xyxy.shape[1] != 4:
            raise ObstacleDetectionError("Ultralytics xyxy must have shape Nx4.")
        if len(xyxy) != len(class_ids) or len(class_ids) != len(confidences):
            raise ObstacleDetectionError("Ultralytics box, class, and confidence counts differ.")
        names = getattr(result, "names", getattr(self.model, "names", {}))
        masks_value = getattr(getattr(result, "masks", None), "data", None)
        masks = None if masks_value is None else _as_numpy(masks_value)
        if masks is not None and (masks.ndim != 3 or len(masks) != len(xyxy)):
            raise ObstacleDetectionError("Ultralytics mask and box counts differ.")

        records: list[dict[str, Any]] = []
        for index, (bbox, class_id, confidence) in enumerate(
            zip(xyxy, class_ids, confidences, strict=True), start=1
        ):
            record: dict[str, Any] = {
                "object_id": f"obj-{index:03d}",
                "object_type": _class_name(names, int(class_id)),
                "confidence": float(confidence),
                "bbox_px": bbox.tolist(),
            }
            if masks is not None:
                record["instance_mask"] = _restore_letterboxed_mask(
                    masks[index - 1], image.shape[:2]
                ) >= 0.5
            records.append(record)
        return records
