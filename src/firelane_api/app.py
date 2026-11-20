"""신규 공통 HTTP API(/api/v1)의 앱 진입점.

create_app()이 만드는 앱의 공통 동작:
    - 모든 HTTP 응답에 서버가 새로 만든 X-Request-Id를 붙인다. 클라이언트가 보낸
      같은 이름의 헤더는 쓰지 않는다. 오류 본문의 request_id도 같은 값이다.
    - 처리기 밖 예외는 원문을 숨기고 500 internal_error로 바꾼다.
    - 요청마다 감사 사건 api_request 한 줄을 남긴다(audit.py).
    - 끝에 /가 붙은 주소를 다른 주소로 넘기지 않는다(404). 문서 화면(/docs)은 끈다.
    - FastAPI 자체 원격 측정(OpenTelemetry)은 끈다. 요청 본문·예외 원문을 외부로
      내보낼 수 있는 기능을 운영 결정 없이 켜 두지 않는다.

IN    기능 라우터 목록(features.FEATURE_ROUTERS)
OUT   FastAPI 앱
PARAM 없음
"""
from __future__ import annotations

import time
import uuid
from collections.abc import Sequence

from fastapi import APIRouter, FastAPI
from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from contracts.api_v1 import API_PREFIX, READ, REQUEST_ID_HEADER, WORK
from firelane_api import audit
from firelane_api.auth import TokenRegistry
from firelane_api.errors import REQUEST_ID_SCOPE_KEY, error_response, install_error_handlers
from firelane_api.features import FEATURE_ROUTERS
from firelane_api.health import HealthService, health_router
from firelane_api.login import LoginSessions, session_router
from firelane_api.routing import ApiRoute

# FastAPI 자체 원격 측정을 모두 끈다.
TELEMETRY_OFF = {
    "auto_configure": False,
    "tracing": False,
    "metrics": False,
    "logs": False,
    "operation_spans": False,
}


def new_request_id() -> str:
    return f"req-{uuid.uuid4().hex}"


