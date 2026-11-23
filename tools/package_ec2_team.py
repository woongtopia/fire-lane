"""Package one committed API/GIS/3D version without copying local configuration.

The committed preparation helper runs in an isolated snapshot. Its source inputs
are retained only for validation; the ledger and processed GIS input are not
runtime deployment files. This command never changes the checkout or Git index.
"""

from __future__ import annotations

import argparse
import ast
import fnmatch
import gzip
import hashlib
import io
import json
import os
import re
import shlex
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path, PurePosixPath

REPO = Path(__file__).resolve().parents[1]
ROOT_FILES = frozenset({
    "pyproject.toml", "uv.lock", "alembic.ini", "docker-compose.yml",
    ".dockerignore", "Dockerfile", "sources.yaml",
})
ARCHIVE_ROOTS = (*sorted(ROOT_FILES), "web", "scene3d", "src", "tools", "infra", "migrations",
                 "data/processed/segments.geojson")
PREPARATION_ONLY = frozenset({
    "scene3d/data/building_ledger.csv", "data/processed/segments.geojson",
})
GENERATED = (
    "scene3d/gis/generated/expansion.json",
    "scene3d/cctv/generated/camera-expansion.json",
    "scene3d/integrated/scene-version.json",
)
TEAM_CCTV_SOURCE = "web/real-cctv-sites.geojson"
PREPARATION_REFERENCES = frozenset({
    "scene3d/gis/generated/site.json", "scene3d/gis/expansion-scope.json",
    "scene3d/cctv/generated/cameras.json", "web/data/cctv.geojson",
    "tools/build_scene_version.mjs", TEAM_CCTV_SOURCE,
    "src/contracts/__init__.py", "src/contracts/cctv.py",
})
ADMIN_TOOLS = frozenset({
    "tools/api_tokens.py", "tools/db_backup.py", "tools/db_bootstrap.py",
    "tools/db_check_privileges.py", "tools/db_load_roads.py", "tools/prepare_scene3d.py",
})
# Keep developer pages and synthetic scenes in the checkout, not EC2 releases.
# app/press.js and the core/view modules are shared by the integrated screen.
LOCAL_ONLY_RUNTIME_PATTERNS = (
    "infra/web/api-check.html",
    "scene3d/index.html", "scene3d/style.css",
    "scene3d/app/main.js", "scene3d/app/request.js",
    "scene3d/app/status-text.js", "scene3d/app/recover.js",
    "scene3d/fixtures/synthetic-*.scene.json", "scene3d/fixtures/trial-road.js",
)
RUNTIME_SUFFIXES = frozenset({
    ".py", ".js", ".mjs", ".html", ".css", ".json", ".geojson", ".svg", ".png",
    ".jpg", ".jpeg", ".webp", ".ico", ".woff", ".woff2", ".pbf", ".bin", ".glb",
    ".gltf", ".yaml", ".yml", ".toml", ".txt", ".conf", ".template", ".mako",
})
FORBIDDEN_SUFFIXES = frozenset({
    ".pdf", ".doc", ".docx", ".ppt", ".pptx", ".xls", ".xlsx", ".csv", ".tsv",
    ".zip", ".tar", ".gz", ".mp4", ".mov", ".avi", ".pem", ".key", ".p12", ".tf",
    ".tfvars", ".tfstate", ".tfplan", ".pyc",
})
OUTPUT_NAMES = ("source.tar.gz", "manifest.json", "SHA256SUMS")


class PackagingError(ValueError):
    """An unsafe or unverified package was refused."""


def _git(repo: Path, *args: str) -> bytes:
    result = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, check=False)
    if result.returncode:
        # Git errors may contain remote addresses or credential-helper details.
        raise PackagingError(f"Git operation failed: {args[0]}")
    return result.stdout


def _safe_relative(value: str) -> str:
    path = PurePosixPath(value)
    if (not value or path.is_absolute() or str(path) != value or "\\" in value
            or ":" in value or any(ord(char) < 32 for char in value)
            or any(part in {".", ".."} for part in path.parts)):
        raise PackagingError("Unsafe repository member path")
    return value


