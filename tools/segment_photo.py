"""Local SegFormer preview only: no uploads, metric widths, or passability decisions."""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import io
import json
import math
import os
import sys
import time
from collections.abc import Iterable
from numbers import Integral
from pathlib import Path
from typing import Any

SCHEMA = "firelane.segmentation-preview.v1"
MODEL_ID = "nvidia/segformer-b2-finetuned-cityscapes-1024-1024"
MODEL_REVISION = "0c7deb3b8c00f93d13c5e2d69763810e2114df0d"
WEIGHTS_SHA256 = "9da37afadcec53d31c5f5c5c8a4eedd6b9d04f89bd1a31c7794c56599a97a550"
WEIGHTS_PROVENANCE = "SFconvertbot conversion PR #3; not merged main"
INPUT_SIZE = 512
MASK_MAX_SIDE = 1024
MAX_PHOTO_BYTES = 40 * 1024 * 1024
MAX_PHOTO_PIXELS = 40_000_000
# 작업자 한 번 교환의 최대 사진 수(#418). B2 모델 약 1.5 GB + 사진당 약 0.45 GB(11/6 시험)라
# 8 GB 환경에서도 넘치지 않는 상한이다. 서버가 더 많이 보내면 serve.py가 이 수로 나눠 보낸다.
MAX_BATCH_PHOTOS = 4
MODEL_FILES = ("config.json", "preprocessor_config.json", "model.safetensors")
BATCH_HEADER_MAX_BYTES = 64
REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
LABELS = (
    "road", "sidewalk", "building", "wall", "fence", "pole", "traffic light",
    "traffic sign", "vegetation", "terrain", "sky", "person", "rider", "car",
    "truck", "bus", "train", "motorcycle", "bicycle",
)


class PreviewError(ValueError):
    """A validation failure safe to display without photo paths or metadata."""


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def mask_size(width: int, height: int) -> tuple[int, int]:
    if min(width, height) < 1 or width * height > MAX_PHOTO_PIXELS:
        raise PreviewError("Photo dimensions are outside the supported range.")
    scale = min(1.0, MASK_MAX_SIDE / max(width, height))
    return max(1, math.floor(width * scale + 0.5)), max(1, math.floor(height * scale + 0.5))


def encode_runs(values: Iterable[int], *, width: int, height: int) -> list[list[int]]:
    """Encode row-major labels as [label, positive run length] pairs."""
    if min(width, height) < 1 or max(width, height) > MASK_MAX_SIDE:
        raise PreviewError("Invalid mask dimensions.")
    runs: list[list[int]] = []
    total = 0
    for value in values:
        if isinstance(value, bool) or not isinstance(value, Integral) or not 0 <= value < len(LABELS):
            raise PreviewError("Mask contains an invalid Cityscapes label.")
        total += 1
        if total > width * height:
            raise PreviewError("Mask pixel count does not match its dimensions.")
        label = int(value)
        if runs and runs[-1][0] == label:
            runs[-1][1] += 1
        else:
            runs.append([label, 1])
    if total != width * height:
        raise PreviewError("Mask pixel count does not match its dimensions.")
    return runs


def load_photo_bytes(data: bytes) -> tuple[Any, dict[str, Any]]:
    """Decode only the primary frame and retain the submitted file's exact hash."""
    from PIL import Image, ImageOps, UnidentifiedImageError

    if not data or len(data) > MAX_PHOTO_BYTES:
        raise PreviewError("Photo is empty or larger than 40 MiB.")
    try:
        with Image.open(io.BytesIO(data)) as opened:
            if opened.format not in {"JPEG", "MPO", "PNG", "WEBP"}:
                raise PreviewError("Only JPEG, MPO, PNG and WebP photos are supported.")
            opened.seek(0)
            mask_size(*opened.size)
            photo = ImageOps.exif_transpose(opened).convert("RGB")
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError,
            Image.DecompressionBombWarning) as exc:
        raise PreviewError("Photo cannot be decoded safely.") from exc
    return photo, {
        "sha256": hashlib.sha256(data).hexdigest(),
        "width": photo.width,
        "height": photo.height,
    }


def load_photo(path: Path) -> tuple[Any, dict[str, Any]]:
    if not path.is_file() or path.stat().st_size > MAX_PHOTO_BYTES:
        raise PreviewError("Photo is missing or larger than 40 MiB.")
    with path.open("rb") as handle:
        data = handle.read(MAX_PHOTO_BYTES + 1)
    return load_photo_bytes(data)


