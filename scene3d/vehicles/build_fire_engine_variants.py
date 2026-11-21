"""등록 제작 상한을 쓰는 경형펌프차·수납 소형사다리차 GLB. 실차 복원이나 작동 모델이 아니다."""
from __future__ import annotations

import json
import math
from pathlib import Path

from build_fire_engine import MATERIALS
from build_model import Mesh, box, cylinder, encode_glb

HERE = Path(__file__).resolve().parent
VARIANTS = {
    'fire-engine-light-pump-v1': 'fire-engine-light-pump',
    'fire-engine-small-ladder-v1': 'fire-engine-small-ladder',
}


class Parts:
    def __init__(self):
        self.meshes = []

    def new(self, name, material, category='trim'):
        mesh = Mesh(name, material, category)
        self.meshes.append(mesh)
        return mesh

    def box(self, name, material, lo, hi, category='trim'):
        mesh = self.new(name, material, category)
        box(mesh, lo, hi)
        return mesh

    def wheels(self, axles, radius, half_width):
        for index, x in enumerate(axles):
            for sign in (-1, 1):
                name = f'wheel_axle_{index + 1}_{"left" if sign < 0 else "right"}'
                a, b = sorted((sign * (half_width - .28), sign * (half_width - .035)))
                cylinder(self.new(name, 2, 'wheel'), x, radius, a, b, radius, 32)
                a, b = sorted((sign * (half_width - .034), sign * (half_width - .015)))
                cylinder(self.new(name + '_rim', 3, 'wheel'), x, radius, a, b, radius * .58, 24)

    def cab(self, name, rear, front, bottom, waist, roof, half_width):
        cab = self.new(name, 0, 'body')
        box(cab, (rear, bottom, -half_width), (front, waist, half_width))
        # 일정한 측면 폭과 기울어진 전면. 창문은 해당 면보다 바깥쪽에 둔다.
        roof_front = front - .22
        low = [(rear, waist, -half_width), (front, waist, -half_width),
               (front, waist, half_width), (rear, waist, half_width)]
        high = [(rear, roof, -half_width), (roof_front, roof, -half_width),
                (roof_front, roof, half_width), (rear, roof, half_width)]
        cab.face(high, (0, 1, 0))
        for i, outward in enumerate(((0, 0, -1), (1, .2, 0), (0, 0, 1), (-1, 0, 0))):
            j = (i + 1) % 4
            cab.face([low[i], low[j], high[j], high[i]], outward)
        glass = self.new(name + '_windows', 1, 'glass')
        for sign in (-1, 1):
            z = sign * (half_width + .004)
            glass.face([(rear + .12, waist + .10, z), (front - .28, waist + .10, z),
                        (roof_front - .12, roof - .12, z), (rear + .12, roof - .12, z)], (0, 0, sign))
        points = []
        for y, z in ((waist + .10, -half_width + .10), (waist + .10, half_width - .10),
                     (roof - .12, half_width - .10), (roof - .12, -half_width + .10)):
            points.append((front - .22 * (y - waist) / (roof - waist) + .004, y, z))
        glass.face(points, (1, .2, 0))
        self.box(name + '_grille', 2, (front + .004, waist - .4, -.35),
                 (front + .012, waist - .12, .35))

    def shutters(self, ranges, low, high, half_width):
        shutters = self.new('equipment_shutters', 6)
        slats = self.new('shutter_slats', 3)
        for sign in (-1, 1):
            z = sign * (half_width - .002)
            for x0, x1 in ranges:
                shutters.face([(x0, low, z), (x1, low, z), (x1, high, z), (x0, high, z)], (0, 0, sign))
                for row in range(1, 9):
                    y = low + (high - low) * row / 10
                    outside = sign * (half_width - .001)
                    slats.face([(x0, y, outside), (x1, y, outside),
                                (x1, y + .015, outside), (x0, y + .015, outside)], (0, 0, sign))

    def lights(self, front, rear, base, half_width, cab_roof, total_height, bar_x):
        front_lamps = self.new('front_lamps', 4)
        rear_lamps = self.new('rear_lamps', 5)
        for sign in (-1, 1):
            a, b = sorted((sign * half_width * .60, sign * half_width * .83))
            box(front_lamps, (front, base, a), (front + .015, base + .20, b))
            box(rear_lamps, (rear - .015, base, a), (rear, base + .20, b))
        self.box('emergency_light_bar', 2, (bar_x, cab_roof, -.65), (bar_x + .26, cab_roof + .06, .65))
        self.box('emergency_beacons_red', 9, (bar_x + .02, cab_roof + .06, -.63),
                 (bar_x + .24, total_height, -.10))
        self.box('emergency_beacons_blue', 8, (bar_x + .02, cab_roof + .06, .10),
                 (bar_x + .24, total_height, .63))


