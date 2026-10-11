"""Generate a provisional road-width display and GIS review layer, never GIS input."""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import math
from pathlib import Path

from pyproj import Transformer
from shapely import union
from shapely.geometry import LineString, Polygon, mapping
from shapely.ops import transform

REPO = Path(__file__).resolve().parents[2]
MANIFEST_PATH = REPO / "scene3d/data/gctv14-road-width-review.json"
EXPANSION_PATH = REPO / "scene3d/gis/generated/expansion.json"
JS_PATH = REPO / "scene3d/data/gctv14-road-width-review.generated.js"
GEOJSON_PATH = REPO / "scene3d/data/gctv14-road-width-review.geojson"
STATUS = "PROVISIONAL_MAP_MEASUREMENT"


def positive_width(value, label):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not 0 < value <= 100:
        raise ValueError(f"{label} must be finite and in (0, 100] metres")
    return value


def validate_manifest(manifest, expansion):
    if not isinstance(manifest, dict) or manifest.get("version") != 1 or manifest.get("status") != STATUS:
        raise ValueError("Review must be version 1 and PROVISIONAL_MAP_MEASUREMENT")
    if not isinstance(manifest.get("enabled"), bool) or not isinstance(manifest.get("review_id"), str) or not manifest["review_id"]:
        raise ValueError("Review enabled/review_id is invalid")
    frame = manifest.get("frame", {})
    if (frame != expansion.get("frame") or frame.get("metric_crs") != "EPSG:5186"
            or frame.get("source_crs") != "EPSG:4326" or frame.get("units") != "m"
            or frame.get("ground_axes") != ["east", "north"]):
        raise ValueError("Review coordinate frame differs from the source expansion")
    origin = frame.get("origin")
    if not isinstance(origin, list) or len(origin) != 2 or any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in origin):
        raise ValueError("Review origin must be a finite metric coordinate pair")
    if manifest.get("expansion_side") not in {"symmetric", "east_preserve_west"}:
        raise ValueError("Review expansion_side is unsupported")
    evidence = manifest.get("evidence", {})
    widths = evidence.get("range_m")
    if not isinstance(widths, list) or len(widths) != 2:
        raise ValueError("Measurement range_m must contain two positive widths")
    lo, hi = [positive_width(value, "Measurement range") for value in widths]
    if lo > hi or evidence.get("method") != "USER_NAVER_MAP_DISTANCE":
        raise ValueError("Measurement range/method is invalid")
    count = evidence.get("sample_count")
    if isinstance(count, bool) or not isinstance(count, int) or count <= 0:
        raise ValueError("Measurement sample_count must be a positive integer")
    if not isinstance(evidence.get("note"), str) or not evidence["note"].strip():
        raise ValueError("Measurement limitations must be recorded")
    roads = manifest.get("roads")
    if not isinstance(roads, list) or not roads:
        raise ValueError("Review roads must be nonempty")
    sources = {}
    for road in expansion.get("roads", []):
        if road.get("id") in sources:
            raise ValueError("Source expansion has duplicate road IDs")
        sources[road.get("id")] = road
    seen = set()
    source_hashes = {source.get("path"): source.get("sha256") for source in expansion.get("sources", [])}
    for road in roads:
        if not isinstance(road, dict) or road.get("id") in seen:
            raise ValueError("Review road IDs must be unique")
        seen.add(road.get("id"))
        source = sources.get(road.get("id"))
        if source is None:
            raise ValueError(f"Review source road is absent: {road.get('id')}")
        for key in ("id", "source_id", "source_path", "seg_id"):
            if road.get(key) != source.get(key):
                raise ValueError(f"{road['id']}: source {key} changed")
        digest = road.get("source_sha256")
        if not isinstance(digest, str) or len(digest) != 64 or digest != source_hashes.get(road["source_path"]):
            raise ValueError(f"{road['id']}: source SHA-256 differs from the expansion")
        for expected, key in (("expected_points", "points"), ("expected_width_display", "width_display")):
            if road.get(expected) != source.get(key):
                raise ValueError(f"{road['id']}: source {key} changed")
        width = positive_width(road.get("proposed_width_m"), "Proposed width")
        original = positive_width(source["width_display"].get("width_m"), "Original display width")
        kind = road.get("review_kind")
        if kind == "width":
            if not lo <= width <= hi:
                raise ValueError(f"{road['id']}: proposed width is outside the recorded measurement range")
            if manifest["expansion_side"] == "east_preserve_west" and width < original:
                raise ValueError("east_preserve_west supports widening only")
            if road.get("geometry_adjustment") is not None:
                raise ValueError("Width review cannot also declare a smooth connection")
        elif kind == "connection":
            if width != original:
                raise ValueError("Connection review must retain the original GIS width")
            adjustment = road.get("geometry_adjustment", {})
            if not isinstance(adjustment, dict):
                raise ValueError("Connection geometry_adjustment must be an object")
            step = adjustment.get("sample_step_m")
            if (adjustment.get("kind") != "smooth_connection" or isinstance(step, bool)
                    or not isinstance(step, (int, float)) or not math.isfinite(step) or not 0.1 <= step <= 5):
                raise ValueError("Connection requires smooth_connection and a sample step in [0.1, 5] metres")
            if road.get("display_join") is not None:
                raise ValueError("Connection already defines its display join")
        else:
            raise ValueError("Review kind must be width or connection")
        joins = [road[key] for key in ("display_join", "geometry_adjustment") if road.get(key) is not None]
        for join in joins:
            if (not isinstance(join, dict) or join.get("from_road_id") not in seen
                    or join["from_road_id"] == road["id"] or not isinstance(join.get("note"), str) or not join["note"].strip()):
                raise ValueError("Display connection must refer to an earlier review road and record its reason")
        if road.get("display_join") and road["display_join"].get("kind") != "previous_display_end":
            raise ValueError("Display join kind must be previous_display_end")
        end_join = road.get("end_join")
        if end_join is not None:
            if not isinstance(end_join, dict) or end_join.get("kind") != "next_source_start":
                raise ValueError("End join kind must be next_source_start")
            next_source = sources.get(end_join.get("id"))
            if next_source is None or next_source["id"] == road["id"]:
                raise ValueError("End join must refer to another source road")
            for key in ("id", "source_id", "source_path", "seg_id"):
                if end_join.get(key) != next_source.get(key):
                    raise ValueError(f"{road['id']}: end join source {key} changed")
            for expected, key in (("expected_points", "points"), ("expected_width_display", "width_display")):
                if end_join.get(expected) != next_source.get(key):
                    raise ValueError(f"{road['id']}: end join source {key} changed")
            if end_join.get("source_sha256") != source_hashes.get(end_join["source_path"]):
                raise ValueError("End join source SHA-256 differs from the expansion")
            if road["expected_points"][-1] != end_join["expected_points"][0]:
                raise ValueError("End join source endpoint does not match")
            if not isinstance(end_join.get("note"), str) or not end_join["note"].strip():
                raise ValueError("End join must record its display-only reason")
        points = road["expected_points"]
        if not isinstance(points, list) or len(points) < 2 or any(not isinstance(p, list) or len(p) != 2 or any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in p) for p in points):
            raise ValueError(f"{road['id']}: source points are invalid")
        line = LineString(points)
        if not line.is_valid or not line.is_simple or line.length <= 0:
            raise ValueError(f"{road['id']}: source line is invalid")


