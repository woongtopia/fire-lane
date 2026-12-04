"""충돌 감지의 이벤트·쓰기 권한과 기존 필수 검사 연결을 확인한다."""
import os
import re
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]


def workflow(name):
    return yaml.load((ROOT / ".github/workflows" / name).read_text(encoding="utf-8"),
                     Loader=yaml.BaseLoader)


def test_conflicts_are_detected_when_normal_pr_ci_cannot_run():
    doc = workflow("pr-conflict.yml")
    events = doc["on"]
    assert {"opened", "synchronize", "reopened", "edited", "closed"} <= set(
        events["pull_request_target"]["types"])
    # push는 PR base가 움직이는 main·dev만 본다. 파트 push는 열린 PR의
    # synchronize가 같은 확인을 돌리므로 중복이었다(DECISIONS §342).
    assert set(events["push"]["branches"]) == {"main", "dev"}
    record_filter = doc["jobs"]["record"]["if"]
    assert "github.event_name == 'pull_request_target'" in record_filter
    assert ("github.event.action == 'requested' && github.event.workflow_run.event == 'pull_request' && "
            "github.event.workflow_run.name == '검사' && "
            "github.event.workflow_run.path == '.github/workflows/contract.yml'") in " ".join(record_filter.split())
    assert "github.event_name == 'push'" in record_filter
    for branch in ("main", "dev"):
        assert f"github.ref == 'refs/heads/{branch}'" in record_filter
        assert f"github.base_ref == '{branch}'" in record_filter
    for prefix in ("part/", "feat/"):
        assert f"startsWith(github.base_ref, '{prefix}')" in record_filter
    inputs = events["workflow_dispatch"]["inputs"]
    assert inputs["operation"]["default"] == "conflict"
    assert set(inputs["operation"]["options"]) == {"review", "conflict", "pages", "ec2"}
    assert inputs["pr_number"]["type"] == "string"
    assert "github.event_name == 'workflow_dispatch' && inputs.operation == 'conflict'" in record_filter


def test_issue_writer_uses_trusted_code_and_minimum_permissions():
    doc = workflow("pr-conflict.yml")
    job = doc["jobs"]["record"]
    assert doc["permissions"] == {}
    assert job["permissions"] == {
        "contents": "read", "pull-requests": "read", "issues": "write"}
    checkouts = [step for step in job["steps"]
                 if step.get("uses", "").startswith("actions/checkout@")]
    assert len(checkouts) == 1
    assert checkouts[0]["with"]["ref"] == "${{ github.event.repository.default_branch }}"
    assert checkouts[0]["with"]["persist-credentials"] == "false"
    for step in job["steps"]:
        assert "github.event.pull_request" not in step.get("run", "")
        assert "github.head_ref" not in step.get("run", "")
    assert job["concurrency"] == {
        "group": "pr-conflict-record", "queue": "max", "cancel-in-progress": "false"}


def test_designated_review_uses_trusted_dev_code_for_review_events():
    doc = workflow("pr-conflict.yml")
    events = doc["on"]
    # edited/closed에서 base를 dev 밖으로 옮긴 PR도 승인 상태를 다시 평가한다.
    assert "branches" not in events["pull_request_target"]
    assert "branches-ignore" not in events["pull_request_target"]
    assert {"closed", "edited", "ready_for_review", "converted_to_draft"} <= set(
        events["pull_request_target"]["types"])
    assert {"검사", "Dev review signal"} <= set(events["workflow_run"]["workflows"])
    assert set(events["workflow_run"]["types"]) == {"requested", "completed"}
    job = doc["jobs"]["evaluate"]
    assert job["permissions"] == {"contents": "read", "pull-requests": "write", "statuses": "write"}
    assert job["concurrency"] == {"group": "dev-designated-review", "cancel-in-progress": "false"}
    condition = " ".join(job["if"].split())
    assert "github.event_name == 'pull_request_target'" in condition
    assert ("github.event.action == 'requested' && github.event.workflow_run.event == 'pull_request' && "
            "github.event.workflow_run.name == '검사' && "
            "github.event.workflow_run.path == '.github/workflows/contract.yml'") in condition
    assert ("github.event.action == 'completed' && "
            "github.event.workflow_run.event == 'pull_request_review'") in condition
    assert "inputs.operation == 'review' && github.ref == 'refs/heads/dev'" in condition
    checkout, evaluate = job["steps"]
    assert re.fullmatch(r"actions/checkout@[0-9a-f]{40}", checkout["uses"])
    assert checkout["with"] == {"ref": "refs/heads/dev", "persist-credentials": "false"}
    assert re.fullmatch(r"actions/github-script@[0-9a-f]{40}", evaluate["uses"])
    assert "require('./tools/dev_review_check.cjs')" in evaluate["with"]["script"]
    assert "await run({ github, context, core })" in evaluate["with"]["script"]


