"""Committed deployment snapshots must not inherit a developer's local files."""

from __future__ import annotations

import hashlib
import io
import json
import subprocess
import tarfile
from pathlib import Path

import pytest
from package_ec2_team import (
    ADMIN_TOOLS,
    GENERATED,
    OUTPUT_NAMES,
    PackagingError,
    _extract_snapshot,
    _git,
    package,
)

PREPARE_HELPER = '''import hashlib, json
from pathlib import Path
root = Path(__file__).resolve().parents[1]
def sha(path): return hashlib.sha256((root / path).read_bytes()).hexdigest()
scope = {"scope_sha256": sha("scene3d/gis/expansion-scope.json")}
gis = {"kind":"GIS_AREA_EXPANSION", "version":1,
       "base_site_sha256":sha("scene3d/gis/generated/site.json"), "selection":scope}
path = root / "scene3d/gis/generated/expansion.json"
path.write_text(json.dumps(gis), encoding="utf-8")
cameras = {"kind":"CCTV_AREA_EXPANSION", "version":1,
           "site_sha256":sha("scene3d/gis/generated/site.json"),
           "base_cameras_sha256":sha("scene3d/cctv/generated/cameras.json"),
           "gis_expansion_sha256":sha("scene3d/gis/generated/expansion.json"),
           "source":{"path":"web/data/cctv.geojson", "sha256":sha("web/data/cctv.geojson")},
           "team_source":{"path":"web/real-cctv-sites.geojson", "sha256":sha("web/real-cctv-sites.geojson")},
           "selection":scope}
(root / "scene3d/cctv/generated/camera-expansion.json").write_text(json.dumps(cameras), encoding="utf-8")
version = {"format":"firelane.scene3d-version", "version":1,
           "scene_fingerprint":sha("scene3d/gis/generated/expansion.json")}
(root / "scene3d/integrated/scene-version.json").write_text(json.dumps(version), encoding="utf-8")
'''

VERSION_CHECK_HELPER = '''import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
const stored=JSON.parse(readFileSync('scene3d/integrated/scene-version.json'));
const fingerprint=createHash('sha256').update(readFileSync('scene3d/gis/generated/expansion.json')).digest('hex');
if(process.argv[2]!=='--check' || Object.keys(stored).length!==3
  || stored.format!=='firelane.scene3d-version' || stored.version!==1
  || stored.scene_fingerprint!==fingerprint)process.exitCode=1;
'''


def _write(repo: Path, relative: str, value: str | bytes) -> None:
    path = repo / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(value.encode("utf-8") if isinstance(value, str) else value)


def _command(repo: Path, *args: str) -> bytes:
    return subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True).stdout


def _commit(repo: Path) -> str:
    _command(repo, "add", ".")
    _command(repo, "-c", "user.name=Package Tests", "-c", "user.email=package@example.invalid",
             "commit", "--no-gpg-sign", "-qm", "fixture")
    return _command(repo, "rev-parse", "HEAD").decode().strip()


