"""Evaluate 18 frozen facade-trial predictions without running a model."""
from __future__ import annotations

import argparse
import csv
import importlib.util
import json
import sys
import traceback
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont
from runner import CAMERAS, HERE, PHASES, artifact, fingerprint, load_cases, read, require, write

METRICS = ("iou", "precision", "recall")
COUNTS = ("true_positive", "false_positive", "false_negative", "true_negative")
TITLES = {"brick": "기존 적벽돌", "no-walls": "벽 없음", "facade": "건물형 외벽"}
COMPARISONS = (("no_walls_minus_brick", "brick", "no-walls"),
               ("facade_minus_brick", "brick", "facade"),
               ("facade_minus_no_walls", "no-walls", "facade"))


def criteria(camera, metrics, width, expectation):
    if camera == "GCTV4-4":
        return {"status": "NOT_DECIDED", "passes": None, "numeric_tolerance": None,
                "reason": "Maintaining the historical level has no agreed numerical tolerance.",
                "historical_reference": expectation,
                "delta_from_historical_precision": None if metrics["precision"] is None or expectation.get("historical_precision") is None
                else metrics["precision"] - expectation["historical_precision"],
                "delta_from_historical_width_m": None if width.get("width_m") is None or expectation.get("historical_width_m") is None
                else width["width_m"] - expectation["historical_width_m"]}
    if camera != "GCTV3-1":
        return {"status": "DIAGNOSTIC_ONLY", "passes": None, "reason": "No individual acceptance threshold was preregistered."}
    require(expectation["precision_min"] == .45 and expectation["unadjusted_width_min_m"] == 4.5,
            "GCTV3_PREREGISTERED_CRITERIA_CHANGED")
    p = None if metrics["precision"] is None else metrics["precision"] >= expectation["precision_min"]
    w = None if width["status"] != "estimated" or width.get("width_m") is None else width["width_m"] >= expectation["unadjusted_width_min_m"]
    ready = p is not None and w is not None
    return {"status": ("PASS" if p and w else "FAIL") if ready else "NOT_EVALUATED",
            "passes": p and w if ready else None, "precision_min": .45, "precision_passes": p,
            "unadjusted_width_min_m": 4.5, "width_passes": w}


def width_diagnostic(width):
    scan, bottleneck = width.get("scan") or {}, width.get("bottleneck") or {}
    ys = [p["y"] for p in scan.get("roi_points", [])]
    line = bottleneck.get("reference_line") or []
    return {"status": width["status"], "raw_before_epsilon_m": width.get("width_m"),
            "reference_width_m": width["reference_width_m"], "ratio": width.get("ratio"),
            "roi_points_source_pixels": scan.get("roi_points"),
            "roi_source_y_min": min(ys) if ys else None, "roi_source_y_max": max(ys) if ys else None,
            "bottleneck_source_y": line[0]["y"] if line else None,
            "bottleneck_mask_y": bottleneck.get("mask_y"), "bottleneck_mask_y_other": bottleneck.get("mask_y_other"),
            "coordinate_space": "Original 1920x1080 RGB; mask_y is separately in the 1024x576 prediction",
            "human_confirmed": width.get("human_confirmed"), "review_required": width.get("review_required"),
            "passability": width.get("passability"), "independent_width_accuracy": "NOT_EVALUATED"}


def difference(a, b):
    return None if a is None or b is None else b - a


def mean(values):
    defined = [v for v in values if v is not None]
    return {"n": len(defined), "value": float(np.mean(defined)) if defined else None}


def phase_means(rows):
    result = {}
    for phase in PHASES:
        selected = [r for r in rows if r["phase"] == phase and r["status"] == "EVALUATED"]
        counts = {k: sum(r["metrics"][k] for r in selected) for k in COUNTS}
        tp, fp, fn = (counts[k] for k in COUNTS[:3])
        result[phase] = {"planned_photos": len(CAMERAS), "evaluated_photos": len(selected),
                         "macro": {k: mean([r["metrics"][k] for r in selected]) for k in METRICS},
                         "raw_width_mean": mean([r["width_result"].get("width_m") for r in selected]),
                         "pooled": {**counts, "iou": tp / (tp + fp + fn) if tp + fp + fn else None,
                                    "precision": tp / (tp + fp) if tp + fp else None,
                                    "recall": tp / (tp + fn) if tp + fn else None},
                         "primary_aggregation": "macro: each of six photos has equal weight; pooled is separate"}
    return result


