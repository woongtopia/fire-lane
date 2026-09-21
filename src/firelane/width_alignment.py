#!/usr/bin/env python3
"""Narrow-segment / wide-centerline alignment diagnostics.

This module deliberately stops at *candidate classification*.  It never reads,
writes, or recommends a FireLane ``verdict``.  A geometrically plausible pair
still needs a topology review before production centerlines are changed.

The public functions are small and geometry-only so the audit and review UI can
share exactly the same rules:

``normalize_road_name``
    Exact road-name comparison after Unicode/whitespace normalization.
``heading_delta_deg``
    Local, undirected heading difference in the range 0..90 degrees.
``coverage_pct``
    Percentage of the segment lying in the candidate's 3 m corridor.
``classify_pair``
    Conservative classification from already calculated metrics.
``evaluate_pair``
    Calculate all metrics and return one immutable result.
``evaluate_pairs``
    Evaluate every candidate pair within 12 m, not only the nearest pair.
"""
from __future__ import annotations

import math
import unicodedata
from collections.abc import Iterable
from dataclasses import dataclass

from shapely.geometry import LineString, MultiLineString
from shapely.geometry.base import BaseGeometry
from shapely.ops import nearest_points
from shapely.strtree import STRtree

MATCH_RADIUS_M = 12.0
COVERAGE_BUFFER_M = 3.0
HEADING_SPAN_M = 5.0

CROSSING_HEADING_DEG = 45.0
ALIGNED_HEADING_DEG = 30.0
OTHER_ROAD_COVERAGE_PCT = 30.0
MANUAL_REVIEW_COVERAGE_PCT = 50.0


@dataclass(frozen=True)
class Classification:
    """Machine-stable status and reason for one candidate pair."""

    status: str
    reason: str


@dataclass(frozen=True)
class NamedLine:
    """Minimal input record used by :func:`evaluate_pairs`."""

    key: str
    road_name: object
    geometry: BaseGeometry


@dataclass(frozen=True)
class PairResult:
    """Read-only diagnostics for a segment / centerline candidate pair."""

    segment_key: str
    candidate_key: str
    distance_m: float
    segment_road_name: str
    candidate_road_name: str
    name_match: bool
    heading_delta_deg: float
    coverage_3m_pct: float
    longitudinal_overlap_pct: float
    status: str
    reason: str


def normalize_road_name(value: object) -> str:
    """Normalize a road name without introducing fuzzy/prefix matching.

    Road names that merely share a prefix (for example ``동계천로`` and
    ``동계천로53번길``) describe different roads and must remain different.
    Missing values normalize to the empty string; two missing names are not
    considered a match by :func:`evaluate_pair`.
    """

    if value is None:
        return ""
    if isinstance(value, float) and math.isnan(value):
        return ""
    text = unicodedata.normalize("NFKC", str(value))
    return "".join(ch for ch in text if not ch.isspace()).casefold()


def _parts(geometry: BaseGeometry) -> list[LineString]:
    if geometry is None:
        raise TypeError("line geometry is required")
    if isinstance(geometry, LineString):
        parts = [geometry]
    elif isinstance(geometry, MultiLineString):
        parts = list(geometry.geoms)
    else:
        raise TypeError(
            "expected LineString or MultiLineString, "
            f"got {geometry.geom_type}"
        )
    parts = [part for part in parts if not part.is_empty and part.length > 0]
    if not parts:
        raise ValueError("line geometry is empty or has zero length")
    return parts


def _part_near(geometry: BaseGeometry, reference) -> LineString:
    return min(_parts(geometry), key=lambda part: part.distance(reference))


def _heading_at(
    geometry: BaseGeometry,
    reference,
    *,
    span_m: float = HEADING_SPAN_M,
) -> float:
    if span_m <= 0:
        raise ValueError("span_m must be positive")
    line = _part_near(geometry, reference)
    offset = line.project(reference)
    start = line.interpolate(max(0.0, offset - span_m))
    end = line.interpolate(min(line.length, offset + span_m))
    dx, dy = end.x - start.x, end.y - start.y
    if math.hypot(dx, dy) <= 1e-12:
        raise ValueError("cannot calculate heading from a zero-length span")
    # A centerline has no forward direction.  Modulo 180 makes line reversal
    # produce exactly the same heading.
    return math.degrees(math.atan2(dy, dx)) % 180.0


def heading_delta_deg(
    segment: BaseGeometry,
    candidate: BaseGeometry,
    *,
    span_m: float = HEADING_SPAN_M,
) -> float:
    """Return the local undirected heading difference (0..90 degrees)."""

    _parts(segment)
    _parts(candidate)
    segment_ref, candidate_ref = nearest_points(segment, candidate)
    first = _heading_at(segment, segment_ref, span_m=span_m)
    second = _heading_at(candidate, candidate_ref, span_m=span_m)
    delta = abs(first - second) % 180.0
    return min(delta, 180.0 - delta)


def coverage_pct(
    segment: BaseGeometry,
    candidate: BaseGeometry,
    *,
    buffer_m: float = COVERAGE_BUFFER_M,
) -> float:
    """Return segment length covered by the candidate's 3 m corridor.

    The denominator is always the complete segment length, so a short crossing
    cannot masquerade as complete longitudinal support merely because it touches
    the segment once.
    """

    segment_parts = _parts(segment)
    _parts(candidate)
    if buffer_m <= 0:
        raise ValueError("buffer_m must be positive")
    total_length = sum(part.length for part in segment_parts)
    corridor = candidate.buffer(buffer_m, cap_style=2)
    covered = segment.intersection(corridor).length
    return max(0.0, min(100.0, covered / total_length * 100.0))


