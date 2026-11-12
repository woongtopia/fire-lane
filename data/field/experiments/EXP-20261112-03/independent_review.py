"""Independently recount saved EXP03 RLE/GT and rerun original width CLI; zero model forwards."""
from __future__ import annotations

import argparse
import importlib.util
import json
import subprocess
import sys
import traceback
from copy import deepcopy
from datetime import UTC, datetime
from pathlib import Path

import numpy as np
import runner
from PIL import Image

HERE = Path(__file__).resolve().parent
HELPER = HERE.parent / "EXP-20261112-02/independent_review.py"
spec = importlib.util.spec_from_file_location("exp02_independent_helpers", HELPER)
old = importlib.util.module_from_spec(spec)
spec.loader.exec_module(old)
Audit, read, sha, artifact, decode, counts = old.Audit, old.read, old.sha, old.artifact, old.decode, old.counts
METRICS = ("iou", "precision", "recall")
COMPARISONS = (("no_walls_minus_brick", "brick", "no-walls"),
               ("facade_minus_brick", "brick", "facade"),
               ("facade_minus_no_walls", "no-walls", "facade"))


def gt_changes(a, b):
    return {"width": a.shape[1], "height": a.shape[0],
            "different_pixels": int(np.count_nonzero(a != b)),
            "before_road_pixels": int(a.sum()), "after_road_pixels": int(b.sum()),
            "common_road_pixels": int((a & b).sum()), "before_only_road_pixels": int((a & ~b).sum()),
            "after_only_road_pixels": int((~a & b).sum()), "exactly_equal": bool(np.array_equal(a, b))}


def delta(a, b):
    return None if a is None or b is None else b - a


