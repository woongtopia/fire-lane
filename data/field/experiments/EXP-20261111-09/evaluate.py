"""Compare recorded full, bottom-810 and bottom-540 predictions on identical areas.

No model inference. Existing EXP08 sources stay unchanged; output is confined to EXP09.
"""
from __future__ import annotations

import argparse
import copy
import importlib.util
import itertools
import json
import sys
import traceback
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

METHODS = {
    "F1080": "FULL_INPUT_FULL_1080_EVALUATION",
    "F810": "FULL_INPUT_BOTTOM_810_EVALUATION",
    "C810": "BOTTOM_810_INPUT_BOTTOM_810_EVALUATION",
    "F540": "FULL_INPUT_BOTTOM_540_EVALUATION",
    "C810on540": "BOTTOM_810_INPUT_BOTTOM_540_EVALUATION",
    "C540": "BOTTOM_540_INPUT_BOTTOM_540_EVALUATION"}
COMPARISONS = {"same_810_full_to_crop810": ("F810", "C810"),
               "same_540_full_to_crop810": ("F540", "C810on540"),
               "same_540_crop810_to_crop540": ("C810on540", "C540"),
               "same_540_full_to_crop540": ("F540", "C540")}
METRICS = ("iou", "precision", "recall")
COUNTS = ("true_positive", "false_positive", "false_negative", "true_negative")
FACTORS = ("shadows", "walls", "manholes")


def require(value, message):
    if not value:
        raise ValueError(message)


