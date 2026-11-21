"""인증된 사진 등록·조회·수정. 원본은 비공개 객체, 각 버전은 PostgreSQL에 보존한다.

촬영 시각을 모르면 null, 날짜만 알면 captured_date에만 기록한다. 현장 사진·저장 영상 프레임은
real 데이터셋에, 3D 가상 장면 사진(simulation)은 simulation 데이터셋에 등록하며 3D 사진은
GIS CCTV ID(camera_id)·시나리오·장면 버전·실험 manifest를 함께 받는다(09 §3.2, DECISIONS §346).
분석은 09 §3.3의 analysis-jobs가 맡는다.
"""
from __future__ import annotations

import base64
import binascii
import json
import os
import uuid
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Annotated, Any, Literal

from fastapi import File, Form, Query, UploadFile
from fastapi.exceptions import RequestValidationError
from psycopg import sql
from pydantic import Field, StrictInt, StrictStr, ValidationError, model_validator
from starlette.requests import Request
from starlette.responses import JSONResponse

from contracts.api_v1 import OPERATE, READ
from firelane_api.auth import resolve_context
from firelane_api.errors import ApiError
from firelane_api.idempotency import ScopedTransaction, StoredResponse, execute_idempotent
from firelane_api.photo_frame_comparison import compare_photo_rows, photo_dimensions
from firelane_api.photo_repository import (
    PHOTO_COLUMNS,
    get_photo,
    insert_photo,
    photo_ref,
    public_photo,
    published_photo_analysis,
    update_photo,
)
from firelane_api.reads import read_scoped
from firelane_api.routing import api_router
from firelane_api.scenario_repository import (
    get_virtual_camera,
    is_virtual_camera_id,
    lock_for_scenario_write,
)
from firelane_api.storage import (
    ObjectWriter,
    PreparedObject,
    execute_idempotent_with_objects,
    get_object_storage,
    object_content_response,
)
from firelane_api.validation import NonFiniteJsonNumber, RequestModel, UtcDateTime, parse_json_body

router = api_router(permission=READ, tags=["photos"])
write_router = api_router(permission=OPERATE, tags=["photos"])
Identifier = Annotated[StrictStr, Field(min_length=1)]
# PRD §6 원본 사진 보존 기간. 기한 기록과 실제 파기 작업은 별개다.
RETENTION_DAYS = 5
# 설명은 자유문자열, DB와 같은 2000자 한도. 페이지 기본/최대는 09 §1과 같다.
LIMIT_DEFAULT = 50
LIMIT_MAX = 100


class PhotoMetadata(RequestModel):
    road_segment_id: Identifier
    camera_id: Identifier | None = None
    source_kind: Literal["field_photo", "saved_video_frame", "simulation"] = "field_photo"
    label: Annotated[StrictStr, Field(max_length=2000)] = ""
    captured_at: UtcDateTime | None = None
    captured_date: date | None = None
    masking_status: Literal["masked", "not_required"]
    privacy_review_ref: Identifier
    source_photo_ref: Annotated[StrictStr, Field(max_length=255)] | None = None
    # 3D 가상 장면 사진(simulation)만 쓴다. 현장 사진에는 넣지 않는다.
    scenario_id: Identifier | None = None
    scene_version: Identifier | None = None

    @model_validator(mode="after")
    def matching_capture_date(self):
        if (self.captured_at is not None and self.captured_date is not None
                and self.captured_at.date() != self.captured_date):
            raise ValueError("capture date and UTC timestamp must match")
        return self

    @model_validator(mode="after")
    def simulation_fields(self):
        is_simulation = self.source_kind == "simulation"
        if is_simulation and (self.scenario_id is None or self.scene_version is None):
            raise ValueError("simulation photos need scenario_id and scene_version")
        if is_simulation and self.camera_id is None:
            raise ValueError("simulation photos need the GIS camera_id")
        if not is_simulation and (self.scenario_id is not None or self.scene_version is not None):
            raise ValueError("scenario_id and scene_version apply to simulation photos only")
        if is_simulation and self.source_photo_ref is not None:
            raise ValueError("simulation photos do not reference published photos")
        return self


