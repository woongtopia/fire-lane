"""Generate a self-contained TEST ONLY handoff without any user-provided data."""
from __future__ import annotations

import hashlib
from datetime import datetime
from pathlib import Path

import cv2
import numpy as np

from cv.homography import CaptureMetadata, estimate_homography, save_json, transform_points
from cv.homography.synthetic import distort_reference, make_synthetic_scene, project_reference
from cv.paths import HOMOGRAPHY_OUTPUT_DIR, RESOURCE_ROOT


def run_demo() -> Path:
    scene = make_synthetic_scene()
    run = estimate_homography(
        scene.image_bytes,
        scene.layout,
        scene.calibration,
        capture=CaptureMetadata.test_fixture(),
        test_only=True,
    )
    matrix = np.asarray(run.payload["h_matrix"])
    source_hash = hashlib.sha256(scene.image_bytes).hexdigest()
    run.payload.update({
        "test_only": True,
        "h_id": "test-synthetic-" + source_hash[:12],
        "h_direction": "H_image_to_ground",
        "coordinate_order": ["x", "y"],
        "source_image_sha256": source_hash,
        "source_image": "test-synthetic-raw.png",
        "undistorted_image": "test-synthetic-undistorted.png",
        "warning": "SYNTHETIC TEST ONLY. Not a field calibration, road photo, or measurement.",
    })
    # Preserve diagnostic numbers but never label exported virtual results as field-pass.
    run.payload["quality"]["synthetic_fit_status"] = run.payload["quality"]["status"]
    run.payload["quality"]["status"] = "test_only"
    inputs = {"test_only": True, "h_id": run.payload["h_id"],
              "image": "test-synthetic-undistorted.png", "coordinate_domain": "undistorted_pixel",
              "coordinate_order": ["x", "y"], "groups": {}}
    results = {"test_only": True, "coordinate_unit": "m", "coordinate_order": ["x", "y"],
               "tolerance_m": 0.05, "groups": {}}
    for name, expected in scene.contacts.items():
        pixels = project_reference(expected, scene.ground_to_pixel)
        actual = transform_points(pixels, matrix)
        errors = np.linalg.norm(actual - expected, axis=1)
        inputs["groups"][name] = {"points_xy": pixels.tolist(),
            "raw_pixel_reference_only": distort_reference(pixels, scene.calibration).tolist()}
        results["groups"][name] = {"expected_ground_xy": expected.tolist(),
            "actual_ground_xy": actual.tolist(), "error_m": errors.tolist()}
    max_error = max(max(group["error_m"]) for group in results["groups"].values())
    if not np.isfinite(max_error) or max_error > results["tolerance_m"]:
        raise RuntimeError(f"Synthetic coordinate check failed: {max_error:.6f} m")
    results.update({"max_error_m": max_error, "synthetic_check_passed": True})
    # New directory each run; never overwrite a user's existing output.
    out = HOMOGRAPHY_OUTPUT_DIR / datetime.now().strftime("test-synthetic-%Y%m%d-%H%M%S-%f")
    out.mkdir(parents=True, exist_ok=False)
    save_json(run.payload, out / "test-homography.json")
    save_json(scene.calibration_payload, out / "test-calibration.json")
    save_json(scene.layout_payload, out / "test-layout.json")
    save_json(inputs, out / "test-contact-pixels.json")
    save_json(results, out / "test-application-results.json")
    (out / "test-synthetic-raw.png").write_bytes(scene.image_bytes)
    raw = cv2.imdecode(np.frombuffer(scene.image_bytes, np.uint8), cv2.IMREAD_COLOR)
    corrected = cv2.undistort(raw, scene.calibration.camera_matrix, scene.calibration.dist_coeffs,
                              None, scene.calibration.camera_matrix)
    ok, encoded = cv2.imencode(".png", corrected)
    if not ok:
        raise RuntimeError("Could not encode undistorted image")
    (out / "test-synthetic-undistorted.png").write_bytes(encoded.tobytes())
    (out / "test-marker-preview.jpg").write_bytes(run.preview_jpeg)
    (out / "test-bev-debug.jpg").write_bytes(run.bev_jpeg)
    # The handoff guide is authored in the repository and bundled verbatim.
    guide = RESOURCE_ROOT / "homography" / "templates" / "TEST_HANDOFF.md"
    (out / "TEST_README.md").write_bytes(guide.read_bytes())
    print(f"TEST ONLY: {out}")
    print(f"Detected/inlier markers: {run.payload['matched_markers']}/{run.payload['inlier_markers']}")
    print(f"Independent contact max error: {max_error:.6f} m (synthetic tolerance 0.05 m)")
    return out


if __name__ == "__main__":
    run_demo()
