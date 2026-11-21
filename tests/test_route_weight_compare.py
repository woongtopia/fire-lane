"""tools/route_weight_compare.py — 가중치 후보 비교가 합의한 규칙대로 사례를 나누는가.

★ 2026-10-20. GitHub #242 의 비교 검증 도구다. 합성 도로망으로 분류·추가 거리·
  노랑/회색 길이·제외 규칙을 고정한다. 실제 GIS 결과는 `data/interim/` 에 남기며
  여기서는 규칙만 본다 — 조정 자료와 독립 평가를 섞지 않는다(07 §1.1).
"""
from __future__ import annotations

import argparse
import math

import pytest

pytest.importorskip("geopandas")
import geopandas as gpd  # noqa: E402
import route_weight_compare as R  # noqa: E402
from shapely.geometry import LineString  # noqa: E402

from firelane.seg import vehicle as V  # noqa: E402

# 필요폭(직선) 3.0m 기준. 3.2m 는 여유 0.2m 노랑, 6.0m 는 초록, None 은 회색이다.
YELLOW_W, GREEN_W = 3.2, 6.0


def _roads(rows):
    recs = []
    for i, (coords, width, verdict) in enumerate(rows):
        line = LineString(coords)
        recs.append({"seg_uid": f"T-{i:03d}", "seg_id": f"T{i:03d}", "width_min_m": width,
                     "verdict": verdict, "length_m": round(line.length, 1), "geometry": line})
    return gpd.GeoDataFrame(recs, geometry="geometry", crs="EPSG:5186")


@pytest.fixture(scope="module")
def network():
    """출발 A(0,0).
        A→T(100,0)      노랑 100m 직행
        A→B(0,50)→T     초록 우회 50 + 111.8m
        T→G(100,-50)    회색 50m 만 연결 (회색 필수)
        T→U(200,0)      회색 100m, 대안 T→V(150,40)→U 초록 64+64m (회색 회피 가능)
        A→X(0,-100)     blocked — X 는 어느 후보도 못 간다
    """
    g = _roads([
        ([(0, 0), (100, 0)], YELLOW_W, "clear"),
        ([(0, 0), (0, 50)], GREEN_W, "clear"),
        ([(0, 50), (100, 0)], GREEN_W, "clear"),
        ([(100, 0), (100, -50)], None, "unknown"),
        ([(100, 0), (200, 0)], None, "unknown"),
        ([(100, 0), (150, 40)], GREEN_W, "clear"),
        ([(150, 40), (200, 0)], GREEN_W, "clear"),
        ([(0, 0), (0, -100)], GREEN_W, "blocked"),
    ])
    P, status, H = R.build_graph(g, "width_missing")
    cands = R.make_candidates(None)
    # 센터는 A 의 끝점 위다 — 임시 노드 없이 A 자체가 출발점이다.
    rows, unreachable, attached = R.compare(P, H, {"시험센터": (0, 0)}, cands)
    assert attached["시험센터"]["temporary"] is False
    return P, status, rows, unreachable, cands


def _row(rows, P, target_xy, candidate):
    key = f"{target_xy[0]:.1f},{target_xy[1]:.1f}"
    got = [r for r in rows if r["target"] == key and r["candidate"] == candidate]
    assert len(got) == 1, (key, candidate)
    return got[0]


def test_edge_status_matches_edge_cost_classes():
    """분류 한 곳. 비용은 그 분류에 가중치를 곱한 값이다."""
    assert V.edge_status(40, GREEN_W, "clear") == "green"
    assert V.edge_status(40, YELLOW_W, "clear") == "yellow"
    assert V.edge_status(40, 3.3, "clear") == "yellow", "여유 0.3m 는 노랑이다"
    assert V.edge_status(40, None, "unknown") == "gray"
    assert V.edge_status(40, None, "clear") == "gray", "CCTV 판정 어휘와 무관하게 폭 없음은 회색"
    assert V.edge_status(40, 2.9, "clear") == "blocked", "필요폭 미만은 AI 빨강"
    assert V.edge_status(40, GREEN_W, "blocked") == "blocked"
    assert V.edge_status(0, GREEN_W, "clear") == "blocked"
    for args in ((40, GREEN_W, "clear"), (40, YELLOW_W, "clear"), (40, None, "unknown")):
        st = V.edge_status(*args)
        assert V.edge_cost(*args) == 40 * V.STATUS_WEIGHT[st]


