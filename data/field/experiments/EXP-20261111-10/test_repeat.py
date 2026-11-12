"""Synthetic three-run worker tests; no inference or product/source edits."""
import copy
import importlib.util
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("exp10_repeat", HERE / "repeat.py")
runner = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(runner)
REAL_CATALOG = runner.read_json(HERE / "catalog.json")


class RepeatChecks(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="exp10-synthetic-repeat-", dir=os.environ["FIRELANE_TEST_TEMP_ROOT"])
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        original, inputs = self.root / "source", self.root / "input"
        original.mkdir(); inputs.mkdir()
        image, gt = original / "rgb.png", original / "gt.png"
        Image.fromarray(np.arange(36, dtype=np.uint8).reshape(3, 4, 3)).save(image)
        self.baseline = np.array([[0, 1, 2, 2], [0, 0, 2, 2], [1, 0, 0, 2]], dtype=np.uint8)
        truth = (self.baseline == 0).astype(np.uint8) * 255
        Image.fromarray(truth).save(gt)
        photo, source = runner.segment.load_photo(image)
        photo.close()
        self.payload = runner.segment.build_preview(source, self.baseline.ravel(), 0.125)
        runner.write_json(original / "prediction.json", self.payload)
        metrics = runner.compare.road_metrics(self.baseline, gt, road_value=255)
        runner.write_json(original / "result.json", {"metrics": metrics})
        paths = {"image": image, "ground_truth": gt, "baseline_prediction": original / "prediction.json", "original_result": original / "result.json"}
        for path in paths.values():
            shutil.copyfile(path, inputs / path.name)
        self.condition = {"id": "synthetic", "original_condition": "SYNTHETIC_FIXTURE_NOT_AI_RESULT",
                          "source": {k: str(p) for k, p in paths.items()},
                          "input": {k: str(inputs / p.name) for k, p in paths.items()},
                          "expected": {"rgb_sha256": source["sha256"], "gt_sha256": runner.segment.sha256_file(gt), "model": self.payload["model"]}}
        self.catalog = {"experiment_id": "EXP10_SYNTHETIC_TEST_ONLY", "planned_runs_per_condition": 3,
                        "restart_every": 2, "model_dir": REAL_CATALOG["model_dir"], "python": sys.executable,
                        "conditions": [self.condition]}

    def factory(self, responses):
        created, calls, closed = [], [], []
        responses = iter(responses)
        owner = self

        class Worker:
            def __init__(self, command):
                self.command, self.process, self.closed = command, None, False
                created.append(self)

            def request(self, data, timeout):
                owner.assertFalse(self.closed)
                if self.process is None:
                    self.process = SimpleNamespace(pid=9000 + len(calls) + 1)
                calls.append(data)
                value = next(responses)
                if callable(value):
                    value = value()
                if isinstance(value, str) and value == "failure":
                    self.process = None  # Existing worker discards a code-1 process, then can restart.
                    return 1, b'{"error":"synthetic failure; no inference"}'
                if isinstance(value, dict):
                    payload = value
                else:
                    payload = runner.segment.build_preview(owner.payload["source"], value.ravel(), 0.125)
                return 0, json.dumps(payload).encode("utf-8")

            def close(self):
                owner.assertFalse(self.closed, "Each group is closed exactly once")
                self.closed = True
                self.process = None
                closed.append(self)

        return Worker, created, calls, closed

    def test_fixed_indices_failure_denominator_next_success_one_pixel_and_group_restart(self):
        changed = self.baseline.copy()
        changed[0, 1] = 0  # One nonroad pixel becomes road.
        factory, created, calls, closed = self.factory([self.baseline, "failure", changed])
        output = self.root / "result"
        report = runner.run_condition(self.catalog, "synthetic", output, worker_factory=factory)
        self.assertEqual([r["status"] for r in report["results"]], ["EVALUATED", "FAILED", "EVALUATED"])
        self.assertEqual((report["planned_runs"], report["attempted_runs"], report["successful_runs"], report["failed_runs"], report["not_run_runs"]), (3, 3, 2, 1, 0))
        self.assertEqual(report["status"], "FAILED"); self.assertEqual(report["exit_code"], 1)
        self.assertEqual([r["run_index"] for r in report["results"]], [1, 2, 3])
        self.assertEqual([r["worker_group"] for r in report["results"]], [1, 1, 2])
        self.assertEqual(len(calls), 3); self.assertEqual(len(created), 2); self.assertEqual(len(closed), 2)
        last = report["results"][2]
        self.assertEqual(last["first_success_run_index"], 1)
        self.assertEqual(last["previous_success_run_index"], 1)
        for reference in ("first", "previous", "baseline"):
            self.assertEqual(last["different_label_pixels_vs_" + reference], 1)
            self.assertEqual(last["different_road_pixels_vs_" + reference], 1)
        self.assertEqual(report["statistics"]["metrics"]["iou"]["n"], 2)
        self.assertAlmostEqual(report["statistics"]["metrics"]["iou"]["mean"], (1 + 5 / 6) / 2)
        self.assertEqual(report["statistics"]["metrics"]["iou"]["ddof"], 0)
        self.assertEqual(report["statistics"]["unique_labels_sha256"], 2)
        self.assertEqual(report["statistics"]["unique_road_sha256"], 2)
        self.assertTrue(report["integrity_unchanged"])
        self.assertEqual(runner.read_json(output / "results.json"), report)
        self.assertEqual(len(list(output.glob("run-*/result.json"))), 3)
        self.assertIn("event=inference_failed", (output / "events.log").read_text(encoding="utf-8"))
        with self.assertRaises(FileExistsError):
            runner.run_condition(self.catalog, "synthetic", output, worker_factory=factory)
        self.assertEqual(len(calls), 3, "Existing attempts must not be overwritten or replayed")

    def test_first_failure_uses_first_success_and_distinguishes_19_labels_from_road(self):
        self.catalog["restart_every"] = 10
        changed = self.baseline.copy()
        changed[0, 1] = 2  # Sidewalk->building changes labels but does not change road.
        factory, created, calls, closed = self.factory(["failure", self.baseline, changed])
        report = runner.run_condition(self.catalog, "synthetic", self.root / "result", worker_factory=factory)
        first, second, third = report["results"]
        self.assertIsNone(first["first_success_run_index"])
        self.assertEqual(report["first_success_run_index"], 2)
        self.assertEqual(second["different_label_pixels_vs_first"], 0)
        self.assertIsNone(second["different_label_pixels_vs_previous"])
        self.assertIsNone(second["previous_success_run_index"])
        self.assertEqual(third["previous_success_run_index"], 2)
        self.assertEqual(third["different_label_pixels_vs_previous"], 1)
        self.assertEqual(third["different_road_pixels_vs_previous"], 0)
        self.assertEqual(report["statistics"]["unique_labels_sha256"], 2)
        self.assertEqual(report["statistics"]["unique_road_sha256"], 1)
        self.assertEqual(len(created), 1); self.assertEqual(len(calls), 3); self.assertEqual(len(closed), 1)

    def test_input_change_stops_remaining_runs_without_retry_or_denominator_loss(self):
        def change_input():
            path = Path(self.condition["input"]["image"])
            path.write_bytes(path.read_bytes() + b"synthetic-integrity-change")
            return self.baseline
        factory, _, calls, _ = self.factory([change_input])
        report = runner.run_condition(self.catalog, "synthetic", self.root / "result", worker_factory=factory)
        self.assertEqual([r["status"] for r in report["results"]], ["FAILED", "NOT_RUN", "NOT_RUN"])
        self.assertEqual((report["attempted_runs"], report["successful_runs"], report["failed_runs"], report["not_run_runs"]), (1, 0, 1, 2))
        self.assertEqual(len(calls), 1)
        self.assertFalse(report["integrity_unchanged"])
        self.assertEqual(report["statistics"]["metrics"]["iou"]["n"], 0)
        self.assertIsNone(report["statistics"]["metrics"]["iou"]["mean"])
        self.assertIsNone(report["first_success_run_index"])

    def test_returned_wrong_model_stops_remaining_runs(self):
        wrong = copy.deepcopy(self.payload)
        wrong["model"]["input_width"] = 256
        factory, _, calls, _ = self.factory([wrong])
        report = runner.run_condition(self.catalog, "synthetic", self.root / "result", worker_factory=factory)
        self.assertEqual([r["status"] for r in report["results"]], ["FAILED", "NOT_RUN", "NOT_RUN"])
        self.assertEqual(len(calls), 1)
        self.assertEqual(report["exit_code"], 1)
        self.assertEqual(report["results"][0]["error_type"], "IntegrityError")

    def test_all_three_identical_responses_still_make_three_requests_and_finish_evaluated(self):
        self.catalog["restart_every"] = 10
        factory, created, calls, closed = self.factory([self.baseline, self.baseline, self.baseline])
        report = runner.run_condition(self.catalog, "synthetic", self.root / "result", worker_factory=factory)
        self.assertEqual((report["status"], report["exit_code"], report["attempted_runs"], report["successful_runs"]), ("EVALUATED", 0, 3, 3))
        self.assertEqual((report["failed_runs"], report["not_run_runs"]), (0, 0))
        self.assertEqual(len(calls), 3)
        self.assertEqual(len(set(calls)), 1, "Every worker request receives the same preserved photo bytes")
        self.assertEqual((len(created), len(closed)), (1, 1))
        self.assertEqual(report["statistics"]["metrics"]["iou"], {"n": 3, "min": 1.0, "max": 1.0, "mean": 1.0, "std": 0.0, "ddof": 0})
        self.assertEqual(report["statistics"]["unique_labels_sha256"], 1)
        self.assertEqual(report["statistics"]["unique_road_sha256"], 1)
        self.assertEqual([row["previous_success_run_index"] for row in report["results"]], [None, 1, 2])
        self.assertTrue(all(row["different_label_pixels_vs_baseline"] == 0 for row in report["results"]))


if __name__ == "__main__":
    unittest.main()
