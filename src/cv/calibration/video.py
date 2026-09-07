from __future__ import annotations

import logging
import tempfile
from collections.abc import Sequence
from dataclasses import dataclass, replace
from pathlib import Path

import cv2
import numpy as np

from cv.timing import StageTiming, TimingReport, elapsed_ms, monotonic_ns

from .charuco import CalibrationError, ImageInput, create_board
from .models import BoardSpec

LOGGER = logging.getLogger(__name__)

SUPPORTED_VIDEO_SUFFIXES = {".mov", ".mp4", ".m4v", ".avi"}


@dataclass(frozen=True)
class VideoInfo:
    width_px: int
    height_px: int
    fps: float
    total_frames: int
    duration_seconds: float
    sampled_frames: int
    detected_frames: int
    selected_frames: int


@dataclass(frozen=True)
class VideoExtraction:
    info: VideoInfo
    images: list[ImageInput]
    selection_rows: list[dict[str, object]]
    timing: dict[str, object] | None = None


@dataclass(frozen=True)
class _Candidate:
    frame_index: int
    charuco_corners: int
    marker_count: int
    sharpness: float
    feature: tuple[float, ...]

    @property
    def quality(self) -> float:
        return self.charuco_corners * 1000.0 + self.marker_count * 20.0 + min(self.sharpness, 500.0)


def _sample_indices(total_frames: int, target: int) -> list[int]:
    if total_frames <= 0:
        return []
    count = min(total_frames, max(1, target))
    return sorted({int(round(value)) for value in np.linspace(0, total_frames - 1, count)})


def _scaled_gray(frame: np.ndarray, max_side: int = 1920) -> tuple[np.ndarray, float]:
    height, width = frame.shape[:2]
    scale = min(1.0, max_side / max(width, height))
    if scale < 1.0:
        frame = cv2.resize(frame, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
    return cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY), scale


def _detect_candidate(frame: np.ndarray, frame_index: int, detector) -> _Candidate | None:
    gray, scale = _scaled_gray(frame)
    charuco_corners, charuco_ids, _marker_corners, marker_ids = detector.detectBoard(gray)
    count = 0 if charuco_ids is None else int(len(charuco_ids))
    if count < 6 or charuco_corners is None:
        return None
    points = np.asarray(charuco_corners, dtype=np.float32).reshape(-1, 2)
    height, width = gray.shape[:2]
    centre = points.mean(axis=0)
    span = np.ptp(points, axis=0)
    coverage = float(np.sqrt(max(float(span[0] * span[1]), 0.0) / (width * height)))
    covariance = np.cov(points.T)
    eigenvalues, eigenvectors = np.linalg.eigh(covariance)
    principal = eigenvectors[:, int(np.argmax(eigenvalues))]
    angle = float(np.arctan2(principal[1], principal[0]))
    shape_ratio = float(np.sqrt(max(eigenvalues[0], 0.0) / max(eigenvalues[1], 1e-9)))
    sharpness = float(cv2.Laplacian(gray, cv2.CV_64F).var())
    return _Candidate(
        frame_index=frame_index,
        charuco_corners=count,
        marker_count=0 if marker_ids is None else int(len(marker_ids)),
        sharpness=sharpness,
        feature=(
            float(centre[0] / width),
            float(centre[1] / height),
            coverage,
            0.25 * float(np.cos(2.0 * angle)),
            0.25 * float(np.sin(2.0 * angle)),
            0.25 * shape_ratio,
        ),
    )


def _select_diverse(candidates: Sequence[_Candidate], limit: int) -> list[_Candidate]:
    if len(candidates) <= limit:
        return sorted(candidates, key=lambda item: item.frame_index)
    remaining = list(candidates)
    selected = [max(remaining, key=lambda item: item.quality)]
    remaining.remove(selected[0])
    while remaining and len(selected) < limit:
        def rank(item: _Candidate) -> tuple[float, float]:
            feature = np.asarray(item.feature)
            distance = min(
                float(np.linalg.norm(feature - np.asarray(chosen.feature))) for chosen in selected
            )
            return distance, item.quality
        chosen = max(remaining, key=rank)
        selected.append(chosen)
        remaining.remove(chosen)
    return sorted(selected, key=lambda item: item.frame_index)


