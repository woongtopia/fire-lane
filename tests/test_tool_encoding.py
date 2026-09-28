"""검사 도구의 표시 인코딩과 Git·JSON 데이터 보존 회귀.

원천 자료나 실제 저장소를 바꾸지 않는다. 파일·검사 결과·Git 저장소는
모두 임시 폴더의 합성 시험 자료이며 tidy의 삭제·원격 조회는 실행하지 않는다.
"""
from __future__ import annotations

import io
import json
import shutil
import subprocess
import sys

import console_output
import docx_check
import pytest
import refcheck
import scan_data
import tidy
import treecheck

from firelane import paths

ENCODINGS = ("cp949", "utf-8")
UNICODE_TEXT = "한글 café — 😀"


def _run_main(monkeypatch, main, args, encoding):
    """실제 TextIOWrapper로 출력하되 원래 pytest 출력은 복원한다."""
    with io.BytesIO() as buffer, io.TextIOWrapper(buffer, encoding=encoding, newline="") as stream:
        with monkeypatch.context() as patch:
            patch.setattr(sys, "stdout", stream)
            patch.setattr(sys, "argv", ["synthetic-tool", *args])
            status = main()
            stream.flush()
            raw = buffer.getvalue()
            assert stream.encoding == encoding
    return status, raw.decode(encoding), raw


def _shown(text, encoding):
    return text.encode(encoding, errors="backslashreplace").decode(encoding)


@pytest.mark.parametrize("encoding", ENCODINGS)
def test_safe_stdout_preserves_supported_text_and_only_escapes_display(monkeypatch, encoding):
    def main():
        console_output.safe_stdout()
        print(UNICODE_TEXT)
        return 0

    status, output, _ = _run_main(monkeypatch, main, [], encoding)
    assert status == 0
    assert output == _shown(UNICODE_TEXT, encoding) + "\n"


def test_safe_stdout_accepts_stream_without_reconfigure(monkeypatch):
    monkeypatch.setattr(sys, "stdout", io.StringIO())
    console_output.safe_stdout()
    print(UNICODE_TEXT)
    assert sys.stdout.getvalue() == UNICODE_TEXT + "\n"


@pytest.mark.parametrize("error", [ValueError, OSError])
def test_safe_stdout_accepts_stream_that_cannot_be_reconfigured(monkeypatch, error):
    class FixedStream(io.StringIO):
        def reconfigure(self, **kwargs):
            raise error("synthetic fixed stream")

    monkeypatch.setattr(sys, "stdout", FixedStream())
    console_output.safe_stdout()
    print(UNICODE_TEXT)
    assert sys.stdout.getvalue() == UNICODE_TEXT + "\n"


@pytest.mark.parametrize("encoding", ENCODINGS)
@pytest.mark.parametrize("missing", [False, True])
def test_scan_data_reports_synthetic_files_and_missing_root(monkeypatch, tmp_path, encoding, missing):
    root = tmp_path / "시험😀"
    sample = root / "raw" / "its" / "자료😀.csv"
    if not missing:
        sample.parent.mkdir(parents=True)
        sample.write_bytes(b"synthetic input\n")
    monkeypatch.setattr(scan_data, "load_ledger", lambda: {})
    monkeypatch.setattr(paths, "DATA", None)

    status, output, _ = _run_main(monkeypatch, scan_data.main, ["--root", str(root)], encoding)
    assert status == int(missing)
    assert _shown(str(root), encoding) in output
    if missing:
        assert "경로 없음" in output
    else:
        assert "7. 선언 밖 형제" in output
        assert _shown(sample.name, encoding) in output
        assert sample.read_bytes() == b"synthetic input\n"


@pytest.mark.parametrize("encoding", ENCODINGS)
@pytest.mark.parametrize("case", ["ok", "bad", "missing"])
@pytest.mark.parametrize("as_json", [False, True])
def test_docx_check_output_and_json_status(monkeypatch, tmp_path, encoding, case, as_json):
    docs = tmp_path / "docs"
    docs.mkdir()
    if case != "missing":
        (docs / "합성.docx").touch()
    monkeypatch.setattr(docx_check, "ROOT", tmp_path)
    monkeypatch.setattr(docx_check, "audit", lambda path: [UNICODE_TEXT] if case == "bad" else [])
    monkeypatch.setattr(docx_check, "_canon", lambda: {"구간 수": 1})

    status, output, raw = _run_main(
        monkeypatch, docx_check.main, ["--json"] if as_json else [], encoding)
    assert status == int(case == "bad")
    if as_json:
        assert json.loads(raw)["stale"] == int(case == "bad")
    elif case == "bad":
        assert _shown(UNICODE_TEXT, encoding) in output
    elif case == "ok":
        assert "기획서 OK" in output
    else:
        assert "docx 가 없다" in output


@pytest.mark.parametrize("encoding", ENCODINGS)
@pytest.mark.parametrize("bad", [False, True])
@pytest.mark.parametrize("as_json", [False, True])
def test_treecheck_reports_findings_without_corrupting_json(monkeypatch, encoding, bad, as_json):
    finding = treecheck.F("T1", treecheck.BAD, UNICODE_TEXT, "합성 검사 결과")
    monkeypatch.setattr(treecheck, "check_repo", lambda: [finding] if bad else [])
    monkeypatch.setattr(treecheck, "walk", lambda path: ([], []))
    monkeypatch.setattr(treecheck, "ledger_files", lambda: [])
    monkeypatch.setattr(treecheck.LD, "load", lambda: {"datasets": {}})
    monkeypatch.setattr(treecheck, "snapshot", lambda: "synthetic-snapshot")
    args = ["--repo", *(["--json"] if as_json else [])]

    status, output, raw = _run_main(monkeypatch, treecheck.main, args, encoding)
    assert status == int(bad)
    if as_json:
        result = json.loads(raw)
        assert result["findings"] == ([finding.d()] if bad else [])
        assert result["snapshot"] == "synthetic-snapshot"
    elif bad:
        assert _shown(UNICODE_TEXT, encoding) in output
    else:
        assert "결함 없음" in output


