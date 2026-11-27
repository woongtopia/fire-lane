"""Verify release ancestry, reuse immutable ECR images and roll both ECS containers together."""

import argparse
import copy
import json
import os
import re
import subprocess
import tempfile
import time
import urllib.request
from pathlib import Path
from urllib.parse import urlencode

CLUSTER = SERVICE = FAMILY = "firelane-main"
COMPONENTS = ("web", "api")
ORIGIN = "https://firelane.co.kr"
VERSION = re.compile(r"v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:\.(0|[1-9][0-9]*))?", re.ASCII)
DIGEST = re.compile(r"sha256:[a-f0-9]{64}")
READ_ONLY_FIELDS = {
    "taskDefinitionArn", "revision", "status", "requiresAttributes", "compatibilities",
    "registeredAt", "registeredBy", "deregisteredAt",
}


def version(tag):
    match = VERSION.fullmatch(tag)
    if not match or len(tag) > 128:
        raise ValueError("Expected a release such as v0.12 or v0.12.1")
    return tuple(int(n or 0) for n in match.groups())


def command(*args):
    return subprocess.check_output(args, text=True).strip()


def output(name, value):
    with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as fp:
        fp.write(f"{name}={value}\n")


def verify(tag):
    version(tag)
    if os.environ["GITHUB_REF"] != "refs/tags/" + tag:
        raise ValueError("Expected a tag push")
    commit = command("git", "rev-parse", f"refs/tags/{tag}^{{commit}}")
    event_commit = command("git", "rev-parse", os.environ["GITHUB_SHA"] + "^{commit}")
    tagged = command("gh", "api", f"repos/{os.environ['GITHUB_REPOSITORY']}/git/ref/tags/{tag}",
                     "--jq", ".object.sha")
    remote_commit = command("git", "rev-parse", tagged + "^{commit}")
    history = command("git", "rev-list", "--first-parent", "HEAD").splitlines()
    if (commit != event_commit or commit != remote_commit or commit not in history
            or commit != os.environ.get("RELEASE_COMMIT", commit)):
        raise ValueError("The live tag, event and approved main history do not match")
    output("commit", commit)


def aws(service, operation, *args, allow_missing_image=False):
    result = subprocess.run(["aws", service, operation, *args, "--output", "json"],
                            text=True, capture_output=True)
    if result.returncode:
        if allow_missing_image and "(ImageNotFoundException)" in result.stderr:
            return None
        code = re.search(r"\(([A-Za-z0-9_.-]+)\)", result.stderr)
        raise RuntimeError(f"AWS {operation} failed: {code[1] if code else result.returncode}")
    return json.loads(result.stdout)


def image_info(component, key, value, *, optional=False):
    info = aws("ecr", "describe-images", "--repository-name", "firelane/main-" + component,
               "--image-ids", f"{key}={value}", allow_missing_image=optional)
    if info is None:
        return None
    detail, = info["imageDetails"]
    if not DIGEST.fullmatch(detail["imageDigest"]):
        raise ValueError("Invalid ECR digest")
    return detail


def existing(tag):
    component = os.environ["COMPONENT"]
    if component not in COMPONENTS:
        raise ValueError("Unknown image component")
    detail = image_info(component, "imageTag", tag, optional=True)
    if detail:
        image = f"{os.environ['REGISTRY']}/firelane/main-{component}@{detail['imageDigest']}"
        subprocess.run(["docker", "pull", "--platform", "linux/amd64", image], check=True)
        labels = json.loads(command("docker", "image", "inspect", image,
                                    "--format", "{{json .Config.Labels}}")) or {}
        if (labels.get("org.opencontainers.image.revision") != os.environ["RELEASE_COMMIT"]
                or labels.get("org.opencontainers.image.version") != tag):
            raise ValueError(f"Existing {component} release label disagrees with the Git event")
    output("present", str(detail is not None).lower())


def service_state():
    reply = aws("ecs", "describe-services", "--cluster", CLUSTER, "--services", SERVICE)
    if reply.get("failures") or len(reply["services"]) != 1:
        raise RuntimeError("The production ECS service was not found")
    return reply["services"][0]


def definition(arn):
    reply = aws("ecs", "describe-task-definition", "--task-definition", arn, "--include", "TAGS")
    if reply["taskDefinition"]["family"] != FAMILY:
        raise ValueError("Wrong ECS task family")
    return reply


