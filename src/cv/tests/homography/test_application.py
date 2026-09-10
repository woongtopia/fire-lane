from __future__ import annotations

import copy
from dataclasses import replace

import numpy as np
import pytest

from cv.homography import (
    CaptureMetadata,
    HomographyError,
    apply_homography,
    estimate_homography,
    load_homography,
    validate_homography_compatibility,
)
from cv.homography.synthetic import distort_reference, make_synthetic_scene, project_reference


def _artifact_and_scene():
    scene = make_synthetic_scene()
    capture = CaptureMetadata.test_fixture("test-apply-session")
    run = estimate_homography(
        scene.image_bytes,
        scene.layout,
        scene.calibration,
        capture=capture,
        test_only=True,
    )
    return load_homography(run.payload), scene, capture


def test_apply_homography_undistorts_original_points_once() -> None:
    artifact, scene, capture = _artifact_and_scene()
    expected_ground = scene.contacts["obstacle_ground_contact"]
    ideal_pixels = project_reference(expected_ground, scene.ground_to_pixel)
    original_pixels = distort_reference(ideal_pixels, scene.calibration)

    result = apply_homography(original_pixels, artifact, scene.calibration, capture)

    assert result.pose_validation.reusable is True
    assert result.inside_valid_region.all()
    np.testing.assert_allclose(result.undistorted_points_px, ideal_pixels, atol=0.002)
    np.testing.assert_allclose(result.ground_points_m, expected_ground, atol=0.05)


@pytest.mark.parametrize(
    ("changed", "message"),
    [
        ({"session_id": "another-session"}, "촬영 세션"),
        ({"camera_height_m": 1.84}, "높이"),
        ({"pitch_deg": 20.3}, "pitch"),
        ({"roll_deg": 0.6}, "roll"),
        ({"yaw_deg": 1.1}, "yaw"),
        ({"input_masked": False}, "마스킹"),
        ({"tripod_locked": False}, "삼각대"),
    ],
)
def test_pose_or_session_mismatch_blocks_reuse(changed, message) -> None:
    artifact, scene, capture = _artifact_and_scene()
    current = replace(capture, **changed)
    compatibility = validate_homography_compatibility(
        artifact,
        scene.calibration,
        current,
    )
    assert compatibility.reusable is False
    assert message in " / ".join(compatibility.reasons)


def test_calibration_camera_and_lens_mismatch_blocks_reuse() -> None:
    artifact, scene, capture = _artifact_and_scene()
    payload = copy.deepcopy(
        estimate_homography(
            scene.image_bytes,
            scene.layout,
            scene.calibration,
            capture=capture,
            test_only=True,
        ).payload
    )
    payload["calibration"]["camera"] = {
        "device": "reference-phone",
        "lens": "wide",
        "capture_mode": "photo",
    }
    artifact = load_homography(payload)
    current_calibration = replace(
        scene.calibration,
        camera_metadata={
            "device": "other-phone",
            "lens": "telephoto",
            "capture_mode": "video",
        },
    )

    compatibility = validate_homography_compatibility(
        artifact,
        current_calibration,
        capture,
    )

    assert compatibility.checks["camera_device"] is False
    assert compatibility.checks["camera_lens"] is False
    assert compatibility.checks["capture_mode"] is False
    with pytest.raises(HomographyError, match="카메라 기기"):
        apply_homography(
            [[800.0, 600.0]],
            artifact,
            current_calibration,
            capture,
            enforce_valid_region=False,
        )


def test_point_outside_reference_hull_is_rejected() -> None:
    artifact, scene, capture = _artifact_and_scene()
    with pytest.raises(HomographyError, match="유효 영역 밖"):
        apply_homography([[0.0, 0.0]], artifact, scene.calibration, capture)


def test_one_time_aruco_session_needs_no_pose_numbers() -> None:
    scene = make_synthetic_scene()
    capture = CaptureMetadata.one_time_session(
        "field-one-time-001",
        input_masked=True,
        tripod_locked=True,
    )
    run = estimate_homography(
        scene.image_bytes,
        scene.layout,
        scene.calibration,
        capture=capture,
        test_only=True,
    )
    artifact = load_homography(run.payload)

    assert artifact.capture.camera_height_m is None
    assert artifact.capture.pitch_deg is None
    assert artifact.capture.roll_deg is None
    assert artifact.capture.yaw_deg is None
    assert artifact.capture.pose_source == "not_applicable"

    compatibility = validate_homography_compatibility(
        artifact,
        scene.calibration,
        capture,
    )
    assert compatibility.reusable is True
    assert all(value is None for value in compatibility.pose_validation.differences.values())