def verify_model_files(model_dir: Path) -> None:
    if not model_dir.is_dir() or any(not (model_dir / name).is_file() for name in MODEL_FILES):
        raise PreviewError("The three required local model files are missing.")
    if sha256_file(model_dir / "model.safetensors") != WEIGHTS_SHA256:
        raise PreviewError("Local safetensors checksum does not match the pinned revision.")
    config = json.loads((model_dir / "config.json").read_text(encoding="utf-8"))
    if config.get("model_type") != "segformer":
        raise PreviewError("Local model is not SegFormer.")
    if config.get("id2label") != {str(i): label for i, label in enumerate(LABELS)}:
        raise PreviewError("Local model labels do not match the 19 Cityscapes labels.")


def load_model(model_dir: Path) -> tuple[Any, Any]:
    """Load the pinned processor and model from local files only."""
    # Do not resolve remote revisions or download missing files.
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    try:
        from transformers import SegformerForSemanticSegmentation, SegformerImageProcessor
    except ImportError as exc:
        raise PreviewError(
            "This Python environment needs torch, transformers and safetensors; no packages were installed."
        ) from exc

    processor = SegformerImageProcessor.from_pretrained(
        str(model_dir), local_files_only=True,
        do_resize=True, size={"height": INPUT_SIZE, "width": INPUT_SIZE},
        do_reduce_labels=False,
    )
    model = SegformerForSemanticSegmentation.from_pretrained(
        str(model_dir), local_files_only=True, use_safetensors=True, trust_remote_code=False,
    ).to("cpu").eval()
    if model.config.id2label != dict(enumerate(LABELS)):
        raise PreviewError("Loaded model labels differ from the pinned preview contract.")
    return processor, model


def infer_label_batch(photos: list[Any], loaded: tuple[Any, Any]) -> tuple[list[Any], float]:
    """Segment several photos in one model call; each label map keeps its own photo's size.

    Returns the labels in input order and the seconds the whole call took (#418).
    """
    import torch

    processor, model = loaded
    inputs = processor(images=list(photos), return_tensors="pt")
    if tuple(inputs["pixel_values"].shape) != (len(photos), 3, INPUT_SIZE, INPUT_SIZE):
        raise PreviewError("Model preprocessing did not produce the required 512 x 512 input.")
    inputs = {key: value.to("cpu") for key, value in inputs.items()}
    sizes = [mask_size(photo.width, photo.height) for photo in photos]
    started = time.perf_counter()
    labels = []
    with torch.inference_mode():
        logits = model(**inputs).logits
        if logits.ndim != 4 or logits.shape[0] != len(photos) or logits.shape[1] != len(LABELS):
            raise PreviewError("Model output does not contain the required 19 label planes.")
        for index, (width, height) in enumerate(sizes):
            resized = torch.nn.functional.interpolate(
                logits[index:index + 1], size=(height, width), mode="bilinear", align_corners=False,
            )
            labels.append(resized.argmax(dim=1)[0].to(dtype=torch.uint8).cpu().numpy())
    return labels, time.perf_counter() - started


def infer_labels(photo: Any, model_dir: Path) -> tuple[Any, float]:
    labels, seconds = infer_label_batch([photo], load_model(model_dir))
    return labels[0], seconds


def model_file_key(model_dir: Path) -> tuple:
    """(mtime_ns, size) of each model file; a change means the checksum must be verified again.

    Shared by the stream worker's resident model and serve's readiness check. Raises OSError.
    """
    return tuple((stat.st_mtime_ns, stat.st_size) for stat in
                 ((model_dir / name).stat() for name in MODEL_FILES))


class ResidentModel:
    """Keep one loaded model in the stream worker until a model file changes (#418).

    The pinned checksum is verified on every (re)load, not on every photo. Files that change
    while being verified or loaded are not kept; the next exchange verifies them again.
    """

    def __init__(self, model_dir: Path):
        self.model_dir = model_dir.expanduser().resolve()
        self._key = None
        self._loaded = None

    def _file_key(self) -> tuple:
        try:
            return model_file_key(self.model_dir)
        except OSError as exc:
            self._key = self._loaded = None
            raise PreviewError("The three required local model files are missing.") from exc

    def get(self) -> tuple[Any, Any]:
        key = self._file_key()
        if key != self._key:
            self._key = self._loaded = None
            verify_model_files(self.model_dir)
            loaded = load_model(self.model_dir)
            if self._file_key() != key:
                raise PreviewError("Local model files changed while loading; try again.")
            self._loaded, self._key = loaded, key
        return self._loaded


def build_preview(source: dict[str, Any], values: Iterable[int], inference_seconds: float) -> dict:
    if not math.isfinite(inference_seconds) or inference_seconds < 0:
        raise PreviewError("Inference timing is invalid.")
    width, height = mask_size(source["width"], source["height"])
    return {
        "schema": SCHEMA,
        "source": {key: source[key] for key in ("sha256", "width", "height")},
        "model": {
            "id": MODEL_ID,
            "revision": MODEL_REVISION,
            "weights_sha256": WEIGHTS_SHA256,
            "input_width": INPUT_SIZE,
            "input_height": INPUT_SIZE,
            "device": "cpu",
            "weights_provenance": WEIGHTS_PROVENANCE,
        },
        "mask": {"width": width, "height": height,
                 "runs": encode_runs(values, width=width, height=height)},
        "labels": list(LABELS),
        "inference_seconds": round(inference_seconds, 6),
        "width_m": None,
        "passability": None,
    }


