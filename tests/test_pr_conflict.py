"""Conflict automation regressions use a fake API; no real remote writes."""
from __future__ import annotations

import copy
import json
import re
import urllib.error
import urllib.parse

import pr_conflict as C
import pytest

REPO = "team/fire-lane"
BASE = "a" * 40
HEAD = "b" * 40
RESOLVED = "c" * 40
NEXT_HEAD = "d" * 40
NEXT_BASE = "e" * 40
NUMBER = 17


def body(*, conflict=False, issue=90, occurrence="C-0123456789abcdef", commit=RESOLVED):
    text = "## 충돌 해결 기록\n\n- [x] 충돌 있음\n- [ ] 충돌 없음\n"
    if not conflict:
        return "## 충돌 해결 기록\n\n- [x] 충돌 없음\n- [ ] 충돌 있음\n"
    return text + (
        "\n### 충돌 파일·원인\nsrc/contracts/scene.py의 같은 필드를 양쪽에서 변경했다.\n"
        "\n### 해결 방법·선택 이유\n먼저 병합된 계약을 보존하고 후속 호출부를 맞췄다.\n"
        f"\n### 해결 커밋\n{commit}\n"
        "\n### 검사 명령·결과\nuv run pytest tests/test_contract.py -q: 8 passed\n"
        f"\n### 충돌 이슈·발생 ID\n#{issue} / {occurrence}\n"
    )


def pr(*, mergeable=True, text=None, state="open", merged=False):
    return {
        "number": NUMBER, "state": state, "merged": merged, "mergeable": mergeable,
        "merge_commit_sha": NEXT_HEAD if merged else None,
        "body": body() if text is None else text, "user": {"login": "developer"},
        "base": {"sha": BASE, "ref": "dev", "repo": {"full_name": REPO}},
        "head": {"sha": HEAD, "ref": "feat/test", "repo": {"full_name": REPO}},
    }


class FakeAPI:
    def __init__(self, pull=None):
        self.pull = pull or pr()
        self.extra_pulls = {}
        self.issues = []
        self.comments = {}
        self.calls = []
        self.waits = []
        self.mergeable_queue = []
        self.commit_pulls = []
        self.branch_pulls = []
        self.fail_once = None
        self.comparisons = {}
        self.default_branch = "main"
        self.installation_files = {"tools/pr_conflict.py", ".github/workflows/pr-conflict.yml"}
        self.tree_truncated = False

    def sleep(self, seconds):
        self.waits.append(seconds)

    def relation(self, base, head, status, merge_base=None):
        self.comparisons[base, head] = {
            "status": status, "base_commit": {"sha": base},
            "merge_base_commit": {"sha": merge_base or base},
        }

    def request(self, method, path, payload=None):
        self.calls.append((method, path, copy.deepcopy(payload)))
        if self.fail_once and self.fail_once(method, path, payload):
            self.fail_once = None
            raise C.ConflictError("GitHub API 요청 실패: HTTP 403")
        relative = path.removeprefix(f"/repos/{REPO}")
        if method == "GET" and relative == "":
            return {"full_name": REPO, "default_branch": self.default_branch}
        if method == "GET" and relative.startswith("/git/trees/"):
            return {"truncated": self.tree_truncated,
                    "tree": [{"path": path, "type": "blob"}
                             for path in sorted(self.installation_files)]}
        if method == "GET" and relative == f"/pulls/{NUMBER}":
            result = copy.deepcopy(self.pull)
            if self.mergeable_queue:
                result["mergeable"] = self.mergeable_queue.pop(0)
            return result
        if method == "GET" and re.fullmatch(r"/pulls/\d+", relative):
            return copy.deepcopy(self.extra_pulls[int(relative.rsplit("/", 1)[-1])])
        if method == "GET" and re.fullmatch(r"/commits/[0-9a-f]{40}/pulls\?.+", relative):
            return copy.deepcopy(self.commit_pulls)
        if method == "GET" and relative.startswith("/pulls?state=all&head="):
            return copy.deepcopy(self.branch_pulls)
        if method == "GET" and relative.startswith("/pulls?"):
            return [copy.deepcopy(item) for item in [self.pull, *self.extra_pulls.values()]
                    if item["state"] == "open"]
        if method == "GET" and relative.startswith("/issues?"):
            filters = urllib.parse.parse_qs(urllib.parse.urlsplit(relative).query)
            state, = filters["state"]
            return [copy.deepcopy(item) for item in self.issues if state == "all" or item["state"] == state]
        match = re.match(r"/issues/(\d+)/comments", relative)
        if match:
            number = int(match.group(1))
            if method == "GET":
                return copy.deepcopy(self.comments.get(number, []))
            if method == "POST":
                result = dict(payload, user={"login": C.BOT, "type": "Bot"})
                self.comments.setdefault(number, []).append(result)
                return copy.deepcopy(result)
        if method == "POST" and relative == "/issues":
            result = dict(payload, number=90 + len(self.issues), state="open", state_reason=None,
                          user={"login": C.BOT, "type": "Bot"}, assignees=[])
            self.issues.append(result)
            return copy.deepcopy(result)
        match = re.fullmatch(r"/issues/(\d+)", relative)
        if method == "PATCH" and match:
            item = next(issue for issue in self.issues if issue["number"] == int(match.group(1)))
            item.update(payload)
            if "assignees" in payload:
                item["assignees"] = [{"login": login} for login in payload["assignees"]]
            return copy.deepcopy(item)
        if method == "GET" and relative.startswith("/commits/"):
            value = relative.split("/")[-1]
            for sha in (BASE, HEAD, RESOLVED, NEXT_HEAD, NEXT_BASE):
                if sha.startswith(value):
                    return {"sha": sha}
            raise C.ConflictError("커밋을 찾을 수 없다.")
        if method == "GET" and relative.startswith("/compare/"):
            base, head = relative.split("/")[-1].split("...")
            if base == head:
                return {"status": "identical", "base_commit": {"sha": base},
                        "merge_base_commit": {"sha": base}}
            if (base, head) in self.comparisons:
                return copy.deepcopy(self.comparisons[base, head])
            raise C.ConflictError("비교 계보를 확인할 수 없다.")
        raise AssertionError(f"unexpected fake API request: {method} {relative}")

    @property
    def writes(self):
        return [call for call in self.calls if call[0] != "GET"]


