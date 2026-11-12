"""EXP09: infer from a lower-half RGB crop; retain originals and exact crop provenance.

This experiment runner reuses the production loader, pinned segmentation CLI, decoder,
and metric implementation. It does not infer from the full photo or measure road width.
"""
from __future__ import annotations

import argparse
import importlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import traceback
from pathlib import Path

import numpy as np
from PIL import Image


def load_tools(repo: Path):
    tools = repo.resolve() / "tools"
    if not (tools / "compare_scene3d_captures.py").is_file():
        raise ValueError("--repo must contain tools/compare_scene3d_captures.py")
    sys.path.insert(0, str(tools))
    compare = importlib.import_module("compare_scene3d_captures")
    segment = importlib.import_module("segment_photo")
    if Path(compare.__file__).resolve().parent != tools or Path(segment.__file__).resolve().parent != tools:
        raise ValueError("The imported analysis tools differ from --repo")
    return compare, segment


def lower_half_box(width: int, height: int) -> tuple[int, int, int, int]:
    if type(width) is not int or type(height) is not int or width < 1 or height < 2:
        raise ValueError("Crop requires positive integer width and height >= 2")
    # Coordinates are pixel edges; odd heights retain the middle row in the lower crop.
    return (0, height // 2, width, height)


def write_json(path: Path, value: dict) -> None:
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n",
                    encoding="utf-8", newline="\n")


def crop_capture(capture: dict, destination: Path, segment) -> dict:
    """Crop a previously validated RGB/mask pair, without changing either source."""
    if not capture.get("road_mask"):
        raise ValueError("A paired visible-road ground-truth mask is required")
    image = Path(capture["image"])
    truth = Path(capture["road_mask"]["path"])
    photo, source = segment.load_photo(image)
    try:
        if source != capture["source"]:
            raise ValueError("Original RGB changed after capture validation")
        if segment.sha256_file(truth) != capture["road_mask"]["sha256"]:
            raise ValueError("Original ground truth changed after capture validation")
        box = lower_half_box(photo.width, photo.height)
        rgb_path = destination / "bottom-half-rgb.png"
        truth_path = destination / "bottom-half-road-mask.png"
        with Image.open(truth) as opened:
            if opened.mode != "L" or opened.size != photo.size:
                raise ValueError("RGB and binary ground truth must have identical dimensions")
            with photo.crop(box) as rgb_crop, opened.crop(box) as truth_crop:
                rgb_crop.save(rgb_path, format="PNG")
                truth_crop.save(truth_path, format="PNG")
                cropped_size = list(rgb_crop.size)
    finally:
        photo.close()
    if segment.sha256_file(image) != capture["source"]["sha256"]:
        raise ValueError("Original RGB changed during cropping")
    if segment.sha256_file(truth) != capture["road_mask"]["sha256"]:
        raise ValueError("Original ground truth changed during cropping")
    cropped_source = {"sha256": segment.sha256_file(rgb_path),
                      "width": cropped_size[0], "height": cropped_size[1]}
    result = {
        "method": "BOTTOM_HALF_CROP_BEFORE_INFERENCE",
        "coordinate_origin": "TOP_LEFT",
        "box_convention": "LEFT_TOP_INCLUSIVE_RIGHT_BOTTOM_EXCLUSIVE",
        "crop_box_xyxy": list(box), "offset_from_original_px": [box[0], box[1]],
        "odd_height_policy": "top=floor(original_height/2)",
        "original": capture,
        "crop": {"image": str(rgb_path), "source": cropped_source,
                 "road_mask": {"path": str(truth_path), "sha256": segment.sha256_file(truth_path),
                               "width": cropped_size[0], "height": cropped_size[1],
                               "label_space": capture["road_mask"]["label_space"],
                               "road_value": capture["road_mask"]["road_value"]}},
        "model_preprocessing_size": [segment.INPUT_SIZE, segment.INPUT_SIZE],
        "native_prediction_size": list(segment.mask_size(*cropped_size)),
        "ground_truth_evaluation_resampling": "NEAREST_TO_NATIVE_PREDICTION_SIZE",
        "prediction_road_train_id": 0,
        "width_m": None, "passability": None,
    }
    write_json(destination / "crop-provenance.json", result)
    return result


def evaluate_labels(labels: np.ndarray, truth_path: Path, road_value: int, compare, segment) -> dict:
    metrics = compare.road_metrics(labels, truth_path, road_value=road_value)
    with Image.open(truth_path) as truth:
        actual = np.asarray(truth.resize((labels.shape[1], labels.shape[0]), Image.Resampling.NEAREST)) == road_value
    missed = actual & (labels != 0)
    counts = np.bincount(labels[missed], minlength=len(segment.LABELS))
    return {"metrics": metrics, "missed_road_classes": [
        {"label": segment.LABELS[int(index)], "pixels": int(counts[index]),
         "fraction_of_missed_road": float(counts[index] / missed.sum())}
        for index in np.argsort(counts)[::-1] if counts[index]
    ]}


