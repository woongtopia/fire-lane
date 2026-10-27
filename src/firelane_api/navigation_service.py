"""catalog/경로 서비스와 저장소 연결 경계.

HTTP·계산은 독립 검사할 수 있다. 실제 DataSource/Repository는 navigation_db가 구현하고
API 시작 때 저장소(DB·근거 파일)가 있으면 연결한다(DECISIONS §336).
운영에서 메모리 자료나 정적 GIS 폭으로 대체하지 않으며 미연결은 503이다.
쓰기 구현은 전달받은 ScopedTransaction을 써서 api_request와 함께 확정해야 한다.
"""
from __future__ import annotations

import hashlib
import math
import uuid
from collections.abc import Callable
from dataclasses import asdict, dataclass
from datetime import UTC, datetime, timedelta
from typing import Protocol
from urllib.parse import urlsplit

from contracts.api_v1 import DATASETS
from contracts.navigation import (
    TEAM_VEHICLE_WIDTHS_M,
    AnalysisLink,
    CatalogSnapshot,
    GraphSnapshot,
    RouteCalculation,
    RouteCommand,
)
from firelane_api import audit
from firelane_api.auth import RequestContext
from firelane_api.errors import ApiError
from firelane_api.idempotency import ScopedTransaction, canonical_json, validate_idempotency_key
from firelane_api.navigation_engine import calculate_route, validate_snapshot

# 03 §3.4 vehicle_profile.width_basis의 허용 값. DB 행(§317·§368 팀 임시 차량은 unknown)을 그대로 받는다.
VEHICLE_WIDTH_BASES = ("body", "mirror_included", "unknown")


@dataclass(frozen=True)
class ControlSession:
    session_id: str
    dataset_id: str
    created_by: str
    created_at: datetime


@dataclass(frozen=True)
class QueuedRouteQuery:
    query_id: str
    dataset_id: str
    created_by: str
    command: RouteCommand
    snapshot: GraphSnapshot
    analysis_link: AnalysisLink | None
    requested_at: datetime
    request_key: str
    request_fingerprint: str


@dataclass(frozen=True)
class StoredRouteQuery:
    query: QueuedRouteQuery
    job_status: str = "queued"
    calculation: RouteCalculation | None = None
    route_candidate_id: str | None = None
    candidate_status: str = "ready"


@dataclass(frozen=True)
class QueryClaim:
    query: QueuedRouteQuery
    token: str


class NavigationDataSource(Protocol):
    """팀장 브랜치의 실제 DB/게시 규칙에 맞춰 구현할 읽기 어댑터.

    snapshot은 모든 도로의 차량 상태를 같은 DB 스냅샷에서 고정한다.
    상태 행 부재를 version=0으로 추정하지 않는다. 공급자가 공식 missing 상태를
    제공하며 observation_state=missing은 no_observation으로 대응한다.
    analysis_link는 같은 데이터셋·차량/성공/현재 게시를 검사하고 stale은409,
    미완료는 job_not_ready, 미존재·다른 자료는 not_found로 거부한다.
    catalog의 URL은 동일 도로망 버전의 권한 검사 가능한 GeoJSON을 가리킨다.
    """

    def catalog(self, context: RequestContext) -> CatalogSnapshot: ...

    def snapshot(self, tx: ScopedTransaction, vehicle_profile_id: str) -> GraphSnapshot: ...

    def analysis_link(
        self, tx: ScopedTransaction, analysis_job_id: str, vehicle_profile_id: str,
    ) -> AnalysisLink: ...


class NavigationRepository(Protocol):
    """실제 PostgreSQL/S3 구현 시 지켜야 할 원자성·자료 분리 계약.

    create_session/session_exists/enqueue는 전달된 tx에서만 동작한다. enqueue는
    전체 snapshot을 재현 가능하게 보존하고 큐를 DB에 기록한다. S3 근거 기록은
    기존 storage 장부/보상 경로와 연결하며 JSON 안에 FK를 숨기지 않는다.
    get_query/claim/finish는 context의 고정 스키마로만 접근한다.
    claim은 queued 한 건을 원자적으로 running으로 만들고 실행 소유 token을 준다.
    finish는 같은 token의 실행만 확정하고 결과/후보/순서 있는 구간을 함께 저장한다.
    현재 상태/그래프가 바뀐 후보는 stale로 표시하고 원본 snapshot은 보존한다.
    재시작 복구·claim 만료 정책과 미게시 분석 검사는 실제 DB 연결 시 검증해야 한다.
    """

    def create_session(self, tx: ScopedTransaction, session: ControlSession) -> None: ...

    def session_exists(self, tx: ScopedTransaction, session_id: str) -> bool: ...

    def enqueue(self, tx: ScopedTransaction, query: QueuedRouteQuery) -> str | None:
        """접수를 저장한다. 같은 세션·키에 같은 내용의 조회가 이미 있으면 그 ID를 돌려준다(09 §4.3)."""

    def get_query(self, context: RequestContext, query_id: str) -> StoredRouteQuery | None: ...

    def claim(self, context: RequestContext, query_id: str) -> QueryClaim | None: ...

    def finish(
        self, context: RequestContext, claim: QueryClaim,
        calculation: RouteCalculation, route_candidate_id: str | None,
    ) -> bool: ...


