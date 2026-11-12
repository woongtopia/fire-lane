"""Issue 440: four fresh forwards through the unmodified snapshot tools."""
from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import json
import os
import platform
import subprocess
import sys
import time
import traceback
from datetime import UTC, datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
PHASES = ("walls", "no-walls")
CAMERAS = ("GCTV3-1", "GCTV4-4")
SOURCE_FILES = ("tools/segment_photo.py", "tools/compare_scene3d_captures.py",
                "tools/estimate_photo_width.mjs", "web/js/segmentation-preview.js",
                "web/js/road-minimum.js", "web/js/road-roi.js", "web/js/segmentation-line.js")
MODEL_FILES = ("config.json", "preprocessor_config.json", "model.safetensors")


def read(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def artifact(path):
    path = Path(path).resolve()
    return {"path": str(path), "sha256": sha(path), "bytes": path.stat().st_size}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def audit(event, **values):
    try:
        print(" ".join([f"event={event}", *[f"{key}={value}" for key, value in values.items()]]), flush=True)
    except (OSError, UnicodeError):
        pass  # A console failure must not alter inference or create a retry.


def write(path, value):
    # Only publication is retried; inference is never retried or substituted.
    path = Path(path)
    pending = path.with_suffix(path.suffix + ".tmp")
    pending.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    for attempt in range(10):
        try:
            os.replace(pending, path)
            return
        except PermissionError:
            if attempt == 9:
                raise
            time.sleep(.1)


def fingerprint(root, names):
    return {name: artifact(root / name) for name in names}


def condition_pair(before, after):
    a, b = before["conditions"], after["conditions"]
    changed = [key for key in sorted(set(a) | set(b)) if a.get(key) != b.get(key)]
    require(changed == ["roadside_walls"], f"UNEXPECTED_PAIR_CONDITION_DIFFERENCES:{changed}")
    require(a["roadside_walls"] is not None and b["roadside_walls"] is None, "WALL_PHASE_MISMATCH")
    require(before["appearance_revision"] == after["appearance_revision"], "APPEARANCE_CHANGED")
    return {"status": "MATCH_EXCEPT_PREREGISTERED_WALL_FACTOR", "different_fields": changed,
            "before": a["roadside_walls"], "after": b["roadside_walls"],
            "ground_truth_same_sha256": before["road_mask"]["sha256"] == after["road_mask"]["sha256"],
            "ground_truth_policy": "Each capture uses its own visible-road GT; walls may occlude road."}


def stable_metadata(document):
    metadata = json.loads(json.dumps(document["metadata"]))
    metadata.pop("captured_at", None)
    metadata["scene"].pop("roadside_walls", None)
    return metadata


def load_cases(experiment, compare):
    cases = []
    for phase in PHASES:
        browser = experiment / phase / "browser-results.json"
        report = read(browser)
        require(report["status"] == "PASSED", f"CAPTURE_PHASE_NOT_PASSED:{phase}")
        rows = report["cases"]
        require(len(rows) == 2, f"TWO_CAPTURES_REQUIRED:{phase}")
        for camera in CAMERAS:
            matches = [row for row in rows if row["camera"] == camera]
            require(len(matches) == 1, f"CAMERA_NOT_UNIQUE:{phase}:{camera}")
            saved = matches[0]
            require(saved["status"] == "SAVED", f"CAPTURE_NOT_SAVED:{phase}:{camera}")
            for item in saved["files"].values():
                require(sha(item["path"]) == item["sha256"], "CAPTURE_MANIFEST_HASH_MISMATCH")
            capture = compare.load_capture(Path(saved["local_sidecar"]))
            require(capture["road_mask"] is not None, "PAIRED_GROUND_TRUTH_REQUIRED")
            doc = read(saved["local_sidecar"])
            m = doc["metadata"]
            require((doc["width"], doc["height"]) == (1920, 1080), "FULL_1080_REQUIRED")
            require(m["placement_snapshot"]["placements"] == [], "EMPTY_ROAD_REQUIRED")
            weather, lighting = m["weather"], m["lighting"]["time_of_day"]
            require(weather["mode"] == "clear" and weather["strength"] == 0 and weather["phase_s"] == 0,
                    "DEFAULT_CLEAR_REQUIRED")
            require(lighting["period"] == "day" and lighting["shadow"]["enabled"] is True, "DEFAULT_DAY_SHADOW_REQUIRED")
            require(m["scene"]["appearance_revision"] == "weathered-road-v3-gis-surface", "UNEXPECTED_APPEARANCE")
            walls = m["scene"].get("roadside_walls")
            require((walls is None) == (phase == "no-walls"), "WALL_FACTOR_MISMATCH")
            if walls:
                require(walls["revision"] == "roadside-walls-v4" and walls["surface"]["revision"] == "red-brick-v1", "RED_WALL_V4_REQUIRED")
            reference = saved["road_reference"]
            require(isinstance(reference["reference_width_m"], (int, float)) and reference["reference_width_m"] > 0,
                    "GIS_REFERENCE_WIDTH_REQUIRED")
            prefix = m["camera"]["site_id"] + ":"
            direction = m["camera"]["direction_id"]
            require(direction.startswith(prefix), "REFERENCE_SITE_MISMATCH")
            require(direction[len(prefix):direction.rindex(":")] == reference["road_id"], "REFERENCE_DIRECTION_MISMATCH")
            for source in reference["sources"]:
                require(sha(source["path"]) == source["sha256"], "GIS_REFERENCE_HASH_MISMATCH")
                matches = [road for road in read(source["path"])["roads"] if road["id"] == reference["road_id"]]
                require(len(matches) == 1, "GIS_REFERENCE_ROAD_MISSING_OR_DUPLICATED")
                require(matches[0]["source_properties"]["width_min_m"] == reference["reference_width_m"]
                        == matches[0]["width_display"]["width_m"], "GIS_REFERENCE_VALUE_MISMATCH")
            cases.append({"id": f"{phase}_{camera}", "phase": phase, "camera": camera,
                          "capture": capture, "width_reference": reference,
                          "browser_result": artifact(browser), "source_files": saved["files"]})
    pairs = {camera: condition_pair(next(c["capture"] for c in cases if c["phase"] == "walls" and c["camera"] == camera),
                                    next(c["capture"] for c in cases if c["phase"] == "no-walls" and c["camera"] == camera))
             for camera in CAMERAS}
    for camera in CAMERAS:
        pair = [c for c in cases if c["camera"] == camera]
        refs = [c["width_reference"] for c in pair]
        require(refs[0] == refs[1], "GIS_REFERENCE_CHANGED")
        require(stable_metadata(read(pair[0]["capture"]["sidecar"])) == stable_metadata(read(pair[1]["capture"]["sidecar"])),
                "RAW_METADATA_CHANGED_BEYOND_WALL_AND_CAPTURE_TIME")
        pairs[camera]["raw_metadata_equal_except_wall_and_capture_time"] = True
    return cases, pairs


def run(args):
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    report = {"schema": "firelane.issue440-width-trial.v1", "status": "RUNNING",
              "experiment_id": "EXP-20261112-02", "started_at": datetime.now(UTC).isoformat(),
              "planned_count": 4, "forward_count": 0, "forward_events": [],
              "snapshot_repo": str(args.snapshot.resolve()), "results": [
                  {"id": f"{phase}_{camera}", "phase": phase, "camera": camera, "status": "NOT_RUN"}
                  for phase in PHASES for camera in CAMERAS]}
    target = output / "runner-results.json"
    write(target, report)
    handle = None
    try:
        sys.path.insert(0, str(args.snapshot / "tools"))
        import compare_scene3d_captures as compare
        import segment_photo as segment
        require(Path(segment.__file__).resolve() == (args.snapshot / "tools/segment_photo.py").resolve(), "WRONG_SEGMENT_IMPORT")
        require(Path(compare.__file__).resolve() == (args.snapshot / "tools/compare_scene3d_captures.py").resolve(), "WRONG_COMPARE_IMPORT")
        report["source_before"] = fingerprint(args.snapshot, SOURCE_FILES)
        config_path = args.experiment / "config.json"
        config = read(config_path)
        require(Path(config["snapshot_repo"]).resolve() == args.snapshot.resolve(), "WRONG_SNAPSHOT")
        require(Path(config["model_dir"]).resolve() == args.model_dir.resolve(), "WRONG_MODEL_DIRECTORY")
        require(Path(config["python"]).resolve() == Path(sys.executable).resolve(), "WRONG_PYTHON_RUNTIME")
        require(config["planned_inferences"] == 4 and config["input_size"] == [512, 512]
                and config["threads"] == 4 and config["crop"] is False, "PREREGISTRATION_MISMATCH")
        report["config"] = artifact(config_path)
        report["snapshot_commit"] = config["snapshot_commit"]
        report["registered_source_before"] = fingerprint(args.snapshot, config["source_sha256"])
        require(all(value["sha256"] == config["source_sha256"][name]
                    for name, value in report["registered_source_before"].items()), "REGISTERED_SOURCE_HASH_MISMATCH")
        report["runner_script"] = artifact(__file__)
        report["model_before"] = fingerprint(args.model_dir, MODEL_FILES)
        segment.verify_model_files(args.model_dir)
        cases, pairs = load_cases(args.experiment, compare)
        report["condition_pairs"] = pairs
        report["model"] = segment.build_preview({"sha256": "0" * 64, "width": 1, "height": 1}, [0], 0)["model"]
        os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")
        import torch
        torch.set_num_threads(4)
        torch.set_num_interop_threads(4)
        report["runtime"] = {"python": sys.version, "executable": sys.executable, "platform": platform.platform(),
            "packages": {name: importlib.metadata.version(name) for name in ("torch", "transformers", "numpy", "Pillow", "safetensors")},
            "torch_num_threads": torch.get_num_threads(), "torch_num_interop_threads": torch.get_num_interop_threads(),
            "default_dtype": str(torch.get_default_dtype()), "device": "cpu", "offline": True,
            "node": subprocess.run([args.node, "--version"], capture_output=True, text=True, check=True).stdout.strip()}
        active = {"case": None}

        def observe_forward(module, inputs):
            if type(module).__name__ == "SegformerForSemanticSegmentation":
                report["forward_count"] += 1
                report["forward_events"].append({"case_id": active["case"], "module": type(module).__name__,
                    "torch_num_threads": torch.get_num_threads(), "torch_num_interop_threads": torch.get_num_interop_threads()})

        handle = torch.nn.modules.module.register_module_forward_pre_hook(observe_forward)
        for row, case in zip(report["results"], cases, strict=True):
            row.update(case)
            active["case"] = case["id"]
            case_dir = output / case["id"]
            case_dir.mkdir()
            before_count = report["forward_count"]
            row["status"] = "RUNNING"
            write(target, report)
            audit("inference_started", case_id=case["id"], forward_count=report["forward_count"])
            try:
                require(fingerprint(args.snapshot, SOURCE_FILES) == report["source_before"], "SOURCE_CHANGED")
                preview = case_dir / "prediction.json"
                payload = segment.run(Path(case["capture"]["image"]), args.model_dir, preview)
                compare.decode_prediction(payload, case["capture"]["source"])
                require(report["forward_count"] - before_count == 1, "EXACTLY_ONE_FRESH_FORWARD_REQUIRED")
                row["prediction"] = artifact(preview)
                row["inference_status"] = "COMPLETED"
                width_input = {"preview": payload, "reference_width_m": case["width_reference"]["reference_width_m"]}
                write(case_dir / "width-input.json", width_input)
                command = [args.node, str(args.snapshot / "tools/estimate_photo_width.mjs")]
                completed = subprocess.run(command, input=json.dumps(width_input), text=True, encoding="utf-8",
                                           capture_output=True, timeout=90, cwd=args.snapshot)
                (case_dir / "width-stderr.log").write_text(completed.stderr, encoding="utf-8")
                require(completed.returncode == 0, f"WIDTH_TOOL_EXIT_{completed.returncode}")
                width = json.loads(completed.stdout)
                require(width["source"] == payload["source"] and width["schema"] == "firelane.photo-width.v2", "WIDTH_CONTRACT_MISMATCH")
                require(width["method"] == "connected-road-minimum-v1", "WIDTH_METHOD_MISMATCH")
                require(width["reference_width_m"] == case["width_reference"]["reference_width_m"], "WIDTH_REFERENCE_MISMATCH")
                write(case_dir / "width.json", width)
                row.update(status="COMPLETED", width=artifact(case_dir / "width.json"),
                           width_status=width["status"], width_m=width["width_m"], width_argv=command)
            except Exception as exc:
                row.update(status="FAILED", reason=str(exc), error_type=type(exc).__name__)
                (case_dir / "failure.log").write_text(traceback.format_exc(), encoding="utf-8")
            row["actual_forward_count"] = report["forward_count"] - before_count
            write(target, report)
            audit("case_finished", case_id=case["id"], status=row["status"], forward_count=row["actual_forward_count"])
        report["source_after"] = fingerprint(args.snapshot, SOURCE_FILES)
        report["registered_source_after"] = fingerprint(args.snapshot, config["source_sha256"])
        report["model_after"] = fingerprint(args.model_dir, MODEL_FILES)
        require(report["source_before"] == report["source_after"], "SOURCE_CHANGED_AFTER")
        require(report["model_before"] == report["model_after"], "MODEL_CHANGED_AFTER")
        require(report["registered_source_before"] == report["registered_source_after"], "REGISTERED_SOURCE_CHANGED_AFTER")
        require(artifact(config_path) == report["config"], "CONFIG_CHANGED_AFTER")
        for row in report["results"]:
            for item in row.get("source_files", {}).values():
                require(sha(item["path"]) == item["sha256"], "CAPTURE_CHANGED_AFTER")
        report["integrity_unchanged"] = True
        report["status"] = "COMPLETED" if all(r["status"] == "COMPLETED" for r in report["results"]) else "PARTIAL"
        if report["status"] == "COMPLETED":
            require(report["forward_count"] == 4, "FOUR_FRESH_FORWARDS_REQUIRED")
    except Exception as exc:
        report.update(status="FAILED", reason=str(exc), error_type=type(exc).__name__)
        (output / "failure.log").write_text(traceback.format_exc(), encoding="utf-8")
    finally:
        if handle:
            handle.remove()
        report["counts"] = {status: sum(r["status"] == status for r in report["results"])
                            for status in ("COMPLETED", "FAILED", "NOT_RUN", "RUNNING")}
        report["finished_at"] = datetime.now(UTC).isoformat()
        write(target, report)
    print(json.dumps({"status": report["status"], "counts": report["counts"], "forward_count": report["forward_count"]}))
    return 0 if report["status"] == "COMPLETED" else 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--experiment", type=Path, default=HERE)
    parser.add_argument("--snapshot", type=Path, default=Path("C:/Users/aica_/AppData/Local/Temp/firelane-issue440-20261112-dev"))
    parser.add_argument("--model-dir", type=Path, default=Path("C:/Users/aica_/AppData/Local/FireLane/models/segformer-b2-cityscapes"))
    parser.add_argument("--output", type=Path, default=HERE / "inference-attempt-01")
    parser.add_argument("--node", default="node")
    return run(parser.parse_args())


if __name__ == "__main__":
    raise SystemExit(main())
