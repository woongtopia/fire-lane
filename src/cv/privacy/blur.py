"""비마스킹 원본을 저장하지 않는 얼굴·번호판 강한 블러 처리."""

from __future__ import annotations

import math
import warnings
from collections.abc import Sequence
from dataclasses import dataclass
from hashlib import sha256
from io import BytesIO
from typing import Literal, Protocol

from PIL import Image, ImageFilter, ImageOps, UnidentifiedImageError

from .models import MaskedArtifact, PrivacyRegion
from .timing import measured_call, timed_result, timed_stage

ReviewEvidence = Literal["automatic_detector", "human_review"]


@dataclass(frozen=True)
class BlurMaskConfig:
    policy_version: str = "privacy-blur-v1"
    blur_radius_ratio: float = 0.18
    minimum_blur_radius_px: float = 12.0
    padding_ratio: float = 0.08
    jpeg_quality: int = 90
    max_input_bytes: int = 25 * 1024 * 1024
    max_pixels: int = 25_000_000


class PrivacyDetector(Protocol):
    """모델 구현과 마스킹 코어를 분리하는 최소 검출기 계약."""

    def detect(self, image: Image.Image) -> Sequence[PrivacyRegion]: ...


def _valid_config(config: BlurMaskConfig) -> bool:
    return (
        isinstance(config.policy_version, str)
        and bool(config.policy_version.strip())
        and math.isfinite(config.blur_radius_ratio)
        and config.blur_radius_ratio > 0
        and math.isfinite(config.minimum_blur_radius_px)
        and config.minimum_blur_radius_px > 0
        and math.isfinite(config.padding_ratio)
        and config.padding_ratio >= 0
        and 1 <= config.jpeg_quality <= 95
        and config.max_input_bytes > 0
        and config.max_pixels > 0
    )


def _failed(code: str, config: BlurMaskConfig) -> MaskedArtifact:
    return MaskedArtifact(
        masking_status="failed",
        masked=False,
        image_bytes=None,
        media_type=None,
        width_px=None,
        height_px=None,
        face_count=0,
        plate_count=0,
        mask_method="strong_blur",
        policy_version=config.policy_version,
        masked_sha256=None,
        failure_code=code,
    )


@timed_stage("image_decode", "file_io")
def _open_image(image_bytes: bytes, config: BlurMaskConfig) -> tuple[Image.Image, str]:
    if not isinstance(image_bytes, bytes) or not image_bytes:
        raise ValueError("invalid_image")
    if len(image_bytes) > config.max_input_bytes:
        raise ValueError("input_too_large")
    with warnings.catch_warnings():
        warnings.simplefilter("error", Image.DecompressionBombWarning)
        with Image.open(BytesIO(image_bytes)) as opened:
            image_format = (opened.format or "").upper()
            if getattr(opened, "n_frames", 1) != 1 and image_format != "MPO":
                raise ValueError("animated_image_not_supported")
            if image_format not in {"JPEG", "MPO", "PNG"}:
                raise ValueError("unsupported_media_type")
            opened.seek(0)
            opened = ImageOps.exif_transpose(opened)
            width, height = opened.size
            if width <= 0 or height <= 0 or width * height > config.max_pixels:
                raise ValueError("invalid_image_dimensions")
            opened.load()
            mode = "RGBA" if image_format == "PNG" and "A" in opened.getbands() else "RGB"
            converted = opened.convert(mode)
            # 새 이미지로 픽셀만 복사하여 EXIF·위치·원본 파일명 등 메타데이터를 버린다.
            clean = Image.frombytes(converted.mode, converted.size, converted.tobytes())
            return clean, "JPEG" if image_format == "MPO" else image_format


def _expanded_box(
    region: PrivacyRegion, image_size: tuple[int, int], padding_ratio: float
) -> tuple[int, int, int, int]:
    x1, y1, x2, y2 = region.bbox_px
    width = x2 - x1
    height = y2 - y1
    pad_x = width * padding_ratio
    pad_y = height * padding_ratio
    image_width, image_height = image_size
    box = (
        max(0, math.floor(x1 - pad_x)),
        max(0, math.floor(y1 - pad_y)),
        min(image_width, math.ceil(x2 + pad_x)),
        min(image_height, math.ceil(y2 + pad_y)),
    )
    if box[2] <= box[0] or box[3] <= box[1]:
        raise ValueError("region_outside_image")
    return box


