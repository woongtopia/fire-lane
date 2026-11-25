"""Registered-photo width adapter tests with synthetic bytes and no real inference."""
from __future__ import annotations

import hashlib
import json
import os
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest
import road_width_service
import segment_photo


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    previous = path.stat().st_mtime_ns if path.exists() else 0
    path.write_text(json.dumps(value), encoding="utf-8")
    stamp = max(path.stat().st_mtime_ns, previous + 1_000_000)
    os.utime(path, ns=(stamp, stamp))


class FakeSegmentation:
    def __init__(self):
        self.busy = threading.Lock()
        self.received = []
        self.hook = None

    def analyze(self, data):
        self.received.append(data)
        source = {"sha256": hashlib.sha256(data).hexdigest(), "width": 2, "height": 2}
        preview = segment_photo.build_preview(source, [0, 0, 13, 13], 0.01)
        if self.hook:
            self.hook(preview)
        return preview


class FakeNode:
    def __init__(self):
        self.calls = []
        self.ratios = {}
        self.hook = None
        self.code = 0

    def __call__(self, command, data, **kwargs):
        request = json.loads(data)
        self.calls.append((command, request, kwargs))
        ratio = self.ratios.get(request["preview"]["source"]["sha256"], 0.5)
        result = {
            "schema": "firelane.photo-width.v2", "source": request["preview"]["source"],
            "reference_width_m": request["reference_width_m"], "status": "estimated",
            "width_m": ratio * request["reference_width_m"], "ratio": ratio,
            "reason": "Synthetic complete corridor minimum",
            "measurement_kind": "image_roi_minimum", "selection_policy": "widest_complete_corridor",
            "scan": {"mask_y_start": 0, "mask_y_end": 1, "rows_checked": 2,
                     "roi_points": [{"x": 0, "y": 0.5}, {"x": 2, "y": 0.5},
                                    {"x": 2, "y": 1.5}, {"x": 0, "y": 1.5}]},
            "bottleneck": {"kind": "row", "mask_y": 0, "mask_y_other": None,
                           "reference_line": [{"x": 0, "y": 0.5}, {"x": 2, "y": 0.5}],
                           "free_line": [{"x": 0, "y": 0.5}, {"x": 2 * ratio, "y": 0.5}],
                           "total_px": 2, "free_px": 2 * ratio, "ratio": ratio},
            "diagnostics": {"branch_rows": 0, "dead_end_runs": 0,
                            "far_endpoint_count": 1, "multiple_complete_paths": False},
            "method": "connected-road-minimum-v1", "human_confirmed": False,
            "review_required": True, "whole_road_minimum_width_m": None, "passability": None,
        }
        if self.hook:
            self.hook(result)
        return self.code, json.dumps(result).encode("utf-8")


def project(tmp_path, count=1, width=6):
    root = tmp_path / "web"
    photos = []
    associations = []
    for index in range(count):
        name = f"photo-{index}.jpg"
        path = root / "assets" / "demo" / "cctv" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(f"synthetic photo bytes {index}".encode())
        url = f"./assets/demo/cctv/{name}"
        photos.append({"url": url, "label": f"Direction {index}", "capturedAt": "2026-09-23"})
        associations.append({"photo_url": url, "road_id": "ROAD-A", "mapping_status": "candidate"})
    write_json(root / "demo-photo-sites.json", {"groups": [{"siteId": "CCTV-A", "photos": photos}]})
    write_json(root / "demo-road-photos.json", {
        "schema": "firelane.demo-road-photos.v1", "associations": associations,
    })
    write_json(root / "data" / "segments.geojson", {"type": "FeatureCollection", "features": [
        {"type": "Feature", "properties": {"seg_uid": "ROAD-A", "road_name": "Test road",
                                           "width_min_m": width}, "geometry": None},
        {"type": "Feature", "properties": {"seg_uid": "ROAD-B", "road_name": "Other road",
                                           "width_min_m": 8}, "geometry": None},
    ]})
    segmentation, runner = FakeSegmentation(), FakeNode()
    return root, road_width_service.RoadWidthService(root, segmentation, runner, obstacle_analyzer=lambda data, preview, run: {"synthetic": True}), segmentation, runner


def complete(service):
    service.start()
    if service._thread:
        service._thread.join(timeout=5)
        assert not service._thread.is_alive(), "The synthetic worker did not finish"
    return service.snapshot()


def observation(snapshot):
    return snapshot["roads"][0]["observations"][0]


