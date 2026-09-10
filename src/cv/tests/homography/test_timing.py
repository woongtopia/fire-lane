from __future__ import annotations

import logging

import cv2
import numpy as np
import pytest

from cv.homography import (
    CaptureMetadata,
    HomographyError,
    MarkerLayout,
    apply_homography,
    estimate_homography,
    load_homography,
    validate_homography_compatibility,
)
from cv.homography.synthetic import make_synthetic_scene
from cv.homography.timing import StageSpec, TimingRecorder

ALLOWED_CATEGORIES = {
    "file_io",
    "model_initialization",
    "inference",
    "processing",
    "s3_transfer",
    "other",
}
ALLOWED_STATUSES = {"success", "failed", "aborted", "skipped"}


def assert_timing_contract(timing: dict[str, object]) -> None:
    assert timing["unit"] == "s"
    assert timing["clock"] == "monotonic"
    assert isinstance(timing["total_s"], float)
    assert timing["total_s"] >= 0
    assert round(timing["total_s"], 3) == timing["total_s"]
    assert timing["stages"]
    for stage in timing["stages"]:
        assert set(stage) == {"name", "category", "status", "duration_s"}
        assert stage["name"] == stage["name"].lower()
        assert stage["category"] in ALLOWED_CATEGORIES
        assert stage["status"] in ALLOWED_STATUSES
        assert isinstance(stage["duration_s"], float)
        assert stage["duration_s"] >= 0
        assert round(stage["duration_s"], 3) == stage["duration_s"]


def test_h_generation_success_timing_is_serialized_and_logged(caplog) -> None:
    scene = make_synthetic_scene()
    with caplog.at_level(logging.INFO, logger="cv.homography.core"):
        run = estimate_homography(
            scene.image_bytes,
            scene.layout,
            scene.calibration,
            capture=CaptureMetadata.test_fixture(),
            test_only=True,
        )

    timing = run.payload["timing"]
    assert_timing_contract(timing)
    assert run.payload["processing_s"] == timing["total_s"]
    statuses = {stage["name"]: stage["status"] for stage in timing["stages"]}
    assert statuses["aruco_detection"] == "success"
    assert statuses["homography_estimation"] == "success"
    assert "operation=estimate_homography outcome=success" in caplog.text


def test_h_generation_failure_records_failed_and_skipped_stages(caplog) -> None:
    scene = make_synthetic_scene()
    blank = np.full((1200, 1600), 255, dtype=np.uint8)
    ok, encoded = cv2.imencode(".png", blank)
    assert ok

    with caplog.at_level(logging.WARNING, logger="cv.homography.core"):
        with pytest.raises(HomographyError) as caught:
            estimate_homography(
                encoded.tobytes(),
                scene.layout,
                scene.calibration,
                capture=CaptureMetadata.test_fixture(),
                test_only=True,
            )

    timing = caught.value.timing
    assert_timing_contract(timing)
    statuses = {stage["name"]: stage["status"] for stage in timing["stages"]}
    assert statuses["aruco_detection"] == "failed"
    assert statuses["homography_estimation"] == "skipped"
    assert "operation=estimate_homography outcome=failed" in caplog.text


def test_pose_validation_and_point_application_have_separate_timings() -> None:
    scene = make_synthetic_scene()
    capture = CaptureMetadata.test_fixture("test-timing-session")
    run = estimate_homography(
        scene.image_bytes,
        scene.layout,
        scene.calibration,
        capture=capture,
        test_only=True,
    )
    artifact = load_homography(run.payload)

    compatibility = validate_homography_compatibility(
        artifact,
        scene.calibration,
        capture,
    )
    assert_timing_contract(compatibility.timing)
    compatibility_statuses = {
        stage["name"]: stage["status"] for stage in compatibility.timing["stages"]
    }
    assert compatibility_statuses["camera_pose_validation"] == "success"
    assert_timing_contract(compatibility.pose_validation.timing)

    center = artifact.valid_pixel_polygon.mean(axis=0)
    result = apply_homography(
        [center.tolist()],
        artifact,
        scene.calibration,
        capture,
        points_are_undistorted=True,
    )
    assert_timing_contract(result.timing)
    application_statuses = {stage["name"]: stage["status"] for stage in result.timing["stages"]}
    assert application_statuses["compatibility_validation"] == "success"
    assert application_statuses["point_undistortion"] == "skipped"
    assert application_statuses["homography_application"] == "success"
    assert result.to_dict()["timing"] == result.timing


def test_point_application_failure_keeps_elapsed_timing() -> None:
    scene = make_synthetic_scene()
    capture = CaptureMetadata.test_fixture("test-failed-application")
    artifact = load_homography(
        estimate_homography(
            scene.image_bytes,
            scene.layout,
            scene.calibration,
            capture=capture,
            test_only=True,
        ).payload
    )

    with pytest.raises(HomographyError) as caught:
        apply_homography([[0.0, 0.0]], artifact, scene.calibration, capture)

    timing = caught.value.timing
    assert_timing_contract(timing)
    statuses = {stage["name"]: stage["status"] for stage in timing["stages"]}
    assert statuses["valid_region_check"] == "failed"
    assert statuses["homography_application"] == "skipped"


def test_aborted_stage_uses_common_status() -> None:
    recorder = TimingRecorder()
    spec = StageSpec("interrupted_test_stage", "other")
    with pytest.raises(KeyboardInterrupt):
        with recorder.stage(spec):
            raise KeyboardInterrupt

    timing = recorder.to_dict((spec,))
    assert_timing_contract(timing)
    assert timing["stages"][0]["status"] == "aborted"


def test_layout_validation_failure_still_uses_existing_error_type() -> None:
    with pytest.raises(HomographyError):
        MarkerLayout.from_dict({"layout_id": "bad", "markers": []})
