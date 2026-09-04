from __future__ import annotations

import math
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any

from .models import Point, WidthJudgmentError, WidthJudgmentInput

EPSILON = 1e-9


@dataclass(frozen=True)
class _ProjectedObstacle:
    object_id: str
    object_type: str
    category: str
    confidence: float
    station: float
    lateral_interval: tuple[float, float]


def _unit_scale_to_m(unit: str) -> float:
    return 1.0 if unit == "m" else 0.001


def _unit_vector(vector: Point) -> Point:
    length = math.hypot(*vector)
    if length <= EPSILON:
        raise WidthJudgmentError("Road direction cannot be determined from zero-length boundaries.")
    return vector[0] / length, vector[1] / length


def _road_axes(data: WidthJudgmentInput) -> tuple[Point, Point]:
    if data.bearing_deg is not None:
        radians = math.radians(data.bearing_deg)
        direction = (math.sin(radians), math.cos(radians))
    else:
        left = _unit_vector(
            (
                data.left_boundary[-1][0] - data.left_boundary[0][0],
                data.left_boundary[-1][1] - data.left_boundary[0][1],
            )
        )
        right = _unit_vector(
            (
                data.right_boundary[-1][0] - data.right_boundary[0][0],
                data.right_boundary[-1][1] - data.right_boundary[0][1],
            )
        )
        if left[0] * right[0] + left[1] * right[1] < 0:
            right = (-right[0], -right[1])
        direction = _unit_vector((left[0] + right[0], left[1] + right[1]))
    lateral = (-direction[1], direction[0])
    return direction, lateral


def _project(point: Point, direction: Point, lateral: Point, scale: float) -> Point:
    x, y = point[0] * scale, point[1] * scale
    return x * lateral[0] + y * lateral[1], x * direction[0] + y * direction[1]


def _polyline_intersections_at_station(polyline: tuple[Point, ...], station: float) -> list[float]:
    intersections: list[float] = []
    for start, end in zip(polyline, polyline[1:], strict=False):
        u1, v1 = start
        u2, v2 = end
        low, high = sorted((v1, v2))
        if station < low - EPSILON or station > high + EPSILON:
            continue
        if abs(v2 - v1) <= EPSILON:
            if abs(station - v1) <= EPSILON:
                intersections.extend((u1, u2))
            continue
        ratio = (station - v1) / (v2 - v1)
        if -EPSILON <= ratio <= 1.0 + EPSILON:
            intersections.append(u1 + ratio * (u2 - u1))

    unique: list[float] = []
    for value in sorted(intersections):
        if not unique or abs(value - unique[-1]) > EPSILON:
            unique.append(value)
    return unique


def _single_boundary_intersection(polyline: tuple[Point, ...], station: float, name: str) -> float:
    intersections = _polyline_intersections_at_station(polyline, station)
    if not intersections:
        raise WidthJudgmentError(f"{name} does not intersect cross-section station {station:.6f} m.")
    if len(intersections) > 1:
        raise WidthJudgmentError(
            f"{name} intersects one cross-section more than once; self-folding boundaries are unsupported."
        )
    return intersections[0]


def _merge_intervals(intervals: Iterable[tuple[float, float]]) -> list[tuple[float, float]]:
    merged: list[list[float]] = []
    for start, end in sorted((min(a, b), max(a, b)) for a, b in intervals):
        if not merged or start > merged[-1][1] + EPSILON:
            merged.append([start, end])
        else:
            merged[-1][1] = max(merged[-1][1], end)
    return [(item[0], item[1]) for item in merged]


def _longest_free_span(
    road_interval: tuple[float, float], blocked: Iterable[tuple[float, float]]
) -> tuple[float, tuple[float, float], list[tuple[float, float]]]:
    road_start, road_end = sorted(road_interval)
    clipped = [
        (max(road_start, min(a, b)), min(road_end, max(a, b)))
        for a, b in blocked
        if max(a, b) >= road_start and min(a, b) <= road_end
    ]
    merged = _merge_intervals((a, b) for a, b in clipped if b >= a)
    candidates: list[tuple[float, float]] = []
    cursor = road_start
    for start, end in merged:
        if start > cursor:
            candidates.append((cursor, start))
        cursor = max(cursor, end)
    if cursor < road_end:
        candidates.append((cursor, road_end))
    if not candidates:
        return 0.0, (road_start, road_start), merged
    best = max(candidates, key=lambda interval: interval[1] - interval[0])
    return best[1] - best[0], best, merged


def _sample_stations(
    start: float,
    end: float,
    interval: float,
    boundary_stations: Iterable[float],
    obstacle_stations: Iterable[float],
) -> list[float]:
    stations = {start, end}
    count = int(math.floor((end - start) / interval))
    stations.update(start + index * interval for index in range(1, count + 1))
    stations.update(value for value in boundary_stations if start <= value <= end)
    stations.update(value for value in obstacle_stations if start <= value <= end)
    return sorted(stations)


