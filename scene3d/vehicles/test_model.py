"""생성된 GLB의 실제 정점·법선과 첨부 치수를 검사한다. 현장 검증이 아니다."""
import copy
import json
import math
import struct
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import build_model
from build_model import encode_glb, make_meshes

HERE = Path(__file__).resolve().parent


class ModelTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.profile = json.loads((HERE/'profile.json').read_text(encoding='utf-8'))
        cls.encoded = encode_glb(cls.profile, make_meshes(cls.profile))
        _, _, total = struct.unpack_from('<4sII', cls.encoded)
        assert total == len(cls.encoded)
        json_length, kind = struct.unpack_from('<I4s', cls.encoded, 12)
        assert kind == b'JSON'
        cls.doc = json.loads(cls.encoded[20:20+json_length])
        binary_length, kind = struct.unpack_from('<I4s', cls.encoded, 20+json_length)
        assert kind == b'BIN\x00'
        cls.binary = cls.encoded[28+json_length:]
        assert len(cls.binary) == binary_length

    def values(self, index):
        a = self.doc['accessors'][index]
        v = self.doc['bufferViews'][a['bufferView']]
        self.assertEqual(a['componentType'], 5126)
        self.assertEqual(a['type'], 'VEC3')
        self.assertEqual(v['byteOffset'] % 4, 0)
        start = v['byteOffset']
        end = start + v['byteLength']
        self.assertLessEqual(end, len(self.binary))
        values = list(struct.iter_unpack('<3f', self.binary[start:end]))
        self.assertEqual(len(values), a['count'])
        return values

    def points(self, category=None, exclude=None, name=None):
        points = []
        for n in self.doc['nodes']:
            for transform in ('matrix', 'translation', 'rotation', 'scale'):
                self.assertNotIn(transform, n, '외곽 검사는 변환 없는 실제 GLB 좌표를 사용한다.')
            if 'mesh' not in n:
                continue
            cat = n['extras']['category']
            if ((category is not None and cat != category) or cat == exclude
                    or (name is not None and n['name'] != name)):
                continue
            for p in self.doc['meshes'][n['mesh']]['primitives']:
                points += self.values(p['attributes']['POSITION'])
        return points

    def bounds(self, points):
        return ([min(p[i] for p in points) for i in range(3)],
                [max(p[i] for p in points) for i in range(3)])

    def test_document_dimensions_and_measured_geometry(self):
        d = self.profile['dimensions_m']
        self.assertEqual((d['length'],d['body_width'],d['height']), (4.485,1.855,1.635))
        lo,hi = self.bounds(self.points(exclude='mirror'))
        for measured, expected in zip([hi[i]-lo[i] for i in range(3)], [4.485,1.635,1.855], strict=True):
            self.assertAlmostEqual(measured, expected, places=6)
        body_lo,body_hi = self.bounds(self.points(category='body'))
        self.assertAlmostEqual(body_hi[2]-body_lo[2],1.855,places=6)

    def test_provisional_mirrors_are_separate_and_measured(self):
        lo,hi = self.bounds(self.points())
        self.assertAlmostEqual(hi[2]-lo[2],2.1,places=6)
        self.assertEqual(self.profile['mirror_width_status'],'PROVISIONAL_MODEL_VALUE')
        self.assertFalse(self.profile['source']['external_catalog_verified'])
        self.assertEqual(self.profile['geometry_status'],'SIMPLIFIED_MODEL')

    def test_bottom_center_and_four_contacting_wheels(self):
        lo,hi = self.bounds(self.points())
        self.assertAlmostEqual(lo[1],0,places=7)
        self.assertAlmostEqual(lo[0]+hi[0],0,places=7)
        self.assertAlmostEqual(lo[2]+hi[2],0,places=7)
        wheels = [n for n in self.doc['nodes'][1:] if n['extras']['category'] == 'wheel'
                  and n['name'].startswith('wheel_')
                  and not n['name'].endswith(('_rim','_hub'))]
        self.assertEqual(len(wheels),4)
        for n in wheels:
            p = self.doc['meshes'][n['mesh']]['primitives'][0]
            points = self.values(p['attributes']['POSITION'])
            self.assertAlmostEqual(min(v[1] for v in points),0,places=7)
        self.assertEqual(self.profile['frame']['anchor'],'bottom_center')
        self.assertEqual(self.profile['frame']['status'],'MODEL_PREVIEW_PROPOSAL')

    def test_front_is_positive_x_and_file_has_no_external_dependencies(self):
        self.assertEqual(struct.unpack_from('<4sI',self.encoded),(b'glTF',2))
        self.assertEqual(self.profile['frame']['forward'],'+X')
        for n in self.doc['nodes'][1:]:
            if n['name'] in ('front_lamps','rear_lamps'):
                p = self.doc['meshes'][n['mesh']]['primitives'][0]
                xs = [v[0] for v in self.values(p['attributes']['POSITION'])]
                self.assertTrue(all(x > 0 for x in xs) if n['name']=='front_lamps' else all(x < 0 for x in xs))
        self.assertFalse(any('uri' in b for b in self.doc['buffers']))
        self.assertNotIn('images',self.doc)
        self.assertNotIn('extensionsRequired',self.doc)

    def test_finite_triangles_unit_normals_and_accessor_bounds(self):
        for mesh in self.doc['meshes']:
            for p in mesh['primitives']:
                coords = self.values(p['attributes']['POSITION'])
                norms = self.values(p['attributes']['NORMAL'])
                self.assertEqual(len(coords),len(norms))
                self.assertEqual(len(coords)%3,0)
                self.assertTrue(all(math.isfinite(v) for point in coords+norms for v in point))
                for n in norms:
                    self.assertAlmostEqual(sum(v*v for v in n),1,places=5)
                for i in range(0,len(coords),3):
                    a,b,c = coords[i:i+3]
                    u=[b[j]-a[j] for j in range(3)]
                    v=[c[j]-a[j] for j in range(3)]
                    cross=(u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0])
                    self.assertGreater(sum(x*x for x in cross),1e-16)
                    for normal in norms[i:i+3]:
                        self.assertGreater(sum(x*y for x,y in zip(cross,normal,strict=True)),0)
                a = self.doc['accessors'][p['attributes']['POSITION']]
                lo,hi = self.bounds(coords)
                for i in range(3):
                    self.assertAlmostEqual(lo[i],a['min'][i],places=6)
                    self.assertAlmostEqual(hi[i],a['max'][i],places=6)

    def test_suv_detail_groups_remain_visible_geometry_with_bounded_cost(self):
        # 디테일 수를 고정하지 않는다. 식별에 필요한 외장 부품의 실제 정점과
        # 렌더링 예산을 함께 검사해, 외형 개선이 무제한 draw call로 늘지 않게 한다.
        for name in ('front_grille', 'front_lamps', 'rear_lamps', 'wheel_arch_trim',
                     'window_surrounds', 'body_panel_seams', 'brightwork', 'lamp_inserts'):
            with self.subTest(part=name):
                points = self.points(name=name)
                self.assertGreaterEqual(len(points), 3, '부품 이름만 있고 실제 형상이 없다.')
                lower, upper = self.bounds(points)
                self.assertGreater(sum((upper[i]-lower[i])**2 for i in range(3)), 1e-6)
        self.assertLessEqual(len(self.encoded), 2*1024*1024)
        self.assertLessEqual(len(self.doc['meshes']), 32)
        self.assertLessEqual(sum(len(mesh['primitives']) for mesh in self.doc['meshes']), 32)
        self.assertLessEqual(sum(self.doc['accessors'][p['attributes']['POSITION']]['count']//3
                                 for mesh in self.doc['meshes'] for p in mesh['primitives']), 12000)

    def test_paint_glass_tires_and_lamps_keep_distinct_opaque_materials(self):
        self.assertLessEqual(len(self.doc['materials']), 10)
        assignments = {}
        for name in ('body_shell', 'windows', 'wheel_front_left', 'front_lamps', 'rear_lamps'):
            node = next(n for n in self.doc['nodes'] if n['name'] == name)
            primitive = self.doc['meshes'][node['mesh']]['primitives'][0]
            assignments[name] = primitive['material']
        self.assertEqual(len(set(assignments.values())), len(assignments))
        for material in self.doc['materials']:
            pbr = material['pbrMetallicRoughness']
            self.assertEqual(material.get('alphaMode', 'OPAQUE'), 'OPAQUE')
            self.assertEqual(pbr['baseColorFactor'][3], 1)
            for value in (*pbr['baseColorFactor'][:3], pbr['roughnessFactor'], pbr['metallicFactor']):
                self.assertTrue(math.isfinite(value) and 0 <= value <= 1)
        paint = self.doc['materials'][assignments['body_shell']]['pbrMetallicRoughness']
        glass = self.doc['materials'][assignments['windows']]['pbrMetallicRoughness']
        rubber = self.doc['materials'][assignments['wheel_front_left']]['pbrMetallicRoughness']
        self.assertLess(max(paint['baseColorFactor'][:3]), .95, '도장을 순백색으로 채우지 않는다.')
        self.assertGreater(sum(paint['baseColorFactor'][:3]), sum(glass['baseColorFactor'][:3]))
        self.assertGreater(rubber['roughnessFactor'], paint['roughnessFactor'])

    def test_windows_are_outside_cabin_surfaces_on_all_four_sides(self):
        # 생성기 표면식을 가져오지 않고 실제 삼각면에 투영한다. 창문이 차체에
        # 묻히거나 멀리 떠 있으면 재질을 개선해도 CCTV에서 제대로 보이지 않는다.
        cabin = self.points(name='cabin_and_roof')
        node = next(n for n in self.doc['nodes'] if n['name'] == 'windows')
        seen = set()
        for primitive in self.doc['meshes'][node['mesh']]['primitives']:
            points = self.values(primitive['attributes']['POSITION'])
            normals = self.values(primitive['attributes']['NORMAL'])
            for start in range(0, len(points), 3):
                normal = normals[start]
                axis = 0 if abs(normal[0]) > abs(normal[2]) else 2
                sign = 1 if normal[axis] > 0 else -1
                seen.add((axis, sign))
                flat = [i for i in range(3) if i != axis]
                triangle = points[start:start+3]
                center = tuple(sum(p[i] for p in triangle)/3 for i in range(3))
                for sample in [*triangle, center]:
                    u_axis, v_axis = flat
                    x, y = sample[u_axis], sample[v_axis]
                    surfaces = []
                    for offset in range(0, len(cabin), 3):
                        a, b, c = cabin[offset:offset+3]
                        ax, ay = a[u_axis], a[v_axis]
                        bx, by = b[u_axis], b[v_axis]
                        cx, cy = c[u_axis], c[v_axis]
                        det = (by-cy)*(ax-cx)+(cx-bx)*(ay-cy)
                        if abs(det) < 1e-9:
                            continue
                        u = ((by-cy)*(x-cx)+(cx-bx)*(y-cy))/det
                        v = ((cy-ay)*(x-cx)+(ax-cx)*(y-cy))/det
                        w = 1-u-v
                        if min(u, v, w) >= -1e-6:
                            surfaces.append(sign*(u*a[axis]+v*b[axis]+w*c[axis]))
                    self.assertTrue(surfaces, f'창문 아래 차체 표면이 없다: {sample}')
                    gap = sign*sample[axis]-max(surfaces)
                    self.assertGreater(gap, .0005, f'창문이 차체 표면에 묻힘: {sample}')
                    self.assertLess(gap, .02, f'창문이 차체에서 뜸: {sample}')
        self.assertEqual(seen, {(0, -1), (0, 1), (2, -1), (2, 1)})

    def test_invalid_dimensions_fail_before_serialization(self):
        for value in (0,-1,float('nan'),float('inf'),True,'4.485'):
            profile=copy.deepcopy(self.profile)
            profile['dimensions_m']['length']=value
            with self.assertRaises(ValueError):
                make_meshes(profile)
        profile=copy.deepcopy(self.profile)
        profile['dimensions_m']['mirror_width']=1.0
        with self.assertRaises(ValueError):
            make_meshes(profile)

    def test_repeat_build_is_identical_and_saved_asset_matches(self):
        self.assertEqual(self.encoded,encode_glb(self.profile,make_meshes(self.profile)))
        self.assertEqual(self.encoded,(HERE/'generated'/self.profile['asset']).read_bytes())
        self.assertEqual(self.profile,json.loads((HERE/'generated/model-info.json').read_text(encoding='utf-8')))

    def test_libm_roundoff_preserves_exact_model_bytes(self):
        # Simulate a one-ULP libm difference on curved surfaces. Exact cardinal
        # results stay fixed: changing sin(pi/2)=1 would move wheel contact
        # points, unlike the planar-normal cancellation reported on Windows.
        original_sin, original_cos = math.sin, math.cos

        def perturbed(function, direction):
            def evaluate(angle):
                value = function(angle)
                if 1e-12 < abs(value) < 1-1e-12:
                    return math.nextafter(value, direction)
                return value
            return evaluate

        for direction in (-math.inf, math.inf):
            for functions in (('sin',), ('cos',), ('sin', 'cos')):
                with self.subTest(direction=direction, functions=functions):
                    sin = perturbed(original_sin, direction) if 'sin' in functions else original_sin
                    cos = perturbed(original_cos, direction) if 'cos' in functions else original_cos
                    with patch.object(build_model.math, 'sin', sin), patch.object(build_model.math, 'cos', cos):
                        actual = encode_glb(self.profile, make_meshes(self.profile))
                    self.assertEqual(actual, self.encoded)

    def test_build_writes_utf8_lf_without_changing_profile_or_geometry(self):
        source = (HERE/'profile.json').read_bytes()
        with tempfile.TemporaryDirectory(prefix='firelane-vehicle-test-') as directory:
            root = Path(directory)
            (root/'profile.json').write_bytes(source)
            with patch.object(build_model, 'HERE', root), patch('builtins.print'):
                build_model.build()
            info = (root/'generated/model-info.json').read_bytes()
            expected = (json.dumps(self.profile, ensure_ascii=False, indent=2)+'\n').encode('utf-8')
            self.assertEqual(info, expected)
            self.assertNotIn(b'\r', info)
            self.assertFalse(info.startswith(b'\xef\xbb\xbf'))
            self.assertTrue(info.endswith(b'\n'))
            self.assertEqual(json.loads(info), self.profile)
            self.assertEqual((root/'generated'/self.profile['asset']).read_bytes(), self.encoded)
            self.assertEqual((root/'profile.json').read_bytes(), source)
        self.assertEqual((HERE/'profile.json').read_bytes(), source)


if __name__ == '__main__':
    unittest.main()
