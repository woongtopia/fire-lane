#!/usr/bin/env python3
"""Build reviewed, display-only road surfaces; never publish road widths.

    uv run python tools/build_junction_display.py
    uv run python tools/build_junction_display.py --check

The end faces of the reviewed continuation roads bound the patch. The patch is
clipped to the source road surface and buildings are removed. No inferred width,
verdict, route edge, placement permission or measurement truth is produced.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
from pathlib import Path

import geopandas as gpd
import pandas as pd
from junction_display_geometry import make_chain_patches, make_terminal_patch
from pyproj import Transformer
from shapely.geometry import LineString, MultiPoint, Point, box, mapping
from shapely.ops import transform, unary_union

from firelane.paths import JUNCTION_DISPLAY, PROCESSED, ROOT, WEB
from firelane.publish_web import PREC

# Reviewed against existing road/junction surfaces on 2026-10-21 (DECISIONS 296/297).
# Explicit stable IDs prevent applying this treatment to unreviewed null widths.
REVIEWED_JUNCTIONS = (
    ("abio", "아비오 사거리", "DM-193321-283644-JFYG",
     ("DM-193304-283639-JFYG", "DM-193333-283645-JFYG")),
    ("public-market", "퍼블릭마켓 삼거리", "DM-193233-283909-6Z8Q",
     ("DM-193208-283914-6Z8Q", "DM-193300-283892-6Z8Q")),
    ("bamsil-1-73", "밤실로1-73", "DM-194244-283493-1AOQ",
     ("DM-194246-283514-1AOQ", "DM-194283-283484-6ZG7")),
    ("jiho-71-73", "지호로71-73", "DM-194249-283477-6ZG7",
     ("DM-194246-283514-1AOQ", "DM-194283-283484-6ZG7")),
    ("donggyecheon-43", "동계천로43번길1", "DM-192436-284285-D6CG",
     ("DM-192433-284277-D6CG", "DM-192442-284309-D6CG")),
    ("sabotage", "동계로1번길11-17 사보타지", "DM-192912-283989-SZY4",
     ("DM-192929-283984-SZY4", "DM-192905-283999-N2AV")),
    ("gyeongyang-20-305", "경양로20-305", "DM-192950-284234-52VO",
     ("DM-192922-284236-52VO", "DM-192971-284231-52VO")),
    ("jisan-1-37", "지산로1-37", "DM-193799-283424-S9D5",
     ("DM-193785-283395-S9D5", "DM-193809-283444-S9D5")),
    ("finemer", "필문대로241번길6-17 파인메르", "DM-193687-283675-RXXI",
     ("DM-193657-283679-RXXI", "DM-193691-283676-U6CJ")),
    ("pilmun-289", "필문대로289번길", "DM-193341-283261-VXVD",
     ("DM-193320-283242-LRZT", "DM-193363-283270-VXVD")),
    ("dongmyeong-105", "동명로105", "DM-193810-283826-6Z8Q",
     ("DM-193792-283827-6Z8Q", "DM-193826-283825-6Z8Q")),
    ("guseong-238", "구성로238번길23", "DM-192655-284231-PF48",
     ("DM-192647-284230-PF48", "DM-192661-284245-PF48")),
    ("pilmun-289-6", "필문대로289번길6", "DM-193435-283271-VXVD",
     ("DM-193411-283270-VXVD", "DM-193434-283283-VXVD")),
    ("geumnam-6-163", "금남로6-163", "DM-192009-284093-LMYC",
     ("DM-191993-284106-LMYC", "DM-192019-284086-4X0Z")),
    ("bamsil-3-24", "밤실로3-24", "DM-194300-283713-1AOQ",
     ("DM-194277-283715-1AOQ", "DM-194312-283703-A0DR")),
    ("geumbyeol", "동계천로137-143 금별맥주", "DM-193189-283705-JFYG",
     ("DM-193184-283675-JFYG", "DM-193192-283724-JFYG")),
)
# Explicit source selection for presentation only; no WidthEngine fallback.
RW_SURFACES = {"DM-193687-283675-RXXI", "DM-193341-283261-VXVD",
               "DM-192655-284231-PF48", "DM-193435-283271-VXVD"}
CHAIN_UIDS = ("DM-194244-283493-1AOQ", "DM-194249-283477-6ZG7")
# Reviewed clipping windows isolate the source alley from unrelated branches.
# They are neither width estimates nor extensions past the original endpoint.
TERMINALS = {
    "DM-192655-284231-PF48": ("2156", (192650, 284226.6, 192659, 284235.2)),
    "DM-193435-283271-VXVD": ("296", (193429, 283266, 193440.5, 283277)),
}
OUTPUTS = (
    WEB / "junction-display.generated.js",
    JUNCTION_DISPLAY / "geometry.generated.js",
)
INPUTS = {
    "segments": PROCESSED / "segments_5186.gpkg",
    "road_surface": PROCESSED / "ngii1k_5186.gpkg",
    "road_rw": PROCESSED / "road_rw_5186.gpkg",
    "junctions": PROCESSED / "ngii1k_xsec_5186.gpkg",
    "buildings": PROCESSED / "building_5186.gpkg",
}
PUBLISHED_SEGMENTS = ROOT / "web/data/segments.geojson"


def _end_face(neighbor, endpoint):
    """Use the existing road band's flat end, without extending the centerline."""
    width = neighbor.width_min_m
    if pd.isna(width) or not math.isfinite(width) or width <= 0:
        raise ValueError("Continuation road has no valid width")
    points = list(neighbor.geometry.coords)
    if points[-1][:2] == endpoint[:2]:
        points.reverse()
    if points[0][:2] != endpoint[:2]:
        raise ValueError("Continuation does not share the exact endpoint")
    other = next((p for p in points[1:] if p[:2] != endpoint[:2]), None)
    if other is None:
        raise ValueError("Degenerate continuation")
    dx, dy = other[0] - endpoint[0], other[1] - endpoint[1]
    length = math.hypot(dx, dy)
    nx, ny = -dy / length * width / 2, dx / length * width / 2
    return [(endpoint[0] + nx, endpoint[1] + ny),
            (endpoint[0] - nx, endpoint[1] - ny)]


