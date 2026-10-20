"""Projection/source-preservation checks; synthetic fixtures are not field evidence."""

import copy
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import build_lightpoles as builder
from pyproj import Transformer


def pole(point, kind="가로등"):
    return {"type": "Feature", "properties": {"pole_kind": kind},
            "geometry": {"type": "Point", "coordinates": point}}


class LightpoleTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.repo = Path(self.temporary.name)
        self.base = {"kind": "REAL_GIS_REVIEW", "version": 1, "frame": {
            "source_crs": "EPSG:4326", "metric_crs": "EPSG:5186", "origin": [200000, 600000],
            "origin_lonlat": [127, 38], "units": "m", "ground_axes": ["east", "north"],
            "height_axis": "up", "coordinate_quantization_m": 0.001}}
        self.source = {"type": "FeatureCollection", "features": [pole([127, 38])]}
        self.install()

    def install(self):
        for path, payload in ((builder.BASE_PATH, self.base), (builder.SOURCE_PATH, self.source)):
            target = self.repo / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")

    def test_projection_axes_origin_and_duplicate_source_rows_preserved(self):
        inverse = Transformer.from_crs("EPSG:5186", "EPSG:4326", always_xy=True)
        displaced = list(inverse.transform(200012.5, 600050))
        self.source["features"] += [pole(displaced, "보안(방범)등"), pole(displaced, "조명등")]
        self.install()
        before = {p: p.read_bytes() for p in self.repo.rglob("*") if p.is_file()}
        payload = builder.build_lightpoles(self.repo)
        self.assertEqual([p["point"] for p in payload["poles"]], [[0, 0], [12.5, 50], [12.5, 50]])
        self.assertEqual([p["id"] for p in payload["poles"]], [f"lightpole-record:{i}" for i in range(3)])
        self.assertEqual(payload["poles"][1]["source_lonlat"], displaced)
        self.assertEqual(payload["frame"], self.base["frame"])
        self.assertEqual(payload["source"]["sha256"], builder.sha256(self.repo / builder.SOURCE_PATH))
        self.assertEqual(before, {p: p.read_bytes() for p in before})
        self.assertFalse((self.repo / builder.OUTPUT_PATH).exists())

    def test_invalid_frame_and_source_are_rejected(self):
        variants = [("frame", lambda: self.base["frame"].update(units="mm")),
                    ("origin", lambda: self.base["frame"].update(origin=[200010, 600000])),
                    ("kind", lambda: self.source["features"][0]["properties"].update(pole_kind="unknown")),
                    ("coordinates", lambda: self.source["features"][0]["geometry"].update(coordinates=[True, 38])),
                    ("geometry", lambda: self.source["features"][0]["geometry"].update(type="LineString")),
                    ("crs", lambda: self.source.update(crs={"properties": {"name": "EPSG:5186"}}))]
        original = copy.deepcopy((self.base, self.source))
        for name, mutate in variants:
            with self.subTest(name=name):
                self.base, self.source = copy.deepcopy(original)
                mutate()
                self.install()
                with self.assertRaises(ValueError):
                    builder.build_lightpoles(self.repo)

    def test_atomic_writer_preserves_previous_output_if_source_changes(self):
        output, first = builder.write_lightpoles(self.repo)
        before = output.read_bytes()
        original_verify = builder.verify_inputs
        calls = 0

        def change_on_second_check(paths, hashes):
            nonlocal calls
            calls += 1
            if calls == 2:
                paths["lightpoles"].write_text("{}", encoding="utf-8")
            original_verify(paths, hashes)

        with patch.object(builder, "verify_inputs", side_effect=change_on_second_check):
            with self.assertRaisesRegex(RuntimeError, "input changed"):
                builder.write_lightpoles(self.repo)
        self.assertEqual(output.read_bytes(), before)
        self.assertEqual(json.loads(before), first)
        self.assertEqual(list(output.parent.glob(".lightpoles-*.tmp")), [])


class ActualLightpoleTests(unittest.TestCase):
    def test_checked_in_bundle_matches_all_original_positions_and_hash(self):
        payload = json.loads((builder.REPO / builder.OUTPUT_PATH).read_text(encoding="utf-8"))
        raw = json.loads((builder.REPO / builder.SOURCE_PATH).read_text(encoding="utf-8"))
        self.assertEqual(payload["source"]["count"], 1143)
        self.assertEqual(len(payload["poles"]), len(raw["features"]))
        self.assertEqual(payload["source"]["sha256"], builder.sha256(builder.REPO / builder.SOURCE_PATH))
        projection = Transformer.from_crs("EPSG:4326", "EPSG:5186", always_xy=True)
        for record, feature in zip(payload["poles"], raw["features"], strict=True):
            self.assertEqual(record["source_lonlat"], feature["geometry"]["coordinates"])
            self.assertEqual(record["pole_kind"], feature["properties"]["pole_kind"])
            metric = projection.transform(*record["source_lonlat"], errcheck=True)
            for value, origin, local in zip(metric, payload["frame"]["origin"], record["point"], strict=True):
                self.assertLessEqual(abs(value - origin - local), 0.000501)


if __name__ == "__main__":
    unittest.main()