def light_pump():
    """고유한 짧은 캡·낮은 2축 섀시·후방 장비함. 모든 부품 좌표는 표시 가정이다."""
    p = Parts()
    p.box('light_chassis', 2, (-2.48, .34, -.70), (2.48, .80, .70))
    p.cab('compact_cab', 1.08, 2.46, .68, 1.60, 2.50, .87)
    p.box('pump_equipment_body', 0, (-2.43, .78, -.94), (.97, 2.33, .94), 'body')
    p.box('equipment_body_edge', 0, (-2.43, .78, -.95), (.97, .90, .95), 'body')
    p.shutters([(-2.28, -.83), (-.70, .82)], .96, 2.20, .95)
    for sign in (-1, 1):
        a, b = sorted((sign * .94, sign * .95))
        p.box(f'reflective_stripe_{sign}', 7, (-2.34, .82, a), (.88, .92, b))
    p.box('front_bumper', 6, (2.44, .54, -.89), (2.60, .76, .89))
    p.box('rear_bumper', 6, (-2.60, .54, -.91), (-2.42, .76, .91))
    p.wheels([-1.45, 1.55], .35, .95)
    p.box('equipment_roof', 6, (-2.40, 2.33, -.91), (.94, 2.39, .91))
    hoses = p.new('roof_suction_hoses', 2)
    for z in (-.70, -.42):
        box(hoses, (-2.20, 2.40, z), (.55, 2.55, z + .15))
    ladder = p.new('compact_roof_ladder', 6)
    for z in (.14, .60):
        box(ladder, (-2.20, 2.42, z), (.63, 2.48, z + .045))
    for rung in range(9):
        x = -2.12 + rung * .32
        box(ladder, (x, 2.43, .18), (x + .04, 2.47, .61))
    p.lights(2.465, -2.435, 1.05, .95, 2.50, 2.80, 1.87)
    return p.meshes


def small_ladder():
    """2축·수납 사다리·뒤 바스켓. 축 수와 부품 위치는 실차 확인 전의 표시 가정이다."""
    p = Parts()
    p.box('ladder_chassis', 2, (-4.05, .45, -.92), (4.05, 1.00, .92))
    p.cab('ladder_cab', 1.60, 4.00, .92, 1.85, 2.82, 1.17)
    p.box('equipment_deck', 0, (-4.00, .98, -1.25), (1.48, 1.42, 1.25), 'body')
    p.box('equipment_body', 0, (-3.83, 1.42, -1.24), (1.40, 1.95, 1.24), 'body')
    p.shutters([(-3.62, -2.08), (-1.94, -.42), (-.28, 1.22)], 1.49, 1.88, 1.25)
    p.box('front_bumper', 6, (3.98, .74, -1.20), (4.25, .98, 1.20))
    p.box('rear_bumper', 6, (-4.25, .73, -1.20), (-3.98, .97, 1.20))
    p.wheels([-2.50, 2.70], .46, 1.25)
    supports = p.new('stowed_outriggers', 6)
    for x in (-3.70, .60):
        box(supports, (x, .81, -1.23), (x + .45, 1.01, 1.23))
        for sign in (-1, 1):
            a, b = sorted((sign * 1.06, sign * 1.24))
            box(supports, (x + .04, .62, a), (x + .41, 1.13, b))
    p.box('ladder_turntable', 0, (-1.82, 1.95, -.73), (-.30, 2.90, .73))
    p.box('stowed_ladder_cradle', 6, (-2.38, 2.90, -.65), (2.80, 3.06, .65), 'ladder')
    # 겹쳐 수납한 사다리의 옆대와 발판을 만든다. 전개와 실제 도달 높이는 재현하지 않는다.
    for stage, (rear, front, half_width, lower, upper) in enumerate((
        (-3.35, 3.65, .62, 3.05, 3.28),
        (-3.20, 3.50, .48, 3.31, 3.54),
        (-3.05, 3.35, .34, 3.57, 3.80),
    ), 1):
        rails = p.new(f'stowed_ladder_stage_{stage}', 6, 'ladder')
        for sign in (-1, 1):
            a, b = sorted((sign * (half_width - .055), sign * half_width))
            box(rails, (rear, lower, a), (front, upper, b))
        for rung in range(14):
            x = rear + .18 + rung * (front - rear - .40) / 13
            box(rails, (x, lower + .075, -half_width + .055),
                (x + .045, lower + .12, half_width - .055))
    p.box('stowed_basket_link', 6, (-3.27, 2.35, -.24), (-2.95, 3.23, .24), 'ladder')
    basket = p.new('stowed_basket', 6, 'basket')
    box(basket, (-4.00, 2.03, -.94), (-2.86, 2.15, .94))
    for z in (-.94, .87):
        box(basket, (-4.00, 3.05, z), (-2.86, 3.12, z + .07))
        for x in (-4.00, -3.48, -2.93):
            box(basket, (x, 2.15, z), (x + .07, 3.05, z + .07))
    for x in (-4.00, -2.93):
        box(basket, (x, 3.05, -.87), (x + .07, 3.12, .87))
    p.lights(4.005, -4.015, 1.18, 1.25, 2.82, 3.10, 3.27)
    return p.meshes