def test_registered_video_frames_keep_recording_date_separate_from_original_capture_date():
    service = road_width_service.RoadWidthService(
        road_width_service.REPOSITORY_ROOT / "web", FakeSegmentation(), FakeNode(),
    )
    frames = {f"photo-frame-{number:02d}" for number in range(1, 7)}
    photos = {photo["photo_id"]: photo for road in service.snapshot()["roads"] for photo in road["observations"]}
    for photo_id in frames:
        assert photos[photo_id]["demo_recorded_on"] == "2026-11-19"
        assert photos[photo_id]["captured_at"] is None
    field_photo = photos["photo-1120-07"]
    assert field_photo["captured_at"] == "2026-11-20"
    assert "demo_recorded_on" not in field_photo


def test_only_explicit_associations_are_exposed_without_running_or_leaking_paths(tmp_path):
    root, service, segmentation, runner = project(tmp_path)
    (root / "assets" / "demo" / "cctv" / "unregistered.jpg").write_bytes(b"not registered")
    result = service.snapshot()
    assert result["schema"] == "firelane.road-widths.v2" and not result["running"]
    assert [road["road_id"] for road in result["roads"]] == ["ROAD-A"]
    item = observation(result)
    assert item["status"] == "pending" and item["width_m"] is None
    assert item["site_id"] == "CCTV-A" and item["mapping_status"] == "candidate"
    assert str(root) not in json.dumps(result) and "path" not in item
    item["width_m"] = 99
    assert observation(service.snapshot())["width_m"] is None
    assert not segmentation.received and not runner.calls


@pytest.mark.parametrize("invalid", [
    "unknown-road", "unregistered-photo", "not-candidate", "outside-assets", "duplicate-id",
])
def test_invalid_photo_or_road_registration_never_starts_inference(tmp_path, invalid):
    root, service, segmentation, runner = project(tmp_path)
    registration_path = root / "demo-road-photos.json"
    registration = json.loads(registration_path.read_text(encoding="utf-8"))
    entry = registration["associations"][0]
    if invalid == "unknown-road":
        entry["road_id"] = "NOT-A-GIS-ROAD"
    elif invalid == "unregistered-photo":
        entry["photo_url"] = "./assets/demo/cctv/not-in-manifest.jpg"
    elif invalid == "not-candidate":
        entry["mapping_status"] = "confirmed"
    elif invalid == "outside-assets":
        entry["photo_url"] = "./assets/demo/cctv/../outside.jpg"
        (root / "assets" / "demo" / "outside.jpg").write_bytes(b"outside allowed photos")
        manifest_path = root / "demo-photo-sites.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["groups"][0]["photos"][0]["url"] = entry["photo_url"]
        write_json(manifest_path, manifest)
    else:
        duplicate_url = "./assets/demo/cctv/another/photo-0.jpg"
        duplicate_path = root / "assets" / "demo" / "cctv" / "another" / "photo-0.jpg"
        duplicate_path.parent.mkdir()
        duplicate_path.write_bytes(b"same stem at another allowed path")
        registration["associations"].append({**entry, "photo_url": duplicate_url})
        manifest_path = root / "demo-photo-sites.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["groups"][0]["photos"].append({
            "url": duplicate_url, "label": "Other direction", "capturedAt": "2026-09-23",
        })
        write_json(manifest_path, manifest)
    write_json(registration_path, registration)
    result = complete(service)
    assert result["roads"] == [] and result["error"]
    assert not segmentation.received and not runner.calls


@pytest.mark.parametrize("width", [None, 0, -1, "6", True])
def test_missing_or_invalid_gis_width_is_unavailable_without_inference(tmp_path, width):
    _, service, segmentation, runner = project(tmp_path, width=width)
    item = observation(complete(service))
    assert item["status"] == "unavailable" and item["width_m"] is None
    assert item["reference_width_m"] is None and "GIS" in item["reason"]
    assert not segmentation.received and not runner.calls


def test_success_preserves_sha_reference_and_draft_identity_through_the_worker(tmp_path):
    _, service, segmentation, runner = project(tmp_path)
    item = observation(complete(service))
    assert item["status"] == "estimated" and item["width_m"] == 3
    assert item["reference_width_m"] == 6 and item["human_confirmed"] is False
    assert item["source_sha256"] == hashlib.sha256(segmentation.received[0]).hexdigest()
    assert item["method"] == "connected-road-minimum-v1" and item["bottleneck"]["mask_y"] == 0
    command, request, options = runner.calls[0]
    assert command[0] == service.node and command[1].endswith("estimate_photo_width.mjs")
    assert request["preview"]["source"]["sha256"] == item["source_sha256"]
    assert request["reference_width_m"] == 6
    assert options == {"timeout": 30, "max_output": 65536}
    assert segmentation.busy.acquire(blocking=False)
    segmentation.busy.release()


