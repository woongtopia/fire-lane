"""인증한 simulation 데이터셋의 3D 장면·미리보기 보관함.

기존 firelane.scene3d-scenario/v1 파일을 저장하며 사진 등록·분석·도로 상태와 분리한다.
서버는 형식과 비밀 필드 유입을 검사하고, 도로·객체 배치 유효성은 불러올 때 기존 3D
restoreSceneState가 현재 자료 지문과 함께 다시 검사한다.
"""
from __future__ import annotations

import io
import re
import uuid
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any

from fastapi import File, Query, UploadFile
from PIL import Image
from starlette.requests import Request
from starlette.responses import JSONResponse

from contracts.api_v1 import OPERATE, READ
from firelane_api.auth import resolve_context
from firelane_api.errors import ApiError
from firelane_api.idempotency import ScopedTransaction, StoredResponse
from firelane_api.reads import read_scoped
from firelane_api.routing import api_router
from firelane_api.scenario_repository import (
    decode_cursor,
    get_scenario,
    insert_scenario,
    list_scenarios,
    public_scenario,
    thumbnail_ref,
)
from firelane_api.storage import (
    ObjectWriter,
    execute_idempotent_with_objects,
    get_object_storage,
    object_content_response,
)
from firelane_api.validation import NonFiniteJsonNumber, parse_json_body

MAX_DOCUMENT_BYTES = 2 * 1024 * 1024
MAX_THUMBNAIL_BYTES = 512 * 1024
MAX_THUMBNAIL_SIDE = 640
SCENARIO_FORMAT = "firelane.scene3d-scenario"
DOCUMENT_FIELDS = frozenset({
    "format", "version", "scene_fingerprint", "saved_at", "placements", "virtual_cameras",
    "environment", "view", "faults", "selection", "panels",
})
PERIODS = frozenset({"morning", "day", "evening", "night"})
WEATHER_MODES = frozenset({"clear", "overcast", "rain", "snow", "fog"})
# API·인증 입력은 장면 저장 계약에 없다. 중첩된 임의 객체에도 보존하지 않는다.
PRIVATE_KEYS = frozenset({
    "token", "apitoken", "accesstoken", "refreshtoken", "authorization", "password", "secret",
    "apikey", "apibase", "apiurl", "credentials", "cookie", "actorid", "createdby", "updatedby",
})


def _invalid(message: str = "시나리오 파일 형식을 확인해 주세요.") -> ApiError:
    return ApiError("invalid_input", message, fields={"document": "3D에서 저장한 v1 장면 파일이 필요합니다."})


def _check_private_fields(value: Any, depth: int = 0) -> None:
    if depth > 32:
        raise _invalid("시나리오 항목의 중첩이 너무 깊습니다.")
    if isinstance(value, dict):
        for key, item in value.items():
            if "\x00" in key:
                raise _invalid("시나리오 항목에 NUL 문자를 넣을 수 없습니다.")
            normalized = re.sub(r"[^a-z0-9]", "", key.lower())
            if normalized in PRIVATE_KEYS or normalized.endswith("token") or normalized.endswith("password"):
                raise _invalid("인증·API 접속 정보는 시나리오에 저장할 수 없습니다.")
            _check_private_fields(item, depth + 1)
    elif isinstance(value, list):
        for item in value:
            _check_private_fields(item, depth + 1)
    elif isinstance(value, str) and "\x00" in value:
        raise _invalid("시나리오 항목에 NUL 문자를 넣을 수 없습니다.")


def parse_document(raw: bytes) -> dict[str, Any]:
    if not raw or len(raw) > MAX_DOCUMENT_BYTES:
        raise ApiError("payload_too_large", "시나리오 JSON 파일은 2 MiB 이하여야 합니다.")
    try:
        value = parse_json_body(raw)
    except NonFiniteJsonNumber:
        raise _invalid("시나리오 숫자는 유한해야 합니다.") from None
    except (ValueError, UnicodeError):
        raise ApiError("malformed_request", "시나리오 파일은 UTF-8 JSON 객체여야 합니다.") from None
    if not isinstance(value, dict) or set(value) != DOCUMENT_FIELDS:
        raise _invalid()
    if value["format"] != SCENARIO_FORMAT or type(value["version"]) is not int or value["version"] != 1:
        raise _invalid("지원하는 FireLane 시나리오 파일이 아닙니다.")
    fingerprint = value["scene_fingerprint"]
    if not isinstance(fingerprint, str) or re.fullmatch(r"[0-9a-f]{64}", fingerprint) is None:
        raise _invalid("장면 자료 지문을 확인해 주세요.")
    try:
        saved_at = value["saved_at"]
        if not isinstance(saved_at, str) or not saved_at.endswith(("Z", "+00:00")):
            raise ValueError
        parsed_time = datetime.fromisoformat(saved_at.replace("Z", "+00:00"))
        if parsed_time.tzinfo is None or parsed_time.utcoffset() != timedelta(0):
            raise ValueError
    except ValueError:
        raise _invalid("장면 저장 시각은 UTC ISO 8601이어야 합니다.") from None
    for name in ("placements", "virtual_cameras", "faults"):
        if (not isinstance(value[name], list) or len(value[name]) > 1000
                or not all(isinstance(item, dict) for item in value[name])):
            raise _invalid("시나리오 객체 목록은 각각 1,000개 이하여야 합니다.")
    for name in ("environment", "view", "selection", "panels"):
        if not isinstance(value[name], dict):
            raise _invalid("시나리오 화면 설정이 없습니다.")
    environment = value["environment"]
    weather = environment.get("weather")
    if (not isinstance(environment.get("period"), str) or environment["period"] not in PERIODS
            or not isinstance(environment.get("appearance"), str)
            or environment["appearance"] not in {"data", "realistic"}
            or not isinstance(weather, dict) or not isinstance(weather.get("weather"), dict)
            or not isinstance(weather["weather"].get("mode"), str)
            or weather["weather"]["mode"] not in WEATHER_MODES):
        raise _invalid("시나리오 시간대·날씨를 확인해 주세요.")
    _check_private_fields(value)
    return value


