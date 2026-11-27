"""Build additional GIS CCTV positions inside the existing GIS expansion scope."""

from __future__ import annotations

import argparse
import copy
import json
import math
import os
import tempfile
from pathlib import Path

import build_cameras as base_builder
from shapely.geometry import Point, shape
from shapely.ops import transform

from contracts.cctv import cctv_site_id

REPO = base_builder.REPO
SITE_PATH = base_builder.SITE_PATH
SOURCE_PATH = base_builder.SOURCE_PATH
TEAM_SOURCE_PATH = "web/real-cctv-sites.geojson"
BASE_CAMERAS_PATH = base_builder.OUTPUT_PATH
GIS_EXPANSION_PATH = "scene3d/gis/generated/expansion.json"
SCOPE_PATH = "scene3d/gis/expansion-scope.json"
OUTPUT_PATH = "scene3d/cctv/generated/camera-expansion.json"
BOUNDARY_PATHS = {"data/processed/segments.geojson", "web/data/segments.geojson"}
# 이 원본의 기존 GCTV 05~16 번호를 보존하고 새 지점만 뒤에 추가한다.
# 다른 원본의 같은 행 번호를 기존 지점으로 오인하지 않도록 바이트 지문과 묶는다.
# 최신 원본은 cctv_site_id만 추가됐고 104행의 순서·좌표·기존 속성이 동일함을 확인했다(DECISIONS §255).
PRESERVED_NUMBER_SOURCE_SHA256 = "b9cf7d4b88c01c7e509f889e5f4f7b2bbfc539b677dd7e22891044d784fc22a9"
PRESERVED_EXPANSION_INDICES = (36, 40, 41, 45, 46, 49, 58, 62, 63, 65, 67, 68)
sha256 = base_builder.sha256
verify_inputs = base_builder.verify_inputs


def _versioned(value, kind, label):
    if not isinstance(value, dict) or value.get("kind") != kind or type(value.get("version")) is not int or value["version"] != 1:
        raise ValueError(f"{label}: expected {kind} version 1")


def _scope_area(scope):
    _versioned(scope, "GIS_EXPANSION_DISPLAY_SCOPE", "scope")
    if scope.get("source_crs") != "EPSG:4326" or scope.get("metric_crs") != "EPSG:5186":
        raise ValueError("scope: expected EPSG:4326 to EPSG:5186")
    geometry = scope.get("geometry")
    if not isinstance(geometry, dict) or geometry.get("type") != "Polygon":
        raise ValueError("scope: expected Polygon")
    rings = geometry.get("coordinates")
    if not isinstance(rings, list) or not rings:
        raise ValueError("scope: polygon rings are missing")
    for ring in rings:
        if not isinstance(ring, list) or len(ring) < 4 or ring[0] != ring[-1]:
            raise ValueError("scope: polygon rings must be explicitly closed")
        for point in ring:
            base_builder.finite_pair(point, "scope coordinate", lonlat=True)
    polygon = shape(geometry)
    if polygon.is_empty or not polygon.is_valid or polygon.area <= 0:
        raise ValueError("scope: invalid polygon; it was not repaired")
    buffer_m = scope.get("display_buffer_m", 0)
    if isinstance(buffer_m, bool) or not isinstance(buffer_m, (int, float)) or not math.isfinite(buffer_m) or not 0 <= buffer_m <= 100:
        raise ValueError("scope: display buffer must be within [0, 100] metres")
    metric = transform(base_builder.FORWARD.transform, polygon)
    if metric.is_empty or not metric.is_valid or not math.isfinite(metric.area) or metric.area <= 0:
        raise ValueError("scope: projected polygon is invalid")
    return metric.buffer(buffer_m) if buffer_m else metric, buffer_m


def _team_cameras(site, source, team_source, hashes, area):
    # Reuse the complete GeoJSON/coordinate checks, not its public-road selection.
    base_builder.make_payload(site, team_source, hashes["site"], hashes["team_source"])
    seen = {cctv_site_id(*feature["geometry"]["coordinates"]) for feature in source["features"]}
    origin = site["frame"]["origin"]
    cameras = []
    for index, feature in enumerate(team_source["features"]):
        props = feature["properties"]
        lonlat = feature["geometry"]["coordinates"]
        camera_id = cctv_site_id(*lonlat)
        if props.get("cctv_site_id") != camera_id or camera_id in seen:
            raise ValueError(f"Team CCTV feature {index}: stale or duplicate coordinate-based site ID")
        seen.add(camera_id)
        east, north = base_builder.FORWARD.transform(*lonlat, errcheck=True)
        if not area.covers(Point(east, north)):
            raise ValueError(f"Team CCTV feature {index}: outside the prepared GIS scope")
        label = props.get("소재지도로명주소") or props.get("위치설명")
        cameras.append({
            "id": camera_id, "source_feature_index": None,
            "team_source_feature_index": index, "source_path": TEAM_SOURCE_PATH,
            "source_sha256": hashes["team_source"],
            "position": [round(east - origin[0], 3), round(north - origin[1], 3)],
            "lonlat": list(lonlat), "label": label.strip() if isinstance(label, str) and label.strip() else f"팀 추가 CCTV 지점 {index + 1}",
            "position_status": "GIS_POSITION_UNVERIFIED",
            "height_m": None, "heading_deg": None, "tilt_deg": None, "horizontal_fov_deg": None,
            "source_properties": copy.deepcopy(props),
        })
    return cameras


