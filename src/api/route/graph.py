"""`web/data/` 산출물 → 통행 그래프. **그래프 조립 하나**가 단일 책임이다.

── 왜 web/data 를 읽나 ────────────────────────────────────────
MASTER §20-5 대로 현재 GIS 경로 배치는 **정적 파일이 인터페이스**다.
파이프라인은 오프라인 배치이고 런타임 계산이 없다. 그래서 여기도 파일을
읽는다 - 파이프라인을 다시 돌리지 않고, 판정 숫자를 다시 조립하지도 않는다.

    segments.geojson      구간 형상 · seg_uid · 정적 판정 · 길이
    route_vehicle.json    구간별 {use, cost, passable, reachable}

`cost` 는 `firelane/seg/vehicle.py::edge_cost` 의 결과다(폭 · 내륜차 ·
회전반경 · 판정). **여기서 다시 계산하지 않는다**(MASTER §18-5 R3).

★ 조인 키는 `seg_uid` 다. `seg_id` 는 파이프라인을 돌릴 때마다 번호가
  밀린다(MASTER §5-2 · §11).

★ **노드 접합은 격자 반올림이 아니라 union-find 다**(2026-09-10 정정).
  종전에는 끝점을 0.5m 격자로 반올림해 키를 만들었다. 격자는 **경계에서
  갈린다** - 14cm 떨어진 두 끝점이 칸 경계를 사이에 두면 별개 노드가 되고
  이어진 도로가 끊긴다. 실제로 16쌍이 그랬고, 그중 하나가 대인119안전센터
  옆이라 "센터가 2노드 섬" 이라는 잘못된 결론을 만들었다.
  GIS 가 `seg/graph.py` · `segments.py::_write_route` 에서 쓰는 방식과
  같은 union-find 로 맞춘다 - 접합 규칙이 갈리면 같은 도로망을 두 파트가
  다르게 읽는다.

★ **통행 불가 구간은 큰 비용이 아니라 아예 뺀다.** 큰 유한값으로 남기면
  다른 길이 없을 때 Dijkstra 가 그것을 쓴다. 2026-08-24 에 실제로 겪었다 -
  "통행 불가 416인데 경로에 996구간이 쓰인다" 가 그 결과였다.
  도달하지 못하면 그것이 사실이다.

★ 입력 좌표는 WGS84다. 접합·스냅은 GIS와 같은 EPSG:5186으로 계산한다.
  경로 길이는 발행된 `length_m`을 그대로 더한다.

IN    web/data/segments.geojson · web/data/route_vehicle.json
OUT   없음 (형)
PARAM contracts.route_graph.NODE_TOL_M
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from pathlib import Path

from pyproj import Transformer

from api.decision.policy import load_vehicle_spec
from api.obs import log
from contracts.route_graph import (
    NODE_TOL_M,
    GraphProvenance,
    SegmentGeometry,
    parse_graph,
    verify_snapshot,
)

_log = log.get_logger("route")

_TO_METERS = Transformer.from_crs("EPSG:4326", "EPSG:5186", always_xy=True)
_TO_WGS84 = Transformer.from_crs("EPSG:5186", "EPSG:4326", always_xy=True)

Node = int
"""노드 식별자. **좌표가 아니다** - 대표 좌표는 `Graph.point` 가 든다."""


@dataclass(frozen=True)
class Edge:
    """구간 하나."""

    seg_uid: str
    a: Node
    b: Node
    cost: float
    length_m: float
    label: str
    verdict: str
    passable: bool
    coords: tuple[tuple[float, float], ...]

    def other(self, node: Node) -> Node:
        return self.b if node == self.a else self.a


@dataclass(frozen=True)
class Graph:
    """통행 그래프. `adj` 에는 **지날 수 있는 구간만** 들어간다."""

    edges: dict[str, Edge]
    adj: dict[Node, list[Edge]]
    point: dict[Node, tuple[float, float]]
    dropped: frozenset[str] = field(default_factory=frozenset)
    """지금까지 뺀 구간. **누적한다** - `without()` 을 두 번 부르면 둘 다 빠져야
    한다. 2026-09-10 정정: 종전에는 원본 `edges` 에서 새로 조립해 앞의 차단이
    풀렸고, 관측을 여러 건 쌓으면 막힌 길을 다시 안내했다."""
    provenance: GraphProvenance | None = None

    def neighbors(self, node: Node) -> list[Edge]:
        return self.adj.get(node, [])

    def without(self, seg_uids: set[str]) -> Graph:
        """구간 몇 개를 더 뺀 그래프. 원본은 그대로 둔다."""
        return _assemble(self.edges, self.point, self.dropped | set(seg_uids),
                         provenance=self.provenance)

    def component(self, node: Node) -> set[Node]:
        """그 노드에서 갈 수 있는 노드 전부."""
        seen = {node}
        stack = [node]
        while stack:
            cur = stack.pop()
            for edge in self.neighbors(cur):
                nxt = edge.other(cur)
                if nxt not in seen:
                    seen.add(nxt)
                    stack.append(nxt)
        return seen

    def largest_component(self) -> set[Node]:
        seen: set[Node] = set()
        best: set[Node] = set()
        for node in self.adj:
            if node in seen:
                continue
            comp = self.component(node)
            seen |= comp
            if len(comp) > len(best):
                best = comp
        return best

    def snap(self, lon: float, lat: float,
             within: set[Node] | None = None) -> Node | None:
        """가장 가까운 노드. `within` 을 주면 그 안에서만 고른다.

        ★ **출발점은 성분을 확인하고 붙여야 한다.** 통행 불가 구간을 빼고
          나면 안전센터 옆 노드가 몇 개짜리 섬에 갇혀 있을 수 있고, 그러면
          "아무 데도 못 간다" 가 나온다. 부르는 쪽이 `within` 으로 성분을
          정하고, **옮겼다는 사실을 남긴다**(`mvp_demo._run`).
        """
        pool = self.adj.keys() if within is None else within
        best, best_d = None, None
        for node in pool:
            d = meters((lon, lat), self.point[node])
            if best_d is None or d < best_d:
                best, best_d = node, d
        return best


def meters(a: tuple[float, float], b: tuple[float, float]) -> float:
    """GIS와 동일한 EPSG:5186에서 두 경위도 사이 거리(m).

    판정이나 경로 길이에 쓰지 않는다 - 그쪽은 `length_m` 이 정본이다.
    """
    return math.dist(_TO_METERS.transform(*a), _TO_METERS.transform(*b))


class _Union:
    """union-find. `seg/graph.py` 의 노드 접합과 같은 규칙이다."""

    def __init__(self, n: int) -> None:
        self.par = list(range(n))

    def find(self, i: int) -> int:
        while self.par[i] != i:
            self.par[i] = self.par[self.par[i]]
            i = self.par[i]
        return i

    def join(self, i: int, j: int) -> None:
        ri, rj = self.find(i), self.find(j)
        if ri != rj:
            self.par[max(ri, rj)] = min(ri, rj)


def join_endpoints(points: list[tuple[float, float]]) -> tuple[list[Node], dict[Node, tuple[float, float]]]:
    """끝점 목록 → (점마다의 노드 번호, 노드별 대표 좌표).

    ★ **격자 반올림을 쓰지 않는다.** 격자는 칸 경계에서 갈린다 - 14cm 떨어진
      두 점이 경계를 사이에 두면 별개 노드가 되고 이어진 도로가 끊긴다.
      반경으로 묶어야 거리가 가까운 것끼리 묶인다.

    격자는 **후보를 좁히는 데만** 쓴다. 칸 크기가 반경과 같으므로 3×3 칸만
    보면 반경 안의 점을 빠짐없이 찾는다.
    """
    cells: dict[tuple[int, int], list[int]] = {}
    xy = []
    for i, (lon, lat) in enumerate(points):
        x, y = _TO_METERS.transform(lon, lat)
        xy.append((x, y))
        cells.setdefault((math.floor(x / NODE_TOL_M), math.floor(y / NODE_TOL_M)),
                         []).append(i)

    uf = _Union(len(points))
    for (cx, cy), members in cells.items():
        near = [j for dx in (-1, 0, 1) for dy in (-1, 0, 1)
                for j in cells.get((cx + dx, cy + dy), ())]
        for i in members:
            for j in near:
                if j <= i:
                    continue
                if math.dist(xy[i], xy[j]) <= NODE_TOL_M:
                    uf.join(i, j)

    groups: dict[int, list[int]] = {}
    for i in range(len(points)):
        groups.setdefault(uf.find(i), []).append(i)
    node_of = [0] * len(points)
    point: dict[Node, tuple[float, float]] = {}
    for node, (_, members) in enumerate(sorted(groups.items())):
        for i in members:
            node_of[i] = node
        # 대표 좌표는 무게중심이다. `seg/graph.py` 가 노드 좌표를 정하는 방식과 같다.
        point[node] = _TO_WGS84.transform(
            sum(xy[i][0] for i in members) / len(members),
            sum(xy[i][1] for i in members) / len(members),
        )
    return node_of, point


def _line(geometry: dict) -> list[list[float]]:
    """검증된 선 형상에서 EPSG:5186 길이가 가장 긴 조각을 고른다."""
    parsed = SegmentGeometry.model_validate(geometry)
    if parsed.type == "LineString":
        return parsed.coordinates
    return max(parsed.coordinates, key=lambda line: sum(
        meters(tuple(a[:2]), tuple(b[:2])) for a, b in zip(line, line[1:], strict=False)))


def _assemble(edges: dict[str, Edge], point: dict[Node, tuple[float, float]],
              drop: frozenset[str] | set[str] | None = None, *,
              provenance: GraphProvenance | None = None) -> Graph:
    """구간 목록에서 인접 리스트를 만든다. 통행 불가와 `drop` 은 뺀다."""
    drop = frozenset(drop or ())
    adj: dict[Node, list[Edge]] = {}
    kept: dict[tuple[Node, Node], Edge] = {}
    for edge in edges.values():
        if not edge.passable or edge.seg_uid in drop:
            continue
        key = (edge.a, edge.b) if edge.a <= edge.b else (edge.b, edge.a)
        prev = kept.get(key)
        # 같은 노드쌍에 둘이 오면 싼 것만 남긴다. 병렬 엣지는 Dijkstra 에
        # 의미가 없고, 비싼 쪽을 남기면 우회 비교가 틀린다.
        if prev is None or edge.cost < prev.cost:
            kept[key] = edge
    for edge in kept.values():
        adj.setdefault(edge.a, []).append(edge)
        adj.setdefault(edge.b, []).append(edge)
    return Graph(edges=edges, adj=adj, point=point, dropped=drop, provenance=provenance)


def load(data_dir: Path, *, vehicle_spec: dict | None = None) -> Graph:
    """발행 지문·차량 제원·입력 계약을 확인한 뒤 그래프를 만든다."""
    seg_path = data_dir / "segments.geojson"
    cost_path = data_dir / "route_vehicle.json"
    for path in (seg_path, cost_path):
        if not path.exists():
            raise FileNotFoundError(
                f"{path} 가 없다.\n"
                "  GIS 파이프라인 산출물이다. 저장소의 web/data/ 를 가리켜라.")

    bodies, provenance = verify_snapshot(
        data_dir, load_vehicle_spec() if vehicle_spec is None else vehicle_spec)
    features, costs = parse_graph(bodies["segments.geojson"], bodies["route_vehicle.json"])

    # ① 끝점을 먼저 모아 한 번에 접합한다. 구간별로 따로 묶으면 접합이
    #    순서에 좌우된다.
    rows = []
    ends: list[tuple[float, float]] = []
    for feature in features:
        prop = feature.properties
        uid = prop.seg_uid
        entry = costs[uid]
        coords = _line(feature.geometry.model_dump())
        rows.append((uid, prop, entry, coords))
        ends.append((float(coords[0][0]), float(coords[0][1])))
        ends.append((float(coords[-1][0]), float(coords[-1][1])))

    node_of, point = join_endpoints(ends)

    # ② 구간을 엣지로 세운다.
    edges: dict[str, Edge] = {}
    degenerate = 0
    for i, (uid, prop, entry, coords) in enumerate(rows):
        a, b = node_of[2 * i], node_of[2 * i + 1]
        if a == b:
            # 양 끝이 같은 노드다. 접합이 만든 자기루프이고 경로가 아니다.
            degenerate += 1
            continue
        edges[uid] = Edge(
            seg_uid=uid, a=a, b=b,
            cost=entry.cost,
            length_m=prop.length_m,
            label=prop.seg_label or uid,
            verdict=prop.verdict,
            passable=entry.passable == 1,
            coords=tuple((float(c[0]), float(c[1])) for c in coords),
        )

    graph = _assemble(edges, point, provenance=provenance)
    blocked = sum(1 for e in edges.values() if not e.passable)
    _log.info("그래프 구간 %d · 통행 가능 %d · 통행 불가 %d · 노드 %d",
              len(edges), len(edges) - blocked, blocked, len(graph.adj))
    if degenerate:
        _log.warning("제외: 자기루프 %d", degenerate)
    log.audit("route.graph.loaded", segments=len(edges), passable=len(edges) - blocked,
              nodes=len(graph.adj), source=seg_path.name)
    return graph
