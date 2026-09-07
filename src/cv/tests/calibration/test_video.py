from __future__ import annotations

from pathlib import Path

import cv2
import numpy as np
import pytest

from cv.calibration import BoardSpec, CalibrationError, extract_video_frames
from cv.calibration.charuco import create_board


def _test_video(path: Path, frame_count: int = 40) -> None:
    board = create_board(BoardSpec())
    board_image = board.generateImage((250, 350), marginSize=12, borderBits=1)
    writer = cv2.VideoWriter(
        str(path), cv2.VideoWriter_fourcc(*"MJPG"), 20.0, (640, 480)
    )
    assert writer.isOpened()
    for index in range(frame_count):
        frame = np.full((480, 640, 3), 230, dtype=np.uint8)
        x = 30 + (index % 5) * 70
        y = 40 + (index % 3) * 20
        frame[y:y + 350, x:x + 250] = cv2.cvtColor(board_image, cv2.COLOR_GRAY2BGR)
        writer.write(frame)
    writer.release()


def test_video_frames_are_detected_and_limited(tmp_path: Path) -> None:
    video_path = tmp_path / "charuco.avi"
    _test_video(video_path)
    extraction = extract_video_frames(
        video_path.name,
        video_path.read_bytes(),
        max_frames=8,
        candidate_multiplier=2,
    )
    assert extraction.info.width_px == 640
    assert extraction.info.height_px == 480
    assert extraction.info.fps == pytest.approx(20.0)
    assert extraction.info.selected_frames == 8
    assert len(extraction.images) == 8
    assert extraction.timing["stages"][0]["name"] == "video_frame_selection"
    assert all(image.name.endswith(".jpg") for image in extraction.images)


def test_video_rejects_unknown_extension() -> None:
    with pytest.raises(CalibrationError, match="MOV"):
        extract_video_frames("clip.txt", b"not-video")
