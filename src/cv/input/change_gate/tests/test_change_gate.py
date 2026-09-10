from __future__ import annotations

import logging
import shutil
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

import cv2
import numpy as np
import pytest

from cv.input.change_gate import (
    ChangeGate,
    FileReferenceStore,
    FrameInput,
    FrameMetadata,
    GateAction,
    GateConfig,
    InMemoryReferenceStore,
    PoseStatus,
    ReasonCode,
    ReferenceSnapshot,
    ReferenceStoreError,
)

KST = timezone(timedelta(hours=9))
BASE_TIME = datetime(2026, 9, 7, 12, 0, tzinfo=KST)


def _scene() -> np.ndarray:
    rng = np.random.default_rng(42)
    image = rng.integers(0, 256, size=(360, 480, 3), dtype=np.uint8)
    image = cv2.GaussianBlur(image, (5, 5), 0)
    cv2.rectangle(image, (40, 60), (180, 180), (240, 240, 240), 4)
    cv2.line(image, (20, 330), (460, 250), (20, 20, 20), 8)
    cv2.putText(image, "FIRE LANE", (190, 120), cv2.FONT_HERSHEY_SIMPLEX, 1, (0, 255, 0), 2)
    return image


def _encode(image: np.ndarray) -> bytes:
    ok, encoded = cv2.imencode(".png", image)
    assert ok
    return encoded.tobytes()


def _frame(
    image: np.ndarray,
    *,
    frame_id: str,
    captured_at: datetime,
    masked: bool = True,
    session_id: str = "SESSION-1",
    quality_passed: bool = True,
) -> FrameInput:
    height, width = image.shape[:2]
    return FrameInput(
        metadata=FrameMetadata(
            frame_id=frame_id,
            observation_id="OBS-001",
            camera_id="CAM-001",
            lens_id="1x-main",
            capture_mode="video",
            capture_session_id=session_id,
            captured_at=captured_at,
            image_size=(width, height),
            masked=masked,
            quality_passed=quality_passed,
        ),
        image_bytes=_encode(image),
    )


def _reference(image: np.ndarray) -> ReferenceSnapshot:
    return ReferenceSnapshot(
        reference_id="REF-001",
        frame=_frame(image, frame_id="FRAME-1", captured_at=BASE_TIME),
        last_full_cv_at=BASE_TIME,
        params_version="change-gate-v1",
    )


def _gate(*, observe_only: bool = False, force_minutes: int = 30) -> ChangeGate:
    return ChangeGate(
        GateConfig(
            force_full_cv_after=timedelta(minutes=force_minutes),
            observe_only=observe_only,
        )
    )


def test_no_reference_runs_full_cv() -> None:
    current = _frame(_scene(), frame_id="FRAME-2", captured_at=BASE_TIME + timedelta(minutes=1))
    result = _gate().evaluate(current, None, evaluated_at=BASE_TIME + timedelta(minutes=1))
    assert result.action is GateAction.RUN_CV
    assert result.reasons == (ReasonCode.NO_REFERENCE,)


def test_unmasked_input_is_rejected_before_decode() -> None:
    metadata = FrameMetadata(
        frame_id="FRAME-2",
        observation_id="OBS-001",
        camera_id="CAM-001",
        lens_id="1x-main",
        capture_mode="video",
        capture_session_id="SESSION-1",
        captured_at=BASE_TIME + timedelta(minutes=1),
        image_size=(480, 360),
        masked=False,
    )
    current = FrameInput(metadata=metadata, image_bytes=b"not-an-image")
    result = _gate().evaluate(current, _reference(_scene()))
    assert result.action is GateAction.RUN_CV
    assert result.input_accepted is False
    assert result.reasons == (ReasonCode.UNMASKED_INPUT,)
    assert result.timing.total_s >= 0
    assert result.timing.stages[0].name == "input_validation"
    assert result.timing.stages[0].status == "failed"
    assert all(stage.status == "skipped" for stage in result.timing.stages[1:-1])


def test_exact_match_can_skip_when_gate_is_active() -> None:
    image = _scene()
    reference = _reference(image)
    current = _frame(image, frame_id="FRAME-2", captured_at=BASE_TIME + timedelta(minutes=1))
    result = _gate().evaluate(
        current,
        reference,
        evaluated_at=BASE_TIME + timedelta(minutes=1),
    )
    assert result.action is GateAction.SKIP_CV
    assert result.candidate_action is GateAction.SKIP_CV
    assert result.pose_status is PoseStatus.STABLE
    assert result.unchanged_confidence == 1.0
    stages = {stage.name: stage for stage in result.timing.stages}
    assert stages["image_decode"].status == "success"
    assert stages["exact_hash_check"].status == "success"
    assert stages["image_registration"].status == "skipped"


