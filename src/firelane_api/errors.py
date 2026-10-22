"""공통 오류 응답. 모든 실패를 한 모양으로 돌려준다(09 §1.2).

    {"error": {"code": ..., "message": ..., "fields": {...}, "request_id": "req-..."}}

- code와 HTTP 상태의 대응은 src/contracts/api_v1.py의 ERROR_STATUS 한 곳에서 정한다.
- fields에는 문제가 된 위치와 이유만 넣는다. 받은 값·SQL·예외 원문은 넣지 않는다.
- 실패를 성공 객체나 빈 결과로 바꾸지 않는다.
- 형식 구분: JSON 자체가 깨졌거나 본문이 객체가 아니면 400 malformed_request,
  JSON은 맞지만 값이 틀리면 422 invalid_input이다.

IN    기능 코드의 ApiError, FastAPI·Starlette의 검사·라우팅 예외
OUT   공통 오류 JSON 응답
PARAM HTTP_ERRORS(프레임워크 예외의 상태 → 공통 코드)
"""
from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from pydantic import AliasChoices
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.responses import JSONResponse
from starlette.types import Scope

from contracts.api_v1 import ERROR_STATUS
from firelane_api import audit

# 요청 번호를 담는 ASGI scope 키. app.RequestContextMiddleware가 채운다.
REQUEST_ID_SCOPE_KEY = "firelane.request_id"

# 프레임워크가 직접 낸 HTTP 예외의 상태 → (공통 코드, 안내 문구)
HTTP_ERRORS = {
    400: ("malformed_request", "요청 형식이 올바르지 않습니다."),
    401: ("authentication_required", "인증이 필요합니다."),
    403: ("forbidden", "이 요청을 수행할 권한이 없습니다."),
    404: ("not_found", "요청한 주소나 자원을 찾을 수 없습니다."),
    405: ("method_not_allowed", "이 주소는 해당 메서드를 받지 않습니다."),
    413: ("payload_too_large", "본문이 허용 크기를 넘었습니다."),
    415: ("unsupported_media_type", "지원하지 않는 본문 형식입니다."),
    422: ("invalid_input", "입력값을 확인해 주세요."),
    429: ("capacity_exceeded", "처리 한도를 넘었습니다."),
    503: ("dependency_unavailable", "필수 구성 요소가 준비되지 않았습니다."),
}


