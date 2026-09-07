"""고정 버전 Panoramax 얼굴·번호판 통합 모델 어댑터."""

from __future__ import annotations

import math
import os
from hashlib import file_digest
from pathlib import Path

from PIL import Image

from .models import PrivacyRegion
from .timing import measured_call

MODEL_ID = "Panoramax/detect_face_plate_sign"
MODEL_REVISION = "de311725ddae469c200cce0f86126fd4c043f24b"
MODEL_FILENAME = "yolo11l_panoramax.pt"
MODEL_SHA256 = "a3205e4a92b3acdaa883c02e09dba439c48f6c5bc8c89aff44da7c2e79f140e7"


def registered_model_path() -> Path:
    """가중치는 저장소 밖에 둔다. 추론 중 다운로드하지 않는다."""
    override = os.environ.get("FIRELANE_PRIVACY_MODEL")
    if override:
        return Path(override)
    base = Path(os.environ.get("LOCALAPPDATA", str(Path.home() / ".cache")))
    return base / "FireLane" / "models" / "privacy" / MODEL_FILENAME


class PanoramaxDetector:
    """매 호출마다 모델을 해제해 predictor에 원본이 세션 간 남지 않게 한다."""

    def __init__(self, confidence: float = 0.20, image_size: int = 1280) -> None:
        if not math.isfinite(confidence) or not 0 < confidence <= 1:
            raise ValueError("invalid_confidence")
        if image_size not in {640, 1280, 2048}:
            raise ValueError("invalid_image_size")
        self.confidence = confidence
        self.image_size = image_size

    def detect(self, image: Image.Image) -> list[PrivacyRegion]:
        path = registered_model_path()
        with path.open("rb") as source:
            if measured_call("model_verify", "file_io", file_digest, source, "sha256").hexdigest() != MODEL_SHA256:
                raise ValueError("model_integrity_failed")
        # 자동 설치·다운로드를 끄고 로컬 모델만 실행한다.
        os.environ["YOLO_OFFLINE"] = "true"
        os.environ["YOLO_AUTOINSTALL"] = "false"
        os.environ["YOLO_VERBOSE"] = "false"
        from ultralytics import YOLO

        model = measured_call("model_initialize", "model_initialization", YOLO,
                              str(path), task="detect", verbose=False)
        try:
            names = model.names
            kinds = {idx: {"face": "face", "plate": "license_plate"}[name]
                     for idx, name in names.items() if name in {"face", "plate"}}
            if set(kinds.values()) != {"face", "license_plate"}:
                raise ValueError("model_classes_mismatch")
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