def detected():
    api = FakeAPI(pr(mergeable=False))
    result = C.sync_pr(api, REPO, NUMBER)
    return api, result.occurrence


def resolved():
    api, occurrence = detected()
    api.pull["mergeable"] = True
    api.pull["head"]["sha"] = RESOLVED
    api.pull["body"] = body(conflict=True, occurrence=occurrence)
    api.relation(RESOLVED, HEAD, "behind", HEAD)
    return api, occurrence


def events(api):
    return C._history(api, REPO, api.issues[0])


def test_report_requires_exactly_one_choice_and_real_fields():
    assert not C.validate_conflict_report(body())
    assert not C.validate_conflict_report(body(conflict=True))
    assert C.validate_conflict_report("")
    assert C.validate_conflict_report(body().replace("[x]", "[ ]"))
    assert C.validate_conflict_report(body().replace("[ ] 충돌 있음", "[x] 충돌 있음"))
    assert C.validate_conflict_report(body() + "\n" + body())


@pytest.mark.parametrize("placeholder", ["<!-- 실제 원인을 적는다 -->", "TODO", "TBD",
                                        "<원인>", "<파일>: <원인>", "TODO: 원인 작성",
                                        "예시: path/file.py", "-", "작성해 주세요"])
def test_placeholder_does_not_count_as_a_report(placeholder):
    text = body(conflict=True).replace(
        "src/contracts/scene.py의 같은 필드를 양쪽에서 변경했다.", placeholder)
    assert C.validate_conflict_report(text)


def test_fenced_commands_and_comments_cannot_fake_required_headings():
    text = body(conflict=True).replace("### 해결 커밋", "```\n### 해결 커밋").replace(
        "### 검사 명령·결과", "```\n### 검사 명령·결과")
    assert C.validate_conflict_report(text)
    assert C.validate_conflict_report("<!--\n" + body() + "\n-->")


def test_null_retries_and_unknown_never_writes():
    api = FakeAPI(pr(mergeable=None))
    with pytest.raises(C.ConflictError, match="미확인"):
        C.sync_pr(api, REPO, NUMBER)
    assert api.waits == [1, 2]
    assert not api.writes
    api.mergeable_queue = [None, True]
    assert not C.check_pr(api, REPO, NUMBER)
    assert not api.writes


@pytest.mark.parametrize("files, installed", [
    ({"tools/pr_conflict.py", ".github/workflows/pr-conflict.yml"}, True),
    ({"tools/pr_conflict.py"}, False),
    ({".github/workflows/pr-conflict.yml"}, False),
    (set(), False),
])
def test_trusted_installation_requires_both_files_on_the_default_branch(files, installed):
    api = FakeAPI()
    api.default_branch = "release/stable"
    api.installation_files = files
    assert C.recording_is_installed(api, REPO) is installed
    assert api.calls[-1][1].endswith("/git/trees/release%2Fstable?recursive=1")
    assert not api.writes


def test_incomplete_or_inaccessible_tree_is_not_proof_of_absent_installation():
    api = FakeAPI()
    api.installation_files = set()
    api.tree_truncated = True
    with pytest.raises(C.ConflictError, match="완전히"):
        C.recording_is_installed(api, REPO)
    api.tree_truncated = False
    api.fail_once = lambda method, path, payload: "/git/trees/" in path
    with pytest.raises(C.ConflictError, match="HTTP 403"):
        C.recording_is_installed(api, REPO)
    assert not api.writes


def test_only_actual_false_creates_an_automatic_occurrence_and_pair_is_idempotent():
    api = FakeAPI()
    assert not C.sync_pr(api, REPO, NUMBER).errors
    assert not api.writes
    api.pull["mergeable"] = False
    first = C.sync_pr(api, REPO, NUMBER)
    second = C.sync_pr(api, REPO, NUMBER)
    assert first.occurrence == second.occurrence
    assert len(api.issues) == 1
    occurrences = C._occurrences(events(api))
    assert len(occurrences) == 1
    assert (occurrences[0]["base_sha"], occurrences[0]["head_sha"]) == (BASE, HEAD)
    assert (occurrences[0]["base_branch"], occurrences[0]["head_branch"]) == ("dev", "feat/test")
    assert api.issues[0]["assignees"] == [{"login": "developer"}]


