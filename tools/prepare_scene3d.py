"""Prepare ignored 3D expansion files without rebuilding tracked reference data."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
GIS_OUTPUT = "scene3d/gis/generated/expansion.json"
CAMERA_OUTPUT = "scene3d/cctv/generated/camera-expansion.json"


def _builders():
    # The existing standalone generators import their siblings by module name.
    # Load those exact files without changing Python's global search path.
    loaded = {}
    for folder, name in (
        ("gis", "building_heights"), ("gis", "build_scene"), ("gis", "build_expansion"),
        ("cctv", "build_cameras"), ("cctv", "build_camera_expansion"),
    ):
        path = REPO / "scene3d" / folder / f"{name}.py"
        module = sys.modules.get(name)
        if module is not None:
            if Path(module.__file__).resolve() != path:
                raise RuntimeError(f"Unexpected generator module: {name}")
        else:
            spec = importlib.util.spec_from_file_location(name, path)
            module = importlib.util.module_from_spec(spec)
            sys.modules[name] = module
            try:
                spec.loader.exec_module(module)
            except BaseException:
                sys.modules.pop(name, None)
                raise
        loaded[name] = module
    return loaded["build_expansion"], loaded["build_camera_expansion"]


def _digest(data):
    return hashlib.sha256(data).hexdigest()


def _json(data):
    def reject(value):
        raise ValueError(f"Nonfinite JSON value: {value}")
    return json.loads(data, parse_constant=reject)


def _encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")


def _inputs(repo, gis, cameras):
    paths = {role: repo / relative for role, relative in gis.INPUTS.items()}
    paths.update(
        site=repo / gis.BASE_PATH, scope=repo / gis.SCOPE_PATH,
        building_ledger=repo / gis.LEDGER_PATH,
        base_cameras=repo / cameras.BASE_CAMERAS_PATH, source=repo / cameras.SOURCE_PATH,
    )
    snapshots = {key: path.read_bytes() for key, path in paths.items()}
    parsed = {key: _json(data) for key, data in snapshots.items() if key != "building_ledger"}
    hashes = {key: _digest(data) for key, data in snapshots.items()}
    site, scope = parsed["site"], parsed["scope"]
    cameras.base_builder.validate_site(site)
    gis.load_scope(paths["scope"])
    sources = {source["role"]: source for source in site["sources"]}
    if len(sources) != len(site["sources"]):
        raise ValueError("Base scene source roles are duplicated")
    for role, relative in gis.INPUTS.items():
        source = sources.get(role, {})
        if source.get("path") != relative or source.get("sha256") != hashes[role]:
            raise ValueError(f"Tracked base scene does not match current {role}; regenerate and review reference data")
    if sources.get("building_ledger", {}).get("sha256") != hashes["building_ledger"]:
        raise ValueError("Tracked base scene does not match the building ledger")
    if scope.get("selection_mode") == "all_available_gis":
        extents = {entry["role"]: entry for entry in scope["full_source_extents"]}
        if len(extents) != 2 or len(scope["full_source_extents"]) != 2:
            raise ValueError("Tracked scope must declare roads and buildings exactly once")
        for role in ("roads", "buildings"):
            entry = extents.get(role, {})
            if (entry.get("path") != gis.INPUTS[role] or entry.get("sha256") != hashes[role]
                    or entry.get("feature_count") != len(parsed[role]["features"])):
                raise ValueError(f"Tracked scope does not match current {role}")
    boundary = scope.get("boundary_source")
    if boundary is not None:
        if boundary.get("path") not in cameras.BOUNDARY_PATHS:
            raise ValueError("Unsupported scope boundary source")
        paths["scope_boundary"] = repo / boundary["path"]
        hashes["scope_boundary"] = _digest(paths["scope_boundary"].read_bytes())
        if boundary.get("sha256") != hashes["scope_boundary"]:
            raise ValueError("Tracked scope boundary differs from current input")
    expected = cameras.base_builder.make_payload(site, parsed["source"], hashes["site"], hashes["source"])
    base = parsed["base_cameras"]
    if any(base.get(key) != expected.get(key) for key in
           ("kind", "version", "frame", "site_sha256", "source", "cameras")):
        raise ValueError("Tracked base cameras differ from current site/CCTV input; regenerate and review reference data")
    return paths, hashes, parsed


def _current_expansion(value, parsed, hashes):
    if (not isinstance(value, dict) or value.get("kind") != "GIS_AREA_EXPANSION"
            or value.get("version") != 1 or value.get("base_site_sha256") != hashes["site"]
            or value.get("frame") != parsed["site"]["frame"]):
        return False
    selection = value.get("selection", {})
    if (selection.get("scope_sha256") != hashes["scope"]
            or any(selection.get(key) != item for key, item in parsed["scope"].items())):
        return False
    sources = {item["role"]: item for item in value.get("sources", [])}
    expected_sources = {
        **{item["role"]: item for item in parsed["site"]["sources"]},
        "expansion_scope": {"path": "scene3d/gis/expansion-scope.json", "sha256": hashes["scope"]},
    }
    if "scope_boundary" in hashes:
        expected_sources["expansion_boundary"] = parsed["scope"]["boundary_source"]
    for role, expected in expected_sources.items():
        if any(sources.get(role, {}).get(key) != expected.get(key) for key in ("path", "sha256")):
            return False
    for role in ("roads", "buildings"):
        records = value.get(role)
        if not isinstance(records, list) or selection.get(f"{role[:-1]}_count") != len(records):
            return False
        if parsed["scope"].get("selection_mode") == "all_available_gis":
            field = "seg_uid" if role == "roads" else "BUL_MAN_NO"
            ids = [item["source_id"] for item in records]
            source_ids = {item["properties"][field] for item in parsed[role]["features"]}
            if len(ids) != len(set(ids)) or set(ids) != source_ids:
                return False
    return True


def _read_output(path):
    try:
        data = path.read_bytes()
        return data, _json(data)
    except (FileNotFoundError, ValueError, UnicodeError):
        return None, None


def _verify_inputs(paths, hashes):
    if any(_digest(path.read_bytes()) != hashes[key] for key, path in paths.items()):
        raise RuntimeError("An input changed during preparation; outputs were not replaced")


def _temporary(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(prefix=".prepare-scene3d-", suffix=".tmp",
                                         dir=path.parent, delete=False) as handle:
            temporary = Path(handle.name)
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
    except BaseException:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
        raise
    return temporary


def _replace_outputs(outputs, paths, hashes):
    previous = {path: path.read_bytes() if path.exists() else None for path in outputs}
    staged, backups, replaced, retained_backups = {}, {}, [], set()
    try:
        for path, data in outputs.items():
            staged[path] = _temporary(path, data)
        # Reserve restoration bytes before changing either output. Recovery must
        # not depend on another allocation succeeding after a disk/write error.
        for path, data in previous.items():
            if data is not None:
                backups[path] = _temporary(path, data)
        _verify_inputs(paths, hashes)
        for path, temporary in staged.items():
            os.replace(temporary, path)
            replaced.append(path)
    except OSError as replacement_error:
        recovery_errors = []
        for path in reversed(replaced):
            if previous[path] is None:
                try:
                    path.unlink(missing_ok=True)
                except OSError as error:
                    recovery_errors.append(f"{path}: could not remove newly created output: {error}")
            else:
                backup = backups[path]
                try:
                    os.replace(backup, path)
                except OSError as error:
                    # Keep the original bytes available for manual restoration.
                    retained_backups.add(backup)
                    recovery_errors.append(f"{path}: restore failed: {error}; original backup kept at {backup}")
        if recovery_errors:
            raise RuntimeError(
                f"Output replacement failed ({replacement_error}); rollback incomplete. "
                + "; ".join(recovery_errors)
            ) from replacement_error
        raise
    finally:
        for temporary in (*staged.values(), *backups.values()):
            if temporary not in retained_backups:
                temporary.unlink(missing_ok=True)


def prepare_scene3d(repo: Path = REPO) -> tuple[str, ...]:
    """Return regenerated paths. Never generate tracked scene/cameras/scope files."""
    repo = Path(repo).resolve()
    gis, cameras = _builders()
    paths, hashes, parsed = _inputs(repo, gis, cameras)
    gis_data, expansion = _read_output(repo / GIS_OUTPUT)
    try:
        valid = _current_expansion(expansion, parsed, hashes)
    except (KeyError, TypeError, AttributeError):
        valid = False
    outputs = {}
    if not valid:
        expansion = gis.build_expansion(repo)
        gis_data = _encode(expansion)
        outputs[repo / GIS_OUTPUT] = gis_data
    hashes_for_camera = {**hashes, "gis_expansion": _digest(gis_data)}
    expected_camera = cameras.make_payload(
        parsed["site"], parsed["base_cameras"], expansion, parsed["scope"],
        parsed["source"], hashes_for_camera,
    )
    _, existing_camera = _read_output(repo / CAMERA_OUTPUT)
    if existing_camera != expected_camera:
        outputs[repo / CAMERA_OUTPUT] = _encode(expected_camera)
    _verify_inputs(paths, hashes)
    if outputs:
        _replace_outputs(outputs, paths, hashes)
    return tuple(str(path.relative_to(repo)) for path in outputs)


def main():
    try:
        changed = prepare_scene3d()
    except (OSError, ValueError, RuntimeError, ImportError, KeyError, TypeError) as error:
        raise SystemExit(f"3D expansion preparation failed; server not started: {error}") from error
    print("3D expansion: " + (", ".join(changed) if changed else "already current"))


if __name__ == "__main__":
    main()
