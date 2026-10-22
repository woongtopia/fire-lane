"""서버 경로 정책의 합성 그래프 회귀 검사. 실제 도로/DB 통합 검증과 구분한다."""
from __future__ import annotations

from copy import deepcopy
from dataclasses import replace

import pytest

from contracts.navigation import TEMPORARY_VEHICLE_ID, GraphSnapshot, RoadEdge, RoadState
from contracts.route_policy import ROUTE_POLICY_VERSION
from firelane_api.navigation_engine import calculate_route, validate_snapshot


def state(road_id, color=None, *, version=0, manual=None, effective=None, analysis_state=None):
    # 합성 분석 성공값: 임시 차량 2.5m, 차감 0.3m에 맞춘 색별 폭이다.
    widths = {"green": (3.5, 3.2), "yellow": (2.9, 2.6), "red": (2.6, 2.3)}
    raw_width, free_width = widths.get(color, (None, None))
    return RoadState(
        road_id, TEMPORARY_VEHICLE_ID, version,
        analysis_state or ("succeeded" if color else "no_observation"), False, color,
        f"analysis-{road_id}" if color else None,
        effective or ("impassable" if color == "red" else "passable" if color else "review_required"),
        manual_judgment_id=manual,
        raw_free_width_m=raw_width, free_width_m=free_width,
    )


def graph(edges, states, *, nodes=None):
    return GraphSnapshot(
        "simulation", "test-graph-1", TEMPORARY_VEHICLE_ID,
        frozenset(nodes or {node for edge in edges for node in (edge.from_node_id, edge.to_node_id)}),
        tuple(edges), tuple(states),
    )


def ids(result):
    return [step.road_segment_id for step in result.segments]


def test_gray_remains_unconfirmed_even_with_wide_reference_width():
    snapshot = graph([RoadEdge("gray", "a", "b", 10, reference_width_m=30)], [state("gray")])
    before = deepcopy(snapshot)
    result = calculate_route(snapshot, "a", "b")
    assert result.route_status == "available"
    assert result.distance_m == 10
    assert result.weighted_cost == 50
    assert result.contains_unconfirmed is True
    assert result.policy_version == ROUTE_POLICY_VERSION
    assert result.segments[0].snapshot_color is None
    assert result.segments[0].analysis_state == "no_observation"
    assert result.segments[0].effective_passability == "review_required"
    assert snapshot == before
    assert snapshot.states[0].free_width_m is None
    assert snapshot.states[0].raw_free_width_m is None


def test_negative_deducted_width_is_preserved_and_red_is_normally_excluded():
    red = replace(state("red", "red"), raw_free_width_m=0.1, free_width_m=-0.2)
    snapshot = graph([RoadEdge("red", "a", "b", 10)], [red])
    before = deepcopy(snapshot)
    result = calculate_route(snapshot, "a", "b")
    assert result.job_status == "completed"
    assert result.route_status == "unreachable"
    assert result.reason_code == "no_passable_route"
    assert snapshot == before
    assert snapshot.states[0].free_width_m == -0.2


def test_weighted_route_can_take_longer_green_detour_and_distance_is_not_score():
    snapshot = graph([
        RoadEdge("short-gray", "a", "b", 10),
        RoadEdge("detour-yellow", "a", "c", 12),
        RoadEdge("detour-green", "c", "b", 15),
    ], [state("short-gray"), state("detour-yellow", "yellow"), state("detour-green", "green")])
    result = calculate_route(snapshot, "a", "b")
    assert ids(result) == ["detour-yellow", "detour-green"]
    assert result.distance_m == 27
    assert result.weighted_cost == 39
    assert result.contains_unconfirmed is False
    assert [step.sequence_no for step in result.segments] == [1, 2]


def test_shorter_gray_can_still_win_over_very_long_green():
    snapshot = graph([
        RoadEdge("gray", "a", "b", 2), RoadEdge("green", "a", "b", 11),
    ], [state("gray"), state("green", "green")])
    assert ids(calculate_route(snapshot, "a", "b")) == ["gray"]