@timed_stage("image_encode", "file_io")
def _encode(image: Image.Image, image_format: str, config: BlurMaskConfig) -> tuple[bytes, str]:
    output = BytesIO()
    if image_format == "JPEG":
        image.convert("RGB").save(
            output, format="JPEG", quality=config.jpeg_quality, optimize=True, exif=b""
        )
        media_type = "image/jpeg"
    else:
        image.save(output, format="PNG", optimize=True)
        media_type = "image/png"
    return output.getvalue(), media_type


@timed_result("privacy_mask", [("image_decode", "file_io"), ("image_blur", "processing"),
                              ("image_encode", "file_io")])
def mask_image_bytes(
    image_bytes: bytes,
    regions: Sequence[PrivacyRegion],
    config: BlurMaskConfig | None = None,
    *,
    review_evidence: ReviewEvidence | None = None,
) -> MaskedArtifact:
    """검수 완료 증거가 있는 영역을 블러 처리한다. 실패 시 이미지 bytes를 반환하지 않는다."""

    config = config or BlurMaskConfig()
    try:
        if not _valid_config(config):
            return _failed("invalid_config", config)
        image, image_format = _open_image(image_bytes, config)
        normalized_regions = tuple(regions)
        if any(not isinstance(region, PrivacyRegion) or not region.is_valid() for region in normalized_regions):
            return _failed("invalid_region", config)
        if review_evidence not in {None, "automatic_detector", "human_review"}:
            return _failed("invalid_review_evidence", config)
        if not normalized_regions and review_evidence is None:
            return _failed("privacy_review_required", config)

        review_method = review_evidence or "provided_regions"

        for region in normalized_regions:
            box = _expanded_box(region, image.size, config.padding_ratio)
            crop = image.crop(box)
            radius = max(
                config.minimum_blur_radius_px,
                min(crop.size) * config.blur_radius_ratio,
            )
            # 한 번의 약한 블러가 아니라 큰 반경 블러를 두 번 적용한다.
            blurred = measured_call("image_blur", "processing", crop.filter,
                                    ImageFilter.GaussianBlur(radius=radius))
            blurred = measured_call("image_blur", "processing", blurred.filter,
                                    ImageFilter.GaussianBlur(radius=radius))
            image.paste(blurred, box)

        masked_bytes, media_type = _encode(image, image_format, config)
        return MaskedArtifact(
            masking_status="success",
            masked=True,
            image_bytes=masked_bytes,
            media_type=media_type,
            width_px=image.width,
            height_px=image.height,
            face_count=sum(region.kind == "face" for region in normalized_regions),
            plate_count=sum(region.kind == "license_plate" for region in normalized_regions),
            mask_method="strong_blur",
            policy_version=config.policy_version,
            masked_sha256=sha256(masked_bytes).hexdigest(),
            failure_code=None,
            review_status="completed",
            review_method=review_method,
        )
    except (OSError, UnidentifiedImageError, ValueError, TypeError):
        return _failed("masking_failed", config)


@timed_result("privacy_auto", [("image_decode", "file_io"), ("privacy_detection", "inference"),
                              ("image_blur", "processing"), ("image_encode", "file_io")])
def detect_and_mask_image_bytes(
    image_bytes: bytes,
    detector: PrivacyDetector,
    config: BlurMaskConfig | None = None,
) -> MaskedArtifact:
    """외부 검출기 성공 결과만 블러 코어에 전달하며 실패는 닫힌 상태로 끝낸다."""

    config = config or BlurMaskConfig()
    try:
        image, _ = _open_image(image_bytes, config)
    except (OSError, UnidentifiedImageError, ValueError, TypeError):
        return _failed("masking_failed", config)
    try:
        regions = measured_call("privacy_detection", "inference", detector.detect, image.copy())
    except Exception:  # 검출기 예외 세부 내용에는 경로·모델 정보가 포함될 수 있어 폐기한다.
        return _failed("detector_failed", config)
    return mask_image_bytes(
        image_bytes,
        regions,
        config,
        review_evidence="automatic_detector",
    )
