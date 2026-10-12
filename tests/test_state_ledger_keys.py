#!/usr/bin/env python3
"""
test_state_ledger_keys.py — 반입 상태 대장의 키가 OS 에 따라 갈라지지 않는가.

── 왜 생겼나 ──────────────────────────────────────────────
2026-10-12. Windows 에서 `acquire.py --stage` 를 돌리자 `data/_acquire.json`
에 58개 항목이 **다시** 기록됐다. 기존 키는 `gjcity/gjcity_bin_cloth_…`
(Linux 에서 만든 슬래시)인데 새 키가 `gjcity\gjcity_bin_cloth_…` 로 들어와
같은 파일이 "대장에 없음" 으로 보였다. `prep.py` 도 같은 이유로 norm 16개를
전부 "정규화 예정" 으로 봤다.

원인은 `str(p.relative_to(RAW))` 다. `Path.__str__` 은 OS 구분자를 쓴다.
대장은 커밋돼 기계를 건너다니므로 키는 **POSIX 경로**(`as_posix()`)여야 한다.
sha 로 내용을 대조하는 도구가 키 때문에 같은 파일을 못 알아보면 그 대조는
없는 것과 같다 — 이 검사는 커밋된 상태 파일에서 그 증상을 잡는다.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

import acquire
import pytest

ROOT = Path(__file__).resolve().parents[1]
STATE_FILES = [ROOT / "data" / "_acquire.json", ROOT / "data" / "_prep.json"]


@pytest.mark.parametrize("path", STATE_FILES, ids=lambda p: p.name)
def test_state_ledger_keys_are_posix(path: Path) -> None:
    if not path.exists():
        pytest.skip(f"{path.name} 없음 — 반입을 돌리지 않은 기계")
    files = json.loads(path.read_text(encoding="utf-8")).get("files", {})
    bad = [k for k in files if "\\" in k or "/" not in k]
    assert not bad, (
        f"{path.name} 의 키가 POSIX 경로가 아니다. "
        "`relative_to(RAW).as_posix()` 로 기록해야 Linux 와 Windows 가 "
        f"같은 파일을 같은 키로 본다.\n  " + "\n  ".join(bad[:8])
    )


def test_state_ledger_has_no_duplicate_by_separator() -> None:
    """슬래시 키와 역슬래시 키가 같은 파일을 두 번 가리키지 않는가."""
    for path in STATE_FILES:
        if not path.exists():
            continue
        files = json.loads(path.read_text(encoding="utf-8")).get("files", {})
        norm = {}
        for k in files:
            norm.setdefault(k.replace("\\", "/"), []).append(k)
        dup = {k: v for k, v in norm.items() if len(v) > 1}
        assert not dup, f"{path.name} 에 구분자만 다른 중복 키가 있다: {dup}"


@pytest.fixture
def acquire_case(tmp_path, monkeypatch):
    """실제 자료와 분리한 합성 raw·대장으로 cmd_verify 를 실행한다."""
    raw = tmp_path / "raw"
    source = raw / "provider" / "sample.csv"
    source.parent.mkdir(parents=True)
    source.write_bytes(b"old")
    ledger = tmp_path / "_acquire.json"
    monkeypatch.setattr(acquire, "RAW", raw)
    monkeypatch.setattr(acquire, "QUARANTINE", tmp_path / "quarantine")
    monkeypatch.setattr(acquire, "LEDGER", ledger)
    record = {"sha256": hashlib.sha256(b"old").hexdigest(), "bytes": 3}
    return source, ledger, record


def _write_ledger(path, records):
    path.write_text(json.dumps({"files": records, "at": "previous"}) + "\n",
                    encoding="utf-8", newline="")
    return path.read_bytes()


def test_verify_old_windows_key_detects_same_size_content_change(acquire_case):
    source, ledger, record = acquire_case
    original = _write_ledger(ledger, {r"provider\sample.csv": record})
    source.write_bytes(b"new")

    assert acquire.cmd_verify() == 1
    assert ledger.read_bytes() == original, "손상을 새 SHA 기준으로 저장하면 안 된다"
    assert source.read_bytes() == b"new", "검증은 raw 를 수정하지 않는다"


@pytest.mark.parametrize("keys", [
    [r"provider\sample.csv"],
    [r"provider\sample.csv", "provider/sample.csv"],
    ["provider/sample.csv", r"provider\sample.csv"],
])
def test_verify_normalizes_matching_old_keys_and_identical_duplicates(acquire_case, keys):
    source, ledger, record = acquire_case
    _write_ledger(ledger, dict.fromkeys(keys, record))

    assert acquire.cmd_verify() == 0
    assert json.loads(ledger.read_text(encoding="utf-8"))["files"] == {
        "provider/sample.csv": record}
    normalized = ledger.read_bytes()
    assert acquire.cmd_verify() == 0
    assert ledger.read_bytes() == normalized, "정규화 뒤 재검증은 대장을 다시 쓰지 않는다"
    assert source.read_bytes() == b"old"


@pytest.mark.parametrize("keys", [
    [r"provider\sample.csv", "provider/sample.csv"],
    ["provider/sample.csv", r"provider\sample.csv"],
])
@pytest.mark.parametrize("changed", [
    {"sha256": hashlib.sha256(b"new").hexdigest()},
    {"bytes": 4},
])
def test_verify_conflicting_duplicate_keys_fails_without_losing_evidence(
        acquire_case, capsys, keys, changed):
    source, ledger, record = acquire_case
    original = _write_ledger(ledger, {keys[0]: record, keys[1]: {**record, **changed}})

    assert acquire.cmd_verify() == 1
    assert "sha 대장 키 충돌" in capsys.readouterr().out
    assert ledger.read_bytes() == original, "충돌한 두 기록을 모두 보존해야 한다"
    assert source.read_bytes() == b"old"
