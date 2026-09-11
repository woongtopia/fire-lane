from __future__ import annotations

from cv.timing import StageTiming, TimingReport


def test_timing_statuses_and_serialization() -> None:
    timing = TimingReport(1.2345, (
        StageTiming("failed_stage", "processing", "failed", 0.5),
        StageTiming("aborted_stage", "other", "aborted", 0.2),
        StageTiming("skipped_stage", "file_io", "skipped", 0.0),
    )).to_dict()
    assert timing["unit"] == "s"
    assert timing["clock"] == "monotonic"
    assert timing["total_s"] >= 0.0
    assert [stage["status"] for stage in timing["stages"]] == [
        "failed", "aborted", "skipped"
    ]
    assert timing["stages"][2]["duration_s"] == 0.0
