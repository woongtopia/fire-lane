from __future__ import annotations

import logging
import math
from collections.abc import Iterable
from dataclasses import dataclass
from itertools import combinations
from typing import Any

from cv.timing import (
    StageTiming,
    TimingCategory,
    TimingReport,
    TimingStatus,
    elapsed_ms,
    monotonic_ns,
)

from .models import Point, WidthJudgmentError, WidthJudgmentInput

EPSILON = 1e-9
LOGGER = logging.getLogger(__name__)

TIMING_STAGES = (
    ("input_validation", "processing"),
    ("coordinate_projection", "processing"),
    ("obstacle_projection", "processing"),
    ("cross_section_sampling", "processing"),
    ("width_calculation", "processing"),
    ("result_assembly", "processing"),
)


class _TimingRecorder:
    def __init__(self) -> None:
        self.started_ns = monotonic_ns()
        self.records: dict[str, StageTiming] = {}
        self.current: tuple[str, TimingCategory, int] | None = None

    def begin(self, name: str, category: TimingCategory) -> None:
        self.current = (name, category, monotonic_ns())

    def finish(self, status: TimingStatus = "success") -> None:
        if self.current is None:
            return
        name, category, started_ns = self.current
        self.record(name, category, status, elapsed_ms(started_ns))
        self.current = None

    def finish_interrupted(self, status: TimingStatus) -> None:
        self.finish(status)

    def record(
        self,
        name: str,
        category: TimingCategory,
        status: TimingStatus,
        duration_ms: float,
    ) -> None:
        self.records[name] = StageTiming(name, category, status, duration_ms)

    def skip_remaining(self) -> None:
        for name, category in TIMING_STAGES:
            if name not in self.records:
                self.record(name, category, "skipped", 0.0)

    def to_dict(self) -> dict[str, Any]:
        stages = tuple(
            self.records[name] for name, _ in TIMING_STAGES if name in self.records
        )
        return TimingReport(total_ms=elapsed_ms(self.started_ns), stages=stages).to_dict()


@dataclass(frozen=True)
class _ProjectedObstacle:
    object_id: str
    object_type: str
    category: str
    confidence: float
    geometry_source: str
    contact_station: float | None
    contact_interval: tuple[float, float] | None
    footprint: tuple[Point, ...] | None


def _obstacle_interval_at_station(
    obstacle: _ProjectedObstacle, station: float, merge_tolerance: float
) -> tuple[float, float] | None:
    if obstacle.contact_station is not None and obstacle.contact_interval is not None:
        if abs(obstacle.contact_station - station) <= merge_tolerance + EPSILON:
            return obstacle.contact_interval
        return None
    if obstacle.footprint is None:
        return None
    stations = [point[1] for point in obstacle.footprint]
    if station < min(stations) - EPSILON or station > max(stations) + EPSILON:
        return None
    intersections = _polyline_intersections_at_station(
        obstacle.footprint + (obstacle.footprint[0],), station
    )
    if not intersections:
        return None
    return min(intersections), max(intersections)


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


def _section_intervals(
    left: tuple[Point, ...],
    right: tuple[Point, ...],
    obstacles: Iterable[_ProjectedObstacle],
    station: float,
    merge_tolerance: float,
) -> tuple[tuple[float, float], list[tuple[_ProjectedObstacle, tuple[float, float]]]]:
    left_u = _single_boundary_intersection(left, station, "left_boundary_ground")
    right_u = _single_boundary_intersection(right, station, "right_boundary_ground")
    road = tuple(sorted((left_u, right_u)))
    active = [
        (item, interval)
        for item in obstacles
        if (interval := _obstacle_interval_at_station(item, station, merge_tolerance))
        is not None
    ]
    return road, active


def _merge_intervals(intervals: Iterable[tuple[float, float]]) -> list[tuple[float, float]]:
    merged: list[list[float]] = []
    for start, end in sorted((min(a, b), max(a, b)) for a, b in intervals):
        if not merged or start > merged[-1][1] + EPSILON:
            merged.append([start, end])
        else:
            merged[-1][1] = max(merged[-1][1], end)
    return [(item[0], item[1]) for item in merged]


