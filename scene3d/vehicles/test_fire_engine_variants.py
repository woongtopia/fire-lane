"""등록된 규격 상한으로 만든 경형펌프차·소형사다리차의 실제 GLB와 출처 표시를 검사한다."""
import copy
import json
import math
import struct
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import build_fire_engine_variants
import yaml
from build_fire_engine_variants import encode_model, make_meshes

HERE = Path(__file__).resolve().parent
VARIANTS = (
    {
        'base': 'fire-engine-light-pump',
        'model_id': 'fire-engine-light-pump-v1',
        'ledger_item': 'pump_light',
        'dimensions': {'length': 5.2, 'body_width': 1.9, 'height': 2.8},
        'wheel_count': 4,
        'cab': 'compact_cab',
        'details': {'compact_cab', 'pump_equipment_body', 'equipment_shutters'},
    },
    {
        'base': 'fire-engine-small-ladder',
        'model_id': 'fire-engine-small-ladder-v1',
        'ledger_item': 'ladder_small',
        'dimensions': {'length': 8.5, 'body_width': 2.5, 'height': 3.8},
        'wheel_count': 4,
        'cab': 'ladder_cab',
        'details': {'ladder_cab', 'stowed_ladder_stage_1', 'stowed_ladder_stage_2', 'stowed_ladder_stage_3',
                    'stowed_basket', 'stowed_outriggers'},
    },
)


class FireEngineVariantsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cases = []
        for variant in VARIANTS:
            profile_bytes = (HERE/f"{variant['base']}-profile.json").read_bytes()
            profile = json.loads(profile_bytes)
            encoded = encode_model(profile)
            json_length, _ = struct.unpack_from('<I4s', encoded, 12)
            doc = json.loads(encoded[20:20+json_length])
            binary = encoded[28+json_length:]
            cls.cases.append((variant, profile_bytes, profile, encoded, doc, binary))
        cls.ledger = yaml.safe_load((HERE.parents[1]/'sources.yaml').read_text(encoding='utf-8'))

    def values(self, doc, binary, index):
        accessor = doc['accessors'][index]
        view = doc['bufferViews'][accessor['bufferView']]
        self.assertEqual(accessor['componentType'], 5126)
        self.assertEqual(accessor['type'], 'VEC3')
        self.assertGreater(accessor['count'], 0)
        self.assertEqual(view['buffer'], 0)
        self.assertNotIn('sparse', accessor)
        self.assertEqual(view.get('byteStride', 12), 12)
        view_start = view.get('byteOffset', 0)
        start = view_start + accessor.get('byteOffset', 0)
        end = start + accessor['count'] * 12
        self.assertEqual(start % 4, 0)
        self.assertLessEqual(end, view_start + view['byteLength'])
        self.assertLessEqual(view_start + view['byteLength'], len(binary))
        return list(struct.iter_unpack('<3f', binary[start:end]))

    def points(self, doc, binary, name=None):
        points = []
        # 이 생성기는 변환 없는 노드에 좌표를 기록한다. 변환이 생기면 단순
        # accessor 합계가 실제 외곽을 검사하는 척하지 않도록 여기서 실패한다.
        for node in doc['nodes']:
            for transform in ('matrix', 'translation', 'rotation', 'scale'):
                self.assertNotIn(transform, node)
            if 'mesh' not in node or (name is not None and node['name'] != name):
                continue
            for primitive in doc['meshes'][node['mesh']]['primitives']:
                points.extend(self.values(doc, binary, primitive['attributes']['POSITION']))
        self.assertTrue(points, f'실제 정점이 없는 부품: {name}')
        return points

    @staticmethod
    def bounds(points):
        return ([min(point[axis] for point in points) for axis in range(3)],
                [max(point[axis] for point in points) for axis in range(3)])

    def test_registered_dimensions_match_source_ledger_and_binary_extents(self):
        for variant, _, profile, _, doc, binary in self.cases:
            with self.subTest(model=variant['model_id']):
                registered = self.ledger['vehicle_profiles']['items'][variant['ledger_item']]
                self.assertEqual(profile['dimensions_m'], variant['dimensions'])
                for model_key, ledger_key in (('length', 'length_m'), ('body_width', 'width_m'),
                                              ('height', 'height_m')):
                    self.assertEqual(profile['dimensions_m'][model_key], registered[ledger_key])
                lower, upper = self.bounds(self.points(doc, binary))
                for axis, key in enumerate(('length', 'height', 'body_width')):
                    self.assertAlmostEqual(upper[axis]-lower[axis], profile['dimensions_m'][key], places=6)
                self.assertAlmostEqual(lower[1], 0, places=7)
                self.assertAlmostEqual(lower[0]+upper[0], 0, places=7)
                self.assertAlmostEqual(lower[2]+upper[2], 0, places=7)

    def test_specification_metadata_preserves_unverified_source_and_width_scope(self):
        for variant, _, profile, _, doc, _ in self.cases:
            with self.subTest(model=variant['model_id']):
                self.assertEqual(profile['model_id'], variant['model_id'])
                self.assertEqual(profile['object_role'], 'fire_engine')
                self.assertEqual(profile['geometry_status'], 'SIMPLIFIED_MODEL')
                self.assertEqual(profile['size_basis'], 'BODY_ONLY')
                self.assertEqual(profile['mirror_width_status'], 'NOT_MODELED')
                self.assertNotIn('mirror_width', profile['dimensions_m'])
                source = profile['source']
                self.assertEqual(source['kind'], 'REGISTERED_SPECIFICATION')
                self.assertEqual(source['dimension_status'], 'SPECIFICATION_UPPER_LIMITS')
                self.assertIsNone(source['page'])
                self.assertEqual(source['width_scope'], 'SOURCE_UNSPECIFIED')
                self.assertEqual(source['ledger_ref'],
                                 f"sources.yaml#vehicle_profiles.items.{variant['ledger_item']}")
                self.assertIs(source['source_hash_reverified'], False)
                self.assertIs(source['external_catalog_verified'], False)
                for key, expected in (('units', 'm'), ('forward', '+X'), ('up', '+Y'),
                                      ('anchor', 'bottom_center'), ('status', 'MODEL_PREVIEW_PROPOSAL')):
                    self.assertEqual(profile['frame'][key], expected)
                self.assertEqual(doc['nodes'][0]['extras'], profile)
                self.assertFalse(any('mirror' in node.get('name', '').lower()
                                     or node.get('extras', {}).get('category') == 'mirror'
                                     for node in doc['nodes']))

    def test_distinct_parts_axle_count_forward_direction_and_ground_contact(self):
        for variant, _, _, _, doc, binary in self.cases:
            with self.subTest(model=variant['model_id']):
                names = {node['name'] for node in doc['nodes']}
                self.assertTrue(variant['details'] <= names)
                wheels = [node for node in doc['nodes'] if node['name'].startswith('wheel_')
                          and not node['name'].endswith(('_rim', '_hub'))]
                self.assertEqual(len(wheels), variant['wheel_count'])
                axle_x = set()
                for wheel in wheels:
                    self.assertEqual(wheel['extras']['category'], 'wheel')
                    lower, upper = self.bounds(self.points(doc, binary, wheel['name']))
                    self.assertAlmostEqual(lower[1], 0, places=7)
                    self.assertGreater(upper[1], 0)
                    axle_x.add(round((lower[0]+upper[0])/2, 5))
                self.assertEqual(len(axle_x), variant['wheel_count']//2)
                self.assertLess(min(axle_x), 0)
                self.assertGreater(max(axle_x), 0)
                cab_lower, cab_upper = self.bounds(self.points(doc, binary, variant['cab']))
                self.assertGreater(cab_lower[0]+cab_upper[0], 0)

    def test_small_ladder_separates_working_height_from_stowed_model_dimensions(self):
        variant, _, profile, _, doc, binary = self.cases[1]
        self.assertEqual(variant['ledger_item'], 'ladder_small')
        self.assertEqual(profile['source']['working_height_m'], {'min': 15, 'max_exclusive': 25})
        self.assertEqual(profile['operating_state'], 'STOWED_ONLY')
        self.assertEqual(profile['geometry_assumptions']['status'], 'DISPLAY_ONLY_ASSUMPTIONS')
        self.assertEqual(profile['geometry_assumptions']['axle_count'], 2)
        for stage in range(1, 4):
            lower, upper = self.bounds(self.points(doc, binary, f'stowed_ladder_stage_{stage}'))
            self.assertGreater(lower[1], 2.9, '사다리는 장비함 위의 수납 상태로 둔다.')
            self.assertLessEqual(upper[1], 3.8)
        self.assertNotIn('chassis_limit', profile['source'], '등록 원문에 없는 축 구성을 규격으로 꾸미지 않는다.')

    def test_finite_non_degenerate_triangles_unit_normals_and_accessor_bounds(self):
        for variant, _, _, _, doc, binary in self.cases:
            for mesh in doc['meshes']:
                with self.subTest(model=variant['model_id'], mesh=mesh['name']):
                    for primitive in mesh['primitives']:
                        self.assertEqual(primitive.get('mode', 4), 4)
                        self.assertNotIn('indices', primitive)
                        points = self.values(doc, binary, primitive['attributes']['POSITION'])
                        normals = self.values(doc, binary, primitive['attributes']['NORMAL'])
                        self.assertEqual(len(points), len(normals))
                        self.assertEqual(len(points) % 3, 0)
                        self.assertTrue(all(math.isfinite(value) for point in points+normals for value in point))
                        for normal in normals:
                            self.assertAlmostEqual(sum(value*value for value in normal), 1, places=5)
                        for start in range(0, len(points), 3):
                            a, b, c = points[start:start+3]
                            u = [b[axis]-a[axis] for axis in range(3)]
                            v = [c[axis]-a[axis] for axis in range(3)]
                            cross = (u[1]*v[2]-u[2]*v[1], u[2]*v[0]-u[0]*v[2], u[0]*v[1]-u[1]*v[0])
                            self.assertGreater(sum(value*value for value in cross), 1e-16)
                            for normal in normals[start:start+3]:
                                self.assertGreater(sum(x*y for x, y in zip(cross, normal, strict=True)), 0)
                        accessor = doc['accessors'][primitive['attributes']['POSITION']]
                        lower, upper = self.bounds(points)
                        for axis in range(3):
                            self.assertAlmostEqual(lower[axis], accessor['min'][axis], places=6)
                            self.assertAlmostEqual(upper[axis], accessor['max'][axis], places=6)

    def test_self_contained_glb_structure_and_reproducible_metadata(self):
        for variant, _, profile, encoded, doc, binary in self.cases:
            with self.subTest(model=variant['model_id']):
                self.assertEqual(struct.unpack_from('<4sII', encoded), (b'glTF', 2, len(encoded)))
                json_length, kind = struct.unpack_from('<I4s', encoded, 12)
                self.assertEqual(kind, b'JSON')
                self.assertEqual(json_length % 4, 0)
                self.assertEqual(struct.unpack_from('<I4s', encoded, 20+json_length), (len(binary), b'BIN\x00'))
                self.assertEqual(len(binary) % 4, 0)
                self.assertEqual(doc['buffers'], [{'byteLength': len(binary)}])
                self.assertNotIn('images', doc)
                self.assertNotIn('extensionsRequired', doc)
                self.assertEqual(doc['scenes'][doc['scene']]['nodes'], [0])
                self.assertEqual(set(doc['nodes'][0]['children']), set(range(1, len(doc['nodes']))))
                self.assertEqual(profile['asset'], f"{variant['base']}.glb")
                self.assertEqual(encode_model(profile), encoded)
                self.assertEqual((HERE/'generated'/profile['asset']).read_bytes(), encoded)
                info = json.loads((HERE/'generated'/f"{variant['base']}-info.json").read_text(encoding='utf-8'))
                self.assertEqual(info, profile)

    def test_invalid_model_dimensions_and_mirror_conflicts_are_rejected(self):
        for variant, _, profile, _, _, _ in self.cases:
            invalid = []
            for model_id in ('', None, 'unknown-fire-engine', 'fire-engine-medium-pump-v1',
                             'fire-engine-articulated-50-v1'):
                changed = copy.deepcopy(profile)
                changed['model_id'] = model_id
                invalid.append(('model_id', model_id, changed))
            for key in ('length', 'body_width', 'height'):
                for value in (0, -1, float('nan'), float('inf'), True, '5.2'):
                    changed = copy.deepcopy(profile)
                    changed['dimensions_m'][key] = value
                    invalid.append((key, value, changed))
            changed = copy.deepcopy(profile)
            changed['dimensions_m']['mirror_width'] = 3.0
            invalid.append(('mirror_width', 3.0, changed))
            changed = copy.deepcopy(profile)
            changed['mirror_width_status'] = 'PROVISIONAL_MODEL_VALUE'
            invalid.append(('mirror_width_status', 'PROVISIONAL_MODEL_VALUE', changed))
            for key, value, changed in invalid:
                for operation in (make_meshes, encode_model):
                    with self.subTest(model=variant['model_id'], operation=operation.__name__, key=key, value=value):
                        with self.assertRaises(ValueError):
                            operation(changed)

    def test_build_only_adds_variant_assets_and_preserves_existing_files(self):
        with tempfile.TemporaryDirectory(prefix='firelane-fire-engine-variants-') as directory:
            root = Path(directory)
            generated = root/'generated'
            generated.mkdir()
            sentinels = {'generated/fire-engine.glb': b'existing-medium-glb\x00',
                         'generated/fire-engine-info.json': b'existing-medium-info\n',
                         'generated/sportage-2020.glb': b'existing-suv-glb\x00',
                         'generated/model-info.json': b'existing-suv-info\n',
                         'fire-engine-profile.json': b'existing-medium-profile\n',
                         'profile.json': b'existing-suv-profile\n'}
            for relative, original in sentinels.items():
                (root/relative).write_bytes(original)
            for variant, profile_bytes, _, _, _, _ in self.cases:
                (root/f"{variant['base']}-profile.json").write_bytes(profile_bytes)
            with patch.object(build_fire_engine_variants, 'HERE', root), patch('builtins.print'):
                build_fire_engine_variants.build()
                first_run = {path.relative_to(root): path.read_bytes() for path in root.rglob('*') if path.is_file()}
                build_fire_engine_variants.build()
            self.assertEqual(first_run,
                             {path.relative_to(root): path.read_bytes() for path in root.rglob('*') if path.is_file()})
            expected = set(sentinels)
            for variant, profile_bytes, profile, encoded, _, _ in self.cases:
                profile_name = f"{variant['base']}-profile.json"
                asset_name = f"{variant['base']}.glb"
                info_name = f"{variant['base']}-info.json"
                expected.update((profile_name, f'generated/{asset_name}', f'generated/{info_name}'))
                self.assertEqual((root/profile_name).read_bytes(), profile_bytes)
                self.assertEqual((generated/asset_name).read_bytes(), encoded)
                info = (generated/info_name).read_bytes()
                self.assertEqual(info, (json.dumps(profile, ensure_ascii=False, indent=2)+'\n').encode('utf-8'))
                self.assertNotIn(b'\r', info)
                self.assertFalse(info.startswith(b'\xef\xbb\xbf'))
            self.assertEqual({path.relative_to(root).as_posix() for path in root.rglob('*') if path.is_file()}, expected)
            for relative, original in sentinels.items():
                self.assertEqual((root/relative).read_bytes(), original)

    def test_build_rejects_misnamed_second_profile_before_writing_any_output(self):
        with tempfile.TemporaryDirectory(prefix='firelane-fire-engine-mismatch-') as directory:
            root = Path(directory)
            generated = root/'generated'
            generated.mkdir()
            first, second = self.cases
            # 둘 다 개별적으로 유효한 경형 프로필이지만 두 번째 파일은 소형사다리차용이다.
            for case in (first, second):
                (root/f"{case[0]['base']}-profile.json").write_bytes(first[1])
            (generated/f"{first[0]['base']}.glb").write_bytes(b'previous-light-model\x00')
            (generated/f"{first[0]['base']}-info.json").write_bytes(b'previous-light-info\n')
            (generated/'fire-engine.glb').write_bytes(b'existing-medium-model\x00')
            before = {path.relative_to(root): path.read_bytes() for path in root.rglob('*') if path.is_file()}
            with patch.object(build_fire_engine_variants, 'HERE', root), patch('builtins.print'):
                with self.assertRaises(ValueError):
                    build_fire_engine_variants.build()
            after = {path.relative_to(root): path.read_bytes() for path in root.rglob('*') if path.is_file()}
            self.assertEqual(after, before, '입력 불일치는 첫 번째 출력도 덮어쓰거나 새 출력을 만들면 안 된다.')


if __name__ == '__main__':
    unittest.main()
