"""Production tag, immutable image pair, and rollback regressions, without live AWS writes."""

import importlib.util
import io
import json
import re
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs, urlparse

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("ecs_main_release", ROOT / "infra/ecs/release/deploy.py")
release = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(release)

OLD = "arn:example:task-definition/firelane-main:2"
NEW = "arn:example:task-definition/firelane-main:3"
OTHER = "arn:example:task-definition/firelane-main:4"
REGISTRY = "registry.example"
NEW_SCENE = "a" * 64
OLD_SCENE = "b" * 64


def image_pair(web_digit, api_digit):
    return {
        component: f"{REGISTRY}/firelane/main-{component}@sha256:{digit * 64}"
        for component, digit in [("web", web_digit), ("api", api_digit)]
    }


BEFORE = image_pair("1", "2")
AFTER = image_pair("3", "4")


def test_workflows_separate_dev_and_release_and_gate_privileged_jobs():
    def workflow(name):
        return yaml.load((ROOT / ".github/workflows" / name).read_text("utf-8"), Loader=yaml.BaseLoader)

    caller = workflow("pr-conflict.yml")
    assert caller["on"]["push"]["tags"] == ["v[0-9]*"]
    assert caller["permissions"] == {}
    entry = caller["jobs"]["release-tag"]
    assert entry["uses"] == "woongtopia/fire-lane/.github/workflows/ecs-main-release.yml@main"
    for condition in ("github.event_name == 'push'", "github.ref_type == 'tag'",
                      "github.event.created", "!github.event.deleted", "!github.event.forced"):
        assert condition in entry["if"]
    privilege = {"contents": "read", "id-token": "write"}
    assert entry["permissions"] == privilege

    protected = workflow("ecs-main-release.yml")
    assert protected["name"] == "운영 릴리스"
    assert set(protected["on"]) == {"workflow_call"}
    assert protected["permissions"] == {}
    assert protected["concurrency"]["cancel-in-progress"] == "false"
    assert protected["concurrency"]["queue"] == "max"
    jobs = protected["jobs"]
    verify, prepare, publish, deploy = (
        jobs[name] for name in ("verify", "prepare-web", "publish", "deploy")
    )
    assert verify["permissions"] == {"contents": "read"}
    assert "github.ref_type == 'tag'" in verify["if"]
    assert "github.event_name == 'push'" in verify["if"]
    assert prepare["needs"] == "verify"
    assert prepare["permissions"] == {"contents": "read"}
    assert prepare["runs-on"].startswith("windows-")
    assert set(publish["needs"]) == {"verify", "prepare-web"}
    assert publish["runs-on"].startswith("ubuntu-")
    assert set(publish["strategy"]["matrix"]["component"]) == {"web", "api"}
    assert set(deploy["needs"]) == {"verify", "prepare-web", "publish"}
    for job in (verify, prepare, publish, deploy):
        steps = job["steps"]
        checkout, = [s for s in steps if s.get("uses", "").startswith("actions/checkout@")]
        assert checkout["with"]["persist-credentials"] == "false"
        if job is publish or job is prepare:
            assert checkout["with"]["ref"] == "${{ needs.verify.outputs.commit }}"
        else:
            assert checkout["with"]["ref"] == "refs/heads/main"
            assert checkout["with"]["fetch-depth"] == "0"
        for step in steps:
            if "uses" in step:
                assert re.fullmatch(r"[^@]+@[0-9a-f]{40}", step["uses"])
        if job is deploy or job is publish:
            assert job["permissions"] == privilege
            creds, = [s for s in steps if "configure-aws-credentials@" in s.get("uses", "")]
            assert creds["with"]["allowed-account-ids"] == "${{ vars.AWS_DEPLOY_ACCOUNT_ID }}"
            if job is deploy:
                recheck, = [s for s in steps if s.get("run", "").endswith("deploy.py verify")]
                assert steps.index(recheck) < steps.index(creds)
    package, = [s for s in prepare["steps"] if s.get("id") == "package"]
    assert package["env"]["RELEASE_COMMIT"] == "${{ needs.verify.outputs.commit }}"
    approved = "infra/ecs/release/scene-fingerprint.txt"
    assert re.fullmatch("[0-9a-f]{64}", (ROOT / approved).read_text("ascii").strip())
    generate = package["run"]
    assert generate.index(approved) < generate.index("$scene.scene_fingerprint -cne $approved")
    assert generate.index("$scene.scene_fingerprint -cne $approved") < generate.index("tar -czf")
    assert "Get-FileHash $bundle -Algorithm SHA256" in package["run"]
    assert {"sha256", "artifact", "scene"} <= prepare["outputs"].keys()
    upload, = [s for s in prepare["steps"] if "upload-artifact@" in s.get("uses", "")]
    assert upload["with"]["retention-days"] == "1"
    assert upload["with"]["name"] == "${{ steps.package.outputs.artifact }}"
    download, = [s for s in publish["steps"] if "download-artifact@" in s.get("uses", "")]
    assert download["with"]["name"] == "${{ needs.prepare-web.outputs.artifact }}"
    assert not ({"github-token", "run-id", "repository"} & download["with"].keys())
    assert "matrix.component == 'web'" in download["if"]
    assert publish["env"]["WEB_SHA256"] == "${{ needs.prepare-web.outputs.sha256 }}"
    build, = [s["run"] for s in publish["steps"] if "docker build " in s.get("run", "")]
    assert build.index("sha256sum --check") < build.index("tar -xzf") < build.index("docker build")
    switch, = [s for s in deploy["steps"] if s.get("run", "").endswith("deploy.py deploy")]
    assert switch["env"]["EXPECTED_SCENE"] == "${{ needs.prepare-web.outputs.scene }}"
    assert "refs/heads/dev" in caller["jobs"]["ec2-dev"]["if"]


