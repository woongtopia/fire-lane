"""Synthetic evaluator checks; fixtures and mocked predictions are not model inference."""
from __future__ import annotations

import json
import subprocess
from copy import deepcopy
from pathlib import Path

import compare_scene3d_captures as comparison
import numpy as np
import pytest
import segment_photo as segmentation
from PIL import Image


def capture(tmp_path: Path, name: str, *, mask=True, camera_x=1, fault=None, weather=None, lighting=None,
            road_value=1) -> Path:
    image = tmp_path / f"{name}.png"
    Image.new("RGB", (2, 2), (70, 75, 80)).save(image)
    image_hash = segmentation.sha256_file(image)
    scene = {key: None for key in comparison.SCENE_KEYS}
    scene.update(kind="test-scene", version=1, frame={"units": "m"}, bounds=[0, 0, 10, 10],
                 sources=[], appearance_mode="realistic", base_site_sha256="a" * 64)
    doc = {"schema": "firelane.local-cctv-capture.v2" if mask else "firelane.local-cctv-capture.v1",
           "source_kind": "simulation", "filename": image.name, "image_sha256": image_hash,
           "width": 2, "height": 2, "metadata": {
               "camera": {"site_id": "test-camera", "direction_id": "test-camera:north",
                          "config": {"fov": 90}, "pose": {"x": camera_x}}, "scene": scene,
               "placement_snapshot": {"placements": []}}}
    if fault is not None:
        doc["metadata"]["fault_simulation"] = fault
    if weather is not None:
        doc["metadata"]["weather"] = weather
    if lighting is not None:
        doc["metadata"]["lighting"] = lighting
    if mask:
        truth_path = tmp_path / f"{name}_road_mask.png"
        Image.fromarray(np.array([[road_value, road_value], [0, 0]], dtype=np.uint8)).save(truth_path)
        doc["road_mask"] = {"filename": truth_path.name, "sha256": segmentation.sha256_file(truth_path),
                            "paired_image_sha256": image_hash, "width": 2, "height": 2,
                            "encoding": "PNG_UINT8",
                            "label_space": f"firelane.visible-road.binary.v{1 if road_value == 1 else 2}",
                            "labels": {"nonroad": 0, "road": road_value}, "visibility": "VISIBLE_ONLY"}
    sidecar = image.with_suffix(".json")
    sidecar.write_text(json.dumps(doc), encoding="utf-8")
    return sidecar


def test_cityscapes_zero_and_binary_one_are_distinct_road_labels(tmp_path):
    truth = tmp_path / "truth.png"
    Image.fromarray(np.array([[1, 1], [0, 0]], dtype=np.uint8)).save(truth)
    result = comparison.road_metrics(np.array([[0, 1], [0, 2]], dtype=np.uint8), truth)
    assert (result["true_positive"], result["false_positive"], result["false_negative"],
            result["true_negative"]) == (1, 1, 1, 1)
    assert result["iou"] == pytest.approx(1 / 3)
    assert result["precision"] == result["recall"] == 0.5


def test_ground_truth_resize_uses_nearest_and_no_road_metrics_stay_undefined(tmp_path):
    truth = tmp_path / "truth.png"
    Image.fromarray(np.array([[1, 1, 0, 0]] * 4, dtype=np.uint8)).save(truth)
    result = comparison.road_metrics(np.array([[0, 1], [0, 1]], dtype=np.uint8), truth)
    assert result["iou"] == 1
    Image.new("L", (4, 4), 0).save(truth)
    empty = comparison.road_metrics(np.ones((2, 2), dtype=np.uint8), truth)
    assert empty["iou"] is empty["precision"] is empty["recall"] is None
    assert empty["undefined_metrics"] == ["iou", "precision", "recall"]


def test_saved_ground_truth_must_match_rgb_identity_and_binary_encoding(tmp_path):
    path = capture(tmp_path, "before")
    doc = json.loads(path.read_text())
    doc["road_mask"]["paired_image_sha256"] = "0" * 64
    path.write_text(json.dumps(doc))
    with pytest.raises(comparison.ComparisonError, match="UNPAIRED"):
        comparison.load_capture(path)
    doc["road_mask"]["paired_image_sha256"] = doc["image_sha256"]
    mask = tmp_path / doc["road_mask"]["filename"]
    Image.new("L", (2, 2), 255).save(mask)
    doc["road_mask"]["sha256"] = segmentation.sha256_file(mask)
    path.write_text(json.dumps(doc))
    with pytest.raises(comparison.ComparisonError, match="ZERO_ONE"):
        comparison.load_capture(path)


@pytest.mark.parametrize("road_value", [1, 255])
@pytest.mark.parametrize("all_road", [False, True])
def test_uniform_masks_use_declared_labels_without_guessing_from_pixels(tmp_path, road_value, all_road):
    path = capture(tmp_path, "uniform", road_value=road_value)
    doc = json.loads(path.read_text())
    mask = tmp_path / doc["road_mask"]["filename"]
    Image.new("L", (2, 2), road_value if all_road else 0).save(mask)
    doc["road_mask"]["sha256"] = segmentation.sha256_file(mask)
    path.write_text(json.dumps(doc))
    loaded = comparison.load_capture(path)
    assert loaded["road_mask"]["road_value"] == road_value
    metrics = comparison.road_metrics(np.zeros((2, 2), dtype=np.uint8), mask,
                                      road_value=loaded["road_mask"]["road_value"])
    assert metrics["ground_truth_road_fraction"] == (1 if all_road else 0)
    assert metrics["iou"] == (1 if all_road else 0)


@pytest.mark.parametrize(("label_space", "labels"), [
    ("firelane.visible-road.binary.v1", {"nonroad": 0, "road": 255}),
    ("firelane.visible-road.binary.v2", {"nonroad": 0, "road": 1}),
    ("firelane.visible-road.binary.v3", {"nonroad": 0, "road": 255}),
    ([], {"nonroad": 0, "road": 1}),
    ("firelane.visible-road.binary.v1", {"nonroad": False, "road": True}),
    ("firelane.visible-road.binary.v2", {"nonroad": 0, "road": 255.0}),
])
def test_ground_truth_version_and_labels_must_agree(tmp_path, label_space, labels):
    path = capture(tmp_path, "invalid")
    doc = json.loads(path.read_text())
    doc["road_mask"].update(label_space=label_space, labels=labels)
    path.write_text(json.dumps(doc))
    with pytest.raises(comparison.ComparisonError, match="UNSUPPORTED_OR_UNPAIRED"):
        comparison.load_capture(path)


@pytest.mark.parametrize(("road_value", "pixels"), [
    (1, [[0, 1], [0, 255]]),
    (255, [[0, 255], [0, 1]]),
    (255, [[0, 255], [0, 128]]),
])
def test_ground_truth_mixed_or_intermediate_labels_are_not_thresholded(tmp_path, road_value, pixels):
    path = capture(tmp_path, "mixed", road_value=road_value)
    doc = json.loads(path.read_text())
    mask = tmp_path / doc["road_mask"]["filename"]
    Image.fromarray(np.array(pixels, dtype=np.uint8)).save(mask)
    doc["road_mask"]["sha256"] = segmentation.sha256_file(mask)
    path.write_text(json.dumps(doc))
    with pytest.raises(comparison.ComparisonError, match="GROUND_TRUTH_MUST_BE_SAME_SIZE"):
        comparison.load_capture(path)
    with pytest.raises(comparison.ComparisonError, match="PIXELS_DO_NOT_MATCH"):
        comparison.road_metrics(np.zeros((2, 2), dtype=np.uint8), mask, road_value=road_value)


