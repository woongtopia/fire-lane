from __future__ import annotations

import json

import cv2
import numpy as np
import pytest

from cv.homography import (
    CaptureMetadata,
    HomographyError,
    estimate_homography,
    load_layout,
    transform_points,
    undistort_pixel_points,
)
from cv.homography.synthetic import distort_reference, make_synthetic_scene, project_reference
from cv.paths import RESOURCE_ROOT


@pytest.fixture(scope="module", params=[(0, True), (1, True), (0, False)])
def case(request):
    scene = make_synthetic_scene(*request.param)
    run = estimate_homography(
        scene.image_bytes,
        scene.layout,
        scene.calibration,
        capture=CaptureMetadata.test_fixture(),
        test_only=True,
    )
    return scene, run


def test_detect_estimate_and_apply_independent_contacts(case):
    scene, run = case
    assert run.payload["matched_markers"] == 6
    assert run.payload["inlier_markers"] == 6
    assert run.payload["coordinate_unit"] == "m"
    assert run.payload["coordinate_domain"] == "undistorted_pixel_to_ground_meter"
    matrix = np.asarray(run.payload["h_matrix"])
    assert matrix.shape == (3, 3)
    assert np.isfinite(matrix).all()
    for ground in scene.contacts.values():
        # These contacts were NOT used to fit H.
        ideal = project_reference(ground, scene.ground_to_pixel)
        actual = transform_points(ideal, matrix)
        assert actual.shape == ground.shape
        assert np.max(np.linalg.norm(actual - ground, axis=1)) < 0.05
        # Preserve x/y and original vertex sequence, not merely unordered point sets.
        np.testing.assert_allclose(actual, ground, atol=0.05)
        recovered_px = transform_points(actual, run.payload["h_inverse"])
        np.testing.assert_allclose(recovered_px, ideal, atol=1e-7)


def test_raw_contacts_require_exactly_one_undistortion(case):
    scene, run = case
    ground = np.concatenate(list(scene.contacts.values()))
    ideal = project_reference(ground, scene.ground_to_pixel)
    raw = distort_reference(ideal, scene.calibration)
    corrected = undistort_pixel_points(raw, scene.calibration)
    np.testing.assert_allclose(corrected, ideal, atol=0.002)
    result = transform_points(corrected, run.payload["h_matrix"])
    assert np.max(np.linalg.norm(result - ground, axis=1)) < 0.05
    if np.any(scene.calibration.dist_coeffs):
        wrong = transform_points(raw, run.payload["h_matrix"])
        assert np.max(np.linalg.norm(wrong - ground, axis=1)) > 0.05


def test_each_view_needs_its_own_h():
    a, b = make_synthetic_scene(0), make_synthetic_scene(1)
    capture = CaptureMetadata.test_fixture()
    ha = estimate_homography(
        a.image_bytes, a.layout, a.calibration, capture=capture, test_only=True
    ).payload["h_matrix"]
    hb = estimate_homography(
        b.image_bytes, b.layout, b.calibration, capture=capture, test_only=True
    ).payload["h_matrix"]
    assert not np.allclose(ha, hb)
    ground = b.contacts["obstacle_ground_contact"]
    pixel_b = project_reference(ground, b.ground_to_pixel)
    assert np.max(np.linalg.norm(transform_points(pixel_b, hb) - ground, axis=1)) < 0.05
    assert np.max(np.linalg.norm(transform_points(pixel_b, ha) - ground, axis=1)) > 0.1


def test_blank_field_template_is_rejected_until_measured():
    path = RESOURCE_ROOT / "homography" / "templates" / "marker_layout.blank.json"
    payload = json.loads(path.read_text(encoding="utf-8"))
    with pytest.raises(HomographyError):
        load_layout(json.dumps(payload).encode())
    # Hypothetical completed form; use non-rectangular coordinates too.
    values = [[0, 0], [3.7, 0.2], [-0.2, 4.8], [4.1, 5.2], [0.1, 9.6], [4.2, 10.1]]
    for marker, xy in zip(payload["markers"], values, strict=True):
        marker["center_m"] = xy
    payload["layout_id"] = "test-filled-form"
    parsed = load_layout(json.dumps(payload).encode())
    assert parsed.centers_by_id[2] == (-0.2, 4.8)


def test_collinear_and_duplicate_ids_rejected():
    payload = {"layout_id": "test-invalid", "markers": [
        {"id": i, "center_m": [0, i]} for i in range(6)]}
    with pytest.raises(HomographyError, match="직선"):
        load_layout(json.dumps(payload).encode())
    payload["markers"][1]["id"] = 0
    with pytest.raises(HomographyError, match="중복"):
        load_layout(json.dumps(payload).encode())


def test_no_markers_fails_explicitly():
    scene = make_synthetic_scene()
    ok, image = cv2.imencode(".png", np.full((1200, 1600), 255, np.uint8))
    assert ok
    with pytest.raises(HomographyError, match="최소 4개"):
        estimate_homography(
            image.tobytes(),
            scene.layout,
            scene.calibration,
            capture=CaptureMetadata.test_fixture(),
            test_only=True,
        )


def test_wrong_calibration_resolution_fails():
    scene = make_synthetic_scene()
    ok, image = cv2.imencode(".png", np.full((100, 100), 255, np.uint8))
    assert ok
    with pytest.raises(HomographyError, match="해상도"):
        estimate_homography(
            image.tobytes(),
            scene.layout,
            scene.calibration,
            capture=CaptureMetadata.test_fixture(),
            test_only=True,
        )
