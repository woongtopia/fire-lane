"""Synthetic gap searches distinguish review signals from route admission."""
import json

import geopandas as gpd
import pytest
from centerline_gap_review import SearchParameters, _features, audit_centerlines, prepare_output
from shapely.geometry import LineString, Point, box


def centers(lines, widths=None, names=None, non_vehicular=None):
    return gpd.GeoDataFrame({
        "도로명": names or [""] * len(lines),
        "도로폭": widths if widths is not None else [7.5] * len(lines),
        "non_vehicular": non_vehicular or [False] * len(lines),
    }, geometry=lines, crs=5186)


def network(lines):
    return gpd.GeoDataFrame({
        "RDS_MAN_NO": [str(i) for i in range(len(lines))],
        "RN": ["existing"] * len(lines),
        "seg_uid": [f"uid-{i}" for i in range(len(lines))],
    }, geometry=lines, crs=5186)


def audit(c, roads=None, segments=None, buildings=None, scope=None, **kwargs):
    roads = roads if roads is not None else network([])
    return audit_centerlines(
        c, roads, segments if segments is not None else roads,
        gpd.GeoDataFrame(geometry=buildings or [], crs=5186),
        scope if scope is not None else box(-100, -100, 100, 100), **kwargs)


def test_connected_tiny_pieces_make_a_gap_without_inventing_geometry():
    pieces = [LineString([(0, i * 2), (0, (i + 1) * 2)]) for i in range(10)]
    c = centers(pieces); original = c.copy(deep=True)
    rows, groups, quality = audit(c)
    assert len(rows) == 10 and len(groups) == 1
    assert groups[0]["published_gap_m"] == 20
    assert groups[0]["length_m"] == 20
    assert groups[0]["published"]["terminal_endpoint_count"] == 2
    assert quality["candidate_center_rows"] == 10
    assert all("source_gap" in row["flags"] for row in rows)
    assert c.equals(original)
    assert not any("verdict" in row for row in rows)


def test_duplicate_and_reversed_sources_do_not_double_count_or_change_id():
    line = LineString([(0, 0), (0, 20)])
    rows, groups, quality = audit(centers([line, line.reverse()]))
    _, other, _ = audit(centers([line.reverse()]))
    assert len(rows) == 1 and quality["duplicate_center_rows"] == 1
    assert groups[0]["group_id"] == other[0]["group_id"]
    assert groups[0]["published_gap_m"] == 20


def test_conflicting_attributes_on_same_geometry_do_not_inflate_group_gap():
    line = LineString([(0, 0), (0, 3)])
    rows, groups, quality = audit(centers([line, line], widths=[6, 7]))
    assert rows == groups == []
    assert quality["below_group_minimum_center_rows"] == 2


def test_existing_source_but_missing_published_line_is_separate_signal():
    line = LineString([(0, 0), (0, 20)])
    rows, _, _ = audit(centers([line]), network([line]), network([]))
    assert "source_present_published_gap" in rows[0]["flags"]
    assert "source_gap" not in rows[0]["flags"]
    assert rows[0]["source"]["coverage_pct"] == 100


def test_source_gap_elsewhere_does_not_explain_current_published_gap():
    whole = LineString([(0, 0), (40, 0)])
    left = LineString([(0, 0), (20, 0)])
    right = LineString([(20, 0), (40, 0)])
    rows, groups, _ = audit(centers([whole]), network([right]), network([left]))
    for row in [rows[0], groups[0]]:
        assert "source_gap" not in row["flags"]
        assert "source_present_published_gap" in row["flags"]
        assert row["current_gap_absent_source_m"] == 0
        assert row["current_gap_in_source_m"] == 17


def test_mixed_current_gap_keeps_both_provenance_flags_and_lengths():
    whole = LineString([(0, 0), (60, 0)])
    left = LineString([(0, 0), (20, 0)])
    right = LineString([(40, 0), (60, 0)])
    rows, groups, _ = audit(centers([whole]), network([right]), network([left]))
    for row in [rows[0], groups[0]]:
        assert {"source_gap", "source_present_published_gap"} <= set(row["flags"])
        assert row["current_gap_absent_source_m"] == 14
        assert row["current_gap_in_source_m"] == 23