def add_bevel_wedge(band, previous_points, previous_width, next_points, next_width):
    """Fill only the outer triangle between two flat caps at a shared endpoint."""
    point = previous_points[-1]
    if point != next_points[0]:
        raise ValueError("Bevel connection requires an identical display endpoint")
    before, after = previous_points[-2], next_points[1]
    incoming = [point[0] - before[0], point[1] - before[1]]
    outgoing = [after[0] - point[0], after[1] - point[1]]
    incoming_length, outgoing_length = math.hypot(*incoming), math.hypot(*outgoing)
    if min(incoming_length, outgoing_length) <= 0:
        raise ValueError("Bevel connection requires nonzero adjacent segments")
    incoming = [value / incoming_length for value in incoming]
    outgoing = [value / outgoing_length for value in outgoing]
    turn = incoming[0] * outgoing[1] - incoming[1] * outgoing[0]
    if abs(turn) < 1e-9:
        return band
    side = -1 if turn > 0 else 1
    corners = [[point[0] - direction[1] * side * width / 2,
                point[1] + direction[0] * side * width / 2]
               for direction, width in ((incoming, previous_width), (outgoing, next_width))]
    wedge = Polygon([point, *corners])
    # A 1 mm overlay grid matches display serialization and prevents numerical
    # slivers where the wedge touches a cap. No area-wide hull or buffer is used.
    return union(band, wedge, grid_size=0.001)


