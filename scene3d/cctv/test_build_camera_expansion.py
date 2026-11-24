"""Additional CCTV selection and fail-closed publication without touching GIS inputs."""

from __future__ import annotations

import copy
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import build_camera_expansion as builder
from pyproj import Transformer


class CameraExpansionTests(unittest.TestCase):
    def setUp(self):
        # Match the existing CCTV tests: inherited ACLs avoid the Python 3.12
        # mode-0700 TemporaryDirectory access problem in this Windows runtime.
        self.temp_root = Path(tempfile.gettempdir()).resolve()
        self.repo = self.temp_root / f"firelane-camera-expansion-{uuid4().hex}"
        self.repo.mkdir()
        self.addCleanup(self.clean_temporary)
        self.origin = builder.base_builder.FORWARD.transform(127, 37)
        self.inverse = Transformer.from_crs(5186, 4326, always_xy=True)
        self.site = {
            "kind": "REAL_GIS_REVIEW", "version": 1,
            "frame": {"source_crs": "EPSG:4326", "metric_crs": "EPSG:5186",
                      "origin": list(self.origin), "origin_lonlat": [127, 37],
                      "units": "m", "ground_axes": ["east", "north"], "height_axis": "up"},
            "roads": [{"id": "base-road", "selected": True, "points": [[0, 0], [0, 10]]}],
        }
        self.source = {"type": "FeatureCollection", "features": [
            self.feature([0, 0], "기존 주소"),
            self.feature([80, 10], "확장 주소"),
            self.feature([119.999, 10], None),
            self.feature([120.001, 10], "경계 밖"),
        ]}
        self.team_source = {"type": "FeatureCollection", "features": []}
        boundary_bytes = b'{"type":"FeatureCollection","features":[]}'
        self.boundary_path = "web/data/segments.geojson"
        self.save_bytes(self.boundary_path, boundary_bytes)
        self.scope = {
            "kind": "GIS_EXPANSION_DISPLAY_SCOPE", "version": 1,
            "source_crs": "EPSG:4326", "metric_crs": "EPSG:5186",
            "label": "합성 표시 범위", "display_buffer_m": 20,
            "geometry": {"type": "Polygon", "coordinates": [[self.lonlat(p) for p in
                [[70, 0], [100, 0], [100, 30], [70, 30], [70, 0]]]]},
            "boundary_source": {"path": self.boundary_path, "sha256": builder.sha256(boundary_bytes)},
        }
        self.write_fixture()

    def clean_temporary(self):
        resolved = self.repo.resolve()
        if resolved.parent != self.temp_root or not resolved.name.startswith("firelane-camera-expansion-"):
            raise ValueError("Refusing cleanup outside this test's temporary directory")
        shutil.rmtree(resolved)

    def lonlat(self, point):
        return list(self.inverse.transform(self.origin[0] + point[0], self.origin[1] + point[1]))

    def feature(self, point, address):
        return {"type": "Feature", "geometry": {"type": "Point", "coordinates": self.lonlat(point)},
                "properties": {"소재지도로명주소": address, "z": 35, "촬영방면": "360도", "카메라대수": 7}}

    def save_bytes(self, relative, value):
        path = self.repo / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(value)

    def save(self, relative, value):
        self.save_bytes(relative, json.dumps(value, ensure_ascii=False).encode("utf-8"))

    def digest(self, relative):
        return builder.sha256((self.repo / relative).read_bytes())

    def write_fixture(self):
        self.save(builder.SITE_PATH, self.site)
        self.save(builder.SOURCE_PATH, self.source)
        self.save(builder.TEAM_SOURCE_PATH, self.team_source)
        self.save(builder.SCOPE_PATH, self.scope)
        self.base_cameras = builder.base_builder.make_payload(
            self.site, self.source, self.digest(builder.SITE_PATH), self.digest(builder.SOURCE_PATH))
        self.save(builder.BASE_CAMERAS_PATH, self.base_cameras)
        self.expansion = {
            "kind": "GIS_AREA_EXPANSION", "version": 1,
            "frame": copy.deepcopy(self.site["frame"]), "base_site_sha256": self.digest(builder.SITE_PATH),
            "selection": {**copy.deepcopy(self.scope), "scope_sha256": self.digest(builder.SCOPE_PATH)},
            "sources": [
                {"role": "expansion_scope", "path": builder.SCOPE_PATH, "sha256": self.digest(builder.SCOPE_PATH)},
                {"role": "expansion_boundary", **self.scope["boundary_source"]},
            ],
        }
        self.save(builder.GIS_EXPANSION_PATH, self.expansion)

    def all_inputs(self):
        return {relative: (self.repo / relative).read_bytes() for relative in
                [builder.SITE_PATH, builder.SOURCE_PATH, builder.TEAM_SOURCE_PATH, builder.BASE_CAMERAS_PATH,
                 builder.GIS_EXPANSION_PATH, builder.SCOPE_PATH, self.boundary_path]}

    def seed_output(self):
        previous = b"previous camera expansion must survive"
        self.save_bytes(builder.OUTPUT_PATH, previous)
        return previous

    def test_scope_and_twenty_metre_buffer_select_new_points_without_old_road_radius(self):
        before = self.all_inputs()
        payload = builder.build(self.repo)
        self.assertEqual([item["source_feature_index"] for item in payload["cameras"]], [1, 2])
        self.assertEqual([item["id"] for item in payload["cameras"]], ["gis-cctv-site-1", "gis-cctv-site-2"])
        self.assertEqual(payload["selection"]["display_buffer_m"], 20)
        self.assertEqual(payload["cameras"][0]["position"], [80, 10])
        self.assertEqual(payload["cameras"][1]["position"], [119.999, 10])
        self.assertEqual(before, self.all_inputs())
        self.assertFalse((self.repo / builder.OUTPUT_PATH).exists())

    def test_boundary_is_inclusive_and_existing_ids_are_excluded_even_inside_scope(self):
        self.scope["display_buffer_m"] = 0
        self.scope["geometry"]["coordinates"] = [[self.lonlat(p) for p in
            [[0, -10], [100, -10], [100, 30], [0, 30], [0, -10]]]]
        self.source["features"][1]["geometry"]["coordinates"] = self.scope["geometry"]["coordinates"][0][1].copy()
        self.write_fixture()
        payload = builder.build(self.repo)
        self.assertEqual([item["id"] for item in payload["cameras"]], ["gis-cctv-site-1"])
        self.assertEqual(payload["cameras"][0]["position"], [100, -10])

    def test_records_preserve_original_properties_and_leave_all_optics_unknown(self):
        payload = builder.build(self.repo)
        for camera in payload["cameras"]:
            feature = self.source["features"][camera["source_feature_index"]]
            self.assertEqual(camera["position_status"], "GIS_POSITION_UNVERIFIED")
            self.assertEqual(camera["source_properties"], feature["properties"])
            self.assertEqual(camera["lonlat"], feature["geometry"]["coordinates"])
            for field in ["height_m", "heading_deg", "tilt_deg", "horizontal_fov_deg"]:
                self.assertIsNone(camera[field])
        self.assertEqual(payload["cameras"][1]["label"], "주소 미상 CCTV 지점 2")
        self.assertEqual(payload["frame"], self.site["frame"])

    def test_explicit_display_order_preserves_prior_numbers_only_for_the_pinned_source(self):
        before = self.all_inputs()
        source_hash = self.digest(builder.SOURCE_PATH)
        with patch.object(builder, "PRESERVED_NUMBER_SOURCE_SHA256", source_hash), \
                patch.object(builder, "PRESERVED_EXPANSION_INDICES", (2, 1)):
            payload = builder.build(self.repo)
        self.assertEqual([camera["source_feature_index"] for camera in payload["cameras"]], [2, 1])
        self.assertEqual(payload["display_order"], ["gis-cctv-site-2", "gis-cctv-site-1"])
        self.assertEqual(before, self.all_inputs())
        with patch.object(builder, "PRESERVED_NUMBER_SOURCE_SHA256", "0" * 64), \
                patch.object(builder, "PRESERVED_EXPANSION_INDICES", (2, 1)):
            other_source = builder.build(self.repo)
        self.assertEqual(other_source["display_order"], ["gis-cctv-site-1", "gis-cctv-site-2"])

    def test_output_records_exact_links_and_changes_only_its_new_output(self):
        before = self.all_inputs()
        output, payload = builder.write_camera_expansion(self.repo)
        self.assertEqual(output, self.repo / builder.OUTPUT_PATH)
        self.assertEqual(json.loads(output.read_bytes()), payload)
        self.assertEqual(payload["kind"], "CCTV_AREA_EXPANSION")
        self.assertEqual(payload["version"], 1)
        for key, relative in [("site_sha256", builder.SITE_PATH),
                              ("base_cameras_sha256", builder.BASE_CAMERAS_PATH),
                              ("gis_expansion_sha256", builder.GIS_EXPANSION_PATH)]:
            self.assertEqual(payload[key], self.digest(relative))
        self.assertEqual(payload["source"], {"path": builder.SOURCE_PATH, "sha256": self.digest(builder.SOURCE_PATH)})
        self.assertEqual(payload["selection"]["scope_sha256"], self.digest(builder.SCOPE_PATH))
        self.assertEqual(self.all_inputs(), before)

    def test_bad_source_crs_and_invalid_points_outside_scope_are_rejected(self):
        original = copy.deepcopy(self.source)
        for mutation in [
            lambda s: s.update(crs={"properties": {"name": "EPSG:3857"}}),
            lambda s: s["features"][-1]["geometry"].update(type="LineString"),
            lambda s: s["features"][-1]["geometry"].update(coordinates=[float("nan"), 37]),
            lambda s: s["features"][-1]["geometry"].update(coordinates=[181, 37]),
        ]:
            with self.subTest(mutation=mutation):
                changed = copy.deepcopy(original)
                mutation(changed)
                self.save(builder.SOURCE_PATH, changed)
                with self.assertRaises(ValueError):
                    builder.build(self.repo)

    def test_stale_base_source_and_changed_retained_records_fail(self):
        original = copy.deepcopy(self.base_cameras)
        for mutation in [
            lambda c: c.update(site_sha256="0" * 64),
            lambda c: c["source"].update(sha256="0" * 64),
            lambda c: c["source"].update(path="another-cctv.geojson"),
            lambda c: c["cameras"][0]["position"].__setitem__(0, 1),
            lambda c: c["cameras"][0].update(height_m=5),
        ]:
            with self.subTest(mutation=mutation):
                changed = copy.deepcopy(original)
                mutation(changed)
                self.save(builder.BASE_CAMERAS_PATH, changed)
                with self.assertRaisesRegex(ValueError, "base cameras"):
                    builder.build(self.repo)

    def test_stale_expansion_site_frame_scope_shape_and_sources_fail(self):
        original = copy.deepcopy(self.expansion)
        for mutation in [
            lambda e: e.update(base_site_sha256="0" * 64),
            lambda e: e["frame"]["origin"].__setitem__(0, 0),
            lambda e: e["selection"].update(scope_sha256="0" * 64),
            lambda e: e["selection"].update(display_buffer_m=21),
            lambda e: e["selection"]["geometry"]["coordinates"][0][0].__setitem__(0, 126),
            lambda e: e["sources"][0].update(sha256="0" * 64),
            lambda e: e["sources"][1].update(sha256="0" * 64),
        ]:
            with self.subTest(mutation=mutation):
                changed = copy.deepcopy(original)
                mutation(changed)
                self.save(builder.GIS_EXPANSION_PATH, changed)
                with self.assertRaisesRegex(ValueError, "GIS expansion"):
                    builder.build(self.repo)

    def test_invalid_scope_and_changed_actual_boundary_source_fail(self):
        original = copy.deepcopy(self.scope)
        for mutation in [
            lambda s: s.update(display_buffer_m=-1),
            lambda s: s.update(display_buffer_m=True),
            lambda s: s.update(metric_crs="EPSG:3857"),
            lambda s: s["geometry"]["coordinates"][0].pop(),
            lambda s: s["geometry"].update(coordinates=[[[127, 37]] * 4]),
            lambda s: s["boundary_source"].update(path="../outside.json"),
        ]:
            with self.subTest(mutation=mutation):
                self.scope = copy.deepcopy(original)
                mutation(self.scope)
                self.write_fixture()
                with self.assertRaises(ValueError):
                    builder.build(self.repo)
        self.scope = original
        self.write_fixture()
        self.save_bytes(self.boundary_path, b"changed boundary source")
        with self.assertRaisesRegex(ValueError, "boundary source SHA-256"):
            builder.build(self.repo)

    def test_invalid_input_preserves_previous_output(self):
        previous = self.seed_output()
        self.expansion["base_site_sha256"] = "0" * 64
        self.save(builder.GIS_EXPANSION_PATH, self.expansion)
        with self.assertRaises(ValueError):
            builder.write_camera_expansion(self.repo)
        self.assertEqual((self.repo / builder.OUTPUT_PATH).read_bytes(), previous)

    def test_input_change_during_preparation_is_detected_without_publication(self):
        previous = self.seed_output()
        original = builder.make_payload

        def change_after_read(*args):
            payload = original(*args)
            self.save_bytes(builder.SCOPE_PATH, b"changed after scope calculation")
            return payload

        with patch.object(builder, "make_payload", side_effect=change_after_read):
            with self.assertRaisesRegex(ValueError, "Input changed"):
                builder.write_camera_expansion(self.repo)
        self.assertEqual((self.repo / builder.OUTPUT_PATH).read_bytes(), previous)

    def test_final_hash_check_catches_changed_input_and_removes_temporary_output(self):
        previous = self.seed_output()
        original = builder.verify_inputs
        calls = 0

        def change_before_publish(paths, hashes):
            nonlocal calls
            calls += 1
            if calls == 2:
                self.save_bytes(self.boundary_path, b"changed while output was prepared")
            original(paths, hashes)

        with patch.object(builder, "verify_inputs", side_effect=change_before_publish):
            with self.assertRaisesRegex(ValueError, "Input changed"):
                builder.write_camera_expansion(self.repo)
        self.assertEqual(calls, 2)
        self.assertEqual((self.repo / builder.OUTPUT_PATH).read_bytes(), previous)
        self.assertEqual(list((self.repo / builder.OUTPUT_PATH).parent.glob(".camera-expansion-*.tmp")), [])

    def test_failed_atomic_replace_keeps_previous_output_and_inputs(self):
        previous = self.seed_output()
        before = self.all_inputs()
        with patch.object(builder.os, "replace", side_effect=PermissionError("output is busy")):
            with self.assertRaises(PermissionError):
                builder.write_camera_expansion(self.repo)
        self.assertEqual((self.repo / builder.OUTPUT_PATH).read_bytes(), previous)
        self.assertEqual(self.all_inputs(), before)
        self.assertEqual(list((self.repo / builder.OUTPUT_PATH).parent.glob(".camera-expansion-*.tmp")), [])


    def test_team_site_appends_with_separate_source_and_keeps_public_rows(self):
        public = builder.build(self.repo)
        feature = self.feature([85, 15], "팀 지점")
        feature["properties"]["cctv_site_id"] = builder.cctv_site_id(*feature["geometry"]["coordinates"])
        self.team_source["features"] = [feature]
        self.write_fixture()
        payload = builder.build(self.repo)
        self.assertEqual(payload["cameras"][:-1], public["cameras"])
        self.assertEqual(payload["display_order"][:-1], public["display_order"])
        team = payload["cameras"][-1]
        self.assertEqual(team["id"], feature["properties"]["cctv_site_id"])
        self.assertIsNone(team["source_feature_index"])
        self.assertEqual(team["team_source_feature_index"], 0)
        self.assertEqual(team["position"], [85, 15])
        self.assertEqual(team["lonlat"], feature["geometry"]["coordinates"])
        self.assertEqual(team["source_path"], builder.TEAM_SOURCE_PATH)
        self.assertEqual(payload["team_source"], {"path": builder.TEAM_SOURCE_PATH,
                                                "sha256": self.digest(builder.TEAM_SOURCE_PATH)})
        self.assertEqual(team["source_sha256"], payload["team_source"]["sha256"])

    def test_invalid_or_missing_team_catalog_preserves_previous_output(self):
        previous = self.seed_output()
        valid = self.feature([85, 15], "팀 지점")
        valid["properties"]["cctv_site_id"] = builder.cctv_site_id(*valid["geometry"]["coordinates"])
        duplicate_public = copy.deepcopy(self.source["features"][1])
        duplicate_public["properties"]["cctv_site_id"] = builder.cctv_site_id(*duplicate_public["geometry"]["coordinates"])
        stale = copy.deepcopy(valid)
        stale["geometry"]["coordinates"] = self.lonlat([86, 15])
        outside = self.feature([150, 15], "밖")
        outside["properties"]["cctv_site_id"] = builder.cctv_site_id(*outside["geometry"]["coordinates"])
        malformed = copy.deepcopy(valid)
        malformed["geometry"]["type"] = "LineString"
        for features in ([stale], [duplicate_public], [valid, valid], [outside], [malformed]):
            with self.subTest(features=features):
                self.save(builder.TEAM_SOURCE_PATH, {"type": "FeatureCollection", "features": features})
                with self.assertRaises(ValueError):
                    builder.write_camera_expansion(self.repo)
                self.assertEqual((self.repo / builder.OUTPUT_PATH).read_bytes(), previous)
        (self.repo / builder.TEAM_SOURCE_PATH).unlink()
        with self.assertRaises(FileNotFoundError):
            builder.write_camera_expansion(self.repo)
        self.assertEqual((self.repo / builder.OUTPUT_PATH).read_bytes(), previous)


