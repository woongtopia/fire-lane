"""Synthetic geometry checks for candidate routing; not field validation."""
import copy
import hashlib
import json
from pathlib import Path

import pytest
import yaml
from shapely.geometry import LineString, Point, box, mapping, shape
from shapely.ops import transform, unary_union

from firelane.apartments import _TO_METRIC, _TO_WEB, build_bundle, collection
from firelane.seg.vehicle import STATUS_WEIGHT


def feature(geom, **properties):
    return {"type":"Feature", "geometry":mapping(geom), "properties":properties}


def assert_published_segments_match(published, regenerated):
    """Ignore only numeric roundoff, not stale geometry or routing properties."""
    actual = copy.deepcopy(published)
    expected = json.loads(json.dumps(regenerated))  # Normalize GeoJSON tuples to lists.
    assert len(actual["features"]) == len(expected["features"])
    # PR #301 Linux/Windows diff: <= 7.2e-15 degrees, 6.2e-10 m and 3.1e-9 cost.
    # These absolute tolerances cover calculation roundoff, not field accuracy.
    # The length tolerance is smaller than apartments.py's 1e-5 m noding epsilon.
    for saved, rebuilt in zip(actual["features"], expected["features"], strict=True):
        saved_coords = saved["geometry"]["coordinates"]
        rebuilt_coords = rebuilt["geometry"]["coordinates"]
        assert len(saved_coords) == len(rebuilt_coords)
        for saved_xy, rebuilt_xy in zip(saved_coords, rebuilt_coords, strict=True):
            assert saved_xy == pytest.approx(rebuilt_xy, rel=0, abs=1e-12)
        saved["geometry"]["coordinates"] = rebuilt_coords
        for key, tolerance in (("length_m", 1e-8), ("route_cost", 1e-8 * STATUS_WEIGHT["gray"])):
            assert saved["properties"][key] == pytest.approx(
                rebuilt["properties"][key], rel=0, abs=tolerance)
            saved["properties"][key] = rebuilt["properties"][key]
    # JSON equality also distinguishes booleans from integers (true versus 1).
    # Keep IDs, order, topology, unknowns and every other property exact.
    assert json.dumps(actual, sort_keys=True) == json.dumps(expected, sort_keys=True), \
        "Republish the reviewed source for GIS"


def fixture_data():
    x, y = 192000, 284000
    public = collection([feature(transform(_TO_WEB,LineString([(x-10,y),(x+110,y)])),
                                 seg_uid="PUBLIC",length_m=120,verdict="blocked",passable=0)])
    source = {
        "schema_version":1, "crs":"EPSG:5186",
        "complexes":[{
            "id":"test", "name":"합성 시험단지", "provenance":{"method":"synthetic test"},
            "segments":collection([
                feature(LineString([(x,y),(x,y+50),(x+50,y+50)]),
                        id="spine",status="candidate",width_m=None,vehicle_access="unknown"),
                feature(LineString([(x+20,y+50),(x+20,y+80)]),
                        id="branch",status="candidate",width_m=None,vehicle_access="unknown"),
                feature(LineString([(x,y),(x+50,y+50)]),
                        id="rejected-shortcut",status="rejected",reason="crosses fixture obstruction")
            ]),
            "buildings":collection([feature(box(x+15,y+82,x+25,y+90),BUL_MAN_NO=1,dong="1동")]),
            "approaches":collection([feature(Point(x+20,y+80),id="AP1",dong="1동",bul_man_no=1)]),
            "gates":collection([feature(Point(x,y),id="G",parent_seg_uid="PUBLIC",max_connection_m=1)]),
        }]
    }
    return source,public


def test_unknowns_route_cost_and_rejections_survive_regeneration():
    source,public=fixture_data()
    before=copy.deepcopy(source),copy.deepcopy(public)
    result=build_bundle(source,public)
    assert (source,public)==before
    props=[f["properties"] for f in result["segments"]["features"]]
    assert all(p["width_m"] is None and p["vehicle_access"]=="unknown" for p in props)
    assert all(p["route_cost"]==pytest.approx(p["length_m"]*STATUS_WEIGHT["gray"]) for p in props)
    assert all(p["routing_eligible"] and p["verdict"]=="unknown" for p in props)
    assert not any(p["source_id"]=="rejected-shortcut" for p in props)
    assert result["review_history"][0]["id"]=="rejected-shortcut"
    assert result==build_bundle(source,public)


