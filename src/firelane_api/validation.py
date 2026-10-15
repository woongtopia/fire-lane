"""요청 본문을 받는 공통 규칙. 기능 담당자의 요청 모델이 그대로 재사용한다.

JSON 본문 (09 §1 데이터)
    UTF-8 한 가지로 읽는다. NaN·Infinity는 JSON 표준 밖 값이므로, 같은 키가 두 번
    나오는 객체는 해석이 갈리므로 형식 오류(400)로 거절한다. 짝이 없는 surrogate는
    UTF-8로 응답·저장할 수 없으므로 문자열 값과 객체 키에서 함께 거절한다.
    Python 해석기의 정수 자리수·중첩 깊이 한도를 넘는 본문도 400으로 거절한다.
    서버 전체의 한도를 바꾸지 않고 JSON 해석·문자 검사 구간에서만 분류한다.

요청 모델 (09 §1 필수·null)
    RequestModel을 상속한다. 정의되지 않은 항목은 거절한다(422).
    필수이고 null 불가      name: str
    필수이고 null 허용      captured_at: UtcDateTime | None      (키는 있어야 한다)
    선택(생략하면 미지정)   note: str | None = None             (생략은 0이 아니다)

숫자·시각
    FiniteFloat   유한한 실수. "4.3" 같은 문자열·true는 숫자로 바꾸지 않는다.
                  NaN·Infinity·1e999처럼 범위를 넘는 값을 거절한다. 안쪽 모델에도
                  적용되도록 모델 설정이 아니라 형식에 붙였다.
    StrictInt     정수. 3.0·"3"·true를 거절한다(pydantic).
    UtcDateTime   UTC ISO 8601 문자열(Z 또는 +00:00). 시간대 없는 값과
                  +09:00 같은 다른 시간대를 거절한다. 응답에는 Z로 나간다.

실행 ID와 요청 번호 (09 §1 추적)
    ClientRunId   GIS가 최초 분석 전송 전에 만드는 실행 ID(client_run_id). 재시도에도
                  유지되는 업무 식별자다. 서버가 HTTP 요청마다 새로 붙이는 X-Request-Id와
                  다르며 서로 대신하지 않는다.

IN    요청 본문 바이트, 요청 모델 정의
OUT   해석한 값 또는 형식 오류
PARAM 없음 (식별자는 불투명 문자열)
"""
from __future__ import annotations

import json
import math
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any

from pydantic import (
    AllowInfNan,
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Strict,
)
from pydantic_core import PydanticCustomError


class NonFiniteJsonNumber(ValueError):
    """JSON 문법은 맞지만 서버의 유한한 숫자로 표현할 수 없는 값."""


class _RejectedJson(ValueError):
    """JSON 표준 밖 값, 해석이 갈리는 구조 또는 UTF-8로 표현할 수 없는 문자열."""


def _reject_constant(name: str) -> Any:
    raise _RejectedJson(f"JSON 숫자에 {name}을(를) 쓸 수 없습니다")


def _finite_float(value: str) -> float:
    number = float(value)
    if not math.isfinite(number):
        raise NonFiniteJsonNumber("JSON 숫자는 유한해야 합니다")
    return number


def _reject_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise _RejectedJson("한 객체에 같은 키가 두 번 나옵니다")
        result[key] = value
    return result


def validate_json_unicode(value: Any) -> None:
    """JSON 안의 문자열 값·키가 UTF-8로 전달 가능한지 검사한다. 원문은 노출하지 않는다."""
    if isinstance(value, str):
        try:
            value.encode("utf-8")
        except UnicodeEncodeError:
            raise _RejectedJson("JSON 문자열은 유효한 유니코드여야 합니다") from None
    elif isinstance(value, list):
        for item in value:
            validate_json_unicode(item)
    elif isinstance(value, dict):
        for key, item in value.items():
            validate_json_unicode(key)
            validate_json_unicode(item)


def parse_json_body(raw: bytes) -> Any:
    """형식 실패는 JSONDecodeError, 유한 범위 밖 숫자는 NonFiniteJsonNumber로 알린다."""
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise json.JSONDecodeError("JSON 본문은 UTF-8이어야 합니다", "", 0) from None
    try:
        value = json.loads(
            text,
            parse_constant=_reject_constant,
            parse_float=_finite_float,
            object_pairs_hook=_reject_duplicate_keys,
        )
        validate_json_unicode(value)
        return value
    except (NonFiniteJsonNumber, json.JSONDecodeError):
        # 1e999 같은 값의 기존 422 분류와 JSON 문법 오류를 유지한다.
        raise
    except _RejectedJson as exc:
        raise json.JSONDecodeError(str(exc), text, 0) from None
    except (ValueError, RecursionError):
        # 정수 변환·재귀 한도는 입력 처리 실패다. 원문과 해석기 예외 문구는 넘기지 않는다.
        # 기능 처리기의 같은 예외까지 400으로 바꾸지 않도록 이 경계에서만 처리한다.
        raise json.JSONDecodeError("JSON 본문이 해석 가능한 범위를 넘었습니다", "", 0) from None


def _utc_datetime(value: object) -> datetime:
    if isinstance(value, datetime):
        candidate = value
    elif isinstance(value, str):
        try:
            candidate = datetime.fromisoformat(value)
        except ValueError:
            raise PydanticCustomError(
                "utc_datetime", "UTC ISO 8601 시각이어야 합니다"
            ) from None
    else:
        raise PydanticCustomError("utc_datetime", "UTC ISO 8601 문자열이어야 합니다")
    if candidate.tzinfo is None or candidate.utcoffset() != timedelta(0):
        raise PydanticCustomError(
            "utc_datetime", "UTC 시각이어야 합니다(Z 또는 +00:00)"
        )
    return candidate.astimezone(UTC)


FiniteFloat = Annotated[float, Strict(), AllowInfNan(False)]
UtcDateTime = Annotated[datetime, BeforeValidator(_utc_datetime)]
# 식별자는 불투명 문자열이다(09 §1). 미합의 ASCII·UUID·길이 제한을 추가하지 않는다.
ClientRunId = Annotated[str, Strict()]


class RequestModel(BaseModel):
    """기능 요청 본문의 기반 모델. 정의되지 않은 항목을 거절한다."""

    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
