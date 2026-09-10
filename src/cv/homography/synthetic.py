"""Deterministic TEST ONLY inputs; never use these calibrations or H in the field."""
from __future__ import annotations

import json
from dataclasses import dataclass

import cv2
import numpy as np

from .io import load_calibration, load_layout
from .models import CalibrationData, MarkerLayout


@dataclass
class SyntheticScene:
    image_bytes: bytes
    calibration_payload: dict
    layout_payload: dict
    calibration: CalibrationData
    layout: MarkerLayout
    ground_to_pixel: np.ndarray
    contacts: dict[str, np.ndarray]


def project_reference(points: np.ndarray, matrix: np.ndarray) -> np.ndarray:
    """Independent homogeneous reference, not the production transform_points()."""
    points = np.asarray(points, dtype=np.float64).reshape(-1, 2)
    homogeneous = np.column_stack((points, np.ones(len(points)))) @ matrix.T
    return homogeneous[:, :2] / homogeneous[:, 2:3]


def distort_reference(points: np.ndarray, calibration: CalibrationData) -> np.ndarray:
    """Project ideal pixels through the known synthetic lens model."""
    k = calibration.camera_matrix
    points = np.asarray(points, dtype=np.float64)
    normalized = np.column_stack(((points[:, 0] - k[0, 2]) / k[0, 0],
                                  (points[:, 1] - k[1, 2]) / k[1, 1],
                                  np.ones(len(points))))
    raw, _ = cv2.projectPoints(normalized, np.zeros(3), np.zeros(3), k,
                               calibration.dist_coeffs)
    return raw.reshape(-1, 2)


def make_synthetic_scene(view: int = 0, distortion: bool = True) -> SyntheticScene:
    """Render six real ArUco bit patterns under perspective, optionally lens-distorted.

    This is a mathematical fixture, NOT a road photo or an object detection dataset.
    """
    if view not in (0, 1):
        raise ValueError("view must be 0 or 1")
    width, height = 1600, 1200
    centers = np.asarray([[0, 0], [4, 0], [0, 5], [4, 5], [0, 10], [4, 10]], float)
    calibration_payload = {
        "schema_version": 1,
        "test_only": True, "calib_id": "test-synthetic-camera",
        "distortion_model": "opencv_k1_k2_p1_p2_k3",
        "camera": {
            "device": "synthetic-camera",
            "lens": "synthetic-lens",
            "capture_mode": "photo",
        },
        "image_size": {"width_px": width, "height_px": height},
        "valid_images": 8,
        "calibration_rms_px": 0.1,
        "quality": {
            "status": "pass",
            "rms_pass_threshold_px": 1.0,
            "mean_view_rmse_px": 0.1,
            "max_view_rmse_px": 0.2,
            "min_charuco_corners_per_image": 12,
        },
        "camera_matrix": [[1200., 0., 800.], [0., 1200., 600.], [0., 0., 1.]],
        "dist_coeffs": [-0.12, 0.02, 0.001, -0.001, 0.] if distortion else [0.] * 5,
        "undistortion": {
            "new_camera_matrix": [[1200., 0., 800.], [0., 1200., 600.], [0., 0., 1.]],
            "valid_roi_xywh": [0, 0, width, height],
        },
    }
    layout_payload = {
        "test_only": True, "layout_id": "test-synthetic-layout",
        "dictionary": "DICT_4X4_50",
        "description": "TEST ONLY, no field measurements",
        "coordinate_system": {"unit": "m", "coordinate_order": ["x", "y"],
                              "origin": "marker 0 center", "x_axis": "right", "y_axis": "forward"},
        "markers": [{"id": i, "center_m": xy.tolist()} for i, xy in enumerate(centers)],
    }
    # Exercise the same byte-oriented JSON loaders used by the app.
    calibration = load_calibration(json.dumps(calibration_payload).encode())
    layout = load_layout(json.dumps(layout_payload).encode())
    quad = ([[300, 1000], [1300, 1000], [1100, 200], [500, 200]] if view == 0 else
            [[240, 1030], [1250, 960], [1160, 240], [590, 170]])
    ground_to_pixel = cv2.getPerspectiveTransform(
        np.float32([[0, 0], [4, 0], [4, 10], [0, 10]]), np.float32(quad))
    image = np.full((height, width), 255, np.uint8)
    dictionary = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_50)
    # Physical square corners in the SAME plane; centers are not faked after detection.
    offsets = np.array([[-1, 1], [1, 1], [1, -1], [-1, -1]], float) * 0.25
    for marker_id, center in enumerate(centers):
        marker = cv2.aruco.generateImageMarker(dictionary, marker_id, 160)
        corners = project_reference(center + offsets, ground_to_pixel)
        local_h = cv2.getPerspectiveTransform(
            np.float32([[0, 0], [159, 0], [159, 159], [0, 159]]), corners.astype(np.float32))
        warped = cv2.warpPerspective(marker, local_h, (width, height), borderValue=255)
        image = np.minimum(image, warped)
    if distortion:
        xx, yy = np.meshgrid(np.arange(width), np.arange(height))
        raw_grid = np.stack((xx, yy), axis=-1).astype(np.float32).reshape(-1, 1, 2)
        sample = cv2.undistortPoints(raw_grid, calibration.camera_matrix,
                                    calibration.dist_coeffs, P=calibration.camera_matrix)
        sample = sample.reshape(height, width, 2)
        image = cv2.remap(image, sample[..., 0], sample[..., 1], cv2.INTER_LINEAR,
                          borderMode=cv2.BORDER_CONSTANT, borderValue=255)
    ok, encoded = cv2.imencode(".png", image)
    if not ok:
        raise RuntimeError("Could not encode synthetic scene")
    contacts = {
        "road_boundary": np.array([[0, 1], [4, 1], [0, 9], [4, 9]], float),
        "obstacle_ground_contact": np.array([[1.1, 3.2], [2.3, 3.2], [2.3, 4.1], [1.1, 4.1]], float),
    }
    return SyntheticScene(encoded.tobytes(), calibration_payload, layout_payload,
                          calibration, layout, ground_to_pixel, contacts)
