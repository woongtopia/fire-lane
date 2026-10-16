"""Synthetic geometry checks for candidate routing; not field validation."""
import copy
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
    ledger=yaml.safe_load((root/"sources.yaml").read_text(encoding="utf-8"))
    paths={row["path"] for row in ledger["outputs"].values()}
    for path in pipeline.EXTERNAL_INPUTS:
        if path==pipeline.RAW:
            continue
        assert path.is_file()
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