def make_patch(target, continuations, road_surface, junctions, buildings):
    """Pure geometry. Fail rather than draw a patch for changed/ambiguous inputs."""
    if (not pd.isna(target.width_min_m) or target.unknown_reason != "width"
            or target.verdict != "unknown"):
        raise ValueError("Only a missing-width segment can have this display patch")
    if target.geometry.geom_type != "LineString" or target.geometry.is_empty:
        raise ValueError("Expected a nonempty centerline")
    endpoints = [tuple(target.geometry.coords[0][:2]), tuple(target.geometry.coords[-1][:2])]
    remaining = list(continuations)
    faces = []
    for endpoint in endpoints:
        matches = [r for r in remaining if endpoint in
                   (tuple(r.geometry.coords[0][:2]), tuple(r.geometry.coords[-1][:2]))]
        if len(matches) != 1:
            raise ValueError("Each endpoint needs exactly one reviewed continuation")
        neighbor = matches[0]
        remaining = [r for r in remaining if r.seg_uid != neighbor.seg_uid]
        faces.append(_end_face(neighbor, endpoint))
    hull = MultiPoint([point for face in faces for point in face]).convex_hull
    if remaining or hull.intersection(junctions).area <= 0:
        raise ValueError("Not the reviewed junction topology")
    surface = hull.intersection(road_surface).difference(buildings)
    if surface.geom_type != "Polygon" or surface.is_empty or not surface.is_valid:
        raise ValueError("The display patch must be one valid connected polygon")
    # Numerical tolerance only, smaller than millimeter serialization precision.
    if any(surface.distance(Point(p)) > 1e-7 for p in endpoints):
        raise ValueError("Source road surface does not connect both endpoints")
    if any(surface.buffer(1e-7).intersection(LineString(face)).length <= 1e-6 for face in faces):
        raise ValueError("Patch does not meet both existing road end faces")
    if target.geometry.difference(surface).length > 1e-7:
        raise ValueError("Patch would leave a gap along the reviewed centerline")
    return surface


