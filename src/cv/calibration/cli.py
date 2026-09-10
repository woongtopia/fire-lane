from __future__ import annotations

import argparse
from pathlib import Path

from cv.calibration import (
    BoardSpec,
    CalibrationError,
    CameraMetadata,
    analyze_images,
    calibrate_analysis,
)
from cv.calibration.io import collect_image_paths, load_image_inputs, save_json
from cv.calibration.models import (
    BOARD_MARKER_LENGTH_MM,
    BOARD_SQUARE_LENGTH_MM,
    CAMERA_PROFILES,
)
from cv.calibration.photo_checks import inspect_photo_inputs, require_photo_checks


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Calibrate a camera with up to 30 ChArUco frames.")
    parser.add_argument("--input-dir", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--calib-id", required=True)
    parser.add_argument("--owner", required=True)
    parser.add_argument("--device", required=True)
    parser.add_argument(
        "--lens",
        help="Lens/zoom label. Registered owners use the fixed capture profile by default.",
    )
    parser.add_argument("--capture-mode", choices=("photo", "video"), default="photo")
    parser.add_argument("--fps", type=float)
    parser.add_argument("--resolution-label", default="")
    parser.add_argument("--captured-on", default="")
    parser.add_argument("--squares-x", type=int, default=5)
    parser.add_argument("--squares-y", type=int, default=7)
    parser.add_argument("--square-size-mm", type=float, default=BOARD_SQUARE_LENGTH_MM)
    parser.add_argument("--marker-size-mm", type=float, default=BOARD_MARKER_LENGTH_MM)
    parser.add_argument("--dictionary", default="DICT_4X4_50")
    parser.add_argument("--min-corners", type=int, default=6)
    return parser


def main() -> int:
    args = build_parser().parse_args()
    try:
        paths = collect_image_paths(args.input_dir, max_images=30)
        images = load_image_inputs(paths)
        board = BoardSpec(
            squares_x=args.squares_x,
            squares_y=args.squares_y,
            square_length_m=args.square_size_mm / 1000.0,
            marker_length_m=args.marker_size_mm / 1000.0,
            dictionary_name=args.dictionary,
        )
        profile = CAMERA_PROFILES.get(args.owner)
        lens = args.lens
        if lens is None and profile is not None:
            lens = str(profile[f"{args.capture_mode}_lens"])
        if lens is None:
            lens = "1x"
        video_settings = (
            dict(profile["video_capture_settings"])
            if args.capture_mode == "video" and profile is not None
            else None
        )
        metadata = CameraMetadata(
            owner=args.owner,
            device=args.device,
            lens=lens,
            capture_mode=args.capture_mode,
            resolution_label=args.resolution_label,
            fps=args.fps,
            captured_on=args.captured_on,
            capture_settings=video_settings,
        )
        if args.capture_mode == "photo":
            require_photo_checks(inspect_photo_inputs(images, metadata))
        analysis = analyze_images(images, board, min_corners=args.min_corners)
        run = calibrate_analysis(analysis, metadata, args.calib_id)
        save_json(run.payload, args.output)
    except (CalibrationError, ValueError) as exc:
        print(f"ERROR: {exc}")
        return 2

    print(f"Saved: {args.output}")
    print(f"Input images: {run.payload['input_images']}")
    print(f"Valid images: {run.payload['valid_images']}")
    print(f"Calibration RMS: {run.payload['calibration_rms_px']:.4f} px")
    print(f"Quality: {run.payload['quality']['status']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
