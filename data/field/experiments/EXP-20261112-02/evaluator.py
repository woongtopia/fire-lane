"""Evaluate four saved issue-440 predictions with the original comparison helpers."""
from __future__ import annotations

import argparse
import importlib.util
import json
import sys
import traceback
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont
from runner import (
    CAMERAS,
    HERE,
    PHASES,
    artifact,
    fingerprint,
    load_cases,
    read,
    require,
    write,
)


def criteria(camera, metrics, width, expectation):
    if camera == "GCTV4-4":
        return {"status": "NOT_DECIDED", "passes": None,
                "reason": "Issue says maintain the 0.75 precision / 11.5 m level but defines no numerical tolerance.",
                "numeric_tolerance": None, "historical_reference": expectation,
                "delta_from_historical_precision": None if metrics["precision"] is None else metrics["precision"] - expectation["historical_precision"],
                "delta_from_historical_width_m": None if width["width_m"] is None else width["width_m"] - expectation["historical_width_m"]}
    precision_ok = None if metrics["precision"] is None else metrics["precision"] >= expectation["precision_min"]
    width_ok = None if width["status"] != "estimated" or width["width_m"] is None else width["width_m"] >= expectation["unadjusted_width_min_m"]
    ready = precision_ok is not None and width_ok is not None
    return {"status": ("PASS" if precision_ok and width_ok else "FAIL") if ready else "NOT_EVALUATED",
            "passes": precision_ok and width_ok if ready else None,
            "precision_min": expectation["precision_min"], "precision_passes": precision_ok,
            "unadjusted_width_min_m": expectation["unadjusted_width_min_m"], "width_passes": width_ok}


def pct(value):
    return "미산출" if value is None else f"{value * 100:.2f}%"


def width_text(value):
    return "미산출" if value is None else f"{value:.3f}m"


def figures(rows, arrays, output, helper, font_path):
    title, normal, small = (ImageFont.truetype(str(font_path), n) for n in (30, 22, 18))
    paths = []
    pw, ph, gap, margin = 480, 270, 16, 24
    for camera in CAMERAS:
        canvas = Image.new("RGB", (2016, 950), "#f5f7fb")
        draw = ImageDraw.Draw(canvas)
        draw.text((margin, 18), f"{camera} · 벽 유무 비교 · B2 512×512 · 전체 사진", font=title, fill="#14213d")
        draw.text((margin, 64), "GT=보이는 기하 도로 · 오류 초록=맞춤/빨강=과검출/파랑=누락 · 폭: 보라 ROI/노랑 기준선/하늘색 통로", font=small, fill="#334155")
        for ri, phase in enumerate(PHASES):
            row = next(r for r in rows if r["camera"] == camera and r["phase"] == phase)
            y = 110 + ri * 390
            draw.text((margin, y), "적벽돌 벽 ON" if phase == "walls" else "벽 OFF", font=normal, fill="#14213d")
            if row["status"] != "EVALUATED":
                draw.text((margin, y + 48), f"미평가: {row['status']} {row.get('reason', '')}", font=normal, fill="#9b2020")
                continue
            case, labels, truth = arrays[row["id"]]
            with Image.open(case["capture"]["image"]) as opened:
                rgb = opened.convert("RGB").resize((pw, ph), Image.Resampling.LANCZOS)
            with Image.open(case["capture"]["road_mask"]["path"]) as opened:
                gt = opened.convert("RGB").resize((pw, ph), Image.Resampling.NEAREST)
            state = {"truth": {"A": truth}, "labels": {"A": labels},
                     "row": {"files": {"original_rgb": case["capture"]["image"]}}}
            errors = helper.error_panel(state, "A", (pw, ph))
            measured = rgb.copy()
            md = ImageDraw.Draw(measured)
            width = row["width_result"]
            point = lambda p: (p["x"] / 1920 * pw, p["y"] / 1080 * ph)
            if width.get("scan"):
                points = [point(p) for p in width["scan"]["roi_points"]]
                md.line(points + points[:1], fill="#d14ff5", width=3)
            if width.get("bottleneck"):
                for key, color in (("reference_line", "#ffff00"), ("free_line", "#00eaff")):
                    md.line([point(p) for p in width["bottleneck"][key]], fill=color, width=4)
            for col, (caption, image) in enumerate(zip(("원본 RGB", "독립 도로 GT", "AI 오류", "자동 ROI · 병목 측정선"), (rgb, gt, errors, measured), strict=True)):
                x = margin + col * (pw + gap)
                draw.text((x, y + 34), caption, font=small, fill="#14213d")
                canvas.paste(image, (x, y + 64))
            m = row["metrics"]
            draw.text((margin, y + 343), f"IoU {pct(m['iou'])} · 정밀도 {pct(m['precision'])} · 재현율 {pct(m['recall'])} · 차감 전 폭 {width_text(width['width_m'])}", font=normal, fill="#14213d")
        draw.text((margin, 905), "폭은 자동 초안이며 실제 통행·폭 정확도 KPI가 아닙니다. 벽이 가린 도로는 각 사진의 GT에서 제외됩니다.", font=small, fill="#334155")
        path = output / f"{camera}-comparison.png"
        canvas.save(path)
        paths.append(artifact(path))
    return paths


