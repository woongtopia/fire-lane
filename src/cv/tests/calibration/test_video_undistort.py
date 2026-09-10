from __future__ import annotations

from fractions import Fraction
from pathlib import Path

import av
import numpy as np
import pytest

from cv.calibration import (
    UndistortionError,
    calibration_from_payload,
    undistort_video_file,
)


def _video_payload(*, fps: float = 10.0, capture_mode: str = "video") -> dict[str, object]:
    camera_matrix = [[80.0, 0.0, 32.0], [0.0, 80.0, 24.0], [0.0, 0.0, 1.0]]
    return {
        "schema_version": 1,
        "calib_id": "test-video-64x48",
        "camera": {
            "owner": "tester",
            "device": "Test Phone",
            "lens": "1x",
            "capture_mode": capture_mode,
            "resolution_label": "64x48",
            "fps": fps,
        },
        "image_size": {"width_px": 64, "height_px": 48},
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
            "valid_roi_xywh": [0, 0, 64, 48],
        },
    }


def _make_video_with_audio(path: Path) -> None:
    container = av.open(str(path), mode="w", format="mp4")
    video_stream = container.add_stream("libx264", rate=10)
    video_stream.width = 64
    video_stream.height = 48
    video_stream.pix_fmt = "yuv420p"
    video_stream.options = {"crf": "18", "preset": "ultrafast"}
    audio_stream = container.add_stream("aac", rate=48_000)
    audio_stream.layout = "stereo"
    for index in range(10):
        pixels = np.full((48, 64, 3), index * 20, dtype=np.uint8)
        video_frame = av.VideoFrame.from_ndarray(pixels, format="bgr24")
        video_frame.pts = index
        video_frame.time_base = Fraction(1, 10)
        for packet in video_stream.encode(video_frame):
            container.mux(packet)

        samples = np.zeros((2, 4_800), dtype=np.float32)
        audio_frame = av.AudioFrame.from_ndarray(samples, format="fltp", layout="stereo")
        audio_frame.sample_rate = 48_000
        audio_frame.pts = index * 4_800
        audio_frame.time_base = Fraction(1, 48_000)
        for packet in audio_stream.encode(audio_frame):
            container.mux(packet)
    for packet in video_stream.encode():
        container.mux(packet)
    for packet in audio_stream.encode():
        container.mux(packet)
    container.close()


def test_video_undistortion_preserves_frames_fps_size_and_audio(tmp_path: Path) -> None:
    source = tmp_path / "input.mp4"
    output = tmp_path / "output.mp4"
    _make_video_with_audio(source)
    calibration = calibration_from_payload(
        _video_payload(), expected_capture_mode="video"
    )
    progress: list[tuple[int, int]] = []
    result = undistort_video_file(
        source,
        output,
        calibration,
        crf=18,
        preset="ultrafast",
        progress_callback=lambda done, total: progress.append((done, total)),
    )
    assert result.processed_frames == 10
    assert result.input_size == (64, 48)
    assert result.output_size == (64, 48)
    assert result.fps == pytest.approx(10.0)
    assert result.audio_preserved
    assert result.timing["stages"][0]["status"] == "success"
    assert progress[-1] == (10, 10)
    with av.open(str(output)) as corrected:
        assert len(corrected.streams.video) == 1
        assert len(corrected.streams.audio) == 1
        assert corrected.streams.video[0].width == 64
        assert corrected.streams.video[0].height == 48
        assert sum(1 for _ in corrected.decode(video=0)) == 10


def test_video_undistortion_rejects_photo_json(tmp_path: Path) -> None:
    source = tmp_path / "input.mp4"
    source.touch()
    calibration = calibration_from_payload(
        _video_payload(capture_mode="photo"), expected_capture_mode="photo"
    )
    with pytest.raises(UndistortionError, match="video calibration"):
        undistort_video_file(source, tmp_path / "output.mp4", calibration)


def test_video_undistortion_rejects_fps_mismatch(tmp_path: Path) -> None:
    source = tmp_path / "input.mp4"
    _make_video_with_audio(source)
    calibration = calibration_from_payload(
        _video_payload(fps=30.0), expected_capture_mode="video"
    )
    with pytest.raises(UndistortionError, match="FPS mismatch"):
        undistort_video_file(source, tmp_path / "output.mp4", calibration)
