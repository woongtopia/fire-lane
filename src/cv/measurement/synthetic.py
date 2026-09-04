"""Synthetic fixtures only: no real detections, calibration, or legal width standard."""
from __future__ import annotations

import math
from copy import deepcopy
from dataclasses import dataclass
from typing import Any

from .core import judge_width


@dataclass(frozen=True)
class SyntheticScenario:
    scenario_id: str
    title: str
    description: str
    payload: dict[str, Any]
    expected_width_m: float
    expected_status: str

    @property
    def expected_reason_code(self) -> str:
        return {
            "pass": "minimum_width_meets_requirement",
            "blocked": "minimum_width_below_requirement",
            "undetermined": "required_width_not_configured",
        }[self.expected_status]


def _road() -> dict[str, Any]:
    return {
        "coordinate_unit": "m",
        "calib_id": "test-synthetic-no-calibration",
        "h_id": "test-synthetic-no-homography",
        "bearing_deg": 0.0,
        "left_boundary_ground": [[0.0, 0.0], [0.0, 10.0]],
        "right_boundary_ground": [[4.0, 0.0], [4.0, 10.0]],
        "objects": [],
        "config": {
            "required_width": 3.0,  # Synthetic comparison value, NOT an operational default.
            "section_interval": 0.5,
            "min_detection_confidence": 0.5,
            "station_merge_tolerance": 0.0,
            "params_ver": "test-synthetic-v1",
        },
    }


def _object(index: int, left: float, right: float, station: float = 5.0) -> dict[str, Any]:
    return {
        "object_id": f"synthetic-object-{index}",
        "object_type": "car" if index == 1 else "barrier",
        "category": "vehicle" if index == 1 else "hard",
        "bbox_px": [100.0, 100.0, 300.0, 400.0],
        "confidence": 0.95,
        "ground_contact_px": {"left": [120.0, 400.0], "right": [280.0, 400.0]},
        "ground_contact_ground": {"left": [left, station], "right": [right, station]},
    }


