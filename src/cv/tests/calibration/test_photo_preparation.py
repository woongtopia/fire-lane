from __future__ import annotations

import json
from io import BytesIO
from pathlib import Path

import cv2
import numpy as np
import pytest
from PIL import Image

from cv.calibration import (
    BoardSpec,
    CalibrationError,
    CameraMetadata,
    ImageInput,
    calibrate_analysis,
    load_calibration,
)
from cv.calibration.charuco import DetectionResult, ImageAnalysis, create_board
from cv.calibration.cli import build_parser, main
from cv.calibration.io import collect_image_paths, list_capture_folders, save_json
from cv.calibration.models import (
    CAMERA_PROFILES,
    validate_current_capture_profile,
    validate_current_photo_profile,
)
from cv.calibration.photo_checks import inspect_photo_inputs, require_photo_checks


def jinuk_metadata() -> CameraMetadata:
    return CameraMetadata("백진욱", "iPhone 15", "1x main 26mm f/1.6", "photo")


def photo_bytes(size, orientation=1, device="iPhone 15") -> bytes:
    exif = Image.Exif()
    exif[274] = orientation
    if device:
        exif[272] = device
    with Image.new("L", size, 128) as photo, BytesIO() as buffer:
        photo.save(buffer, format="JPEG", exif=exif)
        return buffer.getvalue()


def test_fixed_board_geometry_and_ids() -> None:
    spec = BoardSpec()
    assert (spec.squares_x, spec.squares_y) == (5, 7)
    assert spec.dictionary_name == "DICT_4X4_50"
    assert spec.square_length_m == .029
    assert spec.marker_length_m == .021
    board = create_board(spec)
    assert np.array_equal(board.getIds().reshape(-1), np.arange(17))
    assert np.asarray(board.getChessboardCorners()).shape == (24, 3)


def test_24mp_exif_portrait_header_is_accepted() -> None:
    image = ImageInput("portrait.jpg", photo_bytes((5712, 4284), orientation=6))
    rows = inspect_photo_inputs([image], jinuk_metadata())
    assert rows[0]["방향 적용 해상도"] == "4284x5712"
    assert rows[0]["EXIF 기기"] == "iPhone 15"
    require_photo_checks(rows)


@pytest.mark.parametrize("size,orientation", [((3024, 4032), 1), ((5712, 4284), 1)])
def test_photo_preflight_rejects_old_resolution_or_landscape(size, orientation) -> None:
    rows = inspect_photo_inputs(
        [ImageInput("wrong.jpg", photo_bytes(size, orientation))], jinuk_metadata()
    )
    with pytest.raises(CalibrationError, match="4284x5712"):
        require_photo_checks(rows)


def test_photo_preflight_blocks_wrong_device() -> None:
    rows = inspect_photo_inputs(
        [ImageInput("wrong-phone.jpg", photo_bytes((4284, 5712), device="Other Phone"))],
        jinuk_metadata(),
    )
    with pytest.raises(CalibrationError, match="EXIF 기기"):
        require_photo_checks(rows)


def test_missing_exif_requires_manual_check_not_invented_device() -> None:
    rows = inspect_photo_inputs(
        [ImageInput("no-exif.jpg", photo_bytes((4284, 5712), device=""))], jinuk_metadata()
    )
    require_photo_checks(rows)
    assert rows[0]["EXIF 기기"] == "미기록"
    assert "직접 확인" in rows[0]["안내"]


def test_empty_and_unreadable_photos_are_rejected() -> None:
    with pytest.raises(CalibrationError, match="먼저 선택"):
        inspect_photo_inputs([], jinuk_metadata())
    rows = inspect_photo_inputs([ImageInput("broken.jpg", b"broken")], jinuk_metadata())
    with pytest.raises(CalibrationError, match="broken.jpg"):
        require_photo_checks(rows)


def test_core_guard_blocks_mixed_resolutions_even_when_24mp_is_majority() -> None:
    with pytest.raises(ValueError, match="3024x4032"):
        validate_current_photo_profile(jinuk_metadata(), [(4284, 5712)] * 2 + [(3024, 4032)])
    analysis = ImageAnalysis([], (3024, 4032), BoardSpec(), 6)
    with pytest.raises(ValueError, match="4284x5712"):
        calibrate_analysis(analysis, jinuk_metadata(), "test")


def test_core_guard_blocks_wrong_photo_lens() -> None:
    metadata = CameraMetadata("백진욱", "iPhone 15", "0.5x ultra-wide", "photo")
    with pytest.raises(ValueError, match="1x main 26mm f/1.6"):
        validate_current_capture_profile(metadata, [(4284, 5712)])


