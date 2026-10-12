"""원격 응답 경계에서 파트 소유권과 통합 보호의 회귀를 확인한다."""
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
        if name in ruleset_check.OWNERS:
            owner = ruleset_check.OWNERS[name]
            replies[f"{repo}/rulesets/{name}"].update({
                # false는 실제 GitHub 조회 응답에서 생략된다.
                "rules": [{"type": "update"}],
                "bypass_actors": [{
                    "actor_type": "Team", "actor_id": owner["id"],
                    "bypass_mode": "always",
                }],
            })
            path = f"orgs/woongtopia/teams/{name}"
            replies[path] = {"id": owner["id"], "parent": None}
            replies[f"{path}/members?per_page=100"] = [{"login": owner["login"]}]
    monkeypatch.setattr(ruleset_check, "_gh", replies.__getitem__)

    return replies


@pytest.mark.parametrize("missing", [
    None, "main", "dev", "part/nav", "part/roi", "part/3d", "part/infra",
])
def test_permanent_branches(remote, capsys, missing):
    """현재 영구 브랜치 여섯 개의 누락을 조회 응답 경계에서 검출한다."""
    key = f"repos/{ruleset_check.REPO}/branches?per_page=100"
    remote[key] = [row for row in remote[key] if row["name"] != missing]
    assert ruleset_check.main() == (1 if missing else 0)
    assert ("영구 브랜치가 없다" if missing else "룰셋 OK") in capsys.readouterr().out


def test_retired_part_branches_are_not_required(remote, capsys):
    """nav·roi·3d·infra 네 담당 브랜치 외의 과거 브랜치는 요구하지 않는다."""
    key = f"repos/{ruleset_check.REPO}/branches?per_page=100"
    # PERMANENT에서 만들면 옛 이름이 되살아나도 테스트가 같이 바뀐다.
    remote[key] = [{"name": name} for name in (
        "main", "dev", "part/nav", "part/roi", "part/3d", "part/infra",
    )]
    assert ruleset_check.main() == 0
    assert "룰셋 OK" in capsys.readouterr().out


@pytest.mark.parametrize("fault", [
    "excluded_owner", "solo_pr", "solo_check", "force_push", "delete",
    "part_pr", "part_check", "protection_bypass", "owner_protection",
    "wrong_owner", "admin_bypass", "missing_owner", "pr_only_owner",
    "missing_update", "fetch_merge", "dev_check", "dev_pr",
])
def test_branch_transition_rejects_policy_regressions(remote, capsys, fault):
    """직푸시 차단·권한 확장·통합 검사 누락을 각각 검출한다."""
    prefix = f"repos/{ruleset_check.REPO}/rulesets/"
    part, nav = remote[prefix + "part"], remote[prefix + "nav"]
    if fault == "excluded_owner":
        part["conditions"]["ref_name"]["exclude"] = ["refs/heads/part/nav"]
    elif fault in {"solo_pr", "solo_check"}:
        rule = "pull_request" if fault == "solo_pr" else "required_status_checks"
        nav["rules"].append({"type": rule, "parameters": {}})
    elif fault in {"force_push", "delete"}:
        rule = "non_fast_forward" if fault == "force_push" else "deletion"
        part["rules"] = [r for r in part["rules"] if r["type"] != rule]
    elif fault in {"part_pr", "part_check"}:
        rule = "pull_request" if fault == "part_pr" else "required_status_checks"
        part["rules"].append({"type": rule, "parameters": {}})
    elif fault == "protection_bypass":
        part["bypass_actors"] = nav["bypass_actors"]
    elif fault == "owner_protection":
        nav["rules"].append({"type": "deletion"})
    elif fault == "wrong_owner":
        nav["bypass_actors"][0]["actor_id"] = ruleset_check.OWNERS["roi"]["id"]
    elif fault == "admin_bypass":
        nav["bypass_actors"] = [{"actor_type": "RepositoryRole", "actor_id": 5}]
    elif fault == "missing_owner":
        nav["bypass_actors"] = []
    elif fault == "pr_only_owner":
        nav["bypass_actors"][0]["bypass_mode"] = "pull_request"
    elif fault == "missing_update":
        nav["rules"] = []
    elif fault == "fetch_merge":
        nav["rules"][0]["parameters"] = {"update_allows_fetch_and_merge": True}
    elif fault == "dev_check":
        checks = next(r for r in remote[prefix + "trunk"]["rules"]
                      if r["type"] == "required_status_checks")
        checks["parameters"]["required_status_checks"] = [{"context": "contract-shared"}]
    elif fault == "dev_pr":
        trunk = remote[prefix + "trunk"]
        trunk["rules"] = [r for r in trunk["rules"] if r["type"] != "pull_request"]
    assert ruleset_check.main() == 1
    assert "룰셋 실물이 방침과 다르다" in capsys.readouterr().out


@pytest.mark.parametrize("fault", ["id", "extra_member", "parent", "inherited_owner"])
def test_owner_team_cannot_expand_push_access(remote, capsys, fault):
    """팀 이름 유지 상태의 교체·추가 멤버·계층 변경도 확인한다."""
    path = "orgs/woongtopia/teams/infra"
    if fault == "id":
        remote[path]["id"] = ruleset_check.OWNERS["nav"]["id"]
    elif fault == "extra_member":
        remote[f"{path}/members?per_page=100"].append({
            "login": "marscoolcat", "inherited": True,
        })
    elif fault == "parent":
        remote[path]["parent"] = {"id": 123, "slug": "all-developers"}
    else:
        remote[f"{path}/members?per_page=100"][0]["inherited"] = True
    assert ruleset_check.main() == 1
    assert "infra: " in capsys.readouterr().out


def test_explicit_false_fetch_merge_is_also_valid(remote):
    """GitHub의 생략 응답과 명시적인 false 응답은 같은 제한이다."""
    key = f"repos/{ruleset_check.REPO}/rulesets/infra"
    remote[key]["rules"][0]["parameters"] = {"update_allows_fetch_and_merge": False}
    assert ruleset_check.main() == 0


@pytest.mark.parametrize("fault", [
    "approval", "shared_check", "strict_check", "designated_check", "stale_approval",
])
def test_dev_designated_review_policy(remote, capsys, fault):
    """독립 작업을 막는 일괄 승인 요구와 조건부 승인 검사 누락을 거부한다."""
    trunk = remote[f"repos/{ruleset_check.REPO}/rulesets/trunk"]
    pr = next(r["parameters"] for r in trunk["rules"] if r["type"] == "pull_request")
    if fault == "approval":
        pr["required_approving_review_count"] = 1
    elif fault == "stale_approval":
        pr["dismiss_stale_reviews_on_push"] = False
    else:
        missing = {
            "shared_check": "contract-shared",
            "strict_check": "contract-strict",
            "designated_check": "dev-designated-review",
        }[fault]
        checks = next(r["parameters"] for r in trunk["rules"] if r["type"] == "required_status_checks")
        checks["required_status_checks"] = [
            check for check in checks["required_status_checks"] if check["context"] != missing
        ]
    assert ruleset_check.main() == 1
    assert "trunk:" in capsys.readouterr().out