def build_payload():
    for path in INPUTS.values():
        if not path.is_file():
            raise FileNotFoundError(f"Required existing GIS input is missing: {path}")
    frames = {key: gpd.read_file(path) for key, path in INPUTS.items()}
    if any(frame.crs is None or frame.crs.to_epsg() != 5186 for frame in frames.values()):
        raise ValueError("All inputs must already use EPSG:5186")
    segments = frames["segments"].set_index("seg_uid", drop=False)
    if not segments.index.is_unique:
        raise ValueError("Duplicate stable road IDs")
    to_wgs84 = Transformer.from_crs(5186, 4326, always_xy=True).transform
    published = json.loads(PUBLISHED_SEGMENTS.read_text(encoding="utf-8"))
    by_uid = {f["properties"]["seg_uid"]: f for f in published["features"]}

    def local_union(key, region):
        frame = frames[key]
        return unary_union(frame.loc[frame.intersects(region), "geometry"])

    chain_targets = [segments.loc[uid] for uid in CHAIN_UIDS]
    chain_review = next(r for r in REVIEWED_JUNCTIONS if r[2] == CHAIN_UIDS[0])
    chain_neighbors = [segments.loc[uid] for uid in chain_review[3]]
    chain_points = [p for r in chain_targets for p in r.geometry.coords]
    for target, neighbor in zip(chain_targets, chain_neighbors, strict=True):
        endpoint = next(p for p in (target.geometry.coords[0], target.geometry.coords[-1])
                        if tuple(p) in (tuple(neighbor.geometry.coords[0]),
                                        tuple(neighbor.geometry.coords[-1])))
        chain_points.extend(_end_face(neighbor, endpoint))
    chain_region = MultiPoint(chain_points).envelope
    chain_surfaces, _ = make_chain_patches(
        chain_targets, chain_neighbors, local_union("road_surface", chain_region),
        local_union("buildings", chain_region), end_face=_end_face)
    chains = dict(zip(CHAIN_UIDS, chain_surfaces, strict=True))
    patches = []
    for patch_id, label, uid, neighbor_ids in REVIEWED_JUNCTIONS:
        target = segments.loc[uid]
        neighbors = [segments.loc[key] for key in neighbor_ids]
        source_key = "road_rw" if uid in RW_SURFACES else "road_surface"
        metadata = {"surface_source": source_key}
        if uid in chains:
            surface = chains[uid]
            basis = "REVIEWED_CONNECTED_CHAIN_SPLIT_AT_SHARED_NODE"
        elif uid in TERMINALS:
            source_id, bounds = TERMINALS[uid]
            region = box(*bounds)
            frame = frames[source_key]
            selected = frame.loc[frame.RW_SN.astype(str) == source_id]
            if len(selected) != 1:
                raise ValueError(f"Missing/ambiguous reviewed source alley: {uid}")
            # The reviewed anchor is the first for Guseong, second for Pilmun.
            anchor = neighbors[0 if uid == "DM-192655-284231-PF48" else 1]
            surface = make_terminal_patch(target, anchor, selected.geometry.iloc[0],
                                          local_union("buildings", region), clip_bounds=bounds)
            basis = "REVIEWED_SOURCE_ALLEY_CLIPPED_AT_ORIGINAL_ENDS"
            metadata.update(source_road_rw_sn=source_id, review_window_5186=list(bounds))
        else:
            faces = []
            for endpoint in [target.geometry.coords[0], target.geometry.coords[-1]]:
                neighbor = next(r for r in neighbors if tuple(endpoint[:2]) in
                                (tuple(r.geometry.coords[0][:2]), tuple(r.geometry.coords[-1][:2])))
                faces.extend(_end_face(neighbor, endpoint))
            region = MultiPoint(faces).convex_hull
            surface = make_patch(target, neighbors, local_union(source_key, region),
                                 local_union("junctions", region), local_union("buildings", region))
            basis = "REVIEWED_END_FACES_CLIPPED_TO_SOURCE_ROAD"
        public = by_uid[uid]
        expected_wgs84 = public["geometry"]["coordinates"]
        # Check the current publisher's coordinate precision, then retain its exact
        # values. Browser identity checks must not compare 6-digit data to full precision.
        precision = PREC["COORDINATE_PRECISION"]
        expected_public = [[round(v, precision) for v in p[:2]] for p in
                           transform(to_wgs84, target.geometry).coords]
        if (public["geometry"]["type"] != "LineString" or expected_wgs84 != expected_public
                or public["properties"]["width_min_m"] is not None):
            raise ValueError(f"Published geometry/width differs from reviewed input: {uid}")
        patches.append({
            "id": patch_id, "label": label, "seg_uid": uid,
            "display_only": True, "width_status": "UNKNOWN", "field_verified": False,
            "basis": basis, **metadata,
            "continuation_uids": list(neighbor_ids),
            "expected_centerline_5186": [list(p[:2]) for p in target.geometry.coords],
            "expected_centerline_wgs84": expected_wgs84,
            "metric_geometry": mapping(surface),
            "geometry": mapping(transform(to_wgs84, surface)),
        })
    paths = list(INPUTS.values()) + [PUBLISHED_SEGMENTS, Path(__file__).resolve(),
                                   Path(__file__).with_name("junction_display_geometry.py").resolve()]
    return {
        "kind": "JUNCTION_DISPLAY_ONLY", "version": 1,
        "review_date": "2026-10-21", "metric_crs": "EPSG:5186",
        "geographic_crs": "EPSG:4326", "patches": patches,
        "sources": [{"path": p.relative_to(ROOT).as_posix(),
                     "sha256": hashlib.sha256(p.read_bytes()).hexdigest()} for p in paths],
    }


def serialize(payload):
    return ("// Generated by tools/build_junction_display.py. Display only; do not edit.\n"
            "export const JUNCTION_DISPLAY = "
            + json.dumps(payload, ensure_ascii=False, indent=2, allow_nan=False) + ";\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Check both existing generated copies")
    args = parser.parse_args()
    content = serialize(build_payload())
    for path in OUTPUTS:
        if args.check:
            if not path.exists() or path.read_text(encoding="utf-8") != content:
                raise SystemExit(f"Stale display data: {path.relative_to(ROOT)}")
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8", newline="\n")
        print(f"{'checked' if args.check else 'generated'} {path.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
