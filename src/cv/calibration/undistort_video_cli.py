from __future__ import annotations

import argparse
from pathlib import Path

from cv.calibration import load_calibration, undistort_video_file


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Apply a video calibration JSON to one input video."
    )
    parser.add_argument("--input", type=Path, required=True, help="Source video path")
    parser.add_argument("--calibration", type=Path, required=True, help="Video calibration JSON")
    parser.add_argument("--output", type=Path, required=True, help="Corrected .mp4 path")
    parser.add_argument("--expected-device", default=None)
    parser.add_argument("--expected-lens", default=None)
    parser.add_argument("--crop-valid-roi", action="store_true")
    parser.add_argument("--field-of-view-alpha", type=float, default=1.0)
    parser.add_argument("--crf", type=int, default=18, help="H.264 quality, lower is better (0-51)")
    parser.add_argument(
        "--preset",
        choices=["ultrafast", "superfast", "veryfast", "faster", "fast", "medium"],
        default="fast",
    )
    return parser


def main() -> int:
    args = build_parser().parse_args()
    try:
        calibration = load_calibration(
            args.calibration,
            expected_device=args.expected_device,
            expected_lens=args.expected_lens,
            expected_capture_mode="video",
        )
        last_percent = -1

        def progress(processed: int, total: int) -> None:
            nonlocal last_percent
            percent = min(100, int(processed * 100 / total)) if total > 0 else 0
            if percent >= last_percent + 5 or percent == 100:
                print(f"Progress: {percent}% ({processed}/{total})")
                last_percent = percent

        result = undistort_video_file(
            args.input,
            args.output,
            calibration,
            crop_to_valid_roi=args.crop_valid_roi,
            field_of_view_alpha=args.field_of_view_alpha,
            crf=args.crf,
            preset=args.preset,
            progress_callback=progress,
        )
    except (ValueError, OSError) as exc:
        print(f"ERROR: {exc}")
        return 2
    print(f"Saved: {result.output_path}")
    print(f"Frames: {result.processed_frames}, FPS: {result.fps:.3f}")
    print(f"Output size: {result.output_size[0]}x{result.output_size[1]}")
    print(f"Audio preserved: {'yes' if result.audio_preserved else 'no audio track'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
