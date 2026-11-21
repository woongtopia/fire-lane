"""Catalog·관제 세션·단일 경로 API의 HTTP 연결 (09 §1·§3.1·§4).

저장/도로 공급자는 앱 생성 시 명시적으로 연결한다(navigation_db, DECISIONS §336).
미설정 환경은 503이며 가짜 도로·메모리 저장소로 성공을 대신하지 않는다. 접수와 계산은
분리되어 queued 응답을 보낸 뒤 같은 프로세스가 계산하고, GET은 저장된 결과만 읽는다.
"""
from __future__ import annotations

from typing import Annotated, Any, Self

from pydantic import Field, StrictInt, StrictStr, field_validator, model_validator
from starlette.background import BackgroundTask
from starlette.requests import Request
from starlette.responses import JSONResponse

from contracts.api_v1 import OPERATE, READ
from contracts.navigation import ExpectedRoadVersion, RouteCommand
from firelane_api import audit
from firelane_api.auth import RequestContext, resolve_context
from firelane_api.errors import ApiError
from firelane_api.idempotency import (
    ScopedTransaction,
    StoredResponse,
    execute_idempotent,
    require_idempotency_key,
)
from firelane_api.routing import api_router
from firelane_api.validation import RequestModel

Identifier = Annotated[StrictStr, Field(min_length=1)]


class CreateSessionIn(RequestModel):
    """세션 생성의 본문은 빈 객체다. 주체/데이터셋은 인증 컨텍스트에서 받는다."""


class ExpectedRoadVersionIn(RequestModel):
    road_segment_id: Identifier
    version: Annotated[StrictInt, Field(ge=0)]


class RouteQueryIn(RequestModel):
    control_session_id: Identifier
    origin_node_id: Identifier
    destination_node_id: Identifier
    vehicle_profile_id: Identifier
    analysis_job_id: Identifier | None
    expected_road_versions: list[ExpectedRoadVersionIn]

    @field_validator("origin_node_id", "destination_node_id", mode="before")
    @classmethod
    def require_node_id(cls, value: object) -> object:
        if not isinstance(value, str) or not value.strip():
            raise ApiError("invalid_endpoint", "등록된 출발·도착 노드 ID를 선택해 주세요.")
        return value

    @model_validator(mode="after")
    def unique_road_versions(self) -> Self:
        ids = [item.road_segment_id for item in self.expected_road_versions]
        if len(ids) != len(set(ids)):
            raise ValueError("같은 도로의 기대 버전은 한 번만 보낼 수 있습니다.")
        return self

    def to_command(self) -> RouteCommand:
        return RouteCommand(
            control_session_id=self.control_session_id,
            origin_node_id=self.origin_node_id,
            destination_node_id=self.destination_node_id,
            vehicle_profile_id=self.vehicle_profile_id,
            analysis_job_id=self.analysis_job_id,
            expected_road_versions=tuple(
                ExpectedRoadVersion(item.road_segment_id, item.version)
                for item in self.expected_road_versions
            ),
        )


def _service(request: Request) -> Any:
    service = getattr(request.app.state, "navigation_service", None)
    if service is None:
        raise ApiError("dependency_unavailable", "도로 자료·경로 저장소 연결이 준비되지 않았습니다.")
    return service


read_router = api_router(permission=READ, tags=["navigation"])
write_router = api_router(permission=OPERATE, tags=["navigation"])


@read_router.get("/catalog")
def get_catalog(request: Request) -> dict:
    return _service(request).catalog(resolve_context(request))


@write_router.post("/control-sessions", status_code=201)
def create_session(request: Request, body: CreateSessionIn) -> JSONResponse:
    service = _service(request)

    def save(tx: ScopedTransaction) -> StoredResponse:
        result = service.create_session(tx)
        return StoredResponse(201, result, resource_id=result["session_id"])

    result = execute_idempotent(request, payload=body.model_dump(mode="json"), action=save)
    return JSONResponse(result.body, status_code=result.status_code)


def _process_after_response(service: Any, context: RequestContext, query_id: str) -> None:
    """접수 확정·응답 뒤 같은 프로세스에서 계산한다(DECISIONS §336).

    claim이 queued 한 건만 running으로 바꾸므로 재전송으로 다시 불려도 한 번만 계산한다.
    실패는 응답을 바꾸지 못하므로 감사 사건으로 남긴다. 서버가 계산 중 멈추면
    navigation_db.RouteRecovery가 서버 시작 때와 60초마다 다시 계산한다.
    """
    try:
        service.process_query(context, query_id)
    except Exception as exc:
        audit.emit("route_calculation", query_id=query_id, dataset=context.dataset_id,
                   outcome="failed", error=type(exc).__name__)


@write_router.post("/route-queries", status_code=202)
def create_route_query(request: Request, body: RouteQueryIn) -> JSONResponse:
    service = _service(request)

    def save(tx: ScopedTransaction) -> StoredResponse:
        result = service.enqueue(tx, body.to_command(), request_key=require_idempotency_key(request))
        return StoredResponse(202, result, resource_id=result["query_id"])

    result = execute_idempotent(request, payload=body.model_dump(mode="json"), action=save)
    task = BackgroundTask(_process_after_response, service, resolve_context(request),
                          result.body["query_id"])
    return JSONResponse(result.body, status_code=result.status_code, background=task)


@read_router.get("/route-queries/{query_id}")
def get_route_query(request: Request, query_id: str) -> dict:
    return _service(request).get_query(resolve_context(request), query_id)
