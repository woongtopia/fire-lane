"""개인정보 블러 처리의 내부 결과 계약."""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Literal

RegionKind = Literal["face", "license_plate"]
MaskingStatus = Literal["success", "failed"]
ReviewStatus = Literal["completed", "not_completed"]
ReviewMethod = Literal["automatic_detector", "human_review", "provided_regions"]
UploadStatus = Literal["disabled", "uploaded", "failed"]


@dataclass(frozen=True)
class PrivacyRegion:
    """외부 검출기가 제공한 원본 이미지 좌표계의 개인정보 영역."""

    kind: RegionKind
    bbox_px: tuple[float, float, float, float]
    confidence: float | None = None

    def is_valid(self) -> bool:
        x1, y1, x2, y2 = self.bbox_px
        return (
            self.kind in {"face", "license_plate"}
            and all(math.isfinite(value) for value in self.bbox_px)
            and x2 > x1
            and y2 > y1
            and (
                self.confidence is None
                or (math.isfinite(self.confidence) and 0.0 <= self.confidence <= 1.0)
            )
        )


@dataclass(frozen=True)
class MaskedArtifact:
    """마스킹 성공물 또는 민감 데이터를 포함하지 않는 실패 상태."""

    masking_status: MaskingStatus
    masked: bool
    image_bytes: bytes | None = field(repr=False)
    media_type: str | None
    width_px: int | None
    height_px: int | None
    face_count: int
    plate_count: int
    mask_method: Literal["strong_blur"]
    policy_version: str
    masked_sha256: str | None
    failure_code: str | None
    timing: dict | None = None
    review_status: ReviewStatus = "not_completed"
    review_method: ReviewMethod | None = None

    @property
    def can_persist(self) -> bool:
        return (
            self.masking_status == "success"
            and self.masked is True
            and self.image_bytes is not None
            and self.review_status == "completed"
        )


@dataclass(frozen=True)
class S3UploadResult:
    upload_status: UploadStatus
    object_key: str | None = None
    uri: str | None = None
    failure_code: str | None = None
    timing: dict | None = None
