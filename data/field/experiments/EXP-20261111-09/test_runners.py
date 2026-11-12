"""EXP09 runner process-status regression tests; workers are mocked, never inferred."""
import importlib.util
import json
import os
import runpy
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
SOURCE = HERE.parent / "EXP-20261111-08/no-shadows-no-walls/full"
RAW_BASE = Path("C:/Users/aica_/AppData/Local/Temp/firelane-validation-20261111")


class RunnerChecks(unittest.TestCase):
    def test_crop540_accepts_catalog_conditions_without_changing_crop_or_model(self):
        spec = importlib.util.spec_from_file_location("exp09_crop540_test", HERE / "crop540-analyze.py")
        runner = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(runner)
        catalog = json.loads((HERE / "conditions.json").read_text(encoding="utf-8"))
        self.assertEqual(len(catalog), 8)
        for condition in catalog:
            args = runner.parser().parse_args(["--captures-root", "unused-input", "--output", "unused-output",
                                              "--condition", condition["id"], "--prepare-only"])
            self.assertEqual(args.experiment_id, "EXP-20261111-09")
            self.assertEqual(args.condition, condition["id"])
        self.assertEqual(runner.lower_half_box(1920, 1080), (0, 540, 1920, 1080))
        _, segment = runner.load_tools(HERE.parents[3])
        self.assertEqual(segment.mask_size(1920, 540), (1024, 288))
        self.assertEqual(segment.INPUT_SIZE, 512)

    def run_full_fixture(self, worker_mode):
        # Preserved real source references; only this temporary manifest's experiment label changes.
        manifest = json.loads((SOURCE / "input-validation.json").read_text(encoding="utf-8"))
        manifest["experiment_id"] = "EXP-20261111-09"
        if worker_mode == "stale-source":
            for capture in manifest["captures"]:
                capture["source"]["sha256"] = "0" * 64
        with tempfile.TemporaryDirectory(prefix="exp09-runner-fixture-", dir=os.environ["FIRELANE_TEST_TEMP_ROOT"]) as folder:
            root = Path(folder) / "full"
            root.mkdir()
            (root / "input-validation.json").write_text(json.dumps(manifest), encoding="utf-8")
            attempt = "test-" + worker_mode
            raw = RAW_BASE / (root.parent.parent.name + "-" + root.parent.name + "-" + root.name + "-" + attempt)
            created_predictions = []

            def worker(command, **kwargs):
                if worker_mode == "failed":
                    return subprocess.CompletedProcess(command, 7, b"", b"intentional mocked CLI failure\n")
                if worker_mode == "timeout":
                    raise subprocess.TimeoutExpired(command, 180, output=b"mocked partial output\n", stderr=b"mocked timeout\n")
                self.assertEqual(worker_mode, "success")
                output = Path(command[command.index("--output") + 1])
                photo = Path(command[command.index("--photo") + 1])
                payload = (SOURCE / "attempt-01" / (photo.stem + "-segmentation.json")).read_bytes()
                output.write_bytes(payload)
                created_predictions.append(output)
                return subprocess.CompletedProcess(command, 0, b"mocked replay of existing prediction; no inference\n", b"")

            try:
                with patch.object(sys, "argv", [str(HERE / "analyze-full.py"), str(root), attempt]), \
                        patch("subprocess.run", side_effect=worker) as mocked:
                    with self.assertRaises(SystemExit) as raised:
                        runpy.run_path(str(HERE / "analyze-full.py"), run_name="__main__")
                successful = worker_mode == "success"
                self.assertEqual(raised.exception.code, 0 if successful else 1)
                self.assertEqual(mocked.call_count, 0 if worker_mode == "stale-source" else 5)
                result = json.loads((root / "results.json").read_text(encoding="utf-8"))
                self.assertEqual(result["status"], "EVALUATED" if successful else "FAILED")
                self.assertEqual(len(result["results"]), 5)
                self.assertTrue(all(r["status"] == result["status"] for r in result["results"]))
                self.assertEqual(result, json.loads((root / attempt / "results.json").read_text(encoding="utf-8")))
                events = (root / attempt / "events.log").read_text(encoding="utf-8").splitlines()
                self.assertEqual(len(events), 5)
                self.assertTrue(all(line.startswith("event=full_analysis_finished ") for line in events))
                if not successful:
                    self.assertEqual(len(list((root / attempt).glob("*-failure.log"))), 5)
                if worker_mode == "timeout":
                    logs = list((root / attempt).glob("*-cli.log"))
                    self.assertEqual(len(logs), 5)
                    self.assertTrue(all("mocked partial output" in p.read_text(encoding="utf-8")
                                        and "CLI TIMEOUT" in p.read_text(encoding="utf-8") for p in logs))
            finally:
                # Only explicit output files created by this worker and its empty raw directory.
                self.assertEqual(raw.resolve().parent, RAW_BASE.resolve())
                self.assertIn(root.parent.name, raw.name)
                for prediction in created_predictions:
                    self.assertEqual(prediction.parent.resolve(), raw.resolve())
                    prediction.unlink()
                if raw.exists():
                    raw.rmdir()

    def test_full_cli_failure_returns_one_and_preserves_failure_and_event_logs(self):
        self.run_full_fixture("failed")

    def test_full_timeout_returns_one_and_preserves_partial_worker_output(self):
        self.run_full_fixture("timeout")

    def test_full_stale_input_returns_one_without_launching_worker(self):
        self.run_full_fixture("stale-source")

    def test_full_success_returns_zero_using_recorded_prediction_replay(self):
        self.run_full_fixture("success")


if __name__ == "__main__":
    unittest.main()
