"""Independently audit completed preprocessing trials; never run model inference.

Read the final runner/evaluator artifacts only after both processes have ended.
RLE decoding, Boolean pixel counts, region coordinates, and aggregates below do
not import the runner, evaluator, or product comparison implementation.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import json
import math
import os
import re
import sys
import traceback
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps

HERE = Path(__file__).resolve().parent
COUNTS = ("true_positive", "false_positive", "false_negative", "true_negative")
SCORES = ("iou", "precision", "recall")
SCOPES = ("own", "bottom810", "bottom540")
CONDITIONS = ("all", "shadow-on", "shadow-off")


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def sha256(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def array_sha256(array):
    return hashlib.sha256(np.ascontiguousarray(array).tobytes()).hexdigest()


def artifact(path):
    path = Path(path).resolve()
    return {"path": str(path), "sha256": sha256(path)}


class Audit:
    def __init__(self):
        self.counts = Counter()

    def check(self, condition, message, category="general"):
        self.counts[category] += 1
        if not condition:
            raise AssertionError(message)

    def equal(self, actual, expected, message, category="general"):
        if isinstance(expected, float):
            valid = (type(actual) in (int, float) and math.isfinite(actual)
                     and math.isclose(actual, expected, rel_tol=1e-12, abs_tol=1e-12))
        else:
            valid = actual == expected
        self.check(valid, f"{message}: observed={actual!r}, expected={expected!r}", category)


def decode_rle(payload, audit, label):
    mask = payload["mask"]
    audit.check(type(mask["width"]) is int and type(mask["height"]) is int
                and mask["width"] == 1024 and mask["height"] in (576, 432, 288),
                label + " output size", "rle")
    runs = mask["runs"]
    audit.check(isinstance(runs, list) and 0 < len(runs) <= mask["width"] * mask["height"],
                label + " bounded runs", "rle")
    audit.check(all(isinstance(run, list) and len(run) == 2
                    and type(run[0]) is int and 0 <= run[0] < 19
                    and type(run[1]) is int and run[1] > 0 for run in runs),
                label + " RLE values", "rle")
    pairs = np.asarray(runs, dtype=np.int64)
    audit.equal(int(pairs[:, 1].sum()), mask["width"] * mask["height"],
                label + " run length", "rle")
    return np.repeat(pairs[:, 0], pairs[:, 1]).astype(np.uint8).reshape(mask["height"], mask["width"])


def counts_to_scores(counts):
    tp, fp, fn, _ = (counts[key] for key in COUNTS)
    return {"iou": tp / (tp + fp + fn) if tp + fp + fn else None,
            "precision": tp / (tp + fp) if tp + fp else None,
            "recall": tp / (tp + fn) if tp + fn else None}


def pixel_metrics(labels, actual_road):
    predicted_road = labels == 0
    tp = int(np.count_nonzero(predicted_road & actual_road))
    fp = int(np.count_nonzero(predicted_road & ~actual_road))
    fn = int(np.count_nonzero(~predicted_road & actual_road))
    tn = int(np.count_nonzero(~predicted_road & ~actual_road))
    counts = dict(zip(COUNTS, (tp, fp, fn, tn), strict=True))
    scores = counts_to_scores(counts)
    return {"status": "EVALUATED", "mask_width": labels.shape[1], "mask_height": labels.shape[0],
            **counts, **scores, "predicted_road_fraction": (tp + fp) / labels.size,
            "ground_truth_road_fraction": (tp + fn) / labels.size,
            "undefined_metrics": [key for key in SCORES if scores[key] is None]}


def assert_metrics(audit, actual, expected, label, *, category="metrics"):
    for key, value in expected.items():
        audit.equal(actual.get(key), value, label + "/" + key, category)


def independent_aggregate(rows):
    metrics = [row["metric"] for row in rows]
    macro = {key: (sum(value[key] for value in metrics if value[key] is not None)
                   / sum(value[key] is not None for value in metrics)
                   if any(value[key] is not None for value in metrics) else None)
             for key in SCORES}
    pooled = {key: sum(value[key] for value in metrics) for key in COUNTS}
    return {"macro": macro, "pooled": {**pooled, **counts_to_scores(pooled)},
            "defined_metric_counts": {key: sum(value[key] is not None for value in metrics) for key in SCORES}}


def review_inputs(catalog, audit):
    cases = catalog["cases"]
    audit.equal(len(cases), 30, "input cases", "inputs")
    audit.equal(len({case["id"] for case in cases}), 30, "unique input cases", "inputs")
    expected = {(shadow, camera, height)
                for shadow in ("shadow-on", "shadow-off")
                for camera in ("GCTV3-1", "GCTV2-1", "GCTV100-2", "GCTV59-2", "GCTV93-2")
                for height in (1080, 810, 540)}
    audit.equal({(c["condition"], c["camera"], c["crop_height"]) for c in cases}, expected,
                "preregistered factor matrix", "inputs")
    grids, references, metadata = {}, {}, {}
    for case in cases:
        label = case["id"]
        height = case["crop_height"]
        for role, path in case["input"].items():
            audit.equal(sha256(path), case["sha256"][role], label + " input " + role, "inputs")
            audit.equal(sha256(case["source"][role]), case["sha256"][role],
                        label + " original " + role, "inputs")
        with Image.open(case["input"]["image"]) as image, Image.open(case["original_input"]["image"]) as original:
            audit.equal(image.size, (1920, height), label + " image dimensions", "inputs")
            audit.check(np.array_equal(np.asarray(image.convert("RGB")),
                                       np.asarray(original.convert("RGB"))[1080 - height:]),
                        label + " exact RGB crop", "inputs")
        with Image.open(case["input"]["ground_truth"]) as truth, Image.open(case["original_input"]["ground_truth"]) as full:
            audit.equal(truth.size, (1920, height), label + " GT dimensions", "inputs")
            audit.equal(truth.mode, "L", label + " GT mode", "inputs")
            audit.check(set(np.unique(np.asarray(truth))).issubset({0, 255}), label + " GT values", "inputs")
            audit.check(np.array_equal(np.asarray(truth), np.asarray(full)[1080 - height:]),
                        label + " exact GT crop", "inputs")
            own = np.asarray(truth.resize((1024, height * 8 // 15), Image.Resampling.NEAREST)) == 255
            full_grid = np.asarray(full.resize((1024, 576), Image.Resampling.NEAREST)) == 255
            audit.check(np.array_equal(own, full_grid[(1080 - height) * 8 // 15:]),
                        label + " canonical GT coordinates", "inputs")
        grids[label] = {"own": own, "full": full_grid}
        baseline = read_json(case["input"]["baseline_prediction"])
        audit.equal(baseline["model"], catalog["expected_model"], label + " baseline model", "inputs")
        audit.equal(baseline["source"], {"sha256": case["sha256"]["image"], "width": 1920, "height": height},
                    label + " baseline source", "inputs")
        references[label] = {"labels": decode_rle(baseline, audit, label + " baseline"), "label_names": baseline["labels"]}
        assert_metrics(audit, case["baseline_metrics"], pixel_metrics(references[label]["labels"], own),
                       label + " baseline metrics", category="inputs")
        sidecar = read_json(case["input"]["sidecar"])["metadata"]
        audit.equal(sidecar["scene"]["roadside_walls"], None, label + " no walls", "inputs")
        audit.equal(sidecar["scene"]["appearance_revision"], "weathered-road-v3-gis-surface",
                    label + " pre-manhole appearance provenance", "inputs")
        audit.equal(sidecar["lighting"]["time_of_day"]["shadow"]["enabled"], case["condition"] == "shadow-on",
                    label + " shadow condition", "inputs")
        metadata[(case["condition"], case["camera"])] = sidecar
    for camera in {case["camera"] for case in cases}:
        audit.equal(metadata[("shadow-on", camera)]["camera"], metadata[("shadow-off", camera)]["camera"],
                    camera + " shadow pair camera unchanged", "inputs")
        on = next(c["id"] for c in cases if c["condition"] == "shadow-on" and c["camera"] == camera)
        off = next(c["id"] for c in cases if c["condition"] == "shadow-off" and c["camera"] == camera)
        audit.check(np.array_equal(grids[on]["full"], grids[off]["full"]), camera + " shadow pair GT unchanged", "inputs")
    return grids, references


def review_runs(catalog, report, summary, grids, references, audit):
    cases = {case["id"]: case for case in catalog["cases"]}
    variants = {variant["id"]: variant for variant in catalog["variants"]}
    rows = report["results"]
    audit.equal(report["status"], "EVALUATED", "runner complete", "denominators")
    audit.equal(report["exit_code"], 0, "runner exit code", "denominators")
    audit.equal(len(rows), 180, "runner rows", "denominators")
    audit.equal([row["run_index"] for row in rows], list(range(1, 181)), "consecutive slots", "denominators")
    audit.equal({(r["case_id"], r["variant_id"]) for r in rows},
                {(case, variant) for case in cases for variant in variants}, "complete 180 matrix", "denominators")
    audit.equal(Counter(row["status"] for row in rows), {"EVALUATED": 180}, "all final row statuses", "denominators")
    for key, value in {"planned_runs": 180, "attempted_runs": 180, "successful_runs": 180,
                       "failed_runs": 0, "not_run_runs": 0, "model_loads": 1, "warmup_forward_calls": 0}.items():
        audit.equal(report[key], value, key, "denominators")
    audit.equal(report["baseline_gate"], {"status": "PASSED", "required_different_label_pixels": 0,
                                          "checked": 30, "planned": 30}, "full baseline gate", "denominators")
    audit.check(all(row["variant_id"] == "square-512" for row in rows[:30])
                and all(row["variant_id"] != "square-512" for row in rows[30:]),
                "all baselines precede all variants", "denominators")
    evaluation_rows = {row["run_index"]: row for row in summary["results"]}
    audit.equal(len(evaluation_rows), 180, "evaluation rows", "denominators")
    derived, samples = [], {}
    metric_count = 0
    for row in rows:
        case, variant = cases[row["case_id"]], variants[row["variant_id"]]
        height, width_in = case["crop_height"], variant["width"]
        height_in = width_in if variant["mode"] == "square" else width_in * height // 1920
        label = f"run-{row['run_index']:03d}/{case['id']}/{variant['id']}"
        audit.equal(row["inference_started"], True, label + " actual forward flag", "denominators")
        audit.equal(row["requested_input_size"], {"width": width_in, "height": height_in}, label + " requested size", "evidence")
        audit.equal(row["actual_input_shape"], [1, 3, height_in, width_in], label + " actual shape", "evidence")
        payload = read_json(row["prediction_path"])
        audit.equal(sha256(row["prediction_path"]), row["prediction_sha256"], label + " payload SHA", "evidence")
        audit.equal(payload["schema"], "firelane-exp11-segmentation-v1", label + " schema", "evidence")
        audit.equal(payload["source"], {"sha256": case["sha256"]["image"], "width": 1920, "height": height},
                    label + " payload source", "evidence")
        audit.equal(payload["model"], {**catalog["model_identity"], "input_width": width_in, "input_height": height_in},
                    label + " payload model", "evidence")
        audit.equal(payload["labels"], references[case["id"]]["label_names"], label + " labels", "evidence")
        audit.equal(payload["width_m"], None, label + " no width claim", "evidence")
        audit.equal(payload["passability"], None, label + " no passability claim", "evidence")
        labels = decode_rle(payload, audit, label)
        audit.equal(labels.shape, (height * 8 // 15, 1024), label + " native output shape", "evidence")
        road = (labels == 0).astype(np.uint8)
        for role, hash_key in (("labels", "labels_png_sha256"), ("road", "road_png_sha256"), ("processed_rgb", "processed_rgb_sha256")):
            audit.equal(sha256(row[role + "_path"]), row[hash_key], label + " " + role + " PNG SHA", "evidence")
        with Image.open(row["labels_path"]) as image:
            audit.check(np.array_equal(np.asarray(image), labels), label + " labels PNG equals raw RLE", "evidence")
        with Image.open(row["road_path"]) as image:
            audit.check(np.array_equal(np.asarray(image), road * 255), label + " road PNG equals raw RLE", "evidence")
        with Image.open(row["processed_rgb_path"]) as image:
            rgb = np.asarray(image)
            audit.equal(image.mode, "RGB", label + " processor RGB mode", "evidence")
            audit.equal(rgb.shape, (height_in, width_in, 3), label + " processor RGB shape", "evidence")
        audit.equal(array_sha256(labels), row["labels_sha256"], label + " label byte SHA", "evidence")
        audit.equal(array_sha256(road), row["road_sha256"], label + " road byte SHA", "evidence")
        prep = read_json(row["preprocessing_path"])
        audit.equal(prep, row["preprocessing"], label + " preprocessing record", "evidence")
        audit.equal(prep["size"], {"width": width_in, "height": height_in}, label + " processor size", "evidence")
        audit.equal(prep["actual_input_shape"], [1, 3, height_in, width_in], label + " tensor shape", "evidence")
        audit.equal(prep["input_pixels"], width_in * height_in, label + " input pixels", "evidence")
        audit.equal(prep["rgb_raw_sha256"], array_sha256(rgb), label + " actual RGB byte SHA", "evidence")
        audit.equal(prep["normalized_tensor_sha256"], row["normalized_tensor_sha256"], label + " normalized SHA record", "evidence")
        audit.check(re.fullmatch(r"[0-9a-f]{64}", prep["normalized_tensor_sha256"]) is not None,
                    label + " normalized SHA format", "evidence")
        baseline = references[case["id"]]["labels"]
        changed_labels = int(np.count_nonzero(labels != baseline))
        changed_road = int(np.count_nonzero((labels == 0) != (baseline == 0)))
        audit.equal(row["different_label_pixels_vs_baseline"], changed_labels, label + " 19-class differences", "baseline")
        audit.equal(row["different_road_pixels_vs_baseline"], changed_road, label + " road differences", "baseline")
        if variant["id"] == "square-512":
            audit.equal(changed_labels, 0, label + " baseline exact labels", "baseline")
            audit.equal(changed_road, 0, label + " baseline exact road", "baseline")
        evaluation = evaluation_rows[row["run_index"]]
        for key in ("run_index", "case_id", "variant_id", "condition", "camera", "crop_height", "status"):
            audit.equal(evaluation[key], row[key], label + " evaluator identity " + key, "evaluation")
        region_metrics = {}
        for scope, region_height in (("own", height), ("bottom810", 810), ("bottom540", 540)):
            if region_height > height:
                audit.check(evaluation["metrics"].get(scope) is None, label + " unavailable region", "evaluation")
                continue
            top = (height - region_height) * 8 // 15
            full_top = (1080 - region_height) * 8 // 15
            truth = grids[case["id"]]["full"][full_top:]
            pixels = labels[top:]
            audit.equal(pixels.shape, truth.shape, label + " " + scope + " coordinate dimensions", "evaluation")
            region_metrics[scope] = pixel_metrics(pixels, truth)
            assert_metrics(audit, evaluation["metrics"][scope], region_metrics[scope], label + " " + scope)
            metric_count += 1
        assert_metrics(audit, row["metrics"], region_metrics["own"], label + " runner own")
        audit.equal(read_json(Path(row["prediction_path"]).parent / "result.json"), row, label + " saved run row", "evidence")
        derived.append({**{key: row[key] for key in ("run_index", "case_id", "variant_id", "condition", "camera", "crop_height")},
                        "metrics": region_metrics, "input_pixels": width_in * height_in,
                        "inference_seconds": row["inference_seconds"], "preprocessing_seconds": prep["preprocessing_seconds"],
                        "wall_seconds": row["wall_seconds"]})
        samples.setdefault((height, variant["id"]), row)
    audit.equal(metric_count, 480, "180 own + 120 bottom810 + 180 bottom540", "denominators")
    return derived, samples


def review_processor_samples(catalog, samples, audit):
    """Recompute only preprocessing for 18 stratified samples; no model is loaded."""
    for name in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_HUB_DISABLE_TELEMETRY"):
        os.environ[name] = "1"
    from transformers import SegformerImageProcessor
    cases = {case["id"]: case for case in catalog["cases"]}
    checked = []
    for (crop, variant), row in sorted(samples.items()):
        case = cases[row["case_id"]]
        prep = row["preprocessing"]
        width, height = prep["size"]["width"], prep["size"]["height"]
        processor = SegformerImageProcessor.from_pretrained(
            catalog["model_dir"], local_files_only=True, do_resize=True,
            size={"width": width, "height": height}, do_reduce_labels=False)
        with Image.open(case["input"]["image"]) as source:
            photo = ImageOps.exif_transpose(source).convert("RGB")
        try:
            tensor = processor(images=photo, return_tensors="pt")["pixel_values"].detach().cpu().numpy()
            rgb = processor.resize(np.asarray(photo), size={"width": width, "height": height},
                                   resample=processor.resample, input_data_format="channels_last",
                                   data_format="channels_last")
        finally:
            photo.close()
        label = f"processor sample {crop}/{variant}"
        audit.equal(list(tensor.shape), prep["actual_input_shape"], label + " shape", "processor_samples")
        audit.equal(str(tensor.dtype), prep["tensor_dtype"], label + " dtype", "processor_samples")
        audit.equal(array_sha256(tensor), prep["normalized_tensor_sha256"], label + " normalized byte SHA", "processor_samples")
        audit.equal(array_sha256(rgb), prep["rgb_raw_sha256"], label + " resized RGB byte SHA", "processor_samples")
        for key in ("do_resize", "do_rescale", "rescale_factor", "do_normalize", "image_mean", "image_std", "do_reduce_labels"):
            audit.equal(getattr(processor, key), prep[key], label + " " + key, "processor_samples")
        audit.equal(int(processor.resample), prep["resample"], label + " resample", "processor_samples")
        checked.append({"run_index": row["run_index"], "case_id": row["case_id"], "variant_id": variant,
                        "crop_height": crop, "input_shape": list(tensor.shape), "status": "PASS"})
    audit.equal(len(checked), 18, "all crop/setting combinations sampled", "processor_samples")
    return checked


def review_aggregates_and_selection(summary, derived, audit):
    variants = sorted({row["variant_id"] for row in derived})
    aggregate_values = {}
    aggregate_count = 0
    for scope in SCOPES:
        heights = (1080, 810) if scope == "bottom810" else (1080, 810, 540)
        audit.equal(set(summary["aggregates"][scope]), {str(height) for height in heights},
                    scope + " aggregate crop groups", "aggregates")
        for height in heights:
            groups = summary["aggregates"][scope][str(height)]
            audit.equal(set(groups), set(variants), scope + " aggregate variants", "aggregates")
            for variant in variants:
                for condition in CONDITIONS:
                    selected = sorted([row for row in derived if row["crop_height"] == height
                                       and row["variant_id"] == variant
                                       and (condition == "all" or row["condition"] == condition)],
                                      key=lambda row: row["case_id"])
                    label = f"aggregate/{scope}/{height}/{variant}/{condition}"
                    expected = independent_aggregate([{"metric": row["metrics"][scope]} for row in selected])
                    actual = groups[variant][condition]
                    planned = 10 if condition == "all" else 5
                    audit.equal(actual["planned_count"], planned, label + " planned denominator", "aggregates")
                    audit.equal(actual["successful_count"], len(selected), label + " observed denominator", "aggregates")
                    audit.equal(actual["complete"], len(selected) == planned, label + " completeness", "aggregates")
                    audit.equal(actual["defined_metric_counts"], expected["defined_metric_counts"],
                                label + " defined score denominators", "aggregates")
                    for key in SCORES:
                        audit.equal(actual["macro"][key], expected["macro"][key], label + " macro " + key, "aggregates")
                    for key in (*COUNTS, *SCORES):
                        audit.equal(actual["pooled"][key], expected["pooled"][key], label + " pooled " + key, "aggregates")
                    for timing in ("inference_seconds", "preprocessing_seconds", "wall_seconds"):
                        values = [row[timing] for row in selected]
                        audit.check(all(type(value) in (int, float) and math.isfinite(value) and value >= 0 for value in values),
                                    label + " finite timing " + timing, "timing")
                        mean = sum(values) / len(values)
                        expected_stat = {"n": len(values), "min": min(values), "mean": mean,
                                         "max": max(values), "std": math.sqrt(sum((value - mean) ** 2 for value in values) / len(values))}
                        for key, value in expected_stat.items():
                            audit.equal(actual["timing"][timing][key], value, label + " " + timing + "/" + key, "timing")
                    aggregate_values[(scope, height, variant, condition)] = {
                        **expected, "complete": len(selected) == planned, "planned_count": planned}
                    aggregate_count += 1

    def macro(height, variant, condition="all"):
        return aggregate_values[("own", height, variant, condition)]["macro"]

    def delta(before, after):
        return {key: 100 * (after[key] - before[key]) if before[key] is not None and after[key] is not None else None
                for key in SCORES}

    def check_delta(actual, expected, label):
        for key in SCORES:
            audit.equal(actual[key], expected[key], label + "/" + key, "selection")

    by_key = {(row["case_id"], row["variant_id"]): row for row in derived}
    candidates = {(item["crop_height"], item["variant_id"]): item for item in summary["candidates"]}
    audit.equal(len(candidates), 15, "candidate count", "selection")
    audit.equal(set(candidates), {(height, variant) for height in (1080, 810, 540)
                                 for variant in variants if variant != "square-512"}, "candidate matrix", "selection")
    gates, regression_rows = {}, []
    for (height, variant), candidate in candidates.items():
        baseline = aggregate_values[("own", height, "square-512", "all")]
        current = aggregate_values[("own", height, variant, "all")]
        complete = baseline["complete"] and current["complete"] and all(
            baseline["defined_metric_counts"][key] == baseline["planned_count"]
            and current["defined_metric_counts"][key] == current["planned_count"] for key in SCORES)
        gate = {"all_cases_successful_and_metrics_defined": complete,
                "iou_increased": complete and current["macro"]["iou"] > baseline["macro"]["iou"],
                "precision_not_lower": complete and current["macro"]["precision"] >= baseline["macro"]["precision"],
                "recall_not_lower": complete and current["macro"]["recall"] >= baseline["macro"]["recall"]}
        gate["passes"] = all(gate.values())
        gates[(height, variant)] = gate["passes"]
        label = f"candidate/{height}/{variant}"
        audit.equal(candidate["gate"], gate, label + " preregistered gate", "selection")
        check_delta(candidate["macro_delta_percentage_points"], delta(baseline["macro"], current["macro"]), label + " macro delta")
        for shadow in ("shadow-on", "shadow-off"):
            check_delta(candidate["by_shadow"][shadow], delta(macro(height, "square-512", shadow), macro(height, variant, shadow)),
                        label + " shadow delta " + shadow)
        details = {item["case_id"]: item for item in candidate["per_case_deltas"]}
        selected = [row for row in derived if row["crop_height"] == height and row["variant_id"] == variant]
        audit.equal(set(details), {row["case_id"] for row in selected}, label + " per-case denominators", "selection")
        regressed = Counter({key: 0 for key in SCORES})
        for row in selected:
            detail = details[row["case_id"]]
            expected = delta(by_key[(row["case_id"], "square-512")]["metrics"]["own"], row["metrics"]["own"])
            check_delta(detail["delta_percentage_points"], expected, label + " case " + row["case_id"])
            any_regression = any(value is not None and value < 0 for value in expected.values())
            audit.equal(detail["any_regression"], any_regression, label + " any regression", "selection")
            audit.equal(detail["condition"], row["condition"], label + " condition", "selection")
            audit.equal(detail["camera"], row["camera"], label + " camera", "selection")
            for key, value in expected.items():
                regressed[key] += value is not None and value < 0
            if expected["iou"] is not None and expected["iou"] < 0:
                regression_rows.append({"crop_height": height, "variant_id": variant,
                                        "case_id": row["case_id"], "camera": row["camera"], "condition": row["condition"],
                                        "delta_percentage_points": expected, "any_regression": any_regression})
        audit.equal(candidate["regression_counts"], dict(regressed), label + " regression counts", "selection")

    best_values = {}
    for height in (1080, 810, 540):
        eligible = [variant for variant in variants
                    if aggregate_values[("own", height, variant, "all")]["complete"]
                    and aggregate_values[("own", height, variant, "all")]["defined_metric_counts"]["iou"] == 10]
        pixels = {variant: next(row["input_pixels"] for row in derived
                                if row["crop_height"] == height and row["variant_id"] == variant) for variant in variants}
        winner = sorted(eligible, key=lambda variant: (-macro(height, variant)["iou"], pixels[variant], variant))[0]
        actual = summary["selection"]["best_by_crop"][str(height)]
        audit.equal(actual["variant_id"], winner, f"best/{height} ranking including baseline", "selection")
        audit.equal(actual["input_pixels"], pixels[winner], f"best/{height} pixels", "selection")
        audit.equal(actual["is_baseline"], winner == "square-512", f"best/{height} baseline identity", "selection")
        audit.equal(actual["candidate_gate_passes"], gates.get((height, winner), False), f"best/{height} candidate gate", "selection")
        for key in SCORES:
            audit.equal(actual["macro"][key], macro(height, winner)[key], f"best/{height}/{key}", "selection")
        best_values[str(height)] = winner
    expected_worst = min(regression_rows, key=lambda row: (row["delta_percentage_points"]["iou"], row["case_id"], row["variant_id"])) if regression_rows else None
    actual_worst = summary["selection"]["worst_own_iou_regression"]
    if expected_worst is None:
        audit.equal(actual_worst, None, "no worst regression", "selection")
    else:
        for key in ("crop_height", "variant_id", "case_id", "camera", "condition", "any_regression"):
            audit.equal(actual_worst[key], expected_worst[key], "worst regression " + key, "selection")
        check_delta(actual_worst["delta_percentage_points"], expected_worst["delta_percentage_points"], "worst regression delta")

    equal_area = summary["equal_area_full"]
    audit.equal(equal_area["crop_height"], 1080, "equal-area input region", "equal_area")
    audit.equal(equal_area["before_variant"], "square-768", "equal-area before", "equal_area")
    audit.equal(equal_area["after_variant"], "native-1024", "equal-area after", "equal_area")
    audit.equal(equal_area["input_pixels"], 589824, "equal-area pixels", "equal_area")
    for condition in CONDITIONS:
        group = equal_area["groups"][condition]
        for side, variant in (("before", "square-768"), ("after", "native-1024")):
            audit.equal(group[side], summary["aggregates"]["own"]["1080"][variant][condition],
                        "equal-area linked aggregate " + condition + "/" + side, "equal_area")
        check_delta(group["delta_percentage_points"], delta(macro(1080, "square-768", condition), macro(1080, "native-1024", condition)),
                    "equal-area macro " + condition)
    details = {item["case_id"]: item for item in equal_area["per_case_deltas"]}
    expected_ids = {row["case_id"] for row in derived if row["crop_height"] == 1080}
    audit.equal(set(details), expected_ids, "equal-area per-case denominator", "equal_area")
    for case_id, detail in details.items():
        before, after = by_key[(case_id, "square-768")], by_key[(case_id, "native-1024")]
        audit.equal(before["input_pixels"], after["input_pixels"], "equal-area actual tensor pixels", "equal_area")
        check_delta(detail["delta_percentage_points"], delta(before["metrics"]["own"], after["metrics"]["own"]),
                    "equal-area case " + case_id)
    return {"aggregate_group_count": aggregate_count, "candidate_count": len(candidates),
            "candidate_gate_pass_count": sum(gates.values()), "best_by_crop": best_values,
            "equal_area_case_count": len(details), "worst_regression_checked": True}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catalog", type=Path, default=HERE / "catalog.json")
    parser.add_argument("--results", type=Path, default=HERE / "attempt-01/results.json")
    parser.add_argument("--summary", type=Path, default=HERE / "evaluation-attempt-01/comparison-summary.json")
    parser.add_argument("--output", type=Path, default=HERE / "independent-review.json")
    parser.add_argument("--prior-summary", type=Path,
                        help="Optional preserved summary before a figures-only presentation correction")
    args = parser.parse_args(argv)
    if args.output.exists():
        raise FileExistsError("Preserve the prior audit; choose a new --output rather than overwrite it")
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    audit = Audit()
    review = {"status": "FAILED", "exit_code": 1, "created_at": datetime.now(UTC).isoformat(),
              "scope": "Independent saved-RLE/GT/count/aggregate/evidence audit; no trained-model forward or product modifications.",
              "reviewer": "wall_experiment_design; independent of runner and evaluator authors"}
    try:
        catalog, report, summary = (read_json(path) for path in (args.catalog, args.results, args.summary))
        review["experiment_id"] = catalog["experiment_id"]
        paths = {"runner_results": args.results, "comparison_summary": args.summary, "catalog": args.catalog,
                 "runner_script": HERE / "runner.py", "evaluate_script": HERE / "evaluate.py",
                 "independent_review_script": Path(__file__)}
        review["reviewed_artifacts"] = {key: artifact(path) for key, path in paths.items()}
        audit.equal(summary["status"], "EVALUATED", "evaluator finished before audit", "integrity")
        audit.equal(report["experiment_id"], catalog["experiment_id"], "runner experiment ID", "integrity")
        audit.equal(summary["experiment_id"], catalog["experiment_id"], "evaluator experiment ID", "integrity")
        audit.equal(summary["catalog"]["sha256"], sha256(args.catalog), "evaluator catalog binding", "integrity")
        audit.equal(summary["runner_report"]["sha256"], sha256(args.results), "evaluator runner binding", "integrity")
        audit.equal(summary["script_sha256"], sha256(HERE / "evaluate.py"), "evaluator code binding", "integrity")
        audit.equal(summary["catalog_cases"], catalog["cases"], "evaluator input cases", "integrity")
        if args.prior_summary is not None:
            previous = read_json(args.prior_summary)
            audit.equal({key: value for key, value in previous.items() if key != "figures"},
                        {key: value for key, value in summary.items() if key != "figures"},
                        "presentation correction changes figures only", "integrity")
            review["preserved_prior_summary"] = artifact(args.prior_summary)
            review["nonfigure_summary_fields_unchanged"] = True
        for figure in summary["figures"]:
            audit.equal(sha256(figure["path"]), figure["sha256"], "final figure file " + figure["path"], "evidence")
        audit.equal(summary["metric_record_counts"], {"own": 180, "bottom810": 120, "bottom540": 180},
                    "evaluator region denominators", "denominators")
        for key, value in {"planned_runs": 180, "attempted_runs": 180, "successful_runs": 180,
                           "failed_runs": 0, "not_run_runs": 0, "baseline_gate_verified": True}.items():
            audit.equal(summary[key], value, "evaluator " + key, "denominators")
        prior_review = read_json(HERE / "preexecution-review.json")
        for name in ("runner.py", "catalog.json", "test_runner.py"):
            audit.equal(sha256(HERE / name), prior_review["reviewed_artifacts_sha256"][name],
                        "pre-reviewed frozen " + name, "integrity")
        audit.equal(report["fingerprints_before"], report["fingerprints_after"], "runner before/after fingerprints", "integrity")
        audit.equal(report["integrity_unchanged"], True, "runner integrity flag", "integrity")
        audit.equal(report["runtime_before"], report["runtime_after"], "runner runtime before/after", "integrity")
        audit.equal(report["runtime_unchanged"], True, "runner runtime flag", "integrity")
        for path, expected in report["fingerprints_after"].items():
            audit.equal(sha256(path), expected, "current frozen file " + path, "integrity")
        product = read_json(HERE / "product-before.json")
        for relative, expected in product["source_sha256"].items():
            audit.equal(sha256(HERE.parents[3] / relative), expected, "current product " + relative, "integrity")
        for package, expected in report["runtime_after"]["packages"].items():
            audit.equal(importlib.metadata.version(package), expected, "current package " + package, "integrity")
        audit.equal(Path(sys.executable).resolve(), Path(catalog["python"]).resolve(), "audit Python runtime", "integrity")
        grids, references = review_inputs(catalog, audit)
        derived, samples = review_runs(catalog, report, summary, grids, references, audit)
        aggregate_info = review_aggregates_and_selection(summary, derived, audit)
        sample_info = review_processor_samples(catalog, samples, audit)
        import torch
        observed_settings = {"torch_num_threads": torch.get_num_threads(),
                             "torch_num_interop_threads": torch.get_num_interop_threads(),
                             "deterministic_algorithms_enabled": torch.are_deterministic_algorithms_enabled(),
                             "default_dtype": str(torch.get_default_dtype())}
        audit.equal(observed_settings, report["runtime_after"]["numeric_settings_observed_not_modified"],
                    "current observed numeric settings match recorded inference runtime", "integrity")
        audit.equal(sys.version, report["runtime_after"]["python"], "current Python version", "integrity")
        events = (args.results.parent / "events.log").read_text(encoding="utf-8").splitlines()
        forwards = [int(re.search(r"run_index=(\d+)", line).group(1))
                    for line in events if line.startswith("event=forward_started ")]
        audit.equal(forwards, list(range(1, 181)), "exactly 180 actual forward events without replay", "denominators")
        audit.equal(sum(line.startswith("event=model_loaded ") for line in events), 1, "one model loaded event", "denominators")
        for name, item in review["reviewed_artifacts"].items():
            audit.equal(sha256(item["path"]), item["sha256"], "artifact unchanged during independent audit " + name, "integrity")
        review.update(status="PASS", exit_code=0, prediction_payload_count=180, metric_row_count=480,
                      actual_forward_count=180, baseline_gate_count=30, baseline_different_label_pixels=0,
                      baseline_different_road_pixels=0, failed_runs=0, not_run_runs=0,
                      aggregate_review=aggregate_info, preprocessing_samples=sample_info,
                      current_numeric_settings=observed_settings,
                      observed_file_fingerprint_count=len(report["fingerprints_after"]),
                      product_files_unchanged=len(product["source_sha256"]),
                      limitations=["The 180 records reuse five synthetic camera views; they are not independent real photos.",
                                   "Pixel count and aspect distortion both change in equal-width square/native comparisons.",
                                   "All CPU stage timings are descriptive single-run measurements; no speed KPI is certified.",
                                   "PASS verifies artifact consistency and arithmetic, not a quality acceptance threshold."])
    except Exception as error:
        review.update(error_type=type(error).__name__, error=str(error), traceback=traceback.format_exc())
    review.update(total_checks=sum(audit.counts.values()), check_counts=dict(audit.counts),
                  finished_at=datetime.now(UTC).isoformat())
    with args.output.open("x", encoding="utf-8", newline="\n") as stream:
        json.dump(review, stream, ensure_ascii=False, indent=2, allow_nan=False)
        stream.write("\n")
    print(json.dumps({"status": review["status"], "exit_code": review["exit_code"],
                      "total_checks": review["total_checks"], "output": str(args.output.resolve()),
                      "error": review.get("error")}, ensure_ascii=False), flush=True)
    return review["exit_code"]


if __name__ == "__main__":
    raise SystemExit(main())
