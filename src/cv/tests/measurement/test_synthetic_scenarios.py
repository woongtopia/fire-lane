from copy import deepcopy

import pytest

from cv.measurement import WidthJudgmentError, judge_width
from cv.measurement.synthetic import build_scenarios, evaluate_scenarios


@pytest.mark.parametrize("case", build_scenarios(), ids=lambda case: case.scenario_id)
def test_synthetic_expected_width_status_and_reason(case):
    result = judge_width(case.payload)
    assert result["minimum_passable_width_m"] == pytest.approx(case.expected_width_m, abs=1e-8)
    assert result["status"] == case.expected_status
    assert result["can_pass"] is {"pass": True, "blocked": False, "undetermined": None}[case.expected_status]
    assert result["reason_code"] == case.expected_reason_code
    assert all(0 <= section["passable_width_m"] <= section["road_width_m"] + 1e-8
               for section in result["sections"])


def test_catalog_results_all_match():
    rows = evaluate_scenarios()
    assert len(rows) == 17
    assert all(row["matched"] for row in rows)


def test_bounding_box_change_cannot_change_ground_width():
    payload = build_scenarios()[4].payload
    expected = judge_width(payload)
    payload["objects"][0]["bbox_px"] = [0, 0, 9999, 9999]
    payload["objects"][0]["ground_contact_px"] = {"left": [0, 9999], "right": [9999, 9999]}
    actual = judge_width(payload)
    expected.pop("timing")
    actual.pop("timing")
    assert actual == expected


def test_core_does_not_mutate_input():
    for case in build_scenarios():
        original = deepcopy(case.payload)
        judge_width(case.payload)
        assert case.payload == original


@pytest.mark.parametrize("field,value", [
    ("left_boundary_ground", []),
    ("right_boundary_ground", [[4, 20], [4, 30]]),
    ("left_boundary_ground", [[0, 0], [float("nan"), 10]]),
    ("coordinate_unit", "pixel"),
])
def test_invalid_geometry_is_input_error_not_blocked_or_pass(field, value):
    payload = build_scenarios()[0].payload
    payload[field] = value
    with pytest.raises(WidthJudgmentError):
        judge_width(payload)
