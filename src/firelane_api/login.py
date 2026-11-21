"""팀 화면 로그인 세션(DECISIONS §399, 09 §1.1).

팀원이 아이디·비밀번호로 한 번 로그인하면 브라우저가 HttpOnly 쿠키로 이후 /api/v1 요청을
보낸다. 세션은 기존 토큰 항목의 token_id만 가리키며 사용자·역할·데이터셋·만료·회수는
요청마다 토큰 설정 파일에서 다시 확인한다(auth.session_principal). 데이터셋은 Bearer와
같이 요청마다 X-Dataset-Id로 고른다.

    POST   /api/v1/session   {"login_id": ..., "password": ...} → 200 계정 정보 + Set-Cookie
    GET    /api/v1/session   현재 세션 확인(팀 사이트 nginx의 화면 접근 검사도 사용) → 200 또는 401
    DELETE /api/v1/session   로그아웃 → 204, 서버 세션 삭제와 쿠키 만료

세션 표는 이 API 프로세스 메모리에만 두고 원문 대신 SHA-256 지문을 저장한다. API를 다시
시작하면 모두 로그아웃된다. 교차 사이트 요청은 SameSite=Lax 쿠키와, 기능 API의
X-Dataset-Id·Idempotency-Key 같은 사용자 정의 헤더(CORS 사전 확인 필요, 이 API는 CORS를
열지 않음)로 막는다. 로그인 요청은 application/json만 받는다.

공개 시연에서는 인증 헤더 없는 GET이 세션 생성 없이 공용 접근 정보를 반환한다.
명시 Bearer의 GET은 검증한 토큰의 계정·권한·만료를 반환하고 POST는 403으로 거절한다.
DELETE는 기존 쿠키만 정리한다. public-demo 주체는 로그인 세션 표에 저장하지 않는다.

IN    로그인 아이디·비밀번호(JSON), 세션 쿠키
OUT   계정 정보 JSON, Set-Cookie, 감사 사건 api_login·api_logout
PARAM SESSION_TTL(로그인 유지 상한), MAX_SESSIONS(동시 세션 상한), MAX_LOGIN_BODY_BYTES
"""
from __future__ import annotations

import hashlib
import json
import secrets
import threading
from collections.abc import Callable
from datetime import UTC, datetime, timedelta

from fastapi import APIRouter
from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import JSONResponse, Response

from contracts.api_v1 import API_PREFIX
from firelane_api import audit
from firelane_api.auth import (
    SESSION_COOKIE,
    Principal,
    request_principal,
    session_id_of,
    session_principal,
)
from firelane_api.errors import ApiError
from firelane_api.routing import is_json_content_type
from firelane_api.validation import NonFiniteJsonNumber, parse_json_body

# 한 번 로그인으로 하루 작업을 이어 갈 수 있는 학생 팀 사이트 기준값. 토큰 만료가 더 이르면 그때 끝난다.
SESSION_TTL = timedelta(hours=12)
# 팀원 몇 명이 쓰는 메모리 표의 상한. 넘으면 새 로그인만 429로 거절한다.
MAX_SESSIONS = 1000
MAX_LOGIN_BODY_BYTES = 4096


def _digest(session_id: str) -> str:
    return hashlib.sha256(session_id.encode("ascii")).hexdigest()


class LoginSessions:
    """세션 지문 → (token_id, 세션 만료). 여러 요청 스레드가 함께 쓰므로 잠금을 둔다."""

    def __init__(self, *, ttl: timedelta = SESSION_TTL, limit: int = MAX_SESSIONS,
                 clock: Callable[[], datetime] = lambda: datetime.now(UTC)) -> None:
        self._ttl, self._limit, self._clock = ttl, limit, clock
        self._items: dict[str, tuple[str, datetime]] = {}
        self._lock = threading.Lock()

    def create(self, principal: Principal) -> tuple[str, datetime]:
        now = self._clock()
        expires_at = min(now + self._ttl, principal.expires_at)
        session_id = secrets.token_urlsafe(32)
        with self._lock:
            for key in [key for key, (_, until) in self._items.items() if until <= now]:
                del self._items[key]
            if len(self._items) >= self._limit:
                raise ApiError("capacity_exceeded", "로그인한 세션이 너무 많습니다. 잠시 뒤 다시 시도해 주세요.")
            self._items[_digest(session_id)] = (principal.token_id, expires_at)
        return session_id, expires_at

    def lookup(self, session_id: str) -> tuple[str, datetime] | None:
        key = _digest(session_id)
        with self._lock:
            found = self._items.get(key)
            if found is not None and found[1] <= self._clock():
                del self._items[key]
                found = None
        return found

    def delete(self, session_id: str) -> None:
        with self._lock:
            self._items.pop(_digest(session_id), None)


