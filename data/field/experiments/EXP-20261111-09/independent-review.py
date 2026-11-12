"""Independent saved-RLE/numpy audit of EXP09; no model or evaluator imports.

Reads original/full/540/810 artifacts and writes only independent-review.json.
"""
import copy
import hashlib
import itertools
import json
import sys
import traceback
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path

import numpy as np
import PIL
from PIL import Image

HERE = Path(__file__).resolve().parent
BASE = HERE.parent
REPO = HERE.parents[3]
OUTPUT = HERE / "independent-review.json"
FACTORS = ("shadows", "walls", "manholes")
CAMERAS = {"GCTV3-1", "GCTV2-1", "GCTV100-2", "GCTV59-2", "GCTV93-2"}
METHODS = ("F1080", "F810", "C810", "F540", "C810on540", "C540")
COUNTS = ("true_positive", "false_positive", "false_negative", "true_negative")
METRICS = ("iou", "precision", "recall")
PAIRS = {"same_810_full_to_crop810": ("F810", "C810"),
         "same_540_full_to_crop810": ("F540", "C810on540"),
         "same_540_crop810_to_crop540": ("C810on540", "C540"),
         "same_540_full_to_crop540": ("F540", "C540")}
checks = Counter()
report = {
    "experiment_id": "EXP-20261111-09", "status": "RUNNING", "exit_code": None,
    "started_at_utc": datetime.now(UTC).isoformat(),
    "execution": {
        "command": "& 'C:/Users/aica_/AppData/Local/FireLane/photo-ai-venv/Scripts/python.exe' -B 'data/field/experiments/EXP-20261111-09/independent-review.py'",
        "working_directory": str(REPO), "python": sys.executable,
        "python_version": sys.version, "numpy_version": np.__version__, "pillow_version": PIL.__version__,
        "inference_runs_by_this_review": 0, "only_written_artifact": str(OUTPUT)},
    "method": {
        "decoder": "Independent numpy.repeat of label/count RLE and row-major reshape; road label 0",
        "metrics": "Independent boolean TP/FP/FN/TN counts and arithmetic; no evaluator imports",
        "F1080": "full native prediction versus original GT resized to 1024x576",
        "F810": "full native prediction rows 144:576 versus original GT rows 270:1080 resized to 1024x432",
        "C810": "810-input prediction versus the same 1024x432 GT",
        "F540": "full native prediction rows 288:576 versus original GT rows 540:1080 resized to 1024x288",
        "C810on540": "810-input prediction rows 144:432 versus the same 1024x288 GT",
        "C540": "540-input prediction versus the same 1024x288 GT",
        "GT_resampling": "Pillow NEAREST; native and resized subregions must match exactly",
        "primary_aggregate": "unweighted arithmetic mean across five photos; pooled counts separate",
        "integer_and_pixel_tolerance": 0, "metric_absolute_tolerance": 1e-14,
        "percentage_point_delta_absolute_tolerance": 1e-12},
}


def check(name, condition):
    checks[name] += 1
    if not condition:
        raise AssertionError(name)


def close(name, actual, expected, tolerance=1e-14):
    check(name, abs(actual - expected) <= tolerance)


