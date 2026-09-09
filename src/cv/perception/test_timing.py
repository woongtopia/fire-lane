from __future__ import annotations

import pytest

from cv.perception._timing import finish_timing, run_timed_step
from cv.timing import StageTiming, TimingReport, monotonic_ns


def test_aborted_step_uses_common_timing_contract() -> None:
    stages: list[StageTiming] = []
    started_ns = monotonic_ns()

    def abort() -> None:
        raise KeyboardInterrupt

    with pytest.raises(KeyboardInterrupt):
        run_timed_step(
            stages,
            name="road_model_inference",
            category="inference",
            action=abort,
        )

    report = finish_timing(started_ns, stages)
    assert isinstance(report, TimingReport)
    payload = report.to_dict()
    assert payload["unit"] == "ms"
    assert payload["clock"] == "monotonic"
    assert payload["total_ms"] >= 0.0
    assert payload["stages"][0]["status"] == "aborted"
    assert payload["stages"][0]["duration_ms"] >= 0.0


def test_common_timing_serialization_rounds_to_three_decimals() -> None:
    payload = TimingReport(
        total_ms=1.23456,
        stages=(StageTiming("boundary_processing", "processing", "skipped", 0.0),),
    ).to_dict()

    assert payload["total_ms"] == 1.235
    assert payload["stages"][0]["duration_ms"] == 0.0
