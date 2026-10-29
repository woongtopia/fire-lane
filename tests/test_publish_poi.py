"""입주업체 발행은 모든 층과 주소·좌표·식별자 근거를 보존한다."""
import json

import geopandas as gpd
import pandas as pd
import pytest
from shapely.geometry import Point, box

from firelane import lineage, pipeline, publish_web, room_inventory, webmanifest

SCOPE = box(126.92, 35.14, 126.94, 35.16)


def building_input():
    return gpd.GeoDataFrame({
        "BUL_MAN_NO": [11, 12, 13], "BULD_NM": ["", "", ""],
        "POS_BUL_NM": ["", "", ""], "BDTYP_CD": ["01003"] * 3,
        "RDS_SIG_CD": ["29110"] * 3, "RN_CD": ["4286235"] * 3,
        "BULD_MNNM": [10, 12, 14], "BULD_SLNO": [0, 2, 0],
        "GRO_FLO_CO": [3, 0, None],
        "SIG_CD": ["12210"] * 3, "EMD_CD": ["108"] * 3, "LI_CD": ["00"] * 3,
        "LNBR_MNNM": [10, 12, 14], "LNBR_SLNO": [0, 2, 0], "MNTN_YN": ["0"] * 3,
    }, geometry=[box(126.93 + i * .001, 35.15, 126.9301 + i * .001, 35.1501)
                 for i in range(3)], crs=4326)


def road_names():
    return pd.DataFrame({"SIG_CD": ["29110"], "RN_CD": ["4286235"], "RN": ["테스트로"]})


def room_input():
    return pd.DataFrame([
        ["동명주택", "전남광주통합특별시 동구 동명동 0010", "0", "2002", "다가구주택", "2026-09-25"],
        ["가동", "전남광주통합특별시 동구 동명동 0012-0002", "29", "2002", "다가구주택", "2026-09-25"],
        ["동명동 14 신축공사", "전남광주통합특별시 동구 동명동 0014", "", "2002", "다가구주택", "2026-09-25"],
    ], columns=room_inventory.COLUMNS)


def room_emd():
    return pd.DataFrame({"EMD_CD": ["12210108", "12210111"], "EMD_KOR_NM": ["동명동", "지산동"]})


def match_rooms(buildings=None, rooms=None):
    return room_inventory.match(building_input() if buildings is None else buildings,
                                room_input() if rooms is None else rooms, room_emd(),
                                district_code="12210", source_date="2026-09-25")


def poi_input():
    return gpd.GeoDataFrame({
        "상가업소번호": ["STORE-1", "STORE-5", "STORE-B1", "STORE-UNKNOWN", "STORE-INVALID", "OUTSIDE"],
        "상호명": ["같은상호", "같은상호", "지하업체", "층미상", "잘못된층", "범위밖"],
        "상권업종대분류명": ["음식", "과학·기술", "소매", None, "소매", "음식"],
        "상권업종중분류명": ["한식", "건축 설계", "판매", "기타", "판매", "한식"],
        "도로명주소": ["광주광역시 동구 테스트로 5-4"] * 6,
        "건물관리번호": ["2911011100104410006028025"] * 6,
        "층정보": ["1", "5", "-1", None, "2.5", "3"],
    }, geometry=[Point(126.93, 35.15)] * 5 + [Point(127, 35.15)], crs=4326)


def test_upper_floor_tenants_keep_coordinates_identifiers_and_source_date():
    original = poi_input()
    before = original.copy(deep=True)
    result = publish_web.build_poi_places(original, SCOPE, source_date="2026-06-30")
    assert original.equals(before)
    assert result.store_id.tolist() == ["STORE-1", "STORE-5", "STORE-B1", "STORE-UNKNOWN", "STORE-INVALID"]
    assert result.name.tolist().count("같은상호") == 2
    assert result.floor.iloc[:3].tolist() == [1, 5, -1]
    assert result.floor.iloc[3:].isna().all()
    assert result.geometry.equals(before.geometry.iloc[:5])
    assert result.building_id.tolist() == ["2911011100104410006028025"] * 5
    assert result.source_date.tolist() == ["2026-06-30"] * 5
    assert result.cat.iloc[3] == "기타"
    payload = json.loads(result.to_json())
    assert payload["features"][3]["properties"]["floor"] is None
    assert payload["features"][4]["properties"]["floor"] is None