def test_tiny_non_exact_change_can_be_confirmed_unchanged() -> None:
    reference_image = _scene()
    current_image = reference_image.copy()
    current_image[10, 10] = (0, 0, 0)
    current = _frame(
        current_image,
        frame_id="FRAME-2",
        captured_at=BASE_TIME + timedelta(minutes=1),
    )
    result = _gate().evaluate(
        current,
        _reference(reference_image),
        evaluated_at=BASE_TIME + timedelta(minutes=1),
    )
    assert result.action is GateAction.SKIP_CV
    assert result.reasons == (ReasonCode.UNCHANGED_CONFIRMED,)
    assert result.metrics.good_matches is not None


def test_observe_mode_never_actually_skips() -> None:
    image = _scene()
    current = _frame(image, frame_id="FRAME-2", captured_at=BASE_TIME + timedelta(minutes=1))
    result = _gate(observe_only=True).evaluate(
        current,
        _reference(image),
        evaluated_at=BASE_TIME + timedelta(minutes=1),
    )
    assert result.action is GateAction.RUN_CV
    assert result.candidate_action is GateAction.SKIP_CV
    assert ReasonCode.OBSERVE_ONLY in result.reasons


def test_periodic_full_cv_overrides_exact_match() -> None:
    image = _scene()
    current = _frame(image, frame_id="FRAME-2", captured_at=BASE_TIME + timedelta(minutes=31))
    result = _gate(force_minutes=30).evaluate(
        current,
        _reference(image),
        evaluated_at=BASE_TIME + timedelta(minutes=31),
    )
    assert result.action is GateAction.RUN_CV
    assert result.reasons == (ReasonCode.PERIODIC_FULL_CV,)


def test_parameter_version_change_forces_full_cv() -> None:
    image = _scene()
    reference = ReferenceSnapshot(
        reference_id="REF-OLD",
        frame=_frame(image, frame_id="FRAME-1", captured_at=BASE_TIME),
        last_full_cv_at=BASE_TIME,
        params_version="change-gate-old",
    )
    current = _frame(image, frame_id="FRAME-2", captured_at=BASE_TIME + timedelta(minutes=1))
    result = _gate().evaluate(current, reference, evaluated_at=BASE_TIME + timedelta(minutes=1))
    assert result.action is GateAction.RUN_CV
    assert result.reasons == (ReasonCode.PARAMS_VERSION_CHANGED,)


def test_identical_broken_bytes_never_skip() -> None:
    metadata = FrameMetadata(
        frame_id="FRAME-1",
        observation_id="OBS-001",
        camera_id="CAM-001",
        lens_id="1x-main",
        capture_mode="video",
        capture_session_id="SESSION-1",
        captured_at=BASE_TIME,
        image_size=(480, 360),
        masked=True,
    )
    reference = ReferenceSnapshot(
        reference_id="REF-BROKEN",
        frame=FrameInput(metadata=metadata, image_bytes=b"broken"),
        last_full_cv_at=BASE_TIME,
        params_version="change-gate-v1",
    )
    current_metadata = FrameMetadata(
        frame_id="FRAME-2",
        observation_id="OBS-001",
        camera_id="CAM-001",
        lens_id="1x-main",
        capture_mode="video",
        capture_session_id="SESSION-1",
        captured_at=BASE_TIME + timedelta(minutes=1),
        image_size=(480, 360),
        masked=True,
    )
    result = _gate().evaluate(
        FrameInput(metadata=current_metadata, image_bytes=b"broken"),
        reference,
        evaluated_at=BASE_TIME + timedelta(minutes=1),
    )
    assert result.action is GateAction.RUN_CV
    assert result.reasons == (ReasonCode.IMAGE_DECODE_FAILED,)


def test_new_obstacle_runs_full_cv() -> None:
    reference_image = _scene()
    current_image = reference_image.copy()
    cv2.rectangle(current_image, (210, 190), (390, 320), (0, 0, 0), -1)
    current = _frame(
        current_image,
        frame_id="FRAME-2",
        captured_at=BASE_TIME + timedelta(minutes=1),
    )
    result = _gate().evaluate(
        current,
        _reference(reference_image),
        evaluated_at=BASE_TIME + timedelta(minutes=1),
    )
    assert result.action is GateAction.RUN_CV
    assert ReasonCode.SCENE_CHANGED in result.reasons


def test_camera_shift_requests_h_recheck() -> None:
    reference_image = _scene()
    matrix = np.float32([[1, 0, 18], [0, 1, 12]])
    shifted = cv2.warpAffine(reference_image, matrix, (480, 360))
    current = _frame(shifted, frame_id="FRAME-2", captured_at=BASE_TIME + timedelta(minutes=1))
    result = _gate().evaluate(
        current,
        _reference(reference_image),
        evaluated_at=BASE_TIME + timedelta(minutes=1),
    )
    assert result.action is GateAction.RUN_CV
    assert result.pose_status is PoseStatus.SUSPECTED
    assert result.request_h_recheck is True
    assert ReasonCode.POSE_SUSPECTED in result.reasons