def display_geometry(road, expansion_side, previous_roads=None):
    """Return display-only line and band. GIS points remain in expected_points."""
    line = LineString(road["expected_points"])
    offset = 0.0
    previous_roads = previous_roads or {}
    if road.get("review_kind") == "connection":
        adjustment = road["geometry_adjustment"]
        previous = previous_roads[adjustment["from_road_id"]]
        target = previous["display_points"][-1]
        dx, dy = target[0] - line.coords[0][0], target[1] - line.coords[0][1]
        length = line.length
        step = adjustment["sample_step_m"]
        distances = [index * step for index in range(math.ceil(length / step))] + [length]
        shifted_points = []
        for distance in distances:
            point = line.interpolate(distance)
            t = distance / length
            weight = 1 - 3 * t * t + 2 * t * t * t
            shifted_points.append([point.x + dx * weight, point.y + dy * weight])
        shifted_points[0] = target[:]
        shifted_points[-1] = list(line.coords[-1])
        line = LineString(shifted_points)
    elif expansion_side == "east_preserve_west":
        offset = round((road["proposed_width_m"] - road["expected_width_display"]["width_m"]) / 2, 6)
        if offset:
            # Both study segments run nearly north/south. Choosing by centroid
            # also handles an otherwise identical source line stored in reverse.
            candidates = [line.parallel_offset(offset, side, join_style="bevel") for side in ("left", "right")]
            shifted = max(candidates, key=lambda item: item.centroid.x)
            if not isinstance(shifted, LineString) or shifted.is_empty or shifted.centroid.x <= line.centroid.x:
                raise ValueError(f"{road['id']}: cannot form an eastward display offset")
            if math.dist(shifted.coords[0], line.coords[0]) > math.dist(shifted.coords[-1], line.coords[0]):
                shifted = LineString(list(shifted.coords)[::-1])
            line = shifted
    points = [[round(x, 3), round(y, 3)] for x, y in line.coords]
    if road.get("display_join"):
        points[0] = previous_roads[road["display_join"]["from_road_id"]]["display_points"][-1][:]
    line = LineString(points)
    if not line.is_valid or not line.is_simple or line.length <= 0:
        raise ValueError(f"{road['id']}: display offset is invalid after serialization")
    band = line.buffer(road["proposed_width_m"] / 2, cap_style="flat", join_style="bevel")
    start_join = road.get("display_join") or road.get("geometry_adjustment")
    if start_join:
        previous = previous_roads[start_join["from_road_id"]]
        band = add_bevel_wedge(band, previous["display_points"], previous["proposed_width_m"],
                              points, road["proposed_width_m"])
    if road.get("end_join"):
        following = road["end_join"]
        band = add_bevel_wedge(band, points, road["proposed_width_m"], following["expected_points"],
                              following["expected_width_display"]["width_m"])
    if not isinstance(band, Polygon) or band.is_empty or not band.is_valid:
        raise ValueError(f"{road['id']}: width band is not a valid polygon")
    rings = [[[round(x, 3), round(y, 3)] for x, y in ring.coords] for ring in [band.exterior, *band.interiors]]
    serialized_band = Polygon(rings[0], rings[1:])
    if not serialized_band.is_valid or serialized_band.is_empty or serialized_band.area <= 0:
        raise ValueError(f"{road['id']}: width polygon is invalid after serialization")
    return points, [rings], serialized_band, offset


