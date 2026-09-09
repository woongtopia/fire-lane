from __future__ import annotations

from datetime import UTC, datetime

import cv2
import numpy as np
import pytest

from contracts.vision import ObsSpec
from cv.homography import CalibrationData, CaptureMetadata
from cv.input.change_gate import (
    ComparisonMetrics,
    GateAction,
    GateResult,
    PoseStatus,
    ReasonCode,
)
from cv.pipeline import PipelineInput, run_integrated_pipeline
from cv.pipeline.vision_adapter import VisionAdapterError, build_vision_result


def _image_bytes() -> bytes:
    image = np.full((80, 100, 3), 210, dtype=np.uint8)
    ok, encoded = cv2.imencode(".png", image)
    assert ok
    return encoded.tobytes()


def _capture() -> CaptureMetadata:
    return CaptureMetadata(
        session_id="SESSION-001",
        camera_height_m=1.5,
        pitch_deg=0.0,
        roll_deg=0.0,
        yaw_deg=0.0,
        pose_source="test",
        input_masked=True,
        tripod_locked=True,
    )


def _calibration() -> CalibrationData:
    return CalibrationData(
        calib_id="calib-test",
        camera_matrix=np.asarray(
            [[100.0, 0.0, 50.0], [0.0, 100.0, 40.0], [0.0, 0.0, 1.0]]
        ),
        dist_coeffs=np.zeros(5),
        image_size=(100, 80),
    )


def _h_payload() -> dict:
    capture = _capture()
    matrix = [[0.05, 0.0, 0.0], [0.0, 0.1, 0.0], [0.0, 0.0, 1.0]]
    inverse = [[20.0, 0.0, 0.0], [0.0, 10.0, 0.0], [0.0, 0.0, 1.0]]
    return {
        "schema_version": 2,
        "test_only": False,
        "h_id": "h-test",
        "calib_id": "calib-test",
        "capture": capture.to_dict(),
        "image_size": {"width_px": 100, "height_px": 80},
        "h_matrix": matrix,
        "h_inverse": inverse,
        "coordinate_unit": "m",
        "coordinate_domain": "undistorted_pixel_to_ground_meter",
        "valid_region": {
            "undistorted_pixel_polygon": [[0, 0], [99, 0], [99, 79], [0, 79]]
        },
        "inlier_markers": 6,
        "quality": {"status": "pass", "image_rms_px": 0.2},
    }


def _road_predictor(image: np.ndarray) -> dict:
    mask = np.zeros(image.shape[:2], dtype=bool)
    mask[8:73, 20:81] = True
    return {"road_mask": mask, "confidence": 0.92}


def _obstacle_predictor(_image: np.ndarray) -> list[dict]:
    return [
        {
            "object_id": "vehicle-1",
            "object_type": "car",
            "category": "vehicle",
            "confidence": 0.88,
            "bbox_px": [40, 35, 52, 60],
        }
    ]


def _request(*, image_bytes: bytes | None = None) -> PipelineInput:
    return PipelineInput(
        image_bytes=_image_bytes() if image_bytes is None else image_bytes,
        obs_spec=ObsSpec(
            obs_id="OBS-001",
            seg_uid="DM-000001-000001-TEST",
            bearing_deg=0.0,
            length_m=10.0,
        ),
        frame_id="frame-001",
        camera_id="camera-test",
        lens_id="wide-1x",
        capture_mode="photo",
        captured_at=datetime(2026, 9, 7, 12, 0, tzinfo=UTC),
        capture=_capture(),
        calibration=_calibration(),
        road_predictor=_road_predictor,
        obstacle_predictor=_obstacle_predictor,
        homography_payload=_h_payload(),
    )


def test_integrated_pipeline_builds_masked_gis_contract() -> None:
    result = run_integrated_pipeline(_request())

    assert result.status == "success"
    assert result.vision_result is not None
    assert result.timing is not None
    assert result.timing.unit == "s"
    assert result.timing.clock == "monotonic"
    assert result.timing.total_s >= 0
    assert result.vision_result.masked is True
    assert result.vision_result.passable_width_hard_m >= result.vision_result.passable_width_m
    assert result.vision_result.h_id == "h-test"
    assert result.artifacts.masked_image_bytes is not None
    assert result.artifacts.road_mask is not None
    assert [stage.name for stage in result.stages] == [
        "privacy_masking",
        "change_gate",
        "homography",
        "road_segmentation",
        "obstacle_detection",
        "boundary_extraction",
        "ground_transform",
        "width_measurement",
        "vision_contract",
        "reference_promotion",
    ]
    payload = result.vision_result.model_dump()
    assert payload["timing"]["total_s"] >= 0
    assert payload["timing"]["stages"][0]["name"] == "privacy_masking"
    assert "verdict" not in payload
    assert "required_width" not in payload


def test_pipeline_records_failure_without_echoing_sensitive_input() -> None:
    result = run_integrated_pipeline(_request(image_bytes=b"not-an-image"))

    assert result.status == "failed"
    assert result.timing is not None
    assert result.timing.stages[0].status == "failed"
    assert result.failure_stage == "privacy_masking"
    assert result.artifacts.masked_image_bytes is None
    assert result.stages[0].details == {"error_type": "ValueError"}


class _SkipGate:
    def evaluate(self, _frame, _reference):
        return GateResult(
            action=GateAction.SKIP_CV,
            candidate_action=GateAction.SKIP_CV,
            reasons=(ReasonCode.EXACT_MATCH,),
            unchanged_confidence=1.0,
            pose_status=PoseStatus.STABLE,
            request_h_recheck=False,
            input_accepted=True,
            params_version="test",
            metrics=ComparisonMetrics(),
        )


def test_change_gate_skip_stops_before_h_and_models() -> None:
    result = run_integrated_pipeline(_request(), gate=_SkipGate())  # type: ignore[arg-type]

    assert result.status == "skipped"
    assert result.timing is not None
    assert result.timing.total_s >= 0
    assert [stage.name for stage in result.stages] == ["privacy_masking", "change_gate"]
    assert result.vision_result is None


def test_adapter_rejects_unmasked_result() -> None:
    with pytest.raises(VisionAdapterError, match="마스킹되지 않은"):
        build_vision_result(
            obs_spec=_request().obs_spec,
            measurement={
                "minimum_passable_width_m": 2.0,
                "minimum_passable_width_hard_m": 3.0,
                "minimum_section_station_m": 1.0,
            },
            observed_at=datetime.now(UTC),
            confidence=0.8,
            masked=False,
            calib_id="calib-test",
            h_id="h-test",
            params_version="test",
            n_ref=6,
            h_rms_px=0.2,
            quality_status="ok",
            quality_reason_codes=[],
        )


def test_adapter_rejects_negative_section_offset() -> None:
    with pytest.raises(VisionAdapterError, match="구간 시작점 이후"):
        build_vision_result(
            obs_spec=_request().obs_spec,
            measurement={
                "minimum_passable_width_m": 2.0,
                "minimum_passable_width_hard_m": 3.0,
                "minimum_section_station_m": -0.1,
            },
            observed_at=datetime.now(UTC),
            confidence=0.8,
            masked=True,
            calib_id="calib-test",
            h_id="h-test",
            params_version="test",
            n_ref=6,
            h_rms_px=0.2,
            quality_status="ok",
            quality_reason_codes=[],
        )
