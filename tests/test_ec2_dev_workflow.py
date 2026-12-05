"""The EC2 gate cannot deploy an untested, stale or foreign commit.

AWS calls are fakes throughout: these regressions never upload data or connect
to a server. Existing account resources are configured outside the repository.
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest
import yaml
from dispatch_ec2_deploy import DispatchError, dispatch, remote_commands, resolve_commit

ROOT = Path(__file__).resolve().parents[1]
SHA = "a" * 40
REPO = "example/fire-lane"


@pytest.fixture(autouse=True)
def configured_account(monkeypatch):
    monkeypatch.setenv("AWS_DEPLOY_ACCOUNT_ID", "123456789012")


def valid_run():
    return {"id": 42, "head_sha": SHA, "head_branch": "dev", "event": "push",
            "conclusion": "success", "status": "completed",
            "path": ".github/workflows/contract.yml",
            "head_repository": {"full_name": REPO}}


def github_api(run=None, head=SHA):
    def get(path):
        if path.endswith("/git/ref/heads/dev"):
            return {"object": {"sha": head}}
        if path.endswith("/actions/runs/42"):
            return valid_run() if run is None else run
        if "/actions/workflows/contract.yml/runs?" in path:
            assert f"head_sha={SHA}" in path
            return {"workflow_runs": [valid_run() if run is None else run]}
        raise AssertionError(path)
    return get


def test_workflow_only_uses_successful_dev_push_contracts_and_temporary_credentials():
    doc = yaml.load((ROOT / ".github/workflows/pr-conflict.yml").read_text(encoding="utf-8"),
                    Loader=yaml.BaseLoader)
    assert "검사" in doc["on"]["workflow_run"]["workflows"]
    assert "completed" in doc["on"]["workflow_run"]["types"]
    relay = doc["jobs"]["dispatch-dev"]
    assert relay["permissions"] == {"actions": "write"}
    assert not any("checkout" in step.get("uses", "") for step in relay["steps"])
    for fragment in ("github.event_name == 'workflow_run'", "github.event.action == 'completed'", "conclusion == 'success'",
                     "event == 'push'", "head_branch == 'dev'",
                     "head_repository.full_name == github.repository", ".github/workflows/contract.yml"):
        assert fragment in relay["if"]
    assert "github.ref ==" not in relay["if"]  # workflow_run executes on the default branch.
    assert relay["strategy"] == {"fail-fast": "false", "matrix": {"operation": ["pages", "ec2"]}}
    assert relay["steps"][0]["env"]["DEPLOY_OPERATION"] == "${{ matrix.operation }}"
    dispatch_script, = [step["with"]["script"] for step in relay["steps"]]
    for fragment in ("verified_sha: context.payload.workflow_run.head_sha", "createWorkflowDispatch",
                     "operation: process.env.DEPLOY_OPERATION", "workflow_id: 'pr-conflict.yml'", "ref: 'dev'"):
        assert fragment in dispatch_script
    job = doc["jobs"]["ec2-dev"]
    assert job["permissions"] == {"contents": "read", "actions": "read", "id-token": "write"}
    assert job["concurrency"] == {"group": "ec2-dev-deploy", "cancel-in-progress": "false", "queue": "max"}
    # No environment subject: IAM trusts only repo:...:ref:refs/heads/dev.
    assert "environment" not in job
    assert int(job["timeout-minutes"]) <= 35
    condition = job["if"]
    for fragment in ("github.ref == 'refs/heads/dev'", "inputs.operation == 'ec2'",
                     "github.event_name == 'workflow_dispatch'", "inputs.verified_sha == github.sha",
                     "vars.EC2_DEV_DEPLOY_PAUSED != 'true'"):
        assert fragment in condition
    steps = job["steps"]
    gate = next(step for step in steps if step.get("id") == "verified")
    credentials = next(step for step in steps
                       if step.get("uses", "").startswith("aws-actions/configure-aws-credentials@"))
    package = next(step for step in steps if "package_ec2_team.py" in step.get("run", ""))
    uv = [step for step in steps if step.get("uses", "").startswith("astral-sh/setup-uv@")]
    assert len(uv) == 1
    assert steps.index(uv[0]) < steps.index(gate)
    assert uv[0]["with"]["cache-dependency-glob"] == "uv.lock"
    # Gate/dispatch are stdlib only; project dependencies install only for packaging.
    dispatcher_steps = [step for step in steps if "dispatch_ec2_deploy.py" in step.get("run", "")]
    assert len(dispatcher_steps) == 2
    for step in dispatcher_steps:
        assert step["run"].startswith("uv run --no-project --python 3.12 python ")
    assert steps.index(gate) < steps.index(package) < steps.index(credentials)
    assert credentials["with"]["role-to-assume"] == "${{ vars.AWS_DEPLOY_ROLE_ARN }}"
    # v4 does not support allowed-account-ids; dispatch verifies STS before upload.
    assert "allowed-account-ids" not in credentials["with"]
    assert "aws-access-key-id" not in credentials["with"]
    assert "aws-secret-access-key" not in credentials["with"]
    source = next(step for step in steps if step.get("with", {}).get("path") == ".deploy-source")
    assert source["with"]["ref"] == "${{ steps.verified.outputs.sha }}"
    assert source["with"]["persist-credentials"] == "false"


def test_same_repository_current_dev_push_is_verified_against_github():
    assert resolve_commit("workflow_run", {"workflow_run": valid_run()}, REPO,
                          github_api()) == SHA


@pytest.mark.parametrize("field,value", [
    ("event", "pull_request"), ("head_branch", "main"), ("head_sha", "b" * 40),
    ("conclusion", "failure"), ("status", "in_progress"),
    ("path", ".github/workflows/unrelated.yml"),
    ("head_repository", {"full_name": "untrusted/fork"}),
])
def test_untrusted_or_stale_event_never_selects_a_commit(field, value):
    run = {**valid_run(), field: value}
    assert resolve_commit("workflow_run", {"workflow_run": run}, REPO, github_api()) is None


def test_run_api_disagreement_stops_deployment():
    with pytest.raises(DispatchError, match="no longer matches"):
        resolve_commit("workflow_run", {"workflow_run": valid_run()}, REPO,
                       github_api({**valid_run(), "conclusion": "cancelled"}))


def test_manual_run_cannot_bypass_the_successful_contract(monkeypatch):
    monkeypatch.setenv("GITHUB_REF", "refs/heads/dev")
    monkeypatch.setenv("GITHUB_SHA", SHA)
    assert resolve_commit("workflow_dispatch", {}, REPO, github_api()) == SHA
    with pytest.raises(DispatchError, match="no successful"):
        resolve_commit("workflow_dispatch", {}, REPO,
                       github_api({**valid_run(), "event": "pull_request"}))
    monkeypatch.setenv("GITHUB_REF", "refs/heads/part/infra")
    with pytest.raises(DispatchError, match="from dev"):
        resolve_commit("workflow_dispatch", {}, REPO, github_api())


def test_dispatch_does_not_substitute_new_dev_after_handoff(monkeypatch):
    monkeypatch.setenv("GITHUB_REF", "refs/heads/dev")
    monkeypatch.setenv("GITHUB_SHA", SHA)
    event = {"inputs": {"verified_sha": SHA}}
    assert resolve_commit("workflow_dispatch", event, REPO, github_api()) == SHA
    assert resolve_commit("workflow_dispatch", event, REPO, github_api(head="b" * 40)) is None
    assert resolve_commit("workflow_dispatch", {"inputs": {"verified_sha": "b" * 40}}, REPO,
                          github_api()) is None


@pytest.fixture
def inputs(tmp_path):
    package = tmp_path / "package"
    package.mkdir()
    (package / "manifest.json").write_text(json.dumps({"commit": SHA}), encoding="utf-8")
    (package / "source.tar.gz").write_bytes(b"synthetic-test-package")
    (package / "SHA256SUMS").write_text("synthetic-test-checksum\n", encoding="ascii")
    script = tmp_path / "deploy_ec2_release.py"
    script.write_text("# synthetic, never executed\n", encoding="ascii")
    return package, script


def fake_aws(calls, failure=None, status="Success"):
    def call(region, *args):
        assert region == "ap-northeast-2"
        calls.append(args)
        if failure and args[:2] == failure:
            raise DispatchError("simulated private diagnostic must not escape")
        if args[:2] == ("sts", "get-caller-identity"):
            return {"Account": "123456789012"}
        if args[:2] == ("ssm", "send-command"):
            return {"Command": {"CommandId": "test-command"}}
        if args[:2] == ("ssm", "get-command-invocation"):
            return {"Status": status, "StandardErrorContent": "secret-must-not-be-printed"}
        return {}
    return call


def do_dispatch(inputs, calls, **kwargs):
    package, script = inputs
    return dispatch(package, script, SHA, REPO, "ap-northeast-2", "existing-private-bucket",
                    "i-1234567890abcdef0", "1234-1", call=fake_aws(calls),
                    get=github_api(), **kwargs)


def test_dispatch_encrypts_each_private_object_and_removes_exact_keys(inputs):
    calls = []
    assert do_dispatch(inputs, calls) == "deployed"
    puts = [args for args in calls if args[:2] == ("s3api", "put-object")]
    deletes = [args for args in calls if args[:2] == ("s3api", "delete-object")]
    assert len(puts) == len(deletes) == 4
    assert not any(args[:2] in {("s3api", "head-bucket"), ("s3api", "list-objects-v2"),
                               ("s3api", "get-object")} for args in calls)
    assert {args[args.index("--key") + 1] for args in puts} == {
        args[args.index("--key") + 1] for args in deletes}
    for args in puts:
        assert args[args.index("--server-side-encryption") + 1] == "AES256"
        assert args[args.index("--key") + 1].startswith(f"deploy/dev/{SHA}/1234-1/")
        assert "--acl" not in args
        assert args[args.index("--expected-bucket-owner") + 1] == "123456789012"
    for args in deletes:
        assert args[args.index("--expected-bucket-owner") + 1] == "123456789012"
    sent = next(args for args in calls if args[:2] == ("ssm", "send-command"))
    parameters = json.loads(sent[sent.index("--parameters") + 1])
    commands = "\n".join(parameters["commands"])
    assert "/usr/local/lib/firelane/fetch_dev_release.py" in commands
    assert "--config /etc/firelane/dev-deploy.json" in commands
    assert "stage=$(mktemp -d /var/tmp/firelane-dev-deploy.XXXXXXXX)" in commands
    assert '--output-dir "$stage"' in commands
    assert "https://" not in commands and "Bearer" not in commands
    assert parameters["executionTimeout"] == ["1560"]


def test_failed_upload_attempt_is_also_cleaned_up(inputs):
    calls = []
    package, script = inputs
    with pytest.raises(DispatchError):
        dispatch(package, script, SHA, REPO, "ap-northeast-2", "existing-private-bucket",
                 "i-1234567890abcdef0", "1234-1",
                 call=fake_aws(calls, failure=("s3api", "put-object")), get=github_api())
    assert [args[:2] for args in calls][-2:] == [
        ("s3api", "put-object"), ("s3api", "delete-object")]


def test_remote_failure_still_removes_all_uploaded_objects(inputs):
    calls = []
    package, script = inputs
    with pytest.raises(DispatchError, match="private server audit"):
        dispatch(package, script, SHA, REPO, "ap-northeast-2", "existing-private-bucket",
                 "i-1234567890abcdef0", "1234-1", call=fake_aws(calls, status="Failed"),
                 get=github_api())
    assert sum(args[:2] == ("s3api", "delete-object") for args in calls) == 4


def test_stale_sha_never_uploads_or_contacts_ssm(inputs):
    calls = []
    package, script = inputs
    assert dispatch(package, script, SHA, REPO, "ap-northeast-2", "existing-private-bucket",
                    "i-1234567890abcdef0", "1234-1", call=fake_aws(calls),
                    get=github_api(head="b" * 40)) == "skipped_stale"
    assert calls == []


def test_head_change_during_upload_cleans_package_without_starting_remote_command(inputs):
    calls = []
    package, script = inputs
    heads = iter((SHA, "b" * 40))

    def changed_head(path):
        assert path.endswith("/git/ref/heads/dev")
        return {"object": {"sha": next(heads)}}

    assert dispatch(package, script, SHA, REPO, "ap-northeast-2", "existing-private-bucket",
                    "i-1234567890abcdef0", "1234-1", call=fake_aws(calls),
                    get=changed_head) == "skipped_stale"
    assert not any(args[:2] == ("ssm", "send-command") for args in calls)
    assert sum(args[:2] == ("s3api", "delete-object") for args in calls) == 4


def test_wrong_aws_account_never_uploads_private_package(inputs):
    calls = []
    package, script = inputs

    def foreign_account(region, *args):
        calls.append(args)
        return {"Account": "999999999999"}

    with pytest.raises(DispatchError, match="configured FireLane account"):
        dispatch(package, script, SHA, REPO, "ap-northeast-2", "existing-private-bucket",
                 "i-1234567890abcdef0", "1234-1", call=foreign_account, get=github_api())
    assert [args[:2] for args in calls] == [("sts", "get-caller-identity")]


def test_timeout_cancels_unfinished_command_and_cleans_private_objects(inputs):
    calls = []
    package, script = inputs
    times = iter((0, 0, 2000))
    with pytest.raises(DispatchError, match="bounded wait"):
        dispatch(package, script, SHA, REPO, "ap-northeast-2", "existing-private-bucket",
                 "i-1234567890abcdef0", "1234-1", call=fake_aws(calls, status="InProgress"),
                 get=github_api(), clock=lambda: next(times), sleep=lambda _: None)
    assert sum(args[:2] == ("ssm", "cancel-command") for args in calls) == 1
    assert sum(args[:2] == ("s3api", "delete-object") for args in calls) == 4


def test_cleanup_failure_does_not_stop_cleanup_of_remaining_keys(inputs):
    calls = []
    package, script = inputs
    with pytest.raises(DispatchError, match="cleanup failed"):
        dispatch(package, script, SHA, REPO, "ap-northeast-2", "existing-private-bucket",
                 "i-1234567890abcdef0", "1234-1",
                 call=fake_aws(calls, failure=("s3api", "delete-object")), get=github_api())
    assert sum(args[:2] == ("s3api", "delete-object") for args in calls) == 4


@pytest.mark.parametrize("bucket,prefix,commit", [
    ("bucket; touch /tmp/no", f"deploy/dev/{SHA}/123", SHA),
    ("private-bucket", f"deploy/dev/{SHA}/123; touch /tmp/no", SHA),
    ("private-bucket", "../../source", SHA),
    ("private-bucket", f"deploy/dev/{SHA}/123", "$(touch /tmp/no)"),
])
def test_remote_shell_arguments_cannot_inject_commands(bucket, prefix, commit):
    with pytest.raises(DispatchError):
        remote_commands(bucket, prefix, "b" * 64, commit)
