"""Read existing predictions for A/full, B/full-input lower-half, C/crop-input lower-half.

No inference or source modifications. B/C use exactly the same ground-truth pixels.
"""
from __future__ import annotations

import argparse
import importlib
import json
import sys
import traceback
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

COUNT_KEYS = ("true_positive", "false_positive", "false_negative", "true_negative")
METRIC_KEYS = ("iou", "precision", "recall")
CAMERAS = ("GCTV3-1", "GCTV2-1", "GCTV100-2", "GCTV59-2", "GCTV93-2")
METHODS = {"A": "FULL_INPUT_FULL_EVALUATION", "B": "FULL_INPUT_LOWER_HALF_EVALUATION",
           "C": "LOWER_HALF_INPUT_LOWER_HALF_EVALUATION"}


def read_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path: Path, data: dict) -> None:
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False) + "\n",
                    encoding="utf-8", newline="\n")


def load_tools(repo: Path):
    directory = repo.resolve() / "tools"
    sys.path.insert(0, str(directory))
    compare = importlib.import_module("compare_scene3d_captures")
    segment = importlib.import_module("segment_photo")
    if any(Path(module.__file__).resolve().parent != directory for module in (compare, segment)):
        raise ValueError("Analysis tool import does not match --repo")
    return compare, segment


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def capture_key(name: str) -> str:
    return name.rsplit("_", 1)[0]


def same_metrics(left: dict, right: dict) -> bool:
    return all(left.get(key) == right.get(key) for key in (*COUNT_KEYS, *METRIC_KEYS,
                                                        "mask_width", "mask_height"))


def counts_metrics(counts: dict) -> dict:
    tp, fp, fn, _tn = (counts[key] for key in COUNT_KEYS)
    return {**counts, "pixels": sum(counts.values()),
            "iou": tp / (tp + fp + fn) if tp + fp + fn else None,
            "precision": tp / (tp + fp) if tp + fp else None,
            "recall": tp / (tp + fn) if tp + fn else None}


def aggregate(rows: list[dict]) -> dict:
    """Unweighted photo-level means and pixel-pooled metrics are separate summaries."""
    result = {}
    for method in METHODS:
        metrics = [row[method] for row in rows]
        macro = {key: float(np.mean([m[key] for m in metrics if m[key] is not None]))
                 if any(m[key] is not None for m in metrics) else None for key in METRIC_KEYS}
        macro["valid_photo_counts"] = {key: sum(m[key] is not None for m in metrics) for key in METRIC_KEYS}
        macro["photo_count"] = len(metrics)
        pooled = counts_metrics({key: sum(m[key] for m in metrics) for key in COUNT_KEYS})
        result[method] = {"macro": macro, "pooled": pooled}
    result["B_to_C_macro_delta_percentage_points"] = {
        key: 100 * (result["C"]["macro"][key] - result["B"]["macro"][key])
        if result["C"]["macro"][key] is not None and result["B"]["macro"][key] is not None else None
        for key in METRIC_KEYS}
    return result


