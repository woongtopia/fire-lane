"""Catalog/경로 계산의 저장소 독립 입력 계약 (09 §3.1·4, 03 §3.9~12).

팀장 제공 RN/seg_uid를 그대로 받는다. 좌표로 노드 ID를 다시 만들지 않는다.
RoadState는 같은 트랜잭션에서 고정한 차량별 현재 상태다. missing 관측은
analysis_state=no_observation으로 옮기며 폭 null과 review_required는 보존한다.
manual_judgment_id는 공급자가 범위·만료·현재 버전을 검증한 active 판단만 담는다.
이 계약/임시 차량 정의는 DB 적재·실차 제원 확인의 증거가 아니다.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Literal

TEMPORARY_VEHICLE_ID = "vehicle-midsize-pumper-team-v1"
TEMPORARY_VEHICLE_WIDTH_M = 2.5
# 경로 성공률 KPI의 두 번째 차량(2026-10-28 사용자 결정, DECISIONS §368). 폭은 sources.yaml
# vehicle_profiles.items.pump_light(KFS-1-0073-2025-00 경형 전폭 "1.9 이하")의 규격 상한이며
# 실측·미러 포함 범위는 미확인이다. DB 행은 tools/db_load_roads.py가 같은 대장에서 넣는다.
NARROW_VEHICLE_ID = "vehicle-narrow-pumper-team-v1"
NARROW_VEHICLE_WIDTH_M = 1.9
# API가 받는 차량과 DB 행이 가져야 할 판정 폭. DB 폭이 다르면 서비스는 진행하지 않는다.
TEAM_VEHICLE_WIDTHS_M = {
    TEMPORARY_VEHICLE_ID: TEMPORARY_VEHICLE_WIDTH_M,
    NARROW_VEHICLE_ID: NARROW_VEHICLE_WIDTH_M,
}


@dataclass(frozen=True)
class VehicleProfile:
    id: str
    name: str
    input_width_m: float | None
    width_basis: str
    source_ref: str


# 2026-10-22 팀장 인계/사용자 요청: 시연 임시값 한 대. 실제 제원·미러 범위 미확인.
TEMPORARY_VEHICLE = VehicleProfile(
    TEMPORARY_VEHICLE_ID, "중형 펌프차 (팀 시연 임시값)", TEMPORARY_VEHICLE_WIDTH_M,
    "temporary_team_demo", "team-handoff-2026-10-22:temporary-2.5m",
)


@dataclass(frozen=True)
class AnalysisConfig:
    id: str
    algorithm_version: str
    passage_deduction_m: float
    yellow_upper_m: float


@dataclass(frozen=True)
class CatalogSnapshot:
    dataset_id: str
    dataset_kind: Literal["real", "simulation"]
    road_graph_version: str
    road_data_url: str
    vehicle_profiles: tuple[VehicleProfile, ...]
    analysis_configs: tuple[AnalysisConfig, ...]


@dataclass(frozen=True)
class RoadEdge:
    road_segment_id: str
    from_node_id: str
    to_node_id: str
    length_m: float
    direction: Literal["both", "forward"] = "both"
    reference_width_m: float | None = None


@dataclass(frozen=True)
class RoadState:
    road_segment_id: str
    vehicle_profile_id: str
    version: int
    analysis_state: Literal["succeeded", "no_observation", "failed", "pending"]
    has_cctv: bool
    ai_color: Literal["green", "yellow", "red"] | None
    analysis_result_id: str | None
    effective_passability: Literal["passable", "impassable", "review_required"]
    manual_judgment_id: str | None = None
    raw_free_width_m: float | None = None
    free_width_m: float | None = None


@dataclass(frozen=True)
class GraphSnapshot:
    dataset_id: str
    road_graph_version: str
    vehicle_profile_id: str
    node_ids: frozenset[str]
    edges: tuple[RoadEdge, ...]
    states: tuple[RoadState, ...]


@dataclass(frozen=True)
class ExpectedRoadVersion:
    road_segment_id: str
    version: int


@dataclass(frozen=True)
class RouteCommand:
    control_session_id: str
    origin_node_id: str
    destination_node_id: str
    vehicle_profile_id: str
    analysis_job_id: str | None
    expected_road_versions: tuple[ExpectedRoadVersion, ...]


@dataclass(frozen=True)
class AnalysisLink:
    """같은 자료·차량의 성공하고 현재 게시된 분석만 공급한다."""

    analysis_job_id: str
    client_run_id: str
    requested_at: datetime
    deadline_at: datetime


@dataclass(frozen=True)
class RouteStep:
    sequence_no: int
    road_segment_id: str
    direction: Literal["forward", "reverse"]
    analysis_result_id: str | None
    road_status_version: int
    snapshot_color: Literal["green", "yellow", "red"] | None
    analysis_state: str
    has_cctv: bool
    manual_judgment_id: str | None
    effective_passability: str


@dataclass(frozen=True)
class RouteCalculation:
    job_status: Literal["completed", "failed"]
    route_status: Literal["available", "unreachable"] | None
    reason_code: str | None
    distance_m: float | None
    weighted_cost: float | None
    segments: tuple[RouteStep, ...]
    contains_unconfirmed: bool
    policy_version: str