def test_building_info_keeps_source_floors_separate_from_legacy_height():
    original = building_input()
    before = original.copy(deep=True)
    scope = gpd.GeoSeries([SCOPE], crs=4326).to_crs(5186).iloc[0]
    info = publish_web.build_building_info(original, scope, road_names(), poi_input(),
                                            building_date="2026-07-11", tenant_date="2026-06-30")
    assert original.equals(before)
    assert info["schema"] == "firelane.building-info.v1"
    assert [b["building_id"] for b in info["buildings"]] == ["11", "12", "13"]
    assert [b["road_address"] for b in info["buildings"]] == ["테스트로 10", "테스트로 12-2", "테스트로 14"]
    assert [b["source_floors"] for b in info["buildings"]] == [3, None, None]
    assert {b["source_date"] for b in info["buildings"]} == {"2026-07-11"}
    legacy = publish_web.build_building_places(original, scope, road_names())
    assert legacy.flo.tolist() == [3, 1, 1]
    assert legacy.h.tolist() == [9.9, 3.3, 3.3]
    assert "source_floors" not in legacy
    assert len(info["tenants"]["features"]) == 5


def test_registered_name_supplement_preserves_existing_names_and_households():
    original = building_input()
    original.loc[2, "BULD_NM"] = "기존건물"
    before = original.copy(deep=True)
    all_buildings = original.copy(deep=True)
    all_buildings["road_address"], _ = publish_web.building_road_addresses(all_buildings, road_names())
    all_buildings["EMD_KOR_NM"] = "동명동"
    records = []
    for number, sub, name in [(10, 0, "대체금지빌딩"), (12, 2, "새빛빌딩"), (14, 0, "다른이름")]:
        address = f"{number}" + (f"-{sub}" if sub else "")
        records.append({
            "SGG_CD": "12210", "STDG_CD": "10800", "PLOT_SE_CD": "0",
            "MNO": str(number), "SNO": str(sub), "BDRG_SN": f"1000000000000000000{number}",
            "BLDG_NM": name, "PLOT_PSTN": f"광주광역시 동구 동명동 {address}번지",
            "ROAD_NM_PLOT_PSTN": f"광주광역시 동구 테스트로 {address}",
            "MANX_SE_CD": "0", "MANX_SE_CD_NM": "주건축물", "LDGR_SE_CD": "1",
            "LDGR_SE_CD_NM": "일반", "LDGR_KIND_CD": "2", "LDGR_KIND_CD_NM": "일반건축물",
        })
    args = dict(building_date="2026-07-11", tenant_date="2026-06-30",
                rooms=room_input(), emd_names=room_emd(), room_scope={"code": "12210"},
                room_date="2026-09-25", name_rows=pd.DataFrame(records), name_version="2026-09-06")
    scope = gpd.GeoSeries([SCOPE], crs=4326).to_crs(5186).iloc[0]
    info = publish_web.build_building_info(original, scope, road_names(), poi_input(),
                                          name_buildings=all_buildings, **args)
    assert original.equals(before)
    assert "name_info" not in info["buildings"][0]  # CSV의 동명주택 보존
    assert "name_info" not in info["buildings"][2]  # 기존 GIS 이름 보존
    added = info["buildings"][1]
    assert added["room_info"]["households"] == 29
    assert added["name_info"]["name"] == "새빛빌딩"
    assert added["name_info"]["source_date"] is None
    assert "실제 갱신일 미확인" in added["name_info"]["source_version"]
    assert original.loc[1].geometry.contains(Point(added["name_info"]["representative_point"]))
    assert info["building_name_summary"]["published_names"] == 1

    outside = all_buildings.loc[[1]].copy()
    outside["BUL_MAN_NO"] = 99
    outside.geometry = [box(127, 35.15, 127.001, 35.151)]
    full = pd.concat([all_buildings, outside], ignore_index=True)
    ambiguous = publish_web.build_building_info(original, scope, road_names(), poi_input(),
                                               name_buildings=full, **args)
    assert not any("name_info" in row for row in ambiguous["buildings"])
    assert ambiguous["building_name_summary"]["multiple_buildings_at_parcel"] == 1