def log_bytes(value: bytes | str | None) -> str:
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace")
    return value or ""


def cli_inference(command: list[str], destination: Path, timeout: float) -> subprocess.CompletedProcess:
    env = {**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONDONTWRITEBYTECODE": "1",
           "HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1", "HF_HUB_DISABLE_TELEMETRY": "1"}
    write_json(destination / "command.json", {"argv": command, "timeout_seconds": timeout,
                                              "network_mode": "OFFLINE", "stdout_encoding": "UTF-8"})
    try:
        result = subprocess.run(command, capture_output=True, timeout=timeout, check=False, env=env)
    except subprocess.TimeoutExpired as error:
        (destination / "cli-stdout.log").write_text(log_bytes(error.stdout), encoding="utf-8")
        (destination / "cli-stderr.log").write_text(log_bytes(error.stderr) + "\nCLI TIMEOUT\n", encoding="utf-8")
        raise
    (destination / "cli-stdout.log").write_text(log_bytes(result.stdout), encoding="utf-8")
    (destination / "cli-stderr.log").write_text(log_bytes(result.stderr), encoding="utf-8")
    if result.returncode:
        raise RuntimeError(f"Segmentation CLI exited with code {result.returncode}; see cli-stderr.log")
    return result


def run(args: argparse.Namespace) -> int:
    repo, captures_root, output = args.repo.resolve(), args.captures_root.resolve(), args.output.resolve()
    compare, segment = load_tools(repo)
    # Each run owns a new output directory. Earlier attempts and all source captures remain untouched.
    output.mkdir(parents=True, exist_ok=False)
    report = {"experiment_id": args.experiment_id, "condition": args.condition,
              "method": "BOTTOM_HALF_CROP_BEFORE_INFERENCE", "captures_root": str(captures_root),
              "output": str(output), "repo": str(repo), "python": str(args.python),
              "analysis_commit": args.analysis_commit, "capture_commit": args.capture_commit,
              "prepare_only": args.prepare_only,
              "model": {"directory": str(args.model_dir.resolve()), "id": segment.MODEL_ID,
                        "revision": segment.MODEL_REVISION, "weights_sha256": segment.WEIGHTS_SHA256,
                        "preprocessing_size": [segment.INPUT_SIZE, segment.INPUT_SIZE], "device": "cpu"},
              "output_size_policy": "EXISTING_ASPECT_PRESERVING_NATIVE_MASK_SIZE",
              "ground_truth_usage": "EVALUATION_ONLY_NOT_MODEL_INPUT",
              "full_photo_inference_then_lower_half_evaluation": "NOT_RUN",
              "script_sha256": segment.sha256_file(Path(__file__)),
              "tool_sha256": {name: segment.sha256_file(repo / "tools" / name)
                              for name in ["segment_photo.py", "compare_scene3d_captures.py"]},
              "status": "RUNNING", "results": []}
    try:
        if not captures_root.is_dir():
            raise ValueError("--captures-root is not a directory")
        sidecars = sorted(captures_root.rglob("*.json"))
        if len(sidecars) != args.expected_captures:
            raise ValueError(f"Expected {args.expected_captures} capture JSON files, found {len(sidecars)}")
        if len({path.stem for path in sidecars}) != len(sidecars):
            raise ValueError("Capture filename stems must be unique within a condition")
        raw_dir = None
        if not args.prepare_only:
            temp_root = args.temp_root.resolve()
            if temp_root.is_relative_to(repo):
                raise ValueError("--temp-root must be outside --repo, matching the existing segmentation CLI")
            temp_root.mkdir(parents=True, exist_ok=True)
            raw_dir = Path(tempfile.mkdtemp(prefix=f"{args.experiment_id}-{args.condition}-", dir=temp_root))
            report["raw_prediction_directory_preserved"] = str(raw_dir)
        write_json(output / "results.json", report)
        for sidecar in sidecars:
            destination = output / sidecar.stem
            destination.mkdir(exist_ok=False)
            result = {"capture": sidecar.stem, "sidecar": str(sidecar), "status": "STARTED"}
            started = time.perf_counter()
            try:
                capture = compare.load_capture(sidecar)
                provenance = crop_capture(capture, destination, segment)
                result["crop_provenance"] = provenance
                if args.prepare_only:
                    result.update(status="PREPARED_NOT_INFERRED", inference_status="NOT_RUN")
                else:
                    raw_path = raw_dir / f"{sidecar.stem}.json"
                    cropped = provenance["crop"]
                    command = [str(args.python), "-B", str(repo / "tools" / "segment_photo.py"),
                               "--photo", cropped["image"], "--model-dir", str(args.model_dir.resolve()),
                               "--output", str(raw_path)]
                    cli_started = time.perf_counter()
                    cli_inference(command, destination, args.timeout)
                    result["cli_wall_seconds"] = round(time.perf_counter() - cli_started, 6)
                    prediction_path = destination / "segmentation.json"
                    shutil.copyfile(raw_path, prediction_path)
                    payload = json.loads(prediction_path.read_text(encoding="utf-8"))
                    labels = compare.decode_prediction(payload, cropped["source"])
                    if segment.sha256_file(Path(cropped["image"])) != cropped["source"]["sha256"]:
                        raise ValueError("Cropped RGB changed during inference")
                    if segment.sha256_file(Path(cropped["road_mask"]["path"])) != cropped["road_mask"]["sha256"]:
                        raise ValueError("Cropped ground truth changed during inference")
                    result.update(evaluate_labels(labels, Path(cropped["road_mask"]["path"]),
                                                  cropped["road_mask"]["road_value"], compare, segment))
                    result.update(status="EVALUATED", inference_seconds=payload["inference_seconds"],
                                  prediction_path=str(prediction_path),
                                  prediction_sha256=segment.sha256_file(prediction_path))
                    Image.fromarray(labels).save(destination / "labels.png")
                    Image.fromarray(((labels == 0) * 255).astype(np.uint8)).save(destination / "predicted-road.png")
            except Exception as error:
                result.update(status="FAILED", error_type=type(error).__name__, error=str(error))
                (destination / "failure.log").write_text(traceback.format_exc(), encoding="utf-8")
            result["elapsed_seconds"] = round(time.perf_counter() - started, 6)
            report["results"].append(result)
            write_json(destination / "result.json", result)
            write_json(output / "results.json", report)
            with (output / "events.jsonl").open("a", encoding="utf-8", newline="\n") as event_log:
                event_log.write(json.dumps({"event": "crop_analysis_finished", "capture": sidecar.stem,
                                            "status": result["status"]}, ensure_ascii=False) + "\n")
            print(json.dumps({"capture": sidecar.stem, "status": result["status"],
                              "metrics": result.get("metrics"), "error": result.get("error")},
                             ensure_ascii=False), flush=True)
        report["status"] = "FAILED" if any(r["status"] == "FAILED" for r in report["results"]) else (
            "PREPARED_NOT_INFERRED" if args.prepare_only else "EVALUATED")
    except Exception as error:
        report.update(status="FAILED", error_type=type(error).__name__, error=str(error))
        (output / "failure.log").write_text(traceback.format_exc(), encoding="utf-8")
    write_json(output / "results.json", report)
    print(json.dumps({"status": report["status"], "results": str(output / "results.json")}, ensure_ascii=False), flush=True)
    return 1 if report["status"] == "FAILED" else 0


