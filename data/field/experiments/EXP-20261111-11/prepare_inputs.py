"""Preserve EXP11 source inputs and baselines from EXP09 without new inference."""
from __future__ import annotations

import argparse
import json
import shutil
import sys
import traceback
from pathlib import Path

import numpy as np
from PIL import Image

CONDITIONS = {"shadow-on": "shadow-on-no-walls-no-manholes",
              "shadow-off": "no-shadows-no-walls-no-manholes"}
CAMERAS = ("GCTV3-1", "GCTV2-1", "GCTV100-2", "GCTV59-2", "GCTV93-2")


def require(value, message):
    if not value:
        raise ValueError(message)


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def write_json(path, value):
    Path(path).write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n",
                          encoding="utf-8", newline="\n")


def main():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    here = Path(__file__).resolve().parent
    # Codex sandbox LOCALAPPDATA may point to a virtual package directory.
    # Reuse the already verified local-model path from the preceding experiment.
    model_reference = here.parent / "EXP-20261111-10/catalog.json"
    verified_model_dir = Path(read_json(model_reference)["model_dir"])
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=here.parents[3])
    parser.add_argument("--source-summary", type=Path, default=here.parent / "EXP-20261111-09/evaluation-attempt-01/comparison-summary.json")
    parser.add_argument("--inputs", type=Path, default=here / "inputs")
    parser.add_argument("--catalog", type=Path, default=here / "catalog.json")
    parser.add_argument("--model-dir", type=Path, default=verified_model_dir)
    parser.add_argument("--python", type=Path, default=Path(sys.executable))
    args = parser.parse_args()
    require(args.inputs.resolve().is_relative_to(here) and args.inputs.resolve() != here,
            "Input copies must remain inside EXP11")
    require(args.catalog.resolve().is_relative_to(here) and not args.catalog.exists(), "Catalog must be a new EXP11 file")
    args.inputs = args.inputs.resolve()
    args.inputs.mkdir(parents=True, exist_ok=False)
    sys.path.insert(0, str(args.repo.resolve() / "tools"))
    import compare_scene3d_captures as compare
    import segment_photo as segment
    require(Path(compare.__file__).resolve().parent == (args.repo.resolve() / "tools")
            and Path(segment.__file__).resolve().parent == (args.repo.resolve() / "tools"), "Imported tools differ from --repo")
    source = read_json(args.source_summary)
    source_map = {"experiment_id": "EXP-20261111-11", "status": "RUNNING",
                  "source_summary": str(args.source_summary.resolve()),
                  "source_summary_sha256": segment.sha256_file(args.source_summary),
                  "new_inference_runs": 0, "items": [], "validations": [],
                  "RGB_comparison": "Pillow convert('RGB') for pixel comparison only; original PNG bytes/modes are preserved"}

    def event(name, **fields):
        line = "event=" + name + " " + " ".join(f"{key}={json.dumps(value, ensure_ascii=False)}" for key, value in fields.items())
        try:
            with (args.inputs / "prepare.log").open("a", encoding="utf-8") as log:
                log.write(line.rstrip() + "\n")
            print(line, flush=True)
        except (OSError, UnicodeError):
            pass

    def preserve(path, destination, expected, role, condition, camera):
        path, destination = Path(path).resolve(), Path(destination).resolve()
        require(destination.is_relative_to(args.inputs) and not destination.exists(), "Copy destination is outside inputs or already exists")
        require(segment.sha256_file(path) == expected, f"Source SHA mismatch: {path}")
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, destination)
        require(segment.sha256_file(destination) == expected, f"Copy SHA mismatch: {destination}")
        source_map["items"].append({"source": str(path), "copy": str(destination), "sha256": expected,
                                    "bytes": destination.stat().st_size, "role": role, "condition": condition, "camera": camera})
        return str(destination)

    try:
        require(source["status"] == "EVALUATED", "Completed EXP09 summary required")
        segment.verify_model_files(args.model_dir.resolve())
        variants = [{"id": f"{mode}-{width}", "mode": mode, "width": width}
                    for width in (512, 768, 1024) for mode in ("square", "native")]
        catalog = {"experiment_id": "EXP-20261111-11", "model_dir": str(args.model_dir.resolve()),
                   "python": str(args.python.resolve()), "variants": variants, "cases": [],
                   "baseline_preprocessing_reference": "expected_model describes existing square-512 baselines only; experimental input dimensions are per case and variant.",
                   "native_height_rule": "width * crop_height / 1920 (exact integers for the preregistered variants)",
                   "new_inference_planned": 180, "new_capture_runs": 0, "source_RGB_modified": False,
                   "evaluation": {"primary": "OWN_INPUT_REGION", "supplementary": ["COMMON_BOTTOM_810", "COMMON_BOTTOM_540"],
                                  "GT_resampling": "NEAREST", "model_logit_resampling": "BILINEAR_ALIGN_CORNERS_FALSE",
                                  "prediction_road_train_id": 0, "GT_road_value": 255,
                                  "note": "Same width square/native also changes input pixel count; aspect-only causality is not isolated."}}
        all_models = []
        for condition, original_condition in CONDITIONS.items():
            condition_result = source["conditions"][original_condition]
            rows = {row["camera"]: row for row in condition_result["rows"]}
            require(len(rows) == 5 and set(rows) == set(CAMERAS), "Expected the original five cameras")
            for camera in CAMERAS:
                row, root = rows[camera], args.inputs / condition / camera
                files, hashes = row["files"], row["validation"]
                original_sidecar = Path(files["original_rgb"]).with_suffix(".json")
                capture = compare.load_capture(original_sidecar)
                require(capture["source"]["sha256"] == hashes["original_rgb_sha256"]
                        and capture["road_mask"]["sha256"] == hashes["original_gt_sha256"]
                        and capture["sidecar_sha256"] == hashes["original_sidecar_sha256"],
                        f"{condition}/{camera}: original capture identity changed")
                copied_sidecar = preserve(original_sidecar, root / "original" / original_sidecar.name,
                                          hashes["original_sidecar_sha256"], "original_sidecar", condition, camera)
                copied_original_rgb = preserve(files["original_rgb"], root / "original" / Path(files["original_rgb"]).name,
                                               hashes["original_rgb_sha256"], "original_rgb", condition, camera)
                copied_original_gt = preserve(files["original_gt"], root / "original" / Path(files["original_gt"]).name,
                                              hashes["original_gt_sha256"], "original_gt", condition, camera)
                compare.load_capture(Path(copied_sidecar))
                with Image.open(files["original_rgb"]) as rgb, Image.open(files["original_gt"]) as gt:
                    original_rgb = np.asarray(rgb.convert("RGB"))
                    original_gt = np.asarray(gt)
                    full_native_gt = np.asarray(gt.resize((1024, 576), Image.Resampling.NEAREST))
                    require(rgb.size == gt.size == (1920, 1080), "Original dimensions changed")
                for height, image_key, gt_key, prediction_key, image_sha, gt_sha, prediction_sha, metric_key in (
                    (1080, "original_rgb", "original_gt", "full_prediction", hashes["original_rgb_sha256"],
                     hashes["original_gt_sha256"], hashes["existing_EXP08_hashes"]["full_prediction_sha256"], "F1080"),
                    (810, "crop810_rgb", "crop810_gt", "crop810_prediction", hashes["crop810_rgb_sha256"],
                     hashes["crop810_gt_sha256"], hashes["crop810_prediction_sha256"], "C810"),
                    (540, "cropped_rgb", "cropped_gt", "crop_prediction", hashes["existing_EXP08_hashes"]["crop_rgb_sha256"],
                     hashes["existing_EXP08_hashes"]["crop_gt_sha256"],
                     hashes["existing_EXP08_hashes"]["crop_prediction_sha256"], "C540")):
                    crop_id = "full1080" if height == 1080 else f"crop{height}"
                    if height == 1080:
                        image_copy, gt_copy = copied_original_rgb, copied_original_gt
                    else:
                        image_copy = preserve(files[image_key], root / crop_id / Path(files[image_key]).name,
                                              image_sha, "crop_rgb", condition, camera)
                        gt_copy = preserve(files[gt_key], root / crop_id / Path(files[gt_key]).name,
                                           gt_sha, "crop_gt", condition, camera)
                    prediction_copy = preserve(files[prediction_key], root / crop_id / "baseline-prediction.json",
                                               prediction_sha, "baseline_prediction", condition, camera)
                    with Image.open(image_copy) as rgb, Image.open(gt_copy) as gt:
                        require(rgb.size == gt.size == (1920, height), "Input crop dimensions changed")
                        require(np.array_equal(np.asarray(rgb.convert("RGB")), original_rgb[1080 - height:])
                                and np.array_equal(np.asarray(gt), original_gt[1080 - height:]),
                                f"{condition}/{camera}/{height}: RGB/GT is not the exact original crop")
                        native_gt = np.asarray(gt.resize((1024, height * 8 // 15), Image.Resampling.NEAREST))
                        require(np.array_equal(native_gt, full_native_gt[(1080 - height) * 8 // 15:]),
                                "Native GT grid alignment differs")
                    photo, input_source = segment.load_photo(Path(image_copy))
                    photo.close()
                    payload = read_json(prediction_copy)
                    labels = compare.decode_prediction(payload, input_source)
                    require(labels.shape == (height * 8 // 15, 1024), "Baseline native RLE dimensions differ")
                    actual_metrics = compare.road_metrics(labels, Path(gt_copy), road_value=255)
                    require(all(actual_metrics[key] == row[metric_key][key] for key in (
                        "iou", "precision", "recall", "true_positive", "false_positive", "false_negative", "true_negative")),
                        "Baseline metrics differ from EXP09")
                    all_models.append(payload["model"])
                    case = {"id": f"{condition}_{camera}_{crop_id}", "condition": condition,
                            "original_condition": original_condition, "camera": camera,
                            "crop_height": height, "original_height": 1080, "crop_top": 1080 - height,
                            "input": {"image": image_copy, "ground_truth": gt_copy,
                                      "baseline_prediction": prediction_copy, "sidecar": copied_sidecar},
                            "sha256": {"image": image_sha, "ground_truth": gt_sha,
                                       "baseline_prediction": prediction_sha, "sidecar": hashes["original_sidecar_sha256"]},
                            "source": {"image": files[image_key], "ground_truth": files[gt_key],
                                       "baseline_prediction": files[prediction_key], "sidecar": str(original_sidecar)},
                            "sidecar_role": "ORIGINAL_FULL_CAPTURE",
                            "original_input": {"image": copied_original_rgb, "ground_truth": copied_original_gt, "sidecar": copied_sidecar},
                            "baseline_metrics": actual_metrics, "expected_output_size": [1024, height * 8 // 15],
                            "variant_input_sizes": {variant["id"]: {
                                "width": variant["width"],
                                "height": variant["width"] if variant["mode"] == "square" else variant["width"] * height // 1920}
                                for variant in variants}}
                    require(all(variant["mode"] == "square" or variant["width"] * height % 1920 == 0 for variant in variants),
                            "Native input height must be an exact integer")
                    catalog["cases"].append(case)
                source_map["validations"].append({"condition": condition, "camera": camera, "status": "PASS",
                    "source_and_copy_SHA_match": True, "exact_RGB_GT_crop_pixels_match": True,
                    "native_GT_grids_match": True, "three_baseline_predictions_and_metrics_match_EXP09": True})
                write_json(args.inputs / "source-map.json", source_map)
                event("SOURCE_VIEW_PRESERVED", condition=condition, camera=camera, input_cases=3)
        require(len(catalog["cases"]) == 30 and len(source_map["items"]) == 100, "Unexpected input case/copy count")
        require(all(model == all_models[0] for model in all_models), "Baseline models are not identical")
        catalog["expected_model"] = all_models[0]
        catalog["model_identity"] = {key: value for key, value in all_models[0].items() if key not in ("input_width", "input_height")}
        catalog["model_reference_catalog"] = {"path": str(model_reference.resolve()),
                                              "sha256": segment.sha256_file(model_reference)}
        catalog["model_files_sha256"] = {
            name: segment.sha256_file(args.model_dir.resolve() / name)
            for name in ("config.json", "preprocessor_config.json", "model.safetensors")}
        require(catalog["model_files_sha256"]["model.safetensors"] == catalog["expected_model"]["weights_sha256"],
                "Verified model weights differ from the baseline")
        catalog["preparation_script_sha256"] = segment.sha256_file(Path(__file__))
        source_map.update(status="PREPARED", copied_file_count=len(source_map["items"]), input_case_count=30,
                          variant_count=6, planned_inference_count=180, script_sha256=segment.sha256_file(Path(__file__)))
        write_json(args.inputs / "source-map.json", source_map)
        catalog["source_map"] = {"path": str(args.inputs / "source-map.json"),
                                 "sha256": segment.sha256_file(args.inputs / "source-map.json")}
        catalog["source_summary"] = {"path": str(args.source_summary.resolve()),
                                     "sha256": segment.sha256_file(args.source_summary)}
        write_json(args.catalog, catalog)
        event("INPUT_PREPARATION_FINISHED", status="PREPARED", cases=30, copied_files=100, planned_inference=180,
              catalog_sha256=segment.sha256_file(args.catalog))
    except Exception as error:
        source_map.update(status="FAILED", error_type=type(error).__name__, error=str(error))
        write_json(args.inputs / "source-map.json", source_map)
        (args.inputs / "preparation-failure.log").write_text(traceback.format_exc(), encoding="utf-8")
        event("INPUT_PREPARATION_FAILED", error_type=type(error).__name__, error=str(error))
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
