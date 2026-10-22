"""조회 기능이 쓰는 공통 DB 읽기 연결.

기능 라우터의 GET 처리기는 read_scoped(request, action)로 DB를 읽는다. 요청마다 새
firelane_api 연결에서 READ ONLY 트랜잭션 하나를 열고, 인증한 데이터셋의 스키마로만
표 이름을 만든다(idempotency.ScopedTransaction). 쓰기 문장은 DB가 거절한다.
저장소가 없거나 연결에 실패하면 빈 결과로 바꾸지 않고 503 dependency_unavailable이다.

FastAPI의 ``def`` 라우터(threadpool)에서 호출한다.

IN    인증한 요청, 조회 함수
OUT   조회 함수의 반환값
PARAM 없음
"""
from __future__ import annotations

from collections.abc import Callable
from typing import Any

import psycopg
from psycopg.pq import TransactionStatus
from psycopg.rows import tuple_row
from starlette.requests import Request

from firelane.db_config import API_ROLE
from firelane_api.auth import RequestContext, resolve_context
from firelane_api.errors import ApiError
from firelane_api.idempotency import ScopedTransaction


class PostgresReadExecutor:
    """새 firelane_api 연결을 매번 제공하는 팩토리를 받아 읽기 전용으로 실행한다."""

    def __init__(self, connection_factory: Callable[[], psycopg.Connection]) -> None:
        self._connection_factory = connection_factory

    def read(self, context: RequestContext, action: Callable[[ScopedTransaction], Any]) -> Any:
        if not isinstance(context, RequestContext):
            raise TypeError("An authenticated RequestContext is required.")
        try:
            with self._connection_factory() as connection:
                if connection.info.transaction_status != TransactionStatus.IDLE:
                    raise RuntimeError("A fresh connection without an active transaction is required.")
                with connection.transaction():
                    cursor = connection.cursor(row_factory=tuple_row)
                    cursor.execute("SET TRANSACTION READ ONLY")
                    cursor.execute("SELECT current_user")
                    if cursor.fetchone() != (API_ROLE,):
                        raise RuntimeError("Feature reads require the firelane_api DB role.")
                    return action(ScopedTransaction(connection, context))
        except (psycopg.OperationalError, psycopg.InterfaceError):
            # 제한시간 초과(QueryCanceled)도 여기에 속한다. 연결 정보는 응답에 넣지 않는다.
            raise ApiError("dependency_unavailable", "저장소에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.") from None


def read_scoped(request: Request, action: Callable[[ScopedTransaction], Any]) -> Any:
    """인증한 데이터셋으로 조회 함수를 실행한다. 미설정이면 조회 성공을 가장하지 않는다."""
    context = resolve_context(request)
    executor = getattr(request.app.state, "read_executor", None)
    if not isinstance(executor, PostgresReadExecutor):
        raise ApiError("dependency_unavailable", "저장소가 준비되지 않았습니다.")
    return executor.read(context, action)
