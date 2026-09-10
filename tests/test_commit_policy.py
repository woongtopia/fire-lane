#!/usr/bin/env python3
"""
tests/test_commit_policy.py — 커밋 정책이 실제로 작동하는가.

규칙을 만들어놓고 아무도 안 돌리면 장식이다. 여기서 강제한다.
"""
from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]

import commit_policy as cp  # tools/ — pyproject 의 pytest pythonpath 로 잡힌다


@pytest.mark.parametrize("path,rule", [
    ("data/processed/ngii_road_5186.gpkg.stale_20260821", cp.r_stale),
    ("data/processed/building.geojson", cp.r_processed),
    ("data/processed/enforcement.csv", cp.r_processed),
    ("apply.sh", cp.r_root_script),
    ("fix-lineage.sh", cp.r_root_script),
    (".env", cp.r_env),
    (".work/12210/TL_SPRD_RW.shp", cp.r_work),
    ("_backup_20260812/data/raw/x", cp.r_work),
    ("data/processed/_lineage.json", cp.r_lineage),
])
def test_금지_대상을_잡는다(path, rule):
    assert rule(path), f"{path} 를 못 잡는다"


@pytest.mark.parametrize("path", [
    "data/processed/segments.geojson",
    "data/processed/segments.schema.json",
    "data/processed/_manifest.json",
    "data/processed/seg_uid_map.csv",
    "src/firelane/segments.py",
    "tools/commit_policy.py",
    "web/data/segments.geojson",
    ".env.example",
    ".githooks/pre-commit",
])
def test_정상_파일은_통과한다(path):
    hit = [name for name, fn, _ in cp.RULES if fn(path)]
    assert not hit, f"{path} 가 {hit} 에 잘못 걸린다"


def test_훅이_저장소에_있다():
    """`.git/hooks` 는 클론에 안 따라온다. `.githooks/` 여야 한다."""
    h = ROOT / ".githooks" / "pre-commit"
    assert h.exists(), ".githooks/pre-commit 이 없다"
    # Windows stat은 Git 실행 비트를 표현하지 못한다. 저장소의 실제 모드를 본다.
    mode = cp.sh("git", "ls-files", "--stage", "--", ".githooks/pre-commit")
    assert mode and mode[0].split()[0] == "100755", "Git에 훅 실행 권한이 없다"


def test_CI_가_정책을_돌린다():
    """훅은 로컬 설정이라 다른 기계에는 적용되지 않는다. CI 가 받쳐야 한다."""
    ci = (ROOT / ".github/workflows/contract.yml").read_text(encoding="utf-8")
    assert "commit_policy" in ci, "contract.yml 이 커밋 정책을 안 돌린다"


def test_추적_중인_파일이_정책을_지킨다():
    # ★ 2026-08-23. 종전에는 저장소가 아닌 곳(배포 zip · 임시 체크아웃)에서도
    #   이 테스트가 **통과**했다. commit_policy 가 git 실패를 빈 목록으로 읽고
    #   0 을 반환했기 때문이다 — 테스트도 같이 조용히 통과한 것이다.
    #   정책은 이제 1 을 반환한다. 테스트는 못 보는 상황을 통과로 위장하지
    #   않고 명시적으로 건너뛴다.
    if not (ROOT / ".git").exists():
        pytest.skip("git 저장소가 아니다 — 추적 목록을 볼 수 없다")
    env = {**os.environ, "PYTHONIOENCODING": "utf-8"}
    r = subprocess.run([sys.executable, str(ROOT / "tools" / "commit_policy.py"),
                        "--tracked"], capture_output=True, text=True, encoding="utf-8",
                       env=env, cwd=ROOT)
    assert r.returncode == 0, f"추적 파일이 정책을 위반한다\n{r.stdout}\n{r.stderr}"


def test_git_utf8_경로와_줄바꿈을_보존한다(monkeypatch):
    def run(*args, **kwargs):
        assert kwargs["encoding"] == "utf-8"
        return subprocess.CompletedProcess(args, 0, "문서/결과.md\0줄\n바꿈.txt\0", "")

    monkeypatch.setattr(cp.subprocess, "run", run)
    assert cp.tracked() == ["문서/결과.md", "줄\n바꿈.txt"]


@pytest.mark.parametrize("error", [
    FileNotFoundError("git"),
    UnicodeDecodeError("utf-8", b"\xff", 0, 1, "invalid byte"),
])
def test_git_실행과_디코딩_실패는_통과하지_않는다(monkeypatch, error):
    def fail(*args, **kwargs):
        raise error

    monkeypatch.setattr(cp.subprocess, "run", fail)
    assert cp.main() == 1


def test_git_비정상_종료는_빈_목록이_아니다(monkeypatch):
    monkeypatch.setattr(cp.subprocess, "run", lambda *args, **kwargs:
                        subprocess.CompletedProcess(args, 128, "", "not a repository"))
    assert cp.tracked() is None


def test_windows_파이프_리더_실패도_통과하지_않는다(monkeypatch):
    monkeypatch.setattr(cp.subprocess, "run", lambda *args, **kwargs:
                        subprocess.CompletedProcess(args, 0, None, ""))
    assert cp.main() == 1