def test_edge_cost_accepts_candidate_weights_without_touching_the_canonical_table():
    before = dict(V.STATUS_WEIGHT)
    w = {"green": 1.0, "yellow": 3.0, "gray": math.inf}
    assert V.edge_cost(40, YELLOW_W, "clear", weights=w) == 120.0
    assert V.edge_cost(40, None, "unknown", weights=w) == math.inf, "∞ 는 그 상태를 제외한다"
    assert V.edge_cost(40, 2.9, "clear", weights=w) == math.inf, "후보 가중치가 빨강을 열지 않는다"
    assert V.STATUS_WEIGHT == before


def test_blocked_roads_are_excluded_from_every_candidate(network):
    P, status, rows, unreachable, _ = network
    assert status["T007"] == "blocked"
    assert all(r["target"] != "0.0,-100.0" for r in rows), "막힌 길 너머는 OD 쌍이 아니다"
    assert unreachable["시험센터"] == 1


def test_yellow_alternative_is_taken_by_initial_weights_but_not_by_distance(network):
    P, _, rows, _, _ = network
    base = _row(rows, P, (100, 0), "distance")
    assert base["case"] == "yellow_alternative" and base["yellow_avoidable"]
    assert base["yellow_m"] == pytest.approx(100.0)
    init = _row(rows, P, (100, 0), "initial_1_2_5")
    assert init["yellow_m"] == 0 and not init["same_as_distance"]
    assert init["extra_m"] == pytest.approx(61.8, abs=0.1)
    assert init["extra_pct"] == pytest.approx(61.8, abs=0.1)
    # 1·1.5·3 은 직행 150 < 우회 161.8 이라 노랑 직행을 유지한다.
    mild = _row(rows, P, (100, 0), "mild_1_1.5_3")
    assert mild["same_as_distance"] and mild["yellow_m"] == pytest.approx(100.0)


def test_gray_only_link_is_required_and_excluded_by_infinite_gray(network):
    P, _, rows, _, _ = network
    base = _row(rows, P, (100, -50), "distance")
    assert base["gray_required"] and not base["gray_avoidable"]
    assert base["gray_m"] == pytest.approx(50.0)
    init = _row(rows, P, (100, -50), "initial_1_2_5")
    assert init["reached"] and init["gray_m"] == pytest.approx(50.0), "후순위 포함 — 미확인 표시 대상"
    none = _row(rows, P, (100, -50), "no_gray_1_2_inf")
    assert not none["reached"] and none["length_m"] is None


def test_avoidable_gray_is_bypassed_at_five_times_but_kept_by_distance(network):
    P, _, rows, _, _ = network
    base = _row(rows, P, (200, 0), "distance")
    assert base["gray_avoidable"] and base["gray_m"] == pytest.approx(100.0)
    init = _row(rows, P, (200, 0), "initial_1_2_5")
    assert init["gray_m"] == 0 and init["yellow_m"] == 0
    # A→B→T 우회(+61.8) 에 T→V→U 우회(+28.1) 를 더한 값이다. 거리 기준 A→T→U 는 200m.
    assert init["extra_m"] == pytest.approx(89.9, abs=0.2)


def test_summary_counts_pairs_per_case_and_never_drops_unreached_rows(network):
    _, _, rows, _, cands = network
    summary = R.summarize(rows, cands)
    by = {(s["group"], s["candidate"]): s for s in summary}
    assert by[("all", "distance")]["n_pairs"] == 5          # B · T · G · U · V
    # 거리 기준은 T·G·U·V 모두 노랑 직행 A→T 를 지난다. B 만 초록뿐이다.
    assert by[("green_only", "distance")]["n_pairs"] == 1
    assert by[("yellow_alternative", "distance")]["n_pairs"] == 4
    assert by[("gray_required", "distance")]["n_pairs"] == 1
    assert by[("gray_avoidable", "distance")]["n_pairs"] == 1
    assert by[("all", "no_gray_1_2_inf")]["n_pairs"] == 5, "미도달 행도 분모에 남는다"
    assert by[("all", "no_gray_1_2_inf")]["n_reached"] == 4
    assert by[("all", "distance")]["n_ties"] == 0


