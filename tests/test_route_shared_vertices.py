"""측정용 병합 후에도 이미 공유한 정점의 경로 접속과 부모 판정을 유지한다."""
import math

import geopandas as gpd
import networkx as nx
import pandas as pd
import pytest
from shapely.geometry import LineString, Point

import firelane.segments as segments
from firelane.seg import vehicle
from firelane.seg.route_parts import split_route_parts


def _line(points):
    return LineString([(192000 + x, 284000 + y) for x, y in points])


def _frame(lines, blocked=()):
    return gpd.GeoDataFrame([
        {"seg_id": f"S{i}", "seg_uid": f"synthetic-{i}", "length_m": line.length,
         "width_min_m": 7.2, "verdict": "blocked" if i in blocked else "clear",
         "geometry": line}
        for i, line in enumerate(lines)
    ], crs=5186)


def _route(frame, tmp_path, monkeypatch):
    source = gpd.GeoSeries([Point(192000, 284000)], crs=5186).to_crs(4326).iloc[0]
    monkeypatch.setattr(segments.seg_graph, "STATIONS", {"synthetic": (source.x, source.y)})
    monkeypatch.setattr(vehicle, "spec", lambda: {})
    calls = []

    def cost(length, width, verdict, curvature):
        calls.append((length, width, verdict, curvature))
        return math.inf if verdict == "blocked" else length * 3

    monkeypatch.setattr(vehicle, "edge_cost", cost)
    graphs = []
    original_dijkstra = nx.single_source_dijkstra_path

    def dijkstra(graph, source, **kwargs):
        graphs.append(graph.copy())
        return original_dijkstra(graph, source, **kwargs)

    monkeypatch.setattr(nx, "single_source_dijkstra_path", dijkstra)
    before = frame.copy(deep=True)
    path = tmp_path / "route.csv"
    segments._write_route(frame, out_path=path)
    pd.testing.assert_frame_equal(frame, before)
    return pd.read_csv(path).set_index("seg_id"), calls, graphs[0]


def test_parent_internal_vertex_restores_t_connection_without_duplicate_usage(tmp_path, monkeypatch):
    frame = _frame([_line([(0, 0), (10, 0), (20, 0)]), _line([(10, 0), (10, 10)])])
    output, calls, graph = _route(frame, tmp_path, monkeypatch)
    assert output.reachable.to_dict() == {"S0": 1, "S1": 1}
    assert output.route_vehicle.to_dict() == {"S0": 3, "S1": 1}
    assert output.cost.to_dict() == {"S0": 60.0, "S1": 30.0}
    assert len(calls) == len(frame), "비용은 조각이 아닌 부모마다 한 번만 평가한다"
    parent_parts = [data for _, _, data in graph.edges(data=True) if data["seg_id"] == "S0"]
    assert len(parent_parts) == 2
    assert sum(data["cost"] for data in parent_parts) == pytest.approx(60)
    assert sum(data["length"] for data in parent_parts) == pytest.approx(20)


def test_shared_internal_vertices_restore_existing_crossing(tmp_path, monkeypatch):
    frame = _frame([
        _line([(0, 0), (10, 0), (20, 0)]),
        _line([(10, -10), (10, 0), (10, 10)]),
    ])
    output, _, graph = _route(frame, tmp_path, monkeypatch)
    assert output.reachable.tolist() == [1, 1]
    assert graph.number_of_edges() == 4
    assert sorted(dict(graph.degree()).values()) == [1, 1, 1, 1, 4]


@pytest.mark.parametrize("branch", [
    [(10, .1), (10, 10)],                 # 내부 정점에 가까우나 같은 좌표 아님
    [(10, -10), (10, 10)],               # XY로 교차하지만 공유 정점 없음
    [(0, 1), (10, 1), (20, 1)],          # 가까운 평행 도로
])
def test_unshared_crossing_or_nearby_line_stays_disconnected(branch, tmp_path, monkeypatch):
    frame = _frame([_line([(0, 0), (10, 0), (20, 0)]), _line(branch)])
    output, _, graph = _route(frame, tmp_path, monkeypatch)
    assert output.loc["S1", "reachable"] == 0
    assert output.loc["S1", "route_vehicle"] == 0
    assert nx.number_connected_components(graph) == 2