def compare_truth(a, b):
    require(a.shape == b.shape, "GROUND_TRUTH_GRID_MISMATCH")
    return {"width": a.shape[1], "height": a.shape[0], "different_pixels": int(np.count_nonzero(a != b)),
            "before_road_pixels": int(np.count_nonzero(a)), "after_road_pixels": int(np.count_nonzero(b)),
            "common_road_pixels": int(np.count_nonzero(a & b)),
            "before_only_road_pixels": int(np.count_nonzero(a & ~b)),
            "after_only_road_pixels": int(np.count_nonzero(~a & b)), "exactly_equal": bool(np.array_equal(a, b))}


def paired_results(rows, arrays, full_truth):
    result = {}
    for camera in CAMERAS:
        result[camera] = {}
        for name, before_phase, after_phase in COMPARISONS:
            before, after = [next(r for r in rows if r["camera"] == camera and r["phase"] == phase)
                             for phase in (before_phase, after_phase)]
            gt = compare_truth(full_truth[before["id"]], full_truth[after["id"]])
            pair = {"status": "NOT_EVALUATED", "before": before["id"], "after": after["id"],
                    "ground_truth_original": gt, "appearance_only_pair": name == "facade_minus_brick",
                    "ground_truth_policy": "Brick/facade must have identical GT; no-walls changes visible-road occlusion."}
            if before["status"] == after["status"] == "EVALUATED":
                _, la, ta = arrays[before["id"]]
                _, lb, tb = arrays[after["id"]]
                common = ta & tb
                common_n = int(np.count_nonzero(common))
                pair.update(status="EVALUATED", ground_truth_evaluation=compare_truth(ta, tb),
                            after_minus_before={**{k: difference(before["metrics"][k], after["metrics"][k]) for k in METRICS},
                                                "raw_before_epsilon_m": difference(before["width_result"].get("width_m"), after["width_result"].get("width_m"))},
                            common_visible_road={"road_pixels": common_n,
                                "before_true_positive": int(np.count_nonzero(common & (la == 0))),
                                "after_true_positive": int(np.count_nonzero(common & (lb == 0))),
                                "before_recall": int(np.count_nonzero(common & (la == 0))) / common_n if common_n else None,
                                "after_recall": int(np.count_nonzero(common & (lb == 0))) / common_n if common_n else None})
            if name == "facade_minus_brick" and (not gt["exactly_equal"] or not pair.get("ground_truth_evaluation", {"exactly_equal": True})["exactly_equal"]):
                pair.update(status="CONDITION_MISMATCH", reason="Brick/facade GT differs; an appearance-only improvement cannot be inferred.")
            result[camera][name] = pair
    return result


def pct(value):
    return "미산출" if value is None else f"{value * 100:.2f}%"


def width_text(value):
    return "미산출" if value is None else f"{value:.3f}m"


def number_text(value):
    return "없음" if value is None else f"{value:.2f}"


