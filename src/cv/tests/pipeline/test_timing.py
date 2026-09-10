from __future__ import annotations

import pytest

from cv.timing import StageTiming, TimingReport, elapsed_ms


def test_timing_report_uses_common_json_shape() -> None:
    report = TimingReport(
        total_ms=12.34567,
        stages=(
            StageTiming(
                name="inference",
                category="inference",
                status="success",
                duration_ms=8.76543,
            ),
        ),
    )

    assert report.to_dict() == {
        "unit": "s",
        "clock": "monotonic",
        "total_s": 0.012,
        "stages": [
            {
                "name": "inference",
                "category": "inference",
                "status": "success",
                "duration_s": 0.009,
            }
        ],
    }


def test_elapsed_ms_converts_monotonic_nanoseconds() -> None:
    assert elapsed_ms(1_000_000, 3_500_000) == 2.5


def test_negative_or_non_finite_duration_is_rejected() -> None:
    with pytest.raises(ValueError, match="0 이상의 유한한"):
        TimingReport(total_ms=-1.0).to_dict()
    with pytest.raises(ValueError, match="0 이상의 유한한"):
        TimingReport(total_ms=float("inf")).to_dict()
