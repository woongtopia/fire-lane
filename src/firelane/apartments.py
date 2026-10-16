"""Publish manually reviewed apartment access candidates without inventing widths.

IN  data/field/apartment_candidate_centerlines.json (EPSG:5186)
    published public segments/masks (their geometry is not rewritten)
OUT web/data/apartment_candidates.json (EPSG:4326)
PARAM vehicle.edge_cost is the only source of the unknown-width route weight.
"""
from __future__ import annotations

import copy
import hashlib
import json
import math
import re
import shutil
from collections import defaultdict
from contextlib import contextmanager
from pathlib import Path, PureWindowsPath
from tempfile import mkdtemp

from pyproj import Transformer
from shapely.geometry import LineString, Point, mapping, shape
from shapely.ops import substring, transform, unary_union

from firelane.seg.vehicle import edge_cost
from firelane.segkey import make_seg_uid

SOURCE_REL = "data/field/apartment_candidate_centerlines.json"
OUTPUT_NAME = "apartment_candidates.json"
_TO_WEB = Transformer.from_crs(5186, 4326, always_xy=True).transform
_TO_METRIC = Transformer.from_crs(4326, 5186, always_xy=True).transform
EPS = 1e-5  # Numerical geometry tolerance, not a physical access threshold.


def collection(features=()):
    return {"type": "FeatureCollection", "features": list(features)}


def rejected(properties):
    return properties.get("status") in ("rejected", "withheld") or properties.get("review_status") == "rejected"


def _features(value):
    return value.get("features", []) if isinstance(value, dict) else value


def _web_feature(geometry, properties):
    return {"type": "Feature", "geometry": mapping(transform(_TO_WEB, geometry)),
            "properties": properties}


