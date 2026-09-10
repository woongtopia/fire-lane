from __future__ import annotations

import json
import logging

import pytest

from cv.privacy import (
    S3UploadConfig,
    detect_and_mask_image_bytes,
    mask_image_bytes,
    timing,
    upload_masked_artifact,
)

from .test_blur import _checkerboard_png


def check_contract(result):
    record = result.timing
    assert record["unit"] == "s"
    assert record["clock"] == "monotonic"
    assert isinstance(record["total_s"], float) and record["total_s"] >= 0
    assert set(record) == {"unit", "clock", "total_s", "stages"}
    for stage in record["stages"]:
        assert stage["status"] in {"success", "failed", "aborted", "skipped"}
        assert isinstance(stage["duration_s"], float) and stage["duration_s"] >= 0
        assert set(stage) == {"name", "category", "status", "duration_s"}
    json.dumps({"timing": record}, allow_nan=False)
    return record


def test_success_and_decode_failure_have_actual_time(monkeypatch):
    ticks = iter(range(0, 100_000_000, 1_000_000))
    monkeypatch.setattr(timing, "monotonic_ns", lambda: next(ticks))
    good = check_contract(
        mask_image_bytes(_checkerboard_png(), [], review_evidence="human_review")
    )
    assert good["total_s"] == 0.005
    bad = check_contract(mask_image_bytes(b"not-an-image", []))
    assert any(s["name"] == "image_decode" and s["status"] == "failed" for s in bad["stages"])
    assert any(s["name"] == "image_encode" and s["status"] == "skipped" for s in bad["stages"])


def test_disabled_s3_has_skipped_transfer_and_no_client():
    artifact = mask_image_bytes(_checkerboard_png(), [], review_evidence="human_review")
    result = upload_masked_artifact(artifact, client_factory=lambda _: pytest.fail("client called"))
    record = check_contract(result)
    transfer = next(s for s in record["stages"] if s["name"] == "s3_transfer")
    assert transfer["status"] == "skipped" and transfer["duration_s"] == 0.0


def test_failed_transfer_and_logs_do_not_include_sensitive_exception(caplog):
    class Client:
        def put_object(self, **kwargs):
            raise RuntimeError("sensitive-secret")
    caplog.set_level(logging.INFO, logger="cv.privacy.timing")
    result = upload_masked_artifact(mask_image_bytes(
                                        _checkerboard_png(), [], review_evidence="human_review"),
                                    S3UploadConfig(True, "private-bucket"),
                                    client_factory=lambda _: Client())
    record = check_contract(result)
    assert any(s["name"] == "s3_transfer" and s["status"] == "failed" for s in record["stages"])
    assert "sensitive-secret" not in caplog.text
    assert "private-bucket" not in caplog.text


def test_interruption_is_propagated_with_timing_and_sanitized_log(caplog):
    class Interrupted:
        def detect(self, image):
            raise KeyboardInterrupt("private-image-name")
    caplog.set_level(logging.INFO, logger="cv.privacy.timing")
    with pytest.raises(KeyboardInterrupt) as caught:
        detect_and_mask_image_bytes(_checkerboard_png(), Interrupted())
    assert caught.value.timing["stages"][-1]["status"] == "aborted"
    assert "aborted" in caplog.text
    assert "private-image-name" not in caplog.text


def test_detector_failure_is_timed_and_next_call_is_independent():
    class Failed:
        def detect(self, image):
            raise RuntimeError("failed")
    failed = check_contract(detect_and_mask_image_bytes(_checkerboard_png(), Failed()))
    assert any(s["name"] == "privacy_detection" and s["status"] == "failed" for s in failed["stages"])
    good = check_contract(
        mask_image_bytes(_checkerboard_png(), [], review_evidence="human_review")
    )
    assert not any(s["name"] == "privacy_detection" for s in good["stages"])