def markdown(summary, output, experiment):
    def link(path):
        import os
        return Path(os.path.relpath(path, experiment)).as_posix()
    lines = ["# 이슈 #440 지정 사진 정밀도·폭 검증", "",
             "최신 dev 고정본의 같은 카메라·낮·맑음·빈 도로에서 적벽돌 벽 ON/OFF를 비교했습니다. 제품 코드·원격 저장소는 변경하지 않았습니다.", "",
             "| 조건 | 사진 | 정밀도 | 재현율 | IoU | AI 폭(0.3m 차감 전) | 3-1 수치 기준 |",
             "|---|---|---:|---:|---:|---:|---|"]
    for row in summary["results"]:
        if row["status"] == "EVALUATED":
            m, w = row["metrics"], row["width_result"]
            lines.append(f"| {row['phase']} | {row['camera']} | {pct(m['precision'])} | {pct(m['recall'])} | {pct(m['iou'])} | {width_text(w['width_m'])} | {row['criteria']['status']} |")
        else:
            lines.append(f"| {row['phase']} | {row['camera']} | 미평가 | 미평가 | 미평가 | 미산출 | {row['status']} |")
    lines += ["", "3-1 기준은 정밀도 45% 이상과 추정폭 4.5m 이상입니다. 기준은 반올림 전 값으로 판단했습니다. 4-4의 ‘정밀도 0.75·폭 11.5m 수준 유지’에는 정량 허용 범위가 없어 합격을 임의 판정하지 않았습니다.", "",
              "| 사진 | 벽 OFF−ON 정밀도(%p) | 벽 OFF−ON 추정폭(m) |",
              "|---|---:|---:|"]
    for camera, pair in summary["pairs"].items():
        if pair["status"] == "EVALUATED":
            p, w = pair["after_minus_before"]["precision"], pair["after_minus_before"]["width_m"]
            lines.append(f"| {camera} | {'미산출' if p is None else f'{100*p:+.3f}'} | {'미산출' if w is None else f'{w:+.3f}'} |")
    lines += ["", "## 사진과 원자료", ""]
    for figure in summary["figures"]:
        lines += [f"![{Path(figure['path']).stem}]({link(figure['path'])})", ""]
    for row in summary["results"]:
        if row.get("capture"):
            c = row["capture"]
            lines += [f"- {row['id']}: [원본]({link(c['image'])}) · [GT]({link(c['road_mask']['path'])}) · [촬영 JSON]({link(c['sidecar'])})"]
            if row.get("prediction"):
                lines[-1] += f" · [AI RLE]({link(row['prediction']['path'])})"
            if row.get("width"):
                lines[-1] += f" · [폭·ROI·측정선]({link(row['width']['path'])})"
    lines += ["", "## 의미와 한계", "",
              "정밀도는 AI가 도로라고 표시한 픽셀 중 실제 도로인 비율(TP/(TP+FP)), 재현율은 실제 도로 중 찾아낸 비율(TP/(TP+FN)), IoU는 둘의 합집합 중 겹치는 비율(TP/(TP+FP+FN))입니다. 사람이 점수를 더하거나 빼는 방식이 아닙니다.", "",
              "1920×1080 전체 RGB를 기존 모델 경로에서 512×512로 처리하고, 결과와 최근접 축소한 GT를 1024×576에서 채점했습니다. 벽은 도로를 가릴 수 있으므로 각 사진 자체의 보이는 도로 GT를 사용했습니다.", "",
              "폭은 원형 `estimate_photo_width.mjs`가 자동 ROI 안에서 이어진 완주 통로의 가장 좁은 비율에 GIS 기준폭을 곱한 값입니다. 기준폭 자체를 독립 정답으로 재사용하지 않았고, 0.3m 여유·차량 폭을 차감하지 않았습니다. `human_confirmed=false`, `review_required=true`, `passability=null`인 초안입니다.", "",
              "11/10 원본 사진·분할 결과가 없어 그때와 완전히 같은 사진인지 확인할 수 없습니다. 과거 3-1 0.392/4.13m, 4-4 0.759/11.53m는 참고 요약이며, 이번 통제쌍의 직접 비교와 구분합니다. 같은 자료를 사용한 합성 진단으로 현장 검증·KPI·이슈 종료·dev 반영을 뜻하지 않습니다.", "",
              f"실행 분모: 계획 4장, 추론 완료 {summary['runner_counts']['COMPLETED']}장, 실패 {summary['runner_counts']['FAILED']}장, 미실행 {summary['runner_counts']['NOT_RUN']}장. 실제 모델 forward {summary['forward_count']}회. 실패·미산출은 분모에서 제외하지 않았습니다.", "",
              f"[기계 판독 결과]({link(output / 'comparison-summary.json')}) · [#440 원문](https://github.com/woongtopia/fire-lane/issues/440)", ""]
    (experiment / "report.md").write_text("\n".join(lines), encoding="utf-8")