def validate_output(path: Path) -> Path:
    resolved = path.expanduser().resolve()
    if resolved.is_relative_to(REPOSITORY_ROOT.resolve()):
        raise PreviewError("Save preview JSON outside the repository, for example in the OS temp folder.")
    if resolved.suffix.lower() != ".json":
        raise PreviewError("Output must use the .json extension.")
    if resolved.exists():
        raise PreviewError("Output already exists; overwriting is disabled.")
    if not resolved.parent.is_dir():
        raise PreviewError("Output parent directory does not exist.")
    return resolved


def write_preview(path: Path, payload: dict) -> None:
    # Re-check immediately before an exclusive create; never overwrite.
    path = validate_output(path)
    serialized = json.dumps(payload, ensure_ascii=True, separators=(",", ":"), allow_nan=False) + "\n"
    with path.open("x", encoding="utf-8", newline="\n") as handle:
        handle.write(serialized)


def run(photo_path: Path, model_dir: Path, output_path: Path) -> dict:
    output_path = validate_output(output_path)
    model_dir = model_dir.expanduser().resolve()
    verify_model_files(model_dir)
    photo_path = photo_path.expanduser().resolve()
    photo, source = load_photo(photo_path)
    try:
        labels, seconds = infer_labels(photo, model_dir)
        payload = build_preview(source, labels.reshape(-1), seconds)
    finally:
        photo.close()
    if sha256_file(photo_path) != source["sha256"]:
        raise PreviewError("The photo changed during analysis; no preview was saved.")
    write_preview(output_path, payload)
    return payload


def run_bytes(data: bytes, model_dir: Path) -> dict:
    """In-memory local HTTP worker; never create an image or result file."""
    model_dir = model_dir.expanduser().resolve()
    photo, source = load_photo_bytes(data)
    try:
        verify_model_files(model_dir)
        labels, seconds = infer_labels(photo, model_dir)
        return build_preview(source, labels.reshape(-1), seconds)
    finally:
        photo.close()


PHOTO_ERROR = {"error": "Photo or local model validation failed."}
INFERENCE_ERROR = {"error": "Local inference failed."}


def run_many(photos: list[bytes], resident: ResidentModel) -> list[tuple[int, dict]]:
    """Segment the photos of one exchange together; one (code, payload) per photo, in order.

    code 0 = preview, 2 = this photo (or the local model) is invalid, 1 = unexpected
    inference failure. A photo that cannot be decoded fails alone; the rest are still segmented.
    """
    results: list[tuple[int, dict] | None] = [None] * len(photos)
    decoded = []
    try:
        for index, data in enumerate(photos):
            try:
                photo, source = load_photo_bytes(data)
            except MemoryError:
                raise  # The process itself is unhealthy: code 1 for all, then a fresh worker.
            except Exception:
                # Any other decoder error belongs to this photo alone; the model is untouched.
                results[index] = (2, PHOTO_ERROR)
                continue
            decoded.append((index, photo, source))
        if decoded:
            try:
                labels, seconds = infer_label_batch([photo for _, photo, _ in decoded], resident.get())
                failure = None
            except PreviewError:
                failure = (2, PHOTO_ERROR)
            except Exception:
                failure = (1, INFERENCE_ERROR)
            for position, (index, _photo, source) in enumerate(decoded):
                if failure is not None:
                    results[index] = failure
                    continue
                try:
                    # One model call segments the whole exchange, so each photo records its time.
                    results[index] = (0, build_preview(source, labels[position].reshape(-1), seconds))
                except PreviewError:
                    results[index] = (2, PHOTO_ERROR)
    finally:
        for _index, photo, _source in decoded:
            photo.close()
    return results


def runtime_available() -> bool:
    return all(importlib.util.find_spec(name) is not None
               for name in ("PIL", "torch", "transformers", "safetensors", "numpy"))


def _read_exact(stream, size: int) -> bytes:
    chunks = []
    remaining = size
    while remaining:
        chunk = stream.read(remaining)
        if not chunk:
            raise ValueError("Incomplete worker frame.")
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def read_frame(stream, limit: int) -> bytes | None:
    """Private pipe protocol: a bounded byte length followed by exactly that body."""
    first = stream.read(1)
    if not first:
        return None
    size = int.from_bytes(first + _read_exact(stream, 3), "big")
    if not 0 < size <= limit:
        raise ValueError("Worker frame exceeds the supported size.")
    return _read_exact(stream, size)


