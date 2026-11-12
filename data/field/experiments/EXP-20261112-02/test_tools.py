"""Synthetic boundary/condition regressions only; no model forward."""
import copy
import unittest

from evaluator import criteria
from runner import condition_pair, stable_metadata


class ExperimentGuards(unittest.TestCase):
    def test_wall_factor_only_and_raw_metadata(self):
        before = {"conditions": {"camera": {"heading": 2}, "weather": {"mode": "clear"}, "roadside_walls": {"revision": "v4"}},
                  "appearance_revision": "fixed", "road_mask": {"sha256": "a"}}
        after = copy.deepcopy(before)
        after["conditions"]["roadside_walls"] = None
        after["road_mask"]["sha256"] = "b"
        self.assertFalse(condition_pair(before, after)["ground_truth_same_sha256"])
        after["conditions"]["camera"]["heading"] = 3
        with self.assertRaisesRegex(ValueError, "UNEXPECTED_PAIR"):
            condition_pair(before, after)
        a = {"metadata": {"captured_at": "a", "scene": {"roadside_walls": {"revision": "v4"}}, "weather": {"seed": 1}}}
        b = copy.deepcopy(a)
        b["metadata"]["captured_at"] = "b"
        b["metadata"]["scene"]["roadside_walls"] = None
        self.assertEqual(stable_metadata(a), stable_metadata(b))
        b["metadata"]["weather"]["seed"] = 2
        self.assertNotEqual(stable_metadata(a), stable_metadata(b))

    def test_issue_boundaries_and_undefined_control_tolerance(self):
        expected = {"precision_min": .45, "unadjusted_width_min_m": 4.5}
        self.assertEqual(criteria("GCTV3-1", {"precision": .45}, {"status": "estimated", "width_m": 4.5}, expected)["status"], "PASS")
        self.assertEqual(criteria("GCTV3-1", {"precision": .44999}, {"status": "estimated", "width_m": 4.5}, expected)["status"], "FAIL")
        self.assertEqual(criteria("GCTV3-1", {"precision": .45}, {"status": "estimated", "width_m": 4.49999}, expected)["status"], "FAIL")
        self.assertEqual(criteria("GCTV3-1", {"precision": .8}, {"status": "unavailable", "width_m": None}, expected)["status"], "NOT_EVALUATED")
        control = {"historical_precision": .759, "historical_width_m": 11.53, "numeric_tolerance": None}
        for precision, width in ((0, 0), (.9, 13)):
            result = criteria("GCTV4-4", {"precision": precision}, {"status": "estimated", "width_m": width}, control)
            self.assertEqual(result["status"], "NOT_DECIDED")
            self.assertIsNone(result["passes"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
