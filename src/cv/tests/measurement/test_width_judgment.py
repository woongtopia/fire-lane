from __future__ import annotations

import json
from pathlib import Path

import pytest

import cv.measurement.core as measurement_core
from cv.measurement import WidthJudgmentError, judge_width

EXPECTED_TIMING_STAGES = [
    "input_validation",
    "coordinate_projection",
    "obstacle_projection",
    "cross_section_sampling",
    "width_calculation",
    "result_assembly",
]


def _assert_timing_shape(timing, expected_statuses):
    assert timing["unit"] == "s"
    assert timing["clock"] == "monotonic"
    assert isinstance(timing["total_s"], float)
    assert timing["total_s"] >= 0.0
    assert timing["total_s"] == round(timing["total_s"], 3)
    assert [stage["name"] for stage in timing["stages"]] == EXPECTED_TIMING_STAGES
    assert [stage["status"] for stage in timing["stages"]] == expected_statuses
    for stage in timing["stages"]:
        assert stage["category"] == "processing"
        assert isinstance(stage["duration_s"], float)
        assert stage["duration_s"] >= 0.0
        assert stage["duration_s"] == round(stage["duration_s"], 3)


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
    _assert_timing_shape(result["timing"], ["success"] * 6)
    json.dumps(result["timing"])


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


def test_registered_static_footprint_needs_no_detector_metadata():
    payload = _payload(required_width=3.0)
    payload["objects"] = [{
        "object_id": "pole-1",
        "object_type": "utility_pole",
        "category": "hard",
        "geometry_source": "registered_static",
        "ground_footprint_ground": [[0.0, 4.0], [1.2, 4.0], [1.2, 6.0], [0.0, 6.0]],
    }]
    result = judge_width(payload)
    assert result["minimum_passable_width_m"] == pytest.approx(2.8)
    assert result["minimum_passable_width_hard_m"] == pytest.approx(2.8)
    assert result["status"] == "blocked"
    assert result["accepted_objects"][0]["geometry_source"] == "registered_static"


def test_hard_width_excludes_vehicle_but_includes_registered_pole():
    payload = _payload(required_width=None)
    payload["objects"] = [
        {
            "object_id": "pole-1",
            "object_type": "utility_pole",
            "category": "hard",
            "geometry_source": "registered_static",
            "ground_footprint_ground": [[0.0, 4.0], [0.5, 4.0], [0.5, 6.0], [0.0, 6.0]],
        },
        _obstacle("car-1", 0.5, 1.5, y=5.0),
    ]
    result = judge_width(payload)
    assert result["minimum_passable_width_m"] == pytest.approx(2.5)
    assert result["minimum_passable_width_hard_m"] == pytest.approx(3.5)
    assert result["maximum_occupied_width_m"] == pytest.approx(1.5)


def test_low_input_quality_calculates_width_but_does_not_decide():
    payload = _payload(required_width=3.0)
    payload["quality_status"] = "low"
    payload["quality_reason_codes"] = ["camera_pose_unverified"]
    result = judge_width(payload)
    assert result["minimum_passable_width_m"] == pytest.approx(4.0)
    assert result["status"] == "undetermined"
    assert result["can_pass"] is None
    assert result["reason_code"] == "input_quality_low"
    assert result["quality_reason_codes"] == ["camera_pose_unverified"]


def test_overlapping_occupancy_is_counted_once():
    payload = _payload(required_width=None)
    payload["objects"] = [
        _obstacle("first", 0.0, 1.0),
        _obstacle("second", 0.5, 1.5),
    ]
    result = judge_width(payload)
    assert result["maximum_occupied_width_m"] == pytest.approx(1.5)


def test_zero_area_static_footprint_is_rejected():
    payload = _payload(required_width=None)
    payload["objects"] = [{
        "object_id": "invalid-fence",
        "object_type": "fence",
        "category": "hard",
        "geometry_source": "registered_static",
        "ground_footprint_ground": [[0.0, 1.0], [0.0, 2.0], [0.0, 3.0]],
    }]
    with pytest.raises(WidthJudgmentError):
        judge_width(payload)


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


