"""Deploy a verified dev package using existing same-account FireLane resources.

The existing EC2 account and private application bucket were verified before
setup. Deployment refuses a different caller or bucket owner. Temporary S3
objects use encryption and are removed; no remote stdout or secrets are printed.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shlex
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

WORKFLOW = ".github/workflows/contract.yml"
FILES = ("source.tar.gz", "manifest.json", "SHA256SUMS", "deploy_ec2_release.py")
SHA_PATTERN = r"[0-9a-f]{40}"
POLL_SECONDS = 1660


class DispatchError(ValueError):
    """A deployment could not be verified or completed."""


def _match(value: str, pattern: str, label: str) -> str:
    if not re.fullmatch(pattern, value):
        raise DispatchError(f"Invalid {label}")
    return value


def github(path: str) -> dict:
    token = os.environ.get("GH_TOKEN", "")
    if not token:
        raise DispatchError("GH_TOKEN is required")
    request = urllib.request.Request(
        "https://api.github.com" + path,
        headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
                 "X-GitHub-Api-Version": "2022-11-28"},
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.load(response)
    except (OSError, ValueError, urllib.error.HTTPError) as error:
        raise DispatchError("GitHub verification failed") from error


def current_head(repository: str, get=github) -> str:
    _match(repository, r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", "repository")
    return _match(get(f"/repos/{repository}/git/ref/heads/dev")["object"]["sha"],
                  SHA_PATTERN, "dev SHA")


def _verified_run(run: dict, repository: str, commit: str) -> bool:
    return (run.get("head_sha") == commit and run.get("head_branch") == "dev"
            and run.get("event") == "push" and run.get("conclusion") == "success"
            and run.get("status") == "completed" and run.get("path") == WORKFLOW
            and run.get("head_repository", {}).get("full_name") == repository)


def resolve_commit(event_name: str, event: dict, repository: str, get=github) -> str | None:
    """Return current dev only when its push contract actually succeeded."""
    head = current_head(repository, get)
    if event_name == "workflow_run":
        run = event.get("workflow_run", {})
        if not _verified_run(run, repository, head):
            return None
        run_id = _match(str(run.get("id", "")), r"[0-9]+", "contract run ID")
        checked = get(f"/repos/{repository}/actions/runs/{run_id}")
        if not _verified_run(checked, repository, head):
            raise DispatchError("The contract run no longer matches the verified dev commit")
    elif event_name == "workflow_dispatch":
        if os.environ.get("GITHUB_REF") != "refs/heads/dev":
            raise DispatchError("Manual deployment must run from dev")
        if os.environ.get("GITHUB_SHA") != head:
            return None
        expected_sha = event.get("inputs", {}).get("verified_sha")
        if expected_sha and expected_sha != head:
            return None
        query = urllib.parse.urlencode({"branch": "dev", "event": "push", "status": "success",
                                        "head_sha": head, "per_page": 100})
        runs = get(f"/repos/{repository}/actions/workflows/contract.yml/runs?{query}")
        if not any(_verified_run(run, repository, head) for run in runs.get("workflow_runs", [])):
            raise DispatchError("Current dev has no successful push contract run")
    else:
        raise DispatchError("Only successful dev push contracts may trigger deployment")
    return head if current_head(repository, get) == head else None


def aws(region: str, *args: str) -> dict:
    try:
        result = subprocess.run(
            ["aws", *args, "--region", region, "--output", "json", "--no-cli-pager",
             "--cli-connect-timeout", "15", "--cli-read-timeout", "90"],
            capture_output=True, timeout=120, check=False,
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise DispatchError("AWS operation could not complete") from error
    if result.returncode:
        raise DispatchError(f"AWS operation failed: {args[0]} {args[1]}")
    try:
        return json.loads(result.stdout or b"{}")
    except ValueError as error:
        raise DispatchError("AWS returned an invalid response") from error


def remote_commands(bucket: str, prefix: str, script_sha: str, commit: str) -> list[str]:
    _match(bucket, r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]", "deployment bucket")
    _match(commit, SHA_PATTERN, "commit SHA")
    _match(prefix, rf"deploy/dev/{commit}/[0-9]+(?:-[0-9]+)?", "deployment prefix")
    _match(script_sha, r"[0-9a-f]{64}", "dispatcher script checksum")
    q = shlex.quote
    check = ("import hashlib,sys; "
             "sys.exit(0 if hashlib.sha256(open(sys.argv[1],'rb').read()).hexdigest()==sys.argv[2] else 1)")
    return [
        "set -eu",
        'stage=$(mktemp -d /var/tmp/firelane-dev-deploy.XXXXXXXX)',
        "trap 'rm -rf -- \"$stage\"' EXIT",
        f"python3 /usr/local/lib/firelane/fetch_dev_release.py --bucket {q(bucket)} "
        f'--prefix {q(prefix)} --output-dir "$stage"',
        f'python3 -c {q(check)} "$stage/deploy_ec2_release.py" {q(script_sha)}',
        'python3 "$stage/deploy_ec2_release.py" --package-dir "$stage" '
        f"--config /etc/firelane/dev-deploy.json --commit {q(commit)}",
    ]


def dispatch(package_dir: Path, script: Path, commit: str, repository: str, region: str,
             bucket: str, instance: str, run_id: str, call=aws, get=github,
             clock=time.monotonic, sleep=time.sleep) -> str:
    """Use the verified account and private bucket, then remove exact temporary keys."""
    _match(commit, SHA_PATTERN, "commit SHA")
    _match(region, r"[a-z]{2}(?:-[a-z]+)+-[0-9]", "AWS region")
    _match(instance, r"i-[0-9a-f]{8}(?:[0-9a-f]{9})?", "instance ID")
    _match(run_id, r"[0-9]+(?:-[0-9]+)?", "workflow run ID")
    account = _match(os.environ.get("AWS_DEPLOY_ACCOUNT_ID", ""), r"[0-9]{12}", "AWS account")
    prefix = f"deploy/dev/{commit}/{run_id}"
    script_sha = hashlib.sha256(script.read_bytes()).hexdigest()
    commands = remote_commands(bucket, prefix, script_sha, commit)
    manifest = json.loads((package_dir / "manifest.json").read_bytes())
    if manifest.get("commit") != commit:
        raise DispatchError("Package commit differs from the verified SHA")
    paths = [package_dir / name for name in FILES[:3]] + [script]
    if any(not path.is_file() or path.is_symlink() for path in paths):
        raise DispatchError("Package inputs must be regular files")
    if current_head(repository, get) != commit:
        return "skipped_stale"
    if call(region, "sts", "get-caller-identity").get("Account") != account:
        raise DispatchError("AWS caller differs from the configured FireLane account")
    uploaded = []
    command_id = None
    terminal = False
    cleanup_failed = False
    try:
        for name, path in zip(FILES, paths, strict=True):
            key = f"{prefix}/{name}"
            # Record before calling: a timed-out PUT can have succeeded remotely.
            uploaded.append(key)
            call(region, "s3api", "put-object", "--bucket", bucket, "--key", key,
                 "--body", str(path), "--server-side-encryption", "AES256",
                 "--expected-bucket-owner", account)
        if current_head(repository, get) != commit:
            return "skipped_stale"
        result = call(region, "ssm", "send-command", "--instance-ids", instance,
                      "--document-name", "AWS-RunShellScript", "--timeout-seconds", "60",
                      "--parameters", json.dumps({"commands": commands,
                                                  "executionTimeout": ["1560"]}))
        command_id = result["Command"]["CommandId"]
        deadline = clock() + POLL_SECONDS
        while clock() < deadline:
            # SSM can briefly return InvocationDoesNotExist after SendCommand.
            try:
                invocation = call(region, "ssm", "get-command-invocation",
                                  "--command-id", command_id, "--instance-id", instance)
            except DispatchError:
                sleep(5)
                continue
            status = invocation.get("Status")
            if status == "Success":
                terminal = True
                return "deployed"
            if status in {"Cancelled", "TimedOut", "Failed", "Cancelling"}:
                terminal = status != "Cancelling"
                raise DispatchError("EC2 deployment failed; inspect the private server audit log")
            sleep(5)
        raise DispatchError("EC2 deployment exceeded the bounded wait")
    finally:
        if command_id and not terminal:
            try:
                call(region, "ssm", "cancel-command", "--command-id", command_id,
                     "--instance-ids", instance)
            except DispatchError:
                cleanup_failed = True
        for key in uploaded:
            try:
                call(region, "s3api", "delete-object", "--bucket", bucket, "--key", key,
                     "--expected-bucket-owner", account)
            except DispatchError:
                cleanup_failed = True
        if cleanup_failed:
            raise DispatchError("Temporary deployment cleanup failed; private operator review required")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)
    subparsers.add_parser("resolve")
    deploy = subparsers.add_parser("deploy")
    deploy.add_argument("--package-dir", type=Path, required=True)
    deploy.add_argument("--script", type=Path, required=True)
    deploy.add_argument("--commit", required=True)
    args = parser.parse_args()
    try:
        repository = os.environ["GITHUB_REPOSITORY"]
        if args.command == "resolve":
            event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_bytes())
            commit = resolve_commit(os.environ["GITHUB_EVENT_NAME"], event, repository)
            with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8", newline="\n") as out:
                out.write(f"ready={str(commit is not None).lower()}\n")
                if commit:
                    out.write(f"sha={commit}\n")
            print("event=ec2_deploy_gate outcome=" + ("verified" if commit else "skipped_stale"))
        else:
            outcome = dispatch(args.package_dir, args.script, args.commit, repository,
                               os.environ["AWS_DEPLOY_REGION"], os.environ["EC2_DEPLOY_BUCKET"],
                               os.environ["EC2_DEPLOY_INSTANCE_ID"],
                               os.environ["GITHUB_RUN_ID"] + "-" + os.environ.get("GITHUB_RUN_ATTEMPT", "1"))
            print(f"event=ec2_deploy outcome={outcome} commit={args.commit}")
    except (DispatchError, KeyError, OSError, ValueError, subprocess.SubprocessError):
        print("EC2 deployment stopped: verify CI provenance, private AWS configuration and server audit log.",
              file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
