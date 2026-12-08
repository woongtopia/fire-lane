"""PR 승인 판정이 기존 CODEOWNERS 해석을 그대로 재사용하는지 확인한다."""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import owned_paths
import pytest

OWNERS = """* @diyon13
/src/ @gayeoniii # !strict
/src/shared.py @gayeoniii @marscoolcat
/src/private/ @diyon13
"""


def test_review_resolution_reuses_last_match_for_new_and_deleted_paths():
    paths = ["new.py", "src/new.py", "src/shared.py", "src/private/deleted.py"]
    result = owned_paths.resolve_paths(paths, OWNERS)
    assert result["owners"] == {
        "new.py": ["@diyon13"],
        "src/new.py": ["@gayeoniii"],
        "src/shared.py": ["@gayeoniii", "@marscoolcat"],
        "src/private/deleted.py": ["@diyon13"],
    }
    assert result["known_owners"] == ["@diyon13", "@gayeoniii", "@marscoolcat"]
    assert result["matched_patterns"] == {
        "new.py": "*", "src/new.py": "/src/", "src/shared.py": "/src/shared.py",
        "src/private/deleted.py": "/src/private/",
    }


def test_review_resolution_uses_supplied_base_content_not_checkout(tmp_path, monkeypatch):
    local = tmp_path / "CODEOWNERS"
    local.write_text("* @checkout-owner\n", encoding="utf-8")
    monkeypatch.setattr(owned_paths, "CODEOWNERS", local)
    assert owned_paths.resolve_paths(["src/new.py"], OWNERS)["owners"]["src/new.py"] == ["@gayeoniii"]
    assert owned_paths.owners_of("src/new.py") == {"@checkout-owner"}


def test_review_resolution_returns_known_owners_for_a_pr_without_changed_files():
    # main→dev 흡수처럼 병합 커밋만 있는 PR은 경로가 없다. 소유자는 비우고 known_owners만 준다(DECISIONS §469).
    result = owned_paths.resolve_paths([], OWNERS)
    assert result["owners"] == {}
    assert result["matched_patterns"] == {}
    assert result["known_owners"] == ["@diyon13", "@gayeoniii", "@marscoolcat"]


@pytest.mark.parametrize("paths", [None, "a.py", [None], ["../x"], ["/x"], ["a/../x"],
                                  ["a\\x"], ["C:/x"], ["a//x"]])
def test_review_resolution_rejects_invalid_path_input(paths):
    with pytest.raises(ValueError):
        owned_paths.resolve_paths(paths, OWNERS)


def test_review_resolution_reports_unowned_without_filling_a_default():
    result = owned_paths.resolve_paths(["other/new.py"], "/src/ @gayeoniii\n")
    assert result["owners"]["other/new.py"] == []
    assert result["matched_patterns"]["other/new.py"] is None


def test_json_bridge_accepts_unicode_paths_as_data():
    tool = Path(owned_paths.__file__)
    payload = {"paths": ["자료/새 파일.py"], "codeowners": "/자료/ @gayeoniii\n"}
    completed = subprocess.run(
        [sys.executable, "-X", "utf8", str(tool), "--resolve-json"],
        input=json.dumps(payload, ensure_ascii=False), encoding="utf-8",
        capture_output=True, check=True,
    )
    assert json.loads(completed.stdout)["owners"] == {"자료/새 파일.py": ["@gayeoniii"]}
