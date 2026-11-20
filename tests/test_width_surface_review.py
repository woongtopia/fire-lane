"""The review previews production calculations without rewriting source data.

All measurement fixtures below are synthetic, not field validation.
"""
import json

import geopandas as gpd
import pandas as pd
import pytest
import width_surface_review as review
from shapely.geometry import LineString, MultiPoint, Point, box
from shapely.ops import unary_union

from firelane.seg.cctv import CctvAssessor
from firelane.seg.centerline_addition import AdditionSpec, ConnectionRoad
from firelane.seg.centerline_correction import (
    RoadKey,
    centerline_fingerprint,
    centerline_id,
    geometry_sha256,
)
from firelane.seg.width import WidthEngine
from firelane.segments import classify_width_result


def _review_frames(monkeypatch):
    """load_review_context 를 합성 입력으로 돌리기 위한 공통 준비. 측정값은 합성이다."""
    import firelane.seg.centerline_addition as addition

    road = gpd.GeoDataFrame(
        [("1", 1, "S", "남쪽", LineString([(-10, 0), (10, 0)])),
         ("1", 2, "N", "북쪽", LineString([(-10, 10), (10, 10)])),
         ("1", 3, "E", "우회", LineString([(10, 0), (10, 10)]))],
        columns=["SIG_CD", "RDS_MAN_NO", "RN_CD", "RN", "geometry"], crs=5186,
    )
    centers = gpd.GeoDataFrame(
        [("", 7.5, False, LineString([(0, .2), (0, 5)])),
         ("", 7.5, False, LineString([(0, 5), (0, 9.8)]))],
        columns=["도로명", "도로폭", "non_vehicular", "geometry"], crs=5186,
    )
    centers["일방통행"] = "양방통행"
    spec = AdditionSpec(
        correction_id="synthetic-review-connection",
        centerline_ids=tuple(centerline_id(row) for _, row in centers.iterrows()),
        centerline_fingerprints=tuple(centerline_fingerprint(row) for _, row in centers.iterrows()),
        anchors=(
            ConnectionRoad(RoadKey("1", 1, "S", "남쪽"), geometry_sha256(road.geometry.iloc[0])),
            ConnectionRoad(RoadKey("1", 2, "N", "북쪽"), geometry_sha256(road.geometry.iloc[1])),
        ),
        approved_intersections=(), expected_length_m=9.6,
    )
    obstacle = gpd.GeoDataFrame(geometry=[box(30, 30, 31, 31)], crs=5186)
    surface = gpd.GeoDataFrame(geometry=[box(-20, -20, 20, 20)], crs=5186)
    frames = {key: surface for key in review.INPUT_KEYS}
    frames.update(
        road_link=road, ngii1k_center=centers, building=obstacle,
        ngii1k_walk=obstacle, ngii1k_xsec=obstacle,
        boundary_emd=gpd.GeoDataFrame({"EMD_CD": [review.EMD_CD]},
                                     geometry=[box(-20, -20, 20, 20)], crs=5186),
        corridor=gpd.GeoDataFrame(geometry=[road.geometry.iloc[0]], crs=5186),
        cctv=gpd.GeoDataFrame(geometry=[Point(0, 0)], crs=5186),
    )
    monkeypatch.setattr(review, "OLD_SNAP", False)
    monkeypatch.setattr(review, "MIX_SRC", False)
    monkeypatch.setattr(review, "load", frames.__getitem__)
    monkeypatch.setattr(review.gpd, "read_file", lambda _: frames["cctv"])
    monkeypatch.setattr(review, "apply_approved_centerline_corrections", lambda r, _: (r, ()))
    monkeypatch.setattr(addition, "APPROVED_ADDITIONS", (spec,))
    return frames, road


