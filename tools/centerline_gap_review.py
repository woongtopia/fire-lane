#!/usr/bin/env python3
"""Audit NGII centerlines missing from the source/published road network.

Read-only geometry comparison, not road admission or passage classification.
Search distances and minimum lengths select review candidates, not tolerances
for changing the production graph. Existing road-name/alignment diagnostics are
reused; the production noding, width calculation and routing are not rerun.

    uv run python tools/centerline_gap_review.py --scope dongmyeong

Reports go to a new OS temporary directory by default. ``--scope judgment``
includes the existing access corridors and station areas through the production
scope function. No input or published file is overwritten.

``wide-candidates.geojson`` preserves the field names required by the existing
``unmatched_wide_review.py --input <file> --expected-count <count>`` viewer.
That viewer's normal command writes web files; this audit does not invoke it.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import tempfile
from collections import Counter
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path

import geopandas as gpd
import pandas as pd
import shapely
from shapely.geometry import Point
from shapely.ops import unary_union
from shapely.strtree import STRtree

from firelane.paths import DATA, PROCESSED, ROOT, WEB
from firelane.seg.centerline_correction import centerline_id
from firelane.seg.params import EMD_CD, NODE_TOL
from firelane.seg.scope import judgment_scope
from firelane.width_alignment import (
    ALIGNED_HEADING_DEG,
    COVERAGE_BUFFER_M,
    MATCH_RADIUS_M,
    evaluate_pair,
)

LIMITATIONS = (
    "검색조건에 따른 기하 누락 후보이며 실제 도로 누락 건수나 오류율이 아닙니다.",
    "도로명·명목폭·근접·평행·끝점 후보 수는 차량 통행이나 실제 연결을 확정하지 않습니다.",
    "동일 도로의 위치 차이, 분리 차로·평행로, 보행 통로, 교차로 짧은 조각을 사람이 구분해야 합니다.",
    "건물 교차는 원천 간 정합 확인 신호입니다. 높이·입체교차·현재 현장을 확인하지 않았습니다.",
    "끝점 거리와 연결군은 검수용입니다. 실제 노드 접합·방향성·회전·폭·차량 비용은 검사하지 않습니다.",
    "자동 편입, 원본 수정, 통행 판정과 경로 재생성을 하지 않습니다.",
)


@dataclass(frozen=True)
class SearchParameters:
    coverage_buffer_m: float = COVERAGE_BUFFER_M
    nearby_m: float = MATCH_RADIUS_M
    endpoint_group_m: float = NODE_TOL
    minimum_gap_m: float = 5.0
    minimum_uncovered_pct: float = 5.0

    def __post_init__(self):
        for key, value in asdict(self).items():
            if not math.isfinite(value) or value <= 0:
                raise ValueError(f"{key} must be finite and positive")
        if self.minimum_uncovered_pct > 100:
            raise ValueError("minimum_uncovered_pct must be <= 100")
        if self.nearby_m < self.coverage_buffer_m:
            raise ValueError("nearby_m must cover coverage_buffer_m")


def _text(value):
    return "" if value is None or pd.isna(value) else str(value)


def _number(value):
    return (None if value is None or pd.isna(value) or not math.isfinite(float(value))
            else float(value))


def _line_parts(geometry):
    if geometry.geom_type == "LineString":
        return [geometry] if geometry.length else []
    if hasattr(geometry, "geoms"):
        return [line for part in geometry.geoms for line in _line_parts(part)]
    return []


def _metric(frame, label, *, lines=False):
    if frame.crs is None:
        raise ValueError(f"{label}: CRS is required")
    frame = frame.to_crs(5186).reset_index(drop=True)
    invalid = frame.geometry.isna() | frame.geometry.is_empty | ~frame.geometry.is_valid
    if lines:
        invalid |= ~frame.geom_type.isin(["LineString", "MultiLineString"])
    if invalid.any():
        raise ValueError(f"{label}: {int(invalid.sum())} invalid/non-line geometries")
    return frame


def _near(frame, geometry, radius):
    if frame.empty:
        return frame
    return frame.iloc[frame.sindex.query(geometry.buffer(radius), predicate="intersects")]


def _corridor(geometry, frame, params):
    nearby = _near(frame, geometry, params.nearby_m)
    return unary_union(list(nearby.geometry.buffer(params.coverage_buffer_m)))


def _gap_provenance(geometry, roads, segments, params):
    """Classify the *currently uncovered portion*, not unrelated source gaps."""
    current_gap = geometry.difference(_corridor(geometry, segments, params))
    source_corridor = _corridor(geometry, roads, params)
    # Flags use the same millimetre reporting precision as the lengths. Tiny
    # floating-point boundary slivers must not create a flag beside "0.000 m".
    absent = round(current_gap.difference(source_corridor).length, 3)
    present = round(current_gap.intersection(source_corridor).length, 3)
    flags = []
    if absent > 0:
        flags.append("source_gap")
    if present > 0:
        flags.append("source_present_published_gap")
    return {"current_gap_absent_source_m": absent,
            "current_gap_in_source_m": present}, flags


def _building_overlap(geometry, buildings, params):
    nearby = _near(buildings, geometry, params.coverage_buffer_m)
    return geometry.intersection(unary_union(list(nearby.geometry))).length


def _network_metrics(geometry, frame, key, params):
    nearby = _near(frame, geometry, params.nearby_m)
    corridor = _corridor(geometry, frame, params)
    uncovered = geometry.difference(corridor).length
    # Internal source-piece endpoints are not independent entrances. Retain only
    # terminal endpoints, including near joins, without moving the actual lines.
    all_endpoints = [Point(co) for line in _line_parts(geometry)
                     for co in (line.coords[0], line.coords[-1])]
    tree = STRtree(all_endpoints)
    endpoints = [point for point in all_endpoints
                 if sum(point.distance(all_endpoints[j]) <= params.endpoint_group_m
                        for j in tree.query(point.buffer(params.endpoint_group_m))) == 1]
    endpoint_counts = []
    for endpoint in endpoints:
        contacts = nearby[nearby.distance(endpoint) <= params.coverage_buffer_m]
        endpoint_counts.append(len(set(contacts[key].map(_text))))
    nearest_id, nearest_distance, nearest_label = "", None, ""
    if not nearby.empty:
        distances = nearby.distance(geometry)
        nearest = nearby.loc[distances.idxmin()]
        nearest_id, nearest_distance = _text(nearest[key]), round(float(distances.min()), 3)
        nearest_label = _text(nearest.get("seg_label", nearest.get("RN", "")))
    return {
        "uncovered_m": round(float(uncovered), 3),
        "coverage_pct": round(max(0.0, 100 * (1 - uncovered / geometry.length)), 2),
        "nearby_count": len(nearby),
        "nearest_id": nearest_id,
        "nearest_label": nearest_label,
        "nearest_distance_m": nearest_distance,
        "terminal_endpoint_count": len(endpoints),
        "endpoint_nearby_counts": endpoint_counts,
    }


def _candidate_groups(rows, params):
    """Group candidate source endpoints without moving or inventing geometry."""
    if not rows:
        return []
    points, owners = [], []
    for i, row in enumerate(rows):
        for part in _line_parts(row["geometry"]):
            for coordinate in (part.coords[0], part.coords[-1]):
                points.append(Point(coordinate)); owners.append(i)
    tree = STRtree(points)
    parents = list(range(len(rows)))

    def root(i):
        while parents[i] != i:
            parents[i] = parents[parents[i]]; i = parents[i]
        return i

    for i, point in enumerate(points):
        for j in tree.query(point.buffer(params.endpoint_group_m)):
            if point.distance(points[j]) <= params.endpoint_group_m:
                a, b = root(owners[i]), root(owners[j])
                parents[max(a, b)] = min(a, b)
    grouped = {}
    for i, row in enumerate(rows):
        grouped.setdefault(root(i), []).append(row)
    output = []
    for members in grouped.values():
        ids = sorted(row["center_id"] for row in members)
        geometry = unary_union([row["geometry"] for row in members])
        widths = [row["nominal_width_m"] for row in members
                  if row["nominal_width_m"] is not None]
        group_id = "CG-" + hashlib.sha256("|".join(ids).encode()).hexdigest()[:12].upper()
        output.append({
            "group_id": group_id, "center_ids": ids, "source_piece_count": len(ids),
            "road_names": sorted({row["road_name"] for row in members if row["road_name"]}),
            "length_m": round(geometry.length, 3),
            "nominal_width_min_m": min(widths) if widths else None,
            "nominal_width_max_m": max(widths) if widths else None,
            "flags": sorted({flag for row in members for flag in row["flags"]
                             if not flag.endswith("endpoint_candidate")
                             and not flag.endswith("endpoint_candidates")
                             and flag not in {"source_gap", "source_present_published_gap"}}),
            "geometry": geometry,
        })
        for row in members:
            row["group_id"] = group_id
    return output


def audit_centerlines(centers, roads, segments, buildings, scope,
                      params=None):
    """Return candidate rows/groups/quality without altering the supplied frames."""
    params = params or SearchParameters()
    centers = _metric(centers, "NGII", lines=False)
    roads = _metric(roads, "source roads", lines=True)
    segments = _metric(segments, "published segments", lines=True)
    buildings = _metric(buildings, "buildings")
    for frame, required in [(centers, {"도로명", "도로폭"}),
                            (roads, {"RDS_MAN_NO", "RN"}),
                            (segments, {"seg_uid"})]:
        if not required <= set(frame.columns):
            raise ValueError(f"missing fields: {sorted(required - set(frame.columns))}")
    if scope is None or scope.is_empty or not scope.is_valid:
        raise ValueError("valid EPSG:5186 scope geometry is required")
    quality = Counter(input_center_rows=len(centers))
    selected = centers[centers.intersects(scope)]
    quality["scope_center_rows"] = len(selected)
    rows, seen = [], set()
    for _, source in selected.iterrows():
        if source.geometry.geom_type not in {"LineString", "MultiLineString"}:
            quality["non_line_center_rows"] += 1
            continue
        identity = centerline_id(source)
        if identity in seen:
            quality["duplicate_center_rows"] += 1
            continue
        seen.add(identity)
        parts = _line_parts(source.geometry.intersection(scope))
        if not parts:
            quality["zero_length_scope_intersection"] += 1
            continue
        geometry = unary_union(parts)
        old = _network_metrics(geometry, roads, "RDS_MAN_NO", params)
        current = _network_metrics(geometry, segments, "seg_uid", params)
        if current["coverage_pct"] > 100 - params.minimum_uncovered_pct:
            quality["published_covered_center_rows"] += 1
            continue
        provenance, flags = _gap_provenance(geometry, roads, segments, params)
        width = _number(source["도로폭"])
        non_vehicular = source.get("non_vehicular")
        if ((non_vehicular is not None and not pd.isna(non_vehicular) and bool(non_vehicular))
                or (width is not None and width <= .6)):
            flags.append("non_vehicular_source")
        if width is None:
            flags.append("nominal_width_unknown")
        alignment = []
        for _, road in _near(roads, geometry, params.nearby_m).iterrows():
            pair = evaluate_pair(geometry, road.geometry, source["도로명"], road.RN)
            if (pair.heading_delta_deg <= ALIGNED_HEADING_DEG
                    and pair.longitudinal_overlap_pct >= 50):
                alignment.append({"rds_man_no": _text(road.RDS_MAN_NO),
                                  "same_name": pair.name_match,
                                  "heading_delta_deg": round(pair.heading_delta_deg, 1),
                                  "longitudinal_overlap_pct": round(pair.longitudinal_overlap_pct, 1)})
        if alignment:
            flags.append("parallel_or_position_offset_review")
        overlap = _building_overlap(geometry, buildings, params)
        if overlap > 0:
            flags.append("building_overlap_review")
        contacts = sum(count > 0 for count in current["endpoint_nearby_counts"])
        if not contacts:
            flags.append("no_direct_endpoint_candidate")
        elif contacts == 1:
            flags.append("one_endpoint_candidate")
        else:
            flags.append("two_or_more_endpoint_candidates")
        rows.append({
            "center_id": identity, "road_name": _text(source["도로명"]),
            "nominal_width_m": width, "도로폭": width, "도로명": _text(source["도로명"]),
            "source_length_m": round(source.geometry.length, 3),
            "scope_length_m": round(geometry.length, 3),
            "source": old, "published": current, **provenance,
            "building_overlap_m": round(overlap, 3), "alignment_candidates": alignment,
            "flags": flags, "geometry": geometry,
        })
    groups = _candidate_groups(rows, params)
    for group in groups:
        group["source"] = _network_metrics(group["geometry"], roads, "RDS_MAN_NO", params)
        group["published"] = _network_metrics(group["geometry"], segments, "seg_uid", params)
        group["published_gap_m"] = group["published"]["uncovered_m"]
        provenance, flags = _gap_provenance(group["geometry"], roads, segments, params)
        group.update(provenance)
        group["flags"] = sorted(group["flags"] + flags)
        group["building_overlap_m"] = round(
            _building_overlap(group["geometry"], buildings, params), 3)
        group["connected_terminal_candidates"] = sum(
            count > 0 for count in group["published"]["endpoint_nearby_counts"])
    groups = sorted([group for group in groups if group["published_gap_m"] >= params.minimum_gap_m],
                    key=lambda row: (-row["published_gap_m"], row["group_id"]))
    kept_ids = {group["group_id"] for group in groups}
    kept = [row for row in rows if row["group_id"] in kept_ids]
    quality["below_group_minimum_center_rows"] = len(rows) - len(kept)
    quality["candidate_center_rows"] = len(kept)
    quality["candidate_groups"] = len(groups)
    quality["nominal_width_ge_6_center_rows"] = sum(
        row["nominal_width_m"] is not None and row["nominal_width_m"] >= 6 for row in kept)
    if groups:
        locations = gpd.GeoSeries([group["geometry"].interpolate(.5, normalized=True)
                                  for group in groups], crs=5186).to_crs(4326)
        for group, location in zip(groups, locations, strict=True):
            group["longitude"] = round(location.x, 7)
            group["latitude"] = round(location.y, 7)
    return kept, groups, dict(quality)


def _features(rows):
    frame = gpd.GeoDataFrame(rows, geometry="geometry", crs=5186) if rows else None
    return (json.loads(frame.to_json(drop_id=True, to_wgs84=True)) if frame is not None
            else {"type": "FeatureCollection", "features": []})


def prepare_output(path):
    path = Path(path).resolve()
    protected = [ROOT / "data", WEB.parent, ROOT / "outputs"] + ([DATA] if DATA else [])
    if any(path == root.resolve() or root.resolve() in path.parents for root in protected):
        raise ValueError("review output must be outside data, web, outputs and FIRE_LANE_DATA")
    path.mkdir(parents=True, exist_ok=False)
    return path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scope", choices=["dongmyeong", "judgment"], default="dongmyeong")
    parser.add_argument("--processed-dir", type=Path, default=PROCESSED)
    parser.add_argument("--output-dir", type=Path)
    parser.add_argument("--coverage-buffer-m", type=float, default=COVERAGE_BUFFER_M)
    parser.add_argument("--minimum-gap-m", type=float, default=5.0)
    parser.add_argument("--minimum-nominal-width-m", type=float,
                        help="optional review search filter; nominal width is not verified width")
    args = parser.parse_args()
    params = SearchParameters(coverage_buffer_m=args.coverage_buffer_m,
                              minimum_gap_m=args.minimum_gap_m)
    keys = ["ngii1k_center", "road_link", "segments", "building", "boundary_emd"]
    paths = {key: args.processed_dir / f"{key}_5186.gpkg" for key in keys}
    if args.scope == "judgment":
        paths |= {"corridor": args.processed_dir / "corridor_5186.gpkg",
                  "fire_station": args.processed_dir / "fire_station.geojson"}
    hashes = {key: hashlib.sha256(path.read_bytes()).hexdigest() for key, path in paths.items()}
    data = {key: gpd.read_file(path).to_crs(5186) for key, path in paths.items()}
    selected = data["boundary_emd"].loc[
        data["boundary_emd"].EMD_CD.astype(str).eq(str(EMD_CD))]
    if len(selected) != 1:
        raise ValueError("expected exactly one Dongmyeong boundary")
    scope = shapely.make_valid(selected.geometry.iloc[0])
    if args.scope == "judgment":
        scope = judgment_scope(scope, data["corridor"].geometry, data["fire_station"].geometry)
    centers = data["ngii1k_center"]
    if args.minimum_nominal_width_m is not None:
        if not math.isfinite(args.minimum_nominal_width_m) or args.minimum_nominal_width_m <= 0:
            raise ValueError("minimum nominal width must be finite and positive")
        centers = centers[pd.to_numeric(centers["도로폭"], errors="coerce").ge(
            args.minimum_nominal_width_m)]
    rows, groups, quality = audit_centerlines(
        centers, data["road_link"], data["segments"], data["building"], scope, params)
    if any(hashlib.sha256(path.read_bytes()).hexdigest() != hashes[key]
           for key, path in paths.items()):
        raise RuntimeError("inputs changed during audit; rerun against one coherent snapshot")
    output = (prepare_output(args.output_dir) if args.output_dir
              else Path(tempfile.mkdtemp(prefix="firelane-centerline-gaps-")))
    summary = {
        "generated_at": datetime.now(UTC).isoformat(), "scope": args.scope,
        "minimum_nominal_width_m": args.minimum_nominal_width_m,
        "search_parameters": asdict(params), "limitations": LIMITATIONS, "quality": quality,
        "gap_classification": {
            "source_gap": "현재 미커버 부분 중 원천 중심선 검색 회랑 밖인 부분이 있습니다.",
            "source_present_published_gap": "현재 미커버 부분 중 원천 검색 회랑 안인 부분이 있습니다.",
            "mixed": "한 후보에 두 종류가 함께 있으면 두 플래그와 각각의 길이를 기록합니다.",
        },
        "group_flags": dict(Counter(flag for group in groups for flag in group["flags"])),
        "inputs": {key: {"path": str(path.resolve()), "sha256": hashes[key]}
                   for key, path in paths.items()},
        "candidate_groups": [{key: value for key, value in row.items() if key != "geometry"}
                             for row in groups],
    }
    wide = [row for row in rows if row["nominal_width_m"] is not None
            and row["nominal_width_m"] >= 6]
    for name, payload in [("summary.json", summary), ("candidates.geojson", _features(rows)),
                          ("groups.geojson", _features(groups)),
                          ("wide-candidates.geojson", _features(wide))]:
        (output / name).write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    csv_fields = ["group_id", "nearby_road_label", "road_names", "longitude", "latitude",
                  "length_m", "published_gap_m", "nominal_width_min_m", "nominal_width_max_m",
                  "current_gap_absent_source_m", "current_gap_in_source_m",
                  "terminal_endpoint_count", "connected_terminal_candidates",
                  "building_overlap_m", "flags"]
    with (output / "groups.csv").open("w", encoding="utf-8-sig", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=csv_fields)
        writer.writeheader()
        for group in groups:
            record = {key: group.get(key) for key in csv_fields}
            record["nearby_road_label"] = group["published"]["nearest_label"]
            record["terminal_endpoint_count"] = group["published"]["terminal_endpoint_count"]
            record["road_names"] = " | ".join(group["road_names"])
            record["flags"] = " | ".join(group["flags"])
            writer.writerow(record)
    print(json.dumps({"output": str(output), **quality}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