def test_verdict_unknown_gray_definition_only_recolors_known_widths():
    g = _roads([([(0, 0), (100, 0)], GREEN_W, "unknown"), ([(0, 0), (0, 100)], None, "unknown")])
    _, strict, _ = R.build_graph(g, "width_missing")
    _, demo, _ = R.build_graph(g, "verdict_unknown")
    assert strict == {"T000": "green", "T001": "gray"}
    assert demo == {"T000": "gray", "T001": "gray"}


def test_weight_parsing_rejects_non_positive_and_wrong_arity():
    assert R.parse_weights("1,2,inf") == (1.0, 2.0, math.inf)
    for bad in ("1,2", "1,0,5", "a,b,c", "1,2,5,6"):
        with pytest.raises((argparse.ArgumentTypeError, ValueError)):
            R.parse_weights(bad)
    names = [c.name for c in R.make_candidates([(1.0, 3.0, 10.0), (1.0, 4.0, 4.0)])]
    assert names[0] == "distance", "거리 기준은 항상 들어간다"
    assert "strong_1_3_10" in names and "w_1_4_4" in names


def test_station_attaches_to_nearest_road_line_not_nearest_node():
    """지산 사례. 최근접 노드는 폭 미달 골목의 섬이지만 최근접 선은 통행 가능한 본선이다."""
    g = _roads([
        ([(0, 0), (200, 0)], GREEN_W, "clear"),          # 본선. 센터는 중간 (100, 15) 에 있다
        ([(200, 0), (300, 0)], GREEN_W, "clear"),
        ([(100, 30), (100, 60)], GREEN_W, "clear"),      # 섬: 끝점 (100,30) 이 센터에서 15m
        ([(100, 60), (100, 90)], 2.0, "clear"),          # 섬 밖은 폭 미달 → 차단
        ([(100, 90), (200, 0)], GREEN_W, "clear"),
    ])
    P, _, H = R.build_graph(g, "width_missing")
    n_before = P.number_of_nodes()
    got = R.attach_point(P, H, "센터", (100, 15))
    assert got["node"] == "station:센터" and got["status"] == "green" and got["temporary"]
    assert got["access_m"] == pytest.approx(15.0)
    assert got["seg_uid"] == "T-000", "최근접 노드(섬 끝점 15m)가 아니라 최근접 선(본선 15m)에 붙는다"
    R.detach_point(P, got)
    assert P.number_of_nodes() == n_before, "임시 노드는 뗀다"
    rows, unreachable, attached = R.compare(P, H, {"센터": (100, 15)}, R.make_candidates([(1.0, 2.0, 5.0)]))
    assert attached["센터"]["node"] == "station:센터" and P.number_of_nodes() == n_before
    base = {r["target"]: r for r in rows if r["candidate"] == "distance"}
    assert base["300.0,0.0"]["length_m"] == pytest.approx(200.0)
    assert base["100.0,90.0"]["length_m"] == pytest.approx(100.0 + math.hypot(100, 90), abs=0.2)
    assert unreachable["센터"] == 2, "섬 두 노드만 못 간다"
    assert all(not r["target"].startswith("station") for r in rows)


def test_station_on_a_blocked_line_is_left_unreachable_not_moved():
    g = _roads([([(0, 0), (100, 0)], 2.0, "clear"), ([(0, 40), (100, 40)], GREEN_W, "clear")])
    P, _, H = R.build_graph(g, "width_missing")
    got = R.attach_point(P, H, "센터", (50, 5))
    assert got["node"] is None and got["status"] == "blocked" and got["access_m"] == pytest.approx(5.0)
    rows, unreachable, _ = R.compare(P, H, {"센터": (50, 5)}, R.make_candidates(None))
    assert rows == [] and unreachable["센터"] == P.number_of_nodes()


# ── 2026-10-20 검토에서 찾은 결함 4건의 회귀 검사 ──────────────────────────

