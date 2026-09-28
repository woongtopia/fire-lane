"""Read GIS inputs and build local CCTV position references, never optical values."""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import math
import os
import tempfile
from pathlib import Path

from pyproj import Transformer
from shapely.geometry import LineString, Point

REPO = Path(__file__).resolve().parents[2]
SITE_PATH = "scene3d/gis/generated/site.json"
SOURCE_PATH = "web/data/cctv.geojson"
OUTPUT_PATH = "scene3d/cctv/generated/cameras.json"
RADIUS_M = 30
FORWARD = Transformer.from_crs("EPSG:4326", "EPSG:5186", always_xy=True)
ACCEPTED_SOURCE_CRS = {
    "EPSG:4326", "urn:ogc:def:crs:EPSG::4326",
    "urn:ogc:def:crs:OGC:1.3:CRS84", "OGC:CRS84",
}


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def finite_pair(value, context: str, *, lonlat: bool = False):
    if not isinstance(value, (list, tuple)) or len(value) != 2:
        raise ValueError(f"{context}: expected two coordinates")
    if any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in value):
        raise ValueError(f"{context}: coordinates must be finite numbers")
    if lonlat and not (-180 <= value[0] <= 180 and -90 <= value[1] <= 90):
        raise ValueError(f"{context}: longitude/latitude out of range")
    return value[0], value[1]


def validate_site(site):
    if not isinstance(site, dict) or site.get("kind") != "REAL_GIS_REVIEW" or type(site.get("version")) is not int or site["version"] != 1:
        raise ValueError("site: expected REAL_GIS_REVIEW version 1")
    frame = site.get("frame")
    expected = {
        "source_crs": "EPSG:4326", "metric_crs": "EPSG:5186",
        "units": "m", "ground_axes": ["east", "north"], "height_axis": "up",
    }
    if not isinstance(frame, dict) or any(frame.get(key) != value for key, value in expected.items()):
        raise ValueError("site frame: expected EPSG:4326 to EPSG:5186, east/north metres and up")
    origin = finite_pair(frame.get("origin"), "site frame origin")
    origin_lonlat = finite_pair(frame.get("origin_lonlat"), "site frame origin_lonlat", lonlat=True)
    projected = finite_pair(FORWARD.transform(*origin_lonlat, errcheck=True), "site projected origin")
    if any(abs(a - b) > 0.001 for a, b in zip(origin, projected, strict=True)):
        raise ValueError("site frame: origin and origin_lonlat do not match within 0.001 m")
    roads = site.get("roads")
    if not isinstance(roads, list):
        raise ValueError("site: roads must be an array")
    selected = []
    for road in roads:
        if not isinstance(road, dict) or type(road.get("selected")) is not bool:
            raise ValueError("site: roads need an explicit Boolean selected flag")
        if not road["selected"]:
            continue
        points = road.get("points")
        if not isinstance(points, list) or len(points) < 2:
            raise ValueError("site: selected road must have at least two points")
        line = LineString([finite_pair(point, "site selected road") for point in points])
        if line.is_empty or not line.is_valid or not math.isfinite(line.length) or line.length <= 0:
            raise ValueError("site: selected road must have valid nonzero length")
        selected.append(line)
    if not selected:
        raise ValueError("site: no selected roads")
    return origin, selected