def read(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def keyed(rows):
    result = {row["capture"].rsplit("_", 1)[0]: row for row in rows}
    check("five_unique_preregistered_cameras", len(rows) == len(result) == 5 and set(result) == CAMERAS)
    return result


def decode(payload):
    m = payload["mask"]
    runs = np.asarray(m["runs"], dtype=np.int64)
    check("RLE_complete_positive_valid_labels", np.all(runs[:, 1] > 0)
          and np.all((runs[:, 0] >= 0) & (runs[:, 0] <= 18))
          and int(runs[:, 1].sum()) == m["height"] * m["width"])
    return np.repeat(runs[:, 0], runs[:, 1]).reshape(m["height"], m["width"]) == 0


def ratios(counts):
    tp, fp, fn, tn = (counts[k] for k in COUNTS)
    return {**counts, "iou": tp / (tp + fp + fn), "precision": tp / (tp + fp), "recall": tp / (tp + fn)}


def score(pred, truth):
    return ratios(dict(zip(COUNTS, (int(np.count_nonzero(x)) for x in (
        pred & truth, pred & ~truth, ~pred & truth, ~pred & ~truth)), strict=True)))


def compare_metrics(name, actual, expected):
    for k in COUNTS:
        check(name + "_exact_count", actual[k] == expected[k])
    for k in METRICS:
        close(name + "_metric", actual[k], expected[k])


def normalized(side, factor):
    metadata = copy.deepcopy(side["metadata"])
    metadata.pop("captured_at")
    shadow = metadata["lighting"]["time_of_day"]["shadow"]
    shadow.setdefault("requested_enabled", True)
    if factor == "shadows":
        shadow.pop("enabled")
        shadow.pop("requested_enabled")
    if factor == "walls":
        metadata["scene"].pop("roadside_walls")
    if factor == "manholes":
        metadata["scene"].pop("appearance_revision")
    return metadata


def audit_factors(catalog, states, root):
    lookup = {tuple(item[f] for f in FACTORS): item for item in catalog}
    result = {factor: [] for factor in FACTORS}
    for factor in FACTORS:
        root_pairs = {(p["before"], p["after"]): p for p in root["factor_comparisons"][factor]}
        check("four_unique_pairs_per_factor", len(root_pairs) == len(root["factor_comparisons"][factor]) == 4)
        for before_item in catalog:
            if before_item[factor] is not (factor == "shadows"):
                continue
            after_key = tuple(not before_item[f] if f == factor else before_item[f] for f in FACTORS)
            after_item = lookup[after_key]
            before_id, after_id = before_item["id"], after_item["id"]
            expected = root_pairs[(before_id, after_id)]
            check("factor_pair_direction_and_fixed_flags", expected["factor"] == factor
                  and expected["before_factor_value"] is before_item[factor]
                  and expected["after_factor_value"] is after_item[factor]
                  and expected["fixed_factors"] == {f: before_item[f] for f in FACTORS if f != factor})
            expected_rows = {r["camera"]: r for r in expected["rows"]}
            check("factor_pair_five_cameras", len(expected["rows"]) == 5 and set(expected_rows) == CAMERAS)
            pair = {"before": before_id, "after": after_id, "factor": factor, "rows": [],
                    "own_GT_macro_delta_percentage_points": {}}
            for method in METHODS:
                pair["own_GT_macro_delta_percentage_points"][method] = {}
                for metric in METRICS:
                    a = report["conditions"][before_id]["aggregates"][method]["macro"][metric]
                    b = report["conditions"][after_id]["aggregates"][method]["macro"][metric]
                    delta = 100 * (b - a)
                    close("factor_macro_delta_pp", delta, expected["own_GT_macro_delta_percentage_points"][method][metric], 1e-12)
                    pair["own_GT_macro_delta_percentage_points"][method][metric] = delta
            for camera in CAMERAS:
                before, after = states[before_id][camera], states[after_id][camera]
                check("only_planned_factor_metadata_changed", normalized(before["side"], factor) == normalized(after["side"], factor))
                identical = before["side"]["road_mask"]["sha256"] == after["side"]["road_mask"]["sha256"]
                check("pair_identical_GT_flag", identical is expected_rows[camera]["ground_truth_sha256_identical"])
                if factor != "walls":
                    check("shadow_or_manhole_GT_exact", identical and np.array_equal(before["raw"], after["raw"]))
                source_hashes = {"before_rgb": before["side"]["image_sha256"], "after_rgb": after["side"]["image_sha256"],
                                 "before_gt": before["side"]["road_mask"]["sha256"], "after_gt": after["side"]["road_mask"]["sha256"]}
                check("pair_source_hashes", source_hashes == expected_rows[camera]["source_hashes"])
                row = {"camera": camera, "ground_truth_sha256_identical": identical, "source_hashes": source_hashes,
                       "own_GT_delta_percentage_points": {}}
                for method in METHODS:
                    row["own_GT_delta_percentage_points"][method] = {}
                    for metric in METRICS:
                        delta = 100 * (after["metrics"][method][metric] - before["metrics"][method][metric])
                        close("factor_photo_delta_pp", delta, expected_rows[camera]["own_GT_delta_percentage_points"][method][metric], 1e-12)
                        row["own_GT_delta_percentage_points"][method][metric] = delta
                if factor == "walls":
                    row.update(ground_truth_changes={}, common_road_recall={})
                    for name, a, b in (
                            ("original_full_1920x1080", before["raw"], after["raw"]),
                            ("original_bottom810_1920x810", before["raw810"], after["raw810"]),
                            ("native_full_1024x576", before["truth"]["F1080"], after["truth"]["F1080"]),
                            ("native_bottom810_1024x432", before["truth"]["F810"], after["truth"]["F810"]),
                            ("native_bottom540_1024x288", before["truth"]["F540"], after["truth"]["F540"])):
                        total, hidden, added, overlap, wall_total = (int(np.count_nonzero(x)) for x in (a, a & ~b, ~a & b, a & b, b))
                        change = {"width": a.shape[1], "height": a.shape[0], "no_wall_road_pixels": total,
                                  "wall_road_pixels": wall_total, "common_road_pixels": overlap,
                                  "no_wall_road_hidden_with_walls_pixels": hidden, "road_only_in_wall_condition_pixels": added,
                                  "hidden_fraction_of_no_wall_road": hidden / total}
                        check("wall_GT_all_counts_exact", change == expected_rows[camera]["ground_truth_changes"][name])
                        row["ground_truth_changes"][name] = change
                    for method in METHODS:
                        truth = before["truth"][method] & after["truth"][method]
                        denominator = int(np.count_nonzero(truth))
                        value = {"common_road_pixels": denominator}
                        for label, state in (("no_wall", before), ("white_walls", after)):
                            tp = int(np.count_nonzero(state["pred"][method] & truth))
                            value[label] = {"true_positive_on_common_road": tp, "recall": tp / denominator}
                            target = expected_rows[camera]["common_road_recall"][method]
                            check("common_road_photo_counts_exact", denominator == target["common_road_pixels"]
                                  and tp == target[label]["true_positive_on_common_road"])
                            close("common_road_photo_recall", tp / denominator, target[label]["recall"])
                        delta = 100 * (value["white_walls"]["recall"] - value["no_wall"]["recall"])
                        close("common_road_photo_delta_pp", delta, target["delta_recall_percentage_points"], 1e-12)
                        value["delta_recall_percentage_points"] = delta
                        row["common_road_recall"][method] = value
                pair["rows"].append(row)
            if factor == "walls":
                pair["common_road_recall"] = {}
                for method in METHODS:
                    values = [r["common_road_recall"][method] for r in pair["rows"]]
                    pair["common_road_recall"][method] = {}
                    for label in ("no_wall", "white_walls"):
                        denominator = sum(v["common_road_pixels"] for v in values)
                        tp = sum(v[label]["true_positive_on_common_road"] for v in values)
                        macro = float(np.mean([v[label]["recall"] for v in values]))
                        target = expected["common_road_recall"][method][label]
                        check("common_road_pooled_counts_exact", tp == target["pooled_true_positive"]
                              and denominator == target["pooled_common_road_pixels"])
                        close("common_road_macro_recall", macro, target["macro_recall"])
                        close("common_road_pooled_recall", tp / denominator, target["pooled_recall"])
                        pair["common_road_recall"][method][label] = {"macro_recall": macro, "pooled_recall": tp / denominator,
                            "pooled_true_positive": tp, "pooled_common_road_pixels": denominator}
                    values = pair["common_road_recall"][method]
                    delta = 100 * (values["white_walls"]["macro_recall"] - values["no_wall"]["macro_recall"])
                    close("common_road_macro_delta_pp", delta, expected["common_road_recall"][method]["macro_delta_recall_percentage_points"], 1e-12)
                    values["macro_delta_recall_percentage_points"] = delta
            result[factor].append(pair)
    return result


def audit():
    root_path = HERE / "evaluation-attempt-01/comparison-summary.json"
    old_path = BASE / "EXP-20261111-08/evaluation-attempt-01/comparison-summary.json"
    root, old = read(root_path), read(old_path)
    catalog = read(HERE / "conditions.json")
    check("eight_unique_catalog_ids", len(catalog) == len({c["id"] for c in catalog}) == 8)
    check("boolean_factor_flags", all(type(c[f]) is bool for c in catalog for f in FACTORS))
    check("complete_factorial_catalog", {tuple(c[f] for f in FACTORS) for c in catalog}
          == set(itertools.product((False, True), repeat=3)))
    check("root_catalog_exact", catalog == root["condition_catalog"]
          and sha(HERE / "conditions.json") == root["condition_catalog_sha256"])
    check("root_finished", root["status"] == "EVALUATED")
    check("previous_summary_finished", old["status"] == "EVALUATED")
    previous_review = read(BASE / "EXP-20261111-08/independent-review.json")
    check("previous_independent_review_still_matches", previous_review["status"] == "PASS"
          and sha(old_path) == previous_review["root_summary"]["sha256"])
    for path, expected in old["code"].items():
        check("previous_analysis_code_hash_unchanged", sha(path) == expected)
    report.update(script_sha256=sha(__file__), root_summary={"path": str(root_path), "sha256": sha(root_path)},
                  previous_summary={"path": str(old_path), "sha256": sha(old_path)},
                  catalog=catalog, catalog_sha256=sha(HERE / "conditions.json"), input_reports={}, conditions={})
    states, models = {}, []
    new_runs, reused_runs = 0, 0
    for item in catalog:
        condition = item["id"]
        previous = old["conditions"].get(condition)
        full_path, half_path, new_path = (Path(item[k]) for k in ("full_report", "crop540_report", "crop810_report"))
        full, half, new = read(full_path), read(half_path), read(new_path)
        if previous is not None:
            check("previous_full_report_hash", sha(full_path) == previous["full_report_sha256"])
            check("previous_540_report_hash", sha(half_path) == previous["crop_report_sha256"])
        check("new_810_report_finished", new["status"] == "EVALUATED"
              and new["condition"] == condition and new["method"] == "BOTTOM_810_CROP_BEFORE_INFERENCE")
        for path in (full_path, half_path, new_path):
            report["input_reports"][str(path)] = sha(path)
            if path.resolve().is_relative_to(HERE):
                new_runs += 5
            else:
                reused_runs += 5
        for name, digest in new["tool_sha256"].items():
            check("810_tool_hash_unchanged", sha(REPO / "tools" / name) == digest)
        check("810_runner_hash_preserved", new["script_sha256"] in {
            sha(HERE / "crop-analyze.py"), sha(HERE / "crop-analyze-initial-three-conditions.py")})
        fs, hs, ns = keyed(full["results"]), keyed(half["results"]), keyed(new["results"])
        current_rows = {r["camera"]: r for r in root["conditions"][condition]["rows"]}
        previous_rows = {r["camera"]: r for r in previous["rows"]} if previous is not None else {}
        rows, states[condition] = [], {}
        for camera, f in fs.items():
            h, n = hs[camera], ns[camera]
            for record in (f, h, n):
                check("inference_row_finished", record["status"] == "EVALUATED")
            original = Path(f["input"])
            side_path = original.with_suffix(".json")
            side = read(side_path)
            shadow = side["metadata"]["lighting"]["time_of_day"]["shadow"]
            scene = side["metadata"]["scene"]
            check("catalog_shadow_matches_capture", shadow["enabled"] is item["shadows"]
                  and shadow.get("requested_enabled", True) is item["shadows"])
            check("catalog_wall_matches_capture", (scene["roadside_walls"] is not None) is item["walls"])
            check("catalog_manholes_matches_capture", ("manholes" in scene["appearance_revision"]) is item["manholes"])
            gt_path = original.with_name(side["road_mask"]["filename"])
            check("original_RGB_hash", sha(original) == side["image_sha256"] == f["source"]["sha256"])
            check("original_GT_hash", sha(gt_path) == side["road_mask"]["sha256"])
            native_crops, crop_sources, predictions, prediction_hashes = {}, {}, {}, {}
            with Image.open(original) as rgb, Image.open(gt_path) as gt:
                raw_rgb, raw_gt = np.asarray(rgb.convert("RGB")), np.asarray(gt)
                full_gt = np.asarray(gt.resize((1024, 576), Image.Resampling.NEAREST)) == 255
            for label, source_row, top, native_height in (("540", h, 540, 288), ("810", n, 270, 432)):
                p = source_row["crop_provenance"]
                declared_side_path = Path(p["original"]["sidecar"])
                check("crop_exact_box", p["crop_box_xyxy"] == [0, top, 1920, 1080])
                check("crop_original_identity", p["original"]["source"] == f["source"]
                      and p["original"]["sidecar_sha256"] == sha(declared_side_path)
                      and p["original"]["road_mask"]["sha256"] == sha(gt_path))
                check("catalog_crop_source_directory", declared_side_path.resolve().is_relative_to(Path(item["captures_root"]).resolve()))
                check("full_crop_metadata_same", normalized(read(declared_side_path), None) == normalized(side, None))
                check("crop_preprocessing_and_native_size", p["model_preprocessing_size"] == [512, 512]
                      and p["native_prediction_size"] == [1024, native_height])
                c = p["crop"]
                for path, digest in ((c["image"], c["source"]["sha256"]),
                                     (c["road_mask"]["path"], c["road_mask"]["sha256"]),
                                     (source_row["prediction_path"], source_row["prediction_sha256"])):
                    check("crop_file_hash", sha(path) == digest)
                with Image.open(c["image"]) as crop_rgb, Image.open(c["road_mask"]["path"]) as crop_gt:
                    check("crop_RGB_pixels", np.array_equal(np.asarray(crop_rgb), raw_rgb[top:]))
                    check("crop_GT_pixels", np.array_equal(np.asarray(crop_gt), raw_gt[top:]))
                    native_crops[label] = np.asarray(crop_gt.resize((1024, native_height), Image.Resampling.NEAREST)) == 255
                payload = read(source_row["prediction_path"])
                check("crop_prediction_source", payload["source"] == c["source"])
                models.append(payload["model"])
                predictions[label] = decode(payload)
                prediction_hashes[label] = sha(source_row["prediction_path"])
                check("crop_prediction_shape", predictions[label].shape == (native_height, 1024))
                crop_sources[label] = c
            full_prediction = full_path.parent / full["attempt"] / (f["capture"] + "-segmentation.json")
            payload = read(full_prediction)
            check("full_prediction_source", payload["source"] == f["source"])
            models.append(payload["model"])
            predictions["full"] = decode(payload)
            check("full_prediction_shape", predictions["full"].shape == (576, 1024))
            if camera in previous_rows:
                check("full_prediction_hash_from_EXP08", sha(full_prediction) == previous_rows[camera]["validation"]["full_prediction_sha256"])
                check("540_prediction_hash_from_EXP08", prediction_hashes["540"] == previous_rows[camera]["validation"]["crop_prediction_sha256"])
            check("810_GT_alignment", np.array_equal(full_gt[144:], native_crops["810"]))
            check("540_GT_alignment", np.array_equal(full_gt[288:], native_crops["540"])
                  and np.array_equal(native_crops["810"][144:], native_crops["540"]))
            compare_metrics("stored_full", score(predictions["full"], full_gt), f["metrics"])
            pred = {"F1080": predictions["full"], "F810": predictions["full"][144:], "C810": predictions["810"],
                    "F540": predictions["full"][288:], "C810on540": predictions["810"][144:], "C540": predictions["540"]}
            truths = {m: full_gt if m == "F1080" else native_crops["810" if m in ("F810", "C810") else "540"] for m in METHODS}
            scored = {m: score(pred[m], truths[m]) for m in METHODS}
            compare_metrics("stored_810", scored["C810"], n["metrics"])
            compare_metrics("stored_540", scored["C540"], h["metrics"])
            for method in METHODS:
                compare_metrics("root_photo", scored[method], current_rows[camera][method])
            for name, (before, after) in PAIRS.items():
                for k in METRICS:
                    close("root_photo_delta_pp", 100 * (scored[after][k] - scored[before][k]),
                          current_rows[camera]["same_region_delta_percentage_points"][name][k], 1e-12)
            rows.append({"camera": camera, **scored, "prediction_hashes": {**prediction_hashes, "full": sha(full_prediction)}})
            states[condition][camera] = {"raw": raw_gt == 255, "raw810": raw_gt[270:] == 255,
                                        "truth": truths, "pred": pred, "metrics": scored, "side": side}
        aggregates = {}
        for method in METHODS:
            macro = {k: float(np.mean([r[method][k] for r in rows])) for k in METRICS}
            pooled = ratios({k: sum(r[method][k] for r in rows) for k in COUNTS})
            for k in METRICS:
                close("root_macro", macro[k], root["conditions"][condition]["aggregates"][method]["macro"][k])
            compare_metrics("root_pooled", pooled, root["conditions"][condition]["aggregates"][method]["pooled"])
            aggregates[method] = {"macro": macro, "pooled": pooled}
        deltas = {name: {k: 100 * (aggregates[b]["macro"][k] - aggregates[a]["macro"][k]) for k in METRICS}
                  for name, (a, b) in PAIRS.items()}
        for name, values in deltas.items():
            for k, value in values.items():
                close("root_macro_delta_pp", value, root["conditions"][condition]["same_region_macro_delta_percentage_points"][name][k], 1e-12)
        report["conditions"][condition] = {"rows": rows, "aggregates": aggregates, "same_region_macro_delta_percentage_points": deltas}
    for model in models:
        check("all_models_same", model == models[0])
    check("pinned_model_preserved", models[0] == previous_review["model"])
    check("expected_new_reused_prediction_counts", new_runs == 80 and reused_runs == 40 and len(models) == 120)
    report.update(new_successful_inference_runs=new_runs, reused_successful_inference_runs=reused_runs,
                  prediction_payload_count=len(models), metric_row_count=240, model=models[0])
    report["factor_comparisons"] = audit_factors(catalog, states, root)
    report["limitations"] = [
        "Previously used synthetic tuning views, not independent or real-field validation.",
        "F1080, F810/C810, and F540/C810on540/C540 have different supports; compare only within the same support.",
        "White walls change visible GT; own-GT IoU and common-road recall describe separate effects.",
        "No width or passability inference is performed by this review."]


if __name__ == "__main__":
    if OUTPUT.exists():
        raise FileExistsError("Refusing to overwrite an earlier independent review")
    try:
        audit()
        report.update(status="PASS", exit_code=0)
    except Exception as error:
        report.update(status="FAIL", exit_code=1, error_type=type(error).__name__, error=str(error), traceback=traceback.format_exc())
    report["check_counts"] = dict(checks)
    report["total_checks"] = sum(checks.values())
    report["finished_at_utc"] = datetime.now(UTC).isoformat()
    OUTPUT.write_text(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8", newline="\n")
    print(json.dumps({"status": report["status"], "exit_code": report["exit_code"], "checks": report["total_checks"], "report": str(OUTPUT)}, ensure_ascii=True))
    sys.exit(report["exit_code"])
