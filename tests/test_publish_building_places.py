"""건물 장소명 발행은 원자료 이름·형상·높이와 독립된 계보를 보존한다."""
import json
import zipfile

import geopandas as gpd
import pandas as pd
import pytest
from shapely.geometry import Point, Polygon, box

from firelane import lineage, pipeline, publish_web, webmanifest


def building_input():
    concave = Polygon([(192000, 284000), (192030, 284000), (192030, 284004),
                       (192004, 284004), (192004, 284030), (192000, 284030)])
    return gpd.GeoDataFrame({
        "BUL_MAN_NO": [11, 12, 13, 14],
        "BULD_NM": ["기존 건물명", None, "  ", "범위 밖"],
        "POS_BUL_NM": ["시군구 이름", "테스트원룸", None, ""],
        "BDTYP_CD": ["02001", "02003", "01003", "01002"],
        "RDS_SIG_CD": ["12210", "12210", "12210", "12210"],
        "RN_CD": ["4286235", "4286235", "4286235", "4286235"],
        "BULD_MNNM": [10, 12, 14, 16],
        "BULD_SLNO": [0, 2, 0, 0],
        "GRO_FLO_CO": [3, 0, None, 2],
        "z": [12.5, 13.0, 14.0, 15.0],
    }, geometry=[concave, box(192040, 284000, 192050, 284010),
                 box(192060, 284000, 192070, 284010),
                 box(193000, 284000, 193010, 284010)], crs=5186)


SCOPE = box(191990, 283990, 192100, 284050)


def road_names():
    # 같은 도로에 여러 선이 있어도 건물 행이 증식해서는 안 된다.
    return pd.DataFrame({"SIG_CD": ["12210", "12210", "12211"],
                         "RN_CD": ["4286235", "4286235", "4286235"],
                         "RN": ["테스트로", "테스트로", "다른시군구로"]})


def test_names_and_interior_place_points_preserve_original_buildings():
    original = building_input()
    before = original.copy(deep=True)
    result = publish_web.build_building_places(original, SCOPE, road_names())
    assert original.equals(before)
    assert result.BUL_MAN_NO.tolist() == [11, 12, 13]
    assert result.BULD_NM.equals(before.iloc[:3].BULD_NM)
    assert result.POS_BUL_NM.tolist() == ["시군구 이름", "테스트원룸", ""]
    assert result.flo.tolist() == [3.0, 1.0, 1.0]
    assert result.h.tolist() == [9.9, 3.3, 3.3]
    assert result.z.tolist() == [12.5, 13.0, 14.0]
    assert result.geometry.equals(before.iloc[:3].to_crs(4326).geometry)
    assert result.BDTYP_CD.tolist() == ["02001", "02003", "01003"]
    assert result.road_address.tolist() == ["테스트로 10", "테스트로 12-2", "테스트로 14"]
    assert result.road_address_reason.tolist() == ["", "", ""]
    for _, row in result.iterrows():
        assert row.geometry.contains(Point(row.place_lng, row.place_lat))
    # 오목한 건물은 중심점이 바깥일 수 있어 내부 대표점을 사용해야 한다.
    assert not original.iloc[0].geometry.contains(original.iloc[0].geometry.centroid)


def test_missing_local_name_and_elevation_are_optional():
    original = building_input().drop(columns=["POS_BUL_NM", "z", "BDTYP_CD"])
    result = publish_web.build_building_places(original, SCOPE)
    assert result.POS_BUL_NM.tolist() == ["", "", ""]
    assert "z" not in result
    assert result.iloc[0].place_lng == pytest.approx(
        gpd.GeoSeries([original.iloc[0].geometry.representative_point()], crs=5186)
        .to_crs(4326).iloc[0].x, abs=1e-7)
    assert result.iloc[1:].place_lng.isna().all()


def test_unnamed_multiresident_candidates_keep_points_and_fixed_width_codes():
    original = building_input().iloc[:3].copy()
    original["BULD_NM"] = ""
    original["POS_BUL_NM"] = ""
    original["BDTYP_CD"] = [1002.0, "01003", "02003"]
    result = publish_web.build_building_places(original, SCOPE, road_names())
    assert result.BDTYP_CD.tolist() == ["01002", "01003", "02003"]
    assert result.iloc[:2].place_lng.notna().all()
    assert pd.isna(result.iloc[2].place_lng)
    assert result.road_address.tolist() == ["테스트로 10", "테스트로 12-2", "테스트로 14"]


def test_address_uses_both_road_key_parts_and_rejects_conflicting_names():
    original = building_input()
    original.loc[0, "RDS_SIG_CD"] = "12211"
    result = publish_web.build_building_places(original, SCOPE, road_names())
    assert result.road_address.iloc[0] == "다른시군구로 10"
    conflict = road_names()
    conflict.loc[1, "RN"] = "상충하는도로명"
    with pytest.raises(ValueError, match="서로 다른 이름"):
        publish_web.build_building_places(original, SCOPE, conflict)


def test_missing_or_invalid_address_evidence_never_becomes_a_guessed_address():
    original = building_input()
    original.loc[0, "RN_CD"] = None
    original.loc[1, "RN_CD"] = "9999999"
    original.loc[2, "BULD_MNNM"] = 0
    result = publish_web.build_building_places(original, SCOPE, road_names())
    assert result.road_address.tolist() == ["", "", ""]
    assert result.road_address_reason.tolist() == [
        "road_key_missing_or_invalid", "road_name_unmatched",
        "building_number_missing_or_invalid"]
    original = building_input()
    original["BULD_SLNO"] = [None, -1, 1.5, 0]
    result = publish_web.build_building_places(original, SCOPE, road_names())
    assert result.road_address.tolist() == ["", "", ""]
    assert set(result.road_address_reason) == {"building_number_missing_or_invalid"}


