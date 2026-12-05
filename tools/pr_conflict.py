#!/usr/bin/env python3
"""Track PR conflicts without running code from the PR.

IN    GitHub REST API, PR body, GITHUB_EVENT_PATH
OUT   sync: one bot-owned issue and append-only event comments; check: no writes
PARAM GITHUB_REPOSITORY, GITHUB_TOKEN, optional --repo / --pr / --event-file
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

BOT = "github-actions[bot]"
ISSUE_MARKER = "fire-lane:pr-conflict:v1"
EVENT_MARKER = "<!-- fire-lane:pr-conflict-event:v1 -->"
SECTION = "충돌 해결 기록"
FIELDS = (
    "충돌 파일·원인", "해결 방법·선택 이유", "해결 커밋",
    "검사 명령·결과", "충돌 이슈·발생 ID",
)
SHA = re.compile(r"\b[0-9a-fA-F]{7,40}\b")
FULL_SHA = re.compile(r"[0-9a-f]{40}")
OCCURRENCE_ID = re.compile(r"\bC-[0-9a-f]{16}\b")


class ConflictError(RuntimeError):
    """A fail-closed API, history or report error with no credential detail."""


class _NotFound(ConflictError):
    """This repository has no accessible object at the requested GitHub path."""


@dataclass
class ConflictReport:
    conflicted: bool
    fields: dict[str, str] = field(default_factory=dict)
    commit: str = ""


@dataclass
class SyncResult:
    pr: int
    issue: int | None = None
    occurrence: str | None = None
    errors: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    outcome: str = "unchanged"


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # Never forward the Authorization header to a redirect destination.
        return None


class GitHubAPI:
    def __init__(self, token: str, *, opener=None, sleep=time.sleep):
        if not token:
            raise ConflictError("GITHUB_TOKEN이 필요하다.")
        self._token = token
        self._open = opener or urllib.request.build_opener(_NoRedirect()).open
        self.sleep = sleep

    def request(self, method: str, path: str, payload=None) -> Any:
        if not path.startswith("/repos/") or "://" in path:
            raise ConflictError("GitHub API 경로가 올바르지 않다.")
        data = None if payload is None else json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            "https://api.github.com" + path, data=data, method=method,
            headers={
                "Accept": "application/vnd.github+json",
                "Authorization": "Bearer " + self._token,
                "X-GitHub-Api-Version": "2022-11-28",
                "Content-Type": "application/json",
                "User-Agent": "fire-lane-pr-conflict",
            },
        )
        try:
            with self._open(req, timeout=30) as response:
                return json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            # API response bodies may contain user input: do not print them.
            error = _NotFound if exc.code == 404 else ConflictError
            raise error(f"GitHub API {method} 요청 실패: HTTP {exc.code}") from None
        except (urllib.error.URLError, OSError, ValueError):
            raise ConflictError(f"GitHub API {method} 응답을 확인할 수 없다.") from None


def _clean(body: str) -> str:
    return re.sub(r"<!--.*?-->", "", body or "", flags=re.S)


def _headings(text: str, level: int):
    """Recognize headings outside fenced code; retain code as field content."""
    offset = 0
    fence = ""
    for line in text.splitlines(keepends=True):
        fence_match = re.match(r"^\s*(`{3,}|~{3,})", line)
        if fence_match:
            token = fence_match.group(1)
            if not fence:
                fence = token[0]
            elif token[0] == fence:
                fence = ""
        elif not fence:
            match = re.match(rf"^{'#' * level}\s+(.+?)\s*$", line)
            if match:
                yield match.group(1), offset, offset + len(line)
        offset += len(line)


def _substantive(value: str) -> bool:
    value = re.sub(r"<[^>]*>", "", value)
    value = re.sub(r"[`*_\[\]{}]", "", value).strip()
    value = re.sub(r"^\s*[-+>]\s*", "", value, flags=re.M).strip()
    if not re.search(r"[\w가-힣]", value):
        return False
    if re.match(r"^(?:TODO|TBD|placeholder)(?:\s*[:：-].*)?$|^(?:예시|예\s*[:)])", value, re.I):
        return False
    return not re.fullmatch(
        r"(?:<[^>]+>|TODO|TBD|N/?A|없음|미정|작성(?:해\s*주세요)?|"
        r"여기에.*|placeholder|예시|해결\s*커밋\s*SHA|"
        r"충돌\s*파일\s*경로와\s*원인|검사\s*명령과\s*결과)[.!\s]*",
        value, flags=re.I,
    )


def _parse(body: str, *, require_occurrence: bool = True) -> tuple[ConflictReport | None, list[str]]:
    body = _clean(body)
    headings = list(_headings(body, 2))
    selected = [(i, item) for i, item in enumerate(headings) if item[0] == SECTION]
    if len(selected) != 1:
        return None, [f"`## {SECTION}` 절을 정확히 하나 작성한다."]
    index, (_, _, start) = selected[0]
    end = headings[index + 1][1] if index + 1 < len(headings) else len(body)
    section = re.split(r"^---\s*$", body[start:end], maxsplit=1, flags=re.M)[0]
    visible = []
    fence = ""
    for line in section.splitlines():
        match = re.match(r"^\s*(`{3,}|~{3,})", line)
        if match:
            token = match.group(1)[0]
            fence = "" if token == fence else token if not fence else fence
        elif not fence:
            visible.append(line)
    choices = re.findall(r"^\s*-\s*\[[xX]\]\s*(충돌 없음|충돌 있음)\s*$", "\n".join(visible), re.M)
    if len(choices) != 1:
        return None, ["충돌 없음 / 충돌 있음 중 정확히 하나를 체크한다."]
    report = ConflictReport(choices[0] == "충돌 있음")
    if not report.conflicted:
        return report, []
    headings = list(_headings(section, 3))
    errors = []
    for title in FIELDS:
        matches = [(i, item) for i, item in enumerate(headings) if item[0] == title]
        if title == "충돌 이슈·발생 ID" and not require_occurrence:
            # Before trusted installation no bot can issue an occurrence ID.
            # All human resolution evidence remains required during bootstrap.
            continue
        if len(matches) != 1:
            errors.append(f"`### {title}`을 정확히 하나 작성한다.")
            continue
        index, (_, _, start) = matches[0]
        end = headings[index + 1][1] if index + 1 < len(headings) else len(section)
        value = section[start:end].strip()
        report.fields[title] = value
        if not _substantive(value):
            errors.append(f"`{title}`이 비어 있거나 안내문만 남아 있다.")
    commits = set(SHA.findall(report.fields.get("해결 커밋", "")))
    if len(commits) != 1:
        errors.append("해결 커밋에는 실제 Git SHA 하나를 적는다.")
    else:
        report.commit = commits.pop().lower()
    return report, errors


def validate_conflict_report(body: str, *, require_occurrence: bool = True) -> list[str]:
    """Pure shape validation; remote issue/commit checks belong to check_pr."""
    return _parse(body, require_occurrence=require_occurrence)[1]


def parse_conflict_report(body: str) -> ConflictReport:
    report, errors = _parse(body)
    if errors or report is None:
        raise ConflictError("\n".join(errors))
    return report


def _repo(repo: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo):
        raise ConflictError("저장소는 owner/repo 형식이어야 한다.")
    return "/repos/" + repo


def recording_is_installed(api, repo: str) -> bool:
    """Confirm trusted installation from a complete default-branch tree.

    API errors, inaccessible repositories and truncated listings are not proof
    of absence. A successful complete tree must contain both runtime files.
    """
    path = _repo(repo)
    repository = api.request("GET", path)
    if (not isinstance(repository, dict) or repository.get("full_name") != repo
            or not isinstance(repository.get("default_branch"), str)
            or not repository["default_branch"]):
        raise ConflictError("기본 브랜치 정보를 확인할 수 없다.")
    branch = urllib.parse.quote(repository["default_branch"], safe="")
    tree = api.request("GET", f"{path}/git/trees/{branch}?recursive=1")
    if (not isinstance(tree, dict) or tree.get("truncated") is not False
            or not isinstance(tree.get("tree"), list)
            or any(not isinstance(item, dict) or not isinstance(item.get("path"), str)
                   or item.get("type") not in {"blob", "tree", "commit"}
                   for item in tree["tree"])):
        raise ConflictError("기본 브랜치 파일 목록을 완전히 확인할 수 없다.")
    files = {item["path"] for item in tree["tree"] if item["type"] == "blob"}
    return {"tools/pr_conflict.py", ".github/workflows/pr-conflict.yml"} <= files


def _bot(item: dict) -> bool:
    user = item.get("user") or {}
    return user.get("login") == BOT and user.get("type") == "Bot"


def _marker(repo: str, number: int) -> str:
    return f"<!-- {ISSUE_MARKER} repo={repo} pr={number} -->"


def _pages(api, path: str) -> list[dict]:
    records = []
    separator = "&" if "?" in path else "?"
    for page in range(1, 101):
        batch = api.request("GET", f"{path}{separator}per_page=100&page={page}")
        if not isinstance(batch, list):
            raise ConflictError("GitHub 목록 응답을 확인할 수 없다.")
        records.extend(batch)
        if len(batch) < 100:
            return records
    raise ConflictError("GitHub 이력 목록이 너무 커 완전히 확인하지 못했다.")


def _find_issue(api, repo: str, number: int) -> dict | None:
    marker = _marker(repo, number)
    found = []
    for item in _pages(api, _repo(repo) + "/issues?state=all"):
        if "pull_request" in item or not _bot(item):
            continue
        if marker in (item.get("body") or ""):
            found.append(item)
            continue
        # An issue body can be edited. Its bot occurrence comments independently
        # identify the PR, including when the issue is already closed.
        history = _history(api, repo, item)
        if any(event.get("repo") == repo and event.get("pr") == number
               for event in _occurrences(history)):
            found.append(item)
    if len(found) > 1:
        raise ConflictError("같은 PR의 봇 충돌 이슈가 여러 개다. 중복 이력을 먼저 확인한다.")
    return found[0] if found else None


def _history(api, repo: str, issue: dict | None) -> list[dict]:
    if not issue:
        return []
    events = []
    for comment in _pages(api, f"{_repo(repo)}/issues/{issue['number']}/comments"):
        body = comment.get("body") or ""
        if not _bot(comment) or not body.startswith(EVENT_MARKER + "\n"):
            continue
        matches = list(re.finditer(r"```json\n(.*?)\n```", body, re.S))
        try:
            # Human report fields may themselves contain a JSON command example.
            # The automation payload is always the final JSON block we append.
            event = json.loads(matches[-1].group(1)) if matches else None
        except (ValueError, TypeError):
            event = None
        if not isinstance(event, dict) or event.get("schema") != 1:
            raise ConflictError("봇 충돌 이력 JSON이 손상돼 확인할 수 없다.")
        if event.get("kind") not in {"occurrence", "report", "cancelled", "completed"}:
            raise ConflictError("알 수 없는 봇 충돌 이력이다.")
        if event["kind"] == "occurrence":
            if (not OCCURRENCE_ID.fullmatch(str(event.get("id", "")))
                    or event.get("source") not in {"github_mergeable_false", "manual_report"}
                    or event.get("repo") != repo or not isinstance(event.get("pr"), int)):
                raise ConflictError("충돌 발생 ID 또는 출처가 올바르지 않다.")
            if event["source"] == "github_mergeable_false" and any(
                not FULL_SHA.fullmatch(str(event.get(key, ""))) for key in ("base_sha", "head_sha")
            ):
                raise ConflictError("자동 감지 당시 SHA가 없어 충돌 이력을 확인할 수 없다.")
        events.append(event)
    return events


def _pr(api, repo: str, number: int) -> dict:
    if number < 1:
        raise ConflictError("PR 번호는 양수여야 한다.")
    path = f"{_repo(repo)}/pulls/{number}"
    for attempt in range(3):
        pr = api.request("GET", path)
        if not isinstance(pr, dict) or pr.get("number") != number:
            raise ConflictError("PR 응답을 확인할 수 없다.")
        if pr.get("state") == "closed" or isinstance(pr.get("mergeable"), bool):
            return pr
        if attempt < 2:
            api.sleep(attempt + 1)
    raise ConflictError("PR mergeable 상태가 미확인(null)이다. 잠시 후 다시 검사한다.")


def _occurrences(history: list[dict]) -> list[dict]:
    return [event for event in history if event["kind"] == "occurrence"]


def _comparison(api, repo: str, base: str, head: str) -> dict:
    result = api.request("GET", f"{_repo(repo)}/compare/{base}...{head}")
    if (not isinstance(result, dict)
            or result.get("status") not in {"ahead", "behind", "identical", "diverged"}
            or (result.get("base_commit") or {}).get("sha") != base
            or not FULL_SHA.fullmatch(str((result.get("merge_base_commit") or {}).get("sha", "")))):
        raise ConflictError("GitHub compare 응답으로 커밋 계보를 확인할 수 없다.")
    return result


def _remote_errors(api, repo: str, pr: dict, report: ConflictReport | None,
                   issue: dict | None, history: list[dict], shape_errors: list[str]) -> list[str]:
    errors = list(shape_errors)
    occurrences = _occurrences(history)
    if any(event["pr"] != pr["number"] for event in occurrences):
        raise ConflictError("이슈의 발생 댓글이 다른 PR을 가리킨다. 이력을 확인한다.")
    if pr.get("state") == "open" and pr.get("mergeable") is False:
        errors.append("현재 PR에 실제 병합 충돌이 남아 있다.")
    if report is None:
        return errors
    if not report.conflicted:
        if occurrences or issue:
            errors.append("충돌 이력이 있다. 충돌 있음으로 최신 발생의 해결 기록을 작성한다.")
        return errors
    if not issue or not occurrences:
        errors.append("봇 충돌 이슈·발생 ID가 아직 없다. sync 후 이슈와 발생 ID를 작성한다.")
        return errors
    latest = occurrences[-1]
    references = report.fields.get("충돌 이슈·발생 ID", "")
    pattern = rf"https://github\.com/{re.escape(repo)}/issues/(\d+)\b|(?<![\w/])#(\d+)\b"
    numbers = {int(a or b) for a, b in re.findall(pattern, references)}
    if numbers != {issue["number"]}:
        errors.append(f"충돌 이슈에는 이 PR의 봇 이슈 #{issue['number']}만 연결한다.")
    if set(OCCURRENCE_ID.findall(references)) != {latest["id"]}:
        errors.append(f"최신 충돌 발생 ID {latest['id']}를 작성한다. 옛 회차 기록을 재사용하지 않는다.")
    if errors:
        return errors
    head = pr.get("head") or {}
    if (head.get("repo") or {}).get("full_name") != repo:
        return ["fork PR의 해결 커밋 계보를 확인할 수 없어 통과시키지 않는다."]
    head_sha = head.get("sha", "")
    if not FULL_SHA.fullmatch(str(head_sha)):
        return ["현재 PR head SHA를 확인할 수 없다."]
    commit = api.request("GET", f"{_repo(repo)}/commits/{report.commit}")
    resolved = commit.get("sha", "") if isinstance(commit, dict) else ""
    if not FULL_SHA.fullmatch(str(resolved)) or not resolved.startswith(report.commit):
        return ["해결 커밋이 실제 GitHub 커밋인지 확인할 수 없다."]
    relation = _comparison(api, repo, resolved, head_sha)
    if (relation["status"] not in {"ahead", "identical"}
            or relation["merge_base_commit"]["sha"] != resolved):
        return ["해결 커밋이 현재 PR head의 실제 조상이 아니다."]
    previous = [event for event in history if event["kind"] == "report"
                and event.get("occurrence_id") != latest["id"]]
    if any(event.get("resolved_sha") == resolved for event in previous):
        return ["이전 충돌 회차의 해결 커밋을 재사용했다. 이번 충돌의 해결 커밋을 작성한다."]
    if latest["source"] == "github_mergeable_false":
        relation = _comparison(api, repo, resolved, latest["head_sha"])
        if relation["status"] in {"ahead", "identical"}:
            return ["해결 커밋은 충돌 감지 당시 head에 이미 포함돼 있었다. 새 해결 커밋이 필요하다."]
    report.commit = resolved
    return []


def check_pr(api, repo: str, number: int, *, body: str | None = None) -> list[str]:
    """Read-only current-body, latest-occurrence and commit ancestry checks."""
    pr = _pr(api, repo, number)
    issue = _find_issue(api, repo, number)
    history = _history(api, repo, issue)
    report, errors = _parse(pr.get("body") or "" if body is None else body)
    return _remote_errors(api, repo, pr, report, issue, history, errors)


def _code(value: Any) -> str:
    value = str(value) if value is not None else "미확인"
    fence = "`" * (max((len(match) for match in re.findall(r"`+", value)), default=0) + 1)
    padding = " " if "`" in value else ""
    return fence + padding + value + padding + fence


def _event_markdown(event: dict) -> str:
    kind = event["kind"]
    occurrence = event.get("id") if kind == "occurrence" else event.get("occurrence_id")
    lines = [f"- 발생 ID: {_code(occurrence)}"]
    if kind == "occurrence":
        if event["source"] == "github_mergeable_false":
            title = "### 충돌 발생: 자동 감지"
            lines.extend([
                "- 감지 근거: GitHub가 병합 충돌을 확인함 (`mergeable=false`).",
                f"- 당시 base: {_code(event.get('base_branch'))} / {_code(event.get('base_sha'))}",
                f"- 당시 head: {_code(event.get('head_branch'))} / {_code(event.get('head_sha'))}",
            ])
        else:
            title = "### 충돌 발생: 수동 신고"
            lines.extend([
                "- 자동 감지 전에 로컬에서 해결한 충돌을 PR 작성자가 신고함.",
                "- 실제 충돌 당시 base·head 브랜치·SHA와 원인은 미확인.",
                f"- 신고 확인 시점 base 브랜치: {_code(event.get('base_branch'))}",
                f"- 신고 확인 시점 head: {_code(event.get('head_branch'))} / "
                f"{_code(event.get('observed_head_sha'))}",
            ])
        lines.append("- 실제 충돌 파일·원인, 해결 방법과 검사는 PR의 충돌 해결 기록에 작성한다.")
    elif kind == "report":
        title = "### 충돌 해결 기록"
        if event.get("verified"):
            lines.append("- 확인 결과: **검증 성공** (형식·이슈·최신 발생 ID·해결 커밋 계보 확인).")
            lines.append("- 검사 결과는 작성자가 남긴 기록이며 실제 검사 실행은 해당 CI·로그로 확인한다.")
        else:
            lines.append("- 확인 결과: **검증 실패·미확인**. 아래 사유를 보완한 뒤 다시 확인한다.")
            lines.extend(f"  - {error}" for error in event.get("validation_errors", []))
        for title_field in FIELDS:
            lines.extend(["", f"#### {title_field}", "", event.get("fields", {}).get(title_field, "미기록")])
    elif kind == "completed":
        title = "### 충돌 추적 종료: 병합 완료"
        lines.extend([
            "- 최신 해결 기록의 검증과 PR 병합을 확인해 이슈를 완료 처리한다.",
            f"- 해결 커밋: {_code(event.get('resolved_sha'))}",
            f"- 병합 커밋: {_code(event.get('merge_commit_sha'))}",
        ])
    else:
        title = "### 충돌 추적 종료: 미병합 취소"
        lines.extend([
            "- PR이 병합되지 않고 닫혀 작업 취소(`not_planned`)로 처리한다.",
            "- 종료 구분: 충돌 해결 완료 미확인.",
            f"- 종료 시점 head: {_code(event.get('head_sha'))}",
        ])
    return title + "\n\n" + "\n".join(lines)


def _append(api, repo: str, issue: dict, event: dict, history: list[dict]) -> None:
    comparable = {key: value for key, value in event.items() if key != "at"}
    if any({key: value for key, value in old.items() if key != "at"} == comparable
           for old in history):
        return
    event = dict(event, at=datetime.now(UTC).isoformat())
    body = (EVENT_MARKER + "\n\n" + _event_markdown(event) +
            "\n\n<details>\n<summary>자동화용 기록</summary>\n\n```json\n" +
            json.dumps(event, ensure_ascii=False, indent=2) + "\n```\n\n</details>")
    if len(body) > 60000:
        raise ConflictError("충돌 기록이 너무 길다. 필요한 원인·방법·검사 근거로 줄인다.")
    api.request("POST", f"{_repo(repo)}/issues/{issue['number']}/comments", {"body": body})
    history.append(event)


def _issue(api, repo: str, number: int, issue: dict | None) -> dict:
    if issue:
        return issue
    issue = api.request("POST", _repo(repo) + "/issues", {
        "title": f"[충돌] PR #{number} 해결 기록",
        "body": _marker(repo, number) + "\n\n"
        f"PR: https://github.com/{repo}/pull/{number}\n\n"
        "후속 작업자가 먼저 병합된 변경을 기준으로 충돌을 조정한다. "
        "실제 충돌 파일은 GitHub mergeable API가 제공하지 않으므로 PR 본문에 직접 적는다.\n"
        "발생·해결 기록은 봇 댓글에 보존한다. 병합 가능 여부와 해결 기록 완료는 구분한다.",
    })
    if not isinstance(issue, dict) or not _bot(issue) or not issue.get("number"):
        raise ConflictError("생성한 봇 이슈를 확인할 수 없다. 원격 결과를 먼저 확인한다.")
    return issue


def _assign(api, repo: str, issue: dict, pr: dict) -> str | None:
    author = (pr.get("user") or {}).get("login", "")
    if not re.fullmatch(r"[A-Za-z0-9-]+", author):
        return "담당 배정 확인 불가: PR 작성자가 자동 배정 가능한 사용자 계정인지 확인한다."
    assignees = [user.get("login") for user in issue.get("assignees", []) if user.get("login")]
    if author in assignees:
        return None
    try:
        updated = api.request("PATCH", f"{_repo(repo)}/issues/{issue['number']}", {
            "assignees": [*assignees, author],
        })
        if author not in {user.get("login") for user in updated.get("assignees", [])}:
            return "담당 배정 확인 불가: API 응답의 Assignees에 PR 작성자가 없다. 직접 확인한다."
    except ConflictError as exc:
        return f"담당 배정 확인 불가: {exc}. 이슈 기록은 보존됐으므로 Assignees를 직접 확인한다."
    return None


def _affected_by_branch(repo: str, pr: dict, branch: str) -> bool:
    head = pr.get("head") or {}
    return (not branch or (pr.get("base") or {}).get("ref") == branch or
            (head.get("ref") == branch and (head.get("repo") or {}).get("full_name") == repo))


class _ActiveSweep:
    """One shared index for automatic reconciliation. Explicit audits still cover all history."""

    def __init__(self, api, repo: str, branch: str = ""):
        self.api, self.repo = api, repo
        self.since = None
        self.open = self._index("open")
        self.closed = None
        pulls = _pages(api, _repo(repo) + "/pulls?state=open")
        selected = [pr for pr in pulls if _supported_base(repo, pr) and _affected_by_branch(repo, pr, branch)]
        self.numbers = sorted(set(self.open) | {pr["number"] for pr in selected})
        # Any previous tracking issue for these PRs must have been created after
        # the PR opened. Include that second for GitHub's exclusive "since" filter.
        if selected and all(pr.get("created_at") for pr in selected):
            first = min(datetime.fromisoformat(pr["created_at"]) for pr in selected)
            self.since = (first - timedelta(seconds=1)).isoformat()

    def _index(self, state: str):
        query = {"state": state, "creator": BOT}
        if state == "closed" and self.since:
            query["since"] = self.since
        issues = _pages(self.api, f"{_repo(self.repo)}/issues?{urllib.parse.urlencode(query)}")
        index = {}
        marker = rf"<!-- {re.escape(ISSUE_MARKER)} repo={re.escape(self.repo)} pr=(\d+) -->"
        for issue in issues:
            if "pull_request" in issue or not _bot(issue):
                continue
            history = [] if issue.get("comments") == 0 else _history(self.api, self.repo, issue)
            numbers = {int(n) for n in re.findall(marker, issue.get("body") or "")}
            numbers.update(event["pr"] for event in _occurrences(history))
            if len(numbers) > 1:
                raise ConflictError("봇 이슈의 충돌 기록이 여러 PR을 가리킨다.")
            for number in numbers:
                if number in index:
                    raise ConflictError("같은 PR의 봇 충돌 이슈가 여러 개다.")
                index[number] = (issue, history)
        return index

    def tracking(self, number: int):
        if number in self.open:
            return self.open[number]
        if self.closed is None:
            closed = self._index("closed")
            if self.open.keys() & closed.keys():
                raise ConflictError("같은 PR의 열린 봇 충돌 이슈와 닫힌 이슈가 중복된다.")
            self.closed = closed
        return self.closed.get(number, (None, []))


def sync_pr(api, repo: str, number: int, *, workflow_run: dict | None = None,
            sweep: _ActiveSweep | None = None) -> SyncResult:
    """The only public operation that writes issues/comments; serialize in workflow."""
    pr = _pr(api, repo, number)
    if workflow_run is not None and not _matches_run_pr(repo, workflow_run, pr):
        return SyncResult(number, outcome="skipped_stale")
    report, shape_errors = _parse(pr.get("body") or "")
    reported = report is not None and report.conflicted
    actual = pr.get("state") == "open" and pr.get("mergeable") is False
    if sweep is None:
        issue = _find_issue(api, repo, number)
        history = _history(api, repo, issue)
    else:
        if number not in sweep.open and (pr.get("state") != "open" or not _supported_base(repo, pr)
                                        or not (actual or reported)):
            return SyncResult(number)
        issue, history = sweep.tracking(number)
    occurrences = _occurrences(history)
    manual = reported and not occurrences
    result = SyncResult(number, issue["number"] if issue else None)
    if actual or manual:
        head = (pr.get("head") or {}).get("sha", "")
        base = (pr.get("base") or {}).get("sha", "")
        if actual and any(not FULL_SHA.fullmatch(str(sha)) for sha in (base, head)):
            raise ConflictError("충돌 감지 당시 base/head SHA를 확인할 수 없다.")
        if manual and not FULL_SHA.fullmatch(str(head)):
            raise ConflictError("수동 충돌 신고 시점의 PR head SHA를 확인할 수 없다.")
        issue = _issue(api, repo, number, issue)
        result.issue = issue["number"]
        source = "github_mergeable_false" if actual else "manual_report"
        # Manual reports cannot reconstruct the SHAs at the earlier local conflict.
        material = f"{repo}:{number}:{source}:{base}:{head}:{len(occurrences) + 1}"
        digest = hashlib.sha256(material.encode()).hexdigest()[:16]
        previous = occurrences[-1] if occurrences else None
        resolved_previous = previous and any(
            event.get("occurrence_id") == previous["id"]
            and (event["kind"] in {"completed", "cancelled"}
                 or (event["kind"] == "report" and event.get("verified") is True))
            for event in history
        )
        occurrence = previous if actual and previous and not resolved_previous and (
            previous.get("source") == source and previous.get("base_sha") == base
            and previous.get("head_sha") == head
        ) else None
        if occurrence is None:
            occurrence = {
                "schema": 1, "kind": "occurrence", "repo": repo, "pr": number,
                "id": "C-" + digest, "source": source,
                "base_sha": base if actual else None, "head_sha": head if actual else None,
                "base_branch": (pr.get("base") or {}).get("ref"),
                "head_branch": (pr.get("head") or {}).get("ref"),
                "observed_head_sha": head,
                "note": "GitHub mergeable=false 확인" if actual else
                        "자동 감지 전 로컬 충돌을 사람이 신고함. 당시 SHA와 원인은 미확인.",
            }
            _append(api, repo, issue, occurrence, history)
        result.occurrence = occurrence["id"]
        result.outcome = "conflict-recorded" if actual else "manual-conflict-recorded"
    elif occurrences:
        result.occurrence = occurrences[-1]["id"]

    if pr.get("state") == "closed" and not pr.get("merged"):
        if issue:
            # Cancelling the PR does not discard work already described by its
            # author. Preserve even a partial report, with its validation state,
            # while keeping cancellation independent of missing report fields.
            if report and report.conflicted and any(
                _substantive(value) for value in report.fields.values()
            ):
                try:
                    report_errors = _remote_errors(api, repo, pr, report, issue, history, shape_errors)
                except ConflictError as exc:
                    report_errors = [str(exc)]
                _append(api, repo, issue, {
                    "schema": 1, "kind": "report", "repo": repo, "pr": number,
                    "occurrence_id": result.occurrence,
                    "resolved_sha": report.commit if not report_errors else None,
                    "recorded_head_sha": (pr.get("head") or {}).get("sha"),
                    "fields": report.fields, "verified": not report_errors,
                    "validation_errors": report_errors,
                }, history)
            _append(api, repo, issue, {
                "schema": 1, "kind": "cancelled", "repo": repo, "pr": number,
                "occurrence_id": result.occurrence,
                "head_sha": (pr.get("head") or {}).get("sha"),
                "reason": "PR이 병합되지 않고 종료됨. 충돌 해결 완료가 아니라 작업 취소.",
            }, history)
            if issue.get("state") != "closed" or issue.get("state_reason") != "not_planned":
                api.request("PATCH", f"{_repo(repo)}/issues/{issue['number']}", {
                    "state": "closed", "state_reason": "not_planned",
                })
            result.outcome = "cancelled"
        return result

    if issue and pr.get("state") == "open":
        if issue.get("state") == "closed":
            api.request("PATCH", f"{_repo(repo)}/issues/{issue['number']}", {"state": "open"})
            issue = dict(issue, state="open")
        warning = _assign(api, repo, issue, pr)
        if warning:
            result.warnings.append(warning)
    errors = _remote_errors(api, repo, pr, report, issue, history, shape_errors)
    result.errors = errors
    if issue and report and report.conflicted and not shape_errors:
        _append(api, repo, issue, {
            "schema": 1, "kind": "report", "repo": repo, "pr": number,
            "occurrence_id": result.occurrence,
            "resolved_sha": report.commit if not errors else None,
            "recorded_head_sha": (pr.get("head") or {}).get("sha"),
            "fields": report.fields, "verified": not errors, "validation_errors": errors,
        }, history)
    if issue and report and report.conflicted and not errors:
        result.outcome = "resolution-recorded"
        if pr.get("merged"):
            _append(api, repo, issue, {
                "schema": 1, "kind": "completed", "repo": repo, "pr": number,
                "occurrence_id": result.occurrence,
                "resolved_sha": report.commit, "merge_commit_sha": pr.get("merge_commit_sha"),
                "reason": "유효한 최신 충돌 해결 기록과 PR 병합을 확인함.",
            }, history)
            if issue.get("state") != "closed" or issue.get("state_reason") != "completed":
                api.request("PATCH", f"{_repo(repo)}/issues/{issue['number']}", {
                    "state": "closed", "state_reason": "completed",
                })
            result.outcome = "completed"
    elif issue and pr.get("merged") and errors and issue.get("state") == "closed":
        # A manually closed issue must not masquerade as verified completion.
        api.request("PATCH", f"{_repo(repo)}/issues/{issue['number']}", {"state": "open"})
        result.outcome = "missing-resolution-record"
    if sweep is not None and result.outcome == "conflict-recorded":
        # The monitor recorded this open conflict successfully. Its PR check
        # still reports the pending resolution, and errors on final verification stand.
        result.warnings.extend(result.errors)
        result.errors = []
    return result


def _supported_base(repo: str, pr: dict) -> bool:
    base = pr.get("base") or {}
    target = base.get("ref") or ""
    return (base.get("repo") or {}).get("full_name") == repo and (
        target in {"main", "dev"} or target.startswith(("part/", "feat/")))


def _run_checks_pr_head(run: dict, pr: dict) -> bool:
    """The run checked this PR's own branch: same source repo and branch, at its head or merge ref."""
    head = pr.get("head") or {}
    same_source = ((head.get("repo") or {}).get("full_name") == run["head_repository"]["full_name"]
                   and head.get("ref") == run["head_branch"])
    return same_source and run["head_sha"] in (head.get("sha"), pr.get("merge_commit_sha"))