def test_parallel_roads_between_the_same_nodes_are_all_kept_for_candidates():
    """결함 1. 같은 두 노드를 잇는 노랑 100m 직선과 초록 128m 곡선.

    종전에는 그래프를 만들 때 짧은 쪽만 남겨 1·2·5 도 초록을 고를 수 없었다.
    """
    g = _roads([
        ([(0, 0), (100, 0)], YELLOW_W, "clear"),              # 노랑 100m
        ([(0, 0), (50, 40), (100, 0)], GREEN_W, "clear"),     # 초록 128.1m · 같은 두 끝점
    ])
    P, _, H = R.build_graph(g, "width_missing")
    (a, b), = {frozenset((u, v)) for u, v in H.edges()}
    assert H.number_of_edges(a, b) == 2, "병렬 조각을 둘 다 둔다"
    cands = R.make_candidates([(1.0, 2.0, 5.0)])
    rows, _, _ = R.compare(P, H, {"센터": (0, 0)}, cands)
    base = _row(rows, P, (100, 0), "distance")
    init = _row(rows, P, (100, 0), "initial_1_2_5")
    assert base["yellow_m"] == pytest.approx(100.0) and base["n_segs"] == 1
    assert init["yellow_m"] == 0 and init["green_m"] == pytest.approx(128.06, abs=0.05)
    assert init["extra_m"] == pytest.approx(28.06, abs=0.05) and not init["same_as_distance"]
    assert not base["tie"] and not init["tie"]


def test_two_stations_are_attached_one_at_a_time_so_no_false_ties():
    """결함 2. 실제 자료의 동점 7건 원인.

    두 센터를 동시에 붙이면 대인 출발 경로가 지산 센터가 붙은 구간을 지날 때
    원래 간선(200m)과 '지산 임시 노드 경유'(150+50m)가 같은 길이라 동점이 됐다.
    """
    g = _roads([
        ([(-100, 0), (0, 0)], GREEN_W, "clear"),
        ([(0, 0), (200, 0)], GREEN_W, "clear"),      # 지산이 (150, 5) 에서 이 선에 붙는다
        ([(200, 0), (300, 0)], GREEN_W, "clear"),
    ])
    P, _, H = R.build_graph(g, "width_missing")
    n_before = P.number_of_nodes()
    stations = {"대인": (-50, 5), "지산": (150, 5)}
    rows, unreachable, attached = R.compare(P, H, stations, R.make_candidates([(1.0, 2.0, 5.0)]))
    assert P.number_of_nodes() == n_before, "둘 다 뗀 뒤 그래프가 원래대로다"
    assert all(a["temporary"] for a in attached.values())
    assert not any(r["tie"] for r in rows), "다른 센터의 임시 노드가 없으니 동점이 없다"
    far = [r for r in rows if r["station"] == "대인" and r["target"] == "300.0,0.0" and r["candidate"] == "distance"]
    assert far[0]["length_m"] == pytest.approx(350.0) and far[0]["n_segs"] == 3
    assert unreachable == {"대인": 0, "지산": 0}


def test_station_projected_onto_an_endpoint_reuses_that_node():
    """결함 3. 두 도로의 공유 끝점 위 센터. 종전에는 길이 0 조각만 생략해 한쪽 끝에만
    붙었고, 끝점 너머 목적지 100m 가 300m 로 계산됐다."""
    g = _roads([([(0, 0), (100, 0)], GREEN_W, "clear"), ([(100, 0), (200, 0)], GREEN_W, "clear")])
    P, _, H = R.build_graph(g, "width_missing")
    got = R.attach_point(P, H, "센터", (100, 0))
    assert not got["temporary"] and got["node"] in P.nodes and P.nodes[got["node"]]["xy"] == (100.0, 0.0)
    assert got["access_m"] == 0 and P.number_of_nodes() == 3
    rows, unreachable, _ = R.compare(P, H, {"센터": (100, 0)}, R.make_candidates(None))
    lengths = {r["target"]: r["length_m"] for r in rows if r["candidate"] == "distance"}
    assert lengths == {"0.0,0.0": pytest.approx(100.0), "200.0,0.0": pytest.approx(100.0)}
    assert unreachable["센터"] == 0
    # 끝점에서 0.005m 어긋나도 (EPS_M 안) 같은 노드다. 0.5m 떨어지면 임시 노드다.
    assert not R.attach_point(P, H, "센터", (100.005, 0))["temporary"]
    mid = R.attach_point(P, H, "센터", (100.5, 0))
    assert mid["temporary"]
    R.detach_point(P, mid)


