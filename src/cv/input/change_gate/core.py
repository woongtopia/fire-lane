from __future__ import annotations

import hashlib
import logging
import math
from dataclasses import dataclass
from dataclasses import replace as dataclass_replace
from datetime import datetime

import cv2
import numpy as np

from cv.timing import (
    StageTiming,
    TimingCategory,
    TimingReport,
    TimingStatus,
    elapsed_ms,
    monotonic_ns,
)

from .models import (
    ComparisonMetrics,
    FrameInput,
    GateAction,
    GateConfig,
    GateResult,
    PoseStatus,
    ReasonCode,
    ReferenceSnapshot,
)
from .state import ReferenceStore, ReferenceStoreError

LOGGER = logging.getLogger(__name__)

_TIMED_STAGES: tuple[tuple[str, TimingCategory], ...] = (
    ("input_validation", "processing"),
    ("reference_validation", "processing"),
    ("compatibility_check", "processing"),
    ("periodic_check", "processing"),
    ("image_decode", "processing"),
    ("exact_hash_check", "processing"),
    ("image_registration", "processing"),
    ("scene_comparison", "processing"),
    ("decision", "other"),
)


def _log_result(result: GateResult, *, source: str) -> None:
    LOGGER.info(
        "change_gate action=%s reasons=%s source=%s total_s=%.3f",
        result.action.value,
        ",".join(reason.value for reason in result.reasons),
        source,
        result.timing.total_s,
    )


class _TimingTrace:
    """단조 시계로 측정하고 공통 timing 계약으로 마감한다."""

    def __init__(self) -> None:
        self.total_started_ns = monotonic_ns()
        self._records: dict[str, StageTiming] = {}

    @staticmethod
    def start() -> int:
        return monotonic_ns()

    def record(
        self,
        name: str,
        category: TimingCategory,
        status: TimingStatus,
        started_ns: int,
    ) -> None:
        self._records[name] = StageTiming(
            name=name,
            category=category,
            status=status,
            duration_ms=elapsed_ms(started_ns),
        )

    def finish(self, result: GateResult) -> GateResult:
        stages: list[StageTiming] = []
        for name, category in _TIMED_STAGES:
            stages.append(
                self._records.get(name)
                or StageTiming(
                    name=name,
                    category=category,
                    status="skipped",
                    duration_ms=0.0,
                )
            )
        finalized = dataclass_replace(
            result,
            timing=TimingReport(
                total_ms=elapsed_ms(self.total_started_ns),
                stages=tuple(stages),
            ),
        )
        _log_result(finalized, source="direct")
        return finalized


@dataclass(frozen=True)
class _Registration:
    aligned_current: np.ndarray
    valid_mask: np.ndarray
    metrics: ComparisonMetrics
    pose_suspected: bool