def _matches_run_pr(repo: str, run: dict, pr: dict) -> bool:
    if not _supported_base(repo, pr):
        return False
    target = pr["base"]["ref"]
    if run.get("pull_requests") and not any(
        isinstance(row, dict) and row.get("number") == pr.get("number")
        and (row.get("base") or {}).get("ref", target) == target
        for row in run["pull_requests"]
    ):
        return False
    if _run_checks_pr_head(run, pr):
        return True
    # After a merge, GitHub can identify the merged base commit instead of the head.
    return (pr.get("state") == "closed" and bool(pr.get("merged") or pr.get("merged_at"))
            and run["head_sha"] == pr.get("merge_commit_sha")
            and run["head_repository"]["full_name"] == repo and run["head_branch"] == target)


def _workflow_run_numbers(api, repo: str, event: dict) -> list[int]:
    run = event["workflow_run"]
    if (event.get("action") != "requested" or not isinstance(run, dict)
            or run.get("event") != "pull_request" or run.get("path") != ".github/workflows/contract.yml"):
        return []
    if ((event.get("repository") or {}).get("full_name") != repo
            or (run.get("repository") or {}).get("full_name") != repo):
        raise ConflictError("검사 실행과 대상 저장소가 다르다.")
    head_repo = (run.get("head_repository") or {}).get("full_name")
    if (not isinstance(head_repo, str) or not isinstance(run.get("head_branch"), str)
            or not run["head_branch"] or not FULL_SHA.fullmatch(str(run.get("head_sha", "")))):
        raise ConflictError("검사 실행의 원본 저장소·브랜치·커밋을 확인할 수 없다.")
    _repo(head_repo)
    path = _repo(repo)
    linked = run.get("pull_requests")
    if not isinstance(linked, list):
        raise ConflictError("검사 실행의 연결 PR 목록을 확인할 수 없다.")
    if linked:
        matched = {}
        for row in linked:
            number = row.get("number") if isinstance(row, dict) else None
            if type(number) is not int or number <= 0:
                raise ConflictError("검사 실행에 유효한 PR 번호가 없다.")
            repo_url = f"https://api.github.com{path}"
            base_repo = (row.get("base") or {}).get("repo") or {}
            if (row.get("url", f"{repo_url}/pulls/{number}") != f"{repo_url}/pulls/{number}"
                    or base_repo.get("url", repo_url) != repo_url or base_repo.get("full_name", repo) != repo):
                raise ConflictError("검사 실행에 다른 저장소의 PR이 연결돼 있다.")
            pr = api.request("GET", f"{path}/pulls/{number}")
            if isinstance(pr, dict) and pr.get("number") == number and _matches_run_pr(repo, run, pr):
                matched[number] = pr
    else:
        # GitHub may omit linked PRs for forks. The commit endpoint may itself
        # omit an unmerged closed PR, so look up that exact source branch too.
        owner = head_repo.split("/", 1)[0]
        query = urllib.parse.urlencode({"state": "all", "head": f"{owner}:{run['head_branch']}"})
        candidates = _pages(api, f"{path}/pulls?{query}")
        try:
            candidates.extend(_pages(api, f"{path}/commits/{run['head_sha']}/pulls"))
        except _NotFound:
            # Unmerged fork commits may be absent in the base repository. Only
            # accept a PR that independently identifies that exact fork head.
            if head_repo == repo:
                raise
            candidates = [pr for pr in candidates if (pr.get("head") or {}).get("sha") == run["head_sha"]]
        matched = {pr["number"]: pr for pr in candidates if _matches_run_pr(repo, run, pr)}
    if len(matched) > 1:
        # A dev → main PR's run has the dev tip as its head, and that commit is also the
        # merge commit of the part → dev PR that produced it. Keep the PR the run checked.
        checked = {number: pr for number, pr in matched.items() if _run_checks_pr_head(run, pr)}
        if len(checked) == 1:
            matched = checked
    if len(matched) > 1:
        raise ConflictError("같은 검사 커밋에 여러 PR이 연결돼 대상을 특정할 수 없다.")
    return list(matched)