@pytest.fixture
def publication(tmp_path, monkeypatch):
    processed, web = tmp_path / "processed", tmp_path / "web"
    processed.mkdir()
    web.mkdir()
    poi_input().to_file(processed / "poi_store.geojson", driver="GeoJSON")
    building_input().to_file(processed / "building_5186.gpkg", driver="GPKG")
    gpd.GeoDataFrame(geometry=[SCOPE], crs=4326).to_crs(5186).to_file(
        processed / "scope_5186.gpkg", driver="GPKG")
    for name in ("segments.geojson", "cctv.geojson", "buildings.geojson", "poi.geojson", "hydrants.geojson"):
        (web / name).write_text('{"type":"FeatureCollection","features":[]}\n', encoding="utf-8")
    view = {"build": "old", "center": [126.93, 35.15], "custom": {"keep": True}}
    (web / "view.json").write_text(json.dumps(view), encoding="utf-8")
    (tmp_path / "sources.yaml").write_text("datasets: {}\n", encoding="utf-8")
    raw = tmp_path / "registered_road_source.zip"
    raw.write_bytes(b"registered source bytes")
    room_raw = tmp_path / "registered_room_source.csv"
    room_input().to_csv(room_raw, index=False, encoding="cp949")
    emd = gpd.GeoDataFrame(room_emd(), geometry=[SCOPE, SCOPE], crs=4326)
    emd.to_file(processed / "boundary_emd.geojson", driver="GeoJSON")
    monkeypatch.setattr(room_inventory, "source", lambda: (room_raw,
        {"encoding": "cp949", "updated": "2026-09-25", "contract": {"rows": 3}}, {"code": "12210"}))
    monkeypatch.setattr(publish_web, "building_road_source", lambda: (raw, {}))
    monkeypatch.setattr(publish_web, "read_building_road_names", lambda *args: road_names())
    name_raw = tmp_path / "registered_building_names.json"
    name_raw.write_text('{"Description":{},"Data":[]}', encoding="utf-8")
    monkeypatch.setattr(publish_web, "building_name_sources", lambda: (raw, {}, name_raw, {}, raw, {}))
    monkeypatch.setattr(publish_web, "read_building_name_inputs", lambda *args: (None, None, None))
    monkeypatch.setattr(publish_web, "ROOT", tmp_path)
    monkeypatch.setattr(publish_web, "P", processed)
    monkeypatch.setattr(publish_web, "W", web)
    monkeypatch.setattr(publish_web, "dataset_source_date", lambda name: "2026-06-30")
    monkeypatch.setattr(webmanifest, "PROCESSED", processed)
    monkeypatch.setattr(webmanifest, "WEB", web)
    monkeypatch.setattr(webmanifest, "MANIFEST", web / "_manifest.json")
    ingest = pipeline.Step("ingest", "ingest", "test input", processed / "poi_store.geojson",
                           writes=(processed / "poi_store.geojson", processed / "building_5186.gpkg",
                                   processed / "boundary_emd.geojson"))
    segments = pipeline.Step("segments", "segments", "test scope", processed / "scope_5186.gpkg",
                             writes=(processed / "scope_5186.gpkg",))
    monkeypatch.setattr(pipeline, "STEPS", [ingest, segments])
    for step in (ingest, segments):
        lineage.record(processed, tmp_path, step, pipeline.expand)
    webmanifest.write()
    return processed, web, view


def test_building_info_changes_invalidate_cached_data(publication):
    _, web, _ = publication
    first = publish_web.refresh_web_build()
    assert publish_web.refresh_web_build() == first
    (web / "building_info.json").write_text('{"name":"위층업체"}\n', encoding="utf-8")
    assert publish_web.refresh_web_build() != first


