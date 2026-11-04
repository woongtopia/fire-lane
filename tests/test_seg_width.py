"""
test_seg_width.py — 폭 산출 단위 테스트

`ngii1k 1014 · silpok 84 · ngii 1` 을 만드는 코드다. 소스 우선순위(결정 63),
표본 snap, 커버율 자격(COV_MIN)이 전부 여기서 갈린다. Stage 3 리팩 전까지
`main()` 안에 중첩돼 있어 테스트가 0개였다.

golden 은 "리팩 전후가 같은가"만 본다. 지금 값이 **옳은가**는 안 본다.
그 자리를 여기서 메운다 — 합성 도형으로 정답을 아는 상황을 만들어 검사한다.

★ 실제 데이터가 아니라 사각형 도로면을 쓴다. 실측 검증은 D-25 이고,
  여기서 지키는 것은 "규칙이 코드에 살아 있는가"다.
"""
from pathlib import Path

import pytest
from shapely.geometry import LineString, MultiPoint, Polygon, box
from shapely.ops import unary_union

from firelane.seg.params import COV_MIN, SNAP_MAX, WMAX_CAP
from firelane.seg.width import WidthEngine

ROOT = Path(__file__).resolve().parents[1]
def road(width_m: float, length: float = 100.0, y0: float = 0.0):
    """y0 을 중심으로 폭 width_m 인 직선 도로면."""
    h = width_m / 2.0
    return Polygon([(-10, y0 - h), (length + 10, y0 - h),
                    (length + 10, y0 + h), (-10, y0 + h)])


EMPTY = unary_union([])          # 건물 0건. 운영에서도 None 이 아니라 빈 기하다.


def engine(ngii1k=None, ngii=None, rw=None, bld=None, xn=None, xsec=None, **kwargs):
    return WidthEngine(ngii1k, ngii, rw, EMPTY if bld is None else bld,
                       xn if xn is not None else MultiPoint([(-9999, -9999)]),
                       xsec, **kwargs)


CENTER = LineString([(0, 0), (100, 0)])


# ── 기본 측정 ──────────────────────────────────────────────────
def test_measures_road_width():
    """폭 6m 도로면 위 중심선을 재면 6m 가 나와야 한다."""
    wx = engine(ngii1k=road(6.0))
    wmin, wmax, fb, wsrc, wdis, rsn, cov = wx.widths(CENTER)
    assert wmin == pytest.approx(6.0, abs=0.05)
    assert wsrc == "ngii1k"


def test_narrowest_point_becomes_wmin():
    """구간 폭은 최솟값이다. 병목이 통행 가능 여부를 정한다."""
    wide = road(8.0, length=100)
    pinch = Polygon([(40, -1.0), (60, -1.0), (60, 1.0), (40, 1.0)])
    # 40~60 구간만 2m 로 좁아지는 도로
    body = Polygon([(-10, -4), (40, -4), (40, -1), (60, -1), (60, -4),
                    (110, -4), (110, 4), (60, 4), (60, 1), (40, 1),
                    (40, 4), (-10, 4)])
    assert wide.is_valid and pinch.is_valid
    wx = engine(ngii1k=body)
    wmin, wmax, *_ = wx.widths(CENTER)
    assert wmin == pytest.approx(2.0, abs=0.2), "병목을 못 잡았다"


# ── 소스 우선순위 (결정 63) ────────────────────────────────────
def test_priority_prefers_ngii1k():
    """세 소스가 모두 덮으면 1:1,000 을 쓴다."""
    wx = engine(ngii1k=road(6.0), ngii=road(9.0), rw=road(12.0))
    assert wx.widths(CENTER)[3] == "ngii1k"


def test_falls_through_to_next_source():
    """주 소스가 없으면 다음 순위가 자동으로 올라온다."""
    assert engine(ngii=road(9.0), rw=road(12.0)).widths(CENTER)[3] == "ngii"
    assert engine(rw=road(12.0)).widths(CENTER)[3] == "silpok"


