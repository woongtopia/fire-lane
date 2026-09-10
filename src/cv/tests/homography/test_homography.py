from __future__ import annotations

import cv2
import numpy as np
import pytest

from cv.homography import (
    CaptureMetadata,
    HomographyError,
    MarkerLayout,
    estimate_homography,
    estimate_test_corner_homography,
    transform_points,
)


def layout_payload(marker_count: int = 6) -> dict[str, object]:
    markers = [
        {"id": 0, "center_m": [0.0, 0.0]},
        {"id": 1, "center_m": [4.0, 0.0]},
        {"id": 2, "center_m": [0.0, 5.0]},
        {"id": 3, "center_m": [4.0, 5.0]},
        {"id": 4, "center_m": [0.0, 10.0]},
        {"id": 5, "center_m": [4.0, 10.0]},
    ]
    return {
        "layout_id": "synthetic-layout",
        "dictionary": "DICT_4X4_50",
        "markers": markers[:marker_count],
    }


def synthetic_marker_image(marker_count: int = 6) -> bytes:
    image = np.full((800, 1100), 255, dtype=np.uint8)
    dictionary = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_50)
    centers_ground = [(0, 0), (4, 0), (0, 5), (4, 5), (0, 10), (4, 10)]
    for marker_id, (x_m, y_m) in enumerate(centers_ground[:marker_count]):
        center_x = int(150 + 200 * x_m)
        center_y = int(700 - 50 * y_m)
        marker = cv2.aruco.generateImageMarker(dictionary, marker_id, 90)
        image[center_y - 45 : center_y + 45, center_x - 45 : center_x + 45] = marker
    ok, encoded = cv2.imencode(".png", image)
    assert ok
    return encoded.tobytes()


def test_layout_requires_four_non_collinear_markers() -> None:
    with pytest.raises(HomographyError, match="최소 4개"):
        MarkerLayout.from_dict(layout_payload(marker_count=3))


def test_synthetic_aruco_homography() -> None:
    layout = MarkerLayout.from_dict(layout_payload())
    run = estimate_homography(
        synthetic_marker_image(),
        layout,
        calibration=None,
        capture=CaptureMetadata.test_fixture(),
        test_only=True,
    )
    assert run.payload["matched_markers"] == 6
    assert run.payload["inlier_markers"] == 6
    assert run.payload["quality"]["status"] == "pass"
    matrix = np.asarray(run.payload["h_matrix"], dtype=np.float64)
    transformed = transform_points([[550.0, 450.0]], matrix)
    assert transformed[0] == pytest.approx([2.0, 5.0], abs=0.03)


def test_four_markers_create_review_result() -> None:
    layout = MarkerLayout.from_dict(layout_payload(marker_count=4))
    run = estimate_homography(
        synthetic_marker_image(),
        layout,
        calibration=None,
        capture=CaptureMetadata.test_fixture(),
        test_only=True,
    )
    assert run.payload["inlier_markers"] == 4
    assert run.payload["quality"]["status"] == "review"


def test_missing_layout_marker_is_reported() -> None:
    run = estimate_homography(
        synthetic_marker_image(marker_count=5),
        MarkerLayout.from_dict(layout_payload()),
        calibration=None,
        capture=CaptureMetadata.test_fixture(),
        test_only=True,
    )
    assert run.payload["expected_marker_ids"] == [0, 1, 2, 3, 4, 5]
    assert run.payload["missing_marker_ids"] == [5]


def test_marker_skip_result_is_forced_to_test_prefix() -> None:
    image = np.full((600, 800, 3), 180, dtype=np.uint8)
    ok, encoded = cv2.imencode(".jpg", image)
    assert ok
    run = estimate_test_corner_homography(encoded.tobytes(), calibration=None)
    assert run.payload["test_only"] is True
    assert str(run.payload["h_id"]).startswith("test-")
    matrix = np.asarray(run.payload["h_matrix"], dtype=np.float64)
    transformed = transform_points([[40.0, 30.0], [760.0, 570.0]], matrix)
    assert transformed[0] == pytest.approx([0.0, 0.0], abs=1e-5)
    assert transformed[1] == pytest.approx([4.0, 10.0], abs=1e-5)