def figures(rows, arrays, output, helper, font_path):
    title, normal, small = (ImageFont.truetype(str(font_path), n) for n in (30, 22, 18))
    paths = []
    pw, ph, gap, margin = 480, 270, 16, 24
    for camera in CAMERAS:
        canvas = Image.new("RGB", (2016, 1490), "#f5f7fb")
        draw = ImageDraw.Draw(canvas)
        draw.text((margin, 18), f"{camera} · 적벽돌 / 벽 없음 / 건물형 외벽 · B2 512×512 · 전체 사진", font=title, fill="#14213d")
        draw.text((margin, 64), "GT=보이는 기하 도로 · 오류 초록=맞춘 도로(TP) / 빨강=과검출(FP) / 파랑=누락(FN)", font=small, fill="#334155")
        draw.text((margin, 90), "AI 도로=흰색 · 폭 측정: 보라 ROI / 노랑 기준선 / 하늘색 통로 · 모든 패널은 원본 16:9 비율", font=small, fill="#334155")
        for ri, phase in enumerate(PHASES):
            row = next(r for r in rows if r["camera"] == camera and r["phase"] == phase)
            y = 130 + ri * 420
            draw.text((margin, y), TITLES[phase], font=normal, fill="#14213d")
            if row["status"] != "EVALUATED":
                draw.text((margin, y + 48), f"미평가: {row['status']}", font=normal, fill="#9b2020")
                continue
            case, labels, truth = arrays[row["id"]]
            with Image.open(case["capture"]["image"]) as opened:
                rgb = opened.convert("RGB").resize((pw, ph), Image.Resampling.LANCZOS)
            # Show the exact scored GT grid, using the same nearest-neighbour display scaling as labels.
            gt = Image.fromarray(np.where(truth, 255, 0).astype(np.uint8)).convert("RGB").resize((pw, ph), Image.Resampling.NEAREST)
            state = {"truth": {"A": truth}, "labels": {"A": labels},
                     "row": {"files": {"original_rgb": case["capture"]["image"]}}}
            errors = helper.error_panel(state, "A", (pw, ph))
            measured = Image.fromarray(np.where(labels == 0, 255, 0).astype(np.uint8)).convert("RGB").resize((pw, ph), Image.Resampling.NEAREST)
            md, width = ImageDraw.Draw(measured), row["width_result"]
            point = lambda p: (p["x"] / 1920 * pw, p["y"] / 1080 * ph)
            if width.get("scan"):
                points = [point(p) for p in width["scan"]["roi_points"]]
                if points:
                    md.line(points + points[:1], fill="#d14ff5", width=3)
            if width.get("bottleneck"):
                for key, color in (("reference_line", "#ffff00"), ("free_line", "#00eaff")):
                    md.line([point(p) for p in width["bottleneck"][key]], fill=color, width=4)
            for col, (caption, image) in enumerate(zip(("원본 RGB", "평가에 쓴 도로 GT", "AI 오류 겹쳐 보기", "AI 도로 · 자동 ROI · 병목 측정선"), (rgb, gt, errors, measured), strict=True)):
                x = margin + col * (pw + gap)
                draw.text((x, y + 34), caption, font=small, fill="#14213d")
                canvas.paste(image, (x, y + 64))
            m, d = row["metrics"], row["width_diagnostic"]
            draw.text((margin, y + 343), f"IoU {pct(m['iou'])} · 정밀도 {pct(m['precision'])} · 재현율 {pct(m['recall'])} · 차감 전 폭 {width_text(width.get('width_m'))} · 기준 {row['criteria']['status']}", font=normal, fill="#14213d")
            draw.text((margin, y + 376), f"GIS 환산 입력 {width_text(d['reference_width_m'])} · ROI 원본 y {number_text(d['roi_source_y_min'])}~{number_text(d['roi_source_y_max'])} · 병목 원본 y {number_text(d['bottleneck_source_y'])} / 1080", font=small, fill="#334155")
        draw.text((margin, 1410), "벽은 GIS 폭 6m 미만 도로에만 적용. 건물형/적벽돌 GT 동일 여부는 결과 JSON에서 별도 검증합니다.", font=small, fill="#334155")
        draw.text((margin, 1440), "정밀도·재현율·IoU와 자동 폭은 별개입니다. GIS폭은 환산 입력이며 독립 실측 정답·통행 판정·폭 정확도 KPI가 아닙니다.", font=small, fill="#334155")
        target = output / f"{camera}-comparison.png"
        canvas.save(target)
        paths.append(artifact(target))
    return paths


def write_csv(rows, target):
    fields = ["id", "phase", "camera", "status", *METRICS, *COUNTS, "raw_before_epsilon_m", "reference_width_m",
              "width_status", "roi_source_y_min", "roi_source_y_max", "bottleneck_source_y", "bottleneck_mask_y", "criteria_status"]
    with target.open("w", encoding="utf-8-sig", newline="") as out:
        writer = csv.DictWriter(out, fieldnames=fields)
        writer.writeheader()
        for row in rows:
            record = {key: row[key] for key in fields[:4]}
            if row["status"] == "EVALUATED":
                record.update({key: row["metrics"][key] for key in (*METRICS, *COUNTS)})
                record.update({key: row["width_diagnostic"][key] for key in fields if key in row["width_diagnostic"] and key != "status"})
                record.update(width_status=row["width_result"]["status"], criteria_status=row["criteria"]["status"])
            writer.writerow(record)