def image_map(task):
    images = {c["name"]: c["image"] for c in task["containerDefinitions"]}
    if set(images) != set(COMPONENTS) or len(task["containerDefinitions"]) != len(COMPONENTS):
        raise ValueError("Expected exactly the production web and API containers")
    return images


def replacement(current, images):
    payload = copy.deepcopy(current["taskDefinition"])
    image_map(payload)
    for name in READ_ONLY_FIELDS:
        payload.pop(name, None)
    for container in payload["containerDefinitions"]:
        container["image"] = images[container["name"]]
    payload["tags"] = [tag for tag in current.get("tags", []) if not tag["key"].startswith("aws:")]
    return payload


def stable(state, arn):
    if len(state["deployments"]) != 1 or state["taskDefinition"] != arn:
        return False
    dep = state["deployments"][0]
    return (dep["taskDefinition"] == arn and dep["rolloutState"] == "COMPLETED"
            and state["pendingCount"] == 0 and state["desiredCount"] == state["runningCount"] > 0)


def await_stable(arn, *, switching_from=None):
    deadline = time.monotonic() + 1200
    propagation_deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        state = service_state()
        if stable(state, arn):
            return
        if state["taskDefinition"] == switching_from and time.monotonic() < propagation_deadline:
            time.sleep(5)
            continue
        if state["taskDefinition"] == arn:
            switching_from = None
        if (state["taskDefinition"] != arn or any(d.get("rolloutState") == "FAILED"
                for d in state["deployments"] if d["taskDefinition"] == arn)):
            raise RuntimeError("ECS switched revisions or reported a failed rollout")
        time.sleep(15)
    raise TimeoutError("Production service did not stabilize within 20 minutes")


def allowed_digests(component, index):
    reply = aws("ecr", "batch-get-image", "--repository-name", "firelane/main-" + component,
                "--image-ids", "imageDigest=" + index)
    if reply["failures"] or len(reply["images"]) != 1:
        raise RuntimeError("Cannot verify the runtime image in ECR")
    manifest = json.loads(reply["images"][0]["imageManifest"])
    children = {i["digest"] for i in manifest.get("manifests", [])
                if i.get("platform", {}).get("os") == "linux"
                and i["platform"].get("architecture") == "amd64"}
    return {index, *children}


def verify_live(arn, images):
    ids = aws("ecs", "list-tasks", "--cluster", CLUSTER, "--service-name", SERVICE,
              "--desired-status", "RUNNING")["taskArns"]
    if not ids:
        raise RuntimeError("No production tasks running")
    reply = aws("ecs", "describe-tasks", "--cluster", CLUSTER, "--tasks", *ids)
    digests = {name: allowed_digests(name, image.split("@")[1]) for name, image in images.items()}
    if reply["failures"] or len(reply["tasks"]) != len(ids):
        raise RuntimeError("Cannot inspect all running production tasks")
    for task in reply["tasks"]:
        if task["taskDefinitionArn"] != arn or task["healthStatus"] != "HEALTHY":
            raise RuntimeError("A running task has the wrong revision or failed health checks")
        if image_map({"containerDefinitions": task["containers"]}) != images:
            raise RuntimeError("The live web/API pair does not match the release")
        for container in task["containers"]:
            if container.get("imageDigest") not in digests[container["name"]]:
                raise RuntimeError("The actual runtime image digest differs from ECR")
    return check_public_site()


def public_get(path):
    request = urllib.request.Request(ORIGIN + path, headers={"X-Dataset-Id": "simulation"})
    with urllib.request.urlopen(request, timeout=25) as response:
        if response.status != 200 or response.geturl() != ORIGIN + path:
            raise RuntimeError("The public release check failed: " + path.split("?")[0])
        return response.read()


def check_public_site():
    if public_get("/healthz").strip() != b"ok":
        raise RuntimeError("Unexpected web readiness response")
    for path, script in (("/", b"./js/main.js"), ("/scene3d/integrated/", b"../vehicles/playground/main.js")):
        if script not in public_get(path):
            raise RuntimeError("The public page is missing its entry point: " + path)
    scene = json.loads(public_get("/scene3d/integrated/scene-version.json"))
    fingerprint = scene["scene_fingerprint"]
    if (scene["format"] != "firelane.scene3d-version" or scene["version"] != 1
            or not re.fullmatch(r"[0-9a-f]{64}", fingerprint)):
        raise RuntimeError("Invalid published 3D scene version")
    check_library(fingerprint)
    return fingerprint


