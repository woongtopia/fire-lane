"""EXP10 repeated production-worker inference; no seed/thread/model changes.

The stream worker reuses imports only. Each request verifies and reloads the
model and performs the existing CPU inference. Failed run numbers are not retried.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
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
import serve

METRICS = ("iou", "precision", "recall")
COUNTS = ("true_positive", "false_positive", "false_negative", "true_negative")
VERSIONS = ("torch", "transformers", "safetensors", "Pillow", "numpy")


class IntegrityError(RuntimeError):
    pass


def utc():
    return datetime.now(UTC).isoformat()


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def write_json(path, value):
    """Flush each snapshot before atomically replacing this experiment's file."""
    path = Path(path)
    temporary = path.with_name(path.name + ".tmp")
    with temporary.open("w", encoding="utf-8", newline="\n") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2, allow_nan=False)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, path)


def raw_hash(labels):
    return hashlib.sha256(np.asarray(labels, dtype=np.uint8, order="C").tobytes(order="C")).hexdigest()


def runtime_versions():
    return {"python": sys.version, "executable": sys.executable, "platform": platform.platform(),
            "packages": {name: importlib.metadata.version(name) for name in VERSIONS}}


def fingerprint(paths):
    return {str(path.resolve()): segment.sha256_file(path) for path in paths}


def describe_stats(values):
    values = [float(value) for value in values if value is not None]
    return {"n": len(values), "min": min(values) if values else None, "max": max(values) if values else None,
            "mean": float(np.mean(values)) if values else None,
            "std": float(np.std(values, ddof=0)) if values else None, "ddof": 0}


def update_summary(report):
    rows = report["results"]
    successful = [row for row in rows if row["status"] == "EVALUATED"]
    report.update(attempted_runs=sum(row.get("worker_request_started", False) for row in rows),
                  successful_runs=len(successful), failed_runs=sum(row["status"] == "FAILED" for row in rows),
                  not_run_runs=sum(row["status"] == "NOT_RUN" for row in rows),
                  first_success_run_index=successful[0]["run_index"] if successful else None)
    report["statistics"] = {
        "denominator": "SUCCESSFUL_RUNS_ONLY; failures remain in planned/attempted/status counts",
        "metrics": {key: describe_stats([row["metrics"][key] for row in successful]) for key in METRICS},
        "wall_seconds": describe_stats([row["wall_seconds"] for row in successful]),
        "inference_seconds": describe_stats([row["inference_seconds"] for row in successful]),
        "unique_labels_sha256": len({row["labels_sha256"] for row in successful}),
        "unique_road_sha256": len({row["road_sha256"] for row in successful}),
    }


def metric_delta(reference, current):
    return {key: (current[key] - reference[key]) if current[key] is not None and reference[key] is not None else None
            for key in METRICS}


def process_pid(worker):
    process = getattr(worker, "process", None)
    return getattr(process, "pid", None) if process is not None else None