def build_review(manifest, expansion, manifest_sha256):
    validate_manifest(manifest, expansion)
    generated = copy.deepcopy(manifest)
    generated["source_manifest_sha256"] = manifest_sha256
    transformer = Transformer.from_crs("EPSG:5186", "EPSG:4326", always_xy=True)
    ox, oy = manifest["frame"]["origin"]

    def to_lonlat(x, y, z=None):
        # Shapely may first try vector inputs, then fall back to scalar inputs.
        return transformer.transform(x + ox, y + oy)

    features = []
    previous_roads = {}
    for road in generated["roads"]:
        points, polygons, band, offset = display_geometry(road, manifest["expansion_side"], previous_roads)
        road.update(display_points=points, polygons=polygons, offset_m=offset)
        previous_roads[road["id"]] = road
        connection = road["review_kind"] == "connection"
        evidence = ({"date": manifest["evidence"]["date"], "method": "USER_REQUESTED_CONNECTION",
                     "note": road["geometry_adjustment"]["note"], "field_verified": False,
                     "reference_images": manifest["evidence"].get("reference_images", [])}
                    if connection else copy.deepcopy(manifest["evidence"]))
        features.append({
            "type": "Feature", "id": road["id"],
            "properties": {
                "review_id": manifest["review_id"],
                "status": "GIS_WIDTH_CONNECTION_REVIEW" if connection else manifest["status"],
                "review_kind": road["review_kind"],
                "enabled": manifest["enabled"], "id": road["id"], "source_id": road["source_id"],
                "seg_id": road["seg_id"], "source_path": road["source_path"],
                "old_width_m": road["expected_width_display"]["width_m"],
                "proposed_width_m": road["proposed_width_m"],
                "expansion_side": None if connection else manifest["expansion_side"], "display_offset_m": offset,
                "field_verified": False, "formal_gis_applied": False,
                "width_basis": "GIS_MIN_WIDTH_RETAINED" if connection else "USER_MAP_RANGE_MIDPOINT",
                "measurement_range_m": None if connection else manifest["evidence"]["range_m"],
                "evidence": evidence,
                "geometry_provenance": copy.deepcopy(road.get("geometry_adjustment") or road.get("display_join")),
                "end_join": copy.deepcopy(road.get("end_join")),
                "source_manifest_sha256": manifest_sha256,
                "note": ("원본 GIS 폭을 유지하고 사용자 요청으로 표시 연결선만 완만하게 보정한 면. 실측 위치·정식 GIS 반영이 아님."
                         if connection else "지도 거리 측정에 따른 임시 검토용 표시 면. 실측 연석·유효 통행 폭·정식 GIS 자료가 아님."),
            },
            "geometry": mapping(transform(to_lonlat, band)),
        })
    geojson = {
        "type": "FeatureCollection", "name": manifest["review_id"],
        "coordinate_note": "EPSG:4326 / longitude, latitude; source local EPSG:5186 + frame.origin",
        "features": features,
    }
    return generated, geojson


def render_outputs(manifest_bytes, expansion):
    manifest = json.loads(manifest_bytes.decode("utf-8"))
    digest = hashlib.sha256(manifest_bytes).hexdigest()
    generated, geojson = build_review(manifest, expansion, digest)
    js = "// Generated by scene3d/gis/build_road_width_review.py; edit the JSON manifest instead.\n"
    js += "export const ROAD_WIDTH_REVIEW = " + json.dumps(generated, ensure_ascii=False, indent=2, allow_nan=False) + ";\n"
    return js.encode("utf-8"), (json.dumps(geojson, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode("utf-8")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Check that both derived files match the manifest, without writing")
    args = parser.parse_args(argv)
    manifest_bytes = MANIFEST_PATH.read_bytes()
    manifest = json.loads(manifest_bytes.decode("utf-8"))
    expansion = json.loads(EXPANSION_PATH.read_text(encoding="utf-8"))
    validate_manifest(manifest, expansion)
    for relative_path, expected_hash in {road["source_path"]: road["source_sha256"] for road in manifest["roads"]}.items():
        source_path = (REPO / relative_path).resolve()
        if not source_path.is_relative_to(REPO) or hashlib.sha256(source_path.read_bytes()).hexdigest() != expected_hash:
            raise ValueError(f"Original source SHA-256 changed: {relative_path}")
    js, geojson = render_outputs(manifest_bytes, expansion)
    outputs = [(JS_PATH, js), (GEOJSON_PATH, geojson)]
    if args.check:
        stale = [path.name for path, content in outputs if not path.exists() or path.read_bytes() != content]
        if stale:
            raise ValueError("Review outputs are missing or stale: " + ", ".join(stale))
        print("Road width review: both derived outputs match the manifest.")
    else:
        # Validate and render everything before touching either derived file.
        # The manifest, original source GIS and existing expansion are never written.
        for path, content in outputs:
            path.write_bytes(content)
        print("Road width review: wrote display JS and EPSG:4326 review GeoJSON.")


if __name__ == "__main__":
    main()