def check_library(fingerprint):
    path = "/api/v1/scenarios?limit=100"
    cursors = set()
    total = 0
    while True:
        page = json.loads(public_get(path))
        items = page["items"]
        if not isinstance(items, list):
            raise RuntimeError("Invalid production scenario list")
        total += len(items)
        if any(row["scene_fingerprint"] == fingerprint for row in items):
            return
        cursor = page["next_cursor"]
        if cursor is None:
            break
        if not isinstance(cursor, str) or not cursor or cursor in cursors:
            raise RuntimeError("Invalid production scenario pagination")
        cursors.add(cursor)
        path = "/api/v1/scenarios?" + urlencode({"limit": 100, "cursor": cursor})
    if total:
        raise RuntimeError("None of the stored scenarios is compatible with the published scene")


def recover(previous, candidate, before, *, update_acknowledged):
    # UpdateService may be accepted before a network failure. The first reads can
    # still show the old revision, so allow ECS to publish the accepted change.
    deadline = time.monotonic() + 90
    live = service_state()["taskDefinition"]
    while not update_acknowledged and live == previous and time.monotonic() < deadline:
        time.sleep(5)
        live = service_state()["taskDefinition"]
    if live == candidate:
        set_revision(previous)
        live = previous
    if live == previous:
        await_stable(previous, switching_from=candidate)
        verify_live(previous, before)
        print("Verified recovery to the previous production revision")


def set_revision(arn):
    aws("ecs", "update-service", "--cluster", CLUSTER, "--service", SERVICE,
        "--task-definition", arn)


def verify_candidate(arn, images, expected_scene):
    actual_scene = verify_live(arn, images)
    if expected_scene and expected_scene != actual_scene:
        raise RuntimeError("The published scene differs from the verified build artifact")


def deploy(tag, *, check_only=False):
    expected_scene = os.environ.get("EXPECTED_SCENE")
    if (not check_only or expected_scene is not None) and not re.fullmatch("[0-9a-f]{64}", expected_scene or ""):
        raise ValueError("Invalid scene fingerprint from the release build")
    state = service_state()
    previous = state["taskDefinition"]
    # A runner may have been interrupted during an earlier update.
    await_stable(previous)
    current = definition(previous)
    before = image_map(current["taskDefinition"])
    target = {}
    for component in COMPONENTS:
        prefix = f"{os.environ['REGISTRY']}/firelane/main-{component}@"
        if not before[component].startswith(prefix):
            raise ValueError("The live task must use a digest from its production repository")
        old = image_info(component, "imageDigest", before[component][len(prefix):])
        deployed_tags = [version(t) for t in old.get("imageTags", []) if VERSION.fullmatch(t)]
        if not deployed_tags or version(tag) < max(deployed_tags):
            raise ValueError("An older release cannot replace a newer live release")
        target[component] = prefix + image_info(component, "imageTag", tag)["imageDigest"]
        if version(tag) == max(deployed_tags) and target[component] != before[component]:
            raise ValueError("The same version cannot identify two different images")
    if target == before:
        verify_candidate(previous, target, expected_scene)
        print(f"{tag} already deployed and healthy")
        return
    if check_only:
        raise RuntimeError("The requested ECR images differ from the running service")
    if expected_scene:
        check_library(expected_scene)
    with tempfile.TemporaryDirectory() as tmp:
        data = Path(tmp) / "definition.json"
        data.write_text(json.dumps(replacement(current, target)), encoding="utf-8")
        registered = aws("ecs", "register-task-definition", "--cli-input-json", "file://" + str(data))
    arn = registered["taskDefinition"]["taskDefinitionArn"]
    if not stable(service_state(), previous):
        raise RuntimeError("Production changed during preparation. Rerun after it stabilizes.")
    acknowledged = False
    try:
        set_revision(arn)
        acknowledged = True
        await_stable(arn, switching_from=previous)
        verify_candidate(arn, target, expected_scene)
    except Exception:
        recover(previous, arn, before, update_acknowledged=acknowledged)
        raise
    print(f"{tag} deployed and verified on {arn.rsplit('/', 1)[-1]}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("verify", "existing", "deploy", "check-live"))
    args = parser.parse_args()
    release_tag = os.environ["GITHUB_REF_NAME"]
    version(release_tag)
    if args.operation == "check-live":
        deploy(release_tag, check_only=True)
    else:
        {"verify": verify, "existing": existing, "deploy": deploy}[args.operation](release_tag)
