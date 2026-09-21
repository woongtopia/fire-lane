"""문서 집계에서 거리 0과 결측을 혼동하지 않게 한다."""
import importlib.util
import json
from pathlib import Path
from unittest.mock import Mock


def test_cctv_zero_distance_is_in_range(monkeypatch):
    path = Path(__file__).resolve().parents[1] / "tools" / "docnum_check.py"
    spec = importlib.util.spec_from_file_location("docnum_check_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    features = [{"properties": {"verdict": "unknown", "in_emd": True,
                                "cctv_dist_m": distance}}
                for distance in [0.0, 25.0, 25.01, None]]
    source = Mock()
    source.read_text.return_value = json.dumps({"features": features})
    monkeypatch.setattr(module, "SEG", source)
    monkeypatch.setattr(module, "ledger_counts", lambda: {})
    assert module.counts()["cctv_in"] == 2