@pytest.fixture
def source(tmp_path):
    repo = tmp_path / "repo"
    repo.mkdir()
    _command(repo, "init", "-q")
    _command(repo, "config", "core.autocrlf", "false")
    for path in ADMIN_TOOLS:
        _write(repo, path, "# committed administration tool\n")
    for path, data in {
        "pyproject.toml": "[project]\nname='fixture'\nversion='1.0'\n",
        "uv.lock": "version = 1\n",
        "alembic.ini": "[alembic]\n",
        "docker-compose.yml": "services: {}\n",
        ".dockerignore": ".secrets/\n.env\n",
        "Dockerfile": "FROM scratch\n",
        "sources.yaml": "sources: []\n",
        "src/firelane_api/__init__.py": "# API code\n",
        "src/contracts/__init__.py": "# committed contract package\n",
        "src/contracts/cctv.py": "CONTRACT_ORIGIN = 'committed'\n",
        "src/contracts/scene_package_draft.json": "{}\n",
        "src/contracts/placement_policy_draft.json": "{}\n",
        "tools/serve.py": "from console_output import safe_stdout\n",
        "tools/console_output.py": "def safe_stdout(): pass\n",
        "tools/unrelated_report.py": "raise RuntimeError('not a runtime tool')\n",
        "tools/prepare_scene3d.py": PREPARE_HELPER,
        "tools/build_scene_version.mjs": VERSION_CHECK_HELPER,
        "web/index.html": "<!doctype html><p>committed GIS</p>\n",
        "web/js/package.json": '{"type":"module"}\n',
        "web/data/segments.geojson": '{"features":[]}\n',
        "web/data/buildings.geojson": '{"features":[]}\n',
        "web/data/poi.geojson": '{"features":[]}\n',
        "web/data/cctv.geojson": '{"features":[]}\n',
        "web/real-cctv-sites.geojson": '{"type":"FeatureCollection","features":[]}\n',
        "web/assets/demo/cctv/published.jpg": b"published derivative",
        "web/data/ortho/1/2/3.jpg": b"runtime map tile",
        "web/README.md": "not a runtime file",
        "web/proposal.html": "not a runtime file",
        "scene3d/integrated/index.html": "<!doctype html><p>3D</p>\n",
        "scene3d/vehicles/generated/vehicle.glb": b"runtime model",
        "scene3d/cctv/generated/cameras.json": "{}\n",
        "scene3d/gis/expansion-scope.json": "{}\n",
        "scene3d/data/building_ledger.csv": "id,height\n1,3\n",
        "data/processed/segments.geojson": '{"features":[]}\n',
        "migrations/env.py": "# migrations\n",
        "migrations/script.py.mako": "# migration template\n",
        "infra/api/Dockerfile": "FROM scratch\nCOPY pyproject.toml uv.lock ./\nCOPY src ./src\n"
                                "COPY tools/serve.py tools/prepare_scene3d.py ./tools/\n"
                                "COPY --from=builder /usr/local /usr/local\n",
        "infra/api/Dockerfile.dockerignore": "**\n!src/**\n",
        "infra/api/requirements-ai.txt": "# pinned dependencies\n",
        "infra/web/api-public.conf.template": "# HTTPS web\n",
        "infra/web/test-secret.pem": "PRIVATE KEY MUST NOT SHIP",
        "infra/ec2-ai-test/terraform.tfvars": "credential = 'MUST NOT SHIP'\n",
        "infra/ec2-ai-test/terraform.tfstate": "STATE MUST NOT SHIP\n",
        "web/.secrets/test.json": "SECRET MUST NOT SHIP\n",
        "web/.env.local": "LOCAL ENV MUST NOT SHIP\n",
        "web/raw/original.jpg": b"raw media must not ship",
        "scene3d/papers/paper.pdf": b"paper must not ship",
        "scene3d/survey.docx": b"document must not ship",
    }.items():
        _write(repo, path, data)
    sources = []
    for role, path in (
        ("roads", "data/processed/segments.geojson"), ("buildings", "web/data/buildings.geojson"),
        ("poi", "web/data/poi.geojson"), ("building_ledger", "scene3d/data/building_ledger.csv"),
    ):
        sources.append({"role": role, "path": path,
                        "sha256": hashlib.sha256((repo / path).read_bytes()).hexdigest()})
    _write(repo, "scene3d/gis/generated/site.json", json.dumps({"sources": sources, "frame": {}}))
    return repo, _commit(repo)


