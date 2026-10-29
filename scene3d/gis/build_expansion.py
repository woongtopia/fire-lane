"""Expand the displayed GIS area without rewriting the base scene or source data."""

from __future__ import annotations

import argparse
import copy
import json
import math
import os
import sys
import tempfile
import time
from collections import Counter
from pathlib import Path

from build_scene import (
    FORWARD,
    INPUTS,
    REPO,
    load_features,
    make_road,
    polygon_parts,
    sha256,
    validate_coordinates,
)
from building_heights import FLOOR_HEIGHT_M, load_ledger, prepare_heights
from shapely.geometry import LineString, MultiPolygon, Polygon, shape
from shapely.ops import transform, unary_union

SCOPE_PATH = "scene3d/gis/expansion-scope.json"
BASE_PATH = "scene3d/gis/generated/site.json"
LEDGER_PATH = "scene3d/data/building_ledger.csv"
OUTPUT = Path(__file__).resolve().parent / "generated" / "expansion.json"


def load_scope(path):
    scope = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(scope, dict) or scope.get("version") != 1:
        raise ValueError("Expansion scope version must be 1")
    if scope.get("source_crs") != "EPSG:4326" or scope.get("metric_crs") != "EPSG:5186":
        raise ValueError("Expansion scope CRS must be EPSG:4326 to EPSG:5186")
    if not isinstance(scope.get("label"), str) or not scope["label"].strip():
        raise ValueError("Expansion scope label is missing")
    if scope.get("selection_mode", "polygon") not in ("polygon", "all_available_gis"):
        raise ValueError("Expansion selection mode must be polygon or all_available_gis")
    geometry = scope.get("geometry")
    if not isinstance(geometry, dict) or geometry.get("type") != "Polygon":
        raise ValueError("Expansion scope must be a Polygon")
    validate_coordinates(geometry.get("coordinates"))
    for ring in geometry["coordinates"]:
        if len(ring) < 4 or ring[0] != ring[-1]:
            raise ValueError("Expansion scope polygon rings must be explicitly closed")
    polygon = shape(geometry)
    if polygon.is_empty or not polygon.is_valid:
        raise ValueError("Expansion scope polygon is invalid; it was not repaired")
    buffer_m = scope.get("display_buffer_m", 0)
    if isinstance(buffer_m, bool) or not isinstance(buffer_m, (int, float)) or not math.isfinite(buffer_m) or not 0 <= buffer_m <= 100:
        raise ValueError("Expansion display buffer must be in [0, 100] metres")
    metric = transform(FORWARD.transform, polygon)
    return scope, metric.buffer(buffer_m) if buffer_m else metric


def validate_full_source_extents(scope, features_by_role, hashes, area):
    """A full-data scope must identify every input, never silently omit features."""
    entries = scope.get("full_source_extents")
    if not isinstance(entries, list) or len(entries) != len(features_by_role):
        raise ValueError("Full GIS scope must record every source extent")
    declared = {}
    for entry in entries:
        if (not isinstance(entry, dict) or not isinstance(entry.get("role"), str)
                or entry["role"] not in features_by_role or entry["role"] in declared):
            raise ValueError("Full GIS source extent role is missing, duplicated or unsupported")
        declared[entry["role"]] = entry
    for role, features in features_by_role.items():
        entry = declared[role]
        if entry.get("path") != INPUTS[role] or entry.get("sha256") != hashes[role]:
            raise ValueError(f"Full GIS {role} extent source path or SHA-256 differs")
        if type(entry.get("feature_count")) is not int or entry["feature_count"] != len(features) or not features:
            raise ValueError(f"Full GIS {role} feature count differs")
        # The polygon is a documented display envelope, not an inclusion filter.
        # An undersized envelope must fail rather than leaving cameras and roads
        # using different scopes. Do not repair, skip or clip source geometries.
        if any(not area.covers(geometry) for _, _, geometry in features):
            raise ValueError(f"Full GIS display envelope does not cover every {role} feature")


