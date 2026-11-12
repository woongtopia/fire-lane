"""EXP12 synthetic regression tests; no trained-model forward or real experiment run."""
import copy
import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("exp12_runner", HERE / "runner.py")
runner = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(runner)
MODEL_DIR = Path(runner.read_json(HERE.parent / "EXP-20261111-10" / "catalog.json")["model_dir"])


class DimensionsAndMath(unittest.TestCase):
    def test_exact_all_eighteen_sizes_and_invalid_inputs(self):
        expected = {1080: (288, 432, 576), 810: (216, 324, 432), 540: (144, 216, 288)}
        for height, native_heights in expected.items():
            for width, native in zip((512, 768, 1024), native_heights, strict=True):
                self.assertEqual(runner.input_size({"mode": "native", "width": width}, height), (width, native))
                self.assertEqual(runner.input_size({"mode": "square", "width": width}, height), (width, width))
        for variant, height in (({"mode": "native", "width": True}, 810), ({"mode": "native", "width": 512.0}, 810),
                                ({"mode": "native", "width": 513}, 810), ({"mode": "other", "width": 512}, 810),
                                ({"mode": "native", "width": 512}, True), ({"mode": "native", "width": 512}, 811)):
            with self.assertRaises(ValueError):
                runner.input_size(variant, height)

    def test_actual_resize_observer_keeps_exact_tensor_and_rgb(self):
        import torch
        from transformers import SegformerImageProcessor
        pixels = np.arange(96 * 128 * 3, dtype=np.uint8).reshape(96, 128, 3)
        photo = Image.fromarray(pixels)
        for width, height in ((512, 512), (512, 216), (768, 324)):
            processor = SegformerImageProcessor.from_pretrained(str(MODEL_DIR), local_files_only=True,
                        do_resize=True, size={"height": height, "width": width}, do_reduce_labels=False)
            reference = processor(images=photo, return_tensors="pt")["pixel_values"]
            observed = runner.attach_resize_recorder(processor)
            actual = processor(images=photo, return_tensors="pt")["pixel_values"]
            self.assertTrue(torch.equal(reference, actual), "Observing resized RGB must not alter model input")
            self.assertEqual(observed["rgb"].shape, (height, width, 3))
            self.assertEqual(observed["rgb"].dtype, np.uint8)
            resized_rgb = observed["rgb"].copy()
            reconstructed = processor(images=resized_rgb, do_resize=False, return_tensors="pt")["pixel_values"]
            self.assertTrue(torch.equal(actual, reconstructed), "Saved RGB is exactly what rescale/normalize consumed")
            self.assertEqual(runner.array_hash(actual.numpy()), runner.array_hash(reference.numpy()))

    def test_forward_math_matches_production_with_synthetic_logits_not_model(self):
        import torch
        from transformers import SegformerForSemanticSegmentation, SegformerImageProcessor
        photo = Image.fromarray(np.arange(108 * 192 * 3, dtype=np.uint8).reshape(108, 192, 3))
        actual_from_pretrained = SegformerImageProcessor.from_pretrained
        calls = []

        class SyntheticModel:
            config = SimpleNamespace(id2label=dict(enumerate(runner.segment.LABELS)))

            def to(self, device):
                self.device = device
                return self

            def eval(self):
                return self

            def __call__(self, **inputs):
                calls.append(inputs["pixel_values"].clone())
                # Unequal margins make interpolate-before-argmax observable.
                logits = torch.full((1, 19, 2, 3), -100.0)
                logits[0, 0] = torch.tensor([[9., -1., 2.], [0., 5., -4.]])
                logits[0, 1] = torch.tensor([[0., 3., 0.], [8., 0., 6.]])
                return SimpleNamespace(logits=logits)

        with patch.object(SegformerForSemanticSegmentation, "from_pretrained", return_value=SyntheticModel()), \
                patch.object(SegformerImageProcessor, "from_pretrained", side_effect=actual_from_pretrained):
            expected, _ = runner.segment.infer_labels(photo, MODEL_DIR)
            engine = runner.InferenceEngine(MODEL_DIR)
            actual = engine.infer(photo, (512, 512))
            self.assertTrue(np.array_equal(expected, actual["labels"]))
            self.assertTrue(torch.equal(calls[0], calls[1]))
            self.assertEqual(actual["labels"].shape, (108, 192))
            self.assertEqual(actual["preprocessing"]["actual_input_shape"], [1, 3, 512, 512])
            native = engine.infer(photo, (512, 288))
            self.assertEqual(native["preprocessing"]["actual_input_shape"], [1, 3, 288, 512])
            self.assertEqual(native["labels"].shape, (108, 192), "Output grid depends on source, not input tensor")
        self.assertEqual(len(calls), 3, "Every synthetic request must run its forward")