class RequestContextMiddleware:
    """요청 번호·응답 공통 헤더·처리기 밖 예외·감사 사건을 맡는 ASGI 미들웨어."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        request_id = new_request_id()
        context_token = audit.CURRENT_REQUEST_ID.set(request_id)
        scope[REQUEST_ID_SCOPE_KEY] = request_id
        audit_fields: dict[str, object] = scope.setdefault(audit.AUDIT_SCOPE_KEY, {})
        started = time.perf_counter()
        sent: dict[str, int] = {}

        async def send_with_request_id(message: Message) -> None:
            if message["type"] == "http.response.start":
                sent["status"] = message["status"]
                headers = MutableHeaders(scope=message)
                headers[REQUEST_ID_HEADER] = request_id
                # 인증된 응답이 공유 캐시에 남지 않게 한다. 기능이 정했으면 그대로 둔다.
                headers.setdefault("cache-control", "no-store")
                headers.setdefault("x-content-type-options", "nosniff")
            await send(message)

        try:
            await self.app(scope, receive, send_with_request_id)
        except Exception as exc:
            # 이미 응답을 보낸 뒤의 실패도 원문 없이 요청 기록에 남긴다.
            audit_fields["reason"] = "internal_error"
            audit.emit("api_error", request_id=request_id, error=type(exc).__name__)
            if "status" in sent:
                # 이미 보낸 응답은 바꿀 수 없다. ASGI 서버가 오류를 기록하더라도
                # 스트리밍·후처리 예외의 비밀값이나 원문을 다시 출력하지 않게 한다.
                raise RuntimeError(f"API response interrupted; request_id={request_id}") from None
            response = error_response(
                request_id,
                "internal_error",
                "서버 내부 오류가 발생했습니다. request_id로 문의해 주세요.",
                scope=scope,
            )
            await response(scope, receive, send_with_request_id)
        finally:
            route = scope.get("route")
            fields = {
                **audit_fields,
                "request_id": request_id,
                "method": scope.get("method"),
                "route": getattr(route, "path", None) or "unmatched",
                "status": sent.get("status"),
                "duration_ms": round((time.perf_counter() - started) * 1000, 1),
            }
            audit.emit("api_request", **fields)
            audit.CURRENT_REQUEST_ID.reset(context_token)


def _check_router(router: APIRouter) -> None:
    """기능 라우터가 api_router() 규칙을 따르는지 확인한다."""
    if router.prefix != API_PREFIX:
        raise ValueError(
            f"feature router prefix must be {API_PREFIX!r}; create it with api_router()"
        )
    for route in router.routes:
        if not isinstance(route, ApiRoute):
            raise ValueError(
                f"route {getattr(route, 'path', route)!r} must use ApiRoute; "
                "create the router with api_router()"
            )
        if route.permission is None:
            raise ValueError("every feature route must declare its permission")
        if route.permission == READ and not route.methods <= {"GET", "HEAD"}:
            raise ValueError("read permission cannot authorize a state-changing method")
        internal = route.path.startswith(f"{API_PREFIX}/internal/")
        if (route.permission == WORK) != internal:
            raise ValueError("internal routes require worker permission; worker routes must be internal")
        if route.worker_photo_param is not None:
            if route.methods != {"GET"} or f"{{{route.worker_photo_param}}}" not in route.path:
                raise ValueError("worker photo access is only valid on a GET resource route")


def create_app(
    *,
    token_registry=None,
    public_demo: bool = False,
    health_service: HealthService | None = None,
    idempotency_executor=None,
    read_executor=None,
    worker_photo_authorizer=None,
    object_storage=None,
    navigation_service=None,
    photo_analysis_service=None,
    photo_max_pixels: int = 20_000_000,
    photo_camera_ids: frozenset[str] | None = None,
    real_camera_ids: frozenset[str] | None = None,
    feature_routers: Sequence[APIRouter] = FEATURE_ROUTERS,
    login_sessions: LoginSessions | None = None,
) -> FastAPI:
    """기본은 인증 필수다. public_demo=True일 때만 공용 시연 주체를 허용한다.

    object_storage(storage.ObjectStorage)가 없으면 파일 저장·조회는 503으로 닫힌다.
    read_executor(reads.PostgresReadExecutor)가 없으면 기능 조회는 503으로 닫힌다.
    로그인 세션은 이 앱 프로세스의 메모리 표를 쓴다(login.py). 로그인 항목이 없는 토큰
    설정에서는 로그인이 모두 401이고 Bearer 동작은 그대로다.
    """
    if type(public_demo) is not bool:
        raise ValueError("public_demo must be a bool")
    if token_registry is None and public_demo:
        token_registry = TokenRegistry.from_config({"tokens": []})
    if token_registry is None or not callable(getattr(token_registry, "authenticate", None)):
        raise ValueError("token_registry must be configured before starting the API")
    app = FastAPI(
        title="FireLane API",
        version="1",
        openapi_url=None,
        docs_url=None,
        redoc_url=None,
        redirect_slashes=False,
        telemetry=TELEMETRY_OFF,
    )
    install_error_handlers(app)
    app.state.token_registry = token_registry
    app.state.public_demo = public_demo
    app.state.worker_photo_authorizer = worker_photo_authorizer
    app.state.health_service = health_service or HealthService()
    app.state.idempotency_executor = idempotency_executor
    app.state.read_executor = read_executor
    app.state.object_storage = object_storage
    app.state.navigation_service = navigation_service
    app.state.photo_analysis_service = photo_analysis_service
    app.state.photo_max_pixels = photo_max_pixels
    app.state.photo_camera_ids = photo_camera_ids
    app.state.real_camera_ids = real_camera_ids
    app.state.login_sessions = login_sessions or LoginSessions()
    app.add_middleware(RequestContextMiddleware)
    app.include_router(health_router())
    app.include_router(session_router())
    for router in feature_routers:
        _check_router(router)
        app.include_router(router)
    return app
