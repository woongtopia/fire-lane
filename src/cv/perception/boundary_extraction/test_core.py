from __future__ import annotations

import numpy as np
import pytest

from cv.perception.boundary_extraction import (
    BoundaryExtractionConfig,
    BoundaryExtractionError,
    extract_road_boundaries,
)


def test_extracts_left_and_right_pixel_boundaries() -> None:
    mask = np.zeros((10, 12), dtype=bool)
    for y in range(2, 10):
        mask[y, max(0, 5 - y // 2) : min(12, 7 + y // 2)] = True

    result = extract_road_boundaries(
        mask,
        BoundaryExtractionConfig(row_step=2, smoothing_window=1),
    )

    assert result.status == "ok"
    assert result.left_boundary_px[0][1] == 2.0
    assert result.right_boundary_px[-1][1] == 9.0
    assert all(left[0] <= right[0] for left, right in zip(
        result.left_boundary_px, result.right_boundary_px, strict=True
    ))
    assert result.to_dict()["coordinate_space"] == "masked_reference_image_px"
    timing = result.to_dict()["timing"]
    assert timing["unit"] == "ms"
    assert timing["clock"] == "monotonic"
    assert [stage["name"] for stage in timing["stages"]] == [
        "boundary_input_validation",
        "boundary_processing",
    ]


def test_small_disconnected_false_positive_is_ignored() -> None:
    mask = np.zeros((8, 10), dtype=bool)
    mask[2:8, 2:8] = True
    mask[0, 0] = True

    result = extract_road_boundaries(
        mask,
        BoundaryExtractionConfig(row_step=1, smoothing_window=1),
    )

    assert result.left_boundary_px[0] == (2.0, 2.0)
    assert result.right_boundary_px[0] == (7.0, 2.0)


def test_empty_mask_returns_failure_reason() -> None:
    result = extract_road_boundaries(np.zeros((4, 5), dtype=bool))
    assert result.status == "failed"
    assert result.reason_code == "road_mask_empty"
    assert result.left_boundary_px == ()
    assert result.to_dict()["timing"]["stages"][-1]["status"] == "failed"


def test_probability_map_is_not_accepted_as_road_mask() -> None:
    with pytest.raises(BoundaryExtractionError, match="only 0 or 1") as raised:
        extract_road_boundaries(np.full((4, 5), 0.5, dtype=np.float32))
    assert raised.value.timing is not None
    assert raised.value.timing.to_dict()["stages"][-1]["status"] == "failed"
