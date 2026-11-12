"""EXP11 independent RLE/preprocessing/GT verification and diagnostic reporting.

No model forward calls. Primary comparisons keep the photographed crop fixed;
common bottom-810/540 and full-frame equal-pixel-area comparisons are separate.
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import math
from pathlib import Path

import numpy as np
from PIL import Image

METRICS = ("iou", "precision", "recall")
COUNTS = ("true_positive", "false_positive", "false_negative", "true_negative")
SCOPES = ("own", "bottom810", "bottom540")
CONDITIONS = ("shadow-on", "shadow-off")
CAMERAS = ("GCTV3-1", "GCTV2-1", "GCTV100-2", "GCTV59-2", "GCTV93-2")
BASELINE = "square-512"


def require(value, message):
    if not value:
        raise ValueError(message)


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def write_json(path, value):
    Path(path).write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n",
                          encoding="utf-8", newline="\n")


def load_module(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def array_hash(array):
    return hashlib.sha256(np.ascontiguousarray(array).tobytes(order="C")).hexdigest()


def decode_experiment(payload, source, expected_model, size, output_size, label_names):
    """Decode the experimental envelope without pretending preprocessing was 512."""
    require(set(payload) == {"schema", "source", "model", "mask", "labels", "inference_seconds", "width_m", "passability"},
            "Experimental prediction keys differ")
    actual_model = {**expected_model, "input_width": size[0], "input_height": size[1]}
    require(payload["schema"] == "firelane-exp11-segmentation-v1" and payload["source"] == source
            and payload["model"] == actual_model and payload["labels"] == list(label_names)
            and payload["width_m"] is None and payload["passability"] is None,
            "Experimental source/model/actual input dimensions differ")
    seconds = payload["inference_seconds"]
    require(type(seconds) in (int, float) and math.isfinite(seconds) and seconds >= 0,
            "Invalid experimental inference duration")
    mask = payload["mask"]
    require(isinstance(mask, dict) and (mask.get("width"), mask.get("height")) == tuple(output_size),
            "Experimental native output grid differs")
    runs = mask.get("runs")
    total = output_size[0] * output_size[1]
    require(isinstance(runs, list) and 0 < len(runs) <= total, "Invalid experimental RLE")
    require(all(isinstance(run, list) and len(run) == 2 and type(run[0]) is int and type(run[1]) is int
                and 0 <= run[0] < len(label_names) and run[1] > 0 for run in runs), "Invalid RLE values")
    require(sum(run[1] for run in runs) == total, "Incomplete or overflowing experimental RLE")
    return np.repeat(np.array([run[0] for run in runs], dtype=np.uint8),
                     np.array([run[1] for run in runs], dtype=np.int64)).reshape(output_size[1], output_size[0])


def region_slice(labels, source_height, evaluation_height):
    require(source_height in (1080, 810, 540) and evaluation_height in (1080, 810, 540)
            and evaluation_height <= source_height, "Requested evaluation region is outside source crop")
    numerator = (source_height - evaluation_height) * labels.shape[0]
    require(numerator % source_height == 0, "Evaluation offset is not aligned to the native output grid")
    return labels[numerator // source_height:, :]


def metric_counts(labels, truth, reference):
    require(labels.shape == truth.shape, "Evaluation prediction/GT dimensions differ")
    predicted = labels == 0
    counts = {"true_positive": int(np.count_nonzero(predicted & truth)),
              "false_positive": int(np.count_nonzero(predicted & ~truth)),
              "false_negative": int(np.count_nonzero(~predicted & truth)),
              "true_negative": int(np.count_nonzero(~predicted & ~truth))}
    values = reference.counts_metrics(counts)
    return {"status": "EVALUATED", "mask_width": labels.shape[1], "mask_height": labels.shape[0],
            **{key: values[key] for key in (*COUNTS, *METRICS)},
            "predicted_road_fraction": float(np.mean(predicted)), "ground_truth_road_fraction": float(np.mean(truth)),
            "undefined_metrics": [key for key in METRICS if values[key] is None]}


def stat(values):
    values = [float(value) for value in values if value is not None]
    if not values:
        return {"n": 0, "min": None, "mean": None, "max": None, "std": None}
    low, high = min(values), max(values)
    return {"n": len(values), "min": low, "mean": low if low == high else float(np.mean(values)),
            "max": high, "std": 0.0 if low == high else float(np.std(values, ddof=0))}


def aggregate(rows, scope, planned, reference):
    valid = sorted([row for row in rows if row["status"] == "EVALUATED" and row["metrics"].get(scope) is not None],
                   key=lambda row: row["case_id"])
    metrics = [row["metrics"][scope] for row in valid]
    macro = {key: stat([metric[key] for metric in metrics])["mean"] for key in METRICS}
    counts = {key: sum(metric[key] for metric in metrics) for key in COUNTS}
    return {"planned_count": planned, "successful_count": len(valid), "complete": len(valid) == planned,
            "macro": macro, "pooled": reference.counts_metrics(counts),
            "defined_metric_counts": {key: sum(metric[key] is not None for metric in metrics) for key in METRICS},
            "timing": {key: stat([row[key] for row in valid])
                       for key in ("inference_seconds", "preprocessing_seconds", "wall_seconds")}}


def delta_metrics(before, after):
    return {key: 100 * (after[key] - before[key]) if after[key] is not None and before[key] is not None else None
            for key in METRICS}


def candidate_gate(before, after):
    complete = before["complete"] and after["complete"] and all(
        before["defined_metric_counts"][key] == before["planned_count"]
        and after["defined_metric_counts"][key] == after["planned_count"] for key in METRICS)
    checks = {"all_cases_successful_and_metrics_defined": complete,
              "iou_increased": complete and after["macro"]["iou"] > before["macro"]["iou"],
              "precision_not_lower": complete and after["macro"]["precision"] >= before["macro"]["precision"],
              "recall_not_lower": complete and after["macro"]["recall"] >= before["macro"]["recall"]}
    return {**checks, "passes": all(checks.values())}


def input_pixels(variant_id, crop_height):
    mode, width = variant_id.rsplit("-", 1)
    width = int(width)
    return width * (width if mode == "square" else width * crop_height // 1920)


def choose_best(groups, crop_height):
    complete = [(variant, group["all"]) for variant, group in groups.items()
                if group["all"]["complete"] and group["all"]["macro"]["iou"] is not None
                and group["all"]["defined_metric_counts"]["iou"] == group["all"]["planned_count"]]
    if not complete:
        return None
    return sorted(complete, key=lambda item: (-item[1]["macro"]["iou"], input_pixels(item[0], crop_height), item[0]))[0][0]


class PreprocessingVerifier:
    """Recompute only preprocessing, never instantiate a segmentation model."""
    def __init__(self, model_dir):
        from transformers import SegformerImageProcessor
        self.processor_class, self.model_dir, self.cache = SegformerImageProcessor, model_dir, {}

    def verify(self, image_path, processed_path, saved, size):
        if size not in self.cache:
            self.cache[size] = self.processor_class.from_pretrained(
                str(self.model_dir), local_files_only=True, do_resize=True,
                size={"width": size[0], "height": size[1]}, do_reduce_labels=False)
        processor = self.cache[size]
        with Image.open(image_path) as original, Image.open(processed_path) as actual:
            rgb = original.convert("RGB")
            values = processor(images=rgb, return_tensors="np")["pixel_values"]
            resized = processor.resize(np.asarray(rgb), size={"width": size[0], "height": size[1]},
                                       resample=processor.resample,
                                       data_format="channels_last", input_data_format="channels_last")
            require(actual.mode == "RGB" and actual.size == size and np.array_equal(np.asarray(actual), resized),
                    "Actual resized RGB evidence disagrees with independent preprocessing")
        require(values.shape == (1, 3, size[1], size[0]) and str(values.dtype) == saved["tensor_dtype"] == "float32"
                and array_hash(values) == saved["normalized_tensor_sha256"]
                and array_hash(resized) == saved["rgb_raw_sha256"],
                "Actual normalized input tensor/resize bytes disagree with independent preprocessing")
        for field in ("do_resize", "do_rescale", "rescale_factor", "do_normalize", "image_mean", "image_std", "do_reduce_labels"):
            require(getattr(processor, field) == saved[field], f"Processor setting changed: {field}")
        require(int(processor.resample) == saved["resample"], "Resize filter changed")


def load_sources(catalog, compare, segment, reference):
    sources, views = {}, {}
    for case in catalog["cases"]:
        for key in ("image", "ground_truth", "baseline_prediction", "sidecar"):
            require(segment.sha256_file(Path(case["input"][key])) == case["sha256"][key]
                    == segment.sha256_file(Path(case["source"][key])), f"Source/copy SHA changed: {case['id']}/{key}")
        capture = compare.load_capture(Path(case["input"]["sidecar"]))
        with Image.open(capture["image"]) as rgb, Image.open(capture["road_mask"]["path"]) as gt:
            full_rgb, full_gt = np.asarray(rgb.convert("RGB")), np.asarray(gt)
            require(rgb.size == gt.size == (1920, 1080), "Full source dimensions changed")
            truth_native = {height: np.asarray(gt.crop((0, 1080 - height, 1920, 1080)).resize(
                (1024, height * 8 // 15), Image.Resampling.NEAREST)) == 255 for height in (1080, 810, 540)}
        with Image.open(case["input"]["image"]) as rgb, Image.open(case["input"]["ground_truth"]) as gt:
            require(rgb.size == gt.size == (1920, case["crop_height"])
                    and np.array_equal(np.asarray(rgb.convert("RGB")), full_rgb[case["crop_top"]:])
                    and gt.mode == "L" and set(np.unique(np.asarray(gt))).issubset({0, 255})
                    and np.array_equal(np.asarray(gt), full_gt[case["crop_top"]:]), "Exact source crop/GT pixels differ")
            own_truth = np.asarray(gt.resize(tuple(case["expected_output_size"]), Image.Resampling.NEAREST)) == 255
        require(np.array_equal(own_truth, truth_native[case["crop_height"]]), "Native resized GT differs")
        photo, identity = segment.load_photo(Path(case["input"]["image"]))
        photo.close()
        baseline = compare.decode_prediction(read_json(case["input"]["baseline_prediction"]), identity)
        baseline_metrics = compare.road_metrics(baseline, Path(case["input"]["ground_truth"]), road_value=255)
        require(reference.same_metrics(baseline_metrics, case["baseline_metrics"]), "Baseline counts/metrics changed")
        require(all(np.array_equal(region_slice(truth_native[1080], 1080, height), truth_native[height])
                    for height in (810, 540)), "Common evaluation GT coordinates differ")
        sources[case["id"]] = {"case": case, "source": identity, "baseline": baseline,
                               "truth": truth_native, "baseline_metrics": baseline_metrics}
        view = (case["condition"], case["camera"])
        if view in views:
            require(views[view]["original_sha"] == capture["source"]["sha256"]
                    and views[view]["GT_sha"] == capture["road_mask"]["sha256"], "Crops do not share an original photo/GT")
        else:
            views[view] = {"original_sha": capture["source"]["sha256"], "GT_sha": capture["road_mask"]["sha256"]}
    for camera in CAMERAS:
        require(views[("shadow-on", camera)]["GT_sha"] == views[("shadow-off", camera)]["GT_sha"], "Shadow-only GT differs")
    return sources


def validate_run(row, source, variant, catalog, compare, segment, reference, preprocessing):
    case = source["case"]
    require(row["condition"] == case["condition"] and row["camera"] == case["camera"]
            and row["crop_height"] == case["crop_height"], "Run case metadata differs")
    saved = {"run_index": row["run_index"], "case_id": row["case_id"], "variant_id": row["variant_id"],
             "condition": row["condition"], "camera": row["camera"], "crop_height": row["crop_height"],
             "status": row["status"], "inference_started": row["inference_started"]}
    if row["status"] != "EVALUATED":
        require(row["status"] in ("FAILED", "NOT_RUN"), "Runner has unfinished results")
        return {**saved, "reason": row.get("reason"), "metrics": {scope: None for scope in SCOPES}}, None
    require(row["inference_started"] is True, "Successful row lacks a recorded forward")
    size_dict = case["variant_input_sizes"][variant["id"]]
    size = (size_dict["width"], size_dict["height"])
    require(row["requested_input_size"] == size_dict and row["actual_input_shape"] == [1, 3, size[1], size[0]],
            "Actual input shape differs from the preregistered setting")
    for path_key, hash_key in (("prediction_path", "prediction_sha256"), ("labels_path", "labels_png_sha256"),
                               ("road_path", "road_png_sha256"), ("processed_rgb_path", "processed_rgb_sha256")):
        require(segment.sha256_file(Path(row[path_key])) == row[hash_key], f"Run artifact SHA changed: {path_key}")
    payload = read_json(row["prediction_path"])
    labels = decode_experiment(payload, source["source"], catalog["expected_model"], size,
                               case["expected_output_size"], segment.LABELS)
    require(array_hash(labels) == row["labels_sha256"] and array_hash((labels == 0).astype(np.uint8)) == row["road_sha256"],
            "Raw label/road hashes disagree with RLE")
    with Image.open(row["labels_path"]) as label_png, Image.open(row["road_path"]) as road_png:
        require(np.array_equal(np.asarray(label_png), labels)
                and np.array_equal(np.asarray(road_png), ((labels == 0) * 255).astype(np.uint8)), "Run PNG differs from labels")
    prep = read_json(row["preprocessing_path"])
    require(prep == row["preprocessing"] and prep["actual_input_shape"] == row["actual_input_shape"]
            and prep["normalized_tensor_sha256"] == row["normalized_tensor_sha256"]
            and prep["size"] == size_dict and prep["input_pixels"] == size[0] * size[1], "Preprocessing metadata differs")
    preprocessing.verify(case["input"]["image"], row["processed_rgb_path"], prep, size)
    metrics = {}
    for scope, height in (("own", case["crop_height"]), ("bottom810", 810), ("bottom540", 540)):
        metrics[scope] = metric_counts(region_slice(labels, case["crop_height"], height), source["truth"][height], reference) \
            if height <= case["crop_height"] else None
    production_metrics = compare.road_metrics(labels, Path(case["input"]["ground_truth"]), road_value=255)
    require(reference.same_metrics(metrics["own"], production_metrics)
            and reference.same_metrics(metrics["own"], row["metrics"]), "Independent metric counts disagree")
    label_delta = int(np.count_nonzero(labels != source["baseline"]))
    road_delta = int(np.count_nonzero((labels == 0) != (source["baseline"] == 0)))
    require(label_delta == row["different_label_pixels_vs_baseline"]
            and road_delta == row["different_road_pixels_vs_baseline"], "Recorded baseline pixel differences disagree")
    if variant["id"] == BASELINE:
        require(label_delta == road_delta == 0, "The square-512 baseline gate does not reproduce prior predictions")
    require(math.isclose(row["inference_seconds"], payload["inference_seconds"], rel_tol=0, abs_tol=0.00000051),
            "Inference timing differs from serialized output")
    saved.update(metrics=metrics, actual_input_size=list(size), input_pixels=size[0] * size[1],
                 actual_input_shape=row["actual_input_shape"], normalized_tensor_sha256=row["normalized_tensor_sha256"],
                 independent_preprocessing_verified=True,
                 different_label_pixels_vs_baseline=label_delta, different_road_pixels_vs_baseline=road_delta,
                 inference_seconds=row["inference_seconds"], preprocessing_seconds=prep["preprocessing_seconds"],
                 wall_seconds=row["wall_seconds"],
                 files={key: row[key] for key in ("prediction_path", "labels_path", "road_path", "processed_rgb_path", "preprocessing_path")},
                 sha256={key: row[key] for key in ("prediction_sha256", "labels_png_sha256", "labels_sha256", "road_png_sha256",
                                                  "road_sha256", "processed_rgb_sha256")})
    return saved, labels
