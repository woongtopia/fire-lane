"""Synthetic geometry/failure checks and a read-only check of local real data."""

import copy
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import build_cameras as builder
from pyproj import Transformer

INVERSE = Transformer.from_crs("EPSG:5186", "EPSG:4326", always_xy=True)


def synthetic_site():
    return {
        "kind": "REAL_GIS_REVIEW", "version": 1,
        "frame": {
            "source_crs": "EPSG:4326", "metric_crs": "EPSG:5186",
            "origin": [200000, 600000], "origin_lonlat": [127, 38],
            "units": "m", "ground_axes": ["east", "north"], "height_axis": "up",
        },
        "roads": [{"selected": True, "points": [[0, 0], [0, 100]]}],
    }


def synthetic_source(positions=((0, 0),)):
    return {"type": "FeatureCollection", "features": [
        {"type": "Feature", "properties": {
            "소재지도로명주소": " 시험 주소 ", "z": 20.5,
            "촬영방면": "360도", "카메라대수": 3, "카메라화소": "200만",
        }, "geometry": {"type": "Point", "coordinates": list(INVERSE.transform(200000 + east, 600000 + north))}}
        for east, north in positions
    ]}


class SyntheticGeometryTests(unittest.TestCase):
    def payload(self, site=None, source=None):
        return builder.make_payload(site or synthetic_site(), source or synthetic_source(), "site-hash", "source-hash")

    def test_known_crs_origin_is_subtracted_once_and_source_is_unchanged(self):
        source = synthetic_source(((0, 0), (12.5, 50)))
        before = copy.deepcopy(source)
        payload = self.payload(source=source)
        self.assertEqual([camera["position"] for camera in payload["cameras"]], [[0, 0], [12.5, 50]])
        self.assertEqual(payload["frame"], synthetic_site()["frame"])
        self.assertEqual(source, before)
        self.assertEqual(payload["site_sha256"], "site-hash")

    def test_source_metadata_never_becomes_optical_values(self):
        camera = self.payload()["cameras"][0]
        self.assertEqual(camera["position_status"], "GIS_POSITION_UNVERIFIED")
        self.assertEqual(camera["label"], "시험 주소")
        for key in ("height_m", "heading_deg", "tilt_deg", "horizontal_fov_deg"):
            self.assertIsNone(camera[key])
        self.assertEqual(camera["source_properties"]["z"], 20.5)
        self.assertEqual(camera["source_properties"]["카메라대수"], 3)

    def test_selection_is_metric_distance_to_selected_lines_and_keeps_source_indexes(self):
        site = synthetic_site()
        site["roads"].append({"selected": False, "points": [[80, 0], [80, 100]]})
        source = synthetic_source(((29.99, 50), (30.01, 50), (0, 129.99), (0, 130.01), (80, 50)))
        payload = self.payload(site=site, source=source)
        self.assertEqual([camera["source_feature_index"] for camera in payload["cameras"]], [0, 2])
        self.assertEqual([camera["id"] for camera in payload["cameras"]], ["gis-cctv-site-0", "gis-cctv-site-2"])
        self.assertEqual(payload["selection"]["radius_m"], 30)

    def test_empty_candidate_set_is_valid_not_an_invented_camera(self):
        self.assertEqual(self.payload(source=synthetic_source(((31, 50),)))["cameras"], [])

    def test_wrong_frame_axes_crs_units_or_origin_fail(self):
        for key, value in (
            ("metric_crs", "EPSG:3857"), ("source_crs", "EPSG:5179"),
            ("units", "ft"), ("ground_axes", ["north", "east"]),
            ("height_axis", "z"), ("origin", [0, 0]), ("origin", [float("inf"), 0]),
        ):
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                site = synthetic_site()
                site["frame"][key] = value
                self.payload(site=site)

    def test_bad_source_crs_coordinates_and_geometry_fail_even_outside_selection(self):
        source = synthetic_source()
        source["crs"] = {"properties": {"name": "EPSG:3857"}}
        with self.assertRaisesRegex(ValueError, "CRS"):
            self.payload(source=source)
        for coords in ([float("nan"), 35], [float("inf"), 35], [True, 35], [200000, 600000], [127, 38, 4], [127]):
            with self.subTest(coords=coords), self.assertRaises(ValueError):
                source = synthetic_source()
                source["features"][0]["geometry"]["coordinates"] = coords
                self.payload(source=source)
        source = synthetic_source()
        source["features"][0]["geometry"]["type"] = "LineString"
        with self.assertRaisesRegex(ValueError, "Point"):
            self.payload(source=source)

    def test_missing_selected_roads_or_invalid_local_line_fail(self):
        for roads in ([], [{"selected": False}], [{"selected": True, "points": [[0, 0], [0, 0]]}], [{"selected": True, "points": [[0, 0], [float("inf"), 1]]}]):
            with self.subTest(roads=roads), self.assertRaises(ValueError):
                site = synthetic_site()
                site["roads"] = roads
                self.payload(site=site)


