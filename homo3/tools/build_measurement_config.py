from __future__ import annotations

import argparse
import json
from pathlib import Path

import cv2
import numpy as np


def main() -> None:
    parser = argparse.ArgumentParser(description="내부 파라미터와 도로 기준점으로 측정 설정을 만듭니다.")
    parser.add_argument("--intrinsics", required=True)
    parser.add_argument(
        "--src-points",
        required=True,
        nargs=8,
        type=float,
        metavar=("FL_X", "FL_Y", "FR_X", "FR_Y", "NR_X", "NR_Y", "NL_X", "NL_Y"),
        help="왜곡 보정 영상의 도로 사각형: 먼 좌/우, 가까운 우/좌 순서",
    )
    parser.add_argument("--road-width-m", required=True, type=float)
    parser.add_argument("--segment-length-m", required=True, type=float)
    parser.add_argument("--meters-per-pixel", type=float, default=0.02)
    parser.add_argument("--reference-vehicle-width-m", type=float, default=2.5)
    parser.add_argument("--output", default="measurement_config.json")
    args = parser.parse_args()

    if min(args.road_width_m, args.segment_length_m, args.meters_per_pixel) <= 0:
        raise ValueError("도로 폭, 구간 길이, 픽셀 축척은 양수여야 합니다.")

    intrinsics = json.loads(Path(args.intrinsics).read_text(encoding="utf-8"))
    output_width = int(round(args.road_width_m / args.meters_per_pixel))
    output_height = int(round(args.segment_length_m / args.meters_per_pixel))
    source = np.asarray(args.src_points, dtype=np.float32).reshape(4, 2)
    destination = np.asarray(
        [[0, 0], [output_width - 1, 0], [output_width - 1, output_height - 1], [0, output_height - 1]],
        dtype=np.float32,
    )
    homography = cv2.getPerspectiveTransform(source, destination)

    payload = {
        "camera_matrix": intrinsics["camera_matrix"],
        "dist_coeffs": intrinsics["dist_coeffs"],
        "image_size": intrinsics["image_size"],
        "homography": homography.tolist(),
        "output_size": [output_width, output_height],
        "meters_per_pixel": args.meters_per_pixel,
        "reference_vehicle_width_m": args.reference_vehicle_width_m,
    }
    Path(args.output).write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"완료: {args.output} ({output_width}x{output_height}px)")


if __name__ == "__main__":
    main()