def test_review_signal_runs_without_checkout_artifacts_or_permissions():
    doc = workflow("contract.yml")
    assert doc["name"] == "검사"
    assert set(doc["on"]["pull_request_review"]["types"]) == {"submitted", "dismissed", "edited"}
    signal = doc["jobs"]["signal"]
    assert doc["permissions"] == signal["permissions"] == {}
    assert "github.event_name == 'pull_request_review'" in signal["if"]
    assert "github.event.pull_request.base.ref == 'dev'" in signal["if"]
    step, = signal["steps"]
    assert set(step) == {"run"} and step["run"].startswith("echo ")
    assert "${{" not in step["run"]


@pytest.mark.parametrize("tool_present, workflow_present", [(False, False), (True, False), (False, True), (True, True)])
def test_recording_waits_for_installation_on_the_trusted_default_branch(tmp_path, tool_present, workflow_present):
    steps = workflow("pr-conflict.yml")["jobs"]["record"]["steps"]
    installation = next(step for step in steps if step.get("id") == "installation")
    checkout = next(step for step in steps if step.get("uses", "").startswith("actions/checkout@"))
    writer = next(step for step in steps if step.get("run") == "uv run --frozen python tools/pr_conflict.py sync")
    uv_setup = next(step for step in steps if step.get("uses", "").startswith("astral-sh/setup-uv@"))
    assert steps.index(checkout) < steps.index(installation) < steps.index(writer)
    assert steps.index(uv_setup) < steps.index(installation)
    assert installation["shell"] == "uv run --frozen python {0}"
    assert writer["if"] == "steps.installation.outputs.ready == 'true'"
    if tool_present:
        (tmp_path / "tools").mkdir()
        (tmp_path / "tools" / "pr_conflict.py").write_text("", encoding="utf-8")
    if workflow_present:
        (tmp_path / ".github" / "workflows").mkdir(parents=True)
        (tmp_path / ".github" / "workflows" / "pr-conflict.yml").write_text("", encoding="utf-8")
    installed = tool_present and workflow_present
    output = tmp_path / "output"
    summary = tmp_path / "summary"
    result = subprocess.run(
        [sys.executable, "-c", installation["run"]], cwd=tmp_path,
        env={**os.environ, "GITHUB_OUTPUT": str(output), "GITHUB_STEP_SUMMARY": str(summary),
             "PYTHONIOENCODING": "utf-8"},
        capture_output=True, text=True, encoding="utf-8", check=True,
    )
    assert output.read_text(encoding="utf-8") == f"ready={str(installed).lower()}\n"
    if installed:
        assert not summary.exists()
    else:
        assert "::notice::" in result.stdout
        assert "실행하지 않았습니다" in summary.read_text(encoding="utf-8")


def test_conflict_history_is_read_by_the_existing_required_check():
    doc = workflow("contract.yml")
    shared = doc["jobs"]["contract-shared"]
    assert shared["permissions"]["issues"] == "read"
    assert "contract-strict" in doc["jobs"]
    steps = shared["steps"]
    checks = [step for step in steps if "pr_body_check.py" in step.get("run", "")]
    assert len(checks) == 1
    assert "--check-conflicts" in checks[0]["run"]
    assert checks[0]["if"] == "github.event_name == 'pull_request'"
    assert checks[0]["env"]["GITHUB_TOKEN"] == "${{ github.token }}"