class AtomicOutputTests(unittest.TestCase):
    def setUp(self):
        # Python 3.12 mode-0700 TemporaryDirectory has incompatible ACLs in this
        # Windows environment. Ordinary mkdir uses the inherited temp ACL.
        self.temp_root = Path(tempfile.gettempdir()).resolve()
        self.repo = self.temp_root / f"firelane-cctv-test-{uuid4().hex}"
        self.repo.mkdir()
        self.addCleanup(self.clean_temporary)
        for relative, content in ((builder.SITE_PATH, synthetic_site()), (builder.SOURCE_PATH, synthetic_source())):
            path = self.repo / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(content), encoding="utf-8")
        self.output = self.repo / builder.OUTPUT_PATH
        self.output.parent.mkdir(parents=True, exist_ok=True)
        self.output.write_bytes(b"previous output")

    def clean_temporary(self):
        resolved = self.repo.resolve()
        if resolved.parent != self.temp_root or not resolved.name.startswith("firelane-cctv-test-"):
            raise ValueError("Refusing cleanup outside this test's temporary directory")
        shutil.rmtree(resolved)

    def test_success_uses_exact_input_hashes_and_preserves_sources(self):
        before = {relative: (self.repo / relative).read_bytes() for relative in (builder.SITE_PATH, builder.SOURCE_PATH)}
        output, payload = builder.write_cameras(self.repo)
        self.assertEqual(output, self.output)
        self.assertEqual(json.loads(output.read_text(encoding="utf-8")), payload)
        self.assertEqual(payload["site_sha256"], builder.sha256(before[builder.SITE_PATH]))
        self.assertEqual(payload["source"]["sha256"], builder.sha256(before[builder.SOURCE_PATH]))
        for relative, content in before.items():
            self.assertEqual((self.repo / relative).read_bytes(), content)

    def test_invalid_input_keeps_previous_output(self):
        (self.repo / builder.SITE_PATH).write_text("{invalid json", encoding="utf-8")
        with self.assertRaises(ValueError):
            builder.write_cameras(self.repo)
        self.assertEqual(self.output.read_bytes(), b"previous output")

    def test_changed_input_during_build_keeps_previous_output(self):
        original = builder.make_payload
        def change_source(*args):
            payload = original(*args)
            (self.repo / builder.SOURCE_PATH).write_bytes(b"changed after reading")
            return payload
        with patch.object(builder, "make_payload", side_effect=change_source), self.assertRaisesRegex(ValueError, "Input changed"):
            builder.write_cameras(self.repo)
        self.assertEqual(self.output.read_bytes(), b"previous output")

    def test_changed_input_before_atomic_replace_keeps_previous_and_removes_temporary(self):
        original = builder.verify_inputs
        calls = 0
        def change_after_prepare(paths, hashes):
            nonlocal calls
            calls += 1
            if calls == 2:
                (self.repo / builder.SITE_PATH).write_bytes(b"changed before publish")
            original(paths, hashes)
        with patch.object(builder, "verify_inputs", side_effect=change_after_prepare), self.assertRaisesRegex(ValueError, "Input changed"):
            builder.write_cameras(self.repo)
        self.assertEqual(self.output.read_bytes(), b"previous output")
        self.assertEqual(list(self.output.parent.glob(".cameras-*.tmp")), [])

    def test_atomic_replace_failure_keeps_previous_output_and_cleans_temporary(self):
        with patch.object(builder.os, "replace", side_effect=OSError("synthetic publish failure")), self.assertRaises(OSError):
            builder.write_cameras(self.repo)
        self.assertEqual(self.output.read_bytes(), b"previous output")
        self.assertEqual(list(self.output.parent.glob(".cameras-*.tmp")), [])


class RealLocalInputTests(unittest.TestCase):
    @unittest.skipUnless(all((builder.REPO / relative).is_file() for relative in
                            (builder.SITE_PATH, builder.SOURCE_PATH, builder.OUTPUT_PATH)),
                         "Tracked CCTV review inputs are not available")
    def test_tracked_cameras_match_current_source_payload_and_serialized_bytes(self):
        watched = (builder.SITE_PATH, builder.SOURCE_PATH, builder.OUTPUT_PATH)
        before = {relative: (builder.REPO / relative).read_bytes() for relative in watched}
        payload = builder.build()
        self.assertEqual(json.loads(before[builder.OUTPUT_PATH]), payload)
        expected = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
        self.assertEqual(before[builder.OUTPUT_PATH], expected)
        self.assertEqual(before, {relative: (builder.REPO / relative).read_bytes() for relative in watched})

    @unittest.skipUnless((builder.REPO / builder.SITE_PATH).is_file(), "Local GIS review input is not available")
    def test_real_candidate_positions_optics_and_source_identification(self):
        # These observed source rows are a local integration fixture, not a field survey.
        payload = builder.build()
        by_index = {camera["source_feature_index"]: camera for camera in payload["cameras"]}
        expected = {51: [-23.970, 67.524], 52: [-21.227, -42.201], 54: [0.126, -1.833], 56: [7.620, 151.818]}
        self.assertEqual(set(by_index), set(expected))
        for index, position in expected.items():
            self.assertEqual(by_index[index]["position"], position)
            for key in ("height_m", "heading_deg", "tilt_deg", "horizontal_fov_deg"):
                self.assertIsNone(by_index[index][key])
        self.assertEqual(len(payload["source"]["sha256"]), 64)
        self.assertEqual(len(payload["site_sha256"]), 64)


if __name__ == "__main__":
    unittest.main()
