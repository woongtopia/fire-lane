"""Geometry/unit tests plus a read-only check of the real local GIS extract."""

import copy
import json
import unittest
from pathlib import Path
from unittest.mock import patch

import build_scene as builder
from shapely.geometry import LineString, MultiPolygon, Point, Polygon, box


class InputValidationTests(unittest.TestCase):
    def setUp(self):
        self.path = Path("synthetic-input.geojson")
        self.feature = {
            "type": "Feature", "properties": {"seg_uid": "test-road", "value": None},
            "geometry": {"type": "LineString", "coordinates": [[126.9, 35.1], [126.91, 35.11]]},
        }

    def load(self, features=None, **extra):
        collection = {"type": "FeatureCollection", "features": features or [self.feature], **extra}
        with patch.object(Path, "read_text", return_value=json.dumps(collection)):
            return builder.load_features(self.path, {"LineString"}, "seg_uid")

    def test_wgs84_default_and_null_property_are_preserved(self):
        self.assertIsNone(self.load()[0][1]["properties"]["value"])

    def test_wrong_declared_crs_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "CRS"):
            self.load(crs={"type": "name", "properties": {"name": "EPSG:3857"}})

    def test_missing_and_duplicate_source_ids_are_rejected(self):
        broken = copy.deepcopy(self.feature)
        del broken["properties"]["seg_uid"]
        with self.assertRaisesRegex(ValueError, "seg_uid"):
            self.load([broken])
        with self.assertRaisesRegex(ValueError, "duplicate"):
            self.load([self.feature, self.feature])

    def test_nonfinite_out_of_range_and_three_dimensional_coordinates_fail(self):
        for point in ([float("nan"), 35], [200000, 283000], [126, 35, 20], [True, 35]):
            with self.subTest(point=point), self.assertRaises(ValueError):
                broken = copy.deepcopy(self.feature)
                broken["geometry"]["coordinates"][0] = point
                self.load([broken])

    def test_empty_and_invalid_topology_fail_without_repair(self):
        for coords in ([], [[126.9, 35.1], [126.9, 35.1]]):
            with self.subTest(coords=coords), self.assertRaises(ValueError):
                broken = copy.deepcopy(self.feature)
                broken["geometry"]["coordinates"] = coords
                self.load([broken])


class MetricGeometryTests(unittest.TestCase):
    def test_epsg5186_control_point_and_round_trip(self):
        # Korea 2000 / Central Belt 2010: origin 127E,38N; false E/N 200000/600000.
        east, north = builder.FORWARD.transform(127, 38)
        self.assertAlmostEqual(east, 200000, places=6)
        self.assertAlmostEqual(north, 600000, places=6)
        projected = builder.FORWARD.transform(*builder.ORIGIN_LONLAT)
        returned = builder.INVERSE.transform(*projected)
        self.assertAlmostEqual(returned[0], builder.ORIGIN_LONLAT[0], places=9)
        self.assertAlmostEqual(returned[1], builder.ORIGIN_LONLAT[1], places=9)
        self.assertEqual(builder.local_pair(projected, projected), [0, 0])

    def test_published_metric_origin_agrees_with_projection_within_one_micrometre(self):
        projected = builder.FORWARD.transform(*builder.ORIGIN_LONLAT)
        self.assertEqual(tuple(builder.ORIGIN_METRIC), (193319.86059711163, 283487.9611762134))
        for actual, expected in zip(projected, builder.ORIGIN_METRIC, strict=True):
            self.assertAlmostEqual(actual, expected, delta=1e-6)

    def test_multipolygon_and_holes_survive_serialization(self):
        origin = (100, 200)
        polygon = Polygon(
            [(100, 200), (110, 200), (110, 210), (100, 210), (100, 200)],
            [[(102, 202), (102, 204), (104, 204), (104, 202), (102, 202)]],
        )
        other = box(120, 200, 125, 205)
        parts = builder.polygon_parts(MultiPolygon([polygon, other]), origin)
        self.assertEqual(len(parts), 2)
        self.assertEqual(len(parts[0]), 2)
        self.assertEqual(parts[0][0][0], [0, 0])
        reconstructed = MultiPolygon([Polygon(rings[0], rings[1:]) for rings in parts])
        self.assertAlmostEqual(reconstructed.area, 121)
        self.assertEqual(parts[0][1][0], parts[0][1][-1])

    def test_selection_uses_footprint_distance_not_bbox_or_centroid(self):
        route = LineString([(0, 0), (10, 10)])
        close = (0, {}, box(4, 4, 5, 5))
        bbox_only = (1, {}, box(0, 9, 1, 10))
        touching_but_far_centroid = (2, {}, box(9, 9, 50, 50))
        chosen = builder.select_buildings([close, bbox_only, touching_but_far_centroid], route, 1)
        self.assertEqual([entry[0] for entry in chosen], [0, 2])

    def test_context_clip_retains_only_real_centerline_inside_buffer(self):
        route = LineString([(0, 0), (0, 10)])
        context = LineString([(-20, 5), (20, 5)])
        clipped = builder.line_parts(context.intersection(route.buffer(2)))
        self.assertEqual(len(clipped), 1)
        self.assertEqual(list(clipped[0].coords), [(-2, 5), (2, 5)])


