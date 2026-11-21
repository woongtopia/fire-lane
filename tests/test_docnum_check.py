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


def test_short_readme_uses_master_numbers_and_still_rejects_stale_master(tmp_path, monkeypatch, capsys):
    """소개에 수치를 복제하지 않아도 정본 수치의 누락·오류 검사는 유지한다."""
    path = Path(__file__).resolve().parents[1] / "tools" / "docnum_check.py"
    spec = importlib.util.spec_from_file_location("docnum_check_runbook_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    counts = {
        "n": 1301, "clear": 501, "needs_cv": 201, "blocked": 101,
        "unknown": 498, "in_emd": 421, "cctv_in": 800, "nfa": 158,
        "cov_thin": 4, "hyd_up": 418, "hyd_dn": 171, "hyd_sum": 589,
        "water": 600, "ds": 54, "retired": 10, "migrated": 14,
    }
    master = "\n".join(str(value) for value in counts.values())
    master += "\n`datasets` 54종 · `retired` 10종\n"
    docs = {
        "README.md": "# FireLane\n[현재 수치](docs/MASTER.md)\n",
        "docs/MASTER.md": master, "docs/PLAN.md": "1301 498\n",
        "sources.yaml": "418 171 589\n", "infra/api/README.md": "# API\n",
        "scene3d/README.md": "# 3D\n", "src/firelane/README.md": "# 파이프라인\n",
    }
    for rel, text in docs.items():
        target = tmp_path / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", tmp_path)
    monkeypatch.setattr(module, "SEG", tmp_path / "sources.yaml")
    monkeypatch.setattr(module, "WEB", tmp_path / "not-generated.geojson")
    monkeypatch.setattr(module, "NFA", tmp_path / "not-generated.json")
    monkeypatch.setattr(module, "counts", lambda: counts)
    assert module.main() == 0
    capsys.readouterr()
    (tmp_path / "docs/MASTER.md").write_text(master.replace("1301", "1302"), encoding="utf-8")
    assert module.main() == 1
    output = capsys.readouterr().out
    assert "docs/MASTER.md" in output and "1301 없음" in output


def test_section_references_do_not_hide_stale_counts_on_the_same_line(tmp_path, monkeypatch, capsys):
    """절 참조만 제외하며 그 줄에 잘못 적힌 실제 판정 건수는 계속 거부한다."""
    path = Path(__file__).resolve().parents[1] / "tools" / "docnum_check.py"
    spec = importlib.util.spec_from_file_location("docnum_section_ref_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    counts = {
        "n": 1301, "clear": 501, "needs_cv": 201, "blocked": 101,
        "unknown": 498, "in_emd": 421, "cctv_in": 800, "nfa": 158,
        "cov_thin": 4, "hyd_up": 418, "hyd_dn": 171, "hyd_sum": 589,
        "water": 600, "ds": 54, "retired": 10, "migrated": 14,
    }
    master = "\n".join(str(value) for value in counts.values())
    master += "\n`datasets` 54종 · `retired` 10종\n"
    docs = {
        "README.md": "# FireLane\n", "docs/MASTER.md": master,
        "sources.yaml": "418 171 589\n", "infra/api/README.md": "# API\n",
        "scene3d/README.md": "# 3D\n", "src/firelane/README.md": "# 파이프라인\n",
    }
    for rel, text in docs.items():
        target = tmp_path / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", tmp_path)
    monkeypatch.setattr(module, "SEG", tmp_path / "sources.yaml")
    monkeypatch.setattr(module, "WEB", tmp_path / "not-generated.geojson")
    monkeypatch.setattr(module, "NFA", tmp_path / "not-generated.json")
    monkeypatch.setattr(module, "counts", lambda: counts)
    plan = tmp_path / "docs/PLAN.md"
    for reference in ("§443", "§443-1", "§443·§443-1", "§443·444"):
        plan.write_text(f"1301 498\nclear 501 (DECISIONS {reference})\n", encoding="utf-8")
        assert module.main() == 0, reference
        capsys.readouterr()
        plan.write_text(f"1301 498\nclear 443 · 400건 (DECISIONS {reference})\n", encoding="utf-8")
        assert module.main() == 1, reference
        output = capsys.readouterr().out
        assert output.count("폐기값 443 (clear)") == 1
        assert output.count("폐기값 400 (clear)") == 1