def test_fixed_4k60_portrait_video_profile_is_accepted() -> None:
    metadata = CameraMetadata(
        "백진욱", "iPhone 15", "1x main 26mm f/1.6", "video",
        fps=59.94, capture_settings=dict(CAMERA_PROFILES["백진욱"]["video_capture_settings"]),
    )
    validate_current_capture_profile(metadata, [(2160, 3840)])


@pytest.mark.parametrize(
    "size,fps,message",
    [((3840, 2160), 60.0, "2160x3840"), ((2160, 3840), 30.0, "60fps")],
)
def test_video_profile_rejects_wrong_orientation_or_fps(size, fps, message) -> None:
    metadata = CameraMetadata("백진욱", "iPhone 15", "1x main 26mm f/1.6", "video", fps=fps)
    with pytest.raises(ValueError, match=message):
        validate_current_capture_profile(metadata, [size])


def test_capture_sessions_are_selected_not_recursively_merged(tmp_path: Path) -> None:
    legacy = tmp_path / "2026-08-26_기존"
    new = tmp_path / "24MP_새촬영"
    legacy.mkdir()
    new.mkdir()
    dated = new / "2026-09-01"
    dated.mkdir()
    (legacy / "old.jpg").touch()
    (new / "new.jpg").touch()
    assert list_capture_folders(tmp_path) == [tmp_path, legacy, new, dated]
    assert collect_image_paths(new) == [new / "new.jpg"]
    with pytest.raises(CalibrationError, match="하위 촬영 묶음"):
        collect_image_paths(tmp_path)
    with pytest.raises(CalibrationError, match="하위 촬영 묶음"):
        collect_image_paths(dated)
    assert list_capture_folders(tmp_path / "missing") == []


def test_cli_supports_separate_photo_and_video_modes() -> None:
    args = build_parser().parse_args([
        "--input-dir", ".", "--output", "test.json", "--calib-id", "test",
        "--owner", "백진욱", "--device", "iPhone 15",
    ])
    assert args.capture_mode == "photo"
    video_args = build_parser().parse_args([
        "--input-dir", ".", "--output", "test.json", "--calib-id", "test",
        "--owner", "백진욱", "--device", "iPhone 15",
        "--capture-mode", "video", "--fps", "59.94",
    ])
    assert video_args.capture_mode == "video"
    assert video_args.fps == 59.94


def test_cli_rejects_wrong_photo_size_without_writing_json(tmp_path, monkeypatch, capsys) -> None:
    source = tmp_path / "photos"
    source.mkdir()
    (source / "small.jpg").write_bytes(photo_bytes((8, 6)))
    output = tmp_path / "must-not-exist.json"
    monkeypatch.setattr("sys.argv", [
        "calibrate.py", "--input-dir", str(source), "--output", str(output),
        "--calib-id", "test", "--owner", "백진욱", "--device", "iPhone 15",
    ])
    assert main() == 2
    assert "4284x5712" in capsys.readouterr().out
    assert not output.exists()


def test_synthetic_calibration_json_round_trip(tmp_path: Path) -> None:
    # Known projected corners validate the math/serialization, not a real device.
    spec = BoardSpec()
    board_points = np.asarray(create_board(spec).getChessboardCorners(), dtype=np.float32)
    camera_matrix = np.array([[1000., 0., 640.], [0., 990., 480.], [0., 0., 1.]])
    distortion = np.array([.03, -.02, .001, -.001, .005])
    detections = []
    for index in range(12):
        rotation = np.array([-.35 + (index % 4) * .23, -.3 + (index // 4) * .3, .04 * index])
        translation = np.array([-.1 + (index % 3) * .03, -.12 + (index % 4) * .02, .45 + .03 * index])
        corners, _ = cv2.projectPoints(board_points, rotation, translation, camera_matrix, distortion)
        detections.append(DetectionResult(
            name=f"synthetic_{index}.png", image_size=(1280, 960), marker_count=17,
            charuco_count=24, charuco_corners=corners,
            charuco_ids=np.arange(24, dtype=np.int32).reshape(-1, 1), accepted=True,
        ))
    analysis = ImageAnalysis(detections, (1280, 960), spec, 6)
    metadata = CameraMetadata("synthetic", "Test camera", "test lens", "photo")
    run = calibrate_analysis(analysis, metadata, "synthetic-only-not-a-real-phone")
    assert run.payload["timing"]["unit"] == "s"
    assert [stage["name"] for stage in run.payload["timing"]["stages"]] == [
        "camera_calibration"
    ]
    assert run.payload["calibration_rms_px"] < .001
    assert run.payload["quality"]["status"] == "pass"
    np.testing.assert_allclose(run.payload["camera_matrix"], camera_matrix, atol=.02)
    output = tmp_path / "synthetic.json"
    save_json(run.payload, output)
    calibration = load_calibration(output, expected_device="Test camera")
    assert calibration.image_size == (1280, 960)
    assert json.loads(output.read_text(encoding="utf-8"))["board"] == spec.to_dict()