class PhotoUpdateMetadata(PhotoMetadata):
    expected_version: Annotated[StrictInt, Field(ge=1)]


def parse_metadata(raw: str, *, update: bool = False) -> PhotoMetadata:
    try:
        value = parse_json_body(raw.encode("utf-8"))
    except NonFiniteJsonNumber:
        raise ApiError("invalid_input", "metadata 숫자는 유한해야 합니다.") from None
    except (ValueError, UnicodeError):
        raise ApiError("malformed_request", "metadata에 유효한 JSON 객체가 필요합니다.") from None
    if not isinstance(value, dict):
        raise ApiError("malformed_request", "metadata에 JSON 객체가 필요합니다.")
    # 날짜만 기록할 때 숫자 timestamp나 datetime을 date로 조용히 변환하지 않는다.
    captured_date = value.get("captured_date")
    if captured_date is not None:
        try:
            if not isinstance(captured_date, str) or date.fromisoformat(captured_date).isoformat() != captured_date:
                raise ValueError
        except ValueError:
            raise ApiError("invalid_input", "촬영일 형식을 확인해 주세요.",
                           fields={"metadata.captured_date": "YYYY-MM-DD 또는 null이어야 합니다."}) from None
    model = PhotoUpdateMetadata if update else PhotoMetadata
    try:
        return model.model_validate(value)
    except ValidationError as exc:
        errors = [{**error, "loc": ("body", "metadata", *error["loc"])} for error in exc.errors()]
        raise RequestValidationError(errors) from None


def load_camera_ids(path: Path) -> frozenset[str]:
    """배포에 포함한 실제 CCTV 대장의 안정 ID를 읽는다. 위치나 임의 번호로 대체하지 않는다."""
    value = json.loads(path.read_text(encoding="utf-8"))
    try:
        ids = [feature["properties"]["cctv_site_id"] for feature in value["features"]]
    except (KeyError, TypeError):
        raise ValueError("CCTV catalog must contain stable IDs") from None
    if not ids or not all(isinstance(item, str) and item for item in ids) or len(ids) != len(set(ids)):
        raise ValueError("CCTV catalog must contain unique stable IDs")
    return frozenset(ids)


# 공공 대장에 없는 팀 추가 지점. 웹 루트 바로 아래에 두고 real 데이터셋에서만 쓴다(DECISIONS §448).
REAL_CAMERA_SITES_NAME = "real-cctv-sites.geojson"


def load_real_camera_ids(path: Path) -> frozenset[str]:
    """real 전용 추가 지점의 ID. 파일이 없거나 지점이 없으면 빈 목록이며 형식이 틀리면 거절한다."""
    if not path.is_file():
        return frozenset()
    value = json.loads(path.read_text(encoding="utf-8"))
    if isinstance(value, dict) and value.get("features") == []:
        return frozenset()
    return load_camera_ids(path)


# 앱에 대장을 연결하지 않았을 때 읽는 개발 저장소의 공공 대장. 시작 검사와 요청 검사가 같은 경로를 쓴다.
DEVELOPMENT_CAMERA_CATALOG = Path(__file__).resolve().parents[3] / "web/data/cctv.geojson"


def registered_camera_ids(request: Request) -> frozenset[str]:
    """앱에 연결한 CCTV 대장의 ID. 없으면 개발 저장소의 대장을 읽는다. 촬영 요청도 이 목록을 쓴다.

    real 데이터셋 요청에는 팀 추가 지점을 더한다. simulation은 3D 장면에 없는 지점을 받지 않는다.
    """
    ids = getattr(request.app.state, "photo_camera_ids", None)
    extra = getattr(request.app.state, "real_camera_ids", None)
    if ids is None:
        try:
            ids = load_camera_ids(DEVELOPMENT_CAMERA_CATALOG)
            if extra is None:
                extra = load_real_camera_ids(DEVELOPMENT_CAMERA_CATALOG.parents[1] / REAL_CAMERA_SITES_NAME)
        except (OSError, ValueError, KeyError, TypeError):
            raise ApiError("dependency_unavailable", "CCTV 위치 대장을 읽을 수 없습니다.") from None
    if extra and resolve_context(request).schema_name == "real":
        return ids | extra
    return ids


