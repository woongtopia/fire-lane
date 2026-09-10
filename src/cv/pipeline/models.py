"""통합 CV 실행의 내부 입출력과 단계 기록."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Literal

import numpy as np

from contracts.vision import ObsSpec, VisionResult
from cv.homography import CalibrationData, CaptureMetadata, MarkerLayout
from cv.privacy import PrivacyRegion
from cv.timing import TimingCategory, TimingReport

PipelineStatus = Literal["success", "review", "skipped", "failed"]
StageStatus = Literal["success", "skipped", "failed"]
PrivacyReviewStatus = Literal["automatic_complete", "manual_complete", "unreviewed"]


@dataclass(frozen=True)
class PipelineInput:
    """한 장의 사진을 처리하는 데 필요한 값.

    원본 바이트는 메모리에서만 사용하며 결과 객체에는 복사하지 않는다.
    """

    image_bytes: bytes = field(repr=False)
    obs_spec: ObsSpec
    frame_id: str
    camera_id: str
    lens_id: str
    capture_mode: str
    captured_at: datetime
    capture: CaptureMetadata
    calibration: CalibrationData
    road_predictor: Any = field(repr=False)
    obstacle_predictor: Any = field(repr=False)
    privacy_regions: tuple[PrivacyRegion, ...] = ()
    privacy_review_status: PrivacyReviewStatus = "unreviewed"
    homography_payload: bytes | dict[str, Any] | None = field(default=None, repr=False)
    marker_layout: MarkerLayout | None = None


@dataclass(frozen=True)
class PipelineOptions:
    params_version: str = "cv-pipeline-v1"
    section_interval_m: float = 0.5
    min_detection_confidence: float = 0.35
    station_merge_tolerance_m: float = 0.05
    allow_test_h: bool = False


@dataclass(frozen=True)
class StageRecord:
    name: str
    status: StageStatus
    duration_ms: float
    reason_code: str
    details: dict[str, Any] = field(default_factory=dict)
    category: TimingCategory = "processing"

    @property
    def duration_s(self) -> float:
        return round(self.duration_ms / 1000.0, 3)

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "status": self.status,
            "category": self.category,
            "duration_s": self.duration_s,
            "reason_code": self.reason_code,
            "details": dict(self.details),
        }


@dataclass
class PipelineArtifacts:
    """프론트엔드 표시용 결과. 비마스킹 원본은 포함하지 않는다."""

    masked_image_bytes: bytes | None = field(default=None, repr=False)
    masked_media_type: str | None = None
    gate_result: dict[str, Any] | None = None
    homography_payload: dict[str, Any] | None = None
    homography_preview_jpeg: bytes | None = field(default=None, repr=False)
    bev_jpeg: bytes | None = field(default=None, repr=False)
    road_mask: np.ndarray | None = field(default=None, repr=False)
    left_boundary_px: tuple[tuple[float, float], ...] = ()
    right_boundary_px: tuple[tuple[float, float], ...] = ()
    objects: tuple[dict[str, Any], ...] = ()
    measurement: dict[str, Any] | None = None


@dataclass
class PipelineResult:
    status: PipelineStatus
    stages: tuple[StageRecord, ...]
    artifacts: PipelineArtifacts
    timing: TimingReport | None = None
    vision_result: VisionResult | None = None
    failure_stage: str | None = None
    failure_code: str | None = None

    def stage_rows(self) -> list[dict[str, Any]]:
        return [stage.to_dict() for stage in self.stages]
