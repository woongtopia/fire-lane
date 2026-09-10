from __future__ import annotations

import math
from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta
from enum import StrEnum
from typing import Any

from cv.timing import TimingReport


class GateAction(StrEnum):
    """후속 파이프라인에 전달하는 실행 결정."""

    RUN_CV = "run_cv"
    SKIP_CV = "skip_cv"


class PoseStatus(StrEnum):
    """카메라 자세에 관한 변화 게이트의 관측 신호."""

    STABLE = "stable"
    SUSPECTED = "suspected"
    UNKNOWN = "unknown"


class ReasonCode(StrEnum):
    """판정 원인을 기계가 읽을 수 있게 고정한 코드."""

    NO_REFERENCE = "no_reference"
    UNMASKED_INPUT = "unmasked_input"
    INPUT_QUALITY_LOW = "input_quality_low"
    INPUT_INCOMPATIBLE = "input_incompatible"
    OUT_OF_ORDER = "out_of_order"
    CLOCK_SKEW = "clock_skew"
    PERIODIC_FULL_CV = "periodic_full_cv"
    PARAMS_VERSION_CHANGED = "params_version_changed"
    CAPTURE_SESSION_CHANGED = "capture_session_changed"
    IMAGE_DECODE_FAILED = "image_decode_failed"
    REFERENCE_LOAD_FAILED = "reference_load_failed"
    REGISTRATION_FAILED = "registration_failed"
    POSE_SUSPECTED = "pose_suspected"
    SCENE_CHANGED = "scene_changed"
    SCENE_UNCERTAIN = "scene_uncertain"
    EXACT_MATCH = "exact_match"
    UNCHANGED_CONFIRMED = "unchanged_confirmed"
    OBSERVE_ONLY = "observe_only"


def _require_text(value: str, field_name: str) -> None:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{field_name}은 비어 있지 않은 문자열이어야 합니다.")


def _require_aware(value: datetime, field_name: str) -> None:
    if value.tzinfo is None or value.utcoffset() is None:
        raise ValueError(f"{field_name}에는 시간대 오프셋이 필요합니다.")


@dataclass(frozen=True)
class FrameMetadata:
    """채팅4가 전달하는 마스킹 프레임의 비교 필수 메타데이터."""

    frame_id: str
    observation_id: str
    camera_id: str
    lens_id: str
    capture_mode: str
    capture_session_id: str
    captured_at: datetime
    image_size: tuple[int, int]
    masked: bool
    quality_passed: bool = True

    def __post_init__(self) -> None:
        for value, name in (
            (self.frame_id, "frame_id"),
            (self.observation_id, "observation_id"),
            (self.camera_id, "camera_id"),
            (self.lens_id, "lens_id"),
            (self.capture_mode, "capture_mode"),
            (self.capture_session_id, "capture_session_id"),
        ):
            _require_text(value, name)
        _require_aware(self.captured_at, "captured_at")
        if (
            len(self.image_size) != 2
            or not all(type(value) is int for value in self.image_size)
            or self.image_size[0] <= 0
            or self.image_size[1] <= 0
        ):
            raise ValueError("image_size는 양의 정수 (width_px, height_px)여야 합니다.")
        if type(self.masked) is not bool or type(self.quality_passed) is not bool:
            raise ValueError("masked와 quality_passed는 bool이어야 합니다.")

    def compatibility_key(self) -> tuple[str, str, str, str, tuple[int, int]]:
        """같은 비교 조건인지 확인하는 키. 촬영 세션은 자세 신호로 따로 본다."""

        return (
            self.observation_id,
            self.camera_id,
            self.lens_id,
            self.capture_mode,
            self.image_size,
        )


@dataclass(frozen=True)
class FrameInput:
    """디스크 경로를 노출하지 않는 인메모리 영상 입력."""

    metadata: FrameMetadata
    image_bytes: bytes

    def __post_init__(self) -> None:
        if not isinstance(self.image_bytes, bytes):
            raise TypeError("image_bytes는 bytes여야 합니다.")


@dataclass(frozen=True)
class ReferenceSnapshot:
    """마지막 성공 전체 CV에서 승격된 기준 프레임."""

    reference_id: str
    frame: FrameInput
    last_full_cv_at: datetime
    params_version: str

    def __post_init__(self) -> None:
        _require_text(self.reference_id, "reference_id")
        _require_text(self.params_version, "params_version")
        _require_aware(self.last_full_cv_at, "last_full_cv_at")


