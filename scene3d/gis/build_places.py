"""Build all GIS place labels in the existing 3D frame without snapping source positions."""

from __future__ import annotations

import argparse
import copy
import json
import math
import os
import tempfile
from collections import Counter
from pathlib import Path

from build_scene import FORWARD, INPUTS, REPO, load_features, local_pair, numeric_pair, sha256
from shapely import STRtree
from shapely.geometry import Point, shape

BASE_PATH = "scene3d/gis/generated/site.json"
OUTPUT_PATH = "scene3d/gis/generated/places.json"
SOURCE_ROLES = ("poi", "buildings")


def validate_frame(base):
    if (not isinstance(base, dict) or base.get("kind") != "REAL_GIS_REVIEW"
            or type(base.get("version")) is not int or base["version"] != 1):
        raise ValueError("Base scene must be REAL_GIS_REVIEW version 1")
    frame = base.get("frame")
    expected = {
        "source_crs": "EPSG:4326", "metric_crs": "EPSG:5186", "units": "m",
        "ground_axes": ["east", "north"], "height_axis": "up",
        "coordinate_quantization_m": 0.001,
    }
    if not isinstance(frame, dict) or any(frame.get(key) != value for key, value in expected.items()):
        raise ValueError("Base frame must use EPSG:5186 east/north metres and 0.001 m serialization")
    origin = frame.get("origin")
    if (not isinstance(origin, list) or len(origin) != 2
            or any(isinstance(value, bool) or not isinstance(value, (int, float))
                   or not math.isfinite(value) for value in origin)):
        raise ValueError("Base frame origin must be two finite metric coordinates")
    lonlat = numeric_pair(frame.get("origin_lonlat"))
    projected = FORWARD.transform(*lonlat, errcheck=True)
    if any(abs(metric - reference) > 0.001 for metric, reference in zip(projected, origin, strict=True)):
        raise ValueError("Base frame origin and origin_lonlat differ by more than 0.001 m")
    return frame


def building_match(point, tree, geometries, identifiers):
    """Link only unambiguous interiors of original WGS84 footprints, including holes."""
    inside = []
    boundary = False
    for index in tree.query(point):
        geometry = geometries[index]
        if geometry.contains(point):
            inside.append(identifiers[index])
        elif geometry.touches(point):
            boundary = True
    if len(inside) > 1:
        return None, "multiple_containing_buildings"
    if boundary:
        return None, "on_building_boundary"
    if inside:
        return inside[0], "unique_containment"
    return None, "no_containing_building"


def verify_inputs(paths, hashes):
    for role, path in paths.items():
        if sha256(path) != hashes[role]:
            raise RuntimeError(f"{role} input changed during place generation; previous output preserved")


def _prepare(repo):
    paths = {role: repo / INPUTS[role] for role in SOURCE_ROLES}
    paths["base"] = repo / BASE_PATH
    before = {role: sha256(path) for role, path in paths.items()}
    base = json.loads(paths["base"].read_text(encoding="utf-8"))
    frame = validate_frame(base)
    sources = base.get("sources")
    if not isinstance(sources, list) or any(not isinstance(source, dict) for source in sources):
        raise ValueError("Base source records must be an array")
    selected_sources = []
    for role in SOURCE_ROLES:
        matches = [source for source in sources if source.get("role") == role]
        if (len(matches) != 1 or matches[0].get("path") != INPUTS[role]
                or matches[0].get("sha256") != before[role]):
            raise ValueError(f"Base {role} source path or SHA-256 differs; regenerate the base first")
        selected_sources.append(copy.deepcopy(matches[0]))

    pois = load_features(paths["poi"], {"Point"}, None)
    buildings = load_features(paths["buildings"], {"Polygon", "MultiPolygon"}, "BUL_MAN_NO")
    identifiers = [feature["properties"]["BUL_MAN_NO"] for _, feature, _ in buildings]
    if any(type(identifier) is not int for identifier in identifiers):
        raise ValueError("Building BUL_MAN_NO must be an integer")
    # Containment uses untouched source polygons, not rounded/projected display geometry.
    geometries = [shape(feature["geometry"]) for _, feature, _ in buildings]
    tree = STRtree(geometries)
    places = []
    for index, feature, projected in pois:
        props = feature["properties"]
        label, address = props.get("name"), props.get("addr")
        if not isinstance(label, str) or not label.strip() or not isinstance(address, str):
            raise ValueError(f"POI feature {index}: expected a nonempty name and string address")
        lonlat = feature["geometry"]["coordinates"]
        point = local_pair(projected.coords[0], frame["origin"])
        if not all(math.isfinite(value) for value in point):
            raise ValueError(f"POI feature {index}: projected coordinates are not finite")
        building_id, reason = building_match(Point(lonlat), tree, geometries, identifiers)
        places.append({
            "id": f"poi-record:{index}", "label": label, "address": address, "point": point,
            "source_path": INPUTS["poi"], "source_feature_index": index,
            "source_lonlat": list(lonlat), "building_source_id": building_id,
            "building_match_reason": reason,
        })
    verify_inputs(paths, before)
    return {
        "version": 1, "frame": copy.deepcopy(frame), "site_sha256": before["base"],
        "sources": selected_sources, "places": places,
        "source_id_status": "POI record indexes are local to the recorded source hash, not stable business identifiers",
        "position_status": "GIS source coordinates; millimetre serialization is not surveyed accuracy",
        "building_match_policy": "unique strict containment in original WGS84 footprints; boundaries and overlaps remain unlinked",
    }, paths, before


def build_places(repo: Path = REPO):
    """Read and validate inputs without modifying sources or generated output."""
    return _prepare(Path(repo).resolve())[0]


def write_places(repo: Path = REPO):
    """Atomically replace only places.json after successful source identity verification."""
    repo = Path(repo).resolve()
    payload, paths, hashes = _prepare(repo)
    encoded = (json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\n").encode("utf-8")
    output = repo / OUTPUT_PATH
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(prefix=".places-", suffix=".tmp", dir=output.parent, delete=False) as handle:
            temporary = Path(handle.name)
            handle.write(encoded)
            handle.flush()
            os.fsync(handle.fileno())
        verify_inputs(paths, hashes)
        temporary.replace(output)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
    return output, payload


def main():
    argparse.ArgumentParser(description=__doc__).parse_args()
    try:
        _, payload = write_places()
    except (OSError, ValueError, RuntimeError) as error:
        raise SystemExit(f"Place generation failed; previous output kept: {error}") from error
    counts = Counter(place["building_match_reason"] for place in payload["places"])
    print(f"event=gis_places status=complete places={len(payload['places'])} "
          f"linked_buildings={counts['unique_containment']} output={OUTPUT_PATH}")


if __name__ == "__main__":
    main()