def _validate_camera(request: Request, camera_id: str | None) -> None:
    if camera_id is None or is_virtual_camera_id(camera_id):
        # 가상 CCTV는 시나리오 등록 표로 트랜잭션 안에서 확인한다(_validate_virtual_camera).
        return
    ids = registered_camera_ids(request)
    if camera_id not in ids:
        raise ApiError("invalid_input", "등록된 CCTV 위치를 선택해 주세요.",
                       fields={"metadata.camera_id": "CCTV 대장에 없는 ID입니다."})


def _validate_virtual_camera(tx: ScopedTransaction, metadata: PhotoMetadata) -> None:
    """3D 가상 CCTV 사진은 같은 시나리오에 등록된 카메라만 받는다(09 §2.1)."""
    if metadata.camera_id is None or not is_virtual_camera_id(metadata.camera_id):
        return
    if metadata.source_kind != "simulation" or metadata.scenario_id is None:
        raise ApiError("invalid_input", "가상 CCTV 사진은 simulation 시나리오 사진이어야 합니다.",
                       fields={"metadata.camera_id": "가상 CCTV ID는 3D 시나리오 사진에만 씁니다."})
    if get_virtual_camera(tx, metadata.scenario_id, metadata.camera_id) is None:
        raise ApiError("invalid_input", "이 시나리오에 등록된 가상 CCTV가 아닙니다.",
                       fields={"metadata.camera_id": "먼저 시나리오에 가상 CCTV를 등록해 주세요."})


def _validate_dataset(request: Request, metadata: PhotoMetadata) -> None:
    # 09 §3.2: source_kind와 데이터셋 종류가 일치해야 한다.
    expected = "simulation" if metadata.source_kind == "simulation" else "real"
    if resolve_context(request).schema_name != expected:
        if expected == "real":
            raise ApiError("invalid_input", "현장 사진은 실제 데이터셋에 등록해야 합니다.",
                           fields={"X-Dataset-Id": "field_photo·saved_video_frame은 real입니다."})
        raise ApiError("invalid_input", "가상 장면 사진은 simulation 데이터셋에 등록해 주세요.",
                       fields={"X-Dataset-Id": "simulation 사진은 simulation입니다."})


def _validate_source_ref(request: Request, metadata: PhotoMetadata) -> None:
    ref = metadata.source_photo_ref
    if ref is None:
        return
    sources = getattr(request.app.state, "photo_source_refs", None)
    if sources is None:
        path = Path(getattr(request.app.state, "photo_source_catalog", None) or
                    os.environ.get("FIRELANE_PHOTO_SOURCE_CATALOG") or
                    Path(__file__).resolve().parents[3] / "web/demo-photo-sites.json")
        try:
            groups = json.loads(path.read_text(encoding="utf-8"))["groups"]
            sources = {photo["url"].removeprefix("./"): group["siteId"]
                       for group in groups for photo in group["photos"]}
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            raise ApiError("dependency_unavailable", "기존 사진 대장을 읽을 수 없습니다.") from None
    # URL·쿼리·상위 경로를 받지 않으며, 실제 배포 대장의 파일과 CCTV 연결만 허용한다.
    if (not ref.startswith("assets/demo/cctv/") or any(char in ref for char in "?#\\")
            or any(part in {"", ".", ".."} for part in ref.split("/"))
            or metadata.camera_id is None or ref not in sources
            or sources.get(ref) != metadata.camera_id):
        raise ApiError("invalid_input", "선택한 CCTV의 기존 사진을 확인해 주세요.",
                       fields={"metadata.source_photo_ref": "사진 대장에 있는 원본 연결이 필요합니다."})


def _road_width(tx: ScopedTransaction, road_id: str) -> float | None:
    row = tx.execute(sql.SQL("SELECT reference_width_m FROM {} WHERE id = %s").format(
        tx.table("road_segment")), (road_id,)).fetchone()
    if row is None:
        raise ApiError("invalid_input", "등록된 도로를 선택해 주세요.",
                       fields={"metadata.road_segment_id": "도로 대장에 없는 ID입니다."})
    return row[0]