@pytest.mark.parametrize("source,zero_field,excluded_flag", [
    (LineString([(-20, 0), (-2.9999999, 0)]),
     "current_gap_in_source_m", "source_present_published_gap"),
    (LineString([(3.0000001, 0), (40, 0)]),
     "current_gap_absent_source_m", "source_gap"),
])
def test_boundary_slivers_reported_as_zero_do_not_create_provenance_flags(
        source, zero_field, excluded_flag):
    whole = LineString([(0, 0), (40, 0)])
    rows, groups, _ = audit(centers([whole]), network([source]), network([]))
    for row in [rows[0], groups[0]]:
        assert row[zero_field] == 0
        assert excluded_flag not in row["flags"]
        assert len(set(row["flags"]) & {"source_gap", "source_present_published_gap"}) == 1


def test_group_building_overlap_uses_union_despite_conflicting_source_attributes():
    whole = LineString([(0, 0), (40, 0)])
    _, groups, _ = audit(centers([whole, whole], widths=[7, 8]),
                         buildings=[box(5, -1, 15, 1)])
    assert groups[0]["building_overlap_m"] == 10
    assert groups[0]["length_m"] == 40
    assert groups[0]["current_gap_absent_source_m"] == 40


def test_parallel_offset_remains_candidate_needing_alignment_review():
    line = LineString([(0, 0), (0, 30)])
    parallel = LineString([(5, 0), (5, 30)])
    rows, groups, _ = audit(centers([line]), network([parallel]))
    assert len(groups) == 1
    assert "parallel_or_position_offset_review" in rows[0]["flags"]
    assert rows[0]["alignment_candidates"][0]["same_name"] is False


def test_crossing_at_midpoint_is_not_two_endpoint_connections_or_parallel():
    line = LineString([(0, -30), (0, 30)])
    crossing = LineString([(-30, 0), (30, 0)])
    rows, _, _ = audit(centers([line]), network([crossing]))
    assert "no_direct_endpoint_candidate" in rows[0]["flags"]
    assert "parallel_or_position_offset_review" not in rows[0]["flags"]
    assert rows[0]["published"]["endpoint_nearby_counts"] == [0, 0]
    assert rows[0]["published"]["coverage_pct"] == 10


def test_nonvehicular_unknown_width_building_overlap_are_retained_as_warnings():
    line = LineString([(0, 0), (0, 20)])
    rows, _, _ = audit(centers([line], widths=[None], non_vehicular=[True]),
                       buildings=[box(-1, 5, 1, 15)])
    assert {"non_vehicular_source", "nominal_width_unknown", "building_overlap_review"} <= set(rows[0]["flags"])
    assert rows[0]["building_overlap_m"] == 10


def test_scope_coverage_does_not_report_outside_parts_as_missing():
    line = LineString([(0, 0), (0, 40)])
    rows, groups, _ = audit(centers([line]), scope=box(-5, 10, 5, 30))
    assert rows[0]["source_length_m"] == 40
    assert rows[0]["scope_length_m"] == groups[0]["length_m"] == 20


def test_published_covered_line_is_not_a_gap_even_if_absent_in_original_source():
    line = LineString([(0, 0), (0, 20)])
    rows, groups, quality = audit(centers([line]), network([]), network([line]))
    assert rows == groups == []
    assert quality["published_covered_center_rows"] == 1


def test_points_are_counted_and_endpoint_proximity_is_not_added_geometry():
    a = LineString([(0, 0), (0, 10)])
    b = LineString([(0, 10.4), (0, 20.4)])
    _, groups, quality = audit(centers([a, b, Point(1, 1)]))
    assert len(groups) == 1 and groups[0]["length_m"] == 20
    assert quality["non_line_center_rows"] == 1


def test_invalid_crs_and_search_parameters_fail():
    c = centers([LineString([(0, 0), (0, 20)])])
    c = c.set_crs(None, allow_override=True)
    with pytest.raises(ValueError, match="CRS"):
        audit(c)
    with pytest.raises(ValueError):
        SearchParameters(coverage_buffer_m=float("nan"))
    with pytest.raises(ValueError):
        SearchParameters(minimum_uncovered_pct=101)


def test_review_output_refuses_existing_directory_and_protected_data(tmp_path):
    with pytest.raises(FileExistsError):
        prepare_output(tmp_path)
    from firelane.paths import PROCESSED
    with pytest.raises(ValueError, match="outside"):
        prepare_output(PROCESSED / "new-gap-review")


def test_wide_candidates_can_be_read_by_existing_review_viewer(tmp_path):
    from unmatched_wide_review import _read_candidates
    line = LineString([(190000, 440000), (190000, 440020)])
    rows, _, _ = audit(centers([line]), scope=box(189900, 439900, 190100, 440100))
    path = tmp_path / "wide.geojson"
    path.write_text(json.dumps(_features(rows)), encoding="utf-8")
    result = _read_candidates(path, 1)
    assert len(result) == 1 and result.iloc[0]["도로폭"] == 7.5