def test_verify_real_annotated_and_lightweight_tags_and_first_parent(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("RELEASE_COMMIT", raising=False)
    monkeypatch.setenv("GITHUB_REPOSITORY", "example/project")
    monkeypatch.setenv("GITHUB_OUTPUT", str(tmp_path / "result"))
    command = release.command

    def git(*args):
        return command("git", *args)

    git("init", "--quiet", "-b", "main", ".")
    for key, value in (("user.name", "Release Test"), ("user.email", "test@example.org"),
                       ("commit.gpgSign", "false"), ("tag.gpgSign", "false"),
                       ("core.hooksPath", str(tmp_path / "no-hooks"))):
        git("config", key, value)
    git("commit", "--allow-empty", "-qm", "base")
    git("switch", "--quiet", "-c", "feature")
    git("commit", "--allow-empty", "-qm", "feature")
    side = git("rev-parse", "HEAD")
    git("switch", "--quiet", "main")
    git("commit", "--allow-empty", "-qm", "mainline")
    git("merge", "--quiet", "--no-ff", "feature", "-m", "release")
    merged = git("rev-parse", "HEAD")
    git("tag", "-a", "v0.12", "-m", "release")
    git("tag", "v0.13", merged)
    git("tag", "v0.14", side)
    git("commit", "--allow-empty", "-qm", "later main tip")

    def verify_tag(tag, event, upstream):
        monkeypatch.setenv("GITHUB_REF", "refs/tags/" + tag)
        monkeypatch.setenv("GITHUB_SHA", event)

        def git_or_github(*args):
            if args[0] != "gh":
                return command(*args)
            assert args == ("gh", "api", f"repos/example/project/git/ref/tags/{tag}",
                            "--jq", ".object.sha")
            return upstream

        monkeypatch.setattr(release, "command", git_or_github)
        release.verify(tag)

    annotated = git("rev-parse", "refs/tags/v0.12")
    assert annotated != merged
    verify_tag("v0.12", annotated, annotated)
    verify_tag("v0.12", merged, annotated)
    verify_tag("v0.13", merged, merged)
    for tag, event, live in (("v0.14", side, side), ("v0.12", side, annotated),
                             ("v0.12", merged, side)):
        with pytest.raises(ValueError, match="do not match"):
            verify_tag(tag, event, live)
    monkeypatch.setenv("RELEASE_COMMIT", side)
    with pytest.raises(ValueError, match="do not match"):
        verify_tag("v0.12", merged, annotated)
    assert (tmp_path / "result").read_text().splitlines() == [f"commit={merged}"] * 3


def state(arn):
    return {"taskDefinition": arn, "pendingCount": 0, "runningCount": 1, "desiredCount": 1,
            "deployments": [{"taskDefinition": arn, "rolloutState": "COMPLETED"}]}


@pytest.mark.parametrize("image", ["absent", "verified", "wrong-commit", "wrong-tag"])
def test_existing_immutable_tag_requires_release_labels(tmp_path, monkeypatch, image):
    tag = "v0.12"
    commit = "a" * 40
    result = tmp_path / "result"
    monkeypatch.setenv("COMPONENT", "web")
    monkeypatch.setenv("RELEASE_COMMIT", commit)
    monkeypatch.setenv("GITHUB_OUTPUT", str(result))
    monkeypatch.setenv("REGISTRY", REGISTRY)
    pulls = []

    def info(component, key, value, *, optional):
        assert (component, key, value, optional) == ("web", "imageTag", tag, True)
        if image != "absent":
            return {"imageDigest": AFTER["web"].split("@")[1]}
        return None

    def docker_inspect(*args):
        assert args[:4] == ("docker", "image", "inspect", AFTER["web"])
        return json.dumps({
            "org.opencontainers.image.revision": "b" * 40 if image == "wrong-commit" else commit,
            "org.opencontainers.image.version": "v0.11" if image == "wrong-tag" else tag,
        })

    def docker_pull(args, *, check):
        assert check
        pulls.append(args)

    monkeypatch.setattr(release, "image_info", info)
    monkeypatch.setattr(release.subprocess, "run", docker_pull)
    monkeypatch.setattr(release, "command", docker_inspect)
    if image in {"wrong-commit", "wrong-tag"}:
        with pytest.raises(ValueError, match="label"):
            release.existing(tag)
        assert not result.exists()
    else:
        release.existing(tag)
        assert result.read_text().strip() == ("present=false" if image == "absent" else "present=true")
    pull_by_digest = ["docker", "pull", "--platform", "linux/amd64", AFTER["web"]]
    assert pulls == ([] if image == "absent" else [pull_by_digest])


@pytest.fixture
def service(monkeypatch):
    fake = SimpleNamespace(arn=OLD, target=AFTER.copy(), tag="v0.11", updates=[], registered=[],
                           verified=[], on_register=None, on_update=None, on_verify=None,
                           library_scenes=[OLD_SCENE, NEW_SCENE], public_checks=[], new_scene=NEW_SCENE)
    task = {"family": "firelane-main", "taskDefinitionArn": OLD, "revision": 2, "cpu": "1024",
            "taskRoleArn": "app-role",
            "containerDefinitions": [{"name": c, "image": image, "essential": True,
                                      "secrets": [{"name": "SETTING", "valueFrom": "ref"}]}
                                     for c, image in BEFORE.items()]}
    monkeypatch.setenv("REGISTRY", REGISTRY)
    monkeypatch.setenv("EXPECTED_SCENE", NEW_SCENE)
    monkeypatch.setattr(release, "service_state", lambda: state(fake.arn))
    monkeypatch.setattr(release, "definition", lambda arn: {"taskDefinition": task, "tags": [
        {"key": "team", "value": "students"}, {"key": "aws:managed", "value": "example"}]})

    def info(component, key, value):
        if key == "imageDigest":
            assert value == BEFORE[component].split("@")[1]
            return {"imageDigest": value, "imageTags": [fake.tag]}
        assert key == "imageTag"
        if component not in fake.target:
            raise RuntimeError("missing image")
        return {"imageDigest": fake.target[component].split("@")[1]}

    def aws(name, operation, flag, payload):
        assert (name, operation, flag) == ("ecs", "register-task-definition", "--cli-input-json")
        fake.registered.append(json.loads(Path(payload.removeprefix("file://")).read_text("utf-8")))
        if fake.on_register:
            fake.on_register()
        return {"taskDefinition": {"taskDefinitionArn": NEW}}

    def update(arn):
        fake.updates.append(arn)
        fake.arn = arn
        if fake.on_update:
            fake.on_update(arn)

    def verify(arn, images):
        fake.verified.append((arn, images))
        if fake.on_verify:
            fake.on_verify(arn)
        return fake.new_scene if arn == NEW else OLD_SCENE

    def get_library(path):
        assert path == "/api/v1/scenarios?limit=100"
        fake.public_checks.append(path)
        return json.dumps({"items": [{"scene_fingerprint": scene} for scene in fake.library_scenes],
                           "next_cursor": None}).encode()

    monkeypatch.setattr(release, "image_info", info)
    monkeypatch.setattr(release, "aws", aws)
    monkeypatch.setattr(release, "set_revision", update)
    monkeypatch.setattr(release, "verify_live", verify)
    monkeypatch.setattr(release, "public_get", get_library)
    return fake


def test_release_registers_both_immutable_images_preserving_runtime_settings(service):
    release.deploy("v0.12")
    payload, = service.registered
    assert release.image_map(payload) == AFTER
    assert payload["tags"] == [{"key": "team", "value": "students"}]
    assert payload["taskRoleArn"] == "app-role" and payload["cpu"] == "1024"
    assert all(c["essential"] and c["secrets"][0]["valueFrom"] == "ref"
               for c in payload["containerDefinitions"])
    assert not (payload.keys() & release.READ_ONLY_FIELDS)
    assert service.updates == [NEW] and service.verified == [(NEW, AFTER)]


@pytest.mark.parametrize("failure", ["stale", "same-version", "missing-api", "read-only"])
def test_invalid_or_read_only_release_never_registers_or_updates(service, failure):
    tag = {"stale": "v0.9", "same-version": "v0.11.0"}.get(failure, "v0.12")
    if failure == "missing-api":
        del service.target["api"]
    with pytest.raises((ValueError, RuntimeError)):
        release.deploy(tag, check_only=failure == "read-only")
    assert not service.registered and not service.updates and not service.verified


@pytest.mark.parametrize("check_only", [True, False])
def test_identical_release_rechecks_running_pair_without_update(service, check_only, monkeypatch):
    service.target = BEFORE
    monkeypatch.setenv("EXPECTED_SCENE", OLD_SCENE)
    release.deploy("v0.11", check_only=check_only)
    assert service.verified == [(OLD, BEFORE)] and not service.updates and not service.registered


def test_incompatible_library_prevents_registration_and_update(service):
    service.library_scenes = [OLD_SCENE]
    with pytest.raises(RuntimeError, match="None of the stored scenarios"):
        release.deploy("v0.12")
    assert service.public_checks and not service.registered and not service.updates
    assert service.arn == OLD and not service.verified


def test_running_scene_differs_from_prepared_web_triggers_verified_rollback(service):
    service.new_scene = OLD_SCENE
    with pytest.raises(RuntimeError, match="verified build artifact"):
        release.deploy("v0.12")
    assert service.public_checks
    assert service.updates == [NEW, OLD] and service.arn == OLD
    assert service.verified == [(NEW, AFTER), (OLD, BEFORE)]


@pytest.mark.parametrize("expected", [None, "", "not-a-digest"])
def test_release_requires_prepared_fingerprint_before_touching_service(service, monkeypatch, expected):
    if expected is None:
        monkeypatch.delenv("EXPECTED_SCENE")
    else:
        monkeypatch.setenv("EXPECTED_SCENE", expected)
    monkeypatch.setattr(release, "service_state", lambda: pytest.fail("unexpected AWS call"))
    with pytest.raises(ValueError, match="fingerprint"):
        release.deploy("v0.12")
    assert not service.registered and not service.updates


def test_read_only_inspection_can_use_the_running_scene_without_build_output(service, monkeypatch):
    monkeypatch.delenv("EXPECTED_SCENE")
    service.target = BEFORE
    release.deploy("v0.11", check_only=True)
    assert service.verified == [(OLD, BEFORE)] and not service.updates and not service.registered


@pytest.mark.parametrize("failed", ["acknowledgement", "health"])
def test_failed_new_revision_rolls_back_and_checks_previous_image_pair(service, failed):
    def fail_new(arn):
        if arn == NEW:
            raise RuntimeError(failed)

    if failed == "acknowledgement":
        service.on_update = fail_new
    else:
        service.on_verify = fail_new
    with pytest.raises(RuntimeError, match=failed):
        release.deploy("v0.12")
    assert service.updates == [NEW, OLD] and service.arn == OLD
    assert service.verified[-1] == (OLD, BEFORE)


def test_lost_update_ack_with_stale_ecs_readback_still_restores_previous(service, monkeypatch):
    delayed = []

    def acknowledge(arn):
        if arn == NEW:
            delayed.extend([OLD, OLD])
            raise RuntimeError("lost acknowledgement")

    def read_state():
        return state(delayed.pop() if delayed else service.arn)

    service.on_update = acknowledge
    monkeypatch.setattr(release, "service_state", read_state)
    monkeypatch.setattr(release.time, "sleep", lambda _seconds: None)
    with pytest.raises(RuntimeError, match="lost acknowledgement"):
        release.deploy("v0.12")
    assert service.updates == [NEW, OLD]
    assert service.verified == [(OLD, BEFORE)]


def test_rejected_update_checks_current_service_without_extra_update(service, monkeypatch):
    elapsed = 0

    def sleep(seconds):
        nonlocal elapsed
        elapsed += seconds
        assert elapsed <= 120

    def reject(arn):
        service.updates.append(arn)
        raise RuntimeError("update rejected")

    monkeypatch.setattr(release.time, "monotonic", lambda: elapsed)
    monkeypatch.setattr(release.time, "sleep", sleep)
    monkeypatch.setattr(release, "set_revision", reject)
    with pytest.raises(RuntimeError, match="update rejected"):
        release.deploy("v0.12")
    assert service.updates == [NEW] and service.arn == OLD
    assert service.verified == [(OLD, BEFORE)]


@pytest.mark.parametrize("takeover", ["before-update", "during-checks"])
def test_release_does_not_overwrite_concurrent_service_change(service, takeover):
    def replace(*_args):
        service.arn = OTHER
        if takeover == "during-checks":
            raise RuntimeError("another deployment")

    if takeover == "before-update":
        service.on_register = replace
    else:
        service.on_verify = replace
    with pytest.raises(RuntimeError):
        release.deploy("v0.12")
    assert service.arn == OTHER
    assert service.updates == ([] if takeover == "before-update" else [NEW])


def test_await_stable_allows_propagation_but_rejects_rollback_after_observing_new(monkeypatch):
    monkeypatch.setattr(release.time, "sleep", lambda _seconds: None)
    states = iter([state(OLD), state(NEW)])
    monkeypatch.setattr(release, "service_state", lambda: next(states))
    release.await_stable(NEW, switching_from=OLD)
    pending = state(NEW)
    pending["deployments"][0]["rolloutState"] = "IN_PROGRESS"
    states = iter([pending, state(OLD)])
    with pytest.raises(RuntimeError, match="switched"):
        release.await_stable(NEW, switching_from=OLD)


@pytest.mark.parametrize("case", [
    "match-second-page", "empty", "unhealthy", "wrong-arch", "redirect", "bad-health",
    "wrong-gis", "wrong-3d", "invalid-scene", "bad-api", "all-incompatible", "looping-cursor",
])
def test_live_checks_runtime_digests_and_public_https(monkeypatch, case):
    amd64 = {"web": "sha256:" + "5" * 64, "api": "sha256:" + "6" * 64}
    arm64 = "sha256:" + "7" * 64
    scene = "a" * 64
    old_scene = "b" * 64
    next_cursor = "c2NlbmFyaW86Nw"  # scenario:7 as encoded by the production scenario API.
    manifest_path = "/scene3d/integrated/scene-version.json"
    paths = []
    cursors = []

    def aws(name, operation, *args):
        if (name, operation) == ("ecs", "list-tasks"):
            return {"taskArns": ["task"]}
        if (name, operation) == ("ecs", "describe-tasks"):
            containers = [{"name": c, "image": image, "imageDigest": amd64[c]}
                          for c, image in AFTER.items()]
            if case == "wrong-arch":
                containers[0]["imageDigest"] = arm64
            return {"failures": [], "tasks": [{"taskDefinitionArn": NEW, "containers": containers,
                    "healthStatus": "UNHEALTHY" if case == "unhealthy" else "HEALTHY"}]}
        assert (name, operation) == ("ecr", "batch-get-image")
        component = args[args.index("--repository-name") + 1].split("-")[-1]
        manifest = {"manifests": [
            {"platform": {"os": "linux", "architecture": arch}, "digest": digest}
            for arch, digest in (("amd64", amd64[component]), ("arm64", arm64))]}
        return {"failures": [], "images": [{"imageManifest": json.dumps(manifest)}]}

    def urlopen(request, timeout):
        url = urlparse(request.full_url)
        assert (url.scheme, url.netloc) == ("https", "firelane.co.kr")
        path = url.path
        paths.append(path)
        if path == "/healthz":
            body = b"maintenance" if case == "bad-health" else b"ok\n"
        elif path == "/":
            body = (ROOT / "web/index.html").read_bytes()
            if case == "wrong-gis":
                body = b"<html>maintenance</html>"
        elif path == "/scene3d/integrated/":
            html = "web/index.html" if case == "wrong-3d" else "scene3d/integrated/index.html"
            body = (ROOT / html).read_bytes()
        elif path == manifest_path:
            body = json.dumps({"format": "firelane.scene3d-version", "version": 1,
                               "scene_fingerprint": "invalid" if case == "invalid-scene" else scene}).encode()
        else:
            assert path == "/api/v1/scenarios" and request.get_header("X-dataset-id") == "simulation"
            query = parse_qs(url.query)
            assert query["limit"] == ["100"]
            cursor, = query.get("cursor", [None])
            assert cursor in {None, next_cursor} and cursor not in cursors
            cursors.append(cursor)
            if case == "bad-api":
                page = {"items": {}, "next_cursor": None}
            elif case == "empty":
                page = {"items": [], "next_cursor": None}
            elif cursor is None or case == "looping-cursor":
                page = {"items": [{"scene_fingerprint": old_scene}], "next_cursor": next_cursor}
            else:
                digest = old_scene if case == "all-incompatible" else scene
                page = {"items": [{"scene_fingerprint": digest}], "next_cursor": None}
            body = json.dumps(page).encode()
        response = io.BytesIO(body)
        response.status = 200
        response.geturl = lambda: "https://other.example/" if case == "redirect" else request.full_url
        return response

    monkeypatch.setattr(release, "aws", aws)
    monkeypatch.setattr(release.urllib.request, "urlopen", urlopen)
    if case not in {"match-second-page", "empty"}:
        with pytest.raises(RuntimeError):
            release.verify_live(NEW, AFTER)
        if case in {"unhealthy", "wrong-arch"}:
            assert paths == []
        if case in {"all-incompatible", "looping-cursor"}:
            assert cursors == [None, next_cursor]
    else:
        release.verify_live(NEW, AFTER)
        assert set(paths) == {"/healthz", "/", "/scene3d/integrated/", manifest_path, "/api/v1/scenarios"}
        assert cursors == ([None] if case == "empty" else [None, next_cursor])
