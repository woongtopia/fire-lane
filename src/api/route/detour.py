"""최단경로와 우회. **경로 하나를 찾는 것**이 단일 책임이다.

    route()            비용 최소 경로 하나
    apply_obstacle()   판정이 blocked 면 그 구간을 뺀 그래프
    detour()           둘을 묶어 원경로와 우회경로를 같이 낸다

★ Dijkstra 다. MASTER §20-4 대로 A\\* 는 P1 이고, 넣을 때는 같은 비용의
  Dijkstra 최적값과 대조해야 한다. 여기서 앞서가지 않는다.

★ `heapq` 로 직접 푼다. 노드 700 · 엣지 700 규모라 라이브러리가 필요 없다.
  이것은 선택이지 규칙이 아니다 — 규칙은 `src/firelane/` 을 import 하지
  않는 것뿐이고, networkx 는 코어 의존성이라 써도 새 의존성이 늘지 않는다.
  시연 한 장에 그래프 라이브러리 객체까지 끌어오지 않으려고 직접 쓴다.

★ **막힌 구간은 큰 비용이 아니라 그래프에서 뺀다**(graph.py 의 같은 규칙).
  경로가 안 나오면 "도달 불가" 로 보고한다. 막힌 길로라도 가는 경로를
  만들지 않는다.

IN    없음
OUT   없음 (형)
PARAM 없음
"""
from __future__ import annotations

import heapq
from dataclasses import dataclass

from api.route.graph import Graph, Node
from contracts.decision import Decision


@dataclass(frozen=True)
class Route:
    """경로 하나. 구간 목록이 정본이고 나머지는 그것의 합이다."""

    seg_uids: tuple[str, ...]
    nodes: tuple[Node, ...]
    length_m: float
    cost: float

    def __len__(self) -> int:
        return len(self.seg_uids)

    def __bool__(self) -> bool:
        """★ **경로 객체는 언제나 참이다.**

        `__len__` 만 두면 구간 0개인 경로(출발지 == 목적지)가 거짓이 되고,
        `if route:` 로 쓰는 모든 자리에서 "경로 없음" 과 뒤섞인다. 2026-09-10
        에 실제로 그랬다 - 콘솔은 0m 로 맞는데 HTML·JSON 은 도달 불가로 냈다.
        **없음은 `None` 하나로만 말한다.**
        """
        return True


def route(graph: Graph, src: Node, dst: Node) -> Route | None:
    """비용 최소 경로. 없으면 `None`.

    ★ `None` 을 "경로 없음" 으로 쓰고 빈 경로로 대신하지 않는다. 빈 경로는
      "출발지와 목적지가 같다" 와 구분되지 않는다.
    """
    if src not in graph.adj or dst not in graph.adj:
        return None
    if src == dst:
        return Route((), (src,), 0.0, 0.0)

    dist: dict[Node, float] = {src: 0.0}
    prev: dict[Node, tuple[Node, str]] = {}
    done: set[Node] = set()
    heap: list[tuple[float, Node]] = [(0.0, src)]
    while heap:
        cost, node = heapq.heappop(heap)
        if node in done:
            continue
        done.add(node)
        if node == dst:
            break
        for edge in graph.neighbors(node):
            nxt = edge.other(node)
            if nxt in done:
                continue
            cand = cost + edge.cost
            if cand < dist.get(nxt, float("inf")):
                dist[nxt] = cand
                prev[nxt] = (node, edge.seg_uid)
                heapq.heappush(heap, (cand, nxt))

    if dst not in dist:
        return None

    uids: list[str] = []
    nodes: list[Node] = [dst]
    cur = dst
    while cur != src:
        back, uid = prev[cur]
        uids.append(uid)
        nodes.append(back)
        cur = back
    uids.reverse()
    nodes.reverse()
    length = sum(graph.edges[u].length_m for u in uids)
    return Route(tuple(uids), tuple(nodes), round(length, 1), round(dist[dst], 1))


def apply_obstacle(graph: Graph, decision: Decision) -> Graph:
    """판정을 그래프에 반영한다.

    ★ **`blocked` 만 그래프를 바꾼다.** `needs_cv` 와 `unknown` 은 "모른다"
      이지 "못 간다" 가 아니다. 그것으로 막으면 그래프가 끊겨 경로가 아예
      안 나온다(PLAN §4-5 · `vehicle.edge_cost` 의 lenient 와 같은 판단).
    """
    if decision.verdict != "blocked":
        return graph
    if decision.seg_uid not in graph.edges:
        # 그래프에 없는 구간이다. 조용히 넘기지 않는다 — 조인 키가
        # 틀렸을 때 "우회 없음" 으로 보이면 원인을 못 찾는다.
        raise KeyError(
            f"판정 대상 {decision.seg_uid} 가 그래프에 없다.\n"
            "  seg_uid 를 확인하라. seg_id 는 실행마다 번호가 밀린다(MASTER §11).")
    return graph.without({decision.seg_uid})


def detour(graph: Graph, src: Node, dst: Node,
           decision: Decision) -> tuple[Route | None, Route | None]:
    """(원경로, 판정 반영 후 경로). 둘째가 `None` 이면 도달 불가다.

    판정이 `blocked` 가 아니면 둘은 같은 경로다 — 그것도 결과다.
    """
    before = route(graph, src, dst)
    after = route(apply_obstacle(graph, decision), src, dst)
    return before, after


def on_route(path: Route | None, seg_uid: str) -> bool:
    """그 구간이 이 경로 위에 있는가. 없으면 우회가 일어날 이유가 없다."""
    return path is not None and seg_uid in path.seg_uids
