"""미러 없는 소방펌프차 GLB의 정점, 출처 상태, 재생성 결과를 검사한다."""
import copy
import json
import math
import struct
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import build_fire_engine
from build_fire_engine import encode_model, make_meshes

HERE = Path(__file__).resolve().parent


class FireEngineModelTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.profile = json.loads((HERE/'fire-engine-profile.json').read_text(encoding='utf-8'))
        cls.encoded = encode_model(cls.profile)
        magic, version, total = struct.unpack_from('<4sII', cls.encoded)
        assert (magic, version, total) == (b'glTF', 2, len(cls.encoded))
        json_length, kind = struct.unpack_from('<I4s', cls.encoded, 12)
        assert kind == b'JSON'
        cls.doc = json.loads(cls.encoded[20:20+json_length])
        binary_length, kind = struct.unpack_from('<I4s', cls.encoded, 20+json_length)
        assert kind == b'BIN\x00'
        cls.binary = cls.encoded[28+json_length:]
        assert len(cls.binary) == binary_length

    def values(self, index):
        accessor = self.doc['accessors'][index]
        view = self.doc['bufferViews'][accessor['bufferView']]
        self.assertEqual(accessor['componentType'], 5126)
        self.assertEqual(accessor['type'], 'VEC3')
        self.assertEqual(view['byteOffset'] % 4, 0)
        start = view['byteOffset']
        end = start+view['byteLength']
        self.assertLessEqual(end, len(self.binary))
        values = list(struct.iter_unpack('<3f', self.binary[start:end]))
        self.assertEqual(len(values), accessor['count'])
        return values

    def points(self, name=None):
        points = []
        for node in self.doc['nodes'][1:]:
            if name is not None and node['name'] != name:
                continue
            for primitive in self.doc['meshes'][node['mesh']]['primitives']:
                points.extend(self.values(primitive['attributes']['POSITION']))
        return points

    @staticmethod
    def bounds(points):
        return ([min(point[i] for point in points) for i in range(3)],
                [max(point[i] for point in points) for i in range(3)])

    def test_binary_dimensions_match_representative_not_specification_maxima(self):
        self.assertEqual(self.profile['dimensions_m'], {'length': 7.54, 'body_width': 2.31, 'height': 2.97})
        lower, upper = self.bounds(self.points())
        for axis, expected in enumerate((7.54, 2.97, 2.31)):
            self.assertAlmostEqual(upper[axis]-lower[axis], expected, places=6)
        self.assertAlmostEqual(lower[1], 0, places=7)
        self.assertAlmostEqual(lower[0]+upper[0], 0, places=7)
        self.assertAlmostEqual(lower[2]+upper[2], 0, places=7)
        self.assertEqual(self.doc['nodes'][0]['extras'], self.profile)

    def test_mirror_omission_does_not_claim_verified_source_width_scope(self):
        self.assertEqual(self.profile['size_basis'], 'BODY_ONLY')
        self.assertEqual(self.profile['mirror_width_status'], 'NOT_MODELED')
        self.assertNotIn('mirror_width', self.profile['dimensions_m'])
        self.assertFalse(any(node.get('extras', {}).get('category') == 'mirror' for node in self.doc['nodes']))
        source = self.profile['source']
        self.assertEqual(source['ledger_ref'], 'sources.yaml#nfa_vehicle_spec_2024')
        self.assertEqual(source['dimension_status'], 'DOCUMENT_REPRESENTATIVE_VALUES')
        self.assertEqual(source['width_scope'], 'SOURCE_UNSPECIFIED')
        self.assertEqual(source['kind'], 'OFFICIAL_PDF')
        self.assertEqual(source['page'], 1)
        self.assertEqual(source['sha256'], source['registered_sha256'])
        self.assertTrue(source['source_hash_reverified'])
        self.assertTrue(source['external_catalog_verified'])
        self.assertIn('미확인', source['body_width_basis'])

    def test_wheels_touch_ground_and_front_faces_positive_x(self):
        wheels = [node for node in self.doc['nodes'][1:]
                  if node['name'].startswith('wheel_') and not node['name'].endswith(('_rim', '_hub'))]
        self.assertEqual(len(wheels), 4)
        for wheel in wheels:
            self.assertAlmostEqual(min(point[1] for point in self.points(wheel['name'])), 0, places=7)
        self.assertTrue(all(point[0] > 0 for point in self.points('front_lamps')))
        self.assertTrue(all(point[0] < 0 for point in self.points('rear_lamps')))
        self.assertEqual(self.profile['frame']['forward'], '+X')
        self.assertEqual(self.profile['frame']['anchor'], 'bottom_center')

    def test_finite_triangles_outward_unit_normals_and_accessor_bounds(self):
        for mesh in self.doc['meshes']:
            for primitive in mesh['primitives']:
                points = self.values(primitive['attributes']['POSITION'])
                normals = self.values(primitive['attributes']['NORMAL'])
                self.assertEqual(len(points), len(normals))
                self.assertEqual(len(points) % 3, 0)
                self.assertTrue(all(math.isfinite(value) for point in points+normals for value in point))
                for normal in normals:
                    self.assertAlmostEqual(sum(value*value for value in normal), 1, places=5)
                for i in range(0, len(points), 3):
                    a, b, c = points[i:i+3]
                    u = [b[j]-a[j] for j in range(3)]
                    v = [c[j]-a[j] for j in range(3)]
                    cross = (u[1]*v[2]-u[2]*v[1], u[2]*v[0]-u[0]*v[2], u[0]*v[1]-u[1]*v[0])
                    self.assertGreater(sum(value*value for value in cross), 1e-16)
                    self.assertGreater(sum(x*y for x,y in zip(cross,normals[i],strict=True)), 0)
                accessor = self.doc['accessors'][primitive['attributes']['POSITION']]
                lower, upper = self.bounds(points)
                for axis in range(3):
                    self.assertAlmostEqual(lower[axis], accessor['min'][axis], places=6)
                    self.assertAlmostEqual(upper[axis], accessor['max'][axis], places=6)

    def test_self_contained_fire_engine_details_and_materials(self):
        names = {node['name'] for node in self.doc['nodes']}
        self.assertTrue({'crew_cab', 'equipment_shutters', 'roof_ladder', 'roof_suction_hoses', 'emergency_beacons_red'} <= names)
        self.assertFalse(any('uri' in buffer for buffer in self.doc['buffers']))
        self.assertNotIn('images', self.doc)
        self.assertNotIn('extensionsRequired', self.doc)
        paint = self.doc['materials'][0]['pbrMetallicRoughness']['baseColorFactor']
        self.assertGreater(paint[0], max(paint[1:3])*5)

    def test_side_windows_stay_outside_actual_cab_triangles(self):
        # 생성기의 폭 계산을 복제하지 않고 GLB 삼각면에 직접 투영해 교차를 검사한다.
        cab = self.points('crew_cab')
        glass = self.points('crew_windows')
        checked = 0
        for start in range(0, 24, 3):  # 양쪽 측면 유리 4장, 전면 유리는 제외
            triangle = glass[start:start+3]
            center = tuple(sum(p[axis] for p in triangle)/3 for axis in range(3))
            for x, y, z in [*triangle, center]:
                surfaces = []
                for i in range(0, len(cab), 3):
                    a, b, c = cab[i:i+3]
                    if min(p[1] for p in (a,b,c)) < 1.729 or not all(p[2]*z > 0 for p in (a,b,c)):
                        continue
                    det = (b[1]-c[1])*(a[0]-c[0])+(c[0]-b[0])*(a[1]-c[1])
                    if abs(det) < 1e-8:
                        continue
                    u = ((b[1]-c[1])*(x-c[0])+(c[0]-b[0])*(y-c[1]))/det
                    v = ((c[1]-a[1])*(x-c[0])+(a[0]-c[0])*(y-c[1]))/det
                    w = 1-u-v
                    if min(u,v,w) >= -1e-6:
                        surfaces.append(u*a[2]+v*b[2]+w*c[2])
                self.assertTrue(surfaces, '유리 아래에 승무원실 측면이 있어야 합니다.')
                for surface_z in surfaces:
                    self.assertAlmostEqual(abs(z)-abs(surface_z), .004, places=6)
                checked += 1
        self.assertEqual(checked, 32)

    def test_invalid_dimensions_and_mirror_conflict_fail_before_encoding(self):
        for key in ('length', 'body_width', 'height'):
            for value in (0, -1, float('nan'), float('inf'), True, '7.54'):
                profile = copy.deepcopy(self.profile)
                profile['dimensions_m'][key] = value
                with self.assertRaises(ValueError):
                    make_meshes(profile)
        profile = copy.deepcopy(self.profile)
        profile['dimensions_m']['mirror_width'] = 2.5
        with self.assertRaises(ValueError):
            make_meshes(profile)

    def test_generated_assets_are_reproducible_and_match_metadata(self):
        self.assertEqual(encode_model(self.profile), self.encoded)
        self.assertEqual((HERE/'generated'/self.profile['asset']).read_bytes(), self.encoded)
        self.assertEqual(json.loads((HERE/'generated/fire-engine-info.json').read_text(encoding='utf-8')), self.profile)

    def test_build_writes_only_fire_engine_outputs_with_utf8_lf(self):
        source = (HERE/'fire-engine-profile.json').read_bytes()
        with tempfile.TemporaryDirectory(prefix='firelane-fire-engine-test-') as directory:
            root = Path(directory)
            (root/'fire-engine-profile.json').write_bytes(source)
            with patch.object(build_fire_engine, 'HERE', root), patch('builtins.print'):
                build_fire_engine.build()
            self.assertEqual({path.name for path in (root/'generated').iterdir()}, {'fire-engine.glb', 'fire-engine-info.json'})
            info = (root/'generated/fire-engine-info.json').read_bytes()
            self.assertNotIn(b'\r', info)
            self.assertFalse(info.startswith(b'\xef\xbb\xbf'))
            self.assertEqual(info, (json.dumps(self.profile, ensure_ascii=False, indent=2)+'\n').encode('utf-8'))
            self.assertEqual((root/'generated/fire-engine.glb').read_bytes(), self.encoded)
            self.assertEqual((root/'fire-engine-profile.json').read_bytes(), source)


if __name__ == '__main__':
    unittest.main()
