"""DB worker bridge: immutable photo bytes on stdin, photo-width.v2 on stdout.

No user path or URL is accepted. The local registered-photo adapter and this
worker share the existing segmentation and connected-corridor implementation.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import shutil
import sys

import road_width_service
import segment_photo
import serve


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check-ready", action="store_true")
    args = parser.parse_args()
    service = serve.LocalSegmentationService()
    try:
        node = os.environ.get("FIRE_LANE_NODE", "node")
        ready, _ = service.check_ready()
        if not ready or not shutil.which(node):
            raise ValueError("Worker unavailable")
        if args.check_ready:
            result = {"ready": True}
        else:
            limit = segment_photo.MAX_PHOTO_BYTES * 4 // 3 + 4096
            raw = sys.stdin.buffer.read(limit + 1)
            if len(raw) > limit:
                raise ValueError("Input too large")
            request = json.loads(raw)
            if not isinstance(request, dict) or set(request) != {
                "content_base64", "reference_width_m", "sha256",
            }:
                raise ValueError("Invalid worker input")
            data = base64.b64decode(request["content_base64"], validate=True)
            if hashlib.sha256(data).hexdigest() != request["sha256"]:
                raise ValueError("Photo mismatch")
            result = road_width_service.analyze_photo_bytes(
                data, request["reference_width_m"], service, serve.run_worker, node=node,
            )
        sys.stdout.write(json.dumps(result, ensure_ascii=True, allow_nan=False) + "\n")
        return 0
    except Exception:
        # Model paths, supplied bytes, credentials and subprocess stderr stay private.
        sys.stderr.write("photo_analysis_worker_failed\n")
        return 1
    finally:
        service.close()


if __name__ == "__main__":
    raise SystemExit(main())
