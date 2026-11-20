#!/usr/bin/env python3
"""
segments.py — 도로구간을 노딩해 통과판정 세그먼트 그래프를 만든다.


IN    processed/{boundary_emd,road_link,road_rw,ngii_road,ngii1k,ngii1k_center,
              ngii1k_xsec,building,building_entrance,cctv,streetlight}_5186.gpkg
      processed/_manifest.json          ★ 계보 검사. 없으면 시작하지 않는다
      processed/seg_uid_map.csv         직전 실행 키. 유지율 산출용
      $FIRE_LANE_DATA/raw/safety/safety_fire_access_*.csv   외부 대조(선택)
OUT   processed/segments_5186.gpkg · segments.geojson · segments.schema.json
      processed/seg_uid_map.csv · nfa_compare.json · corridor_5186.gpkg
      processed/route_vehicle.csv   ★ publish 가 읽어 web 으로 낸다
      processed/scope_5186.gpkg     ★ 2026-09-04 신설. ortho·publish 가 읽는다
      processed/width_samples.csv · uncovered_units.json  (진단 덤프)
PARAM seg/params.py 가 정본. TRUCK=3.0 PARK=2.0 CCTV_RANGE=25.0 등

전제
  ingest.py 가 먼저 돌아야 한다. data/processed 의 road_link / road_rw /
  building / building_entrance / boundary_emd 를 입력으로 쓴다.

원칙
  1. 계산은 EPSG:5186. 표출만 4326. (ingest.py 와 동일)
  2. 동 경계로 clip 하지 않는다. clip 하면 그래프가 깨진다(연결요소 70개/최대 34%).
     buffer(GRAPH_BUFFER) 로 원본 형상을 유지한 채 넉넉히 담는다.
  3. 노딩은 unary_union 만으로 부족하다. T자 접합(끝점이 본선 '중간'에 접함)이
     밀리미터 단위로 벌어져 있어 위상이 안 생긴다. 끝점 투영 스냅이 필수.
       원본 40개 요소 / 93.3%  →  끝점투영 0.5m  6개 / 99.8%
  4. 폭 파라미터는 원본 도로구간(평균 76m)이 아니라 노딩 세그먼트(중앙 37m)
     기준으로 잡아야 한다. 절대값 필터를 그대로 옮기면 짧은 세그먼트가 전멸한다.

산출
  segments.geojson / segments_5186.gpkg / segments.schema.json
"""
from __future__ import annotations

import sys
from collections import Counter

import geopandas as gpd
import numpy as np
import shapely
from shapely.geometry import LineString, Point
from shapely.ops import nearest_points, unary_union
from shapely.strtree import STRtree

from firelane.field_width import FIELD_WIDTH_SRC, load_field_widths, override_width_result
from firelane.paths import PROCESSED

# ── 파라미터 · 순수 함수 ──────────────────────────────────────
# ★ 정본은 seg/ 다. 여기서 다시 정의하지 않는다(R3).
from firelane.seg import graph as seg_graph
from firelane.seg import report as seg_report
from firelane.seg.basisno import BasisIntervalIndex
from firelane.seg.cctv import CctvAssessor, team_cctv_points
from firelane.seg.centerline_addition import apply_approved_centerline_additions
from firelane.seg.centerline_correction import apply_approved_centerline_corrections
from firelane.seg.geom import _dirv, _join, _seal, verdict
from firelane.seg.params import (
    _DBG,
    DEBUG_SEG,
    DEBUG_XY,
    EMD_CD,
    MIN_SEG_LEN,
    NFA_RUN_M,
    NO_MERGE,
    PARK,
    SNAP_TOL,
    TRUCK,
    WMAX_CAP,
    XSEC_EXCL,
)
from firelane.seg.roadname import RoadNameIndex
from firelane.seg.scope import display_scope, judgment_scope
from firelane.seg.width import WidthEngine
from firelane.segkey import attach_seg_uid, make_seg_uid, save_uid_map, uid_retention

OUT = PROCESSED
CRS_M, CRS_W = "EPSG:5186", "EPSG:4326"


def _lineage_check():
    """계보 검사. 로직은 guards.py 정본. 여기서는 부르고 죽기만 한다."""
    from firelane.guards import CRITICAL, GuardFailure, lineage_check
    try:
        lineage_check(OUT)
    except GuardFailure as e:
        sys.exit(f"★ {e}")
    print(f"  계보 OK: {' · '.join(CRITICAL)}")


def load(key):
    return gpd.read_file(OUT / f"{key}_5186.gpkg").to_crs(CRS_M)


def endpoint_snap(lines, tol=SNAP_TOL):
    tree, out = STRtree(lines), []
    for i, ln in enumerate(lines):
        c = list(ln.coords)
        for idx in (0, -1):
            p, best, bd = Point(c[idx]), None, tol
            for j in tree.query(p.buffer(tol)):
                if j == i:
                    continue
                d = lines[j].distance(p)
                if 0 < d < bd:
                    bd, best = d, lines[j]
            if best is not None:
                q = nearest_points(best, p)[0]
                c[idx] = (q.x, q.y)
        out.append(LineString(c))
    return out


# ★ 표본 저장소. seg_uid → [{s, w, src, drop}]
#   판정과 무관하다. `width_samples.csv` 로만 나간다.
_SAMPLES: dict[str, list] = {}


