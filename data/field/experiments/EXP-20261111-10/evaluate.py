"""Independently decode repeated EXP10 predictions; generate diagnostics and report.

No inference. Planned denominators remain 50 per input even when attempts fail.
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
TITLES = {"shadow-on": "투영그림자 있음", "shadow-off": "투영그림자 없음"}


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


def raw_hash(value):
    return hashlib.sha256(np.asarray(value, dtype=np.uint8, order="C").tobytes(order="C")).hexdigest()


def same_number(left, right):
    return left is None and right is None or (
        isinstance(left, (int, float)) and isinstance(right, (int, float))
        and math.isclose(left, right, rel_tol=0, abs_tol=1e-12))


def stats(values):
    values = [float(value) for value in values if value is not None]
    if not values:
        return {"n": 0, "min": None, "max": None, "mean": None, "std": None, "ddof": 0}
    low, high = min(values), max(values)
    return {"n": len(values), "min": low, "max": high,
            "mean": low if low == high else float(np.mean(values)),
            "std": 0.0 if low == high else float(np.std(values, ddof=0)), "ddof": 0}


def differences(labels, other):
    if other is None:
        return {"labels": None, "road": None}
    return {"labels": int(np.count_nonzero(labels != other)),
            "road": int(np.count_nonzero((labels == 0) != (other == 0)))}


def direct_counts(labels, truth):
    require(labels.shape == truth.shape, "Prediction and GT grids differ")
    road = labels == 0
    return {"true_positive": int(np.count_nonzero(road & truth)),
            "false_positive": int(np.count_nonzero(road & ~truth)),
            "false_negative": int(np.count_nonzero(~road & truth)),
            "true_negative": int(np.count_nonzero(~road & ~truth))}


def frequency_summary(counts, observed, planned=49):
    return {"planned_comparisons": planned, "observed_comparisons": observed,
            "unobserved_comparisons": planned - observed,
            "comparison_defined": observed > 0, "width": counts.shape[1], "height": counts.shape[0],
            "pixels": int(counts.size), "pixels_with_any_observed_change": int(np.count_nonzero(counts)),
            "max_observed_changes_at_one_pixel": int(counts.max()),
            "sum_observed_pixel_changes": int(counts.sum()),
            "count_histogram": [int(value) for value in np.bincount(counts.ravel(), minlength=planned + 1)],
            "planned_fraction_definition": "observed_change_count/49; unobserved comparisons are not evidence of no change",
            "observed_fraction_definition": "observed_change_count/observed_comparisons; undefined if observed=0"}


def self_check():
    # Tiny synthetic labels test class-vs-road differences and failure denominators.
    reference = np.array([[0, 1], [2, 0]], dtype=np.uint8)
    changed = np.array([[0, 2], [0, 0]], dtype=np.uint8)
    require(differences(changed, reference) == {"labels": 2, "road": 1},
            "Class and road changes were conflated")
    require(differences(changed, None) == {"labels": None, "road": None},
            "Missing previous success must remain undefined")
    counts = np.asarray(changed != reference, dtype=np.uint16)
    summary = frequency_summary(counts, observed=1)
    require(summary["planned_comparisons"] == 49 and summary["unobserved_comparisons"] == 48
            and summary["pixels_with_any_observed_change"] == 2, "Missing comparisons lost from denominator")
    require(stats([0.5] * 50)["std"] == 0 and stats([0.0, 1.0])["std"] == 0.5, "ddof=0 stats mismatch")
    print("SELF_CHECK_PASS synthetic class/road differences, missing reference, fixed denominator, ddof0", flush=True)


def verify_file_hash(path, expected, segment, message):
    require(segment.sha256_file(Path(path)) == expected, message)


def verify_input(condition, compare, segment, reference):
    for key, source_path in condition["source"].items():
        require(segment.sha256_file(Path(source_path)) == segment.sha256_file(Path(condition["input"][key])),
                f"{condition['id']}: input copy differs from original source {key}")
    paths, expected = condition["input"], condition["expected"]
    verify_file_hash(paths["image"], expected["rgb_sha256"], segment, "Copied RGB differs from catalog")
    verify_file_hash(paths["ground_truth"], expected["gt_sha256"], segment, "Copied GT differs from catalog")
    photo, source = segment.load_photo(Path(paths["image"]))
    photo.close()
    require((source["width"], source["height"]) == (1920, 810), "Expected 1920x810 repeated RGB")
    with Image.open(paths["ground_truth"]) as mask:
        require(mask.mode == "L" and mask.size == (1920, 810)
                and set(np.unique(np.asarray(mask))).issubset({0, 255}), "Expected binary 0/255 crop810 GT")
        truth = np.asarray(mask.resize((1024, 432), Image.Resampling.NEAREST)) == 255
    payload = read_json(paths["baseline_prediction"])
    baseline = compare.decode_prediction(payload, source)
    require(payload["model"] == expected["model"] and baseline.shape == (432, 1024),
            "EXP09 baseline model/output contract differs")
    baseline_metrics = compare.road_metrics(baseline, Path(paths["ground_truth"]), road_value=255)
    require(reference.same_metrics(baseline_metrics, read_json(paths["original_result"])["metrics"]),
            "Preserved EXP09 baseline metrics disagree")
    return source, truth, baseline, baseline_metrics


def evaluate_condition(condition, result_path, output, compare, segment, reference):
    report = read_json(result_path)
    identifier = condition["id"]
    require(report["condition"] == identifier and report["planned_runs"] == 50
            and report["restart_every"] == 10, f"{identifier}: run plan differs from preregistration")
    require(report["status"] in ("EVALUATED", "FAILED"), f"{identifier}: repeat execution is not finished")
    require(report["input"] == condition["input"] and report["expected"] == condition["expected"],
            f"{identifier}: runner input/model differs from catalog")
    require(report.get("numeric_settings_modified") is False, f"{identifier}: numeric runtime settings changed")
    source, truth, baseline, baseline_metrics = verify_input(condition, compare, segment, reference)
    rows = report["results"]
    require(len(rows) == 50 and [row["run_index"] for row in rows] == list(range(1, 51)),
            f"{identifier}: all 50 ordered attempt slots must remain recorded")
    first, previous, last = None, None, None
    frequency = {name: np.zeros((432, 1024), dtype=np.uint16) for name in ("labels", "road")}
    evaluated_rows, successful = [], []
    for row in rows:
        index = row["run_index"]
        require(row["worker_group"] == (index - 1) // 10 + 1, f"{identifier}/{index}: incorrect worker group")
        require(row["status"] in ("EVALUATED", "FAILED", "NOT_RUN"), f"{identifier}/{index}: unfinished attempt")
        base = {"run_index": index, "status": row["status"], "worker_group": row["worker_group"],
                "worker_pid": row.get("worker_pid"), "worker_request_started": row.get("worker_request_started", False)}
        if row["status"] != "EVALUATED":
            base.update(error_type=row.get("error_type"), error=row.get("error"), reason=row.get("reason"),
                        metrics=None, comparison_available=False)
            evaluated_rows.append(base)
            continue
        require(row["worker_request_started"] is True and type(row["worker_pid"]) is int,
                f"{identifier}/{index}: successful output lacks actual worker request/PID")
        verify_file_hash(row["prediction_path"], row["prediction_sha256"], segment,
                         f"{identifier}/{index}: prediction JSON changed")
        payload = read_json(row["prediction_path"])
        labels = compare.decode_prediction(payload, source)
        require(payload["model"] == condition["expected"]["model"] and labels.shape == (432, 1024),
                f"{identifier}/{index}: changed model/source/output")
        label_hash, road_hash = raw_hash(labels), raw_hash(labels == 0)
        require(label_hash == row["labels_sha256"] and road_hash == row["road_sha256"],
                f"{identifier}/{index}: decoded raw-pixel hash mismatch")
        with Image.open(row["labels_path"]) as label_png, Image.open(row["road_path"]) as road_png:
            require(label_png.mode == road_png.mode == "L"
                    and np.array_equal(np.asarray(label_png), labels)
                    and np.array_equal(np.asarray(road_png), ((labels == 0) * 255).astype(np.uint8)),
                    f"{identifier}/{index}: display PNG differs from prediction")
        metrics = compare.road_metrics(labels, Path(condition["input"]["ground_truth"]), road_value=255)
        counts = direct_counts(labels, truth)
        derived = reference.counts_metrics(counts)
        require(all(counts[key] == metrics[key] for key in COUNTS)
                and all(same_number(derived[key], metrics[key]) for key in METRICS),
                f"{identifier}/{index}: independent raw confusion calculation disagrees")
        require(reference.same_metrics(metrics, row["metrics"]), f"{identifier}/{index}: recorded metrics disagree")
        require(same_number(payload["inference_seconds"], row["inference_seconds"]),
                f"{identifier}/{index}: recorded inference time disagrees")
        if first is None:
            first = (index, labels.copy(), metrics)
        require(row["first_success_run_index"] == first[0]
                and row["previous_success_run_index"] == (previous[0] if previous else None),
                f"{identifier}/{index}: success reference indices disagree")
        refs = {"first": first, "previous": previous, "baseline": (None, baseline, baseline_metrics)}
        comparisons = {}
        for name, target in refs.items():
            difference = differences(labels, target[1] if target is not None else None)
            for kind, field in (("labels", "different_label_pixels_vs_"), ("road", "different_road_pixels_vs_")):
                require(row[field + name] == difference[kind], f"{identifier}/{index}: {kind} vs_{name} mismatch")
            if target is None:
                require(row["metric_delta_vs_" + name] is None, "Missing reference must have no metric delta")
                delta = None
            else:
                delta = {key: metrics[key] - target[2][key] if metrics[key] is not None and target[2][key] is not None
                         else None for key in METRICS}
                require(all(same_number(delta[key], row["metric_delta_vs_" + name][key]) for key in METRICS),
                        f"{identifier}/{index}: metric delta vs_{name} mismatch")
            comparisons[name] = {**difference, "metric_delta_fraction": delta}
        if index != first[0]:
            frequency["labels"] += (labels != first[1]).astype(np.uint16)
            frequency["road"] += ((labels == 0) != (first[1] == 0)).astype(np.uint16)
        base.update(metrics=metrics, independent_raw_confusion_counts=counts,
                    prediction_path=row["prediction_path"], prediction_sha256=row["prediction_sha256"],
                    labels_path=row["labels_path"], road_path=row["road_path"],
                    labels_sha256=label_hash, road_sha256=road_hash,
                    first_success_run_index=first[0], previous_success_run_index=previous[0] if previous else None,
                    comparisons=comparisons, inference_seconds=row["inference_seconds"], wall_seconds=row["wall_seconds"],
                    comparison_available=True)
        successful.append(base)
        evaluated_rows.append(base)
        previous = (index, labels.copy(), metrics)
        last = previous
    count = len(successful)
    attempted = sum(row.get("worker_request_started", False) for row in rows)
    failed, not_run = (sum(row["status"] == status for row in rows) for status in ("FAILED", "NOT_RUN"))
    require(report["attempted_runs"] == attempted and report["successful_runs"] == count
            and report["failed_runs"] == failed and report["not_run_runs"] == not_run
            and report["first_success_run_index"] == (first[0] if first else None),
            f"{identifier}: aggregate attempt counts disagree")
    metric_stats = {key: stats([row["metrics"][key] for row in successful]) for key in METRICS}
    for key in METRICS:
        for field in ("n", "min", "max", "mean", "std", "ddof"):
            require(same_number(metric_stats[key][field], report["statistics"]["metrics"][key][field]),
                    f"{identifier}: runner metric statistics disagree")
    comparisons = {}
    for name in ("first", "previous", "baseline"):
        comparable = [row for row in successful if name == "baseline" or row["run_index"] != first[0]]
        comparisons[name] = {
            "planned_comparisons": 50 if name == "baseline" else 49, "observed_comparisons": len(comparable),
            **{kind: {"unchanged_comparisons": sum(row["comparisons"][name][kind] == 0 for row in comparable),
                      "changed_comparisons": sum(row["comparisons"][name][kind] != 0 for row in comparable),
                      "max_changed_pixels": max((row["comparisons"][name][kind] for row in comparable), default=None)}
               for kind in ("labels", "road")}}
    unique_labels = len({row["labels_sha256"] for row in successful})
    unique_road = len({row["road_sha256"] for row in successful})
    require(unique_labels == report["statistics"]["unique_labels_sha256"]
            and unique_road == report["statistics"]["unique_road_sha256"], f"{identifier}: unique-mask counts disagree")
    frequency_outputs = {}
    for kind, values in frequency.items():
        # Raw PNG is integer counts, not a contrast-stretched visualization.
        file = output / f"{identifier}-{kind}-change-counts.png"
        Image.fromarray(values).save(file)
        frequency_outputs[kind] = {**frequency_summary(values, max(count - 1, 0)),
                                   "raw_count_png": str(file), "raw_count_png_sha256": segment.sha256_file(file)}
    worker_groups = [{"worker_group": group, "planned_run_range": [1 + 10 * (group - 1), group * 10],
                      "successful_runs": sum(row["worker_group"] == group for row in successful),
                      "observed_pids": sorted({row["worker_pid"] for row in evaluated_rows
                                              if row["worker_group"] == group and type(row["worker_pid"]) is int})}
                     for group in range(1, 6)]
    integrity = report.get("integrity_unchanged") is True
    unchanged_vs_baseline = count > 0 and all(row["comparisons"]["baseline"]["labels"] == 0
                                             and row["comparisons"]["baseline"]["road"] == 0 for row in successful)
    within_stable = count > 0 and unique_labels == unique_road == 1
    result = {
        "condition": identifier, "title": TITLES[identifier], "runner_report": str(result_path),
        "runner_report_sha256": segment.sha256_file(result_path), "runner_status": report["status"],
        "planned_runs": 50, "attempted_runs": attempted, "successful_runs": count,
        "failed_runs": failed, "not_run_runs": not_run, "success_fraction_of_planned": count / 50,
        "first_success_run_index": first[0] if first else None, "last_success_run_index": last[0] if last else None,
        "run_1_status": rows[0]["status"], "run_50_status": rows[-1]["status"],
        "statistics": {"metrics": metric_stats,
                       "raw_confusion_counts": {key: stats([row["metrics"][key] for row in successful]) for key in COUNTS},
                       "inference_seconds": stats([row["inference_seconds"] for row in successful]),
                       "wall_seconds": stats([row["wall_seconds"] for row in successful]), "ddof": 0,
                       "statistics_denominator": "Successful runs only; planned denominator and failures remain explicit."},
        "unique_labels_masks": unique_labels, "unique_road_masks": unique_road,
        "comparisons": comparisons, "change_frequency": frequency_outputs, "worker_groups": worker_groups,
        "within_successful_runs_all_pixels_identical": within_stable,
        "all_successful_runs_match_EXP09_baseline": unchanged_vs_baseline,
        "runner_integrity_unchanged": integrity,
        "preregistered_zero_change_expectation_met": count == 50 and integrity and within_stable and unchanged_vs_baseline,
        "baseline": {"metrics": baseline_metrics, "labels_sha256": raw_hash(baseline),
                     "road_sha256": raw_hash(baseline == 0),
                     "prediction_sha256": segment.sha256_file(Path(condition["input"]["baseline_prediction"]))},
        "source": {"image": condition["input"]["image"], "ground_truth": condition["input"]["ground_truth"],
                   "rgb_sha256": source["sha256"], "gt_sha256": condition["expected"]["gt_sha256"],
                   "source_size": [1920, 810], "native_mask_size": [1024, 432], "model": condition["expected"]["model"]},
        "fingerprints_before": report.get("fingerprints_before"), "fingerprints_after": report.get("fingerprints_after"),
        "runtime_before": report.get("runtime_before"), "runtime_after": report.get("runtime_after"),
        "results": evaluated_rows}
    panel = {"condition": identifier, "rgb": condition["input"]["image"], "truth": truth,
             "first": first, "last": last, "frequency": frequency, "result": result}
    return result, panel


def error_tile(panel, target, helper):
    if target is None:
        return Image.new("RGB", (640, 270), "#e5e7eb")
    proxy = {"row": {"files": {"cropped_rgb": panel["rgb"]}},
             "truth": {"C": panel["truth"]}, "labels": {"C": target[1]}}
    return helper.error_panel(proxy, "C", (640, 270))


def draw_photos(panels, output, font_path, helper):
    canvas = Image.new("RGB", (1984, 1010), "#f5f7fb")
    draw = ImageDraw.Draw(canvas)
    title, regular, small = (helper.font(font_path, size) for size in (28, 21, 18))
    draw.text((20, 18), "GCTV100-2 · 두 고정 사진의 반복 추론 · 원본과 첫·마지막 성공 결과", font=title, fill="#14213d")
    draw.text((20, 62), "입력 1920×810, 출력 1024×432 · 초록=맞춘 도로(TP), 빨강=과검출(FP), 파랑=놓친 도로(FN).", font=small, fill="#334155")
    draw.text((20, 95), "두 사진은 GIS 기반 합성장면입니다. 같은 오류가 반복되어도 인식 정확도가 좋아졌다는 뜻은 아닙니다.", font=small, fill="#334155")
    for row_index, panel in enumerate(panels):
        result, y = panel["result"], 145 + row_index * 405
        draw.text((20, y), TITLES[panel["condition"]] + " · 실제 반복 입력 RGB", font=regular, fill="#14213d")
        with Image.open(panel["rgb"]) as rgb:
            canvas.paste(rgb.convert("RGB").resize((640, 270), Image.Resampling.LANCZOS), (20, y + 80))
        for x, label, target in ((672, "첫 성공", panel["first"]), (1324, "마지막 성공", panel["last"])):
            if target is None:
                draw.text((x, y), label + " 없음 · 결과 미계산", font=regular, fill="#14213d")
            else:
                index, _labels, metrics = target
                draw.text((x, y), f"{label} {index}회 · IoU {helper.percent(metrics['iou'])}", font=regular, fill="#14213d")
                draw.text((x, y + 35), f"정밀도 {helper.percent(metrics['precision'])} · 재현율 {helper.percent(metrics['recall'])}",
                          font=small, fill="#334155")
            canvas.paste(error_tile(panel, target, helper), (x, y + 80))
        draw.text((20, y + 365), f"성공 {result['successful_runs']}/50 · 실패 {result['failed_runs']} · 미실행 {result['not_run_runs']} · "
                  f"계획 1회 상태 {result['run_1_status']} / 50회 상태 {result['run_50_status']}", font=small, fill="#334155")
    draw.text((20, 970), "각 조건의 첫 성공과 마지막 성공을 표시했습니다. 실패한 시도의 결과를 성공 이미지로 대체하지 않습니다.", font=small, fill="#334155")
    canvas.save(output)


def frequency_rgb(values):
    colored = np.full((*values.shape, 3), (229, 231, 235), dtype=np.uint8)
    positive = values > 0
    fraction = (values.astype(np.float64) - 1).clip(0, 48) / 48
    low, high = np.array((255, 211, 55)), np.array((127, 35, 163))
    color = low + fraction[..., None] * (high - low)
    colored[positive] = color[positive].astype(np.uint8)
    return Image.fromarray(colored)


def draw_frequency(panel, output, font_path, helper):
    result = panel["result"]
    canvas = Image.new("RGB", (1324, 635), "#f5f7fb")
    draw = ImageDraw.Draw(canvas)
    title, regular, small = (helper.font(font_path, size) for size in (27, 21, 18))
    first = result["first_success_run_index"]
    draw.text((20, 18), TITLES[panel["condition"]] + " · 첫 성공 대비 반복 변경 픽셀", font=title, fill="#14213d")
    draw.text((20, 60), f"기준: 실제 첫 성공 {first if first else '없음'}회 · 성공 {result['successful_runs']}/50 · "
              f"관측 비교 {max(result['successful_runs'] - 1, 0)}/계획 49회", font=regular, fill="#14213d")
    draw.text((20, 96), "19클래스 변경과 도로/비도로 변경을 따로 셉니다. 아래 색은 변화 빈도이며 TP/FP/FN 오류색이 아닙니다.",
              font=small, fill="#334155")
    for x, kind, name in ((20, "labels", "전체 19클래스 label"), (672, "road", "도로 / 비도로 이진 mask")):
        summary = result["change_frequency"][kind]
        draw.text((x, 142), name, font=regular, fill="#14213d")
        draw.text((x, 178), f"관측변경 {summary['pixels_with_any_observed_change']:,}픽셀 · 최대 "
                  f"{summary['max_observed_changes_at_one_pixel']}/49회", font=small, fill="#334155")
        tile = frequency_rgb(panel["frequency"][kind]).resize((640, 270), Image.Resampling.NEAREST)
        canvas.paste(tile, (x, 215))
    draw.rectangle((20, 514, 48, 536), fill="#e5e7eb")
    draw.text((57, 512), "0회", font=small, fill="#334155")
    for step in range(1, 50):
        color = frequency_rgb(np.array([[step]], dtype=np.uint16)).getpixel((0, 0))
        x = 180 + (step - 1) * 11
        draw.rectangle((x, 514, x + 10, 536), fill=color)
    draw.text((180, 544), "1회", font=small, fill="#334155")
    draw.text((670, 544), "49회", font=small, fill="#334155")
    draw.text((20, 580), "0변경이어도 범례를 고정합니다. 실패·미실행은 변화 0의 증거가 아니며, 실제 관측 비교 수를 함께 확인해야 합니다.",
              font=small, fill="#334155")
    canvas.save(output)


def draw_traces(panels, output, font_path, helper):
    canvas = Image.new("RGB", (1550, 1050), "#f5f7fb")
    draw = ImageDraw.Draw(canvas)
    title, regular, small = (helper.font(font_path, size) for size in (28, 21, 17))
    draw.text((24, 18), "각 사진 50회 반복 · 실제 성공 결과의 도로 인식 지표", font=title, fill="#14213d")
    draw.text((24, 61), "세로축 0~100% 고정 · 점선은 10회 단위 worker 그룹 경계 · 실패/미실행은 선을 연결하지 않습니다.",
              font=small, fill="#334155")
    colors = {"iou": "#1557c0", "precision": "#18824a", "recall": "#c06b05"}
    for x, key, label in ((25, "iou", "IoU"), (210, "precision", "정밀도"), (430, "recall", "재현율")):
        draw.line((x, 103, x + 42, 103), fill=colors[key], width=4)
        draw.text((x + 52, 91), label, font=regular, fill="#14213d")
    for position, panel in enumerate(panels):
        top = 180 + position * 420
        left, right, bottom = 90, 1490, top + 295
        draw.text((24, top - 43), TITLES[panel["condition"]], font=regular, fill="#14213d")
        for value in range(0, 101, 20):
            y = bottom - 295 * value / 100
            draw.line((left, y, right, y), fill="#d7deea", width=1)
            draw.text((29, y - 10), f"{value}%", font=small, fill="#334155")
        for index in (1, 10, 20, 30, 40, 50):
            x = left + (right - left) * (index - 1) / 49
            draw.text((x - 9, bottom + 12), str(index), font=small, fill="#334155")
        for boundary in (10.5, 20.5, 30.5, 40.5):
            x = left + (right - left) * (boundary - 1) / 49
            for y in range(top, bottom, 14):
                draw.line((x, y, x, min(y + 7, bottom)), fill="#8794a8", width=1)
        for key, color in colors.items():
            previous = None
            for row in panel["result"]["results"]:
                if row["status"] != "EVALUATED" or row["metrics"][key] is None:
                    previous = None
                    continue
                point = (left + (right - left) * (row["run_index"] - 1) / 49,
                         bottom - 295 * row["metrics"][key])
                if previous is not None:
                    draw.line((*previous, *point), fill=color, width=3)
                draw.ellipse((point[0] - 2, point[1] - 2, point[0] + 2, point[1] + 2), fill=color)
                previous = point
        draw.text((left, bottom + 45), "반복 회차 (1~50) · 일직선은 관측된 지표가 같다는 뜻이며 높은 정확도의 증거는 아닙니다.",
                  font=small, fill="#334155")
    draw.text((24, 1010), "통계는 성공한 시도만 사용하고, 실패·미실행을 포함한 계획 분모는 조건별 50으로 유지합니다.", font=small, fill="#334155")
    canvas.save(output)


def draw_summary(panels, output, font_path, helper):
    canvas = Image.new("RGB", (1690, 915), "#f5f7fb")
    draw = ImageDraw.Draw(canvas)
    title, regular, small = (helper.font(font_path, size) for size in (28, 21, 18))
    draw.text((24, 18), "고정 사진 2장 × 각 50회 · 재현성과 정확도 요약", font=title, fill="#14213d")
    draw.text((24, 61), "아래 평균·표준편차는 같은 사진의 반복 결과입니다. 독립 사진 100장의 정확도 평균이 아닙니다.", font=small, fill="#334155")
    for index, panel in enumerate(panels):
        result, y = panel["result"], 115 + index * 355
        draw.text((24, y), f"{TITLES[panel['condition']]} · 성공 {result['successful_runs']}/50 · 실패 {result['failed_runs']} · "
                  f"미실행 {result['not_run_runs']}", font=regular, fill="#14213d")
        draw.text((24, y + 38), f"고유 19클래스 mask {result['unique_labels_masks']}개 · 고유 도로 mask {result['unique_road_masks']}개 · "
                  f"첫 성공 대비 유효 비교 {max(result['successful_runs'] - 1, 0)}/49회", font=small, fill="#334155")
        for x, label in ((24, "지표"), (300, "최소"), (570, "평균"), (840, "최대"), (1110, "표준편차(%p, ddof=0)"), (1510, "성공 표본수")):
            draw.text((x, y + 86), label, font=small, fill="#334155")
        for row_number, (key, label) in enumerate((("iou", "IoU"), ("precision", "정밀도"), ("recall", "재현율"))):
            line_y, value = y + 125 + row_number * 48, result["statistics"]["metrics"][key]
            draw.text((24, line_y), label, font=regular, fill="#14213d")
            for x, field in ((300, "min"), (570, "mean"), (840, "max")):
                draw.text((x, line_y), helper.percent(value[field]), font=regular, fill="#14213d")
            text = "정의 불가" if value["std"] is None else f"{value['std'] * 100:.8f}"
            draw.text((1110, line_y), text, font=regular, fill="#14213d")
            draw.text((1510, line_y), str(value["n"]), font=regular, fill="#14213d")
    draw.text((24, 852), "정확도는 정답 GT와의 일치, 재현성은 반복 예측끼리의 일치입니다. 예측이 같아도 과검출·누락이 그대로 남을 수 있습니다.",
              font=small, fill="#334155")
    canvas.save(output)


def relative_link(path, report_path):
    return os.path.relpath(Path(path), Path(report_path).parent).replace("\\", "/")


def number(value, decimals=6):
    return "정의 불가" if value is None else f"{value:.{decimals}f}"


def render_report(summary, output, report_path, helper):
    conditions = summary["conditions"]
    total = summary["totals"]
    complete = summary["preregistered_zero_change_expectation_met"]
    lines = ["# 같은 810픽셀 사진 100회 반복 검증", "",
             f"- 실험: {summary['experiment_id']}",
             "- 대상: GCTV100-2의 그림자 있음/없음 사진 2장. 두 사진 모두 벽·맨홀 없음.",
             "- 방법: 사진마다 50회, 총 100회 계획. 10회마다 worker를 새로 시작하는 5개 그룹/조건.",
             "- 입력 1920×810 → 기존 512×512 전처리 → 1024×432 예측·채점. 기존 CPU·고정 B2 모델 사용.", "",
             "## 결과", ""]
    if complete:
        lines.append("두 사진 모두 50/50회 성공했습니다. 각 사진 안에서 19클래스 예측과 도로 이진 예측이 매회 완전히 같았고, 보관한 EXP09 예측과도 같았습니다. 사전에 정한 ‘변경 픽셀 0’ 기대값을 만족했습니다.")
    else:
        lines.append(f"계획 100회 중 실제 요청 {total['attempted_runs']}회, 성공 {total['successful_runs']}회, 실패 {total['failed_runs']}회, 미실행 {total['not_run_runs']}회입니다. 성공 수·무결성·픽셀 변경을 함께 보았을 때 사전 기대값 전체를 충족하지 못했습니다. 아래 조건별 결과와 실패 기록을 확인해야 합니다.")
    lines += ["", "**이 결과는 같은 입력에 대한 실행 재현성 검증입니다. 인식 정확도가 향상됐다는 뜻이 아니며, 독립된 사진 100장을 검증한 것도 아닙니다.**",
              "", "| 조건 | 실제 요청/계획 | 성공/계획 | 실패 | 미실행 | 고유 19클래스 mask | 고유 도로 mask | 기존09와 모두 일치 |",
              "|---|---:|---:|---:|---:|---:|---:|---|"]
    for result in conditions.values():
        lines.append(f"| {result['title']} | {result['attempted_runs']}/50 | {result['successful_runs']}/50 | "
                     f"{result['failed_runs']} | {result['not_run_runs']} | {result['unique_labels_masks']} | "
                     f"{result['unique_road_masks']} | {'예' if result['all_successful_runs_match_EXP09_baseline'] else '아니오/미계산'} |")
    lines += ["", "## 실제 입력과 첫·마지막 성공 결과", "",
              f"![원본과 첫·마지막 성공 오류]({relative_link(output / 'two-inputs-first-last-errors.png', report_path)})", "",
              "그림의 초록은 맞춘 도로, 빨강은 비도로를 도로로 본 과검출, 파랑은 놓친 도로입니다. 실제 성공 회차를 표시했으며, 계획 1회 또는 50회가 실패한 경우 성공한 결과로 그 실패를 대체하지 않습니다.", "",
              "## 인식 정확도: 새로 실행한 성공 결과의 통계", "",
              "| 조건 | 지표 | 최소(%) | 평균(%) | 최대(%) | 표준편차(%p, ddof=0) | 성공 표본수 |",
              "|---|---|---:|---:|---:|---:|---:|"]
    for result in conditions.values():
        for key, label in (("iou", "IoU"), ("precision", "정밀도"), ("recall", "재현율")):
            value = result["statistics"]["metrics"][key]
            scaled = [number(value[field] * 100 if value[field] is not None else None, 6) for field in ("min", "mean", "max", "std")]
            lines.append(f"| {result['title']} | {label} | {' | '.join(scaled)} | {value['n']} |")
    lines += ["", "재현율은 실제 도로 중 찾아낸 비율, 정밀도는 도로로 예측한 픽셀 중 맞은 비율입니다. 통계는 성공한 시도만 사용하며 실패를 0점 또는 변화 없음으로 채우지 않습니다.",
              "", "| 조건 | TP 최소~최대 | FP 최소~최대 | FN 최소~최대 | TN 최소~최대 |", "|---|---:|---:|---:|---:|"]
    for result in conditions.values():
        ranges = []
        for key in COUNTS:
            value = result["statistics"]["raw_confusion_counts"][key]
            ranges.append("미계산" if value["min"] is None else f"{int(value['min']):,}~{int(value['max']):,}")
        lines.append(f"| {result['title']} | {' | '.join(ranges)} |")
    lines += ["", f"![반복별 지표]({relative_link(output / 'metrics-over-50-runs.png', report_path)})", "",
              "## 반복 예측의 재현성", "",
              "| 조건 | 비교 기준 | 유효/계획 비교 | 19클래스 변경이 있던 비교 | 도로 변경이 있던 비교 | 최대 변경 픽셀(19클래스/도로) |",
              "|---|---|---:|---:|---:|---:|"]
    for result in conditions.values():
        for key, label in (("first", "첫 성공"), ("previous", "직전 성공"), ("baseline", "기존 EXP09")):
            comparison = result["comparisons"][key]
            maxima = "/".join(str(comparison[kind]["max_changed_pixels"]) if comparison[kind]["max_changed_pixels"] is not None else "미계산"
                              for kind in ("labels", "road"))
            lines.append(f"| {result['title']} | {label} | {comparison['observed_comparisons']}/{comparison['planned_comparisons']} | "
                         f"{comparison['labels']['changed_comparisons']} | {comparison['road']['changed_comparisons']} | {maxima} |")
    lines += ["", "첫 성공의 자기 비교는 유효 쌍에서 제외했습니다. 성공 N회면 첫 성공·직전 성공과 비교할 유효 쌍은 N−1개, 기존 EXP09와는 N개입니다. 각 조건의 고유 mask 수를 별도로 셌고 그림자 ON/OFF 두 조건을 섞지 않았습니다.",
              "", "예측 JSON의 SHA에는 실행 시간 차이도 반영됩니다. 재현성은 복호화한 19클래스 uint8 C-order 픽셀과 도로 여부 uint8 0/1 C-order 픽셀의 SHA 및 실제 픽셀 비교로 확인했습니다.", ""]
    for identifier, result in conditions.items():
        lines += [f"### {result['title']} 변경 빈도", "",
                  f"![변경 빈도]({relative_link(output / (identifier + '-change-frequency.png'), report_path)})", ""]
    lines += ["변경 빈도는 각 조건의 첫 성공 대비 나머지 계획 49회에서 관측된 변경 횟수입니다. 실제 관측 비교 수를 함께 기록했습니다. 실패·미실행은 변화 0으로 간주하지 않습니다. 모든 값이 0이어도 0~49 범례를 고정했고, 원시 정수 횟수 PNG도 보관했습니다.", "",
              "## 실행 조건과 검증 범위", "",
              "- 성공 결과마다 새 예측 JSON을 독립 복호화하고, 입력/모델/예측/PNG/SHA 및 TP·FP·FN·TN을 다시 확인했습니다.",
              "- worker 재사용은 import 재사용입니다. 실행기는 매 요청마다 기존 모델 검증·로드·CPU forward 경로를 호출하며, seed·deterministic·thread 설정을 추가하지 않았습니다.",
              "- 표준편차는 모집단 방식 ddof=0입니다. 표본 수는 독립 사진 수가 아니라 같은 사진의 성공 반복 횟수입니다.",
              f"- 시작 시 기록한 제품/도구 {len(summary['product_source_hashes']['before'])}개 파일의 평가 시점 SHA 일치: "
              f"{'예' if summary['product_source_hashes']['unchanged'] else '아니오 — JSON의 변경 목록 확인'}.",
              "- 원격 작업은 조회 범위로 제한한 사전 등록을 따르며, 이 평가기는 원격 전송·수정·배포를 수행하지 않습니다.",
              "- 합성 튜닝 사진 2장, 동일 PC·CPU·소프트웨어·고정 모델에서의 관측입니다. 현장 정확도·도로폭·통행 가능 여부나 다른 장비에서의 재현성을 증명하지 않습니다.", "",
              "## 증거 파일", "",
              f"- [기계가 읽는 전체 검증 결과]({relative_link(output / 'comparison-summary.json', report_path)})",
              f"- [실행 검증 로그]({relative_link(output / 'evaluation-events.log', report_path)})",
              f"- [요약표 그림]({relative_link(output / 'repeat-summary-table.png', report_path)})",
              "- [사전 등록](inputs.md), [입력 목록](catalog.json), [반복 실행기](repeat.py), [평가기](evaluate.py)",
              "- [그림자 있음 원시 50회 결과](shadow-on/attempt-01/results.json)",
              "- [그림자 없음 원시 50회 결과](shadow-off/attempt-01/results.json)", "",
              "이 보고서는 실제 반복 결과를 읽어 생성했습니다. 기존 EXP09 결과는 대조 기준이며 새 100회 결과를 대신하지 않습니다.", ""]
    Path(report_path).write_text("\n".join(lines), encoding="utf-8", newline="\n")


def main():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    here = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=here.parents[3])
    parser.add_argument("--catalog", type=Path, default=here / "catalog.json")
    parser.add_argument("--results-root", type=Path, default=here)
    parser.add_argument("--attempt", default="attempt-01")
    parser.add_argument("--reference-evaluator", type=Path, default=here.parent / "EXP-20261111-07/evaluate.py")
    parser.add_argument("--visual-helper", type=Path, default=here.parent / "EXP-20261111-08/evaluate.py")
    parser.add_argument("--product-before", type=Path, default=here / "product-before.json")
    parser.add_argument("--output", type=Path, default=here / "evaluation-attempt-01")
    parser.add_argument("--report", type=Path, default=here / "report.md")
    parser.add_argument("--font", type=Path, default=Path("C:/Windows/Fonts/malgun.ttf"))
    parser.add_argument("--self-check", action="store_true")
    args = parser.parse_args()
    if args.self_check:
        self_check()
        return 0
    require(args.output.resolve().is_relative_to(here) and args.output.resolve() != here,
            "Evaluation output must stay in a new EXP10 subdirectory")
    require(args.report.resolve().is_relative_to(here) and not args.report.exists(),
            "Human report must be a new file inside EXP10")
    args.output, args.report = args.output.resolve(), args.report.resolve()
    args.output.mkdir(parents=True, exist_ok=False)
    summary = {"experiment_id": "EXP-20261111-10", "status": "RUNNING",
               "new_inference_runs_by_evaluator": 0, "independent_input_images": 2,
               "planned_runs_per_input": 50, "conditions": {}, "logging_errors": [],
               "evaluation_method": "Decode every new prediction independently; direct confusion counts and production road_metrics cross-check.",
               "limitations": ["Repeated inputs measure execution repeatability, not improved accuracy.",
                               "Two synthetic input images at one camera, not 100 independent photographs.",
                               "Class/road repeatability is assessed within each condition, never by mixing shadow conditions.",
                               "Failures stay in the planned denominator and are never counted as unchanged predictions."]}

    def save():
        write_json(args.output / "comparison-summary.json", summary)

    def event(name, **fields):
        line = "event=" + name + " " + " ".join(f"{key}={json.dumps(value, ensure_ascii=False)}" for key, value in fields.items())
        try:
            with (args.output / "evaluation-events.log").open("a", encoding="utf-8") as log:
                log.write(line.rstrip() + "\n")
        except OSError as error:
            summary["logging_errors"].append(str(error))
        try:
            print(line, flush=True)
        except (OSError, UnicodeError):
            pass

    try:
        reference = load_module(args.reference_evaluator, "exp10_reference07")
        helper = load_module(args.visual_helper, "exp10_visual08")
        compare, segment = reference.load_tools(args.repo)
        catalog = read_json(args.catalog)
        require(catalog["experiment_id"] == summary["experiment_id"]
                and catalog["planned_runs_per_condition"] == 50 and catalog["restart_every"] == 10
                and {condition["id"] for condition in catalog["conditions"]} == set(TITLES)
                and len(catalog["conditions"]) == 2, "Expected two preregistered conditions, 50 runs each")
        summary["catalog"] = str(args.catalog.resolve())
        summary["catalog_sha256"] = segment.sha256_file(args.catalog)
        summary["code"] = {str(path.resolve()): segment.sha256_file(path) for path in (
            Path(__file__), args.reference_evaluator, args.visual_helper, Path(compare.__file__), Path(segment.__file__))}
        self_check()
        event("SELF_CHECK", status="PASS", data_kind="TINY_SYNTHETIC_NOT_INFERENCE")
        before = read_json(args.product_before)["source_sha256"]
        current = {path: segment.sha256_file(args.repo / path) for path in before}
        summary["product_source_hashes"] = {
            "before": before, "at_evaluation": current, "unchanged": current == before,
            "changed_paths": [path for path in before if before[path] != current[path]],
            "before_manifest": str(args.product_before.resolve()),
            "before_manifest_sha256": segment.sha256_file(args.product_before)}
        panels, fingerprint_cache = [], {}
        for condition in catalog["conditions"]:
            result_path = (args.results_root / condition["id"] / args.attempt / "results.json").resolve()
            result, panel = evaluate_condition(condition, result_path, args.output, compare, segment, reference)
            before_fp, after_fp = result["fingerprints_before"], result["fingerprints_after"]
            independently_unchanged = before_fp == after_fp and result["runtime_before"] == result["runtime_after"]
            require(result["runner_integrity_unchanged"] == independently_unchanged,
                    f"{condition['id']}: runner integrity flag disagrees with stored evidence")
            for path, expected in (after_fp or {}).items():
                if path not in fingerprint_cache:
                    fingerprint_cache[path] = segment.sha256_file(Path(path))
                require(fingerprint_cache[path] == expected, f"{condition['id']}: watched input/model/code changed after the run: {path}")
            result["watched_fingerprints_revalidated_at_evaluation"] = True
            summary["conditions"][condition["id"]] = result
            panels.append(panel)
            save()
            event("CONDITION_REDECODED", condition=condition["id"], successful=result["successful_runs"],
                  failed=result["failed_runs"], not_run=result["not_run_runs"],
                  unique_labels=result["unique_labels_masks"], unique_road=result["unique_road_masks"])
        require(panels[0]["result"]["source"]["gt_sha256"] == panels[1]["result"]["source"]["gt_sha256"]
                and np.array_equal(panels[0]["truth"], panels[1]["truth"]), "The two shadow conditions must use identical GT")
        summary["input_pair_GT_identical"] = True
        summary["totals"] = {key: sum(result[key] for result in summary["conditions"].values())
                             for key in ("planned_runs", "attempted_runs", "successful_runs", "failed_runs", "not_run_runs")}
        require(summary["totals"]["successful_runs"] + summary["totals"]["failed_runs"]
                + summary["totals"]["not_run_runs"] == 100, "The fixed 100-attempt denominator was lost")
        summary["preregistered_zero_change_expectation_met"] = summary["product_source_hashes"]["unchanged"] and all(
            result["preregistered_zero_change_expectation_met"] for result in summary["conditions"].values())
        figures = []

        def add_figure(name):
            figures.append({"file": name, "sha256": segment.sha256_file(args.output / name)})

        name = "two-inputs-first-last-errors.png"
        draw_photos(panels, args.output / name, args.font, helper)
        add_figure(name)
        for panel in panels:
            name = panel["condition"] + "-change-frequency.png"
            draw_frequency(panel, args.output / name, args.font, helper)
            add_figure(name)
        name = "metrics-over-50-runs.png"
        draw_traces(panels, args.output / name, args.font, helper)
        add_figure(name)
        name = "repeat-summary-table.png"
        draw_summary(panels, args.output / name, args.font, helper)
        add_figure(name)
        summary.update(status="EVALUATED", figures=figures)
        render_report(summary, args.output, args.report, helper)
        summary["human_report"] = str(args.report)
        summary["human_report_sha256"] = segment.sha256_file(args.report)
        event("EVALUATION_FINISHED", status="EVALUATED", planned=100, successful=summary["totals"]["successful_runs"],
              expectation_met=summary["preregistered_zero_change_expectation_met"], figures=len(figures))
    except Exception as error:
        summary.update(status="FAILED", error_type=type(error).__name__, error=str(error))
        (args.output / "failure.log").write_text(traceback.format_exc(), encoding="utf-8")
        event("EVALUATION_FAILED", error_type=type(error).__name__, error=str(error))
    save()
    print(json.dumps({"status": summary["status"], "summary": str(args.output / "comparison-summary.json"),
                      "report": summary.get("human_report")}, ensure_ascii=False), flush=True)
    return 0 if summary["status"] == "EVALUATED" else 1


if __name__ == "__main__":
    raise SystemExit(main())