def test_partial_create_failure_reuses_issue_on_retry():
    api = FakeAPI(pr(mergeable=False))
    api.fail_once = lambda method, path, payload: method == "POST" and "/comments" in path
    with pytest.raises(C.ConflictError):
        C.sync_pr(api, REPO, NUMBER)
    assert len(api.issues) == 1
    C.sync_pr(api, REPO, NUMBER)
    assert len(api.issues) == 1
    assert len(C._occurrences(events(api))) == 1


def test_assignment_denial_does_not_lose_occurrence():
    api = FakeAPI(pr(mergeable=False))
    api.fail_once = lambda method, path, payload: method == "PATCH" and "assignees" in payload
    result = C.sync_pr(api, REPO, NUMBER)
    assert any("담당 배정 확인 불가" in warning for warning in result.warnings)
    assert len(C._occurrences(events(api))) == 1


def test_closed_issue_history_is_found_and_human_marker_is_ignored():
    api, _ = detected()
    api.issues[0]["state"] = "closed"
    api.pull["mergeable"] = True
    api.issues.append({"number": 91, "state": "open", "body": C._marker(REPO, NUMBER),
                       "user": {"login": "developer", "type": "User"}})
    before = len(api.writes)
    assert any("충돌 이력이" in error for error in C.check_pr(api, REPO, NUMBER))
    assert len(api.writes) == before


def test_mergeable_true_alone_does_not_complete_issue():
    api, _ = detected()
    api.pull["mergeable"] = True
    result = C.sync_pr(api, REPO, NUMBER)
    assert result.errors
    assert api.issues[0]["state"] == "open"
    assert not any(event["kind"] == "completed" for event in events(api))


def test_resolution_is_recorded_once_and_read_only_check_never_writes():
    api, _ = resolved()
    before = len(api.writes)
    assert not C.check_pr(api, REPO, NUMBER)
    assert len(api.writes) == before
    assert not C.sync_pr(api, REPO, NUMBER).errors
    assert not C.sync_pr(api, REPO, NUMBER).errors
    reports = [event for event in events(api) if event["kind"] == "report"]
    assert len(reports) == 1
    assert reports[0]["verified"] and reports[0]["resolved_sha"] == RESOLVED
    assert api.issues[0]["state"] == "open"


def test_updated_human_report_is_appended_without_rewriting_old_report():
    api, _ = resolved()
    C.sync_pr(api, REPO, NUMBER)
    api.pull["body"] = api.pull["body"].replace("후속 호출부를 맞췄다", "후속 호출부와 문서를 맞췄다")
    C.sync_pr(api, REPO, NUMBER)
    reports = [event for event in events(api) if event["kind"] == "report"]
    assert len(reports) == 2
    assert reports[0]["fields"] != reports[1]["fields"]


def test_merged_with_valid_latest_report_completes_and_is_idempotent():
    api, _ = resolved()
    api.pull.update(state="closed", merged=True, mergeable=None)
    assert C.sync_pr(api, REPO, NUMBER).outcome == "completed"
    C.sync_pr(api, REPO, NUMBER)
    assert api.issues[0]["state_reason"] == "completed"
    assert len([event for event in events(api) if event["kind"] == "completed"]) == 1


def test_merged_without_report_does_not_auto_complete_manually_closed_issue():
    api, _ = detected()
    api.issues[0].update(state="closed", state_reason="completed")
    api.pull.update(state="closed", merged=True, mergeable=None)
    assert C.sync_pr(api, REPO, NUMBER).errors
    assert api.issues[0]["state"] == "open"
    assert not any(event["kind"] == "completed" for event in events(api))


def test_unmerged_close_is_cancelled_even_when_report_is_incomplete():
    api, _ = detected()
    api.pull.update(state="closed", merged=False, body="", mergeable=None)
    result = C.sync_pr(api, REPO, NUMBER)
    assert result.outcome == "cancelled" and not result.errors
    C.sync_pr(api, REPO, NUMBER)
    assert api.issues[0]["state_reason"] == "not_planned"
    assert len([event for event in events(api) if event["kind"] == "cancelled"]) == 1
    assert not any(event["kind"] == "completed" for event in events(api))


def test_reopened_pr_reopens_cancelled_issue_even_without_another_conflict():
    api, _ = resolved()
    api.pull.update(state="closed", merged=False, mergeable=None)
    assert C.sync_pr(api, REPO, NUMBER).outcome == "cancelled"
    assert api.issues[0]["state"] == "closed"
    api.pull.update(state="open", merged=False, mergeable=True)
    result = C.sync_pr(api, REPO, NUMBER)
    assert result.outcome == "resolution-recorded" and not result.errors
    assert api.issues[0]["state"] == "open"
    assert not any(event["kind"] == "completed" for event in events(api))
    before = len(api.writes)
    C.sync_pr(api, REPO, NUMBER)
    assert len(api.writes) == before