def test_disagreement_uses_the_representative_sources_bottleneck(monkeypatch):
    # 시작 부분은 실폭도로만 3m로 잰다. 뒤에서는 대표 자료가 8m,
    # 같은 단면의 실폭도로가 3m다. 어느 자료가 대표인지에 따라 병목도 달라진다.
    wx = engine(ngii1k=box(30, -4, 110, 4), rw=road(3))
    result = wx.widths(CENTER)
    assert (result[0], result[3], result[4]) == (8.0, "ngii1k", 5.0)

    monkeypatch.setattr("firelane.seg.width.MIX_SRC", True)
    mixed = wx.widths(CENTER)
    assert (mixed[0], mixed[3], mixed[4]) == (3.0, "silpok", None)


def test_no_source_gives_no_width():
    """소스가 하나도 없으면 폭이 안 나온다. 조용히 0 을 만들지 않는다."""
    wmin, wmax, *_ = engine().widths(CENTER)
    assert wmin is None


# ── 커버율 자격 (COV_MIN) ──────────────────────────────────────
def test_thin_coverage_source_is_disqualified():
    """
    ★ 구간의 절반 미만을 잰 소스는 대표시키지 않는다.

    준법로(DM01608)는 ngii 가 26표본 중 1개(cov 0.038)를 쟀고 그 값 53.2m 가
    구간 폭이 됐다. 나머지 23개는 silpok 1.30m 였다. width_min>30m 47구간이
    전부 clear 로 판정되던 원인이다(미탐 방향).
    """
    # ngii1k 가 구간 끝 10m 만 덮고, 그마저 아주 넓다
    sliver = Polygon([(0, -20), (10, -20), (10, 20), (0, 20)])
    wx = engine(ngii1k=sliver, rw=road(1.3))
    wmin, wmax, fb, wsrc, *_ = wx.widths(CENTER)
    assert wsrc != "ngii1k", f"커버율 미달 소스가 채택됐다 (cov<{COV_MIN})"
    assert wmin == pytest.approx(1.3, abs=0.2)


# ── snap ───────────────────────────────────────────────────────
def test_snaps_center_line_onto_offset_road_surface():
    """
    도로명주소 중심선은 위상용이라 실측 노면과 어긋난다.
    재는 지점만 가장 가까운 노면 안으로 끌어온다.
    """
    wx = engine(ngii1k=road(6.0, y0=2.0))     # 노면이 2m 위로 밀려 있다
    wmin, *_ = wx.widths(CENTER)
    assert wmin is not None, "어긋난 노면을 snap 으로 못 따라갔다"


def test_gives_up_beyond_snap_max():
    """SNAP_MAX 를 넘게 떨어진 노면은 이 구간의 것이 아니다."""
    wx = engine(ngii1k=road(6.0, y0=SNAP_MAX + 10.0))
    assert wx.widths(CENTER)[0] is None


# ── wmax (담~담) ───────────────────────────────────────────────
def test_wmax_uses_buildings():
    """담~담은 건물 사이 거리다. 도로면보다 넓다."""
    walls = unary_union([Polygon([(-10, 5), (110, 5), (110, 9), (-10, 9)]),
                         Polygon([(-10, -9), (110, -9), (110, -5), (-10, -5)])])
    wmin, wmax, *_ = engine(ngii1k=road(6.0), bld=walls).widths(CENTER)
    assert wmax == pytest.approx(10.0, abs=0.5)
    assert wmax > wmin


def test_wmax_is_none_without_buildings():
    """
    ★ 건물이 없으면 wmax 가 없다. 실패가 아니다.

    대로는 건물이 WMAX_CAP 밖이라 벽 사이를 잴 수 없고, 그런 구간은
    도로폭만으로 이미 판정이 끝난다. (법원·검찰청처럼 건물 데이터가
    비어 있는 필지도 같은 경로를 탄다.)
    """
    wmin, wmax, *_ = engine(ngii1k=road(6.0)).widths(CENTER)
    assert wmin is not None and wmax is None


def test_wmax_capped():
    """담~담 상한. 15m 로 잡으면 대로가 전멸한다."""
    far = unary_union([Polygon([(-10, 200), (110, 200), (110, 210), (-10, 210)]),
                       Polygon([(-10, -210), (110, -210), (110, -200), (-10, -200)])])
    wmin, wmax, *_ = engine(ngii1k=road(6.0), bld=far).widths(CENTER)
    assert wmax is None or wmax <= WMAX_CAP