def evaluate_condition(full_report_path: Path, crop_report_path: Path, compare, segment) -> tuple[dict, list[dict]]:
    full_report, crop_report = read_json(full_report_path), read_json(crop_report_path)
    full_rows = {capture_key(row["capture"]): row for row in full_report["results"]}
    crop_rows = {capture_key(row["capture"]): row for row in crop_report["results"]}
    require(len(full_rows) == len(full_report["results"]) == 5, "Full report needs five unique cameras")
    require(len(crop_rows) == len(crop_report["results"]) == 5, "Crop report needs five unique cameras")
    require(set(full_rows) == set(crop_rows) == set(CAMERAS), "Camera sets differ from the preregistered five")
    rows, panels = [], []
    for camera in CAMERAS:
        full_row, crop_row = full_rows[camera], crop_rows[camera]
        require(full_row["status"] == crop_row["status"] == "EVALUATED", f"{camera}: inference did not finish")
        provenance = crop_row["crop_provenance"]
        original = compare.load_capture(Path(provenance["original"]["sidecar"]))
        full_original = compare.load_capture(Path(full_row["input"]).with_suffix(".json"))
        require(original["source"] == provenance["original"]["source"] == full_original["source"] == full_row["source"],
                f"{camera}: full/crop original RGB identity mismatch")
        require(original["sidecar_sha256"] == provenance["original"]["sidecar_sha256"],
                f"{camera}: original sidecar changed")
        require(original["road_mask"]["sha256"] == full_original["road_mask"]["sha256"]
                == provenance["original"]["road_mask"]["sha256"], f"{camera}: full/crop original GT differs")
        require((original["source"]["width"], original["source"]["height"]) == (1920, 1080),
                f"{camera}: expected 1920x1080 original")
        require(provenance["crop_box_xyxy"] == [0, 540, 1920, 1080]
                and provenance["offset_from_original_px"] == [0, 540], f"{camera}: unexpected crop")
        cropped = provenance["crop"]
        require((cropped["source"]["width"], cropped["source"]["height"]) == (1920, 540),
                f"{camera}: expected 1920x540 crop")
        for path, expected in [(cropped["image"], cropped["source"]["sha256"]),
                               (cropped["road_mask"]["path"], cropped["road_mask"]["sha256"]),
                               (crop_row["prediction_path"], crop_row["prediction_sha256"])]:
            require(segment.sha256_file(Path(path)) == expected, f"{camera}: saved crop/prediction hash mismatch")
        with Image.open(original["image"]) as full_image, Image.open(cropped["image"]) as crop_image:
            require(np.array_equal(np.asarray(full_image.convert("RGB"))[540:1080], np.asarray(crop_image)),
                    f"{camera}: crop RGB pixels differ from original lower half")
        truth_value = original["road_mask"]["road_value"]
        require(truth_value == cropped["road_mask"]["road_value"] == full_original["road_mask"]["road_value"],
                f"{camera}: GT road label differs")
        with Image.open(original["road_mask"]["path"]) as full_gt, Image.open(cropped["road_mask"]["path"]) as crop_gt:
            require(np.array_equal(np.asarray(full_gt)[540:1080], np.asarray(crop_gt)),
                    f"{camera}: crop GT pixels differ from original lower half")
            full_gt_native = np.asarray(full_gt.resize((1024, 576), Image.Resampling.NEAREST))
            crop_gt_native = np.asarray(crop_gt.resize((1024, 288), Image.Resampling.NEAREST))
        require(np.array_equal(full_gt_native[288:576], crop_gt_native),
                f"{camera}: B and C evaluation truth pixels differ")
        full_prediction_path = full_report_path.parent / full_report["attempt"] / (full_row["capture"] + "-segmentation.json")
        full_payload = read_json(full_prediction_path)
        crop_payload = read_json(Path(crop_row["prediction_path"]))
        full_labels = compare.decode_prediction(full_payload, original["source"])
        crop_labels = compare.decode_prediction(crop_payload, cropped["source"])
        require(full_labels.shape == (576, 1024) and crop_labels.shape == (288, 1024),
                f"{camera}: native prediction sizes differ")
        require(full_payload["model"] == crop_payload["model"], f"{camera}: full/crop models differ")
        lower_labels = full_labels[288:576, :]
        metrics = {
            "A": compare.road_metrics(full_labels, Path(original["road_mask"]["path"]), road_value=truth_value),
            "B": compare.road_metrics(lower_labels, Path(cropped["road_mask"]["path"]), road_value=truth_value),
            "C": compare.road_metrics(crop_labels, Path(cropped["road_mask"]["path"]), road_value=truth_value),
        }
        require(same_metrics(metrics["A"], full_row["metrics"]), f"{camera}: stored full metrics disagree")
        require(same_metrics(metrics["C"], crop_row["metrics"]), f"{camera}: stored crop metrics disagree")
        row = {"camera": camera, **metrics,
               "B_to_C_delta_percentage_points": {key: 100 * (metrics["C"][key] - metrics["B"][key])
                                                    for key in METRIC_KEYS},
               "validation": {"original_rgb_sha256": original["source"]["sha256"],
                              "original_gt_sha256": original["road_mask"]["sha256"],
                              "crop_rgb_sha256": cropped["source"]["sha256"],
                              "crop_gt_sha256": cropped["road_mask"]["sha256"],
                              "full_prediction_sha256": segment.sha256_file(full_prediction_path),
                              "crop_prediction_sha256": crop_row["prediction_sha256"],
                              "source_identity_verified": True, "model_identity_verified": True,
                              "B_C_ground_truth_pixels_identical": True,
                              "crop_box_original_xyxy": [0, 540, 1920, 1080],
                              "B_box_in_full_prediction_xyxy": [0, 288, 1024, 576]},
               "files": {"original_rgb": original["image"], "original_gt": original["road_mask"]["path"],
                         "cropped_rgb": cropped["image"], "cropped_gt": cropped["road_mask"]["path"],
                         "full_prediction": str(full_prediction_path), "crop_prediction": crop_row["prediction_path"]}}
        rows.append(row)
        panels.append({"camera": camera, "crop_rgb": cropped["image"], "truth": crop_gt_native == truth_value,
                       "B": lower_labels, "C": crop_labels, "metrics": metrics})
    return ({"full_report": str(full_report_path), "crop_report": str(crop_report_path),
             "full_report_sha256": segment.sha256_file(full_report_path),
             "crop_report_sha256": segment.sha256_file(crop_report_path),
             "full_model": full_payload["model"], "rows": rows, "aggregates": aggregate(rows)}, panels)


