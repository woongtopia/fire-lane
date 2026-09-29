"""CCTV 설치 지점 키와 부분 발행 계약. 임시 입력은 합성 데이터다."""
import json
import re
from pathlib import Path

import geopandas as gpd
import pytest
from geopandas.testing import assert_geodataframe_equal
from shapely.geometry import Point, box

from contracts.cctv import cctv_site_id
from firelane import publish_web, webmanifest

ROOT = Path(__file__).resolve().parents[1]
SITE_ID = re.compile(r"CCTV-[0-9a-f]{32}")
SCOPE = box(126.9, 35.1, 127.0, 35.2)


def _cameras(points, *, elevation=True):
    rows = [{
        "관리기관명": "합성 시험기관", "소재지도로명주소": f"시험주소 {i}",
        "카메라대수": str(i + 1), "설치연도": str(2010 + i * 5),
        "카메라화소": "200", "촬영방면": "시험방면",
        **({"z": 40.0 + i} if elevation else {}),
    } for i in range(len(points))]
    return gpd.GeoDataFrame(rows, geometry=[Point(*p) for p in points], crs=4326)


def _site_ids(frame):
    return {(round(row.geometry.x, 6), round(row.geometry.y, 6)): row.cctv_site_id
            for row in frame.itertuples()}


@pytest.mark.parametrize("lon,lat", [
    (float("nan"), 35.15), (126.93, float("nan")),
    (float("inf"), 35.15), (126.93, float("-inf")),
    (180.000001, 35.15), (-180.000001, 35.15),
    (126.93, 90.000001), (126.93, -90.000001),
    (True, 35.15), (126.93, False), ("126.93", 35.15), (None, 35.15),
])
def test_invalid_coordinates_are_rejected(lon, lat):
    with pytest.raises(ValueError):
        cctv_site_id(lon, lat)


def test_coordinate_normalization_and_format():
    expected = cctv_site_id(126.930001, 35.150001)
    assert SITE_ID.fullmatch(expected)
    assert cctv_site_id(126.9300011, 35.1500012) == expected
    assert cctv_site_id(0, 0) == cctv_site_id(-0.0, -0.0)
    assert cctv_site_id(180, 90) == cctv_site_id(180.0, 90.0)
    assert cctv_site_id(-180, -90) != cctv_site_id(180, 90)


def test_coordinate_correction_changes_the_site_key():
    """6자리 좌표가 바뀌는 정정은 기존 사진 참조를 자동 이관하지 않는다."""
    assert cctv_site_id(126.930001, 35.150001) != cctv_site_id(126.930002, 35.150001)
    assert cctv_site_id(126.930001, 35.150001) != cctv_site_id(126.930001, 35.150002)


def test_aggregation_preserves_camera_counts_years_and_original_input():
    raw = _cameras([(126.93, 35.15), (126.9300001, 35.1500001),
                    (126.94, 35.16), (127.1, 35.15)])
    original = raw.copy(deep=True)
    sites = publish_web.build_cctv_sites(raw, SCOPE)
    assert len(sites) == 2
    assert sites.cctv_site_id.is_unique
    first = sites[sites.cctv_site_id == cctv_site_id(126.93, 35.15)].iloc[0]
    assert first["카메라대수"] == 3
    assert first["최초설치"] == 2010
    assert first["최근설치"] == 2015
    assert first["설치회차"] == 2
    assert first["z"] == 40.0
    assert int(sites["카메라대수"].sum()) == 6
    assert_geodataframe_equal(raw, original)


def test_existing_ids_survive_reordering_addition_and_deletion():
    raw = _cameras([(126.93, 35.15), (126.9300001, 35.1500001), (126.94, 35.16)])
    original = _site_ids(publish_web.build_cctv_sites(raw, SCOPE))
    reordered = publish_web.build_cctv_sites(raw.iloc[::-1], SCOPE)
    assert _site_ids(reordered) == original
    added = _cameras([(126.92, 35.14), (126.94, 35.16), (126.93, 35.15)])
    with_added_site = _site_ids(publish_web.build_cctv_sites(added, SCOPE))
    assert {point: with_added_site[point] for point in original} == original
    remaining = _site_ids(publish_web.build_cctv_sites(raw.iloc[[2]], SCOPE))
    assert remaining == {(126.94, 35.16): original[(126.94, 35.16)]}


def test_halfway_rounding_uses_the_group_key_not_the_first_raw_point():
    """pandas와 Python 반올림 차이로 첫 원본 행이 지점 ID를 바꾸지 않는다."""
    raw = _cameras([(126.9350065, 35.15), (126.9350064, 35.15)])
    forward = publish_web.build_cctv_sites(raw, SCOPE)
    backward = publish_web.build_cctv_sites(raw.iloc[::-1], SCOPE)
    assert len(forward) == len(backward) == 1
    expected = cctv_site_id(126.935006, 35.15)
    assert forward.cctv_site_id.tolist() == backward.cctv_site_id.tolist() == [expected]
    for sites in (forward, backward):
        assert sites.geometry.iloc[0].x == 126.935006
        assert cctv_site_id(sites.geometry.iloc[0].x, sites.geometry.iloc[0].y) == expected