class FailureAndGate(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="exp12-synthetic-", dir=os.environ["FIRELANE_TEST_TEMP_ROOT"])
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        image, truth, prediction, sidecar = [self.root / name for name in ("rgb.png", "gt.png", "baseline.json", "sidecar.json")]
        Image.new("RGB", (1920, 540), (64, 128, 192)).save(image)
        gt = np.zeros((540, 1920), dtype=np.uint8)
        gt[:, :960] = 255
        Image.fromarray(gt).save(truth)
        self.labels = np.ones((288, 1024), dtype=np.uint8)
        self.labels[:, :512] = 0
        photo, source = runner.segment.load_photo(image)
        photo.close()
        payload = runner.segment.build_preview(source, self.labels.ravel(), 0.1)
        runner.write_json(prediction, payload)
        runner.write_json(sidecar, {"role": "SYNTHETIC_TEST_FIXTURE_NOT_CAPTURE"})
        paths = dict(zip(runner.FILE_KEYS, map(str, (image, truth, prediction, sidecar)), strict=True))
        case = {"id": "synthetic-case-1", "condition": "shadow-on", "camera": "synthetic-camera-1", "crop_height": 540,
                "original_height": 1080, "crop_top": 540, "source": dict(paths), "input": dict(paths),
                "sha256": {key: runner.segment.sha256_file(Path(value)) for key, value in paths.items()},
                "baseline_metrics": runner.compare.road_metrics(self.labels, truth, road_value=255)}
        second = copy.deepcopy(case)
        second.update(id="synthetic-case-2", camera="synthetic-camera-2")
        self.catalog = {"experiment_id": "EXP12_SYNTHETIC_TEST_ONLY", "model_dir": str(MODEL_DIR), "python": sys.executable,
                        "expected_model": payload["model"],
                        "model_identity": {k: v for k, v in payload["model"].items() if k not in ("input_width", "input_height")},
                        "variants": [{"id": "native-512", "mode": "native", "width": 512},
                                     {"id": "square-512", "mode": "square", "width": 512}],
                        "cases": [case, second]}

    def factory(self, responses):
        calls, created = [], []
        responses = iter(responses)
        baseline = self.labels

        class FakeEngine:
            source_paths = []
            model_load_seconds = 0.0125

            def __init__(self, model_dir):
                created.append(model_dir)

            def infer(self, photo, size, *, on_forward):
                on_forward()
                calls.append(size)
                result = next(responses)
                if callable(result):
                    result = result()
                if isinstance(result, Exception):
                    raise result
                labels = baseline.copy() if result is None else result
                width, height = size
                rgb = np.zeros((height, width, 3), dtype=np.uint8)
                return {"labels": labels, "inference_seconds": 0.125, "rgb": rgb,
                        "preprocessing": {"size": {"width": width, "height": height}, "actual_input_shape": [1, 3, height, width],
                                          "normalized_tensor_sha256": "0" * 64, "rgb_raw_sha256": runner.array_hash(rgb),
                                          "tensor_dtype": "float32", "fixture": "SYNTHETIC_NO_MODEL_INFERENCE"}}

        return FakeEngine, calls, created

    def run_fixture(self, responses):
        factory, calls, created = self.factory(responses)
        report = runner.run_experiment(self.catalog, self.root / "attempt", engine_factory=factory, strict=False)
        self.assertEqual(runner.read_json(self.root / "attempt" / "results.json"), report)
        return report, calls, created

    def test_baselines_first_then_failure_keeps_all_slots_and_continues(self):
        changed = self.labels.copy()
        changed[0, 512] = 0
        report, calls, created = self.run_fixture([None, None, RuntimeError("synthetic forward failure"), changed])
        self.assertEqual(calls, [(512, 512), (512, 512), (512, 144), (512, 144)])
        self.assertEqual(len(created), 1)
        self.assertEqual([r["status"] for r in report["results"]], ["EVALUATED", "EVALUATED", "FAILED", "EVALUATED"])
        self.assertEqual([r["run_index"] for r in report["results"]], [1, 2, 3, 4])
        self.assertEqual((report["planned_runs"], report["attempted_runs"], report["successful_runs"], report["failed_runs"], report["not_run_runs"]), (4, 4, 3, 1, 0))
        self.assertEqual(report["baseline_gate"]["status"], "PASSED")
        self.assertEqual(report["status"], "FAILED")
        self.assertEqual(report["exit_code"], 1)
        last = report["results"][-1]
        self.assertEqual(last["different_label_pixels_vs_baseline"], 1)
        self.assertEqual(last["different_road_pixels_vs_baseline"], 1)
        self.assertEqual(last["metrics"]["false_positive"], 1)
        payload = runner.read_json(last["prediction_path"])
        self.assertEqual(payload["schema"], runner.SCHEMA)
        self.assertEqual(payload["model"]["input_height"], 144)
        self.assertEqual(payload["mask"]["height"], 288)
        self.assertTrue((self.root / "attempt" / "run-003" / "traceback.log").is_file())
        self.assertTrue(report["integrity_unchanged"])
        factory, _, _ = self.factory([])
        with self.assertRaises(FileExistsError):
            runner.run_experiment(self.catalog, self.root / "attempt", engine_factory=factory, strict=False)

    def test_one_nonroad_label_difference_fails_gate_even_with_same_road(self):
        changed = self.labels.copy()
        changed[0, 512] = 2
        report, calls, _ = self.run_fixture([changed])
        self.assertEqual(len(calls), 1)
        self.assertEqual([r["status"] for r in report["results"]], ["FAILED", "NOT_RUN", "NOT_RUN", "NOT_RUN"])
        self.assertEqual(report["results"][0]["different_label_pixels_vs_baseline"], 1)
        self.assertEqual(report["results"][0]["different_road_pixels_vs_baseline"], 0)
        self.assertEqual(report["baseline_gate"]["status"], "FAILED")
        self.assertEqual(report["not_run_runs"], 3)

    def test_failed_baseline_preserves_second_baseline_but_blocks_variants(self):
        report, calls, _ = self.run_fixture([RuntimeError("synthetic failure"), None])
        self.assertEqual(len(calls), 2)
        self.assertEqual([r["status"] for r in report["results"]], ["FAILED", "EVALUATED", "NOT_RUN", "NOT_RUN"])
        self.assertEqual(report["baseline_gate"]["status"], "FAILED")
        self.assertEqual(report["attempted_runs"], 2)

    def test_input_mutation_stops_immediately_and_records_integrity_failure(self):
        def mutate():
            path = Path(self.catalog["cases"][0]["input"]["image"])
            path.write_bytes(path.read_bytes() + b"synthetic-change")
            return self.labels.copy()
        report, calls, _ = self.run_fixture([mutate])
        self.assertEqual(len(calls), 1)
        self.assertFalse(report["integrity_unchanged"])
        self.assertEqual([r["status"] for r in report["results"]], ["FAILED", "NOT_RUN", "NOT_RUN", "NOT_RUN"])
        self.assertIn("IntegrityError", report["results"][0]["error_type"])

    def test_all_success_reports_exact_denominators_and_no_warmup(self):
        report, calls, _ = self.run_fixture([None, None, None, None])
        self.assertEqual(report["status"], "EVALUATED")
        self.assertEqual(report["exit_code"], 0)
        self.assertEqual((report["planned_runs"], report["attempted_runs"], report["successful_runs"], report["failed_runs"], report["not_run_runs"]), (4, 4, 4, 0, 0))
        self.assertEqual(report["warmup_forward_calls"], 0)
        self.assertEqual(report["model_loads"], 1)
        self.assertEqual(len(calls), 4)
        self.assertTrue(report["runtime_unchanged"])


