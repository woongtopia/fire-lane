"""EXP12 continuation: input size/aspect, preserving segment_photo's CPU inference math.

Product files are unchanged. The short forward/interpolation block is copied
from segment_photo.infer_labels because that function loads a model and fixes
512 on every call. Explicit differences: one loaded eval model, processor size
per variant, and a read-only hook retaining the actual resized RGB. The first
30 square-512 outputs must exactly match preserved production predictions.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import inspect
import json
import os
import platform
import sys
import time
import traceback
from datetime import UTC, datetime
from pathlib import Path

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
TOOLS = REPO / "tools"
sys.path.insert(0, str(TOOLS))
import compare_scene3d_captures as compare
import segment_photo as segment

SCHEMA = "firelane-exp11-segmentation-v1"
VERSIONS = ("torch", "transformers", "safetensors", "Pillow", "numpy")
FILE_KEYS = ("image", "ground_truth", "baseline_prediction", "sidecar")


class IntegrityError(RuntimeError):
    pass


def utc():
    return datetime.now(UTC).isoformat()


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def write_json(path, value):
    """Retry only atomic file replacement after a transient Windows reader lock.

    Each JSON is serialized/fsynced once. Never retry preprocessing or inference.
    Persistent failures keep the previous destination and the temporary evidence.
    """
    path = Path(path)
    temporary = path.with_name(path.name + ".tmp")
    with temporary.open("w", encoding="utf-8", newline="\n") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2, allow_nan=False)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
    for attempt in range(1, 11):
        try:
            os.replace(temporary, path)
            return
        except PermissionError:
            if attempt == 10:
                raise
            try:
                print(f'event=json_replace_retry attempt={attempt} max_attempts=10 '
                      f'delay_seconds=0.1 file={json.dumps(path.name, ensure_ascii=True)}',
                      file=sys.stderr, flush=True)
            except (OSError, UnicodeError):
                pass
            time.sleep(0.1)


def array_hash(array):
    return hashlib.sha256(np.ascontiguousarray(array).tobytes(order="C")).hexdigest()


def runtime_versions():
    import torch
    return {"python": sys.version, "executable": sys.executable, "platform": platform.platform(),
            "packages": {name: importlib.metadata.version(name) for name in VERSIONS},
            "numeric_settings_observed_not_modified": {"torch_num_threads": torch.get_num_threads(),
                "torch_num_interop_threads": torch.get_num_interop_threads(),
                "deterministic_algorithms_enabled": torch.are_deterministic_algorithms_enabled(),
                "default_dtype": str(torch.get_default_dtype())}}


def fingerprint(paths):
    return {str(path.resolve()): segment.sha256_file(path) for path in paths}


def input_size(variant, crop_height):
    width = variant["width"]
    if type(width) is not int or width not in (512, 768, 1024):
        raise ValueError("Input width must be an integer in 512, 768, 1024")
    if type(crop_height) is not int or crop_height not in (1080, 810, 540):
        raise ValueError("Crop height must be an integer in 1080, 810, 540")
    if variant["mode"] == "square":
        return width, width
    if variant["mode"] != "native" or width * crop_height % 1920:
        raise ValueError("Native dimensions must preserve the exact source aspect")
    return width, width * crop_height // 1920


def validate_catalog(catalog, *, strict=True):
    cases, variants = catalog["cases"], catalog["variants"]
    if not cases or not variants or len({c["id"] for c in cases}) != len(cases):
        raise ValueError("Cases must be nonempty and unique")
    if len({v["id"] for v in variants}) != len(variants):
        raise ValueError("Variant IDs must be unique")
    if sum(v["id"] == "square-512" for v in variants) != 1:
        raise ValueError("Exactly one square-512 baseline is required")
    for variant in variants:
        if variant["id"] != f'{variant["mode"]}-{variant["width"]}':
            raise ValueError("Variant ID and input setting disagree")
        for case in cases:
            width, height = input_size(variant, case["crop_height"])
            if case.get("variant_input_sizes", {}).get(variant["id"], {"width": width, "height": height}) != {"width": width, "height": height}:
                raise ValueError("Catalog input dimensions disagree with exact aspect")
    if strict:
        expected_variants = {f"{mode}-{size}" for mode in ("square", "native") for size in (512, 768, 1024)}
        if {v["id"] for v in variants} != expected_variants or len(cases) != 30:
            raise ValueError("EXP11 requires 30 cases and the six preregistered settings")
        cameras = {c["camera"] for c in cases}
        expected_cases = {(condition, camera, height) for condition in ("shadow-on", "shadow-off")
                          for camera in cameras for height in (1080, 810, 540)}
        if len(cameras) != 5 or {(c["condition"], c["camera"], c["crop_height"]) for c in cases} != expected_cases:
            raise ValueError("EXP11 requires the complete 2 shadows x 5 cameras x 3 crops")
    for case in cases:
        if case["original_height"] != 1080 or case["crop_top"] != 1080 - case["crop_height"]:
            raise ValueError("Crop must end at original row 1080")
    return [next(v for v in variants if v["id"] == "square-512")] + [v for v in variants if v["id"] != "square-512"]


def attach_resize_recorder(processor):
    """Observe this actual processor's resize return without changing it."""
    original_resize = processor.resize
    captured = {}

    def record(*args, **kwargs):
        value = original_resize(*args, **kwargs)
        captured["rgb"] = np.array(value, copy=True)
        captured["size"] = dict(kwargs["size"])
        return value

    processor.resize = record
    return captured