def parser() -> argparse.ArgumentParser:
    result = argparse.ArgumentParser(description=__doc__)
    result.add_argument("--repo", type=Path, default=Path(__file__).resolve().parents[4])
    result.add_argument("--captures-root", type=Path, required=True, help="Condition's original capture directory")
    conditions = json.loads(Path(__file__).with_name("conditions.json").read_text(encoding="utf-8"))
    result.add_argument("--condition", choices=[condition["id"] for condition in conditions], required=True)
    result.add_argument("--output", type=Path, required=True, help="New, non-existing attempt directory")
    result.add_argument("--experiment-id", default="EXP-20261111-09")
    local_data = Path(os.environ.get("LOCALAPPDATA", str(Path.home() / "AppData" / "Local")))
    result.add_argument("--model-dir", type=Path, default=local_data / "FireLane/models/segformer-b2-cityscapes")
    result.add_argument("--python", type=Path, default=Path(sys.executable), help="Python with pinned local AI environment")
    default_temp = local_data / "Temp" if os.name == "nt" else Path(tempfile.gettempdir())
    result.add_argument("--temp-root", type=Path, default=default_temp / "firelane-validation-20261111")
    result.add_argument("--expected-captures", type=int, default=5)
    result.add_argument("--analysis-commit", default=None)
    result.add_argument("--capture-commit", default=None)
    result.add_argument("--timeout", type=float, default=180)
    result.add_argument("--prepare-only", action="store_true", help="Validate and crop only; never launch the model")
    return result


def main() -> int:
    for stream in [sys.stdout, sys.stderr]:
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    arguments = parser().parse_args()
    if arguments.expected_captures < 1 or not 0 < arguments.timeout < float("inf"):
        raise ValueError("Expected captures and timeout must be positive")
    return run(arguments)


if __name__ == "__main__":
    raise SystemExit(main())