def test_explicit_rejection_overrides_candidate_status():
    source,public=fixture_data()
    source["complexes"][0]["rejected_ids"]=["rejected-shortcut"]
    source["complexes"][0]["segments"]["features"][2]["properties"]["status"]="candidate"
    result=build_bundle(source,public)
    assert all(f["properties"]["source_id"]!="rejected-shortcut" for f in result["segments"]["features"])


def test_web_provenance_keeps_hashes_without_workstation_paths():
    source,public=fixture_data()
    source["complexes"][0]["provenance"]={"sources":[{"path":r"C:\Users\test\private\plan.png", "sha256":"example"}]}
    result=build_bundle(source,public)
    assert result["provenance"]["complexes"][0]["sources"]==[{"path":"plan.png","sha256":"example"}]
    assert source["complexes"][0]["provenance"]["sources"][0]["path"].startswith("C:")


def test_crossing_is_noded_and_public_blocked_is_preserved():
    source,public=fixture_data()
    result=build_bundle(source,public)
    assert len(result["segments"]["features"])==3
    group=result["public_splits"][0]
    assert group["source_coordinates"]==public["features"][0]["geometry"]["coordinates"]
    assert sum(f["properties"]["length_fraction"] for f in group["features"])==pytest.approx(1)
    assert sum(f["properties"]["length_m"] for f in group["features"])==pytest.approx(120)
    assert all(f["properties"]["verdict"]=="blocked" and f["properties"]["passable"]==0 for f in group["features"])


def test_approach_requires_existing_dong_and_connected_geometry():
    source,public=fixture_data()
    source["complexes"][0]["approaches"]["features"][0]["properties"]["bul_man_no"]=999
    with pytest.raises(ValueError,match="matching footprint"):
        build_bundle(source,public)
    source,public=fixture_data()
    source["complexes"][0]["segments"]["features"][1]["geometry"]["coordinates"]=((192025,284055),(192020,284080))
    with pytest.raises(ValueError,match="disconnected"):
        build_bundle(source,public)


def test_gate_cannot_snap_to_unreviewed_distant_road():
    source,public=fixture_data()
    source["complexes"][0]["gates"]["features"][0]["properties"]["parent_seg_uid"]="missing"
    with pytest.raises(ValueError,match="missing public road"):
        build_bundle(source,public)
    source,public=fixture_data()
    public["features"][0]["geometry"]=mapping(transform(_TO_WEB,LineString([(192000,283900),(192110,283900)])))
    with pytest.raises(ValueError,match="reviewed limit"):
        build_bundle(source,public)


def test_non_null_candidate_width_is_rejected():
    source,public=fixture_data()
    source["complexes"][0]["segments"]["features"][0]["properties"]["width_m"]=4
    with pytest.raises(ValueError,match="invent width"):
        build_bundle(source,public)


def test_dong_must_match_the_referenced_building():
    source,public=fixture_data()
    source["complexes"][0]["buildings"]["features"][0]["properties"]["dong"]="2동"
    with pytest.raises(ValueError,match="dong differs"):
        build_bundle(source,public)


def test_building_crossing_is_not_published_as_a_candidate():
    source,public=fixture_data()
    source["complexes"][0]["buildings"]["features"].append(feature(box(191995,284020,192005,284030),BUL_MAN_NO=9,dong="부속"))
    with pytest.raises(ValueError,match="building interior"):
        build_bundle(source,public)


def test_manual_pipeline_input_is_explicit_and_registered():
    from firelane import pipeline
    root=Path(__file__).resolve().parents[1]
    ledger_path=root/"sources.yaml"
    ledger=yaml.safe_load(ledger_path.read_text(encoding="utf-8"))
    paths={row["path"] for row in ledger["outputs"].values()}
    # The source ledger supplies publication metadata; it is not a field output.
    assert ledger_path in pipeline.EXTERNAL_INPUTS
    publish=next(step for step in pipeline.STEPS if step.name=="publish")
    assert ledger_path in publish.reads
    for path in pipeline.EXTERNAL_INPUTS:
        if path==pipeline.RAW:
            continue
        assert path.is_file()
        if path==ledger_path:
            continue
        assert path.relative_to(root).as_posix() in paths
        assert path.parent==pipeline.FIELD  # Never exempt an entire writable folder.


