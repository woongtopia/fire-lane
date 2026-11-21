"""실제 확인한 준비 상태만 반환한다. 미연결 구성은 unknown이다(09 §8)."""
from __future__ import annotations

from collections.abc import Callable, Mapping
from datetime import UTC, datetime

from fastapi import APIRouter, Request
from starlette.responses import JSONResponse

from contracts.api_v1 import DEPENDENCY_STATUSES, HEALTH_DEPENDENCIES, READ
from firelane_api import audit
from firelane_api.routing import api_router


class HealthService:
    """필수 구성 실패는 unavailable/503, 선택 구성 실패는 degraded/200이다.

    기본값은 명세의 다섯 구성 모두 필수다. 실제 배포 구성이 확정되면 명시적으로
    required를 전달한다. 확인 함수는 제한 시간 안에 끝나도록 연결 측에서 설정한다.
    """

    def __init__(
        self,
        probes: Mapping[str, Callable[[], str]] | None = None,
        *,
        required: frozenset[str] = frozenset(HEALTH_DEPENDENCIES),
    ) -> None:
        self.probes = dict(probes or {})
        if set(self.probes) - set(HEALTH_DEPENDENCIES) or set(required) - set(HEALTH_DEPENDENCIES):
            raise ValueError("unknown health dependency")
        if "api" not in required:
            raise ValueError("api is always a required dependency")
        self.required = frozenset(required)

    def check(self) -> tuple[int, dict]:
        dependencies = {name: "unknown" for name in HEALTH_DEPENDENCIES}
        dependencies["api"] = "ready"
        for name, probe in self.probes.items():
            error = None
            try:
                status = probe()
                if isinstance(status, str) and status in DEPENDENCY_STATUSES:
                    dependencies[name] = status
                    if status != "ready":
                        error = "probe_" + status
                else:
                    dependencies[name] = "unavailable"
                    error = "probe_invalid_result"
            except Exception:
                dependencies[name] = "unavailable"
                error = "probe_exception"
            if error is not None:
                audit.emit(
                    "dependency_check", reason=name, outcome=dependencies[name], error=error,
                )
        missing = any(dependencies[name] != "ready" for name in self.required)
        status = "unavailable" if missing else (
            "ready" if all(value == "ready" for value in dependencies.values()) else "degraded"
        )
        return (503 if missing else 200), {
            "status": status,
            "checked_at": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
            "dependencies": dependencies,
        }


def postgres_probe(connection_factory: Callable, *, statement_timeout_ms: int = 5000):
    """API 계정으로 공통 표를 조회한다. 연결 후 SQL도 제한시간 안에 끝나야 한다.

    5초 기본값은 로컬 준비 상태 조회의 대기 상한이며 업무의 KPI나 재시도 정책이 아니다.
    SET LOCAL과 같은 트랜잭션에 두어 연결을 재사용해도 업무 쿼리에 남지 않게 한다.
    """
    if type(statement_timeout_ms) is not int or not 1 <= statement_timeout_ms <= 2_147_483_647:
        raise ValueError("health statement timeout must be a positive PostgreSQL integer")

    def check() -> str:
        from psycopg import sql

        from firelane.db_config import API_ROLE, DATA_SCHEMAS

        with connection_factory() as connection:
            with connection.transaction():
                connection.execute(
                    "SELECT set_config('statement_timeout', %s, true)",
                    (str(statement_timeout_ms),),
                )
                if connection.execute("SELECT current_user").fetchone()[0] != API_ROLE:
                    return "unavailable"
                for schema in DATA_SCHEMAS:
                    connection.execute(
                        sql.SQL("SELECT actor_id, operation, request_key, state FROM {} LIMIT 0").format(
                            sql.Identifier(schema, "api_request")
                        )
                    )
        return "ready"

    return check


def health_router() -> APIRouter:
    router = api_router(permission=READ)

    @router.get("/health")
    def health(request: Request) -> JSONResponse:
        status_code, body = request.app.state.health_service.check()
        return JSONResponse(body, status_code=status_code)

    return router
