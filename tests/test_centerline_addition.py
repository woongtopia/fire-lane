"""승인한 누락 연결길만 추가하고 실제 그래프 양방향 접속을 검증한다."""
import json
from dataclasses import asdict, replace
from pathlib import Path

import geopandas as gpd
import networkx as nx
import pandas as pd
import pytest
from shapely.geometry import LineString, Point, box
from shapely.ops import unary_union

from firelane.seg.centerline_addition import (
    APPROVED_ADDITIONS,
    DONGGYE_TRAFFIC_ISLAND,
    DONGMYEONG_PARK,
    DONGMYEONG_TRAFFIC_ISLAND,
    PILMUN_205_BAMSIL_43,
    AdditionSpec,
    ConnectionRoad,
    apply_approved_centerline_additions,
    apply_centerline_addition,
)
from firelane.seg.centerline_correction import (
    RoadKey,
    apply_approved_centerline_corrections,
    centerline_fingerprint,
    centerline_id,
    geometry_sha256,
)
from firelane.seg.graph import build_graph
from firelane.seg.roadname import RoadNameIndex
from firelane.segkey import make_seg_uid
from firelane.segments import endpoint_snap


def test_addition_failure_is_audited_without_hiding_original_error(monkeypatch, capsys):
    from firelane.seg import centerline_addition as module

    road, centers, buildings, spec = _inputs()
    monkeypatch.setattr(module, "APPROVED_ADDITIONS", (spec,))
    with pytest.raises(ValueError, match="승인한 NGII"):
        module.apply_approved_centerline_additions(road, centers.iloc[:1], buildings)
    assert "event=centerline_addition status=failed" in capsys.readouterr().out

    def broken_output(*args, **kwargs):
        raise UnicodeError("test console failure")

    monkeypatch.setattr(module, "print", broken_output, raising=False)
    with pytest.raises(ValueError, match="승인한 NGII"):
        module.apply_approved_centerline_additions(road, centers.iloc[:1], buildings)
    augmented, _ = module.apply_approved_centerline_additions(road, centers, buildings)
    assert len(augmented) == len(road) + 1


def _inputs():
    road = gpd.GeoDataFrame(
        [
            ("1", 10, "S", "남쪽길", 7.0, "0", LineString([(-10, 0), (10, 0)])),
            ("1", 20, "N", "북쪽길", 7.0, "0", LineString([(-10, 10), (10, 10)])),
            ("1", 30, "E", "우회길", 7.0, "0", LineString([(10, 0), (10, 10)])),
            ("1", 40, "W", "교차길", 3.0, "0", LineString([(-5, 4), (1, 4)])),
        ],
        columns=["SIG_CD", "RDS_MAN_NO", "RN_CD", "RN", "ROAD_BT", "RDS_DPN_SE", "geometry"],
        crs=5186,
    )
    centers = gpd.GeoDataFrame(
        [("", 7.5, 1.0, "아스팔트", "양방통행", False, geometry) for geometry in (
            LineString([(0, 0.2), (0, 5)]), LineString([(0, 5), (0, 9.8)]),
        )],
        columns=["도로명", "도로폭", "차로수", "포장재질", "일방통행", "non_vehicular", "geometry"],
        crs=5186,
    )
    buildings = gpd.GeoDataFrame(geometry=[box(30, 30, 31, 31)], crs=5186)

    def connection(index):
        row = road.iloc[index]
        return ConnectionRoad(
            RoadKey(row.SIG_CD, int(row.RDS_MAN_NO), row.RN_CD, row.RN),
            geometry_sha256(row.geometry),
        )

    spec = AdditionSpec(
        correction_id="synthetic-test-only",
        centerline_ids=tuple(centerline_id(row) for _, row in centers.iterrows()),
        centerline_fingerprints=tuple(centerline_fingerprint(row) for _, row in centers.iterrows()),
        anchors=(connection(0), connection(1)),
        approved_intersections=(connection(3),),
        expected_length_m=9.6,
    )
    return road, centers, buildings, spec