def _public_provenance(value):
    """Keep source evidence while removing workstation paths from web assets."""
    if isinstance(value, dict):
        return {key: _public_provenance(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_public_provenance(item) for item in value]
    if isinstance(value, str) and re.match(r"^[A-Za-z]:[\\/]", value):
        # An upstream reference can have a note after the actual filename.
        path, separator, note = value.partition(" / ")
        return PureWindowsPath(path).name + (separator + note if separator else "")
    return value


def _intersections(geometry):
    if geometry.is_empty:
        return []
    if geometry.geom_type == "Point":
        return [geometry]
    if geometry.geom_type == "LineString":
        return [Point(geometry.coords[0]), Point(geometry.coords[-1])]
    return [p for part in geometry.geoms for p in _intersections(part)]


def _cut_positions(line, points):
    distances = [0.0, line.length]
    distances.extend(line.project(p) for p in points if line.distance(p) < EPS)
    result = []
    for d in sorted(distances):
        if not result or d - result[-1] > EPS:
            result.append(d)
    return result


def _cut(line, points):
    cuts = _cut_positions(line, points)
    return [substring(line, a, b) for a, b in zip(cuts, cuts[1:], strict=False) if b - a > EPS]


def build_bundle(source, public, mask=None, mask_soft=None):
    """Pure deterministic build. Rejected source features never enter the graph."""
    if source.get("crs") != "EPSG:5186" or source.get("schema_version") != 1:
        raise ValueError("Apartment input must declare schema_version=1 and EPSG:5186")
    parents = {f["properties"]["seg_uid"]: f for f in public["features"]}
    parent_lines = {uid: transform(_TO_METRIC, shape(f["geometry"])) for uid, f in parents.items()}
    parent_cuts = defaultdict(list)
    parent_complexes = defaultdict(set)
    segments, places, buildings, coverage_parts, audit = [], [], [], [], []
    seen_uids, seen_places = set(), set()

    for complex_source in source["complexes"]:
        cid, name = complex_source["id"], complex_source["name"]
        source_lines = []
        excluded = set(complex_source.get("rejected_ids", []))
        for f in _features(complex_source["segments"]):
            p = f["properties"]
            if rejected(p) or p["id"] in excluded:
                audit.append({"complex_id": cid, "id": p["id"], "status": "withheld" if p.get("status")=="withheld" else "rejected",
                              "reason": p.get("reason", p.get("review", "source rejection"))})
                continue
            if p.get("status") != "candidate":
                raise ValueError(f"{cid}/{p['id']}: source status must be explicit")
            if p.get("width_m") is not None or p.get("vehicle_access", "unknown") != "unknown":
                raise ValueError("Candidate source may not invent width or vehicle passability")
            line = shape(f["geometry"])
            if line.geom_type != "LineString" or not line.is_valid or line.length <= EPS:
                raise ValueError(f"{cid}/{p['id']}: invalid candidate line")
            source_lines.append((line, copy.deepcopy(p)))
        if not source_lines:
            raise ValueError(f"{cid}: no included candidate lines")
        ground_features = _features(complex_source["buildings"])
        ground = {}
        for f in ground_features:
            p = copy.deepcopy(f["properties"])
            bid = str(p.get("BUL_MAN_NO", p.get("bul_man_no")))
            geom = shape(f["geometry"])
            ground[bid] = (geom, p)
            p.update(complex_id=cid, dong=p.get("dong", p.get("BULD_NM_DC", "")))
            buildings.append(_web_feature(geom, p))
        union = unary_union([line for line, _ in source_lines])
        split_points = []

        for gate in _features(complex_source["gates"]):
            p = gate["properties"]
            if rejected(p):
                continue
            gate_point = shape(gate["geometry"])
            if gate_point.geom_type != "Point" or union.distance(gate_point) > EPS:
                raise ValueError(f"{cid}/{p['id']}: gate must lie on included candidate line")
            uid = p["parent_seg_uid"]
            if uid not in parent_lines:
                raise ValueError(f"{cid}: missing public road {uid}")
            parent_line = parent_lines[uid]
            road_point = parent_line.interpolate(parent_line.project(gate_point))
            maximum = p["max_connection_m"]  # Explicit per-gate review limit, never inferred.
            if road_point.distance(gate_point) > maximum:
                raise ValueError(f"{cid}/{p['id']}: public gate connection exceeds reviewed limit")
            parent_cuts[uid].append(road_point)
            parent_complexes[uid].add(cid)
            split_points.extend([gate_point, road_point])
            if road_point.distance(gate_point) > EPS:
                connector = LineString([road_point, gate_point])
                source_lines.append((connector, {"id": p["id"]+"-public-connector", "status":"candidate",
                        "kind":"gate_connector", "evidence":p.get("evidence","reviewed gate attachment"),
                        "width_m":None,"vehicle_access":"unknown"}))
        # Validate and snap only small manual coordinate discrepancies at explicit approach points.
        approach_records = []
        union = unary_union([line for line, _ in source_lines])
        for f in _features(complex_source["approaches"]):
            p = f["properties"]
            if rejected(p) or p["id"] in excluded:
                audit.append({"complex_id": cid, "id": p["id"], "status": "withheld" if p.get("status")=="withheld" else "rejected",
                              "reason": p.get("reason", p.get("review", "source rejection"))})
                continue
            bid = str(p["bul_man_no"])
            if bid not in ground or not str(p.get("dong", "")).strip():
                raise ValueError(f"{cid}: approach requires matching footprint and real dong")
            actual_dong = str(ground[bid][1].get("dong", ground[bid][1].get("BULD_NM_DC", ""))).strip()
            if actual_dong != str(p["dong"]).strip():
                raise ValueError(f"{cid}/{p['id']}: dong differs from the matched building footprint")
            point = shape(f["geometry"])
            if point.geom_type != "Point":
                raise ValueError("Approach geometry must be a point")
            nearest = min((line for line, _ in source_lines), key=lambda line: line.distance(point))
            projected = nearest.interpolate(nearest.project(point))
            if projected.distance(point) > 0.1:
                raise ValueError(f"{cid}/{p['id']}: approach must lie on a reviewed line")
            split_points.append(projected)
            approach_records.append((p, projected, bid))
        for i, (line, _) in enumerate(source_lines):
            for other, _ in source_lines[i+1:]:
                split_points.extend(_intersections(line.intersection(other)))
        complex_segments = []
        for line, original in source_lines:
            if any(line.relate_pattern(geom, "T********") for geom, _ in ground.values()):
                raise ValueError(f"{cid}/{original['id']}: candidate crosses building interior")
            for piece in _cut(line, split_points):
                uid = make_seg_uid(piece, f"{cid}/{original['id']}", region="APT")
                if uid in seen_uids:
                    raise ValueError(f"Duplicate candidate seg_uid: {uid}")
                seen_uids.add(uid)
                properties = {
                    "seg_uid":uid, "complex_id":cid, "road_name":name+" 내부 통로 후보",
                    "source_id":original["id"], "kind":"apartment_candidate",
                    "status":"candidate", "review_status":"included",
                    "length_m":piece.length, "width_m":None, "width_min_m":None,
                    "vehicle_access":"unknown", "verdict":"unknown",
                    "routing_eligible":True, "route_cost":edge_cost(piece.length, None, verdict="unknown"),
                    "reason":original.get("reason", "항공사진·건물 바닥 자료 대조 통로 후보. 폭·차량 통행·현재 현장 상태 미확인."),
                    "evidence":original.get("evidence") or original.get("reason") or complex_source.get("provenance", {}).get("method") or "항공사진·건물 바닥 자료 수동 대조",
                    "source_kind":original.get("source_kind", complex_source.get("provenance",{}).get("source_kind","manual_digitization")),
                    "plan_match":original.get("plan_match", "see_source_provenance"),
                    "author":original.get("author",complex_source.get("provenance",{}).get("author")),
                    "digitized":original.get("digitized",complex_source.get("provenance",{}).get("digitized")),
                }
                complex_segments.append((piece, properties))
                segments.append(_web_feature(piece, properties))
        # Check graph reachability from the explicit gates, never fabricate a missing connection.
        adjacency = defaultdict(set)
        def key(point):
            return (round(point[0], 4), round(point[1], 4))
        for piece, _ in complex_segments:
            a, b = key(piece.coords[0]), key(piece.coords[-1])
            adjacency[a].add(b); adjacency[b].add(a)
        visited = set()
        queue = [key(shape(f["geometry"]).coords[0]) for f in _features(complex_source["gates"])
                 if not rejected(f["properties"])]
        while queue:
            node = queue.pop()
            if node in visited: continue
            visited.add(node); queue.extend(adjacency[node] - visited)
        for p, approach, bid in approach_records:
            if key(approach.coords[0]) not in visited:
                raise ValueError(f"{cid}/{p['id']}: approach disconnected from explicit gate")
            geom, _ = ground[bid]
            place_id = f"{cid}/{p['dong']}"
            if place_id in seen_places:
                raise ValueError("Duplicate dong place: "+place_id)
            seen_places.add(place_id)
            coordinate = list(_TO_WEB(approach.x, approach.y))
            places.append(_web_feature(geom.representative_point(), {
                "id":place_id, "name":f"{name} {p['dong']}", "dong":p["dong"],
                "complex_id":cid, "bul_man_no":bid, "approach_coordinate":coordinate,
                "aliases":p.get("aliases", []), "status":"candidate",
                "width_m":None, "vehicle_access":"unknown",
                "reason":"동별 접근 지점 후보. 실제 출입문·소방차 전용구역은 미확인.",
            }))
        coverage = unary_union([g for g, _ in ground.values()] + [g for g, _ in source_lines]).convex_hull.buffer(15)
        coverage_parts.append(coverage)

    public_splits = []
    for uid, points in sorted(parent_cuts.items()):
        parent = parents[uid]
        line = parent_lines[uid]
        pieces = _cut(line, points)
        features = []
        for i,piece in enumerate(pieces):
            fraction = piece.length/line.length
            properties = copy.deepcopy(parent["properties"])
            properties.update(seg_uid=f"{uid}/APT-{i+1}", parent_seg_uid=uid,
                              length_fraction=fraction,
                              length_m=parent["properties"]["length_m"]*fraction)
            features.append(_web_feature(piece, properties))
        public_splits.append({"parent_seg_uid":uid, "complex_ids":sorted(parent_complexes[uid]),
                             "source_coordinates":parent["geometry"]["coordinates"], "features":features})
    coverage = transform(_TO_WEB, unary_union(coverage_parts))
    result = {"schema_version":1, "segments":collection(segments), "places":collection(places),
              "buildings":collection(buildings), "public_splits":public_splits,
              "coverage":collection([{"type":"Feature","properties":{},"geometry":mapping(coverage)}]),
              "review_history":audit,
              "provenance":{"source":SOURCE_REL, "complexes":[{"id":c["id"], **_public_provenance(c.get("provenance",{}))}
                                                              for c in source["complexes"]],
                            "physical_verification":False, "routing":"candidate guidance; width and vehicle access unknown"}}
    minx,miny,maxx,maxy=coverage.bounds
    result["viewBounds"]=[[minx-.001,miny-.001],[maxx+.001,maxy+.001]]
    for mask_name, mask_data in (("mask",mask),("mask_soft",mask_soft)):
        if mask_data is not None:
            result[mask_name]=collection([
                {"type":"Feature","properties":copy.deepcopy(f.get("properties",{})),
                 "geometry":mapping(shape(f["geometry"]).difference(coverage))}
                for f in mask_data["features"]])
    return result


def _render_imagery(source, staging):
    """Validate and render every crop in staging, never in published paths."""
    import rasterio
    from PIL import Image
    from rasterio.windows import Window

    from firelane.ortho import sheet_origin_5186
    from firelane.paths import RAW

    imagery=[]
    for item in source["complexes"]:
        spec=item.get("imagery")
        if spec is None:
            continue
        cid=item["id"]
        if not re.fullmatch(r"[a-z0-9-]+",cid):
            raise ValueError("Invalid imagery id")
        path=(RAW/spec["raw_relative"]).resolve()
        if not path.is_relative_to(RAW.resolve()) or not path.is_file():
            raise ValueError("Missing registered apartment aerial image")
        digest=hashlib.sha256()
        with path.open("rb") as stream:
            for block in iter(lambda:stream.read(1024*1024),b""):
                digest.update(block)
        if digest.hexdigest()!=spec["sha256"]:
            raise ValueError("Apartment aerial source changed; review registration again")
        with rasterio.open(path) as dataset:
            affine=sheet_origin_5186(spec["sheet"],dataset.width,dataset.height)
            if "pixel_window" in spec:
                window=Window(*spec["pixel_window"])
            else:
                xmin,ymin,xmax,ymax=spec["bounds_5186"]
                col,row=~affine*(xmin,ymax)
                end_col,end_row=~affine*(xmax,ymin)
                window=Window(math.floor(col),math.floor(row),math.ceil(end_col)-math.floor(col),math.ceil(end_row)-math.floor(row))
            if window.col_off<0 or window.row_off<0 or window.col_off+window.width>dataset.width or window.row_off+window.height>dataset.height:
                raise ValueError("Apartment aerial window outside the source sheet")
            pixels=dataset.read([1,2,3],window=window).transpose(1,2,0)
            corners=[affine*(window.col_off,window.row_off),affine*(window.col_off+window.width,window.row_off),
                     affine*(window.col_off+window.width,window.row_off+window.height),affine*(window.col_off,window.row_off+window.height)]
        folder=staging/"apartment_ortho"
        folder.mkdir(exist_ok=True)
        target=folder/(cid+".jpg")
        Image.fromarray(pixels).save(target,quality=94,subsampling=0)
        imagery.append({"id":cid,"url":"./data/apartment_ortho/"+target.name,
                        "coordinates":[list(_TO_WEB(*p)) for p in corners],
                        "source":"국토지리정보원 2025 정사영상", "source_sha256":spec["sha256"],
                        "image_sha256":hashlib.sha256(target.read_bytes()).hexdigest(),
                        "registration_note":"sheet_origin_5186 역산 정합. 독립 지상 위치 검증 미실시."})
    return imagery


def _publish_event(status, **values):
    try:
        print("event=apartment_candidates_publish status=" + status + " " +
              " ".join(f"{key}={value}" for key, value in values.items()))
    except (OSError, UnicodeError):
        pass  # A logging failure must not interrupt preservation or recovery.


@contextmanager
def publish_transaction(root: Path, *, metadata_paths=()):
    """Stage the complete apartment asset and restore prior bytes on failure.

    The partial publisher keeps its view, manifest and lineage updates inside
    this context. This handles exceptions; it is not crash-safe multi-file I/O.
    """
    source_path = root / SOURCE_REL
    web = root / "web/data"
    source = json.loads(source_path.read_text(encoding="utf-8"))
    def read(name):
        return json.loads((web/name).read_text(encoding="utf-8"))
    result=build_bundle(source,read("segments.geojson"),read("mask.geojson"),read("mask_soft.geojson"))
    from firelane.webmanifest import committed_bytes
    # Keep staging outside the entire web upload root, including retained
    # recovery backups. No published file changes while rendering.
    staging = Path(mkdtemp(prefix=".apartment-publish-", dir=root)).resolve()
    cleanup = True
    try:
        try:
            result["imagery"] = _render_imagery(source, staging)
            result["base_segments_sha256"] = hashlib.sha256(committed_bytes(web/"segments.geojson")).hexdigest()
            result["provenance"]["source_sha256"] = hashlib.sha256(committed_bytes(source_path)).hexdigest()
            result["provenance"]["cost_policy_sha256"] = hashlib.sha256(committed_bytes(Path(__file__).with_name("seg").joinpath("vehicle.py"))).hexdigest()
            (staging/OUTPUT_NAME).write_text(
                json.dumps(result,ensure_ascii=False,separators=(",",":"))+"\n",
                encoding="utf-8", newline="\n")
            pending = sorted((path for path in staging.rglob("*") if path.is_file()),
                             key=lambda path: (path.name == OUTPUT_NAME, str(path)))
            targets = [web/path.relative_to(staging) for path in pending]
            originals = {path: path.read_bytes() if path.exists() else None
                         for path in [*targets, *metadata_paths]}
            # Retain on rollback failure so the error never destroys the only
            # remaining original. This folder is outside the published tree.
            backup = staging / "previous"
            backup.mkdir()
            for index, content in enumerate(originals.values()):
                if content is not None:
                    (backup / str(index)).write_bytes(content)
            (backup / "paths.json").write_text(json.dumps([
                {"path": str(target), "backup": str(index) if content is not None else None}
                for index, (target, content) in enumerate(originals.items())
            ]), encoding="utf-8")
            created_folders = {target.parent for target in targets if not target.parent.exists()}
            try:
                for prepared, target in zip(pending, targets, strict=True):
                    target.parent.mkdir(parents=True, exist_ok=True)
                    prepared.replace(target)
                yield result
            except BaseException:
                failed = []
                for target, content in originals.items():
                    try:
                        if content is None:
                            target.unlink(missing_ok=True)
                        else:
                            target.write_bytes(content)
                    except OSError:
                        failed.append(target.name)
                for folder in created_folders:
                    try:
                        if folder.exists() and not any(folder.iterdir()):
                            folder.rmdir()
                    except OSError:
                        failed.append(folder.name)
                _publish_event("rollback_failed" if failed else "rolled_back", failures=len(failed))
                if failed:
                    cleanup = False
                    raise RuntimeError("Apartment publication restore failed: " + ", ".join(failed) +
                                       f"; original backups retained at {backup}") from None
                raise
        except BaseException as exc:
            _publish_event("failed", error=type(exc).__name__)
            raise
    finally:
        if cleanup:
            # Only remove this newly created staging directory, never inputs.
            if staging.parent != root.resolve() or not staging.name.startswith(".apartment-publish-"):
                raise RuntimeError("Unexpected apartment staging directory")
            shutil.rmtree(staging)
    _publish_event("success", complexes=len(source["complexes"]),
                   segments=len(result["segments"]["features"]), places=len(result["places"]["features"]))


def publish(root: Path):
    """Generate the supplemental asset using the existing public-road snapshot."""
    with publish_transaction(root) as result:
        return result