def test_image_hash_and_sibling_path_are_checked(tmp_path):
    path = capture(tmp_path, "before")
    Image.new("RGB", (2, 2), (0, 0, 0)).save(path.with_suffix(".png"))
    with pytest.raises(comparison.ComparisonError, match="HASH_OR_SIZE"):
        comparison.load_capture(path)
    for name in ("../secret.png", "..\\secret.png", "/abs/file.png"):
        with pytest.raises(comparison.ComparisonError, match="SIBLING"):
            comparison.sibling_file(path, name)


def test_condition_changes_refuse_comparison_before_model_or_worker(tmp_path, monkeypatch):
    before, after = capture(tmp_path, "before"), capture(tmp_path, "after", camera_x=2)
    monkeypatch.setattr(comparison, "run_worker", lambda *_: pytest.fail("must not run"))
    report = comparison.compare(before, after, tmp_path / "missing", ["python"], tmp_path / "result.json", 10)
    assert report["status"] == "NOT_RUN"
    assert report["conditions"] == {"status": "MISMATCH", "different_fields": ["camera"]}
    assert report["width_accuracy"] is report["passability"] is None


@pytest.mark.parametrize("changed", [None, "direction_id", "config", "pose", "scene"])
def test_camera_display_fields_do_not_change_physical_capture_conditions(tmp_path, changed):
    before = capture(tmp_path, "before", road_value=1)
    after = capture(tmp_path, "after", road_value=255)
    document = json.loads(after.read_text())
    camera = document["metadata"]["camera"]
    camera.update(direction_number=1, display_label="GCTV 3-1")
    if changed == "scene":
        document["metadata"]["scene"]["base_site_sha256"] = "b" * 64
    elif changed == "direction_id":
        camera["direction_id"] = "test-camera:south"
    elif changed == "config":
        camera["config"]["fov"] = 80
    elif changed == "pose":
        camera["pose"]["x"] = 2
    after.write_text(json.dumps(document))
    report = comparison.compare(before, after, tmp_path / "missing", ["python"], tmp_path / "result.json", 10)
    assert report["conditions"]["status"] == ("MISMATCH" if changed else "MATCH")
    assert report["reason"] == ("CAMERA_SCENE_OR_PLACEMENTS_CHANGED" if changed
                                else "PINNED_LOCAL_MODEL_MISSING_OR_INVALID")


def lens_fault() -> dict:
    """Synthetic preset evidence; this fixture is not a real optical calibration."""
    return {"mode": "lens_obscured", "site_id": "test-camera", "is_mock": True,
            "effect": {"kind": "LENS_OBSCURATION", "revision": "synthetic-lens-obscuration-v1",
                       "basis": "ARBITRARY_TEST_PRESET_NOT_MEASURED",
                       "regions_normalized": [{"x": 0.12, "y": 0.22, "rx": 0.27, "ry": 0.39}],
                       "opaque_radius": 0.7,
                       "road_mask_semantics": "OPAQUE_LENS_REGIONS_AS_NONROAD_0"}}


def test_legacy_and_explicit_normal_fault_capture_conditions_match(tmp_path):
    before = capture(tmp_path, "before")
    after = capture(tmp_path, "after", fault={"mode": "normal", "site_id": "test-camera",
                                               "reason_code": "NO_SIMULATED_FAULT"})
    report = comparison.compare(before, after, tmp_path / "missing", ["python"], tmp_path / "result.json", 10)
    assert report["conditions"] == {"status": "MATCH", "different_fields": []}
    assert report["reason"] == "PINNED_LOCAL_MODEL_MISSING_OR_INVALID"
    assert report["cases"]["before"]["conditions"]["fault_simulation"] == {"mode": "normal"}


@pytest.mark.parametrize("direction", ["test-camera:north", None])
@pytest.mark.parametrize("mode", ["normal", "lens_obscured"])
def test_screen_scoped_and_legacy_null_fault_identities_load_without_changing_effect_conditions(tmp_path, direction, mode):
    fault = lens_fault() if mode == "lens_obscured" else {"site_id": "test-camera", "mode": mode}
    fault["direction_id"] = direction
    loaded = comparison.load_capture(capture(tmp_path, "scoped", fault=fault))
    condition = loaded["conditions"]
    assert condition["camera"]["site_id"] == "test-camera"
    assert condition["camera"]["direction_id"] == "test-camera:north"
    assert condition["fault_simulation"]["mode"] == mode
    if mode == "lens_obscured":
        assert condition["fault_simulation"]["effect"] == fault["effect"]


@pytest.mark.parametrize(("field", "value", "reason"), [
    ("site_id", "another-camera", "CCTV_FAULT_SITE_MISMATCH"),
    ("direction_id", "test-camera:south", "CCTV_FAULT_DIRECTION_MISMATCH"),
])
@pytest.mark.parametrize("mode", ["normal", "lens_obscured"])
def test_fault_identity_cannot_name_a_different_camera_or_screen(tmp_path, field, value, reason, mode):
    fault = lens_fault() if mode == "lens_obscured" else {"site_id": "test-camera", "mode": mode}
    fault["direction_id"] = "test-camera:north"
    fault[field] = value
    path = capture(tmp_path, "wrong-screen", fault=fault)
    with pytest.raises(comparison.ComparisonError, match=reason):
        comparison.load_capture(path)


@pytest.mark.parametrize(("field", "value"), [
    ("site_id", None), ("site_id", ""), ("site_id", " test-camera"), ("site_id", 1),
    ("direction_id", ""), ("direction_id", "test-camera:north "), ("direction_id", True),
    ("direction_id", []),
])
def test_fault_identity_rejects_explicit_invalid_identifiers(tmp_path, field, value):
    fault = {"mode": "normal", "site_id": "test-camera", "direction_id": "test-camera:north", field: value}
    with pytest.raises(comparison.ComparisonError, match="INVALID_CCTV_FAULT_IDENTITY"):
        comparison.load_capture(capture(tmp_path, "invalid-identity", fault=fault))


def test_screen_scoped_fault_requires_site_identity_but_legacy_unscoped_normal_remains_compatible(tmp_path):
    old = comparison.load_capture(capture(tmp_path, "old", fault={"mode": "normal"}))
    assert old["conditions"]["fault_simulation"] == {"mode": "normal"}
    path = capture(tmp_path, "missing-site", fault={"mode": "normal", "direction_id": "test-camera:north"})
    with pytest.raises(comparison.ComparisonError, match="INVALID_CCTV_FAULT_IDENTITY"):
        comparison.load_capture(path)


def test_fault_screen_mismatch_stops_comparison_before_model_or_worker(tmp_path, monkeypatch):
    before = capture(tmp_path, "before")
    after = capture(tmp_path, "after", fault={"mode": "normal", "site_id": "test-camera",
                                              "direction_id": "test-camera:south"})
    monkeypatch.setattr(segmentation, "verify_model_files", lambda *_: pytest.fail("must not check model"))
    monkeypatch.setattr(comparison, "run_worker", lambda *_: pytest.fail("must not run"))
    report = comparison.compare(before, after, tmp_path, ["python"], tmp_path / "result.json", 10)
    assert report["status"] == "NOT_RUN"
    assert report["reason"] == "CCTV_FAULT_DIRECTION_MISMATCH"
    assert report["width_accuracy"] is report["passability"] is None


