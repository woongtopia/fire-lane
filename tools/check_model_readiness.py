"""Check the pinned model with a synthetic in-memory image, not a field result.

Run this with the AI Python environment. The caller bounds its execution time.
The 32 x 32 synthetic input checks loading and warm-up inference only, not model
accuracy. No photograph, prediction, width, or passability is saved or returned.
"""
from __future__ import annotations

import argparse
import importlib.util
import io
import json
import os
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

import segment_photo

try:
    from contracts.model_readiness import MODEL_READINESS_SCHEMA
except ImportError:
    # A separate PC AI Python does not have the repository packages installed; the
    # api-ai image copies them. Load the same canonical file by path instead of
    # changing sys.path (tests/test_layering.py forbids that).
    _spec = importlib.util.spec_from_file_location(
        "_firelane_model_readiness",
        Path(__file__).resolve().parents[1] / "src" / "contracts" / "model_readiness.py")
    _contract = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(_contract)
    MODEL_READINESS_SCHEMA = _contract.MODEL_READINESS_SCHEMA


def check_ready(model_dir: Path) -> str:
    """Return a fixed diagnostic code, never model paths or exception text."""
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    # Dependency/model messages may include local paths. Suppress them even
    # during cleanup; only main's bounded internal contract reaches the caller.
    with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
        photo = None
        phase = "model_files_invalid"
        reason = "ready"
        try:
            segment_photo.verify_model_files(model_dir)
            phase = "dependency_missing"
            from PIL import Image

            phase = "image_prepare_failed"
            photo = Image.new("RGB", (32, 32), (0, 0, 0))
            phase = "inference_failed"
            segment_photo.infer_labels(photo, model_dir)
        except ImportError:
            reason = "dependency_missing"
        except Exception:
            reason = phase
        finally:
            if photo is not None:
                try:
                    photo.close()
                except Exception:
                    # Keep the first failure when inference and cleanup fail.
                    if reason == "ready":
                        reason = "image_cleanup_failed"
    return reason


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Check local pinned model readiness")
    parser.add_argument("--model-dir", required=True, type=Path)
    args = parser.parse_args(argv)
    reason = check_ready(args.model_dir)
    ready = reason == "ready"
    payload = {"schema": MODEL_READINESS_SCHEMA, "ready": ready, "reason": reason}
    if ready:
        payload["model"] = {"id": segment_photo.MODEL_ID,
                            "revision": segment_photo.MODEL_REVISION,
                            "weights_sha256": segment_photo.WEIGHTS_SHA256}
    print(json.dumps(payload))
    return 0 if ready else 1


if __name__ == "__main__":
    raise SystemExit(main())