def test_elevation_is_optional_and_projected_input_is_supported():
    raw = _cameras([(126.93, 35.15)], elevation=False).to_crs(5186)
    sites = publish_web.build_cctv_sites(raw, SCOPE)
    assert "z" not in sites
    assert sites.crs.to_epsg() == 4326
    assert sites.cctv_site_id.tolist() == [cctv_site_id(126.93, 35.15)]


@pytest.fixture
def temporary_publication(tmp_path, monkeypatch):
    processed, web = tmp_path / "processed", tmp_path / "web"
    processed.mkdir()
    web.mkdir()
    _cameras([(126.93, 35.15), (126.93, 35.15), (126.94, 35.16)]).to_file(
        processed / "cctv.geojson", driver="GeoJSON")
    gpd.GeoDataFrame(geometry=[SCOPE], crs=4326).to_crs(5186).to_file(
        processed / "scope_5186.gpkg", driver="GPKG")
    for name in ("segments.geojson", "cctv.geojson", "hydrants.geojson"):
        (web / name).write_text('{"type":"FeatureCollection","features":[]}\n', encoding="utf-8")
    view = {"build": "old", "center": [126.93, 35.15], "minZoom": 13.6,
            "terrainBounds": [126.9, 35.1, 127.0, 35.2], "orthoBounds": None,
            "futureSetting": {"preserve": True}}
    (web / "view.json").write_text(json.dumps(view), encoding="utf-8")
    monkeypatch.setattr(publish_web, "P", processed)
    monkeypatch.setattr(publish_web, "W", web)
    monkeypatch.setattr(webmanifest, "PROCESSED", processed)
    monkeypatch.setattr(webmanifest, "WEB", web)
    monkeypatch.setattr(webmanifest, "MANIFEST", web / "_manifest.json")
    (processed / "_lineage.json").write_text(json.dumps({
        "publish": {"at": "previous-full-publication", "inputs": {}, "outputs": {}},
    }), encoding="utf-8")
    webmanifest.write()
    return processed, web, view


@pytest.mark.parametrize("changed_file", ["segments.geojson", "cctv.geojson"])
def test_build_stamp_tracks_both_inputs_and_preserves_view(temporary_publication, changed_file):
    _, web, original_view = temporary_publication
    first = publish_web.refresh_web_build()
    assert publish_web.refresh_web_build() == first
    path = web / changed_file
    path.write_text('{"type":"FeatureCollection","features":[],"updated":true}\n', encoding="utf-8")
    second = publish_web.refresh_web_build()
    assert first != second
    current_view = json.loads((web / "view.json").read_text(encoding="utf-8"))
    assert current_view == {**original_view, "build": second}


def test_partial_publication_changes_only_its_outputs_and_is_repeatable(temporary_publication):
    processed, web, view = temporary_publication
    inputs = {p.name: p.read_bytes() for p in processed.iterdir() if p.name != "_lineage.json"}
    previous_lineage = json.loads((processed / "_lineage.json").read_text(encoding="utf-8"))
    before = {p.name: p.read_bytes() for p in web.iterdir()}
    publish_web.publish_cctv_only()
    after = {p.name: p.read_bytes() for p in web.iterdir()}
    changed = {name for name in before.keys() | after.keys() if before.get(name) != after.get(name)}
    assert changed == {"cctv.geojson", "view.json", "_manifest.json"}
    assert inputs == {p.name: p.read_bytes() for p in processed.iterdir() if p.name != "_lineage.json"}
    current_lineage = json.loads((processed / "_lineage.json").read_text(encoding="utf-8"))
    assert current_lineage["publish"] == previous_lineage["publish"]
    assert set(current_lineage) == {"publish", "publish-cctv"}
    assert {Path(p).name for p in current_lineage["publish-cctv"]["outputs"]} == {
        "cctv.geojson", "view.json", "_manifest.json",
    }
    data = json.loads(after["cctv.geojson"])
    assert len(data["features"]) == 2
    assert all(SITE_ID.fullmatch(f["properties"]["cctv_site_id"]) for f in data["features"])
    current_view = json.loads(after["view.json"])
    assert current_view == {**view, "build": current_view["build"]}
    assert webmanifest.check() == 0
    publish_web.publish_cctv_only()
    assert after == {p.name: p.read_bytes() for p in web.iterdir()}


def test_partial_publication_rejects_stale_manifest_before_writing(temporary_publication):
    _, web, _ = temporary_publication
    (web / "hydrants.geojson").write_text('{"changedOutsideThisPublication":true}', encoding="utf-8")
    before = {p.name: p.read_bytes() for p in web.iterdir()}
    with pytest.raises(RuntimeError, match="계보"):
        publish_web.publish_cctv_only()
    assert before == {p.name: p.read_bytes() for p in web.iterdir()}


def test_published_cctv_ids_match_the_coordinate_contract():
    """커밋할 실제 웹 산출물도 고유한 지점 키를 가져야 한다."""
    data = json.loads((ROOT / "web/data/cctv.geojson").read_text(encoding="utf-8"))
    assert data["features"], "CCTV 발행 결과가 비었습니다"
    identifiers = []
    for feature in data["features"]:
        identifier = feature["properties"]["cctv_site_id"]
        assert SITE_ID.fullmatch(identifier)
        assert identifier == cctv_site_id(*feature["geometry"]["coordinates"][:2])
        identifiers.append(identifier)
    assert len(identifiers) == len(set(identifiers))