class ChangeGate:
    """확실한 무변화만 생략하고 나머지는 전체 CV로 보내는 보수적 게이트."""

    def __init__(self, config: GateConfig):
        self.config = config

    def evaluate_from_store(
        self,
        current: FrameInput,
        store: ReferenceStore,
        *,
        evaluated_at: datetime | None = None,
    ) -> GateResult:
        """저장된 기준을 읽어 판정하며, 읽기 실패는 전체 CV로 전환한다."""

        if not current.metadata.masked:
            return self.evaluate(current, None, evaluated_at=evaluated_at)
        if not current.metadata.quality_passed:
            return self.evaluate(current, None, evaluated_at=evaluated_at)
        total_started_ns = monotonic_ns()
        load_started_ns = monotonic_ns()
        try:
            reference = store.load(current.metadata.observation_id)
        except ReferenceStoreError:
            load_duration_ms = elapsed_ms(load_started_ns)
            result = self._run(
                ReasonCode.REFERENCE_LOAD_FAILED,
                input_accepted=current.metadata.masked,
            )
            finalized = dataclass_replace(
                result,
                timing=TimingReport(
                    total_ms=elapsed_ms(total_started_ns),
                    stages=(
                        StageTiming(
                            name="reference_load",
                            category="file_io",
                            status="failed",
                            duration_ms=load_duration_ms,
                        ),
                    ),
                ),
            )
            _log_result(finalized, source="store")
            return finalized
        load_record = StageTiming(
            name="reference_load",
            category="file_io",
            status="success",
            duration_ms=elapsed_ms(load_started_ns),
        )
        result = self.evaluate(current, reference, evaluated_at=evaluated_at)
        finalized = dataclass_replace(
            result,
            timing=TimingReport(
                total_ms=elapsed_ms(total_started_ns),
                stages=(load_record, *result.timing.stages),
            ),
        )
        _log_result(finalized, source="store")
        return finalized

    def evaluate(
        self,
        current: FrameInput,
        reference: ReferenceSnapshot | None,
        *,
        evaluated_at: datetime | None = None,
    ) -> GateResult:
        """현재 프레임과 마지막 성공 전체-CV 기준을 비교한다."""

        trace = _TimingTrace()
        started_ns = trace.start()
        if not current.metadata.masked:
            # 개인정보 정책상 바이트를 디코딩하지도 않는다.
            trace.record("input_validation", "processing", "failed", started_ns)
            return self._complete(
                trace,
                self._run(ReasonCode.UNMASKED_INPUT, input_accepted=False),
            )
        if not current.metadata.quality_passed:
            trace.record("input_validation", "processing", "failed", started_ns)
            return self._complete(
                trace,
                self._run(ReasonCode.INPUT_QUALITY_LOW, input_accepted=False),
            )
        trace.record("input_validation", "processing", "success", started_ns)

        started_ns = trace.start()
        if reference is None:
            trace.record("reference_validation", "processing", "failed", started_ns)
            return self._complete(trace, self._run(ReasonCode.NO_REFERENCE))
        if not reference.frame.metadata.masked or not reference.frame.metadata.quality_passed:
            trace.record("reference_validation", "processing", "failed", started_ns)
            return self._complete(trace, self._run(ReasonCode.REFERENCE_LOAD_FAILED))
        trace.record("reference_validation", "processing", "success", started_ns)

        started_ns = trace.start()
        if current.metadata.compatibility_key() != reference.frame.metadata.compatibility_key():
            trace.record("compatibility_check", "processing", "failed", started_ns)
            return self._complete(
                trace,
                self._run(
                    ReasonCode.INPUT_INCOMPATIBLE,
                    pose_status=PoseStatus.UNKNOWN,
                    request_h_recheck=True,
                    reference_id=reference.reference_id,
                ),
            )
        if current.metadata.capture_session_id != reference.frame.metadata.capture_session_id:
            trace.record("compatibility_check", "processing", "failed", started_ns)
            return self._complete(
                trace,
                self._run(
                    ReasonCode.POSE_SUSPECTED,
                    ReasonCode.CAPTURE_SESSION_CHANGED,
                    pose_status=PoseStatus.SUSPECTED,
                    request_h_recheck=True,
                    reference_id=reference.reference_id,
                ),
            )
        if reference.params_version != self.config.params_version:
            trace.record("compatibility_check", "processing", "failed", started_ns)
            return self._complete(
                trace,
                self._run(
                    ReasonCode.PARAMS_VERSION_CHANGED,
                    reference_id=reference.reference_id,
                ),
            )
        if current.metadata.captured_at <= reference.frame.metadata.captured_at:
            trace.record("compatibility_check", "processing", "failed", started_ns)
            return self._complete(
                trace,
                self._run(ReasonCode.OUT_OF_ORDER, reference_id=reference.reference_id),
            )
        trace.record("compatibility_check", "processing", "success", started_ns)

        started_ns = trace.start()
        now = evaluated_at or datetime.now().astimezone()
        if now.tzinfo is None or now.utcoffset() is None:
            trace.record("periodic_check", "processing", "failed", started_ns)
            return self._complete(
                trace,
                self._run(
                    ReasonCode.INPUT_INCOMPATIBLE,
                    reference_id=reference.reference_id,
                ),
            )
        elapsed = now - reference.last_full_cv_at
        if elapsed.total_seconds() < 0:
            trace.record("periodic_check", "processing", "failed", started_ns)
            return self._complete(
                trace,
                self._run(ReasonCode.CLOCK_SKEW, reference_id=reference.reference_id),
            )
        if elapsed >= self.config.force_full_cv_after:
            trace.record("periodic_check", "processing", "success", started_ns)
            return self._complete(
                trace,
                self._run(ReasonCode.PERIODIC_FULL_CV, reference_id=reference.reference_id),
            )
        trace.record("periodic_check", "processing", "success", started_ns)

        started_ns = trace.start()
        try:
            reference_image = _decode_image(reference.frame.image_bytes)
            current_image = _decode_image(current.image_bytes)
        except (cv2.error, ValueError):
            reference_image = None
            current_image = None
        if reference_image is None or current_image is None:
            trace.record("image_decode", "processing", "failed", started_ns)
            return self._complete(
                trace,
                self._run(
                    ReasonCode.IMAGE_DECODE_FAILED,
                    input_accepted=False,
                    reference_id=reference.reference_id,
                ),
            )
        expected_width, expected_height = current.metadata.image_size
        if (
            current_image.shape[1] != expected_width
            or current_image.shape[0] != expected_height
            or reference_image.shape[:2] != current_image.shape[:2]
        ):
            trace.record("image_decode", "processing", "failed", started_ns)
            return self._complete(
                trace,
                self._run(
                    ReasonCode.INPUT_INCOMPATIBLE,
                    input_accepted=False,
                    request_h_recheck=True,
                    reference_id=reference.reference_id,
                ),
            )
        trace.record("image_decode", "processing", "success", started_ns)

        started_ns = trace.start()
        exact_match = hashlib.sha256(current.image_bytes).digest() == hashlib.sha256(
            reference.frame.image_bytes
        ).digest()
        trace.record("exact_hash_check", "processing", "success", started_ns)
        if exact_match:
            return self._complete(
                trace,
                self._skip(
                    ReasonCode.EXACT_MATCH,
                    confidence=1.0,
                    reference_id=reference.reference_id,
                ),
            )

        started_ns = trace.start()
        try:
            reference_small, current_small = _resize_pair(
                reference_image,
                current_image,
                self.config.max_analysis_side,
            )
            registration = _register(reference_small, current_small, self.config)
        except (cv2.error, ValueError):
            registration = None
        if registration is None:
            trace.record("image_registration", "processing", "failed", started_ns)
            return self._complete(
                trace,
                self._run(
                    ReasonCode.REGISTRATION_FAILED,
                    pose_status=PoseStatus.UNKNOWN,
                    reference_id=reference.reference_id,
                ),
            )
        trace.record("image_registration", "processing", "success", started_ns)
        if registration.pose_suspected:
            return self._complete(
                trace,
                self._run(
                    ReasonCode.POSE_SUSPECTED,
                    pose_status=PoseStatus.SUSPECTED,
                    request_h_recheck=True,
                    reference_id=reference.reference_id,
                    metrics=registration.metrics,
                ),
            )

        started_ns = trace.start()
        try:
            metrics = _scene_metrics(
                reference_small,
                registration.aligned_current,
                registration.valid_mask,
                registration.metrics,
                self.config,
            )
        except (cv2.error, ValueError):
            trace.record("scene_comparison", "processing", "failed", started_ns)
            return self._complete(
                trace,
                self._run(
                    ReasonCode.SCENE_UNCERTAIN,
                    reference_id=reference.reference_id,
                    metrics=registration.metrics,
                ),
            )
        trace.record("scene_comparison", "processing", "success", started_ns)
        unchanged = (
            metrics.changed_pixel_ratio is not None
            and metrics.changed_pixel_ratio <= self.config.max_unchanged_pixel_ratio
            and metrics.changed_edge_ratio is not None
            and metrics.changed_edge_ratio <= self.config.max_unchanged_edge_ratio
            and metrics.correlation is not None
            and metrics.correlation >= self.config.min_unchanged_correlation
        )
        changed = (
            metrics.changed_pixel_ratio is not None
            and metrics.changed_pixel_ratio >= self.config.min_changed_pixel_ratio
        ) or (
            metrics.changed_edge_ratio is not None
            and metrics.changed_edge_ratio >= self.config.min_changed_edge_ratio
        ) or (
            metrics.correlation is not None
            and metrics.correlation <= self.config.max_changed_correlation
        )

        if unchanged:
            confidence = _unchanged_confidence(metrics, self.config)
            return self._complete(
                trace,
                self._skip(
                    ReasonCode.UNCHANGED_CONFIRMED,
                    confidence=confidence,
                    reference_id=reference.reference_id,
                    metrics=metrics,
                ),
            )
        if changed:
            return self._complete(
                trace,
                self._run(
                    ReasonCode.SCENE_CHANGED,
                    reference_id=reference.reference_id,
                    metrics=metrics,
                ),
            )
        return self._complete(
            trace,
            self._run(
                ReasonCode.SCENE_UNCERTAIN,
                reference_id=reference.reference_id,
                metrics=metrics,
            ),
        )

    @staticmethod
    def _complete(trace: _TimingTrace, result: GateResult) -> GateResult:
        started_ns = trace.start()
        trace.record("decision", "other", "success", started_ns)
        return trace.finish(result)

    def _run(
        self,
        *reasons: ReasonCode,
        input_accepted: bool = True,
        pose_status: PoseStatus = PoseStatus.UNKNOWN,
        request_h_recheck: bool = False,
        reference_id: str | None = None,
        metrics: ComparisonMetrics | None = None,
    ) -> GateResult:
        return GateResult(
            action=GateAction.RUN_CV,
            candidate_action=GateAction.RUN_CV,
            reasons=tuple(reasons),
            unchanged_confidence=0.0,
            pose_status=pose_status,
            request_h_recheck=request_h_recheck,
            input_accepted=input_accepted,
            params_version=self.config.params_version,
            reference_id=reference_id,
            metrics=metrics or ComparisonMetrics(),
        )

    def _skip(
        self,
        reason: ReasonCode,
        *,
        confidence: float,
        reference_id: str,
        metrics: ComparisonMetrics | None = None,
    ) -> GateResult:
        reasons = (reason, ReasonCode.OBSERVE_ONLY) if self.config.observe_only else (reason,)
        action = GateAction.RUN_CV if self.config.observe_only else GateAction.SKIP_CV
        return GateResult(
            action=action,
            candidate_action=GateAction.SKIP_CV,
            reasons=reasons,
            unchanged_confidence=float(np.clip(confidence, 0.0, 1.0)),
            pose_status=PoseStatus.STABLE,
            request_h_recheck=False,
            input_accepted=True,
            params_version=self.config.params_version,
            reference_id=reference_id,
            metrics=metrics or ComparisonMetrics(),
        )


