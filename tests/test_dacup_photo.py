"""DaCUP subprocess configuration and failure handling without model weights."""
import json
import os

import dacup_photo
import pytest
from serve import run_worker


def test_dacup_worker_uses_scoped_external_runtime(monkeypatch, tmp_path):
    monkeypatch.setenv("FIRE_LANE_DACUP_RUNTIME", str(tmp_path))
    monkeypatch.setenv("PYTHONPATH", "parent-unchanged")
    preview = {"source": {"sha256": "test"}, "mask": {"width": 2, "height": 1}}
    result = {"schema": "firelane.obstacle-mask.v1", "source": preview["source"],
              "model": "DaCUP-woinpaint", "threshold": dacup_photo.THRESHOLD,
              "weights": dacup_photo.HASHES, "mask": {"width": 2, "height": 1, "runs": [2]}}

    def worker(command, data, **kwargs):
        assert data == b"photo"
        assert command[-1].endswith("dacup_photo.py")
        assert kwargs["env"] == {"PYTHONPATH": str(tmp_path / "DaCUP/code")}
        return 0, json.dumps(result).encode()

    assert dacup_photo.analyze(b"photo", preview, worker) == result
    assert os.environ["PYTHONPATH"] == "parent-unchanged"
    with pytest.raises(ValueError, match="inference failed"):
        dacup_photo.analyze(b"photo", preview, lambda *a, **kw: (2, b""))
    with pytest.raises(OSError, match="missing a package"):
        dacup_photo.analyze(b"photo", preview, lambda *a, **kw: (dacup_photo.EXIT_MISSING_PACKAGE, b""))


def test_worker_reports_a_missing_package_with_its_own_exit_code(monkeypatch, tmp_path):
    """The real worker process with torch blocked: a setup problem, not an inference failure."""
    import sys
    (tmp_path / "torch.py").write_text('raise ImportError("synthetic: torch is not installed")\n',
                                       encoding="utf-8", newline="\n")
    monkeypatch.setenv("FIRE_LANE_DACUP_RUNTIME", str(tmp_path))
    code, output = run_worker([sys.executable, "-B", str(dacup_photo.__file__)], b"photo", timeout=60,
                              env={"PYTHONPATH": str(tmp_path)})
    assert (code, output) == (dacup_photo.EXIT_MISSING_PACKAGE, b"")


def test_worker_environment_is_local_and_offline(monkeypatch, tmp_path):
    import sys
    monkeypatch.setenv("PYTHONPATH", "parent-unchanged")
    (tmp_path / "external_probe.py").write_text("VALUE = 42\n", encoding="utf-8", newline="\n")
    command = [sys.executable, "-c",
               "import external_probe,os; print(external_probe.VALUE,os.environ['HF_HUB_OFFLINE'])"]
    code, output = run_worker(command, env={"PYTHONPATH": str(tmp_path), "HF_HUB_OFFLINE": "0"})
    assert code == 0 and output.strip() == b"42 1"
    assert os.environ["PYTHONPATH"] == "parent-unchanged"