def test_addition_preserves_input_and_official_unknowns_and_records_provenance():
    road, centers, buildings, spec = _inputs()
    before = road.copy(deep=True)
    augmented, report = apply_centerline_addition(road, centers, buildings, spec)
    pd.testing.assert_frame_equal(road, before)
    pd.testing.assert_frame_equal(augmented.iloc[:-1], before, check_dtype=False)
    assert len(augmented) == len(road) + 1
    assert augmented.iloc[-1].geometry.equals(LineString([(0, 0), (0, 5), (0, 10)]))
    for column in ("RN", "RN_CD", "RDS_MAN_NO", "ROAD_BT", "RDS_DPN_SE"):
        assert pd.isna(augmented.iloc[-1][column])
    assert RoadNameIndex.from_gdf(augmented).match(augmented.iloc[-1].geometry) == (None, None, None)
    assert report.endpoint_shifts_m == pytest.approx((0.2, 0.2))
    assert report.original_length_m == pytest.approx(9.6)
    assert report.connected_length_m == pytest.approx(10.0)
    assert report.centerline_fingerprints == spec.centerline_fingerprints
    serialized = json.loads(json.dumps(asdict(report)))
    assert serialized["addition_id"] == spec.correction_id
    assert serialized["anchors"][0]["road"]["rds_man_no"] == 10


def test_addition_connects_both_directions_and_keeps_detour_geometry():
    road, centers, buildings, spec = _inputs()
    augmented, _ = apply_centerline_addition(road, centers, buildings, spec)
    scope = box(-20, -20, 20, 20)
    old, _ = build_graph(road, scope, endpoint_snap)
    new, _ = build_graph(augmented, scope, endpoint_snap)
    start, end = (-10.0, 0.0), (-10.0, 10.0)
    assert nx.shortest_path_length(old, start, end, weight="length") == pytest.approx(50)
    for source, target in ((start, end), (end, start)):
        assert nx.shortest_path_length(new, source, target, weight="length") == pytest.approx(30)
    assert new.degree[(0.0, 0.0)] == 3
    assert new.degree[(0.0, 10.0)] == 3
    assert new.degree[(0.0, 4.0)] == 4
    assert new.edges[(10.0, 0.0), (10.0, 10.0)]["geom"].equals(
        old.edges[(10.0, 0.0), (10.0, 10.0)]["geom"]
    )


@pytest.mark.parametrize("field,value", [("non_vehicular", True), ("non_vehicular", None)])
def test_non_vehicle_or_unknown_source_fails(field, value):
    road, centers, buildings, spec = _inputs()
    centers[field] = centers[field].astype(object)
    centers.at[0, field] = value
    with pytest.raises(ValueError, match="비차량"):
        apply_centerline_addition(road, centers, buildings, spec)


def _review_centers(centers, spec):
    return replace(
        spec,
        centerline_ids=tuple(centerline_id(row) for _, row in centers.iterrows()),
        centerline_fingerprints=tuple(centerline_fingerprint(row) for _, row in centers.iterrows()),
        expected_length_m=sum(centers.length),
    )


@pytest.mark.parametrize("traffic", [None, "", "일방통행", "미상"])
def test_unreviewed_direction_cannot_be_added_to_bidirectional_graph(traffic):
    road, centers, buildings, spec = _inputs()
    centers.at[0, "일방통행"] = traffic
    # 지문 변경 거절이 아니라 방향 속성 자체의 거절을 검증한다.
    spec = _review_centers(centers, spec)
    with pytest.raises(ValueError, match="양방통행 근거"):
        apply_centerline_addition(road, centers, buildings, spec)


def _trim_inputs():
    road, centers, buildings, spec = _inputs()
    centers.at[0, "geometry"] = LineString([(0, -2), (0, 5)])
    centers.at[1, "geometry"] = LineString([(0, 5), (0, 13)])
    spec = replace(_review_centers(centers, spec), anchor_trim_m=(2.0, 3.0))
    return road, centers, buildings, spec


