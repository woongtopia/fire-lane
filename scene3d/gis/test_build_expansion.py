"""Scope selection, immutable inputs and classified heights for the area expansion."""

import copy
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import build_expansion as builder
from build_scene import local_pair, make_width_display
from shapely.affinity import translate
from shapely.geometry import LineString, MultiPolygon, Polygon, box
from shapely.ops import transform

# Real-data roads are identified by seg_uid: the seg_id row number shifts whenever the road
# network is regenerated, so it must not be pinned in assertions.
MISSING_WIDTH_CONTEXT_UID = "DM-193321-283644-JFYG"  # 동계천로 context road, width_min_m None


class ScopeSelectionTests(unittest.TestCase):
    def setUp(self):
        self.scope = {
            "version": 1, "label": "Synthetic test scope", "source_crs": "EPSG:4326", "metric_crs": "EPSG:5186",
            "geometry": {"type": "Polygon", "coordinates": [[[126.9, 35.1], [126.901, 35.1],
                           [126.901, 35.101], [126.9, 35.101], [126.9, 35.1]]]}, "display_buffer_m": 20,
        }

    def load(self, scope):
        with patch.object(Path, "read_text", return_value=json.dumps(scope)):
            return builder.load_scope(Path("synthetic-scope.json"))

    def test_scope_projects_and_buffers_in_metres(self):
        _, buffered = self.load(self.scope)
        raw = copy.deepcopy(self.scope)
        raw["display_buffer_m"] = 0
        _, plain = self.load(raw)
        self.assertGreater(buffered.area, plain.area)
        self.assertAlmostEqual(buffered.bounds[0], plain.bounds[0] - 20, places=4)

    def test_explicit_full_mode_keeps_polygon_contract_and_unknown_modes_fail(self):
        full = {**copy.deepcopy(self.scope), "selection_mode": "all_available_gis"}
        _, original = self.load(self.scope)
        declared, area = self.load(full)
        self.assertEqual(declared["selection_mode"], "all_available_gis")
        self.assertTrue(area.equals_exact(original, 0))
        for mode in ("unknown", None, True, [], {}):
            with self.subTest(mode=mode), self.assertRaisesRegex(ValueError, "selection mode"):
                self.load({**self.scope, "selection_mode": mode})

    def test_full_mode_source_identity_counts_and_complete_envelope_are_required(self):
        roads = [(0, {"properties": {"seg_uid": "r"}}, LineString([(1, 1), (9, 9)]))]
        buildings = [(0, {"properties": {"BUL_MAN_NO": 1}}, box(2, 2, 3, 3))]
        sources = {"roads": roads, "buildings": buildings}
        hashes = {"roads": "a" * 64, "buildings": "b" * 64}
        scope = {"full_source_extents": [
            {"role": role, "path": builder.INPUTS[role], "sha256": hashes[role], "feature_count": 1}
            for role in sources
        ]}
        before = copy.deepcopy(scope)
        builder.validate_full_source_extents(scope, sources, hashes, box(0, 0, 10, 10))
        self.assertEqual(scope, before)
        variants = [None, [], [scope["full_source_extents"][0]]]
        for field, value in (("role", "roads"), ("role", "poi"), ("role", []), ("path", "wrong.json"),
                             ("sha256", "c" * 64), ("feature_count", 2), ("feature_count", True)):
            entries = copy.deepcopy(scope["full_source_extents"])
            entries[1][field] = value
            variants.append(entries)
        for entries in variants:
            with self.subTest(entries=entries), self.assertRaises(ValueError):
                builder.validate_full_source_extents({"full_source_extents": entries}, sources, hashes, box(0, 0, 10, 10))
        with self.assertRaisesRegex(ValueError, "does not cover every roads"):
            builder.validate_full_source_extents(scope, sources, hashes, box(0, 0, 5, 5))

    def test_wrong_crs_unclosed_invalid_or_nonfinite_scope_fails(self):
        cases = []
        wrong_crs = copy.deepcopy(self.scope)
        wrong_crs["source_crs"] = "EPSG:3857"
        cases.append(wrong_crs)
        unclosed = copy.deepcopy(self.scope)
        unclosed["geometry"]["coordinates"][0].pop()
        cases.append(unclosed)
        invalid = copy.deepcopy(self.scope)
        invalid["geometry"]["coordinates"][0] = [[126.9, 35.1], [126.901, 35.101], [126.9, 35.101], [126.901, 35.1], [126.9, 35.1]]
        cases.append(invalid)
        nonfinite = copy.deepcopy(self.scope)
        nonfinite["geometry"]["coordinates"][0][1][0] = float("nan")
        cases.append(nonfinite)
        for value in (-1, 101, True, None, float("inf")):
            invalid_buffer = copy.deepcopy(self.scope)
            invalid_buffer["display_buffer_m"] = value
            cases.append(invalid_buffer)
        for scope in cases:
            with self.subTest(scope=scope), self.assertRaises(ValueError):
                self.load(scope)

    def test_boundary_building_retains_whole_footprint_and_holes(self):
        boundary_building = box(9, 3, 18, 6).difference(box(12, 4, 13, 5))
        entries = [(0, {"properties": {"id": 1}}, boundary_building),
                   (1, {"properties": {"id": 2}}, box(20, 20, 21, 21)),
                   (2, {"properties": {"id": 3}}, box(30, 30, 31, 31))]
        selected = builder.select_intersections(entries, box(0, 0, 10, 10), "id", [3])
        self.assertEqual([entry[0] for entry in selected], [0, 2])
        self.assertIs(selected[0][2], boundary_building)
        self.assertEqual(selected[0][2].bounds, (9, 3, 18, 6))
        self.assertEqual(len(selected[0][2].interiors), 1)

    def test_crossing_road_retains_endpoints_and_unrelated_road_is_excluded(self):
        road = LineString([(-20, 5), (30, 5)])
        entries = [(0, {"properties": {"id": "crossing"}}, road),
                   (1, {"properties": {"id": "outside"}}, LineString([(20, 20), (30, 20)]))]
        selected = builder.select_intersections(entries, box(0, 0, 10, 10), "id")
        self.assertEqual(len(selected), 1)
        self.assertEqual(list(selected[0][2].coords), [(-20, 5), (30, 5)])
        with self.assertRaisesRegex(ValueError, "absent"):
            builder.select_intersections(entries, box(0, 0, 10, 10), "id", ["missing"])

    def test_equal_serialized_neighbours_are_removed_without_hiding_degenerate_rings(self):
        # Building 31215 and two width bands contained consecutive equal points;
        # the vehicle trial contract rejects those even though Shapely accepts them.
        polygons = [[[[0, 0], [0, 0], [4, 0], [4, 4], [4, 4], [0, 4], [0, 0]]]]
        before = copy.deepcopy(polygons)
        result = builder.distinct_display_polygons(polygons, "synthetic building")
        self.assertEqual(result, [[[[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]]]])
        self.assertEqual(polygons, before)
        self.assertEqual(builder.distinct_display_points([[0, 0], [0, 0], [2, 3]], "road"), [[0, 0], [2, 3]])
        with self.assertRaisesRegex(ValueError, "degenerated"):
            builder.distinct_display_polygons([[[[0, 0], [0, 0], [1, 0], [0, 0]]]], "collapsed building")


class RealExpansionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.paths = [builder.REPO / path for path in (*builder.INPUTS.values(), builder.BASE_PATH,
                     builder.SCOPE_PATH, builder.LEDGER_PATH, "web/data/segments.geojson", "scene3d/cctv/generated/cameras.json")]
        cls.before = {path: builder.sha256(path) for path in cls.paths}
        cls.base = json.loads((builder.REPO / builder.BASE_PATH).read_text(encoding="utf-8"))
        cls.scene = builder.build_expansion()

    def test_base_sources_cameras_and_scope_bytes_are_unchanged(self):
        self.assertEqual(self.before, {path: builder.sha256(path) for path in self.paths})
        self.assertEqual(self.scene["base_site_sha256"], self.before[builder.REPO / builder.BASE_PATH])
        self.assertEqual(self.scene["frame"], self.base["frame"])
        source_by_role = {source["role"]: source for source in self.scene["sources"]}
        for source in self.base["sources"]:
            self.assertEqual(source_by_role[source["role"]]["path"], source["path"])
            self.assertEqual(source_by_role[source["role"]]["sha256"], source["sha256"])

    def test_existing_buildings_and_selected_roads_are_preserved_exactly(self):
        buildings = {item["source_id"]: item for item in self.scene["buildings"]}
        for original in self.base["buildings"]:
            self.assertEqual(buildings[original["source_id"]], original)
        roads = {item["source_id"]: item for item in self.scene["roads"]}
        for original in self.base["roads"]:
            self.assertIn(original["source_id"], roads)
            if original["selected"]:
                self.assertEqual(roads[original["source_id"]], original)
        self.assertGreater(len(buildings), len(self.base["buildings"]))
        self.assertGreater(len(roads), len(self.base["roads"]))
        self.assertEqual(len(buildings), len(self.scene["buildings"]))
        self.assertEqual(len(roads), len(self.scene["roads"]))

    def test_full_inputs_are_included_one_to_one_and_width_nulls_are_preserved(self):
        source_roads = builder.load_features(builder.REPO / builder.INPUTS["roads"], {"LineString"}, "seg_uid")
        source_buildings = builder.load_features(builder.REPO / builder.INPUTS["buildings"], {"Polygon", "MultiPolygon"}, "BUL_MAN_NO")
        self.assertEqual(self.scene["selection"]["selection_mode"], "all_available_gis")
        self.assertEqual(len(self.scene["roads"]), len(source_roads))
        self.assertEqual(len(self.scene["buildings"]), len(source_buildings))
        roads = {road["source_id"]: road for road in self.scene["roads"]}
        buildings = {building["source_id"]: building for building in self.scene["buildings"]}
        self.assertEqual(set(roads), {feature["properties"]["seg_uid"] for _, feature, _ in source_roads})
        self.assertEqual(set(buildings), {feature["properties"]["BUL_MAN_NO"] for _, feature, _ in source_buildings})
        self.assertEqual(len(roads), len(source_roads))
        self.assertEqual(len(buildings), len(source_buildings))
        missing_width = 0
        for _, feature, geometry in source_roads:
            props = feature["properties"]
            road = roads[props["seg_uid"]]
            self.assertEqual(road["source_properties"], props)
            expected = builder.distinct_display_points(
                [local_pair(p, self.scene["frame"]["origin"]) for p in geometry.coords], "source road")
            self.assertEqual(road["points"], expected)
            if props["width_min_m"] is None:
                missing_width += 1
                self.assertEqual(road["width_display"]["status"], "MISSING_WIDTH")
                self.assertIsNone(road["width_display"]["width_m"])
                self.assertEqual(road["width_display"]["polygons"], [])
            else:
                self.assertEqual(road["width_display"]["width_m"], props["width_min_m"])
                self.assertEqual(road["width_display"]["source"], props["width_src"])
        self.assertEqual(missing_width, 22)
        missing_context = next(road for road in self.scene["roads"] if road["source_id"] == MISSING_WIDTH_CONTEXT_UID)
        self.assertEqual(missing_context["width_display"]["status"], "MISSING_WIDTH")
        self.assertEqual(missing_context["width_display"]["polygons"], [])
        for _, feature, geometry in source_buildings:
            props = feature["properties"]
            self.assertEqual(buildings[props["BUL_MAN_NO"]]["source_properties"], props)
            self.assertEqual(buildings[props["BUL_MAN_NO"]]["polygons"], builder.distinct_display_polygons(
                builder.polygon_parts(geometry, self.scene["frame"]["origin"]), "source building"))

    def test_dongmyeong_park_connector_has_sourced_surface_and_shared_junctions(self):
        connector = next(road for road in self.scene["roads"]
                         if road["source_id"] == "DM-192946-284089-X335")
        self.assertEqual(connector["width_display"]["width_m"], 7.2)
        self.assertEqual(connector["source_properties"]["length_m"], 49.0)
        self.assertFalse(connector["width_display"]["field_verified"])
        self.assertTrue(connector["width_display"]["polygons"])
        # The restored source connects to roads at both ends and at an internal
        # junction. Do not bridge missing GIS geometry with an invented segment.
        others = {tuple(point) for road in self.scene["roads"]
                  if road["source_id"] != connector["source_id"] for point in road["points"]}
        self.assertIn(tuple(connector["points"][0]), others)
        self.assertIn(tuple(connector["points"][-1]), others)
        self.assertTrue(any(tuple(point) in others for point in connector["points"][1:-1]))
        mansion = next(building for building in self.scene["buildings"]
                       if building["source_id"] == 4314)
        self.assertEqual(mansion["name"], "동명파크맨션")
        mansion_west = min(point[0] for polygon in mansion["polygons"] for point in polygon[0])
        self.assertLess(max(point[0] for point in connector["points"]), mansion_west)

    def test_valid_width_band_precision_is_preserved_only_when_mm_rounding_breaks_topology(self):
        # Historical DM-194272-283897-0OQO from 6d3d904: the 2026-10-19 GIS
        # endpoint update removes this degeneracy. Keep its original coordinates
        # as a regression fixture, not as a requirement on the current GIS.
        geometry = transform(builder.FORWARD.transform, LineString([
            [126.93682501194726, 35.151319504749665],
            [126.93714194542376, 35.1514403356722],
            [126.93739199474899, 35.151614736113444],
            [126.9373960311734, 35.151617550475095],
            [126.93739603157985, 35.15161755075866],
        ]))
        origin = self.scene["frame"]["origin"]
        rounded = make_width_display({"width_min_m": 5.23, "width_src": "ngii1k"}, geometry, origin)
        before = copy.deepcopy(rounded)
        with self.assertRaises(ValueError):
            builder.distinct_display_polygons(rounded["polygons"], "1mm width band")
        serialized = builder.serialize_width_display(rounded, geometry, origin, "precise width band")
        self.assertEqual(rounded, before)
        self.assertEqual(serialized["width_m"], 5.23)
        self.assertIsNone(serialized["coordinate_serialization"]["rounding_m"])
        raw_band = geometry.buffer(5.23 / 2, cap_style="flat", join_style="bevel")
        expected = translate(raw_band, xoff=-origin[0], yoff=-origin[1])
        actual = MultiPolygon([Polygon(rings[0], rings[1:]) for rings in serialized["polygons"]])
        self.assertTrue(expected.is_valid)
        self.assertTrue(actual.is_valid)
        self.assertTrue(actual.equals(expected))

    def test_registered_values_and_floor_estimates_are_separate_and_null_properties_survive(self):
        registered = estimated = unknown = 0
        for building in self.scene["buildings"]:
            source, status = building["height_source"], building["height_status"]
            if status == "REGISTERED_HEIGHT":
                registered += 1
                self.assertEqual(building["height_m"], float(source["source_value"]))
                self.assertEqual(source["match"]["status"], "MATCHED")
            elif status in {"LEDGER_FLOORS_ESTIMATE", "GIS_FLOORS_ESTIMATE"}:
                estimated += 1
                self.assertEqual(building["height_m"], round(source["floors"] * 3.3, 3))
            else:
                unknown += 1
                self.assertEqual(status, "UNKNOWN_HEIGHT")
                self.assertIsNone(building["height_m"])
        self.assertGreater(registered, 0)
        self.assertGreater(estimated, 0)
        self.assertEqual(self.scene["height_summary"]["registered_height_count"], registered)
        self.assertEqual(self.scene["height_summary"]["estimated_count"], estimated)
        self.assertEqual(self.scene["height_summary"]["unknown_height_count"], unknown)
        self.assertTrue(any(any(value is None for value in road["source_properties"].values()) for road in self.scene["roads"]))

    def test_output_is_deterministic(self):
        self.assertEqual(json.dumps(self.scene, ensure_ascii=False, separators=(",", ":")),
                         json.dumps(builder.build_expansion(), ensure_ascii=False, separators=(",", ":")))

    def test_changed_source_hash_during_build_is_rejected(self):
        actual_sha = builder.sha256
        reads = 0

        def changed_hash(path):
            nonlocal reads
            if path == builder.REPO / builder.INPUTS["buildings"]:
                reads += 1
                if reads > 1:
                    return "0" * 64
            return actual_sha(path)

        with patch.object(builder, "sha256", side_effect=changed_hash):
            with self.assertRaisesRegex(RuntimeError, "input changed"):
                builder.build_expansion()


class AtomicOutputTests(unittest.TestCase):
    def test_failed_build_and_failed_replace_keep_previous_output(self):
        with tempfile.TemporaryDirectory(prefix="firelane-expansion-test-") as folder:
            output = Path(folder) / "expansion.json"
            output.write_bytes(b"previous valid output")
            for failing_build in (True, False):
                with self.subTest(failing_build=failing_build), patch.object(builder, "OUTPUT", output), patch.object(sys, "argv", ["build_expansion.py"]):
                    if failing_build:
                        with patch.object(builder, "build_expansion", side_effect=ValueError("synthetic invalid source")):
                            with self.assertRaises(ValueError):
                                builder.main()
                    else:
                        with patch.object(builder, "build_expansion", return_value={"roads": [], "buildings": []}), patch.object(builder.os, "replace", side_effect=OSError("synthetic replacement failure")):
                            with self.assertRaises(OSError):
                                builder.main()
                    self.assertEqual(output.read_bytes(), b"previous valid output")
                    self.assertEqual(list(Path(folder).iterdir()), [output])


if __name__ == "__main__":
    unittest.main()