def test_building_info_only_preserves_other_outputs_and_prior_lineage(publication):
    processed, web, view = publication
    inputs = {p.name: p.read_bytes() for p in processed.iterdir() if p.name != lineage.LINEAGE}
    prior = json.loads((processed / lineage.LINEAGE).read_text(encoding="utf-8"))
    before = {p.name: p.read_bytes() for p in web.iterdir()}
    publish_web.publish_building_info_only()
    after = {p.name: p.read_bytes() for p in web.iterdir()}
    assert {name for name in before if before[name] != after[name]} == {"view.json", "_manifest.json"}
    assert set(after) - set(before) == {"building_info.json"}
    assert inputs == {p.name: p.read_bytes() for p in processed.iterdir() if p.name != lineage.LINEAGE}
    recorded = json.loads((processed / lineage.LINEAGE).read_text(encoding="utf-8"))
    assert set(recorded) == set(prior) | {"publish-building-info"}
    assert all(recorded[key] == value for key, value in prior.items())
    current_view = json.loads(after["view.json"])
    assert current_view == {**view, "build": current_view["build"]}
    data = json.loads(after["building_info.json"])
    assert len(data["tenants"]["features"]) == 5
    assert data["tenants"]["features"][1]["properties"]["floor"] == 5
    assert data["buildings"][0]["room_info"]["name"] == "동명주택"
    assert data["buildings"][1]["room_info"] == {
        "name": "", "households": 29, "lot_address": "동명동 12-2", "source_date": "2026-09-25",
        "registered_names": []}
    assert webmanifest.check() == 0
    publish_web.publish_building_info_only()
    assert after == {p.name: p.read_bytes() for p in web.iterdir()}


def test_building_info_only_rejects_unrelated_web_drift_before_writing(publication):
    _, web, _ = publication
    (web / "hydrants.geojson").write_text('{"unrelated_change":true}', encoding="utf-8")
    before = {p.name: p.read_bytes() for p in web.iterdir()}
    with pytest.raises(RuntimeError, match="계보"):
        publish_web.publish_building_info_only()
    assert before == {p.name: p.read_bytes() for p in web.iterdir()}


def test_building_info_only_rejects_stale_source_lineage_before_writing(publication):
    processed, web, _ = publication
    changed = poi_input().iloc[:2]
    changed.to_file(processed / "poi_store.geojson", driver="GeoJSON")
    before = {p.name: p.read_bytes() for p in web.iterdir()}
    with pytest.raises(lineage.LineageError):
        publish_web.publish_building_info_only()
    assert before == {p.name: p.read_bytes() for p in web.iterdir()}


@pytest.mark.parametrize("value", ["가동", "제1호", "101동", "A동", "동명동 115 단독주택 신축공사",
                                   "김성일氏 주택", "박형남씨OO건물", "이씨00주택", "최혁진건축물",
                                   "동명동 154-70", "다가구주택", "이돈"])
def test_non_names_are_excluded_with_a_reason(value):
    name, reason = room_inventory.display_name(value)
    assert name == ""
    assert reason not in {"accepted", "empty"}


@pytest.mark.parametrize("value", ["동명주택", "미성빌라", "씨티빌", "Bamboo House", "휴(休)"])
def test_specific_building_names_are_not_overfiltered(value):
    assert room_inventory.display_name(value) == (value, "accepted")


def test_room_matching_preserves_zero_missing_and_households_for_excluded_names():
    original = room_input()
    before = original.copy(deep=True)
    matches, stats = match_rooms(rooms=original)
    assert original.equals(before)
    assert [matches[i]["households"] for i in range(3)] == [0, 29, None]
    assert [matches[i]["name"] for i in range(3)] == ["동명주택", "", ""]
    assert matches[0]["lot_address"] == "동명동 10"
    assert stats["matched_buildings"] == 3
    assert stats["matched_names"] == 1