def test_recurrence_reopens_one_issue_and_rejects_old_id_and_old_resolution_sha():
    api, old_id = resolved()
    C.sync_pr(api, REPO, NUMBER)
    api.issues[0].update(state="closed", state_reason="completed")
    api.pull["mergeable"] = False
    api.pull["base"]["sha"] = NEXT_BASE
    api.pull["head"]["sha"] = NEXT_HEAD
    new = C.sync_pr(api, REPO, NUMBER)
    assert new.occurrence != old_id and len(api.issues) == 1
    assert api.issues[0]["state"] == "open"
    api.pull["mergeable"] = True
    assert any("최신 충돌 발생 ID" in error
               for error in C.check_pr(api, REPO, NUMBER))
    api.pull["body"] = body(conflict=True, occurrence=new.occurrence, commit=RESOLVED)
    api.relation(RESOLVED, NEXT_HEAD, "ahead")
    assert any("이전 충돌 회차" in error for error in C.check_pr(api, REPO, NUMBER))


def test_commit_already_in_conflicting_head_cannot_be_called_a_resolution():
    api, occurrence = detected()
    api.pull["mergeable"] = True
    api.pull["body"] = body(conflict=True, occurrence=occurrence, commit=HEAD)
    assert any("감지 당시 head" in error for error in C.check_pr(api, REPO, NUMBER))


def test_non_ancestor_and_unknown_fork_fail_closed():
    api, _ = resolved()
    api.pull["head"]["sha"] = NEXT_HEAD
    api.relation(RESOLVED, NEXT_HEAD, "diverged", BASE)
    assert any("실제 조상" in error for error in C.check_pr(api, REPO, NUMBER))
    api.pull["head"]["repo"]["full_name"] = "other/fork"
    assert any("fork" in error for error in C.check_pr(api, REPO, NUMBER))


def test_manual_local_conflict_creates_auditable_unknown_original_sha_occurrence():
    api = FakeAPI(pr(text="## 충돌 해결 기록\n- [x] 충돌 있음\n"))
    first = C.sync_pr(api, REPO, NUMBER)
    assert first.errors and first.occurrence
    event = C._occurrences(events(api))[0]
    assert event["source"] == "manual_report"
    assert event["base_sha"] is None and event["head_sha"] is None
    comment = api.comments[90][0]["body"]
    assert "충돌 발생: 수동 신고" in comment
    assert "실제 충돌 당시 base·head 브랜치·SHA와 원인은 미확인" in comment
    assert "신고 확인 시점 head: `feat/test`" in comment
    api.pull["head"]["sha"] = RESOLVED
    api.pull["body"] = body(conflict=True, occurrence=first.occurrence)
    assert not C.sync_pr(api, REPO, NUMBER).errors


def test_wrong_issue_and_damaged_bot_history_fail_closed_without_writes():
    api, occurrence = resolved()
    api.pull["body"] = body(conflict=True, issue=91, occurrence=occurrence)
    before = len(api.writes)
    assert any("봇 이슈 #90" in error for error in C.check_pr(api, REPO, NUMBER))
    api.comments[90][0]["body"] = C.EVENT_MARKER + "\n```json\nnot json\n```"
    with pytest.raises(C.ConflictError, match="손상"):
        C.check_pr(api, REPO, NUMBER)
    assert len(api.writes) == before


def test_api_error_does_not_print_token_or_remote_response():
    secret = "do-not-print-this-token"

    def denied(request, timeout):
        raise urllib.error.HTTPError(request.full_url, 403, secret, {}, None)

    api = C.GitHubAPI(secret, opener=denied, sleep=lambda seconds: None)
    with pytest.raises(C.ConflictError) as exc:
        api.request("GET", f"/repos/{REPO}/pulls/{NUMBER}")
    assert secret not in str(exc.value)
    assert "HTTP 403" in str(exc.value)


def test_cli_environment_pr_and_manual_all_selection_use_fake_api(monkeypatch):
    api = FakeAPI()
    event = {"repository": {"full_name": REPO}, "pull_request": {"number": NUMBER}}

    class EventFile:
        def __init__(self, value):
            assert value == "event.json"

        def read_text(self, *, encoding):
            assert encoding == "utf-8"
            return json.dumps(event)

    monkeypatch.setenv("GITHUB_REPOSITORY", REPO)
    monkeypatch.setenv("GITHUB_EVENT_PATH", "event.json")
    monkeypatch.setenv("GITHUB_TOKEN", "fake-token")
    monkeypatch.setattr(C, "GitHubAPI", lambda token: api)
    monkeypatch.setattr(C, "Path", EventFile)
    assert C.main(["check"]) == 0
    assert not api.writes
    event = {"inputs": {"pr_number": ""}}
    assert C.main(["sync"]) == 0
    assert not api.writes


def test_push_updates_both_target_branch_and_same_repo_source_branch():
    api = FakeAPI()
    assert C._event_numbers(api, REPO, {"ref": "refs/heads/dev"}, None) == [NUMBER]
    assert C._event_numbers(api, REPO, {"ref": "refs/heads/feat/test"}, None) == [NUMBER]
    assert C._event_numbers(api, REPO, {"ref": "refs/heads/main"}, None) == []
    assert C._event_numbers(api, REPO, {"ref": "refs/tags/v1"}, None) == []