def test_parallel_roads_are_preserved_and_status_change_changes_same_od_route():
    edges = [RoadEdge("direct", "a", "b", 10), RoadEdge("parallel", "a", "b", 11)]
    snapshot = graph(edges, [state("direct", "green", version=1), state("parallel", "yellow")])
    first = calculate_route(snapshot, "a", "b")
    assert ids(first) == ["direct"]
    assert first.segments[0].road_status_version == 1
    updated = replace(snapshot, states=(state("direct", "red", version=2), state("parallel", "yellow")))
    second = calculate_route(updated, "a", "b")
    assert ids(second) == ["parallel"]
    assert snapshot.states[0].ai_color == "green"


@pytest.mark.parametrize("color,effective", [("red", "impassable"), ("red", "review_required"),
                                             ("red", "passable"), ("green", "impassable")])
def test_red_without_valid_judgment_or_effective_block_is_unreachable(color, effective):
    snapshot = graph([RoadEdge("blocked", "a", "b", 10)],
                     [state("blocked", color, effective=effective)])
    result = calculate_route(snapshot, "a", "b")
    assert result.job_status == "completed"
    assert result.route_status == "unreachable"
    assert result.reason_code == "no_passable_route"
    assert result.segments == ()
    assert result.distance_m is None


def test_forward_only_is_respected_and_both_reports_reverse():
    forward = graph([RoadEdge("oneway", "a", "b", 10, direction="forward")], [state("oneway")])
    assert calculate_route(forward, "a", "b").route_status == "available"
    assert calculate_route(forward, "b", "a").route_status == "unreachable"
    both = replace(forward, edges=(replace(forward.edges[0], direction="both"),))
    assert calculate_route(both, "b", "a").segments[0].direction == "reverse"


def test_manual_block_wins_and_active_judgment_id_is_retained():
    snapshot = graph([
        RoadEdge("blocked", "a", "b", 1), RoadEdge("allowed", "a", "b", 2),
    ], [state("blocked", "green", manual="judgment-block", effective="impassable"),
        state("allowed", "yellow", manual="judgment-allow")])
    result = calculate_route(snapshot, "a", "b")
    assert ids(result) == ["allowed"]
    assert result.segments[0].manual_judgment_id == "judgment-allow"
    assert result.segments[0].snapshot_color == "yellow"


def test_manual_red_allow_cost_is_unresolved_when_it_can_affect_route():
    snapshot = graph([
        RoadEdge("allowed-red", "a", "b", 1), RoadEdge("green", "a", "b", 100),
    ], [state("allowed-red", "red", manual="judgment-allow", effective="passable"),
        state("green", "green")])
    result = calculate_route(snapshot, "a", "b")
    assert result.job_status == "failed"
    assert result.route_status is None
    assert result.reason_code == "policy_unresolved"
    assert result.segments == ()
    assert result.weighted_cost is None


def test_manual_red_allow_as_only_route_is_not_claimed_unreachable():
    snapshot = graph([RoadEdge("red", "a", "b", 10)],
                     [state("red", "red", manual="judgment", effective="passable")])
    assert calculate_route(snapshot, "a", "b").reason_code == "policy_unresolved"


def test_irrelevant_manual_red_allow_does_not_block_initial_policy():
    snapshot = graph([
        RoadEdge("green", "a", "b", 10), RoadEdge("remote-red", "c", "d", 1),
        RoadEdge("long-access", "a", "e", 20), RoadEdge("far-red", "e", "b", 1),
    ], [state("green", "green"),
        state("remote-red", "red", manual="j1", effective="passable"),
        state("long-access", "green"),
        state("far-red", "red", manual="j2", effective="passable")])
    assert ids(calculate_route(snapshot, "a", "b")) == ["green"]
    # 무관한 미정 도로가 있어도 정상 도달 불가와 계산 실패를 구분한다.
    assert calculate_route(snapshot, "a", "c").reason_code == "no_passable_route"