def make_payload(site, base_cameras, expansion, scope, source, hashes, team_source):
    # Reuse the complete source validation, including features outside the scope.
    # Its old road-distance selection is used only to verify the retained records.
    expected = base_builder.make_payload(site, source, hashes["site"], hashes["source"])
    _versioned(base_cameras, "CCTV_POSITION_REVIEW", "base cameras")
    if base_cameras.get("site_sha256") != hashes["site"] or base_cameras.get("frame") != site["frame"]:
        raise ValueError("base cameras: site SHA-256 or frame differs")
    if base_cameras.get("source") != expected["source"]:
        raise ValueError("base cameras: source path or SHA-256 differs")
    if base_cameras.get("cameras") != expected["cameras"]:
        raise ValueError("base cameras: retained records differ from the current source")
    _versioned(expansion, "GIS_AREA_EXPANSION", "GIS expansion")
    if expansion.get("base_site_sha256") != hashes["site"] or expansion.get("frame") != site["frame"]:
        raise ValueError("GIS expansion: base site SHA-256 or frame differs")
    area, buffer_m = _scope_area(scope)
    selection = expansion.get("selection")
    if not isinstance(selection, dict) or selection.get("scope_sha256") != hashes["scope"]:
        raise ValueError("GIS expansion: scope SHA-256 differs")
    if any(selection.get(key) != value for key, value in scope.items()):
        raise ValueError("GIS expansion: scope shape or recorded scope fields differ")
    sources = expansion.get("sources")
    if not isinstance(sources, list) or any(not isinstance(item, dict) for item in sources):
        raise ValueError("GIS expansion: source records are missing")
    scope_sources = [item for item in sources if item.get("role") == "expansion_scope"]
    if len(scope_sources) != 1 or scope_sources[0].get("path") != SCOPE_PATH or scope_sources[0].get("sha256") != hashes["scope"]:
        raise ValueError("GIS expansion: actual scope source path or SHA-256 differs")
    if "scope_boundary" in hashes:
        boundary_sources = [item for item in sources if item.get("role") == "expansion_boundary"]
        if (len(boundary_sources) != 1 or boundary_sources[0].get("path") != scope["boundary_source"]["path"]
                or boundary_sources[0].get("sha256") != hashes["scope_boundary"]):
            raise ValueError("GIS expansion: boundary source path or SHA-256 differs")

    retained = {camera["id"] for camera in base_cameras["cameras"]}
    origin = site["frame"]["origin"]
    cameras = []
    for index, feature in enumerate(source["features"]):
        camera_id = f"gis-cctv-site-{index}"
        lonlat = feature["geometry"]["coordinates"]
        east, north = base_builder.finite_pair(
            base_builder.FORWARD.transform(*lonlat, errcheck=True), f"CCTV feature {index} projected")
        if camera_id in retained or not area.covers(Point(east, north)):
            continue
        props = feature["properties"]
        address = props.get("소재지도로명주소")
        label = address.strip() if isinstance(address, str) and address.strip() else f"주소 미상 CCTV 지점 {index}"
        cameras.append({
            "id": camera_id, "source_feature_index": index,
            "position": [round(east - origin[0], 3), round(north - origin[1], 3)],
            "lonlat": list(lonlat), "label": label,
            "position_status": "GIS_POSITION_UNVERIFIED",
            "height_m": None, "heading_deg": None, "tilt_deg": None, "horizontal_fov_deg": None,
            "source_properties": copy.deepcopy(props),
        })
    priority = {index: number for number, index in enumerate(PRESERVED_EXPANSION_INDICES)} \
        if hashes["source"] == PRESERVED_NUMBER_SOURCE_SHA256 else {}
    cameras.sort(key=lambda camera: (0, priority[camera["source_feature_index"]])
                 if camera["source_feature_index"] in priority else (1, camera["source_feature_index"]))
    cameras.extend(_team_cameras(site, source, team_source, hashes, area))
    full_scope = scope.get("selection_mode") == "all_available_gis"
    return {
        "kind": "CCTV_AREA_EXPANSION", "version": 1, "frame": copy.deepcopy(site["frame"]),
        "site_sha256": hashes["site"], "base_cameras_sha256": hashes["base_cameras"],
        "gis_expansion_sha256": hashes["gis_expansion"],
        "source": {"path": SOURCE_PATH, "sha256": hashes["source"]},
        "team_source": {"path": TEAM_SOURCE_PATH, "sha256": hashes["team_source"]},
        "selection": {
            "scope_sha256": hashes["scope"], "display_buffer_m": buffer_m,
            "meaning": f"{'현재 보유한 GIS 전체 범위' if full_scope else '기존 GIS 확장 표시 경계'}와 동일한 {buffer_m:g}m 여유 안의 GIS 지점을 선택하고 기존 지점을 제외한다. 촬영 범위·설치 추천·현장 경계가 아니다.",
        },
        "cameras": cameras,
        "display_order": [camera["id"] for camera in cameras],
        "warnings": [
            "원본 GIS 등록 위치의 추가 지점이다. 현장 확인을 하지 않았으며 개별 카메라가 아닌 좌표별 집계 지점이다.",
            "실제 설치 높이·방향·기울기·화각은 null로 유지한다. 원본 z·360도·집계 대수를 촬영값으로 바꾸지 않는다.",
            "원본 feature index 기반 ID를 source.sha256과 함께 식별한다. display_order는 기존 GCTV 번호를 보존하고 신규 지점만 뒤에 추가한다. 기존 지점·광학 설정·GIS 형상은 변경하지 않는다.",
            "팀 추가 지점은 좌표 기반 CCTV ID와 별도 team_source 출처를 사용하며 공공 지점 뒤에 표시한다. 실제 설치 제원은 미확인이다.",
            "확장 표시 경계의 여유는 화면 문맥용이다. 실제 촬영 가능 범위·차폐·통행 가능 여부를 판정하지 않는다.",
        ],
    }