def requested_run(*, head_repo=REPO, linked=True):
    url = f"https://api.github.com/repos/{REPO}"
    row = {"url": f"{url}/pulls/{NUMBER}", "number": NUMBER,
           "base": {"ref": "dev", "repo": {"url": url, "name": "fire-lane", "id": 1}},
           "head": {"sha": HEAD}}
    return {"action": "requested", "repository": {"full_name": REPO}, "workflow_run": {
        "event": "pull_request", "status": "queued", "path": ".github/workflows/contract.yml",
        "repository": {"full_name": REPO}, "head_repository": {"full_name": head_repo},
        "head_sha": HEAD, "head_branch": "feat/test", "pull_requests": [row] if linked else []}}


def test_requested_run_reads_only_linked_pr_and_rechecks_before_writing():
    api = FakeAPI(pr(mergeable=False))
    event = requested_run()
    assert C._event_numbers(api, REPO, event, None) == [NUMBER]
    assert api.calls == [("GET", f"/repos/{REPO}/pulls/{NUMBER}", None)]
    api.pull["head"]["sha"] = NEXT_HEAD
    assert C.sync_pr(api, REPO, NUMBER, workflow_run=event["workflow_run"]).outcome == "skipped_stale"
    assert not api.writes
    api.pull["head"]["sha"] = HEAD
    assert C.sync_pr(api, REPO, NUMBER, workflow_run=event["workflow_run"]).issue == 90


def test_requested_run_filters_unrelated_workflows_and_untrusted_target():
    api = FakeAPI()
    for field, value in (("event", "pull_request_review"), ("path", ".github/workflows/other.yml")):
        event = requested_run()
        event["workflow_run"][field] = value
        assert C._event_numbers(api, REPO, event, None) == []
    event = requested_run()
    event["action"] = "completed"
    assert C._event_numbers(api, REPO, event, None) == []
    assert not api.calls
    for target in ("repository", "base", "url"):
        event = requested_run()
        row = event["workflow_run"]["pull_requests"][0]
        if target == "repository":
            event["workflow_run"]["repository"]["full_name"] = "other/repo"
        elif target == "base":
            row["base"]["repo"]["url"] = "https://api.github.com/repos/other/repo"
        else:
            row["url"] = "https://api.github.com/repos/other/repo/pulls/17"
        with pytest.raises(C.ConflictError, match="저장소"):
            C._event_numbers(api, REPO, event, None)
    assert not api.calls
    api.pull["base"]["ref"] = "unsupported"
    assert C._event_numbers(api, REPO, requested_run(), None) == []
    with pytest.raises(C.ConflictError, match="지정한 PR"):
        C._event_numbers(api, REPO, requested_run(), 29)
    assert not api.writes


@pytest.mark.parametrize("state", ["open", "closed"])
def test_fork_run_without_linked_pr_uses_scoped_candidates(state):
    fork = "contributor/fire-lane"
    event = requested_run(head_repo=fork, linked=False)
    api = FakeAPI(pr(state=state))
    api.pull["head"]["repo"]["full_name"] = fork
    api.commit_pulls = [pr()]  # Same SHA in another source repository.
    api.branch_pulls = [api.pull]
    assert C._event_numbers(api, REPO, event, None) == [NUMBER]
    assert any("/commits/" + HEAD + "/pulls?" in path for _, path, _ in api.calls)
    assert any("state=all&head=contributor%3Afeat%2Ftest&" in path for _, path, _ in api.calls)
    assert not api.writes
    api.commit_pulls.append(dict(api.pull, number=18))
    with pytest.raises(C.ConflictError, match="여러 PR"):
        C._event_numbers(api, REPO, event, None)
    assert not api.writes


def test_closed_run_merge_commit_is_bound_to_the_actual_target():
    event = requested_run(linked=False)
    event["workflow_run"].update(head_sha=NEXT_HEAD, head_branch="dev")
    api = FakeAPI(pr(state="closed", merged=True))
    api.commit_pulls = [api.pull]
    assert C._event_numbers(api, REPO, event, None) == [NUMBER]
    api.pull["base"]["ref"] = "main"
    assert C._event_numbers(api, REPO, event, None) == []


@pytest.mark.parametrize("state", ["open", "closed"])
def test_dev_to_main_run_prefers_the_pr_it_checked_over_the_merged_part_pr(state):
    # dev → main PR의 검사 실행은 dev 끝 커밋을 head로 삼는데, 그 커밋은 직전에 병합된
    # part → dev PR의 merge commit이기도 하다(2026-12-05 run 47514165108·47516614809).
    event = requested_run(linked=False)
    event["workflow_run"].update(head_sha=NEXT_HEAD, head_branch="dev")
    merged_part = pr(state="closed", merged=True)
    release = pr(state=state, merged=state == "closed")
    release.update(number=NUMBER + 1, merge_commit_sha=NEXT_BASE if state == "closed" else None)
    release["base"]["ref"] = "main"
    release["head"].update(ref="dev", sha=NEXT_HEAD)
    api = FakeAPI(merged_part)
    api.commit_pulls = [merged_part]
    api.branch_pulls = [release]
    assert C._event_numbers(api, REPO, event, None) == [NUMBER + 1]
    assert not api.writes
    # 같은 dev 커밋을 head로 둔 PR이 둘이면 여전히 대상을 특정하지 않는다.
    api.branch_pulls.append(dict(release, number=NUMBER + 2))
    with pytest.raises(C.ConflictError, match="여러 PR"):
        C._event_numbers(api, REPO, event, None)
    assert not api.writes


