"""Reproduce #346 topology diagnostics with the existing loader and route engine."""
from __future__ import annotations

import hashlib
import json
import subprocess
import sys
from dataclasses import asdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
sys.path[:0] = [str(ROOT / "src"), str(ROOT / "tools")]

from db_load_roads import build_network

from contracts.navigation import TEMPORARY_VEHICLE_ID, GraphSnapshot, RoadEdge, RoadState
from firelane_api.navigation_engine import calculate_route

EXPERIMENT = Path(__file__).parent
OUTPUT = EXPERIMENT / "EXP-20261026-04-results.json"
if OUTPUT.exists():
    raise SystemExit("Result already exists; register a new experiment before rerunning.")

def read(relative):
    return json.loads((ROOT / relative).read_text(encoding="utf-8"))

paths = ["web/data/segments.geojson", "web/data/_manifest.json", "web/data/cctv.geojson",
         "web/data/stations.geojson", "scene3d/cctv/generated/cameras.json",
         "web/demo-photo-sites.json", "web/demo-road-photos.json",
         "src/firelane_api/navigation_engine.py", "src/contracts/route_policy.py",
         "tools/db_load_roads.py"]
network = build_network()
edges = tuple(RoadEdge(r[0], r[2], r[3], r[4], r[5], r[7]) for r in network.segments)
photo_links = read("web/demo-road-photos.json")["associations"]
photo_roads = {item["road_id"] for item in photo_links}
origin = "RN-1922625-2842561"
destinations = {"A": "RN-1933350-2834914", "B": "RN-1933245-2836114"}
block_56 = "DM-193325-283628-1GLE"
block_54 = "DM-193327-283490-U9HZ"
cases = [("A-normal", "A", ()), ("A-detour", "A", (block_56,)),
         ("A-unreachable", "A", (block_54,)), ("B-normal", "B", ()),
         ("B-detour", "B", (block_56,))]
results = {}
for name, destination, blocked in cases:
    states = tuple(RoadState(
        edge.road_segment_id, TEMPORARY_VEHICLE_ID, 0, "no_observation",
        edge.road_segment_id in photo_roads, None, None,
        "impassable" if edge.road_segment_id in blocked else "review_required",
    ) for edge in edges)
    snapshot = GraphSnapshot("simulation", network.graph_sha256, TEMPORARY_VEHICLE_ID,
                             frozenset(n[0] for n in network.nodes), edges, states)
    result = calculate_route(snapshot, origin, destinations[destination])
    results[name] = {"origin": origin, "destination": destinations[destination],
                     "blocked_road_ids": list(blocked), **asdict(result)}

def ids(name):
    return [step["road_segment_id"] for step in results[name]["segments"]]

checks = {
    "A-normal": results["A-normal"]["route_status"] == "available"
        and block_56 in ids("A-normal") and block_54 in ids("A-normal"),
    "A-detour": results["A-detour"]["route_status"] == "available"
        and block_56 not in ids("A-detour")
        and results["A-detour"]["distance_m"] > results["A-normal"]["distance_m"],
    "A-unreachable": results["A-unreachable"]["route_status"] == "unreachable"
        and results["A-unreachable"]["reason_code"] == "no_passable_route"
        and results["A-unreachable"]["job_status"] == "completed",
    "B-normal": results["B-normal"]["route_status"] == "available"
        and block_56 in ids("B-normal"),
    "B-detour": results["B-detour"]["route_status"] == "available"
        and block_56 not in ids("B-detour")
        and results["B-detour"]["distance_m"] > results["B-normal"]["distance_m"],
}
cctv = read("web/data/cctv.geojson")["features"]
groups = {group["siteId"]: group for group in read("web/demo-photo-sites.json")["groups"]}
cameras = []
for index, camera in enumerate(read("scene3d/cctv/generated/cameras.json")["cameras"], 1):
    site = camera["source_properties"]["cctv_site_id"]
    source = cctv[camera["source_feature_index"]]
    photos = []
    for photo in groups.get(site, {}).get("photos", []):
        path = ROOT / "web" / photo["url"].removeprefix("./")
        photos.append({"url": photo["url"], "exists": path.is_file(),
                       "sha256": hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None,
                       "captured_at": photo["capturedAt"], "view_bearing_deg": photo["viewBearingDeg"],
                       "road_ids": [item["road_id"] for item in photo_links
                                    if item["photo_url"] == photo["url"]]})
    cameras.append({"gctv_number": index, "camera_id": camera["id"], "cctv_site_id": site,
                    "gis_id_matches": source["properties"]["cctv_site_id"] == site,
                    "coordinates_match": source["geometry"]["coordinates"][:2] == camera["lonlat"],
                    "label": camera["label"], "photos": photos})

out = {
    "experiment_id": "EXP-20261026-04", "kind": "topology_diagnostic", "kpi": None,
    "commit": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip(),
    "source_sha256": {p: hashlib.sha256((ROOT / p).read_bytes()).hexdigest() for p in paths},
    "graph_sha256": network.graph_sha256, "node_count": len(network.nodes), "edge_count": len(edges),
    "states": "No observation and gray cost 5 for every road; only explicit test blocks are impassable. has_cctv means an existing photo-road association in this diagnostic; it does not assert surveyed camera coverage.",
    "limits": "Not an AI/DB/browser/3D/two-PC run. No real-world passability, vehicle-width-specific route, or independent KPI claim.",
    "endpoints": [n for n in network.nodes if n[0] in {origin, *destinations.values()}],
    "cases": results, "expected_condition_checks": checks, "cctv_and_existing_photos": cameras,
}
OUTPUT.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
print(json.dumps({"checks": checks, "nodes": len(network.nodes), "edges": len(edges),
                  "cases": {name: {key: result[key] for key in
                            ("job_status", "route_status", "distance_m", "contains_unconfirmed")}
                            for name, result in results.items()}, "cameras": cameras}, ensure_ascii=False))
raise SystemExit(0 if all(checks.values()) else 1)
