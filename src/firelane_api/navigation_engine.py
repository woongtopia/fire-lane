"""DB가 고정한 도로 상태로 한 경로를 계산한다(09 §4.3·§4.4).

기존 노드/구간 ID·방향·길이를 그대로 소비한다. GIS 노딩, 자동 스냅, 폭 추정,
폭의 0.3m 재차감은 하지 않는다. reference_width_m은 분석 폭의 대체값이 아니다.
동일 점수는 입력 정렬 후 처음 찾은 후보를 유지한다. 이는 재현성을 위한 구현
순서이며 아직 미정인 최종 평가의 동점 선정 정책을 확정한 것이 아니다.
"""
from __future__ import annotations

import heapq
import math
from dataclasses import dataclass
from itertools import count

from contracts.navigation import GraphSnapshot, RoadEdge, RoadState, RouteCalculation, RouteStep
from contracts.route_policy import ROUTE_POLICY_VERSION, STATUS_WEIGHT


def _identifier(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _finite_number(value: object) -> bool:
    return (isinstance(value, (int, float)) and not isinstance(value, bool)
            and math.isfinite(value))


def _number(value: object, *, positive: bool = False) -> bool:
    return _finite_number(value) and (value > 0 if positive else value >= 0)


def validate_snapshot(snapshot: GraphSnapshot) -> None:
    """누락·다른 차량·중복·잘못된 연결을 성공 경로나 임의 회색으로 숨기지 않는다."""
    if (not _identifier(snapshot.dataset_id) or not _identifier(snapshot.road_graph_version)
            or not _identifier(snapshot.vehicle_profile_id)):
        raise ValueError("snapshot identity is missing")
    if not all(_identifier(node) for node in snapshot.node_ids):
        raise ValueError("node identity is invalid")
    road_ids: set[str] = set()
    for edge in snapshot.edges:
        if not _identifier(edge.road_segment_id) or edge.road_segment_id in road_ids:
            raise ValueError("road identity is missing or duplicated")
        road_ids.add(edge.road_segment_id)
        if edge.from_node_id not in snapshot.node_ids or edge.to_node_id not in snapshot.node_ids:
            raise ValueError("road endpoint is not registered")
        if edge.from_node_id == edge.to_node_id:
            raise ValueError("road endpoints must differ")
        if edge.direction not in {"both", "forward"} or not _number(edge.length_m, positive=True):
            raise ValueError("road direction or length is invalid")
        if edge.reference_width_m is not None and not _number(edge.reference_width_m, positive=True):
            raise ValueError("reference width is invalid")
    state_ids: set[str] = set()
    for state in snapshot.states:
        if state.road_segment_id not in road_ids or state.road_segment_id in state_ids:
            raise ValueError("road state is unexpected or duplicated")
        state_ids.add(state.road_segment_id)
        if state.vehicle_profile_id != snapshot.vehicle_profile_id:
            raise ValueError("road state belongs to another vehicle")
        if type(state.version) is not int or state.version < 0:
            raise ValueError("road state version is invalid")
        if type(state.has_cctv) is not bool:
            raise ValueError("CCTV state is invalid")
        if state.analysis_state not in {"succeeded", "no_observation", "failed", "pending"}:
            raise ValueError("analysis state is invalid")
        if state.ai_color not in {None, "red", "yellow", "green"}:
            raise ValueError("analysis color is invalid")
        if state.analysis_state == "succeeded":
            if state.ai_color is None or not _identifier(state.analysis_result_id):
                raise ValueError("successful analysis must retain its color and result identity")
            if state.raw_free_width_m is None or state.free_width_m is None:
                raise ValueError("successful analysis must retain measured widths")
        elif state.ai_color is not None:
            raise ValueError("unconfirmed analysis must not carry a successful color")
        if state.effective_passability not in {"passable", "impassable", "review_required"}:
            raise ValueError("effective passability is invalid")
        if state.manual_judgment_id is not None:
            if (not _identifier(state.manual_judgment_id)
                    or state.effective_passability == "review_required"):
                raise ValueError("manual judgment must be currently applicable")
        elif state.ai_color is None and state.effective_passability == "passable":
            raise ValueError("unconfirmed analysis cannot confirm passage without a judgment")
        if state.raw_free_width_m is not None and not _number(state.raw_free_width_m):
            raise ValueError("raw analysis width is invalid")
        # 03 §3.7: 단회 차감 후 음수도 원본 그대로 보존한다. 0으로 잘라내지 않는다.
        if state.free_width_m is not None and not _finite_number(state.free_width_m):
            raise ValueError("deducted analysis width is invalid")
    if state_ids != road_ids:
        raise ValueError("snapshot must contain an explicit state for every road")


@dataclass(frozen=True)
class _Arc:
    edge: RoadEdge
    state: RoadState
    target: str
    direction: str
    cost: float | None  # None은 사람 판단으로 허용된 빨강의 미정 비용이다.


def _weight(state: RoadState) -> float | None:
    if state.ai_color == "red":
        return None
    return STATUS_WEIGHT[state.ai_color or "gray"]


def _arcs(snapshot: GraphSnapshot) -> dict[str, list[_Arc]]:
    states = {state.road_segment_id: state for state in snapshot.states}
    adjacency: dict[str, list[_Arc]] = {node: [] for node in snapshot.node_ids}
    for edge in sorted(snapshot.edges, key=lambda item: item.road_segment_id):
        state = states[edge.road_segment_id]
        if state.effective_passability == "impassable":
            continue
        if state.ai_color == "red" and not (
            state.manual_judgment_id is not None and state.effective_passability == "passable"
        ):
            continue
        weight = _weight(state)
        cost = None if weight is None else edge.length_m * weight
        if cost is not None and not math.isfinite(cost):
            raise ValueError("weighted distance is not finite")
        adjacency[edge.from_node_id].append(_Arc(edge, state, edge.to_node_id, "forward", cost))
        if edge.direction == "both":
            adjacency[edge.to_node_id].append(_Arc(edge, state, edge.from_node_id, "reverse", cost))
    return adjacency


def _shortest(
    adjacency: dict[str, list[_Arc]], origin: str, destination: str, *, lower_bound: bool = False,
) -> tuple[float, tuple[_Arc, ...]] | None:
    """음수가 아닌 비용의 최단 경로. 미정 비용의 0 하한은 영향 검사에만 쓴다."""
    serial = count()
    pending = [(0.0, next(serial), origin)]
    distances = {origin: 0.0}
    previous: dict[str, tuple[str, _Arc]] = {}
    while pending:
        distance, _, node = heapq.heappop(pending)
        if distance != distances[node]:
            continue
        if node == destination:
            steps = []
            while node != origin:
                node, arc = previous[node]
                steps.append(arc)
            return distance, tuple(reversed(steps))
        for arc in adjacency[node]:
            if arc.cost is None and not lower_bound:
                continue
            candidate = distance + (arc.cost if arc.cost is not None else 0.0)
            if not math.isfinite(candidate):
                raise ValueError("route cost is not finite")
            if candidate < distances.get(arc.target, math.inf):
                distances[arc.target] = candidate
                previous[arc.target] = (node, arc)
                heapq.heappush(pending, (candidate, next(serial), arc.target))
    return None


def calculate_route(
    snapshot: GraphSnapshot, origin_node_id: str, destination_node_id: str,
) -> RouteCalculation:
    """스냅샷을 변경하지 않고 단일 후보·도달 불가·필수 정책 미정을 구분한다."""
    validate_snapshot(snapshot)
    if origin_node_id not in snapshot.node_ids or destination_node_id not in snapshot.node_ids:
        raise ValueError("route endpoint is not registered")
    adjacency = _arcs(snapshot)
    result = _shortest(adjacency, origin_node_id, destination_node_id)
    if any(arc.cost is None for arcs in adjacency.values() for arc in arcs):
        optimistic = _shortest(adjacency, origin_node_id, destination_node_id, lower_bound=True)
        # 미정 가중치는 음수가 아닌 경로 비용이라는 전제 아래 0이 하한이다.
        # 이 하한조차 현재 후보보다 작지 않으면 해당 미정 값은 선정에 필요 없다.
        # 하한을 추천 점수나 새 사람 판단 정책으로 출력/저장하지 않는다.
        if optimistic is not None and (result is None or optimistic[0] < result[0]):
            return RouteCalculation(
                job_status="failed", route_status=None, reason_code="policy_unresolved",
                distance_m=None, weighted_cost=None, segments=(), contains_unconfirmed=False,
                policy_version=ROUTE_POLICY_VERSION,
            )
    if result is None:
        return RouteCalculation(
            job_status="completed", route_status="unreachable", reason_code="no_passable_route",
            distance_m=None, weighted_cost=None, segments=(), contains_unconfirmed=False,
            policy_version=ROUTE_POLICY_VERSION,
        )
    score, arcs = result
    steps = tuple(RouteStep(
        sequence_no=index, road_segment_id=arc.edge.road_segment_id, direction=arc.direction,
        analysis_result_id=arc.state.analysis_result_id, road_status_version=arc.state.version,
        snapshot_color=arc.state.ai_color, analysis_state=arc.state.analysis_state,
        has_cctv=arc.state.has_cctv, manual_judgment_id=arc.state.manual_judgment_id,
        effective_passability=arc.state.effective_passability,
    ) for index, arc in enumerate(arcs, start=1))
    distance = math.fsum(arc.edge.length_m for arc in arcs)
    return RouteCalculation(
        job_status="completed", route_status="available", reason_code=None,
        distance_m=distance, weighted_cost=score, segments=steps,
        contains_unconfirmed=any(arc.state.ai_color is None
                                 or arc.state.effective_passability == "review_required"
                                 for arc in arcs),
        policy_version=ROUTE_POLICY_VERSION,
    )