def test_anchor_trim_uses_actual_source_crossings_without_extending_the_road():
    road, centers, buildings, spec = _trim_inputs()
    original_centers = centers.copy(deep=True)
    augmented, report = apply_centerline_addition(road, centers, buildings, spec)
    pd.testing.assert_frame_equal(centers, original_centers)
    pd.testing.assert_frame_equal(augmented.iloc[:-1], road, check_dtype=False)
    assert augmented.iloc[-1].geometry.equals(LineString([(0, 0), (0, 5), (0, 10)]))
    assert report.original_length_m == pytest.approx(15)
    assert report.connected_length_m == pytest.approx(10)
    assert report.endpoint_trim_m == pytest.approx((2, 3))
    assert report.endpoint_shifts_m == pytest.approx((0, 0))
    assert report.source_traffic == "양방통행"
    assert report.connected_geometry_sha256 == geometry_sha256(augmented.iloc[-1].geometry)
    # 같은 긴 원천선을 절단 승인 없이 장거리 끝점 투영으로 넣을 수는 없다.
    with pytest.raises(ValueError, match="접속 범위"):
        apply_centerline_addition(road, centers, buildings, replace(spec, anchor_trim_m=None))


@pytest.mark.parametrize("anchor", [
    LineString([(-10, -3), (10, -3)]),                       # 실제 교점 없음
    LineString([(-10, 0), (10, 0), (10, 2), (-10, 2)]),     # 두 실제 교점
    LineString([(-10, 0), (0, 0), (0, 2), (10, 2)]),        # 점이 아닌 중복 선분
])
def test_anchor_trim_rejects_missing_multiple_or_overlapping_intersections(anchor):
    road, centers, buildings, spec = _trim_inputs()
    road.at[0, "geometry"] = anchor
    south = replace(spec.anchors[0], source_geometry_sha256=geometry_sha256(anchor))
    spec = replace(spec, anchors=(south, spec.anchors[1]))
    with pytest.raises(ValueError, match="실제 단일 교점"):
        apply_centerline_addition(road, centers, buildings, spec)


@pytest.mark.parametrize("approved_trims", [(2.01, 3), (2, 3.01)])
def test_anchor_trim_rejects_changed_approved_cut_lengths(approved_trims):
    road, centers, buildings, spec = _trim_inputs()
    with pytest.raises(ValueError, match="절단 길이"):
        apply_centerline_addition(
            road, centers, buildings, replace(spec, anchor_trim_m=approved_trims),
        )


def _junction_inputs(geometry):
    road, centers, buildings, spec = _trim_inputs()
    road.loc[4] = ("1", 50, "J", "기존분기", 7.0, "0", geometry)
    road = road.set_crs(5186)
    neighbor = ConnectionRoad(RoadKey("1", 50, "J", "기존분기"), geometry_sha256(geometry))
    return road, centers, buildings, replace(spec, approved_junction_neighbors=(neighbor,))


@pytest.mark.parametrize("gap", [0.0, 4e-9])
def test_approved_neighbor_is_an_existing_anchor_junction_not_a_new_connector(gap):
    road, centers, buildings, spec = _junction_inputs(LineString([(.3, -5), (.3, -gap)]))
    augmented, report = apply_centerline_addition(road, centers, buildings, spec)
    assert augmented.iloc[-1].geometry.equals(LineString([(0, 0), (0, 5), (0, 10)]))
    assert report.approved_junction_neighbors == spec.approved_junction_neighbors
    pd.testing.assert_frame_equal(augmented.iloc[:-1], road, check_dtype=False)


@pytest.mark.parametrize("geometry", [
    LineString([(.3, -5), (.3, -.01)]),        # 1cm 틈은 수치오차가 아니다
    LineString([(.3, .1), (.3, 3)]),           # 추가선 옆 근접 평행선
    LineString([(.3, -1), (.3, -4e-9), (.3, -2)]),  # 끝점 아닌 중간점만 근접
    LineString([(.3, -5), (.3, 0), (-1, 1)]),  # 기존 교점이 있어도 새 선을 직접 교차
])
def test_nearby_neighbor_does_not_authorize_missing_or_unreviewed_connections(geometry):
    road, centers, buildings, spec = _junction_inputs(geometry)
    with pytest.raises(ValueError, match="기존 본선 교차로"):
        apply_centerline_addition(road, centers, buildings, spec)