def test_uploaded_photo_byte_adapter_preserves_segmentation_only_contract(monkeypatch):
    """The optional DB photo worker must not acquire a registered-asset DaCUP dependency."""
    def unexpected_obstacle_analysis(*args):
        raise AssertionError("Uploaded-photo worker unexpectedly requested DaCUP")

    monkeypatch.setattr(road_width_service.dacup_photo, "analyze", unexpected_obstacle_analysis)
    segmentation, runner = FakeSegmentation(), FakeNode()
    data = b"synthetic uploaded photo"
    result = road_width_service.analyze_photo_bytes(data, 6, segmentation, runner)
    assert result["schema"] == "firelane.photo-width.v2"
    assert result["source"]["sha256"] == hashlib.sha256(data).hexdigest()
    assert result["width_m"] == 3 and result["passability"] is None
    assert "obstacles" not in runner.calls[0][1]
    assert "_evidence" not in result and "analysis_pipeline" not in result
    assert segmentation.busy.acquire(blocking=False)
    segmentation.busy.release()


def test_segmentation_for_a_different_photo_is_rejected_before_width_worker(tmp_path):
    _, service, segmentation, runner = project(tmp_path)
    segmentation.hook = lambda preview: preview["source"].update(sha256="0" * 64)
    item = observation(complete(service))
    assert item["status"] == "failed" and item["width_m"] is None
    assert not runner.calls
    assert segmentation.busy.acquire(blocking=False)
    segmentation.busy.release()


@pytest.mark.parametrize(("key", "value"), [
    ("schema", "another.v1"), ("source", {"sha256": "f" * 64, "width": 2, "height": 2}),
    ("reference_width_m", 9), ("width_m", 7), ("width_m", 0), ("width_m", True),
    ("human_confirmed", True), ("passability", "pass"), ("whole_road_minimum_width_m", 3),
    ("review_required", False), ("method", "invented"), ("bottleneck", None),
    ("ratio", 0.75), ("status", "ready"),
])
def test_inconsistent_width_contract_is_failed_with_no_metric_result(tmp_path, key, value):
    _, service, _, runner = project(tmp_path)
    runner.hook = lambda result: result.update({key: value})
    item = observation(complete(service))
    assert item["status"] == "failed" and item["width_m"] is None


def test_seven_photo_directions_remain_independent_without_minimum_or_average(tmp_path):
    _, service, segmentation, runner = project(tmp_path, count=7)
    for index in range(7):
        digest = hashlib.sha256(f"synthetic photo bytes {index}".encode()).hexdigest()
        runner.ratios[digest] = (index + 1) / 10
    result = complete(service)
    road = result["roads"][0]
    assert road["status"] == "ready" and "width_m" not in road
    items = road["observations"]
    assert len(items) == 7 and len(segmentation.received) == len(runner.calls) == 7
    assert {item["label"] for item in items} == {f"Direction {index}" for index in range(7)}
    assert [item["width_m"] for item in items] == pytest.approx([6 * (i + 1) / 10 for i in range(7)])
    assert all(item["human_confirmed"] is False for item in items)


def test_concurrent_start_calls_share_one_job_and_completed_cache(tmp_path):
    _, service, segmentation, runner = project(tmp_path)
    entered, release = threading.Event(), threading.Event()

    def hold(_preview):
        entered.set()
        assert release.wait(timeout=5)

    segmentation.hook = hold
    try:
        service.start()
        assert entered.wait(timeout=5)
        with ThreadPoolExecutor(max_workers=8) as executor:
            snapshots = list(executor.map(lambda _: service.start(), range(16)))
        assert all(observation(result)["status"] == "analyzing" for result in snapshots)
        assert len(segmentation.received) == 1
    finally:
        release.set()
        if service._thread:
            service._thread.join(timeout=5)
    assert observation(complete(service))["status"] == "estimated"
    for _ in range(3):
        complete(service)
    assert len(segmentation.received) == len(runner.calls) == 1