class AtomicReplacement(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="exp12-atomic-", dir=os.environ["FIRELANE_TEST_TEMP_ROOT"])
        self.addCleanup(self.temporary.cleanup)
        self.path = Path(self.temporary.name) / "results.json"
        self.previous = b'{"status":"PREVIOUS_COMPLETE_CHECKPOINT"}\n'
        self.path.write_bytes(self.previous)

    def test_transient_reader_lock_retries_replace_without_rewriting_json(self):
        actual_replace = runner.os.replace
        calls = []

        def locked_once(source, destination):
            calls.append((source, destination))
            self.assertEqual(Path(destination).read_bytes(), self.previous)
            self.assertEqual(runner.read_json(source), {"status": "NEXT_COMPLETE_CHECKPOINT"})
            if len(calls) == 1:
                raise PermissionError(13, "synthetic Windows reader sharing lock")
            return actual_replace(source, destination)

        with patch.object(runner.os, "replace", side_effect=locked_once), \
                patch.object(runner.time, "sleep") as sleep:
            runner.write_json(self.path, {"status": "NEXT_COMPLETE_CHECKPOINT"})
        self.assertEqual(len(calls), 2)
        sleep.assert_called_once_with(0.1)
        self.assertEqual(runner.read_json(self.path), {"status": "NEXT_COMPLETE_CHECKPOINT"})
        self.assertFalse(self.path.with_name("results.json.tmp").exists())

    def test_persistent_reader_lock_has_bounded_attempts_and_preserves_previous(self):
        with patch.object(runner.os, "replace", side_effect=PermissionError(13, "synthetic persistent lock")) as replace, \
                patch.object(runner.time, "sleep") as sleep:
            with self.assertRaises(PermissionError):
                runner.write_json(self.path, {"status": "UNCOMMITTED_CHECKPOINT"})
        self.assertEqual(replace.call_count, 10)
        self.assertEqual(sleep.call_count, 9)
        self.assertEqual(self.path.read_bytes(), self.previous)
        self.assertEqual(runner.read_json(self.path.with_name("results.json.tmp")), {"status": "UNCOMMITTED_CHECKPOINT"})


if __name__ == "__main__":
    unittest.main(verbosity=2)