def test_context_includes_added_road_junctions_and_checks_walk_input(monkeypatch):
    """검토 엔진도 승인 편입 후 생긴 교차점을 사용하며 비차량 면을 무시하지 않는다."""
    frames, road = _review_frames(monkeypatch)
    segments, before, after, _, _ = review.load_review_context()
    assert segments is frames["segments"]
    assert before.xn.equals(MultiPoint([(0, 0), (0, 10)]))
    assert after.xn.equals(before.xn)
    assert len(road) == 3, "검토 컨텍스트가 원본 도로를 수정하면 안 된다"
    paths = review._source_paths()
    assert review.ROOT / "src/firelane/seg/centerline_addition.py" in paths
    assert review.PROCESSED / "ngii1k_walk_5186.gpkg" in paths

    frames["ngii1k_walk"] = gpd.GeoDataFrame(geometry=[box(-1, 6, 1, 7)], crs=5186)
    with pytest.raises(ValueError, match="비차량 면"):
        review.load_review_context()


def test_context_counts_team_cctv_like_production(monkeypatch):
    """폭 검토의 CCTV 상태도 생산 판정처럼 팀 추가 지점을 센다(DECISIONS §455, PR #502 리뷰).

    팀 지점을 빼면 재계산한 CCTV 거리가 저장값과 달라 그 도로의 폭 검토가 불일치로 보류된다.
    """
    _review_frames(monkeypatch)
    monkeypatch.setattr(review, "team_cctv_points", lambda **_: [Point(0, 40)], raising=False)
    _, _, _, assessor, _ = review.load_review_context()
    # 공공 지점(0, 0)에서는 45m, 팀 지점(0, 40)에서는 5m 떨어진 합성 도로.
    result = assessor.assess(LineString([(-5, 45), (5, 45)]), "합성도로")
    assert result.distance_m == 5.0 and result.feasible is True
    assert review.TEAM_CCTV_SITES in review._source_paths()


def _fixture(*, crossing=False, width=10.0, walls=False, nominal=4.0):
    line = LineString([(0, 0), (20, 0)])
    road = box(-10, -width / 2, 30, width / 2)
    buildings = (unary_union([box(-10, width / 2 + .1, 30, width / 2 + 2),
                              box(-10, -width / 2 - 2, 30, -width / 2 - .1)])
                 if walls else unary_union([]))
    intersection = box(-2, 2, 22, 8) if crossing else None
    args = (road, None, None, buildings, MultiPoint([(-999, -999)]), intersection)
    before = WidthEngine(*args, reject_crossing_spans=False)
    after = WidthEngine(*args, reject_crossing_spans=True)
    assessor = CctvAssessor(Point(0, 0), exclusions=())
    result = before.widths(line)
    row = {**review.result_fields(result),
           **classify_width_result(line, result, "합성도로", nominal, assessor),
           "seg_uid": "synthetic-1", "seg_id": "S1", "road_name": "합성도로",
           "road_bt_m": nominal, "width_verified": False, "inherited": False,
           "route_usage": 3, "length_m": 20.0, "geometry": line}
    return gpd.GeoDataFrame([row], crs=5186), before, after, assessor


def test_crossing_span_is_unknown_without_replacing_with_nominal_width():
    segments, before, after, assessor = _fixture(crossing=True, nominal=2.0)
    original = segments.copy(deep=True)
    preview, rows, traces = review.review_segments(
        segments, before, after, assessor, sidewalks=box(-5, 3, 25, 4))
    assert pd.isna(preview.iloc[0].width_min_m)
    assert preview.iloc[0].verdict == "unknown"
    assert preview.iloc[0].unknown_reason == "width"
    assert rows[0]["preview_applied"]
    assert rows[0]["cross_section_rejected_samples"] == rows[0]["before_n_sample"]
    assert rows[0]["sidewalk_overlap_samples"] > 0
    assert traces[0]["samples"][0]["after"]["reason"] == "cross_section_intersection"
    assert preview.geometry.equals(original.geometry)
    assert preview.seg_uid.equals(original.seg_uid)
    assert preview.route_usage.equals(original.route_usage)
    assert segments.equals(original), "The caller's source frame is immutable"


