from __future__ import annotations

import numpy as np
import pytest

from cv.perception.road_segmentation import (
    RoadSegmentationConfig,
    RoadSegmentationError,
    UltralyticsRoadPredictor,
    segment_road,
)


def test_segment_road_keeps_largest_component_and_pixel_shape() -> None:
    image = np.zeros((8, 10, 3), dtype=np.uint8)
    probability = np.zeros((8, 10), dtype=np.float32)
    probability[2:8, 2:8] = 0.9
    probability[0, 0] = 0.99

    result = segment_road(image, lambda _: probability)

    assert result.status == "ok"
    assert result.image_size_px == (10, 8)
    assert result.road_mask.shape == image.shape[:2]
    assert not result.road_mask[0, 0]
    assert result.to_dict()["coordinate_space"] == "masked_reference_image_px"
    timing = result.to_dict()["timing"]
    assert timing["unit"] == "s"
    assert timing["clock"] == "monotonic"
    assert timing["total_s"] >= 0.0
    assert [stage["name"] for stage in timing["stages"]] == [
        "road_input_validation",
        "road_model_inference",
        "road_postprocessing",
    ]


def test_empty_prediction_returns_explicit_failure() -> None:
    image = np.zeros((4, 5, 3), dtype=np.uint8)

    result = segment_road(image, lambda _: np.zeros((4, 5), dtype=bool))

    assert result.status == "failed"
    assert result.reason_code == "road_area_not_found"
    assert result.confidence == 0.0
    assert result.to_dict()["timing"]["stages"][-1]["status"] == "failed"


def test_low_reported_confidence_is_uncertain() -> None:
    image = np.zeros((5, 5, 3), dtype=np.uint8)
    prediction = {
        "road_mask": np.ones((5, 5), dtype=bool),
        "confidence": 0.4,
    }

    result = segment_road(
        image,
        lambda _: prediction,
        RoadSegmentationConfig(min_confidence=0.5),
    )

    assert result.status == "uncertain"
    assert result.reason_code == "low_segmentation_confidence"


def test_prediction_size_must_match_reference_image() -> None:
    image = np.zeros((4, 5, 3), dtype=np.uint8)
    with pytest.raises(RoadSegmentationError, match="shape must match") as raised:
        segment_road(image, lambda _: np.ones((3, 5), dtype=bool))
    assert raised.value.timing is not None
    assert raised.value.timing.to_dict()["stages"][-1]["status"] == "failed"


def test_ultralytics_adapter_selects_only_road_class_and_resizes() -> None:
    class Value:
        def __init__(self, data: np.ndarray) -> None:
            self.data = data

    class Result:
        names = {0: "car", 1: "road"}
        masks = Value(
            np.asarray(
                [
                    [[1.0, 0.0], [0.0, 0.0]],
                    [[0.0, 1.0], [1.0, 1.0]],
                ]
            )
        )
        boxes = type(
            "Boxes",
            (),
            {"cls": np.asarray([0, 1]), "conf": np.asarray([0.8, 0.9])},
        )()

    class Model:
        def predict(self, **_: object) -> list[Result]:
            return [Result()]

    image = np.zeros((4, 4, 3), dtype=np.uint8)
    result = segment_road(image, UltralyticsRoadPredictor(Model()))

    assert result.status == "ok"
    assert result.road_mask[0, 3]
    assert not result.road_mask[0, 0]
    assert result.metadata["adapter"] == "ultralytics"


def test_ultralytics_adapter_removes_letterbox_padding_for_rectangular_image() -> None:
    class Value:
        def __init__(self, data: np.ndarray) -> None:
            self.data = data

    padded_mask = np.zeros((1, 100, 100), dtype=np.float32)
    padded_mask[0, 25:50, :] = 1.0

    class Result:
        names = {0: "road"}
        masks = Value(padded_mask)
        boxes = type(
            "Boxes",
            (),
            {"cls": np.asarray([0]), "conf": np.asarray([0.9])},
        )()

    class Model:
        def predict(self, **_: object) -> list[Result]:
            return [Result()]

    image = np.zeros((100, 200, 3), dtype=np.uint8)
    result = segment_road(image, UltralyticsRoadPredictor(Model()))

    assert result.road_mask.shape == (100, 200)
    assert result.road_mask[:50].all()
    assert not result.road_mask[50:].any()
    assert result.to_dict()["coordinate_space"] == "masked_reference_image_px"


def test_interrupted_inference_carries_aborted_timing() -> None:
    image = np.zeros((4, 5, 3), dtype=np.uint8)

    def interrupt(_: np.ndarray) -> np.ndarray:
        raise KeyboardInterrupt

    with pytest.raises(KeyboardInterrupt) as raised:
        segment_road(image, interrupt)

    timing = raised.value.timing.to_dict()
    assert timing["total_s"] >= 0.0
    assert timing["stages"][-1]["name"] == "road_model_inference"
    assert timing["stages"][-1]["status"] == "aborted"
