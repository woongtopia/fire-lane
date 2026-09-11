"""범위 재검사는 수동 결론이나 도로 연결 확정을 대신하지 않는다."""
import json
import shutil
import subprocess

import geopandas as gpd
import pytest
from shapely.geometry import LineString, box
from unmatched_wide_review import (
    TEMPLATE,
    _automatic_summary,
    _candidate_diagnostics,
    _candidate_id,
)


def segments(*lines):
    return gpd.GeoDataFrame(
        {
            "seg_uid": [f"seg-{i}" for i in range(len(lines))],
            "road_name": [f"road-{i}" for i in range(len(lines))],
            "verdict": ["clear"] * len(lines),
            "width_min_m": [4.0] * len(lines),
        },
        geometry=list(lines), crs=5186,
    )


def test_outside_scope_remains_automatic_d_even_beside_clear_segment():
    candidate = LineString([(0, 0), (10, 0)])
    result = _candidate_diagnostics(candidate, segments(candidate), box(20, -10, 40, 10))
    assert result["automatic_status"] == "out_of_scope"
    assert result["automatic_decision"] == "D"
    assert result["scope_distance_m"] == 10
    assert result["nearest_verdict"] == "clear"
    assert result["coverage_3m_pct"] == 100
    assert not result["needs_connection_review"]
    assert "judgement_code" not in result


def test_nearest_at_crossing_is_not_confirmed_match_or_safe():
    candidate = LineString([(-50, 0), (50, 0)])
    cross_road = LineString([(0, -50), (0, 50)])
    result = _candidate_diagnostics(candidate, segments(cross_road), box(-60, -60, 60, 60))
    assert result["nearest_distance_m"] == 0
    assert result["coverage_3m_pct"] == pytest.approx(6)
    assert result["automatic_status"] == "in_scope_nearby"
    assert result["automatic_decision"] == ""
    assert result["needs_connection_review"]


def test_multiple_short_edges_cover_candidate_but_still_need_connection_review():
    candidate = LineString([(0, 0), (100, 0)])
    first = LineString([(0, 1), (50, 1)])
    second = LineString([(50, 1), (100, 1)])
    result = _candidate_diagnostics(candidate, segments(first, second), box(-10, -10, 110, 10))
    assert result["coverage_3m_pct"] == 100
    assert result["nearby_segment_count"] == 2
    assert result["needs_connection_review"]
    assert result["automatic_decision"] == ""


def test_partial_scope_uses_intersection_like_segment_output():
    candidate = LineString([(0, 0), (100, 0)])
    result = _candidate_diagnostics(candidate, segments(), box(25, -10, 75, 10))
    assert result["in_judgment_scope"]
    assert result["scope_coverage_pct"] == 50
    assert result["automatic_status"] == "in_scope_unmatched"
    assert result["nearest_distance_m"] is None
    assert result["nearest_seg_uid"] == ""


def test_twelve_meter_search_boundary_and_summary():
    candidate = LineString([(0, 0), (10, 0)])
    scope = box(-100, -100, 100, 100)
    at_boundary = _candidate_diagnostics(
        candidate, segments(LineString([(0, 12), (10, 12)])), scope,
    )
    too_far = _candidate_diagnostics(
        candidate, segments(LineString([(0, 12.001), (10, 12.001)])), scope,
    )
    outside = _candidate_diagnostics(candidate, segments(), box(20, 20, 30, 30))
    assert at_boundary["automatic_status"] == "in_scope_nearby"
    assert too_far["automatic_status"] == "in_scope_unmatched"
    summary = _automatic_summary([at_boundary, too_far, outside])
    assert summary["total"] == 3
    assert summary["in_scope"] == 2
    assert summary["out_of_scope"] == 1
    assert summary["in_scope_nearby"] == 1
    assert summary["in_scope_unmatched"] == 1


def test_stable_candidate_id_is_independent_of_line_direction():
    candidate = LineString([(126.92, 35.15), (126.921, 35.151)])
    assert _candidate_id(candidate, "밤실로", 7) == _candidate_id(candidate.reverse(), "밤실로", 7)
    assert _candidate_id(candidate, "밤실로", 7) != _candidate_id(candidate, "밤실로", 8)


@pytest.mark.skipif(shutil.which("node") is None, reason="브라우저 저장소 검사는 Node 필요")
def test_manual_answers_migrate_across_builds_without_automatic_d_or_lost_notes():
    reader = TEMPLATE.split("function readAnswers(){", 1)[1].split("function saveAnswers", 1)[0]
    script = """
const ITEMS=[{id:'one',automatic_decision:'D'},{id:'two'}];
const META={storage_key:'review_hash',legacy_storage_prefix:'review_hash_'};
const data=new Map([
 ['review_hash_old',JSON.stringify({one:{decision:'A',note:'현장 확인',updated_at:'2026-09-01'},two:{decision:'E',note:'메모'}})],
 ['review_hash_new',JSON.stringify({one:{decision:'B',note:'도로 연결 확인',updated_at:'2026-09-09'}})]
]);
const localStorage={get length(){return data.size},key:i=>[...data.keys()][i],getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v)};
""" + "function readAnswers(){" + reader + """
const merged=readAnswers();
data.set('review_hash','{}');
console.log(JSON.stringify({merged,reset:readAnswers(),legacyKept:data.has('review_hash_old')}));
"""
    result = subprocess.run(["node", "-e", script], capture_output=True, text=True,
                            encoding="utf-8", check=True)
    output = json.loads(result.stdout)
    assert output["merged"]["one"]["decision"] == "B"
    assert output["merged"]["one"]["note"] == "도로 연결 확인"
    assert output["merged"]["two"]["decision"] == "E"
    assert output["merged"]["two"]["note"] == "메모"
    assert output["reset"] == {}
    assert output["legacyKept"]


@pytest.mark.skipif(shutil.which("node") is None, reason="페이지 JS 구문 검사는 Node 필요")
def test_review_page_javascript_parses():
    script = TEMPLATE.split("<script>", 1)[1].split("</script>", 1)[0]
    subprocess.run(["node", "-e", "new Function(" + json.dumps(script) + ")"],
                   capture_output=True, text=True, encoding="utf-8", check=True)