class ApiError(Exception):
    """기능 코드가 공통 오류를 돌려줄 때 던진다. code는 ERROR_STATUS에 있어야 한다."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        fields: Mapping[str, object] | None = None,
        headers: Mapping[str, str] | None = None,
    ) -> None:
        if code not in ERROR_STATUS:
            raise ValueError(f"unknown API error code: {code}")
        super().__init__(code)
        self.code = code
        self.status_code = ERROR_STATUS[code]
        self.message = message
        self.fields = dict(fields or {})
        self.headers = dict(headers or {})


def error_body(request_id: str, code: str, message: str, fields: Mapping[str, object] | None = None) -> dict:
    """공통 오류 본문을 만든다."""
    return {
        "error": {
            "code": code,
            "message": message,
            "fields": dict(fields or {}),
            "request_id": request_id,
        }
    }


def error_response(
    request_id: str,
    code: str,
    message: str,
    *,
    fields: Mapping[str, object] | None = None,
    headers: Mapping[str, str] | None = None,
    scope: Scope | None = None,
) -> JSONResponse:
    """공통 오류 응답. 요청 로그에는 계약에 있는 code만 남긴다."""
    response = JSONResponse(
        error_body(request_id, code, message, fields),
        status_code=ERROR_STATUS[code],
        headers=dict(headers or {}),
    )
    if scope is not None:
        scope.setdefault(audit.AUDIT_SCOPE_KEY, {})["reason"] = code
    return response


def request_id_of(request: Request) -> str:
    return str(request.scope.get(REQUEST_ID_SCOPE_KEY, "-"))


def _field_message(error: Mapping[str, Any]) -> str:
    """pydantic 오류 하나를 사람이 읽는 이유로 바꾼다. 받은 값은 넣지 않는다."""
    kind = str(error.get("type", ""))
    if kind == "missing":
        return "필수 항목입니다."
    if kind == "extra_forbidden":
        return "정의되지 않은 항목입니다."
    if error.get("input") is None:
        return "null을 쓸 수 없습니다."
    if kind == "finite_number":
        return "유한한 숫자여야 합니다(NaN·Infinity 불가)."
    if kind == "utc_datetime":
        return str(error.get("msg", "UTC 시각이어야 합니다."))
    if kind.endswith(("_type", "_parsing")) or kind == "string_pattern_mismatch":
        return "형식이 올바르지 않습니다."
    if kind in {"greater_than", "greater_than_equal", "less_than", "less_than_equal"}:
        return "허용 범위를 벗어났습니다."
    if kind in {"string_too_short", "string_too_long", "too_short", "too_long"}:
        return "길이나 개수가 허용 범위를 벗어났습니다."
    if kind in {"literal_error", "enum"}:
        return "허용되지 않은 값입니다."
    if kind == "value_error":
        # 기능 검사기의 예외 문구에는 사용자 입력이나 비밀값이 들어갈 수 있다.
        return "값이 올바르지 않습니다."
    return "값이 올바르지 않습니다."


async def _api_error(request: Request, exc: Exception) -> JSONResponse:
    assert isinstance(exc, ApiError)
    return error_response(
        request_id_of(request), exc.code, exc.message, fields=exc.fields, headers=exc.headers,
        scope=request.scope,
    )


async def _validation_error(request: Request, exc: Exception) -> JSONResponse:
    assert isinstance(exc, RequestValidationError)
    request_id = request_id_of(request)
    errors = exc.errors()
    for error in errors:
        if error.get("type") == "json_invalid":
            message = "JSON 형식이 올바르지 않습니다."
            return error_response(
                request_id,
                "malformed_request",
                message,
                scope=request.scope,
            )
        if tuple(error.get("loc", ())) == ("body",) and error.get("type") in {
            "missing", "model_attributes_type", "model_type", "dict_type"
        }:
            return error_response(
                request_id, "malformed_request", "JSON 객체 본문이 필요합니다.", scope=request.scope,
            )
    fields: dict[str, str] = {}
    for error in errors:
        location = _safe_location(request, error)
        fields.setdefault(location, _field_message(error))
    return error_response(
        request_id, "invalid_input", "입력값을 확인해 주세요.", fields=fields, scope=request.scope,
    )


def _safe_location(request: Request, error: Mapping[str, Any]) -> str:
    """선언된 입력 이름만 응답한다. 임의 키나 union 분기 값은 반사하지 않는다."""
    parts = error.get("loc", ())
    source = parts[0] if parts else None
    sources = {"body", "query", "path", "header", "cookie"}
    allowed: set[str] = set()
    route = request.scope.get("route")

    def collect(value):
        if isinstance(value, dict):
            allowed.update(value.get("properties", {}))
            for child in value.values():
                collect(child)
        elif isinstance(value, list):
            for child in value:
                collect(child)

    def collect_model(field):
        model = getattr(getattr(field, "field_info", None), "annotation", None)
        if callable(getattr(model, "model_json_schema", None)):
            collect(model.model_json_schema())
            # JSON Schema에는 AliasChoices의 첫 이름만 남는다. 나머지 이름도
            # 요청 키가 아니라 서버에 선언된 필드에서 가져온다.
            for model_field in model.model_fields.values():
                aliases = model_field.validation_alias
                if isinstance(aliases, AliasChoices):
                    for choice in aliases.convert_to_aliases():
                        allowed.update(part for part in choice if isinstance(part, str))

    if source == "body":
        collect_model(getattr(route, "body_field", None))
    elif source in sources:
        # Depends 안의 입력도 선언의 일부다. 요청에 포함된 키에서 이름을 모으지 않는다.
        dependants = [getattr(route, "dependant", None)]
        visited: set[int] = set()
        while dependants:
            dependant = dependants.pop()
            if dependant is None or id(dependant) in visited:
                continue
            visited.add(id(dependant))
            for field in getattr(dependant, f"{source}_params", ()):
                for name in (field.name, field.alias, field.field_info.validation_alias):
                    if isinstance(name, str):
                        allowed.add(name)
                # Query/헤더/쿠키 모델은 매개변수 이름 대신 모델 필드가 위치에 온다.
                collect_model(field)
            dependants.extend(dependant.dependencies)
    location = []
    for index, part in enumerate(parts):
        if index == len(parts) - 1 and error.get("type") == "extra_forbidden":
            location.append("<extra>")
        elif (index == 0 and part in sources) or isinstance(part, int) or part in allowed:
            location.append(str(part))
        else:
            location.append("<field>")
    return ".".join(location)


async def _http_error(request: Request, exc: Exception) -> JSONResponse:
    assert isinstance(exc, StarletteHTTPException)
    fallback = ("malformed_request", "요청 형식이 올바르지 않습니다.")
    if exc.status_code >= 500:
        fallback = ("internal_error", "서버 내부 오류가 발생했습니다.")
    code, message = HTTP_ERRORS.get(exc.status_code, fallback)
    headers = {}
    if exc.status_code == 405 and exc.headers and "Allow" in exc.headers:
        headers["Allow"] = exc.headers["Allow"]
    return error_response(request_id_of(request), code, message, headers=headers, scope=request.scope)


def install_error_handlers(app: FastAPI) -> None:
    """공통 오류 처리기를 등록한다. 처리기 밖 예외는 app의 미들웨어가 500으로 바꾼다."""
    app.add_exception_handler(ApiError, _api_error)
    app.add_exception_handler(RequestValidationError, _validation_error)
    app.add_exception_handler(StarletteHTTPException, _http_error)
