"""EXP12 independent RLE/preprocessing/GT verification and diagnostic reporting.

No model forward calls. Primary comparisons keep the photographed crop fixed;
common bottom-810/540 and full-frame equal-pixel-area comparisons are separate.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import math
import os
import sys
import traceback
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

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
    require(isinstance(mask, dict) and set(mask) == {"width", "height", "runs"}
            and type(mask["width"]) is int and type(mask["height"]) is int
            and (mask.get("width"), mask.get("height")) == tuple(output_size),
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


def summarize(rows, catalog, reference):
    aggregates = {scope: {} for scope in SCOPES}
    for scope, minimum in (("own", 540), ("bottom810", 810), ("bottom540", 540)):
        for height in (1080, 810, 540):
            if height < minimum:
                continue
            aggregates[scope][str(height)] = {}
            for variant in catalog["variants"]:
                selected = [row for row in rows if row["crop_height"] == height and row["variant_id"] == variant["id"]]
                aggregates[scope][str(height)][variant["id"]] = {
                    condition: aggregate([row for row in selected if condition == "all" or row["condition"] == condition],
                                         scope, 10 if condition == "all" else 5, reference)
                    for condition in ("all", *CONDITIONS)}
    by_key = {(row["case_id"], row["variant_id"]): row for row in rows}
    candidates = []
    for height in (1080, 810, 540):
        groups = aggregates["own"][str(height)]
        for variant in catalog["variants"]:
            vid = variant["id"]
            if vid == BASELINE:
                continue
            details = []
            for case in catalog["cases"]:
                if case["crop_height"] != height:
                    continue
                before, after = by_key[(case["id"], BASELINE)], by_key[(case["id"], vid)]
                delta = delta_metrics(before["metrics"]["own"], after["metrics"]["own"]) \
                    if before["status"] == after["status"] == "EVALUATED" else {key: None for key in METRICS}
                details.append({"case_id": case["id"], "camera": case["camera"], "condition": case["condition"],
                                "delta_percentage_points": delta,
                                "any_regression": any(value is not None and value < 0 for value in delta.values())})
            candidates.append({"crop_height": height, "variant_id": vid,
                               "gate": candidate_gate(groups[BASELINE]["all"], groups[vid]["all"]),
                               "macro_delta_percentage_points": delta_metrics(groups[BASELINE]["all"]["macro"], groups[vid]["all"]["macro"]),
                               "by_shadow": {condition: delta_metrics(groups[BASELINE][condition]["macro"], groups[vid][condition]["macro"])
                                             for condition in CONDITIONS},
                               "regression_counts": {key: sum(row["delta_percentage_points"][key] is not None
                                                              and row["delta_percentage_points"][key] < 0 for row in details)
                                                     for key in METRICS},
                               "per_case_deltas": details})
    best = {}
    for height in (1080, 810, 540):
        vid = choose_best(aggregates["own"][str(height)], height)
        candidate = next((item for item in candidates if item["crop_height"] == height and item["variant_id"] == vid), None)
        best[str(height)] = None if vid is None else {
            "variant_id": vid, "input_pixels": input_pixels(vid, height),
            "macro": aggregates["own"][str(height)][vid]["all"]["macro"],
            "candidate_gate_passes": candidate["gate"]["passes"] if candidate else False,
            "is_baseline": vid == BASELINE}
    worse = [{"crop_height": item["crop_height"], "variant_id": item["variant_id"], **detail}
             for item in candidates for detail in item["per_case_deltas"]
             if detail["delta_percentage_points"]["iou"] is not None and detail["delta_percentage_points"]["iou"] < 0]
    worst = min(worse, key=lambda item: (item["delta_percentage_points"]["iou"], item["case_id"], item["variant_id"])) if worse else None
    before, after = "square-768", "native-1024"
    groups = aggregates["own"]["1080"]
    equal_area = {"crop_height": 1080, "before_variant": before, "after_variant": after,
                  "input_pixels": input_pixels(before, 1080),
                  "groups": {condition: {"before": groups[before][condition], "after": groups[after][condition],
                                         "delta_percentage_points": delta_metrics(groups[before][condition]["macro"], groups[after][condition]["macro"])}
                             for condition in ("all", *CONDITIONS)}, "per_case_deltas": []}
    require(input_pixels(before, 1080) == input_pixels(after, 1080) == 589824, "Equal-area comparison is not equal")
    for case in catalog["cases"]:
        if case["crop_height"] == 1080:
            left, right = by_key[(case["id"], before)], by_key[(case["id"], after)]
            equal_area["per_case_deltas"].append({"case_id": case["id"], "condition": case["condition"], "camera": case["camera"],
                "delta_percentage_points": delta_metrics(left["metrics"]["own"], right["metrics"]["own"])
                if left["status"] == right["status"] == "EVALUATED" else {key: None for key in METRICS}})
    return {"aggregates": aggregates, "candidates": candidates,
            "selection": {"rule": "Complete 10-photo macro IoU descending; input pixel count ascending; variant_id ascending; baseline included",
                          "best_by_crop": best, "worst_own_iou_regression": worst},
            "equal_area_full": equal_area}


def pct(value):
    return "미정" if value is None else f"{value * 100:.2f}"


def pp(value):
    return "미정" if value is None else f"{value:+.2f}"


def metric_text(metric):
    return " / ".join(pct(metric[key]) for key in METRICS)


def draw_figures(summary, sources, arrays, output, helper, font_path):
    """Diagnostic composition only: raw and actual resized input pixels remain unchanged."""
    figures = []
    title_font, normal, small = (helper.font(font_path, size) for size in (30, 22, 18))
    colors = {"background": "#f5f7fb", "text": "#14213d", "muted": "#475569"}
    row_lookup = {(row["case_id"], row["variant_id"]): row for row in summary["results"]}
    def save(canvas, name):
        path = output / name
        canvas.save(path)
        figures.append({"path": str(path), "name": name})
    def base(width, height, title, subtitle):
        canvas = Image.new("RGB", (width, height), colors["background"])
        draw = ImageDraw.Draw(canvas)
        draw.text((22, 16), title, font=title_font, fill=colors["text"])
        draw.text((22, 62), subtitle, font=small, fill=colors["muted"])
        return canvas, draw
    def fitted(canvas, image, box):
        image = image.copy()
        image.thumbnail((box[2], box[3]), Image.Resampling.LANCZOS)
        canvas.paste(image, (box[0] + (box[2] - image.width) // 2, box[1] + (box[3] - image.height) // 2))
    def picture(canvas, draw, source, variant, x, y, width, height, label):
        case = source["case"]
        draw.text((x, y), label, font=normal, fill=colors["text"])
        if variant is None:
            with Image.open(case["input"]["image"]) as image:
                fitted(canvas, image.convert("RGB"), (x, y + 32, width, height))
            draw.text((x, y + 36 + height), f"입력 원본 1920×{case['crop_height']} · 표시만 축소", font=small, fill=colors["muted"])
        else:
            row = row_lookup[(case["id"], variant)]
            if row["status"] != "EVALUATED":
                draw.text((x, y + 50), f"미평가: {row['status']}", font=normal, fill="#b91c1c")
                return
            state = {"truth": {"C": source["truth"][case["crop_height"]]},
                     "labels": {"C": arrays[(case["id"], variant)]},
                     "row": {"files": {"cropped_rgb": case["input"]["image"]}}}
            panel = helper.error_panel(state, "C", (width, height))
            canvas.paste(panel, (x, y + 32))
            draw.text((x, y + 36 + height), f"IoU/P/R(%) {metric_text(row['metrics']['own'])}", font=small, fill=colors["muted"])
    def compare_rows(items, height, selected, name, title, note, selected_label="최고 평균 IoU"):
        pw, ph, gap = 600, height * 600 // 1920, 16
        rh = ph + 106
        canvas, draw = base(3 * pw + 4 * gap, 126 + len(items) * rh, title, note)
        for idx, source in enumerate(items):
            y = 104 + idx * rh
            draw.text((gap, y), f"{source['case']['condition']} · {source['case']['camera']}", font=small, fill=colors["text"])
            for col, (variant, label) in enumerate(((None, "원본 사진"), (BASELINE, BASELINE), (selected, f"{selected_label}: {selected}"))):
                picture(canvas, draw, source, variant, gap + col * (pw + gap), y + 24, pw, ph, label)
        save(canvas, name)
    legend = "초록=맞춘 도로 TP · 빨강=과검출 FP · 파랑=놓친 도로 FN. 원본/오류 모두 같은 입력 영역."
    for scope, name, title in (("own", "primary-own-region-table.png", "각 입력 범위 자체 채점 · 10장 평균"),
                                ("bottom810", "common-bottom810-table.png", "동일한 하단 810 영역 채점 · 입력 범위/전처리 비교"),
                                ("bottom540", "common-bottom540-table.png", "동일한 하단 540 영역 채점 · 입력 범위/전처리 비교")):
        groups = summary["aggregates"][scope]
        table_rows = [(height, vid, group) for height, values in groups.items() for vid, group in values.items()]
        canvas, draw = base(1500, 144 + len(table_rows) * 42, title,
                            "IoU / 정밀도 P / 재현율 R, 단위 %. 각 그림자 조건 5장씩. 자체 채점은 crop 간 영역이 다릅니다.")
        draw.text((24, 104), "입력 높이    전처리 방식       입력 크기           전체 10장 I/P/R             그림자 ON 5장 I/P/R          OFF 5장 I/P/R", font=small, fill=colors["text"])
        xs = (24, 140, 340, 530, 850, 1170)
        for idx, (height, vid, group) in enumerate(table_rows):
            y = 138 + idx * 42
            if idx % 2 == 0:
                draw.rectangle((16, y - 3, 1484, y + 35), fill="white")
            width = int(vid.rsplit("-", 1)[1])
            actual_height = width if vid.startswith("square") else width * int(height) // 1920
            fields = (height, vid, f"{width}×{actual_height}", metric_text(group["all"]["macro"]),
                      metric_text(group["shadow-on"]["macro"]), metric_text(group["shadow-off"]["macro"]))
            for x, text in zip(xs, fields, strict=True):
                draw.text((x, y), text, font=small, fill=colors["text"])
        save(canvas, name)
    selected_info = summary["selection"]["best_by_crop"]["810"]
    if selected_info:
        selected = selected_info["variant_id"]
        note = legend + f" 후보 기준 통과: {'예' if selected_info['candidate_gate_passes'] else '아니오'}."
        items = [source for source in sources.values() if source["case"]["crop_height"] == 810 and source["case"]["camera"] == "GCTV100-2"]
        compare_rows(items, 810, selected, "representative-100-2-crop810.png", "GCTV100-2 · 하단 810 · 기준과 최고 평균 IoU 설정", note)
        for condition in CONDITIONS:
            items = [sources[case["id"]] for case in summary["catalog_cases"]
                     if case["condition"] == condition and case["crop_height"] == 810]
            compare_rows(items, 810, selected, f"all-cameras-{condition}-crop810.png",
                         f"선정한 5곳 모두 · {condition} · 하단 810", note)
    # Preprocessor evidence is displayed at its genuine shape inside each cell, never stretched to fill.
    for condition in CONDITIONS:
        source = next(source for source in sources.values() if source["case"]["condition"] == condition
                      and source["case"]["camera"] == "GCTV100-2" and source["case"]["crop_height"] == 810)
        # Always expose all six actual results, including when the global winner is the baseline.
        canvas, draw = base(1900, 860, f"6개 설정 모두 · {condition} · GCTV100-2 하단 810",
                            "모두 같은 사진·같은 하단 810 정답으로 채점. 초록=맞춘 도로 TP · 빨강=과검출 FP · 파랑=놓친 도로 FN.")
        for idx, vid in enumerate(("square-512", "square-768", "square-1024", "native-512", "native-768", "native-1024")):
            x, y = 24 + idx % 3 * 624, 106 + idx // 3 * 365
            row = row_lookup[(source["case"]["id"], vid)]
            width = int(vid.rsplit("-", 1)[1])
            input_height = width if vid.startswith("square") else width * 810 // 1920
            picture(canvas, draw, source, vid, x, y, 600, 253, f"{vid} · 입력 {width}×{input_height}")
            if row["status"] == "EVALUATED":
                draw.text((x, y + 316), f"FP {row['metrics']['own']['false_positive']:,} · FN {row['metrics']['own']['false_negative']:,}",
                          font=small, fill=colors["muted"])
        save(canvas, f"all-six-errors-{condition}-100-2-crop810.png")
        canvas, draw = base(1560, 1300, f"실제 모델 전처리 RGB · {condition} · GCTV100-2 하단 810",
                            "정규화 직전 실제 resize 출력. 표시 배율만 축소. 같은 너비라도 정사각형과 원비율의 입력 픽셀 수는 다릅니다.")
        for idx, vid in enumerate(("square-512", "square-768", "square-1024", "native-512", "native-768", "native-1024")):
            row = row_lookup[(source["case"]["id"], vid)]
            x, y = 24 + idx % 3 * 512, 105 + idx // 3 * 585
            draw.text((x, y), vid, font=normal, fill=colors["text"])
            if row["status"] == "EVALUATED":
                with Image.open(row["files"]["processed_rgb_path"]) as image:
                    fitted(canvas, image, (x, y + 34, 488, 488))
                draw.text((x, y + 530), f"{row['actual_input_size'][0]}×{row['actual_input_size'][1]} · {row['input_pixels']:,} pixels", font=small, fill=colors["text"])
        save(canvas, f"actual-preprocessing-{condition}-crop810.png")
    # Equal-area pair, registered before any non-baseline results.
    source = next(source for source in sources.values() if source["case"]["condition"] == "shadow-on"
                  and source["case"]["camera"] == "GCTV100-2" and source["case"]["crop_height"] == 1080)
    canvas, draw = base(1530, 1220, "입력 픽셀 수를 맞춘 보조 비교 · 전체 사진 · GCTV100-2 그림자 ON",
                        "square-768 (768×768) / native-1024 (1024×576): 모두 589,824 입력 픽셀. 같은 전체 GT로 채점.")
    for col, vid in enumerate(("square-768", "native-1024")):
        x, row = 24 + col * 756, row_lookup[(source["case"]["id"], vid)]
        draw.text((x, 106), f"{vid} · 실제 전처리 RGB", font=normal, fill=colors["text"])
        if row["status"] == "EVALUATED":
            with Image.open(row["files"]["processed_rgb_path"]) as image:
                fitted(canvas, image, (x, 144, 720, 580))
        picture(canvas, draw, source, vid, x, 752, 720, 405, f"{vid} · 같은 전체 영역 오류")
    save(canvas, "equal-area-full1080.png")
    worst = summary["selection"]["worst_own_iou_regression"]
    if worst:
        source = sources[worst["case_id"]]
        compare_rows([source], worst["crop_height"], worst["variant_id"], "worst-own-iou-regression.png",
                     "개별 사진에서 IoU가 가장 크게 나빠진 사례",
                     legend + f" 기준 대비 IoU {pp(worst['delta_percentage_points']['iou'])}%p.", selected_label="가장 큰 악화")
    return figures


def write_report(summary, output, experiment_dir):
    def rel(path):
        return Path(os.path.relpath(path, experiment_dir)).as_posix()
    status = summary["status"]
    lines = [f"# {summary['experiment_id']} — 입력 비율과 해상도 비교", "",
             f"평가 상태: **{status}**. 계획 180건 중 성공 {summary['successful_runs']}건, 실패 {summary['failed_runs']}건, 미실행 {summary['not_run_runs']}건.",
             "동일한 5개 가상 카메라에서 그림자 ON/OFF로 촬영한 10장을 재사용했습니다. 새로운 독립 사진 180장이 아닙니다. 제품 코드·3D 장면·모델 가중치는 변경하지 않았습니다.", "",
             "## 먼저 읽을 결과", "",
             "재현율은 정답 도로 중 AI가 도로로 찾은 비율입니다. 정밀도는 AI가 도로라고 한 곳 중 실제 도로의 비율이고, IoU는 정답과 예측의 겹침을 합집합으로 나눈 값입니다. 높을수록 좋지만 한 수치만으로 모든 오류가 해결됐다고 판단할 수 없습니다.", "",
             "| 입력 사진 범위 | 최고 평균 IoU 설정 | IoU / 정밀도 / 재현율 (%) | 사전 후보 기준 통과 |",
             "|---|---|---|---|"]
    for height, best in summary["selection"]["best_by_crop"].items():
        lines.append(f"| {height}px | {best['variant_id'] if best else '선정 불가'} | {metric_text(best['macro']) if best else '미정'} | "
                     f"{'통과' if best and best['candidate_gate_passes'] else '기준 설정 또는 미통과'} |")
    lines += ["", "각 범위의 최고 설정은 기준 square-512를 포함해 전체 10장 평균 IoU 순으로 골랐습니다. 동률이면 입력 픽셀 수가 작은 설정, 그다음 이름 순입니다. 위 표의 세 행은 정답 영역이 다르므로 수치 차이를 crop 효과로 바로 해석하면 안 됩니다.",
              "후보 기준은 같은 crop에서 기준보다 평균 IoU가 높고, 평균 정밀도와 평균 재현율이 모두 낮아지지 않는 것입니다. 이는 이번 자료의 탐색 기준이며 현장 검증·자동 제품 채택이 아닙니다. 평균 통과와 개별 사진 개선은 다릅니다.", "",
              "## 실제 입력 크기와 비율", "",
              "원본 사진은 1920×1080입니다. 하단 810은 [0,270,1920,1080], 하단 540은 [0,540,1920,1080] 좌표로 RGB와 정답을 똑같이 잘랐습니다. square는 사진을 정사각형으로 줄여 가로세로 비율이 달라집니다. native는 입력 사진의 비율을 유지해 줄입니다. 비율 유지 자체가 정확도 상승을 보장하지는 않습니다.",
              "", "| 설정 | 전체1080의 실제 입력 W×H | 하단810 | 하단540 |", "|---|---|---|---|"]
    for variant in ("square-512", "native-512", "square-768", "native-768", "square-1024", "native-1024"):
        width = int(variant.rsplit("-", 1)[1])
        sizes = [f"{width}×{width if variant.startswith('square') else width * height // 1920}" for height in (1080, 810, 540)]
        lines.append(f"| {variant} | {' | '.join(sizes)} |")
    lines += ["",
              "## 같은 사진 범위에서의 비교", "",
              "공정한 입력 범위 비교를 위해 전체 입력 예측·810 입력 예측·540 입력 예측을 모두 같은 하단 540 정답으로 채점했습니다. 하단 810 비교는 전체와 810 입력 예측을 같은 810 정답으로 채점합니다.",
              "전체 출력 1024×576의 y=144 이후가 810 영역, y=288 이후가 540 영역입니다. 810 출력 1024×432의 y=144 이후가 540 영역입니다. 원본 GT를 먼저 crop한 뒤 NEAREST 축소한 결과와 전체 GT의 해당 구간이 픽셀까지 같은지 검사했습니다.", ""]
    for scope, title in (("own", "입력별 자체 범위"), ("bottom810", "공통 하단 810"), ("bottom540", "공통 하단 540")):
        lines += [f"### {title}", "", "| 입력 높이 | 설정 | 전체 10장 IoU/P/R (%) | 그림자 ON 5장 | OFF 5장 |",
                  "|---|---|---|---|---|"]
        for height, groups in summary["aggregates"][scope].items():
            for vid, group in groups.items():
                lines.append(f"| {height} | {vid} | {metric_text(group['all']['macro'])} | {metric_text(group['shadow-on']['macro'])} | {metric_text(group['shadow-off']['macro'])} |")
        lines.append("")
    lines += ["## 후보 판정과 개별 악화", "", "| 입력 높이 | 설정 | 평균 변화 IoU/P/R (%p) | 후보 기준 | 개별 악화 수 IoU/P/R (각 10장) |",
              "|---|---|---|---|---|"]
    for candidate in summary["candidates"]:
        changes = " / ".join(pp(candidate["macro_delta_percentage_points"][key]) for key in METRICS)
        regressions = " / ".join(str(candidate["regression_counts"][key]) for key in METRICS)
        lines.append(f"| {candidate['crop_height']} | {candidate['variant_id']} | {changes} | {'통과' if candidate['gate']['passes'] else '미통과'} | {regressions} |")
    worst = summary["selection"]["worst_own_iou_regression"]
    if worst:
        lines += ["", f"가장 큰 개별 IoU 악화: {worst['case_id']}, {worst['variant_id']}, 기준 대비 {pp(worst['delta_percentage_points']['iou'])}%p. "
                  "모든 개별 수치와 악화 항목은 요약 JSON의 results와 candidates.per_case_deltas에 남겼습니다."]
    equal = summary["equal_area_full"]
    lines += ["", "## 같은 입력 픽셀 수 보조 비교", "",
              "전체1080에서 square-768은 768×768, native-1024는 1024×576으로 각각 589,824픽셀입니다. 동일 너비의 square/native 비교는 픽셀 수까지 달라지므로, 이 별도 표를 함께 봐야 합니다.",
              "", "| 조건 | square-768 IoU/P/R (%) | native-1024 IoU/P/R (%) | 변화 (%p) |", "|---|---|---|---|"]
    for condition, group in equal["groups"].items():
        lines.append(f"| {condition} | {metric_text(group['before']['macro'])} | {metric_text(group['after']['macro'])} | {' / '.join(pp(group['delta_percentage_points'][key]) for key in METRICS)} |")
    lines += ["", "## 사진 증거", "",
              "초록은 맞춘 도로, 빨강은 도로 과검출, 파랑은 놓친 도로입니다. 실제 촬영 RGB와 실제 processor.resize 반환 RGB를 사용했습니다. 그림 배치와 표시용 축소만 했으며, 그림을 편집해 입력 조건을 대신 만들지 않았습니다.", ""]
    for figure in summary["figures"]:
        lines += [f"![{figure['name']}]({rel(figure['path'])})", ""]
    lines += ["## 실행 시간과 검증 범위", "",
              f"모델은 한 번 로드했으며 소요 시간은 {summary['timing']['model_load_seconds']:.3f}초였습니다. 입력별 실제 forward를 실행했고 결과 캐시를 재사용하지 않았습니다.",
              "표의 추론 시간은 forward + 출력 logits 보간 + argmax입니다. 전처리 시간에는 증거 해시 계산이 포함되고 전체 실행 시간에는 GT 검사·파일 저장·지문 검사가 포함됩니다. 단회 순차 실행이므로 제품 지연 시간 또는 반복 성능 벤치마크로 해석하지 않습니다.", "",
              "| 입력 높이 | 설정 | 추론 평균 / 최소 / 최대 / 표준편차 (초, ddof=0) |", "|---|---|---|"]
    for height, groups in summary["aggregates"]["own"].items():
        for vid, group in groups.items():
            time = group["all"]["timing"]["inference_seconds"]
            lines.append(f"| {height} | {vid} | {' / '.join('미정' if time[key] is None else f'{time[key]:.3f}' for key in ('mean','min','max','std'))} |")
    lines += ["", "180개 RLE 예측을 각각 복호화해 PNG·19클래스 raw SHA·도로 binary SHA와 대조했습니다. 각 결과의 원시 TP/FP/FN/TN을 다시 세고 기존 계산기와 비교했습니다. 평균은 사진별 동일 가중치 macro이고, 픽셀을 합친 pooled 값은 JSON에 따로 있습니다.",
              "입력/정답/이전 기준 예측/sidecar의 원본 및 복사 SHA, 실제 전처리 RGB, float32 정규화 텐서, crop 좌표와 모델 식별을 검사했습니다. 180개의 자체 영역, 120개의 공통810, 180개의 공통540 지표를 보관합니다. 일부는 같은 영역의 중복 계산입니다.",
              "그림자 ON/OFF의 정답은 카메라별 동일합니다. 모델은 기존 고정 SegFormer B2를 그대로 썼고, 입력 resize 크기만 실험 변수입니다. 전체와 crop의 출력 크기는 각각 1024×576, 1024×432, 1024×288로 유지했습니다.", "",
              "## EXP11 중단 이력", "",
              "직전 EXP11은 Windows 파일 공유 잠금 때문에 결과 JSON 교체에서 실패했습니다. 기준 29건 성공, 1건은 forward 시작 전 실패, 나머지 150건은 미실행입니다. 결과 쓰기의 제한적 재시도만 보강해 EXP12를 새로 등록하고 같은 행렬을 다시 실행했습니다. EXP11 결과는 본 품질 평균에 섞지 않았습니다.",
              "[EXP11 실패 설명](../EXP-20261111-11/report.md) · [독립 실패 검토](../EXP-20261111-11/failure-review.json)", "",
              "## 원자료와 재현", "",
              f"[평가 JSON]({rel(output / 'comparison-summary.json')}) · [실행 결과]({rel(summary['runner_report']['path'])}) · "
              "[입력 목록](catalog.json) · [평가기](evaluate.py) · [평가기 검사](test_evaluate.py)", "",
              "재실행 예: catalog에 기록된 Python으로 evaluate.py --experiment-dir 이폴더 --output 새평가폴더를 실행합니다. 평가기는 모델 추론을 새로 하지 않습니다. 기존 평가폴더를 덮어쓰지 않습니다.", ""]
    (experiment_dir / "report.md").write_text("\n".join(lines), encoding="utf-8", newline="\n")


def run(args):
    experiment_dir = args.experiment_dir.resolve()
    output = args.output.resolve() if args.output else experiment_dir / "evaluation-attempt-01"
    require(not output.exists(), f"Preserve existing evaluation folder: {output}")
    catalog_path = experiment_dir / "catalog.json"
    runner_path = args.results.resolve() if args.results else experiment_dir / "attempt-01/results.json"
    catalog, report = read_json(catalog_path), read_json(runner_path)
    require(report["experiment_id"] == catalog["experiment_id"] and report["status"] in ("EVALUATED", "FAILED"),
            "Wait for the actual runner to finish before evaluating")
    reference = load_module(args.repo / "data/field/experiments/EXP-20261111-07/evaluate.py", "exp07_evaluation_reference")
    helper = load_module(args.repo / "data/field/experiments/EXP-20261111-08/evaluate.py", "exp08_visual_reference")
    compare, segment = reference.load_tools(args.repo)
    require(len(catalog["cases"]) == 30 and len(catalog["variants"]) == 6 and report["planned_runs"] == 180
            and len(report["results"]) == 180, "The preregistered 180-run matrix differs")
    expected = {(case["id"], variant["id"]) for case in catalog["cases"] for variant in catalog["variants"]}
    actual = [(row["case_id"], row["variant_id"]) for row in report["results"]]
    require(len(set(actual)) == 180 and set(actual) == expected and sorted(row["run_index"] for row in report["results"]) == list(range(1, 181)),
            "Duplicate, missing or unexpected run")
    require(report["integrity_unchanged"] is True and report["runtime_unchanged"] is True
            and report["numeric_settings_modified"] is False, "Recorded runtime or files changed during inference")
    require(report["model_loads"] == 1 and report["warmup_forward_calls"] == 0, "Recorded model lifetime differs")
    segment.verify_model_files(Path(catalog["model_dir"]))
    sources = load_sources(catalog, compare, segment, reference)
    preprocessing = PreprocessingVerifier(catalog["model_dir"])
    variants = {variant["id"]: variant for variant in catalog["variants"]}
    rows, arrays = [], {}
    for idx, row in enumerate(report["results"], 1):
        saved, labels = validate_run(row, sources[row["case_id"]], variants[row["variant_id"]], catalog,
                                     compare, segment, reference, preprocessing)
        rows.append(saved)
        if labels is not None:
            arrays[(row["case_id"], row["variant_id"])] = labels
        if idx % 30 == 0:
            print(f"event=independent_evaluation verified={idx} planned=180", flush=True)
    counts = {"successful_runs": sum(row["status"] == "EVALUATED" for row in rows),
              "failed_runs": sum(row["status"] == "FAILED" for row in rows),
              "not_run_runs": sum(row["status"] == "NOT_RUN" for row in rows),
              "attempted_runs": sum(row["inference_started"] for row in rows)}
    require(all(report[key] == value for key, value in counts.items()), "Runner failure/success denominators differ")
    baseline_rows = [row for row in rows if row["variant_id"] == BASELINE]
    gate_verified = all(row["status"] == "EVALUATED" and row["different_label_pixels_vs_baseline"] == 0 for row in baseline_rows)
    require((report["baseline_gate"]["status"] == "PASSED") == gate_verified, "Baseline gate status differs")
    status = "EVALUATED" if counts["successful_runs"] == 180 and gate_verified else "INCOMPLETE"
    summary = {"schema": "firelane-input-shape-evaluation-v1", "experiment_id": catalog["experiment_id"],
               "status": status, "planned_runs": 180, **counts, "baseline_gate_verified": gate_verified,
               "catalog": {"path": str(catalog_path), "sha256": segment.sha256_file(catalog_path)},
               "runner_report": {"path": str(runner_path), "sha256": segment.sha256_file(runner_path)},
               "script_sha256": segment.sha256_file(Path(__file__)), "results": rows,
               "catalog_cases": catalog["cases"],
               "scope_definitions": {"own": "GT for the original input crop",
                                     "bottom810": "Identical bottom 810 original-photo pixels; full or 810 inputs only",
                                     "bottom540": "Identical bottom 540 original-photo pixels; all three input crops"},
               "metric_record_counts": {scope: sum(row["metrics"].get(scope) is not None for row in rows) for scope in SCOPES},
               "timing": {"model_load_seconds": report["model_load_seconds"], "model_loads": report["model_loads"],
                          "inference_scope": "forward + bilinear logits interpolation + argmax",
                          "preprocessing_scope": "processor + retained evidence and tensor SHA",
                          "wall_scope": "also includes GT, file writes, integrity fingerprints; not product latency",
                          "repetitions_per_case_variant": 1, "std_ddof": 0},
               **summarize(rows, catalog, reference)}
    output.mkdir(parents=True)
    try:
        summary["figures"] = draw_figures(summary, sources, arrays, output, helper, args.font)
        for figure in summary["figures"]:
            figure["sha256"] = segment.sha256_file(Path(figure["path"]))
        write_json(output / "comparison-summary.json", summary)
        write_report(summary, output, experiment_dir)
    except Exception:
        (output / "evaluation-failure.log").write_text(traceback.format_exc(), encoding="utf-8")
        raise
    print(json.dumps({"status": status, **counts, "metric_record_counts": summary["metric_record_counts"],
                      "figures": len(summary["figures"]), "summary": str(output / "comparison-summary.json")}, ensure_ascii=False), flush=True)


def main():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="backslashreplace")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--experiment-dir", type=Path, default=Path(__file__).resolve().parent)
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parents[4])
    parser.add_argument("--results", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--font", type=Path, default=Path("C:/Windows/Fonts/malgun.ttf"))
    args = parser.parse_args()
    try:
        run(args)
    except Exception:
        print("event=evaluation status=FAILED", file=sys.stderr, flush=True)
        traceback.print_exc()
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