def test_normal_and_obscured_inputs_refuse_comparison_before_model_or_worker(tmp_path, monkeypatch):
    before = capture(tmp_path, "before")
    after = capture(tmp_path, "after", fault=lens_fault())
    monkeypatch.setattr(segmentation, "verify_model_files", lambda *_: pytest.fail("must not check model"))
    monkeypatch.setattr(comparison, "run_worker", lambda *_: pytest.fail("must not run"))
    report = comparison.compare(before, after, tmp_path, ["python"], tmp_path / "result.json", 10)
    assert report["status"] == "NOT_RUN"
    assert report["conditions"] == {"status": "MISMATCH", "different_fields": ["fault_simulation"]}
    assert report["reason"] == "CAMERA_SCENE_OR_PLACEMENTS_CHANGED"
    assert all(case["inference_status"] == "NOT_RUN" for case in report["cases"].values())
    assert report["width_accuracy"] is report["passability"] is None


def test_matching_obscuration_retains_full_effect_and_does_not_claim_inference(tmp_path):
    fault = lens_fault()
    before = capture(tmp_path, "before", fault=fault)
    after = capture(tmp_path, "after", fault=deepcopy(fault))
    report = comparison.compare(before, after, tmp_path / "missing", ["python"], tmp_path / "result.json", 10)
    assert report["conditions"] == {"status": "MATCH", "different_fields": []}
    assert report["cases"]["after"]["conditions"]["fault_simulation"] == {
        "mode": "lens_obscured", "effect": fault["effect"]}
    assert report["status"] == "NOT_RUN"
    assert report["reason"] == "PINNED_LOCAL_MODEL_MISSING_OR_INVALID"


@pytest.mark.parametrize(("key", "value"), [
    ("revision", "synthetic-lens-obscuration-v2"),
    ("basis", "DIFFERENT_TEST_PRESET"),
    ("regions_normalized", [{"x": 0.3, "y": 0.22, "rx": 0.27, "ry": 0.39}]),
    ("opaque_radius", 0.5),
    ("road_mask_semantics", "DIFFERENT_MASK_SEMANTICS"),
])
def test_different_obscuration_effects_are_not_same_condition(tmp_path, key, value):
    original, changed = lens_fault(), lens_fault()
    changed["effect"][key] = value
    before = capture(tmp_path, "before", fault=original)
    after = capture(tmp_path, "after", fault=changed)
    report = comparison.compare(before, after, tmp_path / "missing", ["python"], tmp_path / "result.json", 10)
    assert report["status"] == "NOT_RUN"
    assert report["conditions"] == {"status": "MISMATCH", "different_fields": ["fault_simulation"]}


@pytest.mark.parametrize("fault", [None, {}, {"mode": "unsupported"}, {"mode": "lens_obscured"},
                                  {"mode": "normal", "effect": {"unexpected": True}}])
def test_malformed_fault_evidence_is_not_treated_as_normal(fault):
    with pytest.raises(comparison.ComparisonError, match="INVALID_CCTV_FAULT_METADATA"):
        comparison.fault_condition({"fault_simulation": fault})


def test_incomplete_obscuration_and_offline_image_are_rejected():
    fault = lens_fault()
    del fault["effect"]["regions_normalized"]
    with pytest.raises(comparison.ComparisonError, match="INVALID_CCTV_FAULT_EFFECT"):
        comparison.fault_condition({"fault_simulation": fault})
    with pytest.raises(comparison.ComparisonError, match="OFFLINE_CAMERA_CAPTURE_HAS_NO_INPUT"):
        comparison.fault_condition({"fault_simulation": {"mode": "camera_offline"}})


def test_model_absence_preserves_inputs_replay_and_not_run_reason(tmp_path):
    before, after = capture(tmp_path, "before"), capture(tmp_path, "after")
    report = comparison.compare(before, after, tmp_path / "missing", ["python"], tmp_path / "result.json", 10)
    assert report["status"] == "NOT_RUN"
    assert report["reason"] == "PINNED_LOCAL_MODEL_MISSING_OR_INVALID"
    assert report["cases"]["before"]["source"]["sha256"]
    assert report["cases"]["after"]["metrics"]["status"] == "NOT_EVALUATED"
    assert not (tmp_path / "result_evidence").exists()


def test_appearance_revisions_are_reported_without_breaking_same_condition_check(tmp_path):
    before, after = capture(tmp_path, "before"), capture(tmp_path, "after")
    for path, revision in ((before, "legacy-flat-road-paint"), (after, "weathered-road-v1")):
        document = json.loads(path.read_text())
        document["metadata"]["scene"]["appearance_revision"] = revision
        path.write_text(json.dumps(document))
    report = comparison.compare(before, after, tmp_path / "missing", ["python"], tmp_path / "result.json", 10)
    assert report["conditions"]["status"] == "MATCH"
    assert report["cases"]["before"]["appearance_revision"] == "legacy-flat-road-paint"
    assert report["cases"]["after"]["appearance_revision"] == "weathered-road-v1"


def roadside_wall() -> dict:
    return {"revision": "roadside-walls-v1", "height_m": 10, "color": "#8b5a2b",
            "thickness_m": 0, "geometry": "DOUBLE_SIDED_VERTICAL_SURFACE",
            "basis": "USER_REQUESTED_VIRTUAL_WALL_NOT_SURVEYED"}


def roadside_brick_wall() -> dict:
    return {**roadside_wall(), "revision": "roadside-walls-v3", "color": "#cdceca",
            "road_width_lt_m": 6, "road_width_basis": "GIS_DERIVED_MIN_WIDTH",
            "surface": {"revision": "off-white-brick-v1", "color": "#cdceca",
                        "tile_m": [0.96, 0.28], "brick_pitch_m": [0.24, 0.07],
                        "mortar_width_m": 0.01, "bump_scale_m": 0.003, "roughness": 0.97}}


def set_roadside_wall(path: Path, walls) -> None:
    document = json.loads(path.read_text())
    document["metadata"]["scene"]["roadside_walls"] = walls
    path.write_text(json.dumps(document))


@pytest.mark.parametrize("walls", [None, roadside_wall(), {
    **roadside_wall(), "revision": "roadside-walls-v2", "road_width_lt_m": 6,
    "road_width_basis": "GIS_DERIVED_MIN_WIDTH",
}, roadside_brick_wall()])
def test_matching_wall_snapshots_and_legacy_absence_are_same_condition(tmp_path, walls):
    before, after = capture(tmp_path, "before"), capture(tmp_path, "after")
    if walls is not None:
        set_roadside_wall(before, walls)
    set_roadside_wall(after, walls)
    report = comparison.compare(before, after, tmp_path / "missing", ["python"], tmp_path / "result.json", 10)
    assert report["conditions"] == {"status": "MATCH", "different_fields": []}
    assert report["cases"]["before"]["conditions"]["roadside_walls"] == walls
    assert report["reason"] == "PINNED_LOCAL_MODEL_MISSING_OR_INVALID"