@pytest.mark.parametrize("encoding", ENCODINGS)
@pytest.mark.parametrize("bad", [False, True])
def test_refcheck_reports_success_and_failure(monkeypatch, encoding, bad):
    monkeypatch.setattr(refcheck, "check", lambda: [(refcheck.FAIL, "합성", UNICODE_TEXT)] if bad else [])
    status, output, _ = _run_main(monkeypatch, refcheck.main, [], encoding)
    assert status == int(bad)
    assert f"죽은 참조 {int(bad)}" in output
    if bad:
        assert _shown(UNICODE_TEXT, encoding) in output


@pytest.mark.parametrize("encoding", ENCODINGS)
@pytest.mark.parametrize("is_repo", [False, True])
def test_tidy_display_does_not_delete_synthetic_file(monkeypatch, tmp_path, encoding, is_repo):
    sample = tmp_path / "임시😀.orig"
    sample.write_bytes(b"synthetic data to preserve\n")
    if is_repo:
        (tmp_path / ".git").mkdir()
    monkeypatch.setattr(tidy, "ROOT", tmp_path)
    monkeypatch.setattr(tidy, "scan_fs", lambda: [("합성", sample, 27, UNICODE_TEXT)])

    def no_git():
        pytest.fail("filesystem-only dry run must not query Git or the network")

    monkeypatch.setattr(tidy, "scan_git", no_git)
    status, output, _ = _run_main(monkeypatch, tidy.main, ["--only", "fs"], encoding)
    assert status == int(not is_repo)
    assert sample.read_bytes() == b"synthetic data to preserve\n"
    if is_repo:
        assert _shown(sample.name, encoding) in output
        assert _shown(UNICODE_TEXT, encoding) in output
        assert "아무것도 지우지 않았다" in output
    else:
        assert "git 저장소가 아니다" in output


@pytest.fixture
def synthetic_git_repo(monkeypatch, tmp_path):
    """원격·커밋 없이 임시 저장소의 한글 경로와 브랜치만 만든다."""
    if shutil.which("git") is None:
        pytest.skip("Git is not installed")
    real_run = subprocess.run

    def git(*args):
        return real_run(["git", *args], cwd=tmp_path, capture_output=True, check=True)

    git("init", "--quiet")
    git("symbolic-ref", "HEAD", "refs/heads/feat/한글😀")
    (tmp_path / "추적😀 자료.txt").write_bytes(b"synthetic tracked file\n")
    (tmp_path / ".gitignore").write_text("무시😀/\n", encoding="utf-8", newline="")
    git("add", "--", "추적😀 자료.txt", ".gitignore")
    (tmp_path / "무시😀").mkdir()
    (tmp_path / "무시😀" / "자료.txt").write_bytes(b"synthetic ignored file\n")
    monkeypatch.setattr(treecheck, "ROOT", tmp_path)
    monkeypatch.setattr(tidy, "ROOT", tmp_path)

    def cp949_default_run(args, **kwargs):
        # 운영체제와 무관하게 Windows의 암묵적 텍스트 디코딩을 재현한다.
        if kwargs.get("text") or kwargs.get("universal_newlines"):
            kwargs.setdefault("encoding", "cp949")
        return real_run(args, **kwargs)

    monkeypatch.setattr(subprocess, "run", cp949_default_run)
    return tmp_path


def test_git_paths_and_ignore_input_preserve_unicode(synthetic_git_repo):
    assert treecheck.tracked() == {".gitignore", "추적😀 자료.txt"}
    assert treecheck.ignored(["추적😀 자료.txt", "무시😀/자료.txt"]) == {"무시😀/자료.txt"}
    assert treecheck.ignored(["추적😀 자료.txt"]) == set()


def test_git_branch_name_preserves_unicode(synthetic_git_repo):
    assert tidy.sh("git", "symbolic-ref", "--short", "HEAD") == ["feat/한글😀"]
    assert tidy.sh("git", "check-ref-format", "bad ref") is None


@pytest.mark.parametrize("operation", ["tracked", "ignored", "branch"])
def test_invalid_git_utf8_is_not_silently_replaced(monkeypatch, tmp_path, operation):
    real_run = subprocess.run
    monkeypatch.setattr(treecheck, "ROOT", tmp_path)
    monkeypatch.setattr(tidy, "ROOT", tmp_path)

    def invalid_output(args, **kwargs):
        # 합성 자식 출력: 실물 Git 경로나 저장소를 훼손하지 않는다.
        return real_run(
            [sys.executable, "-c", "import sys; sys.stdout.buffer.write(b'\\xff')"], **kwargs)

    monkeypatch.setattr(subprocess, "run", invalid_output)
    with pytest.raises(UnicodeDecodeError):
        if operation == "tracked":
            treecheck.tracked()
        elif operation == "ignored":
            treecheck.ignored(["한글.txt"])
        else:
            tidy.sh("git", "symbolic-ref", "--short", "HEAD")