def test_normal_road_is_preserved_even_when_nominal_marks_it_as_candidate():
    segments, before, after, assessor = _fixture(nominal=2.0)
    preview, rows, _ = review.review_segments(segments, before, after, assessor)
    assert rows[0]["candidate"]
    assert not rows[0]["measurement_changed_fields"]
    assert not rows[0]["preview_applied"]
    assert preview.equals(segments)
    assert preview.iloc[0].width_min_m == 10.0


def test_actual_narrow_bottleneck_remains_blocked():
    segments, before, after, assessor = _fixture(width=1.87, walls=True, nominal=6.0)
    preview, rows, _ = review.review_segments(segments, before, after, assessor)
    assert preview.equals(segments)
    assert preview.iloc[0].width_min_m == pytest.approx(1.87)
    assert preview.iloc[0].verdict == "blocked"
    assert not rows[0]["preview_applied"]


def test_baseline_mismatch_is_reported_and_not_applied():
    segments, before, after, assessor = _fixture(crossing=True)
    segments.loc[0, "width_min_m"] = 9.0
    preview, rows, _ = review.review_segments(segments, before, after, assessor)
    assert not rows[0]["baseline_matches_published"]
    assert rows[0]["baseline_mismatch_fields"] == "width_min_m"
    assert rows[0]["after_width_min_m"] is None
    assert not rows[0]["preview_applied"]
    assert preview.equals(segments)


def test_source_selection_or_sample_count_mismatch_also_blocks_application():
    segments, before, after, assessor = _fixture(crossing=True)
    segments.loc[0, "width_src"] = "silpok"
    segments.loc[0, "n_sample"] += 1
    preview, rows, _ = review.review_segments(segments, before, after, assessor)
    assert set(rows[0]["baseline_mismatch_fields"].split(",")) == {"width_src", "n_sample"}
    assert preview.equals(segments)


@pytest.mark.parametrize("field,replacement", [
    ("verdict", "blocked"), ("unknown_reason", "no_cctv_band"),
    ("cctv_dist_m", 999.0), ("cv_feasible", False),
])
def test_classification_mismatch_preserves_published_row_despite_matching_width(field, replacement):
    segments, before, after, assessor = _fixture(crossing=True)
    segments.loc[0, field] = replacement
    original = segments.copy(deep=True)
    preview, rows, _ = review.review_segments(segments, before, after, assessor)
    assert rows[0]["baseline_width_matches_published"]
    assert not rows[0]["baseline_classification_matches_published"]
    assert not rows[0]["baseline_matches_published"]
    assert rows[0]["baseline_classification_mismatch_fields"] == field
    assert rows[0]["after_width_min_m"] is None, "The new engine still detects the crossing"
    assert rows[0]["measurement_changed_fields"], "The policy change is kept in the review metrics"
    assert not rows[0]["preview_applied"]
    assert preview.equals(original), "Unreproduced CCTV/verdict state must not enter the preview"
    assert segments.equals(original)


@pytest.mark.parametrize("ratio", [0, 1, float("nan"), float("inf")])
def test_bad_candidate_ratio_is_rejected(ratio):
    args = _fixture()
    with pytest.raises(ValueError, match="배율"):
        review.review_segments(*args, candidate_ratio=ratio)


def test_non_metric_input_and_duplicate_ids_are_rejected():
    args = list(_fixture())
    args[0] = args[0].to_crs(4326)
    with pytest.raises(ValueError, match="5186"):
        review.review_segments(*args)
    args = list(_fixture())
    args[0] = pd.concat([args[0], args[0]], ignore_index=True)
    with pytest.raises(ValueError, match="중복"):
        review.review_segments(*args)


def test_output_resolves_parent_aliases_and_protects_production(tmp_path):
    production = tmp_path / "data"
    production.mkdir()
    with pytest.raises(ValueError, match="생산"):
        review.prepare_output_dir(production / ".." / "data" / "review",
                                  protected_roots=[production])
    assert not (production / "review").exists()