def test_fork_commit_absent_from_base_uses_only_its_exact_branch_head(monkeypatch):
    fork = "contributor/fire-lane"
    event = requested_run(head_repo=fork, linked=False)
    api = FakeAPI(pr(state="closed"))
    api.pull["head"]["repo"]["full_name"] = fork
    api.branch_pulls = [api.pull]
    request = api.request

    def no_fork_commit(method, path, payload=None):
        if "/commits/" in path:
            raise C._NotFound("HTTP 404")
        return request(method, path, payload)

    monkeypatch.setattr(api, "request", no_fork_commit)
    assert C._event_numbers(api, REPO, event, None) == [NUMBER]
    api.pull["head"]["sha"] = NEXT_HEAD
    assert C._event_numbers(api, REPO, event, None) == []
    assert not api.writes


@pytest.mark.parametrize("inputs", [{"pr_number": "538"}, {"operation": "conflict", "pr_number": "538"}])
def test_targeted_dispatch_does_not_scan_unrelated_prs(inputs):
    event = {"ref": "refs/heads/dev", "inputs": inputs}
    assert C._event_numbers(None, REPO, event, None) == [538]


def test_edited_issue_body_cannot_hide_bot_occurrence_history():
    api, _ = detected()
    api.issues[0]["body"] = "사람이 이슈 설명을 편집하면서 마커를 지웠다."
    api.pull["mergeable"] = True
    assert any("충돌 이력이" in error for error in C.check_pr(api, REPO, NUMBER))
    api.pull["mergeable"] = False
    C.sync_pr(api, REPO, NUMBER)
    assert len(api.issues) == 1
    assert len(C._occurrences(events(api))) == 1


def test_return_to_old_sha_pair_after_resolution_creates_a_new_occurrence():
    api, old_id = resolved()
    C.sync_pr(api, REPO, NUMBER)
    api.pull["mergeable"] = False
    api.pull["head"]["sha"] = HEAD
    new = C.sync_pr(api, REPO, NUMBER)
    assert new.occurrence != old_id
    assert C.sync_pr(api, REPO, NUMBER).occurrence == new.occurrence
    assert len(C._occurrences(events(api))) == 2


def test_full_scan_recovers_a_missed_closed_event_even_without_issue_body_marker():
    api, _ = detected()
    api.issues[0]["body"] = "edited"
    api.pull.update(state="closed", merged=False, mergeable=None)
    assert C._event_numbers(api, REPO, {"inputs": {"pr_number": ""}}, None) == [NUMBER]
    assert C.sync_pr(api, REPO, NUMBER).outcome == "cancelled"


@pytest.mark.parametrize("event_name,ref,selected", [
    ("schedule", None, [17, 18]), ("push", "refs/heads/dev", [17]), ("push", "refs/heads/main", [18]),
])
def test_automatic_sweep_clean_prs_use_only_open_lists_and_current_state(tmp_path, monkeypatch,
                                                                       event_name, ref, selected):
    api = FakeAPI()
    for number, branch in [(18, "main"), (19, "unsupported")]:
        pull = dict(pr(), number=number)
        pull["base"]["ref"] = branch
        api.extra_pulls[number] = pull
    event = tmp_path / "event.json"
    event.write_text(json.dumps({"ref": ref} if ref else {"schedule": "17,47 * * * *"}), encoding="utf-8")
    monkeypatch.setattr(C, "GitHubAPI", lambda token: api)
    monkeypatch.setenv("GITHUB_EVENT_NAME", event_name)
    assert C.main(["sync", "--repo", REPO, "--event-file", str(event)]) == 0
    assert not api.writes
    paths = [path for method, path, payload in api.calls]
    assert len(paths) == 2 + len(selected)
    assert any("issues?state=open&creator=github-actions%5Bbot%5D" in path for path in paths)
    assert {int(path.rsplit("/", 1)[-1]) for path in paths if re.search(r"/pulls/\d+$", path)} == set(selected)


def test_sweep_reuses_edited_archived_issue_and_loads_closed_index_once_for_new_conflicts():
    api, old_occurrence = detected()
    api.issues[0].update(body="사람이 본문을 편집함", state="closed")
    api.extra_pulls[18] = dict(pr(mergeable=False), number=18)
    for pull in (api.pull, api.extra_pulls[18]):
        pull["created_at"] = "2026-10-18T01:00:00Z"
    api.calls.clear()
    sweep = C._ActiveSweep(api, REPO)
    results = [C.sync_pr(api, REPO, n, sweep=sweep) for n in sweep.numbers]
    assert results[0].issue == 90 and results[0].occurrence == old_occurrence
    assert [r.issue for r in results] == [90, 91]
    assert all(r.outcome == "conflict-recorded" and not r.errors and r.warnings for r in results)
    archived = [path for _, path, _ in api.calls if "issues?state=closed" in path]
    assert len(archived) == 1 and "since=2026-10-18T00%3A59%3A59" in archived[0]
    assert not any("issues?state=all" in path for _, path, _ in api.calls)
    api.calls.clear()
    sweep = C._ActiveSweep(api, REPO)
    for number in sweep.numbers:
        assert not C.sync_pr(api, REPO, number, sweep=sweep).errors
    assert not api.writes and not any("state=closed" in path for _, path, _ in api.calls)
    assert C.check_pr(api, REPO, NUMBER) and C.sync_pr(api, REPO, NUMBER).errors