# ── 교차부 제외 ────────────────────────────────────────────────
def test_short_fragment_still_measured():
    """
    ★ 교차로 파편(길이 < MIN_SEG_LEN)은 정의상 전 구간이 교차로 안이다.

    제외를 그대로 적용하면 표본이 0 개가 되어 폭이 안 나오고, 그 구간이
    산출물에서 통째로 사라진다. 짧은 조각은 제외를 풀고 중점 한 점이라도 잰다.
    """
    frag = LineString([(0, 0), (2.0, 0)])
    wx = engine(ngii1k=road(6.0), xn=MultiPoint([(1.0, 0)]))
    assert wx.widths(frag)[0] is not None, "짧은 조각이 통째로 사라진다"


def test_intersection_samples_excluded():
    """교차로 한복판 표본은 뺀다. 안 빼면 대각선 관통으로 폭이 폭발한다."""
    wx = engine(ngii1k=road(6.0), xn=MultiPoint([(50, 0)]))
    long_seg = LineString([(0, 0), (100, 0)])
    assert wx.widths(long_seg)[0] == pytest.approx(6.0, abs=0.3)


# ── 상태 묶음 ──────────────────────────────────────────────────
def test_engine_state_is_explicit():
    """
    ★ 폭 소스 5종은 항상 같이 움직인다.

    Stage 3 전에는 `main()` 로컬로 흩어져 `measure`/`widths` 가 폐포로
    잡고 있었다. 하나를 바꾸면 어디까지 영향이 가는지 읽어낼 수 없었다.
    """
    wx = engine(ngii1k=road(6.0))
    for f in ("ngii1k_u", "ngii_u", "rw_u", "bld_u", "xn", "xsec_poly"):
        assert hasattr(wx, f), f"{f} 가 엔진 상태에 없다"


def test_trace_records_the_actual_selected_span_without_changing_width():
    """감사 지도는 재구현한 선이 아닌 엔진이 실제로 채택한 선을 그린다."""
    import json

    wx = engine(ngii1k=road(6.0), rw=road(10.0))
    trace = {}
    result = wx.measure(CENTER, 50, trace=trace)
    assert result == wx.measure(CENTER, 50)
    assert trace["origin"] == trace["selected_point"] == [50, 0]
    assert trace["normal"] == [0, 1]
    assert trace["selected_source"] == "ngii1k"
    assert trace["span"] == [[50, -3], [50, 3]]
    assert trace["sources"]["silpok"]["span"] == [[50, -5], [50, 5]]
    json.dumps(trace)  # 기하 객체를 별도 변환하지 않고 감사 자료로 저장할 수 있다.


def test_cross_section_entering_intersection_is_rejected_without_source_fallback():
    """표본점 밖의 교차부를 단면이 관통해도 제외한다. 다른 소스로 우회하지 않는다."""
    xsec = box(40, 3, 60, 8)
    walls = unary_union([box(-10, -7, 110, -6), box(-10, 6, 110, 7)])
    wx = engine(ngii1k=road(10), ngii=road(4), xsec=xsec, bld=walls)
    trace = {}
    assert not xsec.covers(CENTER.interpolate(50))
    a, b, src, pr, why, res = wx.measure(CENTER, 50, trace=trace)
    assert (a, b, src, pr) == (None, None, None, (None, None, None))
    assert why == trace["reason"] == "cross_section_intersection"
    assert all(value[0] is None for value in res.values())
    assert trace["span"] == [[50, -5], [50, 5]]
    assert trace["selected_source"] == "ngii1k"
    baseline = engine(ngii1k=road(10), xsec=xsec, reject_crossing_spans=False)
    assert baseline.measure(CENTER, 50)[0] == 10


@pytest.mark.parametrize("xsec", [box(40, 5, 60, 8), box(50, 1, 60, 4)])
def test_cross_section_touching_intersection_boundary_remains_valid(xsec):
    """끝점 접촉과 경계선을 따라 겹친 경우에는 교차부 내부를 잰 것이 아니다."""
    assert engine(ngii1k=road(10), xsec=xsec).measure(CENTER, 50)[0] == 10


def test_intersection_on_a_different_road_span_does_not_reject_selected_span():
    surfaces = unary_union([road(6), road(6, y0=10)])
    wx = engine(ngii1k=surfaces, xsec=box(40, 8, 60, 12))
    assert wx.measure(CENTER, 50)[0] == 6