class LocalCameraExpansionTests(unittest.TestCase):
    @unittest.skipUnless(all((builder.REPO / p).is_file() for p in
                            [builder.SITE_PATH, builder.BASE_CAMERAS_PATH, builder.GIS_EXPANSION_PATH,
                             builder.SCOPE_PATH, builder.SOURCE_PATH]), "local GIS expansion inputs are unavailable")
    def test_current_full_scope_appends_team_site_preserving_public_camera_numbers(self):
        watched = [builder.SITE_PATH, builder.BASE_CAMERAS_PATH, builder.GIS_EXPANSION_PATH,
                   builder.SCOPE_PATH, builder.SOURCE_PATH, "web/data/segments.geojson"]
        before = {p: builder.sha256((builder.REPO / p).read_bytes()) for p in watched}
        payload = builder.build()
        prior_indices = [36, 40, 41, 45, 46, 49, 58, 62, 63, 65, 67, 68]
        self.assertEqual([camera["source_feature_index"] for camera in payload["cameras"][:12]], prior_indices)
        base = json.loads((builder.REPO / builder.BASE_CAMERAS_PATH).read_bytes())
        self.assertEqual([c["source_feature_index"] for c in base["cameras"]], [51, 52, 54, 56])
        source = json.loads((builder.REPO / builder.SOURCE_PATH).read_bytes())
        scope = json.loads((builder.REPO / builder.SCOPE_PATH).read_bytes())
        self.assertEqual(scope["selection_mode"], "all_available_gis")
        merged = base["cameras"] + payload["cameras"]
        self.assertEqual(len(merged), 105)
        self.assertEqual(len(payload["cameras"]), 101)
        self.assertEqual({camera["source_feature_index"] for camera in merged[:104]}, set(range(len(source["features"]))))
        self.assertEqual(len({camera["id"] for camera in merged}), len(merged))
        self.assertEqual(merged[13]["source_feature_index"], 65)
        self.assertEqual(merged[13]["position"], [146.06, 186.331])
        self.assertEqual(payload["display_order"], [camera["id"] for camera in payload["cameras"]])
        self.assertEqual([camera["source_feature_index"] for camera in payload["cameras"][12:100]],
                         sorted(set(range(len(source["features"]))) - set(prior_indices) - {51, 52, 54, 56}))
        for camera in merged[:104]:
            original = source["features"][camera["source_feature_index"]]
            self.assertEqual(camera["lonlat"], original["geometry"]["coordinates"])
            self.assertEqual(camera["source_properties"], original["properties"])
        team = json.loads((builder.REPO / builder.TEAM_SOURCE_PATH).read_bytes())["features"][0]
        self.assertEqual(merged[104]["id"], team["properties"]["cctv_site_id"])
        self.assertEqual(merged[104]["lonlat"], team["geometry"]["coordinates"])
        self.assertIsNone(merged[104]["source_feature_index"])
        self.assertEqual(payload["frame"], base["frame"])
        self.assertEqual(before, {p: builder.sha256((builder.REPO / p).read_bytes()) for p in watched})


if __name__ == "__main__":
    unittest.main()
