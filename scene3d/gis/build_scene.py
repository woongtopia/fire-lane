"""Build a local GIS review extract with sourced geometry and classified display heights."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import sys
import time
from pathlib import Path

from building_heights import load_ledger, prepare_heights
from pyproj import Transformer
from shapely.geometry import LineString, MultiPolygon, Polygon, shape
from shapely.ops import transform, unary_union

REPO = Path(__file__).resolve().parents[2]
SELECTED_IDS = (
    "DM-193315-283468-1GLE",  # DM00242: south bend by the corner shop
    "DM-193322-283550-1GLE",  # DM00245: main north/south segment
    "DM-193325-283628-1GLE",  # DM00247: north junction
)
ORIGIN_LONLAT = (126.92669160070326, 35.14774052254556)
# Preserve the published scene frame used by photo/building display adjustments.
# Reprojecting this origin can differ below a nanometre between PROJ platforms.
ORIGIN_METRIC = (193319.86059711163, 283487.9611762134)
FORWARD = Transformer.from_crs("EPSG:4326", "EPSG:5186", always_xy=True)
INVERSE = Transformer.from_crs("EPSG:5186", "EPSG:4326", always_xy=True)
INPUTS = {
    "roads": "data/processed/segments.geojson",
    "buildings": "web/data/buildings.geojson",
    "poi": "web/data/poi.geojson",
}
ACCEPTED_CRS = {
    "EPSG:4326", "urn:ogc:def:crs:EPSG::4326",
    "urn:ogc:def:crs:OGC:1.3:CRS84", "OGC:CRS84",
}
WIDTH_SOURCES = {"ngii1k", "ngii", "silpok"}


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def numeric_pair(value):
    if not isinstance(value, (list, tuple)) or len(value) != 2:
        raise ValueError("Expected a two-dimensional longitude/latitude pair")
    if any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in value):
        raise ValueError("Coordinate must be finite numeric longitude/latitude")
    lon, lat = value
    if not (-180 <= lon <= 180 and -90 <= lat <= 90):
        raise ValueError("Coordinate is outside EPSG:4326 longitude/latitude ranges")
    return lon, lat


def validate_coordinates(value):
    if not isinstance(value, (list, tuple)) or not value:
        raise ValueError("Empty or invalid coordinates")
    if isinstance(value[0], (list, tuple)):
        for child in value:
            validate_coordinates(child)
    else:
        numeric_pair(value)


def load_features(path: Path, geometry_types: set[str], id_field: str | None):
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or data.get("type") != "FeatureCollection" or not isinstance(data.get("features"), list):
        raise ValueError(f"{path.name}: expected a GeoJSON FeatureCollection")
    # RFC 7946 GeoJSON without a crs member is longitude/latitude WGS84.
    crs = data.get("crs")
    if crs is not None and (not isinstance(crs, dict) or not isinstance(crs.get("properties"), dict) or crs["properties"].get("name") not in ACCEPTED_CRS):
        raise ValueError(f"{path.name}: source CRS must be explicit WGS84 longitude/latitude")
    seen = set()
    features = []
    for index, feature in enumerate(data["features"]):
        context = f"{path.name} feature {index}"
        if not isinstance(feature, dict) or feature.get("type") != "Feature" or not isinstance(feature.get("properties"), dict):
            raise ValueError(f"{context}: missing feature properties")
        props = feature["properties"]
        if id_field:
            value = props.get(id_field)
            if isinstance(value, bool) or not isinstance(value, (str, int)) or not str(value).strip():
                raise ValueError(f"{context}: missing or invalid {id_field}")
            key = str(value)
            if key in seen:
                raise ValueError(f"{context}: duplicate {id_field}={key}")
            seen.add(key)
        geometry = feature.get("geometry")
        if not isinstance(geometry, dict) or geometry.get("type") not in geometry_types:
            raise ValueError(f"{context}: unsupported geometry type")
        validate_coordinates(geometry.get("coordinates"))
        geom = shape(geometry)
        if geom.is_empty or not geom.is_valid:
            raise ValueError(f"{context}: empty or invalid geometry; source was not repaired")
        features.append((index, feature, transform(FORWARD.transform, geom)))
    return features


def local_pair(point, origin):
    # Millimetre serialization quantization is not a claim of source accuracy.
    return [round(point[0] - origin[0], 3), round(point[1] - origin[1], 3)]


def polygon_parts(geometry, origin):
    """Return polygons -> rings (outer first, holes after) -> [east, north]."""
    if isinstance(geometry, Polygon):
        geometry = MultiPolygon([geometry])
    if not isinstance(geometry, MultiPolygon):
        raise ValueError("Expected Polygon or MultiPolygon")
    return [
        [[local_pair(p, origin) for p in polygon.exterior.coords]]
        + [[local_pair(p, origin) for p in ring.coords] for ring in polygon.interiors]
        for polygon in geometry.geoms
    ]


def line_parts(geometry):
    if isinstance(geometry, LineString):
        return [geometry] if geometry.length > 0 else []
    if hasattr(geometry, "geoms"):
        return [line for part in geometry.geoms for line in line_parts(part)]
    return []


def select_buildings(features, route, radius_m):
    # Keep complete footprints. Bounding boxes alone include unrelated properties.
    return [entry for entry in features if entry[2].distance(route) <= radius_m]


def make_width_display(properties, geometry, origin):
    """Represent a sourced segment minimum width; this is not a curb polygon."""
    raw_source = properties.get("width_src")
    source = raw_source if isinstance(raw_source, str) and raw_source.strip() else None
    verified = properties.get("width_verified")
    display = {
        "status": "MISSING_WIDTH", "width_m": None,
        "source_field": "width_min_m", "source": source,
        "field_verified": verified if isinstance(verified, bool) else None,
        "polygons": [], "reason": "구간 최소폭 값이 없어 폭에 따른 면을 표시하지 않는다.",
    }
    width = properties.get("width_min_m")
    if width is None:
        return display
    if isinstance(width, bool) or not isinstance(width, (int, float)) or not math.isfinite(width) or width <= 0:
        display.update(status="INVALID_WIDTH", reason="구간 최소폭이 양수 유한 숫자가 아니어서 폭에 따른 면을 표시하지 않는다.")
        return display
    maximum = properties.get("width_max_m")
    if maximum is not None and (isinstance(maximum, bool) or not isinstance(maximum, (int, float)) or not math.isfinite(maximum) or maximum <= 0 or maximum < width):
        display.update(status="INVALID_WIDTH", reason="함께 저장된 최대폭이 유효하지 않거나 최소폭보다 작아 폭에 따른 면을 표시하지 않는다. 최대폭으로 대신하지 않는다.")
        return display
    if source not in WIDTH_SOURCES:
        reason = "최소폭의 출처가 없어 폭에 따른 면을 표시하지 않는다." if source is None else "지원하지 않는 최소폭 출처여서 폭에 따른 면을 표시하지 않는다."
        display.update(status="MISSING_SOURCE", reason=reason)
        return display
    # Flat ends do not extend past source endpoints. Bevel joins are a display
    # convention for bends, not a reconstruction of intersection or curb shapes.
    band = geometry.buffer(width / 2, cap_style="flat", join_style="bevel")
    display.update(
        status="GIS_DERIVED_MIN_WIDTH", width_m=width,
        polygons=polygon_parts(band, origin),
        reason="기존 GIS 구간 최소폭을 중심선 양쪽에 절반씩 적용한 등폭 표시다. 실제 연석 경계·최소폭 위치·교차로 형상은 미확인이다.",
    )
    return display


def make_road(feature, geometry, origin, selected, part_index=0, part_count=1):
    props = feature["properties"]
    source_id = props["seg_uid"]
    road = {
        "id": source_id if part_count == 1 else f"{source_id}:part:{part_index}",
        "source_id": source_id,
        "source_id_field": "seg_uid",
        "source_path": INPUTS["roads"],
        "seg_id": props.get("seg_id"),
        "name": props.get("road_name"),
        "points": [local_pair(p, origin) for p in geometry.coords],
        "selected": selected,
        "geometry_status": "whole_source_segment" if selected else "clipped_context_centerline",
        "source_properties": props.copy(),
    }
    road["width_display"] = make_width_display(props, geometry, origin)
    return road


def build_scene(repo: Path = REPO, building_radius_m: float = 30, context_radius_m: float = 40, building_ledger: Path | None = None):
    started = time.perf_counter()
    if not (math.isfinite(building_radius_m) and 0 < building_radius_m <= 100):
        raise ValueError("Building context radius must be in (0, 100] metres")
    if not (math.isfinite(context_radius_m) and 0 < context_radius_m <= 100):
        raise ValueError("Road context radius must be in (0, 100] metres")
    repo = repo.resolve()
    paths = {key: repo / value for key, value in INPUTS.items()}
    if building_ledger is not None:
        paths["building_ledger"] = Path(building_ledger).resolve()
    before = {key: sha256(path) for key, path in paths.items()}
    ledger = load_ledger(paths["building_ledger"]) if building_ledger is not None else None
    roads = load_features(paths["roads"], {"LineString"}, "seg_uid")
    buildings = load_features(paths["buildings"], {"Polygon", "MultiPolygon"}, "BUL_MAN_NO")
    pois = load_features(paths["poi"], {"Point"}, None)
    loaded = time.perf_counter()
    by_id = {feature["properties"]["seg_uid"]: (feature, geom) for _, feature, geom in roads}
    missing = set(SELECTED_IDS) - set(by_id)
    if missing:
        raise ValueError(f"Selected GIS segment IDs missing: {sorted(missing)}")
    selected = [by_id[key] for key in SELECTED_IDS]
    # Geometry is displayed exactly as stored. Refuse a disconnected route instead
    # of drawing an invented connecting line or snapping to a business POI.
    for (_, previous), (_, following) in zip(selected, selected[1:], strict=False):
        if previous.coords[-1] != following.coords[0]:
            raise ValueError("Selected source segment endpoints do not connect in south-to-north order")
    route = unary_union([geom for _, geom in selected])
    origin = ORIGIN_METRIC
    selected_roads = [make_road(feature, geom, origin, True) for feature, geom in selected]
    context_roads = []
    clip_area = route.buffer(context_radius_m)
    for _, feature, geom in roads:
        if feature["properties"]["seg_uid"] in SELECTED_IDS or not geom.intersects(clip_area):
            continue
        parts = line_parts(geom.intersection(clip_area))
        context_roads.extend(make_road(feature, part, origin, False, i, len(parts)) for i, part in enumerate(parts))
    road_output = selected_roads + context_roads
    selected_buildings = select_buildings(buildings, route, building_radius_m)
    heights, height_summary = prepare_heights(selected_buildings, buildings, pois, ledger)
    building_output = []
    for index, feature, geom in selected_buildings:
        props = feature["properties"]
        building_output.append({
            "id": f"building:{props['BUL_MAN_NO']}",
            "source_id": props["BUL_MAN_NO"],
            "source_id_field": "BUL_MAN_NO",
            "source_path": INPUTS["buildings"],
            "source_feature_index": index,
            "name": props.get("BULD_NM"),
            "polygons": polygon_parts(geom, origin),
            **heights[props["BUL_MAN_NO"]],
            "source_properties": props.copy(),
            "source_height_note": "h is published flo × 3.3; flo has missing/zero values replaced by 1. Neither is verified building height.",
            "distance_to_route_m": round(geom.distance(route), 3),
        })
    landmarks = []
    for label in ("코너베이크샵", "밀물", "아비오"):
        matches = [(index, feature, geom) for index, feature, geom in pois if feature["properties"].get("name") == label]
        # A duplicate business name elsewhere must not silently change the anchor.
        matches = [entry for entry in matches if entry[2].distance(route) <= context_radius_m]
        if len(matches) != 1:
            raise ValueError(f"Expected one nearby landmark named {label!r}, found {len(matches)}")
        index, feature, geom = matches[0]
        props = feature["properties"]
        landmarks.append({
            "id": f"poi-record:{index}", "source_id": None,
            "source_feature_index": index, "source_path": INPUTS["poi"],
            "label": label, "address": props.get("addr"),
            "point": local_pair(geom.coords[0], origin),
            "location_status": "published_business_poi_not_road_endpoint",
            "source_id_status": "source_has_no_stable_poi_id; record index is local to source hash",
        })
    alcc = [entry for entry in selected_buildings if entry[1]["properties"]["BUL_MAN_NO"] == 13655]
    if len(alcc) != 1 or alcc[0][1]["properties"].get("BULD_NM") != "ALCC":
        raise ValueError("Expected nearby ALCC building BUL_MAN_NO=13655")
    landmarks.append({
        "id": "building-label:13655", "source_id": 13655,
        "source_id_field": "BUL_MAN_NO", "source_path": INPUTS["buildings"],
        "label": "동계천로 162 · ALCC", "point": local_pair(alcc[0][2].centroid.coords[0], origin),
        "location_status": "building_centroid_not_entrance",
        "address_status": "user_selected_landmark_address; not present in web building properties",
    })
    included = [geom for _, _, geom in selected_buildings] + [clip_area]
    min_e, min_n, max_e, max_n = unary_union(included).bounds
    bounds = [round(min_e-origin[0], 3), round(min_n-origin[1], 3), round(max_e-origin[0], 3), round(max_n-origin[1], 3)]
    for road in road_output:
        for polygon in road["width_display"]["polygons"]:
            for ring in polygon:
                for east, north in ring:
                    bounds = [min(bounds[0], east), min(bounds[1], north), max(bounds[2], east), max(bounds[3], north)]
    single_sample_warnings = [
        f"{'선택' if road['selected'] else '주변'} {road['seg_id'] or road['source_id']}의 기존 GIS 폭 {road['width_display']['width_m']:g}m는 표본 1개로 기록되어 현장 확인이 필요하다. 표시 폭은 원본 값대로 유지한다."
        for road in road_output
        if road["width_display"]["status"] == "GIS_DERIVED_MIN_WIDTH"
        and road["source_properties"].get("n_sample") == 1
        and not isinstance(road["source_properties"].get("n_sample"), bool)
    ]
    sources = [
        {
            "path": INPUTS[key], "sha256": before[key], "bytes": paths[key].stat().st_size,
            "role": key, "source_crs": "EPSG:4326 (longitude, latitude)",
            "source_stage": "processed GIS" if key == "roads" else "published GIS derivative",
            "license_status": "local review only; redistribution conditions not established by this extract",
        }
        for key in INPUTS
    ]
    if ledger is not None:
        sources.append(ledger["source"])
    # Re-read hashes after all processing; also exercised by source immutability tests.
    if any(sha256(path) != before[key] for key, path in paths.items()):
        raise RuntimeError("An input changed during extraction; output was not written")
    ended = time.perf_counter()
    return {
        "kind": "REAL_GIS_REVIEW", "version": 1,
        "frame": {
            "source_crs": "EPSG:4326", "metric_crs": "EPSG:5186", "origin": list(origin),
            "origin_lonlat": list(ORIGIN_LONLAT), "units": "m", "ground_axes": ["east", "north"],
            "height_axis": "up", "coordinate_quantization_m": 0.001,
            "elevation_status": "unknown; two-dimensional ground plane, source DEM z is not used",
        },
        "selection": {
            "label": "코너베이크샵 ↔ 동계천로 162", "candidate": "B",
            "status": "provisional_source_segment_endpoints",
            "reason": "사용자가 선택한 남쪽 모퉁이까지의 세 구간 전체를 표시한다. 사업장 POI는 도로 끝점이나 연석 경계로 사용하지 않는다.",
            "road_ids": list(SELECTED_IDS), "route_length_m": round(route.length, 3),
            "endpoint_rule": "whole source segments in south-to-north order; no POI snapping or invented connection",
            "endpoints_lonlat": [list(selected[0][0]["geometry"]["coordinates"][0]), list(selected[-1][0]["geometry"]["coordinates"][-1])],
            "endpoints_local": [selected_roads[0]["points"][0], selected_roads[-1]["points"][-1]],
            "building_selection": {"method": "complete footprint if metric distance to selected centerlines <= radius", "radius_m": building_radius_m},
            "context_roads": {"method": "clip centerlines to metric route buffer", "radius_m": context_radius_m},
        },
        "roads": road_output, "buildings": building_output,
        "height_summary": height_summary,
        "landmarks": landmarks, "bounds": bounds, "sources": sources,
        "warnings": [
            "실제 GIS 평면 형상 확인용이다. 현장 실측·장면 계약 합의·차량 배치 검수 완료를 뜻하지 않는다.",
            "선택 구간과 주변 도로는 기존 GIS의 width_min_m을 중심선 양쪽에 절반씩 적용한 등폭 면으로 표시한다. 실제 연석 경계나 편집 허용 구역이 아니다.",
            "구간 최소폭의 위치와 좌우 비대칭, 교차로 원형은 재현하지 않았다. 폭이 없거나 유효하지 않으면 인접 구간이나 최대폭으로 대신하지 않는다.",
            "건물 높이는 확실히 연결된 건축물대장 등록값을 우선하며, 나머지는 사용 가능한 층수×3.3m 추정이다. 층수조차 없으면 높이를 미확인으로 유지한다.",
            "기존 GIS flo의 1층은 실제 1층과 원층수 0·결측의 보정값을 구분할 수 없다. POI·건물명이 모호하거나 주·부속 건물을 구분할 수 없으면 대장 높이를 적용하지 않는다.",
            "지형 고도·건물 바닥고·CCTV 높이·방향·화각은 적용하지 않았다. CCTV가 모퉁이까지 본다는 설명의 실제 촬영 범위는 미검증이다.",
            "도로 seg_uid는 기존 파생 ID다. 원천 RDS_MAN_NO, 건물 BD_MGT_SN·주소 결합키와 원본 raw/norm 자료는 이 입력에 없다.",
            "건물과 POI는 기존 웹 출력의 소수점 여섯 자리 좌표를 사용한다. 미터 단위 변환이 현장 정확도를 보장하지 않는다.",
            "현장 끝점·연석·진입 경계는 미확정이다. 도로명/기초번호 라벨 대신 seg_uid와 지도상의 기준점을 함께 확인한다.",
            "로컬 파생 검토 자료다. 출처별 재배포 조건을 확인하기 전 공개 배포하지 않는다.",
        ] + single_sample_warnings,
        "timings": {"load_validate_project_s": round(loaded-started, 6), "extract_hash_verify_s": round(ended-loaded, 6), "total_s": round(ended-started, 6)},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--building-radius-m", type=float, default=30)
    parser.add_argument("--context-radius-m", type=float, default=40)
    parser.add_argument("--building-ledger", type=Path, help="Explicit local building ledger CSV; source is read only")
    args = parser.parse_args()
    # Single fixed output boundary prevents accidental writes over GIS originals.
    output = Path(__file__).resolve().parent / "generated" / "site.json"
    scene = build_scene(building_radius_m=args.building_radius_m, context_radius_m=args.context_radius_m, building_ledger=args.building_ledger)
    output.parent.mkdir(parents=True, exist_ok=True)
    temp = output.with_suffix(".tmp")
    temp.write_text(json.dumps(scene, ensure_ascii=False, separators=(",", ":"), allow_nan=False), encoding="utf-8")
    os.replace(temp, output)
    print(f"event=gis_extract status=complete selected_roads={len(SELECTED_IDS)} roads={len(scene['roads'])} buildings={len(scene['buildings'])} total_s={scene['timings']['total_s']} output=scene3d/gis/generated/site.json")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError) as exc:
        print(f"event=gis_extract status=failed reason={str(exc)!r}", file=sys.stderr)
        raise SystemExit(1) from exc
