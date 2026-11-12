"""Independent RLE/numpy audit; reads artifacts, creates only independent-review.json.

Does not import the production evaluator, rerun inference, or alter source images.
"""
from __future__ import annotations

import copy
import hashlib
import json
import sys
import traceback
from datetime import UTC, datetime
from pathlib import Path

import numpy as np
import PIL
from PIL import Image

HERE = Path(__file__).resolve().parent
BASE = HERE.parent
REPO = HERE.parents[3]
OUTPUT = HERE / "independent-review.json"
TOLERANCE = 1e-14
METHODS = ("A", "B", "C")
METRICS = ("iou", "precision", "recall")
COUNTS = ("true_positive", "false_positive", "false_negative", "true_negative")
CAMERAS = {"GCTV3-1", "GCTV2-1", "GCTV100-2", "GCTV59-2", "GCTV93-2"}
PATHS = {
    "shadow-on-no-walls": (BASE / "EXP-20261111-07/manholes-full/results.json",
                           BASE / "EXP-20261111-06/manholes/crop-attempt-01/results.json"),
    "no-shadows-no-walls": (HERE / "no-shadows-no-walls/full/results.json",
                            HERE / "no-shadows-no-walls/crop-attempt-01/results.json"),
    "no-shadows-white-walls": (HERE / "no-shadows-white-walls/full/results.json",
                               HERE / "no-shadows-white-walls/crop-attempt-01/results.json"),
}
checks = {}
report = {
    "experiment_id": "EXP-20261111-08", "status": "RUNNING", "exit_code": None,
    "started_at_utc": datetime.now(UTC).isoformat(),
    "execution": {
        "shell": "PowerShell", "working_directory": str(REPO),
        "command": "& 'C:/Users/aica_/AppData/Local/FireLane/photo-ai-venv/Scripts/python.exe' -B 'data/field/experiments/EXP-20261111-08/independent-review.py'",
        "python": sys.executable, "python_version": sys.version,
        "numpy_version": np.__version__, "pillow_version": PIL.__version__,
        "inference_runs_by_this_review": 0,
        "only_written_artifact": str(OUTPUT),
    },
    "method": {
        "prediction_decoding": "Independent numpy.repeat of label/count RLE, row-major reshape; road train ID 0",
        "metrics": "Independent numpy boolean TP/FP/FN/TN counts and arithmetic; no evaluator imports",
        "A": "Full input; full 1024x576 GT scoring",
        "B": "Full input prediction rows 288:576; lower 1024x288 GT scoring",
        "C": "Lower-half input; lower 1024x288 GT scoring",
        "ground_truth_resize": "Pillow NEAREST; exact lower-half equivalence required",
        "primary_aggregate": "Arithmetic mean of five photo metrics; not pixel-pooled",
        "integer_and_pixel_tolerance": 0,
        "summary_float_absolute_tolerance": TOLERANCE,
        "common_road_recall": "TP on no-wall GT AND white-wall GT divided by their intersection pixels",
        "occlusion": "no-wall road GT AND NOT white-wall road GT; new road pixels counted separately",
    },
}


def check(name, value):
    checks[name] = checks.get(name, 0) + 1
    if not value:
        raise AssertionError(name)


def close(name, a, b):
    check(name, abs(a - b) <= TOLERANCE)