def load_module(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def self_check():
    # Synthetic coordinate ruler only; not an AI performance result.
    rows = np.broadcast_to(np.arange(1080, dtype=np.int32)[:, None], (1080, 1920)).copy()
    original = Image.fromarray(rows)
    full = np.asarray(original.resize((1024, 576), Image.Resampling.NEAREST))
    crop810 = np.asarray(original.crop((0, 270, 1920, 1080)).resize((1024, 432), Image.Resampling.NEAREST))
    crop540 = np.asarray(original.crop((0, 540, 1920, 1080)).resize((1024, 288), Image.Resampling.NEAREST))
    require(np.array_equal(full[144:], crop810), "810 GT coordinate alignment failed")
    require(np.array_equal(full[288:], crop810[144:]) and np.array_equal(crop810[144:], crop540),
            "540 GT coordinate alignment failed")
    print("SELF_CHECK_PASS synthetic row-coordinate ruler: full[144:]=810; full[288:]=810[144:]=540", flush=True)


def aggregate(rows, reference):
    values = {}
    for method in METHODS:
        metrics = [row[method] for row in rows]
        macro = {key: float(np.mean([m[key] for m in metrics if m[key] is not None]))
                 if any(m[key] is not None for m in metrics) else None for key in METRICS}
        macro.update(photo_count=len(rows), valid_photo_counts={
            key: sum(m[key] is not None for m in metrics) for key in METRICS})
        values[method] = {"macro": macro, "pooled": reference.counts_metrics(
            {key: sum(m[key] for m in metrics) for key in COUNTS})}
    return values


def deltas(row, helper):
    return {name: {key: helper.difference(row[before][key], row[after][key]) for key in METRICS}
            for name, (before, after) in COMPARISONS.items()}


def verify_hash(path, expected, segment, message):
    require(segment.sha256_file(Path(path)) == expected, message)


def validate_old_condition(condition, saved, helper, reference, compare, segment):
    for key in ("full_report", "crop_report"):
        verify_hash(saved[key], saved[key + "_sha256"], segment, f"{condition}: recorded {key} changed")
    fresh, _ = reference.evaluate_condition(Path(saved["full_report"]), Path(saved["crop_report"]), compare, segment)
    require(fresh["full_model"] == saved["full_model"], f"{condition}: recorded model changed")
    fresh_by_camera = {row["camera"]: row for row in fresh["rows"]}
    require(len(saved["rows"]) == len(fresh_by_camera) == 5, f"{condition}: recorded five-camera set changed")
    for previous in saved["rows"]:
        current = fresh_by_camera[previous["camera"]]
        require(current["validation"] == previous["validation"], f"{condition}: recorded source/prediction hashes changed")
        require(current["files"] == previous["files"], f"{condition}: recorded file paths changed")
        require(all(reference.same_metrics(current[method], previous[method]) for method in ("A", "B", "C")),
                f"{condition}: recorded stored metrics changed")
    return fresh, {row["camera"]: helper.state_for_row(row, compare, reference) for row in fresh["rows"]}


def condition_title(condition):
    return " · ".join(label + (" 있음" if condition[key] else " 없음") for key, label in (
        ("shadows", "그림자"), ("walls", "흰벽"), ("manholes", "맨홀")))


def load_catalog(path, repo, reference):
    catalog = reference.read_json(path)
    require(isinstance(catalog, list) and len(catalog) == 8, "Catalog must contain all eight factor combinations")
    require(len({item["id"] for item in catalog}) == 8, "Catalog condition IDs must be unique")
    require(all(all(type(item[factor]) is bool for factor in FACTORS) for item in catalog),
            "Catalog shadow/wall/manhole flags must be booleans")
    require({tuple(item[factor] for factor in FACTORS) for item in catalog}
            == set(itertools.product((False, True), repeat=3)), "Catalog does not cover the full 2x2x2 design")
    for item in catalog:
        for key in ("captures_root", "full_report", "crop540_report", "crop810_report"):
            candidate = Path(item[key]).expanduser()
            item[key] = str((candidate if candidate.is_absolute() else repo / candidate).resolve())
    return catalog


def validate_catalog_condition(item, states, helper):
    for camera, state in states.items():
        capture = state["capture"]
        shadow = capture["conditions"]["lighting"]["time_of_day"]["shadow"]
        require(shadow["enabled"] is item["shadows"]
                and shadow.get("requested_enabled", True) is item["shadows"],
                f"{item['id']}/{camera}: shadow flag disagrees with catalog")
        walls = capture["conditions"]["roadside_walls"]
        if item["walls"]:
            require(isinstance(walls, dict) and walls.get("color", "").lower() == "#ffffff"
                    and walls.get("height_m") == 10 and walls.get("road_width_lt_m") == 6
                    and walls.get("surface", {}).get("pattern") == "UNIFORM_NO_TEXTURE",
                    f"{item['id']}/{camera}: white-wall contract differs")
        else:
            require(walls is None, f"{item['id']}/{camera}: unexpected wall geometry")
        require(("manholes" in (capture["appearance_revision"] or "")) is item["manholes"],
                f"{item['id']}/{camera}: manhole appearance revision disagrees with catalog")
        # Full predictions may reuse byte-identical old captures. The current crop540
        # provenance is the source identity, while its containing directory may differ.
        require(Path(capture["sidecar"]).is_relative_to(Path(item["captures_root"])),
                f"{item['id']}/{camera}: crop540 source is outside catalog captures_root")


def evaluate_810_condition(condition, old_result, old_states, crop_report_path, helper, reference, compare, segment):
    crop_report = reference.read_json(crop_report_path)
    require(crop_report["status"] == "EVALUATED"
            and crop_report["method"] == "BOTTOM_810_CROP_BEFORE_INFERENCE",
            f"{condition}: completed bottom-810 report required")
    require(crop_report["condition"] == condition, f"{condition}: report condition label differs")
    new_rows = {reference.capture_key(row["capture"]): row for row in crop_report["results"]}
    require(len(crop_report["results"]) == len(new_rows) == 5 and set(new_rows) == set(reference.CAMERAS),
            f"{condition}: expected five unique preregistered cameras")
    old_model = old_result["full_model"]
    for key in ("id", "revision", "weights_sha256", "device"):
        require(crop_report["model"][key] == old_model[key], f"{condition}: changed 810 model {key}")
    require(crop_report["model"]["preprocessing_size"] == [512, 512], f"{condition}: changed preprocessing size")
    rows, states = [], {}
    for camera in reference.CAMERAS:
        source_row, old = new_rows[camera], old_states[camera]
        require(source_row["status"] == "EVALUATED", f"{condition}/{camera}: missing 810 inference")
        provenance = source_row["crop_provenance"]
        require(provenance["method"] == "BOTTOM_810_CROP_BEFORE_INFERENCE"
                and provenance["crop_box_xyxy"] == [0, 270, 1920, 1080]
                and provenance["offset_from_original_px"] == [0, 270]
                and provenance["model_preprocessing_size"] == [512, 512]
                and provenance["native_prediction_size"] == [1024, 432]
                and provenance["prediction_road_train_id"] == 0
                and provenance["ground_truth_evaluation_resampling"] == "NEAREST_TO_NATIVE_PREDICTION_SIZE",
                f"{condition}/{camera}: unexpected 810 coordinate/model contract")
        original = compare.load_capture(Path(provenance["original"]["sidecar"]))
        require(original["source"] == provenance["original"]["source"] == old["capture"]["source"]
                and original["sidecar_sha256"] == provenance["original"]["sidecar_sha256"]
                and original["road_mask"]["sha256"] == provenance["original"]["road_mask"]["sha256"]
                == old["capture"]["road_mask"]["sha256"]
                and original["conditions"] == old["capture"]["conditions"]
                and original["appearance_revision"] == old["capture"]["appearance_revision"],
                f"{condition}/{camera}: 810 original differs from EXP08 original")
        cropped = provenance["crop"]
        require(cropped["source"]["width"] == 1920 and cropped["source"]["height"] == 810
                and cropped["road_mask"]["width"] == 1920 and cropped["road_mask"]["height"] == 810
                and cropped["road_mask"]["road_value"] == original["road_mask"]["road_value"]
                and cropped["road_mask"]["label_space"] == original["road_mask"]["label_space"],
                f"{condition}/{camera}: unexpected 810 RGB/GT dimensions or labels")
        for path, sha in [(cropped["image"], cropped["source"]["sha256"]),
                          (cropped["road_mask"]["path"], cropped["road_mask"]["sha256"]),
                          (source_row["prediction_path"], source_row["prediction_sha256"])]:
            verify_hash(path, sha, segment, f"{condition}/{camera}: changed 810 source/prediction")
        with Image.open(original["image"]) as full_rgb, Image.open(cropped["image"]) as crop_rgb, \
                Image.open(old["row"]["files"]["cropped_rgb"]) as rgb540:
            require(crop_rgb.mode == "RGB" and crop_rgb.size == (1920, 810)
                    and np.array_equal(np.asarray(full_rgb.convert("RGB"))[270:], np.asarray(crop_rgb))
                    and np.array_equal(np.asarray(crop_rgb)[270:], np.asarray(rgb540)),
                    f"{condition}/{camera}: 810/540 RGB exact-pixel crop differs")
        road_value = original["road_mask"]["road_value"]
        with Image.open(original["road_mask"]["path"]) as full_gt, Image.open(cropped["road_mask"]["path"]) as crop_gt:
            raw_crop_gt = np.asarray(crop_gt)
            require(crop_gt.mode == "L" and crop_gt.size == (1920, 810)
                    and np.array_equal(np.asarray(full_gt)[270:], raw_crop_gt),
                    f"{condition}/{camera}: 810 GT exact-pixel crop differs")
            truth810 = np.asarray(crop_gt.resize((1024, 432), Image.Resampling.NEAREST)) == road_value
        truth540 = old["truth"]["C"]
        require(np.array_equal(old["truth"]["A"][144:], truth810)
                and np.array_equal(truth810[144:], truth540),
                f"{condition}/{camera}: native GT crop/resizing grids differ")
        payload = reference.read_json(Path(source_row["prediction_path"]))
        prediction810 = compare.decode_prediction(payload, cropped["source"])
        require(payload["model"] == old_model and prediction810.shape == (432, 1024),
                f"{condition}/{camera}: 810 prediction model/shape differs")
        predictions = {"F1080": old["labels"]["A"], "F810": old["labels"]["A"][144:], "C810": prediction810,
                       "F540": old["labels"]["B"], "C810on540": prediction810[144:], "C540": old["labels"]["C"]}
        truth_paths = {"1080": Path(original["road_mask"]["path"]), "810": Path(cropped["road_mask"]["path"]),
                       "540": Path(old["row"]["files"]["cropped_gt"])}
        metrics = {method: compare.road_metrics(predictions[method],
                    truth_paths["1080" if method == "F1080" else "810" if method in ("F810", "C810") else "540"],
                    road_value=road_value) for method in METHODS}
        require(reference.same_metrics(metrics["F1080"], old["row"]["A"])
                and reference.same_metrics(metrics["C810"], source_row["metrics"])
                and reference.same_metrics(metrics["F540"], old["row"]["B"])
                and reference.same_metrics(metrics["C540"], old["row"]["C"]),
                f"{condition}/{camera}: recalculated stored metrics disagree")
        row = {
            "camera": camera, **metrics, "same_region_delta_percentage_points": deltas(metrics, helper),
            "validation": {
                "original_rgb_sha256": original["source"]["sha256"],
                "original_gt_sha256": original["road_mask"]["sha256"],
                "original_sidecar_sha256": original["sidecar_sha256"],
                "crop810_rgb_sha256": cropped["source"]["sha256"],
                "crop810_gt_sha256": cropped["road_mask"]["sha256"],
                "crop810_prediction_sha256": source_row["prediction_sha256"],
                "existing_EXP08_hashes": old["row"]["validation"],
                "same_original_and_model_verified": True, "RGB_GT_crop_pixels_verified": True,
                "same_native_GT_in_each_comparison_verified": True,
                "crop810_box_original_xyxy": [0, 270, 1920, 1080],
                "F810_box_full_prediction_xyxy": [0, 144, 1024, 576],
                "F540_box_full_prediction_xyxy": [0, 288, 1024, 576],
                "C810on540_box_crop810_prediction_xyxy": [0, 144, 1024, 432]},
            "files": {**old["row"]["files"], "crop810_rgb": cropped["image"],
                      "crop810_gt": cropped["road_mask"]["path"], "crop810_prediction": source_row["prediction_path"]}}
        rows.append(row)
        states[camera] = {"row": row, "labels": predictions, "truth1080": old["truth"]["A"],
                          "truth810": truth810, "truth540": truth540, "raw_truth1080": old["raw_truth"],
                          "raw_truth810": raw_crop_gt == road_value, "original_rgb": original["image"],
                          "capture": original}
    aggregates = aggregate(rows, reference)
    return {"crop810_report": str(crop_report_path), "crop810_report_sha256": segment.sha256_file(crop_report_path),
            "model": old_model, "rows": rows, "aggregates": aggregates,
            "same_region_macro_delta_percentage_points": deltas(
                {method: value["macro"] for method, value in aggregates.items()}, helper)}, states


def truth_key(method):
    return "truth1080" if method == "F1080" else "truth810" if method in ("F810", "C810") else "truth540"


def common_summary(rows, helper):
    summary = {}
    for method in METHODS:
        items = [row["common_road_recall"][method] for row in rows]
        denominator = sum(item["common_road_pixels"] for item in items)
        entry = {}
        for condition in ("no_wall", "white_walls"):
            true_positive = sum(item[condition]["true_positive_on_common_road"] for item in items)
            entry[condition] = {"macro_recall": helper.mean([item[condition]["recall"] for item in items]),
                                "pooled_recall": helper.ratio(true_positive, denominator),
                                "pooled_true_positive": true_positive, "pooled_common_road_pixels": denominator}
        entry["macro_delta_recall_percentage_points"] = helper.difference(
            entry["no_wall"]["macro_recall"], entry["white_walls"]["macro_recall"])
        summary[method] = entry
    return summary


def normalized_pair_condition(capture, factor):
    value = copy.deepcopy(capture["conditions"])
    shadow = value["lighting"]["time_of_day"]["shadow"]
    shadow.setdefault("requested_enabled", True)
    if factor == "shadows":
        shadow.pop("enabled")
        shadow.pop("requested_enabled")
    if factor == "walls":
        value.pop("roadside_walls")
    return value


def factor_comparisons(catalog, conditions, states, helper, cameras):
    lookup = {tuple(item[key] for key in FACTORS): item for item in catalog}
    result = {factor: [] for factor in FACTORS}
    for factor_index, factor in enumerate(FACTORS):
        before_value = factor == "shadows"  # shadows ON->OFF; walls/manholes OFF->ON
        for flags in itertools.product((False, True), repeat=2):
            before_key, after_key, cursor = [], [], 0
            for index in range(3):
                if index == factor_index:
                    before_key.append(before_value)
                    after_key.append(not before_value)
                else:
                    before_key.append(flags[cursor])
                    after_key.append(flags[cursor])
                    cursor += 1
            before_item, after_item = lookup[tuple(before_key)], lookup[tuple(after_key)]
            before_id, after_id = before_item["id"], after_item["id"]
            rows = []
            for camera in cameras:
                before, after = states[before_id][camera], states[after_id][camera]
                require(normalized_pair_condition(before["capture"], factor)
                        == normalized_pair_condition(after["capture"], factor),
                        f"{factor}/{camera}: an unplanned capture condition changed between {before_id} and {after_id}")
                if factor != "manholes":
                    require(before["capture"]["appearance_revision"] == after["capture"]["appearance_revision"],
                            f"{factor}/{camera}: ground/manhole appearance revision changed")
                identical_gt = before["capture"]["road_mask"]["sha256"] == after["capture"]["road_mask"]["sha256"]
                if factor != "walls":
                    require(identical_gt and np.array_equal(before["raw_truth1080"], after["raw_truth1080"]),
                            f"{factor}/{camera}: shadow/manhole-only pairs require identical GT")
                row = {"camera": camera, "ground_truth_sha256_identical": identical_gt,
                       "source_hashes": {
                           "before_rgb": before["capture"]["source"]["sha256"],
                           "after_rgb": after["capture"]["source"]["sha256"],
                           "before_gt": before["capture"]["road_mask"]["sha256"],
                           "after_gt": after["capture"]["road_mask"]["sha256"]},
                       "own_GT_delta_percentage_points": {
                           method: {key: helper.difference(before["row"][method][key], after["row"][method][key])
                                    for key in METRICS} for method in METHODS}}
                if factor == "walls":
                    row["ground_truth_changes"] = {
                        "original_full_1920x1080": helper.truth_change(before["raw_truth1080"], after["raw_truth1080"]),
                        "original_bottom810_1920x810": helper.truth_change(before["raw_truth810"], after["raw_truth810"]),
                        "native_full_1024x576": helper.truth_change(before["truth1080"], after["truth1080"]),
                        "native_bottom810_1024x432": helper.truth_change(before["truth810"], after["truth810"]),
                        "native_bottom540_1024x288": helper.truth_change(before["truth540"], after["truth540"])}
                    row["common_road_recall"] = {
                        method: helper.common_road_stats(before[truth_key(method)], after[truth_key(method)],
                                                         before["labels"][method], after["labels"][method])
                        for method in METHODS}
                rows.append(row)
            pair = {"before": before_id, "after": after_id, "factor": factor,
                    "before_factor_value": before_value, "after_factor_value": not before_value,
                    "fixed_factors": {key: before_item[key] for key in FACTORS if key != factor},
                    "only_planned_factor_changed_verified": True, "rows": rows,
                    "own_GT_macro_delta_percentage_points": {
                        method: {key: helper.difference(conditions[before_id]["aggregates"][method]["macro"][key],
                                                        conditions[after_id]["aggregates"][method]["macro"][key])
                                 for key in METRICS} for method in METHODS}}
            if factor == "walls":
                pair["common_road_recall"] = common_summary(rows, helper)
                pair["interpretation"] = "Own-GT metrics include changed visibility; common-road recall and hidden-road loss are separate."
            else:
                pair["identical_ground_truth_required_and_verified"] = True
            result[factor].append(pair)
    return result


def error_tile(state, method, size, helper):
    path_key = "original_rgb" if method == "F1080" else "crop810_rgb" if method in ("F810", "C810") else "cropped_rgb"
    proxy = {"row": {"files": {"cropped_rgb": state["row"]["files"][path_key]}},
             "truth": {"C": state[truth_key(method)]},
             "labels": {"C": state["labels"][method]}}
    return helper.error_panel(proxy, "C", size)


def draw_same540(condition, states, output, font_path, helper, cameras):
    canvas = Image.new("RGB", (1984, 1585), "#f5f7fb")
    draw = ImageDraw.Draw(canvas)
    title, regular, small = (helper.font(font_path, size) for size in (28, 22, 19))
    draw.text((20, 18), condition_title(condition) + " · 같은 하단 540픽셀에서 입력 범위만 비교", font=title, fill="#14213d")
    draw.text((20, 62), "세 열 모두 원본 y=540~1079, 1024×288의 동일 정답으로 채점. 전체 810픽셀 채점과 구분합니다.",
              font=small, fill="#334155")
    draw.text((20, 95), "초록=맞춘 도로(TP) · 빨강=과검출(FP) · 파랑=놓친 도로(FN)", font=small, fill="#334155")
    for x, label in [(20, "전체 1080픽셀 입력 · F540"), (672, "하단 810픽셀 입력 · C810on540"), (1324, "하단 540픽셀 입력 · C540")]:
        draw.text((x, 135), label, font=regular, fill="#14213d")
    for index, camera in enumerate(cameras):
        state, y = states[camera], 180 + 268 * index
        for column, method in enumerate(("F540", "C810on540", "C540")):
            x, metric = 20 + 652 * column, state["row"][method]
            draw.text((x, y), f"{camera} · IoU {helper.percent(metric['iou'])}", font=regular, fill="#14213d")
            draw.text((x, y + 31), f"정밀도 {helper.percent(metric['precision'])} · 재현율 {helper.percent(metric['recall'])}",
                      font=small, fill="#334155")
            canvas.paste(error_tile(state, method, (640, 180), helper), (x, y + 66))
    draw.text((20, 1536), "합성 튜닝 5시점. 색상은 분할 오류 설명용이며 제품 통행 판정색이 아닙니다.", font=small, fill="#334155")
    canvas.save(output)


def draw_primary_condition(condition, states, output, font_path, helper, cameras):
    """Actual originals plus each input's own-area errors; keep all aspect ratios."""
    panel_width, full_height, stride = 512, 288, 373
    canvas = Image.new("RGB", (2124, 180 + len(cameras) * stride + 70), "#f5f7fb")
    draw = ImageDraw.Draw(canvas)
    title, regular, small = (helper.font(font_path, size) for size in (28, 21, 18))
    draw.text((20, 18), condition_title(condition) + " · 전체 / 810 / 540 입력의 자체 영역 채점", font=title, fill="#14213d")
    draw.text((20, 62), "각 결과는 서로 다른 영역을 채점합니다. 같은 영역의 입력 효과는 JSON의 same-region 비교와 별도 540 보조 그림을 확인하세요.",
              font=small, fill="#334155")
    draw.text((20, 94), "초록=맞춘 도로 · 빨강=과검출 · 파랑=놓친 도로. 원본의 노랑선 아래=810, 하늘색선 아래=540 (설명선).",
              font=small, fill="#334155")
    for column, label in enumerate(("원본 전체 RGB (3D 합성장면)", "F1080 전체 입력 / 전체 채점",
                                     "C810 810 입력 / 810 채점", "C540 540 입력 / 540 채점")):
        draw.text((20 + column * 524, 136), label, font=regular, fill="#14213d")
    for row_index, camera in enumerate(cameras):
        state, y = states[camera], 180 + row_index * stride
        draw.text((20, y), camera, font=regular, fill="#14213d")
        draw.text((20, y + 31), "동일 원본 1920×1080에서 입력만 자름", font=small, fill="#334155")
        with Image.open(state["original_rgb"]) as rgb:
            canvas.paste(rgb.convert("RGB").resize((panel_width, full_height), Image.Resampling.LANCZOS), (20, y + 68))
        for offset, color in [(72, "#ffe062"), (144, "#4addff")]:
            for x in range(20, 532, 24):
                draw.line((x, y + 68 + offset, min(x + 13, 531), y + 68 + offset), fill="#15304e", width=5)
                draw.line((x, y + 68 + offset, min(x + 13, 531), y + 68 + offset), fill=color, width=3)
        for column, (method, height) in enumerate((("F1080", 288), ("C810", 216), ("C540", 144)), start=1):
            x, metrics = 20 + column * 524, state["row"][method]
            draw.text((x, y), f"{camera} · IoU {helper.percent(metrics['iou'])}", font=regular, fill="#14213d")
            draw.text((x, y + 31), f"정밀도 {helper.percent(metrics['precision'])} · 재현율 {helper.percent(metrics['recall'])}",
                      font=small, fill="#334155")
            canvas.paste(error_tile(state, method, (panel_width, height), helper), (x, y + 68 + full_height - height))
    footer = 180 + len(cameras) * stride
    draw.text((20, footer + 8), "사진별·영역별 실제 픽셀 수(TP/FP/FN/TN)는 JSON에 보관했습니다. 벽 조건은 가림량·공통도로 재현율도 별도 비교합니다.",
              font=small, fill="#334155")
    draw.text((20, footer + 38), "합성 튜닝 5시점이며 현장·도로폭·통행 가능 여부의 정확도 검증은 아닙니다.", font=small, fill="#334155")
    canvas.save(output)


def draw_primary_table(catalog, results, output, font_path, helper):
    width, row_height = 1900, 122
    canvas = Image.new("RGB", (width, 186 + len(catalog) * row_height + 100), "#f5f7fb")
    draw = ImageDraw.Draw(canvas)
    title, regular, small = (helper.font(font_path, size) for size in (29, 21, 18))
    draw.text((24, 18), "8개 조건 · 전체 / 810 / 540 각 입력 영역의 도로 인식", font=title, fill="#14213d")
    draw.text((24, 63), "각 칸은 기존 5시점의 단순 평균(macro). 서로 다른 채점 범위이므로 같은 영역 성능 향상을 직접 뜻하지 않습니다.",
              font=small, fill="#334155")
    draw.text((24, 95), "픽셀 합산(pooled)과 같은 810·540 영역 비교, 벽 가림·공통도로 재현율은 JSON에 별도로 보관했습니다.",
              font=small, fill="#334155")
    columns = [(24, "조건"), (625, "F1080 전체 입력 / 전체 채점"),
               (1045, "C810 810 입력 / 810 채점"), (1465, "C540 540 입력 / 540 채점")]
    for x, label in columns:
        draw.text((x, 145), label, font=regular, fill="#14213d")
    for index, condition in enumerate(catalog):
        y = 186 + index * row_height
        draw.rounded_rectangle((16, y - 4, width - 16, y + row_height - 14), radius=8, fill="white")
        draw.text((24, y + 28), condition_title(condition), font=regular, fill="#14213d")
        for x, method in ((625, "F1080"), (1045, "C810"), (1465, "C540")):
            metrics = results[condition["id"]]["aggregates"][method]["macro"]
            draw.multiline_text((x, y + 13), f"IoU {helper.percent(metrics['iou'])}\n"
                                f"정밀도 {helper.percent(metrics['precision'])}\n재현율 {helper.percent(metrics['recall'])}",
                                font=regular, fill="#14213d", spacing=5)
    bottom = 186 + len(catalog) * row_height
    draw.text((24, bottom + 14), "F1080: 1024×576 · C810: 1024×432 · C540: 1024×288 출력/채점. 전처리 512×512와 고정 B2 모델은 동일.",
              font=small, fill="#334155")
    draw.text((24, bottom + 49), "8조건 = 그림자 ON/OFF × 흰벽 ON/OFF × 맨홀 ON/OFF. 주도로 폭 7.85m인 GCTV59-2에는 벽이 적용되지 않습니다.",
              font=small, fill="#334155")
    canvas.save(output)


def draw_810_detail(state, output, font_path, helper):
    canvas = Image.new("RGB", (1324, 875), "#f5f7fb")
    draw = ImageDraw.Draw(canvas)
    title, regular, small = (helper.font(font_path, size) for size in (27, 21, 18))
    metric = state["row"]["C810"]
    draw.text((20, 16), "GCTV100-2 · 그림자 없음·흰벽·맨홀 있음 · 810 입력 결과", font=title, fill="#14213d")
    draw.text((20, 58), f"C810: IoU {helper.percent(metric['iou'])} · 정밀도 {helper.percent(metric['precision'])}"
              f" · 재현율 {helper.percent(metric['recall'])}", font=regular, fill="#14213d")
    draw.text((20, 94), "1920×810 RGB 입력 → 512×512 전처리 → 1024×432 출력/채점. 아래 그림은 640×270 표시.", font=small, fill="#334155")
    tiles = []
    with Image.open(state["row"]["files"]["crop810_rgb"]) as photo:
        tiles.append(photo.convert("RGB").resize((640, 270), Image.Resampling.LANCZOS))
    for mask in (state["truth810"], state["labels"]["C810"] == 0):
        tiles.append(Image.fromarray((mask * 255).astype(np.uint8)).convert("RGB").resize((640, 270), Image.Resampling.NEAREST))
    tiles.append(error_tile(state, "C810", (640, 270), helper))
    labels = ["실제 입력 RGB (3D 합성장면)", "정답 GT · 흰색=보이는 도로",
              "AI 예측 · 흰색=도로로 예측", "오류 · 초록 TP / 빨강 FP / 파랑 FN"]
    for index, (tile, label) in enumerate(zip(tiles, labels, strict=True)):
        x, y = 20 + (index % 2) * 652, 137 + (index // 2) * 330
        draw.text((x, y), label, font=regular, fill="#14213d")
        canvas.paste(tile, (x, y + 35))
    draw.text((20, 806), "그림자·벽 조건은 이전 촬영과 동일합니다. 새 모델 추론에는 RGB만 입력했고 GT는 평가에만 사용했습니다.",
              font=small, fill="#334155")
    draw.text((20, 837), "이 그림은 810 영역 전체 채점입니다. 다른 입력과의 비교는 같은 810 또는 같은 540 영역에서만 해석합니다.",
              font=small, fill="#334155")
    canvas.save(output)


def draw_cutlines(states, catalog, output, font_path, helper):
    canvas = Image.new("RGB", (1984, 665), "#f5f7fb")
    draw = ImageDraw.Draw(canvas)
    title, regular, small = (helper.font(font_path, size) for size in (29, 22, 19))
    draw.text((20, 18), "GCTV100-2 · 같은 원본에서 810픽셀 / 540픽셀 입력을 자르는 위치", font=title, fill="#14213d")
    draw.text((20, 62), "노랑선 아래: 810 입력(y=270~1079) · 하늘색선 아래: 540 입력(y=540~1079). 점선은 설명용입니다.",
              font=small, fill="#334155")
    lookup = {(item["shadows"], item["walls"], item["manholes"]): item for item in catalog}
    for column, flags in enumerate(((True, False, True), (False, False, True), (False, True, True))):
        condition = lookup[flags]
        x = 20 + 652 * column
        draw.text((x, 110), condition_title(condition), font=regular, fill="#14213d")
        with Image.open(states[condition["id"]]["GCTV100-2"]["original_rgb"]) as original:
            canvas.paste(original.convert("RGB").resize((640, 360), Image.Resampling.LANCZOS), (x, 152))
        for offset, color in [(90, "#ffe062"), (180, "#4addff")]:
            for start in range(x, x + 640, 24):
                end = min(start + 13, x + 639)
                draw.line((start, 152 + offset, end, 152 + offset), fill="#15304e", width=5)
                draw.line((start, 152 + offset, end, 152 + offset), fill=color, width=3)
    draw.text((20, 550), "원본 RGB와 모델은 그대로 두고 입력 crop만 바꿉니다. 원본·crop SHA와 픽셀 일치를 검증했습니다.",
              font=regular, fill="#14213d")
    draw.text((20, 592), "조건 간 벽 가림과 입력 crop 효과를 구분하며, 평가 영역이 다른 점수를 직접 개선율로 해석하지 않습니다.",
              font=small, fill="#334155")
    draw.text((20, 625), "실제 현장 사진이 아닌 GIS 기반 합성장면의 기존 튜닝 5시점입니다.", font=small, fill="#334155")
    canvas.save(output)


def main():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    here = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=here.parents[3])
    parser.add_argument("--old-summary", type=Path, default=here.parent / "EXP-20261111-08/evaluation-attempt-01/comparison-summary.json")
    parser.add_argument("--baseline-history", type=Path, default=here.parent / "EXP-20261111-07/evaluation-attempt-01/comparison-summary.json")
    parser.add_argument("--old-evaluator", type=Path, default=here.parent / "EXP-20261111-08/evaluate.py")
    parser.add_argument("--reference-evaluator", type=Path, default=here.parent / "EXP-20261111-07/evaluate.py")
    parser.add_argument("--conditions", type=Path, default=here / "conditions.json",
                        help="Eight-condition catalog. Relative data paths are relative to --repo.")
    parser.add_argument("--output", type=Path, default=here / "evaluation-attempt-01")
    parser.add_argument("--font", type=Path, default=Path("C:/Windows/Fonts/malgun.ttf"))
    parser.add_argument("--self-check", action="store_true")
    args = parser.parse_args()
    if args.self_check:
        self_check()
        return 0
    require(args.output.resolve().is_relative_to(here) and args.output.resolve() != here,
            "Outputs must stay in a new EXP09 subdirectory")
    args.output = args.output.resolve()
    args.output.mkdir(parents=True, exist_ok=False)
    report = {"experiment_id": "EXP-20261111-09", "status": "RUNNING",
              "new_inference_runs_by_evaluator": 0, "methods": METHODS,
              "same_region_comparisons": COMPARISONS, "primary_aggregate": "macro_unweighted_per_photo",
              "primary_display_methods": ["F1080", "C810", "C540"],
              "primary_display_scope": "Each input is scored on its own 1080/810/540 region; these regions differ.",
              "conditions": {}, "source_validation": {}, "limitations": [
                  "Five previously used synthetic tuning views; no independent or field validation.",
                  "Own-input-region main scores answer different areas. Same-area input effects use the 810/540 supplementary comparisons.",
                  "Wall conditions have different visible GT; common-road recall and occlusion are separate."]}

    def save():
        (args.output / "comparison-summary.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8", newline="\n")

    def event(name, **fields):
        line = "event=" + name + " " + " ".join(f"{key}={json.dumps(value, ensure_ascii=False)}" for key, value in fields.items())
        with (args.output / "evaluation-events.log").open("a", encoding="utf-8") as log:
            log.write(line.rstrip() + "\n")
        print(line, flush=True)

    try:
        helper = load_module(args.old_evaluator, "exp08_reference")
        reference = load_module(args.reference_evaluator, "exp07_reference")
        compare, segment = reference.load_tools(args.repo)
        old_summary = reference.read_json(args.old_summary)
        require(old_summary["status"] == "EVALUATED", "Completed EXP08 summary required")
        baseline_history = reference.read_json(args.baseline_history)
        require(baseline_history["status"] == "EVALUATED"
                and "baseline" in baseline_history["conditions"], "Completed EXP07 baseline reuse history required")
        verify_hash(args.reference_evaluator, baseline_history["script_sha256"], segment,
                    "EXP07 recorded evaluator script changed")
        for path, expected_hash in old_summary["code"].items():
            verify_hash(path, expected_hash, segment, f"EXP08 recorded analysis code changed: {path}")
        report["source_EXP08_summary"] = str(args.old_summary.resolve())
        report["source_EXP08_summary_sha256"] = segment.sha256_file(args.old_summary)
        report["source_EXP07_baseline_history"] = str(args.baseline_history.resolve())
        report["source_EXP07_baseline_history_sha256"] = segment.sha256_file(args.baseline_history)
        catalog = load_catalog(args.conditions, args.repo.resolve(), reference)
        report["condition_catalog"] = catalog
        report["condition_catalog_sha256"] = segment.sha256_file(args.conditions)
        report["code"] = {str(path.resolve()): segment.sha256_file(path) for path in (
            Path(__file__), args.old_evaluator, args.reference_evaluator, Path(compare.__file__), Path(segment.__file__))}
        self_check()
        event("SELF_CHECK", status="PASS", data_kind="SYNTHETIC_COORDINATE_RULER")
        old_results, old_states, states = {}, {}, {}
        for item in catalog:
            condition = item["id"]
            saved = old_summary["conditions"].get(condition)
            history_match = "EXP-20261111-08" if saved is not None else None
            if item["shadows"] and not item["walls"] and not item["manholes"]:
                saved = baseline_history["conditions"]["baseline"]
                history_match = "EXP-20261111-07"
            if saved is not None:
                require(Path(saved["full_report"]).resolve() == Path(item["full_report"])
                        and Path(saved["crop_report"]).resolve() == Path(item["crop540_report"]),
                        f"{condition}: catalog changed previously verified reuse report paths")
                old_results[condition], old_states[condition] = validate_old_condition(
                    condition, saved, helper, reference, compare, segment)
            else:
                fresh, _ = reference.evaluate_condition(Path(item["full_report"]), Path(item["crop540_report"]), compare, segment)
                old_results[condition] = fresh
                old_states[condition] = {row["camera"]: helper.state_for_row(row, compare, reference) for row in fresh["rows"]}
            validate_catalog_condition(item, old_states[condition], helper)
            source = old_results[condition]
            report["source_validation"][condition] = {
                "full_report": source["full_report"], "full_report_sha256": source["full_report_sha256"],
                "crop540_report": source["crop_report"], "crop540_report_sha256": source["crop_report_sha256"],
                "full_and_540_originals_predictions_metrics_revalidated": True,
                "matched_saved_reference_experiment": history_match, "model": source["full_model"]}
            path = Path(item["crop810_report"])
            result, states[condition] = evaluate_810_condition(
                condition, old_results[condition], old_states[condition], path, helper, reference, compare, segment)
            result["factors"] = {key: item[key] for key in FACTORS}
            report["conditions"][condition] = result
            save()
            event("CONDITION_EVALUATED", condition=condition, photos=5, metric_rows=30)
        require(all(result["model"] == old_results[catalog[0]["id"]]["full_model"]
                    for result in report["conditions"].values()), "Model differs across conditions")
        report["factor_comparisons"] = factor_comparisons(catalog, report["conditions"], states, helper, reference.CAMERAS)
        report["validation"] = {"all_sources_predictions_metrics_and_model_revalidated": True,
                                "reused_EXP08_sources_and_model_match_saved_summary": True,
                                "all_crop810_RGB_GT_pixels_match_original": True,
                                "all_same_region_GT_native_grids_identical": True,
                                "shadow_only_and_manhole_only_pair_GT_identical": True,
                                "crop810_predictions_read": 40, "full_and_crop540_predictions_read": 80,
                                "factor_pair_count": 12, "metric_row_count": 240}
        save()
        figures = []

        def add_figure(name):
            figures.append({"file": name, "sha256": segment.sha256_file(args.output / name)})

        for item in catalog:
            name = f"{item['id']}-primary-original-and-errors.png"
            draw_primary_condition(item, states[item["id"]], args.output / name, args.font, helper, reference.CAMERAS)
            add_figure(name)
        name = "all-eight-conditions-primary-table.png"
        draw_primary_table(catalog, report["conditions"], args.output / name, args.font, helper)
        add_figure(name)
        representative = next(item for item in catalog if not item["shadows"] and item["walls"] and item["manholes"])
        name = "no-shadows-white-walls-same540-three-inputs.png"
        draw_same540(representative, states[representative["id"]], args.output / name, args.font, helper, reference.CAMERAS)
        add_figure(name)
        name = "GCTV100-2-white-walls-crop810-detail.png"
        draw_810_detail(states[representative["id"]]["GCTV100-2"], args.output / name, args.font, helper)
        add_figure(name)
        name = "GCTV100-2-original-crop-boundaries.png"
        draw_cutlines(states, catalog, args.output / name, args.font, helper)
        add_figure(name)
        report.update(status="EVALUATED", figures=figures)
        event("EVALUATION_FINISHED", status="EVALUATED", metric_rows=240, figures=len(figures))
    except Exception as error:
        report.update(status="FAILED", error_type=type(error).__name__, error=str(error))
        (args.output / "failure.log").write_text(traceback.format_exc(), encoding="utf-8")
        event("EVALUATION_FAILED", error_type=type(error).__name__, error=str(error))
    save()
    print(json.dumps({"status": report["status"], "report": str(args.output / "comparison-summary.json")},
                     ensure_ascii=False), flush=True)
    return 0 if report["status"] == "EVALUATED" else 1


if __name__ == "__main__":
    raise SystemExit(main())
