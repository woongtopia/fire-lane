"""Create two preregistered, readable RGB/error comparisons from saved results only."""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import sys
import traceback
from datetime import UTC, datetime
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
# Fixed before inspecting new evaluation results; never select by best scores.
CAMERAS = (("GCTV3-1", "기존 문제 도로"), ("GCTV100-2", "곡선 도로"))
PHASES = ("brick", "no-walls", "facade")


def read(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def require(value, reason):
    if not value:
        raise ValueError(reason)


def artifact(path):
    path = Path(path).resolve()
    return {"path": str(path), "sha256": hashlib.sha256(path.read_bytes()).hexdigest(), "bytes": path.stat().st_size}


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def write(path, value):
    with Path(path).open("x", encoding="utf-8", newline="\n") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2, allow_nan=False)
        stream.write("\n")


def create(args):
    # New output directory only: never replace original or large comparison images.
    args.output.mkdir(parents=True, exist_ok=False)
    manifest = {"schema": "firelane.facade-representative-photos.v1", "status": "RUNNING",
                "experiment_id": "EXP-20261112-03", "selection": list(CAMERAS),
                "selection_basis": "Fixed problem road and curved road before new results; not ranked by scores.",
                "created_at": datetime.now(UTC).isoformat(), "script": artifact(__file__),
                "model_forwards": 0, "images": [], "sources": {}}
    try:
        def track(path, expected_sha=None):
            item = artifact(path)
            require(expected_sha is None or item["sha256"] == expected_sha, f"SOURCE_HASH_CHANGED:{Path(path).name}")
            manifest["sources"][item["path"]] = item
            return item

        summary = read(args.summary)
        track(args.summary)
        require(summary["status"] == "EVALUATED" and summary["planned_count"] == 18
                and summary["counts"]["EVALUATED"] == 18, "COMPLETED_18_PHOTO_EVALUATION_REQUIRED")
        require(tuple(summary["phase_order"]) == PHASES, "PHASE_ORDER_MISMATCH")
        for key in ("runner_result", "config", "plan", "evaluator_script", "visual_helper"):
            track(summary[key]["path"], summary[key]["sha256"])
        require(Path(summary["evaluator_script"]["path"]).resolve() == HERE / "evaluator.py", "WRONG_EVALUATOR")
        evaluator = load(HERE / "evaluator.py", "exp03_representative_format")
        helper = load(summary["visual_helper"]["path"], "exp08_representative_overlay")
        runner = read(summary["runner_result"]["path"])
        require(runner["status"] == "COMPLETED" and runner["integrity_unchanged"] is True, "RUNNER_NOT_COMPLETE")
        snapshot = Path(runner["snapshot_repo"])
        compare_path = snapshot / "tools/compare_scene3d_captures.py"
        track(compare_path, runner["source_before"]["tools/compare_scene3d_captures.py"]["sha256"])
        track(snapshot / "tools/segment_photo.py", runner["source_before"]["tools/segment_photo.py"]["sha256"])
        sys.path.insert(0, str(snapshot / "tools"))
        import compare_scene3d_captures as compare
        require(Path(compare.__file__).resolve() == compare_path.resolve(), "WRONG_COMPARE_MODULE")

        panel_width, panel_height = 1200, 675
        margin, gap, row_height = 36, 24, 820
        width, height = margin * 2 + panel_width * 2 + gap, 2740
        font = lambda size: ImageFont.truetype(str(args.font), size)
        title, heading, regular, small = (font(size) for size in (48, 42, 36, 30))

        for camera, role in CAMERAS:
            canvas = Image.new("RGB", (width, height), "#f5f7fb")
            draw = ImageDraw.Draw(canvas)
            draw.text((margin, 24), f"{camera} · {role} · 세 가지 벽 조건", font=title, fill="#14213d")
            draw.text((margin, 90), "합성 튜닝 실험 · 전체 화면 평가 · 그림자 ON · 맨홀 OFF · 빈 도로 · 낮·맑음", font=regular, fill="#334155")
            legend = (("초록: 맞은 도로", (35, 185, 92)),
                      ("빨강: 도로 아닌데 도로로 표시", (235, 61, 69)),
                      ("파랑: 놓친 도로", (45, 121, 235)))
            x = margin
            for label, color in legend:
                draw.rectangle((x, 150, x + 26, 176), fill=color)
                draw.text((x + 38, 143), label, font=regular, fill="#14213d")
                x += int(draw.textlength(label, font=regular)) + 110
            records = []
            for index, phase in enumerate(PHASES):
                matches = [r for r in summary["results"] if r["camera"] == camera and r["phase"] == phase]
                require(len(matches) == 1 and matches[0]["status"] == "EVALUATED", "SELECTED_PHOTO_NOT_UNIQUE_AND_EVALUATED")
                row = matches[0]
                capture = compare.load_capture(Path(row["capture"]["sidecar"]))
                require(capture["source"] == row["capture"]["source"], "PHOTO_SOURCE_CHANGED")
                track(capture["sidecar"], capture["sidecar_sha256"])
                track(capture["image"], capture["source"]["sha256"])
                mask = capture["road_mask"]
                track(mask["path"], mask["sha256"])
                track(row["prediction"]["path"], row["prediction"]["sha256"])
                track(row["width"]["path"], row["width"]["sha256"])
                prediction = read(row["prediction"]["path"])
                labels = compare.decode_prediction(prediction, capture["source"])
                require(labels.shape == (576, 1024), "FULL_FRAME_LABEL_GRID_REQUIRED")
                require(compare.road_metrics(labels, Path(mask["path"]), road_value=mask["road_value"]) == row["metrics"], "SUMMARY_METRICS_MISMATCH")
                require(read(row["width"]["path"]) == row["width_result"], "SUMMARY_WIDTH_MISMATCH")
                with Image.open(mask["path"]) as image:
                    truth = np.asarray(image.resize((1024, 576), Image.Resampling.NEAREST)) == mask["road_value"]
                with Image.open(capture["image"]) as image:
                    require(image.size == (1920, 1080), "FULL_FRAME_RGB_REQUIRED")
                    rgb = image.convert("RGB").resize((panel_width, panel_height), Image.Resampling.LANCZOS)
                state = {"truth": {"A": truth}, "labels": {"A": labels},
                         "row": {"files": {"original_rgb": capture["image"]}}}
                error_image = helper.error_panel(state, "A", (panel_width, panel_height))
                y = 215 + index * row_height
                draw.text((margin, y), evaluator.TITLES[phase], font=heading, fill="#14213d")
                metric = row["metrics"]
                measurement = row["width_result"].get("width_m")
                text = (f"IoU {evaluator.pct(metric['iou'])}   정밀도 {evaluator.pct(metric['precision'])}   "
                        f"재현율 {evaluator.pct(metric['recall'])}   추정폭 {evaluator.width_text(measurement)}")
                require(draw.textlength(text, font=regular) <= width - margin * 2 - 370, "METRIC_CAPTION_OVERFLOW")
                draw.text((margin + 370, y + 4), text, font=regular, fill="#14213d")
                draw.text((margin, y + 59), "촬영 원본", font=small, fill="#475569")
                draw.text((margin + panel_width + gap, y + 59), "정답 대비 AI 오류 · 같은 사진 전체", font=small, fill="#475569")
                canvas.paste(rgb, (margin, y + 103))
                canvas.paste(error_image, (margin + panel_width + gap, y + 103))
                if index < 2:
                    draw.line((margin, y + 798, width - margin, y + 798), fill="#cbd5e1", width=2)
                records.append({"case_id": row["id"], "phase": phase, "metrics": metric,
                                "raw_width_m": measurement, "source_image": artifact(capture["image"]),
                                "prediction": row["prediction"], "ground_truth": artifact(mask["path"])})
            draw.text((margin, 2665), "정밀도·재현율·IoU는 각 사진의 보이는 도로 정답 기준입니다. 폭은 0.3m 차감 전 자동 추정값입니다.", font=small, fill="#334155")
            draw.text((margin, 2704), "원본 전체 1920×1080 → 모델 512×512 → 채점 1024×576. 표시만 축소했으며, 실제 통행·독립 검증·KPI 결과가 아닙니다.", font=small, fill="#334155")
            target = args.output / f"{camera}-representative.png"
            canvas.save(target)
            manifest["images"].append({**artifact(target), "camera": camera, "role": role,
                                        "width": width, "height": height, "rows": records})
        for item in manifest["sources"].values():
            require(artifact(item["path"]) == item, "INPUT_CHANGED_DURING_PRESENTATION")
        manifest["status"] = "CREATED"
    except Exception as error:
        manifest.update(status="FAILED", reason=str(error), error_type=type(error).__name__)
        (args.output / "failure.log").write_text(traceback.format_exc(), encoding="utf-8")
    write(args.output / "representative-photos.json", manifest)
    print(json.dumps({"status": manifest["status"], "images": len(manifest["images"]), "output": str(args.output)}))
    return 0 if manifest["status"] == "CREATED" else 1


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--summary", type=Path, default=HERE / "evaluation-attempt-01/comparison-summary.json")
    parser.add_argument("--output", type=Path, default=HERE / "presentation-representative")
    parser.add_argument("--font", type=Path, default=Path("C:/Windows/Fonts/malgun.ttf"))
    raise SystemExit(create(parser.parse_args()))