def test_package_uses_commit_and_excludes_local_settings_raw_inputs_and_documents(source, tmp_path):
    repo, commit = source
    _write(repo, ".secrets/storage.ec2.json", "UNTRACKED CREDENTIAL MUST NOT SHIP")
    _write(repo, ".env", "UNTRACKED ENV MUST NOT SHIP")
    _write(repo, GENERATED[0], "untrusted local expansion")
    _write(repo, GENERATED[1], "untrusted local camera expansion")
    _write(repo, GENERATED[2], "untrusted local scene version")
    before = _command(repo, "status", "--porcelain=v1", "-uall")

    result = package(repo, commit, tmp_path / "output")

    assert _command(repo, "status", "--porcelain=v1", "-uall") == before
    assert (repo / GENERATED[0]).read_text() == "untrusted local expansion"
    assert (repo / GENERATED[2]).read_text() == "untrusted local scene version"
    output = Path(result["output_dir"])
    manifest = json.loads((output / "manifest.json").read_bytes())
    assert manifest["commit"] == commit
    with tarfile.open(output / "source.tar.gz", "r:gz") as archive:
        paths = set(archive.getnames())
        assert {"web/index.html", "scene3d/integrated/index.html", "src/firelane_api/__init__.py",
                "tools/console_output.py", "migrations/script.py.mako", *GENERATED} <= paths
        assert "web/assets/demo/cctv/published.jpg" in paths
        assert "web/data/ortho/1/2/3.jpg" in paths
        for camera_source in ("web/data/cctv.geojson", "web/real-cctv-sites.geojson"):
            assert archive.extractfile(camera_source).read() == (repo / camera_source).read_bytes()
        assert "scene3d/vehicles/generated/vehicle.glb" in paths
        assert "tools/unrelated_report.py" not in paths
        assert "data/processed/segments.geojson" not in paths
        assert "scene3d/data/building_ledger.csv" not in paths
        assert all(not path.startswith((".git/", ".secrets/", "infra/ec2-ai-test/", "web/raw/")) for path in paths)
        assert not any(path.endswith((".md", ".pdf", ".docx", ".pem", ".csv", ".tfstate", ".tfvars")) for path in paths)
        assert "web/.env.local" not in paths and "web/.secrets/test.json" not in paths
        assert "web/proposal.html" not in paths
        for item in manifest["files"]:
            data = archive.extractfile(item["path"]).read()
            assert hashlib.sha256(data).hexdigest() == item["sha256"]
            assert len(data) == item["bytes"]
            assert b"MUST NOT SHIP" not in data
    assert {item["origin"] for item in manifest["files"]} == {"git", "generated"}
    assert all(item["origin"] == "generated" for item in manifest["files"] if item["path"] in GENERATED)
    assert {item["path"] for item in manifest["preparation_inputs"]} >= {
        "data/processed/segments.geojson", "scene3d/data/building_ledger.csv",
        "tools/build_scene_version.mjs", "web/data/cctv.geojson", "web/real-cctv-sites.geojson"}
    for line in (output / "SHA256SUMS").read_text().splitlines():
        digest, name = line.split("  ", 1)
        assert hashlib.sha256((output / name).read_bytes()).hexdigest() == digest


def test_local_tools_stay_in_checkout_but_not_release_and_shared_3d_modules_ship(source, tmp_path):
    repo, _ = source
    actual = Path(__file__).resolve().parents[1]
    local_only = {
        "infra/web/api-check.html", "scene3d/index.html", "scene3d/style.css",
        "scene3d/app/main.js", "scene3d/app/request.js",
        "scene3d/app/status-text.js", "scene3d/app/recover.js",
        "scene3d/fixtures/trial-road.js",
        *(path.relative_to(actual).as_posix()
          for path in (actual / "scene3d/fixtures").glob("synthetic-*.scene.json")),
    }
    shared = {
        "scene3d/integrated/index.html", "scene3d/integrated/virtual-camera-editor.js",
        "scene3d/vehicles/playground/main.js", "scene3d/vehicles/playground/state.js",
        "scene3d/app/press.js", "scene3d/core/geometry.js", "scene3d/core/placement.js",
        "scene3d/core/scene-package.js", "scene3d/core/history.js",
        "scene3d/view/ground-frame.js", "scene3d/view/rotate-handle.js",
        "scene3d/view/interim-view.js", "scene3d/view/fit-points.js",
    }
    for relative in local_only | shared:
        _write(repo, relative, (actual / relative).read_bytes())
    # A new synthetic case must remain local without needing another exact-path entry.
    added_fixture = "scene3d/fixtures/synthetic-new-case.scene.json"
    _write(repo, added_fixture, '{"source_kind":"SYNTHETIC_FIXTURE"}\n')
    local_only.add(added_fixture)
    commit = _commit(repo)
    before = {path: (repo / path).read_bytes() for path in local_only}

    result = package(repo, commit, tmp_path / "output")

    output = Path(result["output_dir"])
    manifest = json.loads((output / "manifest.json").read_bytes())
    manifest_paths = {item["path"] for item in manifest["files"]}
    with tarfile.open(output / "source.tar.gz", "r:gz") as archive:
        paths = set(archive.getnames())
        assert paths == manifest_paths
        assert not paths & local_only
        assert shared <= paths
        for relative in shared:
            assert archive.extractfile(relative).read() == (actual / relative).read_bytes()
    assert {path: (repo / path).read_bytes() for path in local_only} == before
    assert _command(repo, "status", "--porcelain=v1", "-uall") == b""


