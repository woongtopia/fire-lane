"""사진 한 장을 CV→GIS 결과까지 연결하는 통합 실행기."""

from __future__ import annotations

import json
from collections.abc import Callable, Mapping, Sequence
from datetime import datetime
from typing import Any, TypeVar

import cv2
import numpy as np

from cv.homography import (
    HomographyArtifact,
    HomographyError,
    apply_homography,
    estimate_homography,
    load_homography,
    validate_calibration_for_homography,
)
from cv.input.change_gate import ChangeGate, FileReferenceStore, FrameInput, FrameMetadata
from cv.measurement import judge_width
from cv.perception.boundary_extraction import extract_road_boundaries
from cv.perception.obstacle_detection import detect_obstacles
from cv.perception.road_segmentation import segment_road
from cv.privacy import mask_image_bytes
from cv.timing import StageTiming, TimingCategory, TimingReport, elapsed_ms, monotonic_ns

from .models import (
    PipelineArtifacts,
    PipelineInput,
    PipelineOptions,
    PipelineResult,
    StageRecord,
)
from .vision_adapter import build_vision_result

T = TypeVar("T")


class _StageAbort(RuntimeError):
    def __init__(self, stage: str, code: str):
        super().__init__(code)
        self.stage = stage
        self.code = code


def _mapping_payload(value: bytes | dict[str, Any]) -> dict[str, Any]:
    if isinstance(value, dict):
        return dict(value)
    try:
        payload = json.loads(value.decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError("JSON 형식이 올바르지 않습니다.") from exc
    if not isinstance(payload, dict):
        raise ValueError("JSON 최상위 값은 객체여야 합니다.")
    return payload


def _decode_image(image_bytes: bytes) -> np.ndarray:
    array = np.frombuffer(image_bytes, dtype=np.uint8)
    image = cv2.imdecode(array, cv2.IMREAD_COLOR)
    if image is None:
        raise ValueError("마스킹 이미지를 해석할 수 없습니다.")
    return image


def _quality_from_h(payload: Mapping[str, Any]) -> tuple[str, int, float]:
    quality = payload.get("quality")
    if not isinstance(quality, Mapping):
        raise ValueError("H 결과에 quality 정보가 없습니다.")
    try:
        status = str(quality["status"])
        rms_px = float(quality["image_rms_px"])
        n_ref = int(payload.get("inlier_markers", len(payload.get("inlier_marker_ids", []))))
    except (KeyError, TypeError, ValueError) as exc:
        raise ValueError("H 품질 정보가 올바르지 않습니다.") from exc
    if n_ref < 0 or not np.isfinite(rms_px) or rms_px < 0:
        raise ValueError("H 품질 수치가 올바르지 않습니다.")
    return status, n_ref, rms_px


def _transform_boundary_pairs(
    left: Sequence[Sequence[float]],
    right: Sequence[Sequence[float]],
    *,
    artifact: HomographyArtifact,
    request: PipelineInput,
) -> tuple[list[list[float]], list[list[float]], int]:
    pairs = list(zip(left, right, strict=True))
    points = [point for pair in pairs for point in pair]
    transformed = apply_homography(
        points,
        artifact,
        request.calibration,
        request.capture,
        enforce_valid_region=False,
    )
    ground_left: list[list[float]] = []
    ground_right: list[list[float]] = []
    rejected = 0
    for index in range(len(pairs)):
        left_index = index * 2
        right_index = left_index + 1
        if not (
            transformed.inside_valid_region[left_index]
            and transformed.inside_valid_region[right_index]
        ):
            rejected += 1
            continue
        ground_left.append(transformed.ground_points_m[left_index].tolist())
        ground_right.append(transformed.ground_points_m[right_index].tolist())
    if len(ground_left) < 2:
        raise HomographyError("H 유효영역 안에 도로 경계 쌍이 2개 미만입니다.")
    return ground_left, ground_right, rejected


def _transform_objects(
    objects: Sequence[Mapping[str, Any]],
    *,
    artifact: HomographyArtifact,
    request: PipelineInput,
) -> tuple[list[dict[str, Any]], int]:
    accepted: list[dict[str, Any]] = []
    rejected = 0
    for item in objects:
        contact = item["ground_contact_px"]
        points = [contact["left"], contact["right"]]
        transformed = apply_homography(
            points,
            artifact,
            request.calibration,
            request.capture,
            enforce_valid_region=False,
        )
        if not bool(np.all(transformed.inside_valid_region)):
            rejected += 1
            continue
        accepted.append(
            {
                "object_id": item["object_id"],
                "object_type": item["object_type"],
                "category": item["category"],
                "geometry_source": "detected",
                "confidence": item["confidence"],
                "bbox_px": item["bbox_px"],
                "ground_contact_px": contact,
                "ground_contact_ground": {
                    "left": transformed.ground_points_m[0].tolist(),
                    "right": transformed.ground_points_m[1].tolist(),
                },
            }
        )
    return accepted, rejected


def run_integrated_pipeline(
    request: PipelineInput,
    *,
    options: PipelineOptions | None = None,
    gate: ChangeGate | None = None,
    reference_store: FileReferenceStore | None = None,
    promote_reference: bool = True,
) -> PipelineResult:
    """마스킹부터 공용 ``VisionResult`` 생성까지 순서대로 실행한다.

    사진 원본은 저장하지 않는다. 기준 상태로 승격되는 경우에도 마스킹 성공물만
    ``FileReferenceStore``에 전달한다.
    """

    settings = options or PipelineOptions()
    pipeline_started_ns = monotonic_ns()
    records: list[StageRecord] = []
    artifacts = PipelineArtifacts()

    def finish(
        status: str,
        *,
        vision_result=None,
        failure_stage: str | None = None,
        failure_code: str | None = None,
    ) -> PipelineResult:
        timing = TimingReport(
            total_ms=elapsed_ms(pipeline_started_ns),
            stages=tuple(
                StageTiming(
                    name=record.name,
                    category=record.category,
                    status=record.status,
                    duration_ms=record.duration_ms,
                )
                for record in records
            ),
        )
        if vision_result is not None:
            payload = vision_result.model_dump(mode="python")
            payload["timing"] = timing.to_dict()
            vision_result = type(vision_result).model_validate(payload)
        return PipelineResult(
            status=status,
            stages=tuple(records),
            artifacts=artifacts,
            timing=timing,
            vision_result=vision_result,
            failure_stage=failure_stage,
            failure_code=failure_code,
        )

    def stage(
        name: str,
        action: Callable[[], tuple[T, str, dict[str, Any]]],
        *,
        category: TimingCategory = "processing",
    ) -> T:
        started_ns = monotonic_ns()
        try:
            value, reason_code, details = action()
        except _StageAbort:
            raise
        except Exception as exc:
            records.append(
                StageRecord(
                    name=name,
                    status="failed",
                    duration_ms=elapsed_ms(started_ns),
                    reason_code=f"{name}_failed",
                    details={"error_type": type(exc).__name__},
                    category=category,
                )
            )
            raise _StageAbort(name, f"{name}_failed") from exc
        records.append(
            StageRecord(
                name=name,
                status="success",
                duration_ms=elapsed_ms(started_ns),
                reason_code=reason_code,
                details=details,
                category=category,
            )
        )
        return value

    try:
        def privacy_action():
            review_evidence = {
                "automatic_complete": "automatic_detector",
                "manual_complete": "human_review",
                "unreviewed": None,
            }[request.privacy_review_status]
            masked = mask_image_bytes(
                request.image_bytes,
                request.privacy_regions,
                review_evidence=review_evidence,
            )
            if not masked.can_persist:
                raise ValueError(masked.failure_code or "masking_failed")
            return (
                masked,
                "masking_complete",
                {
                    "faces": masked.face_count,
                    "plates": masked.plate_count,
                    "review_status": masked.review_status,
                    "review_method": masked.review_method,
                },
            )

        masked = stage("privacy_masking", privacy_action)
        artifacts.masked_image_bytes = masked.image_bytes
        artifacts.masked_media_type = masked.media_type
        assert masked.image_bytes is not None
        image = _decode_image(masked.image_bytes)

        frame = FrameInput(
            metadata=FrameMetadata(
                frame_id=request.frame_id,
                observation_id=request.obs_spec.obs_id,
                camera_id=request.camera_id,
                lens_id=request.lens_id,
                capture_mode=request.capture_mode,
                capture_session_id=request.capture.session_id,
                captured_at=request.captured_at,
                image_size=(image.shape[1], image.shape[0]),
                masked=True,
                quality_passed=True,
            ),
            image_bytes=masked.image_bytes,
        )

        if gate is None:
            records.append(
                StageRecord(
                    "change_gate",
                    "skipped",
                    0.0,
                    "change_gate_disabled",
                )
            )
        else:
            def gate_action():
                result = (
                    gate.evaluate_from_store(frame, reference_store)
                    if reference_store is not None
                    else gate.evaluate(frame, None)
                )
                return result, result.action.value, {
                    "candidate_action": result.candidate_action.value,
                    "reason_codes": [reason.value for reason in result.reasons],
                    "request_h_recheck": result.request_h_recheck,
                }

            gate_result = stage("change_gate", gate_action)
            artifacts.gate_result = gate_result.to_dict()
            if not gate_result.should_run_cv:
                return finish("skipped")

        def h_action():
            validate_calibration_for_homography(request.calibration)
            preview = None
            bev = None
            if request.homography_payload is not None:
                payload = _mapping_payload(request.homography_payload)
                source = "loaded"
            else:
                if request.marker_layout is None:
                    raise ValueError("H JSON 또는 ArUco 마커 레이아웃이 필요합니다.")
                run = estimate_homography(
                    masked.image_bytes,
                    request.marker_layout,
                    request.calibration,
                    capture=request.capture,
                )
                payload = run.payload
                preview = run.preview_jpeg
                bev = run.bev_jpeg
                source = "generated"
            artifact = load_homography(payload)
            if artifact.test_only and not settings.allow_test_h:
                raise HomographyError("TEST H는 실제 통합 결과에 사용할 수 없습니다.")
            status, n_ref, rms_px = _quality_from_h(payload)
            return (artifact, payload, preview, bev, status, n_ref, rms_px), "homography_ready", {
                "source": source,
                "h_id": artifact.h_id,
                "quality": status,
                "n_ref": n_ref,
                "h_rms_px": rms_px,
            }

        artifact, h_payload, h_preview, bev, h_status, n_ref, h_rms_px = stage(
            "homography", h_action
        )
        artifacts.homography_payload = h_payload
        artifacts.homography_preview_jpeg = h_preview
        artifacts.bev_jpeg = bev

        def road_action():
            result = segment_road(image, request.road_predictor)
            if result.status == "failed":
                raise ValueError(result.reason_code)
            return result, result.reason_code, {
                "status": result.status,
                "confidence": result.confidence,
                "area_ratio": result.area_ratio,
            }

        road = stage("road_segmentation", road_action, category="inference")
        artifacts.road_mask = road.road_mask

        def obstacle_action():
            result = detect_obstacles(image, request.obstacle_predictor)
            return result, result.reason_code, {
                "objects": len(result.objects),
                "ignored": len(result.ignored),
                "confidence": result.confidence,
            }

        obstacles = stage("obstacle_detection", obstacle_action, category="inference")
        object_dicts = tuple(item.to_dict() for item in obstacles.objects)
        artifacts.objects = object_dicts

        def boundary_action():
            result = extract_road_boundaries(road.road_mask)
            if result.status == "failed":
                raise ValueError(result.reason_code)
            return result, result.reason_code, {
                "status": result.status,
                "confidence": result.confidence,
                "points": len(result.left_boundary_px),
            }

        boundaries = stage("boundary_extraction", boundary_action)
        artifacts.left_boundary_px = boundaries.left_boundary_px
        artifacts.right_boundary_px = boundaries.right_boundary_px

        def transform_action():
            left_ground, right_ground, rejected_pairs = _transform_boundary_pairs(
                boundaries.left_boundary_px,
                boundaries.right_boundary_px,
                artifact=artifact,
                request=request,
            )
            ground_objects, rejected_objects = _transform_objects(
                object_dicts,
                artifact=artifact,
                request=request,
            )
            return (
                (left_ground, right_ground, ground_objects, rejected_pairs, rejected_objects),
                "ground_coordinates_ready",
                {
                    "boundary_pairs": len(left_ground),
                    "rejected_boundary_pairs": rejected_pairs,
                    "objects": len(ground_objects),
                    "rejected_objects": rejected_objects,
                },
            )

        left_ground, right_ground, ground_objects, rejected_pairs, rejected_objects = stage(
            "ground_transform", transform_action
        )

        quality_reasons: list[str] = []
        if h_status != "pass":
            quality_reasons.append("homography_review")
        if road.status != "ok":
            quality_reasons.append(road.reason_code)
        if boundaries.status != "ok":
            quality_reasons.append(boundaries.reason_code)
        if rejected_pairs:
            quality_reasons.append("boundary_clipped_to_h_valid_region")
        if rejected_objects:
            quality_reasons.append("obstacle_outside_h_valid_region")
        quality_status = "low" if quality_reasons else "ok"

        def measurement_action():
            payload = {
                "left_boundary_ground": left_ground,
                "right_boundary_ground": right_ground,
                "objects": ground_objects,
                "coordinate_unit": "m",
                "bearing_deg": request.obs_spec.bearing_deg,
                "calib_id": request.calibration.calib_id,
                "h_id": artifact.h_id,
                "quality_status": quality_status,
                "quality_reason_codes": quality_reasons,
                "config": {
                    "required_width": None,
                    "section_interval": settings.section_interval_m,
                    "min_detection_confidence": settings.min_detection_confidence,
                    "station_merge_tolerance": settings.station_merge_tolerance_m,
                    "params_ver": settings.params_version,
                },
            }
            result = judge_width(payload)
            return result, "width_calculated", {
                "minimum_passable_width_m": result["minimum_passable_width_m"],
                "minimum_passable_width_hard_m": result[
                    "minimum_passable_width_hard_m"
                ],
                "quality_status": quality_status,
            }

        measurement = stage("width_measurement", measurement_action)
        artifacts.measurement = measurement

        confidence_values = [road.confidence, boundaries.confidence]
        if obstacles.confidence is not None:
            confidence_values.append(obstacles.confidence)
        confidence = max(0.0, min(1.0, min(confidence_values)))

        def contract_action():
            result = build_vision_result(
                obs_spec=request.obs_spec,
                measurement=measurement,
                observed_at=request.captured_at,
                confidence=confidence,
                masked=True,
                calib_id=request.calibration.calib_id,
                h_id=artifact.h_id,
                params_version=settings.params_version,
                n_ref=n_ref,
                h_rms_px=h_rms_px,
                quality_status=quality_status,
                quality_reason_codes=quality_reasons,
            )
            return result, "vision_result_valid", {
                "obs_id": result.obs_id,
                "seg_uid": result.seg_uid,
                "masked": result.masked,
            }

        vision_result = stage("vision_contract", contract_action)
        final_status = "success" if quality_status == "ok" else "review"

        if reference_store is not None and promote_reference and final_status == "success":
            def promotion_action():
                snapshot = reference_store.promote_after_full_cv(
                    frame,
                    completed_at=datetime.now().astimezone(),
                    params_version=gate.config.params_version if gate else settings.params_version,
                )
                return snapshot, "reference_promoted", {
                    "reference_id": snapshot.reference_id,
                }

            stage("reference_promotion", promotion_action, category="file_io")
        else:
            records.append(
                StageRecord(
                    "reference_promotion",
                    "skipped",
                    0.0,
                    "reference_not_promoted",
                    {"pipeline_status": final_status},
                )
            )

        return finish(final_status, vision_result=vision_result)
    except _StageAbort as exc:
        return finish(
            "failed",
            failure_stage=exc.stage,
            failure_code=exc.code,
        )