def _unavailable() -> ApiError:
    return ApiError("dependency_unavailable", "도로·경로 저장소 연결을 확인해 주세요.")


def _utc(value: datetime) -> str:
    if value.tzinfo is None or value.utcoffset() != timedelta(0):
        raise ValueError("UTC timestamp required")
    return value.isoformat().replace("+00:00", "Z")


class NavigationService:
    """팀 임시 차량(중형·경형)의 서비스 준비. 자료 공급자나 저장소를 자동 생성하지 않는다."""

    def __init__(
        self, source: NavigationDataSource, repository: NavigationRepository,
        *, now: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        self.source = source
        self.repository = repository
        self.now = now

    def catalog(self, context: RequestContext) -> dict:
        catalog = self.source.catalog(context)
        self._validate_catalog(catalog, context)
        result = asdict(catalog)
        result["vehicle_profiles"] = [asdict(v) for v in catalog.vehicle_profiles]
        result["analysis_configs"] = [asdict(c) for c in catalog.analysis_configs]
        return result

    @staticmethod
    def _validate_catalog(catalog: CatalogSnapshot, context: RequestContext) -> None:
        if (
            catalog.dataset_id != context.dataset_id
            or catalog.dataset_kind != DATASETS[context.dataset_id]
            or not catalog.road_graph_version
            or not catalog.vehicle_profiles
        ):
            raise _unavailable()
        # 등록 차량의 일부만 넣은 DB(경형을 넣기 전)도 받는다. 모르는 차량·다른 폭·중복은 거부한다.
        vehicle_ids = [v.id for v in catalog.vehicle_profiles]
        if len(vehicle_ids) != len(set(vehicle_ids)):
            raise _unavailable()
        for vehicle in catalog.vehicle_profiles:
            if (
                vehicle.id not in TEAM_VEHICLE_WIDTHS_M
                or vehicle.input_width_m != TEAM_VEHICLE_WIDTHS_M[vehicle.id]
                or vehicle.width_basis not in VEHICLE_WIDTH_BASES
                or not vehicle.name or not vehicle.source_ref
            ):
                raise _unavailable()
        # 상대 URL로만 전달하여 다른 출처/인증 우회 URL을 catalog에 싣지 않는다.
        url = urlsplit(catalog.road_data_url)
        if (
            url.scheme or url.netloc or not url.path.startswith("/api/v1/")
            or url.fragment or url.query or "\\" in catalog.road_data_url
            or "%" in url.path or any(p in {".", ".."} for p in url.path.split("/"))
            or any(c.isspace() or ord(c) < 32 for c in catalog.road_data_url)
        ):
            raise _unavailable()
        ids = [c.id for c in catalog.analysis_configs]
        if len(ids) != len(set(ids)):
            raise _unavailable()
        for config in catalog.analysis_configs:
            if not config.id or not config.algorithm_version:
                raise _unavailable()
            for value in (config.passage_deduction_m, config.yellow_upper_m):
                if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
                    raise _unavailable()

    def create_session(self, tx: ScopedTransaction) -> dict:
        session = ControlSession(
            f"session-{uuid.uuid4().hex}", tx.context.dataset_id, tx.context.actor_id, self.now(),
        )
        created_at = _utc(session.created_at)
        self.repository.create_session(tx, session)
        return {"session_id": session.session_id, "selection_version": 0,
                "selection_status": "unselected", "created_at": created_at}

    def enqueue(self, tx: ScopedTransaction, command: RouteCommand, *, request_key: str) -> dict:
        validate_idempotency_key(request_key)
        if command.vehicle_profile_id not in TEAM_VEHICLE_WIDTHS_M:
            raise ApiError("invalid_input", "등록된 임시 차량을 선택해 주세요.",
                           fields={"vehicle_profile_id": "등록되지 않은 차량입니다."})
        if not self.repository.session_exists(tx, command.control_session_id):
            raise ApiError("not_found", "관제 세션을 찾을 수 없습니다.")
        snapshot = self.source.snapshot(tx, command.vehicle_profile_id)
        if (snapshot.dataset_id != tx.context.dataset_id
                or snapshot.vehicle_profile_id != command.vehicle_profile_id):
            raise _unavailable()
        try:
            validate_snapshot(snapshot)
        except ValueError:
            raise _unavailable() from None
        for field in ("origin_node_id", "destination_node_id"):
            if getattr(command, field) not in snapshot.node_ids:
                raise ApiError("invalid_endpoint", "같은 도로망의 등록 노드를 선택해 주세요.",
                               fields={field: "등록된 노드가 아닙니다."})
        versions = {s.road_segment_id: s.version for s in snapshot.states}
        seen = set()
        for expected in command.expected_road_versions:
            if expected.road_segment_id in seen or type(expected.version) is not int or expected.version < 0:
                raise ApiError("invalid_input", "도로 상태 버전 목록을 확인해 주세요.")
            seen.add(expected.road_segment_id)
            if expected.road_segment_id not in versions:
                raise ApiError("invalid_input", "등록되지 않은 도로 상태입니다.")
            if versions[expected.road_segment_id] != expected.version:
                raise ApiError("version_conflict", "도로 상태가 바뀌었습니다. 다시 조회해 주세요.")
        link = None
        if command.analysis_job_id is not None:
            link = self.source.analysis_link(tx, command.analysis_job_id, command.vehicle_profile_id)
            if link.analysis_job_id != command.analysis_job_id or not link.client_run_id:
                raise _unavailable()
            _utc(link.requested_at)
            _utc(link.deadline_at)
            if link.deadline_at < link.requested_at:
                raise _unavailable()
        payload = asdict(command)
        payload["expected_road_versions"] = [asdict(v) for v in command.expected_road_versions]
        query = QueuedRouteQuery(
            f"query-{uuid.uuid4().hex}", tx.context.dataset_id, tx.context.actor_id,
            command, snapshot, link, self.now(), request_key,
            hashlib.sha256(canonical_json(payload).encode("utf-8")).hexdigest(),
        )
        _utc(query.requested_at)
        # 같은 세션·키의 같은 내용이면 저장소가 기존 조회 ID를 돌려준다(09 §4.3·03 §3.10).
        query_id = self.repository.enqueue(tx, query) or query.query_id
        response = {"query_id": query_id, "job_status": "queued", "route_status": None,
                    "candidates": [], "status_path": f"/api/v1/route-queries/{query_id}"}
        if link is not None:
            response.update(analysis_job_id=link.analysis_job_id, client_run_id=link.client_run_id)
        return response

    def get_query(self, context: RequestContext, query_id: str) -> dict:
        record = self.repository.get_query(context, query_id)
        if (record is None or record.query.dataset_id != context.dataset_id
                or record.query.query_id != query_id):
            raise ApiError("not_found", "경로 조회를 찾을 수 없습니다.")
        query = record.query
        result = {
            "query_id": query.query_id, "control_session_id": query.command.control_session_id,
            "analysis_job_id": query.command.analysis_job_id,
            "client_run_id": query.analysis_link.client_run_id if query.analysis_link else None,
            "job_status": record.job_status, "road_graph_version": query.snapshot.road_graph_version,
            "route_status": None, "reason_code": None, "candidates": [],
        }
        calculation = record.calculation
        if calculation is None:
            if record.job_status not in {"queued", "running", "retrying"}:
                raise _unavailable()
            return result
        if record.job_status != calculation.job_status:
            raise _unavailable()
        result.update(route_status=calculation.route_status, reason_code=calculation.reason_code)
        if calculation.route_status == "available":
            if record.route_candidate_id is None or record.candidate_status not in {"ready", "stale"}:
                raise _unavailable()
            result["candidates"] = [{
                "route_candidate_id": record.route_candidate_id, "route_type": "fast",
                "status": record.candidate_status,
                "guidance_end_node_id": query.command.destination_node_id,
                "distance_m": calculation.distance_m, "policy_version": calculation.policy_version,
                "duration_s": None, "time_basis": None,
                "segments": [asdict(step) for step in calculation.segments],
            }]
        return result

    def process_query(self, context: RequestContext, query_id: str) -> bool:
        """호출할 worker 연결은 DB 인계 후 추가. GET 조회에 부수 효과를 넣지 않는다."""
        claim = self.repository.claim(context, query_id)
        if claim is None:
            return False
        query = claim.query
        if query.dataset_id != context.dataset_id or query.query_id != query_id:
            raise _unavailable()
        try:
            calculation = calculate_route(
                query.snapshot, query.command.origin_node_id, query.command.destination_node_id,
            )
        except Exception as exc:
            # 실패를 unreachable로 바꾸지 않는다. 원문/좌표/키는 감사 로그에 쓰지 않는다.
            from contracts.route_policy import ROUTE_POLICY_VERSION

            audit.emit("route_calculation_failed", query_id=query_id, error=type(exc).__name__)
            calculation = RouteCalculation(
                "failed", None, "calculation_failed", None, None, (), False, ROUTE_POLICY_VERSION,
            )
        candidate_id = f"candidate-{uuid.uuid4().hex}" if calculation.route_status == "available" else None
        saved = self.repository.finish(context, claim, calculation, candidate_id)
        audit.emit("route_calculation", query_id=query_id,
                   dataset=context.dataset_id, outcome="saved" if saved else "claim_lost",
                   job_status=calculation.job_status, route_status=calculation.route_status,
                   reason_code=calculation.reason_code, policy_version=calculation.policy_version,
                   weighted_cost=calculation.weighted_cost,
                   contains_unconfirmed=calculation.contains_unconfirmed)
        return saved
