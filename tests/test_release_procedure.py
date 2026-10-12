#!/usr/bin/env python3
"""
test_release_procedure.py — 릴리즈 절차가 룰셋과 어긋나지 않는가.

── 왜 생겼나 ───────────────────────────────────────────────────
2026-09-02. `MASTER §12-8b` 3·4단계가 `git push origin dev` ·
`git push origin part/*` 였다. 세 룰셋 전부 `pull_request` 필수인데(§12-1)
`bypass_actors` 가 살아 있어 통과했다. **09-03 회수 후에는 막힌다.**
규약은 있고 강제자가 없었다(§17). DECISIONS §90.

2026-10-11. 파트는 담당자 직접 push를 허용한다(DECISIONS §264).
현재 PR 필수 대상인 main·dev의 직접 push만 금지한다.

IN    docs/MASTER.md §12-8b
OUT   없음 (검사)
PARAM 없음
"""
from __future__ import annotations

import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
# ★ 실행 줄만 본다. 산문에서 그 명령을 인용하는 것은 위반이 아니다 —
#   금지 사유를 적으려면 금지된 명령을 적어야 한다.
BAD = re.compile(r"^git push origin (?:main|dev)(?:\s|[;&]|$)")


def _s12_8b() -> str:
    t = (ROOT / "docs/MASTER.md").read_text(encoding="utf-8").splitlines()
    s = next(i for i, l in enumerate(t) if l.startswith("### 12-8b."))
    e = next(i for i in range(s + 1, len(t)) if t[i].startswith("### 12-8c."))
    return "\n".join(t[s:e])


def test_release_steps_are_not_direct_pushes():
    """PR 필수인 main·dev에 직푸시하는 절차를 적지 않는다."""
    bad = [l for l in _s12_8b().splitlines() if BAD.search(l.strip())]
    assert not bad, (
        "MASTER §12-8b 가 main·dev 직푸시를 적는다 — PR 필수다(§12-1).\n"
        + "\n".join(f"  {l.strip()}" for l in bad)
        + "\n  main·dev는 PR과 필수 검사를 거친다. 파트는 담당자가 직접 push한다.")


@pytest.mark.parametrize("command,blocked", [
    ("git push origin main", True),
    ("git push origin dev", True),
    ("git push origin dev --follow-tags", True),
    ("git push origin main&& git status", True),
    ("git push origin dev; git status", True),
    ("git push origin part/nav", False),
    ("git push origin part/roi", False),
    ("git push origin part/3d", False),
    ("git push origin part/infra", False),
    ("git push origin main-preview", False),
    ("git push origin dev-preview", False),
    ("git push origin v1.0", False),
])
def test_release_push_targets_follow_current_policy(command, blocked):
    """파트·태그 push를 허용하면서 main·dev의 직접 push 금지는 유지한다."""
    assert bool(BAD.search(command)) is blocked


def test_release_step1_waits_for_merge():
    """1단계 머지 완료를 확인한 뒤 태그를 붙인다."""
    s = _s12_8b()
    assert "머지 완료를 확인한 뒤" in s, (
        "MASTER §12-8b 에 '1단계 머지를 기다린다' 가 없다.\n"
        "  스크립트로 연달아 치면 v0.3 자리에 태그가 붙는다(DECISIONS §90).")