def test_split_parent_keeps_original_curve_cost_and_blocked_status(tmp_path, monkeypatch):
    parent = _line([(0, 0), (10, 0), (10, 10)])
    frame = _frame([parent, _line([(10, 0), (20, 0)])], blocked=(0,))
    output, calls, graph = _route(frame, tmp_path, monkeypatch)
    assert calls[0] == (parent.length, 7.2, "blocked", segments._curvature(parent))
    assert calls[0][-1] is not None
    assert output.loc["S0", "passable"] == 0
    assert output.loc["S0", "cost"] == 1e7
    assert output.loc["S0", "route_vehicle"] == 0
    assert output.loc["S1", "reachable"] == 0
    assert all(data["seg_id"] != "S0" for _, _, data in graph.edges(data=True))


def test_reachability_checks_all_parts_even_if_parent_outer_endpoints_match(tmp_path, monkeypatch):
    # 닫힌 부모의 첫/끝은 출발점이지만 중간 교차점은 차단된 부모 너머에 있다.
    parent = _line([(0, 0), (10, 0), (10, 10), (0, 0)])
    frame = _frame([parent, _line([(10, 0), (20, 0)])], blocked=(0,))
    output, _, _ = _route(frame, tmp_path, monkeypatch)
    assert output.loc["S0", "reachable"] == 0


@pytest.mark.parametrize("connect_middle", [False, True])
def test_parent_outer_endpoints_alone_do_not_establish_reachability(
        connect_middle, tmp_path, monkeypatch):
    # 부모 양끝은 허용된 바깥 우회로 연결된다. 내부 공유 정점은 별도로 검사한다.
    lines = [
        _line([(0, 0), (10, 0), (20, 0)]),
        _line([(0, 0), (0, 10), (10, 10), (20, 10), (20, 0)]),
        _line([(10, 0), (10, -10)]),
    ]
    if connect_middle:
        lines.append(_line([(10, 0), (10, 10)]))
    output, _, graph = _route(_frame(lines, blocked=(0,)), tmp_path, monkeypatch)
    assert output.loc["S1", "reachable"] == 1, "부모 양끝을 잇는 우회는 도달 가능하다"
    assert output.loc["S0", "reachable"] == int(connect_middle)
    assert output.loc["S2", "reachable"] == int(connect_middle)
    assert output.loc["S0", "passable"] == 0
    assert output.loc["S0", "route_vehicle"] == 0
    assert all(data["seg_id"] != "S0" for _, _, data in graph.edges(data=True))


def test_repeated_vertex_in_one_feature_does_not_create_a_shared_vertex():
    line = _line([(0, 0), (10, 0), (10, 10), (10, 0), (20, 0)])
    parts = split_route_parts([line])
    assert len(parts) == 1
    assert parts[0].geometry.equals(line)
    assert parts[0].length_fraction == 1


@pytest.mark.parametrize("blocked_first", [True, False])
def test_small_blocked_part_cannot_replace_allowed_parallel_route(
        blocked_first, tmp_path, monkeypatch):
    blocked = _line([(0, 0), (1, 0), (5000, 0)])
    allowed = _line([(0, 0), (0, 1000), (1, 1000), (1, 0)])
    lines = [blocked, allowed] if blocked_first else [allowed, blocked]
    blocked_index, allowed_index = (0, 1) if blocked_first else (1, 0)
    frame = _frame(lines, blocked=(blocked_index,))
    output, _, graph = _route(frame, tmp_path, monkeypatch)
    # 1m 차단 조각의 임시 비용2000이 허용 우회 비용6003보다 작아도 허용선을 보존한다.
    assert output.loc[f"S{allowed_index}", "passable"] == 1
    assert output.loc[f"S{allowed_index}", "reachable"] == 1
    assert output.loc[f"S{allowed_index}", "route_vehicle"] == 1
    assert output.loc[f"S{blocked_index}", "passable"] == 0
    assert graph.number_of_edges() == 1
    edge = next(iter(graph.edges(data=True)))[2]
    assert edge["seg_id"] == f"S{allowed_index}"
    assert edge["cost"] == pytest.approx(6003)
