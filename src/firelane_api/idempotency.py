"""PostgreSQL의 한 트랜잭션으로 상태 저장과 재전송 결과를 함께 확정한다.

기능 라우터는 인증된 RequestContext, 실제 경로(request.url.path), 검증을 끝낸
JSON payload를 execute에 넘긴다. 파일 요청은 파일 내용의 지문과 검증된 메타데이터를
payload에 포함한다. 같은 요청의 객체 키 순서/공백은 무시하고 값/배열 순서는 보존한다.
쿼리 인자가 동작에 영향을 주면 정규화한 인자도 payload에 포함해야 한다.

기능 callback은 ScopedTransaction.table로 선택한 데이터셋의 테이블을 참조하고,
execute로 같은 연결에 저장한다. callback 안에서 commit하거나 다른 연결/외부 저장소의
변경까지 원자적으로 확정할 수 있다고 가정하지 않는다. 파일(S3)을 함께 저장하는 요청은
storage.execute_idempotent_with_objects를 쓴다. 그 함수가 장부·보상 처리를 맡는다.

INSERT의 고유 키 경합은 PostgreSQL이 기다린다. 선행 요청이 commit하면 응답을 재사용하고
rollback하면 후행 요청이 실행된다. 처리 중인 상태는 새 요청의 트랜잭션 밖에 보이지 않는다.
요청 기록 INSERT는 호출자가 지정한 claim_timeout_ms 안에 끝나야 하며 기존 DB의 더 짧은
제한을 완화하지 않는다. 대기 초과는 후행 트랜잭션을 취소하고 같은 키의 재시도를 안내한다.
이 제한은 업무 callback과 재사용 조회에는 남기지 않으며 전체 요청의 실행 제한이 아니다.
과거에 별도 저장된 processing/failed 행은 효과를 알 수 없어 자동으로 인계하지 않는다.
보관 기간은 #243 정책 확정 전까지 정하지 않으며 이 모듈은 기록을 삭제하지 않는다.

IN    인증 컨텍스트, 메서드/경로/재전송 키, 검증된 JSON, DB 저장 callback
OUT   신규 또는 저장된 성공 응답(현재 HTTP request_id는 호출자가 별도로 부여)
PARAM KEY_MAX_LENGTH(내부 구현 제한, 만료/보관 정책이 아님)
"""
from __future__ import annotations

import hashlib
import json
import math
import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from typing import Any

import psycopg
from psycopg import sql
from psycopg.pq import TransactionStatus
from psycopg.rows import tuple_row
from psycopg.types.json import Jsonb
from starlette.requests import Request

from contracts.api_v1 import API_PREFIX, IDEMPOTENCY_KEY_HEADER
from firelane.db_config import API_ROLE
from firelane_api import audit
from firelane_api.auth import RequestContext, resolve_context
from firelane_api.errors import ApiError
from firelane_api.validation import validate_json_unicode

# 명세가 길이를 정하지 않아 통신 헤더에 안전한 ASCII 1~128자로 제한한다.
# 값 자체와 지문은 로그에 남기지 않는다. 공백/제어문자/비ASCII는 거부한다.
KEY_MAX_LENGTH = 128
_KEY_PATTERN = re.compile(rf"[\x21-\x7e]{{1,{KEY_MAX_LENGTH}}}\Z")
_TABLE_PATTERN = re.compile(r"[a-z_][a-z0-9_]*\Z")


def validate_idempotency_key(key: str | None) -> str:
    """재전송 키의 전송 형식을 검사한다. 값이나 지문을 오류에 담지 않는다."""
    if not isinstance(key, str) or _KEY_PATTERN.fullmatch(key) is None:
        raise ApiError(
            "malformed_request",
            f"Idempotency-Key에 공백 없는 ASCII 문자 1~{KEY_MAX_LENGTH}개가 필요합니다.",
            fields={IDEMPOTENCY_KEY_HEADER: "필수 헤더의 형식을 확인해 주세요."},
        )
    return key


