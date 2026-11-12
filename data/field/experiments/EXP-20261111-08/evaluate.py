"""Evaluate three recorded shadow/wall conditions without running any model.

A: full input / full scoring; B: full input / lower-half scoring;
C: lower-half input / lower-half scoring. All diagnostics use actual captured RGB.
"""
from __future__ import annotations

import argparse
import copy
import importlib.util
import json
import sys
import traceback
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

CONDITIONS = ("shadow-on-no-walls", "no-shadows-no-walls", "no-shadows-white-walls")
TITLES = {"shadow-on-no-walls": "투영그림자 있음 · 벽 없음",
          "no-shadows-no-walls": "투영그림자 없음 · 벽 없음",
          "no-shadows-white-walls": "투영그림자 없음 · 흰벽 설정"}
METHOD_TITLES = {"A": "A 전체 입력 / 전체 채점",
                 "B": "B 전체 입력 / 하단 채점",
                 "C": "C 하단 입력 / 하단 채점"}
METRICS = ("iou", "precision", "recall")
WALL_NOTE = "흰벽은 GIS 폭 6m 미만 도로에 적용. GCTV59-2의 주도로(7.85m)에는 적용되지 않습니다."


def require(condition, message):
    if not condition:
        raise ValueError(message)


def load_reference(path):
    spec = importlib.util.spec_from_file_location("exp07_evaluation_reference", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def ratio(numerator, denominator):
    return numerator / denominator if denominator else None


def difference(before, after):
    return 100 * (after - before) if before is not None and after is not None else None


def mean(values):
    values = [v for v in values if v is not None]
    return float(np.mean(values)) if values else None


def truth_change(before, after):
    require(before.shape == after.shape, "Paired ground-truth grids differ")
    reference = int(np.count_nonzero(before))
    common = int(np.count_nonzero(before & after))
    removed = int(np.count_nonzero(before & ~after))
    added = int(np.count_nonzero(~before & after))
    return {"width": before.shape[1], "height": before.shape[0],
            "no_wall_road_pixels": reference, "wall_road_pixels": int(np.count_nonzero(after)),
            "common_road_pixels": common, "no_wall_road_hidden_with_walls_pixels": removed,
            "road_only_in_wall_condition_pixels": added,
            "hidden_fraction_of_no_wall_road": ratio(removed, reference)}


def common_road_stats(before_truth, after_truth, before_labels, after_labels):
    """Recall on the same positive pixels; do not relabel other road as nonroad."""
    require(before_truth.shape == after_truth.shape == before_labels.shape == after_labels.shape,
            "Common-road prediction/GT grids differ")
    common = before_truth & after_truth
    denominator = int(np.count_nonzero(common))
    before_tp = int(np.count_nonzero(common & (before_labels == 0)))
    after_tp = int(np.count_nonzero(common & (after_labels == 0)))
    before_recall, after_recall = ratio(before_tp, denominator), ratio(after_tp, denominator)
    return {"common_road_pixels": denominator,
            "no_wall": {"true_positive_on_common_road": before_tp, "recall": before_recall},
            "white_walls": {"true_positive_on_common_road": after_tp, "recall": after_recall},
            "delta_recall_percentage_points": difference(before_recall, after_recall)}


def self_check():
    # Deliberately tiny synthetic arrays test set membership, not AI quality.
    before = np.array([[True, True, True, False], [False, True, False, False]])
    after = np.array([[True, False, True, False], [True, True, False, False]])
    before_labels = np.array([[0, 0, 1, 1], [1, 0, 1, 1]])
    after_labels = np.array([[0, 1, 0, 1], [0, 1, 1, 1]])
    change = truth_change(before, after)
    require(change["common_road_pixels"] == 3
            and change["no_wall_road_hidden_with_walls_pixels"] == 1
            and change["road_only_in_wall_condition_pixels"] == 1
            and change["hidden_fraction_of_no_wall_road"] == 0.25,
            "Synthetic GT-intersection self-check failed")
    common = common_road_stats(before, after, before_labels, after_labels)
    require(common["no_wall"]["recall"] == common["white_walls"]["recall"] == 2 / 3,
            "Synthetic common-road recall self-check failed")
    require(common_road_stats(~before & before, after, before_labels, after_labels)
            ["no_wall"]["recall"] is None, "Empty common-road recall must be undefined")
    print("SELF_CHECK_PASS synthetic GT intersection, hidden/added road, common-road recall, empty denominator",
          flush=True)


def state_for_row(row, compare, reference):
    capture = compare.load_capture(Path(row["files"]["original_rgb"]).with_suffix(".json"))
    with Image.open(row["files"]["original_gt"]) as mask:
        raw_truth = np.asarray(mask) == capture["road_mask"]["road_value"]
        full_truth = np.asarray(mask.resize((1024, 576), Image.Resampling.NEAREST)) == capture["road_mask"]["road_value"]
    full_payload = reference.read_json(Path(row["files"]["full_prediction"]))
    crop_payload = reference.read_json(Path(row["files"]["crop_prediction"]))
    full_labels = compare.decode_prediction(full_payload, capture["source"])
    crop_labels = compare.decode_prediction(crop_payload, crop_payload["source"])
    return {"row": row, "capture": capture, "raw_truth": raw_truth,
            "truth": {"A": full_truth, "B": full_truth[288:], "C": full_truth[288:]},
            "labels": {"A": full_labels, "B": full_labels[288:], "C": crop_labels}}


def normalized_conditions(capture):
    normalized = copy.deepcopy(capture["conditions"])
    normalized.pop("roadside_walls")
    shadow = normalized["lighting"]["time_of_day"]["shadow"]
    shadow.pop("enabled")
    shadow.pop("requested_enabled", None)  # absent is the recorded legacy true policy
    return normalized


def compare_pairs(results, states, cameras):
    shadow_rows, wall_rows = [], []
    for camera in cameras:
        old, no_wall, wall = (states[condition][camera] for condition in CONDITIONS)
        for condition, state in zip(CONDITIONS, (old, no_wall, wall), strict=True):
            capture = state["capture"]
            shadow = capture["conditions"]["lighting"]["time_of_day"]["shadow"]
            expected_shadow = condition == CONDITIONS[0]
            require(shadow["enabled"] is expected_shadow
                    and shadow.get("requested_enabled", True) is expected_shadow,
                    f"{camera}: unexpected shadow state in {condition}")
            wall_spec = capture["conditions"]["roadside_walls"]
            if condition != CONDITIONS[2]:
                require(wall_spec is None, f"{camera}: no-wall condition contains walls")
            else:
                require(isinstance(wall_spec, dict)
                        and wall_spec.get("color", "").lower() == "#ffffff"
                        and wall_spec.get("height_m") == 10 and wall_spec.get("road_width_lt_m") == 6
                        and wall_spec.get("surface", {}).get("pattern") == "UNIFORM_NO_TEXTURE",
                        f"{camera}: unexpected white-wall specification")
        require(normalized_conditions(old["capture"]) == normalized_conditions(no_wall["capture"])
                == normalized_conditions(wall["capture"]),
                f"{camera}: camera, GIS, weather, placement, sun/sky or nonexperimental render conditions changed")
        require(old["capture"]["appearance_revision"] == no_wall["capture"]["appearance_revision"]
                == wall["capture"]["appearance_revision"], f"{camera}: ground/manhole appearance revision changed")
        require(old["capture"]["road_mask"]["sha256"] == no_wall["capture"]["road_mask"]["sha256"]
                and np.array_equal(old["raw_truth"], no_wall["raw_truth"]),
                f"{camera}: shadow-only pair must have byte-identical GT")
        own_delta_shadow = {method: {key: difference(old["row"][method][key], no_wall["row"][method][key])
                                    for key in METRICS} for method in METHOD_TITLES}
        own_delta_wall = {method: {key: difference(no_wall["row"][method][key], wall["row"][method][key])
                                  for key in METRICS} for method in METHOD_TITLES}
        shadow_rows.append({"camera": camera, "ground_truth_sha256_identical": True,
                            "original_rgb_identical": old["capture"]["source"]["sha256"] == no_wall["capture"]["source"]["sha256"],
                            "delta_percentage_points": own_delta_shadow})
        wall_rows.append({
            "camera": camera, "own_ground_truth_delta_percentage_points": own_delta_wall,
            "ground_truth_changes": {
                "original_1920x1080": truth_change(no_wall["raw_truth"], wall["raw_truth"]),
                "original_lower_1920x540": truth_change(no_wall["raw_truth"][540:], wall["raw_truth"][540:]),
                "A_native_1024x576": truth_change(no_wall["truth"]["A"], wall["truth"]["A"]),
                "B_C_native_lower_1024x288": truth_change(no_wall["truth"]["C"], wall["truth"]["C"])},
            "common_road_recall": {
                method: common_road_stats(no_wall["truth"][method], wall["truth"][method],
                                          no_wall["labels"][method], wall["labels"][method])
                for method in METHOD_TITLES}})

    def macro_delta(before, after):
        return {method: {key: difference(results[before]["aggregates"][method]["macro"][key],
                                        results[after]["aggregates"][method]["macro"][key])
                         for key in METRICS} for method in METHOD_TITLES}

    common_summary = {}
    for method in METHOD_TITLES:
        values = [row["common_road_recall"][method] for row in wall_rows]
        denominator = sum(v["common_road_pixels"] for v in values)
        entry = {"photo_count": len(values), "photos_with_common_road": sum(v["common_road_pixels"] > 0 for v in values)}
        for condition in ("no_wall", "white_walls"):
            tp = sum(v[condition]["true_positive_on_common_road"] for v in values)
            entry[condition] = {"macro_recall": mean([v[condition]["recall"] for v in values]),
                                "pooled_recall": ratio(tp, denominator),
                                "pooled_true_positive": tp, "pooled_common_road_pixels": denominator}
        entry["macro_delta_recall_percentage_points"] = difference(
            entry["no_wall"]["macro_recall"], entry["white_walls"]["macro_recall"])
        common_summary[method] = entry

    return {
        "shadow_effect_no_walls": {
            "before": CONDITIONS[0], "after": CONDITIONS[1], "rows": shadow_rows,
            "same_ground_truth_required_and_verified": True,
            "macro_delta_percentage_points": macro_delta(CONDITIONS[0], CONDITIONS[1])},
        "wall_effect_no_shadows": {
            "before": CONDITIONS[1], "after": CONDITIONS[2], "rows": wall_rows,
            "own_ground_truth_macro_delta_percentage_points": macro_delta(CONDITIONS[1], CONDITIONS[2]),
            "common_road_recall": common_summary,
            "interpretation": "Own-GT IoU includes changed visible geometry. Assess common-road recall and hidden-road loss separately.",
            "GCTV59-2_note": WALL_NOTE}}


def percent(value):
    return "정의 불가" if value is None else f"{100 * value:.2f}%"


def font(path, size):
    return ImageFont.truetype(str(path), size)


def rgb_panel(state, method, size):
    key = "original_rgb" if method == "A" else "cropped_rgb"
    with Image.open(state["row"]["files"][key]) as source:
        return source.convert("RGB").resize(size, Image.Resampling.LANCZOS)


def error_panel(state, method, size):
    truth, labels = state["truth"][method], state["labels"][method]
    key = "original_rgb" if method == "A" else "cropped_rgb"
    with Image.open(state["row"]["files"][key]) as source:
        background = np.asarray(source.convert("RGB").resize(
            (labels.shape[1], labels.shape[0]), Image.Resampling.BILINEAR))
    colored = background.astype(np.float32) * 0.45
    road = labels == 0
    for mask, color in [(truth & road, (35, 185, 92)), (~truth & road, (235, 61, 69)),
                        (truth & ~road, (45, 121, 235))]:
        colored[mask] = 0.18 * background[mask] + 0.82 * np.array(color)
    return Image.fromarray(colored.astype(np.uint8)).resize(size, Image.Resampling.NEAREST)


def draw_comparison(states, cameras, output, font_path, *, method="A", raw=False):
    panel_width = 640
    panel_height = 360 if method == "A" else 180
    width, gap, margin = 1984, 12, 20
    row_height = panel_height + 72
    canvas = Image.new("RGB", (width, 165 + len(cameras) * row_height + 72), "#f5f7fb")
    draw = ImageDraw.Draw(canvas)
    title, regular, small = font(font_path, 30), font(font_path, 22), font(font_path, 19)
    heading = "실제 촬영 원본 RGB · 세 조건 비교" if raw else f"세 조건 AI 오류 비교 · {METHOD_TITLES[method]}"
    draw.text((margin, 18), heading, font=title, fill="#14213d")
    note = ("1920×1080 원본을 표시용으로만 축소했습니다. AI 입력 사진을 편집해 조건을 만들지 않았습니다."
            if raw else "초록=맞춘 도로(TP) · 빨강=과검출(FP) · 파랑=놓친 도로(FN). 각 조건의 보이는 도로 정답으로 채점.")
    draw.text((margin, 64), note, font=small, fill="#334155")
    draw.text((margin, 95), "투영그림자만 끕니다. 태양·주변광과 물체 면 방향에 따른 명암은 남습니다.", font=small, fill="#334155")
    for column, condition in enumerate(CONDITIONS):
        draw.text((margin + column * (panel_width + gap), 130), TITLES[condition], font=regular, fill="#14213d")
    for row_index, camera in enumerate(cameras):
        y = 165 + row_index * row_height
        for column, condition in enumerate(CONDITIONS):
            x = margin + column * (panel_width + gap)
            state = states[condition][camera]
            description = camera
            if not raw:
                metrics = state["row"][method]
                description += f" · IoU {percent(metrics['iou'])} · 재현율 {percent(metrics['recall'])}"
            draw.text((x, y + 5), description, font=regular, fill="#14213d")
            panel = rgb_panel(state, "A", (panel_width, panel_height)) if raw else error_panel(
                state, method, (panel_width, panel_height))
            canvas.paste(panel, (x, y + 40))
    footer_y = 165 + len(cameras) * row_height
    draw.text((margin, footer_y + 7), WALL_NOTE, font=small, fill="#334155")
    draw.text((margin, footer_y + 36), "기존에 사용한 합성 튜닝 5시점이며 현장·통행·폭 정확도 검증이 아닙니다.", font=small, fill="#334155")
    canvas.save(output)


def draw_representative(states, camera, output, font_path):
    width, panel_width, panel_height = 1984, 640, 360
    canvas = Image.new("RGB", (width, 1010), "#f5f7fb")
    draw = ImageDraw.Draw(canvas)
    title, regular, small = font(font_path, 30), font(font_path, 22), font(font_path, 19)
    draw.text((20, 15), f"{camera} · 위: 실제 원본 RGB / 아래: A 전체 입력·전체 채점 오류", font=title, fill="#14213d")
    draw.text((20, 62), "초록=맞춘 도로 · 빨강=과검출 · 파랑=놓친 도로. 각 조건 자체 정답이므로 가려진 도로량도 별도 확인.", font=small, fill="#334155")
    for index, condition in enumerate(CONDITIONS):
        state = states[condition][camera]
        x = 20 + index * 652
        draw.text((x, 105), TITLES[condition], font=regular, fill="#14213d")
        canvas.paste(rgb_panel(state, "A", (panel_width, panel_height)), (x, 143))
        m = state["row"]["A"]
        draw.text((x, 527), f"IoU {percent(m['iou'])} · 정밀도 {percent(m['precision'])}", font=regular, fill="#14213d")
        draw.text((x, 561), f"재현율 {percent(m['recall'])}", font=regular, fill="#14213d")
        canvas.paste(error_panel(state, "A", (panel_width, panel_height)), (x, 600))
    draw.text((20, 975), WALL_NOTE, font=small, fill="#334155")
    canvas.save(output)


def draw_occlusion(states, cameras, output, font_path):
    canvas = Image.new("RGB", (1984, 165 + len(cameras) * 428 + 60), "#f5f7fb")
    draw = ImageDraw.Draw(canvas)
    title, regular, small = font(font_path, 30), font(font_path, 22), font(font_path, 19)
    draw.text((20, 18), "흰벽 설정 전후 도로 정답 변화 · 전체 1024×576 채점 격자", font=title, fill="#14213d")
    draw.text((20, 64), "우측: 초록=공통 도로 · 주황=벽 조건에서 가려진 도로 · 보라=벽 조건에만 있는 도로", font=small, fill="#334155")
    draw.text((20, 98), "가림은 기하 정답의 차이이며 AI 검출 결과가 아닙니다. 좌·중: 흰색=도로, 검정=비도로.", font=small, fill="#334155")
    for x, label in [(20, "그림자 없음 · 벽 없음 GT"), (672, "그림자 없음 · 흰벽 GT"), (1324, "두 조건 GT 차이")]:
        draw.text((x, 130), label, font=regular, fill="#14213d")
    for index, camera in enumerate(cameras):
        y = 165 + index * 428
        before = states[CONDITIONS[1]][camera]["truth"]["A"]
        after = states[CONDITIONS[2]][camera]["truth"]["A"]
        colored = np.zeros((*before.shape, 3), dtype=np.uint8)
        colored[before & after] = (35, 185, 92)
        colored[before & ~after] = (245, 153, 40)
        colored[~before & after] = (171, 84, 223)
        change = truth_change(before, after)
        for x, truth in [(20, before), (672, after)]:
            draw.text((x, y + 5), camera, font=regular, fill="#14213d")
            panel = Image.fromarray((truth * 255).astype(np.uint8)).convert("RGB").resize((640, 360), Image.Resampling.NEAREST)
            canvas.paste(panel, (x, y + 40))
        draw.text((1324, y + 5), f"가려짐 {change['no_wall_road_hidden_with_walls_pixels']:,} px"
                  f" ({percent(change['hidden_fraction_of_no_wall_road'])})", font=regular, fill="#14213d")
        canvas.paste(Image.fromarray(colored).resize((640, 360), Image.Resampling.NEAREST), (1324, y + 40))
    draw.text((20, canvas.height - 45), WALL_NOTE, font=small, fill="#334155")
    canvas.save(output)


def main():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    here = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=here.parents[3])
    parser.add_argument("--reference-evaluator", type=Path, default=here.parent / "EXP-20261111-07/evaluate.py")
    parser.add_argument("--old-full-report", type=Path, default=here.parent / "EXP-20261111-07/manholes-full/results.json")
    parser.add_argument("--old-crop-report", type=Path, default=here.parent / "EXP-20261111-06/manholes/crop-attempt-01/results.json")
    parser.add_argument("--no-wall-full-report", type=Path, default=here / "no-shadows-no-walls/full/results.json")
    parser.add_argument("--no-wall-crop-report", type=Path, default=here / "no-shadows-no-walls/crop-attempt-01/results.json")
    parser.add_argument("--white-wall-full-report", type=Path, default=here / "no-shadows-white-walls/full/results.json")
    parser.add_argument("--white-wall-crop-report", type=Path, default=here / "no-shadows-white-walls/crop-attempt-01/results.json")
    parser.add_argument("--output", type=Path, default=here / "evaluation-attempt-01")
    parser.add_argument("--font", type=Path, default=Path("C:/Windows/Fonts/malgun.ttf"))
    parser.add_argument("--representative-camera", default="GCTV3-1")
    parser.add_argument("--self-check", action="store_true")
    args = parser.parse_args()
    if args.self_check:
        self_check()
        return 0
    require(args.output.resolve().is_relative_to(here) and args.output.resolve() != here,
            "All evaluator outputs must stay in a new subdirectory of EXP-20261111-08")
    args.output = args.output.resolve()
    args.output.mkdir(parents=True, exist_ok=False)
    report = {"experiment_id": "EXP-20261111-08", "status": "RUNNING",
              "new_inference_runs_by_evaluator": 0, "primary_aggregate": "macro_unweighted_per_photo",
              "methods": METHOD_TITLES, "conditions": {}, "limitations": [
                  "Five previously used synthetic tuning views; no independent or field validation.",
                  "A and B/C have different evaluation regions; do not claim improvement from A-to-C.",
                  "Wall-condition own-GT IoU may change when road becomes hidden. Common-road recall is separate.",
                  WALL_NOTE]}
    reference = None

    def save():
        (args.output / "comparison-summary.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8", newline="\n")

    def event(name, **fields):
        line = "event=" + name + " " + " ".join(f"{key}={json.dumps(value, ensure_ascii=False)}" for key, value in fields.items())
        with (args.output / "evaluation-events.log").open("a", encoding="utf-8") as log:
            log.write(line.rstrip() + "\n")
        print(line, flush=True)

    try:
        reference = load_reference(args.reference_evaluator.resolve())
        compare, segment = reference.load_tools(args.repo)
        require(args.representative_camera in reference.CAMERAS, "Representative camera must be one of the recorded five")
        report["code"] = {str(path.resolve()): segment.sha256_file(path) for path in (
            Path(__file__), args.reference_evaluator, Path(compare.__file__), Path(segment.__file__))}
        self_check()
        event("SELF_CHECK", status="PASS", data_kind="TINY_SYNTHETIC_NOT_AI_VALIDATION")
        states = {}
        reports = [(args.old_full_report, args.old_crop_report),
                   (args.no_wall_full_report, args.no_wall_crop_report),
                   (args.white_wall_full_report, args.white_wall_crop_report)]
        for condition, (full_path, crop_path) in zip(CONDITIONS, reports, strict=True):
            result, _panels = reference.evaluate_condition(full_path.resolve(), crop_path.resolve(), compare, segment)
            report["conditions"][condition] = result
            states[condition] = {row["camera"]: state_for_row(row, compare, reference) for row in result["rows"]}
            save()
            event("CONDITION_EVALUATED", condition=condition, photos=len(result["rows"]))
        require(all(report["conditions"][condition]["full_model"] == report["conditions"][CONDITIONS[0]]["full_model"]
                    for condition in CONDITIONS), "Models differ between experimental conditions")
        report["comparisons"] = compare_pairs(report["conditions"], states, reference.CAMERAS)
        report["paired_validation"] = {
            "same_camera_GIS_placements_weather_sun_sky_and_appearance": True,
            "shadow_only_no_wall_pairs_identical_GT": True,
            "conditions": {condition: {camera: {
                "sidecar": state["capture"]["sidecar"],
                "sidecar_sha256": state["capture"]["sidecar_sha256"],
                "appearance_revision": state["capture"]["appearance_revision"],
                "lighting": state["capture"]["conditions"]["lighting"],
                "roadside_walls": state["capture"]["conditions"]["roadside_walls"]}
                for camera, state in states[condition].items()} for condition in CONDITIONS}}
        event("PAIRED_CONDITIONS_VERIFIED", photos_per_condition=5)
        save()
        figures = []

        def record(filename):
            figures.append({"file": filename, "sha256": segment.sha256_file(args.output / filename)})

        for condition in CONDITIONS:
            name = f"{condition}-abc-table.png"
            reference.draw_table(TITLES[condition], report["conditions"][condition], args.output / name, args.font)
            record(name)
        for camera in reference.CAMERAS:
            name = f"{camera}-original-three-conditions.png"
            draw_comparison(states, [camera], args.output / name, args.font, raw=True)
            record(name)
        name = "all-original-three-conditions.png"
        draw_comparison(states, reference.CAMERAS, args.output / name, args.font, raw=True)
        record(name)
        for method in METHOD_TITLES:
            name = f"all-{method}-errors-three-conditions.png"
            draw_comparison(states, reference.CAMERAS, args.output / name, args.font, method=method)
            record(name)
        name = f"{args.representative_camera}-original-and-A-errors.png"
        draw_representative(states, args.representative_camera, args.output / name, args.font)
        record(name)
        name = "wall-ground-truth-occlusion.png"
        draw_occlusion(states, reference.CAMERAS, args.output / name, args.font)
        record(name)
        report["figures"] = figures
        report["status"] = "EVALUATED"
        event("EVALUATION_FINISHED", status="EVALUATED", metric_rows=45, figure_count=len(figures))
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
