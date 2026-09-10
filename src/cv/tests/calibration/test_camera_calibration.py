from __future__ import annotations

from pathlib import Path

import cv2
import numpy as np
import pytest
from PIL import Image

from cv.calibration import (
    BoardSpec,
    CalibrationError,
    ImageInput,
    UndistortionError,
    analyze_images,
    calibration_from_payload,
    load_calibration,
    load_calibration_bytes,
    undistort_image,
    undistort_image_bytes,
    undistort_image_file,
    undistort_points,
)
from cv.calibration.charuco import create_board
from cv.calibration.io import collect_image_paths
from cv.calibration.models import (
    BOARD_MARKER_LENGTH_MM,
    BOARD_SQUARE_LENGTH_MM,
    CAMERA_PROFILES,
)


def test_fixed_project_presets() -> None:
    spec = BoardSpec()
    assert spec.square_length_m == pytest.approx(BOARD_SQUARE_LENGTH_MM / 1000.0)
    assert spec.marker_length_m == pytest.approx(BOARD_MARKER_LENGTH_MM / 1000.0)
    assert set(CAMERA_PROFILES) == {"백진욱"}
    assert CAMERA_PROFILES["백진욱"]["device"] == "iPhone 15"
    assert CAMERA_PROFILES["백진욱"]["photo_lens"] == "1x main 26mm f/1.6"
    assert CAMERA_PROFILES["백진욱"]["photo_megapixels"] == 24
    assert CAMERA_PROFILES["백진욱"]["photo_image_size"] == (4284, 5712)


def test_board_rejects_marker_larger_than_square() -> None:
    with pytest.raises(ValueError):
        BoardSpec(square_length_m=0.02, marker_length_m=0.02).validate()


def test_directory_rejects_more_than_thirty_images(tmp_path: Path) -> None:
    for index in range(31):
        (tmp_path / f"image_{index:02d}.jpg").touch()
    with pytest.raises(CalibrationError, match="At most 30"):
        collect_image_paths(tmp_path)


def test_generated_board_is_detected() -> None:
    spec = BoardSpec()
    board = create_board(spec)
    image = board.generateImage((980, 700), marginSize=30, borderBits=1)
    ok, encoded = cv2.imencode(".png", image)
    assert ok

    analysis = analyze_images(
        [ImageInput(name="generated.png", data=encoded.tobytes())],
        spec,
    )
    detection = analysis.detections[0]
    assert detection.accepted
    assert detection.charuco_count == (spec.squares_x - 1) * (spec.squares_y - 1)


def test_most_common_resolution_is_selected() -> None:
    spec = BoardSpec()
    board = create_board(spec)
    images: list[ImageInput] = []
    for index, size in enumerate(((700, 500), (980, 700), (980, 700))):
        generated = board.generateImage(size, marginSize=20, borderBits=1)
        ok, encoded = cv2.imencode(".png", generated)
        assert ok
        images.append(ImageInput(name=f"generated_{index}.png", data=encoded.tobytes()))

    analysis = analyze_images(images, spec)
    assert analysis.target_image_size == (980, 700)
    assert len(analysis.accepted) == 2
    assert analysis.detections[0].reason.startswith("resolution_mismatch")


def _identity_calibration_payload() -> dict[str, object]:
    camera_matrix = [
        [100.0, 0.0, 4.0],
        [0.0, 100.0, 3.0],
        [0.0, 0.0, 1.0],
    ]
    return {
        "schema_version": 1,
        "calib_id": "test-phone-photo-8x6",
        "camera": {
            "owner": "tester",
            "device": "Test Phone",
            "lens": "1x",
            "capture_mode": "photo",
            "resolution_label": "8x6",
            "fps": None,
            "captured_on": "2026-08-27",
        },
        "image_size": {"width_px": 8, "height_px": 6},
        "valid_images": 8,
        "calibration_rms_px": 0.5,
        "quality": {
            "status": "pass",
            "rms_pass_threshold_px": 1.0,
            "mean_view_rmse_px": 0.4,
            "max_view_rmse_px": 0.7,
            "min_charuco_corners_per_image": 6,
        },
        "camera_matrix": camera_matrix,
        "dist_coeffs": [0.0, 0.0, 0.0, 0.0, 0.0],
        "distortion_model": "opencv_k1_k2_p1_p2_k3",
        "undistortion": {
            "alpha": 0.0,
            "new_camera_matrix": camera_matrix,
            "valid_roi_xywh": [1, 1, 6, 4],
        },
    }