def _forbidden(value: str) -> bool:
    path = PurePosixPath(_safe_relative(value))
    parts = tuple(part.lower() for part in path.parts)
    name = path.name.lower()
    return (
        any(part in {".git", ".secrets", ".aws", ".terraform", "__pycache__", "node_modules",
                     "raw", "papers", "docs", "outputs", "experiments"} for part in parts)
        or any(part.startswith(".env") for part in parts)
        or name in {"credentials", "credentials.json", "aws_credentials", "aws_storage_credentials",
                    "config.local.json", "storage.json", "storage.ec2.json", "storage.local.json",
                    "api_tokens.json", "htpasswd", ".htpasswd", "proposal.html", "workflow.html", "playbook.html"}
        or "password" in name
        or any(marker in name for marker in (".tfstate", ".tfvars", ".tfplan"))
        or path.suffix.lower() in FORBIDDEN_SUFFIXES
    )


def _runtime_path(value: str) -> bool:
    if _forbidden(value):
        return False
    if any(fnmatch.fnmatchcase(value, pattern) for pattern in LOCAL_ONLY_RUNTIME_PATTERNS):
        return False
    path = PurePosixPath(value)
    if value in ROOT_FILES:
        return True
    if value.startswith("infra/") and not value.startswith(("infra/api/", "infra/web/")):
        return False
    if not value.startswith(("web/", "scene3d/", "src/", "infra/", "migrations/")):
        return False
    if ".test." in path.name or path.name.startswith("test_"):
        return False
    return (path.suffix.lower() in RUNTIME_SUFFIXES
            or path.name in {"Dockerfile", "Dockerfile.dockerignore", ".dockerignore", "py.typed"})


def _tree(repo: Path, commit: str) -> dict[str, tuple[str, str]]:
    records = {}
    for entry in _git(repo, "ls-tree", "-r", "-z", commit, "--", *ARCHIVE_ROOTS).split(b"\0"):
        if not entry:
            continue
        metadata, raw_path = entry.split(b"\t", 1)
        mode, kind, blob = metadata.decode("ascii").split()
        path = _safe_relative(raw_path.decode("utf-8"))
        if kind != "blob":
            raise PackagingError("Submodules are not supported in deployment inputs")
        records[path] = (mode, blob)
    return records


def _copy_sources(dockerfile: bytes) -> list[str]:
    sources = []
    text = dockerfile.decode("utf-8").replace("\\\n", " ")
    for line in text.splitlines():
        if not re.match(r"^\s*COPY\s", line, flags=re.IGNORECASE):
            continue
        command = re.sub(r"^\s*COPY\s+", "", line, flags=re.IGNORECASE).strip()
        if re.match(r"--from(?:=|\s)", command, flags=re.IGNORECASE):
            continue
        while command.startswith("--"):
            _, _, command = command.partition(" ")
            command = command.lstrip()
        fields = json.loads(command) if command.startswith("[") else shlex.split(command)
        if len(fields) < 2:
            raise PackagingError("Unsupported Dockerfile COPY instruction")
        sources.extend(_safe_relative(item.removeprefix("./").rstrip("/")) for item in fields[:-1])
    return sources