def test_changed_full_fingerprint_fails_even_if_short_id_matches():
    road, centers, buildings, spec = _inputs()
    full = spec.centerline_fingerprints[0]
    changed = full[:12] + "0" * 52
    spec = replace(spec, centerline_fingerprints=(changed, *spec.centerline_fingerprints[1:]))
    with pytest.raises(ValueError, match="전체 지문"):
        apply_centerline_addition(road, centers, buildings, spec)


def test_missing_approved_piece_fails():
    road, centers, buildings, spec = _inputs()
    with pytest.raises(ValueError, match="승인한 NGII"):
        apply_centerline_addition(road, centers.iloc[:1], buildings, spec)


def test_changed_anchor_geometry_fails():
    road, centers, buildings, spec = _inputs()
    road.at[0, "geometry"] = LineString([(-11, 0), (10, 0)])
    with pytest.raises(ValueError, match="원본 geometry"):
        apply_centerline_addition(road, centers, buildings, spec)


def test_distant_anchor_cannot_create_a_long_connector():
    road, centers, buildings, spec = _inputs()
    road.at[0, "geometry"] = LineString([(-10, -2), (10, -2)])
    south = replace(spec.anchors[0], source_geometry_sha256=geometry_sha256(road.at[0, "geometry"]))
    spec = replace(spec, anchors=(south, spec.anchors[1]))
    with pytest.raises(ValueError, match="접속 범위"):
        apply_centerline_addition(road, centers, buildings, spec)


def test_building_or_walkway_crossing_fails():
    road, centers, buildings, spec = _inputs()
    obstacle = gpd.GeoDataFrame(geometry=[box(-1, 6, 1, 7)], crs=5186)
    with pytest.raises(ValueError, match="건물"):
        apply_centerline_addition(road, centers, obstacle, spec)
    with pytest.raises(ValueError, match="비차량 면"):
        apply_centerline_addition(road, centers, buildings, spec, non_vehicle=obstacle)


def test_unapproved_intersection_and_duplicate_addition_fail():
    road, centers, buildings, spec = _inputs()
    augmented, _ = apply_centerline_addition(road, centers, buildings, spec)
    with pytest.raises(ValueError, match="중복"):
        apply_centerline_addition(augmented, centers, buildings, spec)
    road.loc[4] = ("1", 50, "X", "미승인길", 7.0, "0", LineString([(-5, 8), (5, 8)]))
    road = road.set_crs(5186)
    with pytest.raises(ValueError, match="승인 목록"):
        apply_centerline_addition(road, centers, buildings, spec)


def test_disconnected_centerline_chain_fails():
    road, centers, buildings, spec = _inputs()
    centers.at[1, "geometry"] = LineString([(0, 5.1), (0, 9.8)])
    spec = replace(
        spec,
        centerline_ids=tuple(centerline_id(row) for _, row in centers.iterrows()),
        centerline_fingerprints=tuple(centerline_fingerprint(row) for _, row in centers.iterrows()),
        expected_length_m=sum(centers.length),
    )
    with pytest.raises(ValueError, match="단순 연결선"):
        apply_centerline_addition(road, centers, buildings, spec)


def _nearest_node(graph, point):
    return min(graph, key=lambda node: Point(node).distance(point))