class WidthDisplayTests(unittest.TestCase):
    def display(self, properties, geometry=None):
        return builder.make_width_display(properties, geometry if geometry is not None else LineString([(0, 0), (10, 0)]), (0, 0))

    def geometry(self, display):
        return MultiPolygon([Polygon(rings[0], rings[1:]) for rings in display["polygons"]])

    def test_four_metre_straight_band_has_correct_area_offsets_and_flat_ends(self):
        props = {"width_min_m": 4, "width_max_m": 52, "width_src": "ngii1k", "width_verified": False}
        before = copy.deepcopy(props)
        display = self.display(props)
        band = self.geometry(display)
        self.assertEqual(band.bounds, (0, -2, 10, 2))
        self.assertEqual(band.area, 40)
        self.assertEqual(display["status"], "GIS_DERIVED_MIN_WIDTH")
        self.assertEqual(display["width_m"], 4)
        self.assertIs(display["field_verified"], False)
        self.assertEqual(props, before)

    def test_bent_band_is_valid_and_preserves_width_away_from_join(self):
        line = LineString([(0, 0), (10, 0), (10, 10)])
        band = self.geometry(self.display({"width_min_m": 4, "width_src": "ngii1k"}, line))
        self.assertTrue(band.is_valid)
        self.assertGreater(band.area, 0)
        self.assertEqual(band.intersection(LineString([(5, -5), (5, 5)])).length, 4)
        self.assertEqual(band.intersection(LineString([(5, 5), (15, 5)])).length, 4)
        self.assertFalse(band.covers(Point(11.5, -1.5)))  # bevel cuts the outer corner

    def test_field_measurement_preserves_source_width_verification_and_missing_width(self):
        props = {"seg_uid": "DM-193292-283547-YR44", "width_min_m": 4.47, "width_max_m": 5.71,
                 "width_src": "field", "width_verified": True, "width_cov": None}
        original = copy.deepcopy(props)
        road = builder.make_road({"properties": props}, LineString([(0, 0), (10, 0)]), (0, 0), False)
        display = road["width_display"]
        self.assertEqual(display["status"], "GIS_DERIVED_MIN_WIDTH")
        self.assertEqual(display["width_m"], 4.47)
        self.assertEqual(display["source"], "field")
        self.assertIs(display["field_verified"], True)
        self.assertAlmostEqual(self.geometry(display).area, 44.7)
        self.assertEqual(road["source_properties"], original)
        self.assertEqual(props, original)
        missing = self.display({**props, "width_min_m": None})
        self.assertEqual(missing["status"], "MISSING_WIDTH")
        self.assertIsNone(missing["width_m"])
        self.assertEqual(missing["polygons"], [])

    def test_missing_or_invalid_width_never_falls_back_to_maximum(self):
        for value in (None, 0, -1, float("nan"), float("inf"), "4", False):
            with self.subTest(value=value):
                display = self.display({"width_min_m": value, "width_max_m": 52, "width_src": "ngii1k"})
                self.assertEqual(display["status"], "MISSING_WIDTH" if value is None else "INVALID_WIDTH")
                self.assertIsNone(display["width_m"])
                self.assertEqual(display["polygons"], [])
        absent = self.display({"width_max_m": 52, "width_src": "ngii1k"})
        self.assertEqual(absent["status"], "MISSING_WIDTH")
        self.assertEqual(absent["polygons"], [])

    def test_missing_source_cannot_create_band_and_unknown_verification_stays_null(self):
        for source in (None, "", "   ", False, 1, "unrecognised"):
            with self.subTest(source=source):
                display = self.display({"width_min_m": 4, "width_src": source})
                self.assertEqual(display["status"], "MISSING_SOURCE")
                self.assertIsNone(display["width_m"])
                self.assertIsNone(display["field_verified"])
                self.assertEqual(display["polygons"], [])
        for verified in (True, False, None):
            display = self.display({"width_min_m": 4, "width_src": "ngii1k", "width_verified": verified})
            self.assertIs(display["field_verified"], verified)

    def test_maximum_only_checks_consistency_and_never_supplies_display_width(self):
        for maximum in (0, -1, 3, float("nan"), float("inf"), "8", False):
            with self.subTest(maximum=maximum):
                display = self.display({"width_min_m": 4, "width_max_m": maximum, "width_src": "ngii1k"})
                self.assertEqual(display["status"], "INVALID_WIDTH")
                self.assertIsNone(display["width_m"])
                self.assertEqual(display["polygons"], [])
        for maximum in (None, 4, 52):
            with self.subTest(maximum=maximum):
                display = self.display({"width_min_m": 4, "width_max_m": maximum, "width_src": "ngii1k"})
                self.assertEqual(display["status"], "GIS_DERIVED_MIN_WIDTH")
                self.assertEqual(display["width_m"], 4)

    def test_context_band_keeps_supplied_clipped_centerline_and_properties(self):
        props = {"seg_uid": "context-road", "width_min_m": 4, "width_src": "ngii1k"}
        feature = {"properties": props}
        clipped_line = LineString([(100, 200), (103, 204), (103, 210)])
        original_points = list(clipped_line.coords)
        original_properties = copy.deepcopy(props)
        road = builder.make_road(feature, clipped_line, (100, 200), False)
        self.assertEqual(road["points"], [[0, 0], [3, 4], [3, 10]])
        self.assertEqual(list(clipped_line.coords), original_points)
        self.assertEqual(props, original_properties)
        self.assertEqual(road["source_properties"], original_properties)
        self.assertEqual(road["geometry_status"], "clipped_context_centerline")
        self.assertEqual(road["width_display"]["width_m"], 4)
        self.assertTrue(road["width_display"]["polygons"])