def test_matched_existing_names_use_same_filter_without_changing_source():
    b = building_input()
    b.loc[0, ["BULD_NM", "POS_BUL_NM"]] = ["제1호", "동명교회다목적관"]
    b.loc[1, ["BULD_NM", "POS_BUL_NM"]] = ["동명동 115 단독주택 신축공사", "정은빌"]
    before = b.copy(deep=True)
    matches, _ = match_rooms(buildings=b)
    assert matches[0]["registered_names"] == ["동명교회다목적관"]
    assert matches[1]["registered_names"] == ["정은빌"]
    assert matches[2]["registered_names"] == []
    assert b.equals(before)


@pytest.mark.parametrize("address", ["전남광주통합특별시 동구 동명동 10-1",
                                     "전남광주통합특별시 동구 동명동 산 10",
                                     "전남광주통합특별시 동구 지산동 10",
                                     "전남광주통합특별시 북구 동명동 10"])
def test_lot_subnumber_mountain_dong_and_district_do_not_fuzzy_match(address):
    rooms = room_input().iloc[:1].copy()
    rooms.loc[0, "소재지지번주소"] = address
    assert match_rooms(rooms=rooms)[0] == {}


def test_duplicate_buildings_and_conflicting_csv_are_not_assigned():
    b = building_input()
    b = pd.concat([b, b.iloc[:1]], ignore_index=True)
    matches, stats = match_rooms(buildings=b)
    assert 0 not in matches and 3 not in matches
    assert stats["ambiguous_building_addresses"] == 1
    rooms = pd.concat([room_input(), room_input().iloc[:1]], ignore_index=True)
    rooms.loc[3, "세대수"] = "2"
    matches, stats = match_rooms(rooms=rooms)
    assert 0 not in matches
    assert stats["conflicting_csv_addresses"] == 1


def test_identical_csv_duplicates_are_counted_but_not_ambiguous():
    rooms = pd.concat([room_input(), room_input().iloc[:1]], ignore_index=True)
    matches, stats = match_rooms(rooms=rooms)
    assert len(matches) == 3
    assert stats["duplicate_identical_rows"] == 1


def test_csv_date_mismatch_is_an_error_before_publication():
    rooms = room_input()
    rooms.loc[0, "데이터기준일자"] = "2024-02-23"
    with pytest.raises(ValueError, match="기준일"):
        match_rooms(rooms=rooms)


def test_new_accepted_name_gets_an_internal_point_without_changing_legacy_buildings():
    b = building_input()
    b.loc[0, "BDTYP_CD"] = "04201"
    before = b.copy(deep=True)
    scope = gpd.GeoSeries([SCOPE], crs=4326).to_crs(5186).iloc[0]
    info = publish_web.build_building_info(b, scope, road_names(), poi_input(),
        building_date="2026-07-11", tenant_date="2026-06-30", rooms=room_input(),
        emd_names=room_emd(), room_scope={"code": "12210"}, room_date="2026-09-25")
    assert b.equals(before)
    representative = info["buildings"][0]["room_info"]["representative_point"]
    assert b.geometry.iloc[0].contains(Point(representative))
    legacy = publish_web.build_building_places(b, scope, road_names())
    assert pd.isna(legacy.loc[0, "place_lng"])
    assert pd.isna(legacy.loc[0, "BULD_NM"]) or legacy.loc[0, "BULD_NM"] == ""


def test_building_outside_display_scope_still_makes_a_shared_lot_ambiguous():
    b = building_input()
    duplicate = b.iloc[:1].copy()
    duplicate.geometry = [box(127, 35.15, 127.001, 35.151)]
    b = pd.concat([b, duplicate], ignore_index=True)
    scope = gpd.GeoSeries([SCOPE], crs=4326).to_crs(5186).iloc[0]
    info = publish_web.build_building_info(b, scope, road_names(), poi_input(),
        building_date="2026-07-11", tenant_date="2026-06-30", rooms=room_input(),
        emd_names=room_emd(), room_scope={"code": "12210"}, room_date="2026-09-25")
    assert "room_info" not in info["buildings"][0]
    assert info["room_inventory_summary"]["ambiguous_building_addresses"] == 1