def test_real_publication_preserves_reviewed_dongs_and_unknowns():
    root=Path(__file__).resolve().parents[1]
    source=json.loads((root/"data/field/apartment_candidate_centerlines.json").read_text(encoding="utf-8"))
    public=json.loads((root/"web/data/segments.geojson").read_text(encoding="utf-8"))
    result=build_bundle(source,public)
    expected={(c["id"],f["properties"]["dong"]) for c in source["complexes"]
              for f in c["approaches"]["features"] if f["properties"].get("status")=="candidate"}
    assert {(f["properties"]["complex_id"],f["properties"]["dong"]) for f in result["places"]["features"]}==expected
    assert {"samsung-jisan","grandcentral"}=={c["id"] for c in source["complexes"]}
    assert all(f["properties"]["width_m"] is None and f["properties"]["vehicle_access"]=="unknown"
               for f in result["segments"]["features"])


def test_samsung_unverified_north_connection_stays_out_of_regenerated_routes():
    """2026-10-16 image review: no paving evidence across the 2-dong north gap."""
    root=Path(__file__).resolve().parents[1]
    source=json.loads((root/"data/field/apartment_candidate_centerlines.json").read_text(encoding="utf-8"))
    public=json.loads((root/"web/data/segments.geojson").read_text(encoding="utf-8"))
    result=build_bundle(source,public)
    features=[f for f in result["segments"]["features"] if f["properties"]["complex_id"]=="samsung-jisan"]
    lines=unary_union([transform(_TO_METRIC,shape(f["geometry"])) for f in features])
    # A reviewed absence of evidence must not become a routing edge on rebuild.
    gap=Point(194388.71871189063,283893.31886778784)
    assert lines.distance(gap)>2
    assert all(f["properties"]["source_id"]!="S-WEST-NORTH" for f in features)
    assert any(r["id"]=="S-WEST-NORTH" and r["status"]=="withheld" for r in result["review_history"])
    assert {f["properties"]["dong"] for f in result["places"]["features"]
            if f["properties"]["complex_id"]=="samsung-jisan"}=={f"{n}동" for n in range(1,6)}


def test_grandcentral_curve_uses_reviewed_117_junction_not_greenery_shortcut():
    """2026-10-16 user/image review; geometry regression, not ground accuracy."""
    root=Path(__file__).resolve().parents[1]
    source=json.loads((root/"data/field/apartment_candidate_centerlines.json").read_text(encoding="utf-8"))
    public=json.loads((root/"web/data/segments.geojson").read_text(encoding="utf-8"))
    result=build_bundle(source,public)
    features=[f for f in result["segments"]["features"] if f["properties"]["complex_id"]=="grandcentral"]
    retired={f"GC-CENTRAL-LINK-{n:03d}" for n in range(7)}
    assert not (retired & {f["properties"]["source_id"] for f in features})
    assert retired <= {r["id"] for r in result["review_history"] if r["status"]=="rejected"}
    central=unary_union([transform(_TO_METRIC,shape(f["geometry"])) for f in features
                        if f["properties"]["source_id"]=="GC-CENTRAL-CURVE-20261016"])
    for xy in [(192252,284465),(192274,284486),(192303,284486),(192348,284530)]:
        assert central.distance(Point(*xy))<.01
    assert central.distance(Point(192294,284465))>5
    junction=Point(192252,284465)
    edges=[transform(_TO_METRIC,shape(f["geometry"])) for f in features]
    assert sum(any(Point(p).distance(junction)<.01 for p in [g.coords[0],g.coords[-1]]) for g in edges)>=3