def require_idempotency_key(request: Request) -> str:
    """공개 POST/PUT의 헤더 검사. 중복 헤더는 해석 모호성을 막기 위해 거부한다."""
    values = request.headers.getlist(IDEMPOTENCY_KEY_HEADER)
    if len(values) != 1:
        raise ApiError(
            "malformed_request",
            "Idempotency-Key 헤더는 정확히 하나가 필요합니다.",
            fields={IDEMPOTENCY_KEY_HEADER: "필수 헤더입니다. 중복할 수 없습니다."},
        )
    return validate_idempotency_key(values[0])


def _validate_json(value: Any) -> None:
    if value is None or type(value) in {str, bool, int}:
        return
    if type(value) is float and math.isfinite(value):
        return
    if type(value) is list:
        for item in value:
            _validate_json(item)
        return
    if type(value) is dict and all(type(key) is str for key in value):
        for item in value.values():
            _validate_json(item)
        return
    raise ValueError("Only finite JSON values with string object keys are supported.")


def canonical_json(payload: Any) -> str:
    """검증된 JSON 값만 허용하고 객체 키 순서를 고정한다. 불명확한 형 변환은 하지 않는다."""
    try:
        _validate_json(payload)
        validate_json_unicode(payload)
        return json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
    except (ValueError, TypeError, RecursionError):
        raise ApiError("invalid_input", "재전송 비교에는 유효한 JSON 값이 필요합니다.") from None


def request_operation(method: str, path: str) -> str:
    """주소 템플릿 대신 실제 자원 경로를 쓴다. /a/1과 /a/2는 서로 다른 작업이다."""
    # DELETE는 시나리오 전체 삭제(09 §2.1)처럼 되돌릴 수 없는 공개 작업에만 쓰며, 같은 키의
    # 재시도가 두 번째 삭제 대신 첫 응답을 돌려받게 한다.
    if method not in {"POST", "PUT", "DELETE"}:
        raise ValueError("Idempotency execution supports public POST/PUT/DELETE only.")
    if (
        not path.startswith(f"{API_PREFIX}/")
        or path.startswith(f"{API_PREFIX}/internal/")
        or any(char.isspace() or ord(char) < 32 for char in path)
        or any(char in path for char in "?#\\{}")
        or "//" in path
        or any(part in {".", ".."} for part in path.split("/"))
    ):
        raise ValueError("Use the concrete public API request.url.path, without query or fragment.")
    return f"{method} {path}"


@dataclass(frozen=True)
class StoredResponse:
    """재전송 가능한 성공 본문. 토큰·presigned URL 같은 비밀값은 저장하면 안 된다."""

    status_code: int
    body: Any
    resource_id: str | None = None
    replayed: bool = False


class ScopedTransaction:
    """신뢰할 수 있는 기능 코드용 동일 트랜잭션 접근 도구.

    SQL 실행 자체를 격리하는 보안 경계는 아니다. 기능 코드는 사용자 SQL을 받지 않고
    table()로 이름을 만들며 사용자 값은 execute의 params로 바인딩해야 한다.
    commit/rollback API를 제공하지 않아 의도하지 않은 조기 확정을 줄인다.
    """

    def __init__(self, connection: psycopg.Connection, context: RequestContext) -> None:
        self.__connection = connection
        self.context = context
        self._pending_audits: list[tuple[str, dict[str, object]]] = []

    def audit_after_commit(self, event: str, **fields: object) -> None:
        """Buffer database effects until the owning transaction has committed."""
        self._pending_audits.append((event, fields))

    def emit_committed_audits(self) -> None:
        """Called by the transaction owner only after successful commit."""
        pending, self._pending_audits = self._pending_audits, []
        for event, fields in pending:
            audit.emit(event, **fields)

    def table(self, name: str) -> sql.Identifier:
        if not isinstance(name, str) or _TABLE_PATTERN.fullmatch(name) is None:
            raise ValueError("A single unqualified table name is required.")
        return sql.Identifier(self.context.schema_name, name)

    def execute(
        self,
        query: sql.Composable,
        params: Sequence[Any] | Mapping[str, Any] | None = None,
    ) -> psycopg.Cursor:
        if not isinstance(query, sql.Composable):
            raise TypeError("Compose SQL with psycopg.sql and table(); bind values with params.")
        return self.__connection.cursor(row_factory=tuple_row).execute(query, params)


