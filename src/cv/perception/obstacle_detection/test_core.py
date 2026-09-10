from __future__ import annotations

import numpy as np
import pytest

from cv.perception.obstacle_detection import (
    DetectionConfig,
    ObstacleDetectionError,
    UltralyticsObstaclePredictor,
    detect_obstacles,
)


def test_detection_is_normalized_to_reference_pixel_coordinates() -> None:
    image = np.zeros((10, 12, 3), dtype=np.uint8)
    result = detect_obstacles(
        image,
        lambda _: [
            {
                "class_name": "car",
                "confidence": 0.9,
                "bbox": [-2, 2, 9, 12],
            }
        ],
    )

    item = result.objects[0]
    assert item.category == "vehicle"
    assert item.bbox_px == (0.0, 2.0, 9.0, 9.0)
    assert item.ground_contact_px == ((0.0, 9.0), (9.0, 9.0))
    assert result.to_dict()["coordinate_space"] == "masked_reference_image_px"
    timing = result.to_dict()["timing"]
    assert timing["unit"] == "s"
    assert timing["clock"] == "monotonic"
    assert [stage["name"] for stage in timing["stages"]] == [
        "obstacle_input_validation",
        "obstacle_model_inference",
        "obstacle_postprocessing",
    ]


def test_instance_mask_controls_ground_contact() -> None:
    image = np.zeros((10, 10, 3), dtype=np.uint8)
    instance_mask = np.zeros((10, 10), dtype=bool)
    instance_mask[2:8, 3:7] = True
    result = detect_obstacles(
        image,
        lambda _: [
            {
                "object_type": "utility_pole",
                "confidence": 0.8,
                "bbox_px": [2, 1, 8, 9],
                "instance_mask": instance_mask,
            }
        ],
    )

    item = result.objects[0]
    assert item.contact_source == "instance_mask"
    assert item.ground_contact_px == ((3.0, 7.0), (6.0, 7.0))
    assert item.category == "hard"


def test_low_confidence_and_duplicate_detections_are_filtered() -> None:
    image = np.zeros((20, 20, 3), dtype=np.uint8)
    records = [
        {"object_type": "car", "confidence": 0.9, "bbox_px": [1, 1, 10, 10]},
        {"object_type": "car", "confidence": 0.8, "bbox_px": [2, 2, 10, 10]},
        {"object_type": "pole", "confidence": 0.2, "bbox_px": [15, 1, 18, 10]},
    ]

    result = detect_obstacles(image, lambda _: records, DetectionConfig(min_confidence=0.3))

    assert len(result.objects) == 1
    assert result.objects[0].confidence == 0.9
    assert result.ignored[0]["reason_code"] == "below_confidence_threshold"


def test_invalid_instance_mask_size_is_rejected() -> None:
    image = np.zeros((10, 10, 3), dtype=np.uint8)
    with pytest.raises(ObstacleDetectionError, match="instance_mask") as raised:
        detect_obstacles(
            image,
            lambda _: [
                {
                    "object_type": "car",
                    "confidence": 0.9,
                    "bbox_px": [1, 1, 8, 8],
                    "instance_mask": np.ones((3, 3), dtype=bool),
                }
            ],
        )
    assert raised.value.timing is not None
    assert raised.value.timing.to_dict()["stages"][-1]["status"] == "failed"


def test_ultralytics_adapter_keeps_boxes_classes_and_masks() -> None:
    class Value:
        def __init__(self, data: np.ndarray) -> None:
            self.data = data

    class Result:
        names = {2: "car"}
        boxes = type(
            "Boxes",
            (),
            {
                "xyxy": np.asarray([[1.0, 1.0, 6.0, 7.0]]),
                "cls": np.asarray([2]),
                "conf": np.asarray([0.9]),
            },
        )()
        masks = Value(np.ones((1, 4, 4), dtype=np.float32))

    class Model:
        def predict(self, **_: object) -> list[Result]:
            return [Result()]

    image = np.zeros((8, 8, 3), dtype=np.uint8)
    result = detect_obstacles(image, UltralyticsObstaclePredictor(Model()))

    assert result.objects[0].object_type == "car"
    assert result.objects[0].contact_source == "instance_mask"
    assert result.objects[0].category == "vehicle"


def test_ultralytics_adapter_removes_letterbox_padding_from_instance_mask() -> None:
    class Value:
        def __init__(self, data: np.ndarray) -> None:
            self.data = data

    padded_mask = np.zeros((1, 100, 100), dtype=np.float32)
    padded_mask[0, 25:50, 20:80] = 1.0

    class Result:
        names = {2: "car"}
        boxes = type(
            "Boxes",
            (),
            {
                "xyxy": np.asarray([[40.0, 0.0, 160.0, 50.0]]),
                "cls": np.asarray([2]),
                "conf": np.asarray([0.9]),
            },
        )()
        masks = Value(padded_mask)

    class Model:
        def predict(self, **_: object) -> list[Result]:
            return [Result()]

    image = np.zeros((100, 200, 3), dtype=np.uint8)
    result = detect_obstacles(image, UltralyticsObstaclePredictor(Model()))

    item = result.objects[0]
    assert item.ground_contact_px == ((40.0, 49.0), (159.0, 49.0))
    assert item.contact_source == "instance_mask"
    assert result.to_dict()["coordinate_space"] == "masked_reference_image_px"
