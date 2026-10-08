"""원격 상태의 합성 응답으로 영구 브랜치 누락 검사를 확인한다."""
from __future__ import annotations

import pytest
import ruleset_check


@pytest.fixture
def remote(monkeypatch):
    """현재 보호 정책과 일치하는 원격 응답을 합성한다."""
    repo = f"repos/{ruleset_check.REPO}"
    names = list(ruleset_check.PERMANENT)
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
            "conditions": {"ref_name": {
                "include": [want["ref"]], "exclude": want.get("exclude", []),
            }},
            "bypass_actors": [],
            "rules": [
                {"type": "deletion"},
                {"type": "non_fast_forward"},
                {"type": "pull_request", "parameters": {
                    "required_approving_review_count": want["approvals"],
                    "require_code_owner_review": want["codeowners"],
                    "allowed_merge_methods": want["merge"],
                    "dismiss_stale_reviews_on_push": want.get("dismiss_stale_reviews", False),
                }},
                {"type": "required_status_checks", "parameters": {
                    "required_status_checks": [
                        {"context": check} for check in want["checks"]
                    ],
                }},
            ],
        }
        if not want.get("pr", True):
            replies[f"{repo}/rulesets/{name}"]["rules"] = [
                {"type": "deletion"}, {"type": "non_fast_forward"},
            ]
    monkeypatch.setattr(ruleset_check, "_gh", replies.__getitem__)

    return replies


@pytest.mark.parametrize("missing", [None, "main", "dev", "part/nav", "part/roi", "part/3d"])
def test_permanent_branches(remote, capsys, missing):
    """현재 영구 브랜치 다섯 개의 누락을 조회 응답 경계에서 검출한다."""
    key = f"repos/{ruleset_check.REPO}/branches?per_page=100"
    remote[key] = [row for row in remote[key] if row["name"] != missing]
    assert ruleset_check.main() == (1 if missing else 0)
    assert ("영구 브랜치가 없다" if missing else "룰셋 OK") in capsys.readouterr().out


def test_retired_part_branches_are_not_required(remote, capsys):
    """옛 네 part를 삭제한 실제 운영 형태를 유효한 상태로 받아들인다."""
    key = f"repos/{ruleset_check.REPO}/branches?per_page=100"
    # PERMANENT에서 만들면 옛 이름이 되살아나도 테스트가 같이 바뀐다.
    remote[key] = [{"name": name} for name in (
        "main", "dev", "part/nav", "part/roi", "part/3d",
    )]
    assert ruleset_check.main() == 0
    assert "룰셋 OK" in capsys.readouterr().out


@pytest.mark.parametrize("fault", [
    "overlap", "solo_pr", "solo_check", "force_push", "delete",
    "part_pr", "part_check", "bypass",
])
def test_branch_transition_rejects_policy_regressions(remote, capsys, fault):
    """직푸시를 막는 중복 규칙과 보호 누락을 합성 원격 응답으로 확인한다."""
    prefix = f"repos/{ruleset_check.REPO}/rulesets/"
    part, nav = remote[prefix + "part"], remote[prefix + "nav"]
    if fault == "overlap":
        part["conditions"]["ref_name"]["exclude"] = []
    elif fault in {"solo_pr", "solo_check"}:
        rule = "pull_request" if fault == "solo_pr" else "required_status_checks"
        nav["rules"].append({"type": rule, "parameters": {}})
    elif fault in {"force_push", "delete"}:
        rule = "non_fast_forward" if fault == "force_push" else "deletion"
        nav["rules"] = [r for r in nav["rules"] if r["type"] != rule]
    elif fault in {"part_pr", "part_check"}:
        rule = "pull_request" if fault == "part_pr" else "required_status_checks"
        part["rules"] = [r for r in part["rules"] if r["type"] != rule]
    else:
        nav["bypass_actors"] = [{"actor_type": "RepositoryRole", "actor_id": 5}]
    assert ruleset_check.main() == 1
    assert "룰셋 실물이 방침과 다르다" in capsys.readouterr().out


@pytest.mark.parametrize("fault", ["approval", "designated_check", "stale_approval"])
def test_dev_designated_review_policy(remote, capsys, fault):
    """독립 작업을 막는 일괄 승인 요구와 조건부 승인 검사 누락을 거부한다."""
    trunk = remote[f"repos/{ruleset_check.REPO}/rulesets/trunk"]
    pr = next(r["parameters"] for r in trunk["rules"] if r["type"] == "pull_request")
    if fault == "approval":
        pr["required_approving_review_count"] = 1
    elif fault == "stale_approval":
        pr["dismiss_stale_reviews_on_push"] = False
    else:
        checks = next(r["parameters"] for r in trunk["rules"] if r["type"] == "required_status_checks")
        checks["required_status_checks"] = [{"context": "contract-shared"}]
    assert ruleset_check.main() == 1
    assert "trunk:" in capsys.readouterr().out
