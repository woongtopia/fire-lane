"""시연 인계 파일의 정확한 바이트만 인코딩 정규화에서 보호한다."""
from __future__ import annotations

import hashlib
from pathlib import Path, PureWindowsPath

import encoding_check as ec
import pytest

ROOT = Path(__file__).resolve().parents[1]


def run_check(monkeypatch, paths, *, fix=False):
    monkeypatch.setattr(ec, "tracked", lambda: paths)
    monkeypatch.setattr(ec.sys, "argv", ["encoding_check.py", *(["--fix"] if fix else [])])
    return ec.main()


@pytest.mark.parametrize("rel,expected", ec.PRESERVED_BYTES.items())
def test_current_handoff_bytes_match_pins(rel, expected):
    assert hashlib.sha256((ROOT / rel).read_bytes()).hexdigest() == expected


@pytest.mark.parametrize("fix", [False, True])
def test_all_current_handoff_files_pass_without_changes(tmp_path, monkeypatch, fix):
    paths = [Path(rel) for rel in ec.PRESERVED_BYTES]
    before = {p: (ROOT / p).read_bytes() for p in paths}
    monkeypatch.chdir(tmp_path)
    for path, data in before.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    assert run_check(monkeypatch, paths, fix=fix) == 0
    assert {p: p.read_bytes() for p in paths} == before


@pytest.mark.parametrize("rel", ec.PRESERVED_BYTES)
@pytest.mark.parametrize("fix", [False, True])
def test_changed_pinned_file_fails_without_rewriting(tmp_path, monkeypatch, capsys, rel, fix):
    monkeypatch.chdir(tmp_path)
    path = Path(rel)
    path.parent.mkdir(parents=True)
    # 정상 UTF-8/LF 파일이나 BOM/CRLF 파일도 고정 원본과 다르면 실패한다.
    changed = b'changed\n' if not fix else b'\xef\xbb\xbfchanged\r\n'
    path.write_bytes(changed)
    assert run_check(monkeypatch, [path], fix=fix) == 1
    assert path.read_bytes() == changed
    assert "SHA-256 불일치" in capsys.readouterr().out


@pytest.mark.parametrize("fix", [False, True])
@pytest.mark.parametrize("failure", ["missing", "unreadable"])
def test_tracked_pinned_file_read_failures_are_errors(tmp_path, monkeypatch, capsys, fix, failure):
    monkeypatch.chdir(tmp_path)
    path = Path("scene3d/data/building_ledger.csv")
    original_read = Path.read_bytes
    if failure == "unreadable":
        path.parent.mkdir(parents=True)
        path.write_bytes(b'original\r\n')

        def denied(self):
            raise PermissionError("test denial")

        monkeypatch.setattr(Path, "read_bytes", denied)
    assert run_check(monkeypatch, [path], fix=fix) == 1
    assert "읽기 실패" in capsys.readouterr().out
    if failure == "unreadable":
        assert original_read(path) == b'original\r\n'
    else:
        assert not path.exists()


@pytest.mark.parametrize("rel", [
    "scene3d/data/other.csv",
    "scene3d/gis/generated/other.json",
    "other/scene3d/data/building_ledger.csv",
])
def test_unlisted_files_keep_normal_encoding_rules(tmp_path, monkeypatch, rel):
    monkeypatch.chdir(tmp_path)
    path = Path(rel)
    path.parent.mkdir(parents=True)
    original = b'\xef\xbb\xbfexample\r\n'
    path.write_bytes(original)
    assert run_check(monkeypatch, [path]) == 1
    assert path.read_bytes() == original
    assert run_check(monkeypatch, [path], fix=True) == 0
    assert path.read_bytes() == b'example\n'


def test_same_bytes_at_another_path_do_not_get_exception(tmp_path, monkeypatch):
    original = (ROOT / "scene3d/data/building_ledger.csv").read_bytes()
    monkeypatch.chdir(tmp_path)
    other = Path("copy.csv")
    other.write_bytes(original)
    assert run_check(monkeypatch, [other]) == 1
    assert other.read_bytes() == original


def test_windows_tracked_paths_use_posix_exact_match(monkeypatch):
    class WindowsTrackedPath(PureWindowsPath):
        def read_bytes(self):
            return (ROOT / self.as_posix()).read_bytes()

    paths = [WindowsTrackedPath(rel) for rel in ec.PRESERVED_BYTES]
    assert run_check(monkeypatch, paths) == 0


def test_untracked_missing_pinned_files_do_not_block(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    assert run_check(monkeypatch, []) == 0


@pytest.mark.parametrize("fix", [False, True])
def test_preserved_failure_still_fails_with_other_encoding_errors(tmp_path, monkeypatch, fix):
    monkeypatch.chdir(tmp_path)
    preserved = Path("scene3d/gis/generated/site.json")
    preserved.parent.mkdir(parents=True)
    original = b'\xef\xbb\xbfchanged\r\n'
    preserved.write_bytes(original)
    ordinary = Path("ordinary.txt")
    ordinary.write_bytes(b'\xef\xbb\xbfother\r\n')
    assert run_check(monkeypatch, [preserved, ordinary], fix=fix) == 1
    assert preserved.read_bytes() == original