def test_crossing_alternate_source_cannot_reenter_segment_source_selection():
    """정상 주소스를 유지하되 구간별 대표 소스 후보에는 오염값을 남기지 않는다."""
    wx = engine(ngii1k=road(4), ngii=road(10), xsec=box(40, 3, 60, 8))
    trace = {}
    a, _b, src, pr, why, res = wx.measure(CENTER, 50, trace=trace)
    assert (a, src, pr, why) == (4, "ngii1k", (4, None, None), None)
    assert res["ngii"][1] == "cross_section_intersection"
    assert trace["sources"]["ngii"]["measured_width_m"] == 10


def test_crossing_span_reason_is_preserved_in_width_samples():
    wx = engine(ngii1k=road(10), xsec=box(-10, 3, 110, 8))
    wmin, wmax, _fb, src, _dis, reason, cov = wx.widths(CENTER)
    assert (wmin, wmax, src) == (None, None, None)
    assert reason == "cross_section_intersection"
    assert cov[2] and all(row["drop"] == reason for row in cov[2])


@pytest.mark.parametrize("source", ["ngii1k", "ngii", "rw"])
def test_excluded_strip_is_not_restored_by_seal_or_gap_merging(source):
    """0.2m 제외면도 이미 seal된 모든 폭 소스에서 실제 경계로 유지한다."""
    from firelane.seg.geom import _seal

    surface = _seal([road(10)])
    wx = engine(**{source: surface}, excluded_surface=box(-10, 1, 110, 1.2))
    assert wx.measure(CENTER, 50)[0] == pytest.approx(6)
    assert wx.widths(CENTER)[0] == pytest.approx(6)


def test_point_on_excluded_surface_cannot_snap_or_fall_back_to_building_width():
    walls = unary_union([box(-10, -7, 110, -6), box(-10, 6, 110, 7)])
    wx = engine(ngii1k=road(10), ngii=road(12), rw=road(8), bld=walls,
                excluded_surface=box(-10, -0.1, 110, 0.1))
    a, b, src, pr, reason, _res = wx.measure(CENTER, 50)
    assert (a, b, src, pr) == (None, None, None, (None, None, None))
    assert reason == "excluded_surface_alignment"


def test_snap_crossing_excluded_surface_cannot_fall_back_to_uncut_source():
    wx = engine(ngii1k=box(-10, 1, 110, 5), ngii=road(10),
                excluded_surface=box(-10, 0.4, 110, 0.6))
    assert wx.measure(CENTER, 50)[:5] == (
        None, None, None, (None, None, None), "excluded_surface_alignment")


def test_excluded_alignment_is_not_hidden_by_remaining_valid_samples():
    """불명인 병목 표본 하나를 버린 뒤 남은 넓은 폭으로 판정하지 않는다."""
    wx = engine(ngii1k=road(10), excluded_surface=box(48, -0.1, 52, 0.1))
    wmin, wmax, _fb, src, _dis, reason, cov = wx.widths(CENTER)
    assert (wmin, wmax, src) == (None, None, None)
    assert reason == "excluded_surface_alignment"
    assert any(row["w"] == 10 for row in cov[2])
    assert any(row["drop"] == reason for row in cov[2])


def test_empty_exclusion_preserves_normal_roads_and_real_bottlenecks():
    surfaces = [road(6), road(1.87)]
    for surface in surfaces:
        assert engine(ngii1k=surface).widths(CENTER) == engine(
            ngii1k=surface, excluded_surface=EMPTY).widths(CENTER)


@pytest.mark.parametrize("kind", ["accepted", "intersection", "no_value"])
def test_sample_position_keeps_exact_distance_and_existing_display_precision(kind):
    line = LineString([(0, 0), (1.35, 0)])
    wx = engine(ngii1k=road(6) if kind != "no_value" else None,
                xsec=box(-1, -1, 2, 1) if kind == "intersection" else None)
    result = wx.widths(line)
    assert len(result) == 7
    assert len(result[6]) == 4
    sample = result[6][2][0]
    assert sample["s"] == .34
    assert sample["s_exact"] == pytest.approx(.3375)
    if kind == "accepted":
        assert result[0] == 6
        assert sample["w"] == 6
        assert sample["drop"] is None
    elif kind == "intersection":
        assert sample["drop"] == "xsec"
    else:
        assert sample["w"] is None



