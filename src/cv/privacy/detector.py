"""고정 버전 Panoramax 얼굴·번호판 통합 모델 어댑터."""

from __future__ import annotations

import math
import os
from dataclasses import dataclass
from hashlib import file_digest
from pathlib import Path

from PIL import Image

from .models import PrivacyRegion
from .timing import measured_call

MODEL_ID = "Panoramax/detect_face_plate_sign"
MODEL_REVISION = "de311725ddae469c200cce0f86126fd4c043f24b"
MODEL_FILENAME = "yolo11l_panoramax.pt"
MODEL_SHA256 = "a3205e4a92b3acdaa883c02e09dba439c48f6c5bc8c89aff44da7c2e79f140e7"


@dataclass(frozen=True)
class PrivacyModelSpec:
    key: str
    label: str
    filename: str
    sha256: str
    class_names: tuple[str, str, str]


PRIVACY_MODELS = {
    "yolo11l": PrivacyModelSpec(
        "yolo11l",
        "YOLO11l · 정확도 우선",
        MODEL_FILENAME,
        MODEL_SHA256,
        ("sign", "plate", "face"),
    ),
    "yolov8s": PrivacyModelSpec(
        "yolov8s",
        "YOLOv8s · 속도 우선",
        "yolov8s_panoramax.pt",
        "d13481beb1d5fc8c5c494b72560a00562ec31de6d9137f85e21ea013313bc7eb",
        ("0", "1", "2"),
    ),
}


def get_model_spec(model_key: str = "yolo11l") -> PrivacyModelSpec:
    try:
        return PRIVACY_MODELS[model_key]
    except KeyError as exc:
        raise ValueError("unknown_model") from exc


def registered_model_path(model_key: str = "yolo11l") -> Path:
    """가중치는 저장소 밖에 둔다. 추론 중 다운로드하지 않는다."""
    spec = get_model_spec(model_key)
    override = os.environ.get(f"FIRELANE_PRIVACY_MODEL_{model_key.upper()}")
    if model_key == "yolo11l" and not override:
        override = os.environ.get("FIRELANE_PRIVACY_MODEL")
    if override:
        return Path(override)
    base = Path(os.environ.get("LOCALAPPDATA", str(Path.home() / ".cache")))
    return base / "FireLane" / "models" / "privacy" / spec.filename


class PanoramaxDetector:
    """매 호출마다 모델을 해제해 predictor에 원본이 세션 간 남지 않게 한다."""

    def __init__(
        self, confidence: float = 0.20, image_size: int = 1280, model_key: str = "yolo11l"
    ) -> None:
        if not math.isfinite(confidence) or not 0 < confidence <= 1:
            raise ValueError("invalid_confidence")
        if image_size not in {640, 1280, 2048}:
            raise ValueError("invalid_image_size")
        self.confidence = confidence
        self.image_size = image_size
        self.model_spec = get_model_spec(model_key)

    def detect(self, image: Image.Image) -> list[PrivacyRegion]:
        path = registered_model_path(self.model_spec.key)
        with path.open("rb") as source:
            digest = measured_call("model_verify", "file_io", file_digest, source, "sha256")
            if digest.hexdigest() != self.model_spec.sha256:
                raise ValueError("model_integrity_failed")
        # 자동 설치·다운로드를 끄고 로컬 모델만 실행한다.
        os.environ["YOLO_OFFLINE"] = "true"
        os.environ["YOLO_AUTOINSTALL"] = "false"
        os.environ["YOLO_VERBOSE"] = "false"
        from ultralytics import YOLO

        model = measured_call("model_initialize", "model_initialization", YOLO,
                              str(path), task="detect", verbose=False)
        try:
            names = tuple(model.names.get(idx) for idx in range(3))
            if names != self.model_spec.class_names:
                raise ValueError("model_classes_mismatch")
            # 같은 학습 계보의 클래스 순서는 sign(0), plate(1), face(2)다.
            # 구형 YOLOv8s 파일은 문자열 클래스 이름 대신 0/1/2만 내장한다.
            kinds = {1: "license_plate", 2: "face"}
            results = measured_call("model_inference", "inference", model.predict,
                source=image.convert("RGB"), conf=self.confidence, imgsz=self.image_size,
                device="cpu", classes=list(kinds), max_det=1000, verbose=False,
                save=False, save_txt=False, save_crop=False, save_frames=False,
                show=False, visualize=False, stream=False,
            )
            if len(results) != 1 or results[0].boxes is None:
                raise ValueError("invalid_detector_result")
            boxes = results[0].boxes
            if len(boxes) >= 1000:
                raise ValueError("detection_limit_reached")
            regions = []
            for box, score, cls in zip(
                boxes.xyxy.cpu().tolist(), boxes.conf.cpu().tolist(), boxes.cls.cpu().tolist(),
                strict=True,
            ):
                if cls != int(cls) or int(cls) not in kinds:
                    raise ValueError("invalid_detection_class")
                region = PrivacyRegion(kinds[int(cls)], tuple(box), score)
                if not region.is_valid():
                    raise ValueError("invalid_detection")
                regions.append(region)
            return regions
        finally:
            # Ultralytics predictor는 results/orig_img/batch를 보유할 수 있다.
            # 캐시하지 않고 참조를 끊어 요청 종료 시 원본이 해제되게 한다.
            model.predictor = None
