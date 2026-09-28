"""Synthetic tests for identity, ambiguity and registered/estimated height semantics."""

import copy
import csv
import hashlib
import io
import unittest
from pathlib import Path
from unittest.mock import patch

from building_heights import load_ledger, normalize_address, prepare_heights
from shapely.geometry import Point, box


def building(building_id=10, floor=3, name=None, geometry=None):
    return (building_id, {"properties": {"BUL_MAN_NO": building_id, "BULD_NM": name, "flo": floor}},
            geometry if geometry is not None else box(0, 0, 10, 10))


def poi(address="광주광역시 동구 백서로224번길 2", index=0, point=None):
    return (index, {"properties": {"addr": address}}, point if point is not None else Point(5, 5))


def row(pk="ledger-1", address="광주광역시 동구 백서로224번길 2 (동명동)", height="8.2", floors="2", name="", accessory=False, accessory_count="0"):
    return {
        "관리건축물대장PK": pk, "건물명": name, "도로명대지위치": address,
        "높이(m)": height, "지상층수": floors,
        "주부속구분코드": "1" if accessory else "0",
        "주부속구분코드명": "부속건축물" if accessory else "주건축물",
        "대장종류코드명": "일반건축물", "부속건축물수": accessory_count,
    }


def ledger(rows):
    stream = io.StringIO(newline="")
    writer = csv.DictWriter(stream, fieldnames=list(row()))
    writer.writeheader()
    writer.writerows(rows)
    raw = stream.getvalue().encode("utf-8-sig")
    with patch.object(Path, "read_bytes", return_value=raw):
        result = load_ledger(Path("synthetic-building-ledger.csv"))
    assert result["source"]["sha256"] == hashlib.sha256(raw).hexdigest()
    return result