# 동계천로 context road with no GIS width (n_sample 0). Identified by seg_uid because the
# seg_id row number changes with every road-network regeneration.
MISSING_WIDTH_CONTEXT_UID = "DM-193321-283644-JFYG"


class RealLocalInputsTests(unittest.TestCase):
    def test_real_extract_ids_estimated_heights_geometry_and_source_immutability(self):
        # Uses repository GIS files read-only; this is separate from synthetic geometry tests.
        paths = {key: builder.REPO / name for key, name in builder.INPUTS.items()}
        before = {key: builder.sha256(path) for key, path in paths.items()}
        scene = builder.build_scene()
        self.assertEqual(scene["frame"]["origin"], list(builder.ORIGIN_METRIC))
        self.assertEqual(before, {key: builder.sha256(path) for key, path in paths.items()})
        self.assertEqual(scene["selection"]["road_ids"], list(builder.SELECTED_IDS))
        selected = [road for road in scene["roads"] if road["selected"]]
        self.assertEqual([road["id"] for road in selected], list(builder.SELECTED_IDS))
        self.assertEqual([road["source_id"] for road in selected], list(builder.SELECTED_IDS))
        source_roads = {feature["properties"]["seg_uid"]: feature for feature in json.loads(paths["roads"].read_text(encoding="utf-8"))["features"]}
        # seg_id is a row number that shifts whenever the road network is regenerated, so it is
        # checked against the source row of the same seg_uid instead of a fixed value.
        self.assertEqual([road["seg_id"] for road in selected], [source_roads[uid]["properties"]["seg_id"] for uid in builder.SELECTED_IDS])
        self.assertEqual([road["width_display"]["width_m"] for road in selected], [5.21, 5.08, 6.77])
        self.assertEqual(len(scene["roads"]), 24)
        for road in scene["roads"]:
            original = source_roads[road["source_id"]]
            self.assertEqual(road["source_properties"], original["properties"])
            if road["selected"]:
                self.assertEqual(road["points"], [builder.local_pair(builder.FORWARD.transform(*point), scene["frame"]["origin"]) for point in original["geometry"]["coordinates"]])
            display = road["width_display"]
            self.assertEqual(display["width_m"], original["properties"]["width_min_m"])
            self.assertEqual(display["source"], original["properties"]["width_src"])
            self.assertIs(display["field_verified"], original["properties"]["width_verified"])
            if original["properties"]["width_min_m"] is None:
                self.assertEqual(display["status"], "MISSING_WIDTH")
                self.assertEqual(display["polygons"], [])
                self.assertTrue(display["reason"])
                continue
            self.assertEqual(display["status"], "GIS_DERIVED_MIN_WIDTH")
            band = MultiPolygon([Polygon(rings[0], rings[1:]) for rings in display["polygons"]])
            self.assertTrue(band.is_valid)
            self.assertGreater(band.area, 0)
            self.assertTrue(box(*scene["bounds"]).covers(band))
        missing_context = next(road for road in scene["roads"] if road["source_id"] == MISSING_WIDTH_CONTEXT_UID)
        self.assertFalse(missing_context["selected"])
        self.assertEqual(missing_context["width_display"]["status"], "MISSING_WIDTH")
        self.assertIsNone(missing_context["width_display"]["width_m"])
        self.assertEqual(missing_context["width_display"]["polygons"], [])
        self.assertEqual(missing_context["source_properties"]["n_sample"], 0)
        self.assertIsNone(missing_context["source_properties"]["width_max_m"])
        self.assertIsNone(missing_context["source_properties"]["width_src"])
        self.assertEqual(missing_context["source_properties"]["unknown_reason"], "width")
        missing_label = missing_context["seg_id"] or missing_context["source_id"]
        self.assertFalse(any(missing_label in warning and "49.87" in warning for warning in scene["warnings"]))
        self.assertAlmostEqual(scene["selection"]["route_length_m"], 198.472, places=3)
        self.assertTrue(scene["buildings"])
        self.assertTrue(all(item["height_m"] > 0 for item in scene["buildings"]))
        self.assertTrue(all(item["height_status"] == "GIS_FLOORS_ESTIMATE" for item in scene["buildings"]))
        self.assertEqual(scene["height_summary"]["gis_floor_estimate_count"], 78)
        self.assertFalse(scene["height_summary"]["ledger_supplied"])
        self.assertTrue(all(item["distance_to_route_m"] <= 30.001 for item in scene["buildings"]))
        building_ids = {item["source_id"] for item in scene["buildings"]}
        self.assertTrue({5108, 1587, 13639, 13655} <= building_ids)
        for source in scene["sources"]:
            self.assertEqual(source["sha256"], before[source["role"]])
        source_buildings = json.loads(paths["buildings"].read_text(encoding="utf-8"))["features"]
        for item in scene["buildings"]:
            original = source_buildings[item["source_feature_index"]]
            self.assertEqual(item["source_properties"], original["properties"])
            original_polygons = original["geometry"]["coordinates"]
            if original["geometry"]["type"] == "Polygon":
                original_polygons = [original_polygons]
            self.assertEqual([len(p) for p in item["polygons"]], [len(p) for p in original_polygons])
            self.assertEqual([[len(r) for r in p] for p in item["polygons"]], [[len(r) for r in p] for p in original_polygons])
        route = LineString([point for road in selected for point in road["points"]])
        for road in scene["roads"]:
            if not road["selected"]:
                self.assertLessEqual(max(Point(point).distance(route) for point in road["points"]), 40.002)


if __name__ == "__main__":
    unittest.main()