def select_intersections(features, area, id_field, retained_ids=()):
    """Select complete source geometry, including boundary-crossing footprints."""
    retained = set(retained_ids)
    selected = [entry for entry in features if entry[1]["properties"][id_field] in retained or entry[2].intersects(area)]
    if retained - {entry[1]["properties"][id_field] for entry in selected}:
        raise ValueError(f"Base {id_field} IDs are absent from the source")
    return selected


def distinct_display_points(points, context, closed=False):
    """Remove only equal neighbours after millimetre serialization, never snap."""
    result = []
    for point in points:
        if not result or point != result[-1]:
            result.append(point[:])
    if closed:
        if len(result) < 4 or result[0] != result[-1]:
            raise ValueError(f"{context}: ring degenerated during display coordinate serialization")
        geometry = Polygon(result)
    else:
        if len(result) < 2:
            raise ValueError(f"{context}: line degenerated during display coordinate serialization")
        geometry = LineString(result)
    if geometry.is_empty or not geometry.is_valid or (closed and geometry.area <= 0):
        raise ValueError(f"{context}: invalid geometry after display coordinate serialization")
    return result


def distinct_display_polygons(polygons, context):
    result = [[distinct_display_points(ring, f"{context}[{p}][{r}]", closed=True)
               for r, ring in enumerate(polygon)] for p, polygon in enumerate(polygons)]
    if result:
        geometry = MultiPolygon([Polygon(rings[0], rings[1:]) for rings in result])
        if not geometry.is_valid:
            raise ValueError(f"{context}: polygon topology changed during display coordinate serialization")
    return result


def serialize_width_display(width, geometry, origin, context):
    """Keep the valid source-derived band if 1mm serialization breaks topology."""
    result = copy.deepcopy(width)
    try:
        result["polygons"] = distinct_display_polygons(width["polygons"], context)
        return result
    except ValueError:
        if width.get("status") != "GIS_DERIVED_MIN_WIDTH":
            raise
    # Same sourced-width construction as build_scene.make_width_display.
    # This is not buffer(0), simplification or repair: preserve its original
    # valid double-precision coordinates instead of moving vertices by rounding.
    band = geometry.buffer(width["width_m"] / 2, cap_style="flat", join_style="bevel")
    if not isinstance(band, (Polygon, MultiPolygon)) or band.is_empty or not band.is_valid:
        raise ValueError(f"{context}: source-derived width band is invalid; it was not repaired")
    polygons = [band] if isinstance(band, Polygon) else band.geoms
    precise = [
        [[[point[0] - origin[0], point[1] - origin[1]] for point in ring.coords]
         for ring in [polygon.exterior, *polygon.interiors]]
        for polygon in polygons
    ]
    result["polygons"] = distinct_display_polygons(precise, context)
    result["coordinate_serialization"] = {
        "status": "PRESERVED_UNROUNDED_BUFFER", "rounding_m": None, "default_rounding_m": 0.001,
        "reason": "1mm 반올림이 유효한 폭 표시 띠의 위상을 깨뜨려 해당 띠만 원래 float64 지면 좌표를 보존한다. 원본 선형·폭·좌표계는 변경하지 않았으며 정확도 향상을 뜻하지 않는다.",
    }
    return result


def height_summary(buildings, ledger_source):
    counts = Counter(item["height_status"] for item in buildings)
    matches = Counter(item["height_source"]["match"]["status"] for item in buildings)
    return {
        "total_buildings": len(buildings), "registered_height_count": counts["REGISTERED_HEIGHT"],
        "ledger_floor_estimate_count": counts["LEDGER_FLOORS_ESTIMATE"],
        "gis_floor_estimate_count": counts["GIS_FLOORS_ESTIMATE"], "unknown_height_count": counts["UNKNOWN_HEIGHT"],
        "estimated_count": counts["LEDGER_FLOORS_ESTIMATE"] + counts["GIS_FLOORS_ESTIMATE"],
        "ledger_matched_count": matches["MATCHED"], "ledger_ambiguous_count": matches["AMBIGUOUS"],
        "ledger_unmatched_count": matches["UNMATCHED"] + matches["LEDGER_NOT_SUPPLIED"],
        "ledger_rejected_count": sum(count for status, count in matches.items() if status.startswith("REJECTED_")),
        "ledger_supplied": True, "ledger_file_name": ledger_source["file_name"],
        "ledger_sha256": ledger_source["sha256"], "height_per_floor_m": FLOOR_HEIGHT_M,
    }