def _write_route(g, *, out_path=None) -> None:
    """폭·내륜차를 반영한 2차 경로를 낸다.

    ★ 판정을 안 바꾼다. `segments.geojson` 에 컬럼을 더하지 않는다.
      `route_vehicle.csv` 로 따로 낸다 — golden 지문이 그대로다.

    ── 왜 2차인가 ───────────────────────────────────────────────
    `access_corridor()` 는 **폭 산출보다 먼저** 돈다(194줄 vs 435줄).
    그래서 `weight="length"` 밖에 못 쓴다. 그 결과가 `route_usage` 다.

    스키마는 정직하게 *"최단경로 사용횟수"* 라고 적혀 있다. 문제는 이름이
    "출동 경로" 로 읽힌다는 것이다. 2026-08-24 실측:

        route_usage > 0        579구간
          그중 blocked          41   ★ 폭 0.41m 를 70회 지나간다
          폭 3.0m 미만         168

    폭이 나온 뒤 다시 돌면 그것을 고칠 수 있다. 순서를 바꾸는 대신
    **한 번 더 돈다** — 경로 계산은 몇 초이고, 순서를 바꾸면 회랑 산정
    (표출 스코프)이 폭에 의존하게 되어 계보가 꼬인다.

    ── 왜 Dijkstra 인가 ────────────────────────────────────────
    목적지가 다수다(119안전센터 2곳 → 모든 노드). `single_source_dijkstra`
    가 한 번에 전부 낸다. A* 는 휴리스틱으로 탐색을 줄이지만 그 이점은
    **목적지가 하나일 때** 나온다 — 목적지마다 다시 돌아야 한다.

    네비게이션 앱은 출발 1 → 도착 1 이므로 그쪽은 A* 가 맞다.
    같은 `vehicle.edge_cost` 를 쓰므로 코드가 갈리지 않는다.
    """
    import csv
    import math
    from collections import Counter

    import networkx as nx

    from firelane.seg import vehicle

    try:
        # 제원이 대장에 없으면 여기서 죽는다. 경로만 건너뛰고 나머지는 낸다.
        vehicle.spec()
    except vehicle.SpecMissing as e:
        print(f"  차량 경로 생략 — {e}".split("\n")[0])
        return

    BIG = 1e7                      # inf 대체. 실제 거리 총합보다 크다

    # ★ 2026-08-24 정정. 처음엔 끝점을 `round(x / 0.5)` 격자로 묶었다.
    #   **0.02m 차이로 노드가 갈린다** — 10.24 는 격자 20, 10.26 은 21 이다.
    #   그래서 폭 15~18m 대로가 "도달 불가" 로 나왔다.
    #
    #   `graph.py` 는 같은 문제를 union-find 로 푼다(§4 노드 접합).
    #   경계가 없으므로 0.02m 차이가 노드를 가르지 않는다. 같은 방식을 쓴다.
    #   **두 곳이 다른 규칙으로 노드를 묶으면 그래프가 두 개가 된다.**
    from shapely.strtree import STRtree

    from firelane.seg.params import NODE_TOL
    from firelane.seg.route_parts import split_route_parts

    rows = list(g.itertuples())
    _ends = []
    for part in split_route_parts(r.geometry for r in rows):
        co = list(part.geometry.coords)
        _ends.append((rows[part.parent_index], co[0], co[-1], part.length_fraction))

    _pts = [Point(q) for _, a, b, _ in _ends for q in (a, b)]
    _tree = STRtree(_pts)
    _par = list(range(len(_pts)))

    def _find(i):
        while _par[i] != i:
            _par[i] = _par[_par[i]]
            i = _par[i]
        return i

    for i, pt in enumerate(_pts):
        for j in _tree.query(pt.buffer(NODE_TOL)):
            j = int(j)
            if j != i and _pts[i].distance(_pts[j]) <= NODE_TOL:
                ri, rj = _find(i), _find(j)
                if ri != rj:
                    _par[max(ri, rj)] = min(ri, rj)

    H = nx.Graph()
    meta = {}
    for r in rows:
        # 나뉜 조각을 따로 판정하면 원래 급커브·좁은 구간이 통과로 바뀔 수 있다.
        # 부모의 폭·전체 길이·곡률로 비용을 한 번만 평가하고 부분 길이로 배분한다.
        w = getattr(r, "width_min_m", None)
        w = None if w is None or (isinstance(w, float) and w != w) else float(w)
        c = vehicle.edge_cost(float(r.length_m), w, r.verdict, _curvature(r.geometry))
        meta[r.seg_id] = {"cost": BIG if c == math.inf else c,
                          "blocked": c == math.inf, "nodes": set()}
    for k, (r, _a, _b, fraction) in enumerate(_ends):
        a, b = _find(2 * k), _find(2 * k + 1)
        parent = meta[r.seg_id]
        parent["nodes"].update((a, b))
        if a == b:
            continue
        d = {"cost": parent["cost"] * fraction, "blocked": parent["blocked"],
             "seg_id": r.seg_id, "length": float(r.length_m) * fraction}
        prev = H.get_edge_data(a, b)
        # 차단 표식 BIG도 부분 길이로 줄어든다. 그 수치가 낮더라도 허용된
        # 병렬 도로를 밀어내면 안 된다: 차단 여부를 먼저, 같은 상태에서 비용을 비교한다.
        if prev is None or (d["blocked"], d["cost"]) < (prev["blocked"], prev["cost"]):
            H.add_edge(a, b, **d)

    # ★ 2026-08-24 정정. 처음엔 막힌 엣지에 `BIG` 을 주고 그래프에 남겼다.
    #   그러면 **다른 길이 없을 때 Dijkstra 가 그것을 쓴다.**
    #   통행 불가 416 인데 경로에 996구간이 쓰인다는 결과가 나왔고,
    #   그것은 "막힌 길로라도 도달" 이라 답이 아니다.
    #
    #   막힌 엣지를 **빼고** 돈다. 도달하지 못하면 그것이 사실이다 —
    #   `unknown` 을 회색으로 남기는 것과 같은 규칙이다.
    P = H.copy()
    P.remove_edges_from([(u, v) for u, v, d in H.edges(data=True) if d["blocked"]])

    nodes = list(P.nodes)
    if not nodes:
        return
    import numpy as np
    # 노드 대표 좌표 — union-find 그룹의 첫 점을 쓴다
    _rep = {}
    for i2, pt2 in enumerate(_pts):
        _rep.setdefault(_find(i2), (pt2.x, pt2.y))
    npts = np.array([_rep[n] for n in nodes], dtype=float)
    use = Counter()
    reach = set()
    for lon, lat in seg_graph.STATIONS.values():
        pt = gpd.GeoSeries([Point(lon, lat)], crs=CRS_W).to_crs(CRS_M).iloc[0]
        i = int(np.argmin((npts[:, 0] - pt.x) ** 2 + (npts[:, 1] - pt.y) ** 2))
        s = nodes[i]
        paths = nx.single_source_dijkstra_path(P, s, weight="cost")
        reach |= set(paths)
        for pp in paths.values():
            # 경로가 같은 부모의 여러 조각을 지나도 사용 횟수는 한 번만 센다.
            use.update({P.edges[u2, v2]["seg_id"]
                        for u2, v2 in zip(pp, pp[1:], strict=False)})

    dst = out_path if out_path is not None else PROCESSED / "route_vehicle.csv"
    n_blk = sum(1 for d in meta.values() if d["blocked"])
    with dst.open("w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(["seg_uid", "seg_id", "route_vehicle", "cost",
                    "passable", "reachable"])
        for r in g.itertuples():
            d = meta.get(r.seg_id)
            if d is None:
                continue
            # 부모 양끝뿐 아니라 모든 경로 조각 끝점이 도달 가능해야 한다.
            rc = int(bool(d["nodes"]) and d["nodes"] <= reach)
            w.writerow([r.seg_uid, r.seg_id, use.get(r.seg_id, 0),
                        round(d["cost"], 1), 0 if d["blocked"] else 1, rc])
    n_reach = sum(1 for r in g.itertuples()
                  if (d := meta.get(r.seg_id)) and d["nodes"] and d["nodes"] <= reach)
    tot = len(meta)
    print(f"  차량 경로 — 통행 불가 {n_blk:,}/{tot:,} · "
          f"안전센터에서 도달 {n_reach:,} ({n_reach / tot * 100:.0f}%) · "
          f"경로에 쓰인 구간 {sum(1 for v in use.values() if v):,} → {dst.name}")
    if n_reach < tot:
        print(f"    ★ 도달 불가 {tot - n_reach:,}구간 — 막힌 길을 빼면 끊긴다")


