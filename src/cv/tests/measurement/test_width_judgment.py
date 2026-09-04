from __future__ import annotations

from pathlib import Path

import pytest

from cv.measurement import WidthJudgmentError, judge_width


def _payload(required_width=3.0, unit="m"):
    multiplier = 1000.0 if unit == "mm" else 1.0
    return {
        "coordinate_unit": unit,
        "calib_id": "calib-a",
        "h_id": "h-a",
        "bearing_deg": 0.0,
        "left_boundary_ground": [[0, 0], [0, 10 * multiplier]],
        "right_boundary_ground": [[4 * multiplier, 0], [4 * multiplier, 10 * multiplier]],
        "objects": [],
        "config": {
            "required_width": None if required_width is None else required_width * multiplier,
            "section_interval": 0.5 * multiplier,
            "min_detection_confidence": 0.5,
            "params_ver": "test-v1",
        },
    }


def _obstacle(object_id, left_x, right_x, y=5.0, confidence=0.9):
    return {
        "object_id": object_id,
        "object_type": "parked_car",
        "category": "vehicle",
        "bbox_px": [100, 100, 300, 400],
        "confidence": confidence,
        "ground_contact_px": {"left": [120, 400], "right": [280, 400]},
        "ground_contact_ground": {"left": [left_x, y], "right": [right_x, y]},
    }


def test_clear_road_passes():
    result = judge_width(_payload())
    assert result["status"] == "pass"
    assert result["minimum_passable_width_m"] == pytest.approx(4.0)


def test_bottom_contact_interval_not_bbox_controls_width():
    payload = _payload(required_width=3.0)
    payload["objects"] = [_obstacle("car-1", 0.0, 1.5)]
    result = judge_width(payload)
    assert result["status"] == "blocked"
    assert result["minimum_passable_width_m"] == pytest.approx(2.5)
    assert result["narrowest_section"]["active_object_ids"] == ["car-1"]


def test_longest_continuous_gap_is_used_instead_of_sum():
    payload = _payload(required_width=1.5)
    payload["objects"] = [
        _obstacle("left", 0.5, 1.5),
        _obstacle("right", 2.5, 3.5),
    ]
    result = judge_width(payload)
    assert result["minimum_passable_width_m"] == pytest.approx(1.0)
    assert result["status"] == "blocked"


def test_low_confidence_object_is_ignored():
    payload = _payload()
    payload["objects"] = [_obstacle("weak", 0.0, 3.5, confidence=0.49)]
    result = judge_width(payload)
    assert result["minimum_passable_width_m"] == pytest.approx(4.0)
    assert result["ignored_objects"][0]["reason_code"] == "below_confidence_threshold"


def test_required_width_can_remain_unconfigured():
    result = judge_width(_payload(required_width=None))
    assert result["status"] == "undetermined"
    assert result["can_pass"] is None
    assert result["reason_code"] == "required_width_not_configured"


def test_millimeter_input_is_normalized_to_meters():
    payload = _payload(required_width=3.0, unit="mm")
    payload["objects"] = [_obstacle("car-1", 0.0, 1500.0, y=5000.0)]
    result = judge_width(payload)
    assert result["minimum_passable_width_m"] == pytest.approx(2.5)
    assert result["required_width_m"] == pytest.approx(3.0)


def test_narrowing_boundary_vertex_is_sampled():
    payload = _payload(required_width=3.0)
    payload["right_boundary_ground"] = [[4, 0], [2.5, 5.25], [4, 10]]
    result = judge_width(payload)
    assert result["minimum_section_station_m"] == pytest.approx(5.25)
    assert result["minimum_passable_width_m"] == pytest.approx(2.5)


def test_invalid_unit_is_rejected():
    payload = _payload()
    payload["coordinate_unit"] = "cm"
    with pytest.raises(WidthJudgmentError):
        judge_width(payload)


def test_streamlit_quick_example_runs_without_exception():
    streamlit_testing = pytest.importorskip("streamlit.testing.v1")
    app_path = str(Path(__file__).resolve().parents[2] / "apps" / "measurement_app.py")
    app = streamlit_testing.AppTest.from_file(app_path).run(timeout=20)
    assert not app.exception
    app.button[0].click().run(timeout=20)
    assert not app.exception
    assert any(metric.value == "undetermined" for metric in app.metric)