def test_changed_photo_invalidates_cached_width_and_reanalyzes_new_bytes(tmp_path):
    root, service, segmentation, runner = project(tmp_path)
    previous = observation(complete(service))
    changed = b"new synthetic image contents"
    (root / "assets" / "demo" / "cctv" / "photo-0.jpg").write_bytes(changed)
    pending = observation(service.snapshot())
    assert pending["status"] == "pending" and pending["width_m"] is None
    assert "source_sha256" not in pending
    updated = observation(complete(service))
    assert updated["source_sha256"] == hashlib.sha256(changed).hexdigest()
    assert updated["source_sha256"] != previous["source_sha256"]
    assert len(segmentation.received) == len(runner.calls) == 2


def test_changed_gis_scale_invalidates_cached_width_before_recalculation(tmp_path):
    root, service, segmentation, _ = project(tmp_path)
    assert observation(complete(service))["width_m"] == 3
    segments_path = root / "data" / "segments.geojson"
    segments = json.loads(segments_path.read_text(encoding="utf-8"))
    segments["features"][0]["properties"]["width_min_m"] = 8
    write_json(segments_path, segments)
    pending = observation(service.snapshot())
    assert pending["status"] == "pending" and pending["width_m"] is None
    assert pending["reference_width_m"] == 8
    assert observation(complete(service))["width_m"] == 4
    assert len(segmentation.received) == 2


def test_photo_changed_during_analysis_cannot_publish_the_old_result(tmp_path):
    root, service, _, runner = project(tmp_path)
    entered, release = threading.Event(), threading.Event()

    def hold_first(_result):
        if len(runner.calls) == 1:
            entered.set()
            assert release.wait(timeout=5)

    runner.hook = hold_first
    changed = b"changed while the width worker was running"
    try:
        service.start()
        assert entered.wait(timeout=5)
        (root / "assets" / "demo" / "cctv" / "photo-0.jpg").write_bytes(changed)
        pending = observation(service.snapshot())
        assert pending["status"] == "pending" and pending["width_m"] is None
    finally:
        release.set()
        if service._thread:
            service._thread.join(timeout=5)
    item = observation(complete(service))
    assert item["status"] == "estimated"
    assert item["source_sha256"] == hashlib.sha256(changed).hexdigest()
    assert len(runner.calls) == 2


@pytest.mark.parametrize("failure", ["segmentation", "node-exit", "unavailable"])
def test_worker_failures_or_no_estimate_never_become_zero_width(tmp_path, failure):
    _, service, segmentation, runner = project(tmp_path)
    if failure == "segmentation":
        def fail(_preview):
            raise RuntimeError("private path or traceback must not be exposed")
        segmentation.hook = fail
    elif failure == "node-exit":
        runner.code = 1
    else:
        runner.hook = lambda result: result.update(status="unavailable", width_m=None,
                                                  ratio=None, bottleneck=None)
    result = complete(service)
    item = observation(result)
    assert item["status"] == ("unavailable" if failure == "unavailable" else "failed")
    assert item["width_m"] is None and "traceback" not in json.dumps(result)
    assert segmentation.busy.acquire(blocking=False)
    segmentation.busy.release()

def test_failed_results_retry_only_on_explicit_start_and_keep_successful_cache(tmp_path):
    _, service, segmentation, runner = project(tmp_path, count=2)
    failed_bytes = b"synthetic photo bytes 0"
    failed_digest = hashlib.sha256(failed_bytes).hexdigest()

    def missing_environment(result):
        if result["source"]["sha256"] == failed_digest:
            raise RuntimeError("Synthetic worker environment unavailable")

    runner.hook = missing_environment
    initial = complete(service)["roads"][0]["observations"]
    assert [item["status"] for item in initial] == ["failed", "estimated"]
    assert initial[0]["width_m"] is None
    cached_success = initial[1]
    for _ in range(3):
        snapshot = service.snapshot()
        assert not snapshot["running"]
        assert snapshot["roads"][0]["observations"] == initial
    assert len(segmentation.received) == len(runner.calls) == 2

    runner.hook = None
    assert service.snapshot()["roads"][0]["observations"][0]["status"] == "failed"
    assert len(segmentation.received) == 2
    recovered = complete(service)["roads"][0]["observations"]
    assert [item["status"] for item in recovered] == ["estimated", "estimated"]
    assert recovered[0]["width_m"] == 3
    assert recovered[1] == cached_success
    assert segmentation.received.count(failed_bytes) == 2
    assert segmentation.received.count(b"synthetic photo bytes 1") == 1
    assert len(runner.calls) == 3
    assert complete(service)["roads"][0]["observations"] == recovered
    assert len(segmentation.received) == len(runner.calls) == 3