def _curvature(geom):
    """최소 곡률반경(m). 직선이면 None.

    ★ 양쪽 변이 5m 이상인 꺾임만 본다. 짧은 변 사이의 각은 도로 곡률이
      아니라 노딩(0.5m 접합)이 만든 정점 배치 노이즈다. 필터 없이 쟀다가
      `R=0.2m` 가 나왔다(2026-08-23).
    """
    import math
    co = list(geom.coords) if geom.geom_type == "LineString" \
        else list(max(geom.geoms, key=lambda q: q.length).coords)
    best = None
    for i in range(1, len(co) - 1):
        (x0, y0), (x1, y1), (x2, y2) = co[i - 1], co[i], co[i + 1]
        a = math.dist((x0, y0), (x1, y1))
        b = math.dist((x1, y1), (x2, y2))
        if a < 5.0 or b < 5.0:
            continue
        c = math.dist((x0, y0), (x2, y2))
        s = abs((x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0)) / 2
        if s < 1e-9:
            continue
        r = a * b * c / (4 * s)
        best = r if best is None else min(best, r)
    return best


def _write_samples(g) -> None:
    """폭 표본을 CSV 로 남긴다.

    ★ 판정에 안 쓴다. 산출물 컬럼도 안 더한다. golden 지문이 그대로다.

    ── 왜 남기나 ────────────────────────────────────────────────
    `widths()` 가 표본 배열을 만들고 `min` 만 뽑아 버렸다. 그래서 `w(s)` 를
    **함수로** 다룰 수 없었다.

    `min` 은 최악의 통계량이다 — 표본 하나가 틀리면 판정이 뒤집힌다.
    커버율 0.056 구간에서 `wmin 10.51m` 가 나온 것이 그 예다.

    배열이 있으면 이런 것들이 열린다.

        μ{s : w(s) < TRUCK}   막힌 **길이**. 이상치 하나에 안 무너진다
        opening(L_car)        차 길이만큼 연속으로 이어지는 폭
                              소방펌프차 8m — 병목 0.5m 는 노이즈일 수 있다
        w(s) 분포             커버율보다 정확한 신뢰도

    ★ 결측도 남긴다. 커버율은 **몇 개**가 비었는지만 주고 **어디가**
      비었는지는 못 준다. `drop` 컬럼이 그것을 준다
      (`xsec` = 교차부 제외 · 그 외 = measure 실패 사유).
    """
    import csv

    if not _SAMPLES:
        return
    dst = PROCESSED / "width_samples.csv"
    # seg_id(DM00001) → seg_uid. 후자가 실행 간 유지되는 키다(결정 72).
    uid_of = dict(zip(g.seg_id, g.seg_uid, strict=True)) if "seg_uid" in g else {}
    n = ok = 0
    with dst.open("w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(["seg_uid", "seg_id", "s_m", "w_m", "src", "drop"])
        for sid, rows in _SAMPLES.items():
            su = uid_of.get(sid)
            if su is None:
                continue                      # 병합으로 사라진 단위
            for r in rows:
                w.writerow([su, sid, r["s"], "" if r["w"] is None else r["w"],
                            r["src"] or "", r["drop"] or ""])
                n += 1
                ok += r["w"] is not None
    # ★ 쓴 것만 센다. 처음엔 `_SAMPLES` 전체를 세서 `0행 (19,393 유효 ·
    #   -19,393 결측)` 이 나왔다 — **음수가 나온 순간 알아챘어야 했다.**
    print(f"  폭 표본 {n:,}행 ({ok:,} 유효 · {n - ok:,} 결측) · "
          f"구간 {len(uid_of):,} → {dst.name}")


def _write_scope(poly, corridors, stations) -> None:
    """표출 스코프를 `processed/scope_5186.gpkg` 로 낸다.

    ★ 2026-09-04. 종전에는 `publish_web.main()` 이 계산했고 결과를
      `web/data/scope.geojson` 으로 냈다. 그런데 `ortho` 가 그것을
      읽는다 — STEPS 순서가 … → ortho → publish 라 **뒤 단계 산출을
      앞 단계가 읽고 있었다.** 늘 지난 실행의 스코프로 정사영상을
      구웠고, 스코프가 바뀌면 한 실행 늦게 따라왔다.

    ★ 재료 셋이 전부 이 시점에 있다 —
        poly                   boundary_emd (ingest · 호출자가 준다)
        corridor_5186.gpkg     seg/graph.py:145 가 방금 냈다
        fire_station.geojson   ingest
      그래서 여기로 옮기면 순방향이 된다.

    ★ **기하는 그대로다.** 같은 순서로 같은 연산을 하고 저장 위치만
      앞당긴다. publish 는 이 파일을 읽어 4326 으로 돌려 mask ·
      mask_soft 를 만든다 — 변환 단계를 종전과 똑같이 유지해야
      golden 의 L3 기하 동일이 유지된다.

    IN    processed/corridor_5186.gpkg · processed/fire_station.geojson
    OUT   processed/scope_5186.gpkg
    """
    # 판정과 같은 실행의 회랑·안전센터를 쓴다. 지난 회랑 파일을 다시 읽지 않는다.
    scope = display_scope(poly, corridors, stations)

    dst = PROCESSED / "scope_5186.gpkg"
    gpd.GeoDataFrame(geometry=[scope], crs=5186).to_file(
        dst, driver="GPKG", layer="scope")
    print(f"스코프 {scope.area / 1e6:.3f}km2 -> {dst.name}")


def requires_width_review(result):
    """측정 불가 단면을 명목폭이나 이웃 폭으로 채우지 않는다."""
    review_reasons = {"cross_section_intersection", "excluded_surface_alignment"}
    return result[0] is None and (
        result[5] in review_reasons
        or any(row.get("drop") in review_reasons for row in result[6][2])
    )


def classify_width_result(geometry, result, road_name, road_bt, cctv_assessor):
    """생산과 읽기 전용 폭 검수에서 같은 정적 판정·CCTV 후처리를 쓴다.

    교차부를 관통한 단면과 제외면 정렬 실패는 폭의 증거가 아니다.
    이 경우 명목폭 단독으로 blocked를 만들거나 fragment로 흡수하지 않는다.
    공개 사유 어휘는 기존 unknown/width를 유지하고 상세 원인은 표본에 둔다.
    """
    wmin, wmax, _, _, _, _, (_, _, _, nreg) = result
    assessment = cctv_assessor.assess(geometry, road_name)
    reason = None
    if requires_width_review(result):
        value, reason = "unknown", "width"
    else:
        value = verdict(wmin, wmax, nreg)
        if geometry.length < MIN_SEG_LEN and wmin is None:
            value = "fragment"
        if (wmax is None and (wmin is None or wmin < TRUCK)
                and road_bt is not None and road_bt < TRUCK):
            value = "blocked"
        if value == "needs_cv" and not assessment.feasible:
            if assessment.exclusion_reason:
                reason = assessment.exclusion_reason
            elif wmin is None:
                reason = "width"
            elif wmin >= TRUCK + 2 * PARK:
                reason = "no_cctv_single"
            elif wmin < TRUCK:
                reason = ("no_cctv_narrow" if road_bt is not None and road_bt < TRUCK
                          else "no_cctv_thin")
            else:
                reason = "no_cctv_band"
            value = "unknown"
        elif value == "unknown":
            reason = "width"
    return dict(verdict=value, unknown_reason=reason,
                cctv_dist_m=assessment.distance_m, cv_feasible=bool(assessment.feasible))


def main():
    emd = load("boundary_emd")
    poly = shapely.make_valid(emd.loc[emd.EMD_CD == EMD_CD, "geometry"].iloc[0])
    _lineage_check()
    road = load("road_link")
    ngii_center = load("ngii1k_center")
    road, centerline_reports = apply_approved_centerline_corrections(road, ngii_center)
    for report in centerline_reports:
        trims = " · ".join(
            f"RDS {rds} -{length:.3f}m" for rds, length in report.trimmed_branches_m
        )
        print(
            f"  중심선 보정 {report.correction_id}: RDS {report.target_rds_man_no} "
            f"{report.source_length_m:.3f}→{report.corrected_length_m:.3f}m · {trims}"
        )
    rw   = load("road_rw")
    # 가로등. 지번 단위 회로 대표점이라 개별 폴 위치가 아니다.
    # 마커 표현은 streetlight.py 가 담당한다(group-by + count, 반경 50m 원).
    # 여기서는 구간 피처 light_count 로만 쓴다. MASTER §6 (2026-08-14 개정)
    # ★ 정본은 processed 다. RAW 를 직접 읽지 않는다.
    #   RAW 를 읽으면 ingest(1786, 스코프 필터 후)와 여기(3805, 전체)가
    #   서로 다른 값을 쓰게 된다. 실제로 그랬다. (2026-08-14)
    _lp = [str(OUT / "streetlight_5186.gpkg")] if (OUT / "streetlight_5186.gpkg").exists() else []
    _light = None
    if _lp:
        _light = gpd.read_file(_lp[0]).to_crs(CRS_M)
        print(f"  가로등 {len(_light)}등 (processed 정본)")
    else:
        # ★ 조용히 넘기지 않는다. 없으면 light_count 가 전 구간 0 이 되는데
        #   파이프라인은 OK 를 찍는다. 2026-08-14 에 실제로 겪었다.
        print("  ! streetlight_5186.gpkg 없음 — light_count 가 전부 0 이 된다")

    ngii = load("ngii_road")
    # 1:1,000 수치지형도 도로경계(도엽 20장 병합). 폭 산출 주 소스.
    try:
        ngii1k = load("ngii1k")
    except Exception:
        ngii1k = None
        print("  ! ngii1k_5186.gpkg 없음 — 1:5,000 으로 대체")       # 결정 63: 폭 주 소스(수치지도 도로경계면)
    bld  = load("building")
    ent  = load("building_entrance")

    sidewalks = load("ngii1k_walk")
    road, addition_reports = apply_approved_centerline_additions(
        road, ngii_center, bld, non_vehicle=sidewalks,
    )
    for report in addition_reports:
        print(f"  누락 중심선 편입 {report.addition_id}: {report.connected_length_m:.3f}m")

    G, _dups = seg_graph.build_graph(road, poly, endpoint_snap)

    corr, use = seg_graph.access_corridor(G, ent, poly, out_dir=OUT)

    # CCTV 유효 범위. needs_cv 구간이 이 안에 없으면 영상판정 자체가 불가능하다.
    cctv = gpd.read_file(OUT/"cctv_5186.gpkg").to_crs(CRS_M)
    # 팀 추가 지점도 공공 CCTV와 같은 25m 기준으로 센다(DECISIONS §454). 공공 대장 발행에는 넣지 않는다.
    cctv_u = unary_union([*cctv.geometry, *team_cctv_points(crs=CRS_M)])
    cctv_assessor = CctvAssessor(cctv_u)

    corridors = [c["geometry"] for c in corr]
    stations = gpd.read_file(PROCESSED / "fire_station.geojson").to_crs(CRS_M)
    keep = judgment_scope(poly, corridors, stations.geometry)

    # 결정 63 — 폭 주 소스 = 수치지도 도로경계면(NF_A_A01000), 폴백 = 실폭도로.
    # 두 소스는 경쟁이 아니라 상보 관계다. 수치지도는 넓은 길을 정확히 그리지만
    # 보행자 통로급 최협소 골목을 도로면으로 아예 그리지 않는다(표본 100 중 커버 70).
    # 나머지를 실폭도로가 메운다.
    _clip = keep.buffer(20)      # 동명동·회랑·안전센터 판정 범위의 폭 자료를 담는다

    ngii1k_u = (_seal(ngii1k[ngii1k.intersects(_clip)].geometry)
                if ngii1k is not None and len(ngii1k) else None)
    ngii_u = _seal(ngii[ngii.intersects(_clip)].geometry)
    rw_u   = _seal(rw[rw.intersects(_clip)].geometry)
    # 건물 기반 담~담 폭도 안전센터 주변에서 계산한다. 법선 탐색 거리만큼 확보한다.
    bld_u = unary_union([shapely.make_valid(g)
                         for g in bld[bld.intersects(keep.buffer(WMAX_CAP))].geometry])
    deg = Counter()
    for a, b in G.edges():
        deg[a] += 1; deg[b] += 1
    xn = unary_union([Point(p) for p, d in deg.items() if d >= 3])

    # ── 교차부 형상 (A0080000 평면교차점) ─────────────────────
    # 종전에는 노드에서 XSEC_EXCL(5.0m) 이내를 일괄 제외했다. 눈대중 반경이라
    # 양쪽으로 틀렸다 — 실제 교차부 등가반경은 중앙 3.2m · p90 7.5m 라
    # 작은 교차부에서는 과하게 도려내 표본을 죽이고, 큰 교차부에서는 부족해
    # 오염이 샜다. 동명로25번길 t=29·31(끝에서 5.1m)이 후자다.
    # NGII 가 실제 교차부 폴리곤을 준다(스코프 내 696건, 구간의 79%를 덮는다).
    # 폴리곤이 없는 교차로는 기존 반경 방식으로 폴백한다.
    _xp = OUT / "ngii1k_xsec_5186.gpkg"
    xsec_poly = None
    if _xp.exists():
        try:
            _xg = gpd.read_file(_xp, layer="ngii1k_xsec").to_crs(CRS_M)
            xsec_poly = unary_union(_xg.geometry.buffer(0))
            print(f"  교차부 폴리곤 {len(_xg)}건 적용")
        except Exception as _e:
            print(f"  ! 교차부 폴리곤 로드 실패 — 반경 {XSEC_EXCL}m 폴백: {_e}")
    else:
        # 조용히 넘기지 않는다. 없으면 판정 기준이 달라진다.
        print(f"  ! ngii1k_xsec_5186.gpkg 없음 — 반경 {XSEC_EXCL}m 폴백")

    # ── 폭 산출 엔진 ─────────────────────────────────────────
    # 폭 소스 3종 + 건물 + 교차부. 실행 내내 불변이므로 한 번 묶는다.
    _wx = WidthEngine(ngii1k_u, ngii_u, rw_u, bld_u, xn, xsec_poly,
                      supplemental_sidewalks=unary_union(sidewalks.geometry.buffer(0)))
    widths = _wx.widths




    # 동명동·접근회랑·안전센터 주변에서 같은 폭 소스와 판정 규칙을 사용한다.
    # 도로명. 노딩하면 원본 속성이 끊기므로 중점 최근접으로 되붙인다.
    # seg_id(DM00001)만 보이면 사람이 어느 골목인지 알 수 없다.
    _rnx = RoadNameIndex.from_gdf(road)
    # 기초구간 — 도로명주소법 기초번호 정본. 없으면 도로명만 라벨로 쓴다.
    _bnx = None
    try:
        _intrvl = gpd.read_file(PROCESSED / "road_intrvl.geojson")
        if road.crs is not None and _intrvl.crs != road.crs:
            _intrvl = _intrvl.to_crs(road.crs)
        _bnx = BasisIntervalIndex.from_gdf(_intrvl)
        print(f"[기초번호] 기초구간 {len(_intrvl)}개")
    except Exception as _e:                                   # noqa: BLE001
        print(f"[기초번호] 기초구간을 못 읽었다 — seg_label 은 도로명만: {_e}")


    if _dups:
        print(f"\n[병렬 엣지 {len(_dups)}] 같은 노드쌍에 두 형상 — 긴 쪽을 버렸다")
        print("  남긴길이  버린길이   비  위치도로")
        _bad = 0
        for _kl, _ll, _c in sorted(_dups, key=lambda x: -x[1]/max(x[0], 1e-9)):
            _r = (_kl and _ll / _kl) or 0
            _nm = _rnx.nearest(_c, 15.0)
            if _r > 1.5:
                _bad += 1
            print(f"  {_kl:8.1f}  {_ll:8.1f}  {_r:5.2f}  {_nm or '(미매칭)'}"
                  + ("   ← 별개 경로 의심" if _r > 1.5 else ""))
        print(f"  길이비 1.5 초과 {_bad}건" +
              ("  ★ 병렬 처리 방식 재검토 필요" if _bad else "  — 중복 형상. 무해"))

    # ── 산출 단위 구성 (B2) ──────────────────────────────────
    # 그래프 G 는 라우팅·교차로 노드(xn) 정본이므로 손대지 않는다.
    # 산출 단위만 묶는다. 도로 B 는 교차로 노드에 그대로 붙어 있고
    # 연결성·최단경로가 변하지 않는다.
    #
    # 교차로 안에만 존재하는 조각은 제자리에서 폭을 잴 수 없다. 기하학적으로
    # 정의되지 않는다 — 법선이 교차하는 도로를 따라 길이 방향으로 달려서
    # 폭이 아니라 "옆 도로가 얼마나 뻗어 있나"를 잰다(제봉로 3.3m 구간에서 55m).
    # 그래서 값을 빌려오는 대신 독립 피처로 두지 않는다. 동일선상 이웃과
    # 하나의 산출 단위로 묶고, 그 단위 위에서 XSEC_EXCL 을 유지한 채 정규 측정한다.
    # wmin 이 표본 최솟값인 것은 나머지 세그먼트도 마찬가지다. 파편만 예외였다.
    COLLIN_DEG  = 30.0     # 동일선상 판정. 이 각을 넘으면 다른 도로다
    MERGE_PASS  = 4        # 짧은 것끼리 연쇄로 붙는 경우 대비

    units, node2u = {}, {}
    for i, (a, b, d) in enumerate(G.edges(data=True)):
        units[i] = {"geom": d["geom"], "ends": [a, b], "n": 1,
                    "why": None, "usage": use.get(frozenset((a, b)), 0)}
        node2u.setdefault(a, set()).add(i)
        node2u.setdefault(b, set()).add(i)
    # 산출 범위 밖 단위는 재지 않는다. 병합 상대로만 쓰이고, 흡수되면 재측정된다.
    _ink = {uid for uid, u in units.items() if u["geom"].intersects(keep)}

    # ── 공간 커버리지 (R10) ──────────────────────────────────
    # ★ 건수·컬럼·CRS·인코딩이 전부 맞아도 공간이 안 맞을 수 있다.
    #   2026-08-18 V-WORLD 동구 SHP 판은 계약 검사를 전부 통과하면서
    #   스코프의 69%(755/1091)를 안 덮었다. 폭이 조용히 폴백으로 밀리고
    #   silpok 이 84 → 203 으로 늘었는데, 그것을 "소스가 줄었다"로 오독해
    #   문서까지 고쳤다가 다음 날 되돌렸다. 여기서 먼저 죽는다.
    if ngii1k_u is not None:
        from firelane.guards import GuardFailure, coverage_check
        try:
            _cvr = coverage_check([units[uid]["geom"] for uid in _ink], [ngii1k_u],
                                  label="ngii1k 도로경계")
            print(f"  공간 커버리지 OK · 미커버 {_cvr:.1%}")
            # ★ 비율은 게이트고 목록은 작업 지시다. 둘 다 남긴다.
            #   2026-08-18 까지 비율만 찍혔고 아무도 어느 구간인지 묻지
            #   않았다. 같은 날 정사영상 대조로 중심선이 도로를 안 따라가는
            #   구간을 찾았는데, 이 검사가 이미 그것을 세고 있었다.
            #
            # ★ 여기서 seg_uid 는 못 쓴다. 그것은 노딩·병합이 끝난 뒤에
            #   붙는다. 대신 WGS84 중점 좌표를 낸다. 내부 단위 id 는
            #   저장소 밖에서 무의미하지만 좌표는 네이버지도·거리뷰에
            #   그대로 넣을 수 있다. 목록의 목적은 답사이지 추적이 아니다.
            from firelane.guards import uncovered_indices
            _ordered = sorted(_ink)
            _miss = uncovered_indices([units[uid]["geom"] for uid in _ordered],
                                      [ngii1k_u])
            if _miss:
                import json as _json

                import pyproj as _pyproj
                _to4326 = _pyproj.Transformer.from_crs(
                    "EPSG:5186", "EPSG:4326", always_xy=True).transform
                _rows = []
                for _i in _miss:
                    _g = units[_ordered[_i]]["geom"]
                    _pt = _g.interpolate(0.5, normalized=True)
                    _lon, _lat = _to4326(_pt.x, _pt.y)
                    _rows.append({"unit": _ordered[_i],
                                  "length_m": round(_g.length, 1),
                                  "lat": round(_lat, 6), "lon": round(_lon, 6)})
                _rows.sort(key=lambda r: -r["length_m"])
                print(f"    폴리곤 밖 {len(_rows)}구간 — 답사·재확인 대상"
                      f" (상위 10 · 전체는 uncovered_units.json)")
                for _r in _rows[:10]:
                    print(f"      {_r['length_m']:6.1f}m  "
                          f"{_r['lat']:.6f},{_r['lon']:.6f}")
                (PROCESSED / "uncovered_units.json").write_text(
                    _json.dumps(_rows, ensure_ascii=False, indent=1),
                    encoding="utf-8")
        except GuardFailure as _e:
            sys.exit(f"★ {_e}")

    W = {uid: widths(units[uid]["geom"]) for uid in _ink}
    _fail0 = sum(1 for v in W.values() if v[0] is None)
    print(f"  산출범위 단위 {len(_ink)} / 전체 {len(units)} · 폭 미산출 {_fail0}")



    _cos_lim = -np.cos(np.radians(COLLIN_DEG))
    _mrg = []
    for _pass in range(0 if NO_MERGE else MERGE_PASS):
        _todo = [uid for uid in list(units)
                 if uid in W and W[uid][0] is None and not requires_width_review(W[uid])]
        if not _todo:
            break
        _n_moved = 0
        for uid in _todo:
            if uid not in units:
                continue
            u = units[uid]
            best = None
            for nd in list(u["ends"]):
                du = _dirv(u["geom"], nd)
                if du is None:
                    continue
                for vid in list(node2u.get(nd, ())):
                    if vid == uid or vid not in units or nd not in units[vid]["ends"]:
                        continue
                    if vid in W and requires_width_review(W[vid]):
                        continue  # 검토할 단면을 이웃의 정상 폭에 흡수하지 않는다.
                    dv = _dirv(units[vid]["geom"], nd)
                    if dv is None:
                        continue
                    dot = du[0]*dv[0] + du[1]*dv[1]
                    if dot <= _cos_lim and (best is None or dot < best[0]):
                        best = (dot, vid, nd)
            if best is None:
                continue                      # 동일선상 이웃 없음. 병합하지 않는다
            _dot, vid, nd = best
            v = units[vid]
            gj = _join(u["geom"], v["geom"])
            if gj is None:
                continue
            ends = [e for e in u["ends"] + v["ends"] if e != nd]
            if len(ends) != 2:
                continue                      # 고리. 건드리지 않는다
            for n2 in set(u["ends"] + v["ends"]):
                node2u.get(n2, set()).discard(uid)
                node2u.get(n2, set()).discard(vid)
            for n2 in ends:
                node2u.setdefault(n2, set()).add(uid)
            _mrg.append((uid, W[uid][5], round(u["geom"].length, 1),
                         round(v["geom"].length, 1), round(np.degrees(np.arccos(
                             max(-1.0, min(1.0, -_dot))))), 1))
            u.update(geom=gj, ends=ends, n=u["n"]+v["n"],
                     why=u["why"] or W[uid][5],
                     usage=max(u["usage"], v["usage"]))
            del units[vid]; W.pop(vid, None)
            W[uid] = widths(gj)
            _n_moved += 1
        print(f"  병합 pass{_pass+1} · 대상 {len(_todo)} · 병합 {_n_moved}"
              f" · 남은 미산출 {sum(1 for x in W.values() if x[0] is None)}")
        if _n_moved == 0:
            break
    print(f"  산출단위 {G.number_of_edges()} → {len(units)}"
          f" · 폭 미산출 {_fail0} → {sum(1 for x in W.values() if x[0] is None)}")
    if _mrg:
        _ml = sorted(((units[u]['geom'].length, units[u]['n'], u)
                      for u, *_ in _mrg if u in units), reverse=True)[:10]
        print("  병합 후 최장 단위:",
              " ".join(f"{l:.0f}m({n})" for l, n, _ in _ml))

    # ★ 2026-10-22. 현장 실측 폭. 키는 attach_seg_uid 와 같은 make_seg_uid 로
    #   미리 계산해 폭이 판정에 들어가기 전에 바꾼다. 반영되지 않은 키는
    #   아래에서 멈춘다 — 실측값이 미아가 되면 다음 사람은 모른다.
    field_widths = load_field_widths()
    _field_applied: set[str] = set()
    rec = {}
    for i, (uid, u) in enumerate(sorted(units.items())):
        g, (a, b) = u["geom"], u["ends"]
        if not g.intersects(keep):
            continue
        sid = f"DM{i:05d}"
        if uid not in W:
            W[uid] = widths(g)          # 병합으로 범위 안에 들어온 단위
        wmin, wmax, fb, wsrc, wdis, wfail, (wcov, wnt, wrows, wneff) = W[uid]
        # ★ 2026-08-23. 표본을 버리지 않고 모은다. `w(s)` 를 함수로 다루려면
        #   `min` 이 아니라 배열이 필요하다. 판정에는 안 쓴다.
        # ★ 2026-08-23 정정. 처음엔 `_SAMPLES[uid]` 로 넣었다가 되돌렸다.
        #   `uid` 는 **노딩 단위 키**이고 `seg_uid` 는 병합이 끝난 뒤
        #   `attach_seg_uid()` 가 붙인다. 완전히 다른 키다.
        #   그래서 19,393개를 모으고 **0행을 썼다** — 필터가 전부 걸렀다.
        #   `sid`(DM00001)를 쓴다. 그것이 `rec` 의 키이자 `g.seg_id` 다.
        _SAMPLES[sid] = wrows
        _road_nm, _road_side, _road_bt = _rnx.match(g)
        _field_key = make_seg_uid(g, _road_nm)
        if _field_key in field_widths:
            W[uid] = override_width_result(W[uid], field_widths[_field_key])
            wmin, wmax, fb, wsrc, wdis, wfail, (wcov, wnt, wrows, wneff) = W[uid]
            _field_applied.add(_field_key)
        classification = classify_width_result(g, W[uid], _road_nm, _road_bt, cctv_assessor)
        v, reason = classification["verdict"], classification["unknown_reason"]
        d_cctv, cv_ok = classification["cctv_dist_m"], classification["cv_feasible"]

        rec[sid] = dict(seg_id=sid, width_min_m=wmin, width_max_m=wmax,
                        verdict=v, unknown_reason=reason,
                        cctv_dist_m=d_cctv, cv_feasible=bool(cv_ok),
                        width_verified=(wsrc == FIELD_WIDTH_SRC),
                        midpoint_fallback=fb, inherited=False,
                        width_src=wsrc,
                        width_disagree_m=wdis,
                        width_fail=wfail,          # ★ 진단용. 저장 전 drop
                        road_name=_road_nm, road_side=_road_side, road_bt_m=_road_bt,
                        seg_label=(_bnx.label(_road_nm, g) if _bnx else _road_nm),
                        light_count=(int(_light.intersects(g.buffer(50)).sum())
                                     if _light is not None else None),
                        in_emd=bool(g.intersects(poly)),
                        route_usage=u["usage"],
                        merged_n=u["n"], merge_why=u["why"],
                        cov_ngii1k=wcov["ngii1k"], cov_ngii=wcov["ngii"],
                        # ★ 2026-08-24. n_sample 의 뜻을 바로잡는다.
                        #
                        #   종전 n_sample = wnt(**시도** 표본 수)였다.
                        #
                        #   판단 근거는 verdict 의 규칙 자체다 — "근거
                        #   하나로 clear 를 주지 않는다". 그 규칙이 세야
                        #   하는 것은 **값이 나온** 표본이다. 시도만 하고
                        #   실패한 표본은 근거가 아니다. 따라서 그 수를
                        #   담는 필드가 n_sample 이어야 한다.
                        #
                        #   ★ 문서가 그렇게 적어서가 아니다. §17 은 코드가
                        #     정본이라 정한다. 실제로 문서는 하나가 틀려
                        #     있었고 그것은 고칠 대상이다 —
                        #       MASTER 1275  "시도한 표본 수"      틀렸다
                        #       MASTER 1296  "정규표본 수"         맞다
                        #       schema.json  "정규표본 수"         맞다
                        #     같은 문서가 두 번 다르게 적은 것이 이 버그를
                        #     5일간 가렸다. verdict(wmin, wmax, nreg) 의
                        #     파라미터 이름은 처음부터 nreg 였다.
                        #
                        #   시도 수는 버리지 않는다 — n_sample/n_try 가 곧
                        #   커버율이고 실측 우선순위 판단에 쓴다. 이름이
                        #   거짓인 필드를 남기면 같은 함정을 다시 판다.
                        cov_silpok=wcov["silpok"], n_sample=wneff,
                        n_try=wnt,
                        width_cov=(wcov.get(wsrc) if wsrc else None),
                        length_m=round(g.length, 1), _n=(a, b), geometry=g)

    _field_missing = sorted(set(field_widths) - _field_applied)
    if _field_missing:
        sys.exit("★ 실측 폭의 seg_uid 가 이번 산출 구간에 없다: " + ", ".join(_field_missing)
                 + " · data/field/width_measurements.csv 의 키와 노딩·도로명 매칭을 확인하라")
    if field_widths:
        print(f"  실측 폭 반영 {len(_field_applied)}구간 (width_src=field · width_verified=true)")

    bynode = {}
    for sid, r in rec.items():
        for n in r["_n"]:
            bynode.setdefault(n, []).append(sid)
    # 인접 상속은 하지 않는다. 교차로 파편의 이웃은 사방이라 어느 값을
    # 물려받아도 근거가 없다. 편차가 이웃 자체의 두 배였다(-2.00 vs -1.00).
    # 못 잰 것은 못 잰 것으로 둔다.

    cctv_assessor.validate_approved_matches()

    # 소방청 지정 기준의 "구간 100m 이상"은 세그먼트 단위가 아니라 연속 구간 단위다.
    # 같은 판정을 가진 인접 세그먼트를 이어붙여 연속 길이를 잰다.
    import networkx as _nx
    for target in ("blocked", "needs_cv"):
        sub = _nx.Graph()
        for sid, r in rec.items():
            if r["verdict"] == target:
                sub.add_edge(*r["_n"], sid=sid, length=r["length_m"])
        for comp in _nx.connected_components(sub):
            g2 = sub.subgraph(comp)
            run = sum(d["length"] for _, _, d in g2.edges(data=True))
            for _, _, d in g2.edges(data=True):
                rec[d["sid"]]["run_length_m"] = round(run, 1)
                rec[d["sid"]]["nfa_designated"] = bool(run >= NFA_RUN_M)
    # 인접에 폭 있는 세그먼트가 없어 상속에 실패한 파편은 unknown 으로 떨어뜨린다.
    # verdict 어휘에 fragment 는 없다.
    for r in rec.values():
        if r["verdict"] == "fragment":
            r["verdict"] = "unknown"
            r["unknown_reason"] = "width"
    for r in rec.values():
        r.setdefault("run_length_m", None)
        r.setdefault("nfa_designated", False)
        r.pop("_n")

    g = gpd.GeoDataFrame(list(rec.values()), crs=CRS_M)
    # ── seg_uid ──────────────────────────────────────────────
    # seg_id 는 실행 간 유지되지 않는다. 노딩 규칙이 바뀌면서 1266 → 1087 이
    # 되었을 때 번호가 전부 밀렸다. 실측값·관측점·영상판정 반환값·향후 DB PK 는
    # 전부 seg_uid 에 붙는다. seg_id 는 콘솔·디버그 표시용으로만 남긴다.
    g = attach_seg_uid(g)
    _ret = uid_retention(OUT / "seg_uid_map.csv", g)
    print(f"  seg_uid {g.seg_uid.nunique()}개 · 직전 실행 대비 유지율 {_ret:.1%}")
    if _ret < 0.90:
        print("  ! 유지율 90% 미만 — segkey 규칙 재검토 필요")
    save_uid_map(g, OUT / "seg_uid_map.csv")

    seg_report.nfa_compare(g)
    # ── 소스별 커버율 ────────────────────────────────────────
    seg_report.diagnostics(g)

    _dbg_ids = list(DEBUG_SEG)
    if DEBUG_XY:
        _x, _y = (float(v) for v in DEBUG_XY.split(",")[:2])
        _near = g.iloc[g.distance(Point(_x, _y)).values.argmin()]
        print(f"\n[덤프대상] ({_x:.0f},{_y:.0f}) 최근접 = {_near.seg_id} "
              f"{_near.road_name} {_near.length_m}m")
        _dbg_ids.append(_near.seg_id)
    for _sid in _dbg_ids:
        _row = g[g.seg_id == _sid]
        if not len(_row):
            print(f"\n[덤프] {_sid} 없음")
            continue
        _gg = _row.geometry.iloc[0]
        print(f"\n[덤프] {_sid} {_row.road_name.iloc[0]} "
              f"len={_row.length_m.iloc[0]}m merged={_row.merged_n.iloc[0]} "
              f"side={_row.road_side.iloc[0]} bt={_row.road_bt_m.iloc[0]}")
        _DBG["on"] = True
        _r = widths(_gg)
        _DBG["on"] = False
        print(f"  → wmin={_r[0]} wmax={_r[1]} src={_r[3]} fail={_r[5]} cov={_r[6]}")
    _write_samples(g)
    _write_route(g)
    from dataclasses import asdict

    seg_report.write_outputs(g, centerline_additions=[asdict(r) for r in addition_reports])
    _write_scope(poly, corridors, stations.geometry)


if __name__ == "__main__":
    from firelane.guards import warn_direct_call

    warn_direct_call(__name__)
    main()