def markdown(summary, output):
    import os
    link = lambda p: Path(os.path.relpath(p, HERE)).as_posix()
    lines = ["# 건물형 외벽의 도로 인식·자동 폭 비교", "",
             f"실험 상태: **{summary['status']}**. 고정 dev의 6카메라 × 3조건, 계획 18장입니다. 기존 사진으로 외형을 고른 뒤 같은 카메라에서 비교한 튜닝용 합성 진단이며 독립 검증·현장 KPI가 아닙니다.", "",
             "| 조건 | 평가 사진/계획 | 평균 IoU | 평균 정밀도 | 평균 재현율 |",
             "|---|---:|---:|---:|---:|"]
    for phase in PHASES:
        m = summary["phase_means"][phase]
        lines.append(f"| {TITLES[phase]} | {m['evaluated_photos']}/{m['planned_photos']} | {pct(m['macro']['iou']['value'])} | {pct(m['macro']['precision']['value'])} | {pct(m['macro']['recall']['value'])} |")
    lines += ["", "사진별 지표를 동일한 비중으로 평균했습니다. 픽셀을 합친 pooled 지표는 JSON에 별도로 보관했습니다. 실패·미실행 사진은 18장 계획 분모에서 제외하지 않습니다.", "",
              "| 사진 | 조건 | IoU | 정밀도 | 재현율 | 차감 전 자동 폭 | 기준 판정 |",
              "|---|---|---:|---:|---:|---:|---|"]
    for camera in CAMERAS:
        for phase in PHASES:
            row = next(r for r in summary["results"] if r["camera"] == camera and r["phase"] == phase)
            if row["status"] == "EVALUATED":
                m, w = row["metrics"], row["width_result"]
                lines.append(f"| {camera} | {TITLES[phase]} | {pct(m['iou'])} | {pct(m['precision'])} | {pct(m['recall'])} | {width_text(w.get('width_m'))} | {row['criteria']['status']} |")
            else:
                lines.append(f"| {camera} | {TITLES[phase]} | 미평가 | 미평가 | 미평가 | 미산출 | {row['status']} |")
    lines += ["", "GCTV3-1은 정밀도 45% 이상·차감 전 폭 4.5m 이상을 반올림 전 값으로 확인합니다. GCTV4-4의 과거 약 11.5m 수준 유지에는 허용오차가 없어 NOT_DECIDED입니다. 나머지 네 카메라는 진단용이며 임의 합격선을 만들지 않았습니다.", "",
              f"적벽돌/건물형 GT 동일 조건: **{summary['facade_ground_truth_status']}**. 불일치가 있으면 외형만 바꾼 개선으로 해석할 수 없습니다.", "",
              "## 실제 사진과 측정선", ""]
    for figure in summary["figures"]:
        lines += [f"![{Path(figure['path']).stem}]({link(figure['path'])})", ""]
    lines += ["## 해석과 원자료", "",
              "정밀도는 AI가 도로라고 표시한 영역 중 GT 도로의 비율(TP/(TP+FP)), 재현율은 GT 도로를 찾아낸 비율(TP/(TP+FN)), IoU는 GT와 예측 합집합 중 겹친 비율(TP/(TP+FP+FN))입니다.", "",
              "원본 전체 1920×1080을 기존 B2의 512×512 입력으로 처리하고 결과 1024×576과 NEAREST 축소 GT로 채점했습니다. 벽 없음은 가려진 도로의 범위가 달라질 수 있으므로 각 사진 자체의 보이는 GT로 평가하고, 공통 도로 재현율·GT 변화도 따로 보관했습니다.", "",
              "폭은 원형 estimate_photo_width.mjs의 자동 ROI·완주 통로 병목 결과이며 0.3m를 차감하지 않았습니다. GIS폭은 환산 입력으로만 썼으며 독립 폭 정답이 아닙니다. ROI·병목이 사진 위쪽에 있을 수도 있으므로 원본 좌표 y와 실제 측정선을 함께 봐야 합니다. human_confirmed=false·review_required=true·passability=null인 검토 전 초안입니다.", "",
              f"실행: 계획 18장, 실제 모델 forward {summary['forward_count']}회. 추론 완료 {summary['runner_counts'].get('COMPLETED',0)}, 실패 {summary['runner_counts'].get('FAILED',0)}, 미실행 {summary['runner_counts'].get('NOT_RUN',0)}. 코드·기준·모델의 무결성 검사는 수치의 현장 정확도를 증명하지 않습니다.", "",
              f"[전체 수치·차이·GT 검사 JSON]({link(output/'comparison-summary.json')}) · [18행 지표 CSV]({link(output/'metrics.csv')})", ""]
    for row in summary["results"]:
        if row.get("capture"):
            c = row["capture"]
            refs = [f"[원본]({link(c['image'])})", f"[GT]({link(c['road_mask']['path'])})", f"[촬영 JSON]({link(c['sidecar'])})"]
            for key, label in (("prediction", "AI RLE"), ("width", "폭·ROI·병목 원본")):
                if row.get(key):
                    refs.append(f"[{label}]({link(row[key]['path'])})")
            lines.append(f"- {row['id']}: " + " · ".join(refs))
    (HERE / "report.md").write_text("\n".join(lines) + "\n", encoding="utf-8")


