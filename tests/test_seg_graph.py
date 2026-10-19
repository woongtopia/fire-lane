"""seg/graph.py — 노드로 묶인 끝점이 산출 형상에서도 실제로 만나는가.

★ 2026-10-19. 종전에는 union-find 로 키만 묶고 형상은 원본 좌표를 유지했다.
  같은 노드에 모인 구간의 끝점이 최대 NODE_TOL(0.5m) 만큼 벌어진 채 산출돼
  3D 노면·지도 선이 교차점에서 틈을 보였다(DECISIONS §293).
"""
from __future__ import annotations

import pytest

pytest.importorskip("geopandas")
import geopandas as gpd  # noqa: E402
from shapely.geometry import LineString, Point, box  # noqa: E402

from firelane.seg.graph import _snap_ends, build_graph  # noqa: E402
from firelane.seg.params import NODE_TOL  # noqa: E402
from firelane.segments import endpoint_snap  # noqa: E402


def _roads(lines):
    return gpd.GeoDataFrame({"geometry": lines}, geometry="geometry", crs="EPSG:5186")


def test_edge_endpoints_coincide_with_node_keys():
    """끝점이 0.3m 어긋난 세 갈래가 한 노드로 묶이고, 산출 형상도 그 점에서 만난다."""
    off = 0.3
    lines = [
        LineString([(-50, 0), (-20, 0), (0, 0)]),
        LineString([(off, off), (30, 30), (60, 60)]),
        LineString([(0, -off), (0, -40), (20, -80)]),
        LineString([(60, 60), (120, 60)]),
        LineString([(20, -80), (90, -80)]),
    ]
    assert off < NODE_TOL
    G, dups = build_graph(_roads(lines), box(-5, -5, 5, 5), endpoint_snap)
    assert not dups
    for a, b, d in G.edges(data=True):
        c = list(d["geom"].coords)
        assert {tuple(c[0][:2]), tuple(c[-1][:2])} == {a, b}, "형상 끝점이 노드 키와 다르다"
    hub = min(G.nodes, key=lambda n: Point(n).distance(Point(0, 0)))
    assert Point(hub).distance(Point(0, 0)) <= NODE_TOL
    assert G.degree[hub] == 3


def test_interior_vertices_are_preserved():
    """끝점만 옮긴다. 중간 꼭짓점·길이는 거의 그대로다."""
    lines = [
        LineString([(0, 0), (10, 3), (20, 0)]),
        LineString([(20.2, 0.2), (30, 5), (40, 0)]),
    ]
    G, _ = build_graph(_roads(lines), box(-1, -1, 41, 6), endpoint_snap)
    geoms = sorted((d["geom"] for _, _, d in G.edges(data=True)), key=lambda g: g.bounds[0])
    assert list(geoms[0].coords)[1][:2] == (10, 3)
    assert list(geoms[1].coords)[1][:2] == (30, 5)
    assert geoms[0].length == pytest.approx(lines[0].length, abs=NODE_TOL)
    assert geoms[1].length == pytest.approx(lines[1].length, abs=NODE_TOL)


def test_snap_ends_drops_duplicate_vertex_and_degenerate_line():
    moved = _snap_ends(LineString([(0, 0), (0.1, 0), (5, 0)]), (0.1, 0), (5, 0))
    assert list(moved.coords) == [(0.1, 0), (5, 0)]
    assert _snap_ends(LineString([(0, 0), (0.1, 0)]), (0.05, 0), (0.05, 0)) is None