def make_meshes(profile):
    model_id = profile.get('model_id')
    if model_id not in VARIANTS:
        raise ValueError('지원하지 않는 소방차 모형입니다.')
    dims = profile['dimensions_m']
    for key in ('length', 'body_width', 'height'):
        value = dims[key]
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
            raise ValueError(f'올바른 양수 치수가 아닙니다: {key}')
    if 'mirror_width' in dims or profile.get('mirror_width_status') != 'NOT_MODELED':
        raise ValueError('제작 상한 모형은 미러를 별도로 모델링하지 않습니다.')
    if profile.get('object_role') != 'fire_engine' or profile.get('size_basis') != 'BODY_ONLY':
        raise ValueError('소방차 역할과 차체 치수 기준이 필요합니다.')
    if profile.get('asset') != VARIANTS[model_id] + '.glb':
        raise ValueError('모형과 생성 파일 이름이 맞지 않습니다.')
    light = model_id == 'fire-engine-light-pump-v1'
    meshes, base = (light_pump(), (5.2, 2.8, 1.9)) if light else (small_ladder(), (8.5, 3.8, 2.5))
    # 서로 다른 원형을 각 프로필의 상한 외곽에 맞춘다. 중형 모형을 확대·축소하지 않는다.
    scale = [value / original for value, original in zip(
        (dims['length'], dims['height'], dims['body_width']), base, strict=True)]
    for mesh in meshes:
        mesh.positions = [tuple(v * factor for v, factor in zip(point, scale, strict=True)) for point in mesh.positions]
        normals = [tuple(v / factor for v, factor in zip(normal, scale, strict=True)) for normal in mesh.normals]
        mesh.normals = [tuple(v / math.sqrt(sum(n * n for n in normal)) for v in normal) for normal in normals]
    return meshes


def encode_model(profile):
    return encode_glb(profile, make_meshes(profile), material_definitions=MATERIALS,
                      generator='FireLane specification envelope fire engine variants builder')


def build():
    # 두 프로필을 먼저 검증·인코딩한다. 실패한 입력 때문에 한쪽만 새로 생성하지 않는다.
    artifacts = []
    for model_id, stem in VARIANTS.items():
        profile = json.loads((HERE / (stem + '-profile.json')).read_text(encoding='utf-8'))
        if profile.get('model_id') != model_id:
            raise ValueError('프로필 파일명과 소방차 모형 ID가 맞지 않습니다.')
        data = encode_model(profile)
        artifacts.append((stem, profile, data))
    output = HERE / 'generated'
    output.mkdir(exist_ok=True)
    for stem, profile, data in artifacts:
        (output / (stem + '.glb')).write_bytes(data)
        (output / (stem + '-info.json')).write_text(json.dumps(profile, ensure_ascii=False, indent=2) + '\n',
                                                  encoding='utf-8', newline='\n')
        print(f'Created {stem}.glb: {len(data):,} bytes')


if __name__ == '__main__':
    build()