def _decode_image(data: bytes) -> np.ndarray | None:
    if not data:
        return None
    encoded = np.frombuffer(data, dtype=np.uint8)
    return cv2.imdecode(encoded, cv2.IMREAD_COLOR)


def _resize_pair(
    reference: np.ndarray,
    current: np.ndarray,
    max_side: int,
) -> tuple[np.ndarray, np.ndarray]:
    height, width = reference.shape[:2]
    scale = min(1.0, max_side / max(height, width))
    if scale == 1.0:
        return reference, current
    size = (max(1, int(round(width * scale))), max(1, int(round(height * scale))))
    return (
        cv2.resize(reference, size, interpolation=cv2.INTER_AREA),
        cv2.resize(current, size, interpolation=cv2.INTER_AREA),
    )


def _feature_gray(image: np.ndarray) -> np.ndarray:
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    gray = cv2.GaussianBlur(gray, (3, 3), 0)
    return cv2.equalizeHist(gray)


def _register(
    reference: np.ndarray,
    current: np.ndarray,
    config: GateConfig,
) -> _Registration | None:
    reference_gray = _feature_gray(reference)
    current_gray = _feature_gray(current)
    orb = cv2.ORB_create(nfeatures=config.orb_features)
    ref_points, ref_descriptors = orb.detectAndCompute(reference_gray, None)
    cur_points, cur_descriptors = orb.detectAndCompute(current_gray, None)
    if ref_descriptors is None or cur_descriptors is None:
        return None

    matcher = cv2.BFMatcher(cv2.NORM_HAMMING)
    pairs = matcher.knnMatch(cur_descriptors, ref_descriptors, k=2)
    good = []
    for pair in pairs:
        if len(pair) == 2 and pair[0].distance < config.ratio_test * pair[1].distance:
            good.append(pair[0])
    if len(good) < config.min_good_matches:
        return None

    source = np.float32([cur_points[item.queryIdx].pt for item in good])
    target = np.float32([ref_points[item.trainIdx].pt for item in good])
    cv2.setRNGSeed(config.rng_seed)
    matrix, inlier_mask = cv2.estimateAffinePartial2D(
        source,
        target,
        method=cv2.RANSAC,
        ransacReprojThreshold=config.max_registration_error_px,
        maxIters=3000,
        confidence=0.995,
        refineIters=10,
    )
    if matrix is None or inlier_mask is None:
        return None
    inliers = inlier_mask.reshape(-1).astype(bool)
    if not np.any(inliers):
        return None
    inlier_ratio = float(np.mean(inliers))

    projected = cv2.transform(source.reshape(-1, 1, 2), matrix).reshape(-1, 2)
    errors = np.linalg.norm(projected - target, axis=1)
    registration_error = float(np.median(errors[inliers]))
    a = float(matrix[0, 0])
    b = float(matrix[1, 0])
    scale = math.hypot(a, b)
    rotation_deg = math.degrees(math.atan2(b, a))
    translation = math.hypot(float(matrix[0, 2]), float(matrix[1, 2]))
    diagonal = math.hypot(reference.shape[1], reference.shape[0])
    translation_ratio = translation / diagonal
    scale_delta = abs(scale - 1.0)

    height, width = reference.shape[:2]
    aligned = cv2.warpAffine(
        current,
        matrix,
        (width, height),
        flags=cv2.INTER_LINEAR,
        borderMode=cv2.BORDER_CONSTANT,
    )
    source_mask = np.full(current.shape[:2], 255, dtype=np.uint8)
    valid_mask = cv2.warpAffine(
        source_mask,
        matrix,
        (width, height),
        flags=cv2.INTER_NEAREST,
        borderMode=cv2.BORDER_CONSTANT,
    )
    overlap_ratio = float(np.mean(valid_mask > 0))
    metrics = ComparisonMetrics(
        good_matches=len(good),
        inlier_ratio=inlier_ratio,
        registration_error_px=registration_error,
        translation_ratio=translation_ratio,
        rotation_deg=rotation_deg,
        scale_delta=scale_delta,
        overlap_ratio=overlap_ratio,
    )
    pose_suspected = (
        inlier_ratio < config.min_inlier_ratio
        or registration_error > config.max_registration_error_px
        or translation_ratio > config.max_translation_ratio
        or abs(rotation_deg) > config.max_rotation_deg
        or scale_delta > config.max_scale_delta
        or overlap_ratio < config.min_overlap_ratio
    )
    return _Registration(aligned, valid_mask, metrics, pose_suspected)


