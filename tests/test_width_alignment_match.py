"""Conservative geometry matching for narrow/wide centerline review."""
from __future__ import annotations

import pytest
from shapely.geometry import LineString, MultiLineString

from firelane.width_alignment import (
    NamedLine,
    classify_pair,
    coverage_pct,
    evaluate_pair,
    evaluate_pairs,
    heading_delta_deg,
    normalize_road_name,
)


def test_road_name_normalization_is_exact_not_prefix_matching():
    assert normalize_road_name("  동계천로  ") == "동계천로"
    assert normalize_road_name("필문대로\u3000289번길") == "필문대로289번길"
    assert normalize_road_name(None) == ""
    assert normalize_road_name(float("nan")) == ""
    assert normalize_road_name("동계천로") != normalize_road_name("동계천로53번길")


def test_heading_delta_is_undirected_and_reversal_stable():
    horizontal = LineString([(0, 0), (20, 0)])
    slight = LineString([(20, 2), (0, 0)])
    perpendicular = LineString([(10, -10), (10, 10)])

    assert heading_delta_deg(horizontal, horizontal.reverse()) == pytest.approx(0)
    assert heading_delta_deg(horizontal, slight) == pytest.approx(
        heading_delta_deg(horizontal.reverse(), slight.reverse())
    )
    assert heading_delta_deg(horizontal, perpendicular) == pytest.approx(90)


def test_coverage_is_segment_length_inside_three_metre_corridor():
    segment = LineString([(0, 0), (20, 0)])
    parallel = LineString([(0, 2), (20, 2)])
    crossing = LineString([(10, -10), (10, 10)])

    assert coverage_pct(segment, parallel) == pytest.approx(100)
    assert coverage_pct(segment, crossing) == pytest.approx(30)


@pytest.mark.parametrize(
    ("name_match", "heading", "coverage", "status"),
    [
        (True, 45.01, 100, "auto_excluded_crossing"),
        (False, 10, 29.99, "auto_excluded_other_road"),
        (True, 30, 50, "manual_topology_review"),
        (True, 31, 100, "ambiguous"),
        (False, 10, 30, "ambiguous"),
        (True, 10, 49.99, "ambiguous"),
    ],
)
def test_classification_thresholds(name_match, heading, coverage, status):
    result = classify_pair(
        name_match=name_match,
        heading_delta_deg=heading,
        coverage_3m_pct=coverage,
    )
    assert result.status == status
    assert result.reason


def test_crossing_precedence_wins_even_when_name_also_differs():
    result = classify_pair(
        name_match=False,
        heading_delta_deg=90,
        coverage_3m_pct=0,
    )
    assert result.status == "auto_excluded_crossing"


def test_evaluate_pair_exposes_required_diagnostics_and_no_verdict():
    result = evaluate_pair(
        LineString([(0, 0), (20, 0)]),
        LineString([(0, 2), (20, 2)]),
        " 테스트로 ",
        "테스트로",
        segment_key="S1",
        candidate_key="C1",
    )

    assert result.segment_key == "S1"
    assert result.candidate_key == "C1"
    assert result.name_match is True
    assert result.heading_delta_deg == pytest.approx(0)
    assert result.coverage_3m_pct == pytest.approx(100)
    assert result.longitudinal_overlap_pct == pytest.approx(100)
    assert result.status == "manual_topology_review"
    assert result.reason == "same_road_aligned_and_coverage_gte_50"
    assert not hasattr(result, "verdict")


def test_evaluate_pairs_returns_all_pairs_within_twelve_metres_not_only_nearest():
    segments = [NamedLine("S", "테스트로", LineString([(0, 0), (20, 0)]))]
    candidates = [
        NamedLine("near", "테스트로", LineString([(0, 2), (20, 2)])),
        NamedLine("also-near", "테스트로", LineString([(0, 10), (20, 10)])),
        NamedLine("outside", "테스트로", LineString([(0, 12.1), (20, 12.1)])),
    ]

    results = evaluate_pairs(segments, candidates)

    assert [result.candidate_key for result in results] == ["near", "also-near"]


def test_multiline_and_line_reversal_are_stable():
    segment = MultiLineString([[(0, 0), (10, 0)], [(10, 0), (20, 0)]])
    candidate = MultiLineString([[(0, 2), (10, 2)], [(10, 2), (20, 2)]])
    reversed_segment = MultiLineString(
        [[(20, 0), (10, 0)], [(10, 0), (0, 0)]]
    )
    reversed_candidate = MultiLineString(
        [[(20, 2), (10, 2)], [(10, 2), (0, 2)]]
    )

    first = evaluate_pair(segment, candidate, "같은길", "같은길")
    second = evaluate_pair(
        reversed_segment,
        reversed_candidate,
        "같은길",
        "같은길",
    )

    assert first.heading_delta_deg == pytest.approx(second.heading_delta_deg)
    assert first.coverage_3m_pct == pytest.approx(second.coverage_3m_pct)
    assert first.longitudinal_overlap_pct == pytest.approx(
        second.longitudinal_overlap_pct
    )
    assert first.status == second.status == "manual_topology_review"