@pytest.mark.parametrize(("key", "value"), [
    ("schema", "firelane.photo-width.v1"),
    ("method", "connected-road-draft-v1"),
    ("measurement_kind", "representative"),
    ("selection_policy", "per_row_largest"),
    ("scan", None),
])
def test_representative_or_unscoped_result_cannot_be_published_as_a_minimum(tmp_path, key, value):
    _, service, _, runner = project(tmp_path)
    runner.hook = lambda result: result.update({key: value})
    item = observation(complete(service))
    assert item["status"] == "failed" and item["width_m"] is None


@pytest.mark.parametrize("damage", [
    "partial-scan", "range-outside-mask", "roi-outside-source", "missing-position",
    "position-outside-row", "free-line-outside-road", "free-line-not-horizontal",
    "false-total", "false-free", "false-ratio", "non-adjacent-overlap", "no-complete-path",
])
def test_bottleneck_requires_complete_scan_and_matching_in_image_geometry(tmp_path, damage):
    _, service, _, runner = project(tmp_path)

    def corrupt(result):
        scan, spot = result["scan"], result["bottleneck"]
        if damage == "partial-scan":
            scan["rows_checked"] = 1
        elif damage == "range-outside-mask":
            scan["mask_y_end"] = 5
        elif damage == "roi-outside-source":
            scan["roi_points"][0]["x"] = -1
        elif damage == "missing-position":
            spot["free_line"] = []
        elif damage == "position-outside-row":
            spot["mask_y"] = 1
        elif damage == "free-line-outside-road":
            spot["free_line"][1]["x"] = 3
        elif damage == "free-line-not-horizontal":
            spot["free_line"][1]["y"] = 0.6
        elif damage == "false-total":
            spot["total_px"] = 3
        elif damage == "false-free":
            spot["free_px"] = 1.5
        elif damage == "false-ratio":
            spot["ratio"] = 0.7
        elif damage == "non-adjacent-overlap":
            spot.update(kind="row_overlap", mask_y_other=0)
        else:
            result["diagnostics"]["far_endpoint_count"] = 0

    runner.hook = corrupt
    item = observation(complete(service))
    assert item["status"] == "failed" and item["width_m"] is None


def test_algorithm_change_invalidates_previous_minimum_and_location(tmp_path):
    _, service, segmentation, runner = project(tmp_path)
    implementation = tmp_path / "minimum-worker.js"
    implementation.write_text("version one", encoding="utf-8")
    service.algorithm_paths = (implementation,)
    previous = observation(complete(service))
    assert previous["status"] == "estimated" and previous["bottleneck"]
    implementation.write_text("version two, changed", encoding="utf-8")
    pending = observation(service.snapshot())
    assert pending["status"] == "pending" and pending["width_m"] is None
    assert "bottleneck" not in pending
    updated = observation(complete(service))
    assert updated["status"] == "estimated"
    assert len(segmentation.received) == len(runner.calls) == 2

@pytest.fixture
def minimum_geometry():
    """Four rows allow partial ranges that still contain the alleged bottleneck."""
    source = {"sha256": "a" * 64, "width": 4, "height": 4}
    preview = segment_photo.build_preview(source, [0] * 16, 0.01)
    _, raw = FakeNode()(["synthetic"], json.dumps({
        "preview": preview, "reference_width_m": 6,
    }).encode("utf-8"))
    result = json.loads(raw)
    result["scan"].update(mask_y_end=3, rows_checked=4, roi_points=[
        {"x": 0, "y": 0.5}, {"x": 4, "y": 0.5},
        {"x": 4, "y": 3.5}, {"x": 0, "y": 3.5},
    ])
    result["bottleneck"].update(mask_y=1,
                                reference_line=[{"x": 0, "y": 1.5}, {"x": 4, "y": 1.5}],
                                free_line=[{"x": 0, "y": 1.5}, {"x": 2, "y": 1.5}],
                                total_px=4, free_px=2)
    road_width_service.validate_minimum_result(result, preview, 6)
    return result, preview


@pytest.mark.parametrize(("start", "end"), [(1, 3), (0, 2), (1, 2)])
def test_narrowed_scan_range_cannot_hide_unchecked_roi_rows(minimum_geometry, start, end):
    result, preview = minimum_geometry
    result["scan"].update(mask_y_start=start, mask_y_end=end, rows_checked=end - start + 1)
    # Its own row count is consistent and the bottleneck still lies inside.
    # The independent ROI-to-mask bound must reject this forged partial scan.
    with pytest.raises(ValueError, match="complete ROI"):
        road_width_service.validate_minimum_result(result, preview, 6)