def verify(args, audit):
    config, run, summary = read(HERE / "config.json"), read(args.runner), read(args.summary)
    snapshot = Path(config["snapshot_repo"])
    cameras = [c["camera"] for c in config["cases"]]
    phases = [p["id"] for p in config["phases"]]
    audit.equal(phases, ["brick", "no-walls", "facade"], "phase order")
    audit.equal(cameras, list(runner.CAMERAS), "six registered cameras")
    ids = [p + "_" + c for p in phases for c in cameras]
    audit.equal(len(ids), 18, "planned denominator")
    audit.equal(run["status"], "COMPLETED", "runner final status")
    audit.equal(run["integrity_unchanged"], True, "runner source integrity")
    audit.equal(summary["status"], "EVALUATED", "evaluator final status")
    audit.equal(run["counts"], {"COMPLETED": 18, "FAILED": 0, "NOT_RUN": 0, "RUNNING": 0}, "all runner slots")
    audit.equal(summary["counts"], {"EVALUATED": 18, "FAILED": 0, "NOT_RUN": 0, "RUNNING": 0}, "all evaluated slots")
    audit.equal(summary["runner_counts"], run["counts"], "reported runner denominator")
    for obj in (run, summary):
        audit.equal(obj["planned_count"], 18, "fixed count")
        audit.equal(obj["forward_count"], 18, "actual forwards")
        audit.equal([r["id"] for r in obj["results"]], ids, "fixed row identities")
    audit.equal([e["case_id"] for e in run["forward_events"]], ids, "forward observations in order")
    for event in run["forward_events"]:
        audit.equal(event["module"], "SegformerForSemanticSegmentation", "observed actual model")
        audit.equal(event["torch_num_threads"], 4, "forward CPU threads")
        audit.equal(event["torch_num_interop_threads"], 4, "forward interop threads")
    for key in ("torch_num_threads", "torch_num_interop_threads"):
        audit.equal(run["runtime"][key], 4, "runtime " + key)
    audit.equal(run["runtime"]["device"], "cpu", "actual device")
    audit.equal(run["model"]["input_width"], 512, "processor width")
    audit.equal(run["model"]["input_height"], 512, "processor height")
    for group in ("source", "registered_source", "model"):
        audit.equal(run[group + "_before"], run[group + "_after"], group + " before/after")
        for name, item in run[group + "_before"].items():
            audit.saved(item, group + ":" + name)
    for name, value in config["source_sha256"].items():
        audit.equal(sha(snapshot / name), value, "registered source " + name)
    for name, value in old.MODEL_HASHES.items():
        audit.equal(sha(Path(config["model_dir"]) / name), value, "pinned model " + name)
    head = subprocess.run(["git", "rev-parse", "HEAD"], cwd=snapshot, capture_output=True, text=True, check=True).stdout.strip()
    audit.equal(head, config["snapshot_commit"], "frozen snapshot commit")
    audit.equal(run["config"], artifact(HERE / "config.json"), "run config binding")
    audit.equal(run["runner_script"], artifact(HERE / "runner.py"), "runner code binding")
    audit.equal(summary["evaluator_script"], artifact(HERE / "evaluator.py"), "evaluator code binding")
    audit.equal(summary["runner_result"], artifact(args.runner), "summary run binding")
    audit.equal(summary["config"], artifact(HERE / "config.json"), "summary config binding")
    audit.equal(summary["plan"], artifact(HERE / "plan.json"), "summary plan binding")
    audit.equal(config["historical_original_photos_available"], False, "historic original limitation")
    audit.equal(config["expectation"]["GCTV4-4"]["numeric_tolerance"], None, "no invented tolerance")
    design = read(HERE / "facade-design.json")
    audit.equal(sha(HERE / "facade-design.json"), config["design_sha256"], "frozen appearance design")
    for item in design["selection"]["evidence"] + design["reuse"]["original_source"]:
        audit.saved(item, "design/reference provenance")
    for key in ("test_script", "final_log", "preserved_failure"):
        audit.saved(design["tests"][key], "design regression evidence " + key)
    audit.equal(design["tests"]["status"], "PASS", "geometry/material regression status")
    audit.equal(design["tests"]["passed"], 3, "geometry/material regression count")
    for item in design["overrides"]:
        audit.equal(sha(item["source_path"]), item["sha256"], "actual override bytes")
    # Prove the original vertex/UV assembly text is unchanged, disregarding comments only.
    original = (snapshot / "scene3d/gis/roadside-walls.js").read_text(encoding="utf-8")
    override = (HERE / "overrides/scene3d/gis/roadside-walls.js").read_text(encoding="utf-8")
    def geometry_text(text):
        part = text[text.index("  const boundaries ="):text.index("  let geometry =")]
        return "\n".join(line.strip() for line in part.splitlines() if not line.lstrip().startswith("//"))
    audit.equal(geometry_text(override), geometry_text(original), "unaltered vertex and UV assembly")
    sys.path.insert(0, str(snapshot / "tools"))
    import compare_scene3d_captures as compare
    cases, condition_pairs = runner.load_cases(HERE, compare)
    audit.equal(len(cases), 18, "independent capture/served-source prereview")
    audit.equal(run["condition_pairs"], condition_pairs, "run metadata comparison")
    audit.equal(summary["condition_pairs"], condition_pairs, "summary metadata comparison")
    state, rows, commands = {}, [], []
    for case, saved, evaluated in zip(cases, run["results"], summary["results"], strict=True):
        name, camera = case["id"], case["camera"]
        for key in case:
            audit.equal(saved[key], case[key], name + " capture binding " + key)
        audit.equal(saved["status"], "COMPLETED", name + " completion")
        audit.equal(evaluated["status"], "EVALUATED", name + " evaluation")
        audit.equal(saved["actual_forward_count"], 1, name + " actual forward")
        capture = case["capture"]
        doc = read(capture["sidecar"])
        audit.equal(sha(capture["sidecar"]), capture["sidecar_sha256"], name + " sidecar SHA")
        audit.equal(sha(capture["image"]), doc["image_sha256"], name + " RGB SHA")
        audit.equal(capture["source"]["sha256"], doc["image_sha256"], name + " source SHA")
        payload = read(saved["prediction"]["path"])
        audit.saved(saved["prediction"], name + " raw prediction")
        audit.equal(payload["source"], capture["source"], name + " actual prediction input")
        audit.equal(payload["model"], run["model"], name + " original model settings")
        audit.equal(payload["labels"], old.LABELS, name + " label mapping")
        audit.equal(payload["model"]["weights_sha256"], old.MODEL_HASHES["model.safetensors"], name + " weights")
        labels = decode(payload, audit)
        audit.check(np.array_equal(labels, compare.decode_prediction(payload, capture["source"])), name + " production decoder equivalence")
        gt = doc["road_mask"]
        audit.equal(gt["labels"], {"nonroad": 0, "road": 255}, name + " GT semantics")
        audit.equal(gt["paired_image_sha256"], doc["image_sha256"], name + " GT paired RGB")
        audit.equal(sha(capture["road_mask"]["path"]), gt["sha256"], name + " GT hash")
        with Image.open(capture["road_mask"]["path"]) as opened:
            audit.equal([opened.width, opened.height], [1920, 1080], name + " full GT size")
            raw_truth = np.asarray(opened).copy()
            audit.check(set(np.unique(raw_truth)) <= {0, 255}, name + " GT pixel domain")
            truth = np.asarray(opened.resize((1024, 576), Image.Resampling.NEAREST)) == 255
        metrics = counts(labels == 0, truth)
        for key, value in metrics.items():
            audit.equal(evaluated["metrics"][key], value, name + " independent " + key)
        width = read(saved["width"]["path"])
        audit.saved(saved["width"], name + " saved width")
        reference = case["width_reference"]
        audit.equal(evaluated["width_result"], width, name + " reported width")
        command = [args.node, str(snapshot / "tools/estimate_photo_width.mjs")]
        measured = subprocess.run(command, input=json.dumps({"preview": payload, "reference_width_m": reference["reference_width_m"]}),
                                  text=True, encoding="utf-8", capture_output=True, timeout=90, cwd=snapshot)
        commands.append({"case_id": name, "argv": command, "stdin": "saved full prediction + captured exact GIS reference width",
                         "returncode": measured.returncode, "stderr": measured.stderr})
        audit.equal(measured.returncode, 0, name + " width CLI exit")
        audit.equal(json.loads(measured.stdout), width, name + " original width tool recomputation")
        audit.equal(width["human_confirmed"], False, name + " unconfirmed width")
        audit.equal(width["review_required"], True, name + " human review needed")
        audit.equal(width["passability"], None, name + " not a passability judgement")
        diagnostic = evaluated["width_diagnostic"]
        audit.equal(diagnostic["raw_before_epsilon_m"], width.get("width_m"), name + " raw width no epsilon")
        scan = width.get("scan") or {}
        ys = [p["y"] for p in scan.get("roi_points", [])]
        line = (width.get("bottleneck") or {}).get("reference_line") or []
        for key, value in {"roi_source_y_min": min(ys) if ys else None, "roi_source_y_max": max(ys) if ys else None,
                           "bottleneck_source_y": line[0]["y"] if line else None}.items():
            audit.equal(diagnostic[key], value, name + " width diagnostic " + key)
        criteria = evaluated["criteria"]
        if camera == "GCTV3-1":
            p = metrics["precision"] >= .45 if metrics["precision"] is not None else None
            w = width["width_m"] >= 4.5 if width["status"] == "estimated" and width.get("width_m") is not None else None
            ok = p and w if p is not None and w is not None else None
            audit.equal(criteria["precision_passes"], p, name + " preregistered P threshold")
            audit.equal(criteria["width_passes"], w, name + " preregistered width threshold")
            audit.equal(criteria["passes"], ok, name + " joint criterion")
            audit.equal(criteria["status"], "NOT_EVALUATED" if ok is None else "PASS" if ok else "FAIL", name + " criterion state")
        elif camera == "GCTV4-4":
            audit.equal(criteria["status"], "NOT_DECIDED", name + " unspecified historic tolerance")
            audit.equal(criteria["passes"], None, name + " no historic PASS invented")
            audit.equal(criteria["delta_from_historical_precision"], delta(.759, metrics["precision"]), name + " historic precision delta")
            audit.equal(criteria["delta_from_historical_width_m"], delta(11.53, width.get("width_m")), name + " historic width delta")
        else:
            audit.equal(criteria["status"], "DIAGNOSTIC_ONLY", name + " no unregistered criterion")
            audit.equal(criteria["passes"], None, name + " diagnostic no pass claim")
        rows.append({"id": name, "metrics": metrics, "raw_width_m": width.get("width_m"), "criteria": criteria})
        state[name] = {"metadata": doc["metadata"], "labels": labels, "truth": truth, "full_truth": raw_truth == 255,
                       "reference": reference, "width": width, "metrics": metrics}
    pairs = {}
    for camera in cameras:
        pairs[camera] = {}
        for name, before_phase, after_phase in COMPARISONS:
            a, b = state[before_phase + "_" + camera], state[after_phase + "_" + camera]
            pair = summary["pairs"][camera][name]
            audit.equal(pair["status"], "EVALUATED", camera + name + " final pair")
            audit.equal(pair["ground_truth_original"], gt_changes(a["full_truth"], b["full_truth"]), camera + name + " original GT")
            audit.equal(pair["ground_truth_evaluation"], gt_changes(a["truth"], b["truth"]), camera + name + " evaluation GT")
            m1, m2 = deepcopy(a["metadata"]), deepcopy(b["metadata"])
            for m in (m1, m2):
                m.pop("captured_at")
                m["scene"].pop("roadside_walls")
            audit.equal(m1, m2, camera + name + " identical non-wall metadata")
            audit.equal(a["reference"], b["reference"], camera + name + " unchanged calibration")
            changes = {key: delta(a["metrics"][key], b["metrics"][key]) for key in METRICS}
            changes["raw_before_epsilon_m"] = delta(a["width"].get("width_m"), b["width"].get("width_m"))
            audit.equal(pair["after_minus_before"], changes, camera + name + " deltas")
            common = a["truth"] & b["truth"]
            n, x, y = int(common.sum()), int((common & (a["labels"] == 0)).sum()), int((common & (b["labels"] == 0)).sum())
            shared = {"road_pixels": n, "before_true_positive": x, "after_true_positive": y,
                      "before_recall": x / n if n else None, "after_recall": y / n if n else None}
            audit.equal(pair["common_visible_road"], shared, camera + name + " common support recall")
            if name == "facade_minus_brick":
                audit.check(np.array_equal(a["full_truth"], b["full_truth"]), camera + " exact original facade GT")
                audit.check(np.array_equal(a["truth"], b["truth"]), camera + " exact scored facade GT")
            pairs[camera][name] = {"deltas": changes, "common_visible_road": shared}
    means = {}
    for phase in phases:
        selected = [state[phase + "_" + c] for c in cameras]
        reported = summary["phase_means"][phase]
        audit.equal(reported["planned_photos"], 6, phase + " planned macro denominator")
        audit.equal(reported["evaluated_photos"], 6, phase + " actual macro denominator")
        macro = {}
        for key in METRICS:
            vals = [s["metrics"][key] for s in selected if s["metrics"][key] is not None]
            macro[key] = {"n": len(vals), "value": sum(vals) / len(vals) if vals else None}
        audit.equal(reported["macro"], macro, phase + " independent equal-photo macro")
        sums = {k: sum(s["metrics"][k] for s in selected) for k in ("true_positive", "false_positive", "false_negative", "true_negative")}
        tp, fp, fn = (sums[k] for k in ("true_positive", "false_positive", "false_negative"))
        pooled = {**sums, "iou": tp/(tp+fp+fn) if tp+fp+fn else None,
                  "precision": tp/(tp+fp) if tp+fp else None, "recall": tp/(tp+fn) if tp+fn else None}
        audit.equal(reported["pooled"], pooled, phase + " pooled separately")
        vals = [s["width"].get("width_m") for s in selected if s["width"].get("width_m") is not None]
        audit.equal(reported["raw_width_mean"], {"n": len(vals), "value": sum(vals)/len(vals) if vals else None}, phase + " raw width mean")
        means[phase] = {"macro": macro, "pooled": pooled}
    for name, before, after in COMPARISONS:
        expected = {k: delta(means[before]["macro"][k]["value"], means[after]["macro"][k]["value"]) for k in METRICS}
        audit.equal(summary["mean_deltas"][name]["macro_after_minus_before"], expected, name + " macro deltas")
        declines = {k: [c for c in cameras if pairs[c][name]["deltas"][k] is not None and pairs[c][name]["deltas"][k] < 0] for k in METRICS}
        audit.equal(summary["mean_deltas"][name]["per_camera_declines"], declines, name + " all declining cameras retained")
    audit.equal(summary["facade_ground_truth_status"], "EXACTLY_EQUAL_ALL_SIX", "appearance geometry evidence")
    audit.equal(summary["facade_ground_truth_mismatched_cameras"], [], "no hidden GT mismatch")
    audit.equal(len(summary["figures"]), 6, "six camera figures")
    for figure in summary["figures"]:
        audit.saved(figure, "comparison image")
    audit.saved(summary["metrics_csv"], "all eighteen tabulated rows")
    return {"rows": rows, "pairs": pairs, "phase_means": means, "width_commands": commands,
            "reviewed_artifacts": {k: artifact(p) for k, p in {
                "runner_results": args.runner, "comparison_summary": args.summary, "config": HERE / "config.json",
                "plan": HERE / "plan.json", "facade_design": HERE / "facade-design.json", "runner_script": HERE / "runner.py",
                "evaluate_script": HERE / "evaluator.py", "independent_review_script": Path(__file__), "reused_review_helpers": HELPER}.items()}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runner", type=Path, default=HERE / "inference-attempt-01/runner-results.json")
    parser.add_argument("--summary", type=Path, default=HERE / "evaluation-attempt-01/comparison-summary.json")
    parser.add_argument("--output", type=Path, default=HERE / "independent-review.json")
    parser.add_argument("--node", default="node")
    args = parser.parse_args()
    if args.output.exists():
        raise FileExistsError("Review evidence already exists; choose a new attempt output.")
    audit = Audit()
    report = {"experiment_id": "EXP-20261112-03", "status": "RUNNING", "started_at": datetime.now(UTC).isoformat(),
              "command": [sys.executable, *sys.argv], "tolerance_absolute": old.TOLERANCE,
              "scope": "Independent saved RLE boolean counts/GT/metadata/served sources, original width CLI recomputation, phase macro and pooled deltas; no new model forward.",
              "planned_metric_rows": 18, "planned_width_results": 18, "model_forwards_in_review": 0}
    try:
        report.update(verify(args, audit), status="PASS", exit_code=0, metric_row_count=18, width_result_count=18)
    except Exception as exc:
        report.update(status="FAIL", exit_code=1, reason=str(exc), traceback=traceback.format_exc())
    report.update(total_checks=audit.count, finished_at=datetime.now(UTC).isoformat())
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print(json.dumps({key: report.get(key) for key in ("status", "exit_code", "total_checks", "metric_row_count", "reason")}), flush=True)
    return report["exit_code"]


if __name__ == "__main__":
    raise SystemExit(main())
