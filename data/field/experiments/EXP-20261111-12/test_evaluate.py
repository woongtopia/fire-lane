"""Small synthetic regression checks; not claims about real scene quality."""
import copy
import unittest
from pathlib import Path

import evaluate as target
import numpy as np

REFERENCE = target.load_module(Path(__file__).resolve().parents[1] / "EXP-20261111-07/evaluate.py", "reference_for_tests")


class EvaluationTests(unittest.TestCase):
    def test_native_common_region_offsets(self):
        full = np.broadcast_to(np.arange(576)[:, None], (576, 1024))
        crop810 = full[144:]
        self.assertTrue(np.array_equal(target.region_slice(full, 1080, 810), crop810))
        self.assertTrue(np.array_equal(target.region_slice(full, 1080, 540), full[288:]))
        self.assertTrue(np.array_equal(target.region_slice(crop810, 810, 540), full[288:]))
        with self.assertRaises(ValueError):
            target.region_slice(full[288:], 540, 810)

    def test_manual_binary_counts_and_undefined_metrics(self):
        labels = np.array([[0, 1], [0, 2]], dtype=np.uint8)
        truth = np.array([[1, 1], [0, 0]], dtype=bool)
        metric = target.metric_counts(labels, truth, REFERENCE)
        self.assertEqual([metric[key] for key in target.COUNTS], [1, 1, 1, 1])
        self.assertEqual(metric["iou"], 1 / 3)
        self.assertEqual(metric["precision"], .5)
        self.assertEqual(metric["recall"], .5)
        empty = target.metric_counts(np.ones((2, 2), dtype=np.uint8), np.zeros((2, 2), dtype=bool), REFERENCE)
        self.assertEqual(empty["undefined_metrics"], ["iou", "precision", "recall"])

    def test_experiment_decoder_uses_actual_dimensions(self):
        source, model = {"sha256": "a", "width": 1920, "height": 810}, {"id": "local", "input_width": 512, "input_height": 512}
        payload = {"schema": "firelane-exp11-segmentation-v1", "source": source,
                   "model": {**model, "input_width": 768, "input_height": 324}, "labels": list(range(19)),
                   "mask": {"width": 2, "height": 2, "runs": [[0, 1], [18, 3]]},
                   "inference_seconds": .1, "width_m": None, "passability": None}
        decoded = target.decode_experiment(payload, source, model, (768, 324), (2, 2), range(19))
        self.assertTrue(np.array_equal(decoded, [[0, 18], [18, 18]]))
        bad = copy.deepcopy(payload)
        bad["model"]["input_height"] = 512
        with self.assertRaises(ValueError):
            target.decode_experiment(bad, source, model, (768, 324), (2, 2), range(19))
        bad = copy.deepcopy(payload)
        bad["mask"]["runs"][-1][1] = 4
        with self.assertRaises(ValueError):
            target.decode_experiment(bad, source, model, (768, 324), (2, 2), range(19))

    def test_candidate_requires_precision_and_recall_and_all_cases(self):
        base = {"complete": True, "planned_count": 10, "defined_metric_counts": dict.fromkeys(target.METRICS, 10),
                "macro": {"iou": .5, "precision": .7, "recall": .8}}
        better = copy.deepcopy(base)
        better["macro"]["iou"] = .6
        self.assertTrue(target.candidate_gate(base, better)["passes"])
        better["macro"]["recall"] = .79999
        self.assertFalse(target.candidate_gate(base, better)["passes"])
        better["macro"]["recall"] = .8
        better["defined_metric_counts"]["precision"] = 9
        self.assertFalse(target.candidate_gate(base, better)["passes"])

    def test_best_does_not_choose_incomplete_and_breaks_ties_by_pixels(self):
        group = {"complete": True, "planned_count": 10, "defined_metric_counts": {"iou": 10}, "macro": {"iou": .5}}
        incomplete = {**group, "complete": False, "macro": {"iou": 1.0}}
        groups = {"square-512": {"all": group}, "native-512": {"all": group}, "native-1024": {"all": incomplete}}
        self.assertEqual(target.choose_best(groups, 810), "native-512")
        self.assertEqual(target.input_pixels("square-768", 1080), target.input_pixels("native-1024", 1080))

    def test_macro_pooled_and_failure_denominator_are_distinct(self):
        def row(case, truth, labels):
            return {"case_id": case, "status": "EVALUATED", "metrics": {"own": target.metric_counts(labels, truth, REFERENCE)},
                    "inference_seconds": .2, "preprocessing_seconds": .1, "wall_seconds": .4}
        rows = [row("one", np.array([[True]]), np.array([[0]])),
                row("two", np.array([[True, True, True]]), np.array([[0, 1, 1]])),
                {"case_id": "failed", "status": "FAILED", "metrics": {"own": None}}]
        group = target.aggregate(rows, "own", 3, REFERENCE)
        self.assertEqual(group["planned_count"], 3)
        self.assertEqual(group["successful_count"], 2)
        self.assertFalse(group["complete"])
        self.assertAlmostEqual(group["macro"]["iou"], 2 / 3)
        self.assertEqual(group["pooled"]["iou"], .5)
        self.assertEqual(group["timing"]["inference_seconds"]["std"], 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