@pytest.mark.parametrize(("kind", "y"), [
    ("row", 1.25), ("row", 1.75), ("row_overlap", 1.25), ("row_overlap", 1.75),
])
def test_bottleneck_points_must_lie_at_the_reported_mask_row_centre(minimum_geometry, kind, y):
    result, preview = minimum_geometry
    spot = result["bottleneck"]
    spot.update(kind=kind, mask_y_other=2 if kind == "row_overlap" else None)
    for point in spot["reference_line"] + spot["free_line"]:
        point["y"] = y
    with pytest.raises(ValueError, match="match ROI row"):
        road_width_service.validate_minimum_result(result, preview, 6)


@pytest.mark.parametrize(("top", "bottom", "start", "end"), [
    (0.5, 3.5, 0, 3), (0.6, 3.4, 1, 2), (0, 4, 0, 3),
])
def test_roi_row_bounds_include_exact_centres_and_exclude_outside_centres(
        minimum_geometry, top, bottom, start, end):
    result, preview = minimum_geometry
    scan = result["scan"]
    scan.update(mask_y_start=start, mask_y_end=end, rows_checked=end - start + 1)
    for point in scan["roi_points"][:2]:
        point["y"] = top
    for point in scan["roi_points"][2:]:
        point["y"] = bottom
    road_width_service.validate_minimum_result(result, preview, 6)
    result["bottleneck"].update(kind="row_overlap", mask_y_other=2)
    road_width_service.validate_minimum_result(result, preview, 6)


def test_dacup_failure_cannot_publish_segformer_only_width(tmp_path):
    _, service, _, runner = project(tmp_path)
    def fail(*args):
        raise ValueError("missing DaCUP")
    service.obstacle_analyzer = fail
    result = observation(complete(service))
    assert result["status"] == "failed"
    assert result["width_m"] is None
    assert runner.calls == []


def test_combined_profile_and_obstacles_reach_width_consumer(tmp_path):
    _, service, _, runner = project(tmp_path)
    result = observation(complete(service))
    assert runner.calls[0][1]["obstacles"] == {"synthetic": True}
    assert result["models"] == ["SegFormer", "DaCUP"]
    assert result["analysis_pipeline"] == "segformer-dacup-image-minimum-v1"


def test_default_service_measures_with_segformer_only(tmp_path, monkeypatch):
    """DaCUP left the service (#436, DECISIONS §431): the default must not need its runtime."""
    def unexpected(*args):
        raise AssertionError("The default registered-photo service requested DaCUP")

    monkeypatch.setattr(road_width_service.dacup_photo, "analyze", unexpected)
    monkeypatch.setattr(road_width_service.dacup_photo, "signature", unexpected)
    root, _, segmentation, runner = project(tmp_path)
    service = road_width_service.RoadWidthService(root, segmentation, runner)
    result = observation(complete(service))
    assert result["status"] == "estimated" and result["width_m"] == 3
    assert "obstacles" not in runner.calls[0][1]
    assert result["models"] == ["SegFormer"] and "analysis_pipeline" not in result
    # 근거 계약은 분할·장애물 마스크를 함께 요구하므로 SegFormer 단독 결과는 마스크 없이 좌표 근거만 준다.
    detail = service.evidence(result["photo_id"])
    assert "preview" not in detail and "obstacles" not in detail
    assert detail["observation"]["bottleneck"] == result["bottleneck"]


def test_evidence_is_exact_private_copy_and_invalidated_with_photo(tmp_path):
    root, service, _, runner = project(tmp_path)
    result = observation(complete(service))
    photo_id = result["photo_id"]
    detail = service.evidence(photo_id)
    assert detail["preview"] == runner.calls[0][1]["preview"]
    assert detail["obstacles"] == runner.calls[0][1]["obstacles"]
    assert detail["observation"]["bottleneck"] == result["bottleneck"]
    assert "_evidence" not in result and "path" not in detail["observation"]
    detail["preview"]["mask"]["runs"].clear()
    assert service.evidence(photo_id)["preview"]["mask"]["runs"]
    assert service.evidence("../../private") is None
    (root / "assets/demo/cctv/photo-0.jpg").write_bytes(b"changed photo")
    assert "preview" not in service.evidence(photo_id)
    assert service.evidence(photo_id)["observation"]["status"] == "pending"