@pytest.mark.parametrize("commit", ["HEAD", "main", "1234567", "-" * 40])
def test_package_refuses_moving_or_non_sha_identifiers(source, tmp_path, commit):
    repo, _ = source
    with pytest.raises(PackagingError, match="full immutable commit SHA"):
        package(repo, commit, tmp_path / "output")
    assert not (tmp_path / "output").exists()


@pytest.mark.parametrize("stage", [False, True])
def test_dirty_runtime_sources_cannot_be_mislabeled_with_a_commit(source, tmp_path, stage):
    repo, commit = source
    _write(repo, "web/index.html", "uncommitted change")
    if stage:
        _command(repo, "add", "web/index.html")
    with pytest.raises(PackagingError, match="sources differ"):
        package(repo, commit, tmp_path / "output")
    assert not (tmp_path / "output").exists()


@pytest.mark.parametrize("relative", ["web/index.html", "web/data/cctv.geojson", "web/real-cctv-sites.geojson"])
def test_preparation_cannot_change_archived_committed_sources(source, tmp_path, monkeypatch, relative):
    import package_ec2_team as module

    repo, commit = source
    original = module._prepare

    def mutate(snapshot):
        original(snapshot)
        (snapshot / relative).write_text("changed by generator")

    monkeypatch.setattr(module, "_prepare", mutate)
    with pytest.raises(PackagingError, match="changed a committed source"):
        package(repo, commit, tmp_path / "output")


def test_worktree_changes_during_preparation_abort_the_package(source, tmp_path, monkeypatch):
    import package_ec2_team as module

    repo, commit = source
    original = module._prepare

    def mutate(snapshot):
        original(snapshot)
        _write(repo, "src/firelane_api/__init__.py", "changed during preparation")

    monkeypatch.setattr(module, "_prepare", mutate)
    with pytest.raises(PackagingError, match="sources differ"):
        package(repo, commit, tmp_path / "output")


def test_wrong_generated_input_hash_is_not_shipped(source, tmp_path, monkeypatch):
    import package_ec2_team as module

    repo, commit = source
    original = module._prepare

    def corrupt(snapshot):
        original(snapshot)
        target = snapshot / GENERATED[1]
        value = json.loads(target.read_bytes())
        value["gis_expansion_sha256"] = "0" * 64
        target.write_text(json.dumps(value))

    monkeypatch.setattr(module, "_prepare", corrupt)
    with pytest.raises(PackagingError, match="Generated scene fingerprints"):
        package(repo, commit, tmp_path / "output")


@pytest.mark.parametrize("relative", [
    "web/real-cctv-sites.geojson", "src/contracts/__init__.py", "src/contracts/cctv.py",
])
def test_missing_committed_cctv_input_cannot_use_an_untracked_local_copy(source, tmp_path, relative):
    repo, _ = source
    input_path = repo / relative
    original = input_path.read_bytes()
    input_path.unlink()
    commit = _commit(repo)
    input_path.write_bytes(original)
    with pytest.raises(PackagingError, match="committed scene preparation input is absent"):
        package(repo, commit, tmp_path / "output")
    assert not (tmp_path / "output").exists()


def test_preparation_imports_the_committed_contract_not_external_pythonpath(source, tmp_path, monkeypatch):
    repo, _ = source
    external = tmp_path / "outside"
    _write(external, "contracts/__init__.py", "# unrelated contract package\n")
    _write(external, "contracts/cctv.py", "raise RuntimeError('external contract must not run')\n")
    monkeypatch.setenv("PYTHONPATH", str(external))
    _write(repo, "tools/prepare_scene3d.py", PREPARE_HELPER + '''
from contracts import cctv
assert Path(cctv.__file__).resolve() == (root / "src/contracts/cctv.py").resolve()
assert cctv.CONTRACT_ORIGIN == "committed"
''')
    commit = _commit(repo)
    result = package(repo, commit, tmp_path / "output")
    manifest = json.loads((Path(result["output_dir"]) / "manifest.json").read_bytes())
    assert {item["path"] for item in manifest["preparation_inputs"]} >= {
        "src/contracts/__init__.py", "src/contracts/cctv.py",
    }