def read(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def camera_key(row):
    return row["capture"].rsplit("_", 1)[0]


def decode(payload):
    mask = payload["mask"]
    runs = np.asarray(mask["runs"], dtype=np.int64)
    check("prediction_RLE_positive_and_complete", np.all(runs[:, 1] > 0)
          and int(runs[:, 1].sum()) == mask["height"] * mask["width"])
    return np.repeat(runs[:, 0], runs[:, 1]).reshape(mask["height"], mask["width"]) == 0


def score(prediction, truth):
    tp, fp, fn, tn = (int(np.count_nonzero(x)) for x in (
        prediction & truth, prediction & ~truth, ~prediction & truth, ~prediction & ~truth))
    return dict(zip(COUNTS, (tp, fp, fn, tn), strict=True), iou=tp / (tp + fp + fn),
                precision=tp / (tp + fp), recall=tp / (tp + fn))


def normalized(side):
    value = copy.deepcopy(side["metadata"])
    value.pop("captured_at")
    value["scene"].pop("roadside_walls")
    shadow = value["lighting"]["time_of_day"]["shadow"]
    shadow.pop("enabled")
    shadow.pop("requested_enabled", None)
    return value


def main():
    root_path = HERE / "evaluation-attempt-01/comparison-summary.json"
    root = read(root_path)
    check("root_evaluation_finished", root["status"] == "EVALUATED")
    report["input_reports"] = {str(p): sha(p) for pair in PATHS.values() for p in pair}
    report["root_summary"] = {"path": str(root_path), "sha256": sha(root_path), "status": root["status"]}
    report["script_sha256"] = sha(__file__)
    models, states, aggregates, rows_for_report = [], {}, {}, {}
    new_runs = 0
    for condition, (full_path, crop_path) in PATHS.items():
        full, crop = read(full_path), read(crop_path)
        full_rows = {camera_key(r): r for r in full["results"]}
        crop_rows = {camera_key(r): r for r in crop["results"]}
        check("five_unique_preregistered_cameras_per_condition",
              len(full_rows) == len(crop_rows) == len(full["results"]) == len(crop["results"]) == 5
              and set(full_rows) == set(crop_rows) == CAMERAS)
        states[condition], rows_for_report[condition] = {}, []
        root_rows = {r["camera"]: r for r in root["conditions"][condition]["rows"]}
        for camera, f in full_rows.items():
            c = crop_rows[camera]
            check("full_row_success", f["status"] == "EVALUATED")
            check("crop_row_success", c["status"] == "EVALUATED")
            if condition != "shadow-on-no-walls":
                new_runs += 2
            original = Path(f["input"])
            side_path = original.with_suffix(".json")
            side = read(side_path)
            gt_path = original.with_name(side["road_mask"]["filename"])
            check("original_RGB_hash", sha(original) == f["source"]["sha256"] == side["image_sha256"])
            check("original_GT_hash", sha(gt_path) == side["road_mask"]["sha256"])
            provenance = c["crop_provenance"]
            cropped, original_provenance = provenance["crop"], provenance["original"]
            check("full_crop_same_original_source", original_provenance["source"] == f["source"])
            check("original_sidecar_hash", sha(side_path) == original_provenance["sidecar_sha256"])
            check("full_crop_same_original_GT", original_provenance["road_mask"]["sha256"] == sha(gt_path))
            check("crop_box", provenance["crop_box_xyxy"] == [0, 540, 1920, 1080])
            check("crop_RGB_hash", sha(cropped["image"]) == cropped["source"]["sha256"])
            check("crop_GT_hash", sha(cropped["road_mask"]["path"]) == cropped["road_mask"]["sha256"])
            with Image.open(original) as rgb, Image.open(cropped["image"]) as crop_rgb:
                check("RGB_native_crop_pixels", np.array_equal(np.asarray(rgb.convert("RGB"))[540:],
                                                               np.asarray(crop_rgb.convert("RGB"))))
            with Image.open(gt_path) as full_gt, Image.open(cropped["road_mask"]["path"]) as crop_gt:
                raw, raw_lower = np.asarray(full_gt) == 255, np.asarray(crop_gt) == 255
                check("GT_native_crop_pixels", np.array_equal(raw[540:], raw_lower))
                truth = np.asarray(full_gt.resize((1024, 576), Image.Resampling.NEAREST)) == 255
                lower = np.asarray(crop_gt.resize((1024, 288), Image.Resampling.NEAREST)) == 255
            check("B_C_exact_same_GT_grid", np.array_equal(truth[288:], lower))
            fp = full_path.parent / full["attempt"] / (f["capture"] + "-segmentation.json")
            cp = Path(c["prediction_path"])
            check("crop_prediction_hash", sha(cp) == c["prediction_sha256"])
            fj, cj = read(fp), read(cp)
            check("full_prediction_source", fj["source"] == f["source"])
            check("crop_prediction_source", cj["source"] == cropped["source"])
            check("full_crop_model_equal", fj["model"] == cj["model"])
            models.extend([fj["model"], cj["model"]])
            pf, pc = decode(fj), decode(cj)
            check("native_prediction_sizes", pf.shape == (576, 1024) and pc.shape == (288, 1024))
            preds, truths = {"A": pf, "B": pf[288:], "C": pc}, {"A": truth, "B": lower, "C": lower}
            metrics = {method: score(preds[method], truths[method]) for method in METHODS}
            for method, stored in (("A", f["metrics"]), ("C", c["metrics"])):
                for field, value in metrics[method].items():
                    check("stored_A_C_count_or_metric_exact", value == stored[field])
            for method in METHODS:
                for field in COUNTS:
                    check("root_per_photo_count_exact", metrics[method][field] == root_rows[camera][method][field])
                for field in METRICS:
                    close("root_per_photo_metric", metrics[method][field], root_rows[camera][method][field])
            states[condition][camera] = {"raw": raw, "truth": truths, "pred": preds, "metrics": metrics, "side": side}
            rows_for_report[condition].append({"camera": camera, **metrics,
                                               "full_prediction_sha256": sha(fp), "crop_prediction_sha256": sha(cp)})
        aggregates[condition] = {m: {k: float(np.mean([r[m][k] for r in rows_for_report[condition]]))
                                    for k in METRICS} for m in METHODS}
        for method in METHODS:
            for field in METRICS:
                close("root_condition_macro_metric", aggregates[condition][method][field],
                      root["conditions"][condition]["aggregates"][method]["macro"][field])
    for model in models:
        check("all_prediction_models_equal", model == models[0])
    check("expected_pinned_B2_model", models[0]["id"] == "nvidia/segformer-b2-finetuned-cityscapes-1024-1024"
          and models[0]["revision"] == "0c7deb3b8c00f93d13c5e2d69763810e2114df0d"
          and models[0]["weights_sha256"] == "9da37afadcec53d31c5f5c5c8a4eedd6b9d04f89bd1a31c7794c56599a97a550"
          and models[0]["input_width"] == models[0]["input_height"] == 512 and models[0]["device"] == "cpu")
    report.update(new_successful_inference_runs=new_runs, reused_successful_inference_runs=10,
                  prediction_payload_count=len(models), metric_row_count=45, model=models[0],
                  rows=rows_for_report, macro_metrics=aggregates)

    root_wall = root["comparisons"]["wall_effect_no_shadows"]
    root_wall_rows = {r["camera"]: r for r in root_wall["rows"]}
    walls, common = [], {m: [] for m in METHODS}
    for camera, no_wall in states["no-shadows-no-walls"].items():
        old = states["shadow-on-no-walls"][camera]
        wall = states["no-shadows-white-walls"][camera]
        check("shadow_pair_GT_pixels_identical", np.array_equal(old["raw"], no_wall["raw"]))
        check("shadow_pair_GT_hash_identical", old["side"]["road_mask"]["sha256"] == no_wall["side"]["road_mask"]["sha256"])
        check("nonexperimental_capture_metadata_identical", normalized(old["side"]) == normalized(no_wall["side"]) == normalized(wall["side"]))
        for condition, state in (("shadow-on-no-walls", old), ("no-shadows-no-walls", no_wall), ("no-shadows-white-walls", wall)):
            shadow = state["side"]["metadata"]["lighting"]["time_of_day"]["shadow"]
            expected = condition == "shadow-on-no-walls"
            check("recorded_shadow_request_and_actual", shadow["enabled"] is expected and shadow.get("requested_enabled", True) is expected)
        detail = {"camera": camera, "ground_truth_changes": {}, "common_road_recall": {}}
        for name, before, after in (
                ("original_1920x1080", no_wall["raw"], wall["raw"]),
                ("original_lower_1920x540", no_wall["raw"][540:], wall["raw"][540:]),
                ("A_native_1024x576", no_wall["truth"]["A"], wall["truth"]["A"]),
                ("B_C_native_lower_1024x288", no_wall["truth"]["C"], wall["truth"]["C"])):
            total, hidden, added, intersection, after_total = (int(np.count_nonzero(x)) for x in (
                before, before & ~after, ~before & after, before & after, after))
            value = {"width": before.shape[1], "height": before.shape[0], "no_wall_road_pixels": total,
                     "wall_road_pixels": after_total, "common_road_pixels": intersection,
                     "no_wall_road_hidden_with_walls_pixels": hidden, "road_only_in_wall_condition_pixels": added,
                     "hidden_fraction_of_no_wall_road": hidden / total}
            check("root_occlusion_all_counts_exact", value == root_wall_rows[camera]["ground_truth_changes"][name])
            detail["ground_truth_changes"][name] = value
        for method in METHODS:
            intersection = no_wall["truth"][method] & wall["truth"][method]
            denominator = int(np.count_nonzero(intersection))
            ntp, wtp = (int(np.count_nonzero(state["pred"][method] & intersection)) for state in (no_wall, wall))
            value = {"common_road_pixels": denominator,
                     "no_wall": {"true_positive_on_common_road": ntp, "recall": ntp / denominator},
                     "white_walls": {"true_positive_on_common_road": wtp, "recall": wtp / denominator},
                     "delta_recall_percentage_points": 100 * (wtp - ntp) / denominator}
            expected = root_wall_rows[camera]["common_road_recall"][method]
            check("root_common_road_denominator_exact", denominator == expected["common_road_pixels"])
            for label in ("no_wall", "white_walls"):
                check("root_common_road_TP_exact", value[label]["true_positive_on_common_road"] == expected[label]["true_positive_on_common_road"])
                close("root_common_road_per_photo_recall", value[label]["recall"], expected[label]["recall"])
            common[method].append(value)
            detail["common_road_recall"][method] = value
        walls.append(detail)
    report["wall_pairs"] = walls
    report["common_road_macro"] = {}
    for method, values in common.items():
        aggregate = {label: float(np.mean([r[label]["recall"] for r in values])) for label in ("no_wall", "white_walls")}
        aggregate["delta_recall_percentage_points"] = 100 * (aggregate["white_walls"] - aggregate["no_wall"])
        for label in ("no_wall", "white_walls"):
            close("root_common_road_macro_recall", aggregate[label], root_wall["common_road_recall"][method][label]["macro_recall"])
        report["common_road_macro"][method] = aggregate
    report["key_findings"] = [
        "신규 20회 성공. 재사용 포함 예측 30건 모델 조건 일치. 45개 A/B/C 지표행의 정수 카운트와 실수 비율이 root 결과와 일치.",
        "그림자 OFF·벽 없음 A IoU/정밀도/재현율 68.97/73.50/93.33%, B 74.54/75.10/99.26%, C 73.17/82.66/87.02%.",
        "그림자 OFF·흰벽 A 75.58/87.91/84.45%, B 83.30/88.15/93.94%, C 71.64/95.91/74.01%.",
        "흰벽 조건 하단 입력 C는 전체 입력의 같은 하단 채점 B보다 IoU 11.66%p, 재현율 19.93%p 낮음.",
        "흰벽 추가 후 공통 도로 재현율도 A 11.19%p, B 5.37%p, C 13.59%p 감소. 자체 GT IoU 상승만으로 전반적 도로 인식 향상을 주장할 수 없음.",
        "원본 정답 도로 가림은 GCTV100 13.18%, GCTV2 6.12%, GCTV3 0.05%, GCTV59 0.39%, GCTV93 15.70%. 벽 조건에만 생긴 도로 픽셀은 모두 0.",
    ]
    report["limitations"] = [
        "Five previously used synthetic tuning views; not independent or field validation.",
        "A and B/C evaluate different image support; crop input effect is B versus C only.",
        "Own-GT metrics under walls include occluded road removal; common positive recall does not measure false positives.",
        "White-wall configuration applies only below GIS road width 6 m; GCTV59-2 main road is not a direct wall-treated road.",
        "This numerical audit does not validate GPU appearance or real-world width/passability.",
    ]


if __name__ == "__main__":
    if OUTPUT.exists():
        raise FileExistsError("Independent review already exists; refusing overwrite")
    try:
        main()
        report.update(status="PASS", exit_code=0)
    except Exception as error:
        report.update(status="FAIL", exit_code=1, error_type=type(error).__name__, error=str(error), traceback=traceback.format_exc())
    report["check_counts"] = checks
    report["total_checks"] = sum(checks.values())
    report["finished_at_utc"] = datetime.now(UTC).isoformat()
    OUTPUT.write_text(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8", newline="\n")
    print(json.dumps({"status": report["status"], "exit_code": report["exit_code"],
                      "checks": report["total_checks"], "report": str(OUTPUT)}, ensure_ascii=True))
    sys.exit(report["exit_code"])
