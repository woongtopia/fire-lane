"""기능 라우터가 쓰는 공통 라우트 규칙.

기능 담당자는 api_router()로 라우터를 만든다. 그러면 주소 앞에 /api/v1이 붙고
모든 라우트가 ApiRoute 규칙을 따른다.

    router = api_router(permission=READ, tags=["photos"])

    @router.get("/photos/{photo_id}")
    def get_photo(photo_id: str): ...

ApiRoute는 FastAPI가 본문을 읽기 전에 공통 검사를 한다.
    - JSON 본문을 받는 라우트는 Content-Type이 application/json(UTF-8)이어야 한다(415).
    - JSON 해석은 validation.parse_json_body로 한다(NaN·Infinity·중복 키는 400).

주소 접두사는 라우터를 만들 때 붙인다. include_router의 prefix로 붙이면 라우트 객체의
경로에 접두사가 빠져 요청 기록의 경로 이름이 달라지므로 app.create_app이 거절한다.

IN    기능 라우터의 경로 정의
OUT   공통 검사를 거친 FastAPI 라우트
PARAM 없음
"""
from __future__ import annotations

import email.message
import json
from collections.abc import Callable, Coroutine
from typing import Any

from fastapi import APIRouter, params
from fastapi.routing import APIRoute
from starlette.requests import Request
from starlette.responses import Response

from contracts.api_v1 import API_PREFIX, OPERATE, READ, REVIEW, WORK
from firelane_api.auth import check_permission, require_owned_photo, resolve_context
from firelane_api.errors import ApiError
from firelane_api.validation import NonFiniteJsonNumber, parse_json_body


class StrictJsonRequest(Request):
    """JSON 본문을 validation.parse_json_body 규칙으로 해석하는 요청."""

    async def json(self) -> Any:
        if not hasattr(self, "_json"):
            self._json = parse_json_body(await self.body())
        return self._json


def is_json_content_type(value: str | None) -> bool:
    """application/json이고 문자 집합이 없거나 UTF-8이면 True."""
    if value is None:
        return False
    message = email.message.Message()
    message["content-type"] = value
    if message.get_content_type() != "application/json":
        return False
    charset = message.get_param("charset")
    return charset is None or str(charset).lower() in {"utf-8", "utf8"}


class ApiRoute(APIRoute):
    """/api/v1 라우트. FastAPI 처리기 앞에서 공통 검사를 한다."""

    permission: str | None = None
    worker_photo_param: str | None = None

    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        fastapi_handler = super().get_route_handler()
        expects_json = self.body_field is not None and not isinstance(
            self.body_field.field_info, params.Form
        )

        async def handler(request: Request) -> Response:
            # 본문 해석보다 먼저 인증과 권한을 확인한다. 기능 구현자의 누락도 막는다.
            context = resolve_context(request)
            if self.worker_photo_param is not None:
                if self.worker_photo_param not in request.path_params:
                    raise RuntimeError("photo route is missing its resource parameter")
                await require_owned_photo(request, request.path_params[self.worker_photo_param])
            else:
                check_permission(context, self.permission)
            if request.method in {"POST", "PUT"} and not self.path.startswith(
                f"{API_PREFIX}/internal/"
            ):
                from firelane_api.idempotency import require_idempotency_key

                require_idempotency_key(request)
            strict_request = StrictJsonRequest(request.scope, request.receive)
            if expects_json and not is_json_content_type(
                strict_request.headers.get("content-type")
            ):
                raise ApiError(
                    "unsupported_media_type",
                    "본문은 Content-Type: application/json(UTF-8)으로 보내야 합니다.",
                )
            if expects_json and await strict_request.body():
                try:
                    await strict_request.json()
                except json.JSONDecodeError:
                    raise ApiError("malformed_request", "JSON 형식이 올바르지 않습니다.") from None
                except NonFiniteJsonNumber:
                    raise ApiError(
                        "invalid_input", "입력값을 확인해 주세요.",
                        fields={"body": "JSON 숫자는 유한해야 합니다(NaN·Infinity 불가)."},
                    ) from None
            return await fastapi_handler(strict_request)

        return handler


def api_router(*, permission: str, worker_photo_param: str | None = None, **kwargs: Any) -> APIRouter:
    """권한을 반드시 선언한다. 사진 내용 조회만 작업 소유권 검사를 함께 쓸 수 있다."""
    if permission not in {READ, OPERATE, REVIEW, WORK}:
        raise ValueError("unknown route permission")
    if worker_photo_param is not None and (permission != READ or not worker_photo_param):
        raise ValueError("worker photo access requires a read router and a path parameter")

    class AuthorizedRoute(ApiRoute):
        pass

    AuthorizedRoute.permission = permission
    AuthorizedRoute.worker_photo_param = worker_photo_param
    return APIRouter(prefix=API_PREFIX, route_class=AuthorizedRoute, **kwargs)
