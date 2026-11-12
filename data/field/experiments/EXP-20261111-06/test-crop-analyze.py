"""Small crop/evaluation checks; synthetic pixels are fixtures, never model results."""
import importlib.util
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
SPEC = importlib.util.spec_from_file_location("exp06_crop_analyze", HERE / "crop-analyze.py")
runner = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(runner)
compare, segment = runner.load_tools(REPO)
TEST_TEMP_ROOT = os.environ.get("FIRELANE_TEST_TEMP_ROOT")


class CropChecks(unittest.TestCase):
    def test_coordinates_and_existing_native_output_contract(self):
        self.assertEqual(runner.lower_half_box(1920, 1080), (0, 540, 1920, 1080))
        self.assertEqual(runner.lower_half_box(9, 5), (0, 2, 9, 5))
        self.assertEqual(segment.mask_size(1920, 540), (1024, 288))
        self.assertEqual(segment.INPUT_SIZE, 512)
        for width, height in [(0, 1080), (1920, 1), (True, 1080)]:
            with self.assertRaises(ValueError):
                runner.lower_half_box(width, height)

    def test_rgb_and_truth_use_exact_same_bottom_half_without_source_changes(self):
        with tempfile.TemporaryDirectory(prefix="exp06-crop-fixture-", dir=TEST_TEMP_ROOT) as folder:
            root = Path(folder)
            rgb = np.arange(4 * 6 * 3, dtype=np.uint8).reshape(4, 6, 3)
            truth = np.zeros((4, 6), dtype=np.uint8)
            truth[2, 0:2] = 255
            truth[3, 1] = 255
            image, mask = root / "fixture-rgb.png", root / "fixture-mask.png"
            Image.fromarray(rgb).save(image)
            Image.fromarray(truth).save(mask)
            photo, source = segment.load_photo(image)
            photo.close()
            mask_hash = segment.sha256_file(mask)
            capture = {"image": str(image), "source": source,
                       "road_mask": {"path": str(mask), "sha256": mask_hash,
                                     "label_space": "firelane.visible-road.binary.v2", "road_value": 255}}
            output = root / "output"
            output.mkdir()
            record = runner.crop_capture(capture, output, segment)
            self.assertEqual(record["crop_box_xyxy"], [0, 2, 6, 4])
            self.assertEqual(record["offset_from_original_px"], [0, 2])
            with Image.open(record["crop"]["image"]) as cropped:
                np.testing.assert_array_equal(np.asarray(cropped), rgb[2:])
            with Image.open(record["crop"]["road_mask"]["path"]) as cropped:
                np.testing.assert_array_equal(np.asarray(cropped), truth[2:])
            self.assertEqual(segment.sha256_file(image), source["sha256"])
            self.assertEqual(segment.sha256_file(mask), mask_hash)
            labels = np.ones((2, 6), dtype=np.uint8)  # Cityscapes sidewalk is not road.
            labels[0, 0:2] = 0
            labels[1, 0] = 0
            evaluated = runner.evaluate_labels(labels, Path(record["crop"]["road_mask"]["path"]),
                                               255, compare, segment)
            metrics = evaluated["metrics"]
            self.assertEqual([metrics[k] for k in ["true_positive", "false_positive", "false_negative", "true_negative"]],
                             [2, 1, 1, 8])
            self.assertEqual(metrics["iou"], 0.5)
            self.assertAlmostEqual(metrics["precision"], 2 / 3)
            self.assertAlmostEqual(metrics["recall"], 2 / 3)
            self.assertEqual(evaluated["missed_road_classes"][0]["label"], "sidewalk")

    def test_ground_truth_resizing_uses_existing_nearest_metric_implementation(self):
        with tempfile.TemporaryDirectory(prefix="exp06-nearest-fixture-", dir=TEST_TEMP_ROOT) as folder:
            mask = Path(folder) / "synthetic-mask.png"
            truth = np.zeros((2, 6), dtype=np.uint8)
            truth[1, 1] = 255
            Image.fromarray(truth).save(mask)
            metrics = runner.evaluate_labels(np.array([[0, 0, 1]], dtype=np.uint8), mask, 255, compare, segment)["metrics"]
            self.assertEqual([metrics[k] for k in ["true_positive", "false_positive", "false_negative", "true_negative"]],
                             [1, 1, 0, 1])

    def test_real_capture_prepare_only_validates_and_crops_without_inference(self):
        source = HERE.parent / "EXP-20261111-05/baseline/original/GCTV3"
        self.assertTrue((source / "GCTV3-1_0001.json").is_file(), "Requires the preserved EXP05 source capture")
        with tempfile.TemporaryDirectory(prefix="exp06-real-crop-check-", dir=TEST_TEMP_ROOT) as folder:
            root = Path(folder)
            captures = root / "original"
            captures.mkdir()
            for name in ["GCTV3-1_0001.json", "GCTV3-1_0001.png", "GCTV3-1_0001_road_mask.png"]:
                shutil.copyfile(source / name, captures / name)
            arguments = runner.parser().parse_args([
                "--repo", str(REPO), "--captures-root", str(captures), "--condition", "baseline",
                "--output", str(root / "result"), "--expected-captures", "1", "--prepare-only",
                "--python", str(root / "nonexistent-python.exe"),
            ])
            self.assertEqual(runner.run(arguments), 0, "Preparation must not invoke any Python worker")
            report = compare.read_json(root / "result/results.json")
            self.assertEqual(report["status"], "PREPARED_NOT_INFERRED")
            record = report["results"][0]["crop_provenance"]
            self.assertEqual(record["crop_box_xyxy"], [0, 540, 1920, 1080])
            self.assertEqual(record["native_prediction_size"], [1024, 288])
            self.assertNotIn("metrics", report["results"][0])

    def test_failed_and_timed_out_workers_keep_utf8_logs(self):
        with tempfile.TemporaryDirectory(prefix="exp06-cli-log-check-", dir=TEST_TEMP_ROOT) as folder:
            root = Path(folder)
            failed = root / "failed"
            failed.mkdir()
            with self.assertRaises(RuntimeError):
                runner.cli_inference([sys.executable, "-c", "import sys;print('합성 실패',file=sys.stderr);sys.exit(3)"],
                                     failed, 10)
            self.assertIn("합성 실패", (failed / "cli-stderr.log").read_text(encoding="utf-8"))
            timed_out = root / "timeout"
            timed_out.mkdir()
            with self.assertRaises(subprocess.TimeoutExpired):
                runner.cli_inference([sys.executable, "-c", "import time;print('fixture start',flush=True);time.sleep(5)"],
                                     timed_out, 0.2)
            self.assertIn("CLI TIMEOUT", (timed_out / "cli-stderr.log").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