def run(args):
    args.output.mkdir(parents=True, exist_ok=False)
    summary = {"schema": "firelane.issue440-evaluation.v1", "status": "RUNNING", "results": [], "figures": []}
    try:
        runner = read(args.runner)
        require(runner["status"] in ("COMPLETED", "PARTIAL"), "RUNNER_FINAL_STATUS_NOT_EVALUABLE")
        require(runner.get("integrity_unchanged") is True, "RUNNER_INTEGRITY_NOT_CONFIRMED")
        require(runner["source_before"] == runner["source_after"]
                and runner["registered_source_before"] == runner["registered_source_after"]
                and runner["model_before"] == runner["model_after"], "RUNNER_FINAL_HASH_MISMATCH")
        config = read(HERE / "config.json")
        snapshot = Path(runner["snapshot_repo"])
        sys.path.insert(0, str(snapshot / "tools"))
        import compare_scene3d_captures as compare
        require(Path(compare.__file__).resolve() == (snapshot / "tools/compare_scene3d_captures.py").resolve(), "WRONG_COMPARE_IMPORT")
        require(artifact(HERE / "config.json") == runner["config"], "CONFIG_CHANGED")
        require(runner["registered_source_before"] == fingerprint(snapshot, config["source_sha256"]), "SNAPSHOT_SOURCE_CHANGED")
        cases, conditions = load_cases(HERE, compare)
        require(len(runner["results"]) == 4 and runner["planned_count"] == 4, "FOUR_RESULTS_REQUIRED")
        summary.update(runner_result=artifact(args.runner), evaluator_script=artifact(__file__),
                       config=artifact(HERE / "config.json"), runner_counts=runner["counts"],
                       forward_count=runner["forward_count"], condition_pairs=conditions, planned_count=4)
        arrays = {}
        for case, saved in zip(cases, runner["results"], strict=True):
            require(saved["id"] == case["id"], "CASE_ORDER_MISMATCH")
            row = dict(saved)
            if saved["status"] == "COMPLETED":
                require(artifact(saved["prediction"]["path"]) == saved["prediction"], "PREDICTION_CHANGED")
                require(artifact(saved["width"]["path"]) == saved["width"], "WIDTH_RESULT_CHANGED")
                payload = read(saved["prediction"]["path"])
                labels = compare.decode_prediction(payload, case["capture"]["source"])
                mask = case["capture"]["road_mask"]
                metrics = compare.road_metrics(labels, Path(mask["path"]), road_value=mask["road_value"])
                width = read(saved["width"]["path"])
                require(width["source"] == case["capture"]["source"], "WIDTH_SOURCE_MISMATCH")
                row.update(status="EVALUATED", metrics=metrics, width_result=width,
                           criteria=criteria(case["camera"], metrics, width, config["expectation"][case["camera"]]))
                with Image.open(mask["path"]) as image:
                    truth = np.asarray(image.resize((labels.shape[1], labels.shape[0]), Image.Resampling.NEAREST)) == mask["road_value"]
                arrays[case["id"]] = (case, labels, truth)
            summary["results"].append(row)
        summary["pairs"] = {}
        for camera in CAMERAS:
            before, after = [next(r for r in summary["results"] if r["camera"] == camera and r["phase"] == phase) for phase in PHASES]
            pair = {"status": "NOT_EVALUATED"}
            if all(r["status"] == "EVALUATED" for r in (before, after)):
                delta = {key: None if before["metrics"][key] is None or after["metrics"][key] is None
                         else after["metrics"][key] - before["metrics"][key] for key in ("iou", "precision", "recall")}
                a, b = before["width_result"]["width_m"], after["width_result"]["width_m"]
                delta["width_m"] = None if a is None or b is None else b - a
                pair = {"status": "EVALUATED", "after_minus_before": delta,
                        "no_walls_criteria": after["criteria"], "before": before["id"], "after": after["id"]}
            summary["pairs"][camera] = pair
        helper_path = HERE.parent / "EXP-20261111-08/evaluate.py"
        spec = importlib.util.spec_from_file_location("exp08_visual_only", helper_path)
        helper = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(helper)
        summary["visual_helper"] = artifact(helper_path)
        summary["figures"] = figures(summary["results"], arrays, args.output, helper, args.font)
        summary["counts"] = {status: sum(r["status"] == status for r in summary["results"])
                             for status in ("EVALUATED", "FAILED", "NOT_RUN", "RUNNING")}
        summary["status"] = "EVALUATED" if summary["counts"]["EVALUATED"] == 4 else "PARTIAL"
        if summary["status"] == "EVALUATED":
            require(runner["status"] == "COMPLETED" and runner["forward_count"] == 4, "FOUR_SUCCESSFUL_FORWARDS_REQUIRED")
            require([event["case_id"] for event in runner["forward_events"]] == [case["id"] for case in cases], "FORWARD_CASE_IDENTITY_MISMATCH")
            require(all(event["torch_num_threads"] == 4 and event["torch_num_interop_threads"] == 4
                        for event in runner["forward_events"]), "FORWARD_CPU_THREAD_MISMATCH")
        summary["issue_completion"] = "NOT_CLAIMED: 4-4 tolerance unspecified; remote/dev reflection not performed."
        write(args.output / "comparison-summary.json", summary)
        markdown(summary, args.output, HERE)
    except Exception as exc:
        summary.update(status="FAILED", reason=str(exc), error_type=type(exc).__name__)
        (args.output / "failure.log").write_text(traceback.format_exc(), encoding="utf-8")
        write(args.output / "comparison-summary.json", summary)
    print(json.dumps({"status": summary["status"], "results": len(summary["results"])}))
    return 0 if summary["status"] == "EVALUATED" else 1


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runner", type=Path, default=HERE / "inference-attempt-01/runner-results.json")
    parser.add_argument("--output", type=Path, default=HERE / "evaluation-attempt-01")
    parser.add_argument("--font", type=Path, default=Path("C:/Windows/Fonts/malgun.ttf"))
    raise SystemExit(run(parser.parse_args()))
