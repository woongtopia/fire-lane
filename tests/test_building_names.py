"""실제 주소 연결 조건과 실패 경로를 합성 자료로 확인한다. 외부 레이크는 필요 없다."""
import json

import pandas as pd
import pytest

from firelane import building_names as names
from firelane.room_inventory import display_name


def building(**changes):
    return {
        "BUL_MAN_NO": 123, "SIG_CD": "12210", "EMD_CD": "108", "LI_CD": "00",
        "MNTN_YN": "0", "LNBR_MNNM": 20, "LNBR_SLNO": 4,
        "road_address": "동명로70번길 5", "EMD_KOR_NM": "동명동", **changes,
    }


def record(**changes):
    return {
        "SGG_CD": "12210", "STDG_CD": "10800", "PLOT_SE_CD": "0", "MNO": "0020",
        "SNO": "0004", "BDRG_SN": "1000000000000000391031", "BLDG_NM": "동명메디칼",
        "PLOT_PSTN": "광주광역시 동구 동명동 20-4번지",
        "ROAD_NM_PLOT_PSTN": "전남광주통합특별시 동구 동명로70번길 5 (동명동)",
        "MANX_SE_CD": "0", "MANX_SE_CD_NM": "주건축물",
        "LDGR_SE_CD": "2", "LDGR_SE_CD_NM": "집합", "LDGR_KIND_CD": "3",
        "LDGR_KIND_CD_NM": "표제부", **changes,
    }


def match(buildings=None, rows=None, eligible_ids=None):
    return names.match(pd.DataFrame([building()] if buildings is None else buildings),
                       pd.DataFrame([record()] if rows is None else rows),
                       eligible_ids={"123"} if eligible_ids is None else eligible_ids,
                       source_version="2026-09-06")


def test_exact_parcel_and_road_match_preserve_evidence():
    actual, stats = match()
    assert actual == {"123": {
        "name": "동명메디칼", "lot_address": "동명동 20-4",
        "road_address": "동명로70번길 5", "source": names.SOURCE,
        "source_url": names.SOURCE_URL, "source_date": None,
        "source_version": "2026-09-06 (파일명 · 실제 갱신일 미확인)",
        "record_id": "1000000000000000391031",
    }}
    assert stats["matched_names"] == 1


def test_general_building_title_is_supported():
    result, _ = match(rows=[record(LDGR_SE_CD="1", LDGR_SE_CD_NM="일반",
                                  LDGR_KIND_CD="2", LDGR_KIND_CD_NM="일반건축물")])
    assert result["123"]["name"] == "동명메디칼"


@pytest.mark.parametrize("address", [
    "광주광역시 동구 동명로70번길 5 (동명동)",
    "전남광주통합특별시 동구 동명로70번길5", "동명로70번길 5",
])
def test_road_normalization_only_removes_region_dong_and_spacing(address):
    assert names.road_key(address) == ("동명로70번길", 5, 0)


@pytest.mark.parametrize("address", [
    "동명로70번길 5 101호", "동명로70번길 5 지하", "동명로70번길 5 (101호)",
    "동명로70번길 산5", "광주광역시 북구 동명로70번길 5", "동명로70번길",
    "동명로70번길 5-0", "", None,
])
def test_invalid_road_address_is_not_shortened_to_a_building(address):
    assert names.road_key(address) is None


def test_road_subnumber_is_not_lost():
    assert names.road_key("동명로70번길 5-4") != names.road_key("동명로70번길 54")
    result, stats = match(rows=[record(ROAD_NM_PLOT_PSTN="동명로70번길 5-4")])
    assert not result
    assert stats["road_address_mismatch"] == 1


@pytest.mark.parametrize("field,value", [
    ("MNO", "0021"), ("SNO", "0005"), ("STDG_CD", "10900"), ("SGG_CD", "12220"),
])
def test_different_parcel_parts_never_match(field, value):
    result, stats = match(rows=[record(**{field: value})])
    assert not result
    assert stats["unmatched_parcel"] == 1


@pytest.mark.parametrize("field,value", [("PLOT_SE_CD", "1"), ("PLOT_SE_CD", "2"),
                                        ("STDG_CD", "10801"), ("MNO", "0")])
def test_unsupported_mountain_block_or_li_codes_are_rejected(field, value):
    result, stats = match(rows=[record(**{field: value})])
    assert not result
    assert stats["invalid_or_unsupported_parcel"] == 1


def test_mountain_building_cannot_match_a_normal_parcel():
    result, stats = match(buildings=[building(MNTN_YN="1")])
    assert not result
    assert stats["unmatched_parcel"] == 1


def test_full_source_multiple_buildings_blocks_an_eligible_single_building():
    result, stats = match(buildings=[building(), building(BUL_MAN_NO=999)],
                          eligible_ids={"123"})
    assert not result
    assert stats["multiple_buildings_at_parcel"] == 1


