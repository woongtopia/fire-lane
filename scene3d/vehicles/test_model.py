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

    def points(self, category=None, exclude=None):
        points = []
        for n in self.doc['nodes'][1:]:
            cat = n['extras']['category']
            if (category is not None and cat != category) or cat == exclude:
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
        wheels = [n for n in self.doc['nodes'][1:] if n['name'].startswith('wheel_')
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
                    self.assertGreater(sum(x*y for x,y in zip(cross,norms[i],strict=True)),0)
                a = self.doc['accessors'][p['attributes']['POSITION']]
                lo,hi = self.bounds(coords)
                for i in range(3):
                    self.assertAlmostEqual(lo[i],a['min'][i],places=6)
                    self.assertAlmostEqual(hi[i],a['max'][i],places=6)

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
