"""Evaluate saved EXP13 full-image speed/quality trials. Never run model inference."""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import math
import os
import sys
import traceback
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

SCORES = ("iou", "precision", "recall")
COUNTS = ("true_positive", "false_positive", "false_negative", "true_negative")
VARIANTS = ("square-512", "native-768", "native-896", "native-1024", "square-1024")
TIMES = ("processor_call_seconds", "inference_seconds", "measured_total_seconds", "wall_seconds")
BASELINE = "square-512"
PRIMARY_TIME = "measured_total_seconds"
HERE = Path(__file__).resolve().parent


def require(value, message):
    if not value:
        raise ValueError(message)


def read(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def write(path, value):
    Path(path).write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def stats(values):
    """Unrounded observations; NumPy linear percentiles, population std."""
    values = [float(value) for value in values if value is not None]
    require(all(math.isfinite(value) for value in values), "Nonfinite timing/score observation")
    keys = ("median", "p95", "mean", "min", "max", "q25", "q75", "iqr", "std")
    if not values:
        return {"n": 0, **dict.fromkeys(keys), "percentile_method": "linear", "std_ddof": 0}
    q25, median, q75, p95 = [float(value) for value in np.percentile(values, [25, 50, 75, 95], method="linear")]
    return {"n": len(values), "median": median, "p95": p95, "mean": float(np.mean(values)),
            "min": min(values), "max": max(values), "q25": q25, "q75": q75, "iqr": q75 - q25,
            "std": 0.0 if min(values) == max(values) else float(np.std(values, ddof=0)),
            "percentile_method": "linear", "std_ddof": 0}


def delta(before, after):
    return {key: 100 * (after[key] - before[key]) if before[key] is not None and after[key] is not None else None
            for key in SCORES}


def pareto_members(points):
    """Keep all complete candidates; P/R protection does not filter this frontier."""
    result = []
    for point in points:
        other = [candidate["variant_id"] for candidate in points
                 if candidate["variant_id"] != point["variant_id"]
                 and candidate["median_seconds"] <= point["median_seconds"]
                 and candidate["iou"] >= point["iou"]
                 and (candidate["median_seconds"] < point["median_seconds"] or candidate["iou"] > point["iou"])]
        result.append({**point, "dominated_by": sorted(other), "on_frontier": not other})
    return result


def quality_cells(rows, cases):
    cells = []
    for case in cases:
        for variant in VARIANTS:
            selected = sorted([row for row in rows if row["case_id"] == case["id"] and row["variant_id"] == variant],
                              key=lambda row: row["round_index"])
            require(len(selected) == 3 and [row["round_index"] for row in selected] == [1, 2, 3], "Missing repeat slot")
            valid = [row for row in selected if row["status"] == "EVALUATED"]
            complete = len(valid) == 3
            means = {key: float(np.mean([row["metrics"][key] for row in valid]))
                     if complete and all(row["metrics"][key] is not None for row in valid) else None for key in SCORES}
            ranges = {key: {"min": min(row["metrics"][key] for row in valid), "max": max(row["metrics"][key] for row in valid)}
                      if valid and all(row["metrics"][key] is not None for row in valid) else {"min": None, "max": None}
                      for key in SCORES}
            cells.append({"case_id": case["id"], "condition": case["condition"], "camera": case["camera"],
                          "variant_id": variant, "planned_repeats": 3, "successful_repeats": len(valid), "complete": complete,
                          "unique_labels_sha256": sorted({row["hashes"]["labels_sha256"] for row in valid}),
                          "unique_road_sha256": sorted({row["hashes"]["road_sha256"] for row in valid}),
                          "repeat_labels_identical": complete and len({row["hashes"]["labels_sha256"] for row in valid}) == 1,
                          "repeat_road_identical": complete and len({row["hashes"]["road_sha256"] for row in valid}) == 1,
                          "metrics_mean": means, "metrics_range": ranges,
                          "raw_counts_by_round": [{"round_index": row["round_index"], "run_index": row["run_index"],
                                                   **{key: row["metrics"][key] for key in COUNTS}} for row in valid]})
    return cells


def summarize(rows, cases, reference):
    cells = quality_cells(rows, cases)
    quality, timing, paired = {}, {}, {}
    by_key = {(row["case_id"], row["variant_id"], row["round_index"]): row for row in rows}
    for variant in VARIANTS:
        quality[variant], timing[variant], paired[variant] = {}, {}, {}
        for condition in ("all", "shadow-on", "shadow-off"):
            selected = [cell for cell in cells if cell["variant_id"] == variant
                        and (condition == "all" or cell["condition"] == condition)]
            complete = [cell for cell in selected if cell["complete"]]
            pooled_counts = {key: sum(raw[key] for cell in complete for raw in cell["raw_counts_by_round"]) for key in COUNTS}
            quality[variant][condition] = {
                "planned_photos": len(selected), "complete_photos": len(complete), "complete": len(complete) == len(selected),
                "macro": {key: float(np.mean([cell["metrics_mean"][key] for cell in complete]))
                          if complete and all(cell["metrics_mean"][key] is not None for cell in complete) else None for key in SCORES},
                "defined_photo_counts": {key: sum(cell["metrics_mean"][key] is not None for cell in complete) for key in SCORES},
                "pooled": reference.counts_metrics(pooled_counts),
                "pooled_note": "Pixels pooled over 3 repeats of each complete photo, not independent photos.",
                "all_repeat_labels_identical": len(complete) == len(selected) and all(cell["repeat_labels_identical"] for cell in complete),
                "all_repeat_road_identical": len(complete) == len(selected) and all(cell["repeat_road_identical"] for cell in complete)}
        for group in ("all", "round-1", "round-2", "round-3"):
            selected = [row for row in rows if row["variant_id"] == variant
                        and (group == "all" or row["round_index"] == int(group[-1]))]
            valid = [row for row in selected if row["status"] == "EVALUATED"]
            timing[variant][group] = {"planned_runs": len(selected), "successful_runs": len(valid),
                                      **{key: stats([row[key] for row in valid]) for key in TIMES}}
            pairs = []
            for row in valid:
                before = by_key[(row["case_id"], BASELINE, row["round_index"])]
                if before["status"] != "EVALUATED":
                    continue
                pairs.append({"case_id": row["case_id"], "round_index": row["round_index"],
                              "baseline_run_index": before["run_index"], "variant_run_index": row["run_index"],
                              "baseline_seconds": before[PRIMARY_TIME], "variant_seconds": row[PRIMARY_TIME],
                              "ratio": row[PRIMARY_TIME] / before[PRIMARY_TIME],
                              "delta_seconds": row[PRIMARY_TIME] - before[PRIMARY_TIME]})
            paired[variant][group] = {"planned_pairs": len(selected), "valid_pairs": len(pairs),
                                      "pairs": pairs, "ratio": stats([item["ratio"] for item in pairs]),
                                      "delta_seconds": stats([item["delta_seconds"] for item in pairs])}
    gates = []
    for variant in VARIANTS:
        if variant == BASELINE:
            continue
        before, after = quality[BASELINE]["all"], quality[variant]["all"]
        complete = before["complete"] and after["complete"] and all(before["defined_photo_counts"][key] == 10
                    and after["defined_photo_counts"][key] == 10 for key in SCORES)
        checks = {"all_photos_complete_and_defined": complete,
                  "iou_increased": complete and after["macro"]["iou"] > before["macro"]["iou"],
                  "precision_not_lower": complete and after["macro"]["precision"] >= before["macro"]["precision"],
                  "recall_not_lower": complete and after["macro"]["recall"] >= before["macro"]["recall"]}
        details = []
        for case in cases:
            baseline = next(cell for cell in cells if cell["case_id"] == case["id"] and cell["variant_id"] == BASELINE)
            current = next(cell for cell in cells if cell["case_id"] == case["id"] and cell["variant_id"] == variant)
            differences = delta(baseline["metrics_mean"], current["metrics_mean"])
            details.append({"case_id": case["id"], "condition": case["condition"], "camera": case["camera"],
                            "delta_percentage_points": differences})
        gates.append({"variant_id": variant, "checks": {**checks, "passes": all(checks.values())},
                      "macro_delta_percentage_points": delta(before["macro"], after["macro"]),
                      "per_case_deltas": details,
                      "regression_counts": {key: sum(item["delta_percentage_points"][key] is not None
                                                     and item["delta_percentage_points"][key] < 0 for item in details) for key in SCORES}})
    points = [{"variant_id": variant, "median_seconds": timing[variant]["all"][PRIMARY_TIME]["median"],
               "iou": quality[variant]["all"]["macro"]["iou"],
               "precision": quality[variant]["all"]["macro"]["precision"], "recall": quality[variant]["all"]["macro"]["recall"]}
              for variant in VARIANTS if quality[variant]["all"]["complete"] and quality[variant]["all"]["macro"]["iou"] is not None
              and timing[variant]["all"]["successful_runs"] == 30]
    paired_photo_medians = {}
    for variant in VARIANTS:
        pairs = []
        for case in cases:
            before = [by_key[(case["id"], BASELINE, round_index)] for round_index in (1, 2, 3)]
            after = [by_key[(case["id"], variant, round_index)] for round_index in (1, 2, 3)]
            if not all(row["status"] == "EVALUATED" for row in before + after):
                continue
            baseline_median = stats([row[PRIMARY_TIME] for row in before])["median"]
            variant_median = stats([row[PRIMARY_TIME] for row in after])["median"]
            pairs.append({"case_id": case["id"], "condition": case["condition"], "camera": case["camera"],
                          "baseline_median_seconds": baseline_median, "variant_median_seconds": variant_median,
                          "ratio": variant_median / baseline_median, "delta_seconds": variant_median - baseline_median})
        paired_photo_medians[variant] = {"planned_photos": 10, "complete_pairs": len(pairs), "pairs": pairs,
                                         "ratio": stats([item["ratio"] for item in pairs]),
                                         "delta_seconds": stats([item["delta_seconds"] for item in pairs])}
    return {"quality_cells": cells, "quality": quality, "timing": timing, "paired_timing": paired,
            "paired_photo_medians": paired_photo_medians,
            "quality_protection": gates,
            "pareto": {"x": "median measured_total_seconds; lower is better", "y": "10-photo macro IoU; higher is better",
                       "protection_gate_used_to_filter": False, "points": pareto_members(points)}}


def validate_saved(row, case, variant, catalog, sources, previous, seen, helper, reference, compare, segment, processor, *, warmup=False):
    require(row["condition"] == case["condition"] and row["camera"] == case["camera"] and row["crop_height"] == 1080,
            "Run condition/camera/full-photo metadata differs")
    saved = {key: row.get(key) for key in ("run_index", "warmup_index", "round_index", "case_index", "order_position",
                                         "case_id", "variant_id", "status", "inference_started")}
    saved.update(condition=case["condition"], camera=case["camera"])
    if row["status"] != "EVALUATED":
        require(row["status"] in ("FAILED", "NOT_RUN"), "Runner has unfinished rows")
        return {**saved, "reason": row.get("reason"), "metrics": None}, None
    require(row["inference_started"] is True, "Successful row missing actual forward")
    source = sources[case["id"]]
    dimensions = case["variant_input_sizes"][variant["id"]]
    size = dimensions["width"], dimensions["height"]
    require(row["actual_input_shape"] == [1, 3, size[1], size[0]] and row["requested_input_size"] == dimensions,
            "Actual input tensor does not match planned variant")
    for path_key, hash_key in (("prediction_path", "prediction_sha256"), ("labels_path", "labels_png_sha256"),
                               ("road_path", "road_png_sha256"), ("processed_rgb_path", "processed_rgb_sha256")):
        require(sha(row[path_key]) == row[hash_key], f"Saved file SHA differs: {path_key}")
    payload = read(row["prediction_path"])
    labels = helper.decode_experiment(payload, source["source"], catalog["expected_model"], size, (1024, 576), segment.LABELS)
    road = (labels == 0).astype(np.uint8)
    require(helper.array_hash(labels) == row["labels_sha256"] and helper.array_hash(road) == row["road_sha256"], "RLE raw SHA differs")
    with Image.open(row["labels_path"]) as lab, Image.open(row["road_path"]) as rd:
        require(np.array_equal(np.asarray(lab), labels) and np.array_equal(np.asarray(rd), road * 255), "Saved PNG differs from RLE")
    prep = read(row["preprocessing_path"])
    require(prep == row["preprocessing"] and prep["actual_input_shape"] == row["actual_input_shape"]
            and prep["normalized_tensor_sha256"] == row["normalized_tensor_sha256"] and prep["size"] == dimensions,
            "Preprocessor evidence metadata differs")
    processor.verify(case["input"]["image"], row["processed_rgb_path"], prep, size)
    metric = helper.metric_counts(labels, source["truth"][1080], reference)
    require(reference.same_metrics(metric, row["metrics"])
            and reference.same_metrics(metric, compare.road_metrics(labels, Path(case["input"]["ground_truth"]), road_value=255)),
            "Independent confusion counts disagree")
    require(math.isclose(payload["inference_seconds"], row["inference_seconds"], abs_tol=.00000051, rel_tol=0),
            "Prediction timing differs")
    require(all(type(row[key]) in (float, int) and math.isfinite(row[key]) and row[key] >= 0 for key in TIMES),
            "Timing is not finite and nonnegative")
    require(row["measured_total_seconds"] == row["processor_call_seconds"] + row["inference_seconds"],
            "Measured total is not the two recorded compute intervals")
    require(row["measured_total_seconds"] > 0, "Successful measured computation has zero duration")
    key = case["id"], variant["id"]
    ref = previous.get(key)
    label_diff = int(np.count_nonzero(labels != ref)) if ref is not None else None
    road_diff = int(np.count_nonzero((labels == 0) != (ref == 0))) if ref is not None else None
    require(row["different_label_pixels_vs_reference"] == label_diff and row["different_road_pixels_vs_reference"] == road_diff,
            "Recorded differences against EXP12 reference disagree")
    if not warmup:
        if key not in seen:
            seen[key] = row["run_index"], labels.copy()
        first_index, first = seen[key]
        first_diff = int(np.count_nonzero(labels != first))
        first_road_diff = int(np.count_nonzero((labels == 0) != (first == 0)))
        require(row["first_measured_run_index"] == first_index and row["different_label_pixels_vs_first"] == first_diff
                and row["different_road_pixels_vs_first"] == first_road_diff, "First measured prediction comparison differs")
        saved.update(first_measured_run_index=first_index, different_label_pixels_vs_first=first_diff,
                     different_road_pixels_vs_first=first_road_diff)
    else:
        require(all(row[key] is None for key in ("first_measured_run_index", "different_label_pixels_vs_first",
                                                 "different_road_pixels_vs_first")), "Warmup treated as measured reference")
    saved.update(metrics=metric, actual_input_size=list(size), input_pixels=size[0] * size[1],
                 actual_input_shape=row["actual_input_shape"], independent_preprocessing_verified=True,
                 different_label_pixels_vs_reference=label_diff, different_road_pixels_vs_reference=road_diff,
                 hashes={key: row[key] for key in ("prediction_sha256", "labels_png_sha256", "labels_sha256",
                                                   "road_png_sha256", "road_sha256", "processed_rgb_sha256", "normalized_tensor_sha256")},
                 files={key: row[key] for key in ("prediction_path", "labels_path", "road_path", "processed_rgb_path", "preprocessing_path")},
                 **{key: row[key] for key in TIMES})
    return saved, labels


def validate_denominators(report, rows, warmups):
    for collection, prefix, planned in ((rows, "", 150), (warmups, "warmup_", 5)):
        calculated = {"planned_runs": planned, "successful_runs": sum(row["status"] == "EVALUATED" for row in collection),
                      "failed_runs": sum(row["status"] == "FAILED" for row in collection),
                      "not_run_runs": sum(row["status"] == "NOT_RUN" for row in collection),
                      "attempted_runs": sum(row["inference_started"] is True for row in collection)}
        require(len(collection) == planned and sum(calculated[key] for key in ("successful_runs", "failed_runs", "not_run_runs")) == planned,
                "Fixed planned denominator lost")
        for key, value in calculated.items():
            require(report[prefix + key] == value, f"Runner denominator differs: {prefix + key}")
    require(report["actual_total_forward_calls"] == sum(row["inference_started"] is True for row in rows + warmups),
            "Actual forward total differs from measured + warmup events")


def pct(value):
    return "미정" if value is None else f"{100 * value:.2f}"


def signed(value):
    return "미정" if value is None else f"{value:+.2f}"


def metric_text(values):
    return " / ".join(pct(values[key]) for key in SCORES)


def comparison_rows(summary, catalog):
    baseline = summary["quality"][BASELINE]["all"]["macro"]
    quality_reference = summary["quality"]["square-1024"]["all"]["macro"]
    reference_seconds = summary["timing"]["square-1024"]["all"][PRIMARY_TIME]["median"]
    result = []
    for variant in catalog["variants"]:
        vid = variant["id"]
        q, timing = summary["quality"][vid]["all"]["macro"], summary["timing"][vid]["all"]
        elapsed = timing[PRIMARY_TIME]["median"]
        gate = next((item for item in summary["quality_protection"] if item["variant_id"] == vid), None)
        point = next((point for point in summary["pareto"]["points"] if point["variant_id"] == vid), None)
        result.append({"variant_id": vid, "input_size": [variant["width"], variant["height"]], "macro": q,
                       "median_seconds": elapsed, "p95_seconds": timing[PRIMARY_TIME]["p95"],
                       "inference_median_seconds": timing["inference_seconds"]["median"],
                       "delta_vs_square512_percentage_points": delta(baseline, q),
                       "delta_vs_square1024_percentage_points": delta(quality_reference, q),
                       "time_reduction_vs_square1024_percent": 100 * (1 - elapsed / reference_seconds)
                       if elapsed is not None and reference_seconds else None,
                       "quality_protection_passes": gate["checks"]["passes"] if gate else None,
                       "on_pareto_frontier": point["on_frontier"] if point else None})
    return result


def make_figures(summary, catalog, sources, arrays, directory, helper):
    title, regular, small, tiny = [ImageFont.truetype("C:/Windows/Fonts/malgun.ttf", size) for size in (30, 22, 18, 15)]
    figures = []
    def canvas(size, heading, note):
        image = Image.new("RGB", size, "#f5f7fb")
        draw = ImageDraw.Draw(image)
        draw.text((24, 16), heading, font=title, fill="#14213d")
        draw.text((24, 62), note, font=small, fill="#475569")
        return image, draw
    def save(image, name):
        path = directory / name
        image.save(path)
        figures.append({"path": str(path), "name": name, "sha256": sha(path)})
    image, draw = canvas((2110, 440), "속도와 정확도 · 같은 전체 사진 10장",
                          "품질: 사진 10장 동일 가중치 · 시간: 설정별 30회. 초 = 실제 전처리 호출 + 모델 계산 합산. ΔIoU 단위 %p.")
    xs = (24, 210, 420, 530, 640, 770, 900, 1050, 1250, 1460, 1660, 1890)
    headers = ("설정", "실제 입력 W×H", "IoU %", "정밀도 %", "재현율 %", "중앙값 초", "p95 초",
               "ΔIoU vs512", "ΔIoU vs1024", "1024 대비 단축", "품질보호 기준", "Pareto")
    for x, label in zip(xs, headers, strict=True):
        draw.text((x, 110), label, font=small, fill="#14213d")
    for idx, row in enumerate(summary["comparison_table"]):
        y = 158 + idx * 50
        if idx % 2 == 0:
            draw.rectangle((16, y - 5, 2092, y + 38), fill="white")
        status = "기준" if row["variant_id"] == BASELINE else "통과" if row["quality_protection_passes"] else "미통과"
        fields = (row["variant_id"], "×".join(str(n) for n in row["input_size"]),
                  *(pct(row["macro"][key]) for key in SCORES), f"{row['median_seconds']:.3f}", f"{row['p95_seconds']:.3f}",
                  signed(row["delta_vs_square512_percentage_points"]["iou"]),
                  signed(row["delta_vs_square1024_percentage_points"]["iou"]),
                  f"{row['time_reduction_vs_square1024_percent']:.1f}%", status, "해당" if row["on_pareto_frontier"] else "비해당")
        for x, label in zip(xs, fields, strict=True):
            draw.text((x, y), label, font=small, fill="#14213d")
    save(image, "speed-quality-table.png")
    # Standard static scatter with observed timing IQR; no fabricated quality confidence intervals.
    image, draw = canvas((1640, 980), "속도–IoU 절충 관계 · 임의 가중합 없음",
                          "왼쪽일수록 빠름, 위쪽일수록 IoU 높음. 가로 막대는 시간 IQR(25~75%). 선은 두 축에서 밀리지 않는 설정 연결.")
    left, right, top, bottom = 130, 1120, 125, 820
    points = summary["pareto"]["points"]
    max_x = max(1, math.ceil(max(summary["timing"][v]["all"][PRIMARY_TIME]["q75"] for v in VARIANTS) * 1.15))
    min_y = max(0, math.floor(min(point["iou"] * 100 for point in points) / 5) * 5 - 5)
    max_y = min(100, math.ceil(max(point["iou"] * 100 for point in points) / 5) * 5 + 5)
    def position(x, y):
        return left + x / max_x * (right - left), bottom - (y - min_y) / (max_y - min_y) * (bottom - top)
    for tick in range(max_x + 1):
        x, _ = position(tick, min_y)
        draw.line((x, top, x, bottom), fill="#d8dee9", width=1)
        draw.text((x - 8, bottom + 12), str(tick), font=small, fill="#334155")
    for tick in range(min_y, max_y + 1, 5):
        _, y = position(0, tick)
        draw.line((left, y, right, y), fill="#d8dee9", width=1)
        draw.text((65, y - 12), str(tick), font=small, fill="#334155")
    draw.line((left, top, left, bottom, right, bottom), fill="#334155", width=2)
    draw.text((left, 92), "IoU (%) · 사진 10장 평균", font=small, fill="#14213d")
    draw.text((400, 860), "전처리 호출 + 모델 계산 중앙값 (초) · 설정별 30회", font=small, fill="#14213d")
    front = sorted([point for point in points if point["on_frontier"]], key=lambda point: point["median_seconds"])
    if len(front) > 1:
        draw.line([position(point["median_seconds"], point["iou"] * 100) for point in front], fill="#94a3b8", width=3)
    palette = ("#2563eb", "#059669", "#d97706", "#7c3aed", "#dc2626")
    for idx, variant in enumerate(VARIANTS):
        point = next(point for point in points if point["variant_id"] == variant)
        x, y = position(point["median_seconds"], point["iou"] * 100)
        timing = summary["timing"][variant]["all"][PRIMARY_TIME]
        lo, hi = position(timing["q25"], point["iou"] * 100)[0], position(timing["q75"], point["iou"] * 100)[0]
        draw.line((lo, y, hi, y), fill=palette[idx], width=4)
        draw.line((lo, y - 7, lo, y + 7), fill=palette[idx], width=2)
        draw.line((hi, y - 7, hi, y + 7), fill=palette[idx], width=2)
        draw.ellipse((x - 14, y - 14, x + 14, y + 14), fill=palette[idx], outline="white", width=2)
        draw.text((x - 5, y - 11), str(idx + 1), font=tiny, fill="white")
        ly = 150 + idx * 112
        draw.ellipse((1172, ly + 4, 1196, ly + 28), fill=palette[idx])
        draw.text((1210, ly), f"{idx + 1}. {variant}", font=regular, fill="#14213d")
        draw.text((1210, ly + 34), f"IoU {pct(point['iou'])}% · {point['median_seconds']:.3f}초", font=small, fill="#475569")
        draw.text((1210, ly + 62), "Pareto 해당" if point["on_frontier"] else "다른 설정에 두 축에서 밀림", font=small, fill="#475569")
    draw.text((24, 926), "정밀도·재현율의 손해는 별도 표로 확인합니다. Pareto는 품질 합격이나 현장 안전성을 뜻하지 않습니다.", font=small, fill="#475569")
    save(image, "speed-quality-pareto.png")
    rows = {(row["case_id"], row["variant_id"]): row for row in summary["results"]
            if row["status"] == "EVALUATED" and row["round_index"] == 1}
    def panel(image, draw, case, variant, x, y, width, text_font=regular, detail_font=small):
        height = round(width * 1080 / 1920)
        if variant is None:
            caption = f"{case['camera']} · 실제 원본"
            with Image.open(case["input"]["image"]) as source:
                output = source.convert("RGB").resize((width, height), Image.Resampling.LANCZOS)
            footer = "1920×1080 · 같은 전체 GT"
        else:
            row = rows[(case["id"], variant)]
            actual = row["actual_input_size"]
            caption = f"{variant} · {actual[0]}×{actual[1]}"
            state = {"truth": {"A": sources[case["id"]]["truth"][1080]}, "labels": {"A": arrays[row["run_index"]]},
                     "row": {"files": {"original_rgb": case["input"]["image"]}}}
            output = helper.error_panel(state, "A", (width, height))
            footer = "I/P/R % " + metric_text(row["metrics"])
        draw.text((x, y), caption, font=text_font, fill="#14213d")
        image.paste(output, (x, y + 32))
        draw.text((x, y + 38 + height), footer, font=detail_font, fill="#475569")
    for condition, camera in (("shadow-on", "GCTV100-2"), ("shadow-off", "GCTV100-2"), ("shadow-on", "GCTV59-2")):
        case = next(case for case in catalog["cases"] if case["condition"] == condition and case["camera"] == camera)
        image, draw = canvas((1900, 1000), f"사전 지정 사진 · {condition} · {camera} · 원본과 5설정",
                              "첫 측정 라운드의 실제 예측. 초록=맞춘 도로 TP · 빨강=과검출 FP · 파랑=놓친 도로 FN. 사진 범위·정답 동일.")
        for idx, variant in enumerate((None, *VARIANTS)):
            panel(image, draw, case, variant, 24 + idx % 3 * 624, 112 + idx // 3 * 438, 600)
        save(image, f"preregistered-{condition}-{camera}.png")
    for condition in ("shadow-on", "shadow-off"):
        cases = [case for case in catalog["cases"] if case["condition"] == condition]
        image, draw = canvas((2320, 1540), f"사전에 선정한 5개 카메라 모두 · {condition}",
                              "원본 + 5설정의 첫 측정 라운드. 초록 TP · 빨강 FP · 파랑 FN. 작은 글자는 원본 그림을 확대하면 읽을 수 있습니다.")
        for row_index, case in enumerate(cases):
            for col, variant in enumerate((None, *VARIANTS)):
                panel(image, draw, case, variant, 24 + col * 382, 112 + row_index * 282, 360, small, tiny)
        save(image, f"all-cameras-{condition}.png")
    # New 896 shape, shown alongside every setting at its actual aspect ratio.
    case = next(case for case in catalog["cases"] if case["condition"] == "shadow-on" and case["camera"] == "GCTV100-2")
    image, draw = canvas((1900, 1340), "실제 전처리 RGB · GCTV100-2 그림자 ON · 5설정",
                          "정규화 직전 실제 resize 출력. 셀을 채우려고 늘리지 않았습니다. 원본과 실제 입력 W×H를 함께 표시합니다.")
    for idx, variant in enumerate((None, *VARIANTS)):
        x, y = 24 + idx % 3 * 624, 112 + idx // 3 * 590
        if variant is None:
            path, label = case["input"]["image"], "실제 원본 · 1920×1080"
        else:
            row = rows[(case["id"], variant)]
            path = row["files"]["processed_rgb_path"]
            label = f"{variant} · {row['actual_input_size'][0]}×{row['actual_input_size'][1]}"
        draw.text((x, y), label, font=regular, fill="#14213d")
        with Image.open(path) as source:
            photo = source.convert("RGB")
            photo.thumbnail((600, 520), Image.Resampling.LANCZOS)
            image.paste(photo, (x + (600 - photo.width) // 2, y + 38 + (520 - photo.height) // 2))
    save(image, "actual-preprocessing-five-settings.png")
    return figures


def write_report(summary, root, output):
    def link(path):
        return Path(os.path.relpath(path, root)).as_posix()
    lines = [f"# {summary['experiment_id']} — 속도와 정확도의 절충 비교", "",
             f"실험 ID는 11월 11일 사전등록 이름을 유지했습니다. 실제 실행은 한국시간 "
             f"{summary['execution']['started_at_kst']}부터 {summary['execution']['finished_at_kst']}까지입니다.", "",
             f"측정 **{summary['successful_runs']}/150 성공**, 예열 **{summary['warmup_successful_runs']}/5 성공**. "
             f"실패 {summary['failed_runs']}건, 미실행 {summary['not_run_runs']}건. 실제 forward {summary['actual_total_forward_calls']}회.",
             "기존 전체 사진 10장(5개 가상 카메라 × 그림자 ON/OFF)을 설정마다 3회 반복했습니다. 품질 분모는 10사진이고, 시간 표본은 설정당 30회입니다. 150개의 독립 사진을 검증한 것이 아닙니다.", "",
             "## 결과를 읽는 방법", "",
             "IoU는 정답과 예측 도로가 겹치는 정도입니다. 정밀도는 AI가 도로라고 한 곳 중 맞은 비율, 재현율은 정답 도로 중 찾아낸 비율입니다. 세 값은 높을수록 좋습니다.",
             "주시간은 실제 전처리 호출 시간과 모델 계산 시간을 각각 잰 뒤 더한 값입니다. 모델 계산에는 forward, 출력 크기 보간, argmax가 포함됩니다. 모델 로드·사진 읽기·해시·GT 채점·PNG/JSON 저장·감사 기록은 제외합니다. 전처리의 기존 RGB 관찰 복사 비용은 포함합니다. 제품 전체 응답시간은 아닙니다.",
             "중앙값은 30회 시간을 정렬했을 때 가운데 값입니다. p95는 같은 30회에서 선형 보간으로 구한 95백분위수이고, 새 사진이나 현장 환경의 지연 보장값은 아닙니다.", "",
             "## 설정별 품질과 시간", "",
             "| 설정 | 실제 입력 W×H | IoU % | 정밀도 % | 재현율 % | 중앙값 초 | p95 초 | 기준512 대비 IoU %p | 1024 대비 IoU %p | 1024 대비 시간 단축 |",
             "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for row in summary["comparison_table"]:
        lines.append(f"| {row['variant_id']} | {'×'.join(str(n) for n in row['input_size'])} | "
                     f"{' | '.join(pct(row['macro'][key]) for key in SCORES)} | {row['median_seconds']:.3f} | {row['p95_seconds']:.3f} | "
                     f"{signed(row['delta_vs_square512_percentage_points']['iou'])} | {signed(row['delta_vs_square1024_percentage_points']['iou'])} | "
                     f"{row['time_reduction_vs_square1024_percent']:.1f}% |")
    lines += ["", "시간 단축은 이번 실험의 square-1024 중앙값을 기준으로 계산했습니다. 품질은 사진별 3회 결과를 먼저 평균하고 10사진을 같은 가중치로 평균했습니다. 모든 설정은 같은 1920×1080 원본 전체를 입력하고 같은 전체 GT로 채점합니다. 출력은 모두 1024×576입니다.",
              "square는 정사각형으로 줄여 가로세로 비율이 바뀌고, native는 원본 비율을 유지합니다. native896의 실제 크기는 896×504입니다. 비율 유지나 해상도 증가가 항상 정확도를 높인다고 가정하지 않았습니다.", "",
              "## 절충 관계와 별도 품질 보호 기준", "",
              "Pareto 해당은 이번 다섯 설정 중 다른 설정이 더 빠르면서 IoU도 같거나 높지 않다는 뜻입니다. 정밀도·재현율 손해를 숨기지 않으며, 합격이나 자동 제품 채택을 뜻하지 않습니다. 임의의 속도 가중치나 시간 예산을 만들어 하나의 점수로 합치지 않았습니다.",
              "별도 품질 보호 기준은 기준 square-512보다 평균 IoU가 높고 평균 정밀도·재현율이 모두 낮아지지 않는지 확인합니다. 이 기준에 못 미친 설정도 절충 표에서 제외하지 않습니다.", "",
              "| 설정 | Pareto 해당 | 품질 보호 | 기준512 대비 IoU/P/R (%p) | 개별 악화 수 IoU/P/R (각10사진) |",
              "|---|---|---|---|---|"]
    for row in summary["comparison_table"]:
        gate = next((item for item in summary["quality_protection"] if item["variant_id"] == row["variant_id"]), None)
        status = "기준" if gate is None else "통과" if gate["checks"]["passes"] else "미통과"
        regressions = "—" if gate is None else " / ".join(str(gate["regression_counts"][key]) for key in SCORES)
        lines.append(f"| {row['variant_id']} | {'예' if row['on_pareto_frontier'] else '아니오'} | {status} | "
                     f"{' / '.join(signed(row['delta_vs_square512_percentage_points'][key]) for key in SCORES)} | {regressions} |")
    lines += ["", "평균이 좋아도 특정 사진의 도로 누락은 늘 수 있습니다. 개별 악화 수와 원시 혼동행렬, 사진별 변화는 JSON에 모두 남겼습니다.", "",
              "## 시간 분포와 같은 사진끼리의 비교", "",
              "| 설정 | 평균 | 최소 | 최대 | Q25 | Q75 | IQR | 모델 계산 중앙값 |",
              "|---|---:|---:|---:|---:|---:|---:|---:|"]
    for variant in VARIANTS:
        time = summary["timing"][variant]["all"][PRIMARY_TIME]
        lines.append(f"| {variant} | {' | '.join(f'{time[key]:.3f}' for key in ('mean','min','max','q25','q75','iqr'))} | "
                     f"{summary['timing'][variant]['all']['inference_seconds']['median']:.3f} |")
    lines += ["", "Q25·Q75는 25·75백분위수, IQR은 그 차이입니다. 모두 선형 보간을 사용했습니다. 아래는 사진마다 3회 시간의 중앙값을 구한 다음, 같은 사진의 기준512 중앙값과 나눈 10쌍의 비율입니다. 1보다 크면 느리고 작으면 빠릅니다.", "",
              "| 설정 | 사진10쌍 속도비 중앙값 | 1라운드 평균 초 | 2라운드 평균 초 | 3라운드 평균 초 |",
              "|---|---:|---:|---:|---:|"]
    for variant in VARIANTS:
        lines.append(f"| {variant} | {summary['paired_photo_medians'][variant]['ratio']['median']:.3f} | "
                     f"{' | '.join(format(summary['timing'][variant][f'round-{n}'][PRIMARY_TIME]['mean'], '.3f') for n in (1,2,3))} |")
    stable_labels = sum(cell["repeat_labels_identical"] for cell in summary["quality_cells"])
    stable_road = sum(cell["repeat_road_identical"] for cell in summary["quality_cells"])
    lines += ["", "사진과 라운드 순서를 고정하고, 사진·라운드마다 설정 순서를 회전했습니다. 같은 사진·같은 라운드의 30쌍 시간비도 JSON의 paired_timing에 별도로 보관했습니다. 관측 시간을 설명하는 자료이며, 다른 PC·동시 작업·장시간 부하로 일반화하지 않습니다.", "",
              "## 반복과 원자료 검증", "",
              f"사진×설정 50셀 중 3회 19클래스 라벨이 동일한 셀은 {stable_labels}개, 도로 binary가 동일한 셀은 {stable_road}개입니다. "
              "반복이 달라지면 사진별 품질 최솟값·최댓값을 quality_cells.metrics_range에 표시합니다. 같은 결과가 반복됐다는 것은 재현성 확인이며 정확도 개선 자체를 뜻하지 않습니다.",
              f"모델은 {summary['model_loads']}번 로드했고, 로드 시간 {summary['model_load_seconds']:.3f}초는 주시간에 포함하지 않았습니다. "
              "설정별 예열 1회씩은 같은 사전 지정 사진으로 실제 실행하고 별도 보관했으며, 품질과 30회 시간 집계에서 제외했습니다.",
              "155개 예측을 RLE에서 독립 복호화하고 실제 PNG·19클래스 SHA·도로 SHA·TP/FP/FN/TN·기록 지표와 대조했습니다. 원본 RGB/GT/sidecar의 복사 SHA, 실제 전처리 RGB와 float32 텐서 SHA, 네 기존 설정의 EXP12 참조 예측도 확인했습니다. 새896에는 과거 참조가 없으며 3회 반복을 따로 비교했습니다.",
              "제품 코드·카메라·3D 장면·모델 가중치는 변경하지 않았습니다. 현재 5설정은 중간 해상도를 좁혀 보는 부분 탐색이며 모든 가능한 설정을 조사한 것이 아닙니다.", "",
              "## 기존 EXP12 단회 참고", "",
              "이번 반복 실험에서 제외한 native512와 square768의 과거 값입니다. 기존 시간은 모델 계산만 잰 단회 결과의 10사진 평균입니다. 이번 두 구간 합산 중앙값과 직접 섞거나 Pareto 점으로 넣지 않았습니다.",
              "", "| EXP12 설정 | IoU/P/R (%) | 기존 모델 계산 평균 초 |", "|---|---|---:|"]
    for row in summary["previous_single_run_reference"]["excluded_variants"]:
        lines.append(f"| {row['variant_id']} | {metric_text(row['macro'])} | {row['inference_mean_seconds']:.3f} |")
    lines += ["", "## 실제 사진과 그래프", "",
              "GCTV100-2 그림자 ON/OFF와 GCTV59-2 그림자 ON은 새 결과를 보기 전에 정했습니다. 각 패널은 실제 원본과 다섯 설정의 첫 측정 라운드 예측입니다. 모든 5개 카메라도 조건별로 함께 보관했습니다. RGB 편집으로 조건을 만들지 않았습니다.", ""]
    for figure in summary["figures"]:
        lines += [f"![{figure['name']}]({link(figure['path'])})", ""]
    lines += ["## 원자료와 재현", "",
              f"[평가 JSON]({link(output / 'comparison-summary.json')}) · [측정/예열 실행 결과]({link(summary['runner_report']['path'])}) · "
              "[입력·일정](catalog.json) · [평가기](evaluator.py) · [회귀검사](test_evaluator.py)", "",
              "catalog에 기록된 Python으로 evaluator.py를 실행하면 모델 추론 없이 기존 결과를 다시 검산합니다. 기본 출력은 evaluation-attempt-01이며, 재실행할 때 --output으로 새 폴더를 지정해야 합니다. 기존 결과를 덮어쓰지 않습니다.", ""]
    (root / "report.md").write_text("\n".join(lines), encoding="utf-8")


def run(args):
    root = args.experiment_dir.resolve()
    output = args.output.resolve() if args.output else root / "evaluation-attempt-01"
    require(not output.exists(), f"Preserve existing evaluation output: {output}")
    catalog_path, report_path = root / "catalog.json", args.results.resolve() if args.results else root / "attempt-01/results.json"
    catalog, report = read(catalog_path), read(report_path)
    require(catalog["experiment_id"] == report["experiment_id"] == "EXP-20261111-13"
            and report["status"] in ("EVALUATED", "FAILED"), "Wait for the final EXP13 runner report")
    require(len(catalog["cases"]) == 10 and tuple(variant["id"] for variant in catalog["variants"]) == VARIANTS
            and catalog["repeats"] == 3, "Preregistered experiment matrix differs")
    repo = args.repo.resolve()
    reference = load(repo / "data/field/experiments/EXP-20261111-07/evaluate.py", "exp07_metrics")
    helper = load(repo / "data/field/experiments/EXP-20261111-12/evaluate.py", "exp12_verification")
    visual = load(repo / "data/field/experiments/EXP-20261111-08/evaluate.py", "exp08_visual")
    compare, segment = reference.load_tools(repo)
    require(report["integrity_unchanged"] is True and report["runtime_unchanged"] is True, "Recorded runtime/source integrity failed")
    segment.verify_model_files(Path(catalog["model_dir"]))
    sources = helper.load_sources(catalog, compare, segment, reference)
    cases, variants = {case["id"]: case for case in catalog["cases"]}, {v["id"]: v for v in catalog["variants"]}
    previous = {}
    for case in catalog["cases"]:
        require(case["crop_height"] == case["original_height"] == 1080 and case["crop_top"] == 0,
                "EXP13 must use the original full photo")
        require(set(case["references"]) == set(VARIANTS) - {"native-896"}, "Reference settings differ")
        for vid, item in case["references"].items():
            require(sha(item["prediction"]) == item["sha256"] == sha(item["source"]), "Prior prediction copy SHA changed")
            dimensions = case["variant_input_sizes"][vid]
            labels = helper.decode_experiment(read(item["prediction"]), sources[case["id"]]["source"], catalog["expected_model"],
                                               (dimensions["width"], dimensions["height"]), (1024, 576), segment.LABELS)
            require(helper.array_hash(labels) == item["previous_labels_sha256"]
                    and helper.array_hash((labels == 0).astype(np.uint8)) == item["previous_road_sha256"], "Prior raw label SHA differs")
            require(reference.same_metrics(helper.metric_counts(labels, sources[case["id"]]["truth"][1080], reference),
                                           item["previous_metrics"]), "Prior raw counts differ")
            previous[(case["id"], vid)] = labels
    expected = []
    for round_zero in range(3):
        for case_zero, case in enumerate(catalog["cases"]):
            offset = (round_zero + case_zero) % 5
            order = VARIANTS[offset:] + VARIANTS[:offset]
            for position, vid in enumerate(order, 1):
                expected.append((len(expected) + 1, round_zero + 1, case_zero + 1, position, case["id"], vid))
    require(len(report["results"]) == 150 and len(report["warmup_results"]) == 5, "Lost planned measured/warmup slots")
    for row, planned in zip(report["results"], expected, strict=True):
        require(tuple(row[key] for key in ("run_index", "round_index", "case_index", "order_position", "case_id", "variant_id")) == planned
                and row["phase"] == "MEASURED", "Measured schedule differs from preregistration")
    for index, row in enumerate(report["warmup_results"]):
        require(row["phase"] == "WARMUP" and row["warmup_index"] == index + 1 and row["variant_id"] == VARIANTS[index]
                and row["case_id"] == catalog["warmup_case_id"] and row["run_index"] is None and row["round_index"] is None,
                "Warmup schedule differs")
    processor = helper.PreprocessingVerifier(catalog["model_dir"])
    rows, warmups, arrays, seen = [], [], {}, {}
    for row in report["warmup_results"]:
        saved, _ = validate_saved(row, cases[row["case_id"]], variants[row["variant_id"]], catalog, sources, previous, seen,
                                  helper, reference, compare, segment, processor, warmup=True)
        warmups.append(saved)
    for index, row in enumerate(report["results"], 1):
        saved, labels = validate_saved(row, cases[row["case_id"]], variants[row["variant_id"]], catalog, sources, previous, seen,
                                       helper, reference, compare, segment, processor)
        rows.append(saved)
        if labels is not None:
            arrays[row["run_index"]] = labels
        if index % 30 == 0:
            print(f"event=independent_evaluation measured_verified={index} planned=150 warmups_verified=5", flush=True)
    validate_denominators(report, rows, warmups)
    require(sha(catalog["previous_result"]["path"]) == catalog["previous_result"]["sha256"], "EXP12 report SHA differs")
    old = read(catalog["previous_result"]["path"])
    old_references = []
    for vid in ("native-512", "square-768"):
        selected = [row for row in old["results"] if row["crop_height"] == 1080 and row["variant_id"] == vid]
        require(len(selected) == 10 and all(row["status"] == "EVALUATED" for row in selected), "Missing EXP12 single-run references")
        old_references.append({"variant_id": vid, "photo_count": 10, "repeats_per_photo": 1,
                               "macro": {key: float(np.mean([row["metrics"][key] for row in selected])) for key in SCORES},
                               "inference_mean_seconds": float(np.mean([row["inference_seconds"] for row in selected]))})
    count_keys = ("planned_runs", "attempted_runs", "successful_runs", "failed_runs", "not_run_runs",
                  "warmup_planned_runs", "warmup_attempted_runs", "warmup_successful_runs", "warmup_failed_runs", "warmup_not_run_runs",
                  "actual_total_forward_calls", "model_loads", "model_load_seconds")
    summary = {"schema": "firelane-speed-quality-evaluation-v1", "experiment_id": catalog["experiment_id"],
               "status": "EVALUATED" if report["successful_runs"] == 150 and report["warmup_successful_runs"] == 5 else "INCOMPLETE",
               **{key: report[key] for key in count_keys},
               "catalog": {"path": str(catalog_path), "sha256": sha(catalog_path)},
               "runner_report": {"path": str(report_path), "sha256": sha(report_path)},
               "script_sha256": sha(Path(__file__)), "results": rows, "warmups": warmups,
               "execution": {"started_at": report["started_at"], "finished_at": report["finished_at"],
                             **{key + "_kst": datetime.fromisoformat(report[key].replace("Z", "+00:00")).astimezone(
                                 timezone(timedelta(hours=9))).isoformat(timespec="seconds") for key in ("started_at", "finished_at")}},
               "denominator_notes": {"quality": "10 distinct photos, per-photo 3-repeat mean before photo macro",
                                     "timing": "30 measured observations per setting", "warmups": "5 excluded observations"},
               "timing_scopes": report["timing_scopes"], "primary_time": PRIMARY_TIME,
               "previous_single_run_reference": {"source": catalog["previous_result"], "excluded_variants": old_references},
               **summarize(rows, catalog["cases"], reference)}
    summary["comparison_table"] = comparison_rows(summary, catalog)
    output.mkdir(parents=True)
    try:
        summary["figures"] = make_figures(summary, catalog, sources, arrays, output, visual) if summary["status"] == "EVALUATED" else []
        write(output / "comparison-summary.json", summary)
        if summary["status"] == "EVALUATED":
            write_report(summary, root, output)
        else:
            (root / "report.md").write_text(f"# EXP13 미완료\n\n측정 {report['successful_runs']}/150 성공, "
                f"예열 {report['warmup_successful_runs']}/5 성공. 품질 후보를 확정하지 않았습니다. "
                f"[전체 실패 분모와 결과]({Path(os.path.relpath(output / 'comparison-summary.json', root)).as_posix()})\n", encoding="utf-8")
    except Exception:
        (output / "evaluation-failure.log").write_text(traceback.format_exc(), encoding="utf-8")
        raise
    print(json.dumps({"status": summary["status"], "measured": summary["successful_runs"],
                      "warmups": summary["warmup_successful_runs"], "quality_cells": len(summary["quality_cells"]),
                      "figures": len(summary["figures"]), "summary": str(output / "comparison-summary.json")}, ensure_ascii=False), flush=True)


def main():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="backslashreplace")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--experiment-dir", type=Path, default=HERE)
    parser.add_argument("--repo", type=Path, default=HERE.parents[3])
    parser.add_argument("--results", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    try:
        run(args)
    except Exception:
        print("event=evaluation status=FAILED", file=sys.stderr)
        traceback.print_exc()
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