@pytest.fixture
def publication(tmp_path, monkeypatch):
    processed, web = tmp_path / "processed", tmp_path / "web"
    processed.mkdir()
    web.mkdir()
    building_input().to_file(processed / "building_5186.gpkg", driver="GPKG")
    gpd.GeoDataFrame(geometry=[SCOPE], crs=5186).to_file(
        processed / "scope_5186.gpkg", driver="GPKG")
    raw = tmp_path / "raw"
    raw.mkdir()
    roads = gpd.GeoDataFrame(road_names(), geometry=[Point(0, 0)] * 3, crs=5186)
    roads.to_file(raw / "TL_SPRD_MANAGE.shp", encoding="cp949")
    road_archive = raw / "test_road_source.zip"
    with zipfile.ZipFile(road_archive, "w") as archive:
        for path in raw.glob("TL_SPRD_MANAGE.*"):
            archive.write(path, f"12210/{path.name}")
    monkeypatch.setattr(publish_web, "building_road_source", lambda: (
        road_archive, {"layer": "TL_SPRD_MANAGE.shp", "encoding": "cp949"}))
    for name in ("segments.geojson", "cctv.geojson", "buildings.geojson", "hydrants.geojson"):
        (web / name).write_text('{"type":"FeatureCollection","features":[]}\n', encoding="utf-8")
    view = {"build": "old", "center": [126.93, 35.15],
            "terrainBounds": [126.9, 35.1, 127.0, 35.2], "custom": {"keep": True}}
    (web / "view.json").write_text(json.dumps(view), encoding="utf-8")
    monkeypatch.setattr(publish_web, "ROOT", tmp_path)
    monkeypatch.setattr(publish_web, "P", processed)
    monkeypatch.setattr(publish_web, "W", web)
    monkeypatch.setattr(webmanifest, "PROCESSED", processed)
    monkeypatch.setattr(webmanifest, "WEB", web)
    monkeypatch.setattr(webmanifest, "MANIFEST", web / "_manifest.json")
    ingest = pipeline.Step("ingest", "ingest", "test input", processed / "building_5186.gpkg",
                           writes=(processed / "building_5186.gpkg",))
    segments = pipeline.Step("segments", "segments", "test scope", processed / "scope_5186.gpkg",
                             writes=(processed / "scope_5186.gpkg",))
    monkeypatch.setattr(pipeline, "STEPS", [ingest, segments])
    for step in (ingest, segments):
        lineage.record(processed, tmp_path, step, pipeline.expand)
    webmanifest.write()
    return processed, web, view


def test_building_names_change_the_build_stamp(publication):
    _, web, _ = publication
    first = publish_web.refresh_web_build()
    assert publish_web.refresh_web_build() == first
    (web / "buildings.geojson").write_text('{"name":"테스트원룸"}\n', encoding="utf-8")
    assert publish_web.refresh_web_build() != first


def test_buildings_only_preserves_other_outputs_inputs_and_prior_lineage(publication):
    processed, web, view = publication
    input_bytes = {p.name: p.read_bytes() for p in processed.iterdir() if p.name != "_lineage.json"}
    previous = json.loads((processed / "_lineage.json").read_text(encoding="utf-8"))
    before = {p.name: p.read_bytes() for p in web.iterdir()}
    publish_web.publish_buildings_only()
    after = {p.name: p.read_bytes() for p in web.iterdir()}
    assert {name for name in before if before[name] != after[name]} == {
        "buildings.geojson", "view.json", "_manifest.json"}
    assert input_bytes == {p.name: p.read_bytes() for p in processed.iterdir()
                           if p.name != "_lineage.json"}
    recorded = json.loads((processed / "_lineage.json").read_text(encoding="utf-8"))
    assert set(recorded) == set(previous) | {"publish-buildings"}
    assert all(recorded[key] == value for key, value in previous.items())
    source_record = recorded["publish-buildings"]["inputs"]["raw/test_road_source.zip"]
    assert source_record == lineage.fingerprint(web.parent / "raw" / "test_road_source.zip")
    current_view = json.loads(after["view.json"])
    assert current_view == {**view, "build": current_view["build"]}
    data = json.loads(after["buildings.geojson"])
    assert len(data["features"]) == 3
    assert data["features"][1]["properties"]["POS_BUL_NM"] == "테스트원룸"
    assert data["features"][2]["properties"]["place_lng"] is not None
    assert data["features"][2]["properties"]["road_address"] == "테스트로 14"
    assert webmanifest.check() == 0
    publish_web.publish_buildings_only()
    assert after == {p.name: p.read_bytes() for p in web.iterdir()}


def test_buildings_only_rejects_unrelated_web_drift_before_writing(publication):
    _, web, _ = publication
    (web / "hydrants.geojson").write_text('{"unrelated_change":true}', encoding="utf-8")
    before = {p.name: p.read_bytes() for p in web.iterdir()}
    with pytest.raises(RuntimeError, match="계보"):
        publish_web.publish_buildings_only()
    assert before == {p.name: p.read_bytes() for p in web.iterdir()}


def test_buildings_only_rejects_stale_source_lineage_before_writing(publication):
    processed, web, _ = publication
    # 기존 GPKG 계보는 레이어명·행수를 대조한다. 미기록 행수 변경을 막는다.
    changed = building_input().iloc[:2]
    changed.to_file(processed / "building_5186.gpkg", driver="GPKG")
    before = {p.name: p.read_bytes() for p in web.iterdir()}
    with pytest.raises(lineage.LineageError):
        publish_web.publish_buildings_only()
    assert before == {p.name: p.read_bytes() for p in web.iterdir()}