def test_duplicate_building_id_elsewhere_is_not_accepted():
    result, stats = match(buildings=[building(), building(LNBR_MNNM=777)])
    assert not result
    assert stats["invalid_or_duplicate_building_id"] == 1


def test_multiple_ledger_records_including_accessory_are_not_collapsed():
    result, stats = match(rows=[record(), record(BDRG_SN="999", BLDG_NM=None,
                                                MANX_SE_CD="1", MANX_SE_CD_NM="부속건축물")])
    assert not result
    assert stats["multiple_ledger_records"] == 1


def test_already_named_or_outside_scope_id_is_not_enriched():
    result, stats = match(eligible_ids={"456"})
    assert not result
    assert stats["not_eligible"] == 1


@pytest.mark.parametrize("change,reason", [
    ({"MANX_SE_CD": "1", "MANX_SE_CD_NM": "부속건축물"}, "not_primary_building"),
    ({"MANX_SE_CD": "0", "MANX_SE_CD_NM": "부속건축물"}, "not_primary_building"),
    ({"LDGR_KIND_CD": "4", "LDGR_KIND_CD_NM": "전유부"}, "unsupported_ledger_kind"),
    ({"LDGR_KIND_CD": "3", "LDGR_KIND_CD_NM": "일반건축물"}, "unsupported_ledger_kind"),
    ({"ROAD_NM_PLOT_PSTN": None}, "road_address_mismatch"),
    ({"PLOT_PSTN": "동명동 20-5번지"}, "parcel_text_mismatch"),
    ({"PLOT_PSTN": "지산동 20-4번지"}, "parcel_text_mismatch"),
    ({"PLOT_PSTN": "동명동 산20-4번지"}, "parcel_text_mismatch"),
])
def test_mismatched_source_values_are_rejected(change, reason):
    result, stats = match(rows=[record(**change)])
    assert not result
    assert stats[reason] == 1


@pytest.mark.parametrize("value,reason", [
    (".", "placeholder_label"), ("--", "placeholder_label"),
    ("활시설 (오금열", "incomplete_label"), ("동명동근생", "building_use_label"),
    ("제2호(동명교회다목적관)", "unit_label"), ("가동(별관)", "unit_label"),
])
def test_malformed_and_generic_names_are_excluded(value, reason):
    assert display_name(value) == ("", reason)
    result, stats = match(rows=[record(BLDG_NM=value)])
    assert not result
    assert stats[f"name_{reason}"] == 1


@pytest.mark.parametrize("value", ["ST174 쥬네센트로", "동명어울림센터(동밖어울림)",
                                  "빌딩 알엔피", "하늘땅"])
def test_proper_names_and_balanced_parentheses_remain(value):
    assert display_name(value) == (value, "accepted")


def write_source(tmp_path, value):
    path = tmp_path / "ledger.json"
    path.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
    return path


def test_read_checks_structure_without_changing_source(tmp_path):
    payload = {"Description": names.FIELDS, "Data": [record()]}
    path = write_source(tmp_path, payload)
    before = path.read_bytes()
    data = names.read(path, {"encoding": "utf-8", "contract": {"rows": 1}})
    assert data.to_dict(orient="records") == [record()]
    assert path.read_bytes() == before


@pytest.mark.parametrize("payload", [
    [], {"Description": [], "Data": [record()]},
    {"Description": {}, "Data": [record()]},
    {"Description": names.FIELDS, "Data": []},
    {"Description": names.FIELDS, "Data": {}},
    {"Description": names.FIELDS, "Data": [None]},
    {"Description": names.FIELDS, "Data": [{}]},
    {"Description": names.FIELDS, "Data": [record(BDRG_SN=123)]},
    {"Description": names.FIELDS, "Data": [record(BDRG_SN="")]},
    {"Description": names.FIELDS, "Data": [record(BLDG_NM={})]},
    {"Description": names.FIELDS, "Data": [record(), record()]},
])
def test_malformed_json_structure_and_identifiers_are_rejected(tmp_path, payload):
    path = write_source(tmp_path, payload)
    with pytest.raises(ValueError):
        names.read(path, {"encoding": "utf-8"})


def test_read_checks_declared_row_count(tmp_path):
    path = write_source(tmp_path, {"Description": names.FIELDS, "Data": [record()]})
    with pytest.raises(ValueError, match="행수 불일치"):
        names.read(path, {"encoding": "utf-8", "contract": {"rows": 1989}})


def test_missing_matching_columns_do_not_silently_return_zero():
    with pytest.raises(ValueError, match="필수 필드"):
        names.match(pd.DataFrame(), pd.DataFrame(), eligible_ids={"123"},
                    source_version="2026-09-06")


def test_duplicate_identifiers_are_also_rejected_by_match():
    with pytest.raises(ValueError, match="PK"):
        match(rows=[record(), record(MNO="21")])
