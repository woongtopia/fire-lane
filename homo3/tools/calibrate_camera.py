from __future__ import annotations

import argparse
import glob
import json
from pathlib import Path

import cv2
import numpy as np


def main() -> None:
    parser = argparse.ArgumentParser(description="체커보드 사진으로 카메라 내부 파라미터를 계산합니다.")
    parser.add_argument("--images", required=True, help='예: "calibration/*.jpg"')
    parser.add_argument("--cols", type=int, required=True, help="체커보드 내부 코너 열 개수")
    parser.add_argument("--rows", type=int, required=True, help="체커보드 내부 코너 행 개수")
    parser.add_argument("--square-size-m", type=float, required=True, help="체커보드 한 칸 크기(m)")
    parser.add_argument("--output", default="intrinsics.json")
    args = parser.parse_args()

    pattern_points = np.zeros((args.rows * args.cols, 3), np.float32)
    pattern_points[:, :2] = np.mgrid[0 : args.cols, 0 : args.rows].T.reshape(-1, 2)
    pattern_points *= args.square_size_m

    object_points: list[np.ndarray] = []
    image_points: list[np.ndarray] = []
    image_size: tuple[int, int] | None = None

    paths = sorted(glob.glob(args.images))
    for path in paths:
        image = cv2.imread(path)
        if image is None:
            continue
        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
        current_size = (gray.shape[1], gray.shape[0])
        if image_size is not None and current_size != image_size:
            raise ValueError("모든 캘리브레이션 사진의 해상도가 같아야 합니다.")
        image_size = current_size
        found, corners = cv2.findChessboardCorners(gray, (args.cols, args.rows))
        if found:
            corners = cv2.cornerSubPix(
                gray,
                corners,
                (11, 11),
                (-1, -1),
                (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 30, 0.001),
            )
            object_points.append(pattern_points)
            image_points.append(corners)

    if image_size is None or len(object_points) < 8:
        raise RuntimeError("코너가 검출된 체커보드 사진이 8장 이상 필요합니다.")

    rms, camera_matrix, dist_coeffs, _, _ = cv2.calibrateCamera(
        object_points, image_points, image_size, None, None
    )
    payload = {
        "camera_matrix": camera_matrix.tolist(),
        "dist_coeffs": dist_coeffs.reshape(-1).tolist(),
        "image_size": list(image_size),
        "calibration_rms": float(rms),
        "valid_images": len(object_points),
    }
    Path(args.output).write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"완료: {args.output} (유효 사진 {len(object_points)}장, RMS {rms:.4f})")


if __name__ == "__main__":
    main()