def test_grandcentral_114_115_arc_adds_two_junctions_without_replacing_existing_path():
    """2026-10-19 user/image addition; connectivity is not vehicle verification."""
    root=Path(__file__).resolve().parents[1]
    source=json.loads((root/"data/field/apartment_candidate_centerlines.json").read_text(encoding="utf-8"))
    public=json.loads((root/"web/data/segments.geojson").read_text(encoding="utf-8"))
    result=build_bundle(source,public)
    features=[f for f in result["segments"]["features"] if f["properties"]["complex_id"]=="grandcentral"]
    added=[f for f in features if f["properties"]["source_id"]=="GC-114-115-ARC-20261019"]
    assert added, "The reviewed curved passage must survive regeneration"
    curve=unary_union([transform(_TO_METRIC,shape(f["geometry"])) for f in added])
    for xy in [(192143,284553),(192153,284571),(192182,284575)]:
        assert curve.distance(Point(*xy))<.01
    edges=[transform(_TO_METRIC,shape(f["geometry"])) for f in features]
    for xy in [(192172,284533),(192194,284573)]:
        junction=Point(*xy)
        assert curve.boundary.distance(junction)<.01
        assert sum(any(Point(p).distance(junction)<.01 for p in [g.coords[0],g.coords[-1]]) for g in edges)==3

    # Preserve the existing diagonal route as well as the new curved alternative.
    existing_vertices=[(192198,284578),(192190,284568),(192182,284555),(192175,284542),(192172,284533)]
    for n,(a,b) in enumerate(zip(existing_vertices,existing_vertices[1:],strict=False),start=8):
        retained=unary_union([transform(_TO_METRIC,shape(f["geometry"])) for f in features
                              if f["properties"]["source_id"]==f"GC-WEST-ARC-{n:03d}"])
        expected=LineString([a,b])
        assert not retained.is_empty
        assert retained.hausdorff_distance(expected)<.01
        assert retained.length==pytest.approx(expected.length,abs=.01)
    for f in added:
        p=f["properties"]
        assert p["width_m"] is None and p["vehicle_access"]=="unknown"
        assert p["status"]=="candidate" and p["verdict"]=="unknown" and p["routing_eligible"]
        assert p["route_cost"]==pytest.approx(p["length_m"]*STATUS_WEIGHT["gray"])

    published=json.loads((root/"web/data/apartment_candidates.json").read_text(encoding="utf-8"))
    assert_published_segments_match(published["segments"], result["segments"])


def test_publication_comparison_accepts_observed_platform_roundoff_without_mutation():
    source, public = fixture_data()
    regenerated = build_bundle(source, public)["segments"]
    published = json.loads(json.dumps(regenerated))
    saved = published["features"][0]
    saved["geometry"]["coordinates"][0][1] += 7.2e-15
    saved["properties"]["length_m"] += 6.2e-10
    saved["properties"]["route_cost"] += 3.1e-9
    before = copy.deepcopy((published, regenerated))
    assert_published_segments_match(published, regenerated)
    assert (published, regenerated) == before


@pytest.mark.parametrize("change", [
    "missing_segment", "segment_order", "vertex_count", "vertex_order", "coordinate",
    "seg_uid", "source_id", "status", "width_m", "vehicle_access", "routing_eligible",
    "length_m", "route_cost",
])
def test_publication_comparison_rejects_stale_geometry_and_properties(change):
    source, public = fixture_data()
    regenerated = build_bundle(source, public)["segments"]
    published = json.loads(json.dumps(regenerated))
    saved = published["features"][0]
    if change == "missing_segment":
        published["features"].pop()
    elif change == "segment_order":
        published["features"].reverse()
    elif change == "vertex_count":
        saved["geometry"]["coordinates"].append(saved["geometry"]["coordinates"][-1])
    elif change == "vertex_order":
        saved["geometry"]["coordinates"].reverse()
    elif change == "coordinate":
        saved["geometry"]["coordinates"][0][1] += 1e-6
    elif change in ("length_m", "route_cost"):
        saved["properties"][change] += .01
    else:
        saved["properties"][change] = {
            "seg_uid": "stale-id", "source_id": "stale-source", "status": "verified",
            "width_m": 4, "vehicle_access": "allowed", "routing_eligible": 1,
        }[change]
    with pytest.raises(AssertionError):
        assert_published_segments_match(published, regenerated)