def test_photo_undistortion_preserves_size_by_default() -> None:
    calibration = calibration_from_payload(
        _identity_calibration_payload(),
        expected_device="Test Phone",
        expected_lens="1x",
    )
    image = np.arange(6 * 8 * 3, dtype=np.uint8).reshape(6, 8, 3)
    corrected = undistort_image(image, calibration)
    assert corrected.shape == image.shape
    assert np.array_equal(corrected, image)


def test_photo_undistortion_can_crop_to_valid_roi() -> None:
    calibration = calibration_from_payload(_identity_calibration_payload())
    image = np.arange(6 * 8, dtype=np.uint8).reshape(6, 8)
    corrected = undistort_image(image, calibration, crop_to_valid_roi=True)
    assert corrected.shape == (4, 6)


def test_photo_undistortion_accepts_field_of_view_alpha_and_recomputes_roi() -> None:
    payload = _identity_calibration_payload()
    payload["dist_coeffs"] = [0.12, -0.04, 0.0, 0.0, 0.0]
    calibration = calibration_from_payload(payload)
    image = np.arange(6 * 8, dtype=np.uint8).reshape(6, 8)
    full = undistort_image(image, calibration, field_of_view_alpha=1.0)
    cropped = undistort_image(
        image,
        calibration,
        field_of_view_alpha=1.0,
        crop_to_valid_roi=True,
    )
    assert full.shape == image.shape
    assert 0 < cropped.shape[0] <= image.shape[0]
    assert 0 < cropped.shape[1] <= image.shape[1]


@pytest.mark.parametrize("alpha", [-0.01, 1.01, float("nan")])
def test_photo_undistortion_rejects_invalid_field_of_view_alpha(alpha) -> None:
    calibration = calibration_from_payload(_identity_calibration_payload())
    with pytest.raises(UndistortionError, match="between 0 and 1"):
        undistort_image(
            np.zeros((6, 8, 3), dtype=np.uint8),
            calibration,
            field_of_view_alpha=alpha,
        )


def test_photo_undistortion_rejects_resolution_mismatch() -> None:
    calibration = calibration_from_payload(_identity_calibration_payload())
    with pytest.raises(UndistortionError, match="Image size mismatch"):
        undistort_image(np.zeros((7, 8, 3), dtype=np.uint8), calibration)


def test_failed_undistortion_exposes_failed_timing() -> None:
    calibration = calibration_from_payload(_identity_calibration_payload())
    timings = []
    with pytest.raises(UndistortionError) as raised:
        undistort_image_bytes(b"broken", calibration, timing_callback=timings.append)
    assert timings[0]["stages"][0]["status"] == "failed"
    assert raised.value.timing == timings[0]


def test_point_undistortion_uses_stored_new_camera_matrix() -> None:
    payload = _identity_calibration_payload()
    payload["dist_coeffs"] = [0.12, -0.04, 0.001, -0.002, 0.005]
    undistortion = payload["undistortion"]
    assert isinstance(undistortion, dict)
    undistortion["new_camera_matrix"] = [
        [92.0, 0.0, 3.5],
        [0.0, 93.0, 2.5],
        [0.0, 0.0, 1.0],
    ]
    calibration = calibration_from_payload(payload)
    points = np.array([[0.0, 0.0], [4.0, 3.0], [7.0, 5.0]], dtype=np.float32)

    corrected = undistort_points(points, calibration, input_size=(8, 6))
    expected = cv2.undistortPoints(
        points.astype(np.float64).reshape(-1, 1, 2),
        calibration.camera_matrix,
        calibration.dist_coeffs,
        P=calibration.new_camera_matrix,
    ).reshape(-1, 2)

    assert corrected.shape == (3, 2)
    assert corrected.dtype == np.float64
    np.testing.assert_allclose(corrected, expected, rtol=0.0, atol=1e-10)
    np.testing.assert_array_equal(points, [[0.0, 0.0], [4.0, 3.0], [7.0, 5.0]])