def _tool_paths(snapshot: Path, records: dict) -> set[str]:
    selected = set(ADMIN_TOOLS)
    for source in _copy_sources((snapshot / "infra/api/Dockerfile").read_bytes()):
        if source.startswith("tools/"):
            matches = {path for path in records if fnmatch.fnmatchcase(path, source)
                       or path.startswith(source + "/")}
            if not matches:
                raise PackagingError("A Dockerfile tool input is absent from the commit")
            selected.update(matches)
    pending = list(selected)
    while pending:
        path = pending.pop()
        if path not in records or _forbidden(path):
            raise PackagingError("A required tool is absent or forbidden")
        if not path.endswith(".py"):
            continue
        syntax = ast.parse((snapshot / path).read_bytes(), filename=path)
        names = []
        for node in ast.walk(syntax):
            if isinstance(node, ast.Import):
                names.extend(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                names.append(node.module.split(".")[0])
        for name in names:
            dependency = f"tools/{name}.py"
            if dependency in records and dependency not in selected:
                selected.add(dependency)
                pending.append(dependency)
    return selected


def _extract_snapshot(repo: Path, commit: str, records: dict, snapshot: Path) -> None:
    archive = _git(repo, "archive", "--format=tar", commit, "--", *ARCHIVE_ROOTS)
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:") as handle:
        seen = set()
        for member in handle:
            if member.isdir():
                continue
            path = _safe_relative(member.name)
            # Preparation inputs are a closed, explicit exception; they are never shipped.
            if not (_runtime_path(path) or path in PREPARATION_ONLY
                    or (path.startswith("tools/") and path.endswith((".py", ".mjs", ".js"))
                        and not _forbidden(path))):
                continue
            if path not in records or path in seen or not member.isfile():
                raise PackagingError("Archive contains an unexpected or linked member")
            mode, expected_blob = records[path]
            if mode not in {"100644", "100755"}:
                raise PackagingError("Deployment input is not a regular file")
            data = handle.extractfile(member).read()
            digest = hashlib.sha1 if len(expected_blob) == 40 else hashlib.sha256
            if digest(f"blob {len(data)}\0".encode() + data).hexdigest() != expected_blob:
                raise PackagingError("Archived bytes differ from the requested commit")
            target = snapshot / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            seen.add(path)


def _sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _preparation_inputs(snapshot: Path) -> set[str]:
    site = json.loads((snapshot / "scene3d/gis/generated/site.json").read_bytes())
    scope = json.loads((snapshot / "scene3d/gis/expansion-scope.json").read_bytes())
    inputs = set(PREPARATION_REFERENCES)
    for source in site["sources"]:
        # Older reviewed scenes record the ledger generator's original absolute
        # Linux path. That is provenance, never an extraction/read destination.
        # Match prepare_scene3d's fixed ledger input and still verify its bytes.
        path = ("scene3d/data/building_ledger.csv" if source.get("role") == "building_ledger"
                else _safe_relative(source["path"]))
        if not (_runtime_path(path) or path in PREPARATION_ONLY):
            raise PackagingError("Unapproved scene preparation input")
        if _sha(snapshot / path) != source["sha256"]:
            raise PackagingError("Committed scene input fingerprint does not match")
        inputs.add(path)
    boundary = scope.get("boundary_source")
    if boundary:
        path = _safe_relative(boundary["path"])
        if path not in {"data/processed/segments.geojson", "web/data/segments.geojson"}:
            raise PackagingError("Unapproved scene boundary input")
        if _sha(snapshot / path) != boundary["sha256"]:
            raise PackagingError("Committed scene boundary fingerprint does not match")
        inputs.add(path)
    if any(not (snapshot / path).is_file() for path in inputs):
        raise PackagingError("A committed scene preparation input is absent")
    return inputs


def _assert_worktree(repo: Path, commit: str, selected: set[str]) -> None:
    changed = set(_git(repo, "diff", "--name-only", "-z", commit, "--", *ARCHIVE_ROOTS)
                  .decode("utf-8").strip("\0").split("\0"))
    if changed & selected:
        raise PackagingError("Working deployment sources differ from the requested commit")
    for path in selected:
        candidate = repo / path
        if candidate.is_symlink() or not candidate.is_file():
            raise PackagingError("A working deployment input is absent or linked")
        if candidate.resolve() != repo / path:
            raise PackagingError("A working deployment input escapes the checkout")


def _prepare(snapshot: Path) -> None:
    # The camera generator imports the shared coordinate-ID contract. An editable
    # install or the caller's PYTHONPATH must not substitute another checkout.
    environment = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "PYTHONPATH": str(snapshot / "src")}
    result = subprocess.run([sys.executable, "-B", "tools/prepare_scene3d.py"], cwd=snapshot,
                            env=environment, capture_output=True, check=False)
    if result.returncode:
        raise PackagingError("Committed 3D preparation failed; verify committed scene inputs and dependencies")


