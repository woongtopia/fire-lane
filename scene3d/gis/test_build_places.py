"""Synthetic containment/failure regression and separate checks of all local GIS POIs."""

import copy
import hashlib
import json
import math
import tempfile
import unittest
from collections import Counter
from pathlib import Path
from unittest.mock import patch

import build_places as builder
from pyproj import Geod, Transformer
from shapely import STRtree
from shapely.geometry import MultiPolygon, Point, box, mapping, shape


def collection(features):
    return {"type": "FeatureCollection", "features": features}


def poi(lonlat, label=" 시험 명칭 ", address="시험 도로 1"):
    return {"type": "Feature", "properties": {"name": label, "addr": address},
            "geometry": {"type": "Point", "coordinates": list(lonlat)}}


def building(identifier, geometry):
    return {"type": "Feature", "properties": {"BUL_MAN_NO": identifier},
            "geometry": mapping(geometry)}


class SyntheticPlaceTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.repo = Path(self.temporary.name)
        self.install()

    def install(self, pois=None, buildings=None):
        inputs = {
            "poi": collection(pois if pois is not None else [poi([127, 38])]),
            "buildings": collection(buildings if buildings is not None else [
                building(12, box(126.999, 37.999, 127.001, 38.001)),
            ]),
        }
        base = {
            "kind": "REAL_GIS_REVIEW", "version": 1,
            "frame": {
                "source_crs": "EPSG:4326", "metric_crs": "EPSG:5186",
                "origin": [200000, 600000], "origin_lonlat": [127, 38],
                "units": "m", "ground_axes": ["east", "north"], "height_axis": "up",
                "coordinate_quantization_m": 0.001,
            },
            "sources": [],
        }
        for role, content in inputs.items():
            path = self.repo / builder.INPUTS[role]
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(content, ensure_ascii=False), encoding="utf-8")
            base["sources"].append({"role": role, "path": builder.INPUTS[role],
                                    "sha256": builder.sha256(path), "bytes": path.stat().st_size})
        base_path = self.repo / builder.BASE_PATH
        base_path.parent.mkdir(parents=True, exist_ok=True)
        base_path.write_text(json.dumps(base), encoding="utf-8")
        return base

    def build(self):
        return builder.build_places(self.repo)

    def test_known_projection_origin_subtracted_once_and_original_names_positions_preserved(self):
        inverse = Transformer.from_crs("EPSG:5186", "EPSG:4326", always_xy=True)
        lonlat = list(inverse.transform(200012.5, 600050))
        base = self.install([poi([127, 38]), poi(lonlat, label="다른 상점")])
        inputs = {path: path.read_bytes() for path in self.repo.rglob("*.json")}
        inputs.update({path: path.read_bytes() for path in self.repo.rglob("*.geojson")})
        payload = self.build()
        self.assertEqual([record["point"] for record in payload["places"]], [[0.0, 0.0], [12.5, 50.0]])
        self.assertEqual(payload["frame"], base["frame"])
        self.assertEqual(payload["sources"], base["sources"])
        self.assertEqual(payload["places"][0]["label"], " 시험 명칭 ")
        self.assertEqual(payload["places"][1]["source_lonlat"], lonlat)
        self.assertEqual([record["id"] for record in payload["places"]], ["poi-record:0", "poi-record:1"])
        self.assertEqual(inputs, {path: path.read_bytes() for path in inputs})
        self.assertFalse((self.repo / builder.OUTPUT_PATH).exists())

    def test_overlap_boundary_hole_and_outside_never_choose_an_arbitrary_building(self):
        footprints = [
            building(1, box(126.999, 37.999, 127.001, 38.001)),
            building(2, box(127.0005, 37.999, 127.0015, 38.001)),
            building(3, box(127.01, 37.999, 127.012, 38.001).difference(
                box(127.0105, 37.9995, 127.0115, 38.0005))),
            building(4, MultiPolygon([box(127.02, 37.999, 127.021, 38.001),
                                      box(127.022, 37.999, 127.023, 38.001)])),
        ]
        positions = [[127, 38], [127.0008, 38], [127.001, 38], [127.011, 38],
                     [127.05, 38], [127.0225, 38]]
        self.install([poi(position) for position in positions], footprints)
        records = self.build()["places"]
        self.assertEqual([(record["building_source_id"], record["building_match_reason"]) for record in records], [
            (1, "unique_containment"), (None, "multiple_containing_buildings"),
            (None, "on_building_boundary"), (None, "no_containing_building"),
            (None, "no_containing_building"), (4, "unique_containment"),
        ])
        self.assertEqual([record["source_lonlat"] for record in records], positions)

    def test_empty_sources_do_not_invent_places_or_buildings(self):
        self.install([], [])
        self.assertEqual(self.build()["places"], [])
        self.install([poi([127, 38])], [])
        record = self.build()["places"][0]
        self.assertIsNone(record["building_source_id"])
        self.assertEqual(record["building_match_reason"], "no_containing_building")

    def test_base_crs_axes_units_and_origin_must_match_before_generation(self):
        base = self.install()
        variants = [("source_crs", "EPSG:3857"), ("metric_crs", "EPSG:5179"),
                    ("ground_axes", ["north", "east"]), ("units", "mm"),
                    ("origin", [True, 600000]), ("origin", [200010, 600000]),
                    ("origin", [float("nan"), 600000]), ("origin_lonlat", [38, 127]),
                    ("coordinate_quantization_m", 1)]
        for key, value in variants:
            with self.subTest(key=key, value=value):
                invalid = copy.deepcopy(base)
                invalid["frame"][key] = value
                with self.assertRaises(ValueError):
                    builder.validate_frame(invalid)

    def test_changed_or_duplicate_base_source_hashes_and_paths_are_rejected(self):
        for change in ("hash", "path", "duplicate"):
            with self.subTest(change=change):
                base = self.install()
                if change == "duplicate":
                    base["sources"].append(copy.deepcopy(base["sources"][0]))
                else:
                    base["sources"][0]["sha256" if change == "hash" else "path"] = "wrong"
                (self.repo / builder.BASE_PATH).write_text(json.dumps(base), encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "source path or SHA-256 differs"):
                    self.build()

    def test_invalid_names_coordinates_and_nonpoint_geometry_fail_without_skipping(self):
        variants = [poi([35, 127]), poi([True, 38]), poi([127, float("nan")]),
                    poi([127, 38], label=" "), poi([127, 38], address=None)]
        nonpoint = poi([127, 38])
        nonpoint["geometry"] = mapping(box(126.9, 37.9, 127.1, 38.1))
        variants.append(nonpoint)
        for invalid in variants:
            with self.subTest(invalid=invalid):
                self.install([poi([127, 38]), invalid])
                with self.assertRaises(ValueError):
                    self.build()

    def test_duplicate_or_nonnumeric_building_ids_and_invalid_polygons_fail(self):
        valid = building(1, box(126.999, 37.999, 127.001, 38.001))
        invalid_polygon = copy.deepcopy(valid)
        invalid_polygon["geometry"] = {"type": "Polygon", "coordinates": [
            [[127, 38], [127.001, 38.001], [127, 38.001], [127.001, 38], [127, 38]],
        ]}
        for buildings in ([valid, valid], [building("1", shape(valid["geometry"]))], [invalid_polygon]):
            with self.subTest(buildings=buildings):
                self.install(buildings=buildings)
                with self.assertRaises(ValueError):
                    self.build()

    def test_wrong_geojson_crs_fails_and_preserves_previous_output(self):
        output = self.repo / builder.OUTPUT_PATH
        output.write_bytes(b"previous output")
        source = self.repo / builder.INPUTS["poi"]
        content = json.loads(source.read_text())
        content["crs"] = {"type": "name", "properties": {"name": "EPSG:3857"}}
        source.write_text(json.dumps(content), encoding="utf-8")
        base = self.repo / builder.BASE_PATH
        data = json.loads(base.read_text())
        data["sources"][0]["sha256"] = builder.sha256(source)
        base.write_text(json.dumps(data), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "CRS"):
            builder.write_places(self.repo)
        self.assertEqual(output.read_bytes(), b"previous output")

    def test_atomic_publish_preserves_sources_and_writes_deterministic_utf8(self):
        source_paths = [self.repo / path for path in [builder.BASE_PATH, *[builder.INPUTS[r] for r in builder.SOURCE_ROLES]]]
        before = {path: path.read_bytes() for path in source_paths}
        output, payload = builder.write_places(self.repo)
        encoded = output.read_bytes()
        self.assertEqual(json.loads(encoded), payload)
        self.assertIn("시험 명칭".encode(), encoded)
        self.assertNotIn(b"\r", encoded)
        self.assertEqual(before, {path: path.read_bytes() for path in before})
        builder.write_places(self.repo)
        self.assertEqual(encoded, output.read_bytes())
        self.assertEqual(list(output.parent.glob(".places-*.tmp")), [])

    def test_write_failure_or_changed_input_preserves_previous_output_and_cleans_temporary(self):
        output = self.repo / builder.OUTPUT_PATH
        output.write_bytes(b"previous output")
        with patch.object(builder.os, "fsync", side_effect=OSError("synthetic storage failure")), self.assertRaises(OSError):
            builder.write_places(self.repo)
        self.assertEqual(output.read_bytes(), b"previous output")
        self.assertEqual(list(output.parent.glob(".places-*.tmp")), [])

        source = self.repo / builder.INPUTS["poi"]
        def change_source(_descriptor):
            source.write_bytes(source.read_bytes() + b"\n")
        with patch.object(builder.os, "fsync", side_effect=change_source), self.assertRaisesRegex(RuntimeError, "input changed"):
            builder.write_places(self.repo)
        self.assertEqual(output.read_bytes(), b"previous output")
        self.assertEqual(list(output.parent.glob(".places-*.tmp")), [])