def test_crossing_removal_preserves_original_source_and_remaining_narrow_samples():
    """표본 3→2로 희소 예외가 켜져 실폭 1.94m가 25m 소스로 바뀌면 안 된다."""
    line = LineString([(0, 0), (13, 0)])
    primary = box(-1, -12.5, 4, 12.5)
    narrow = box(-1, -.97, 21, .97)
    xsec = unary_union([box(.8, 2, 1.2, 3), box(3.6, 2, 3.8, 3),
                       box(4.8, -.1, 5.2, .1)])
    before = engine(ngii1k=primary, rw=narrow, xsec=xsec, reject_crossing_spans=False)
    after = engine(ngii1k=primary, rw=narrow, xsec=xsec)
    baseline, revised = before.widths(line), after.widths(line)
    assert (baseline[0], baseline[3], baseline[6][3]) == (1.94, "silpok", 3)
    assert baseline[6][0]["ngii1k"] == .4
    assert (revised[0], revised[3], revised[6][3]) == (1.94, "silpok", 2)
    assert revised[6][0]["ngii1k"] == .2
    assert revised[6][0]["silpok"] == .4
    # 표본마다 선택된 ngii1k의 25m와, 같은 지점에 살아 있는 silpok의
    # 1.94m를 구별한다. 구간 대표 소스는 원래 선택한 silpok이다.
    assert any(sample["w"] == 25 for sample in revised[6][2])


def test_losing_original_source_cannot_fall_back_to_another_surviving_source():
    line = LineString([(0, 0), (17, 0)])
    xsec = unary_union([box(-2, 3, 5.1, 8), box(6, -.1, 12, .1)])
    args = dict(ngii1k=box(-1, -5, 5, 5), rw=box(-1, -2, 21, 2), xsec=xsec)
    baseline = engine(**args, reject_crossing_spans=False).widths(line)
    revised = engine(**args).widths(line)
    assert baseline[3] == "ngii1k"
    assert revised[:6] == (None, None, False, None, None, "cross_section_intersection")
    assert revised[6][0]["silpok"] == .4
    assert revised[6][3] == 0
    assert any(sample["w"] == 4 for sample in revised[6][2])


def test_clear_evidence_counts_only_remaining_samples_of_original_source():
    from firelane.seg.geom import verdict

    line = LineString([(0, 0), (17, 0)])
    xsec = unary_union([box(.8, 3, 1.2, 8), box(2.8, 3, 3.2, 8),
                       box(6, -.1, 12, .1)])
    wx = engine(ngii1k=box(-1, -5, 5, 5), rw=box(-1, -2, 21, 2), xsec=xsec)
    revised = wx.widths(line)
    assert (revised[0], revised[3], revised[6][3]) == (10, "ngii1k", 1)
    assert sum(sample["w"] is not None for sample in revised[6][2]) == 3
    assert verdict(revised[0], revised[1], revised[6][3]) != "clear"


def test_no_crossing_removal_preserves_legacy_source_and_sample_count():
    line = LineString([(0, 0), (17, 0)])
    args = dict(ngii1k=box(-1, -5, 5, 5), rw=box(-1, -2, 21, 2),
                xsec=box(6, -.1, 12, .1))
    baseline = engine(**args, reject_crossing_spans=False).widths(line)
    assert baseline[3] == "ngii1k"
    assert baseline[6][3] == 5  # 이번 교차 제외가 없으면 종전 집계를 바꾸지 않는다.
    assert engine(**args).widths(line) == baseline


def test_unselected_crossing_is_in_source_snapshot_before_filtering():
    wx = engine(ngii1k=road(4), ngii=road(10), xsec=box(40, 3, 60, 8))
    snapshot = {}
    measured = wx.measure(CENTER, 50, _source_snapshot=snapshot)
    assert measured[0] == 4
    assert measured[3] == (4, None, None)
    assert snapshot["selected_source"] == "ngii1k"
    assert snapshot["crossing_rejected"] is True
    assert snapshot["sources"]["ngii"][0] == 10



def test_crossing_only_untrusted_alternative_does_not_change_source_evidence():
    wx = engine(ngii1k=road(4), ngii=box(-10, 3, 110, 13), xsec=box(40, 4, 60, 6))
    snapshot = {}
    measured = wx.measure(CENTER, 50, _source_snapshot=snapshot)
    assert measured[0] == 4
    assert measured[5]["ngii"][1] == "cross_section_intersection"
    assert snapshot["sources"]["ngii"][3] > 2
    assert snapshot["crossing_rejected"] is False