def _file_values(stored, dimensions: dict[str, int], now: datetime) -> dict[str, Any]:
    return {**dimensions, "object_key": stored.object_key,
            "object_version_id": stored.object_version_id, "media_type": stored.media_type,
            "size_bytes": stored.size_bytes, "sha256": stored.sha256, "storage_status": "available",
            "retention_until": now + timedelta(days=RETENTION_DAYS)}


def _prepare(request: Request, file: UploadFile, metadata: PhotoMetadata) -> PreparedObject:
    return get_object_storage(request).prepare_photo(
        resolve_context(request), file.file, masking_status=metadata.masking_status,
        privacy_review_ref=metadata.privacy_review_ref,
    )


@write_router.post("/photos")
def create_photo(request: Request, file: Annotated[UploadFile, File()], metadata: Annotated[str, Form()],
                 experiment_manifest: Annotated[UploadFile | None, File()] = None):
    body = parse_metadata(metadata)
    _validate_dataset(request, body)
    _validate_camera(request, body.camera_id)
    _validate_source_ref(request, body)
    prepared = _prepare(request, file, body)
    dimensions = photo_dimensions(request, prepared)
    context = resolve_context(request)
    manifest = None
    if body.source_kind == "simulation":
        # 3D 저장 사진은 PNG와 실험 manifest(장면 버전·배치·카메라 조건·기대 결과)가 함께 온다.
        if experiment_manifest is None:
            raise ApiError("invalid_input", "가상 장면 사진에는 experiment_manifest 파일이 필요합니다.",
                           fields={"experiment_manifest": "JSON 파일을 함께 올려 주세요."})
        if prepared.media_type != "image/png":
            raise ApiError("unsupported_media_type", "3D 저장 사진은 PNG여야 합니다.")
        manifest = get_object_storage(request).prepare_manifest(context, experiment_manifest.file)
    elif experiment_manifest is not None:
        raise ApiError("invalid_input", "실험 manifest는 가상 장면 사진에만 붙입니다.",
                       fields={"experiment_manifest": "현장 사진에는 보내지 않습니다."})

    def save(tx: ScopedTransaction, writer: ObjectWriter) -> StoredResponse:
        if body.source_photo_ref is not None:
            # 서로 다른 재전송 키로 동시에 같은 배포 사진을 등록해도 한 현재본만 만든다.
            tx.execute(sql.SQL("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))"),
                       (f"photo-source:{context.schema_name}:{body.source_photo_ref}",))
            exists = tx.execute(sql.SQL("SELECT id FROM {} WHERE source_photo_ref = %s").format(
                tx.table("photo")), (body.source_photo_ref,)).fetchone()
            if exists is not None:
                raise ApiError("version_conflict", "이미 저장된 사진입니다. 목록을 새로고침한 뒤 수정해 주세요.")
        # 같은 시나리오의 전체 삭제와 겹치지 않게 하고, 이미 지운 시나리오면 404로 거절한다.
        # 가상 CCTV 확인도 이 잠금 뒤에 해 삭제된 카메라로 등록하지 않는다(DECISIONS §412).
        lock_for_scenario_write(tx, body.scenario_id)
        _validate_virtual_camera(tx, body)
        width = _road_width(tx, body.road_segment_id)
        now = datetime.now(UTC)
        row = {**body.model_dump(), **_file_values(writer.put("file"), dimensions, now),
               "id": f"photo-{uuid.uuid4().hex}", "version": 1, "reference_width_m": width,
               "received_at": now, "updated_at": now,
               "created_by": context.actor_id, "updated_by": context.actor_id,
               "experiment_manifest_key": writer.put("experiment_manifest").object_key
               if manifest is not None else None}
        insert_photo(tx, row)
        return StoredResponse(201, public_photo(row), row["id"])

    objects = {"file": prepared}
    if manifest is not None:
        objects["experiment_manifest"] = manifest
    result = execute_idempotent_with_objects(request, payload=body.model_dump(mode="json"),
                                             objects=objects, action=save)
    return JSONResponse(result.body, status_code=result.status_code)


