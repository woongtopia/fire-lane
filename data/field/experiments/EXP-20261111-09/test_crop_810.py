"""Crop regression checks: real preserved inputs plus explicitly synthetic invalid-size fixtures.

No model inference is launched; generated fixtures/crops live only in OS temporary folders.
"""
import copy
import importlib.util
import os
import shutil
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
SPEC = importlib.util.spec_from_file_location("exp09_crop_analyze", HERE / "crop-analyze.py")
runner = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(runner)
compare, segment = runner.load_tools(REPO)
SOURCE = HERE.parent / "EXP-20261111-08/no-shadows-no-walls/original/GCTV3/GCTV3-1_0008.json"
TEST_TEMP_ROOT = os.environ.get("FIRELANE_TEST_TEMP_ROOT")


class Crop810Checks(unittest.TestCase):
    def test_pinned_model_and_existing_native_output_size(self):
        self.assertEqual(runner.lower_810_box(1920, 1080), (0, 270, 1920, 1080))
        for dimensions in [(0, 1080), (1920, 809), (1920, 1081), (True, 1080), (1920, True),
                           (1920.0, 1080), (1920, 1080.0), ("1920", 1080)]:
            with self.subTest(dimensions=dimensions), self.assertRaises(ValueError):
                runner.lower_810_box(*dimensions)
        self.assertEqual(segment.mask_size(1920, 810), (1024, 432))
        self.assertEqual(segment.INPUT_SIZE, 512)
        self.assertEqual(segment.MODEL_ID, "nvidia/segformer-b2-finetuned-cityscapes-1024-1024")
        self.assertEqual(segment.MODEL_REVISION, "0c7deb3b8c00f93d13c5e2d69763810e2114df0d")
        self.assertEqual(segment.WEIGHTS_SHA256, "9da37afadcec53d31c5f5c5c8a4eedd6b9d04f89bd1a31c7794c56599a97a550")

    def test_real_RGB_GT_exact_810_box_native_GT_alignment_and_original_hashes(self):
        capture = compare.load_capture(SOURCE)
        image, mask = Path(capture["image"]), Path(capture["road_mask"]["path"])
        original_hashes = [segment.sha256_file(path) for path in (SOURCE, image, mask)]
        with tempfile.TemporaryDirectory(prefix="exp09-real-810-crop-", dir=TEST_TEMP_ROOT) as folder:
            record = runner.crop_capture(capture, Path(folder), segment)
            self.assertEqual(record["crop_box_xyxy"], [0, 270, 1920, 1080])
            self.assertEqual(record["method"], "BOTTOM_810_CROP_BEFORE_INFERENCE")
            self.assertEqual(record["source_size_policy"], "FIXED_1920x1080")
            self.assertEqual(record["crop_height_pixels"], 810)
            self.assertEqual(record["offset_from_original_px"], [0, 270])
            self.assertEqual(record["native_prediction_size"], [1024, 432])
            self.assertEqual(record["model_preprocessing_size"], [512, 512])
            self.assertEqual(record["crop"]["source"]["height"], 810)
            self.assertEqual(record["crop"]["source"]["width"], 1920)
            self.assertIsNone(record["width_m"])
            self.assertIsNone(record["passability"])
            with Image.open(image) as full_rgb, Image.open(record["crop"]["image"]) as crop_rgb:
                np.testing.assert_array_equal(np.asarray(crop_rgb), np.asarray(full_rgb.convert("RGB"))[270:1080])
            with Image.open(mask) as full_gt, Image.open(record["crop"]["road_mask"]["path"]) as crop_gt:
                np.testing.assert_array_equal(np.asarray(crop_gt), np.asarray(full_gt)[270:1080])
                full_native = np.asarray(full_gt.resize((1024, 576), Image.Resampling.NEAREST))
                crop_native = np.asarray(crop_gt.resize((1024, 432), Image.Resampling.NEAREST))
                np.testing.assert_array_equal(full_native[144:576], crop_native)
                with full_gt.crop((0, 540, 1920, 1080)) as lower_540:
                    lower_native = np.asarray(lower_540.resize((1024, 288), Image.Resampling.NEAREST))
                np.testing.assert_array_equal(crop_native[144:432], lower_native)
            for path, expected in [(record["crop"]["image"], record["crop"]["source"]["sha256"]),
                                   (record["crop"]["road_mask"]["path"], record["crop"]["road_mask"]["sha256"])]:
                self.assertEqual(segment.sha256_file(Path(path)), expected)
        self.assertEqual([segment.sha256_file(path) for path in (SOURCE, image, mask)], original_hashes)

    def test_unexpected_source_sizes_reject_without_crop_outputs(self):
        # Synthetic fixtures check dimension rejection only; they are not AI validation images.
        with tempfile.TemporaryDirectory(prefix="exp09-invalid-size-fixture-", dir=TEST_TEMP_ROOT) as folder:
            root = Path(folder)
            for size in [(1280, 720), (1920, 809), (1920, 1081), (1919, 1080)]:
                with self.subTest(size=size):
                    image, mask = root / "synthetic-rgb.png", root / "synthetic-gt.png"
                    Image.new("RGB", size).save(image)
                    Image.new("L", size).save(mask)
                    photo, source = segment.load_photo(image)
                    photo.close()
                    capture = {"image": str(image), "source": source,
                               "road_mask": {"path": str(mask), "sha256": segment.sha256_file(mask),
                                             "label_space": "firelane.visible-road.binary.v2", "road_value": 255}}
                    output = root / (str(size[0]) + "x" + str(size[1]))
                    output.mkdir()
                    with self.assertRaises(ValueError):
                        runner.crop_capture(capture, output, segment)
                    self.assertEqual(list(output.iterdir()), [])

    def test_changed_source_hashes_are_rejected_before_crop_writes(self):
        for field in ("source", "road_mask"):
            with self.subTest(field=field):
                capture = copy.deepcopy(compare.load_capture(SOURCE))
                capture[field]["sha256"] = "0" * 64
                with tempfile.TemporaryDirectory(prefix="exp09-stale-hash-", dir=TEST_TEMP_ROOT) as folder:
                    with self.assertRaisesRegex(ValueError, "changed"):
                        runner.crop_capture(capture, Path(folder), segment)
                    self.assertEqual(list(Path(folder).iterdir()), [])

    def test_mismatched_ground_truth_dimensions_reject_before_crop_writes(self):
        capture = copy.deepcopy(compare.load_capture(SOURCE))
        with tempfile.TemporaryDirectory(prefix="exp09-bad-mask-fixture-", dir=TEST_TEMP_ROOT) as folder:
            root = Path(folder)
            mask = root / "synthetic-wrong-size-mask.png"
            Image.new("L", (1920, 1079)).save(mask)
            capture["road_mask"].update(path=str(mask), sha256=segment.sha256_file(mask))
            output = root / "output"
            output.mkdir()
            with self.assertRaisesRegex(ValueError, "identical dimensions"):
                runner.crop_capture(capture, output, segment)
            self.assertEqual(list(output.iterdir()), [])

    def test_real_prepare_only_records_810_provenance_and_never_launches_inference(self):
        capture = compare.load_capture(SOURCE)
        source_paths = [SOURCE, Path(capture["image"]), Path(capture["road_mask"]["path"])]
        hashes = [segment.sha256_file(path) for path in source_paths]
        with tempfile.TemporaryDirectory(prefix="exp09-prepare-only-", dir=TEST_TEMP_ROOT) as folder:
            root = Path(folder)
            original = root / "original"
            original.mkdir()
            for path in source_paths:
                shutil.copyfile(path, original / path.name)
            args = runner.parser().parse_args([
                "--repo", str(REPO), "--captures-root", str(original), "--condition", "no-shadows-no-walls",
                "--output", str(root / "result"), "--expected-captures", "1", "--prepare-only",
                "--python", str(root / "nonexistent-python.exe"),
            ])
            self.assertEqual(runner.run(args), 0)
            result = compare.read_json(root / "result/results.json")
            self.assertEqual(result["status"], "PREPARED_NOT_INFERRED")
            self.assertEqual(result["experiment_id"], "EXP-20261111-09")
            self.assertEqual(result["model"]["preprocessing_size"], [512, 512])
            self.assertEqual(result["model"]["weights_sha256"], segment.WEIGHTS_SHA256)
            self.assertEqual(result["ground_truth_usage"], "EVALUATION_ONLY_NOT_MODEL_INPUT")
            self.assertEqual(len(result["results"]), 1)
            row = result["results"][0]
            self.assertEqual(row["status"], "PREPARED_NOT_INFERRED")
            self.assertEqual(row["inference_status"], "NOT_RUN")
            self.assertEqual(row["crop_provenance"]["crop_box_xyxy"], [0, 270, 1920, 1080])
            self.assertEqual(row["crop_provenance"]["native_prediction_size"], [1024, 432])
            self.assertNotIn("metrics", row)
            self.assertEqual(list((root / "result").rglob("segmentation.json")), [])
        self.assertEqual([segment.sha256_file(path) for path in source_paths], hashes)


if __name__ == "__main__":
    unittest.main()
