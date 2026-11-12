"""Independent saved-result audit for #440; no model import or forward call."""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import subprocess
import sys
import traceback
from copy import deepcopy
from datetime import UTC, datetime
from pathlib import Path

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
MODEL_HASHES = {
    "config.json": "3bafe3a84c87270732bb383f6ef33801d1cd441907da8cedc2c8a4986276945d",
    "preprocessor_config.json": "d96ab2cb112985c19d5ea32f1d1f2369104fc78b1379f5ce26e33ca8646202a7",
    "model.safetensors": "9da37afadcec53d31c5f5c5c8a4eedd6b9d04f89bd1a31c7794c56599a97a550",
}
LABELS = ["road", "sidewalk", "building", "wall", "fence", "pole", "traffic light", "traffic sign",
          "vegetation", "terrain", "sky", "person", "rider", "car", "truck", "bus", "train", "motorcycle", "bicycle"]
TOLERANCE = 1e-12


def read(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def sha(path):
    h = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def artifact(path):
    path = Path(path).resolve()
    return {"path": str(path), "sha256": sha(path), "bytes": path.stat().st_size}


class Audit:
    def __init__(self):
        self.count = 0

    def check(self, ok, description):
        self.count += 1
        if not ok:
            raise AssertionError(description)

    def equal(self, actual, expected, name):
        if isinstance(expected, dict):
            self.check(isinstance(actual, dict) and actual.keys() == expected.keys(), name + ":keys")
            for key, value in expected.items():
                self.equal(actual[key], value, name + "." + key)
        elif isinstance(expected, list):
            self.check(isinstance(actual, list) and len(actual) == len(expected), name + ":length")
            for i, (a, b) in enumerate(zip(actual, expected, strict=True)):
                self.equal(a, b, name + f"[{i}]")
        elif isinstance(expected, float):
            self.check(type(actual) in (int, float) and math.isfinite(actual)
                       and abs(actual - expected) <= TOLERANCE, name + ":float")
        else:
            self.check(type(actual) is type(expected) and actual == expected, name + ":value")

    def saved(self, item, name):
        self.check(sha(item["path"]) == item["sha256"], name + ":sha256")
        if "bytes" in item:
            self.check(Path(item["path"]).stat().st_size == item["bytes"], name + ":bytes")


def decode(payload, audit):
    mask = payload["mask"]
    audit.equal([mask["width"], mask["height"]], [1024, 576], "output_grid")
    runs = mask["runs"]
    audit.check(isinstance(runs, list) and 0 < len(runs) <= 1024 * 576, "RLE run count")
    audit.check(all(isinstance(r, list) and len(r) == 2 and type(r[0]) is int and type(r[1]) is int
                    and 0 <= r[0] < 19 and r[1] > 0 for r in runs), "RLE integer/label/count domain")
    audit.check(sum(r[1] for r in runs) == 1024 * 576, "RLE total pixel coverage")
    return np.repeat(np.array([r[0] for r in runs], dtype=np.uint8),
                     np.array([r[1] for r in runs], dtype=np.int64)).reshape(576, 1024)


def counts(predicted, truth):
    tp = int(np.count_nonzero(predicted & truth))
    fp = int(np.count_nonzero(predicted & ~truth))
    fn = int(np.count_nonzero(~predicted & truth))
    tn = int(np.count_nonzero(~predicted & ~truth))
    ratio = lambda n, d: n / d if d else None
    return {"true_positive": tp, "false_positive": fp, "false_negative": fn, "true_negative": tn,
            "iou": ratio(tp, tp + fp + fn), "precision": ratio(tp, tp + fp), "recall": ratio(tp, tp + fn),
            "predicted_road_fraction": (tp + fp) / truth.size,
            "ground_truth_road_fraction": (tp + fn) / truth.size}


def verify(args, audit):
    config_path = HERE / "config.json"
    config, run, summary = read(config_path), read(args.runner), read(args.summary)
    snapshot = Path(config["snapshot_repo"])
    audit.equal(run["status"], "COMPLETED", "runner final state")
    audit.equal(run["integrity_unchanged"], True, "runner integrity")
    audit.equal(summary["status"], "EVALUATED", "evaluation final state")
    audit.equal(run["planned_count"], 4, "planned denominator")
    audit.equal(run["forward_count"], 4, "actual forward count")
    audit.equal(run["counts"], {"COMPLETED": 4, "FAILED": 0, "NOT_RUN": 0, "RUNNING": 0}, "runner denominator")
    audit.equal(summary["counts"], {"EVALUATED": 4, "FAILED": 0, "NOT_RUN": 0, "RUNNING": 0}, "evaluation denominator")
    audit.equal(summary["runner_counts"], run["counts"], "evaluation runner denominator")
    audit.equal(summary["forward_count"], 4, "evaluation forwards")
    audit.equal(len(run["forward_events"]), 4, "forward event count")
    audit.equal(run["runtime"]["torch_num_threads"], 4, "actual CPU threads")
    audit.equal(run["runtime"]["torch_num_interop_threads"], 4, "actual CPU interop threads")
    audit.equal(run["runtime"]["device"], "cpu", "actual device")
    audit.equal(run["config"], artifact(config_path), "registered configuration")
    audit.equal(run["runner_script"], artifact(HERE / "runner.py"), "actual runner code")
    audit.equal(summary["evaluator_script"], artifact(HERE / "evaluator.py"), "actual evaluator code")
    audit.equal(summary["runner_result"], artifact(args.runner), "evaluated run bytes")
    audit.equal(config["historical_original_photos_available"], False, "historic raw absence")
    audit.equal(config["expectation"]["GCTV4-4"]["numeric_tolerance"], None, "unspecified control tolerance")
    for group in ("source", "registered_source", "model"):
        audit.equal(run[group + "before" if group.endswith("_") else group + "_before"],
                    run[group + "_after"], group + " before/after")
        for name, item in run[group + "_before"].items():
            audit.saved(item, group + "/" + name)
    for name, expected in config["source_sha256"].items():
        audit.equal(sha(snapshot / name), expected, "preregistered source " + name)
    for name, expected in MODEL_HASHES.items():
        audit.equal(sha(Path(config["model_dir"]) / name), expected, "pinned model " + name)
    head = subprocess.run(["git", "rev-parse", "HEAD"], cwd=snapshot, capture_output=True, text=True, check=True).stdout.strip()
    audit.equal(head, config["snapshot_commit"], "snapshot commit")
    ids = [f"{p}_{c}" for p in ("walls", "no-walls") for c in ("GCTV3-1", "GCTV4-4")]
    audit.equal([r["id"] for r in run["results"]], ids, "fixed runner slots")
    audit.equal([r["id"] for r in summary["results"]], ids, "fixed evaluator slots")
    audit.equal([e["case_id"] for e in run["forward_events"]], ids, "fresh forwards case identity")
    for event in run["forward_events"]:
        audit.equal(event["torch_num_threads"], 4, "forward CPU threads")
        audit.equal(event["torch_num_interop_threads"], 4, "forward interop threads")
        audit.equal(event["module"], "SegformerForSemanticSegmentation", "observed model forward")
    state, rows, commands = {}, [], []
    for saved, evaluated in zip(run["results"], summary["results"], strict=True):
        name = saved["id"]
        audit.equal(saved["status"], "COMPLETED", name + " completion")
        audit.equal(saved["actual_forward_count"], 1, name + " forward count")
        capture = saved["capture"]
        document = read(capture["sidecar"])
        audit.equal(sha(capture["sidecar"]), capture["sidecar_sha256"], name + " sidecar SHA")
        audit.equal(sha(capture["image"]), document["image_sha256"], name + " RGB SHA")
        audit.equal(capture["source"]["sha256"], document["image_sha256"], name + " source SHA")
        for item in saved["source_files"].values():
            audit.saved(item, name + " capture manifest")
        audit.equal([document["width"], document["height"]], [1920, 1080], name + " original dimensions")
        metadata = document["metadata"]
        audit.equal(metadata["placement_snapshot"]["placements"], [], name + " no objects")
        audit.equal(metadata["fault_simulation"]["mode"], "normal", name + " normal lens")
        audit.equal(metadata["weather"]["mode"], "clear", name + " clear weather")
        audit.equal(metadata["lighting"]["time_of_day"]["period"], "day", name + " daytime")
        audit.equal(metadata["lighting"]["time_of_day"]["shadow"]["enabled"], True, name + " shadows on")
        camera = saved["camera"]
        audit.equal([metadata["camera"]["gctv_number"], metadata["camera"]["direction_number"]],
                    [3, 1] if camera == "GCTV3-1" else [4, 4], name + " specified camera")
        payload = read(saved["prediction"]["path"])
        audit.saved(saved["prediction"], name + " prediction")
        audit.equal(payload["source"], capture["source"], name + " prediction input")
        audit.equal(payload["model"], run["model"], name + " model contract")
        audit.equal([payload["model"]["input_width"], payload["model"]["input_height"]], [512, 512], name + " model input")
        audit.equal(payload["labels"], LABELS, name + " Cityscapes labels")
        audit.equal(payload["model"]["weights_sha256"], MODEL_HASHES["model.safetensors"], name + " weights")
        labels = decode(payload, audit)
        mask = document["road_mask"]
        audit.equal(mask["labels"], {"nonroad": 0, "road": 255}, name + " GT labels")
        audit.equal(mask["paired_image_sha256"], document["image_sha256"], name + " GT input pairing")
        mask_path = Path(capture["road_mask"]["path"])
        audit.equal(sha(mask_path), mask["sha256"], name + " GT SHA")
        with Image.open(mask_path) as opened:
            audit.equal([opened.width, opened.height], [1920, 1080], name + " original GT dimensions")
            original_truth = np.asarray(opened).copy()
            audit.check(set(np.unique(original_truth)) <= {0, 255}, name + " GT pixel domain")
            truth = np.asarray(opened.resize((1024, 576), Image.Resampling.NEAREST)) == 255
        metrics = counts(labels == 0, truth)
        for key, expected in metrics.items():
            audit.equal(evaluated["metrics"][key], expected, name + " metrics." + key)
        reference = saved["width_reference"]
        audit.equal(reference["reference_width_m"], 5.08 if camera == "GCTV3-1" else 12.94, name + " GIS reference")
        for source in reference["sources"]:
            audit.saved(source, name + " GIS source")
            matching = [r for r in read(source["path"])["roads"] if r["id"] == reference["road_id"]]
            audit.equal(len(matching), 1, name + " unique reference road")
            audit.equal(matching[0]["source_properties"]["width_min_m"], reference["reference_width_m"], name + " exact GIS width")
        width = read(saved["width"]["path"])
        audit.saved(saved["width"], name + " width result")
        audit.equal(evaluated["width_result"], width, name + " evaluation width result")
        command = [args.node, str(snapshot / "tools/estimate_photo_width.mjs")]
        measured = subprocess.run(command, input=json.dumps({"preview": payload, "reference_width_m": reference["reference_width_m"]}),
                                  text=True, encoding="utf-8", capture_output=True, timeout=90, cwd=snapshot)
        commands.append({"case_id": name, "argv": command, "stdin": "saved prediction + captured GIS reference_width_m",
                         "returncode": measured.returncode, "stderr": measured.stderr})
        audit.equal(measured.returncode, 0, name + " independent width returncode")
        audit.equal(json.loads(measured.stdout), width, name + " complete width recalculation")
        audit.equal(width["human_confirmed"], False, name + " draft width")
        audit.equal(width["review_required"], True, name + " human review needed")
        audit.equal(width["passability"], None, name + " no passability claim")
        criteria = evaluated["criteria"]
        if camera == "GCTV3-1":
            precision_ok = metrics["precision"] >= .45
            width_ok = width["status"] == "estimated" and width["width_m"] >= 4.5
            audit.equal(criteria["precision_passes"], precision_ok, name + " precision threshold")
            audit.equal(criteria["width_passes"], width_ok, name + " raw width threshold")
            audit.equal(criteria["passes"], precision_ok and width_ok, name + " joint threshold")
        else:
            audit.equal(criteria["status"], "NOT_DECIDED", name + " no invented control tolerance")
            audit.equal(criteria["passes"], None, name + " no invented control pass")
        rows.append({"id": name, "metrics": metrics, "width_status": width["status"], "width_m": width["width_m"],
                     "reference_width_m": reference["reference_width_m"], "criteria": criteria})
        state[name] = {"metadata": metadata, "labels": labels, "truth": truth, "original_truth": original_truth,
                       "reference": reference, "width": width, "metrics": metrics}
    pairs = {}
    for camera in ("GCTV3-1", "GCTV4-4"):
        before, after = state["walls_" + camera], state["no-walls_" + camera]
        a, b = deepcopy(before["metadata"]), deepcopy(after["metadata"])
        a.pop("captured_at"), b.pop("captured_at")
        walls_a, walls_b = a["scene"].pop("roadside_walls"), b["scene"].pop("roadside_walls")
        audit.equal(walls_a["revision"], "roadside-walls-v4", camera + " original walls")
        audit.equal(walls_a["surface"]["revision"], "red-brick-v1", camera + " original material")
        audit.equal(walls_b, None, camera + " walls off")
        audit.equal(a, b, camera + " all metadata except capture time/walls")
        audit.equal(before["reference"], after["reference"], camera + " unchanged width calibration")
        delta = {key: after["metrics"][key] - before["metrics"][key] for key in ("iou", "precision", "recall")}
        delta["width_m"] = after["width"]["width_m"] - before["width"]["width_m"]
        audit.equal(summary["pairs"][camera]["after_minus_before"], delta, camera + " reported deltas")
        common = before["truth"] & after["truth"]
        common_count = int(np.count_nonzero(common))
        common_recall = {phase: float(np.count_nonzero(s["labels"][common] == 0) / common_count)
                         for phase, s in (("walls", before), ("no-walls", after))} if common_count else None
        pairs[camera] = {"metadata_match_except": ["captured_at", "scene.roadside_walls"],
                         "after_minus_before": delta, "common_visible_road_pixels": common_count,
                         "common_visible_road_recall": common_recall,
                         "GT_pixels_added_after_walls_removed": int(np.count_nonzero(~before["truth"] & after["truth"])),
                         "GT_pixels_removed_after_walls_removed": int(np.count_nonzero(before["truth"] & ~after["truth"]))}
    for figure in summary["figures"]:
        audit.saved(figure, "comparison figure")
    return {"rows": rows, "pairs": pairs, "width_commands": commands,
            "reviewed_artifacts": {key: artifact(path) for key, path in {
                "runner_results": args.runner, "comparison_summary": args.summary, "config": config_path,
                "runner_script": HERE / "runner.py", "evaluate_script": HERE / "evaluator.py",
                "independent_review_script": Path(__file__)}.items()}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runner", type=Path, default=HERE / "inference-attempt-01/runner-results.json")
    parser.add_argument("--summary", type=Path, default=HERE / "evaluation-attempt-01/comparison-summary.json")
    parser.add_argument("--output", type=Path, default=HERE / "independent-review.json")
    parser.add_argument("--node", default="node")
    args = parser.parse_args()
    if args.output.exists():
        raise FileExistsError("Review output exists; use a new attempt output to preserve evidence.")
    audit = Audit()
    report = {"experiment_id": "EXP-20261112-02", "status": "RUNNING", "started_at": datetime.now(UTC).isoformat(),
              "command": [sys.executable, *sys.argv], "tolerance_absolute": TOLERANCE,
              "scope": "Stored RGB/GT/RLE/source/metadata validation, independent boolean counts, original Node width tool recalculation; no model forward.",
              "planned_metric_rows": 4, "planned_width_results": 4, "model_forwards_in_review": 0}
    try:
        report.update(verify(args, audit), status="PASS", exit_code=0, metric_row_count=4, width_result_count=4)
    except Exception as exc:
        report.update(status="FAIL", exit_code=1, reason=str(exc), traceback=traceback.format_exc())
    report.update(total_checks=audit.count, finished_at=datetime.now(UTC).isoformat())
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print(json.dumps({key: report.get(key) for key in ("status", "exit_code", "total_checks", "metric_row_count", "reason")}), flush=True)
    return report["exit_code"]


if __name__ == "__main__":
    raise SystemExit(main())