@write_router.put("/photos/{photo_id}")
def replace_photo(request: Request, photo_id: str, metadata: Annotated[str, Form()],
                  file: Annotated[UploadFile | None, File()] = None):
    body = parse_metadata(metadata, update=True)
    assert isinstance(body, PhotoUpdateMetadata)
    _validate_dataset(request, body)
    _validate_camera(request, body.camera_id)
    _validate_source_ref(request, body)
    prepared = _prepare(request, file, body) if file is not None else None
    dimensions = photo_dimensions(request, prepared) if prepared is not None else None
    context = resolve_context(request)

    def save(tx: ScopedTransaction, writer: ObjectWriter | None = None) -> StoredResponse:
        previous = get_photo(tx, photo_id, lock=True)
        if body.source_photo_ref is not None and body.source_photo_ref != previous["source_photo_ref"]:
            raise ApiError("invalid_input", "사진의 최초 원본 연결은 변경할 수 없습니다.")
        if previous["source_photo_ref"] is not None:
            _validate_source_ref(request, body.model_copy(update={"source_photo_ref": previous["source_photo_ref"]}))
        if previous["version"] != body.expected_version:
            raise ApiError("version_conflict", "사진이 변경되었습니다. 최신 정보를 불러온 뒤 다시 수정해 주세요.",
                           fields={"current_version": previous["version"]})
        if previous["road_segment_id"] != body.road_segment_id:
            # 위 FOR UPDATE는 분석 접수의 사진 KEY SHARE 잠금과 줄을 선다. 분석 이력의
            # 도로는 FK로 고정되므로 파일을 올리기 전에 바꿀 수 없는 이유를 안내한다.
            has_analysis = tx.execute(sql.SQL("SELECT 1 FROM {} WHERE photo_id = %s LIMIT 1").format(
                tx.table("analysis_job")), (photo_id,)).fetchone()
            if has_analysis is not None:
                raise ApiError("invalid_input", "분석 이력이 있는 사진은 도로를 변경할 수 없습니다. "
                               "올바른 도로를 선택해 새 사진으로 등록해 주세요.",
                               fields={"metadata.road_segment_id": "분석 이력이 있어 변경할 수 없습니다."})
        if prepared is None and any(previous[name] != getattr(body, name) for name in (
                "masking_status", "privacy_review_ref")):
            raise ApiError("invalid_input", "비식별 확인 정보를 바꾸려면 사진 파일을 함께 올려 주세요.")
        _validate_virtual_camera(tx, body)
        width = _road_width(tx, body.road_segment_id)
        now = datetime.now(UTC)
        updates = body.model_dump(exclude={"expected_version", "source_photo_ref"})
        if previous["source_kind"] != body.source_kind:
            raise ApiError("invalid_input", "사진의 출처 종류(source_kind)는 바꿀 수 없습니다.")
        if body.source_kind == "simulation":
            # 3D 사진의 시나리오·장면 버전·manifest는 등록 때 고정한다.
            for name in ("scenario_id", "scene_version"):
                if updates[name] != previous[name]:
                    raise ApiError("invalid_input", "3D 사진의 시나리오·장면 버전은 바꿀 수 없습니다.")
        row = {**previous, **updates,
               "version": previous["version"] + 1, "updated_at": now,
               "updated_by": context.actor_id, "reference_width_m": width}
        if writer is not None:
            row.update(_file_values(writer.put("file"), dimensions, now))
        update_photo(tx, row)
        return StoredResponse(200, public_photo(row), photo_id)

    payload = body.model_dump(mode="json")
    if prepared is not None:
        result = execute_idempotent_with_objects(request, payload=payload,
                                                 objects={"file": prepared}, action=save)
    else:
        # 객체가 없는 수정도 요청 지문·409·응답 재사용을 공통 구현에 맡긴다.
        result = execute_idempotent(request, payload={"request": payload, "objects": {}}, action=save)
    return JSONResponse(result.body, status_code=result.status_code)


def _encode_cursor(photo_id: str) -> str:
    return base64.urlsafe_b64encode(photo_id.encode()).decode().rstrip("=")


def _decode_cursor(cursor: str) -> str:
    try:
        value = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)).decode("utf-8")
        if not value or _encode_cursor(value) != cursor:
            raise ValueError
        return value
    except (ValueError, UnicodeError, binascii.Error):
        raise ApiError("invalid_input", "이전 응답의 next_cursor를 보내 주세요.",
                       fields={"query.cursor": "올바르지 않은 커서입니다."}) from None


