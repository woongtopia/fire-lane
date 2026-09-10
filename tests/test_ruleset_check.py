"""원격 상태의 합성 응답으로 영구 브랜치 누락 검사를 확인한다."""
from __future__ import annotations

import pytest
import ruleset_check


@pytest.mark.parametrize("route_exists", [True, False])
def test_missing_route_branch_fails_remote_check(monkeypatch, capsys, route_exists):
    """다른 원격 설정이 같아도 part/route가 없으면 성공으로 보고하지 않는다."""
    repo = f"repos/{ruleset_check.REPO}"
    names = ["main", "dev", "part/gis", "part/cv", "part/infra"]
    if route_exists:
        names.append("part/route")
    replies = {
        repo: dict(ruleset_check.REPO_SETTINGS),
        f"{repo}/branches?per_page=100": [{"name": name} for name in names],
        f"{repo}/collaborators": [
            {"login": login, "permissions": {"admin": True}}
            for login in ruleset_check.ADMINS
        ],
        f"{repo}/rulesets": [
            {"id": name, "name": name} for name in ruleset_check.EXPECT
        ],
    }
    for name, want in ruleset_check.EXPECT.items():
        replies[f"{repo}/rulesets/{name}"] = {
            "enforcement": "active",
            "conditions": {"ref_name": {"include": [want["ref"]]}},
            "bypass_actors": [],
            "rules": [
                {"type": "deletion"},
                {"type": "non_fast_forward"},
                {"type": "pull_request", "parameters": {
                    "required_approving_review_count": want["approvals"],
                    "require_code_owner_review": want["codeowners"],
                    "allowed_merge_methods": want["merge"],
                }},
                {"type": "required_status_checks", "parameters": {
                    "required_status_checks": [
                        {"context": check} for check in want["checks"]
                    ],
                }},
            ],
        }
    monkeypatch.setattr(ruleset_check, "_gh", replies.__getitem__)

    assert ruleset_check.main() == (0 if route_exists else 1)
    output = capsys.readouterr().out
    if route_exists:
        assert "룰셋 OK" in output
    else:
        assert "영구 브랜치가 없다: ['part/route']" in output