def test_generated_cameras_using_previous_team_cctv_hash_are_not_shipped(source, tmp_path):
    repo, _ = source
    team_path = "web/real-cctv-sites.geojson"
    old_hash = hashlib.sha256((repo / team_path).read_bytes()).hexdigest()
    _write(repo, team_path, '{"type":"FeatureCollection","features":[],"revision":2}\n')
    _write(repo, "tools/prepare_scene3d.py", PREPARE_HELPER + f'''
cameras["team_source"]["sha256"] = "{old_hash}"
(root / "scene3d/cctv/generated/camera-expansion.json").write_text(json.dumps(cameras), encoding="utf-8")
''')
    commit = _commit(repo)
    with pytest.raises(PackagingError, match="Generated scene fingerprints"):
        package(repo, commit, tmp_path / "output")
    assert not (tmp_path / "output").exists()


@pytest.mark.parametrize("team_source", [None, {}, {"path": "web/data/cctv.geojson"}])
def test_missing_or_wrong_team_cctv_provenance_is_not_shipped(source, tmp_path, monkeypatch, team_source):
    import package_ec2_team as module

    repo, commit = source
    original = module._prepare

    def corrupt(snapshot):
        original(snapshot)
        target = snapshot / GENERATED[1]
        cameras = json.loads(target.read_bytes())
        cameras["team_source"] = ({**team_source, "sha256": cameras["team_source"]["sha256"]}
                                  if team_source else team_source)
        target.write_text(json.dumps(cameras), encoding="utf-8")

    monkeypatch.setattr(module, "_prepare", corrupt)
    with pytest.raises(PackagingError, match="Generated scene fingerprints"):
        package(repo, commit, tmp_path / "output")
    assert not (tmp_path / "output").exists()


def test_different_scene_input_fingerprints_are_rejected(source, tmp_path):
    repo, _ = source
    _write(repo, "data/processed/segments.geojson", '{"features":[{"new":true}]}\n')
    commit = _commit(repo)
    with pytest.raises(PackagingError, match="fingerprint does not match"):
        package(repo, commit, tmp_path / "output")


def test_historical_absolute_ledger_provenance_uses_only_the_committed_ledger(source, tmp_path):
    repo, _ = source
    site_path = repo / "scene3d/gis/generated/site.json"
    site = json.loads(site_path.read_bytes())
    ledger = next(item for item in site["sources"] if item["role"] == "building_ledger")
    ledger["path"] = "/workspace/fire-lane/scene3d/data/building_ledger.csv"
    site_path.write_text(json.dumps(site), encoding="utf-8")
    commit = _commit(repo)

    result = package(repo, commit, tmp_path / "output")

    manifest = json.loads((Path(result["output_dir"]) / "manifest.json").read_bytes())
    inputs = {item["path"]: item for item in manifest["preparation_inputs"]}
    assert inputs["scene3d/data/building_ledger.csv"]["sha256"] == ledger["sha256"]
    assert all(not Path(path).is_absolute() for path in inputs)
    with tarfile.open(Path(result["output_dir"]) / "source.tar.gz", "r:gz") as archive:
        assert "scene3d/data/building_ledger.csv" not in archive.getnames()


def test_absolute_non_ledger_scene_inputs_remain_forbidden(source, tmp_path):
    repo, _ = source
    site_path = repo / "scene3d/gis/generated/site.json"
    site = json.loads(site_path.read_bytes())
    site["sources"][0]["path"] = "/workspace/fire-lane/data/processed/segments.geojson"
    site_path.write_text(json.dumps(site), encoding="utf-8")
    commit = _commit(repo)
    with pytest.raises(PackagingError, match="Unsafe repository member path"):
        package(repo, commit, tmp_path / "output")


def test_real_git_archive_directory_entries_are_skipped_without_weakening_member_checks(source, tmp_path):
    import package_ec2_team as module

    repo, commit = source
    archive_bytes = _git(repo, "archive", "--format=tar", commit, "--", *module.ARCHIVE_ROOTS)
    with tarfile.open(fileobj=io.BytesIO(archive_bytes)) as archive:
        assert any(item.isdir() for item in archive), "fixture must exercise real Git directory entries"
    snapshot = tmp_path / "snapshot"
    snapshot.mkdir()
    _extract_snapshot(repo, commit, module._tree(repo, commit), snapshot)
    assert (snapshot / "web/index.html").read_bytes() == (repo / "web/index.html").read_bytes()
    assert not (snapshot / "web/.secrets/test.json").exists()