@pytest.fixture
def imagery_publication(tmp_path, monkeypatch):
    """Two synthetic TIFFs exercise publication failures, not aerial accuracy."""
    import numpy as np
    import rasterio
    from rasterio.transform import from_origin

    from firelane import apartments, lineage, paths, pipeline, publish_web, webmanifest

    source, public = fixture_data()
    source["complexes"].append(copy.deepcopy(source["complexes"][0]))
    source["complexes"][1]["id"] = "second"
    raw, web, processed = tmp_path / "raw", tmp_path / "web/data", tmp_path / "processed"
    for folder in (raw, web, processed, tmp_path / "data/field"):
        folder.mkdir(parents=True)
    for index, item in enumerate(source["complexes"]):
        image_path = raw / f"{item['id']}.tif"
        pixels = np.arange(3 * 8 * 8, dtype=np.uint8).reshape(3, 8, 8) + index
        with rasterio.open(image_path, "w", driver="GTiff", width=8, height=8, count=3,
                           dtype="uint8", crs="EPSG:5186", transform=from_origin(192000, 284000, .25, .25)) as dataset:
            dataset.write(pixels)
        item["imagery"] = {"raw_relative": image_path.name,
                           "sha256": hashlib.sha256(image_path.read_bytes()).hexdigest(),
                           "sheet": "037", "pixel_window": [0, 0, 4, 4]}
    source_path = tmp_path / apartments.SOURCE_REL
    source_path.write_text(json.dumps(source), encoding="utf-8")
    for name, data in (("segments.geojson", public), ("mask.geojson", collection()),
                       ("mask_soft.geojson", collection()), ("cctv.geojson", collection()),
                       ("view.json", {"build": "before"})):
        (web / name).write_text(json.dumps(data), encoding="utf-8")
    monkeypatch.setattr(paths, "RAW", raw)
    monkeypatch.setattr(publish_web, "ROOT", tmp_path)
    monkeypatch.setattr(publish_web, "W", web)
    monkeypatch.setattr(publish_web, "P", processed)
    monkeypatch.setattr(webmanifest, "PROCESSED", processed)
    monkeypatch.setattr(webmanifest, "WEB", web)
    monkeypatch.setattr(webmanifest, "MANIFEST", web / "_manifest.json")
    # No upstream synthetic pipeline producers; exercise the real partial publisher.
    monkeypatch.setattr(pipeline, "STEPS", [])
    (processed / lineage.LINEAGE).write_text("{}", encoding="utf-8")
    apartments.publish(tmp_path)
    publish_web.refresh_web_build()
    webmanifest.write()
    return source_path, source, raw, web, processed


def publication_bytes(web, processed):
    return {path: path.read_bytes() for path in [*web.rglob("*"), *processed.rglob("*")]
            if path.is_file()}


@pytest.mark.parametrize("failure", ["missing", "hash"])
def test_later_imagery_failure_preserves_snapshot_and_can_retry(imagery_publication, failure):
    from firelane import publish_web, webmanifest

    source_path, source, raw, web, processed = imagery_publication
    before = publication_bytes(web, processed)
    source["complexes"][0]["imagery"]["pixel_window"] = [1, 1, 2, 3]
    second = raw / source["complexes"][1]["imagery"]["raw_relative"]
    original = second.read_bytes()
    if failure == "missing":
        second.unlink()
    else:
        second.write_bytes(original + b"changed")
    source_path.write_text(json.dumps(source), encoding="utf-8")
    with pytest.raises(ValueError, match=r"Missing registered|source changed"):
        publish_web.publish_apartments_only()
    assert publication_bytes(web, processed) == before
    assert webmanifest.check() == 0
    second.write_bytes(original)
    publish_web.publish_apartments_only()
    assert webmanifest.check() == 0
    assert (web / "apartment_ortho/test.jpg").read_bytes() != before[web / "apartment_ortho/test.jpg"]
    result = json.loads((web / "apartment_candidates.json").read_text(encoding="utf-8"))
    for image in result["imagery"]:
        assert image["image_sha256"] == hashlib.sha256(
            (web / "apartment_ortho" / f"{image['id']}.jpg").read_bytes()).hexdigest()


