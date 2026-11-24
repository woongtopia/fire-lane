"""Startup preparation regenerates only ignored outputs, without losing prior files."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import prepare_scene3d as prepare
import pytest


@pytest.fixture
def project(tmp_path, monkeypatch):
    inputs = {
        "roads": "data/processed/segments.geojson",
        "buildings": "web/data/buildings.geojson",
        "poi": "web/data/poi.geojson",
    }

    def write(relative, value):
        path = tmp_path / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(prepare._encode(value))
        return path

    sources = []
    for role, relative in inputs.items():
        props = {"seg_uid": "new-road"} if role == "roads" else {"BUL_MAN_NO": 4}
        path = write(relative, {"features": [{"properties": props}]})
        sources.append({"role": role, "path": relative, "sha256": prepare._digest(path.read_bytes())})
    ledger_path = write("scene3d/data/building_ledger.csv", "synthetic ledger")
    sources.append({"role": "building_ledger", "path": str(ledger_path),
                    "sha256": prepare._digest(ledger_path.read_bytes())})
    site = {"kind": "REAL_GIS_REVIEW", "version": 1, "frame": {"origin": [0, 0]}, "sources": sources}
    site_path = write("scene3d/gis/generated/site.json", site)
    source_path = write("web/data/cctv.geojson", {"features": []})
    write("web/real-cctv-sites.geojson", {"type": "FeatureCollection", "features": []})
    base_camera = {
        "kind": "CCTV_POSITION_REVIEW", "version": 1, "frame": site["frame"],
        "site_sha256": prepare._digest(site_path.read_bytes()),
        "source": {"path": "web/data/cctv.geojson", "sha256": prepare._digest(source_path.read_bytes())},
        "cameras": [],
    }
    write("scene3d/cctv/generated/cameras.json", base_camera)
    scope = {
        "selection_mode": "all_available_gis",
        "full_source_extents": [{**item, "feature_count": 1} for item in sources[:2]],
    }
    scope_path = write("scene3d/gis/expansion-scope.json", scope)
    scope_hash = prepare._digest(scope_path.read_bytes())
    expansion = {
        "kind": "GIS_AREA_EXPANSION", "version": 1, "frame": site["frame"],
        "base_site_sha256": base_camera["site_sha256"],
        "selection": {**scope, "scope_sha256": scope_hash, "road_count": 1, "building_count": 1},
        "sources": sources + [{"role": "expansion_scope", "path": "scene3d/gis/expansion-scope.json",
                               "sha256": scope_hash}],
        "roads": [{"source_id": "new-road"}], "buildings": [{"source_id": 4}],
    }
    gis = SimpleNamespace(
        INPUTS=inputs, BASE_PATH="scene3d/gis/generated/site.json",
        SCOPE_PATH="scene3d/gis/expansion-scope.json", LEDGER_PATH="scene3d/data/building_ledger.csv",
        load_scope=Mock(return_value=(scope, None)),
        build_expansion=Mock(side_effect=lambda repo: copy.deepcopy(expansion)),
    )

    def camera_payload(site, base, roads, scope, source, hashes, team_source):
        return {"kind": "CCTV_AREA_EXPANSION", "version": 1,
                "site_sha256": hashes["site"], "gis_expansion_sha256": hashes["gis_expansion"],
                "team_source": {"path": "web/real-cctv-sites.geojson", "sha256": hashes["team_source"]},
                "cameras": [{"id": "camera-1"}]}

    cameras = SimpleNamespace(
        BASE_CAMERAS_PATH="scene3d/cctv/generated/cameras.json",
        SOURCE_PATH="web/data/cctv.geojson",
        TEAM_SOURCE_PATH="web/real-cctv-sites.geojson",
        BOUNDARY_PATHS=set(inputs.values()),
        base_builder=SimpleNamespace(validate_site=Mock(), make_payload=Mock(return_value=base_camera)),
        make_payload=Mock(side_effect=camera_payload),
    )
    monkeypatch.setattr(prepare, "_builders", lambda: (gis, cameras))
    monkeypatch.setattr(prepare, "_scene_version", lambda repo: {
        "format": "firelane.scene3d-version", "version": 1,
        "scene_fingerprint": prepare._digest(
            (repo / prepare.GIS_OUTPUT).read_bytes() + (repo / prepare.CAMERA_OUTPUT).read_bytes()),
    })
    return SimpleNamespace(repo=tmp_path, write=write, gis=gis, cameras=cameras, expansion=expansion)


def files(repo):
    return {path.relative_to(repo): path.read_bytes() for path in repo.rglob("*") if path.is_file()}


def test_team_catalog_change_regenerates_camera_and_version_only(project):
    prepare.prepare_scene3d(project.repo)
    before = files(project.repo)
    project.gis.build_expansion.reset_mock()
    project.write(project.cameras.TEAM_SOURCE_PATH, {"type": "FeatureCollection", "features": [], "note": "new source"})
    assert prepare.prepare_scene3d(project.repo) == (prepare.CAMERA_OUTPUT, prepare.VERSION_OUTPUT)
    project.gis.build_expansion.assert_not_called()
    assert (project.repo / prepare.GIS_OUTPUT).read_bytes() == before[Path(prepare.GIS_OUTPUT)]
    assert (project.repo / prepare.VERSION_OUTPUT).read_bytes() != before[Path(prepare.VERSION_OUTPUT)]
    assert prepare.prepare_scene3d(project.repo) == ()


def test_missing_team_catalog_preserves_prepared_outputs(project):
    prepare.prepare_scene3d(project.repo)
    (project.repo / project.cameras.TEAM_SOURCE_PATH).unlink()
    before = files(project.repo)
    with pytest.raises(FileNotFoundError):
        prepare.prepare_scene3d(project.repo)
    assert files(project.repo) == before


def test_missing_outputs_are_generated_in_order_and_references_preserved(project):
    before = files(project.repo)
    assert prepare.prepare_scene3d(project.repo) == (
        prepare.GIS_OUTPUT, prepare.CAMERA_OUTPUT, prepare.VERSION_OUTPUT)
    after = files(project.repo)
    assert all(after[path] == data for path, data in before.items())
    expansion = (project.repo / prepare.GIS_OUTPUT).read_bytes()
    cameras = json.loads((project.repo / prepare.CAMERA_OUTPUT).read_bytes())
    assert cameras["gis_expansion_sha256"] == prepare._digest(expansion)
    project.gis.build_expansion.assert_called_once_with(project.repo)


def test_current_outputs_keep_bytes_and_mtime_without_gis_regeneration(project):
    prepare.prepare_scene3d(project.repo)
    before = files(project.repo)
    times = {path: path.stat().st_mtime_ns for path in project.repo.rglob("*") if path.is_file()}
    project.gis.build_expansion.reset_mock()
    assert prepare.prepare_scene3d(project.repo) == ()
    project.gis.build_expansion.assert_not_called()
    assert files(project.repo) == before
    assert all(path.stat().st_mtime_ns == stamp for path, stamp in times.items())


@pytest.mark.parametrize("mode", ["old_hash", "missing_road", "invalid_json"])
def test_stale_or_corrupt_gis_output_is_rebuilt(project, mode):
    prepare.prepare_scene3d(project.repo)
    old = copy.deepcopy(project.expansion)
    if mode == "old_hash":
        old["base_site_sha256"] = "old"
    elif mode == "missing_road":
        old["roads"] = []
    if mode == "invalid_json":
        (project.repo / prepare.GIS_OUTPUT).write_bytes(b"{broken")
    else:
        project.write(prepare.GIS_OUTPUT, old)
    project.gis.build_expansion.reset_mock()
    assert prepare.GIS_OUTPUT in prepare.prepare_scene3d(project.repo)
    project.gis.build_expansion.assert_called_once()


def test_missing_camera_only_does_not_rebuild_gis(project):
    prepare.prepare_scene3d(project.repo)
    (project.repo / prepare.CAMERA_OUTPUT).unlink()
    project.gis.build_expansion.reset_mock()
    assert prepare.prepare_scene3d(project.repo) == (prepare.CAMERA_OUTPUT,)
    project.gis.build_expansion.assert_not_called()


def test_missing_or_stale_version_only_preserves_expansions(project):
    prepare.prepare_scene3d(project.repo)
    expansions = {name: (project.repo / name).read_bytes()
                  for name in (prepare.GIS_OUTPUT, prepare.CAMERA_OUTPUT)}
    project.write(prepare.VERSION_OUTPUT, {"scene_fingerprint": "stale"})
    assert prepare.prepare_scene3d(project.repo) == (prepare.VERSION_OUTPUT,)
    assert all((project.repo / name).read_bytes() == data for name, data in expansions.items())
    assert json.loads((project.repo / prepare.VERSION_OUTPUT).read_bytes())["version"] == 1


def test_version_generation_failure_rolls_back_both_expansions(project, monkeypatch):
    prepare.prepare_scene3d(project.repo)
    project.write(prepare.GIS_OUTPUT, {"old_gis": True})
    project.write(prepare.CAMERA_OUTPUT, {"old_camera": True})
    before = files(project.repo)
    monkeypatch.setattr(prepare, "_scene_version", Mock(side_effect=RuntimeError("invalid profile")))
    with pytest.raises(RuntimeError, match="invalid profile"):
        prepare.prepare_scene3d(project.repo)
    assert files(project.repo) == before


def test_interrupted_version_generation_preserves_all_previous_outputs(project, monkeypatch):
    prepare.prepare_scene3d(project.repo)
    project.write(prepare.GIS_OUTPUT, {"old_gis": True})
    project.write(prepare.CAMERA_OUTPUT, {"old_camera": True})
    before = files(project.repo)
    monkeypatch.setattr(prepare, "_scene_version", Mock(side_effect=KeyboardInterrupt))
    with pytest.raises(KeyboardInterrupt):
        prepare.prepare_scene3d(project.repo)
    assert files(project.repo) == before


def test_descriptor_replace_failure_rolls_back_all_outputs(project, monkeypatch):
    prepare.prepare_scene3d(project.repo)
    project.write(prepare.GIS_OUTPUT, {"old_gis": True})
    project.write(prepare.CAMERA_OUTPUT, {"old_camera": True})
    project.write(prepare.VERSION_OUTPUT, {"old_version": True})
    before = files(project.repo)
    actual_replace = prepare.os.replace
    calls = 0

    def fail_third(source, destination):
        nonlocal calls
        calls += 1
        if calls == 3:
            raise OSError("synthetic descriptor write failure")
        return actual_replace(source, destination)

    monkeypatch.setattr(prepare.os, "replace", fail_third)
    with pytest.raises(OSError, match="descriptor write failure"):
        prepare.prepare_scene3d(project.repo)
    assert files(project.repo) == before


@pytest.mark.parametrize("payload", [b"invalid", b'{}', json.dumps({
    "format": "firelane.scene3d-version", "version": True, "scene_fingerprint": "a" * 64,
}).encode()])
def test_version_generator_rejects_invalid_result(tmp_path, monkeypatch, payload):
    monkeypatch.setattr(prepare.shutil, "which", lambda name: "node")
    monkeypatch.setattr(prepare.subprocess, "run", Mock(return_value=SimpleNamespace(
        returncode=0, stdout=payload)))
    with pytest.raises(ValueError):
        prepare._scene_version(tmp_path)


@pytest.mark.parametrize("failure", ["gis", "camera", "source", "scope", "tracked_camera"])
def test_preparation_failure_preserves_sources_and_both_previous_outputs(project, failure):
    prepare.prepare_scene3d(project.repo)
    project.write(prepare.GIS_OUTPUT, {"old": True})
    if failure == "gis":
        project.gis.build_expansion.side_effect = ValueError("bad source geometry")
    elif failure == "camera":
        project.cameras.make_payload.side_effect = ValueError("camera generation failed")
    elif failure == "source":
        project.write("data/processed/segments.geojson", {"features": []})
    elif failure == "scope":
        project.write("scene3d/gis/expansion-scope.json",
                      {"selection_mode": "all_available_gis", "full_source_extents": []})
    else:
        project.write("scene3d/cctv/generated/cameras.json", {"old": True})
    before = files(project.repo)
    with pytest.raises(ValueError):
        prepare.prepare_scene3d(project.repo)
    assert files(project.repo) == before


def test_second_replace_failure_rolls_back_first_output(project, monkeypatch):
    project.write(prepare.GIS_OUTPUT, {"old_gis": True})
    project.write(prepare.CAMERA_OUTPUT, {"old_camera": True})
    before = files(project.repo)
    actual_replace = prepare.os.replace
    calls = 0

    def fail_second(source, destination):
        nonlocal calls
        calls += 1
        if calls == 2:
            raise OSError("synthetic write failure")
        return actual_replace(source, destination)

    monkeypatch.setattr(prepare.os, "replace", fail_second)
    with pytest.raises(OSError, match="synthetic"):
        prepare.prepare_scene3d(project.repo)
    assert files(project.repo) == before


def test_source_change_during_build_does_not_publish_outputs(project):
    project.write(prepare.GIS_OUTPUT, {"old_gis": True})
    project.write(prepare.CAMERA_OUTPUT, {"old_camera": True})
    old_gis = (project.repo / prepare.GIS_OUTPUT).read_bytes()
    old_camera = (project.repo / prepare.CAMERA_OUTPUT).read_bytes()

    def changed(repo):
        project.write("web/data/poi.geojson", {"features": [], "concurrent_change": True})
        return project.expansion

    project.gis.build_expansion.side_effect = changed
    with pytest.raises(RuntimeError, match="input changed"):
        prepare.prepare_scene3d(project.repo)
    assert (project.repo / prepare.GIS_OUTPUT).read_bytes() == old_gis
    assert (project.repo / prepare.CAMERA_OUTPUT).read_bytes() == old_camera


def test_rollback_replace_failure_keeps_original_backup_and_reports_path(project, monkeypatch):
    project.write(prepare.GIS_OUTPUT, {"old_gis": True})
    project.write(prepare.CAMERA_OUTPUT, {"old_camera": True})
    old_gis = (project.repo / prepare.GIS_OUTPUT).read_bytes()
    old_camera = (project.repo / prepare.CAMERA_OUTPUT).read_bytes()
    actual_replace = prepare.os.replace
    calls = 0

    def fail_after_first(source, destination):
        nonlocal calls
        calls += 1
        if calls >= 2:
            raise OSError("synthetic locked output")
        return actual_replace(source, destination)

    monkeypatch.setattr(prepare.os, "replace", fail_after_first)
    with pytest.raises(RuntimeError, match="rollback incomplete") as failure:
        prepare.prepare_scene3d(project.repo)
    backups = list(project.repo.rglob(".prepare-scene3d-*.tmp"))
    assert len(backups) == 1
    assert backups[0].read_bytes() == old_gis
    assert str(backups[0]) in str(failure.value)
    assert "synthetic locked output" in str(failure.value)
    assert (project.repo / prepare.CAMERA_OUTPUT).read_bytes() == old_camera


def test_backup_write_failure_does_not_replace_any_output(project, monkeypatch):
    project.write(prepare.GIS_OUTPUT, {"old_gis": True})
    project.write(prepare.CAMERA_OUTPUT, {"old_camera": True})
    old_camera = (project.repo / prepare.CAMERA_OUTPUT).read_bytes()
    before = files(project.repo)
    actual_temporary = prepare._temporary

    def fail_second_backup(path, data):
        if data == old_camera:
            raise OSError("synthetic disk full while preserving original camera output")
        return actual_temporary(path, data)

    monkeypatch.setattr(prepare, "_temporary", fail_second_backup)
    replace = Mock()
    monkeypatch.setattr(prepare.os, "replace", replace)
    with pytest.raises(OSError, match="disk full"):
        prepare.prepare_scene3d(project.repo)
    replace.assert_not_called()
    assert files(project.repo) == before


def test_server_stops_before_binding_when_preparation_fails(monkeypatch):
    import serve

    monkeypatch.setattr(serve.sys, "argv", ["serve.py", "--scene3d"])
    monkeypatch.setattr(serve, "prepare_scene3d", Mock(side_effect=ValueError("stale reference")))
    server = Mock()
    monkeypatch.setattr(serve, "Scene3DHTTPServer", server)
    with pytest.raises(SystemExit, match="서버를 시작하지 않았습니다"):
        serve.main()
    server.assert_not_called()