def _scene_metrics(
    reference: np.ndarray,
    aligned_current: np.ndarray,
    valid_mask: np.ndarray,
    registration_metrics: ComparisonMetrics,
    config: GateConfig,
) -> ComparisonMetrics:
    valid = valid_mask > 0
    valid_count = int(np.count_nonzero(valid))
    if valid_count == 0:
        return registration_metrics

    reference_raw = cv2.cvtColor(reference, cv2.COLOR_BGR2GRAY)
    current_raw = cv2.cvtColor(aligned_current, cv2.COLOR_BGR2GRAY)
    reference_gray = cv2.equalizeHist(reference_raw)
    current_gray = cv2.equalizeHist(current_raw)
    reference_gray = cv2.GaussianBlur(reference_gray, (5, 5), 0)
    current_gray = cv2.GaussianBlur(current_gray, (5, 5), 0)

    difference = cv2.absdiff(reference_gray, current_gray)
    changed = (difference > config.pixel_difference_threshold).astype(np.uint8) * 255
    changed = cv2.morphologyEx(changed, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    changed_pixel_ratio = float(np.count_nonzero((changed > 0) & valid) / valid_count)

    reference_edges = cv2.Canny(reference_gray, 60, 160)
    current_edges = cv2.Canny(current_gray, 60, 160)
    kernel = np.ones((3, 3), np.uint8)
    reference_dilated = cv2.dilate(reference_edges, kernel)
    current_dilated = cv2.dilate(current_edges, kernel)
    unmatched_reference = (reference_edges > 0) & (current_dilated == 0)
    unmatched_current = (current_edges > 0) & (reference_dilated == 0)
    changed_edge_ratio = float(
        np.count_nonzero((unmatched_reference | unmatched_current) & valid) / valid_count
    )

    reference_values = reference_gray[valid].astype(np.float64)
    current_values = current_gray[valid].astype(np.float64)
    if np.std(reference_values) == 0 or np.std(current_values) == 0:
        correlation = 1.0 if np.array_equal(reference_values, current_values) else 0.0
    else:
        correlation = float(np.corrcoef(reference_values, current_values)[0, 1])
    brightness_shift = float(abs(np.mean(reference_raw[valid]) - np.mean(current_raw[valid])))

    return ComparisonMetrics(
        good_matches=registration_metrics.good_matches,
        inlier_ratio=registration_metrics.inlier_ratio,
        registration_error_px=registration_metrics.registration_error_px,
        translation_ratio=registration_metrics.translation_ratio,
        rotation_deg=registration_metrics.rotation_deg,
        scale_delta=registration_metrics.scale_delta,
        overlap_ratio=registration_metrics.overlap_ratio,
        changed_pixel_ratio=changed_pixel_ratio,
        changed_edge_ratio=changed_edge_ratio,
        correlation=correlation,
        brightness_shift=brightness_shift,
    )


def _unchanged_confidence(metrics: ComparisonMetrics, config: GateConfig) -> float:
    """통계적 확률이 아닌, 무변화 임계값 안쪽의 최소 여유를 반환한다."""

    assert metrics.changed_pixel_ratio is not None
    assert metrics.changed_edge_ratio is not None
    assert metrics.correlation is not None
    assert metrics.inlier_ratio is not None
    pixel_score = 1.0 - metrics.changed_pixel_ratio / config.max_unchanged_pixel_ratio
    edge_score = 1.0 - metrics.changed_edge_ratio / config.max_unchanged_edge_ratio
    correlation_score = (
        (metrics.correlation - config.min_unchanged_correlation)
        / (1.0 - config.min_unchanged_correlation)
    )
    registration_score = (
        (metrics.inlier_ratio - config.min_inlier_ratio) / (1.0 - config.min_inlier_ratio)
    )
    return float(np.clip(min(pixel_score, edge_score, correlation_score, registration_score), 0, 1))
