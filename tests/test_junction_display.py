"""Display-only junction geometry: synthetic regression and committed-data checks."""
import json
from copy import deepcopy

import build_junction_display as display
import geopandas as gpd
import pytest
from shapely.geometry import LineString, box, shape


def fixtures():
    roads = gpd.GeoDataFrame([
        {"seg_uid": "gap", "width_min_m": None, "unknown_reason": "width",
         "verdict": "unknown", "geometry": LineString([(0, 0), (10, 0)])},
        {"seg_uid": "west", "width_min_m": 8., "geometry": LineString([(-20, 0), (0, 0)])},
        {"seg_uid": "east", "width_min_m": 6., "geometry": LineString([(10, 0), (30, 0)])},
    ], crs=5186)
    return roads.iloc[0], [roads.iloc[1], roads.iloc[2]]


def test_patch_connects_existing_faces_without_mutating_widths():
    target, neighbors = fixtures()
    original = target.copy(deep=True)
    # Source road narrows on one side; the display must remain within that source.
    source = box(-20, -3, 30, 4)
    surface = display.make_patch(target, neighbors, source, box(1, -4, 9, 4), box(100, 100, 101, 101))
    assert surface.is_valid and surface.covers(target.geometry)
    assert surface.difference(source).area == 0
    assert surface.intersection(LineString([(0, -4), (0, 4)])).length > 0
    assert surface.intersection(LineString([(10, -3), (10, 3)])).length > 0
    assert target.equals(original)
    assert target.verdict == "unknown" and target.unknown_reason == "width"


def test_patch_preserves_building_holes():
    target, neighbors = fixtures()
    building = box(4, 1, 6, 2)
    surface = display.make_patch(target, neighbors, box(-30, -10, 30, 10),
                                 box(1, -4, 9, 4), building)
    assert surface.intersection(building).area == 0
    assert len(surface.interiors) == 1


def test_junction_can_intersect_end_face_hull_without_crossing_centerline():
    target, neighbors = fixtures()
    junction = box(2, 1, 8, 2)
    assert not target.geometry.intersects(junction)
    surface = display.make_patch(target, neighbors, box(-30, -10, 30, 10),
                                 junction, box(100, 100, 101, 101))
    assert surface.covers(target.geometry)


def test_numeric_face_contact_tolerance_does_not_expand_output():
    target, neighbors = fixtures()
    source = box(1e-8, -3, 10 - 1e-8, 3)
    surface = display.make_patch(target, neighbors, source, box(1, -4, 9, 4),
                                 box(100, 100, 101, 101))
    assert surface.equals(source)
    assert surface.bounds[0] == 1e-8


@pytest.mark.parametrize("kind", ["resolved", "blocked", "disconnected", "ambiguous", "no-junction", "split"])
def test_unsafe_or_stale_display_inputs_are_rejected(kind):
    target, neighbors = fixtures()
    junction = box(1, -4, 9, 4)
    building = box(100, 100, 101, 101)
    if kind == "resolved": target["width_min_m"] = 7
    if kind == "blocked": target["verdict"] = "blocked"
    if kind == "disconnected": neighbors[1]["geometry"] = LineString([(11, 0), (30, 0)])
    if kind == "ambiguous": neighbors.append(neighbors[0].copy())
    if kind == "no-junction": junction = box(100, 100, 110, 110)
    if kind == "split": building = box(4, -10, 6, 10)
    with pytest.raises(ValueError):
        display.make_patch(target, neighbors, box(-30, -10, 30, 10), junction, building)


def generated_payload():
    texts = [path.read_text(encoding="utf-8") for path in display.OUTPUTS]
    assert texts[0] == texts[1], "GIS and 3D must consume the same generated surfaces"
    return json.loads(texts[0].split("export const JUNCTION_DISPLAY = ", 1)[1].removesuffix(";\n"))


def test_committed_patches_match_current_web_roads_and_keep_unknown():
    payload = generated_payload()
    published = json.loads(display.PUBLISHED_SEGMENTS.read_text(encoding="utf-8"))
    original = deepcopy(published)
    by_uid = {f["properties"]["seg_uid"]: f for f in published["features"]}
    assert {p["seg_uid"] for p in payload["patches"]} == {r[2] for r in display.REVIEWED_JUNCTIONS}
    assert len(payload["patches"]) == 16
    for patch in payload["patches"]:
        road = by_uid[patch["seg_uid"]]
        assert road["properties"]["width_min_m"] is None
        assert road["properties"]["verdict"] == "unknown"
        assert road["properties"]["unknown_reason"] == "width"
        assert patch["expected_centerline_wgs84"] == road["geometry"]["coordinates"]
        surface = shape(patch["metric_geometry"])
        assert surface.is_valid and surface.area > 0
        assert LineString(patch["expected_centerline_5186"]).difference(surface).length < 1e-7
        assert patch["display_only"] is True and patch["field_verified"] is False
        assert patch["surface_source"] in {"road_surface", "road_rw"}
        assert not {"width_m", "width_min_m", "verdict", "passable", "cost"}.intersection(patch)
    assert published == original


def test_generated_chain_has_shared_boundary_without_duplicate_fill():
    by_uid = {p["seg_uid"]: shape(p["metric_geometry"]) for p in generated_payload()["patches"]}
    first, second = (by_uid[uid] for uid in display.CHAIN_UIDS)
    assert first.intersection(second).area < 1e-7
    assert first.boundary.intersection(second.boundary).length > 1


def test_generated_fields_and_provenance_follow_contract():
    schema = json.loads((display.ROOT / "src/contracts/junction_display.schema.json").read_text(encoding="utf-8"))
    payload = generated_payload()
    assert set(schema["required"]) <= payload.keys() <= schema["properties"].keys()
    patch_schema = schema["properties"]["patches"]["items"]
    for patch in payload["patches"]:
        assert set(patch_schema["required"]) <= patch.keys() <= patch_schema["properties"].keys()
        for key in ("basis", "surface_source"):
            assert patch[key] in patch_schema["properties"][key]["enum"]
        if patch["seg_uid"] in display.TERMINALS:
            source_id, bounds = display.TERMINALS[patch["seg_uid"]]
            assert patch["source_road_rw_sn"] == source_id
            assert patch["review_window_5186"] == list(bounds)
    assert sum(p["surface_source"] == "road_rw" for p in payload["patches"]) == 4