class PostgresIdempotencyExecutor:
    """새 firelane_api 연결을 매번 제공하는 팩토리를 받아 실행한다.

    현재 쓰기 트랜잭션이 있는 연결이나 관리자 연결은 거부한다. 성공 응답은 DB commit
    후에만 반환하며, 연결 오류/직렬화 오류를 성공이나 자동 재시도로 바꾸지 않는다.
    FastAPI의 동기 라우터 또는 threadpool에서 호출해 이벤트 루프를 막지 않게 한다.
    """

    def __init__(
        self, connection_factory: Callable[[], psycopg.Connection], *, claim_timeout_ms: int,
    ) -> None:
        # PostgreSQL statement_timeout의 ms 정수 범위다. 운영 대기 시간은 호출자가 정한다.
        if type(claim_timeout_ms) is not int or not 1 <= claim_timeout_ms <= 2_147_483_647:
            raise ValueError("idempotency claim timeout must be a positive PostgreSQL integer")
        self._connection_factory = connection_factory
        self._claim_timeout_ms = claim_timeout_ms

    def execute(
        self,
        context: RequestContext,
        *,
        method: str,
        path: str,
        key: str,
        payload: Any,
        action: Callable[[ScopedTransaction], StoredResponse],
    ) -> StoredResponse:
        if not isinstance(context, RequestContext):
            raise TypeError("An authenticated RequestContext is required.")
        # RequestContext가 허용 목록과 인증 주체의 데이터셋 권한을 검증한다.
        schema = context.schema_name
        operation = request_operation(method, path)
        key = validate_idempotency_key(key)
        fingerprint = hashlib.sha256(canonical_json(payload).encode("utf-8")).hexdigest()
        table = sql.Identifier(schema, "api_request")
        identity = (context.actor_id, operation, key)
        tx = None
        try:
            with self._connection_factory() as connection:
                if connection.info.transaction_status != TransactionStatus.IDLE:
                    raise RuntimeError("A fresh connection without an active transaction is required.")
                with connection.transaction():
                    cursor = connection.cursor(row_factory=tuple_row)
                    cursor.execute("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
                    cursor.execute("SELECT current_user")
                    if cursor.fetchone() != (API_ROLE,):
                        raise RuntimeError("Idempotency storage requires the firelane_api DB role.")
                    cursor.execute("SELECT setting::integer FROM pg_settings WHERE name = 'statement_timeout'")
                    previous_timeout = cursor.fetchone()[0]
                    claim_timeout = min(previous_timeout, self._claim_timeout_ms) if previous_timeout else (
                        self._claim_timeout_ms
                    )
                    cursor.execute("SELECT set_config('statement_timeout', %s, true)", (str(claim_timeout),))
                    try:
                        cursor.execute(
                            sql.SQL("""INSERT INTO {} (
                                actor_id, operation, request_key, request_fingerprint, state, created_at
                            ) VALUES (%s, %s, %s, %s, 'processing', CURRENT_TIMESTAMP)
                            ON CONFLICT (actor_id, operation, request_key) DO NOTHING
                            RETURNING actor_id""").format(table),
                            (*identity, fingerprint),
                        )
                    except (psycopg.errors.QueryCanceled, psycopg.errors.LockNotAvailable):
                        # 예외를 밖으로 전파해 후행 트랜잭션을 롤백한다. 선행 요청의
                        # 완료·내용을 아직 읽지 못했으므로 409라고 단정하지 않는다.
                        raise ApiError(
                            "dependency_unavailable",
                            "요청 기록을 확보하지 못했습니다. 같은 키로 다시 시도해 주세요.",
                        ) from None
                    inserted = cursor.fetchone()
                    # 실패한 트랜잭션에서 복원 SQL을 실행하지 않는다. 실패 시에는 rollback이
                    # SET LOCAL을 취소하며, 성공 시 callback/조회 전에 원래 제한을 되돌린다.
                    cursor.execute("SELECT set_config('statement_timeout', %s, true)", (str(previous_timeout),))
                    if inserted is None:
                        result = self._replay(cursor, table, identity, fingerprint)
                    else:
                        tx = ScopedTransaction(connection, context)
                        result = action(tx)
                        self._validate_response(result)
                        cursor.execute(
                            sql.SQL("""UPDATE {} SET state = 'completed', response_status = %s,
                                response_body = %s, resource_id = %s
                            WHERE actor_id = %s AND operation = %s AND request_key = %s""").format(table),
                            (result.status_code, Jsonb(result.body), result.resource_id, *identity),
                        )
                        if cursor.rowcount != 1:
                            raise RuntimeError("The request record disappeared before completion.")
            # 트랜잭션이 실제로 확정된 후 성공을 기록한다. 키·본문·지문은 기록하지 않는다.
            if tx is not None:
                tx.emit_committed_audits()
            audit.emit("api_idempotency", dataset=context.dataset_id,
                       outcome="replayed" if result.replayed else "completed")
            return result
        except Exception as exc:
            if isinstance(exc, (psycopg.OperationalError, psycopg.InterfaceError)):
                audit.emit("api_idempotency", dataset=context.dataset_id, outcome="failed",
                           reason="dependency_unavailable")
                raise ApiError(
                    "dependency_unavailable", "요청 저장소에 연결할 수 없습니다. 같은 키로 다시 시도해 주세요."
                ) from None
            audit.emit("api_idempotency", dataset=context.dataset_id, outcome="failed",
                       reason=exc.code if isinstance(exc, ApiError) else "transaction_failed")
            raise

    @staticmethod
    def _validate_response(result: StoredResponse) -> None:
        if (
            not isinstance(result, StoredResponse)
            or type(result.status_code) is not int
            or not 200 <= result.status_code < 300
        ):
            raise ValueError("The action must return a successful StoredResponse.")
        if result.replayed:
            raise ValueError("Only the executor can mark a response as replayed.")
        if result.resource_id is not None and not isinstance(result.resource_id, str):
            raise ValueError("resource_id must be a string or None.")
        if result.status_code in {204, 205} and result.body is not None:
            raise ValueError("A no-content response must not store a body.")
        canonical_json(result.body)

    @staticmethod
    def _replay(cursor: psycopg.Cursor, table: sql.Identifier,
                identity: tuple[str, str, str], fingerprint: str) -> StoredResponse:
        cursor.execute(
            sql.SQL("""SELECT request_fingerprint, state, response_status, response_body, resource_id
                FROM {} WHERE actor_id = %s AND operation = %s AND request_key = %s""").format(table),
            identity,
        )
        row = cursor.fetchone()
        if row is None:
            raise RuntimeError("The conflicting request record is unavailable.")
        if row[0] != fingerprint:
            raise ApiError("idempotency_conflict", "같은 키에 다른 요청 내용을 사용할 수 없습니다.")
        if row[1] == "processing":
            raise ApiError("request_in_progress", "기존 요청의 처리 상태를 확인한 뒤 다시 시도해 주세요.")
        if row[1] != "completed":
            raise ApiError("job_not_ready", "이전 요청이 실패 상태입니다. 복구 확인이 필요합니다.")
        result = StoredResponse(row[2], row[3], row[4])
        PostgresIdempotencyExecutor._validate_response(result)
        return replace(result, replayed=True)


def get_idempotency_executor(request: Request) -> PostgresIdempotencyExecutor:
    """앱에 연결한 저장소 실행기를 가져온다. 미설정이면 저장 성공을 가장하지 않는다."""
    executor = getattr(request.app.state, "idempotency_executor", None)
    if not isinstance(executor, PostgresIdempotencyExecutor):
        raise ApiError("dependency_unavailable", "요청 저장소가 준비되지 않았습니다.")
    return executor


def execute_idempotent(
    request: Request,
    *,
    payload: Any,
    action: Callable[[ScopedTransaction], StoredResponse],
) -> StoredResponse:
    """인증·실제 경로·재전송 키와 기능 저장을 연결하는 동기 함수.

    FastAPI의 ``def`` 라우터 또는 threadpool에서 호출한다. ``async def`` 안에서
    직접 호출하면 DB 잠금 대기 동안 이벤트 루프가 멈출 수 있다. payload는 기능 모델로
    검증한 JSON 값이어야 한다. 외부 효과를 action 안에 넣어 원자성을 가정하지 않는다.
    파일 저장이 있으면 storage.execute_idempotent_with_objects를 쓴다.
    """
    context = resolve_context(request)
    key = require_idempotency_key(request)
    return get_idempotency_executor(request).execute(
        context, method=request.method, path=request.url.path, key=key,
        payload=payload, action=action,
    )