def _extract_video_frames_impl(
    video_name: str,
    video_bytes: bytes,
    board_spec: BoardSpec | None = None,
    *,
    max_frames: int = 30,
    candidate_multiplier: int = 6,
) -> VideoExtraction:
    """Sample one video and return up to 30 sharp, spatially diverse ChArUco frames."""
    suffix = Path(video_name).suffix.lower()
    if suffix not in SUPPORTED_VIDEO_SUFFIXES:
        raise CalibrationError("영상은 MOV, MP4, M4V 또는 AVI 원본만 지원합니다.")
    if not video_bytes:
        raise CalibrationError("업로드한 영상 파일이 비어 있습니다.")
    if not 1 <= max_frames <= 30:
        raise CalibrationError("선택 프레임 수는 1~30이어야 합니다.")

    spec = board_spec or BoardSpec()
    board = create_board(spec)
    if not hasattr(cv2.aruco, "CharucoDetector"):
        raise CalibrationError("현재 OpenCV에는 CharucoDetector가 없습니다.")
    detector = cv2.aruco.CharucoDetector(board)

    temporary_path: Path | None = None
    capture = None
    try:
        with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as temporary:
            temporary.write(video_bytes)
            temporary_path = Path(temporary.name)
        capture = cv2.VideoCapture(str(temporary_path))
        if not capture.isOpened():
            raise CalibrationError("영상을 열 수 없습니다. 원본 코덱 또는 파일 손상을 확인하세요.")
        orientation_auto = getattr(cv2, "CAP_PROP_ORIENTATION_AUTO", None)
        if orientation_auto is not None:
            capture.set(orientation_auto, 1)
        fps = float(capture.get(cv2.CAP_PROP_FPS))
        total_frames = int(round(capture.get(cv2.CAP_PROP_FRAME_COUNT)))
        if fps <= 0 or total_frames <= 0:
            raise CalibrationError("영상의 fps 또는 전체 프레임 수를 읽을 수 없습니다.")

        indices = _sample_indices(total_frames, max_frames * max(1, candidate_multiplier))
        candidates: list[_Candidate] = []
        frame_size: tuple[int, int] | None = None
        for frame_index in indices:
            capture.set(cv2.CAP_PROP_POS_FRAMES, frame_index)
            ok, frame = capture.read()
            if not ok or frame is None:
                continue
            size = (int(frame.shape[1]), int(frame.shape[0]))
            if frame_size is None:
                frame_size = size
            elif size != frame_size:
                continue
            candidate = _detect_candidate(frame, frame_index, detector)
            if candidate is not None:
                candidates.append(candidate)
        if frame_size is None:
            raise CalibrationError("영상에서 프레임을 읽지 못했습니다.")
        selected = _select_diverse(candidates, max_frames)

        images: list[ImageInput] = []
        rows: list[dict[str, object]] = []
        stem = Path(video_name).stem
        for candidate in selected:
            capture.set(cv2.CAP_PROP_POS_FRAMES, candidate.frame_index)
            ok, frame = capture.read()
            if not ok or frame is None:
                continue
            encoded_ok, encoded = cv2.imencode(
                ".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 95]
            )
            if not encoded_ok:
                continue
            name = f"{stem}_frame_{candidate.frame_index:06d}.jpg"
            images.append(ImageInput(name=name, data=encoded.tobytes()))
            rows.append({
                "프레임": candidate.frame_index,
                "시간(초)": round(candidate.frame_index / fps, 2),
                "ChArUco 코너": candidate.charuco_corners,
                "ArUco 마커": candidate.marker_count,
                "선명도": round(candidate.sharpness, 1),
            })
        width, height = frame_size
        return VideoExtraction(
            info=VideoInfo(
                width_px=width,
                height_px=height,
                fps=fps,
                total_frames=total_frames,
                duration_seconds=total_frames / fps,
                sampled_frames=len(indices),
                detected_frames=len(candidates),
                selected_frames=len(images),
            ),
            images=images,
            selection_rows=rows,
        )
    finally:
        if capture is not None:
            capture.release()
        if temporary_path is not None:
            temporary_path.unlink(missing_ok=True)


def extract_video_frames(
    video_name: str,
    video_bytes: bytes,
    board_spec: BoardSpec | None = None,
    *,
    max_frames: int = 30,
    candidate_multiplier: int = 6,
) -> VideoExtraction:
    started = stage_started = monotonic_ns()
    try:
        result = _extract_video_frames_impl(
            video_name, video_bytes, board_spec, max_frames=max_frames,
            candidate_multiplier=candidate_multiplier,
        )
    except BaseException as exc:
        status = "aborted" if isinstance(exc, (KeyboardInterrupt, SystemExit)) else "failed"
        timing = TimingReport(elapsed_ms(started), (
            StageTiming("video_frame_selection", "processing", status, elapsed_ms(stage_started)),
        )).to_dict()
        LOGGER.info("timing=%s", timing)
        exc.timing = timing  # type: ignore[attr-defined]
        raise
    timing = TimingReport(elapsed_ms(started), (
        StageTiming("video_frame_selection", "processing", "success", elapsed_ms(stage_started)),
    )).to_dict()
    LOGGER.info("timing=%s", timing)
    return replace(result, timing=timing)