class BuildingHeightTests(unittest.TestCase):
    def prepare(self, rows, buildings=None, pois=None, all_buildings=None):
        buildings = buildings if buildings is not None else [building()]
        pois = pois if pois is not None else [poi()]
        source = ledger(rows)
        original = copy.deepcopy(source)
        output, summary = prepare_heights(buildings, all_buildings if all_buildings is not None else buildings, pois, source)
        self.assertEqual(source, original)
        return output, summary

    def test_registered_positive_height_wins_over_floor_estimate_and_keeps_provenance(self):
        values, summary = self.prepare([row(height="11.17", floors="5")])
        value = values[10]
        self.assertEqual(value["height_m"], 11.17)
        self.assertEqual(value["height_status"], "REGISTERED_HEIGHT")
        source = value["height_source"]
        self.assertEqual(source["kind"], "building_ledger")
        self.assertEqual(source["source_field"], "높이(m)")
        self.assertEqual(source["source_value"], "11.17")
        self.assertEqual(source["row_number"], 2)
        self.assertEqual(source["record_pk"], "ledger-1")
        self.assertEqual(source["match"]["method"], "contained_poi_address")
        self.assertEqual(source["match"]["poi_feature_indices"], [0])
        self.assertEqual(source["ledger_file_name"], "synthetic-building-ledger.csv")
        self.assertEqual(len(source["ledger_sha256"]), 64)
        self.assertEqual(summary["registered_height_count"], 1)

    def test_missing_zero_or_invalid_ledger_height_uses_ledger_floors(self):
        for height in ("0", "", "-1", "NaN", "inf", "invalid"):
            with self.subTest(height=height):
                values, summary = self.prepare([row(height=height, floors="2")])
                self.assertEqual(values[10]["height_m"], 6.6)
                self.assertEqual(values[10]["height_status"], "LEDGER_FLOORS_ESTIMATE")
                self.assertEqual(values[10]["height_source"]["source_value"], "2")
                self.assertEqual(values[10]["height_source"]["height_per_floor_m"], 3.3)
                self.assertEqual(summary["ledger_floor_estimate_count"], 1)

    def test_missing_ledger_height_and_floors_use_gis_floors_without_inventing_one(self):
        values, summary = self.prepare([row(height="0", floors="0")], [building(floor=3)])
        self.assertEqual(values[10]["height_status"], "GIS_FLOORS_ESTIMATE")
        self.assertEqual(values[10]["height_m"], 9.9)
        self.assertEqual(summary["ledger_matched_count"], 1)
        for floor in (None, 0, -1, float("nan"), False):
            with self.subTest(floor=floor):
                values, summary = self.prepare([row(height="0", floors="0")], [building(floor=floor)])
                self.assertEqual(values[10]["height_status"], "UNKNOWN_HEIGHT")
                self.assertIsNone(values[10]["height_m"])
                self.assertEqual(values[10]["height_source"]["kind"], "unknown")
                self.assertEqual(summary["unknown_height_count"], 1)

    def test_duplicate_address_main_rows_are_ambiguous_even_with_equal_heights(self):
        values, summary = self.prepare([row(pk="one"), row(pk="two")])
        self.assertEqual(values[10]["height_status"], "GIS_FLOORS_ESTIMATE")
        self.assertEqual(values[10]["height_source"]["match"]["status"], "AMBIGUOUS")
        self.assertEqual(len(values[10]["height_source"]["match"]["candidate_rows"]), 2)
        self.assertEqual(summary["ledger_ambiguous_count"], 1)

    def test_main_and_accessory_at_same_address_are_not_resolved_by_positive_height(self):
        values, _ = self.prepare([row(pk="main", height="20"), row(pk="annex", accessory=True, height="0")])
        self.assertEqual(values[10]["height_status"], "GIS_FLOORS_ESTIMATE")
        self.assertEqual(values[10]["height_source"]["match"]["status"], "AMBIGUOUS")

    def test_accessory_or_declared_multiple_buildings_are_rejected(self):
        for record in (row(accessory=True), row(accessory_count="1")):
            with self.subTest(record=record):
                values, summary = self.prepare([record])
                self.assertEqual(values[10]["height_status"], "GIS_FLOORS_ESTIMATE")
                self.assertEqual(summary["ledger_rejected_count"], 1)

    def test_unique_building_name_can_match_without_poi_but_duplicate_gis_names_cannot(self):
        source_row = row(name="ALCC", height="21.5", floors="6")
        values, _ = self.prepare([source_row], [building(name="ALCC")], [])
        self.assertEqual(values[10]["height_m"], 21.5)
        self.assertEqual(values[10]["height_source"]["match"]["method"], "unique_building_name")
        duplicate = building(11, name="ALCC", geometry=box(20, 20, 30, 30))
        values, _ = self.prepare([source_row], [building(name="ALCC")], [], [building(name="ALCC"), duplicate])
        self.assertEqual(values[10]["height_status"], "GIS_FLOORS_ESTIMATE")

    def test_conflicting_addresses_or_footprint_overlap_prevent_ledger_matching(self):
        values, _ = self.prepare([row()], pois=[poi(), poi("광주광역시 동구 백서로224번길 2-1", 1)])
        self.assertEqual(values[10]["height_source"]["match"]["status"], "AMBIGUOUS")
        values, _ = self.prepare([row()], all_buildings=[building(), building(11)])
        self.assertEqual(values[10]["height_source"]["match"]["status"], "AMBIGUOUS")

    def test_nearby_poi_and_ledger_pk_equal_to_gis_id_do_not_create_a_match(self):
        values, _ = self.prepare([row(pk="10")], pois=[poi(point=Point(10.01, 5))])
        self.assertEqual(values[10]["height_source"]["match"]["status"], "UNMATCHED")
        self.assertEqual(values[10]["height_status"], "GIS_FLOORS_ESTIMATE")

    def test_poi_on_one_footprint_boundary_is_not_interior_evidence(self):
        values, summary = self.prepare([row()], pois=[poi(point=Point(10, 5))])
        self.assertEqual(values[10]["height_source"]["match"]["status"], "AMBIGUOUS")
        self.assertEqual(values[10]["height_status"], "GIS_FLOORS_ESTIMATE")
        self.assertIn("경계", values[10]["height_source"]["match"]["reason"])
        self.assertEqual(summary["ledger_ambiguous_count"], 1)

    def test_duplicate_ledger_pk_is_rejected_even_when_address_is_unique(self):
        values, _ = self.prepare([row(pk="same"), row(pk="same", address="광주광역시 동구 백서로224번길 2-1")])
        self.assertEqual(values[10]["height_source"]["match"]["status"], "REJECTED_IDENTIFIER")

    def test_no_ledger_keeps_gis_estimate_and_normalization_caveat(self):
        values, summary = prepare_heights([building(floor=1)], [building(floor=1)], [], None)
        self.assertEqual(values[10]["height_m"], 3.3)
        self.assertIn("보정", values[10]["height_source"]["source_note"])
        self.assertFalse(summary["ledger_supplied"])
        self.assertEqual(summary["gis_floor_estimate_count"], 1)

    def test_address_normalization_preserves_main_and_sub_numbers(self):
        self.assertEqual(normalize_address("  광주광역시  동구 백서로224번길 2-1 (동명동) "), "광주광역시 동구 백서로224번길 2-1")
        self.assertNotEqual(normalize_address(row()["도로명대지위치"]), normalize_address("광주광역시 동구 백서로224번길 2-1"))

    def test_csv_missing_required_columns_fails_instead_of_silent_estimates(self):
        with patch.object(Path, "read_bytes", return_value=b"name,height\nA,8\n"):
            with self.assertRaisesRegex(ValueError, "missing columns"):
                load_ledger(Path("synthetic.csv"))


if __name__ == "__main__":
    unittest.main()