def _utc_text(value: datetime) -> str:
    return value.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def _account(principal: Principal, expires_at: datetime) -> dict:
    """화면이 표시·데이터셋 선택에 쓰는 값. 토큰 원문·지문·세션 값은 넣지 않는다."""
    return {"actor_id": principal.actor_id, "role": principal.role,
            "datasets": sorted(principal.datasets), "expires_at": _utc_text(expires_at)}


def _set_cookie(response: Response, session_id: str, max_age: int) -> None:
    # 팀 사이트는 HTTPS다. 같은 쿠키를 nginx가 화면 자산 접근 확인에도 쓰므로 Path=/다.
    response.set_cookie(SESSION_COOKIE, session_id, max_age=max_age, path="/",
                        secure=True, httponly=True, samesite="lax")


async def _login_input(request: Request) -> tuple[object, object]:
    if not is_json_content_type(request.headers.get("content-type")):
        raise ApiError("unsupported_media_type", "본문은 Content-Type: application/json(UTF-8)으로 보내야 합니다.")
    # 인증 전 경로라 한도를 넘는 순간 멈춘다. 나눠 보낸 큰 본문을 메모리에 쌓지 않는다.
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > MAX_LOGIN_BODY_BYTES:
            raise ApiError("payload_too_large", "로그인 요청이 너무 깁니다.")
    try:
        data = parse_json_body(bytes(body))
    except (json.JSONDecodeError, NonFiniteJsonNumber):
        raise ApiError("malformed_request", "JSON 형식이 올바르지 않습니다.") from None
    if not isinstance(data, dict) or set(data) != {"login_id", "password"}:
        raise ApiError("invalid_input", "아이디와 비밀번호를 입력해 주세요.",
                       fields={"body": "login_id·password 두 칸만 보냅니다."})
    return data["login_id"], data["password"]


def session_router() -> APIRouter:
    """인증 전 요청을 받는 유일한 /api/v1 경로. 기능 라우터 규칙(ApiRoute) 밖에 둔다."""
    router = APIRouter(prefix=API_PREFIX)

    @router.post("/session")
    async def login(request: Request) -> JSONResponse:
        if request.app.state.public_demo:
            request_principal(request)
            raise ApiError("forbidden", "공개 시연에서는 개인 로그인을 사용하지 않습니다.")
        login_id, password = await _login_input(request)
        provider = request.app.state.token_registry
        if not callable(getattr(provider, "login", None)):
            raise ApiError("dependency_unavailable", "로그인 설정이 준비되지 않았습니다.")
        try:
            # 비밀번호 계산(scrypt)이 다른 요청 처리를 멈추지 않게 한다.
            principal = await run_in_threadpool(provider.login, login_id, password)
        except ApiError as error:
            audit.emit("api_login", outcome="failed", reason=error.code)
            raise
        sessions = request.app.state.login_sessions
        previous = session_id_of(request)
        if previous is not None:
            sessions.delete(previous)
        session_id, expires_at = sessions.create(principal)
        audit.emit("api_login", outcome="succeeded", actor_id=principal.actor_id,
                   token_id=principal.token_id, role=principal.role)
        response = JSONResponse(_account(principal, expires_at))
        _set_cookie(response, session_id, max(1, int((expires_at - datetime.now(UTC)).total_seconds())))
        return response

    @router.get("/session")
    def current(request: Request) -> JSONResponse:
        if request.app.state.public_demo:
            principal = request_principal(request)
            if "authorization" in request.headers:
                return JSONResponse(_account(principal, principal.expires_at))
            return JSONResponse({"actor_id": principal.actor_id, "role": principal.role,
                                 "datasets": sorted(principal.datasets), "expires_at": None,
                                 "access_mode": "public"})
        principal, expires_at = session_principal(request)
        return JSONResponse(_account(principal, expires_at))

    @router.delete("/session")
    def logout(request: Request) -> Response:
        if request.app.state.public_demo:
            request_principal(request)
        session_id = session_id_of(request)
        if session_id is not None:
            request.app.state.login_sessions.delete(session_id)
        audit.emit("api_logout", outcome="succeeded" if session_id else "no_session")
        response = Response(status_code=204)
        _set_cookie(response, "", 0)
        return response

    return router
