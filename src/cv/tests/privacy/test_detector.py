from __future__ import annotations

import sys
from io import BytesIO
from types import SimpleNamespace

import pytest
from PIL import Image

from cv.privacy import detect_and_mask_image_bytes
from cv.privacy.detector import PRIVACY_MODELS, PanoramaxDetector, registered_model_path


def encoded_image():
    output = BytesIO()
    Image.new("RGB", (80, 60), "gray").save(output, format="PNG")
    return output.getvalue()


def test_missing_or_modified_model_fails_closed(tmp_path, monkeypatch):
    path = tmp_path / "model.pt"
    monkeypatch.setenv("FIRELANE_PRIVACY_MODEL", str(path))
    for exists in (False, True):
        if exists:
            path.write_bytes(b"untrusted-model")
        result = detect_and_mask_image_bytes(encoded_image(), PanoramaxDetector())
        assert result.failure_code == "detector_failed"
        assert result.image_bytes is None
        assert not result.can_persist


def test_detect_maps_both_classes_and_disables_persistence(tmp_path, monkeypatch):
    from cv.privacy import detector

    path = tmp_path / "model.pt"
    path.write_bytes(b"test-model")
    monkeypatch.setenv("FIRELANE_PRIVACY_MODEL", str(path))
    monkeypatch.setattr(detector, "file_digest", lambda *a: SimpleNamespace(
        hexdigest=lambda: detector.MODEL_SHA256))

    def tensor(values):
        return SimpleNamespace(cpu=lambda: SimpleNamespace(tolist=lambda: values))

    class Boxes:
        xyxy = tensor([[5, 5, 20, 25], [35, 40, 60, 50]])
        conf = tensor([0.9, 0.8])
        cls = tensor([2.0, 1.0])

        def __len__(self):
            return 2

    class FakeModel:
        names = {0: "sign", 1: "plate", 2: "face"}
        predictor = object()

        def predict(self, **kwargs):
            assert isinstance(kwargs["source"], Image.Image)
            for flag in ("save", "save_txt", "save_crop", "save_frames", "show", "visualize"):
                assert kwargs[flag] is False
            assert kwargs["classes"] == [1, 2]
            return [SimpleNamespace(boxes=Boxes())]

    model = FakeModel()
    monkeypatch.setitem(sys.modules, "ultralytics", SimpleNamespace(YOLO=lambda *a, **k: model))
    result = detect_and_mask_image_bytes(encoded_image(), PanoramaxDetector())
    assert result.can_persist
    assert (result.face_count, result.plate_count) == (1, 1)
    assert model.predictor is None
    names = {stage["name"] for stage in result.timing["stages"]}
    assert {"model_verify", "model_initialize", "model_inference"} <= names


@pytest.mark.parametrize("confidence", [0, -1, float("nan"), 2])
def test_invalid_confidence_rejected(confidence):
    with pytest.raises(ValueError):
        PanoramaxDetector(confidence=confidence)


def test_two_registered_models_have_separate_paths_and_hashes(monkeypatch, tmp_path):
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    assert set(PRIVACY_MODELS) == {"yolo11l", "yolov8s"}
    assert registered_model_path("yolo11l").name == "yolo11l_panoramax.pt"
    assert registered_model_path("yolov8s").name == "yolov8s_panoramax.pt"
    assert PRIVACY_MODELS["yolo11l"].sha256 != PRIVACY_MODELS["yolov8s"].sha256
    assert PRIVACY_MODELS["yolo11l"].class_names == ("sign", "plate", "face")
    assert PRIVACY_MODELS["yolov8s"].class_names == ("0", "1", "2")


def test_unknown_model_rejected():
    with pytest.raises(ValueError, match="unknown_model"):
        PanoramaxDetector(model_key="missing")
