"""Install a verified committed release on the existing EC2, preserving its data.

Run as root through SSM. Configuration and credentials live outside releases.
Schema changes require the documented backup/restore and migration procedure.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.request
from pathlib import Path, PurePosixPath

COMPOSE_FILES = (
    "docker-compose.yml", "infra/api/compose.ec2.yml", "infra/api/compose.ai.yml",
    "infra/api/compose.trial.yml", "infra/api/compose.ec2-https.yml",
    "infra/api/compose.ec2-team.yml",
)
AI_SHARED_JS = (
    "web/js/package.json", "web/js/segmentation-preview.js", "web/js/segmentation-line.js",
    "web/js/road-roi.js", "web/js/road-minimum.js",
)
# web/data 밖에서 API 이미지에 복사하는 자료. 바뀌면 이미지를 다시 만든다(DECISIONS §453).
API_WEB_FILES = ("web/real-cctv-sites.geojson",)
LOCAL_TOOL_URLS = ("/api-check.html", "/scene3d/?mode=fixture", "/scene3d/index.html")
DEFAULT_MIN_FREE_BYTES = 6 * 1024 ** 3
# Fit transfer, worst-case build, verification, and rollback inside SSM's
# executionTimeout. Regression tests compare this budget with the dispatcher.
CONTAINER_LOOKUP_SECONDS = 10
COMPOSE_CONFIG_SECONDS = 20
IMAGE_BUILD_SECONDS = 600
COMPOSE_SWITCH_SECONDS = 60
SERVICE_CHECK_SECONDS = 60
SERVICE_PROBE_SECONDS = 40
SERVICE_COMMAND_SECONDS = 10
SERVICE_HTTP_SECONDS = 5
SERVICE_CHECK_ATTEMPTS = 3
SERVICE_RETRY_SECONDS = 5
COMMAND_CLEANUP_SECONDS = 5


class DeployError(ValueError):
    """A deployment was refused or failed; never include secret command output."""


class CommandCleanupFailed(DeployError):
    """Do not run another command while the interrupted command may still run."""


def emit(event, **fields):
    try:
        print(" ".join([f"event={event}", *(f"{key}={value}" for key, value in fields.items())]), flush=True)
    except OSError:
        pass


def sha(data):
    return hashlib.sha256(data).hexdigest()


def run_command(args, *, cwd=None, env=None, timeout=120):
    try:
        process = subprocess.Popen(
            args, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, start_new_session=os.name == "posix",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except OSError as error:
        raise DeployError("command_unavailable_or_timeout") from error
    try:
        stdout, _ = process.communicate(timeout=timeout)
    except BaseException as error:
        _stop_command(process)
        if isinstance(error, (OSError, subprocess.TimeoutExpired)):
            raise DeployError("command_unavailable_or_timeout") from None
        raise
    if process.returncode:
        # Compose errors can contain interpolated environment or secret values.
        _stop_command(process)
        raise DeployError("command_failed")
    return stdout


def _stop_command(process):
    """Stop the CLI and Compose plugin before retry/rollback (model_health pattern).

    This tool is sent to EC2 on its own, so it cannot import the API package.
    Always signal the group, even if the direct CLI has already exited.
    """
    deadline = time.monotonic() + COMMAND_CLEANUP_SECONDS
    try:
        if os.name == "posix":
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        elif process.poll() is None:
            subprocess.run(
                ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                timeout=COMMAND_CLEANUP_SECONDS, check=True,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        process.communicate(timeout=max(0, deadline - time.monotonic()))
    except BaseException:
        raise CommandCleanupFailed("command_cleanup_failed_manual_recovery_required") from None


def verified_members(package, commit):
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise DeployError("invalid_commit")
    sums = (package / "SHA256SUMS").read_text(encoding="ascii").splitlines()
    expected = {}
    for line in sums:
        match = re.fullmatch(r"([0-9a-f]{64})  (source.tar.gz|manifest.json)", line)
        if not match or match[2] in expected:
            raise DeployError("invalid_checksums")
        expected[match[2]] = match[1]
    if set(expected) != {"source.tar.gz", "manifest.json"}:
        raise DeployError("missing_checksums")
    for name, digest in expected.items():
        if sha((package / name).read_bytes()) != digest:
            raise DeployError("package_checksum_mismatch")
    manifest = json.loads((package / "manifest.json").read_bytes())
    if (manifest.get("schema") != "firelane.ec2-team-package/1"
            or manifest.get("commit") != commit
            or manifest["source_archive"]["sha256"] != expected["source.tar.gz"]):
        raise DeployError("manifest_commit_mismatch")
    files = {item["path"]: item for item in manifest["files"]}
    if len(files) != len(manifest["files"]):
        raise DeployError("duplicate_manifest_member")
    members = {}
    with tarfile.open(package / "source.tar.gz", "r:gz") as archive:
        for member in archive:
            path = PurePosixPath(member.name)
            if (not member.isfile() or member.name in members or member.name not in files
                    or path.is_absolute() or ".." in path.parts or "\\" in member.name
                    or str(path) != member.name or ":" in member.name
                    or any(ord(char) < 32 or ord(char) == 127 for char in member.name)
                    or any(part.startswith(".") for part in path.parts if part != ".dockerignore")
                    or any(part in {"models", "experiments", "raw", "node_modules"} for part in path.parts)):
                raise DeployError("unsafe_archive_member")
            if member.size > 100 * 1024 * 1024 or sum(len(data) for data in members.values()) + member.size > 300 * 1024 * 1024:
                raise DeployError("package_too_large")
            data = archive.extractfile(member).read()
            if sha(data) != files[member.name]["sha256"] or len(data) != files[member.name]["bytes"]:
                raise DeployError("member_checksum_mismatch")
            members[member.name] = data
    if set(members) != set(files) or any(name not in members for name in COMPOSE_FILES):
        raise DeployError("incomplete_package")
    return members


def atomic_json(path, value):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value, sort_keys=True) + "\n", encoding="utf-8")
    temporary.chmod(0o600)
    temporary.replace(path)


def schema_fingerprint(release):
    files = [release / "alembic.ini", *sorted((release / "migrations").rglob("*"))]
    return {path.relative_to(release).as_posix(): sha(path.read_bytes()) for path in files if path.is_file()}


def image_fingerprint(release):
    # Match API Dockerfile COPY sources. Deliberately rebuild on API tooling/data
    # changes, while plain GIS/3D HTML/JS updates reuse the existing AI image.
    files = [release / "pyproject.toml", release / "uv.lock", release / ".dockerignore"]
    files.extend(release / name for name in (*AI_SHARED_JS, *API_WEB_FILES))
    for prefix in ("src", "tools", "infra/api", "web/data"):
        files.extend(sorted((release / prefix).rglob("*")))
    return {path.relative_to(release).as_posix(): sha(path.read_bytes()) for path in files if path.is_file()}


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def verify_service(config, runner=None):
    """Check existing probes and auth boundaries without copying credentials.

    The API container reads its already mounted DB/storage/model configuration.
    Protected releases retain their 401 boundary. The explicit public-demo
    container setting requires usable anonymous pages/API, without visitor sessions.
    Reading the running setting also verifies an old protected release on rollback.
    """
    runner = run_command if runner is None else runner
    deadline = time.monotonic() + SERVICE_CHECK_SECONDS

    def remaining(limit):
        seconds = deadline - time.monotonic()
        if seconds <= 0:
            raise DeployError("service_check_deadline_exceeded")
        return min(limit, seconds)

    project = config["project"]
    host = config["public_host"]
    label = r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
    if (not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,62}", project)
            or len(host) > 253 or not re.fullmatch(label + r"(?:\." + label + r")*", host)):
        raise DeployError("invalid_verification_target")
    containers = {}
    for service in ("api", "edge"):
        result = runner(["docker", "ps", "-q", "--filter", f"label=com.docker.compose.project={project}",
                         "--filter", f"label=com.docker.compose.service={service}"],
                        timeout=remaining(SERVICE_COMMAND_SECONDS))
        ids = result.decode("ascii").split()
        if len(ids) != 1:
            raise DeployError("verification_service_not_unique")
        containers[service] = ids[0]
    # Reuse the same functions as firelane_api.__main__, rather than making an
    # alternate DB/storage/model readiness implementation for deployment. Import
    # the probe from the running image so rollback uses that release's criteria.
    probe = (
        "import json,logging,os;from pathlib import Path;"
        "from firelane_api.__main__ import local_connection_factory;"
        "from firelane_api.health import HealthService,postgres_probe;"
        "from firelane_api.storage_config import load_object_storage;"
        "from firelane_api.model_health import ModelReadinessProbe;"
        "logging.disable(logging.CRITICAL);"
        "factory=local_connection_factory(host='db',port=5432,"
        "password_path=Path('/run/secrets/postgres_api_password'));"
        "storage=load_object_storage(Path(os.environ['FIRELANE_STORAGE_CONFIG']),factory);"
        "model=ModelReadinessProbe([os.environ['FIRE_LANE_SEGMENT_PYTHON'],'-B',"
        "os.environ['FIRELANE_MODEL_HEALTH_CHECK'],'--model-dir',os.environ['FIRE_LANE_SEGFORMER_MODEL']]);"
        "status,health=HealthService({'db':postgres_probe(factory),"
        "'storage':storage.store.check_bucket,'model':model}).check();"
        "health['dependencies']['_public_demo']=os.environ.get('FIRE_LANE_API_PUBLIC_DEMO','false');"
        "print(json.dumps(health['dependencies'],sort_keys=True))"
    )
    dependencies = json.loads(runner(["docker", "exec", containers["api"], "python", "-c", probe],
                                     timeout=remaining(SERVICE_PROBE_SECONDS)))
    if any(dependencies.get(name) != "ready" for name in ("api", "db", "storage", "model")):
        raise DeployError("required_dependencies_not_ready")
    public_mode = dependencies.get("_public_demo", "false")
    if public_mode not in ("true", "false"):
        raise DeployError("invalid_public_demo_setting")
    # worker=unknown is the existing deployment's documented state, not ready.
    runner(["docker", "exec", containers["edge"], "nginx", "-t"],
           timeout=remaining(SERVICE_COMMAND_SECONDS))
    pages = ("/", "/scene3d/integrated/")
    local_tools_public = config.get("local_tools_public", True)
    if local_tools_public:
        pages += ("/api-check.html",)

    def open_response(request, expected_status):
        # Removed local tools must return 404 at the requested URL itself.
        # Keep the existing redirect behavior for normal pages and API probes.
        open_url = (urllib.request.build_opener(_NoRedirect()).open
                    if expected_status == 404 else urllib.request.urlopen)
        try:
            return open_url(request, timeout=remaining(SERVICE_HTTP_SECONDS))
        except urllib.error.HTTPError as error:
            return error

    if public_mode == "true":
        def get(path, *, headers=None, status=200, as_json=True):
            request = urllib.request.Request("https://" + host + path, headers=headers or {})
            response = open_response(request, status)
            with response:
                if response.status != status or response.headers.get("Set-Cookie"):
                    raise DeployError("public_demo_boundary_changed")
                if as_json:
                    return json.load(response)
                if not response.headers.get("Content-Type", "").startswith("text/html"):
                    raise DeployError("unexpected_public_page")
                if b'id="login-form"' in response.read(1024 * 1024):
                    raise DeployError("unexpected_public_login_form")
            remaining(SERVICE_CHECK_SECONDS)

        mode = get("/api/photo-mode")
        if mode != {"mode": "shared", "auth": "public"}:
            raise DeployError("unexpected_public_photo_mode")
        access = get("/api/v1/session")
        if (access.get("access_mode") != "public" or access.get("actor_id") != "public-demo"
                or access.get("role") != "reviewer" or access.get("expires_at") is not None
                or access.get("datasets") != ["real", "simulation"]):
            raise DeployError("unexpected_public_access")
        for dataset in ("real", "simulation"):
            catalog = get("/api/v1/catalog", headers={"X-Dataset-Id": dataset})
            if catalog.get("dataset_id") != dataset:
                raise DeployError("unexpected_public_catalog")
        if not local_tools_public:
            for path in LOCAL_TOOL_URLS:
                get(path, status=404, as_json=False)
        for path in pages:
            get(path, as_json=False)
        rejected = get("/api/v1/catalog", headers={"X-Dataset-Id": "simulation",
                       "Authorization": "Bearer deployment-invalid-token"}, status=401)
        if rejected.get("error", {}).get("code") != "authentication_required":
            raise DeployError("unexpected_api_auth_response")
        remaining(SERVICE_CHECK_SECONDS)
        return
    urls = [("http://127.0.0.1:8001/api/v1/health", 401),
            *(("https://" + host + path, 401) for path in pages)]
    if not local_tools_public:
        urls.extend(("https://" + host + path, 404) for path in LOCAL_TOOL_URLS)
    for index, (url, expected_status) in enumerate(urls):
        request = urllib.request.Request(url)
        response = open_response(request, expected_status)
        with response:
            if response.status != expected_status:
                raise DeployError("authentication_boundary_changed")
            if index == 0 and json.load(response).get("error", {}).get("code") != "authentication_required":
                raise DeployError("unexpected_api_auth_response")
        remaining(SERVICE_CHECK_SECONDS)


def wait_for_service(config, checker=verify_service, attempts=SERVICE_CHECK_ATTEMPTS, *, release=None):
    if release is not None:
        # Before switching and on rollback, use the checked release's page set.
        # Older releases still publish the API check page; new packages omit it.
        config = {**config, "local_tools_public": (release / "infra/web/api-check.html").is_file()}
    for attempt in range(attempts):
        try:
            checker(config)
            return
        except CommandCleanupFailed:
            raise
        except (DeployError, OSError, ValueError, urllib.error.URLError):
            if attempt + 1 == attempts:
                raise DeployError("service_verification_failed") from None
            time.sleep(SERVICE_RETRY_SECONDS)


def deploy(package, commit, config, *, runner=run_command, checker=verify_service):
    release_root = Path(config["release_root"]).resolve()
    state_path = Path(config["state_file"])
    state = json.loads(state_path.read_bytes())
    previous = Path(state["release"]).resolve()
    if not previous.is_relative_to(release_root) or not previous.is_dir():
        raise DeployError("previous_release_outside_root")
    if state["commit"] == commit:
        wait_for_service(config, checker, release=previous)
        emit("dev_deploy", outcome="already_current", commit=commit)
        return state
    members = verified_members(package, commit)
    # Check migrations in memory before writing files or changing any container.
    incoming_schema = {name: sha(data) for name, data in members.items()
                       if name == "alembic.ini" or name.startswith("migrations/")}
    if incoming_schema != schema_fingerprint(previous):
        raise DeployError("schema_changed_manual_backup_migration_required")
    release = release_root / commit / "code"
    if release.resolve() != release or (release_root / commit).is_symlink():
        raise DeployError("linked_release_refused")
    if release.exists():
        # Retry only if the exact failed release remains intact.
        if any(not (release / name).is_file() or (release / name).read_bytes() != data
               for name, data in members.items()):
            raise DeployError("existing_release_differs")
    else:
        release.mkdir(parents=True)
        for name, data in members.items():
            target = release / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
    for name, source in ((".env", config["env_file"]), (".secrets", config["secrets_dir"])):
        target = release / name
        source = Path(source).resolve(strict=True)
        if target.is_symlink():
            if target.resolve() != source:
                raise DeployError("configuration_link_changed")
        elif target.exists():
            raise DeployError("configuration_overwrite_refused")
        else:
            target.symlink_to(source, target_is_directory=source.is_dir())
    environment = dict(os.environ, FIRELANE_API_AI_IMAGE=state["image"])
    project = config["project"]
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,62}", project):
        raise DeployError("invalid_project")

    def compose(directory, *args, timeout=COMPOSE_SWITCH_SECONDS):
        command = ["docker", "compose", "--project-name", project, "--env-file", config["env_file"]]
        for file in COMPOSE_FILES:
            command.extend(["-f", str(directory / file)])
        return runner([*command, "--profile", "api", *args], cwd=directory,
                      env=environment, timeout=timeout)

    # Confirm we target the existing project, never implicitly start a new DB.
    containers = runner(["docker", "ps", "-q", "--filter", f"label=com.docker.compose.project={project}",
                         "--filter", "label=com.docker.compose.service=db"], timeout=CONTAINER_LOOKUP_SECONDS)
    if not containers.strip():
        raise DeployError("existing_database_not_running")
    compose(release, "config", "--quiet", timeout=COMPOSE_CONFIG_SECONDS)
    new_image = state["image"]
    if image_fingerprint(release) != image_fingerprint(previous):
        minimum = config.get("min_free_bytes", DEFAULT_MIN_FREE_BYTES)
        if type(minimum) is not int or minimum < 0:
            raise DeployError("invalid_minimum_free_space")
        if shutil.disk_usage(release_root).free < minimum:
            raise DeployError("insufficient_build_disk_space")
        new_image = "firelane-api-ai:" + commit
        environment["FIRELANE_API_AI_IMAGE"] = new_image
        compose(release, "build", "api", timeout=IMAGE_BUILD_SECONDS)
    else:
        environment["FIRELANE_API_AI_IMAGE"] = new_image
    wait_for_service(config, checker, attempts=1, release=previous)
    switched = False
    try:
        switched = True  # A failing compose can still have partially replaced API.
        compose(release, "up", "-d", "--no-deps", "--no-build", "--force-recreate", "api", "edge")
        wait_for_service(config, checker, release=release)
        updated = {"commit": commit, "release": str(release), "image": new_image,
                   "previous": state}
        # Keep only current + one prior state, no recursive state growth.
        updated["previous"] = {key: state[key] for key in ("commit", "release", "image")}
        atomic_json(state_path, updated)
        emit("dev_deploy", outcome="success", commit=commit)
        return updated
    except CommandCleanupFailed:
        emit("dev_deploy", outcome="cleanup_failed", commit=commit)
        raise  # An overlapping rollback could be overwritten by the old command.
    except BaseException:
        if switched:
            environment["FIRELANE_API_AI_IMAGE"] = state["image"]
            try:
                compose(previous, "up", "-d", "--no-deps", "--no-build", "--force-recreate", "api", "edge")
                wait_for_service(config, checker, release=previous)
                emit("dev_deploy", outcome="rolled_back", commit=commit)
            except BaseException:
                emit("dev_deploy", outcome="rollback_failed", commit=commit)
                raise DeployError("rollback_failed_manual_recovery_required") from None
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--package-dir", type=Path, required=True)
    parser.add_argument("--commit", required=True)
    args = parser.parse_args()
    try:
        import fcntl  # Linux EC2 only; unit tests call deploy with an injected runner.
        config = json.loads(args.config.read_bytes())
        if os.geteuid() != 0 or args.config.stat().st_mode & 0o077:
            raise DeployError("root_only_configuration_required")
        with Path(config["state_file"]).with_suffix(".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            def interrupted(_signum, _frame):
                raise DeployError("interrupted")
            signal.signal(signal.SIGTERM, interrupted)
            deploy(args.package_dir, args.commit, config)
    except Exception as error:
        reason = str(error) if isinstance(error, DeployError) else type(error).__name__
        emit("dev_deploy", outcome="failed", reason=reason)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