@pytest.mark.parametrize("relative", ["../escape.py", "web/../escape.py", "/absolute.py", "web\\escape.py", "C:/escape.py"])
def test_archive_paths_cannot_escape_the_isolated_snapshot(tmp_path, monkeypatch, relative):
    import package_ec2_team as module

    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w") as archive:
        info = tarfile.TarInfo(relative)
        info.size = 4
        archive.addfile(info, io.BytesIO(b"evil"))
    monkeypatch.setattr(module, "_git", lambda *args: stream.getvalue())
    snapshot = tmp_path / "snapshot"
    snapshot.mkdir()
    with pytest.raises(PackagingError, match="Unsafe repository member path"):
        _extract_snapshot(tmp_path, "a" * 40, {}, snapshot)
    assert list(snapshot.iterdir()) == []


def test_archive_symlinks_are_never_followed(tmp_path, monkeypatch):
    import package_ec2_team as module

    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w") as archive:
        info = tarfile.TarInfo("web/index.html")
        info.type = tarfile.SYMTYPE
        info.linkname = "../outside"
        archive.addfile(info)
    monkeypatch.setattr(module, "_git", lambda *args: stream.getvalue())
    with pytest.raises(PackagingError, match="linked member"):
        _extract_snapshot(tmp_path, "a" * 40, {"web/index.html": ("120000", "0" * 40)}, tmp_path / "snapshot")


def test_output_does_not_overwrite_or_pollute_the_checkout(source, tmp_path):
    repo, commit = source
    with pytest.raises(PackagingError, match="outside the checkout"):
        package(repo, commit, repo / "outputs" / "deployment")
    output = tmp_path / "output"
    output.mkdir()
    (output / "source.tar.gz").write_bytes(b"existing artifact")
    with pytest.raises(PackagingError, match="refusing to overwrite"):
        package(repo, commit, output)
    assert (output / "source.tar.gz").read_bytes() == b"existing artifact"


def test_repeated_package_has_stable_artifact_fingerprints(source, tmp_path):
    repo, commit = source
    first = package(repo, commit, tmp_path / "first")
    second = package(repo, commit, tmp_path / "second")
    assert first["artifacts"] == second["artifacts"]
    assert {item["path"] for item in first["artifacts"]} == set(OUTPUT_NAMES)


def test_stale_generated_scene_version_cannot_be_packaged(source, tmp_path):
    repo, _ = source
    _write(repo, "tools/prepare_scene3d.py", PREPARE_HELPER + '''
version["scene_fingerprint"] = "0" * 64
(root / "scene3d/integrated/scene-version.json").write_text(json.dumps(version), encoding="utf-8")
''')
    commit = _commit(repo)
    with pytest.raises(PackagingError, match="scene version differs"):
        package(repo, commit, tmp_path / "output")


def test_dirty_scene_version_generator_is_rejected(source, tmp_path):
    repo, commit = source
    _write(repo, "tools/build_scene_version.mjs", "throw new Error('dirty local generator');\n")
    with pytest.raises(PackagingError, match="differ from the requested commit"):
        package(repo, commit, tmp_path / "output")