@pytest.mark.parametrize("merged", [False, True])
def test_sweep_finds_closed_pr_from_open_bot_record_and_preserves_failed_final_validation(merged):
    api, _ = detected()
    api.issues[0]["body"] = "발생 댓글의 PR 번호만 보존"
    api.pull.update(state="closed", merged=merged, mergeable=None)
    api.calls.clear()
    sweep = C._ActiveSweep(api, REPO)
    assert sweep.numbers == [NUMBER]
    result = C.sync_pr(api, REPO, NUMBER, sweep=sweep)
    if merged:
        assert result.errors
        assert api.issues[0]["state"] == "open"
    else:
        assert result.outcome == "cancelled" and not result.errors
        assert api.issues[0]["state_reason"] == "not_planned"
    assert not any("issues?state=closed" in path or "issues?state=all" in path for _, path, _ in api.calls)
    assert sum("/issues/90/comments?" in path for _, path, _ in api.calls) == 1


def test_sweep_rejects_duplicate_tracker_or_corrupt_history_before_write():
    api, _ = detected()
    api.issues.append(dict(api.issues[0], number=91))
    api.calls.clear()
    with pytest.raises(C.ConflictError, match="여러 개"):
        C._ActiveSweep(api, REPO)
    assert not api.writes
    api.issues.pop()
    api.comments[90][0]["body"] = C.EVENT_MARKER + "\n손상됨"
    with pytest.raises(C.ConflictError, match="손상"):
        C._ActiveSweep(api, REPO)
    assert not api.writes


def test_scheduled_cli_reports_failed_write_and_finishes_partial_record_on_retry(tmp_path, monkeypatch):
    api = FakeAPI(pr(mergeable=False))
    event = tmp_path / "event.json"
    event.write_text("{}", encoding="utf-8")
    monkeypatch.setattr(C, "GitHubAPI", lambda token: api)
    monkeypatch.setenv("GITHUB_EVENT_NAME", "schedule")
    api.fail_once = lambda method, path, payload: method == "POST" and path.endswith("/comments")
    args = ["sync", "--repo", REPO, "--event-file", str(event)]
    assert C.main(args) == 1
    assert len(api.issues) == 1 and not api.comments
    assert C.main(args) == 0
    assert len(api.issues) == 1 and len(C._occurrences(events(api))) == 1


def test_manual_audit_includes_other_base_and_closed_issues():
    api = FakeAPI()
    event = {"ref": "refs/heads/main", "inputs": {"operation": "conflict", "pr_number": ""}}
    assert C._event_numbers(api, REPO, event, None) == [NUMBER]
    assert any("issues?state=all" in path for _, path, _ in api.calls)


def test_comment_post_unknown_outcome_does_not_duplicate_on_retry(monkeypatch):
    api = FakeAPI(pr(mergeable=False))
    original = api.request
    failed = False

    def response_lost(method, path, payload=None):
        nonlocal failed
        result = original(method, path, payload)
        if method == "POST" and "/comments" in path and not failed:
            failed = True
            raise C.ConflictError("응답이 유실됐다.")
        return result

    monkeypatch.setattr(api, "request", response_lost)
    with pytest.raises(C.ConflictError):
        C.sync_pr(api, REPO, NUMBER)
    C.sync_pr(api, REPO, NUMBER)
    assert len(api.issues) == 1
    assert len(C._occurrences(events(api))) == 1


def test_issue_post_unknown_outcome_reuses_existing_bot_issue(monkeypatch):
    api = FakeAPI(pr(mergeable=False))
    original = api.request
    failed = False

    def response_lost(method, path, payload=None):
        nonlocal failed
        result = original(method, path, payload)
        if method == "POST" and path.endswith("/issues") and not failed:
            failed = True
            raise C.ConflictError("이슈 생성 응답이 유실됐다.")
        return result

    monkeypatch.setattr(api, "request", response_lost)
    with pytest.raises(C.ConflictError):
        C.sync_pr(api, REPO, NUMBER)
    C.sync_pr(api, REPO, NUMBER)
    assert len(api.issues) == 1
    assert len(C._occurrences(events(api))) == 1


def test_missing_conflict_sha_fails_before_any_write():
    api = FakeAPI(pr(mergeable=False))
    api.pull["base"]["sha"] = ""
    with pytest.raises(C.ConflictError, match="base/head SHA"):
        C.sync_pr(api, REPO, NUMBER)
    assert not api.writes