def _simulation(request: Request) -> None:
    if resolve_context(request).schema_name != "simulation":
        raise ApiError("forbidden", "3D 시나리오는 simulation 데이터셋에서만 사용할 수 있습니다.")


read_router = api_router(permission=READ, tags=["scenarios"])
write_router = api_router(permission=OPERATE, tags=["scenarios"])


@write_router.post("/scenarios", status_code=201)
def create_scenario(request: Request, document: Annotated[UploadFile, File()],
                    thumbnail: Annotated[UploadFile, File()]) -> JSONResponse:
    _simulation(request)
    body = parse_document(document.file.read(MAX_DOCUMENT_BYTES + 1))
    raw_thumbnail = thumbnail.file.read(MAX_THUMBNAIL_BYTES + 1)
    if not raw_thumbnail or len(raw_thumbnail) > MAX_THUMBNAIL_BYTES:
        raise ApiError("payload_too_large", "시나리오 미리보기는 512 KiB 이하여야 합니다.")
    context = resolve_context(request)
    prepared = get_object_storage(request).prepare_photo(
        context, raw_thumbnail, masking_status="not_required",
        privacy_review_ref="simulation-test", field_name="thumbnail",
    )
    if prepared.media_type != "image/png":
        raise ApiError("unsupported_media_type", "시나리오 미리보기는 PNG여야 합니다.")
    with Image.open(io.BytesIO(prepared.content)) as image:
        if max(image.size) > MAX_THUMBNAIL_SIDE:
            raise ApiError("payload_too_large", "시나리오 미리보기는 가로·세로 640픽셀 이하여야 합니다.")

    def save(tx: ScopedTransaction, writer: ObjectWriter) -> StoredResponse:
        stored = writer.put("thumbnail")
        row = {
            "id": f"scenario-{uuid.uuid4().hex}", "created_at": datetime.now(UTC),
            "created_by": context.actor_id, "scene_fingerprint": body["scene_fingerprint"],
            "document": body, "object_count": len(body["placements"]),
            "virtual_camera_count": len(body["virtual_cameras"]),
            "period": body["environment"]["period"],
            "weather": body["environment"]["weather"]["weather"]["mode"],
            "object_key": stored.object_key, "object_version_id": stored.object_version_id,
            "media_type": stored.media_type, "size_bytes": stored.size_bytes,
            "sha256": stored.sha256, "storage_status": "available",
        }
        result = insert_scenario(tx, row)
        return StoredResponse(201, public_scenario(result), row["id"])

    result = execute_idempotent_with_objects(request, payload=body,
                                             objects={"thumbnail": prepared}, action=save)
    return JSONResponse(result.body, status_code=result.status_code)


@read_router.get("/scenarios")
def get_scenarios(request: Request, limit: Annotated[int, Query(ge=1, le=100)] = 50,
                  cursor: Annotated[str | None, Query(max_length=64)] = None) -> dict[str, Any]:
    _simulation(request)
    before = decode_cursor(cursor)
    return read_scoped(request, lambda tx: list_scenarios(tx, limit=limit, before=before))


@read_router.get("/scenarios/{scenario_id}/content")
def get_content(request: Request, scenario_id: str) -> JSONResponse:
    _simulation(request)
    row = read_scoped(request, lambda tx: get_scenario(tx, scenario_id, content=True))
    return JSONResponse(row["document"], headers={"Cache-Control": "private, no-store"})


@read_router.get("/scenarios/{scenario_id}/thumbnail")
def get_thumbnail(request: Request, scenario_id: str):
    _simulation(request)
    row = read_scoped(request, lambda tx: get_scenario(tx, scenario_id))
    return object_content_response(request, thumbnail_ref(row))