def test_slanted_obstacle_internal_bottleneck_is_sampled():
    payload = _payload(required_width=None)
    payload["objects"] = [
        {
            "object_id": "slanted-barrier",
            "object_type": "barrier",
            "category": "hard",
            "geometry_source": "registered_static",
            "ground_footprint_ground": [
                [3.8, 0.0],
                [4.0, 0.0],
                [0.2, 0.5],
                [0.0, 0.5],
            ],
        }
    ]

    result = judge_width(payload)

    assert result["minimum_section_station_m"] == pytest.approx(0.25)
    assert result["minimum_passable_width_m"] == pytest.approx(1.9)
    assert result["minimum_passable_width_hard_m"] == pytest.approx(1.9)


def test_invalid_unit_is_rejected():
    payload = _payload()
    payload["coordinate_unit"] = "cm"
    with pytest.raises(WidthJudgmentError) as exc_info:
        judge_width(payload)
    _assert_timing_shape(
        exc_info.value.timing,
        ["failed", "skipped", "skipped", "skipped", "skipped", "skipped"],
    )


def test_interrupted_measurement_records_aborted_and_skipped(monkeypatch):
    def abort(_data):
        raise KeyboardInterrupt

    monkeypatch.setattr(measurement_core, "_road_axes", abort)
    with pytest.raises(KeyboardInterrupt) as exc_info:
        judge_width(_payload())
    _assert_timing_shape(
        exc_info.value.timing,
        ["success", "aborted", "skipped", "skipped", "skipped", "skipped"],
    )


def test_streamlit_example_renders_measurement_outputs_without_exception():
    streamlit_testing = pytest.importorskip("streamlit.testing.v1")
    app_path = str(Path(__file__).resolve().parents[2] / "apps" / "measurement_app.py")
    app = streamlit_testing.AppTest.from_file(app_path).run(timeout=20)
    assert not app.exception
    app.button[0].click().run(timeout=20)
    assert not app.exception
    metrics = {metric.label: metric.value for metric in app.metric}
    assert metrics["전체 장애물 기준 최소 유효 폭"] == "2.600 m"
    assert metrics["고정 장애물 기준 최소 폭"] == "3.650 m"
    assert metrics["최소 폭 위치"] == "5.000 m"
    assert metrics["품질 상태"] == "ok"
    assert metrics["전체 실행 시간"].endswith(" 초")
    assert len(app.get("download_button")) == 2


def test_streamlit_failed_measurement_displays_failure_timing():
    streamlit_testing = pytest.importorskip("streamlit.testing.v1")
    app_path = str(Path(__file__).resolve().parents[2] / "apps" / "measurement_app.py")
    app = streamlit_testing.AppTest.from_file(app_path).run(timeout=20)
    invalid = _payload(required_width=None)
    invalid["coordinate_unit"] = "pixel"
    app.text_area[0].set_value(json.dumps(invalid)).run(timeout=20)
    app.button(key="calculate_width").click().run(timeout=20)
    assert not app.exception
    assert any(metric.label == "전체 실행 시간" for metric in app.metric)
    assert any("측정 실패" in item.value for item in app.error)


def test_streamlit_rejects_decision_threshold():
    streamlit_testing = pytest.importorskip("streamlit.testing.v1")
    app_path = str(Path(__file__).resolve().parents[2] / "apps" / "measurement_app.py")
    app = streamlit_testing.AppTest.from_file(app_path).run(timeout=20)
    app.text_area[0].set_value(json.dumps(_payload(required_width=3.0))).run(timeout=20)
    assert not app.exception
    assert not app.metric
    assert any("required_width" in item.value for item in app.error)


def test_streamlit_input_change_hides_previous_measurement():
    streamlit_testing = pytest.importorskip("streamlit.testing.v1")
    app_path = str(Path(__file__).resolve().parents[2] / "apps" / "measurement_app.py")
    app = streamlit_testing.AppTest.from_file(app_path).run(timeout=20)
    app.button(key="calculate_width").click().run(timeout=20)
    assert app.metric
    changed = _payload(required_width=None)
    changed["right_boundary_ground"] = [[5.0, 0.0], [5.0, 10.0]]
    app.text_area[0].set_value(json.dumps(changed)).run(timeout=20)
    assert not app.exception
    assert not app.metric