@router.get("/photos")
def list_photos(request: Request, camera_id: Annotated[str | None, Query(min_length=1)] = None,
                scenario_id: Annotated[str | None, Query(min_length=1, max_length=255)] = None,
                limit: Annotated[int, Query(ge=1, le=LIMIT_MAX)] = LIMIT_DEFAULT,
                cursor: Annotated[str | None, Query(min_length=1)] = None):
    _validate_camera(request, camera_id)
    if scenario_id is not None and resolve_context(request).schema_name != "simulation":
        raise ApiError("invalid_input", "시나리오별 사진 조회는 simulation 데이터셋에서만 할 수 있습니다.",
                       fields={"query.scenario_id": "real 데이터셋에는 시나리오가 없습니다."})
    after = _decode_cursor(cursor) if cursor is not None else ""

    def query(tx: ScopedTransaction):
        names = ("id", *PHOTO_COLUMNS)
        clauses = [sql.SQL("id > %s")]
        params: list[Any] = [after]
        if camera_id is not None:
            clauses.append(sql.SQL("camera_id = %s"))
            params.append(camera_id)
        if scenario_id is not None:
            # 다른 시나리오나 real 결과를 섞지 않는다(09 §2.1 시나리오별 조회).
            clauses.append(sql.SQL("scenario_id = %s"))
            params.append(scenario_id)
        rows = tx.execute(sql.SQL("SELECT {} FROM {} WHERE {} ORDER BY id LIMIT %s").format(
            sql.SQL(", ").join(map(sql.Identifier, names)), tx.table("photo"),
            sql.SQL(" AND ").join(clauses),
        ), (*params, limit + 1)).fetchall()
        items = [public_photo(dict(zip(names, row, strict=True))) for row in rows[:limit]]
        return {"items": items, "next_cursor": _encode_cursor(items[-1]["photo_id"])
                if len(rows) > limit else None}

    return read_scoped(request, query)


@router.get("/photos/{photo_id}")
def photo_metadata(request: Request, photo_id: str,
                   vehicle_profile_id: Annotated[str | None, Query(min_length=1, max_length=255)] = None):
    def query(tx: ScopedTransaction):
        photo = get_photo(tx, photo_id)
        result = public_photo(photo)
        if vehicle_profile_id is not None:
            result["published_analysis"] = published_photo_analysis(tx, photo, vehicle_profile_id)
        return result

    return read_scoped(request, query)


@router.get("/photos/{photo_id}/content")
def photo_content(request: Request, photo_id: str,
                  version: Annotated[int | None, Query(ge=1)] = None):
    def query(tx: ScopedTransaction):
        row = get_photo(tx, photo_id)
        if version is not None and row["version"] != version:
            raise ApiError("version_conflict", "사진이 변경되었습니다. 최신 사진 정보를 불러와 주세요.",
                           fields={"current_version": row["version"]})
        return photo_ref(row)

    ref = read_scoped(request, query)
    return object_content_response(request, ref)


@router.get("/photos/{photo_id}/frame-comparison")
def photo_frame_comparison(request: Request, photo_id: str,
                          reference_photo_id: Annotated[str, Query(min_length=1, max_length=200)],
                          reference_version: Annotated[int, Query(ge=1)],
                          current_version: Annotated[int, Query(ge=1)]) -> dict:
    """같은 데이터셋·도로·CCTV·시나리오의 지정 사진 두 장을 읽어 비교한다."""
    def pair(tx: ScopedTransaction):
        reference = get_photo(tx, reference_photo_id)
        current = get_photo(tx, photo_id)
        if reference["version"] != reference_version or current["version"] != current_version:
            raise ApiError("version_conflict", "사진 버전이 바뀌었습니다. 최신 근거를 확인하세요.")
        return reference, current

    reference, current = read_scoped(request, pair)
    result = {"reference_photo_id": reference_photo_id, "reference_version": reference_version,
              "photo_id": photo_id, "version": current_version, "comparison": "unavailable"}
    result["comparison"] = compare_photo_rows(request, reference, current)
    return result
