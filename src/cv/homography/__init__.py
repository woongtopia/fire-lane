"""Automatic ArUco homography estimation for the FireLane project."""

from .application import (
    apply_homography,
    load_homography,
    validate_homography_compatibility,
)
from .core import (
    HomographyRun,
    detect_markers,
    estimate_homography,
    estimate_test_corner_homography,
    transform_points,
    undistort_pixel_points,
)
from .discovery import find_image_files, find_json_files
from .io import (
    load_calibration,
    load_layout,
    save_json,
    validate_calibration_for_homography,
)
from .models import (
    CalibrationData,
    CaptureMetadata,
    HomographyApplication,
    HomographyArtifact,
    HomographyCompatibility,
    HomographyError,
    MarkerLayout,
    MarkerReference,
    PoseTolerances,
    PoseValidation,
)
from .pose import DEFAULT_POSE_TOLERANCES, validate_camera_pose

__all__ = [
    "CalibrationData",
    "CaptureMetadata",
    "DEFAULT_POSE_TOLERANCES",
    "HomographyApplication",
    "HomographyArtifact",
    "HomographyCompatibility",
    "HomographyError",
    "HomographyRun",
    "MarkerLayout",
    "MarkerReference",
    "PoseTolerances",
    "PoseValidation",
    "apply_homography",
    "detect_markers",
    "estimate_homography",
    "estimate_test_corner_homography",
    "find_image_files",
    "find_json_files",
    "load_calibration",
    "load_homography",
    "load_layout",
    "save_json",
    "transform_points",
    "undistort_pixel_points",
    "validate_camera_pose",
    "validate_calibration_for_homography",
    "validate_homography_compatibility",
]