def test_real_scene_generators_repackage_identically_and_retry_failed_release(source, tmp_path, monkeypatch):
    import deploy_ec2_release as deployer

    repo, _ = source
    actual = Path(__file__).resolve().parents[1]
    # Exercise the shipped generators and reviewed GIS bytes, not PREPARE_HELPER.
    # Only the Docker/EC2 operations below are synthetic; no service is started.
    real_files = {
        "tools/prepare_scene3d.py", "scene3d/gis/build_expansion.py",
        "tools/build_scene_version.mjs",
        *(path.relative_to(actual).as_posix() for path in (actual / "scene3d").rglob("*.js")),
        *(path.relative_to(actual).as_posix()
          for path in (actual / "scene3d/vehicles/generated").glob("*-info.json")),
        "scene3d/gis/build_scene.py", "scene3d/gis/building_heights.py",
        "scene3d/cctv/build_cameras.py", "scene3d/cctv/build_camera_expansion.py",
        "scene3d/gis/generated/site.json", "scene3d/gis/expansion-scope.json",
        "scene3d/cctv/generated/cameras.json", "scene3d/data/building_ledger.csv",
        "data/processed/segments.geojson", "web/data/segments.geojson",
        "web/data/buildings.geojson", "web/data/poi.geojson", "web/data/cctv.geojson",
        "web/real-cctv-sites.geojson",
        "src/contracts/__init__.py", "src/contracts/cctv.py",
        *deployer.COMPOSE_FILES, *deployer.AI_SHARED_JS,
    }
    for relative in real_files:
        _write(repo, relative, (actual / relative).read_bytes())
    commit = _commit(repo)
    first = package(repo, commit, tmp_path / "first-real")
    second = package(repo, commit, tmp_path / "second-real")
    first_path, second_path = Path(first["output_dir"]), Path(second["output_dir"])

    assert first["artifacts"] == second["artifacts"]
    for name in OUTPUT_NAMES:
        assert (first_path / name).read_bytes() == (second_path / name).read_bytes(), name
    with tarfile.open(first_path / "source.tar.gz", "r:gz") as archive:
        expansion_bytes = archive.extractfile(GENERATED[0]).read()
        expansion = json.loads(expansion_bytes)
        cameras = json.loads(archive.extractfile(GENERATED[1]).read())
        version = json.loads(archive.extractfile(GENERATED[2]).read())
        for camera_source in ("web/data/cctv.geojson", "web/real-cctv-sites.geojson"):
            assert archive.extractfile(camera_source).read() == (actual / camera_source).read_bytes()
    assert version["format"] == "firelane.scene3d-version"
    assert version["version"] == 1
    assert len(version["scene_fingerprint"]) == 64
    ledger = next(item for item in expansion["sources"] if item["role"] == "building_ledger")
    assert ledger["local_input_path"] == "scene3d/data/building_ledger.csv"
    assert cameras["gis_expansion_sha256"] == hashlib.sha256(expansion_bytes).hexdigest()
    assert cameras["team_source"] == {
        "path": "web/real-cctv-sites.geojson",
        "sha256": hashlib.sha256((actual / "web/real-cctv-sites.geojson").read_bytes()).hexdigest(),
    }
    assert len(expansion["roads"]) == len(json.loads((actual / "data/processed/segments.geojson").read_bytes())["features"])

    release_root = tmp_path / "releases"
    old_commit = "a" * 40
    previous = release_root / old_commit / "code"
    for name, data in deployer.verified_members(first_path, commit).items():
        _write(previous, name, data)
    _write(previous, "web/index.html", "previous page\n")
    _write(tmp_path, "configuration/.env", "COMPOSE_PROJECT_NAME=package-retry-test\n")
    (tmp_path / "configuration/.secrets").mkdir()
    state_path = tmp_path / "state.json"
    old_state = {"commit": old_commit, "release": str(previous), "image": "test:previous"}
    state_path.write_text(json.dumps(old_state), encoding="utf-8")
    config = {"release_root": str(release_root), "state_file": str(state_path),
              "env_file": str(tmp_path / "configuration/.env"),
              "secrets_dir": str(tmp_path / "configuration/.secrets"), "project": "package-retry-test"}
    # Configuration links need Windows privileges. Skip creating just those
    # links; package extraction and existing-release validation remain real.
    monkeypatch.setattr(Path, "symlink_to", lambda *args, **kwargs: None)
    switches = []

    def runner(args, *, cwd=None, env=None, timeout=120):
        if args[:2] == ["docker", "ps"]:
            return b"existing-db\n"
        if "up" in args:
            switches.append(cwd)
            if cwd != previous and len(switches) == 1:
                raise deployer.DeployError("synthetic_switch_failure")
        return b""

    with pytest.raises(deployer.DeployError, match="synthetic_switch_failure"):
        deployer.deploy(first_path, commit, config, runner=runner, checker=lambda _: None)
    assert json.loads(state_path.read_bytes()) == old_state
    result = deployer.deploy(second_path, commit, config, runner=runner, checker=lambda _: None)
    assert result["commit"] == commit
    assert switches == [release_root / commit / "code", previous, release_root / commit / "code"]


def test_new_docker_copy_of_excluded_configuration_is_refused(source, tmp_path):
    repo, _ = source
    dockerfile = repo / "infra/api/Dockerfile"
    dockerfile.write_text(dockerfile.read_text() + "COPY web/.secrets/test.json /run/config\n")
    commit = _commit(repo)
    with pytest.raises(PackagingError, match="COPY input is missing"):
        package(repo, commit, tmp_path / "output")


def test_git_failures_do_not_print_git_stderr(tmp_path):
    _command(tmp_path, "init", "-q")  # An empty repository also fails inside a checkout's --basetemp.
    with pytest.raises(PackagingError, match="Git operation failed: rev-parse"):
        _git(tmp_path, "rev-parse", "HEAD")