def _prepare(repo):
    paths = {
        "site": repo / SITE_PATH, "base_cameras": repo / BASE_CAMERAS_PATH,
        "gis_expansion": repo / GIS_EXPANSION_PATH, "source": repo / SOURCE_PATH,
        "scope": repo / SCOPE_PATH, "team_source": repo / TEAM_SOURCE_PATH,
    }
    snapshots = {key: path.read_bytes() for key, path in paths.items()}
    hashes = {key: sha256(data) for key, data in snapshots.items()}
    parsed = {key: json.loads(data.decode("utf-8"), parse_constant=base_builder._reject_nonfinite)
              for key, data in snapshots.items()}
    scope = parsed["scope"]
    if not isinstance(scope, dict):
        raise ValueError("scope: expected an object")
    boundary = scope.get("boundary_source")
    if boundary is not None:
        if not isinstance(boundary, dict) or boundary.get("path") not in BOUNDARY_PATHS:
            raise ValueError("scope: unsupported boundary source path")
        paths["scope_boundary"] = repo / boundary["path"]
        hashes["scope_boundary"] = sha256(paths["scope_boundary"].read_bytes())
        if boundary.get("sha256") != hashes["scope_boundary"]:
            raise ValueError("scope: actual boundary source SHA-256 differs")
    payload = make_payload(parsed["site"], parsed["base_cameras"], parsed["gis_expansion"], scope, parsed["source"], hashes, parsed["team_source"])
    verify_inputs(paths, hashes)
    return payload, paths, hashes


def build(repo: Path = REPO):
    """Read and validate all inputs without creating or changing files."""
    return _prepare(Path(repo).resolve())[0]


def write_camera_expansion(repo: Path = REPO):
    """Atomically write only the additional-camera file; preserve prior output on failure."""
    repo = Path(repo).resolve()
    payload, paths, hashes = _prepare(repo)
    encoded = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
    output = repo / OUTPUT_PATH
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(prefix=".camera-expansion-", suffix=".tmp", dir=output.parent, delete=False) as handle:
            temporary = Path(handle.name)
            handle.write(encoded)
            handle.flush()
            os.fsync(handle.fileno())
        verify_inputs(paths, hashes)
        os.replace(temporary, output)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
    return output, payload


def main():
    argparse.ArgumentParser(description=__doc__).parse_args()
    try:
        output, payload = write_camera_expansion()
    except (OSError, ValueError, RuntimeError) as error:
        raise SystemExit(f"CCTV expansion failed; previous output kept: {error}") from error
    print(f"Additional CCTV positions: {len(payload['cameras'])}; optical values: unknown; output: {output}")


if __name__ == "__main__":
    main()
