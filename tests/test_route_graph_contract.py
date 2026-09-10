"""발행 그래프 계약. 합성 입력 검사와 기존 발행 묶음의 무결성을 구분한다."""
from __future__ import annotations

import copy
import json
import shutil
from pathlib import Path

import pytest

from api.decision.policy import load_vehicle_spec
from api.route.graph import load
from contracts.route_graph import NODE_TOL_M, parse_graph, verify_snapshot
from firelane.seg.params import NODE_TOL

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "web" / "data"
UID = "DM-192402-284287-JFYG"


def test_접합_호환_사본은_GIS_정본과_같다():
    """생산자 메타데이터가 발행될 때까지 계약 사본의 값 변경을 감지한다."""
    assert NODE_TOL_M == NODE_TOL


@pytest.fixture
def synthetic():
    """실제 정확도 검증에 쓰지 않는 최소 합성 GeoJSON/비용 계약."""
    segments = {
        "type": "FeatureCollection",
        "features": [{
            "type": "Feature",
            "properties": {"seg_uid": UID, "length_m": 10.0, "verdict": "clear"},
            "geometry": {"type": "LineString", "coordinates": [[126.9, 35.15], [126.901, 35.15]]},
        }],
    }
    costs = {UID: {"cost": 10.0, "passable": 1, "reachable": 1, "use": 0}}
    return segments, costs


@pytest.mark.parametrize("value", [None, 0.0, -1.0, float("nan"), float("inf"), "10"])
def test_길이_결측과_비정상값을_0으로_메우지_않는다(synthetic, value):
    segments, costs = synthetic
    segments["features"][0]["properties"]["length_m"] = value
    with pytest.raises(ValueError):
        parse_graph(segments, costs)


@pytest.mark.parametrize("value", [None, 0.0, -1.0, float("nan"), float("inf"), "10"])
def test_Dijkstra에_음수나_비유한_비용을_보내지_않는다(synthetic, value):
    segments, costs = synthetic
    costs[UID]["cost"] = value
    with pytest.raises(ValueError):
        parse_graph(segments, costs)


@pytest.mark.parametrize("value", [None, True, "1", 2])
def test_통행_플래그는_정수_0_1_계약이다(synthetic, value):
    segments, costs = synthetic
    costs[UID]["passable"] = value
    with pytest.raises(ValueError):
        parse_graph(segments, costs)


@pytest.mark.parametrize("point", [[float("nan"), 35.15], [181, 35.15], [126.9, 91], [True, 35.15]])
def test_잘못된_좌표를_접합하지_않는다(synthetic, point):
    segments, costs = synthetic
    segments["features"][0]["geometry"]["coordinates"][0] = point
    with pytest.raises(ValueError):
        parse_graph(segments, costs)


def test_JSON_거대_정수_좌표는_오버플로_대신_계약_오류로_거절한다(synthetic):
    segments, costs = synthetic
    segments["features"][0]["geometry"]["coordinates"][0][0] = 10**400
    decoded = json.loads(json.dumps(segments))
    with pytest.raises(ValueError, match="좌표는 유한한 숫자"):
        parse_graph(decoded, costs)


def test_불량_seg_uid를_조인하지_않는다(synthetic):
    segments, costs = synthetic
    segments["features"][0]["properties"]["seg_uid"] = "DM12345"
    costs["DM12345"] = costs.pop(UID)
    with pytest.raises(ValueError, match="seg_uid"):
        parse_graph(segments, costs)


def test_중복_seg_uid가_앞_구간을_덮지_않는다(synthetic):
    segments, costs = synthetic
    segments["features"].append(copy.deepcopy(segments["features"][0]))
    with pytest.raises(ValueError, match="중복"):
        parse_graph(segments, costs)


def test_비용_없는_구간을_조용히_제외하지_않는다(synthetic):
    segments, _ = synthetic
    with pytest.raises(ValueError, match="목록이 다르다"):
        parse_graph(segments, {})


def test_차단_판정과_통행_가능_비용이_모순되면_거절한다(synthetic):
    segments, costs = synthetic
    segments["features"][0]["properties"]["verdict"] = "blocked"
    with pytest.raises(ValueError, match="blocked"):
        parse_graph(segments, costs)


@pytest.fixture
def publication_copy(tmp_path):
    """이미 발행된 실파일 사본. 새 지문이나 생성 정책을 만들어 붙이지 않는다."""
    for name in ("segments.geojson", "route_vehicle.json", "vehicle_spec.json",
                 "stations.geojson", "_manifest.json"):
        shutil.copyfile(DATA / name, tmp_path / name)
    return tmp_path


@pytest.mark.parametrize("name", ["segments.geojson", "route_vehicle.json", "vehicle_spec.json",
                                   "stations.geojson"])
def test_발행_묶음의_한_파일만_바뀌면_거절한다(publication_copy, name):
    path = publication_copy / name
    path.write_bytes(path.read_bytes() + b"\n")
    with pytest.raises(ValueError, match="매니페스트"):
        load(publication_copy)


@pytest.mark.parametrize("key,value", [("width_m", 3.5), ("clearance_m", 1.5),
                                       ("kind", "다른 차종"), ("turn_radius_verified", True)])
def test_현재_대장과_과거_발행_차량을_섞지_않는다(key, value):
    spec = load_vehicle_spec()
    spec[key] = value
    with pytest.raises(ValueError, match="현재 대장"):
        load(DATA, vehicle_spec=spec)


def test_기존_발행_묶음의_미기록_정책을_새_지문으로_메우지_않는다():
    _, provenance = verify_snapshot(DATA, load_vehicle_spec())
    original = json.loads((DATA / "_manifest.json").read_text(encoding="utf-8"))
    assert provenance.generated_at == original["generated_at"]
    assert provenance.route_policy_ver is None
    assert "기록되지 않았다" in provenance.limitation


def test_차단한_그래프에서도_발행_계보를_보존한다():
    graph = load(DATA)
    changed = graph.without({next(iter(graph.edges))})
    assert changed.provenance is graph.provenance