def test_dongmyeong_real_data_adds_connected_route_and_preserves_unaffected_keys():
    """실제 GIS가 없는 CI는 명시적으로 건너뛴다. 합성 입력으로 대체하지 않는다."""
    processed = Path(__file__).resolve().parents[1] / "data" / "processed"
    names = ("road_link", "ngii1k_center", "building", "boundary_emd", "ngii1k_walk")
    paths = {name: processed / f"{name}_5186.gpkg" for name in names}
    if not all(path.exists() for path in paths.values()):
        pytest.skip("실제 processed GIS 입력이 없는 환경")
    frames = {name: gpd.read_file(path).to_crs(5186) for name, path in paths.items()}
    road, _ = apply_approved_centerline_corrections(frames["road_link"], frames["ngii1k_center"])
    augmented, report = apply_centerline_addition(
        road, frames["ngii1k_center"], frames["building"], DONGMYEONG_PARK,
        non_vehicle=frames["ngii1k_walk"],
    )
    pd.testing.assert_frame_equal(augmented.iloc[:-1], road, check_dtype=False)
    assert len(augmented) == len(road) + 1
    assert report.original_length_m == pytest.approx(48.377970398387255)
    assert report.connected_length_m == pytest.approx(49.01892170101082)
    assert report.endpoint_shifts_m == pytest.approx((0.4713330849503184, 0.41611298891986404))
    assert report.centerline_ids == DONGMYEONG_PARK.centerline_ids
    added = augmented.iloc[-1].geometry
    assert RoadNameIndex.from_gdf(augmented).match(added) == (None, None, None)

    boundary = frames["boundary_emd"]
    poly = boundary.loc[boundary.EMD_CD == "12210108", "geometry"].iloc[0]
    old, _ = build_graph(road, poly, endpoint_snap)
    new, _ = build_graph(augmented, poly, endpoint_snap)
    start, end = (Point(coordinates) for coordinates in (added.coords[0], added.coords[-1]))
    source, target = _nearest_node(new, start), _nearest_node(new, end)
    assert Point(source).distance(start) < 0.001
    assert Point(target).distance(end) < 0.001
    assert new.degree[source] == 3
    assert new.degree[target] >= 3
    assert nx.has_path(new, source, target)
    for a, b in ((source, target), (target, source)):
        assert nx.shortest_path_length(new, a, b, weight="length") == pytest.approx(
            added.length, abs=0.001,
        )
    # 같은 기존 노드 쌍으로 비교해 최근접 스냅 변화와 실제 단축을 구별한다.
    south, north = _nearest_node(old, start), _nearest_node(old, end)
    assert south in new and north in new
    assert nx.shortest_path_length(new, south, north, weight="length") < nx.shortest_path_length(
        old, south, north, weight="length"
    )
    old_names, new_names = RoadNameIndex.from_gdf(road), RoadNameIndex.from_gdf(augmented)
    unchanged = 0
    for a, b, data in old.edges(data=True):
        # 새 접속이 분할하는 세 도로의 근방만 제외한다.
        if data["geom"].distance(added) <= 0.5:
            continue
        assert new.has_edge(a, b)
        new_geom = new.edges[a, b]["geom"]
        assert new_geom.equals(data["geom"])
        assert make_seg_uid(new_geom, new_names.match(new_geom)[0]) == make_seg_uid(
            data["geom"], old_names.match(data["geom"])[0]
        )
        unchanged += 1
    assert unchanged > 3000


@pytest.fixture(scope="module")
def real_addition_inputs():
    processed = Path(__file__).resolve().parents[1] / "data" / "processed"
    names = ("road_link", "ngii1k_center", "building", "boundary_emd", "ngii1k_walk")
    paths = {name: processed / f"{name}_5186.gpkg" for name in names}
    if not all(path.exists() for path in paths.values()):
        pytest.skip("실제 processed GIS 입력이 없는 환경")
    frames = {name: gpd.read_file(path).to_crs(5186) for name, path in paths.items()}
    road, _ = apply_approved_centerline_corrections(frames["road_link"], frames["ngii1k_center"])
    return road, frames