class InferenceEngine:
    def __init__(self, model_dir):
        import torch
        from transformers import SegformerForSemanticSegmentation, SegformerImageProcessor
        self.torch, self.processor_class = torch, SegformerImageProcessor
        self.model_dir = Path(model_dir)
        started = time.perf_counter()
        self.model = SegformerForSemanticSegmentation.from_pretrained(
            str(model_dir), local_files_only=True, use_safetensors=True, trust_remote_code=False,
        ).to("cpu").eval()
        self.model_load_seconds = time.perf_counter() - started
        if self.model.config.id2label != dict(enumerate(segment.LABELS)):
            raise IntegrityError("Loaded model labels differ from the pinned preview contract")
        self.processors = {}
        self.source_paths = [Path(inspect.getfile(SegformerImageProcessor)), Path(inspect.getfile(SegformerForSemanticSegmentation))]

    def infer(self, photo, size, *, on_forward=None):
        torch = self.torch
        width_in, height_in = size
        if size not in self.processors:
            processor = self.processor_class.from_pretrained(
                str(self.model_dir), local_files_only=True, do_resize=True,
                size={"height": height_in, "width": width_in}, do_reduce_labels=False,
            )
            self.processors[size] = (processor, attach_resize_recorder(processor))
        processor, captured = self.processors[size]
        captured.clear()
        preprocessing_started = time.perf_counter()
        inputs = processor(images=photo, return_tensors="pt")
        if tuple(inputs["pixel_values"].shape) != (1, 3, height_in, width_in):
            raise IntegrityError("Actual processor tensor shape disagrees with requested setting")
        inputs = {key: value.to("cpu") for key, value in inputs.items()}
        rgb = captured.get("rgb")
        if rgb is None or rgb.shape != (height_in, width_in, 3) or rgb.dtype != np.uint8:
            raise IntegrityError("Actual resized RGB must be HWC uint8 from this inference")
        tensor = inputs["pixel_values"].detach().cpu().numpy()
        preprocessing = {"processor_class": type(processor).__name__, "size": dict(processor.size),
                         "actual_input_shape": list(tensor.shape), "tensor_dtype": str(tensor.dtype),
                         "normalized_tensor_sha256": array_hash(tensor), "rgb_raw_sha256": array_hash(rgb),
                         "rgb_capture": "actual processor.resize return before rescale/normalize; no reconstruction",
                         "resample": int(processor.resample), "do_resize": processor.do_resize,
                         "do_rescale": processor.do_rescale, "rescale_factor": processor.rescale_factor,
                         "do_normalize": processor.do_normalize, "image_mean": processor.image_mean,
                         "image_std": processor.image_std, "do_reduce_labels": processor.do_reduce_labels,
                         "input_pixels": width_in * height_in,
                         "preprocessing_seconds": time.perf_counter() - preprocessing_started}
        width, height = segment.mask_size(photo.width, photo.height)
        # Same math/order as production infer_labels. Only input size and model lifetime differ.
        if on_forward is not None:
            on_forward()
        started = time.perf_counter()
        with torch.inference_mode():
            logits = self.model(**inputs).logits
            if logits.ndim != 4 or logits.shape[0] != 1 or logits.shape[1] != len(segment.LABELS):
                raise IntegrityError("Model output does not contain the required 19 label planes")
            resized = torch.nn.functional.interpolate(logits, size=(height, width), mode="bilinear", align_corners=False)
            labels = resized.argmax(dim=1)[0].to(dtype=torch.uint8).cpu().numpy()
        return {"labels": labels, "inference_seconds": time.perf_counter() - started,
                "rgb": rgb, "preprocessing": preprocessing}