def run_condition(catalog, condition_id, output, *, catalog_path=None, worker_factory=None, timeout=180):
    """Dependency injection substitutes workers only in explicitly synthetic regression tests."""
    condition = next((item for item in catalog["conditions"] if item["id"] == condition_id), None)
    if condition is None:
        raise ValueError("Condition is absent from catalog")
    planned, restart_every = catalog["planned_runs_per_condition"], catalog["restart_every"]
    if type(planned) is not int or planned < 1 or type(restart_every) is not int or restart_every < 1:
        raise ValueError("Planned runs and restart interval must be positive integers")
    output = Path(output).resolve()
    output.mkdir(parents=True, exist_ok=False)
    expected, inputs = condition["expected"], condition["input"]
    model_dir = Path(catalog["model_dir"]).resolve()
    command = [catalog["python"], "-B", str(TOOLS / "segment_photo.py"), "--stream-worker", "--model-dir", str(model_dir)]
    factory = worker_factory or serve.ReusableSegmentationWorker
    report = {"experiment_id": catalog["experiment_id"], "condition": condition_id,
              "original_condition": condition.get("original_condition"), "status": "RUNNING", "started_at": utc(),
              "planned_runs": planned, "restart_every": restart_every, "planned_worker_groups": (planned - 1) // restart_every + 1,
              "worker_command": command, "worker_stderr": "DEVNULL (existing serve._start_worker behavior)",
              "worker_reuse": "IMPORTS_ONLY; model verified/reloaded/eval and CPU forward on every request",
              "retry_policy": "NONE; failed indices remain failed; subsequent indices continue unless integrity/cleanup fails",
              "reference_policy": {"vs_first": "FIRST_SUCCESSFUL_RUN", "vs_previous": "PREVIOUS_SUCCESSFUL_RUN",
                                   "vs_baseline": "PRESERVED_EXP09_PREDICTION"},
              "hash_encoding": {"labels_sha256": "uint8, C row-major, Cityscapes train IDs 0..18",
                                "road_sha256": "uint8, C row-major, 1 iff label==0, otherwise 0",
                                "road_png": "display image: 255 iff road; raw hash uses 0/1"},
              "metric_delta_unit": "fraction difference, not percentage points",
              "wall_seconds_scope": "run checkpoint, scheduled worker lifecycle, request, decode, metrics and PNG/prediction save; excludes final result/report flush",
              "source": condition["source"], "input": inputs, "expected": expected,
              "runtime_before": runtime_versions(), "environment_modified": {
                  key: os.environ.get(key) for key in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_HUB_DISABLE_TELEMETRY", "PYTHONIOENCODING")},
              "numeric_settings_modified": False,
              "inherited_numeric_environment": {key: os.environ.get(key) for key in (
                  "OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS", "PYTHONHASHSEED", "CUBLAS_WORKSPACE_CONFIG")},
              "results": [], "logging_errors": []}
    worker, active_group, first, previous = None, None, None, None
    baseline_fingerprints = None
    watched = [Path(value) for mapping in (condition["source"], inputs) for value in mapping.values()]
    watched += [model_dir / name for name in ("config.json", "preprocessor_config.json", "model.safetensors")]
    watched += [TOOLS / name for name in ("segment_photo.py", "serve.py", "compare_scene3d_captures.py")]
    watched += [Path(__file__), Path(catalog["python"])]
    if catalog_path is not None:
        watched.append(Path(catalog_path))
    watched = list(dict.fromkeys(path.resolve() for path in watched))

    def event(name, **fields):
        line = "event=" + name + " " + " ".join(f"{key}={json.dumps(value, ensure_ascii=True)}" for key, value in fields.items())
        try:
            with (output / "events.log").open("a", encoding="utf-8", newline="\n") as log:
                log.write(line.rstrip() + "\n"); log.flush()
        except OSError as error:
            report["logging_errors"].append({"event": name, "error": str(error)})
        try:
            print(line, flush=True)
        except (OSError, UnicodeError):
            pass

    def human(message):
        try:
            with (output / "progress.log").open("a", encoding="utf-8", newline="\n") as log:
                log.write(message + "\n"); log.flush()
            print(message, flush=True)
        except (OSError, UnicodeError) as error:
            report["logging_errors"].append({"event": "human_progress", "error": str(error)})

    def save():
        update_summary(report)
        write_json(output / "results.json", report)

    def checkpoint():
        try:
            current = fingerprint(watched)
        except Exception as error:
            raise IntegrityError("Watched input/model/code became unavailable") from error
        if current != baseline_fingerprints:
            changed = [path for path in current if current[path] != baseline_fingerprints.get(path)]
            raise IntegrityError("Watched input/model/code changed: " + ", ".join(changed))
        return current

    def close_worker(reason):
        nonlocal worker, active_group
        if worker is None:
            return
        old_pid = process_pid(worker)
        try:
            worker.close()
        except Exception as error:
            event("worker_close_failed", worker_group=active_group, worker_pid=old_pid, reason=reason,
                  error_type=type(error).__name__, error=str(error))
            raise
        event("worker_closed", worker_group=active_group, worker_pid=old_pid, reason=reason)
        worker, active_group = None, None

    def empty_row(index, status):
        row = {"run_index": index, "status": status, "worker_group": (index - 1) // restart_every + 1,
               "worker_pid": None, "worker_request_started": False,
               "prediction_path": None, "prediction_sha256": None, "labels_path": None, "road_path": None,
               "labels_sha256": None, "road_sha256": None, "metrics": None,
               "wall_seconds": None, "inference_seconds": None,
               "first_success_run_index": first[0] if first else None,
               "previous_success_run_index": previous[0] if previous else None}
        for reference in ("first", "previous", "baseline"):
            row["different_label_pixels_vs_" + reference] = None
            row["different_road_pixels_vs_" + reference] = None
            row["metric_delta_vs_" + reference] = None
        return row

    stop_reason = None
    try:
        baseline_fingerprints = fingerprint(watched)
        report["fingerprints_before"] = baseline_fingerprints
        if baseline_fingerprints[str(Path(inputs["image"]).resolve())] != expected["rgb_sha256"] or baseline_fingerprints[str(Path(inputs["ground_truth"]).resolve())] != expected["gt_sha256"]:
            raise IntegrityError("Catalog RGB/GT hashes differ from copied inputs")
        for name, source_path in condition["source"].items():
            if name in inputs and segment.sha256_file(Path(source_path)) != segment.sha256_file(Path(inputs[name])):
                raise IntegrityError("Preserved source differs from input copy: " + name)
        segment.verify_model_files(model_dir)
        if segment.sha256_file(model_dir / "model.safetensors") != expected["model"]["weights_sha256"]:
            raise IntegrityError("Catalog model weights differ")
        photo, source = segment.load_photo(Path(inputs["image"]))
        photo.close()
        baseline_payload = read_json(inputs["baseline_prediction"])
        baseline_labels = compare.decode_prediction(baseline_payload, source)
        if baseline_payload["model"] != expected["model"]:
            raise IntegrityError("Catalog model differs from existing baseline")
        baseline_metrics = compare.road_metrics(baseline_labels, Path(inputs["ground_truth"]), road_value=255)
        if "original_result" in inputs:
            recorded = read_json(inputs["original_result"])["metrics"]
            if any(recorded[k] != baseline_metrics[k] for k in (*COUNTS, *METRICS)):
                raise IntegrityError("Existing baseline metrics differ from preserved ground truth")
        report["baseline"] = {"prediction_path": inputs["baseline_prediction"],
                              "prediction_sha256": segment.sha256_file(Path(inputs["baseline_prediction"])),
                              "labels_sha256": raw_hash(baseline_labels), "road_sha256": raw_hash(baseline_labels == 0),
                              "mask_width": baseline_labels.shape[1], "mask_height": baseline_labels.shape[0], "metrics": baseline_metrics}
        data = Path(inputs["image"]).read_bytes()
        save()
        event("experiment_started", condition=condition_id, planned_runs=planned, restart_every=restart_every)
        for index in range(1, planned + 1):
            run_dir = output / f"run-{index:03d}"
            run_dir.mkdir(exist_ok=False)
            row = empty_row(index, "RUNNING")
            row["started_at"] = utc()
            report["results"].append(row)
            write_json(run_dir / "result.json", row)
            save()
            started = time.perf_counter()
            try:
                checkpoint()
                group = row["worker_group"]
                if active_group != group:
                    close_worker("scheduled_restart")
                    worker = factory(command)
                    active_group = group
                    event("worker_group_created", worker_group=group, first_planned_run=index)
                row["worker_pid_before_request"] = process_pid(worker)
                row["worker_request_started"] = True
                event("inference_started", run_index=index, worker_group=group, worker_pid=row["worker_pid_before_request"])
                code, raw_payload = worker.request(data, timeout=timeout)
                row["worker_pid"] = process_pid(worker) or row["worker_pid_before_request"]
                payload = json.loads(raw_payload)
                write_json(run_dir / "worker-response.json", {"code": code, "payload": payload})
                if row["worker_pid"] != row["worker_pid_before_request"]:
                    event("worker_process_observed", run_index=index, worker_group=group, worker_pid=row["worker_pid"])
                if code:
                    raise RuntimeError("Production worker returned failure code " + str(code))
                if payload.get("model") != expected["model"] or payload.get("source") != source:
                    raise IntegrityError("Returned model or image identity differs from catalog")
                labels = compare.decode_prediction(payload, source)
                checkpoint()
                metrics = compare.road_metrics(labels, Path(inputs["ground_truth"]), road_value=255)
                prediction_path = run_dir / "prediction.json"
                write_json(prediction_path, payload)
                labels_path, road_path = run_dir / "labels.png", run_dir / "road.png"
                Image.fromarray(labels).save(labels_path)
                Image.fromarray(((labels == 0) * 255).astype(np.uint8)).save(road_path)
                if first is None:
                    first = (index, labels.copy(), metrics)
                for reference, target in (("first", first), ("previous", previous), ("baseline", (None, baseline_labels, baseline_metrics))):
                    if target is not None:
                        row["different_label_pixels_vs_" + reference] = int(np.count_nonzero(labels != target[1]))
                        row["different_road_pixels_vs_" + reference] = int(np.count_nonzero((labels == 0) != (target[1] == 0)))
                        row["metric_delta_vs_" + reference] = metric_delta(target[2], metrics)
                row.update(status="EVALUATED", prediction_path=str(prediction_path), prediction_sha256=segment.sha256_file(prediction_path),
                           labels_path=str(labels_path), road_path=str(road_path), labels_sha256=raw_hash(labels), road_sha256=raw_hash(labels == 0),
                           metrics=metrics, inference_seconds=payload["inference_seconds"], first_success_run_index=first[0])
                previous = (index, labels.copy(), metrics)
            except Exception as error:
                row.update(status="FAILED", error_type=type(error).__name__, error=str(error), worker_pid=process_pid(worker) or row.get("worker_pid_before_request"))
                (run_dir / "failure.log").write_text(traceback.format_exc(), encoding="utf-8")
                event("inference_failed", run_index=index, worker_group=row["worker_group"],
                      worker_pid=row["worker_pid"], error_type=type(error).__name__, error=str(error))
                if isinstance(error, IntegrityError):
                    stop_reason = str(error)
                else:
                    try:
                        checkpoint()
                    except IntegrityError as integrity_error:
                        stop_reason = str(integrity_error)
                    if getattr(worker, "closed", False):
                        stop_reason = stop_reason or "Worker closed after failed cleanup; no further request is safe"
            row.update(wall_seconds=time.perf_counter() - started, finished_at=utc())
            write_json(run_dir / "result.json", row)
            save()
            event("run_finished", run_index=index, status=row["status"], worker_group=row["worker_group"], worker_pid=row["worker_pid"])
            human(f"[{condition_id}] {index}/{planned}: {row['status']} (success={report['successful_runs']}, failed={report['failed_runs']})")
            if stop_reason:
                break
    except Exception as error:
        stop_reason = str(error)
        report.update(error_type=type(error).__name__, error=str(error))
        (output / "failure.log").write_text(traceback.format_exc(), encoding="utf-8")
        event("experiment_failed", error_type=type(error).__name__, error=str(error))
    finally:
        try:
            close_worker("experiment_finished")
        except Exception as error:
            stop_reason = stop_reason or "Worker cleanup failed: " + str(error)
            report["cleanup_error"] = str(error)
        for index in range(len(report["results"]) + 1, planned + 1):
            row = empty_row(index, "NOT_RUN")
            row.update(reason=stop_reason or "Experiment interrupted", finished_at=utc())
            run_dir = output / f"run-{index:03d}"
            run_dir.mkdir(exist_ok=False)
            write_json(run_dir / "result.json", row)
            report["results"].append(row)
            save()
            event("run_not_run", run_index=index, reason=row["reason"])
        try:
            report["fingerprints_after"] = fingerprint(watched)
            report["runtime_after"] = runtime_versions()
            report["integrity_unchanged"] = (report["fingerprints_after"] == baseline_fingerprints
                                              and report["runtime_after"] == report["runtime_before"])
        except Exception as error:
            report.update(integrity_unchanged=False, integrity_error=str(error))
        update_summary(report)
        report["status"] = "EVALUATED" if report["successful_runs"] == planned and report["integrity_unchanged"] and not stop_reason else "FAILED"
        report["exit_code"] = 0 if report["status"] == "EVALUATED" else 1
        report["stop_reason"] = stop_reason
        report["finished_at"] = utc()
        save()
        event("experiment_finished", condition=condition_id, status=report["status"], planned=planned,
              attempted=report["attempted_runs"], succeeded=report["successful_runs"], failed=report["failed_runs"], not_run=report["not_run_runs"])
    return report


def main():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    for name in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_HUB_DISABLE_TELEMETRY"):
        os.environ[name] = "1"
    os.environ["PYTHONIOENCODING"] = "utf-8"
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catalog", type=Path, default=HERE / "catalog.json")
    parser.add_argument("--condition", required=True)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--timeout", type=float, default=180)
    args = parser.parse_args()
    catalog = read_json(args.catalog)
    if catalog["experiment_id"] != "EXP-20261111-10" or catalog["planned_runs_per_condition"] != 50 or catalog["restart_every"] != 10:
        parser.error("Production EXP10 requires exactly 50 runs and a restart every 10")
    if Path(sys.executable).resolve() != Path(catalog["python"]).resolve():
        parser.error("Run this experiment using the catalog's pinned Python executable")
    if not 0 < args.timeout < float("inf"):
        parser.error("Timeout must be positive and finite")
    if args.condition not in {condition["id"] for condition in catalog["conditions"]}:
        parser.error("Condition must be present in catalog")
    output = args.output or HERE / args.condition / "attempt-01"
    if not output.resolve().is_relative_to(HERE) or output.resolve() == HERE:
        parser.error("Experiment output must be a new subdirectory of EXP10")
    result = run_condition(catalog, args.condition, output, catalog_path=args.catalog, timeout=args.timeout)
    return result["exit_code"]


if __name__ == "__main__":
    raise SystemExit(main())