def test_later_image_render_failure_preserves_published_files(imagery_publication, monkeypatch):
    from PIL import Image

    from firelane import publish_web, webmanifest

    source_path, source, _, web, processed = imagery_publication
    before = publication_bytes(web, processed)
    source["complexes"][0]["imagery"]["pixel_window"] = [1, 1, 2, 3]
    source_path.write_text(json.dumps(source), encoding="utf-8")
    original_save = Image.Image.save

    def fail_second(image, destination, *args, **kwargs):
        if Path(destination).name == "second.jpg":
            raise OSError("synthetic second render failure")
        return original_save(image, destination, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(Image.Image, "save", fail_second)
        with pytest.raises(OSError, match="second render"):
            publish_web.publish_apartments_only()
    assert publication_bytes(web, processed) == before
    assert webmanifest.check() == 0
    publish_web.publish_apartments_only()
    assert webmanifest.check() == 0


@pytest.mark.parametrize("failure", ["image_replace", "json_replace", "manifest", "lineage"])
def test_partial_publish_rolls_back_final_write_failures_and_retries(imagery_publication, monkeypatch, failure):
    from firelane import lineage, publish_web, webmanifest

    source_path, source, _, web, processed = imagery_publication
    before = publication_bytes(web, processed)
    source["complexes"][0]["imagery"]["pixel_window"] = [1, 1, 2, 3]
    source["complexes"][1]["imagery"]["pixel_window"] = [1, 1, 2, 3]
    source_path.write_text(json.dumps(source), encoding="utf-8")
    original_replace, original_manifest, original_record = Path.replace, webmanifest.write, lineage.record

    def fail_replace(prepared, target):
        name = "test.jpg" if failure == "image_replace" else "apartment_candidates.json"
        if Path(target).name == name:
            raise OSError("synthetic final replacement failure")
        return original_replace(prepared, target)

    def fail_manifest():
        original_manifest()
        raise OSError("synthetic manifest failure")

    def fail_record(*args, **kwargs):
        original_record(*args, **kwargs)
        raise OSError("synthetic lineage failure")

    with monkeypatch.context() as patch:
        if failure.endswith("replace"):
            patch.setattr(Path, "replace", fail_replace)
        elif failure == "manifest":
            patch.setattr(webmanifest, "write", fail_manifest)
        else:
            patch.setattr(lineage, "record", fail_record)
        with pytest.raises(OSError, match="synthetic"):
            publish_web.publish_apartments_only()
    assert publication_bytes(web, processed) == before
    assert webmanifest.check() == 0
    assert not list(web.parent.parent.glob(".apartment-publish-*"))
    publish_web.publish_apartments_only()
    assert webmanifest.check() == 0
    assert (web / "apartment_ortho/test.jpg").read_bytes() != before[web / "apartment_ortho/test.jpg"]


def test_restore_failure_keeps_original_backups(imagery_publication, monkeypatch):
    from firelane import publish_web, webmanifest

    source_path, source, _, web, processed = imagery_publication
    before = publication_bytes(web, processed)
    source["complexes"][0]["imagery"]["pixel_window"] = [1, 1, 2, 3]
    source_path.write_text(json.dumps(source), encoding="utf-8")
    original_write = Path.write_bytes

    def fail_restore(target, content):
        if target == web / "apartment_ortho/test.jpg":
            raise PermissionError("synthetic restore failure")
        return original_write(target, content)

    def fail_manifest():
        raise OSError("synthetic manifest failure")

    with monkeypatch.context() as patch:
        patch.setattr(Path, "write_bytes", fail_restore)
        patch.setattr(webmanifest, "write", fail_manifest)
        with pytest.raises(RuntimeError, match="original backups retained at"):
            publish_web.publish_apartments_only()
    [staging] = list(web.parent.parent.glob(".apartment-publish-*"))
    assert not staging.is_relative_to(web.parent)
    assert not list(web.parent.rglob(".apartment-publish-*"))
    backup = staging / "previous"
    entries = json.loads((backup / "paths.json").read_text(encoding="utf-8"))
    for entry in entries:
        if entry["backup"] is not None:
            assert (backup / entry["backup"]).read_bytes() == before[Path(entry["path"])]