def run(args):
    args.output.mkdir(parents=True, exist_ok=False)
    summary = {"schema": "firelane.facade-evaluation.v1", "status": "RUNNING", "results": [], "figures": []}
    try:
        runner, config, plan = read(args.runner), read(HERE / "config.json"), read(HERE / "plan.json")
        require(tuple(PHASES) == ("brick", "no-walls", "facade") and len(CAMERAS) == 6, "SIX_CAMERAS_THREE_PHASES_REQUIRED")
        require(list(CAMERAS) == [f"GCTV{c['gctv']}-{c['direction']}" for c in plan["cameras"]], "PLAN_CAMERA_ORDER_MISMATCH")
        require(runner["status"] in ("COMPLETED", "PARTIAL"), "RUNNER_FINAL_STATUS_NOT_EVALUABLE")
        require(runner.get("integrity_unchanged") is True, "RUNNER_INTEGRITY_NOT_CONFIRMED")
        require(runner["source_before"] == runner["source_after"] and runner["registered_source_before"] == runner["registered_source_after"]
                and runner["model_before"] == runner["model_after"], "RUNNER_FINAL_HASH_MISMATCH")
        snapshot = Path(runner["snapshot_repo"])
        sys.path.insert(0, str(snapshot / "tools"))
        import compare_scene3d_captures as compare
        require(Path(compare.__file__).resolve() == (snapshot / "tools/compare_scene3d_captures.py").resolve(), "WRONG_COMPARE_IMPORT")
        require(artifact(HERE / "config.json") == runner["config"], "CONFIG_CHANGED")
        require(runner["registered_source_before"] == fingerprint(snapshot, config["source_sha256"]), "SNAPSHOT_SOURCE_CHANGED")
        cases, conditions = load_cases(HERE, compare)
        require(len(cases) == len(runner["results"]) == runner["planned_count"] == 18, "EIGHTEEN_RESULTS_REQUIRED")
        summary.update(runner_result=artifact(args.runner), evaluator_script=artifact(__file__), config=artifact(HERE / "config.json"),
                       plan=artifact(HERE / "plan.json"), runner_counts=runner["counts"], forward_count=runner["forward_count"],
                       condition_pairs=conditions, planned_count=18, phase_order=list(PHASES), camera_order=list(CAMERAS),
                       units={"metrics_and_deltas": "fraction; 0.01 difference = 1 percentage point",
                              "width": "metres, before any epsilon deduction", "image_coordinates": "pixels"})
        arrays, full_truth = {}, {}
        for case, saved in zip(cases, runner["results"], strict=True):
            require(saved["id"] == case["id"], "CASE_ORDER_MISMATCH")
            row = dict(saved)
            mask = case["capture"]["road_mask"]
            with Image.open(mask["path"]) as image:
                full_truth[case["id"]] = np.asarray(image) == mask["road_value"]
            if saved["status"] == "COMPLETED":
                require(artifact(saved["prediction"]["path"]) == saved["prediction"], "PREDICTION_CHANGED")
                require(artifact(saved["width"]["path"]) == saved["width"], "WIDTH_RESULT_CHANGED")
                payload = read(saved["prediction"]["path"])
                labels = compare.decode_prediction(payload, case["capture"]["source"])
                require(labels.shape == (576, 1024), "FULL_PREDICTION_GRID_REQUIRED")
                metrics = compare.road_metrics(labels, Path(mask["path"]), road_value=mask["road_value"])
                width = read(saved["width"]["path"])
                require(width["source"] == case["capture"]["source"], "WIDTH_SOURCE_MISMATCH")
                require(width["reference_width_m"] == case["width_reference"]["reference_width_m"], "WIDTH_GIS_REFERENCE_MISMATCH")
                require(width["schema"] == "firelane.photo-width.v2" and width["method"] == "connected-road-minimum-v1", "WIDTH_CONTRACT_MISMATCH")
                require(width["human_confirmed"] is False and width["review_required"] is True and width["passability"] is None, "WIDTH_IS_NOT_A_CONFIRMED_PASSABILITY")
                row.update(status="EVALUATED", metrics=metrics, width_result=width, width_diagnostic=width_diagnostic(width),
                           criteria=criteria(case["camera"], metrics, width, config.get("expectation", {}).get(case["camera"], {})))
                with Image.open(mask["path"]) as image:
                    truth = np.asarray(image.resize((labels.shape[1], labels.shape[0]), Image.Resampling.NEAREST)) == mask["road_value"]
                arrays[case["id"]] = (case, labels, truth)
            summary["results"].append(row)
        summary["pairs"] = paired_results(summary["results"], arrays, full_truth)
        summary["phase_means"] = phase_means(summary["results"])
        summary["mean_deltas"] = {}
        for name, before, after in COMPARISONS:
            a, b = summary["phase_means"][before], summary["phase_means"][after]
            summary["mean_deltas"][name] = {"before": before, "after": after,
                "all_six_photos_evaluated": a["evaluated_photos"] == b["evaluated_photos"] == 6,
                "macro_after_minus_before": {k: difference(a["macro"][k]["value"], b["macro"][k]["value"])
                    if a["macro"][k]["n"] == b["macro"][k]["n"] == 6 else None for k in METRICS},
                "partial_comparison_policy": "Six-photo macro differences are withheld if any photo metric is undefined or unevaluated.",
                "per_camera_declines": {k: [camera for camera in CAMERAS
                    if summary["pairs"][camera][name].get("after_minus_before", {}).get(k) is not None
                    and summary["pairs"][camera][name]["after_minus_before"][k] < 0] for k in METRICS}}
        gt_failures = [camera for camera in CAMERAS if summary["pairs"][camera]["facade_minus_brick"]["status"] == "CONDITION_MISMATCH"]
        summary["facade_ground_truth_status"] = "EXACTLY_EQUAL_ALL_SIX" if not gt_failures else "MISMATCH"
        summary["facade_ground_truth_mismatched_cameras"] = gt_failures
        helper_path = HERE.parent / "EXP-20261111-08/evaluate.py"
        spec = importlib.util.spec_from_file_location("exp08_visual_only", helper_path)
        helper = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(helper)
        summary["visual_helper"] = artifact(helper_path)
        summary["figures"] = figures(summary["results"], arrays, args.output, helper, args.font)
        write_csv(summary["results"], args.output / "metrics.csv")
        summary["metrics_csv"] = artifact(args.output / "metrics.csv")
        summary["counts"] = {status: sum(r["status"] == status for r in summary["results"])
                             for status in ("EVALUATED", "FAILED", "NOT_RUN", "RUNNING")}
        summary["status"] = "EVALUATED" if summary["counts"]["EVALUATED"] == 18 else "PARTIAL"
        if summary["status"] == "EVALUATED":
            require(runner["status"] == "COMPLETED" and runner["forward_count"] == 18, "EIGHTEEN_SUCCESSFUL_FORWARDS_REQUIRED")
            require([event["case_id"] for event in runner["forward_events"]] == [case["id"] for case in cases], "FORWARD_CASE_IDENTITY_MISMATCH")
            require(all(event["torch_num_threads"] == 4 and event["torch_num_interop_threads"] == 4
                        for event in runner["forward_events"]), "FORWARD_CPU_THREAD_MISMATCH")
        if gt_failures:
            summary["status"] = "CONDITION_MISMATCH"
        summary["issue_completion"] = "NOT_CLAIMED: tuning diagnosis; 4-4 tolerance unspecified; no remote/dev reflection."
        write(args.output / "comparison-summary.json", summary)
        markdown(summary, args.output)
    except Exception as exc:
        summary.update(status="FAILED", reason=str(exc), error_type=type(exc).__name__)
        (args.output / "failure.log").write_text(traceback.format_exc(), encoding="utf-8")
        write(args.output / "comparison-summary.json", summary)
    print(json.dumps({"status": summary["status"], "results": len(summary["results"]), "figures": len(summary["figures"])}))
    return 0 if summary["status"] == "EVALUATED" else 1


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="backslashreplace")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runner", type=Path, default=HERE / "inference-attempt-01/runner-results.json")
    parser.add_argument("--output", type=Path, default=HERE / "evaluation-attempt-01")
    parser.add_argument("--font", type=Path, default=Path("C:/Windows/Fonts/malgun.ttf"))
    raise SystemExit(run(parser.parse_args()))