@unittest.skipUnless(all((builder.REPO / path).exists() for path in
                        [builder.BASE_PATH, *[builder.INPUTS[role] for role in builder.SOURCE_ROLES]]),
                     "Local real GIS inputs/base scene are unavailable")
class LocalRealPlaceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.payload = builder.build_places()
        cls.source = json.loads((builder.REPO / builder.INPUTS["poi"]).read_text(encoding="utf-8"))
        cls.buildings = json.loads((builder.REPO / builder.INPUTS["buildings"]).read_text(encoding="utf-8"))

    def test_every_real_poi_preserves_name_address_index_and_source_lonlat(self):
        self.assertEqual(len(self.payload["places"]), len(self.source["features"]))
        for index, (record, feature) in enumerate(zip(self.payload["places"], self.source["features"], strict=True)):
            self.assertEqual(record["id"], f"poi-record:{index}")
            self.assertEqual(record["source_feature_index"], index)
            self.assertEqual(record["source_path"], builder.INPUTS["poi"])
            self.assertEqual(record["source_lonlat"], feature["geometry"]["coordinates"])
            self.assertEqual((record["label"], record["address"]),
                             (feature["properties"]["name"], feature["properties"]["addr"]))

    def test_all_real_positions_match_independent_forward_and_inverse_projection(self):
        forward = Transformer.from_crs("EPSG:4326", "EPSG:5186", always_xy=True)
        inverse = Transformer.from_crs("EPSG:5186", "EPSG:4326", always_xy=True)
        geod = Geod(ellps="WGS84")
        origin = self.payload["frame"]["origin"]
        for record in self.payload["places"]:
            metric = forward.transform(*record["source_lonlat"], errcheck=True)
            restored_metric = [value + offset for value, offset in zip(record["point"], origin, strict=True)]
            self.assertLessEqual(math.dist(metric, restored_metric), math.sqrt(2) * 0.0005 + 1e-8)
            lonlat = inverse.transform(*restored_metric, errcheck=True)
            self.assertLessEqual(geod.inv(*record["source_lonlat"], *lonlat)[2], 0.001)

    def test_real_building_links_match_original_footprints_without_nearest_building_fallback(self):
        geometries = [shape(feature["geometry"]) for feature in self.buildings["features"]]
        identifiers = [feature["properties"]["BUL_MAN_NO"] for feature in self.buildings["features"]]
        tree = STRtree(geometries)
        for record in self.payload["places"]:
            point = Point(record["source_lonlat"])
            interior = tree.query(point, predicate="within")
            boundary = tree.query(point, predicate="touches")
            expected = identifiers[interior[0]] if len(interior) == 1 and not len(boundary) else None
            self.assertEqual(record["building_source_id"], expected)
        counts = Counter(record["building_match_reason"] for record in self.payload["places"])
        self.assertEqual(sum(counts.values()), len(self.source["features"]))

    def test_real_frame_source_hashes_and_generated_file_are_current(self):
        base = json.loads((builder.REPO / builder.BASE_PATH).read_text(encoding="utf-8"))
        self.assertEqual(self.payload["frame"], base["frame"])
        for source in self.payload["sources"]:
            self.assertEqual(source["sha256"], hashlib.sha256((builder.REPO / source["path"]).read_bytes()).hexdigest())
        output = builder.REPO / builder.OUTPUT_PATH
        if not output.exists():
            self.skipTest("places.json has not been generated")
        self.assertEqual(json.loads(output.read_bytes()), self.payload)


if __name__ == "__main__":
    unittest.main()