def percent(value: float | None) -> str:
    return "정의 불가" if value is None else f"{100 * value:.2f}%"


def font(path: Path, size: int):
    return ImageFont.truetype(str(path), size)


def draw_table(condition: str, result: dict, output: Path, font_path: Path) -> None:
    width, row_height = 1510, 104
    canvas = Image.new("RGB", (width, 1120), "#f5f7fb")
    draw = ImageDraw.Draw(canvas)
    title, regular, small = font(font_path, 29), font(font_path, 21), font(font_path, 18)
    draw.text((28, 20), f"{condition} · 같은 사진의 입력 범위와 평가 범위 비교", font=title, fill="#14213d")
    draw.text((28, 65), "주요 요약은 사진별 단순 평균(macro). 픽셀 합산(pooled)은 별도 보조값입니다.", font=small, fill="#334155")
    draw.text((28, 94), "B → C만 같은 하단 영역에서 입력 crop 효과 비교 · A → C로 향상을 주장하지 않습니다.", font=small, fill="#334155")
    columns = [(28, "지점"), (212, "A 전체 입력 / 전체 채점"), (610, "B 전체 입력 / 하단 채점"), (1008, "C 하단 입력 / 하단 채점")]
    for x, text in columns:
        draw.text((x, 145), text, font=regular, fill="#14213d")
    entries = [(row["camera"], {method: row[method] for method in METHODS}) for row in result["rows"]]
    entries += [("5장 macro", {method: result["aggregates"][method]["macro"] for method in METHODS}),
                ("픽셀 pooled", {method: result["aggregates"][method]["pooled"] for method in METHODS})]
    for index, (name, values) in enumerate(entries):
        y = 188 + index * row_height
        draw.rounded_rectangle((18, y - 5, width - 18, y + row_height - 13), radius=8,
                               fill="#e6edf8" if index == 5 else "white")
        draw.text((28, y + 20), name, font=regular, fill="#17233a")
        for x, method in [(212, "A"), (610, "B"), (1008, "C")]:
            text = (f"IoU {percent(values[method]['iou'])}\n"
                    f"정밀도 {percent(values[method]['precision'])} · 재현율 {percent(values[method]['recall'])}")
            draw.multiline_text((x, y + 13), text, font=regular, fill="#17233a", spacing=10)
    delta = result["aggregates"]["B_to_C_macro_delta_percentage_points"]
    draw.text((28, 951), "B → C macro 차이(%p): " + " / ".join(f"{key} {delta[key]:+.2f}" for key in METRIC_KEYS),
              font=regular, fill="#14213d")
    draw.text((28, 995), "재현율 = 정답 도로 중 찾아낸 비율. 정밀도 = 도로라고 예측한 픽셀 중 맞은 비율.", font=small, fill="#334155")
    draw.text((28, 1027), "A: 1024×576 전체 채점 · B/C: 1024×288 하단 채점 · 모두 기존 합성 튜닝 5시점", font=small, fill="#334155")
    canvas.save(output)


def error_panel(rgb_path: str, labels: np.ndarray, truth: np.ndarray) -> Image.Image:
    with Image.open(rgb_path) as source:
        background = np.asarray(source.convert("RGB").resize((1024, 288), Image.Resampling.BILINEAR))
    colored = background.astype(np.float32) * 0.45
    road = labels == 0
    for mask, color in [(truth & road, (35, 185, 92)), (~truth & road, (235, 61, 69)), (truth & ~road, (45, 121, 235))]:
        colored[mask] = 0.18 * background[mask] + 0.82 * np.array(color)
    return Image.fromarray(colored.astype(np.uint8)).resize((512, 144), Image.Resampling.NEAREST)


