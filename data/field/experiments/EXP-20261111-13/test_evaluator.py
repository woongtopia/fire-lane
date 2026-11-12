"""Synthetic evaluator regressions only; no model calls or real-scene claims."""
import unittest
from pathlib import Path

import evaluator as target

REFERENCE = target.load(Path(__file__).resolve().parents[1] / "EXP-20261111-07/evaluate.py", "reference_test")


def synthetic_matrix():
    cases = [{"id": f"toy-{idx}", "camera": f"toy-camera-{idx % 5}", "condition": "shadow-on" if idx < 5 else "shadow-off"}
             for idx in range(10)]
    rows = []
    for round_index in (1, 2, 3):
        for case in cases:
            for vid in target.VARIANTS:
                elapsed = [1.0, 100.0, 3.0][round_index - 1] if vid == "square-512" else [2.0, 2.0, 200.0][round_index - 1]
                score = [0.2, 0.4, 0.6][round_index - 1] if case["id"] == "toy-0" else 0.8
                rows.append({"run_index": len(rows) + 1, "round_index": round_index, "case_id": case["id"],
                             "camera": case["camera"], "condition": case["condition"], "variant_id": vid,
                             "status": "EVALUATED", "metrics": {"iou": score, "precision": .9, "recall": .9,
                                 "true_positive": 9, "false_positive": 1, "false_negative": 1, "true_negative": 9},
                             "hashes": {"labels_sha256": f"toy-label-{round_index}", "road_sha256": f"toy-road-{round_index}"},
                             "processor_call_seconds": .01, "inference_seconds": elapsed - .01,
                             "measured_total_seconds": elapsed, "wall_seconds": elapsed + 1})
    return cases, rows


class EvaluatorTests(unittest.TestCase):
    def test_linear_percentiles_and_iqr(self):
        observed = target.stats([1, 2, 3, 4])
        self.assertEqual(observed["median"], 2.5)
        self.assertAlmostEqual(observed["p95"], 3.85)
        self.assertEqual(observed["q25"], 1.75)
        self.assertEqual(observed["q75"], 3.25)
        self.assertEqual(observed["iqr"], 1.5)
        self.assertEqual(observed["percentile_method"], "linear")
        self.assertEqual(target.stats([3, 3, 3])["std"], 0)

    def test_pareto_does_not_filter_precision_or_recall_tradeoff(self):
        points = [{"variant_id": "base", "median_seconds": 1, "iou": .6, "precision": .9, "recall": .9},
                  {"variant_id": "tradeoff", "median_seconds": 2, "iou": .8, "precision": .7, "recall": .7},
                  {"variant_id": "dominated", "median_seconds": 3, "iou": .7, "precision": 1, "recall": 1}]
        result = {row["variant_id"]: row for row in target.pareto_members(points)}
        self.assertTrue(result["base"]["on_frontier"])
        self.assertTrue(result["tradeoff"]["on_frontier"])
        self.assertEqual(result["dominated"]["dominated_by"], ["tradeoff"])

    def test_identical_points_do_not_strictly_dominate(self):
        result = target.pareto_members([{"variant_id": vid, "median_seconds": 1, "iou": .5} for vid in ("a", "b")])
        self.assertTrue(all(row["on_frontier"] for row in result))

    def test_quality_photo_count_timing_repeats_and_range_are_distinct(self):
        cases, rows = synthetic_matrix()
        summary = target.summarize(rows, cases, REFERENCE)
        group = summary["quality"]["square-512"]["all"]
        self.assertEqual(group["planned_photos"], 10)
        self.assertEqual(group["complete_photos"], 10)
        self.assertAlmostEqual(group["macro"]["iou"], .76)
        self.assertEqual(summary["timing"]["square-512"]["all"]["measured_total_seconds"]["n"], 30)
        first = summary["quality_cells"][0]
        self.assertAlmostEqual(first["metrics_mean"]["iou"], .4)
        self.assertEqual(first["metrics_range"]["iou"], {"min": .2, "max": .6})
        self.assertFalse(first["repeat_labels_identical"])

    def test_photo_median_pair_is_not_median_of_per_round_ratios(self):
        cases, rows = synthetic_matrix()
        summary = target.summarize(rows, cases, REFERENCE)
        photo_pairs = summary["paired_photo_medians"]["native-896"]
        self.assertEqual(photo_pairs["complete_pairs"], 10)
        self.assertAlmostEqual(photo_pairs["ratio"]["median"], 2 / 3)
        self.assertEqual(summary["paired_timing"]["native-896"]["all"]["valid_pairs"], 30)
        self.assertEqual(summary["paired_timing"]["native-896"]["all"]["ratio"]["median"], 2)

    def test_failed_repeat_keeps_planned_denominators(self):
        cases, rows = synthetic_matrix()
        rows[0]["status"] = "FAILED"
        rows[0]["metrics"] = None
        summary = target.summarize(rows, cases, REFERENCE)
        group = summary["quality"]["square-512"]["all"]
        self.assertEqual(group["planned_photos"], 10)
        self.assertEqual(group["complete_photos"], 9)
        self.assertFalse(group["complete"])
        self.assertEqual(summary["timing"]["square-512"]["all"]["planned_runs"], 30)
        self.assertEqual(summary["timing"]["square-512"]["all"]["successful_runs"], 29)
        self.assertEqual(summary["paired_photo_medians"]["native-896"]["complete_pairs"], 9)
        self.assertNotIn("square-512", [point["variant_id"] for point in summary["pareto"]["points"]])
        self.assertTrue(all(not gate["checks"]["passes"] for gate in summary["quality_protection"]))


if __name__ == "__main__":
    unittest.main(verbosity=2)
