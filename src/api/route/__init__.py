"""경로 — 판정을 소비해서 갈 수 있는 길을 낸다.

    graph.py    web/data 산출물 → 통행 그래프
    detour.py   최단경로 · 장애물 주입 · 우회

★ **비용을 여기서 만들지 않는다.** 구간 비용의 정본은 GIS 파이프라인이
  발행한 `web/data/route_vehicle.json` 이다(`firelane/seg/vehicle.py::edge_cost`
  가 계산하고 `segments.py::_write_route` 가 쓴다). 여기서 다시 계산하면
  같은 판정 숫자를 두 곳에서 조립하는 것이 된다.

IN    없음
OUT   없음 (형)
PARAM 없음
"""
from __future__ import annotations

from .graph import Edge, Graph, load

__all__ = ["Edge", "Graph", "load"]

# ★ `detour` · `route` 를 여기서 다시 내보내지 않는다. 모듈 이름과 함수
#   이름이 같아서 `api.route.detour` 가 모듈이 아니라 함수가 되고,
#   `from api.route import detour as R; R.route(...)` 가 조용히 깨진다.
#   함수는 `api.route.detour` 에서 직접 가져온다.