def draw_error_comparison(condition: str, panels: list[dict], output: Path, font_path: Path) -> None:
    canvas = Image.new("RGB", (1596, 1205), "#f5f7fb")
    draw = ImageDraw.Draw(canvas)
    title, regular, small = font(font_path, 28), font(font_path, 21), font(font_path, 17)
    draw.text((20, 15), f"{condition} · 같은 하단 정답으로 비교한 B와 C", font=title, fill="#14213d")
    draw.text((20, 58), "B: 전체 사진을 본 AI의 하단 예측 / C: 하단 사진만 본 AI의 예측", font=regular, fill="#334155")
    draw.text((20, 91), "초록=맞춘 도로(TP), 빨강=과검출(FP), 파랑=놓친 도로(FN) · 제품 통행 판정색과 무관", font=small, fill="#334155")
    for index, panel in enumerate(panels):
        y = 137 + index * 207
        draw.text((20, y), panel["camera"] + " · 원본의 아래 절반 RGB", font=regular, fill="#14213d")
        for x, method in [(542, "B"), (1064, "C")]:
            m = panel["metrics"][method]
            draw.text((x, y), f"{method}  IoU {percent(m['iou'])} · 재현율 {percent(m['recall'])}", font=regular, fill="#14213d")
        with Image.open(panel["crop_rgb"]) as rgb:
            canvas.paste(rgb.convert("RGB").resize((512, 144), Image.Resampling.LANCZOS), (20, y + 35))
        canvas.paste(error_panel(panel["crop_rgb"], panel["B"], panel["truth"]), (542, y + 35))
        canvas.paste(error_panel(panel["crop_rgb"], panel["C"], panel["truth"]), (1064, y + 35))
    canvas.save(output)


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    here = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=here.parents[3])
    parser.add_argument("--baseline-full-report", type=Path, default=here.parent / "EXP-20261111-05/baseline/results.json")
    parser.add_argument("--manholes-full-report", type=Path, default=here / "manholes-full/results.json")
    parser.add_argument("--baseline-crop-report", type=Path, default=here.parent / "EXP-20261111-06/baseline/crop-attempt-01/results.json")
    parser.add_argument("--manholes-crop-report", type=Path, default=here.parent / "EXP-20261111-06/manholes/crop-attempt-01/results.json")
    parser.add_argument("--conditions", nargs="+", choices=["baseline", "manholes"], default=["baseline", "manholes"])
    parser.add_argument("--output", type=Path, default=here / "evaluation-attempt-01")
    parser.add_argument("--font", type=Path, default=Path("C:/Windows/Fonts/malgun.ttf"))
    args = parser.parse_args()
    args.output = args.output.resolve()
    require(args.output.is_relative_to(here), "Output must stay inside EXP-20261111-07")
    args.output.mkdir(parents=True, exist_ok=False)
    report = {"experiment_id": "EXP-20261111-07", "status": "RUNNING", "new_inference_runs_by_evaluator": 0,
              "methods": METHODS, "primary_aggregate": "macro_unweighted_per_photo",
              "valid_input_effect_comparison": "B_TO_C_SAME_LOWER_HALF_TRUTH",
              "invalid_improvement_claim": "A_TO_C_DIFFERENT_EVALUATION_REGION", "conditions": {}}
    try:
        compare, segment = load_tools(args.repo)
        report["script_sha256"] = segment.sha256_file(Path(__file__))
        for condition in args.conditions:
            result, panels = evaluate_condition(getattr(args, f"{condition}_full_report").resolve(),
                                                getattr(args, f"{condition}_crop_report").resolve(), compare, segment)
            report["conditions"][condition] = result
            draw_table(condition, result, args.output / f"{condition}-abc-table.png", args.font)
            draw_error_comparison(condition, panels, args.output / f"{condition}-bc-errors.png", args.font)
            write_json(args.output / "comparison-summary.json", report)
            print(json.dumps({"condition": condition, "aggregates": result["aggregates"]}, ensure_ascii=False), flush=True)
        report["status"] = "EVALUATED"
    except Exception as error:
        report.update(status="FAILED", error_type=type(error).__name__, error=str(error))
        (args.output / "failure.log").write_text(traceback.format_exc(), encoding="utf-8")
    write_json(args.output / "comparison-summary.json", report)
    print(json.dumps({"status": report["status"], "report": str(args.output / "comparison-summary.json")}, ensure_ascii=False), flush=True)
    return 0 if report["status"] == "EVALUATED" else 1


if __name__ == "__main__":
    raise SystemExit(main())
