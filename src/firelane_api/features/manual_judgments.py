"""관제자(사람)의 통행 판단 API(09 §6.1·§6.2, DECISIONS §410).

POST /roads/{road_id}/manual-judgments           reviewer, Idempotency-Key 필수, 201
GET  /roads/{road_id}/manual-judgments           viewer, ?vehicle_profile_id= 필수, 최신 순 이력
POST /manual-judgments/{judgment_id}/revocation  reviewer, Idempotency-Key 필수, 200

real·simulation 두 데이터셋 모두 같은 규약이며 X-Dataset-Id가 고른 스키마에만 저장한다.
저장 규칙은 firelane_api.manual_judgments에 있다. 화면 연결은 GIS(web/) 담당이다.
"""
from __future__ import annotations

import re
from typing import Annotated, Literal

from fastapi import Query
from pydantic import Field, StrictInt, StrictStr, field_validator
from starlette.requests import Request
from starlette.responses import JSONResponse

from contracts.api_v1 import READ, REVIEW
from firelane_api import manual_judgments
from firelane_api.errors import ApiError
from firelane_api.idempotency import ScopedTransaction, StoredResponse, execute_idempotent
from firelane_api.reads import read_scoped
from firelane_api.routing import api_router
from firelane_api.validation import RequestModel, UtcDateTime

# 식별자에는 제어 문자를 받지 않는다. NUL은 PostgreSQL이 거절해 500이 되기 때문이다.
Text = Annotated[StrictStr, Field(min_length=1, max_length=200, pattern=r"^[^\x00-\x1f\x7f]+$")]
# 사유·관측 범위는 줄바꿈을 허용한다. 길이 상한은 판정 숫자가 아닌 연결 기본값이다(CONNECT §6).
LongText = Annotated[StrictStr, Field(min_length=1, max_length=1000, pattern=r"^[^\x00]+$")]
Version = Annotated[StrictInt, Field(ge=0)]
# 도로 ID는 불투명 문자열이다(09 §1). 재전송 기록의 경로로 쓸 수 없는 문자는 없는 도로로 답한다.
_ROAD_ID = re.compile(r"[^\s\x00-\x1f\x7f\\{}?#/]{1,200}")


def _not_blank(value: str) -> str:
    if not value.strip():
        raise ValueError("공백만 있는 값은 쓸 수 없습니다.")
    return value


class ManualJudgmentIn(RequestModel):
    """모든 키가 필수이고 기준 분석·확인 시각·기한만 null을 허용한다(09 §6.1)."""

    vehicle_profile_id: Text
    expected_status_version: Version
    based_on_analysis_result_id: Text | None
    decision: Literal["passable", "impassable"]
    reason: LongText
    evidence_ref: Text
    observation_scope: LongText
    observed_at: UtcDateTime | None
    expires_at: UtcDateTime | None

    @field_validator("reason", "evidence_ref", "observation_scope")
    @classmethod
    def filled(cls, value: str) -> str:
        return _not_blank(value)


class RevocationIn(RequestModel):
    """두 키 모두 필수다(09 §6.2)."""

    expected_status_version: Version
    reason: LongText

    @field_validator("reason")
    @classmethod
    def filled(cls, value: str) -> str:
        return _not_blank(value)


read_router = api_router(permission=READ, tags=["manual-judgments"])
review_router = api_router(permission=REVIEW, tags=["manual-judgments"])


def _known_road(road_id: str) -> None:
    if _ROAD_ID.fullmatch(road_id) is None or road_id in {".", ".."}:
        raise ApiError("not_found", "도로를 찾을 수 없습니다.")


@review_router.post("/roads/{road_id}/manual-judgments", status_code=201)
def create_manual_judgment(request: Request, road_id: str, body: ManualJudgmentIn) -> JSONResponse:
    _known_road(road_id)
    values = body.model_dump(mode="python")

    def save(tx: ScopedTransaction) -> StoredResponse:
        result = manual_judgments.register(tx, road_id, values)
        return StoredResponse(201, result, resource_id=result["judgment_id"])

    result = execute_idempotent(request, payload=body.model_dump(mode="json"), action=save)
    return JSONResponse(result.body, status_code=result.status_code)


@read_router.get("/roads/{road_id}/manual-judgments")
def list_manual_judgments(
    request: Request,
    road_id: str,
    vehicle_profile_id: Annotated[str, Query(min_length=1, max_length=200, pattern=r"^[^\x00-\x1f\x7f]+$")],
    limit: Annotated[int, Query(ge=1, le=manual_judgments.LIMIT_MAX)] = manual_judgments.LIMIT_DEFAULT,
    cursor: Annotated[str | None, Query(min_length=1, max_length=512)] = None,
) -> dict:
    _known_road(road_id)
    return read_scoped(request, lambda tx: manual_judgments.history(
        tx, road_id, vehicle_profile_id=vehicle_profile_id, limit=limit, cursor=cursor))


@review_router.post("/manual-judgments/{judgment_id}/revocation")
def revoke_manual_judgment(request: Request, judgment_id: str, body: RevocationIn) -> JSONResponse:
    if not manual_judgments.is_judgment_id(judgment_id):
        raise ApiError("not_found", "판단을 찾을 수 없습니다.")
    values = body.model_dump(mode="python")

    def save(tx: ScopedTransaction) -> StoredResponse:
        result = manual_judgments.revoke(tx, judgment_id, values)
        return StoredResponse(200, result, resource_id=judgment_id)

    result = execute_idempotent(request, payload=body.model_dump(mode="json"), action=save)
    return JSONResponse(result.body, status_code=result.status_code)