@pytest.mark.parametrize(("key", "value"), [
    (None, None), ("height_m", 9), ("color", "#654321"),
    ("revision", "roadside-walls-v2"), ("future_detail", "changed"),
])
def test_changed_walls_stop_comparison_before_model_or_worker(tmp_path, monkeypatch, key, value):
    before, after = capture(tmp_path, "before"), capture(tmp_path, "after")
    walls = roadside_wall()
    if key is not None:
        set_roadside_wall(before, walls)
        walls = {**walls, key: value}
    set_roadside_wall(after, walls)
    monkeypatch.setattr(comparison, "run_worker", lambda *_: pytest.fail("must not run"))
    monkeypatch.setattr(segmentation, "verify_model_files", lambda *_: pytest.fail("must not inspect model"))
    report = comparison.compare(before, after, tmp_path / "missing", ["python"], tmp_path / "result.json", 10)
    assert report["status"] == "NOT_RUN"
    assert report["conditions"] == {"status": "MISMATCH", "different_fields": ["roadside_walls"]}
    assert report["reason"] == "CAMERA_SCENE_OR_PLACEMENTS_CHANGED"
    assert report["width_accuracy"] is report["passability"] is None


def test_changed_wall_width_limit_stops_comparison_before_inference(tmp_path, monkeypatch):
    before, after = capture(tmp_path, "before"), capture(tmp_path, "after")
    walls = {**roadside_wall(), "revision": "roadside-walls-v2", "road_width_lt_m": 6,
             "road_width_basis": "GIS_DERIVED_MIN_WIDTH"}
    set_roadside_wall(before, walls)
    set_roadside_wall(after, {**walls, "road_width_lt_m": 7})
    monkeypatch.setattr(comparison, "run_worker", lambda *_: pytest.fail("must not run"))
    monkeypatch.setattr(segmentation, "verify_model_files", lambda *_: pytest.fail("must not inspect model"))
    report = comparison.compare(before, after, tmp_path / "missing", ["python"], tmp_path / "result.json", 10)
    assert report["status"] == "NOT_RUN"
    assert report["conditions"] == {"status": "MISMATCH", "different_fields": ["roadside_walls"]}


def test_brown_v2_and_brick_v3_walls_are_not_identical_capture_conditions(tmp_path, monkeypatch):
    before, after = capture(tmp_path, "brown-wall"), capture(tmp_path, "brick-wall")
    brown = {**roadside_wall(), "revision": "roadside-walls-v2", "road_width_lt_m": 6,
             "road_width_basis": "GIS_DERIVED_MIN_WIDTH"}
    brick = roadside_brick_wall()
    for key in ("height_m", "thickness_m", "geometry", "road_width_lt_m", "road_width_basis"):
        assert brown[key] == brick[key], "unchanged geometry does not erase an appearance change"
    set_roadside_wall(before, brown)
    set_roadside_wall(after, brick)
    monkeypatch.setattr(comparison, "run_worker", lambda *_: pytest.fail("must not run"))
    monkeypatch.setattr(segmentation, "verify_model_files", lambda *_: pytest.fail("must not inspect model"))
    report = comparison.compare(before, after, tmp_path / "missing", ["python"], tmp_path / "result.json", 10)
    assert report["status"] == "NOT_RUN"
    assert report["conditions"] == {"status": "MISMATCH", "different_fields": ["roadside_walls"]}
    assert report["reason"] == "CAMERA_SCENE_OR_PLACEMENTS_CHANGED"
    assert report["width_accuracy"] is report["passability"] is None


@pytest.mark.parametrize(("key", "value"), [
    ("revision", "off-white-brick-v2"), ("color", "#ddddda"),
    ("tile_m", [1.92, 0.28]), ("brick_pitch_m", [0.48, 0.07]),
    ("mortar_width_m", 0.02), ("bump_scale_m", 0.006), ("roughness", 0.5),
    ("future_texture_seed", 42),
])
def test_changed_nested_brick_surface_stops_comparison_before_inference(tmp_path, monkeypatch, key, value):
    before, after = capture(tmp_path, "before-brick"), capture(tmp_path, "after-brick")
    original = roadside_brick_wall()
    changed = {**original, "surface": {**original["surface"], key: value}}
    set_roadside_wall(before, original)
    set_roadside_wall(after, changed)
    monkeypatch.setattr(comparison, "run_worker", lambda *_: pytest.fail("must not run"))
    monkeypatch.setattr(segmentation, "verify_model_files", lambda *_: pytest.fail("must not inspect model"))
    report = comparison.compare(before, after, tmp_path / "missing", ["python"], tmp_path / "result.json", 10)
    assert report["status"] == "NOT_RUN"
    assert report["conditions"] == {"status": "MISMATCH", "different_fields": ["roadside_walls"]}
    assert report["cases"]["before"]["conditions"]["roadside_walls"]["surface"] == original["surface"]
    assert report["cases"]["after"]["conditions"]["roadside_walls"]["surface"] == changed["surface"]
    assert report["reason"] == "CAMERA_SCENE_OR_PLACEMENTS_CHANGED"
    assert report["width_accuracy"] is report["passability"] is None


@pytest.mark.parametrize(("key", "value"), [
    ("height_m", 0), ("height_m", -1), ("height_m", True), ("height_m", float("inf")),
    ("thickness_m", -0.2), ("thickness_m", 0.2), ("color", "brown"),
    ("geometry", "UNKNOWN"), ("revision", ""), ("basis", None),
])
def test_invalid_wall_snapshots_are_not_treated_as_legacy_absence(key, value):
    with pytest.raises(comparison.ComparisonError, match="INVALID_ROADSIDE_WALL_CONDITION"):
        comparison.roadside_wall_condition({"roadside_walls": {**roadside_wall(), key: value}})


@pytest.mark.parametrize("walls", [False, [], {}, {"height_m": 10}])
def test_malformed_wall_snapshot_refuses_capture_loading(tmp_path, walls):
    path = capture(tmp_path, "invalid-wall")
    set_roadside_wall(path, walls)
    with pytest.raises(comparison.ComparisonError, match="INVALID_ROADSIDE_WALL_CONDITION"):
        comparison.load_capture(path)


def weather_state(mode="rain", *, strength=0.6, phase_s=2) -> dict:
    """Synthetic weather snapshot; these visual values do not measure real precipitation."""
    return {"schema": "firelane.virtual-weather.v1", "revision": "synthetic-weather-v1",
            "source_kind": "SIMULATION", "is_mock": True, "is_measured": False,
            "basis": "ARBITRARY_VISUAL_PRESET_NOT_MEASURED", "mode": mode,
            "strength": 0 if mode == "clear" else strength,
            "phase_s": phase_s if mode in ("rain", "snow") and strength else 0, "seed": 82917,
            "preset": {"fog_density_per_m": 0.01, "background_tint": 0x738493,
                       "sun_intensity_scale": 0.6, "sky_intensity_scale": 0.8,
                       "road_darkening": 0.2, "road_snow_tint": 0, "road_roughness": 0.7,
                       "precipitation_count": 40, "precipitation_max_alpha": 0.44},
            "mask_semantics": "GEOMETRIC_VISIBLE_ROAD_WEATHER_ATTENUATION_IGNORED"}