def test_same_as_distance_compares_pieces_and_direction_not_parent_ids():
    """결함 5(2026-10-20 재검토). 거리 기준 Y1→Y2→Z2(110m · 노랑 100m)와 1·2·5 의
    Y1→Z1→Z2(170m · 노랑 10m)는 다른 경로인데 부모 구간 집합이 둘 다 {Y, Z} 라
    '거리 기준과 동일'로 집계됐다. 지나간 조각 키와 방향의 순서로 비교한다."""
    g = _roads([
        ([(0, 0), (10, 0), (100, 0)], YELLOW_W, "clear"),                       # Y: (10,0) 에서 Y1·Y2 로 나뉜다
        ([(10, 0), (10, 30), (100, 30), (100, 0), (110, 0)], GREEN_W, "clear"),  # Z: (100,0) 에서 Z1·Z2 로 나뉜다
    ])
    P, _, H = R.build_graph(g, "width_missing")
    assert P.number_of_edges() == 4, "Y1 · Y2 · Z1 · Z2"
    rows, _, _ = R.compare(P, H, {"센터": (0, 0)}, R.make_candidates([(1.0, 2.0, 5.0)]))
    base = _row(rows, P, (110, 0), "distance")
    init = _row(rows, P, (110, 0), "initial_1_2_5")
    assert base["length_m"] == pytest.approx(110.0) and base["yellow_m"] == pytest.approx(100.0)
    assert init["length_m"] == pytest.approx(170.0) and init["yellow_m"] == pytest.approx(10.0)
    assert base["n_segs"] == init["n_segs"] == 2, "부모 구간 수는 같다"
    assert not init["same_as_distance"], "부모 집합이 같아도 조각이 다르면 다른 경로다"
    assert init["extra_m"] == pytest.approx(60.0)
    # (100, 0) 도 거리 기준 Y1→Y2(100m) 와 1·2·5 의 Y1→Z1(160m) 이 다른 경로다.
    corner = _row(rows, P, (100, 0), "initial_1_2_5")
    assert not corner["same_as_distance"] and corner["length_m"] == pytest.approx(160.0)
    # 같은 조각을 같은 방향으로 지나면 동일이다 — (10, 0) 은 두 후보 모두 Y1 이다.
    same = _row(rows, P, (10, 0), "initial_1_2_5")
    assert same["same_as_distance"] and same["length_m"] == pytest.approx(10.0)


def test_report_is_written_when_every_station_is_blocked(tmp_path, monkeypatch):
    """결함 4. 센터가 모두 차단 선에 붙으면 rows 가 비어 `rows[0]` 에서 IndexError 가 났다.
    '경로 없음'도 결과다 — 열 이름을 고정해 빈 표와 요약을 그대로 낸다."""
    g = _roads([([(0, 0), (100, 0)], 2.0, "clear"), ([(0, 40), (100, 40)], GREEN_W, "clear")])
    src = tmp_path / "segments.geojson"
    g.to_file(src, driver="GeoJSON")
    monkeypatch.setattr(R, "station_coords", lambda: {"센터": (50.0, 5.0)})
    out = tmp_path / "out"
    cands = R.make_candidates([(1.0, 2.0, 5.0)])
    result = R.run(src, out, cands, "width_missing")
    assert result["rows"] == [] and result["meta"]["n_pairs"] == 0
    assert result["meta"]["stations"]["센터"]["node"] is None
    assert result["meta"]["unreachable_nodes_by_station"] == {"센터": 4}
    pairs = (out / "pairs.csv").read_text(encoding="utf-8-sig").splitlines()
    assert pairs == [",".join(R.PAIR_FIELDS)], "머리글만 있는 표"
    summary = (out / "summary.csv").read_text(encoding="utf-8-sig").splitlines()
    assert summary[0] == ",".join(R.SUMMARY_FIELDS) and len(summary) == 1 + len(R.GROUPS) * len(cands)
    assert all(s["n_pairs"] == 0 and s["n_reached"] == 0 for s in result["summary"])
    assert "출발 불가" in result["markdown"] and (out / "run.json").exists()
