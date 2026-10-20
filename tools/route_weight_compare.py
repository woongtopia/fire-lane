#!/usr/bin/env python3
"""
tools/route_weight_compare.py — 경로 상태 가중치 후보를 같은 도로 상태에서 비교한다

    uv run python tools/route_weight_compare.py
    uv run python tools/route_weight_compare.py --weights 1,2,5 --weights 1,3,10
    uv run python tools/route_weight_compare.py --gray verdict_unknown
    uv run python tools/route_weight_compare.py --out data/interim/route_weight_compare_20261020

════════════════════════════════════════════════════════════════
★ 판정을 안 바꾼다. `segments.geojson`·`route_vehicle.json`·golden 을 안 건드린다.
  읽고 표를 낸다. 결과는 `data/interim/` 아래 날짜 폴더이며 커밋하지 않는다.

── 왜 만들었나 ─────────────────────────────────────────────────
2026-10-11 합의한 초기 가중치 초록 1·노랑 2·회색 5 는 **비교할 실험 초기값**이다
(DECISIONS §263 · PRD FL 04 · GitHub #242). 최종값을 고정하려면 같은 도로
상태를 두고 "거리만" 기준과 다른 후보를 돌려 추가 거리·노랑/회색 구간 길이를
대조해야 한다(outputs/07 §1.1 「경로 가중치 비교」). 그 표를 내는 도구다.

── 무엇을 비교하나 ─────────────────────────────────────────────
    그래프       segments.py::_write_route() 와 같은 방식 — 공유 정점 분할
                 (route_parts) · NODE_TOL union-find · 부모 구간 단위 비용.
                 ★ 같은 두 노드를 잇는 병렬 조각은 **모두 보존**한다(MultiGraph).
                   `_write_route()` 처럼 짧은 쪽만 남기면 노랑 100m 옆의 초록
                   128m 가 비교 전에 사라져 어느 후보도 고르지 못한다(2026-10-20 검토).
    상태         vehicle.edge_status() 한 곳. 빨강(blocked·필요폭 미만)은 어느
                 후보에서도 제외한다. 거리 기준도 같다(07 §1.1).
    출발·도착    119안전센터 2곳(graph.STATIONS) → 도달 가능한 모든 노드.
                 OD 쌍마다 후보별 경로 1개를 낸다.
    출발점       웹 `route.js::nearestOnRoad()` 와 같이 센터 좌표를 **가장 가까운
                 도로 선에 투영**하고 그 간선을 임시 분할한다. 최근접 선이 차단이면
                 출발 불가로 남기고 옆 통행 가능 도로로 옮기지 않는다(DECISIONS §147).
                 투영 지점이 끝점(EPS 안)이면 그 노드를 그대로 쓴다. 센터는 **하나씩**
                 붙였다 뗀다 — 두 센터를 동시에 붙이면 다른 센터의 임시 노드를 경유하는
                 경로가 원래 간선과 같은 길이가 되어 허위 동점이 생긴다(2026-10-20 검토).
                 ★ `_write_route()` 는 최근접 **노드**를 쓴다. 지산119안전센터는 그
                   규칙으로 폭 3m 미만 골목의 3노드 섬에 붙어 도달 2노드가 됐다
                   (2026-10-20 조사). 비교 자료에 관할 센터가 빠지므로 여기서는 웹 규칙을 쓴다.
    후보         --weights 초록,노랑,회색. 기본 목록은 DEFAULT_WEIGHTS.
                 `inf` 는 그 상태를 제외한다(회색 제외 후보).

── 사례 분류 (가중치와 무관) ───────────────────────────────────
거리 기준 경로의 구성과, 노랑/회색을 뺀 그래프에서의 도달 가능 여부로 나눈다.

    green_only          거리 기준 경로에 노랑·회색이 없다 → 후보가 바꿀 이유가 없다
    yellow_alternative  거리 기준 경로에 노랑이 있고 노랑 없는 경로가 따로 있다
    yellow_required     노랑이 있고 노랑 없이는 도달하지 못한다
    gray_avoidable      거리 기준 경로에 회색이 있고 회색 없는 경로가 따로 있다
    gray_required       회색 없이는 도달하지 못한다

── 무엇이 아닌가 ───────────────────────────────────────────────
★ **조정 자료다.** 같은 GIS 를 보고 값을 고르는 데 쓴다. 독립 평가 자료
  (3D 시나리오의 독립 정답)가 아니며 경로 KPI 합격을 뜻하지 않는다.
★ 동점은 `networkx` 가 먼저 만난 선행 노드를 따르고, 같은 노드쌍의 병렬 조각이
  같은 점수면 먼저 든 조각을 쓴다. 동점 OD 수만 센다 — 동점 규칙은 미정이다(#242).
★ 센터가 모두 출발 불가여도 '경로 없음'은 정상 결과다. 빈 표와 run.json 을 그대로 낸다.
★ 기본 GIS 의 `unknown` 판정은 CCTV 미확인이고 폭은 도면에 있다. 기본
  정의(`--gray width_missing`)는 폭 없음만 회색이다. 데모 GIS 모드처럼
  `unknown` 판정을 회색으로 보려면 `--gray verdict_unknown` 으로 따로 돌린다.

IN    web/data/segments.geojson (기본) 또는 --segments
OUT   <out>/pairs.csv · summary.csv · summary.md · run.json
════════════════════════════════════════════════════════════════
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import statistics
import sys
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path

from console_output import safe_stdout

ROOT = Path(__file__).resolve().parents[1]
KST = timezone(timedelta(hours=9))   # 결과 폴더 날짜는 사람 기준(KST). CI 는 UTC 라 date.today() 를 안 쓴다(DTZ011)
CRS_M = 5186
CRS_W = 4326

# 기본 비교 후보. 이름은 표의 열이다. 1·2·5 가 합의 초기값이고 나머지는
# 거리 기준 및 "더 세게/약하게" 쪽 후보다 — 최종값은 팀이 표를 보고 정한다.
DEFAULT_WEIGHTS: tuple[tuple[str, tuple[float, float, float]], ...] = (
    ("distance", (1.0, 1.0, 1.0)),
    ("initial_1_2_5", (1.0, 2.0, 5.0)),
    ("mild_1_1.5_3", (1.0, 1.5, 3.0)),
    ("yellow3_1_3_5", (1.0, 3.0, 5.0)),
    ("gray10_1_2_10", (1.0, 2.0, 10.0)),
    ("strong_1_3_10", (1.0, 3.0, 10.0)),
    ("no_gray_1_2_inf", (1.0, 2.0, math.inf)),
)
BASELINE = "distance"
STATUSES = ("green", "yellow", "gray")
GRAY_DEFINITIONS = ("width_missing", "verdict_unknown")


@dataclass(frozen=True)
class Candidate:
    name: str
    weights: dict[str, float]

    @property
    def label(self) -> str:
        return "·".join("∞" if math.isinf(self.weights[s]) else f"{self.weights[s]:g}"
                        for s in STATUSES)


def parse_weights(text: str) -> tuple[float, float, float]:
    parts = [p.strip() for p in text.split(",")]
    if len(parts) != 3:
        raise argparse.ArgumentTypeError(f"가중치는 초록,노랑,회색 세 값이다: {text!r}")
    out = []
    for p in parts:
        v = math.inf if p.lower() in ("inf", "∞") else float(p)
        if not (v > 0):
            raise argparse.ArgumentTypeError(f"가중치는 양수여야 한다: {p!r}")
        out.append(v)
    return out[0], out[1], out[2]


def candidate_name(w: tuple[float, float, float]) -> str:
    for name, default in DEFAULT_WEIGHTS:
        if default == w:
            return name
    return "w_" + "_".join("inf" if math.isinf(v) else f"{v:g}" for v in w)


def make_candidates(user: list[tuple[float, float, float]] | None) -> list[Candidate]:
    pairs = list(DEFAULT_WEIGHTS) if not user else [(candidate_name(w), w) for w in user]
    if BASELINE not in {n for n, _ in pairs}:
        pairs.insert(0, (BASELINE, (1.0, 1.0, 1.0)))
    seen, out = set(), []
    for name, w in pairs:
        if name in seen:
            continue
        seen.add(name)
        out.append(Candidate(name, dict(zip(STATUSES, w, strict=True))))
    return out


# ── 그래프 ──────────────────────────────────────────────────────

def load_segments(path: Path):
    import geopandas as gpd

    g = gpd.read_file(path)
    need = {"seg_uid", "seg_id", "width_min_m", "verdict", "length_m"}
    missing = need - set(g.columns)
    if missing:
        raise SystemExit(f"{path}: 필요한 컬럼이 없다 — {sorted(missing)}")
    if g.crs is None:
        raise SystemExit(f"{path}: CRS 가 없다")
    if g.crs.to_epsg() != CRS_M:
        g = g.to_crs(CRS_M)
    return g


def segment_status(row, gray: str, curvature) -> str:
    """부모 구간의 경로 상태. `vehicle.edge_status()` 가 정본이고 회색 정의만 덧씌운다."""
    from firelane.seg import vehicle

    w = row.width_min_m
    w = None if w is None or (isinstance(w, float) and math.isnan(w)) else float(w)
    status = vehicle.edge_status(float(row.length_m), w, row.verdict, curvature(row.geometry))
    if gray == "verdict_unknown" and status in ("green", "yellow") and row.verdict == "unknown":
        return "gray"
    return status


def build_graph(g, gray: str):
    """`segments.py::_write_route()` 와 같은 노드 접합·조각 분할로 통행 그래프를 만든다.

    반환 (P, status_by_seg, H). P 는 blocked 를 뺀 그래프이고 엣지에 `length`·
    `status`·`seg_id`·`geom` 이 있다. H 는 차단 간선까지 든 전체 그래프로 출발점
    투영에만 쓴다. 비용은 후보별로 나중에 붙인다.

    ★ 둘 다 `nx.MultiGraph` 다. 같은 노드쌍의 조각을 전부 두고 후보별 비용으로
      고른다. `_write_route()` 는 노드쌍마다 간선 하나만 두고 정본 비용이 싼 쪽을
      남기지만, 비교 도구가 그렇게 하면 가중치를 적용하기 전에 대안이 사라진다.
    """
    import networkx as nx
    from shapely.geometry import Point
    from shapely.strtree import STRtree

    from firelane.seg.params import NODE_TOL
    from firelane.seg.route_parts import split_route_parts
    from firelane.segments import _curvature

    rows = list(g.itertuples())
    ends = []
    for part in split_route_parts(r.geometry for r in rows):
        co = list(part.geometry.coords)
        ends.append((rows[part.parent_index], co[0], co[-1], part.length_fraction, part.geometry))

    pts = [Point(q) for _, a, b, _, _ in ends for q in (a, b)]
    tree = STRtree(pts)
    par = list(range(len(pts)))

    def find(i):
        while par[i] != i:
            par[i] = par[par[i]]
            i = par[i]
        return i

    for i, pt in enumerate(pts):
        for j in tree.query(pt.buffer(NODE_TOL)):
            j = int(j)
            if j != i and pts[i].distance(pts[j]) <= NODE_TOL:
                ri, rj = find(i), find(j)
                if ri != rj:
                    par[max(ri, rj)] = min(ri, rj)

    status_by_seg = {r.seg_id: segment_status(r, gray, _curvature) for r in rows}
    H = nx.MultiGraph()
    for k, (r, _a, _b, fraction, geom) in enumerate(ends):
        a, b = find(2 * k), find(2 * k + 1)
        if a == b:
            continue
        st = status_by_seg[r.seg_id]
        # 같은 (a, b) 의 조각이 여러 개여도 전부 둔다. 키는 조각 번호다.
        H.add_edge(a, b, key=k, length=float(r.length_m) * fraction, status=st, seg_id=r.seg_id,
                   seg_uid=r.seg_uid, blocked=st == "blocked", geom=geom, u=a, v=b)
    rep = {}
    for i, pt in enumerate(pts):
        rep.setdefault(find(i), (pt.x, pt.y))
    nx.set_node_attributes(H, {n: rep[n] for n in H.nodes}, "xy")
    P = H.copy()
    P.remove_edges_from([(u, v, key) for u, v, key, d in H.edges(keys=True, data=True) if d["blocked"]])
    return P, status_by_seg, H


EPS_M = 0.01   # 웹 EPS 와 같은 뜻 — 같은 거리의 공유 교차점에서만 통행 가능 쪽을 택한다


def attach_point(P, H, name: str, xy) -> dict:
    """좌표를 가장 가까운 도로 선에 투영해 출발 노드를 P 에 붙인다.

    웹 `nearestOnRoad()`+`splitAtPoints()` 와 같은 규칙이다. 최근접 선이 차단이면
    노드를 붙이지 않고 사유만 돌려준다 — 옆 통행 가능 도로로 옮기지 않는다.
    투영 지점이 선의 끝점(EPS_M 안)이면 **그 노드를 그대로** 출발점으로 쓴다.
    길이 0 조각을 생략만 하면 출발점이 반대쪽 끝에만 이어져 끝점 너머 목적지의
    거리가 선 길이의 두 배만큼 늘어난다(2026-10-20 검토 · 합성 100m → 300m).
    선 중간이면 임시 노드를 만들고 간선을 길이 비율로 나눠 붙인다. 쓴 뒤에는
    `detach_point()` 로 임시 노드를 지운다 — 센터를 하나씩 붙여야 다른 센터의
    임시 노드가 허위 동점을 만들지 않는다.

    반환 {"node", "access_m", "seg_uid", "status", "point", "temporary"}
    (node 는 차단·선 없음이면 None, temporary 는 P 에 새로 넣은 노드인가).
    """
    from shapely.geometry import Point

    pt = Point(xy)
    best = None
    for _u, _v, d in H.edges(data=True):
        dist = d["geom"].distance(pt)
        if best is None or dist < best[0] - EPS_M or (
                abs(dist - best[0]) <= EPS_M and not d["blocked"] and best[1]["blocked"]):
            best = (dist, d)
    if best is None:
        return {"node": None, "access_m": None, "seg_uid": None, "status": None,
                "point": None, "temporary": False}
    dist, d = best
    info = {"access_m": round(dist, 2), "seg_uid": d["seg_uid"], "status": d["status"]}
    if d["blocked"]:
        return {"node": None, **info, "point": None, "temporary": False}
    geom = d["geom"]
    t = geom.project(pt, normalized=True)
    on = geom.interpolate(t, normalized=True)
    point = (on.x, on.y)
    if t * geom.length <= EPS_M:
        return {"node": d["u"], **info, "point": point, "temporary": False}
    if (1.0 - t) * geom.length <= EPS_M:
        return {"node": d["v"], **info, "point": point, "temporary": False}
    node = f"station:{name}"
    P.add_node(node, xy=point, station=True)
    common = {"status": d["status"], "seg_id": d["seg_id"], "seg_uid": d["seg_uid"],
              "blocked": False, "geom": geom}
    P.add_edge(node, d["u"], length=t * d["length"], **common)
    P.add_edge(node, d["v"], length=(1.0 - t) * d["length"], **common)
    return {"node": node, **info, "point": point, "temporary": True}


def detach_point(P, attached: dict) -> None:
    """`attach_point()` 가 새로 넣은 임시 노드만 지운다. 정본 노드는 건드리지 않는다."""
    if attached.get("temporary") and attached["node"] is not None and P.has_node(attached["node"]):
        P.remove_node(attached["node"])


def station_coords() -> dict:
    """119안전센터 좌표를 그래프 CRS 로 바꾼다. {이름: (x, y)}."""
    import geopandas as gpd
    from shapely.geometry import Point

    from firelane.seg.graph import STATIONS

    out = {}
    for name, (lon, lat) in STATIONS.items():
        pt = gpd.GeoSeries([Point(lon, lat)], crs=CRS_W).to_crs(CRS_M).iloc[0]
        out[name] = (pt.x, pt.y)
    return out


# ── 경로 ────────────────────────────────────────────────────────

def _path_from_pred(pred, target):
    path = [target]
    while pred.get(path[-1]):
        path.append(pred[path[-1]][0])
    return path[::-1]


def _edge_cost(d: dict, cand: Candidate):
    w = cand.weights[d["status"]]
    return None if math.isinf(w) else d["length"] * w


def _pick_edge(P, u, v, cand: Candidate):
    """(u, v) 의 병렬 조각 가운데 후보 비용이 가장 싼 것.

    반환 (조각 키, 속성, 같은 비용의 조각이 더 있는가).
    """
    scored = []
    for key, d in P[u][v].items():
        c = _edge_cost(d, cand)
        if c is not None:
            scored.append((c, key, d))
    best = min(c for c, _, _ in scored)
    tied = [(key, d) for c, key, d in scored if c == best]
    return tied[0][0], tied[0][1], len(tied) > 1


def route_table(P, source, cand: Candidate):
    """한 출발점에서 모든 노드까지 후보 가중치의 경로. {target: dict}."""
    import networkx as nx

    def weight(u, v, multi):
        # MultiGraph 의 weight 인자는 {키: 속성} 이다. 병렬 조각 가운데 가장 싼 값이다.
        costs = [c for c in (_edge_cost(d, cand) for d in multi.values()) if c is not None]
        return min(costs) if costs else None

    pred, dist = nx.dijkstra_predecessor_and_distance(P, source, weight=weight)
    out = {}
    for t, score in dist.items():
        if t == source:
            continue
        path = _path_from_pred(pred, t)
        hops = list(zip(path, path[1:], strict=False))
        picked = [_pick_edge(P, u, v, cand) for u, v in hops]
        edges = [d for _, d, _ in picked]
        by = Counter()
        for e in edges:
            by[e["status"]] += e["length"]
        out[t] = {
            "score": score,
            "length_m": sum(by.values()),
            "green_m": by["green"], "yellow_m": by["yellow"], "gray_m": by["gray"],
            # 부모 구간 ID 의 첫 등장 순서 — 표의 `n_segs`(부모 구간 수)용이다.
            "segs": tuple(dict.fromkeys(e["seg_id"] for e in edges)),
            # 실제로 지나간 조각(키)과 진행 방향(u→v)의 순서. '거리 기준과 동일 경로' 판정은
            # 이것으로 한다. `segs` 로 비교하면 같은 부모의 다른 조각이나 반대 방향을 지난
            # 다른 경로가 같은 경로로 집계된다(2026-10-20 검토 · 110m 노랑 100m ↔ 170m 노랑 10m).
            "path_signature": tuple((d["seg_id"], key, u, v)
                                    for (u, v), (key, d, _) in zip(hops, picked, strict=True)),
            # 경로 위 어떤 노드든 같은 점수의 다른 선행 노드가 있거나,
            # 지나는 노드쌍의 병렬 조각이 같은 비용이면 동점이다.
            "tie": any(len(pred.get(n, ())) > 1 for n in path[1:]) or any(t2 for _, _, t2 in picked),
        }
    return out


def reachable_without(P, source, statuses: set[str]) -> set:
    import networkx as nx

    Q = P.copy()
    Q.remove_edges_from([(u, v, key) for u, v, key, d in P.edges(keys=True, data=True)
                         if d["status"] in statuses])
    return set(nx.node_connected_component(Q, source)) if source in Q else set()


def classify(base: dict, t, no_yellow: set, no_gray: set) -> dict:
    has_y = base["yellow_m"] > 0
    has_g = base["gray_m"] > 0
    return {
        "case": ("green_only" if not (has_y or has_g)
                 else "yellow_alternative" if has_y and t in no_yellow
                 else "yellow_required" if has_y
                 else "gray_only"),
        "yellow_avoidable": has_y and t in no_yellow,
        "yellow_required": has_y and t not in no_yellow,
        "gray_avoidable": has_g and t in no_gray,
        "gray_required": has_g and t not in no_gray,
    }


PAIR_FIELDS = (
    "station", "target", "candidate", "weights",
    "case", "yellow_avoidable", "yellow_required", "gray_avoidable", "gray_required",
    "reached", "score", "length_m", "extra_m", "extra_pct", "green_m", "yellow_m", "gray_m",
    "same_as_distance", "tie", "n_segs",
)


def compare(P, H, station_xy: dict, cands: list[Candidate]):
    """OD 쌍 × 후보 행. 거리 기준이 못 가는 노드는 어느 후보도 못 간다(빨강만 제외).

    `station_xy` 는 {이름: (x, y)} (그래프 CRS). 센터마다 `attach_point()` 로 붙이고
    경로를 낸 뒤 `detach_point()` 로 뗀다 — 다른 센터의 임시 노드가 그래프에
    남아 있으면 그 노드를 경유하는 경로가 원래 간선과 같은 길이라 허위 동점이 된다.
    반환 (rows, unreachable, attached). rows 의 키는 `PAIR_FIELDS` 순서이고,
    센터가 모두 출발 불가면 rows 는 빈 목록이다 — 그것도 정상 결과다.
    """
    assert any(c.name == BASELINE for c in cands), "거리 기준 후보가 없다"
    rows = []
    unreachable = {}
    attached = {}
    n_targets = sum(1 for n in P.nodes if not P.nodes[n].get("station"))
    for sname, xy in station_xy.items():
        at = attach_point(P, H, sname, xy)
        attached[sname] = at
        s = at["node"]
        if s is None:
            # 최근접 도로 선이 차단이다. 출발 불가이며 OD 쌍이 없다 — 분모에서 빼지 않고 기록한다.
            unreachable[sname] = n_targets
            continue
        tables = {c.name: route_table(P, s, c) for c in cands}
        base = {t: b for t, b in tables[BASELINE].items() if not P.nodes[t].get("station")}
        no_yellow = reachable_without(P, s, {"yellow"})
        no_gray = reachable_without(P, s, {"gray"})
        # 출발점이 임시 노드가 아니라 도로 노드이면 자기 자신은 도착지가 아니다.
        unreachable[sname] = n_targets - len(base) - (0 if at["temporary"] else 1)
        detach_point(P, at)
        for t, b in base.items():
            cls = classify(b, t, no_yellow, no_gray)
            for c in cands:
                r = tables[c.name].get(t)
                x, y = P.nodes[t]["xy"]
                row = {"station": sname, "target": f"{x:.1f},{y:.1f}",
                       "candidate": c.name, "weights": c.label, **cls,
                       "reached": r is not None}
                if r is None:
                    row.update({"score": None, "length_m": None, "extra_m": None, "extra_pct": None,
                                "green_m": None, "yellow_m": None, "gray_m": None,
                                "same_as_distance": False, "tie": False, "n_segs": 0})
                else:
                    extra = r["length_m"] - b["length_m"]
                    row.update({"score": r["score"], "length_m": r["length_m"],
                                "extra_m": extra,
                                "extra_pct": extra / b["length_m"] * 100 if b["length_m"] else 0.0,
                                "green_m": r["green_m"], "yellow_m": r["yellow_m"], "gray_m": r["gray_m"],
                                "same_as_distance": r["path_signature"] == b["path_signature"],
                                "tie": r["tie"],
                                "n_segs": len(r["segs"])})
                assert tuple(row) == PAIR_FIELDS
                rows.append(row)
    return rows, unreachable, attached


# ── 집계 ────────────────────────────────────────────────────────

GROUPS = (
    ("all", lambda r: True),
    ("green_only", lambda r: r["case"] == "green_only"),
    ("yellow_alternative", lambda r: r["yellow_avoidable"]),
    ("yellow_required", lambda r: r["yellow_required"]),
    ("gray_avoidable", lambda r: r["gray_avoidable"]),
    ("gray_required", lambda r: r["gray_required"]),
)


def _pct(a, b):
    return a / b * 100 if b else 0.0


def _q(values, q):
    if not values:
        return 0.0
    vs = sorted(values)
    k = (len(vs) - 1) * q
    lo, hi = math.floor(k), math.ceil(k)
    return vs[lo] if lo == hi else vs[lo] + (vs[hi] - vs[lo]) * (k - lo)


SUMMARY_FIELDS = (
    "group", "candidate", "weights", "n_pairs", "n_reached", "n_same_as_distance",
    "extra_m_mean", "extra_m_median", "extra_m_p90", "extra_m_max", "extra_pct_mean",
    "yellow_m_distance", "yellow_m_candidate", "n_yellow_free",
    "gray_m_distance", "gray_m_candidate", "n_gray_free", "n_with_gray", "n_ties",
)


def summarize(rows: list[dict], cands: list[Candidate]) -> list[dict]:
    """그룹 × 후보 행. rows 가 비어도(센터 전부 출발 불가) 모든 그룹·후보 행을 0 으로 낸다."""
    by_group_cand = defaultdict(list)
    base_rows = {}
    for r in rows:
        if r["candidate"] == BASELINE:
            base_rows[(r["station"], r["target"])] = r
    for r in rows:
        for gname, pred in GROUPS:
            if pred(r):
                by_group_cand[(gname, r["candidate"])].append(r)
    out = []
    for gname, _ in GROUPS:
        for c in cands:
            rs = by_group_cand.get((gname, c.name), [])
            n = len(rs)
            reached = [r for r in rs if r["reached"]]
            extras = [r["extra_m"] for r in reached]
            base_y = sum(base_rows[(r["station"], r["target"])]["yellow_m"] for r in reached)
            base_g = sum(base_rows[(r["station"], r["target"])]["gray_m"] for r in reached)
            out.append({
                "group": gname, "candidate": c.name, "weights": c.label,
                "n_pairs": n,
                "n_reached": len(reached),
                "n_same_as_distance": sum(1 for r in reached if r["same_as_distance"]),
                "extra_m_mean": statistics.fmean(extras) if extras else 0.0,
                "extra_m_median": statistics.median(extras) if extras else 0.0,
                "extra_m_p90": _q(extras, 0.9),
                "extra_m_max": max(extras) if extras else 0.0,
                "extra_pct_mean": statistics.fmean(r["extra_pct"] for r in reached) if reached else 0.0,
                "yellow_m_distance": base_y,
                "yellow_m_candidate": sum(r["yellow_m"] for r in reached),
                "n_yellow_free": sum(1 for r in reached if r["yellow_m"] == 0),
                "gray_m_distance": base_g,
                "gray_m_candidate": sum(r["gray_m"] for r in reached),
                "n_gray_free": sum(1 for r in reached if r["gray_m"] == 0),
                "n_with_gray": sum(1 for r in reached if r["gray_m"] > 0),
                "n_ties": sum(1 for r in reached if r["tie"]),
            })
            assert tuple(out[-1]) == SUMMARY_FIELDS
    return out


def markdown(summary: list[dict], cands: list[Candidate], meta: dict) -> str:
    lines = [f"# 경로 가중치 비교 — {meta['date']}", "",
             f"입력 `{meta['segments']}` (sha256 `{meta['segments_sha256'][:12]}`) · "
             f"회색 정의 `{meta['gray']}` · 차량 `{meta['vehicle']['kind']}` 전폭 {meta['vehicle']['width_m']}m · "
             f"필요폭(직선) {meta['required_width_m']}m", "",
             f"구간 {meta['n_segments']:,} · 경로 그래프 노드 {meta['n_nodes']:,} · 엣지 {meta['n_edges']:,} "
             f"(차단 제외 전 {meta['n_edges_all']:,}) · 상태 {meta['status_counts']}", "",
             "안전센터별 도달 노드 — " + " · ".join(
                 f"{k} {meta['n_nodes'] - v:,} (도달 불가 {v:,} · 접속 {meta['stations'][k]['seg_uid']} "
                 f"{meta['stations'][k]['status']} {meta['stations'][k]['access_m']}m"
                 + ("" if meta["stations"][k]["node"] is not None else " · 출발 불가")
                 + ")"
                 for k, v in meta["unreachable_nodes_by_station"].items()), "",
             *(["★ 센터가 모두 출발 불가다 — OD 쌍이 없고 아래 표는 전부 0 이다. 경로 없음도 결과다.", ""]
               if meta["n_pairs"] == 0 else []),
             "★ 조정 자료다. 독립 평가 자료가 아니며 경로 KPI 합격을 뜻하지 않는다. "
             "동점은 탐색 순서를 따르며 수만 센다.", ""]
    by = {(s["group"], s["candidate"]): s for s in summary}
    for gname, _ in GROUPS:
        n = by[(gname, BASELINE)]["n_pairs"]
        lines += [f"## {gname} — OD {n:,}쌍", "",
                  "| 후보 | 가중치 | 도달 | 거리기준과 동일 | 추가거리 평균 m | 중앙 | p90 | 최대 | 평균 % | "
                  "노랑 m 거리기준→후보 | 노랑 없음 | 회색 m 거리기준→후보 | 회색 없음 | 회색 포함 | 동점 |",
                  "|---|---|---:|---:|---:|---:|---:|---:|---:|---|---:|---|---:|---:|---:|"]
        for c in cands:
            s = by[(gname, c.name)]
            lines.append(
                f"| {c.name} | {c.label} | {s['n_reached']:,} | {s['n_same_as_distance']:,} "
                f"({_pct(s['n_same_as_distance'], s['n_reached']):.0f}%) | {s['extra_m_mean']:.1f} | "
                f"{s['extra_m_median']:.1f} | {s['extra_m_p90']:.1f} | {s['extra_m_max']:.1f} | "
                f"{s['extra_pct_mean']:.1f} | {s['yellow_m_distance']:,.0f}→{s['yellow_m_candidate']:,.0f} | "
                f"{s['n_yellow_free']:,} | {s['gray_m_distance']:,.0f}→{s['gray_m_candidate']:,.0f} | "
                f"{s['n_gray_free']:,} | {s['n_with_gray']:,} | {s['n_ties']:,} |")
        lines.append("")
    return "\n".join(lines)


# ── 실행 ────────────────────────────────────────────────────────

def run(segments: Path, out: Path, cands: list[Candidate], gray: str) -> dict:
    from firelane.seg import vehicle

    g = load_segments(segments)
    P, status_by_seg, H = build_graph(g, gray)
    rows, unreachable, attached = compare(P, H, station_coords(), cands)
    summary = summarize(rows, cands)
    spec = vehicle.spec()
    meta = {
        "date": datetime.now(KST).date().isoformat(),
        "generated_at": datetime.now(UTC).isoformat(timespec="seconds"),
        "purpose": "GitHub #242 가중치 비교 — 조정 자료. 독립 평가 자료가 아니다.",
        "segments": str(segments.relative_to(ROOT)) if segments.is_relative_to(ROOT) else str(segments),
        "segments_sha256": hashlib.sha256(segments.read_bytes()).hexdigest(),
        "gray": gray,
        "vehicle": {k: spec[k] for k in ("kind", "width_m", "clearance_m", "wheelbase_verified",
                                         "turn_radius_verified") if k in spec},
        "required_width_m": vehicle.required_width(None),
        "caution_margin_m": vehicle.CAUTION_MARGIN_M,
        "status_weight_canonical": vehicle.STATUS_WEIGHT,
        "candidates": {c.name: {s: ("inf" if math.isinf(v) else v) for s, v in c.weights.items()} for c in cands},
        "n_segments": len(g),
        "status_counts": dict(Counter(status_by_seg.values())),
        "n_nodes": sum(1 for n in P.nodes if not P.nodes[n].get("station")),
        "n_edges": H.number_of_edges() - sum(1 for _, _, d in H.edges(data=True) if d["blocked"]),
        "n_edges_all": H.number_of_edges(),
        "station_rule": ("웹 nearestOnRoad 와 같은 최근접 도로 선 투영·임시 분할(끝점이면 그 노드). "
                         "차단이면 출발 불가. 센터를 하나씩 붙였다 뗀다"),
        "stations": {k: {"node": None if v["node"] is None else str(v["node"]),
                         "access_m": v["access_m"], "seg_uid": v["seg_uid"], "status": v["status"],
                         "temporary": v["temporary"],
                         "xy": [round(c, 1) for c in v["point"]] if v["point"] else None}
                     for k, v in attached.items()},
        "unreachable_nodes_by_station": unreachable,
        "n_pairs": sum(1 for r in rows if r["candidate"] == BASELINE),
        "tie_rule": "미정 — networkx 선행 노드 순서·병렬 조각은 먼저 든 것. 동점 OD 수만 기록",
    }
    out.mkdir(parents=True, exist_ok=True)
    # 열 이름은 고정이다. 센터가 모두 출발 불가여서 rows 가 비어도 머리글만 있는 표를 낸다.
    with (out / "pairs.csv").open("w", encoding="utf-8-sig", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(PAIR_FIELDS))
        w.writeheader()
        w.writerows(rows)
    with (out / "summary.csv").open("w", encoding="utf-8-sig", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(SUMMARY_FIELDS))
        w.writeheader()
        w.writerows(summary)
    md = markdown(summary, cands, meta)
    (out / "summary.md").write_text(md + "\n", encoding="utf-8")
    (out / "run.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    return {"meta": meta, "summary": summary, "rows": rows, "markdown": md}


def main(argv=None) -> int:
    safe_stdout()
    ap = argparse.ArgumentParser(description=__doc__.split("════")[0])
    ap.add_argument("--segments", type=Path, default=ROOT / "web/data/segments.geojson")
    ap.add_argument("--weights", type=parse_weights, action="append",
                    help="초록,노랑,회색. 여러 번. 안 주면 기본 후보 목록")
    ap.add_argument("--gray", choices=GRAY_DEFINITIONS, default="width_missing")
    ap.add_argument("--out", type=Path, default=None)
    a = ap.parse_args(argv)
    out = a.out or ROOT / "data/interim" / f"route_weight_compare_{datetime.now(KST):%Y%m%d}" / a.gray
    cands = make_candidates(a.weights)
    result = run(a.segments, out, cands, a.gray)
    print(result["markdown"])
    print(f"→ {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
