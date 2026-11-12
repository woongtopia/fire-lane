"""Saved-fixture rejection checks; never load a model or modify capture evidence."""
import unittest
from copy import deepcopy

import runner


class CaptureBindingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.config = runner.read(runner.HERE / "config.json")
        cls.report = runner.read(runner.HERE / "facade/browser-results.json")

    def reject(self, mutate, message):
        report = deepcopy(self.report)
        mutate(report)
        with self.assertRaisesRegex(ValueError, message):
            runner.validate_capture_report(runner.HERE, "facade", report, self.config)

    def test_actual_frozen_capture_passes(self):
        runner.validate_capture_report(runner.HERE, "facade", self.report, self.config)

    def test_camera_filename_cannot_hide_wrong_direction(self):
        plan = self.config["cases"][0]
        doc = runner.read(self.report["cases"][0]["local_sidecar"])
        runner.validate_camera_identity(doc, plan["camera"], plan)
        doc["metadata"]["camera"]["direction_number"] += 1
        with self.assertRaisesRegex(ValueError, "CAPTURE_CAMERA_IDENTITY_MISMATCH"):
            runner.validate_camera_identity(doc, plan["camera"], plan)

    def test_wrong_phase_rejected(self):
        self.reject(lambda r: r.update(phase="brick"), "BROWSER_PHASE_MISMATCH")

    def test_wrong_commit_rejected(self):
        self.reject(lambda r: r.update(base_commit="0" * 40), "BROWSER_COMMIT_MISMATCH")

    def test_stale_configuration_rejected(self):
        self.reject(lambda r: r.update(config_sha256="0" * 64), "BROWSER_CONFIG_HASH_MISMATCH")

    def test_served_override_hash_tampering_rejected(self):
        def mutate(r):
            next(s for s in r["served_sources"] if s["override"])["sha256"] = "0" * 64
        self.reject(mutate, "SERVED_SOURCE_HASH_MISMATCH")

    def test_missing_served_source_rejected(self):
        self.reject(lambda r: r["served_sources"].pop(), "SERVED_SOURCE_SET_MISMATCH")


if __name__ == "__main__":
    unittest.main(verbosity=2)