def _event_numbers(api, repo: str, event: dict, explicit: int | None) -> list[int]:
    if "workflow_run" in event:
        numbers = _workflow_run_numbers(api, repo, event)
        if explicit is not None and explicit not in numbers:
            raise ConflictError("지정한 PR이 검사 실행과 일치하지 않는다.")
        return numbers
    if explicit is not None:
        return [explicit]
    pr = event.get("pull_request") or {}
    number = pr.get("number") or event.get("number") or (event.get("inputs") or {}).get("pr_number")
    if number:
        try:
            return [int(number)]
        except (TypeError, ValueError):
            raise ConflictError("PR 번호 입력이 올바르지 않다.") from None
    ref = "" if "inputs" in event else event.get("ref", "")
    if ref and not ref.startswith("refs/heads/"):
        return []
    branch = ref.removeprefix("refs/heads/")
    pulls = _pages(api, _repo(repo) + "/pulls?state=open")
    numbers = [item["number"] for item in pulls if _affected_by_branch(repo, item, branch)]
    # Reconcile already tracked closed PRs too: a lost closed event must not
    # leave a completed/cancelled issue permanently in the wrong state.
    marker_pattern = rf"<!-- {re.escape(ISSUE_MARKER)} repo={re.escape(repo)} pr=(\d+) -->"
    for issue in _pages(api, _repo(repo) + "/issues?state=all"):
        if "pull_request" in issue or not _bot(issue):
            continue
        match = re.search(marker_pattern, issue.get("body") or "")
        if match:
            numbers.append(int(match.group(1)))
        else:
            numbers.extend(event["pr"] for event in _occurrences(_history(api, repo, issue)))
    return sorted(set(numbers))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("sync", "check"))
    parser.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY", ""))
    parser.add_argument("--pr", type=int)
    parser.add_argument("--event-file", default=os.environ.get("GITHUB_EVENT_PATH"))
    args = parser.parse_args(argv)
    try:
        _repo(args.repo)
        event = json.loads(Path(args.event_file).read_text(encoding="utf-8")) if args.event_file else {}
        if not isinstance(event, dict):
            raise ConflictError("GitHub 이벤트 JSON이 올바르지 않다.")
        event_repo = (event.get("repository") or {}).get("full_name")
        if event_repo and event_repo != args.repo:
            raise ConflictError("이벤트 저장소와 지정 저장소가 다르다.")
        api = GitHubAPI(os.environ.get("GITHUB_TOKEN", ""))
        event_name = os.environ.get("GITHUB_EVENT_NAME")
        sweep = None
        if args.command == "sync" and args.pr is None:
            if event_name == "schedule":
                sweep = _ActiveSweep(api, args.repo)
            elif event_name == "push" and event.get("ref") in {"refs/heads/main", "refs/heads/dev"}:
                sweep = _ActiveSweep(api, args.repo, event["ref"].removeprefix("refs/heads/"))
        numbers = sweep.numbers if sweep is not None else _event_numbers(api, args.repo, event, args.pr)
        if "workflow_run" in event and not numbers:
            print("검사 실행과 일치하는 대상 PR이 없어 기록을 건너뛴다.")
        if args.command == "check" and not numbers:
            raise ConflictError("검사할 PR 번호가 없다.")
        failed = False
        for number in numbers:
            try:
                if args.command == "sync":
                    result = sync_pr(api, args.repo, number, workflow_run=event.get("workflow_run"), sweep=sweep)
                    print(f"PR #{number}: {result.outcome}, issue={result.issue}, id={result.occurrence}")
                    errors = result.errors
                    for warning in result.warnings:
                        print(warning)
                else:
                    errors = check_pr(api, args.repo, number)
                    print(f"PR #{number}: {'FAIL' if errors else 'OK'}")
                for error in errors:
                    print(error)
                failed |= bool(errors)
            except ConflictError as exc:
                print(f"PR #{number}: {exc}", file=sys.stderr)
                failed = True
        return int(failed)
    except (ConflictError, OSError, ValueError) as exc:
        # JSON/file errors are local; never include the token or API response body.
        message = str(exc) if isinstance(exc, ConflictError) else "이벤트 파일을 읽을 수 없다."
        print(message, file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