def _verify_generated(snapshot: Path) -> None:
    gis = json.loads((snapshot / GENERATED[0]).read_bytes())
    cameras = json.loads((snapshot / GENERATED[1]).read_bytes())
    team_source = cameras.get("team_source")
    site_hash = _sha(snapshot / "scene3d/gis/generated/site.json")
    scope_hash = _sha(snapshot / "scene3d/gis/expansion-scope.json")
    if (gis.get("kind") != "GIS_AREA_EXPANSION" or gis.get("version") != 1
            or gis.get("base_site_sha256") != site_hash
            or gis.get("selection", {}).get("scope_sha256") != scope_hash
            or cameras.get("kind") != "CCTV_AREA_EXPANSION" or cameras.get("version") != 1
            or cameras.get("site_sha256") != site_hash
            or cameras.get("base_cameras_sha256") != _sha(snapshot / "scene3d/cctv/generated/cameras.json")
            or cameras.get("gis_expansion_sha256") != _sha(snapshot / GENERATED[0])
            or cameras.get("source", {}).get("sha256") != _sha(snapshot / "web/data/cctv.geojson")
            or not isinstance(team_source, dict)
            or team_source.get("path") != TEAM_CCTV_SOURCE
            or team_source.get("sha256") != _sha(snapshot / TEAM_CCTV_SOURCE)
            or cameras.get("selection", {}).get("scope_sha256") != scope_hash):
        raise PackagingError("Generated scene fingerprints differ from the committed inputs")
    # Recompute with the same committed loader, profiles and wall specification
    # that the browser will use; a well-formed but stale digest must not ship.
    try:
        result = subprocess.run(["node", "tools/build_scene_version.mjs", "--check"], cwd=snapshot,
                                capture_output=True, check=False, timeout=70)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise PackagingError("Node.js 22 is required to verify the generated scene version") from error
    if result.returncode:
        raise PackagingError("Generated scene version differs from the committed 3D inputs")


def _output_path(repo: Path, output: Path | None) -> Path:
    if output is None:
        return Path(tempfile.mkdtemp(prefix="firelane-ec2-team-"))
    original = Path(os.path.abspath(output))  # noqa: PTH100 - inspect symlinks before resolving them
    if any(parent.is_symlink() for parent in (original, *original.parents)):
        raise PackagingError("Output directory must not use symbolic links")
    resolved = original.resolve()
    if resolved == repo or repo in resolved.parents or ".git" in resolved.parts or ".secrets" in resolved.parts:
        raise PackagingError("Output directory must be outside the checkout and secret directories")
    if resolved.exists() and not resolved.is_dir():
        raise PackagingError("Output path is not a directory")
    if any((resolved / name).exists() for name in OUTPUT_NAMES):
        raise PackagingError("Package artifacts already exist; refusing to overwrite")
    return resolved