def surface_weather_state(mode="rain", *, strength=0.6) -> dict:
    state = weather_state(mode, strength=strength)
    state["revision"] = "synthetic-weather-v2"
    state["surface"] = {
        "revision": "road-surface-weather-v1", "seed": 82917,
        "basis": "ARBITRARY_VISUAL_SURFACE_NOT_MEASURED",
        "snow": {"distribution": "EDGE_INWARD", "strength": strength if mode == "snow" else 0},
        "puddles": {"distribution": "FIXED_SEEDED_PATCHES", "strength": strength if mode == "rain" else 0},
        "parameters": {"snow_edge_fraction_min": 0.02, "snow_edge_fraction_gain": 0.44,
                       "snow_strength_exponent": 1.5, "snow_ragged_min": 0.78, "snow_segment_m": 2,
                       "snow_noise_wavelength_m": 8,
                       "visual_elevation_m": 0.078, "puddle_spacing_m": 18,
                       "puddle_lateral_width_fraction": 0.28, "puddle_long_radius_min_m": 1.1,
                       "puddle_long_radius_max_m": 2.8, "puddle_cross_width_fraction": 0.38,
                       "puddle_cross_radius_min_m": 0.45, "puddle_cross_radius_max_m": 1.25,
                       "puddle_strength_exponent": 0.5, "puddle_outline_vertices": 32,
                       "puddle_outline_wobble": 0.08, "puddle_outline_lobes": 3,
                       "puddle_center_alpha": 0.68, "puddle_edge_alpha": 0.08, "puddle_inner_radius_fraction": 0.72},
        "changes_gis_geometry": False, "models_drainage": False, "models_snow_depth": False,
        "mask_semantics": "UNDERLYING_GEOMETRIC_ROAD",
    }
    return state


def test_legacy_absent_weather_and_explicit_clear_are_the_same_input_condition(tmp_path):
    before = capture(tmp_path, "before")
    after = capture(tmp_path, "after", weather=weather_state("clear"))
    report = comparison.compare(before, after, tmp_path / "missing", ["python"], tmp_path / "result.json", 10)
    assert report["conditions"] == {"status": "MATCH", "different_fields": []}
    assert report["reason"] == "PINNED_LOCAL_MODEL_MISSING_OR_INVALID"
    assert report["cases"]["before"]["conditions"]["weather"] == {
        "mode": "clear", "revision": "synthetic-weather-v1"}


def test_matching_weather_preserves_exact_preset_and_phase_without_claiming_inference(tmp_path):
    weather = weather_state()
    before = capture(tmp_path, "before", weather=weather)
    after = capture(tmp_path, "after", weather=deepcopy(weather))
    report = comparison.compare(before, after, tmp_path / "missing", ["python"], tmp_path / "result.json", 10)
    assert report["conditions"] == {"status": "MATCH", "different_fields": []}
    assert report["cases"]["before"]["conditions"]["weather"] == weather
    assert report["status"] == "NOT_RUN"
    assert report["width_accuracy"] is report["passability"] is None


@pytest.mark.parametrize(("key", "value"), [
    ("mode", "snow"), ("strength", 0.8), ("phase_s", 2.1), ("revision", "synthetic-weather-variant"),
    ("seed", 1234), ("basis", "ANOTHER_VISUAL_PRESET"),
    ("mask_semantics", "ANOTHER_MASK_SEMANTICS"),
])
def test_different_weather_including_particle_phase_stops_comparison_before_model(tmp_path, monkeypatch, key, value):
    original, changed = weather_state(), weather_state()
    changed[key] = value
    before, after = capture(tmp_path, "before", weather=original), capture(tmp_path, "after", weather=changed)
    monkeypatch.setattr(segmentation, "verify_model_files", lambda *_: pytest.fail("must not check model"))
    monkeypatch.setattr(comparison, "run_worker", lambda *_: pytest.fail("must not run"))
    report = comparison.compare(before, after, tmp_path, ["python"], tmp_path / "result.json", 10)
    assert report["status"] == "NOT_RUN"
    assert report["conditions"] == {"status": "MISMATCH", "different_fields": ["weather"]}
    assert report["width_accuracy"] is report["passability"] is None


def test_different_derived_weather_presets_do_not_silently_compare_as_identical(tmp_path):
    original, changed = weather_state(), weather_state()
    changed["preset"]["fog_density_per_m"] = 0.2
    changed["preset"]["road_darkening"] = 0.4
    before, after = capture(tmp_path, "before", weather=original), capture(tmp_path, "after", weather=changed)
    report = comparison.compare(before, after, tmp_path / "missing", ["python"], tmp_path / "result.json", 10)
    assert report["conditions"] == {"status": "MISMATCH", "different_fields": ["weather"]}


def test_clear_weather_revision_changes_are_not_hidden_by_legacy_compatibility(tmp_path):
    changed = surface_weather_state("clear")
    before, after = capture(tmp_path, "before"), capture(tmp_path, "after", weather=changed)
    report = comparison.compare(before, after, tmp_path / "missing", ["python"], tmp_path / "result.json", 10)
    assert report["conditions"] == {"status": "MISMATCH", "different_fields": ["weather"]}


@pytest.mark.parametrize("mode", ["clear", "rain", "snow", "fog"])
def test_surface_weather_preserves_complete_reproducible_condition(tmp_path, mode):
    weather = surface_weather_state(mode)
    before, after = capture(tmp_path, "before", weather=weather), capture(tmp_path, "after", weather=weather)
    report = comparison.compare(before, after, tmp_path / "missing", ["python"], tmp_path / "result.json", 10)
    assert report["conditions"] == {"status": "MATCH", "different_fields": []}
    assert report["cases"]["before"]["conditions"]["weather"] == weather
    assert report["status"] == "NOT_RUN"


@pytest.mark.parametrize("mode", ["clear", "rain", "snow"])
@pytest.mark.parametrize("key", ["seed", "parameters", "revision"])
def test_changed_surface_settings_stop_comparison_before_model(tmp_path, monkeypatch, mode, key):
    original, changed = surface_weather_state(mode), surface_weather_state(mode)
    if key == "parameters":
        changed["surface"][key]["puddle_spacing_m"] = 12
    elif key == "seed":
        changed["surface"][key] += 1
    else:
        changed["surface"][key] = "road-surface-weather-variant"
    before, after = capture(tmp_path, "before", weather=original), capture(tmp_path, "after", weather=changed)
    monkeypatch.setattr(segmentation, "verify_model_files", lambda *_: pytest.fail("must not check model"))
    report = comparison.compare(before, after, tmp_path, ["python"], tmp_path / "result.json", 10)
    assert report["conditions"] == {"status": "MISMATCH", "different_fields": ["weather"]}
    assert report["status"] == "NOT_RUN"


@pytest.mark.parametrize(("key", "value"), [
    ("seed", True), ("seed", -1), ("revision", ""), ("basis", ""),
    ("models_drainage", True), ("models_snow_depth", True), ("changes_gis_geometry", 0),
    ("snow", {"distribution": "EDGE_INWARD", "strength": 0.2}),
    ("puddles", {"distribution": "FIXED_SEEDED_PATCHES", "strength": True}),
    ("puddles", {"distribution": "RANDOM_EACH_FRAME", "strength": 0.6}),
    ("parameters", {}), ("mask_semantics", ""),
])
def test_invalid_surface_settings_are_rejected(key, value):
    weather = surface_weather_state()
    weather["surface"][key] = value
    with pytest.raises(comparison.ComparisonError, match="INVALID_WEATHER_SURFACE"):
        comparison.weather_condition({"weather": weather})


@pytest.mark.parametrize(("key", "value"), [
    ("snow_edge_fraction_gain", 0.8), ("puddle_spacing_m", 0), ("puddle_spacing_m", True),
    ("puddle_cross_radius_max_m", 0.2), ("puddle_outline_vertices", 2), ("puddle_outline_lobes", 1.5),
    ("puddle_edge_alpha", 0.9), ("puddle_center_alpha", 1.5), ("snow_noise_wavelength_m", 0),
    ("puddle_inner_radius_fraction", 1),
])
def test_impossible_surface_parameters_are_rejected(key, value):
    weather = surface_weather_state()
    weather["surface"]["parameters"][key] = value
    with pytest.raises(comparison.ComparisonError, match="INVALID_WEATHER_SURFACE"):
        comparison.weather_condition({"weather": weather})


