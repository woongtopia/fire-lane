"""Automatic ArUco homography estimation for the FireLane project."""

from .core import (
    HomographyRun,
    detect_markers,
    estimate_homography,
    estimate_test_corner_homography,
    transform_points,
    undistort_pixel_points,
)
from .discovery import find_image_files, find_json_files
from .io import load_calibration, load_layout, save_json
from .models import CalibrationData, HomographyError, MarkerLayout, MarkerReference

__all__ = [
    "CalibrationData",
    "HomographyError",
    "HomographyRun",
    "MarkerLayout",
    "MarkerReference",
    "detect_markers",
    "estimate_homography",
    "estimate_test_corner_homography",
    "find_image_files",
    "find_json_files",
    "load_calibration",
    "load_layout",
    "save_json",
    "transform_points",
    "undistort_pixel_points",
]