def test_point_undistortion_accepts_empty_point_set() -> None:
    calibration = calibration_from_payload(_identity_calibration_payload())
    corrected = undistort_points([], calibration, input_size=(8, 6))
    assert corrected.shape == (0, 2)


@pytest.mark.parametrize(
    "points,message",
    [
        ([1.0, 2.0], "shape"),
        ([[1.0, 2.0, 3.0]], "shape"),
        ([[float("nan"), 2.0]], "finite"),
        ([["not-a-number", 2.0]], "numeric"),
    ],
)
def test_point_undistortion_rejects_invalid_points(points, message) -> None:
    calibration = calibration_from_payload(_identity_calibration_payload())
    with pytest.raises(UndistortionError, match=message):
        undistort_points(points, calibration, input_size=(8, 6))


def test_point_undistortion_rejects_resolution_mismatch() -> None:
    calibration = calibration_from_payload(_identity_calibration_payload())
    with pytest.raises(UndistortionError, match="image size mismatch"):
        undistort_points([[4.0, 3.0]], calibration, input_size=(6, 8))


def test_photo_loader_rejects_video_calibration() -> None:
    payload = _identity_calibration_payload()
    camera = payload["camera"]
    assert isinstance(camera, dict)
    camera["capture_mode"] = "video"
    with pytest.raises(UndistortionError, match="Capture mode mismatch"):
        calibration_from_payload(payload)


@pytest.mark.parametrize("status", ["review", "PASS", "test_only", None])
def test_operational_loader_requires_exact_lowercase_pass(status) -> None:
    payload = _identity_calibration_payload()
    quality = payload["quality"]
    assert isinstance(quality, dict)
    quality["status"] = status
    with pytest.raises(UndistortionError, match="pass|quality.status"):
        calibration_from_payload(payload)


@pytest.mark.parametrize(
    "field",
    [
        "rms_pass_threshold_px",
        "mean_view_rmse_px",
        "max_view_rmse_px",
        "min_charuco_corners_per_image",
    ],
)
def test_calibration_loader_rejects_missing_quality_metric(field) -> None:
    payload = _identity_calibration_payload()
    quality = payload["quality"]
    assert isinstance(quality, dict)
    quality.pop(field)
    with pytest.raises(UndistortionError, match=field):
        calibration_from_payload(payload)


def test_calibration_loader_rejects_forged_pass_with_high_rms() -> None:
    payload = _identity_calibration_payload()
    payload["calibration_rms_px"] = 99.0
    with pytest.raises(UndistortionError, match="RMS 1.0"):
        calibration_from_payload(payload)


def test_calibration_loader_rejects_pass_with_too_few_valid_images() -> None:
    payload = _identity_calibration_payload()
    payload["valid_images"] = 7
    with pytest.raises(UndistortionError, match="at least 8"):
        calibration_from_payload(payload)


def test_review_calibration_can_be_loaded_for_diagnostics_only() -> None:
    payload = _identity_calibration_payload()
    quality = payload["quality"]
    assert isinstance(quality, dict)
    quality["status"] = "review"
    payload["calibration_rms_px"] = 1.1
    calibration = calibration_from_payload(payload, require_quality_pass=False)
    assert calibration.calib_id == "test-phone-photo-8x6"


def test_photo_calibration_loads_from_uploaded_json_bytes() -> None:
    import json

    calibration = load_calibration_bytes(
        json.dumps(_identity_calibration_payload()).encode("utf-8"),
        expected_device="Test Phone",
        expected_lens="1x",
    )
    assert calibration.image_size == (8, 6)