@dataclass(frozen=True)
class GateConfig:
    """운영 데이터로 조정해야 하는 변화 게이트 설정."""

    force_full_cv_after: timedelta
    params_version: str = "change-gate-v1"
    observe_only: bool = True
    max_analysis_side: int = 1280
    orb_features: int = 1800
    ratio_test: float = 0.75
    min_good_matches: int = 16
    min_inlier_ratio: float = 0.55
    max_registration_error_px: float = 3.0
    max_translation_ratio: float = 0.01
    max_rotation_deg: float = 0.75
    max_scale_delta: float = 0.01
    min_overlap_ratio: float = 0.95
    pixel_difference_threshold: int = 20
    max_unchanged_pixel_ratio: float = 0.012
    min_changed_pixel_ratio: float = 0.04
    max_unchanged_edge_ratio: float = 0.012
    min_changed_edge_ratio: float = 0.04
    min_unchanged_correlation: float = 0.985
    max_changed_correlation: float = 0.95
    rng_seed: int = 20260907

    def __post_init__(self) -> None:
        if self.force_full_cv_after <= timedelta(0):
            raise ValueError("force_full_cv_after는 0보다 커야 합니다.")
        _require_text(self.params_version, "params_version")
        if type(self.observe_only) is not bool:
            raise ValueError("observe_only는 bool이어야 합니다.")
        if self.max_analysis_side < 128:
            raise ValueError("max_analysis_side는 128 이상이어야 합니다.")
        if self.orb_features < 100 or self.min_good_matches < 4:
            raise ValueError("특징점 설정이 너무 작습니다.")
        for value, name in (
            (self.ratio_test, "ratio_test"),
            (self.min_inlier_ratio, "min_inlier_ratio"),
            (self.max_translation_ratio, "max_translation_ratio"),
            (self.max_scale_delta, "max_scale_delta"),
            (self.min_overlap_ratio, "min_overlap_ratio"),
            (self.max_unchanged_pixel_ratio, "max_unchanged_pixel_ratio"),
            (self.min_changed_pixel_ratio, "min_changed_pixel_ratio"),
            (self.max_unchanged_edge_ratio, "max_unchanged_edge_ratio"),
            (self.min_changed_edge_ratio, "min_changed_edge_ratio"),
            (self.min_unchanged_correlation, "min_unchanged_correlation"),
            (self.max_changed_correlation, "max_changed_correlation"),
        ):
            if not math.isfinite(value) or not 0.0 <= value <= 1.0:
                raise ValueError(f"{name}은 0과 1 사이여야 합니다.")
        if self.max_unchanged_pixel_ratio >= self.min_changed_pixel_ratio:
            raise ValueError("픽셀 변화 임계값 사이에 불확실 구간이 필요합니다.")
        if self.max_unchanged_edge_ratio >= self.min_changed_edge_ratio:
            raise ValueError("경계 변화 임계값 사이에 불확실 구간이 필요합니다.")
        if self.max_changed_correlation >= self.min_unchanged_correlation:
            raise ValueError("상관계수 임계값 사이에 불확실 구간이 필요합니다.")
        if self.max_registration_error_px <= 0 or self.max_rotation_deg < 0:
            raise ValueError("정합 허용값은 음수일 수 없습니다.")
        if not 0 <= self.pixel_difference_threshold <= 255:
            raise ValueError("pixel_difference_threshold는 0~255여야 합니다.")


@dataclass(frozen=True)
class ComparisonMetrics:
    """임계값 조정과 실패 원인 확인에 사용하는 진단값."""

    good_matches: int | None = None
    inlier_ratio: float | None = None
    registration_error_px: float | None = None
    translation_ratio: float | None = None
    rotation_deg: float | None = None
    scale_delta: float | None = None
    overlap_ratio: float | None = None
    changed_pixel_ratio: float | None = None
    changed_edge_ratio: float | None = None
    correlation: float | None = None
    brightness_shift: float | None = None

    def to_dict(self) -> dict[str, int | float | None]:
        return asdict(self)


@dataclass(frozen=True)
class GateResult:
    """변화 게이트 판정. confidence는 확률이 아니라 보수적 진단 점수다."""

    action: GateAction
    candidate_action: GateAction
    reasons: tuple[ReasonCode, ...]
    unchanged_confidence: float
    pose_status: PoseStatus
    request_h_recheck: bool
    input_accepted: bool
    params_version: str
    reference_id: str | None = None
    metrics: ComparisonMetrics = field(default_factory=ComparisonMetrics)
    timing: TimingReport = field(default_factory=lambda: TimingReport(total_ms=0.0))

    @property
    def should_run_cv(self) -> bool:
        return self.action is GateAction.RUN_CV

    def to_dict(self) -> dict[str, Any]:
        return {
            "action": self.action.value,
            "candidate_action": self.candidate_action.value,
            "reason_codes": [reason.value for reason in self.reasons],
            "unchanged_confidence": self.unchanged_confidence,
            "pose_status": self.pose_status.value,
            "request_h_recheck": self.request_h_recheck,
            "input_accepted": self.input_accepted,
            "params_version": self.params_version,
            "reference_id": self.reference_id,
            "metrics": self.metrics.to_dict(),
            "timing": self.timing.to_dict(),
        }