def test_surface_revision_requires_surface_metadata_and_rejects_nested_nonfinite_values():
    weather = weather_state()
    weather["revision"] = "synthetic-weather-v2"
    with pytest.raises(comparison.ComparisonError, match="INVALID_WEATHER_SURFACE"):
        comparison.weather_condition({"weather": weather})
    for field in ["parameters", "new_nested_field"]:
        weather = surface_weather_state()
        weather["surface"][field] = {"nested": [float("nan")]}
        with pytest.raises(comparison.ComparisonError, match="INVALID_WEATHER_METADATA"):
            comparison.weather_condition({"weather": weather})


def detail_surface_weather_state(mode="rain") -> dict:
    weather = surface_weather_state(mode)
    weather["surface"]["revision"] = "road-surface-weather-v2"
    weather["surface"]["parameters"].update(
        snow_bank_height_m=0.11, snow_bank_ridge_fraction=0.38, snow_melt_start_fraction=0.68,
        snow_edge_noise_scale_per_m=3.8, snow_edge_feather_fraction=0.14,
        puddle_wet_outer_scale=1.22, puddle_wet_alpha=0.38, ripple_cell_m=0.85,
        ripple_period_s=1.45, ripple_ring_width_fraction=0.025, ripple_height_m=0.004,
        ripple_brightness=0.085,
    )
    return weather


@pytest.mark.parametrize("mode", ["rain", "snow", "clear"])
def test_surface_detail_preserves_full_snapshot_and_rejects_different_parameters(tmp_path, monkeypatch, mode):
    weather = detail_surface_weather_state(mode)
    assert comparison.weather_condition({"weather": weather}) == weather
    changed = deepcopy(weather)
    changed["surface"]["parameters"]["ripple_period_s"] = 2
    before = capture(tmp_path, "before", weather=weather)
    after = capture(tmp_path, "after", weather=changed)
    monkeypatch.setattr(segmentation, "verify_model_files", lambda *_: pytest.fail("must not run model"))
    report = comparison.compare(before, after, tmp_path, ["python"], tmp_path / "result.json", 10)
    assert report["conditions"] == {"status": "MISMATCH", "different_fields": ["weather"]}


@pytest.mark.parametrize(("key", "value"), [
    ("snow_bank_height_m", -0.1), ("snow_bank_ridge_fraction", 0.9),
    ("snow_edge_feather_fraction", 1), ("puddle_wet_outer_scale", 1),
    ("puddle_wet_alpha", True), ("ripple_cell_m", 0), ("ripple_period_s", -1),
    ("ripple_ring_width_fraction", 1), ("ripple_height_m", "0.004"),
    ("ripple_brightness", None),
])
def test_invalid_surface_detail_parameters_are_rejected(key, value):
    weather = detail_surface_weather_state()
    weather["surface"]["parameters"][key] = value
    with pytest.raises(comparison.ComparisonError, match="INVALID_WEATHER_SURFACE"):
        comparison.weather_condition({"weather": weather})


def test_surface_detail_revision_requires_its_parameters_but_old_captures_remain_valid():
    weather = surface_weather_state()
    assert comparison.weather_condition({"weather": weather}) == weather
    weather["surface"]["revision"] = "road-surface-weather-v2"
    with pytest.raises(comparison.ComparisonError, match="INVALID_WEATHER_SURFACE"):
        comparison.weather_condition({"weather": weather})


@pytest.mark.parametrize(("key", "value"), [
    ("schema", "unknown"), ("mode", "storm"), ("strength", True), ("strength", -0.1),
    ("strength", 1.1), ("strength", float("nan")), ("phase_s", -1), ("phase_s", float("inf")),
    ("phase_s", True), ("revision", ""), ("seed", True), ("seed", -1), ("preset", None),
    ("preset", {}), ("source_kind", "REAL"), ("is_mock", False), ("is_measured", True),
])
def test_weather_condition_rejects_invalid_or_misrepresented_weather(key, value):
    weather = weather_state()
    weather[key] = value
    with pytest.raises(comparison.ComparisonError, match="INVALID_WEATHER_METADATA"):
        comparison.weather_condition({"weather": weather})


@pytest.mark.parametrize(("key", "value"), [
    ("fog_density_per_m", -0.1), ("background_tint", "gray"), ("precipitation_count", 1.5),
    ("precipitation_max_alpha", 1), ("road_darkening", True), ("road_roughness", float("nan")),
])
def test_weather_condition_rejects_unreproducible_or_opaque_presets(key, value):
    weather = weather_state()
    weather["preset"][key] = value
    with pytest.raises(comparison.ComparisonError, match="INVALID_WEATHER_METADATA"):
        comparison.weather_condition({"weather": weather})


@pytest.mark.parametrize("weather", [None, [], {}, "rain"])
def test_explicit_malformed_weather_cannot_silently_become_clear(weather):
    with pytest.raises(comparison.ComparisonError, match="INVALID_WEATHER_METADATA"):
        comparison.weather_condition({"weather": weather})


@pytest.mark.parametrize("mode", ["clear", "overcast", "fog"])
def test_unanimated_weather_cannot_claim_an_unfrozen_particle_phase(mode):
    weather = weather_state(mode)
    weather["phase_s"] = 3
    with pytest.raises(comparison.ComparisonError, match="INVALID_WEATHER_METADATA"):
        comparison.weather_condition({"weather": weather})


def fake_worker(command, _timeout):
    if command[-1] == "--check-runtime":
        return subprocess.CompletedProcess(command, 0, b'{"available": true}', b"")
    # Ground truth is never an input to the worker, even in a successful comparison.
    assert all("road_mask" not in argument for argument in command)
    path = Path(command[command.index("--photo") + 1])
    photo, source = segmentation.load_photo(path)
    photo.close()
    values = [0, 0, 1, 1] if path.stem == "before" else [0, 1, 0, 1]
    output = Path(command[command.index("--output") + 1])
    segmentation.write_preview(output, segmentation.build_preview(source, values, 0.01))
    return subprocess.CompletedProcess(command, 0, b"ok", b"")


@pytest.mark.parametrize(("before_value", "after_value"), [(1, 1), (1, 255), (255, 1), (255, 255)])
def test_comparison_keeps_predictions_and_reports_negative_metric_delta(tmp_path, monkeypatch,
                                                                       before_value, after_value):
    before = capture(tmp_path, "before", road_value=before_value)
    after = capture(tmp_path, "after", road_value=after_value)
    monkeypatch.setattr(segmentation, "verify_model_files", lambda _: None)
    monkeypatch.setattr(comparison, "run_worker", fake_worker)
    report = comparison.compare(before, after, tmp_path, ["python"], tmp_path / "result.json", 10)
    assert report["status"] == "COMPLETED"
    assert report["cases"]["before"]["metrics"]["iou"] == 1
    assert "ground_truth_road_value" not in report["label_mapping"]
    assert report["label_mapping"]["ground_truth_road_value_path"] == "cases.<case>.road_mask.road_value"
    assert report["cases"]["before"]["road_mask"]["road_value"] == before_value
    assert report["cases"]["after"]["road_mask"]["road_value"] == after_value
    assert report["cases"]["after"]["metrics"]["iou"] == pytest.approx(1 / 3)
    assert report["after_minus_before"]["iou"] == pytest.approx(-2 / 3)
    assert Path(report["cases"]["after"]["prediction"]).is_file()