def _merged_intervals(geometry: BaseGeometry, origin, ux: float, uy: float):
    intervals: list[tuple[float, float]] = []
    for part in _parts(geometry):
        projected = [
            (x - origin.x) * ux + (y - origin.y) * uy
            for x, y, *_ in part.coords
        ]
        intervals.append((min(projected), max(projected)))
    intervals.sort()
    merged: list[list[float]] = []
    for low, high in intervals:
        if not merged or low > merged[-1][1]:
            merged.append([low, high])
        else:
            merged[-1][1] = max(merged[-1][1], high)
    return merged


def _longitudinal_overlap_pct(
    segment: BaseGeometry,
    candidate: BaseGeometry,
) -> float:
    """Project both lines onto the segment axis and compare interval overlap."""

    segment_ref, candidate_ref = nearest_points(segment, candidate)
    heading = math.radians(_heading_at(segment, segment_ref))
    ux, uy = math.cos(heading), math.sin(heading)
    first = _merged_intervals(segment, segment_ref, ux, uy)
    second = _merged_intervals(candidate, candidate_ref, ux, uy)
    denominator = sum(high - low for low, high in first)
    if denominator <= 1e-12:
        return 0.0
    overlap = 0.0
    for a_low, a_high in first:
        for b_low, b_high in second:
            overlap += max(0.0, min(a_high, b_high) - max(a_low, b_low))
    return max(0.0, min(100.0, overlap / denominator * 100.0))


def classify_pair(
    *,
    name_match: bool,
    heading_delta_deg: float,
    coverage_3m_pct: float,
) -> Classification:
    """Classify a pair conservatively, without changing any verdict."""

    if not 0.0 <= heading_delta_deg <= 90.0:
        raise ValueError("heading_delta_deg must be between 0 and 90")
    if not 0.0 <= coverage_3m_pct <= 100.0:
        raise ValueError("coverage_3m_pct must be between 0 and 100")

    if heading_delta_deg > CROSSING_HEADING_DEG:
        return Classification(
            "auto_excluded_crossing",
            "heading_delta_gt_45",
        )
    if not name_match and coverage_3m_pct < OTHER_ROAD_COVERAGE_PCT:
        return Classification(
            "auto_excluded_other_road",
            "road_name_mismatch_and_coverage_lt_30",
        )
    if (
        name_match
        and heading_delta_deg <= ALIGNED_HEADING_DEG
        and coverage_3m_pct >= MANUAL_REVIEW_COVERAGE_PCT
    ):
        return Classification(
            "manual_topology_review",
            "same_road_aligned_and_coverage_gte_50",
        )
    return Classification("ambiguous", "thresholds_not_conclusive")


def evaluate_pair(
    segment: BaseGeometry,
    candidate: BaseGeometry,
    segment_road_name: object,
    candidate_road_name: object,
    *,
    segment_key: str = "",
    candidate_key: str = "",
) -> PairResult:
    """Calculate and classify one pair; no operational verdict is produced."""

    distance = float(segment.distance(candidate))
    normalized_segment = normalize_road_name(segment_road_name)
    normalized_candidate = normalize_road_name(candidate_road_name)
    names_match = bool(
        normalized_segment
        and normalized_candidate
        and normalized_segment == normalized_candidate
    )
    heading = heading_delta_deg(segment, candidate)
    coverage = coverage_pct(segment, candidate)
    classification = classify_pair(
        name_match=names_match,
        heading_delta_deg=heading,
        coverage_3m_pct=coverage,
    )
    return PairResult(
        segment_key=str(segment_key),
        candidate_key=str(candidate_key),
        distance_m=distance,
        segment_road_name=normalized_segment,
        candidate_road_name=normalized_candidate,
        name_match=names_match,
        heading_delta_deg=heading,
        coverage_3m_pct=coverage,
        longitudinal_overlap_pct=_longitudinal_overlap_pct(segment, candidate),
        status=classification.status,
        reason=classification.reason,
    )


def evaluate_pairs(
    segments: Iterable[NamedLine],
    candidates: Iterable[NamedLine],
    *,
    radius_m: float = MATCH_RADIUS_M,
) -> list[PairResult]:
    """Evaluate every segment/candidate pair whose exact distance is <= 12 m."""

    if radius_m <= 0:
        raise ValueError("radius_m must be positive")
    segment_rows = list(segments)
    candidate_rows = list(candidates)
    if not candidate_rows:
        return []
    candidate_geometries = [row.geometry for row in candidate_rows]
    for geometry in candidate_geometries:
        _parts(geometry)
    tree = STRtree(candidate_geometries)
    results: list[PairResult] = []
    for segment_row in segment_rows:
        _parts(segment_row.geometry)
        indexes = sorted(int(index) for index in tree.query(segment_row.geometry.buffer(radius_m)))
        for index in indexes:
            candidate_row = candidate_rows[index]
            if segment_row.geometry.distance(candidate_row.geometry) > radius_m + 1e-9:
                continue
            results.append(
                evaluate_pair(
                    segment_row.geometry,
                    candidate_row.geometry,
                    segment_row.road_name,
                    candidate_row.road_name,
                    segment_key=segment_row.key,
                    candidate_key=candidate_row.key,
                )
            )
    return results


__all__ = [
    "Classification",
    "NamedLine",
    "PairResult",
    "classify_pair",
    "coverage_pct",
    "evaluate_pair",
    "evaluate_pairs",
    "heading_delta_deg",
    "normalize_road_name",
]
