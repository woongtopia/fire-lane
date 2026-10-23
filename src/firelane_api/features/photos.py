"""Register a saved 3D PNG and its separate experiment manifest."""
from __future__ import annotations

import json
import uuid
from typing import Annotated, Literal

from fastapi import File, Form, UploadFile
from psycopg import sql
from pydantic import Field, StrictStr, ValidationError
from starlette.requests import Request
from starlette.responses import JSONResponse

from contracts.api_v1 import OPERATE
from firelane_api.auth import resolve_context
from firelane_api.errors import ApiError
from firelane_api.idempotency import ScopedTransaction, StoredResponse
from firelane_api.routing import api_router
from firelane_api.storage import execute_idempotent_with_objects, get_object_storage
from firelane_api.validation import NonFiniteJsonNumber, RequestModel, UtcDateTime, parse_json_body

Identifier = Annotated[StrictStr, Field(min_length=1)]


class PhotoMetadata(RequestModel):
    road_segment_id: Identifier
    camera_id: None
    source_kind: Literal["simulation"]
    captured_at: UtcDateTime | None
    masking_status: Literal["not_required"]
    privacy_review_ref: Identifier
    scenario_id: Identifier
    scene_version: Identifier


router = api_router(permission=OPERATE, tags=["photos"])


def _metadata(raw: str) -> PhotoMetadata:
    try:
        value = parse_json_body(raw.encode("utf-8"))
        if not isinstance(value, dict):
            raise ValueError("metadata must be an object")
        return PhotoMetadata.model_validate(value)
    except (UnicodeError, json.JSONDecodeError, NonFiniteJsonNumber, ValidationError,
            ValueError, RecursionError):
        raise ApiError("invalid_input", "사진 metadata의 필드와 값을 확인해 주세요.",
                       fields={"body.metadata": "8개 필드의 JSON 객체가 필요합니다."}) from None


@router.post("/photos", status_code=201)
def create_photo(
    request: Request,
    metadata: Annotated[str, Form()],
    file: Annotated[UploadFile, File()],
    experiment_manifest: Annotated[UploadFile, File()],
) -> JSONResponse:
    context = resolve_context(request)
    if context.dataset_id != "simulation":
        raise ApiError("invalid_input", "가상 장면 사진은 simulation 데이터셋에 등록해 주세요.")
    meta = _metadata(metadata)
    storage = get_object_storage(request)
    photo = storage.prepare_photo(
        context, file.file, masking_status=meta.masking_status,
        privacy_review_ref=meta.privacy_review_ref,
    )
    if photo.media_type != "image/png":
        raise ApiError("unsupported_media_type", "3D 저장 사진은 PNG여야 합니다.")
    manifest = storage.prepare_manifest(context, experiment_manifest.file)

    def save(tx: ScopedTransaction, writer) -> StoredResponse:
        road = tx.execute(sql.SQL("SELECT 1 FROM {} WHERE id=%s").format(
            tx.table("road_segment")), (meta.road_segment_id,)).fetchone()
        if road is None:
            raise ApiError("invalid_input", "등록된 도로 구간을 선택해 주세요.",
                           fields={"body.metadata.road_segment_id": "등록되지 않은 도로입니다."})
        photo_object = writer.put("file")
        manifest_object = writer.put("experiment_manifest")
        photo_id = f"photo-{uuid.uuid4().hex}"
        received_at = tx.execute(sql.SQL("""INSERT INTO {} (id, road_segment_id,
            camera_id, source_kind, object_key, object_version_id, media_type,
            size_bytes, sha256, masking_status, privacy_review_ref, scenario_id,
            scene_version, experiment_manifest_key, storage_status, captured_at)
            VALUES (%s,%s,NULL,'simulation',%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,
                'available',%s) RETURNING received_at""").format(tx.table("photo")),
            (photo_id, meta.road_segment_id, photo_object.object_key,
             photo_object.object_version_id, photo_object.media_type,
             photo_object.size_bytes, photo_object.sha256, meta.masking_status,
             meta.privacy_review_ref, meta.scenario_id, meta.scene_version,
             manifest_object.object_key, meta.captured_at)).fetchone()[0]
        body = {
            "photo_id": photo_id, "road_segment_id": meta.road_segment_id,
            "camera_id": None, "source_kind": "simulation",
            "captured_at": meta.captured_at.isoformat().replace("+00:00", "Z")
            if meta.captured_at is not None else None,
            "received_at": received_at.isoformat().replace("+00:00", "Z"),
            "masking_status": meta.masking_status, "storage_status": "available",
            "content_path": f"/api/v1/photos/{photo_id}/content",
        }
        return StoredResponse(201, body, resource_id=photo_id)

    result = execute_idempotent_with_objects(
        request, payload=meta.model_dump(mode="json"),
        objects={"file": photo, "experiment_manifest": manifest}, action=save,
    )
    return JSONResponse(result.body, status_code=result.status_code)