def test_same_node_is_zero_distance_without_inventing_segments():
    snapshot = graph([], [], nodes={"a"})
    result = calculate_route(snapshot, "a", "a")
    assert result.route_status == "available"
    assert result.distance_m == result.weighted_cost == 0
    assert result.segments == ()


def test_directional_chain_preserves_ids_versions_and_metadata():
    snapshot = graph([
        RoadEdge("DM-1", "RN-1-1", "RN-2-2", 3),
        RoadEdge("DM-2", "RN-3-3", "RN-2-2", 4),
    ], [state("DM-1", version=3, analysis_state="failed"),
        replace(state("DM-2", "yellow", version=7), has_cctv=True)])
    result = calculate_route(snapshot, "RN-1-1", "RN-3-3")
    assert ids(result) == ["DM-1", "DM-2"]
    assert [step.direction for step in result.segments] == ["forward", "reverse"]
    assert [step.road_status_version for step in result.segments] == [3, 7]
    assert result.segments[0].analysis_state == "failed"
    assert result.segments[1].has_cctv is True


@pytest.mark.parametrize("change", [
    {"states": ()},
    {"edges": (RoadEdge("road", "a", "missing", 10),)},
    {"edges": (RoadEdge("road", "a", "a", 10),)},
    {"edges": (RoadEdge("road", "a", "b", float("nan")),)},
    {"edges": (RoadEdge("road", "a", "b", -1),)},
    {"edges": (RoadEdge("road", "a", "b", 0),)},
    {"edges": (RoadEdge("road", "a", "b", True),)},
    {"edges": (RoadEdge("road", "a", "b", 1, direction="reverse"),)},
    {"edges": (RoadEdge("road", "a", "b", 1, reference_width_m=0),)},
    {"states": (replace(state("road"), vehicle_profile_id="other"),)},
    {"states": (replace(state("road"), version=True),)},
    {"states": (replace(state("road"), version=-1),)},
    {"states": (replace(state("road"), ai_color="green"),)},
    {"states": (replace(state("road"), analysis_state="missing"),)},
    {"states": (replace(state("road", "green"), analysis_result_id=None),)},
    {"states": (replace(state("road", "green"), raw_free_width_m=None),)},
    {"states": (replace(state("road", "green"), free_width_m=None),)},
    {"states": (replace(state("road"), raw_free_width_m=-0.1),)},
    {"states": (replace(state("road"), raw_free_width_m=True),)},
    {"states": (replace(state("road"), free_width_m=True),)},
    {"states": (replace(state("road"), free_width_m=float("nan")),)},
    {"states": (replace(state("road"), effective_passability="passable"),)},
    {"states": (replace(state("road"), manual_judgment_id="not-applicable"),)},
    {"states": (replace(state("road"), free_width_m=float("inf")),)},
    {"states": (state("road"), state("road"))},
    {"edges": (RoadEdge("road", "a", "b", 1), RoadEdge("road", "b", "a", 1))},
])
def test_invalid_snapshot_is_rejected_instead_of_fabricated(change):
    snapshot = graph([RoadEdge("road", "a", "b", 10)], [state("road")])
    with pytest.raises(ValueError):
        validate_snapshot(replace(snapshot, **change))


def test_unregistered_endpoint_is_not_automatically_snapped():
    snapshot = graph([RoadEdge("road", "a", "b", 10)], [state("road")])
    with pytest.raises(ValueError, match="endpoint"):
        calculate_route(snapshot, "126.92,35.14", "b")


def test_reordering_provider_rows_does_not_change_equal_cost_selection():
    snapshot = graph([
        RoadEdge("parallel-z", "a", "b", 10), RoadEdge("parallel-a", "a", "b", 10),
    ], [state("parallel-z", "green"), state("parallel-a", "green")])
    result = calculate_route(snapshot, "a", "b")
    assert result == calculate_route(replace(snapshot, edges=tuple(reversed(snapshot.edges))), "a", "b")
