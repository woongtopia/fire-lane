"""Check packaged AI -> existing width calculation; no HTTP, DB or S3 writes.

This is an operator check, not a feature API or a passability decision. Missing
reference width stays missing. Model and input files can be mounted read-only.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import sys
from pathlib import Path

import road_width_service
import segment_photo
import serve


class RuntimeCheckError(ValueError):
    """Only a fixed stage code is safe for the diagnostic output."""


def positive_width(value: str) -> float:
    try:
        width = float(value)
    except ValueError:
        raise argparse.ArgumentTypeError("reference width must be finite and positive") from None
    if not math.isfinite(width) or width <= 0:
        raise argparse.ArgumentTypeError("reference width must be finite and positive")
    return width


def run_check(
    photo: Path, *, model_dir: Path | None = None, reference_width_m: float | None = None,
) -> dict:
    if reference_width_m is not None and not road_width_service.positive_number(reference_width_m):
        raise RuntimeCheckError("invalid_reference_width")
    try:
        with photo.open("rb") as handle:
            data = handle.read(segment_photo.MAX_PHOTO_BYTES + 1)
    except OSError:
        raise RuntimeCheckError("photo_read_failed") from None
    if not 0 < len(data) <= segment_photo.MAX_PHOTO_BYTES:
        raise RuntimeCheckError("photo_size_invalid")

    service = serve.LocalSegmentationService(model_dir=model_dir)
    try:
        try:
            preview = service.analyze(data)
        except (serve.LocalAnalysisError, OSError, ValueError):
            raise RuntimeCheckError("segmentation_failed") from None
        if preview.get("source", {}).get("sha256") != hashlib.sha256(data).hexdigest():
            raise RuntimeCheckError("source_mismatch")
        request = json.dumps(
            {"preview": preview, "reference_width_m": reference_width_m},
            ensure_ascii=True, allow_nan=False,
        ).encode("utf-8")
        try:
            code, encoded = serve.run_worker(
                [os.environ.get("FIRE_LANE_NODE", "node"),
                 str(Path(__file__).resolve().with_name("estimate_photo_width.mjs"))],
                request, timeout=30, max_output=65536,
            )
        except (serve.LocalAnalysisError, OSError):
            raise RuntimeCheckError("width_worker_failed") from None
        if code:
            raise RuntimeCheckError("width_worker_failed")
        try:
            result = json.loads(encoded)
            road_width_service.validate_minimum_result(result, preview, reference_width_m)
            summary = {
                "status": "ok", "check": "ai_runtime_only", "photo_bytes": len(data),
                "segmentation_schema": preview["schema"], "width_schema": result["schema"],
                "width_status": result["status"], "reference_width_m": reference_width_m,
                "width_m": result["width_m"], "ratio": result["ratio"], "reason": result["reason"],
                "review_required": result["review_required"], "passability": result["passability"],
                "worker_closed": True,
            }
            # Missing nullable fields/non-finite values are invalid results, not CLI tracebacks.
            json.dumps(summary, ensure_ascii=True, allow_nan=False)
        except (ValueError, TypeError, KeyError, OverflowError):
            raise RuntimeCheckError("width_result_invalid") from None
    finally:
        try:
            service.close()
        except (serve.LocalAnalysisError, OSError):
            raise RuntimeCheckError("worker_cleanup_failed") from None
    return summary


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--photo", type=Path, required=True)
    parser.add_argument("--model-dir", type=Path)
    parser.add_argument(
        "--reference-width-m", type=positive_width,
        help="Use only the verified GIS reference for this photo; omit if unknown.",
    )
    args = parser.parse_args(argv)
    try:
        summary = run_check(
            args.photo, model_dir=args.model_dir, reference_width_m=args.reference_width_m,
        )
    except RuntimeCheckError as exc:
        # Never print the photo path, hash, model path or original exception.
        print(json.dumps({"status": "failed", "reason": str(exc)}, ensure_ascii=True))
        return 1
    print(json.dumps(summary, ensure_ascii=True, allow_nan=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