@pytest.mark.parametrize("spec,expected_length,expected_sha", [
    (PILMUN_205_BAMSIL_43, 34.488037098844615,
     "7963140EE962D44443DBE335B45D8A9FFD8791F664463BC981134E1E70BED926"),
    (DONGGYE_TRAFFIC_ISLAND, 38.115900992335426, None),
    (DONGMYEONG_TRAFFIC_ISLAND, 31.188063136063423, None),
], ids=["pilmun205-bamsil43", "donggye-island", "dongmyeong-island"])
def test_real_reviewed_additional_roads_keep_source_boundaries_and_unknown_attributes(
    real_addition_inputs, spec, expected_length, expected_sha,
):
    road, frames = real_addition_inputs
    augmented, report = apply_centerline_addition(
        road, frames["ngii1k_center"], frames["building"], spec,
        non_vehicle=frames["ngii1k_walk"],
    )
    pd.testing.assert_frame_equal(augmented.iloc[:-1], road, check_dtype=False)
    assert len(augmented) == len(road) + 1
    added = augmented.iloc[-1]
    assert added.geometry.length == pytest.approx(expected_length, abs=1e-6)
    assert report.endpoint_trim_m == pytest.approx(spec.anchor_trim_m, abs=1e-6)
    assert max(report.endpoint_shifts_m) < 1e-7
    assert report.source_traffic == "양방통행"
    assert report.approved_junction_neighbors == spec.approved_junction_neighbors
    if expected_sha is not None:
        assert report.connected_geometry_sha256 == expected_sha
    for column in ("RN", "RN_CD", "RDS_MAN_NO", "ROAD_BT", "RDS_DPN_SE"):
        assert pd.isna(added[column])


def test_real_four_additions_preserve_existing_network_and_every_reviewed_line(real_addition_inputs):
    road, frames = real_addition_inputs
    augmented, reports = apply_approved_centerline_additions(
        road, frames["ngii1k_center"], frames["building"], non_vehicle=frames["ngii1k_walk"],
    )
    assert len(APPROVED_ADDITIONS) == len(reports) == 4
    assert len(augmented) == len(road) + 4
    pd.testing.assert_frame_equal(augmented.iloc[:len(road)], road, check_dtype=False)
    assert [r.addition_id for r in reports] == [s.correction_id for s in APPROVED_ADDITIONS]
    boundary = frames["boundary_emd"]
    poly = boundary.loc[boundary.EMD_CD == "12210108", "geometry"].iloc[0]
    old, old_duplicates = build_graph(road, poly, endpoint_snap)
    new, new_duplicates = build_graph(augmented, poly, endpoint_snap)
    old_shape = unary_union([data["geom"] for _, _, data in old.edges(data=True)])
    new_shape = unary_union([data["geom"] for _, _, data in new.edges(data=True)])
    additions = list(augmented.iloc[len(road):].geometry)
    addition_shape = unary_union(additions)
    # 기존 본선과 네 추가선 모두 남아 있어야 한다. 끝점 노드 접합만 0.5m를 허용한다.
    assert old_shape.difference(new_shape.buffer(.5)).length == pytest.approx(0)
    for line in additions:
        assert line.difference(new_shape.buffer(.5)).length == pytest.approx(0)
        endpoints = [Point(line.coords[0]), Point(line.coords[-1])]
        nodes = [_nearest_node(new, point) for point in endpoints]
        assert all(Point(node).distance(point) <= .5 for node, point in zip(nodes, endpoints, strict=True))
        for source, target in (nodes, nodes[::-1]):
            assert nx.has_path(new, source, target)
    unchanged = 0
    for a, b, data in old.edges(data=True):
        if data["geom"].distance(addition_shape) <= .5:
            continue
        assert new.has_edge(a, b)
        assert new.edges[a, b]["geom"].equals(data["geom"])
        unchanged += 1
    assert unchanged > 3000
    # 동계 교통섬 교점에서 생긴 1.371m 동일 길이 중복만 추가 제거된다.
    # 별개 우회로가 사라지는 경우는 위의 기존·신규 선형 전수 대조도 실패한다.
    assert len(old_duplicates) == 7
    assert len(new_duplicates) == 8
    near_added = [item for item in new_duplicates if item[2].distance(addition_shape) <= .5]
    assert len(near_added) == 1
    kept, lost, _ = near_added[0]
    assert kept == pytest.approx(1.3711589988012673)
    assert lost == pytest.approx(kept)