def test_output_cannot_overwrite_previous_result_or_input(tmp_path):
    output = tmp_path / "review"
    output.mkdir()
    source = output / "candidates.csv"
    source.write_text("original", encoding="utf-8")
    original_hash = review.source_hashes([source])
    with pytest.raises(ValueError, match="덮어쓰지"):
        review.prepare_output_dir(output, inputs=[source], protected_roots=[])
    assert review.source_hashes([source]) == original_hash


def test_route_comparison_uses_uid_and_distinguishes_cost_from_reachability(tmp_path):
    before, after = tmp_path / "before.csv", tmp_path / "after.csv"
    rows = [{"seg_uid": "a", "route_vehicle": 3, "cost": 100.0, "passable": 1,
             "reachable": 1}, {"seg_uid": "b", "route_vehicle": 0, "cost": 1e7,
                               "passable": 0, "reachable": 1}]
    pd.DataFrame(rows).to_csv(before, index=False)
    rows[0].update(route_vehicle=2, cost=250)
    pd.DataFrame(rows[::-1]).to_csv(after, index=False)
    hashes = review.source_hashes([before, after])
    summary, changed = review.compare_routes(before, after)
    assert summary["before"]["reachable"] == 2
    assert summary["before"]["passable"] == 1
    assert summary["changed"] == 1
    assert changed[0]["seg_uid"] == "a"
    assert changed[0]["changed_fields"] == "route_vehicle,cost"
    assert review.source_hashes([before, after]) == hashes


def test_cli_requires_explicit_output_directory():
    with pytest.raises(SystemExit) as exc:
        review.main([])
    assert exc.value.code == 2


def test_json_writer_preserves_null_and_refuses_overwrite(tmp_path):
    path = tmp_path / "summary.json"
    review._write_json(path, {"width": float("nan"), "source": "합성 검증"})
    assert json.loads(path.read_text(encoding="utf-8"))["width"] is None
    with pytest.raises(FileExistsError):
        review._write_json(path, {"replacement": True})


def test_audit_replays_exact_sample_instead_of_rounded_intersection_position():
    # The actual sample at .3375m is outside; the displayed .34m crosses xsec.
    line = LineString([(0, 0), (1.35, 0)])
    args = (box(-10, -3, 10, 3), None, None, unary_union([]),
            MultiPoint([(-999, -999)]), box(.339, 1, 2, 4))
    before = WidthEngine(*args, reject_crossing_spans=False)
    after = WidthEngine(*args, reject_crossing_spans=True)
    result = before.widths(line)
    assert result[:6] == after.widths(line)[:6]
    assert result[0] == 6
    assert after.measure(line, result[6][2][0]["s"])[4] == "cross_section_intersection"
    traces = review._sample_traces(line, before, after, result, None)
    assert traces[0]["s_m"] == .34
    assert traces[0]["s_exact_m"] == pytest.approx(.3375)
    assert traces[0]["before"]["origin"] == pytest.approx([.3375, 0])
    assert traces[0]["after"]["reason"] is None
    assert traces[0]["after"]["span"] == traces[0]["before"]["span"]


def test_exact_sample_position_does_not_change_production_csv_schema(tmp_path, monkeypatch):
    import csv

    import firelane.segments as production

    line = LineString([(0, 0), (1.35, 0)])
    wx = WidthEngine(box(-10, -3, 10, 3), None, None, unary_union([]),
                     MultiPoint([(-999, -999)]), None)
    monkeypatch.setattr(production, "PROCESSED", tmp_path)
    monkeypatch.setattr(production, "_SAMPLES", {"S1": wx.widths(line)[6][2]})
    production._write_samples(pd.DataFrame([{"seg_id": "S1", "seg_uid": "synthetic-1"}]))
    with (tmp_path / "width_samples.csv").open(encoding="utf-8-sig", newline="") as stream:
        rows = list(csv.reader(stream))
    assert rows[0] == ["seg_uid", "seg_id", "s_m", "w_m", "src", "drop"]
    assert rows[1] == ["synthetic-1", "S1", "0.34", "6.0", "ngii1k", ""]