def write_frame(stream, data: bytes) -> None:
    stream.write(len(data).to_bytes(4, "big"))
    stream.write(data)
    stream.flush()


def write_batch(stream, photos: list[bytes]) -> None:
    """Send one exchange: a header frame with the photo count, then one frame per photo."""
    header = json.dumps({"photos": len(photos)}, separators=(",", ":")).encode("ascii")
    write_frame(stream, header)
    for data in photos:
        write_frame(stream, data)


def read_batch(stream) -> list[bytes] | None:
    """Read one exchange written by write_batch; None at a clean end of input."""
    header = read_frame(stream, BATCH_HEADER_MAX_BYTES)
    if header is None:
        return None
    decoded = json.loads(header)
    count = decoded.get("photos") if isinstance(decoded, dict) else None
    if type(count) is not int or not 0 < count <= MAX_BATCH_PHOTOS:
        raise ValueError("Worker batch size is outside the supported range.")
    photos = []
    for _ in range(count):
        data = read_frame(stream, MAX_PHOTO_BYTES)
        if data is None:
            raise ValueError("Incomplete worker batch.")
        photos.append(data)
    return photos


def _stream_request(photos: list[bytes], resident: ResidentModel, output_stream) -> int:
    # Keep request objects out of the loop that waits for the next exchange.
    try:
        results = run_many(photos, resident)
    except Exception:
        results = [(1, INFERENCE_ERROR)] * len(photos)
    write_frame(output_stream, json.dumps(
        {"results": [{"code": code, "payload": payload} for code, payload in results]},
        ensure_ascii=True, separators=(",", ":"), allow_nan=False,
    ).encode("utf-8"))
    return 1 if any(code == 1 for code, _payload in results) else 0


def stream_worker(model_dir: Path, input_stream, output_stream) -> int:
    """Keep imported libraries and the loaded model, never photos or results (#418)."""
    resident = ResidentModel(model_dir)
    while True:
        photos = read_batch(input_stream)
        if photos is None:
            return 0
        try:
            code = _stream_request(photos, resident, output_stream)
        finally:
            del photos
        if code == 1:
            return code  # Unexpected inference failures require a fresh process.


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Create an offline SegFormer label preview JSON without copying or uploading the photo.",
    )
    parser.add_argument("--photo", type=Path, help="Existing local JPEG, MPO, PNG or WebP photo")
    parser.add_argument("--model-dir", type=Path, help="Directory containing the pinned local model")
    parser.add_argument("--output", type=Path, help="New JSON path outside the repository; OS temp recommended")
    worker_modes = parser.add_mutually_exclusive_group()
    worker_modes.add_argument("--stdin-worker", action="store_true", help=argparse.SUPPRESS)
    worker_modes.add_argument("--stream-worker", action="store_true", help=argparse.SUPPRESS)
    worker_modes.add_argument("--check-runtime", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    if args.check_runtime:
        ready = runtime_available()
        print(json.dumps({"available": ready}))
        return 0 if ready else 2
    if not args.model_dir:
        parser.error("--model-dir is required")
    pipe_worker = args.stdin_worker or args.stream_worker
    if pipe_worker and (args.photo or args.output):
        parser.error("Worker modes cannot use file input or output options")
    if not pipe_worker and (not args.photo or not args.output):
        parser.error("--photo and --output are required")
    if args.stream_worker:
        try:
            return stream_worker(args.model_dir, sys.stdin.buffer, sys.stdout.buffer)
        except (OSError, ValueError):
            return 1  # Broken/truncated pipes have no trustworthy response boundary.
    try:
        if args.stdin_worker:
            payload = run_bytes(sys.stdin.buffer.read(MAX_PHOTO_BYTES + 1), args.model_dir)
        else:
            payload = run(args.photo, args.model_dir, args.output)
    except PreviewError as exc:
        if args.stdin_worker:
            print(json.dumps({"error": str(exc)}, ensure_ascii=True))
        else:
            print(f"segmentation_preview_failed reason={exc}", file=sys.stderr)
        return 2
    except Exception as exc:
        # Dependency and decoder errors may contain paths; do not echo them.
        if args.stdin_worker:
            print(json.dumps({"error": "Local inference failed."}))
        else:
            print(f"segmentation_preview_failed error_type={type(exc).__name__}", file=sys.stderr)
        return 1
    if args.stdin_worker:
        print(json.dumps(payload, ensure_ascii=True, separators=(",", ":"), allow_nan=False))
    else:
        print(
            "segmentation_preview_written "
            f"mask_width={payload['mask']['width']} mask_height={payload['mask']['height']} "
            f"inference_seconds={payload['inference_seconds']}",
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