# 같은 2m 격자의 원래 위치는 1·3·5m, 1m 옮긴 보조 위치는 2·4m다.
PHASE_LINE = LineString([(0, 0), (6.8, 0)])
PHASE_XSEC = unary_union([box(.9, 2, 1.1, 3), box(4.9, 2, 5.1, 3)])


def test_supplemental_sections_keep_the_original_bottleneck_and_sample_positions():
    from firelane.seg.geom import verdict

    # 원래 3m 지점의 도로폭은 7.5m이다. 추가 단면 두 곳은 각각 10m다.
    primary = road(10).difference(box(2.8, 2.5, 3.2, 6))
    sources = dict(ngii1k=primary, rw=road(9), xsec=PHASE_XSEC)
    baseline = engine(**sources).widths(PHASE_LINE)
    assert (baseline[0], baseline[6][3]) == (7.5, 1)

    enabled = engine(**sources, supplemental_sidewalks=EMPTY)
    result = enabled.widths(PHASE_LINE)
    assert result == enabled.widths(PHASE_LINE)
    assert result[0] == baseline[0] and result[3] == "ngii1k"
    assert verdict(result[0], result[1], result[6][3]) == "clear"
    supplemental = [row for row in result[6][2]
                    if row.get("grid") == "supplemental" and row["w"] is not None]
    assert [(row["s_exact"], row["w"], row["src"]) for row in supplemental] == [
        (2.0, 10, "ngii1k"), (4.0, 10, "ngii1k"),
    ]
    assert any(row["s_exact"] == 3.0 and row["w"] == 7.5 for row in result[6][2])


def test_one_nearby_supplement_does_not_turn_a_single_sample_into_clear():
    # 3·4m만 교차부 밖이다. 서로 1m 떨어진 두 위치는 2m 격자 두 곳의 근거가 아니다.
    xsec = unary_union([box(-1, 2, 2.8, 3), box(4.2, 2, 8, 3)])
    sources = dict(ngii1k=road(10), rw=road(9), xsec=xsec)
    baseline = engine(**sources).widths(PHASE_LINE)
    assert (baseline[0], baseline[6][3]) == (10.0, 1)
    assert engine(**sources, supplemental_sidewalks=EMPTY).widths(PHASE_LINE) == baseline


@pytest.mark.parametrize("hazard", [
    "building", "sidewalk", "narrow_alternate", "offset_alternate", "no_alternate",
])
def test_unverified_or_obstructed_supplement_preserves_previous_width_and_diagnostics(hazard):
    obstruction = box(1.8, 1, 2.2, 2)  # 보조 2m 단면 내부에만 걸친다.
    sources = dict(ngii1k=road(10), rw=road(9), xsec=PHASE_XSEC)
    sidewalks = obstruction if hazard == "sidewalk" else EMPTY
    if hazard == "building":
        sources["bld"] = obstruction
    elif hazard == "narrow_alternate":
        sources["rw"] = road(6)
    elif hazard == "offset_alternate":
        # 두 지도 모두 10m여도 같은 노면으로 겹치는 폭은 6m뿐이다.
        sources["rw"] = road(10, y0=4)
    elif hazard == "no_alternate":
        sources["rw"] = None

    baseline = engine(**sources).widths(PHASE_LINE)
    assert (baseline[0], baseline[6][3]) == (10.0, 1)
    assert engine(**sources, supplemental_sidewalks=sidewalks).widths(PHASE_LINE) == baseline


def test_supplement_cannot_pick_a_source_when_all_original_points_were_inside_intersections():
    xsec = unary_union([box(s-.1, -1, s+.1, 1) for s in (1, 3, 5)])
    sources = dict(ngii1k=road(10), rw=road(9), xsec=xsec)
    baseline = engine(**sources).widths(PHASE_LINE)
    assert baseline[0] is None and baseline[5] == "all_xsec"
    assert engine(**sources, supplemental_sidewalks=EMPTY).widths(PHASE_LINE) == baseline