def judge_width(payload: dict[str, Any] | WidthJudgmentInput) -> dict[str, Any]:
    """Calculate the narrowest continuous ground clearance and compare it to config.

    Pixel bounding boxes are validated and returned only as detector metadata. Geometry
    uses only Homography-converted ground boundaries and lower left/right contact points.
    """

    data = payload if isinstance(payload, WidthJudgmentInput) else WidthJudgmentInput.from_dict(payload)
    scale = _unit_scale_to_m(data.coordinate_unit)
    direction, lateral = _road_axes(data)
    left = tuple(_project(point, direction, lateral, scale) for point in data.left_boundary)
    right = tuple(_project(point, direction, lateral, scale) for point in data.right_boundary)

    start = max(min(point[1] for point in left), min(point[1] for point in right))
    end = min(max(point[1] for point in left), max(point[1] for point in right))
    if end - start <= EPSILON:
        raise WidthJudgmentError("Left and right road boundaries have no shared longitudinal range.")

    accepted: list[_ProjectedObstacle] = []
    ignored: list[dict[str, Any]] = []
    for obstacle in data.objects:
        if obstacle.confidence < data.config.min_detection_confidence:
            ignored.append(
                {
                    "object_id": obstacle.object_id,
                    "reason_code": "below_confidence_threshold",
                    "confidence": obstacle.confidence,
                }
            )
            continue
        contact_left = _project(obstacle.ground_contact[0], direction, lateral, scale)
        contact_right = _project(obstacle.ground_contact[1], direction, lateral, scale)
        station = (contact_left[1] + contact_right[1]) / 2.0
        if station < start - EPSILON or station > end + EPSILON:
            ignored.append(
                {"object_id": obstacle.object_id, "reason_code": "outside_boundary_range"}
            )
            continue
        accepted.append(
            _ProjectedObstacle(
                obstacle.object_id,
                obstacle.object_type,
                obstacle.category,
                obstacle.confidence,
                station,
                tuple(sorted((contact_left[0], contact_right[0]))),
            )
        )

    stations = _sample_stations(
        start,
        end,
        data.config.section_interval * scale,
        [point[1] for point in left] + [point[1] for point in right],
        [item.station for item in accepted],
    )
    sections: list[dict[str, Any]] = []
    for station in stations:
        left_u = _single_boundary_intersection(left, station, "left_boundary_ground")
        right_u = _single_boundary_intersection(right, station, "right_boundary_ground")
        road = tuple(sorted((left_u, right_u)))
        active = [
            item
            for item in accepted
            if abs(item.station - station) <= data.config.station_merge_tolerance * scale + EPSILON
        ]
        free_width, free_interval, blocked = _longest_free_span(
            road, [item.lateral_interval for item in active]
        )
        sections.append(
            {
                "station_m": station,
                "road_interval_m": list(road),
                "road_width_m": road[1] - road[0],
                "blocked_intervals_m": [list(item) for item in blocked],
                "active_object_ids": [item.object_id for item in active],
                "longest_free_interval_m": list(free_interval),
                "passable_width_m": free_width,
            }
        )

    narrowest = min(sections, key=lambda item: item["passable_width_m"])
    required_m = None if data.config.required_width is None else data.config.required_width * scale
    if required_m is None:
        status = "undetermined"
        can_pass = None
        reason_code = "required_width_not_configured"
        reason = "Required passage width is not configured, so passability was not decided."
    elif narrowest["passable_width_m"] + EPSILON >= required_m:
        status = "pass"
        can_pass = True
        reason_code = "minimum_width_meets_requirement"
        reason = "The narrowest continuous free span meets the configured width."
    else:
        status = "blocked"
        can_pass = False
        reason_code = "minimum_width_below_requirement"
        reason = "The narrowest continuous free span is below the configured width."

    return {
        "status": status,
        "can_pass": can_pass,
        "reason_code": reason_code,
        "reason": reason,
        "coordinate_unit_received": data.coordinate_unit,
        "output_unit": "m",
        "minimum_passable_width_m": narrowest["passable_width_m"],
        "minimum_section_station_m": narrowest["station_m"],
        "required_width_m": required_m,
        "narrowest_section": narrowest,
        "sections": sections,
        "accepted_objects": [
            {
                "object_id": item.object_id,
                "object_type": item.object_type,
                "category": item.category,
                "confidence": item.confidence,
                "station_m": item.station,
                "occupied_interval_m": list(item.lateral_interval),
            }
            for item in accepted
        ],
        "ignored_objects": ignored,
        "metadata": {
            "calib_id": data.calib_id,
            "h_id": data.h_id,
            "params_ver": data.config.params_ver,
            "section_interval_m": data.config.section_interval * scale,
            "min_detection_confidence": data.config.min_detection_confidence,
            "station_merge_tolerance_m": data.config.station_merge_tolerance * scale,
            "geometry_source": "ground_boundaries_and_bottom_contact_points_only",
        },
    }