def test_capture_session_change_requests_h_recheck_without_decoding() -> None:
    image = _scene()
    current = _frame(
        image,
        frame_id="FRAME-2",
        captured_at=BASE_TIME + timedelta(minutes=1),
        session_id="SESSION-2",
    )
    result = _gate().evaluate(current, _reference(image))
    assert result.action is GateAction.RUN_CV
    assert result.request_h_recheck is True
    assert result.pose_status is PoseStatus.SUSPECTED


def _local_test_directory() -> Path:
    return Path(__file__).parent / f"_state_{uuid4().hex}"


def test_reference_store_round_trip_and_explicit_promotion() -> None:
    store_root = _local_test_directory()
    try:
        store = FileReferenceStore(store_root)
        image = _scene()
        frame = _frame(image, frame_id="FRAME-1", captured_at=BASE_TIME)
        saved = store.promote_after_full_cv(
            frame,
            completed_at=BASE_TIME + timedelta(seconds=5),
            params_version="change-gate-v1",
        )
        loaded = store.load("OBS-001")
        assert loaded == saved
        assert loaded is not None
        assert loaded.frame.image_bytes == frame.image_bytes
    finally:
        shutil.rmtree(store_root, ignore_errors=True)


def test_reference_store_never_creates_files_for_unmasked_input() -> None:
    store_root = _local_test_directory()
    try:
        store = FileReferenceStore(store_root)
        frame = _frame(
            _scene(),
            frame_id="FRAME-1",
            captured_at=BASE_TIME,
            masked=False,
        )
        with pytest.raises(ReferenceStoreError, match="비마스킹"):
            store.promote_after_full_cv(
                frame,
                completed_at=BASE_TIME,
                params_version="change-gate-v1",
            )
        assert not store_root.exists()
    finally:
        shutil.rmtree(store_root, ignore_errors=True)


def test_in_memory_store_promotes_only_after_explicit_call() -> None:
    store = InMemoryReferenceStore()
    assert store.load("OBS-001") is None
    frame = _frame(_scene(), frame_id="FRAME-1", captured_at=BASE_TIME)
    promoted = store.promote_after_full_cv(
        frame,
        completed_at=BASE_TIME + timedelta(seconds=5),
        params_version="change-gate-v1",
    )
    assert store.load("OBS-001") == promoted


def test_timing_uses_common_contract_and_logs_completion(caplog) -> None:
    reference_image = _scene()
    current_image = reference_image.copy()
    cv2.rectangle(current_image, (210, 190), (390, 320), (0, 0, 0), -1)
    current = _frame(
        current_image,
        frame_id="FRAME-2",
        captured_at=BASE_TIME + timedelta(minutes=1),
    )
    with caplog.at_level(logging.INFO, logger="cv.input.change_gate.core"):
        result = _gate().evaluate(
            current,
            _reference(reference_image),
            evaluated_at=BASE_TIME + timedelta(minutes=1),
        )
    payload = result.to_dict()["timing"]
    assert set(payload) == {"unit", "clock", "total_s", "stages"}
    assert payload["unit"] == "s"
    assert payload["clock"] == "monotonic"
    assert payload["total_s"] == result.timing.total_s
    assert payload["total_s"] >= 0
    assert all(set(stage) == {"name", "category", "status", "duration_s"} for stage in payload["stages"])
    assert all(stage["duration_s"] >= 0 for stage in payload["stages"])
    assert any(stage["name"] == "scene_comparison" and stage["status"] == "success" for stage in payload["stages"])
    assert "change_gate action=run_cv" in caplog.text
    assert f"total_s={result.timing.total_s:.3f}" in caplog.text


def test_store_evaluation_separates_reference_file_io_timing() -> None:
    store = InMemoryReferenceStore()
    image = _scene()
    reference_frame = _frame(image, frame_id="FRAME-1", captured_at=BASE_TIME)
    store.promote_after_full_cv(
        reference_frame,
        completed_at=BASE_TIME + timedelta(seconds=5),
        params_version="change-gate-v1",
    )
    current = _frame(
        image,
        frame_id="FRAME-2",
        captured_at=BASE_TIME + timedelta(minutes=1),
    )
    result = _gate().evaluate_from_store(
        current,
        store,
        evaluated_at=BASE_TIME + timedelta(minutes=1),
    )
    assert result.timing.stages[0].name == "reference_load"
    assert result.timing.stages[0].category == "file_io"
    assert result.timing.stages[0].status == "success"
