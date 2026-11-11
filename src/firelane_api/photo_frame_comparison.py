"""등록된 사진의 픽셀·저장 근거를 대조한다. 프레임 조회와 신고 재검토가 같은 비교기를 사용한다."""
from __future__ import annotations

import io

from PIL import Image
from starlette.requests import Request

from contracts.api_v1 import MASKING_STATUSES
from firelane_api.analysis_runtime import compare_bottleneck_frames, compare_frames
from firelane_api.auth import resolve_context
from firelane_api.errors import ApiError
from firelane_api.storage import (
    PreparedObject,
    StorageUnavailable,
    get_object_storage,
    inspect_upload,
)


def photo_dimensions(request: Request, prepared: PreparedObject) -> dict[str, int]:
    limit = getattr(request.app.state, "photo_max_pixels", None)
    if type(limit) is not int or limit <= 0:
        raise ApiError("dependency_unavailable", "사진 해상도 제한이 설정되지 않았습니다.")
    try:
        with Image.open(io.BytesIO(prepared.content)) as image:
            width, height = image.size
            if width * height > limit:
                raise ApiError("payload_too_large", "사진의 해상도가 설정된 한도를 넘었습니다.",
                               fields={"file": "가로 × 세로 픽셀 수를 줄여 주세요."})
            orientation = image.getexif().get(274, 1)
            if type(orientation) is not int or orientation not in range(1, 9):
                raise ApiError("invalid_input", "사진 회전 정보가 올바르지 않습니다.",
                               fields={"file": "EXIF 방향 값이 1~8이어야 합니다."})
            if getattr(image, "n_frames", 1) != 1:
                raise ApiError("invalid_input", "정지 사진 한 장을 올려 주세요.")
            image.load()
    except (OSError, ValueError, SyntaxError):
        raise ApiError("unsupported_media_type", "사진의 픽셀 내용을 읽을 수 없습니다.") from None
    return {"image_width": width, "image_height": height, "image_orientation": orientation}


def compare_photo_rows(request: Request, reference: dict, current: dict, *, bottleneck=None) -> str:
    if (not current["camera_id"] or not current["road_segment_id"]
            or any(reference[field] != current[field] for field in (
                "camera_id", "road_segment_id", "source_kind", "scenario_id",
                "image_width", "image_height", "image_orientation"))):
        return "unavailable"
    dataset = resolve_context(request).dataset_id
    if dataset == "simulation" and (current["source_kind"] != "simulation" or not current["scenario_id"]):
        return "unavailable"
    if dataset == "real" and (current["source_kind"] not in {"field_photo", "saved_video_frame"} or current["scenario_id"]):
        return "unavailable"
    storage = get_object_storage(request)
    images = []
    for row in (reference, current):
        if (row["storage_status"] != "available" or row["masking_status"] not in MASKING_STATUSES
                or not isinstance(row["privacy_review_ref"], str) or not row["privacy_review_ref"].strip()):
            return "unavailable"
        try:
            content = storage.read_linked(dataset, row["object_key"], expected_kind="photo", expected_photo_size=row["size_bytes"])
            prepared = inspect_upload("photo", content, max_bytes=row["size_bytes"])
            dimensions = photo_dimensions(request, prepared)
        except (StorageUnavailable, ValueError, ApiError, Image.DecompressionBombError):
            return "unavailable"
        if (prepared.sha256 != row["sha256"] or prepared.media_type != row["media_type"]
                or any(row[field] != value for field, value in dimensions.items())):
            return "unavailable"
        images.append(content)
    if bottleneck is None:
        outcome = compare_frames(*images, max_work_pixels=request.app.state.photo_max_pixels)
    else:
        outcome = compare_bottleneck_frames(*images, *bottleneck, max_work_pixels=request.app.state.photo_max_pixels)
    return observation_change(outcome)


def observation_change(outcome: dict[str, str]) -> str:
    if outcome.get("action") == "reuse" and outcome.get("code") in {"identical", "unchanged"}:
        return "unchanged"
    if outcome == {"action": "measure", "code": "changed"}:
        return "changed"
    return "unavailable"
