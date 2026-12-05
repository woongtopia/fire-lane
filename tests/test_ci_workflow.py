"""검사 Workflow의 이벤트 경계와 실제 Git 변경 경로를 확인한다."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest
import ship
import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github/workflows"
WORKFLOW = yaml.load((WORKFLOWS / "contract.yml").read_text(encoding="utf-8"),
                     Loader=yaml.BaseLoader)
CHECK_ACTIONS = ["opened", "synchronize", "reopened", "edited"]
SIGNAL_ACTIONS = ["ready_for_review", "converted_to_draft", "closed"]


def action_condition(actions):
    values = json.dumps(actions, separators=(",", ":"))
    return f"contains(fromJSON('{values}'), github.event.action)"


def test_actions_lists_exactly_three_workflows():
    names = {
        path.name: yaml.load(path.read_text(encoding="utf-8"), Loader=yaml.BaseLoader)["name"]
        for path in WORKFLOWS.iterdir() if path.suffix in {".yaml", ".yml"}
    }
    assert names == {
        "contract.yml": "검사",
        "pr-conflict.yml": "PR 관리·개발 배포",
        "ecs-main-release.yml": "운영 릴리스",
    }


def test_ship_explains_part_3d_push_and_pr_checks(monkeypatch, capsys):
    def git(*args):
        if args == ("git", "rev-parse", "--abbrev-ref", "HEAD"):
            return 0, "part/3d"
        return 0, ""

    monkeypatch.setattr(ship, "sh", git)
    report = ship.Report()
    ship.check_git(report)
    assert not report.fail
    output = capsys.readouterr().out
    assert "dev 대상 PR에서 part/3d 공통·엄격 검사" in output
    assert "차량 관련 파일을 바꾸면 push에서도 차량 검사" in output


def test_required_names_are_published_only_for_contract_events():
    assert WORKFLOW["name"] == "검사"
    assert set(WORKFLOW["on"]) == {"push", "pull_request", "pull_request_review"}
    assert set(WORKFLOW["on"]["pull_request"]["types"]) == set(CHECK_ACTIONS + SIGNAL_ACTIONS)
    assert WORKFLOW["permissions"] == {}
    contract_event = (
        f"(github.event_name == 'pull_request' && {action_condition(CHECK_ACTIONS)}) || "
        "(github.event_name == 'push' && "
        "(github.ref == 'refs/heads/main' || github.ref == 'refs/heads/dev'))"
    )
    for name, skipped in (("contract-shared", "공통 검사 대상 외"), ("contract-strict", "엄격 검사 대상 외")):
        job = WORKFLOW["jobs"][name]
        assert job["if"] == contract_event
        assert " ".join(job["name"].split()) == f"${{{{ ({contract_event}) && '{name}' || '{skipped}' }}}}"
    assert WORKFLOW["jobs"]["contract-shared"]["permissions"] == {
        "contents": "read", "pull-requests": "write", "issues": "read",
    }
    assert WORKFLOW["jobs"]["contract-strict"]["permissions"] == {"contents": "read"}


def test_review_and_pr_state_signals_never_check_out_or_write():
    assert WORKFLOW["on"]["pull_request_review"]["types"] == ["submitted", "dismissed", "edited"]
    signal = WORKFLOW["jobs"]["signal"]
    assert " ".join(signal["if"].split()) == (
        "(github.event_name == 'pull_request_review' && github.event.pull_request.base.ref == 'dev') || "
        f"(github.event_name == 'pull_request' && {action_condition(SIGNAL_ACTIONS)})"
    )
    assert signal["permissions"] == {}
    assert len(signal["steps"]) == 1
    assert set(signal["steps"][0]) == {"run"}
    assert signal["steps"][0]["run"].splitlines() == [
        'echo "Review event received; trusted workflow will read current GitHub state."',
    ]


def test_signal_runs_cannot_cancel_pr_checks_or_other_signals():
    concurrency = WORKFLOW["concurrency"]
    assert " ".join(concurrency["group"].split()) == (
        "${{ github.workflow }}-${{ github.event_name }}-${{ "
        f"(github.event_name == 'pull_request_review' || {action_condition(SIGNAL_ACTIONS)}) "
        "&& github.run_id || github.ref }}"
    )
    assert " ".join(concurrency["cancel-in-progress"].split()) == (
        "${{ " + f"(github.event_name == 'pull_request' && {action_condition(CHECK_ACTIONS)}) || "
        "(github.event_name == 'push' && github.ref == 'refs/heads/part/3d') }}"
    )


def test_vehicle_matrix_only_runs_after_matching_changes():
    paths = WORKFLOW["jobs"]["vehicle-paths"]
    assert " ".join(paths["if"].split()) == (
        "(github.event_name == 'push' && github.ref == 'refs/heads/part/3d' && !github.event.deleted) || "
        f"(github.event_name == 'pull_request' && github.base_ref == 'dev' && {action_condition(CHECK_ACTIONS)})"
    )
    assert paths["permissions"] == {"contents": "read"}
    assert paths["steps"][0]["with"] == {"fetch-depth": "0", "persist-credentials": "false"}
    step = next(step for step in paths["steps"] if step.get("id") == "paths")
    assert step["env"] == {
        "BEFORE": "${{ github.event.pull_request.base.sha || github.event.before }}",
        "AFTER": "${{ github.event.pull_request.head.sha || github.sha }}",
    }
    assert paths["outputs"]["changed"] == "${{ steps.paths.outputs.changed }}"
    vehicle = WORKFLOW["jobs"]["vehicle-models"]
    assert vehicle["needs"] == "vehicle-paths"
    assert vehicle["if"] == "needs.vehicle-paths.outputs.changed == 'true'"
    assert vehicle["permissions"] == {"contents": "read"}
    assert set(vehicle["strategy"]["matrix"]["os"]) == {"ubuntu-24.04", "windows-latest"}
    assert vehicle["env"]["UV_PYTHON"] == "3.12.7"
    assert any("unittest discover -s scene3d/vehicles" in step.get("run", "") for step in vehicle["steps"])
    assert any("pytest tests/test_scene3d_preserved_bytes.py" in step.get("run", "") for step in vehicle["steps"])


def test_vehicle_diff_handles_push_pr_and_renamed_files(tmp_path):
    bash = shutil.which("bash")
    git_bash = Path("C:/Program Files/Git/bin/bash.exe")
    if os.name == "nt" and git_bash.is_file():
        bash = str(git_bash)
    if not bash:
        pytest.skip("the workflow path filter runs in Bash")

    def git(*args):
        command = ["git", "-c", "user.name=CI", "-c", "user.email=ci@example.invalid",
                   "-c", "commit.gpgsign=false", *args]
        return subprocess.check_output(command, cwd=tmp_path, text=True).strip()

    filter_step = next(step for step in WORKFLOW["jobs"]["vehicle-paths"]["steps"] if step.get("id") == "paths")

    def changed(event, before, after):
        output = tmp_path / "result"
        output.write_bytes(b"")
        env = {**os.environ, "GITHUB_EVENT_NAME": event, "BEFORE": before,
               "AFTER": after, "GITHUB_OUTPUT": output.name}
        subprocess.run([bash, "-e", "-c", filter_step["run"]], cwd=tmp_path, env=env, check=True)
        return output.read_text(encoding="utf-8").strip()

    git("init", "-q", "-b", "dev")
    vehicle = tmp_path / "scene3d" / "vehicles" / "model.txt"
    vehicle.parent.mkdir(parents=True)
    vehicle.write_bytes(b"baseline")
    git("add", ".")
    git("commit", "-qm", "base")
    base = git("rev-parse", "HEAD")

    vehicle.write_bytes(b"upstream change")
    git("commit", "-qam", "change upstream vehicle")
    upstream = git("rev-parse", "HEAD")
    git("switch", "-qc", "feature", base)
    (tmp_path / "README.md").write_bytes(b"documentation")
    git("add", "README.md")
    git("commit", "-qm", "change documentation")
    feature = git("rev-parse", "HEAD")

    assert changed("push", base, feature) == "changed=false"
    assert changed("push", base, upstream) == "changed=true"
    assert changed("pull_request", upstream, feature) == "changed=false"
    assert changed("push", "0" * 40, feature) == "changed=true"

    # The removed side of a rename remains relevant even after many other changed paths.
    git("mv", "scene3d/vehicles/model.txt", "moved model.txt")
    docs = tmp_path / "docs"
    docs.mkdir()
    for number in range(301):
        (docs / f"note-{number}.txt").touch()
    git("add", "docs")
    git("commit", "-qm", "move vehicle outside its watched directory")
    assert changed("pull_request", upstream, git("rev-parse", "HEAD")) == "changed=true"