def _base_by_id(items, label):
    if not isinstance(items, list) or not items:
        raise ValueError(f"Base {label} list is empty or invalid")
    result = {}
    for item in items:
        source_id = item.get("source_id")
        if isinstance(source_id, bool) or not isinstance(source_id, (str, int)) or not str(source_id).strip():
            raise ValueError(f"Base {label} source ID is invalid")
        if source_id in result:
            raise ValueError(f"Base {label} source ID is duplicated")
        result[source_id] = item
    return result


def build_expansion(repo: Path = REPO, scope_path: Path | None = None, building_ledger: Path | None = None):
    repo = Path(repo).resolve()
    paths = {key: repo / relative for key, relative in INPUTS.items()}
    paths.update(base=repo / BASE_PATH, scope=Path(scope_path).resolve() if scope_path else repo / SCOPE_PATH,
                 building_ledger=Path(building_ledger).resolve() if building_ledger else repo / LEDGER_PATH)
    before = {role: sha256(path) for role, path in paths.items()}
    base = json.loads(paths["base"].read_text(encoding="utf-8"))
    if base.get("kind") != "REAL_GIS_REVIEW" or base.get("version") != 1:
        raise ValueError("Base scene must be REAL_GIS_REVIEW version 1")
    frame = base.get("frame", {})
    origin = frame.get("origin")
    if (frame.get("source_crs") != "EPSG:4326" or frame.get("metric_crs") != "EPSG:5186"
            or frame.get("units") != "m" or not isinstance(origin, list) or len(origin) != 2
            or any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in origin)):
        raise ValueError("Base coordinate frame is invalid")
    sources = {}
    for source in base.get("sources", []):
        role = source.get("role")
        if role in sources:
            raise ValueError("Base source roles are duplicated")
        sources[role] = source
    for role, relative in INPUTS.items():
        if sources.get(role, {}).get("path") != relative or sources[role].get("sha256") != before[role]:
            raise ValueError(f"Base {role} source path or SHA-256 differs; source data was not changed")
    if sources.get("building_ledger", {}).get("sha256") != before["building_ledger"]:
        raise ValueError("Base building ledger SHA-256 differs from the local input")
    scope, area = load_scope(paths["scope"])
    boundary_source = scope.get("boundary_source", {})
    if boundary_source:
        if boundary_source.get("path") not in {INPUTS["roads"], "web/data/segments.geojson"}:
            raise ValueError("Expansion boundary source must be an existing repository road source")
        paths["scope_boundary"] = repo / boundary_source["path"]
        before["scope_boundary"] = sha256(paths["scope_boundary"])
        if boundary_source.get("sha256") != before["scope_boundary"]:
            raise ValueError("Expansion boundary source SHA-256 differs from the actual input")
    all_roads = load_features(paths["roads"], {"LineString"}, "seg_uid")
    all_buildings = load_features(paths["buildings"], {"Polygon", "MultiPolygon"}, "BUL_MAN_NO")
    pois = load_features(paths["poi"], {"Point"}, None)
    ledger = load_ledger(paths["building_ledger"])
    # The repository CSV is a byte-identical local copy of the recorded input.
    # Preserve its original provenance so the base and expansion can be merged.
    ledger["source"] = copy.deepcopy(sources["building_ledger"])
    original_buildings = _base_by_id(base.get("buildings"), "buildings")
    original_selected = _base_by_id([road for road in base.get("roads", []) if road.get("selected")], "selected roads")
    full_gis = scope.get("selection_mode", "polygon") == "all_available_gis"
    if full_gis:
        validate_full_source_extents(scope, {"roads": all_roads, "buildings": all_buildings}, before, area)
    selected_by_area = select_intersections(all_roads, area, "seg_uid", [road["source_id"] for road in base["roads"]])
    buildings_by_area = select_intersections(all_buildings, area, "BUL_MAN_NO", original_buildings)
    # Full mode selects complete arrays. The calls above additionally verify
    # that retained base source IDs are still present in those inputs.
    chosen_roads = all_roads if full_gis else selected_by_area
    chosen_buildings = all_buildings if full_gis else buildings_by_area
    new_buildings = [entry for entry in chosen_buildings if entry[1]["properties"]["BUL_MAN_NO"] not in original_buildings]
    # Include retained buildings in the one-ledger-row/one-footprint check, but
    # only apply computed heights to new records. Existing scene records win.
    heights, _ = prepare_heights(chosen_buildings, all_buildings, pois, ledger)
    route = unary_union([geometry for _, feature, geometry in chosen_roads if feature["properties"]["seg_uid"] in original_selected])
    road_output = []
    for _, feature, geometry in chosen_roads:
        source_id = feature["properties"]["seg_uid"]
        if source_id in original_selected:
            road = copy.deepcopy(original_selected[source_id])
        else:
            road = make_road(feature, geometry, origin, False)
            road["geometry_status"] = "whole_source_segment"
            road["points"] = distinct_display_points(road["points"], f"road {source_id}")
            road["width_display"] = serialize_width_display(
                road["width_display"], geometry, origin, f"road width {source_id}")
        road_output.append(road)
    building_output = copy.deepcopy(base["buildings"])
    for index, feature, geometry in new_buildings:
        properties = feature["properties"]
        building_output.append({
            "id": f"building:{properties['BUL_MAN_NO']}", "source_id": properties["BUL_MAN_NO"],
            "source_id_field": "BUL_MAN_NO", "source_path": INPUTS["buildings"], "source_feature_index": index,
            "name": properties.get("BULD_NM"), "polygons": distinct_display_polygons(
                polygon_parts(geometry, origin), f"building {properties['BUL_MAN_NO']}"),
            **heights[properties["BUL_MAN_NO"]], "source_properties": properties.copy(),
            "source_height_note": "h is published flo × 3.3; flo has missing/zero values replaced by 1. Neither is verified building height.",
            "distance_to_route_m": round(geometry.distance(route), 3),
        })
    # Width bands can extend beyond both centerlines and the display boundary.
    points = [[base["bounds"][0], base["bounds"][1]], [base["bounds"][2], base["bounds"][3]]]
    points += [point for road in road_output for point in road["points"]]
    points += [point for road in road_output for polygon in road["width_display"]["polygons"] for ring in polygon for point in ring]
    points += [point for building in building_output for polygon in building["polygons"] for ring in polygon for point in ring]
    bounds = [min(p[0] for p in points), min(p[1] for p in points), max(p[0] for p in points), max(p[1] for p in points)]
    source_output = [copy.deepcopy(sources[role]) for role in (*INPUTS, "building_ledger")]
    ledger_input = paths["building_ledger"]
    # Record the repository input, not the temporary checkout used to build it.
    # Explicit external copies still retain their actual provenance path.
    source_output[-1]["local_input_path"] = (
        ledger_input.relative_to(repo).as_posix() if ledger_input.is_relative_to(repo) else str(ledger_input)
    )
    scope_source = {
        "path": SCOPE_PATH if paths["scope"] == repo / SCOPE_PATH else str(paths["scope"]),
        "role": "expansion_scope", "sha256": before["scope"], "bytes": paths["scope"].stat().st_size,
        "source_crs": "EPSG:4326 (longitude, latitude)",
        "source_stage": "complete available GIS feature collections and display envelope" if full_gis
        else "user screenshot and existing GIS display boundary",
    }
    source_output.append(scope_source)
    if boundary_source:
        source_output.append({
            "path": boundary_source["path"], "role": "expansion_boundary", "sha256": before["scope_boundary"],
            "bytes": paths["scope_boundary"].stat().st_size, "source_crs": "EPSG:4326 (longitude, latitude)",
            "source_stage": "existing GIS centerlines used only for the display boundary",
        })
    if any(sha256(path) != before[role] for role, path in paths.items()):
        raise RuntimeError("An input changed during extraction; output was not written")
    if full_gis:
        for role, output, features, field in (("roads", road_output, all_roads, "seg_uid"),
                                               ("buildings", building_output, all_buildings, "BUL_MAN_NO")):
            ids = [item["source_id"] for item in output]
            if len(ids) != len(features) or len(set(ids)) != len(ids) or set(ids) != {
                feature["properties"][field] for _, feature, _ in features
            }:
                raise RuntimeError(f"Full GIS {role} output is not one-to-one with source features")
    return {
        "kind": "GIS_AREA_EXPANSION", "version": 1, "base_site_sha256": before["base"],
        "frame": copy.deepcopy(frame),
        "selection": {
            **scope, "scope_sha256": before["scope"], "selection_area_m2": round(area.area, 3),
            "building_selection": "all source footprints one-to-one; all base footprints retained" if full_gis
            else "complete source footprint intersecting buffered scope; all base footprints retained",
            "road_selection": "all source centerlines one-to-one; all base road source IDs retained" if full_gis
            else "complete source centerline intersecting buffered scope; all base road source IDs retained",
            "retained_base_buildings": len(original_buildings), "added_buildings": len(new_buildings),
            "road_count": len(road_output), "building_count": len(building_output),
        },
        "roads": road_output, "buildings": building_output, "bounds": bounds, "sources": source_output,
        "height_summary": height_summary(building_output, ledger["source"]),
        "warnings": [
            "현재 보유한 GIS 도로·건물 전체 원본 객체를 일대일로 포함한다. 범위 사각형은 자료의 표시 외접 범위이며 행정경계·현장 실측 또는 통행 판정 경계가 아니다." if full_gis
            else "사용자 지도와 기존 GIS를 비교한 표시 범위다. 행정경계·현장 실측 또는 통행 판정 경계가 아니다.",
            "경계에 걸친 도로와 건물은 원본 전체 형상을 유지해 표시 범위 밖으로 일부 이어질 수 있다.",
            "도로는 원본 중심선에 width_min_m을 대칭 적용한다. 실제 연석·교차로 면을 재현하지 않으며 건물과 겹치는 원본 폭도 임의로 줄이지 않는다.",
            "건물 높이는 기존 대장 연결 규칙을 유지하며 등록 높이를 우선한다. 없는 높이는 사용 가능한 층수×3.3m이고 층수도 없으면 미확인이다.",
            "확장 영역에는 도로·건물만 추가한다. 새 CCTV·펜스·담장·외관 장식·지형 경사는 추가하지 않는다.",
            "로컬 파생 검토 자료다. 출처별 재배포 조건을 확인하기 전 공개 배포하지 않는다.",
        ] + [f"도로 {road['seg_id'] or road['source_id']}의 폭 표시 띠는 1mm 반올림으로 인한 위상 손상을 피하려고 반올림 전 좌표를 보존했다. 폭·중심선 변경이나 실측 정확도 보증이 아니다."
             for road in road_output if road["width_display"].get("coordinate_serialization")],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scope", type=Path, help="Explicit WGS84 display-scope JSON; read only")
    parser.add_argument("--building-ledger", type=Path, help="Byte-identical copy of the base scene's ledger CSV; read only")
    args = parser.parse_args()
    started = time.perf_counter()
    scene = build_expansion(scope_path=args.scope, building_ledger=args.building_ledger)
    output = OUTPUT
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", newline="\n", dir=output.parent,
                                         prefix="expansion-", suffix=".tmp", delete=False) as stream:
            temporary = Path(stream.name)
            json.dump(scene, stream, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        os.replace(temporary, output)
    finally:
        if temporary is not None and temporary.exists():
            temporary.unlink()
    print(f"event=gis_expansion status=complete roads={len(scene['roads'])} buildings={len(scene['buildings'])} "
          f"total_s={time.perf_counter()-started:.3f} output=scene3d/gis/generated/expansion.json")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError) as exc:
        print(f"event=gis_expansion status=failed reason={str(exc)!r}", file=sys.stderr)
        raise SystemExit(1) from exc
