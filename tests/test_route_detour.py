#!/usr/bin/env python3
"""
test_route_detour.py — 장애물이 생기면 다른 길로 가는가.

MVP 의 결론 한 줄을 고정한다. 함께 고정하는 것이 두 가지 더 있다.

    ① **통행 불가 구간은 그래프에 없다.** 큰 비용으로 남기면 다른 길이
      없을 때 Dijkstra 가 그것을 쓴다(2026-08-24 에 실제로 겪었다).
    ② **모른다(`needs_cv`·`unknown`)로는 막지 않는다.** 막으면 그래프가
      끊겨 경로가 아예 안 나온다(PLAN §4-5).

앞의 둘은 합성 그래프로, 실제 우회는 저장소 산출물로 확인한다.

IN    src/api/route/ · web/data/segments.geojson · route_vehicle.json
OUT   없음 (검사)
PARAM 없음
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest
from pyproj import Transformer

from api.decision.judge import Decision
from api.route.detour import apply_obstacle, detour, on_route, route
from api.route.graph import Edge, Graph, _assemble, load

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "web" / "data"


# ── 합성 그래프. 마름모 하나 ────────────────────────────────────
#
#        B ──── C          A→D 는 위(빠름)와 아래(멀리 돎) 둘이다
#      /          \        위를 막으면 아래로 가야 한다
#     A            D
#      \          /
#        E ──── F


def _edge(uid, a, b, cost, length, passable=True, verdict="clear") -> Edge:
    return Edge(seg_uid=uid, a=a, b=b, cost=cost, length_m=length, label=uid,
                verdict=verdict, passable=passable, coords=((0.0, 0.0), (1.0, 1.0)))


def _diamond() -> Graph:
    A, B, C, D, E, F = ((0, 0), (1, 1), (2, 1), (3, 0), (1, -1), (2, -1))
    edges = {e.seg_uid: e for e in (
        _edge("UP-1", A, B, 10, 10), _edge("UP-2", B, C, 10, 10),
        _edge("UP-3", C, D, 10, 10),
        _edge("DN-1", A, E, 30, 30), _edge("DN-2", E, F, 30, 30),
        _edge("DN-3", F, D, 30, 30),
    )}
    point = {n: (0.0, 0.0) for n in (A, B, C, D, E, F)}
    return _assemble(edges, point)


def _decision(seg_uid: str, verdict: str = "blocked") -> Decision:
    return Decision(verdict=verdict, reason="시험", seg_uid=seg_uid,
                    policy_ver="test", vehicle_kind="시험차", pass_line_m=3.0,
                    required_width_m=3.0, sigma_term_m=None, evidence={})


def test_막힌_구간을_빼면_다른_길로_돈다():
    g = _diamond()
    A, D = (0, 0), (3, 0)
    before, after = detour(g, A, D, _decision("UP-2"))
    assert before.seg_uids == ("UP-1", "UP-2", "UP-3")
    assert after.seg_uids == ("DN-1", "DN-2", "DN-3")
    assert after.length_m > before.length_m


def test_모른다로는_막지_않는다():
    """`needs_cv` · `unknown` 은 '모른다' 이지 '못 간다' 가 아니다."""
    g = _diamond()
    A, D = (0, 0), (3, 0)
    for verdict in ("needs_cv", "unknown", "clear"):
        before, after = detour(g, A, D, _decision("UP-2", verdict))
        assert after.seg_uids == before.seg_uids, verdict


def test_우회로가_없으면_None_이지_막힌_길이_아니다():
    """★ 도달하지 못하면 그것이 사실이다. 막힌 길로라도 가는 경로를 만들지 않는다."""
    g = _diamond()
    A, D = (0, 0), (3, 0)
    blocked = g.without({"UP-2", "DN-2"})
    assert route(blocked, A, D) is None


def test_통행_불가_구간은_인접에_없다():
    g = _assemble({e.seg_uid: e for e in (
        _edge("OK", (0, 0), (1, 0), 10, 10),
        _edge("NO", (1, 0), (2, 0), 1e7, 10, passable=False, verdict="blocked"),
    )}, {})
    assert "NO" in g.edges              # 그려야 하므로 목록에는 남는다
    assert route(g, (0, 0), (2, 0)) is None
    assert all(e.seg_uid != "NO" for lst in g.adj.values() for e in lst)


def test_그래프에_없는_구간을_막으라면_조용히_넘기지_않는다():
    """seg_uid 가 틀렸을 때 '우회 없음' 으로 보이면 원인을 못 찾는다."""
    with pytest.raises(KeyError):
        apply_obstacle(_diamond(), _decision("없는구간"))


def test_출발지와_목적지가_같으면_빈_경로다():
    r = route(_diamond(), (0, 0), (0, 0))
    assert r is not None and len(r) == 0 and r.length_m == 0.0


# ── 저장소 산출물 ──────────────────────────────────────────────


@pytest.fixture(scope="module")
def real() -> Graph:
    return load(DATA)


def test_비용_정본은_route_vehicle_json_이다(real: Graph):
    """★ 여기서 비용을 다시 계산하지 않는다(MASTER §18-5 R3).

    `firelane/seg/vehicle.py::edge_cost` 가 계산하고 파이프라인이 발행한
    값을 그대로 쓴다. 갈라지면 화면과 경로가 다른 비용으로 말한다.
    """
    costs = json.loads((DATA / "route_vehicle.json").read_text(encoding="utf-8"))
    for uid, edge in real.edges.items():
        assert edge.cost == pytest.approx(costs[uid]["cost"])
        assert edge.passable == (costs[uid]["passable"] == 1)


def test_실제_데이터에서_우회가_성립한다(real: Graph):
    """대인119안전센터에서 최장 경로를 잡고 그 위의 한 구간을 막는다."""
    stations = json.loads((DATA / "stations.geojson").read_text(encoding="utf-8"))
    station = next(f for f in stations["features"]
                   if f["properties"].get("kind") == "center"
                   and "대인" in f["properties"].get("소방서 및 안전센터명", ""))
    src = real.snap(*station["geometry"]["coordinates"][:2], real.largest_component())
    reachable = real.component(src)
    assert len(reachable) > 500, "출발지가 섬에 갇혔다"

    dst = max(reachable, key=lambda n: (route(real, src, n) or _Zero()).cost)
    before = route(real, src, dst)
    assert before is not None and len(before) > 10

    hit = before.seg_uids[len(before.seg_uids) // 2]
    assert on_route(before, hit)
    _, after = detour(real, src, dst, _decision(hit))
    assert after is not None, "우회로가 없다"
    assert after.seg_uids != before.seg_uids
    assert after.cost >= before.cost, "차단 후에도 동일한 비용 정책으로 비교한다"
    assert hit not in after.seg_uids


class _Zero:
    cost = -1.0


# ── 2026-09-10 검토 반영 ────────────────────────────────────────


def test_반경으로_묶어야_이어진_도로가_안_끊긴다():
    """★ 격자 반올림은 **칸 경계에서 갈린다.**

    14cm 떨어진 두 끝점이 경계를 사이에 두면 별개 노드가 되고 이어진 도로가
    끊긴다. 실제 산출물에서 16쌍이 그랬고 그중 하나가 대인119안전센터 옆이라
    "센터가 2노드 섬" 이라는 잘못된 결론을 만들었다.
    """
    from api.route import graph as G

    # 합성 EPSG:5186 점. round의 셀 경계는 n*tol이 아니라 (n+0.5)*tol이다.
    to_wgs = Transformer.from_crs(5186, 4326, always_xy=True)
    boundary = (384000 + 0.5) * G.NODE_TOL_M
    left, right = boundary - 0.07, boundary + 0.07
    assert round(left / G.NODE_TOL_M) != round(right / G.NODE_TOL_M)
    a = to_wgs.transform(left, 284000.0)
    b = to_wgs.transform(right, 284000.0)
    assert G.meters(a, b) < G.NODE_TOL_M

    node_of, point = G.join_endpoints([a, b])
    assert node_of[0] == node_of[1], "14cm 떨어진 끝점이 갈렸다"
    assert len(point) == 1

    # 반경 밖은 여전히 별개 노드여야 한다. 무조건 묶으면 그것도 틀린 것이다.
    far = to_wgs.transform(boundary + 2.0, 284000.0)
    node_of2, point2 = G.join_endpoints([a, far])
    assert node_of2[0] != node_of2[1]
    assert len(point2) == 2


def test_실제_산출물에_0_5m_이내의_별개_노드가_없다(real: Graph):
    """접합 규칙이 GIS(union-find)와 어긋나면 여기서 걸린다."""
    import itertools

    from api.route.graph import NODE_TOL_M, meters

    points = [(node, real.point[node]) for node in real.adj]
    close = [(n1, n2)
             for (n1, p1), (n2, p2) in itertools.combinations(points, 2)
             if meters(p1, p2) <= NODE_TOL_M]
    assert not close, f"{NODE_TOL_M}m 안인데 별개 노드인 쌍 {len(close)}"


def test_접합은_GIS의_투영거리_경계를_따른다():
    """합성 입력: 이전 위도 근사는 반경 밖의 점을 안으로 잘못 읽었다."""
    from api.route.graph import NODE_TOL_M, join_endpoints, meters

    to_wgs = Transformer.from_crs(5186, 4326, always_xy=True)
    a = to_wgs.transform(192000.0, 284000.0)
    b = to_wgs.transform(192000.0, 284000.0 + NODE_TOL_M + 0.001)
    assert meters(a, b) == pytest.approx(NODE_TOL_M + 0.001, abs=1e-7)
    nodes, _ = join_endpoints([a, b])
    assert nodes[0] != nodes[1]


def test_MultiLineString은_점_수가_아닌_길이로_고른다():
    """합성 선: 점이 많은 0.2m 조각 대신 10m 조각이 구간의 끝점을 정한다."""
    from api.route.graph import _line

    to_wgs = Transformer.from_crs(5186, 4326, always_xy=True)
    def point(x):
        return list(to_wgs.transform(192000.0 + x, 284000.0))

    longer = [point(0), point(10)]
    shorter = [point(0), point(0.1), point(0.2)]
    assert _line({"type": "MultiLineString", "coordinates": [longer, shorter]}) == longer


def test_비용이_더_큰_우회가_더_짧을_수_있다():
    """합성 비용표에서 거리와 비용의 최적화를 구분한다."""
    graph = _assemble({e.seg_uid: e for e in (
        _edge("CHEAP-LONG", 0, 1, 10, 10),
        _edge("COSTLY-SHORT", 0, 1, 12, 5),
    )}, {0: (0.0, 0.0), 1: (1.0, 0.0)})
    before = route(graph, 0, 1)
    after = route(graph.without({"CHEAP-LONG"}), 0, 1)
    assert before.seg_uids == ("CHEAP-LONG",)
    assert after.seg_uids == ("COSTLY-SHORT",)
    assert after.cost > before.cost
    assert after.length_m < before.length_m


def test_섬_노드에는_다른_성분까지의_경로가_없다():
    """합성 그래프에서 섬을 최대 성분에 몰래 연결하지 않는다."""
    graph = _assemble({e.seg_uid: e for e in (
        _edge("MAIN-A", 0, 1, 10, 10), _edge("MAIN-B", 1, 2, 10, 10),
        _edge("ISLAND", 3, 4, 10, 10),
    )}, {n: (126.9 + n * 0.001, 35.15) for n in range(5)})
    assert graph.largest_component() == {0, 1, 2}
    assert graph.component(3) == {3, 4}
    assert route(graph, 3, 2) is None
    assert graph.snap(*graph.point[3]) == 3


def test_장애물을_더해도_앞의_차단이_풀리지_않는다():
    """★ 관측을 쌓으면 막힌 길을 다시 안내하던 자리다.

    `without()` 이 원본에서 새로 조립해 앞의 차단이 사라졌다.
    """
    g = _diamond()
    once = g.without({"UP-1"})
    twice = once.without({"DN-1"})
    live = {e.seg_uid for lst in twice.adj.values() for e in lst}
    assert "UP-1" not in live, "앞서 막은 구간이 되살아났다"
    assert "DN-1" not in live
    assert twice.dropped == {"UP-1", "DN-1"}
    assert route(twice, (0, 0), (3, 0)) is None


def test_빈_경로는_경로가_없는_것과_다르다():
    """★ 출발지 == 목적지는 0m 경로이지 도달 불가가 아니다.

    `__len__` 만 두면 구간 0개인 경로가 거짓이 되어 `if route:` 자리마다
    "경로 없음" 과 뒤섞인다. 콘솔은 0m 로 맞는데 HTML·JSON 만 도달 불가로
    나가던 것이 그 결과였다.
    """
    g = _diamond()
    empty = route(g, (0, 0), (0, 0))
    assert empty is not None
    assert bool(empty) is True, "빈 경로가 거짓이면 None 과 구분되지 않는다"
    assert len(empty) == 0


def test_빈_경로가_산출물에_도달_가능으로_나간다():
    from api.demo.render import route_feature

    g = _diamond()
    empty = route(g, (0, 0), (0, 0))
    got = route_feature(g, empty, {"role": "before"})["properties"]
    assert got["reachable"] is True
    assert got["seg_count"] == 0
    assert got["length_m"] == 0.0
    none = route_feature(g, None, {"role": "after"})["properties"]
    assert none["reachable"] is False
    assert none["seg_count"] is None


def test_생성_HTML_안에서_입력이_스크립트를_끊지_못한다():
    """★ `</script>` 가 값에 들어오면 브라우저가 태그로 읽는다.

    `--invalid-reason` 은 사람이 손으로 넣는 문자열이라 그 자체로 성립한다.
    """
    import json as _json

    from api.demo.render import to_script_json

    payload = {"reason": "</script><script>alert(1)</script>", "amp": "a&b"}
    text = to_script_json(payload)
    assert "</script>" not in text
    assert "<" not in text and ">" not in text and "&" not in text
    assert _json.loads(text) == payload, "이스케이프가 값을 바꿨다"