def _free_spans(
    road_interval: tuple[float, float], blocked: Iterable[tuple[float, float]]
) -> tuple[list[tuple[float, float]], list[tuple[float, float]]]:
    road_start, road_end = sorted(road_interval)
    clipped = [
        (max(road_start, min(a, b)), min(road_end, max(a, b)))
        for a, b in blocked
        if max(a, b) >= road_start and min(a, b) <= road_end
    ]
    merged = _merge_intervals((a, b) for a, b in clipped if b >= a)
    spans: list[tuple[float, float]] = []
    cursor = road_start
    for start, end in merged:
        if start > cursor:
            spans.append((cursor, start))
        cursor = max(cursor, end)
    if cursor < road_end:
        spans.append((cursor, road_end))
    return spans, merged


def _longest_free_span(
    road_interval: tuple[float, float], blocked: Iterable[tuple[float, float]]
) -> tuple[float, tuple[float, float], list[tuple[float, float]]]:
    road_start = min(road_interval)
    candidates, merged = _free_spans(road_interval, blocked)
    if not candidates:
        return 0.0, (road_start, road_start), merged
    best = max(candidates, key=lambda interval: interval[1] - interval[0])
    return best[1] - best[0], best, merged


def _linear_crossing_station(
    station_start: float,
    station_end: float,
    first_start: float,
    first_end: float,
    second_start: float,
    second_end: float,
) -> float | None:
    difference_start = first_start - second_start
    difference_end = first_end - second_end
    denominator = difference_end - difference_start
    if abs(denominator) <= EPSILON:
        return None
    ratio = -difference_start / denominator
    if EPSILON < ratio < 1.0 - EPSILON:
        return station_start + ratio * (station_end - station_start)
    return None


def _probe_stations(start: float, end: float) -> tuple[float, float]:
    margin = (end - start) * 1e-6
    return start + margin, end - margin


def _trajectory_values(
    left: tuple[Point, ...],
    right: tuple[Point, ...],
    obstacles: tuple[_ProjectedObstacle, ...],
    station: float,
    merge_tolerance: float,
) -> dict[str, float]:
    road, _ = _section_intervals(left, right, obstacles, station, merge_tolerance)
    values = {"road_start": road[0], "road_end": road[1]}
    for index, obstacle in enumerate(obstacles):
        interval = _obstacle_interval_at_station(obstacle, station, merge_tolerance)
        if interval is None:
            continue
        start, end = sorted(interval)
        values[f"obstacle_{index}_start"] = start
        values[f"obstacle_{index}_end"] = end
    return values


def _critical_stations(
    base_stations: Iterable[float],
    left: tuple[Point, ...],
    right: tuple[Point, ...],
    obstacles: tuple[_ProjectedObstacle, ...],
    merge_tolerance: float,
) -> list[float]:
    """Add internal breakpoints where linear free-span candidates can exchange rank."""
    refined = set(base_stations)
    ordered_base = sorted(refined)

    # First split where road/obstacle interval endpoints cross. Within each resulting
    # interval their lateral ordering, clipping, and overlap topology stay fixed.
    for start, end in zip(ordered_base, ordered_base[1:], strict=False):
        if end - start <= EPSILON:
            continue
        probe_start, probe_end = _probe_stations(start, end)
        values_start = _trajectory_values(
            left, right, obstacles, probe_start, merge_tolerance
        )
        values_end = _trajectory_values(left, right, obstacles, probe_end, merge_tolerance)
        common_names = sorted(values_start.keys() & values_end.keys())
        for first, second in combinations(common_names, 2):
            crossing = _linear_crossing_station(
                probe_start,
                probe_end,
                values_start[first],
                values_end[first],
                values_start[second],
                values_end[second],
            )
            if crossing is not None:
                refined.add(crossing)

    critical = set(refined)
    ordered_refined = sorted(refined)
    for start, end in zip(ordered_refined, ordered_refined[1:], strict=False):
        if end - start <= EPSILON:
            continue
        probe_start, probe_end = _probe_stations(start, end)
        road_start, active_start = _section_intervals(
            left, right, obstacles, probe_start, merge_tolerance
        )
        road_end, active_end = _section_intervals(
            left, right, obstacles, probe_end, merge_tolerance
        )
        for hard_only in (False, True):
            blocked_start = [
                interval
                for item, interval in active_start
                if not hard_only or item.category == "hard"
            ]
            blocked_end = [
                interval
                for item, interval in active_end
                if not hard_only or item.category == "hard"
            ]
            spans_start, _ = _free_spans(road_start, blocked_start)
            spans_end, _ = _free_spans(road_end, blocked_end)
            if len(spans_start) != len(spans_end):
                critical.add((start + end) / 2.0)
                continue
            widths_start = [span_end - span_start for span_start, span_end in spans_start]
            widths_end = [span_end - span_start for span_start, span_end in spans_end]
            for first, second in combinations(range(len(widths_start)), 2):
                crossing = _linear_crossing_station(
                    probe_start,
                    probe_end,
                    widths_start[first],
                    widths_end[first],
                    widths_start[second],
                    widths_end[second],
                )
                if crossing is not None:
                    critical.add(crossing)
    return sorted(critical)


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