def test_legacy_capture_without_truth_can_infer_but_cannot_claim_improvement(tmp_path, monkeypatch):
    before, after = capture(tmp_path, "before", mask=False), capture(tmp_path, "after")
    monkeypatch.setattr(segmentation, "verify_model_files", lambda _: None)
    monkeypatch.setattr(comparison, "run_worker", fake_worker)
    report = comparison.compare(before, after, tmp_path, ["python"], tmp_path / "result.json", 10)
    assert report["status"] == "COMPLETED"
    assert report["cases"]["before"]["metrics"] == {
        "status": "NOT_EVALUATED", "reason": "GROUND_TRUTH_NOT_CAPTURED"}
    assert "after_minus_before" not in report


def test_timeout_is_per_image_and_is_not_reported_as_impassability(tmp_path, monkeypatch):
    before, after = capture(tmp_path, "before"), capture(tmp_path, "after")
    monkeypatch.setattr(segmentation, "verify_model_files", lambda _: None)

    def worker(command, timeout):
        if "--photo" in command and "before.png" in " ".join(command):
            raise subprocess.TimeoutExpired(command, timeout)
        return fake_worker(command, timeout)

    monkeypatch.setattr(comparison, "run_worker", worker)
    report = comparison.compare(before, after, tmp_path, ["python"], tmp_path / "result.json", 0.5)
    assert report["status"] == "PARTIAL"
    assert report["cases"]["before"]["reason"] == "SEGFORMER_WORKER_TIMEOUT"
    assert report["cases"]["after"]["inference_status"] == "COMPLETED"
    assert report["passability"] is None and "after_minus_before" not in report


@pytest.mark.parametrize(("line", "expected"), [
    (b"segmentation_preview_failed reason=Photo cannot be decoded safely.",
     {"reason": "Photo cannot be decoded safely."}),
    (b"segmentation_preview_failed error_type=RuntimeError", {"error_type": "RuntimeError"}),
])
def test_worker_failure_keeps_safe_diagnostic_and_discards_other_stderr(tmp_path, monkeypatch, line, expected):
    before, after = capture(tmp_path, "before"), capture(tmp_path, "after")
    monkeypatch.setattr(segmentation, "verify_model_files", lambda _: None)

    def worker(command, timeout):
        if command[-1] == "--check-runtime":
            return fake_worker(command, timeout)
        return subprocess.CompletedProcess(command, 2, b"", b"private traceback omitted\n" + line + b"\n")

    monkeypatch.setattr(comparison, "run_worker", worker)
    report = comparison.compare(before, after, tmp_path, ["python"], tmp_path / "result.json", 1)
    assert report["status"] == "FAILED"
    assert report["cases"]["before"]["worker_diagnostic"] == expected
    assert "private traceback" not in json.dumps(report)


def test_worker_diagnostic_is_bounded_and_ignores_unrecognized_errors():
    assert comparison.worker_diagnostic(b"Traceback private data\n") is None
    assert comparison.worker_diagnostic(b"segmentation_preview_failed error_type=/private/path") is None
    message = comparison.worker_diagnostic(b"segmentation_preview_failed reason=" + b"x" * 1000)
    assert len(message["reason"]) == 400


def test_wrong_prediction_identity_and_incomplete_runs_are_rejected():
    source = {"sha256": "a" * 64, "width": 2, "height": 2}
    payload = segmentation.build_preview(source, [0, 0, 1, 1], 0.01)
    with pytest.raises(comparison.ComparisonError, match="IDENTITY"):
        comparison.decode_prediction(payload, {**source, "sha256": "b" * 64})
    payload["mask"]["runs"] = [[0, 3]]
    with pytest.raises(comparison.ComparisonError, match="INCOMPLETE"):
        comparison.decode_prediction(payload, source)


def test_cli_records_missing_input_and_refuses_overwrite(tmp_path):
    output = tmp_path / "report.json"
    arguments = ["--before", str(tmp_path / "missing.json"), "--after", str(tmp_path / "other.json"),
                 "--output", str(output)]
    assert comparison.main(arguments) == 2
    original = output.read_bytes()
    assert json.loads(original)["reason"] == "JSON_FILE_MISSING_OR_TOO_LARGE"
    assert comparison.main(arguments) == 2
    assert output.read_bytes() == original


def lighting_state(period="night") -> dict:
    """Synthetic render condition fixture, not measured sun or streetlight photometry."""
    enabled = period in ("evening", "night")
    return {
        "time_of_day": {
            "schema": "firelane.time-of-day.v1", "revision": "illustrative-day-cycle-v1", "period": period,
            "source_kind": "SIMULATION", "is_measured": False, "basis": "ILLUSTRATIVE_PRESET_NOT_ASTRONOMICAL",
            "weather_coupling": "TIME_BASELINE_THEN_WEATHER", "weather": {"mode": "clear", "strength": 0},
            "sun": {"azimuth_deg": 0, "elevation_deg": -18, "color": 0x9CB4DD,
                    "intensity": 0 if period == "night" else 2},
            "sky": {"background_color": 0x070D1B, "color": 0x8194BD, "ground_color": 0x34313B,
                    "intensity": 0.1, "weather_tint_scale": 0.015},
            "atmosphere": {"background_color": 0x070D1B, "fog_color": None, "fog_density_per_m": 0,
                           "sun_intensity": 0 if period == "night" else 2, "sky_intensity": 0.1, "exposure": 1},
            "exposure": 1, "streetlights_enabled": enabled,
            "shadow": {"map_size": 2048, "half_extent_m": 70, "bias": -0.0002, "normal_bias": 0.025, "radius": 2,
                       "enabled": period != "night", "focus_m": [10, 20], "sun_position_world_m": [10, 200, -20],
                       "camera": {"left": -70, "right": 70, "bottom": -70, "top": 100, "near": 0.5, "far": 600}},
        },
        "streetlights": {
            "schema": "firelane.gis-streetlights.v1", "revision": "gis-lightpoles-v1",
            "source_kind": "GIS_POSITION_WITH_SIMULATED_LIGHTS", "position_status": "GIS_SOURCE_NO_SNAP",
            "is_measured": False, "period": period, "enabled": enabled,
            "source": {"path": "web/data/lightpoles.geojson", "sha256": "a" * 64, "count": 1143},
            "frame": {"metric_crs": "EPSG:5186", "origin": [193319, 283487], "units": "m",
                      "ground_axes": ["east", "north"]},
            "rendered_count": 1000, "outside_count": 143, "active_ids": ["lightpole-record:2"] if enabled else [],
            "parameters": {"height_m": 6, "arm_length_m": 0.8, "pole_radius_m": 0.07, "light_intensity_cd": 900,
                           "light_distance_m": 32, "light_angle_rad": np.pi / 3, "light_penumbra": 0.8, "light_decay": 2,
                           "max_active_lights": 8, "selection_radius_m": 100, "cast_shadow": False,
                           "orientation_basis": "NEAREST_GIS_ROAD_DISPLAY_CENTERLINE"},
        },
    }


@pytest.mark.parametrize("period", ["morning", "day", "evening", "night"])
def test_matching_lighting_preserves_camera_shadow_source_and_active_lights_without_claiming_ai(tmp_path, period):
    lighting = lighting_state(period)
    before = capture(tmp_path, "before", lighting=lighting)
    after = capture(tmp_path, "after", lighting=deepcopy(lighting))
    report = comparison.compare(before, after, tmp_path / "missing", ["python"], tmp_path / "result.json", 10)
    assert report["conditions"] == {"status": "MATCH", "different_fields": []}
    assert report["cases"]["before"]["conditions"]["lighting"] == lighting
    assert report["status"] == "NOT_RUN"
    assert report["width_accuracy"] is report["passability"] is None