def test_final_issue_close_failure_can_retry_without_duplicate_reports():
    api, _ = resolved()
    api.pull.update(state="closed", merged=True, mergeable=None)
    api.fail_once = lambda method, path, payload: method == "PATCH" and payload.get("state") == "closed"
    with pytest.raises(C.ConflictError):
        C.sync_pr(api, REPO, NUMBER)
    C.sync_pr(api, REPO, NUMBER)
    assert api.issues[0]["state_reason"] == "completed"
    assert len([event for event in events(api) if event["kind"] == "report"]) == 1
    assert len([event for event in events(api) if event["kind"] == "completed"]) == 1


def test_comment_has_readable_summary_and_collapsed_machine_payload():
    api, occurrence = detected()
    comment = api.comments[90][0]["body"]
    assert comment.startswith(C.EVENT_MARKER + "\n")
    assert "충돌 발생: 자동 감지" in comment
    assert f"발생 ID: `{occurrence}`" in comment
    assert f"당시 base: `dev` / `{BASE}`" in comment
    assert f"당시 head: `feat/test` / `{HEAD}`" in comment
    assert "<details>\n<summary>자동화용 기록</summary>\n\n```json" in comment
    assert comment.endswith("</details>")
    api.pull["mergeable"] = True
    api.pull["head"]["sha"] = RESOLVED
    api.pull["body"] = body(conflict=True, occurrence=occurrence)
    api.relation(RESOLVED, HEAD, "behind", HEAD)
    C.sync_pr(api, REPO, NUMBER)
    report_comment = api.comments[90][-1]["body"]
    assert "확인 결과: **검증 성공**" in report_comment
    assert all(f"#### {title}" in report_comment for title in C.FIELDS)
    assert "8 passed" in report_comment
    api.pull.update(state="closed", merged=True, mergeable=None)
    C.sync_pr(api, REPO, NUMBER)
    assert "충돌 추적 종료: 병합 완료" in api.comments[90][-1]["body"]


def test_failed_report_and_cancelled_summary_remain_distinct_and_json_parses():
    api, occurrence = detected()
    api.pull["mergeable"] = True
    api.pull["body"] = body(conflict=True, issue=91, occurrence=occurrence).replace(
        "먼저 병합된 계약을 보존하고 후속 호출부를 맞췄다.",
        "원인 자료:\n```json\n{\"source\": \"example\"}\n```\n선행 계약에 맞췄다.")
    C.sync_pr(api, REPO, NUMBER)
    report = [event for event in events(api) if event["kind"] == "report"][-1]
    assert report["verified"] is False
    comment = api.comments[90][-1]["body"]
    assert "확인 결과: **검증 실패·미확인**" in comment
    assert "이 PR의 봇 이슈 #90" in comment
    api.pull.update(state="closed", merged=False, mergeable=None)
    C.sync_pr(api, REPO, NUMBER)
    assert "충돌 추적 종료: 미병합 취소" in api.comments[90][-1]["body"]
    assert events(api)[-1]["kind"] == "cancelled"


def test_cancelled_pr_preserves_valid_report_without_claiming_completion():
    api, occurrence = resolved()
    api.pull.update(state="closed", merged=False, mergeable=None)
    result = C.sync_pr(api, REPO, NUMBER)
    assert result.outcome == "cancelled" and not result.errors
    report = [event for event in events(api) if event["kind"] == "report"][-1]
    assert report["verified"] and report["occurrence_id"] == occurrence
    assert report["fields"]["충돌 파일·원인"]
    assert report["fields"]["해결 방법·선택 이유"]
    assert report["fields"]["검사 명령·결과"]
    assert api.issues[0]["state_reason"] == "not_planned"
    assert not any(event["kind"] == "completed" for event in events(api))
    C.sync_pr(api, REPO, NUMBER)
    assert len([event for event in events(api) if event["kind"] == "report"]) == 1


def test_cancelled_pr_preserves_partial_report_and_validation_errors():
    api, _ = detected()
    api.pull.update(state="closed", merged=False, mergeable=None, body=(
        "## 충돌 해결 기록\n- [x] 충돌 있음\n"
        "### 충돌 파일·원인\nsrc/contracts/scene.py의 필드명이 서로 달랐다.\n"
        "### 해결 방법·선택 이유\n선행 계약에 호출부를 맞추는 중에 작업이 취소됐다.\n"
    ))
    result = C.sync_pr(api, REPO, NUMBER)
    assert result.outcome == "cancelled" and not result.errors
    report = [event for event in events(api) if event["kind"] == "report"][-1]
    assert report["verified"] is False and report["validation_errors"]
    assert "필드명" in report["fields"]["충돌 파일·원인"]
    assert api.issues[0]["state_reason"] == "not_planned"


def test_cancelled_pr_keeps_report_when_commit_verification_is_unavailable():
    api, _ = resolved()
    api.pull.update(state="closed", merged=False, mergeable=None)
    api.fail_once = lambda method, path, payload: method == "GET" and "/commits/" in path
    result = C.sync_pr(api, REPO, NUMBER)
    assert result.outcome == "cancelled" and not result.errors
    report = [event for event in events(api) if event["kind"] == "report"][-1]
    assert report["verified"] is False
    assert any("HTTP 403" in error for error in report["validation_errors"])
    assert api.issues[0]["state_reason"] == "not_planned"
