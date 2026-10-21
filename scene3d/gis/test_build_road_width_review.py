"""Regress GCTV 14 provisional widths/connections without changing source GIS."""

import copy
import hashlib
import io
import json
import math
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

import build_road_width_review as builder
from pyproj import Transformer
from shapely.geometry import LineString, Point, Polygon, shape
from shapely.ops import transform, unary_union


class RoadWidthReviewTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        required = [builder.MANIFEST_PATH, builder.EXPANSION_PATH,
                    builder.REPO / "scene3d/gis/generated/site.json"]
        if any(not path.exists() for path in required):
            raise unittest.SkipTest("The actual local GCTV 14 review/source fixtures are unavailable")
        cls.manifest_bytes = builder.MANIFEST_PATH.read_bytes()
        cls.manifest = json.loads(cls.manifest_bytes)
        cls.expansion = json.loads(builder.EXPANSION_PATH.read_text(encoding="utf-8"))

    def test_width_and_west_edge_for_both_line_directions(self):
        # An oblique straight road makes the assertions independent of an X-only
        # translation. Its normal points west; projected limits measure true width.
        norm = math.hypot(6, 20)
        normal = (-20 / norm, 6 / norm)
        reference_polygons = {}
        for reverse in (False, True):
            road = {"id": "synthetic-straight", "expected_points": [[0, 0], [6, 20]],
                    "expected_width_display": {"width_m": 2}, "proposed_width_m": 9.75}
            if reverse:
                road["expected_points"].reverse()
            for side, expected_limits, expected_offset in (
                ("symmetric", (-4.875, 4.875), 0),
                ("east_preserve_west", (-8.75, 1), 3.875),
            ):
                with self.subTest(reverse=reverse, side=side):
                    points, _, band, offset = builder.display_geometry(road, side)
                    projected = [x * normal[0] + y * normal[1] for x, y in band.exterior.coords]
                    self.assertAlmostEqual(min(projected), expected_limits[0], delta=0.002)
                    self.assertAlmostEqual(max(projected), expected_limits[1], delta=0.002)
                    self.assertAlmostEqual(max(projected) - min(projected), 9.75, delta=0.002)
                    self.assertEqual(offset, expected_offset)
                    self.assertLess(math.dist(points[0], road["expected_points"][0]),
                                    math.dist(points[-1], road["expected_points"][0]))
                    if reverse:
                        self.assertLess(band.symmetric_difference(reference_polygons[side]).area, 0.001)
                    else:
                        reference_polygons[side] = band

    def test_actual_adjustment_does_not_add_building_collisions(self):
        site = json.loads((builder.REPO / "scene3d/gis/generated/site.json").read_text(encoding="utf-8"))
        buildings = {b["id"]: b for b in [*site["buildings"], *self.expansion["buildings"]]}
        self.assertEqual(len(buildings), 5738)
        expected_hits = {"DM-193450-283667-JFYG": set(), "DM-193454-283710-367J": {"building:24116"}}
        for road in self.manifest["roads"]:
            if road.get("review_kind", "width") != "width":
                continue
            with self.subTest(road=road["source_id"]):
                # Retain the independent two-road width-only regression. The
                # final joined geometry is checked separately below.
                width_only = copy.deepcopy(road)
                width_only.pop("display_join", None)
                _, _, proposed, _ = builder.display_geometry(width_only, "east_preserve_west")
                original = unary_union([Polygon(p[0], p[1:]) for p in road["expected_width_display"]["polygons"]])
                hits = set()
                old_total = new_total = added_total = 0
                for building in buildings.values():
                    footprint = unary_union([Polygon(p[0], p[1:]) for p in building["polygons"]])
                    old_area = original.intersection(footprint).area
                    new_area = proposed.intersection(footprint).area
                    old_total += old_area
                    new_total += new_area
                    added_total += proposed.difference(original).intersection(footprint).area
                    if new_area > 0.001:
                        hits.add(building["id"])
                self.assertEqual(hits, expected_hits[road["source_id"]])
                # Serialization to 1 mm creates negligible slivers. Existing GIS
                # overlap remains a known issue, not a newly introduced collision.
                self.assertLessEqual(new_total, old_total + 0.001)
                self.assertLess(added_total, 0.001)
                self.assertLess(new_total, 0.32)

    def test_final_three_road_connection_preserves_widths_and_neighbor_junctions(self):
        generated, _ = builder.build_review(self.manifest, self.expansion,
                                           hashlib.sha256(self.manifest_bytes).hexdigest())
        roads = {road["source_id"]: road for road in generated["roads"]}
        sources = {road["source_id"]: road for road in self.expansion["roads"]}
        # Stable source IDs keep the review tied to the same roads after GIS row renumbering.
        self.assertEqual(set(roads), {"DM-193450-283667-JFYG", "DM-193454-283710-367J", "DM-193453-283738-367J"})
        self.assertEqual([roads[key]["review_kind"] for key in ("DM-193450-283667-JFYG", "DM-193454-283710-367J", "DM-193453-283738-367J")],
                         ["width", "width", "connection"])
        self.assertEqual([roads[key]["proposed_width_m"] for key in ("DM-193450-283667-JFYG", "DM-193454-283710-367J", "DM-193453-283738-367J")],
                         [9.75, 9.75, 9.69])
        bands = {key: unary_union([Polygon(p[0], p[1:]) for p in road["polygons"]])
                 for key, road in roads.items()}
        for lower, upper in (("DM-193450-283667-JFYG", "DM-193454-283710-367J"), ("DM-193454-283710-367J", "DM-193453-283738-367J")):
            with self.subTest(lower=lower, upper=upper):
                self.assertEqual(roads[lower]["display_points"][-1], roads[upper]["display_points"][0])
                self.assertLessEqual(bands[lower].distance(bands[upper]), 0.001)
        connection = roads["DM-193453-283738-367J"]
        self.assertEqual(connection["display_points"][-1], sources["DM-193453-283738-367J"]["points"][-1])
        self.assertEqual(connection["expected_points"], sources["DM-193453-283738-367J"]["points"])
        self.assertEqual(connection["proposed_width_m"], sources["DM-193453-283738-367J"]["width_display"]["width_m"])
        self.assertGreater(connection["display_points"][0][0], connection["expected_points"][0][0])

        def angle(a, b, c, d):
            first = math.atan2(b[1] - a[1], b[0] - a[0])
            second = math.atan2(d[1] - c[1], d[0] - c[0])
            return abs(math.degrees(math.atan2(math.sin(second - first), math.cos(second - first))))

        lower = roads["DM-193454-283710-367J"]["display_points"]
        upper = connection["display_points"]
        original = connection["expected_points"]
        self.assertLess(angle(*lower[-2:], *upper[:2]), 3)
        self.assertLess(angle(*upper[-2:], *original[-2:]), 3)
        for i in range(1, len(upper) - 1):
            self.assertLess(angle(upper[i - 1], upper[i], upper[i], upper[i + 1]), 10)
        for neighbor in ("DM-193431-283721-367J", "DM-193450-283779-N84A", "DM-193433-283755-N84A"):
            with self.subTest(neighbor=neighbor):
                neighbor_band = unary_union([Polygon(p[0], p[1:])
                                             for p in sources[neighbor]["width_display"]["polygons"]])
                self.assertLessEqual(bands["DM-193453-283738-367J"].distance(neighbor_band), 0.001)

    def test_final_connection_does_not_create_building_intersections(self):
        generated, _ = builder.build_review(self.manifest, self.expansion,
                                           hashlib.sha256(self.manifest_bytes).hexdigest())
        site = json.loads((builder.REPO / "scene3d/gis/generated/site.json").read_text(encoding="utf-8"))
        footprints = {b["id"]: unary_union([Polygon(p[0], p[1:]) for p in b["polygons"]])
                      for b in [*site["buildings"], *self.expansion["buildings"]]}
        self.assertEqual(len(footprints), 5738)
        expected_hits = {"DM-193450-283667-JFYG": set(), "DM-193454-283710-367J": {"building:24116"}, "DM-193453-283738-367J": set()}
        for road in generated["roads"]:
            with self.subTest(road=road["source_id"]):
                proposed = unary_union([Polygon(p[0], p[1:]) for p in road["polygons"]])
                original = unary_union([Polygon(p[0], p[1:]) for p in road["expected_width_display"]["polygons"]])
                added = proposed.difference(original)
                hits, added_area, old_total, new_total = set(), 0, 0, 0
                for building_id, footprint in footprints.items():
                    area = proposed.intersection(footprint).area
                    if area > 0.001:
                        hits.add(building_id)
                    added_area += added.intersection(footprint).area
                    old_total += original.intersection(footprint).area
                    new_total += area
                self.assertEqual(hits, expected_hits[road["source_id"]])
                self.assertLess(added_area, 0.001)
                self.assertLessEqual(new_total, old_total + 0.001)
                self.assertLess(new_total, 0.32)

    def test_join_surface_covers_continuous_bevel_corner_without_a_notch(self):
        generated, _ = builder.build_review(self.manifest, self.expansion,
                                           hashlib.sha256(self.manifest_bytes).hexdigest())
        roads = {road["source_id"]: road for road in generated["roads"]}
        external = next(road for road in self.expansion["roads"] if road["source_id"] == "DM-193450-283779-N84A")
        roads["DM-193450-283779-N84A"] = {"display_points": external["points"],
                             "proposed_width_m": external["width_display"]["width_m"],
                             "polygons": external["width_display"]["polygons"]}
        for lower_id, upper_id in (("DM-193450-283667-JFYG", "DM-193454-283710-367J"), ("DM-193454-283710-367J", "DM-193453-283738-367J"),
                                   ("DM-193453-283738-367J", "DM-193450-283779-N84A")):
            with self.subTest(lower=lower_id, upper=upper_id):
                lower, upper = roads[lower_id], roads[upper_id]
                shared = lower["display_points"][-1]
                self.assertEqual(shared, upper["display_points"][0])
                width = min(lower["proposed_width_m"], upper["proposed_width_m"])
                # Sharing an endpoint or touching somewhere does not rule out
                # the triangular gap between differently angled flat end caps.
                # The continuous three-point line is an independent local road
                # surface oracle; the narrower width handles the 9.75/9.69 join.
                continuous = LineString([lower["display_points"][-2], shared,
                                         upper["display_points"][1]])
                expected_corner = continuous.buffer(width / 2, cap_style="flat", join_style="bevel")
                expected_corner = expected_corner.intersection(Point(shared).buffer(width))
                rendered = unary_union([Polygon(p[0], p[1:]) for road in (lower, upper)
                                        for p in road["polygons"]])
                self.assertLessEqual(expected_corner.difference(rendered).area, 0.003)

    def test_connection_cannot_change_gis_width_or_reference_unbuilt_roads(self):
        ids = {r["source_id"]: r["id"] for r in self.manifest["roads"]}
        changes = [
            lambda rows: rows["DM-193453-283738-367J"].__setitem__("proposed_width_m", 9.75),
            lambda rows: rows["DM-193454-283710-367J"]["display_join"].__setitem__("from_road_id", ids["DM-193453-283738-367J"]),
            lambda rows: rows["DM-193453-283738-367J"]["geometry_adjustment"].__setitem__("from_road_id", ids["DM-193453-283738-367J"]),
            lambda rows: rows["DM-193453-283738-367J"]["geometry_adjustment"].__setitem__("from_road_id", "missing-road"),
            lambda rows: rows["DM-193453-283738-367J"]["geometry_adjustment"].__setitem__("sample_step_m", 0),
            lambda rows: rows["DM-193453-283738-367J"]["geometry_adjustment"].__setitem__("sample_step_m", float("nan")),
            lambda rows: rows["DM-193453-283738-367J"].__setitem__("display_join", copy.deepcopy(rows["DM-193454-283710-367J"]["display_join"])),
            lambda rows: rows["DM-193454-283710-367J"].__setitem__("geometry_adjustment", copy.deepcopy(rows["DM-193453-283738-367J"]["geometry_adjustment"])),
        ]
        for index, mutate in enumerate(changes):
            manifest = copy.deepcopy(self.manifest)
            mutate({r["source_id"]: r for r in manifest["roads"]})
            with self.subTest(change=index), self.assertRaises(ValueError):
                builder.validate_manifest(manifest, self.expansion)

    def test_north_cap_connection_guards_unchanged_external_source(self):
        connection = next(r for r in self.manifest["roads"] if r["source_id"] == "DM-193453-283738-367J")
        neighbor = next(r for r in self.expansion["roads"] if r["source_id"] == "DM-193450-283779-N84A")
        self.assertEqual(neighbor["width_display"]["width_m"], 9.33)
        self.assertEqual(connection["end_join"]["id"], neighbor["id"])
        self.assertEqual(connection["end_join"]["expected_points"], neighbor["points"])
        self.assertEqual(connection["end_join"]["expected_width_display"], neighbor["width_display"])
        self.assertEqual(connection["expected_points"][-1], neighbor["points"][0])
        changes = [
            lambda join: join.__setitem__("id", "missing-road"),
            lambda join: join.__setitem__("source_path", "another-source.geojson"),
            lambda join: join.__setitem__("source_sha256", "0" * 64),
            lambda join: join["expected_points"][0].__setitem__(0, 0),
            lambda join: join["expected_width_display"].__setitem__("width_m", 9.75),
        ]
        for index, mutate in enumerate(changes):
            manifest = copy.deepcopy(self.manifest)
            mutate(next(r for r in manifest["roads"] if r["source_id"] == "DM-193453-283738-367J")["end_join"])
            with self.subTest(change=index), self.assertRaises(ValueError):
                builder.validate_manifest(manifest, self.expansion)

    def test_changed_source_snapshot_is_rejected(self):
        changes = [
            lambda m: m["frame"]["origin"].__setitem__(0, m["frame"]["origin"][0] + 1),
            lambda m: m["roads"][0].__setitem__("source_id", "another-source"),
            lambda m: m["roads"][0].__setitem__("source_path", "other.geojson"),
            lambda m: m["roads"][0].__setitem__("source_sha256", "0" * 64),
            lambda m: m["roads"][0]["expected_points"][0].__setitem__(0, 100),
            lambda m: m["roads"][0]["expected_width_display"].__setitem__("width_m", 2),
            lambda m: m["roads"][0]["expected_width_display"]["polygons"][0][0][0].__setitem__(0, 100),
        ]
        for index, mutate in enumerate(changes):
            manifest = copy.deepcopy(self.manifest)
            mutate(manifest)
            with self.subTest(change=index), self.assertRaises(ValueError):
                builder.validate_manifest(manifest, self.expansion)

    def test_invalid_or_unsupported_widths_are_rejected(self):
        for value in (False, 0, -1, float("inf"), float("nan"), 101, 9.49, 10.01):
            manifest = copy.deepcopy(self.manifest)
            manifest["roads"][0]["proposed_width_m"] = value
            with self.subTest(value=value), self.assertRaises(ValueError):
                builder.validate_manifest(manifest, self.expansion)
        # Even a matching synthetic source snapshot cannot shrink the western-
        # edge-preserving study; that would require a separate geometry policy.
        manifest, expansion = copy.deepcopy(self.manifest), copy.deepcopy(self.expansion)
        manifest["roads"][0]["expected_width_display"]["width_m"] = 12
        next(r for r in expansion["roads"] if r["id"] == manifest["roads"][0]["id"])["width_display"]["width_m"] = 12
        with self.assertRaisesRegex(ValueError, "widening only"):
            builder.validate_manifest(manifest, expansion)

    def test_raw_source_hash_is_checked_even_if_snapshot_hash_agrees(self):
        manifest, expansion = copy.deepcopy(self.manifest), copy.deepcopy(self.expansion)
        for road in manifest["roads"]:
            road["source_sha256"] = "0" * 64
            if road.get("end_join"):
                road["end_join"]["source_sha256"] = "0" * 64
        for source in expansion["sources"]:
            if source["path"] == manifest["roads"][0]["source_path"]:
                source["sha256"] = "0" * 64
        read_bytes, read_text = Path.read_bytes, Path.read_text

        def altered_manifest(path):
            if path == builder.MANIFEST_PATH:
                return json.dumps(manifest).encode("utf-8")
            return read_bytes(path)

        def altered_expansion(path, *args, **kwargs):
            if path == builder.EXPANSION_PATH:
                return json.dumps(expansion)
            return read_text(path, *args, **kwargs)

        # Only the two review snapshots are replaced. main still reads the real
        # GIS source bytes, so agreeing forged snapshot hashes cannot pass.
        with patch.object(Path, "read_bytes", altered_manifest), \
                patch.object(Path, "read_text", altered_expansion), \
                self.assertRaisesRegex(ValueError, "Original source SHA-256 changed"):
            builder.main(["--check"])

    def test_generated_artifacts_match_manifest_and_check_is_read_only(self):
        source_paths = {builder.REPO / road["source_path"] for road in self.manifest["roads"]}
        watched = [builder.MANIFEST_PATH, builder.EXPANSION_PATH, builder.JS_PATH,
                   builder.GEOJSON_PATH, *source_paths]
        before = {path: hashlib.sha256(path.read_bytes()).hexdigest() for path in watched}
        manifest_snapshot, expansion_snapshot = copy.deepcopy(self.manifest), copy.deepcopy(self.expansion)
        js, geojson = builder.render_outputs(self.manifest_bytes, self.expansion)
        self.assertEqual(js, builder.JS_PATH.read_bytes())
        self.assertEqual(geojson, builder.GEOJSON_PATH.read_bytes())
        with redirect_stdout(io.StringIO()):
            builder.main(["--check"])
        self.assertEqual(self.manifest, manifest_snapshot)
        self.assertEqual(self.expansion, expansion_snapshot)
        self.assertEqual(before, {path: hashlib.sha256(path.read_bytes()).hexdigest() for path in watched})

    def test_geojson_round_trip_and_provisional_provenance(self):
        digest = hashlib.sha256(self.manifest_bytes).hexdigest()
        generated, geojson = builder.build_review(self.manifest, self.expansion, digest)
        project = Transformer.from_crs("EPSG:4326", "EPSG:5186", always_xy=True)
        ox, oy = self.manifest["frame"]["origin"]

        def to_local(x, y, z=None):
            x, y = project.transform(x, y)
            return x - ox, y - oy

        for road, feature in zip(generated["roads"], geojson["features"], strict=True):
            with self.subTest(road=road["source_id"]):
                self.assertEqual(road["expected_points"], next(r for r in self.expansion["roads"] if r["id"] == road["id"])["points"])
                local = unary_union([Polygon(p[0], p[1:]) for p in road["polygons"]])
                imported = transform(to_local, shape(feature["geometry"]))
                self.assertLess(imported.hausdorff_distance(local), 0.00001)
                properties = feature["properties"]
                self.assertIs(properties["field_verified"], False)
                self.assertIs(properties["formal_gis_applied"], False)
                self.assertEqual(properties["proposed_width_m"], road["proposed_width_m"])
                if road.get("review_kind", "width") == "width":
                    self.assertEqual(properties["status"], "PROVISIONAL_MAP_MEASUREMENT")
                    self.assertEqual(properties["measurement_range_m"], [9.5, 10.0])
                else:
                    self.assertEqual(road["review_kind"], "connection")
                    self.assertEqual(properties["status"], "GIS_WIDTH_CONNECTION_REVIEW")
                    self.assertEqual(properties["proposed_width_m"], road["expected_width_display"]["width_m"])
                    self.assertEqual(properties["width_basis"], "GIS_MIN_WIDTH_RETAINED")
                    self.assertIsNone(properties["measurement_range_m"])
                    self.assertEqual(properties["evidence"]["method"], "USER_REQUESTED_CONNECTION")
                    self.assertEqual(properties["end_join"], road["end_join"])
                self.assertEqual(properties["source_manifest_sha256"], digest)


if __name__ == "__main__":
    unittest.main()