def make_payload(site, source, site_hash: str, source_hash: str):
    """Pure conversion. Source sites are not individual physical camera records."""
    origin, selected = validate_site(site)
    if not isinstance(source, dict) or source.get("type") != "FeatureCollection" or not isinstance(source.get("features"), list):
        raise ValueError("CCTV source: expected a GeoJSON FeatureCollection")
    crs = source.get("crs")
    # A GeoJSON with no CRS member uses WGS84 longitude/latitude (RFC 7946).
    if crs is not None and (not isinstance(crs, dict) or not isinstance(crs.get("properties"), dict) or crs["properties"].get("name") not in ACCEPTED_SOURCE_CRS):
        raise ValueError("CCTV source CRS must be WGS84 longitude/latitude")
    cameras = []
    for index, feature in enumerate(source["features"]):
        if not isinstance(feature, dict) or feature.get("type") != "Feature" or not isinstance(feature.get("properties"), dict):
            raise ValueError(f"CCTV feature {index}: invalid feature/properties")
        geometry = feature.get("geometry")
        if not isinstance(geometry, dict) or geometry.get("type") != "Point":
            raise ValueError(f"CCTV feature {index}: expected a Point")
        lonlat = finite_pair(geometry.get("coordinates"), f"CCTV feature {index}", lonlat=True)
        east, north = finite_pair(FORWARD.transform(*lonlat, errcheck=True), f"CCTV feature {index} projected")
        # The site's road points are already local. Subtract the origin exactly once.
        position = finite_pair([east - origin[0], north - origin[1]], "CCTV local position")
        point = Point(position)
        if min(point.distance(road) for road in selected) > RADIUS_M:
            continue
        props = feature["properties"]
        address = props.get("소재지도로명주소")
        label = address.strip() if isinstance(address, str) and address.strip() else f"주소 미상 CCTV 지점 {index}"
        cameras.append({
            "id": f"gis-cctv-site-{index}",
            "source_feature_index": index,
            "position": [round(value, 3) for value in position],
            "lonlat": list(lonlat),
            "label": label,
            "position_status": "GIS_POSITION_UNVERIFIED",
            "height_m": None,
            "heading_deg": None,
            "tilt_deg": None,
            "horizontal_fov_deg": None,
            "source_properties": copy.deepcopy(props),
        })
    return {
        "kind": "CCTV_POSITION_REVIEW", "version": 1,
        "frame": copy.deepcopy(site["frame"]),
        "site_sha256": site_hash,
        "source": {"path": SOURCE_PATH, "sha256": source_hash},
        "selection": {
            "radius_m": RADIUS_M,
            "meaning": "선택 도로 중심선에서 30m 이내의 GIS 설치 지점을 화면 문맥으로 선택한다. 촬영 범위·설치 추천·안전 기준이 아니다.",
        },
        "cameras": cameras,
        "warnings": [
            "GIS 등록 위치를 사용하며 현장 확인은 하지 않았다. 개별 카메라가 아닌 좌표별 집계 지점이다.",
            "실제 설치 높이·방향·부각·화각은 미확인으로 null이다. 정식 고정 시점은 미준비 상태다.",
            "원본 z는 DEM 상대 표고이며 카메라 설치 높이가 아니다. 현재 평면 지면의 높이에도 적용하지 않는다.",
            "촬영방면 360도·카메라대수·카메라화소로 개별 카메라 방향·화각·영상 해상도를 추정하지 않는다.",
            "기존 25m 거리 후보는 촬영 범위가 아니다. 이번 30m 문맥 선택 역시 관측 가능 여부를 판정하지 않는다.",
            "지점 ID는 원본 feature index에 종속되므로 source.sha256과 함께 식별한다.",
            "0.001m 좌표 직렬화는 측량 정확도를 의미하지 않는다. 건물은 GIS 장면의 대장 높이·층수 추정·미확인 상태를 따르며, 대장 높이도 현장 실측값으로 간주하지 않는다. 실제 차폐·가시영역은 미검증이다.",
            "로컬 검토용 파생 자료이며 새 산출물의 공개·재배포 이용조건은 확인되지 않았다.",
        ],
    }


def _reject_nonfinite(token):
    raise ValueError(f"JSON contains nonfinite value: {token}")


def verify_inputs(paths, hashes):
    for key, path in paths.items():
        if sha256(path.read_bytes()) != hashes[key]:
            raise ValueError(f"Input changed during CCTV generation: {path.name}; previous output preserved")


def _prepare(repo: Path):
    paths = {"site": repo / SITE_PATH, "source": repo / SOURCE_PATH}
    snapshots = {key: path.read_bytes() for key, path in paths.items()}
    hashes = {key: sha256(data) for key, data in snapshots.items()}
    parsed = {key: json.loads(data.decode("utf-8"), parse_constant=_reject_nonfinite) for key, data in snapshots.items()}
    payload = make_payload(parsed["site"], parsed["source"], hashes["site"], hashes["source"])
    verify_inputs(paths, hashes)
    return payload, paths, hashes


def build(repo: Path = REPO):
    """Inspect inputs and return the payload without writing any output."""
    return _prepare(repo.resolve())[0]


def write_cameras(repo: Path = REPO):
    """Publish only cameras.json atomically; failure leaves the previous file intact."""
    repo = repo.resolve()
    payload, paths, hashes = _prepare(repo)
    encoded = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
    output = repo / OUTPUT_PATH
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(prefix=".cameras-", suffix=".tmp", dir=output.parent, delete=False) as handle:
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
        output, payload = write_cameras()
    except (OSError, ValueError, RuntimeError) as error:
        raise SystemExit(f"CCTV generation failed; previous output kept: {error}") from error
    print(f"CCTV positions: {len(payload['cameras'])}; optical values: unknown; output: {output}")


if __name__ == "__main__":
    main()
