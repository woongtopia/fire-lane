from __future__ import annotations

from functools import lru_cache

import cv2
import numpy as np
from PIL import Image

from .geometry import Detection


ROAD_MODEL = "nvidia/segformer-b0-finetuned-cityscapes-1024-1024"
# Hugging Face's verified safetensors conversion for the model above. The main
# revision only provides pytorch_model.bin, which Transformers correctly blocks
# on torch<2.6 because of CVE-2025-32434.
ROAD_MODEL_SAFE_REVISION = "a8df754056355c08d3d8c9c4f5b5988e4bd2f676"
OBJECT_MODEL = "yolov8s-worldv2.pt"

OBJECT_CLASSES = [
    "car",
    "utility pole",
    "large garbage container",
    "clothing donation bin",
]

KOREAN_LABELS = {
    "car": "자동차",
    "utility pole": "전봇대",
    "large garbage container": "대형 쓰레기 컨테이너",
    "clothing donation bin": "의류 수거함",
}


@lru_cache(maxsize=1)
def _load_road_model():
    import torch
    from huggingface_hub import hf_hub_download
    from safetensors.torch import load_file
    from transformers import AutoConfig, AutoImageProcessor, AutoModelForSemanticSegmentation

    processor = AutoImageProcessor.from_pretrained(ROAD_MODEL, use_fast=False)
    config = AutoConfig.from_pretrained(ROAD_MODEL)
    weights_path = hf_hub_download(
        repo_id=ROAD_MODEL,
        filename="model.safetensors",
        revision=ROAD_MODEL_SAFE_REVISION,
    )
    model = AutoModelForSemanticSegmentation.from_config(config)
    model.load_state_dict(load_file(weights_path, device="cpu"), strict=True)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    model.to(device).eval()
    return processor, model, device


@lru_cache(maxsize=1)
def _load_object_model():
    from ultralytics import YOLO

    model = YOLO(OBJECT_MODEL)
    model.set_classes(OBJECT_CLASSES)
    return model


def segment_road(image_rgb: np.ndarray) -> tuple[np.ndarray, float]:
    import torch
    import torch.nn.functional as functional

    processor, model, device = _load_road_model()
    inputs = processor(images=Image.fromarray(image_rgb), return_tensors="pt")
    inputs = {name: value.to(device) for name, value in inputs.items()}
    with torch.inference_mode():
        logits = model(**inputs).logits
        logits = functional.interpolate(
            logits,
            size=image_rgb.shape[:2],
            mode="bilinear",
            align_corners=False,
        )
        probabilities = logits.softmax(dim=1)
        labels = probabilities.argmax(dim=1)[0].cpu().numpy()

    id2label = {int(key): value.lower() for key, value in model.config.id2label.items()}
    road_ids = [key for key, value in id2label.items() if value.strip() == "road"]
    if not road_ids:
        raise RuntimeError("도로 분할 모델에서 'road' 클래스를 찾지 못했습니다.")
    mask = np.isin(labels, road_ids).astype(np.uint8)
    kernel = np.ones((7, 7), np.uint8)
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel)
    road_probabilities = probabilities[0, road_ids].amax(dim=0)
    road_pixels = torch.from_numpy(mask.astype(bool)).to(device)
    confidence = (
        float(road_probabilities[road_pixels].mean().cpu()) if road_pixels.any() else 0.0
    )
    return mask, confidence


def detect_obstacles(image_rgb: np.ndarray, confidence: float = 0.20) -> list[Detection]:
    model = _load_object_model()
    prediction = model.predict(image_rgb, conf=confidence, verbose=False)[0]
    detections: list[Detection] = []
    if prediction.boxes is None:
        return detections
    names = prediction.names
    for box, score, class_id in zip(
        prediction.boxes.xyxy.cpu().numpy(),
        prediction.boxes.conf.cpu().numpy(),
        prediction.boxes.cls.cpu().numpy().astype(int),
    ):
        english = str(names[class_id]).lower()
        detections.append(
            Detection(
                label=KOREAN_LABELS.get(english, english),
                score=float(score),
                box=tuple(float(value) for value in box),
            )
        )
    return detections