def build_scenarios() -> list[SyntheticScenario]:
    """Return independent, editable payloads and manually derived expected results."""
    cases = [
        ("clear", "장애물 없음 · 가능", [], 4.0, "pass", "4m 도로 전체가 비어 있다."),
        ("side_pass", "측면 장애물 · 가능", [(0.0, 0.8, 5.0)], 3.2, "pass", "4 - 0.8 = 3.2m."),
        ("equal", "기준과 동일 · 가능", [(0.0, 1.0, 5.0)], 3.0, "pass", "3m와 같은 폭은 >= 비교로 통과한다."),
        ("just_below", "기준보다 1cm 부족 · 불가능", [(0.0, 1.01, 5.0)], 2.99, "blocked", "4 - 1.01 = 2.99m."),
        ("side_blocked", "측면 장애물 · 불가능", [(0.0, 1.4, 5.0)], 2.6, "blocked", "4 - 1.4 = 2.6m."),
        ("central", "중앙 장애물 · 빈 공간 합산 금지", [(1.5, 2.5, 5.0)], 1.5, "blocked", "좌우 1.5m를 더한 3m가 아니라 max(1.5, 1.5)m."),
        ("split", "장애물 두 개 · 연속 공간 선택", [(0.5, 1.5, 5.0), (2.5, 3.5, 5.0)], 1.0, "blocked", "빈 구간 0.5, 1.0, 0.5m 중 최댓값은 1m."),
        ("overlap", "겹친 장애물 · 중복 차감 금지", [(0.0, 1.0, 5.0), (0.5, 1.5, 5.0)], 2.5, "blocked", "점유 합집합 [0, 1.5]m를 한 번만 차감한다."),
        ("full_block", "도로 전체 차단", [(0.0, 4.0, 5.0)], 0.0, "blocked", "남은 연속 공간은 0m."),
        ("partial_outside", "도로 밖 일부 걸침", [(-1.0, 0.5, 5.0)], 3.5, "pass", "도로 안 점유 [0, 0.5]m만 반영한다."),
        ("outside", "도로 밖 장애물", [(5.0, 6.0, 5.0)], 4.0, "pass", "도로 [0, 4]m와 점유 구간이 겹치지 않는다."),
        ("separate_stations", "서로 다른 종방향 위치", [(0.0, 1.0, 2.0), (3.0, 4.0, 8.0)], 3.0, "pass", "각 횡단면의 폭은 3m이며 서로 다른 위치를 합치지 않는다."),
        ("off_grid", "샘플 간격 사이 장애물", [(0.0, 1.4, 5.25)], 2.6, "blocked", "0.5m 정규 간격 외의 Y=5.25m도 측정한다."),
    ]
    scenarios = []
    for scenario_id, title, intervals, width, status, description in cases:
        payload = _road()
        payload["objects"] = [_object(index, *interval) for index, interval in enumerate(intervals, 1)]
        scenarios.append(SyntheticScenario(scenario_id, title, description, payload, width, status))

    narrowing = _road()
    narrowing["right_boundary_ground"] = [[4.0, 0.0], [2.5, 5.25], [4.0, 10.0]]
    scenarios.append(SyntheticScenario("narrowing", "도로 경계 협소 지점", "경계 꼭짓점 Y=5.25m에서 폭 2.5m.", narrowing, 2.5, "blocked"))

    mm = deepcopy(scenarios[4].payload)
    mm["coordinate_unit"] = "mm"
    for key in ("left_boundary_ground", "right_boundary_ground"):
        mm[key] = [[x * 1000, y * 1000] for x, y in mm[key]]
    for obstacle in mm["objects"]:
        for side, (x, y) in obstacle["ground_contact_ground"].items():
            obstacle["ground_contact_ground"][side] = [x * 1000, y * 1000]
    for key in ("required_width", "section_interval", "station_merge_tolerance"):
        mm["config"][key] *= 1000
    scenarios.append(SyntheticScenario("millimeters", "mm 입력 동일 결과", "4000 - 1400 = 2600mm를 2.6m로 출력한다.", mm, 2.6, "blocked"))

    rotated = deepcopy(scenarios[1].payload)
    angle = math.radians(37.0)

    def transform(point: list[float]) -> list[float]:
        x, y = point
        return [100 + x * math.cos(angle) + y * math.sin(angle),
                200 - x * math.sin(angle) + y * math.cos(angle)]

    rotated["bearing_deg"] = 37.0
    for key in ("left_boundary_ground", "right_boundary_ground"):
        rotated[key] = [transform(point) for point in rotated[key]]
    for obstacle in rotated["objects"]:
        obstacle["ground_contact_ground"] = {
            side: transform(point) for side, point in obstacle["ground_contact_ground"].items()
        }
    scenarios.append(SyntheticScenario("rotated", "회전·평행이동된 도로", "37도 회전 및 평행이동해도 폭은 3.2m.", rotated, 3.2, "pass"))

    unknown = deepcopy(scenarios[4].payload)
    unknown["config"]["required_width"] = None
    scenarios.append(SyntheticScenario("unconfigured", "기준 폭 없음 · 판단 불가", "폭 2.6m는 계산하되 기준이 없으므로 can_pass=null.", unknown, 2.6, "undetermined"))
    return scenarios


def evaluate_scenarios() -> list[dict[str, Any]]:
    """Execute every fixture; do not turn an unexpected exception into a success."""
    rows = []
    for case in build_scenarios():
        result = judge_width(case.payload)
        matched = (
            math.isclose(result["minimum_passable_width_m"], case.expected_width_m, rel_tol=0, abs_tol=1e-8)
            and result["status"] == case.expected_status
            and result["can_pass"] is {"pass": True, "blocked": False, "undetermined": None}[case.expected_status]
            and result["reason_code"] == case.expected_reason_code
        )
        rows.append({
            "scenario_id": case.scenario_id,
            "title": case.title,
            "expected_width_m": case.expected_width_m,
            "actual_width_m": result["minimum_passable_width_m"],
            "expected_status": case.expected_status,
            "actual_status": result["status"],
            "can_pass": result["can_pass"],
            "reason_code": result["reason_code"],
            "matched": matched,
        })
    return rows