def _judge_width_impl(
    payload: dict[str, Any] | WidthJudgmentInput,
    timer: _TimingRecorder,
) -> dict[str, Any]:
    """Calculate the narrowest continuous ground clearance and compare it to config.

    Pixel bounding boxes are validated and returned only as detector metadata. Geometry
    uses only Homography-converted ground boundaries and lower left/right contact points.
    """

    timer.begin("input_validation", "processing")
    data = payload if isinstance(payload, WidthJudgmentInput) else WidthJudgmentInput.from_dict(payload)
    timer.finish()

    timer.begin("coordinate_projection", "processing")
    scale = _unit_scale_to_m(data.coordinate_unit)
    direction, lateral = _road_axes(data)
    left = tuple(_project(point, direction, lateral, scale) for point in data.left_boundary)
    right = tuple(_project(point, direction, lateral, scale) for point in data.right_boundary)

    start = max(min(point[1] for point in left), min(point[1] for point in right))
    end = min(max(point[1] for point in left), max(point[1] for point in right))
    if end - start <= EPSILON:
        raise WidthJudgmentError("Left and right road boundaries have no shared longitudinal range.")
    timer.finish()

    timer.begin("obstacle_projection", "processing")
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
        contact_station = None
        contact_interval = None
        footprint = None
        if obstacle.ground_contact is not None:
            contact_left = _project(obstacle.ground_contact[0], direction, lateral, scale)
            contact_right = _project(obstacle.ground_contact[1], direction, lateral, scale)
            contact_station = (contact_left[1] + contact_right[1]) / 2.0
            contact_interval = tuple(sorted((contact_left[0], contact_right[0])))
            obstacle_start = obstacle_end = contact_station
        else:
            assert obstacle.ground_footprint is not None
            footprint = tuple(
                _project(point, direction, lateral, scale) for point in obstacle.ground_footprint
            )
            obstacle_start = min(point[1] for point in footprint)
            obstacle_end = max(point[1] for point in footprint)
        if obstacle_end < start - EPSILON or obstacle_start > end + EPSILON:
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
                obstacle.geometry_source,
                contact_station,
                contact_interval,
                footprint,
            )
        )
    timer.finish()

    timer.begin("cross_section_sampling", "processing")
    merge_tolerance = data.config.station_merge_tolerance * scale
    obstacle_stations: list[float] = []
    for item in accepted:
        if item.contact_station is not None:
            obstacle_stations.extend(
                (
                    item.contact_station - merge_tolerance,
                    item.contact_station,
                    item.contact_station + merge_tolerance,
                )
            )
        else:
            obstacle_stations.extend(point[1] for point in item.footprint or ())
    stations = _sample_stations(
        start,
        end,
        data.config.section_interval * scale,
        [point[1] for point in left] + [point[1] for point in right],
        obstacle_stations,
    )
    stations = _critical_stations(
        stations,
        left,
        right,
        tuple(accepted),
        merge_tolerance,
    )
    timer.finish()

    timer.begin("width_calculation", "processing")
    sections: list[dict[str, Any]] = []
    for station in stations:
        road, active_with_intervals = _section_intervals(
            left, right, accepted, station, merge_tolerance
        )
        active = [item for item, _ in active_with_intervals]
        free_width, free_interval, blocked = _longest_free_span(
            road, [interval for _, interval in active_with_intervals]
        )
        hard_active_with_intervals = [
            (item, interval)
            for item, interval in active_with_intervals
            if item.category == "hard"
        ]
        hard_free_width, hard_free_interval, hard_blocked = _longest_free_span(
            road, [interval for _, interval in hard_active_with_intervals]
        )
        sections.append(
            {
                "station_m": station,
                "road_interval_m": list(road),
                "road_width_m": road[1] - road[0],
                "blocked_intervals_m": [list(item) for item in blocked],
                "occupied_width_m": sum(end - start for start, end in blocked),
                "active_object_ids": [item.object_id for item in active],
                "longest_free_interval_m": list(free_interval),
                "passable_width_m": free_width,
                "hard_blocked_intervals_m": [list(item) for item in hard_blocked],
                "hard_occupied_width_m": sum(end - start for start, end in hard_blocked),
                "hard_active_object_ids": [item.object_id for item, _ in hard_active_with_intervals],
                "hard_longest_free_interval_m": list(hard_free_interval),
                "hard_passable_width_m": hard_free_width,
            }
        )
    timer.finish()

    timer.begin("result_assembly", "processing")
    narrowest = min(sections, key=lambda item: item["passable_width_m"])
    hard_narrowest = min(sections, key=lambda item: item["hard_passable_width_m"])
    required_m = None if data.config.required_width is None else data.config.required_width * scale
    if data.quality_status != "ok":
        status = "undetermined"
        can_pass = None
        reason_code = f"input_quality_{data.quality_status}"
        reason = "Input ground geometry quality is not sufficient for a passage decision."
    elif required_m is None:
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

    result = {
        "status": status,
        "can_pass": can_pass,
        "reason_code": reason_code,
        "reason": reason,
        "coordinate_unit_received": data.coordinate_unit,
        "output_unit": "m",
        "quality_status": data.quality_status,
        "quality_reason_codes": list(data.quality_reason_codes),
        "minimum_road_width_m": min(item["road_width_m"] for item in sections),
        "maximum_occupied_width_m": max(item["occupied_width_m"] for item in sections),
        "minimum_passable_width_m": narrowest["passable_width_m"],
        "minimum_passable_width_hard_m": hard_narrowest["hard_passable_width_m"],
        "minimum_section_station_m": narrowest["station_m"],
        "minimum_hard_section_station_m": hard_narrowest["station_m"],
        "required_width_m": required_m,
        "narrowest_section": narrowest,
        "sections": sections,
        "accepted_objects": [
            {
                "object_id": item.object_id,
                "object_type": item.object_type,
                "category": item.category,
                "confidence": item.confidence,
                "geometry_source": item.geometry_source,
                "station_m": item.contact_station,
                "occupied_interval_m": (
                    None if item.contact_interval is None else list(item.contact_interval)
                ),
                "footprint_ground_m": (
                    None if item.footprint is None else [list(point) for point in item.footprint]
                ),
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
            "geometry_source": "ground_boundaries_with_contacts_or_registered_footprints",
            "decision_scope": "measurement_local_not_gis_verdict",
        },
    }
    timer.finish()
    return result


def judge_width(payload: dict[str, Any] | WidthJudgmentInput) -> dict[str, Any]:
    """Measure widths and include monotonic wall-clock timings in every outcome."""
    timer = _TimingRecorder()
    try:
        result = _judge_width_impl(payload, timer)
    except (KeyboardInterrupt, SystemExit, GeneratorExit) as exc:
        timer.finish_interrupted("aborted")
        timer.skip_remaining()
        timing = timer.to_dict()
        exc.timing = timing  # type: ignore[attr-defined]
        LOGGER.warning("width_measurement_aborted timing=%s", timing)
        raise
    except WidthJudgmentError as exc:
        timer.finish_interrupted("failed")
        timer.skip_remaining()
        timing = timer.to_dict()
        exc.timing = timing
        LOGGER.warning("width_measurement_failed timing=%s", timing)
        raise
    except Exception as exc:
        timer.finish_interrupted("failed")
        timer.skip_remaining()
        timing = timer.to_dict()
        LOGGER.exception("width_measurement_failed timing=%s", timing)
        raise WidthJudgmentError(
            "An unexpected width-measurement error occurred.", timing=timing
        ) from exc

    timer.skip_remaining()
    timing = timer.to_dict()
    result["timing"] = timing
    LOGGER.info("width_measurement_success timing=%s", timing)
    return result