def update_counts(report):
    rows = report["results"]
    report.update(attempted_runs=sum(r["inference_started"] for r in rows),
                  successful_runs=sum(r["status"] == "EVALUATED" for r in rows),
                  failed_runs=sum(r["status"] == "FAILED" for r in rows),
                  not_run_runs=sum(r["status"] == "NOT_RUN" for r in rows))


def run_experiment(catalog, output, *, catalog_path=None, engine_factory=None, strict=True):
    variants = validate_catalog(catalog, strict=strict)
    output = Path(output).resolve()
    output.mkdir(parents=True, exist_ok=False)
    cases = catalog["cases"]
    rows = [{"run_index": index + 1, "case_id": case["id"], "variant_id": variant["id"],
             "condition": case["condition"], "camera": case["camera"], "crop_height": case["crop_height"],
             "status": "NOT_RUN", "reason": "PENDING", "inference_started": False}
            for index, (variant, case) in enumerate((v, c) for v in variants for c in cases)]
    report = {"experiment_id": catalog["experiment_id"], "schema": "firelane-exp11-results-v1", "status": "RUNNING",
              "started_at": utc(), "planned_runs": len(rows), "baseline_planned_runs": len(cases),
              "baseline_gate": {"status": "PENDING", "required_different_label_pixels": 0},
              "warmup_forward_calls": 0, "model_loads": 0,
              "model_reuse": "ONE_CPU_EVAL_MODEL; fresh preprocessing and actual forward every run; no result cache",
              "production_differences": ["model loaded once", "processor input size is the experiment variable",
                                         "read-only actual resize RGB capture"],
              "inference_seconds_scope": "forward + bilinear logits interpolation + argmax; same as production",
              "preprocessing_seconds_scope": "processor resize/rescale/normalize + CPU tensor transfer/view + RGB/tensor hashes and metadata",
              "wall_seconds_scope": "run input/model/code SHA checkpoints + preprocessing + forward + masks/RGB/JSON save + GT metrics; excludes final result/report flush",
              "output_grid": "segment_photo.mask_size on original crop, max width 1024; GT nearest neighbor",
              "hash_encoding": {"labels": "uint8 C train IDs 0..18", "road": "uint8 C 0/1; PNG uses 0/255",
                                "normalized_tensor": "actual tensor dtype and BCHW C bytes; shape recorded separately"},
              "runtime_before": runtime_versions(), "numeric_settings_modified": False,
              "inherited_numeric_environment": {k: os.environ.get(k) for k in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS", "PYTHONHASHSEED", "CUBLAS_WORKSPACE_CONFIG")},
              "environment_modified": {k: os.environ.get(k) for k in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_HUB_DISABLE_TELEMETRY", "PYTHONIOENCODING")},
              "expected_model": catalog.get("expected_model"), "model_identity": catalog.get("model_identity"),
              "results": rows, "logging_errors": []}
    baseline_hashes, watched, engine = None, [], None

    def log(event, **fields):
        line = "event=" + event + " " + " ".join(f"{k}={json.dumps(v, ensure_ascii=True)}" for k, v in fields.items())
        try:
            with (output / "events.log").open("a", encoding="utf-8", newline="\n") as stream:
                stream.write(line.rstrip() + "\n"); stream.flush()
        except (OSError, UnicodeError) as error:
            report["logging_errors"].append(str(error))

    def human(message):
        try:
            with (output / "progress.log").open("a", encoding="utf-8", newline="\n") as stream:
                stream.write(message + "\n"); stream.flush()
            print(message, flush=True)
        except (OSError, UnicodeError) as error:
            report["logging_errors"].append(str(error))

    def save():
        update_counts(report)
        write_json(output / "results.json", report)

    def checkpoint():
        try:
            values = fingerprint(watched)
        except Exception as error:
            raise IntegrityError("Watched input/model/code became unavailable") from error
        if values != baseline_hashes:
            changed = [path for path in values if values[path] != baseline_hashes.get(path)]
            raise IntegrityError("Watched input/model/code changed: " + ", ".join(changed))
        return values

    stop_reason = None
    try:
        save()
        model_dir = Path(catalog["model_dir"]).resolve()
        watched = [Path(case[mapping][key]).resolve() for case in cases for mapping in ("source", "input") for key in FILE_KEYS]
        watched += [model_dir / name for name in ("config.json", "preprocessor_config.json", "model.safetensors")]
        watched += [TOOLS / "segment_photo.py", TOOLS / "compare_scene3d_captures.py", Path(__file__).resolve(), Path(catalog["python"]).resolve()]
        if catalog_path is not None:
            watched.append(Path(catalog_path).resolve())
        watched = list(dict.fromkeys(watched))
        baseline_hashes = fingerprint(watched)
        report["fingerprints_before"] = dict(baseline_hashes)
        if Path(sys.executable).resolve() != Path(catalog["python"]).resolve():
            raise IntegrityError("Python executable differs from catalog")
        segment.verify_model_files(model_dir)
        production_model = segment.build_preview({"sha256": "0" * 64, "width": 1, "height": 1}, [0], 0)["model"]
        identity = {k: v for k, v in production_model.items() if k not in ("input_width", "input_height")}
        if catalog["expected_model"] != production_model or catalog["model_identity"] != identity:
            raise IntegrityError("Catalog model identity differs from pinned production model")
        references = {}
        for case in cases:
            for key in FILE_KEYS:
                if any(baseline_hashes[str(Path(case[mapping][key]).resolve())] != case["sha256"][key] for mapping in ("source", "input")):
                    raise IntegrityError("Catalog input/source hash mismatch: " + case["id"] + "/" + key)
            photo, source = segment.load_photo(Path(case["input"]["image"]))
            try:
                if photo.size != (1920, case["crop_height"]):
                    raise IntegrityError("Input image must be the exact declared 1920-wide crop")
            finally:
                photo.close()
            with Image.open(case["input"]["ground_truth"]) as truth:
                if truth.size != (1920, case["crop_height"]):
                    raise IntegrityError("Ground truth dimensions differ from this crop")
            reference = compare.decode_prediction(read_json(case["input"]["baseline_prediction"]), source)
            metrics = compare.road_metrics(reference, Path(case["input"]["ground_truth"]), road_value=255)
            if case.get("baseline_metrics") is not None and metrics != case["baseline_metrics"]:
                raise IntegrityError("Stored baseline metrics differ from direct recomputation")
            references[case["id"]] = reference
        checkpoint()
        log("preflight_passed", cases=len(cases), planned_runs=len(rows))
        engine = (engine_factory or InferenceEngine)(model_dir)
        report["model_loads"] = 1
        report["model_load_seconds"] = engine.model_load_seconds
        # Installed implementation sources are recorded after lazy runtime import.
        for path in getattr(engine, "source_paths", []):
            resolved = path.resolve()
            if resolved not in watched:
                watched.append(resolved)
                baseline_hashes[str(resolved)] = segment.sha256_file(resolved)
        report["fingerprints_before"] = dict(baseline_hashes)
        log("model_loaded", pid=os.getpid(), device="cpu", seconds=engine.model_load_seconds)
        save()
        for index, row in enumerate(rows):
            if index == len(cases):
                baseline_rows = rows[:len(cases)]
                passed = all(r["status"] == "EVALUATED" and r["different_label_pixels_vs_baseline"] == 0 for r in baseline_rows)
                report["baseline_gate"] = {"status": "PASSED" if passed else "FAILED", "required_different_label_pixels": 0,
                                           "checked": sum(r["status"] == "EVALUATED" for r in baseline_rows), "planned": len(cases)}
                log("baseline_gate", **report["baseline_gate"])
                if not passed:
                    stop_reason = "BASELINE_GATE_FAILED; variant inferences were not started"
            if stop_reason is not None:
                row["reason"] = stop_reason
                continue
            case = next(c for c in cases if c["id"] == row["case_id"])
            variant = next(v for v in variants if v["id"] == row["variant_id"])
            run_dir = output / f'run-{row["run_index"]:03d}'
            run_dir.mkdir()
            started = time.perf_counter()
            photo = None
            try:
                checkpoint()
                photo, source = segment.load_photo(Path(case["input"]["image"]))
                requested_size = input_size(variant, case["crop_height"])
                row.update(status="RUNNING", reason=None, started_at=utc(), requested_input_size={"width": requested_size[0], "height": requested_size[1]})
                save()

                def on_forward(row=row, case=case, variant=variant):
                    row["inference_started"] = True
                    log("forward_started", run_index=row["run_index"], case_id=case["id"], variant_id=variant["id"])
                    save()

                result = engine.infer(photo, requested_size, on_forward=on_forward)
                labels = result["labels"]
                expected_output = segment.mask_size(photo.width, photo.height)
                if labels.dtype != np.uint8 or labels.shape != (expected_output[1], expected_output[0]) or np.any(labels >= len(segment.LABELS)):
                    raise IntegrityError("Model labels have invalid shape, dtype or class values")
                prep = result["preprocessing"]
                if prep["actual_input_shape"] != [1, 3, requested_size[1], requested_size[0]] or prep["size"] != {"width": requested_size[0], "height": requested_size[1]}:
                    raise IntegrityError("Actual preprocessing metadata differs from requested input size")
                rgb = result["rgb"]
                if rgb.dtype != np.uint8 or rgb.shape != (requested_size[1], requested_size[0], 3) or array_hash(rgb) != prep["rgb_raw_sha256"]:
                    raise IntegrityError("Actual preprocessing RGB evidence is invalid")
                payload = segment.build_preview(source, labels.reshape(-1), result["inference_seconds"])
                payload["schema"] = SCHEMA
                payload["model"].update(input_width=requested_size[0], input_height=requested_size[1])
                prediction = run_dir / "prediction.json"
                write_json(prediction, payload)
                label_path, road_path, rgb_path = run_dir / "labels.png", run_dir / "road.png", run_dir / "processed-rgb.png"
                Image.fromarray(labels).save(label_path)
                road = (labels == 0).astype(np.uint8)
                Image.fromarray(road * 255).save(road_path)
                Image.fromarray(rgb).save(rgb_path)
                write_json(run_dir / "preprocessing.json", prep)
                baseline = references[case["id"]]
                row.update(prediction_path=str(prediction), prediction_sha256=segment.sha256_file(prediction),
                           labels_path=str(label_path), labels_png_sha256=segment.sha256_file(label_path), labels_sha256=array_hash(labels),
                           road_path=str(road_path), road_png_sha256=segment.sha256_file(road_path), road_sha256=array_hash(road),
                           processed_rgb_path=str(rgb_path), processed_rgb_sha256=segment.sha256_file(rgb_path),
                           preprocessing_path=str(run_dir / "preprocessing.json"), preprocessing=prep,
                           actual_input_shape=prep["actual_input_shape"], normalized_tensor_sha256=prep["normalized_tensor_sha256"],
                           inference_seconds=result["inference_seconds"],
                           metrics=compare.road_metrics(labels, Path(case["input"]["ground_truth"]), road_value=255),
                           different_label_pixels_vs_baseline=int(np.count_nonzero(labels != baseline)),
                           different_road_pixels_vs_baseline=int(np.count_nonzero((labels == 0) != (baseline == 0))))
                checkpoint()
                if variant["id"] == "square-512" and row["different_label_pixels_vs_baseline"] != 0:
                    raise IntegrityError("BASELINE_LABEL_MISMATCH; no variants may be interpreted")
                row["status"] = "EVALUATED"
                log("inference_completed", run_index=row["run_index"], case_id=case["id"], variant_id=variant["id"],
                    inference_seconds=row["inference_seconds"], labels_sha256=row["labels_sha256"])
            except Exception as error:
                row.update(status="FAILED", reason=str(error), error_type=type(error).__name__)
                (run_dir / "traceback.log").write_text(traceback.format_exc(), encoding="utf-8")
                log("inference_failed", run_index=row["run_index"], error_type=type(error).__name__, reason=str(error))
                if isinstance(error, IntegrityError):
                    stop_reason = type(error).__name__ + ": " + str(error)
            finally:
                if photo is not None:
                    photo.close()
                row["wall_seconds"] = time.perf_counter() - started
                row["finished_at"] = utc()
                write_json(run_dir / "result.json", row)
                save()
                human(f'[{row["run_index"]}/{len(rows)}] {row["case_id"]} {row["variant_id"]}: {row["status"]} ({row["wall_seconds"]:.2f}s)')
        if report["baseline_gate"]["status"] == "PENDING":
            checked = rows[:len(cases)]
            report["baseline_gate"] = {"status": "PASSED" if all(r["status"] == "EVALUATED" for r in checked) else "FAILED",
                                       "required_different_label_pixels": 0, "checked": sum(r["status"] == "EVALUATED" for r in checked), "planned": len(cases)}
    except Exception as error:
        stop_reason = type(error).__name__ + ": " + str(error)
        report["error"] = stop_reason
        (output / "traceback.log").write_text(traceback.format_exc(), encoding="utf-8")
        log("experiment_failed", reason=stop_reason)
    finally:
        for row in rows:
            if row["status"] == "NOT_RUN":
                row["reason"] = stop_reason or "NOT_REACHED"
        report["runtime_after"] = runtime_versions()
        try:
            report["fingerprints_after"] = fingerprint(watched)
            report["integrity_unchanged"] = report["fingerprints_after"] == baseline_hashes
        except Exception as error:
            report["integrity_unchanged"] = False
            report["final_fingerprint_error"] = str(error)
        report["runtime_unchanged"] = report["runtime_before"] == report["runtime_after"]
        update_counts(report)
        success = report["successful_runs"] == len(rows) and report["integrity_unchanged"] and report["runtime_unchanged"]
        report.update(status="EVALUATED" if success else "FAILED", exit_code=0 if success else 1, finished_at=utc())
        log("experiment_finished", status=report["status"], planned=report["planned_runs"], attempted=report["attempted_runs"],
            successful=report["successful_runs"], failed=report["failed_runs"], not_run=report["not_run_runs"])
        save()
    return report


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catalog", type=Path, default=HERE / "catalog.json")
    parser.add_argument("--output", type=Path, default=HERE / "attempt-01")
    args = parser.parse_args(argv)
    for key in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_HUB_DISABLE_TELEMETRY"):
        os.environ[key] = "1"
    os.environ["PYTHONIOENCODING"] = "utf-8"
    try:
        report = run_experiment(read_json(args.catalog), args.output, catalog_path=args.catalog)
        return report["exit_code"]
    except Exception:
        traceback.print_exc()
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