def package(repo: Path, commit: str, output_dir: Path | None = None) -> dict:
    repo = Path(repo).resolve()
    if not re.fullmatch(r"[0-9a-fA-F]{40}|[0-9a-fA-F]{64}", commit):
        raise PackagingError("Specify a full immutable commit SHA")
    commit = commit.lower()
    if _git(repo, "rev-parse", "--verify", f"{commit}^{{commit}}").decode().strip() != commit:
        raise PackagingError("Requested SHA is not a commit")
    destination = _output_path(repo, output_dir)
    records = _tree(repo, commit)
    epoch = int(_git(repo, "show", "-s", "--format=%ct", commit))
    with tempfile.TemporaryDirectory(prefix="firelane-ec2-snapshot-") as temporary:
        snapshot = Path(temporary)
        _extract_snapshot(repo, commit, records, snapshot)
        selected = {path for path in records if _runtime_path(path)} | _tool_paths(snapshot, records)
        inputs = _preparation_inputs(snapshot)
        watched = selected | inputs
        _assert_worktree(repo, commit, watched)
        input_records = [{"path": path, "bytes": (snapshot / path).stat().st_size,
                          "sha256": _sha(snapshot / path)} for path in sorted(inputs)]
        # Exact bytes matter for the GIS provenance hashes, independently of Git EOL filtering.
        if any(_sha(repo / item["path"]) != item["sha256"] for item in input_records):
            raise PackagingError("Working scene input bytes differ from the committed inputs")
        before = {path: _sha(snapshot / path) for path in watched}
        _prepare(snapshot)
        if any(_sha(snapshot / path) != digest for path, digest in before.items()):
            raise PackagingError("Preparation changed a committed source")
        _verify_generated(snapshot)
        _assert_worktree(repo, commit, watched)
        if any(_sha(repo / item["path"]) != item["sha256"] for item in input_records):
            raise PackagingError("Scene input changed while the package was prepared")
        selected.update(GENERATED)
        for source in _copy_sources((snapshot / "infra/api/Dockerfile").read_bytes()):
            if not any(fnmatch.fnmatchcase(path, source) or path.startswith(source + "/") for path in selected):
                raise PackagingError("A Dockerfile COPY input is missing from the runtime package")
        files = [{"path": path, "bytes": (snapshot / path).stat().st_size,
                  "sha256": _sha(snapshot / path), "origin": "generated" if path in GENERATED else "git"}
                 for path in sorted(selected)]
        source_archive = snapshot / OUTPUT_NAMES[0]
        with source_archive.open("wb") as raw, gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as compressed:
            with tarfile.open(fileobj=compressed, mode="w", format=tarfile.PAX_FORMAT) as archive:
                for item in files:
                    path = item["path"]
                    data = (snapshot / path).read_bytes()
                    if hashlib.sha256(data).hexdigest() != item["sha256"]:
                        raise PackagingError("A packaged source changed during archiving")
                    info = tarfile.TarInfo(path)
                    info.size = len(data); info.mtime = epoch
                    info.mode = 0o755 if records.get(path, (None,))[0] == "100755" else 0o644
                    archive.addfile(info, io.BytesIO(data))
        manifest = {"schema": "firelane.ec2-team-package/1", "commit": commit,
                    "source_archive": {"path": OUTPUT_NAMES[0], "bytes": source_archive.stat().st_size,
                                       "sha256": _sha(source_archive)},
                    "files": files, "preparation_inputs": input_records,
                    "excluded_preparation_inputs": sorted(PREPARATION_ONLY)}
        manifest_path = snapshot / OUTPUT_NAMES[1]
        manifest_path.write_text(json.dumps(manifest, ensure_ascii=True, sort_keys=True, indent=2) + "\n",
                                 encoding="utf-8", newline="\n")
        (snapshot / OUTPUT_NAMES[2]).write_text(
            "".join(f"{_sha(snapshot / name)}  {name}\n" for name in OUTPUT_NAMES[:2]),
            encoding="ascii", newline="\n")
        destination.mkdir(parents=True, exist_ok=True)
        created = []
        try:
            for name in OUTPUT_NAMES:
                target = destination / name
                with target.open("xb") as handle:
                    created.append(target)
                    handle.write((snapshot / name).read_bytes())
        except BaseException:
            for target in created:
                target.unlink(missing_ok=True)
            raise
    return {"commit": commit, "output_dir": str(destination), "file_count": len(files),
            "artifacts": [{"path": name, "bytes": (destination / name).stat().st_size,
                           "sha256": _sha(destination / name)} for name in OUTPUT_NAMES]}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--commit", required=True, help="full commit SHA; branch names are refused")
    parser.add_argument("--repo", type=Path, default=REPO)
    parser.add_argument("--output-dir", type=Path, help="new artifacts outside the checkout; default: OS temporary directory")
    args = parser.parse_args()
    try:
        result = package(args.repo, args.commit, args.output_dir)
    except PackagingError as error:
        print(f"EC2 package refused: {error}", file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError, TypeError, SyntaxError, tarfile.TarError, subprocess.SubprocessError):
        # Source/configuration contents and subprocess stderr never enter output.
        print("EC2 package refused: check the commit, clean runtime inputs, scene fingerprints, and output path.", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=True, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
