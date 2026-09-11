from __future__ import annotations

import logging
import os
import tempfile
from collections.abc import Callable, Iterator
from dataclasses import dataclass, replace
from fractions import Fraction
from pathlib import Path

import av
import cv2
import numpy as np

from cv.timing import StageTiming, TimingReport, elapsed_ms, monotonic_ns

from .undistort import UndistortionCalibration, UndistortionError

LOGGER = logging.getLogger(__name__)

ProgressCallback = Callable[[int, int], None]


@dataclass(frozen=True)
class VideoUndistortionResult:
    output_path: Path
    input_size: tuple[int, int]
    output_size: tuple[int, int]
    fps: float
    processed_frames: int
    duration_seconds: float
    audio_preserved: bool
    field_of_view_alpha: float
    cropped: bool
    timing: dict[str, object] | None = None


def _next_packet(packets: Iterator[av.packet.Packet]) -> av.packet.Packet | None:
    for packet in packets:
        if packet.dts is not None and packet.pts is not None:
            return packet
    return None


def _packet_seconds(packet: av.packet.Packet) -> float:
    if packet.dts is None or packet.time_base is None:
        return float("inf")
    return float(packet.dts * packet.time_base)


def _undistort_video_file_impl(
    input_path: str | Path,
    output_path: str | Path,
    calibration: UndistortionCalibration,
    *,
    crop_to_valid_roi: bool = False,
    field_of_view_alpha: float = 1.0,
    crf: int = 18,
    preset: str = "fast",
    progress_callback: ProgressCallback | None = None,
) -> VideoUndistortionResult:
    """Undistort a video frame-by-frame and copy its audio into an H.264 MP4."""
    source = Path(input_path)
    destination = Path(output_path)
    if source.resolve() == destination.resolve():
        raise UndistortionError("Input and output video paths must be different.")
    if calibration.capture_mode != "video":
        raise UndistortionError("Video correction requires a video calibration JSON.")
    if destination.suffix.lower() != ".mp4":
        raise UndistortionError("Corrected video output must use the .mp4 extension.")
    if not source.is_file():
        raise UndistortionError(f"Could not read input video: {source}")
    try:
        alpha = float(field_of_view_alpha)
    except (TypeError, ValueError) as exc:
        raise UndistortionError("field_of_view_alpha must be between 0 and 1.") from exc
    if not np.isfinite(alpha) or not 0.0 <= alpha <= 1.0:
        raise UndistortionError("field_of_view_alpha must be between 0 and 1.")
    if not 0 <= crf <= 51:
        raise UndistortionError("crf must be between 0 and 51.")
    if preset not in {"ultrafast", "superfast", "veryfast", "faster", "fast", "medium"}:
        raise UndistortionError("Unsupported H.264 encoding preset.")

    capture = cv2.VideoCapture(str(source))
    if not capture.isOpened():
        raise UndistortionError("Could not open the input video or decode its codec.")
    orientation_auto = getattr(cv2, "CAP_PROP_ORIENTATION_AUTO", None)
    if orientation_auto is not None:
        capture.set(orientation_auto, 1)

    audio_input = None
    output_container = None
    temporary_path: Path | None = None
    try:
        fps = float(capture.get(cv2.CAP_PROP_FPS))
        total_frames = int(round(capture.get(cv2.CAP_PROP_FRAME_COUNT)))
        ok, first_frame = capture.read()
        if not ok or first_frame is None:
            raise UndistortionError("Could not decode the first video frame.")
        input_size = (int(first_frame.shape[1]), int(first_frame.shape[0]))
        if input_size != calibration.image_size:
            raise UndistortionError(
                "Video size mismatch after orientation: "
                f"input={input_size[0]}x{input_size[1]}, calibration="
                f"{calibration.image_size[0]}x{calibration.image_size[1]}."
            )
        if fps <= 0:
            raise UndistortionError("Could not read the input video FPS.")
        if calibration.fps is None:
            raise UndistortionError("The video calibration JSON does not contain camera.fps.")
        if abs(fps - calibration.fps) > 0.5:
            raise UndistortionError(
                f"Video FPS mismatch: input={fps:.3f}, calibration={calibration.fps:.3f}."
            )

        new_camera_matrix, roi = cv2.getOptimalNewCameraMatrix(
            calibration.camera_matrix,
            calibration.dist_coeffs,
            calibration.image_size,
            alpha,
            calibration.image_size,
        )
        map_x, map_y = cv2.initUndistortRectifyMap(
            calibration.camera_matrix,
            calibration.dist_coeffs,
            None,
            new_camera_matrix,
            calibration.image_size,
            cv2.CV_32FC1,
        )
        if crop_to_valid_roi:
            x, y, output_width, output_height = (int(value) for value in roi)
            output_width -= output_width % 2
            output_height -= output_height % 2
            if output_width <= 0 or output_height <= 0:
                raise UndistortionError("The valid video crop is empty.")
        else:
            x = y = 0
            output_width, output_height = calibration.image_size
        output_size = (output_width, output_height)

        destination.parent.mkdir(parents=True, exist_ok=True)
        descriptor, temporary_name = tempfile.mkstemp(
            prefix=f".{destination.stem}-", suffix=".mp4", dir=destination.parent
        )
        os.close(descriptor)
        temporary_path = Path(temporary_name)

        audio_input = av.open(str(source))
        input_audio_stream = next(iter(audio_input.streams.audio), None)
        output_container = av.open(
            str(temporary_path), mode="w", format="mp4", options={"movflags": "+faststart"}
        )
        rate = Fraction(str(fps)).limit_denominator(100_000)
        output_video_stream = output_container.add_stream("libx264", rate=rate)
        output_video_stream.width = output_width
        output_video_stream.height = output_height
        output_video_stream.pix_fmt = "yuv420p"
        output_video_stream.options = {"crf": str(crf), "preset": preset}

        output_audio_stream = None
        audio_packets: Iterator[av.packet.Packet] | None = None
        pending_audio: av.packet.Packet | None = None
        if input_audio_stream is not None:
            output_audio_stream = output_container.add_stream_from_template(input_audio_stream)
            audio_packets = iter(audio_input.demux(input_audio_stream))
            pending_audio = _next_packet(audio_packets)

        def mux_audio_until(seconds: float) -> None:
            nonlocal pending_audio
            if audio_packets is None or output_audio_stream is None:
                return
            while pending_audio is not None and _packet_seconds(pending_audio) <= seconds:
                packet = pending_audio
                packet.stream = output_audio_stream
                output_container.mux(packet)
                pending_audio = _next_packet(audio_packets)

        frame = first_frame
        processed = 0
        callback_interval = max(1, total_frames // 200) if total_frames > 0 else 1
        while frame is not None:
            corrected = cv2.remap(
                frame,
                map_x,
                map_y,
                interpolation=cv2.INTER_LINEAR,
                borderMode=cv2.BORDER_CONSTANT,
            )
            if crop_to_valid_roi:
                corrected = corrected[y : y + output_height, x : x + output_width]
            video_frame = av.VideoFrame.from_ndarray(corrected, format="bgr24")
            video_frame.pts = processed
            video_frame.time_base = Fraction(rate.denominator, rate.numerator)
            mux_audio_until(processed / fps)
            for packet in output_video_stream.encode(video_frame):
                output_container.mux(packet)
            processed += 1
            if progress_callback is not None and (
                processed == 1 or processed % callback_interval == 0
            ):
                progress_callback(processed, total_frames)
            ok, next_frame = capture.read()
            frame = next_frame if ok else None

        for packet in output_video_stream.encode():
            output_container.mux(packet)
        final_duration = processed / fps
        mux_audio_until(final_duration + 0.25)
        output_container.close()
        output_container = None
        audio_input.close()
        audio_input = None
        capture.release()
        if processed == 0:
            raise UndistortionError("No video frames were processed.")
        temporary_path.replace(destination)
        temporary_path = None
        if progress_callback is not None:
            progress_callback(processed, total_frames)
        return VideoUndistortionResult(
            output_path=destination,
            input_size=input_size,
            output_size=output_size,
            fps=fps,
            processed_frames=processed,
            duration_seconds=processed / fps,
            audio_preserved=input_audio_stream is not None,
            field_of_view_alpha=alpha,
            cropped=crop_to_valid_roi,
        )
    except UndistortionError:
        raise
    except (av.error.FFmpegError, OSError, ValueError) as exc:
        raise UndistortionError(f"Video correction failed: {exc}") from exc
    finally:
        capture.release()
        if output_container is not None:
            output_container.close()
        if audio_input is not None:
            audio_input.close()
        if temporary_path is not None:
            temporary_path.unlink(missing_ok=True)


def undistort_video_file(
    input_path: str | Path,
    output_path: str | Path,
    calibration: UndistortionCalibration,
    **kwargs,
) -> VideoUndistortionResult:
    started = stage_started = monotonic_ns()
    try:
        result = _undistort_video_file_impl(input_path, output_path, calibration, **kwargs)
    except BaseException as exc:
        status = "aborted" if isinstance(exc, (KeyboardInterrupt, SystemExit)) else "failed"
        timing = TimingReport(elapsed_ms(started), (
            StageTiming("video_undistortion", "processing", status, elapsed_ms(stage_started)),
        )).to_dict()
        LOGGER.info("timing=%s", timing)
        exc.timing = timing  # type: ignore[attr-defined]
        raise
    timing = TimingReport(elapsed_ms(started), (
        StageTiming("video_undistortion", "processing", "success", elapsed_ms(stage_started)),
    )).to_dict()
    LOGGER.info("timing=%s", timing)
    return replace(result, timing=timing)