def test_reason_only_change_updates_classification_even_when_numeric_signature_is_unchanged():
    # Both modes reject all widths: the 3m snap exceeds SNAP_TRUST (2m).
    # The new mode also identifies an intersection-crossing span, so nominal
    # width must no longer be used to call the unmeasurable segment blocked.
    line = LineString([(0, 0), (20, 0)])
    args = (box(-10, 3, 30, 13), None, None, unary_union([]),
            MultiPoint([(-999, -999)]), box(-2, 7, 22, 11))
    before = WidthEngine(*args, reject_crossing_spans=False)
    after = WidthEngine(*args, reject_crossing_spans=True)
    assessor = CctvAssessor(Point(0, 0), exclusions=())
    result = before.widths(line)
    row = {**review.result_fields(result),
           **classify_width_result(line, result, "합성도로", 1.0, assessor),
           "seg_uid": "reason-only", "seg_id": "S1", "road_name": "합성도로",
           "road_bt_m": 1.0, "width_verified": False, "inherited": False,
           "route_usage": 3, "length_m": 20.0, "geometry": line}
    segments = gpd.GeoDataFrame([row], crs=5186)
    original = segments.copy(deep=True)
    preview, rows, _ = review.review_segments(segments, before, after, assessor)
    assert segments.iloc[0].verdict == "blocked"
    assert rows[0]["before_width_min_m"] is None and rows[0]["after_width_min_m"] is None
    assert rows[0]["before_n_sample"] == rows[0]["after_n_sample"] == 0
    assert rows[0]["measurement_changed_fields"] == "width_fail"
    assert rows[0]["baseline_matches_published"]
    assert rows[0]["preview_applied"]
    assert set(rows[0]["classification_changed_fields"].split(",")) == {"verdict", "unknown_reason"}
    assert preview.iloc[0].verdict == "unknown"
    assert preview.iloc[0].unknown_reason == "width"
    assert preview.geometry.equals(original.geometry)
    assert segments.equals(original)


@pytest.mark.parametrize("baseline_matches", [True, False])
def test_alternate_source_rejection_refreshes_preview_evidence_only_when_baseline_matches(
        baseline_matches):
    # The primary 4m span stays outside the crossing; only the 10m fallback
    # span crosses it. Width, verdict and sample count stay the same.
    line = LineString([(0, 0), (20, 0)])
    args = (box(-10, -2, 30, 2), box(-10, -5, 30, 5), None, unary_union([]),
            MultiPoint([(-999, -999)]), box(-2, 3, 22, 8))
    before = WidthEngine(*args, reject_crossing_spans=False)
    after = WidthEngine(*args, reject_crossing_spans=True)
    assessor = CctvAssessor(Point(0, 0), exclusions=())
    result = before.widths(line)
    row = {**review.result_fields(result),
           **classify_width_result(line, result, "synthetic", 2.0, assessor),
           "seg_uid": "evidence-only", "seg_id": "S1", "road_name": "synthetic",
           "road_bt_m": 2.0, "width_verified": False, "inherited": False,
           "route_usage": 3, "length_m": 20.0, "geometry": line}
    if not baseline_matches:
        row["width_min_m"] = 3.9
    segments = gpd.GeoDataFrame([row], crs=5186)
    original = segments.copy(deep=True)

    preview, rows, _ = review.review_segments(segments, before, after, assessor)

    assert segments.iloc[0].width_disagree_m == 6.0
    assert segments.iloc[0].cov_ngii == 1.0
    assert set(rows[0]["measurement_changed_fields"].split(",")) == {
        "width_disagree_m", "cov_ngii"}
    assert not rows[0]["classification_changed_fields"]
    assert rows[0]["baseline_matches_published"] is baseline_matches
    assert rows[0]["preview_applied"] is baseline_matches
    if baseline_matches:
        assert pd.isna(preview.iloc[0].width_disagree_m)
        assert preview.iloc[0].cov_ngii == 0.0
        for field in ("width_min_m", "width_src", "n_sample", "verdict", "route_usage"):
            assert preview[field].equals(segments[field])
    else:
        assert preview.equals(segments)
    assert preview.geometry.equals(original.geometry)
    assert segments.equals(original)
