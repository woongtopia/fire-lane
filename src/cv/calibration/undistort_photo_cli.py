from __future__ import annotations

import argparse
from pathlib import Path

from cv.calibration import load_calibration, undistort_image_file


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Apply a photo calibration JSON to one input photo."
    )
    parser.add_argument("--input", type=Path, required=True, help="Source photo path")
    parser.add_argument(
        "--calibration",
        type=Path,
        required=True,
        help="Calibration JSON path",
    )
    parser.add_argument("--output", type=Path, required=True, help="Corrected photo path")
    parser.add_argument("--expected-device", default=None)
    parser.add_argument("--expected-lens", default=None)
    parser.add_argument(
        "--input-rotation",
        choices=["auto", "clockwise_90", "counterclockwise_90", "rotate_180"],
        default="auto",
        help="Manual rotation applied after EXIF orientation and before undistortion.",
    )
    parser.add_argument(
        "--crop-valid-roi",
        action="store_true",
        help="Crop to valid_roi_xywh. This changes the output size and coordinate origin.",
    )
    parser.add_argument(
        "--field-of-view-alpha",
        type=float,
        default=None,
        help=(
            "Output field-of-view balance from 0 to 1. "
            "0 removes blank borders but looks more zoomed; 1 preserves more view. "
            "Omit to use the matrix stored in the JSON."
        ),
    )
    return parser


def main() -> None:
    args = build_parser().parse_args()
    calibration = load_calibration(
        args.calibration,
        expected_device=args.expected_device,
        expected_lens=args.expected_lens,
        expected_capture_mode="photo",
    )
    output = undistort_image_file(
        args.input,
        args.output,
        calibration,
        input_rotation=args.input_rotation,
        crop_to_valid_roi=args.crop_valid_roi,
        field_of_view_alpha=args.field_of_view_alpha,
    )
    width, height = calibration.image_size
    print(f"Calibration: {calibration.calib_id}")
    print(f"Input requirement: {calibration.device}, {calibration.lens}, {width}x{height}, photo")
    print(
        "Field-of-view alpha: "
        + ("JSON default" if args.field_of_view_alpha is None else str(args.field_of_view_alpha))
    )
    print(f"Saved: {output}")


if __name__ == "__main__":
    main()