@pytest.mark.parametrize("period", ["day", "night"])
def test_explicit_shadow_off_preserves_sun_and_condition_identity(tmp_path, period):
    lighting = lighting_state(period)
    original_sun = deepcopy(lighting["time_of_day"]["sun"])
    lighting["time_of_day"]["shadow"].update(requested_enabled=False, enabled=False)
    saved = comparison.load_capture(capture(tmp_path, "off", lighting=lighting))
    assert saved["conditions"]["lighting"] == lighting
    assert saved["conditions"]["lighting"]["time_of_day"]["sun"] == original_sun
    assert comparison.lighting_condition({"lighting": lighting_state(period)}) != saved["conditions"]["lighting"]


@pytest.mark.parametrize("requested,enabled", [(None, False), (0, False), (1, True), ("false", False),
                                               (False, True), (True, False)])
def test_shadow_request_must_be_boolean_and_match_actual_day_state(requested, enabled):
    lighting = lighting_state("day")
    lighting["time_of_day"]["shadow"].update(requested_enabled=requested, enabled=enabled)
    with pytest.raises(comparison.ComparisonError, match="INVALID_LIGHTING_SUN_SHADOW"):
        comparison.lighting_condition({"lighting": lighting})


def test_legacy_day_without_shadow_request_still_requires_enabled_shadow():
    lighting = lighting_state("day")
    lighting["time_of_day"]["shadow"]["enabled"] = False
    with pytest.raises(comparison.ComparisonError, match="INVALID_LIGHTING_SUN_SHADOW"):
        comparison.lighting_condition({"lighting": lighting})
    lighting = lighting_state("night")
    lighting["time_of_day"]["shadow"].update(requested_enabled=True, enabled=True)
    with pytest.raises(comparison.ComparisonError, match="INVALID_LIGHTING_SUN_SHADOW"):
        comparison.lighting_condition({"lighting": lighting})


def test_legacy_static_day_does_not_match_new_time_control_day(tmp_path, monkeypatch):
    assert comparison.lighting_condition({}) == {"mode": "DEFAULT_STATIC_DAY_NO_TIME_CONTROL"}
    before = capture(tmp_path, "before")
    after = capture(tmp_path, "after", lighting=lighting_state("day"))
    monkeypatch.setattr(segmentation, "verify_model_files", lambda *_: pytest.fail("must not check model"))
    report = comparison.compare(before, after, tmp_path, ["python"], tmp_path / "result.json", 10)
    assert report["status"] == "NOT_RUN"
    assert report["conditions"] == {"status": "MISMATCH", "different_fields": ["lighting"]}


@pytest.mark.parametrize(("path", "value"), [
    (("time_of_day", "revision"), "illustrative-day-cycle-v2"),
    (("time_of_day", "sun", "azimuth_deg"), 10),
    (("time_of_day", "sun", "elevation_deg"), -12),
    (("time_of_day", "sky", "intensity"), 0.2),
    (("time_of_day", "atmosphere", "fog_color"), 0x111111),
    (("time_of_day", "atmosphere", "fog_density_per_m"), 0.01),
    (("time_of_day", "shadow", "radius"), 3),
    (("time_of_day", "shadow", "focus_m"), [10, 21]),
    (("time_of_day", "shadow", "sun_position_world_m"), [10, 210, -20]),
    (("time_of_day", "shadow", "camera", "far"), 610),
    (("streetlights", "source", "sha256"), "b" * 64),
    (("streetlights", "frame", "origin"), [193320, 283487]),
    (("streetlights", "active_ids"), ["lightpole-record:3"]),
    (("streetlights", "parameters", "light_intensity_cd"), 1200),
    (("streetlights", "parameters", "selection_radius_m"), 120),
    (("streetlights", "additional_render_parameter"), {"finite": [1, 2]}),
])
def test_changed_lighting_stops_before_model_or_worker(tmp_path, monkeypatch, path, value):
    original, changed = lighting_state(), lighting_state()
    parent = changed
    for key in path[:-1]:
        parent = parent[key]
    parent[path[-1]] = value
    before, after = capture(tmp_path, "before", lighting=original), capture(tmp_path, "after", lighting=changed)
    monkeypatch.setattr(segmentation, "verify_model_files", lambda *_: pytest.fail("must not check model"))
    monkeypatch.setattr(comparison, "run_worker", lambda *_: pytest.fail("must not run worker"))
    report = comparison.compare(before, after, tmp_path, ["python"], tmp_path / "result.json", 10)
    assert report["status"] == "NOT_RUN"
    assert report["conditions"] == {"status": "MISMATCH", "different_fields": ["lighting"]}


def test_changed_period_is_a_different_condition_even_when_both_enable_lamps(tmp_path, monkeypatch):
    before, after = (capture(tmp_path, period, lighting=lighting_state(period)) for period in ("evening", "night"))
    monkeypatch.setattr(segmentation, "verify_model_files", lambda *_: pytest.fail("must not check model"))
    report = comparison.compare(before, after, tmp_path, ["python"], tmp_path / "result.json", 10)
    assert report["conditions"] == {"status": "MISMATCH", "different_fields": ["lighting"]}


@pytest.mark.parametrize(("path", "value"), [
    (("time_of_day", "period"), "noon"), (("time_of_day", "period"), []),
    (("time_of_day", "source_kind"), "MEASURED"), (("time_of_day", "is_measured"), True),
    (("time_of_day", "streetlights_enabled"), 1), (("time_of_day", "exposure"), 0),
    (("time_of_day", "weather", "strength"), True), (("time_of_day", "sun", "intensity"), True),
    (("time_of_day", "atmosphere", "fog_color"), "night"),
    (("time_of_day", "shadow", "focus_m"), [1]),
    (("time_of_day", "shadow", "sun_position_world_m"), [1, float("nan"), 2]),
    (("time_of_day", "shadow", "camera", "far"), 0),
    (("streetlights", "source", "sha256"), "missing"), (("streetlights", "frame", "origin"), [1, None]),
    (("streetlights", "is_measured"), True), (("streetlights", "enabled"), False),
    (("streetlights", "rendered_count"), 999),
    (("streetlights", "active_ids"), ["lightpole-record:2", "lightpole-record:2"]),
    (("streetlights", "active_ids"), ["lightpole-record:1143"]), (("streetlights", "active_ids"), [{}]),
    (("streetlights", "parameters", "light_intensity_cd"), -1),
    (("streetlights", "parameters", "cast_shadow"), 0),
    (("streetlights", "extra"), {"nested": [float("inf")]}),
])
def test_invalid_lighting_cannot_be_compared_as_a_matching_condition(path, value):
    lighting = lighting_state()
    parent = lighting
    for key in path[:-1]:
        parent = parent[key]
    parent[path[-1]] = value
    with pytest.raises(comparison.ComparisonError, match="INVALID_LIGHTING"):
        comparison.lighting_condition({"lighting": lighting})


@pytest.mark.parametrize("lighting", [None, {}, [], "day", {"time_of_day": {}, "streetlights": {}}])
def test_explicit_broken_lighting_is_not_treated_as_legacy(lighting):
    with pytest.raises(comparison.ComparisonError, match="INVALID_LIGHTING"):
        comparison.lighting_condition({"lighting": lighting})