def test_photo_bytes_are_undistorted_and_encoded() -> None:
    calibration = calibration_from_payload(_identity_calibration_payload())
    image = np.arange(6 * 8 * 3, dtype=np.uint8).reshape(6, 8, 3)
    ok, encoded = cv2.imencode(".png", image)
    assert ok
    timings = []
    corrected_bytes = undistort_image_bytes(
        encoded.tobytes(),
        calibration,
        output_extension=".png",
        timing_callback=timings.append,
    )
    assert timings[0]["clock"] == "monotonic"
    assert timings[0]["stages"][0]["status"] == "success"
    corrected = cv2.imdecode(
        np.frombuffer(corrected_bytes, dtype=np.uint8),
        cv2.IMREAD_COLOR,
    )
    assert corrected is not None
    assert np.array_equal(corrected, image)


def test_photo_bytes_support_manual_180_degree_input_rotation() -> None:
    calibration = calibration_from_payload(_identity_calibration_payload())
    image = np.arange(6 * 8 * 3, dtype=np.uint8).reshape(6, 8, 3)
    ok, encoded = cv2.imencode(".png", image)
    assert ok
    corrected_bytes = undistort_image_bytes(
        encoded.tobytes(),
        calibration,
        output_extension=".png",
        input_rotation="rotate_180",
    )
    corrected = cv2.imdecode(
        np.frombuffer(corrected_bytes, dtype=np.uint8),
        cv2.IMREAD_COLOR,
    )
    assert corrected is not None
    assert np.array_equal(corrected, cv2.rotate(image, cv2.ROTATE_180))


def test_photo_file_round_trip(tmp_path: Path) -> None:
    payload = _identity_calibration_payload()
    calibration_path = tmp_path / "calibration.json"
    import json

    calibration_path.write_text(json.dumps(payload), encoding="utf-8")
    calibration = load_calibration(
        calibration_path,
        expected_device="Test Phone",
        expected_lens="1x",
    )

    image = np.arange(6 * 8 * 3, dtype=np.uint8).reshape(6, 8, 3)
    ok, encoded = cv2.imencode(".png", image)
    assert ok
    input_path = tmp_path / "input.png"
    input_path.write_bytes(encoded.tobytes())
    output_path = tmp_path / "output.png"

    result_path = undistort_image_file(input_path, output_path, calibration)
    corrected = cv2.imdecode(
        np.frombuffer(result_path.read_bytes(), dtype=np.uint8),
        cv2.IMREAD_COLOR,
    )
    assert corrected is not None
    assert np.array_equal(corrected, image)


def test_photo_file_applies_exif_orientation_before_size_check(tmp_path: Path) -> None:
    payload = _identity_calibration_payload()
    image_size = payload["image_size"]
    assert isinstance(image_size, dict)
    image_size.update({"width_px": 6, "height_px": 8})
    undistortion = payload["undistortion"]
    assert isinstance(undistortion, dict)
    undistortion["valid_roi_xywh"] = [0, 0, 6, 8]
    calibration = calibration_from_payload(payload)

    raw_pixels = np.zeros((6, 8, 3), dtype=np.uint8)
    raw_pixels[:, :4] = (255, 0, 0)
    exif = Image.Exif()
    exif[274] = 6
    input_path = tmp_path / "portrait-with-exif.jpg"
    Image.fromarray(raw_pixels).save(input_path, exif=exif)

    output_path = tmp_path / "corrected.png"
    undistort_image_file(input_path, output_path, calibration)
    corrected = cv2.imdecode(
        np.frombuffer(output_path.read_bytes(), dtype=np.uint8),
        cv2.IMREAD_COLOR,
    )
    assert corrected is not None
    assert corrected.shape[:2] == (8, 6)


def test_optional_legacy_iphone15_photo_calibration_loads() -> None:
    result_path = (
        Path(__file__).parents[1]
        / "calibration_result"
        / "jinuk-iphone15-photo-3024x4032-20260826.json"
    )
    if not result_path.exists():
        pytest.skip("Optional legacy 12MP capture artifact is not present; generated fixtures test the loader.")
    calibration = load_calibration(
        result_path,
        expected_device="iPhone 15",
        expected_lens="1x",
    )
    assert calibration.image_size == (3024, 4032)
    assert calibration.capture_mode == "photo"