def test_zero_valid_sections_can_recover_only_with_the_original_source_and_two_new_positions():
    # 측정점은 교차로 밖이나 원래 1·3·5m 측정선이 모두 교차부를 관통했다.
    xsec = unary_union([box(s-.1, 2, s+.1, 3) for s in (1, 3, 5)])
    sources = dict(ngii1k=road(10), rw=road(9), xsec=xsec)
    baseline = engine(**sources).widths(PHASE_LINE)
    assert (baseline[0], baseline[5], baseline[6][3]) == (None, "cross_section_intersection", 0)
    recovered = engine(**sources, supplemental_sidewalks=EMPTY).widths(PHASE_LINE)
    assert (recovered[0], recovered[3], recovered[6][3]) == (10.0, "ngii1k", 2)
    rows = recovered[6][2]
    assert [r["s_exact"] for r in rows if r["w"] is not None] == [2.0, 4.0]
    assert [r["s_exact"] for r in rows if r["drop"] == "cross_section_intersection"] == [1, 3, 5]


def test_wide_supplements_cannot_hide_a_narrow_section_on_the_same_grid():
    from firelane.seg.geom import verdict

    line = LineString([(0, 0), (8.8, 0)])
    xsec = unary_union([box(s-.1, 2, s+.1, 3) for s in (1, 5, 7)])
    # 보조 격자 2·4m에서는 넓지만 6m 지점의 폭은 두 자료에서 모두 6m다.
    notch = box(5.8, 1, 6.2, 6)
    primary = road(10).difference(notch)
    sources = dict(ngii1k=primary, rw=primary, xsec=xsec)
    baseline = engine(**sources).widths(line)
    assert (baseline[0], baseline[6][3]) == (10.0, 1)
    result = engine(**sources, supplemental_sidewalks=EMPTY).widths(line)
    assert verdict(result[0], result[1], result[6][3]) != "clear"

    # 대표 자료만 6m 지점을 넓다고 그려도 다른 두 위치만 골라 승격할 수 없다.
    sources["ngii1k"] = road(10)
    baseline = engine(**sources).widths(line)
    assert engine(**sources, supplemental_sidewalks=EMPTY).widths(line) == baseline


def test_segments_with_sufficient_original_samples_keep_their_existing_diagnostics():
    sources = dict(ngii1k=road(10), rw=road(9))
    baseline = engine(**sources).widths(PHASE_LINE)
    assert baseline[6][3] == 3
    assert engine(**sources, supplemental_sidewalks=EMPTY).widths(PHASE_LINE) == baseline


@pytest.mark.parametrize("missing_layer", ["buildings", "intersection_areas"])
def test_missing_map_layer_cannot_approve_a_supplemental_section(missing_layer):
    # 교차부 면이 없는 경우에도 기존 노드 반경 규칙으로 1·5m는 제외된다.
    # 건물/교차부 자료를 못 읽은 상태(None)를 조회된 빈 도형과 구분한다.
    from firelane.seg.params import XSEC_EXCL

    nodes = MultiPoint([(s, XSEC_EXCL-.01) for s in (1, 5)])
    walls = None if missing_layer == "buildings" else EMPTY
    junctions = None if missing_layer == "intersection_areas" else PHASE_XSEC
    sources = (road(10), None, road(9), walls, nodes, junctions)
    baseline = WidthEngine(*sources).widths(PHASE_LINE)
    assert (baseline[0], baseline[6][3]) == (10.0, 1)
    assert WidthEngine(*sources, supplemental_sidewalks=EMPTY).widths(PHASE_LINE) == baseline


def test_legacy_snap_comparison_cannot_add_apparently_unsnapped_sections(monkeypatch):
    monkeypatch.setattr("firelane.seg.width.OLD_SNAP", True)
    # 종전 방식은 도로 밖 중심선을 노면으로 옮긴 뒤에도 snap 거리를 0으로 남긴다.
    offset_surface = road(10, y0=6)
    sources = dict(ngii1k=offset_surface, rw=offset_surface, xsec=PHASE_XSEC)
    previous = engine(**sources)
    trace = {}
    previous.measure(PHASE_LINE, 2, trace=trace)
    assert trace["selected_point"] != trace["origin"]
    assert trace["sources"]["ngii1k"]["snap_m"] == 0
    baseline = previous.widths(PHASE_LINE)
    assert (baseline[0], baseline[6][3]) == (10.0, 1)
    assert engine(**sources, supplemental_sidewalks=EMPTY).widths(PHASE_LINE) == baseline
