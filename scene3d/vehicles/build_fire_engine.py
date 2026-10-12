"""소방청 대표 제원에 맞춘 미러 없는 중형 소방펌프차 단순 GLB."""
from __future__ import annotations

import json
import math
from pathlib import Path

from build_model import Mesh, box, cylinder, encode_glb

HERE = Path(__file__).resolve().parent
MATERIALS = [
    ('fire_red', [.64, .022, .018, 1], .16, .32),
    ('dark_glass', [.022, .066, .085, 1], .25, .19),
    ('rubber_and_trim', [.025, .029, .035, 1], .03, .78),
    ('wheel_alloy', [.34, .39, .41, 1], .65, .3),
    ('headlight', [.86, .91, .85, 1], .18, .2),
    ('taillight', [.55, .014, .017, 1], .12, .2),
    ('equipment_aluminum', [.57, .62, .64, 1], .65, .4),
    ('reflective_ivory', [.95, .91, .70, 1], .18, .35),
    ('beacon_blue', [.025, .15, .75, 1], .18, .18),
    ('beacon_red', [.9, .018, .025, 1], .14, .19),
]


def cab_side_width(x, y):
    """승무원실 위쪽 측면의 공면 반폭. 유리도 같은 면을 기준으로 붙인다."""
    slope_x = (1.0-1.08)/(3.66-1.05)
    slope_y = (1.01-1.08-slope_x*(1.09-1.05))/(2.72-1.73)
    return 1.08+slope_x*(x-1.05)+slope_y*(y-1.73)


def make_meshes(profile):
    dims = profile['dimensions_m']
    for key in ('length', 'body_width', 'height'):
        value = dims[key]
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
            raise ValueError(f'올바른 양수 치수가 아닙니다: {key}')
    if 'mirror_width' in dims or profile.get('mirror_width_status') != 'NOT_MODELED':
        raise ValueError('이 소방차 자산은 미러를 제외한 차체 모델입니다.')
    meshes = []

    def new(name, material, category='trim'):
        mesh = Mesh(name, material, category)
        meshes.append(mesh)
        return mesh

    # 다음 부품 배치와 축거는 설계도에서 추출한 값이 아닌 단순 표현용 좌표다.
    # 전체 외곽만 대표 제원 7.54 × 2.31 × 2.97m에 맞춘다.
    chassis = new('chassis_and_steps', 2)
    box(chassis, (-3.54, .46, -.89), (3.53, .74, .89))
    for sign in (-1, 1):
        a, b = sorted((sign*.91, sign*1.10))
        box(chassis, (1.17, .48, a), (2.0, .66, b))
        box(chassis, (2.76, .48, a), (3.59, .66, b))

    cab = new('crew_cab', 0, 'body')
    # 승무원실 하단 바퀴집을 따라 양쪽 패널을 연결한다.
    stations = {1.05, 1.2, 1.7, 3.53, 3.66}
    stations.update(2.38 + .555 * math.cos(math.pi*i/20) for i in range(21))
    rings = []
    for x in sorted(stations):
        lower = .69
        if abs(x-2.38) <= .555:
            lower = max(lower, .49+math.sqrt(max(0, .555**2-(x-2.38)**2)))
        width = 1.08 if x < 3.53 else 1.08-.08*(x-3.53)/.13
        rings.append([(x, lower, -width), (x, 1.73, -width),
                      (x, 1.73, width), (x, lower, width)])
    for a, b in zip(rings[:-1], rings[1:], strict=True):
        for j, outward in enumerate(((0,0,-1), (0,1,0), (0,0,1), (0,-1,0))):
            k = (j+1) % 4
            cab.face([a[j], b[j], b[k], a[k]], outward)
    cab.face(rings[0], (-1,0,0))
    cab.face(rings[-1], (1,0,0))
    low = [(1.05,1.73,-1.08),(3.66,1.73,-1),(3.66,1.73,1),(1.05,1.73,1.08)]
    # 측면 네 모서리를 같은 평면에 둔다. 비틀린 사각면은 삼각분할 때 유리를 뚫는다.
    roof_front_width = cab_side_width(3.43, 2.72)
    high = [(1.09,2.72,-1.01),(3.43,2.72,-roof_front_width),
            (3.43,2.72,roof_front_width),(1.09,2.72,1.01)]
    cab.face(high, (0,1,0))
    for j, outward in enumerate(((0,0,-1),(1,0,0),(0,0,1),(-1,0,0))):
        k = (j+1) % 4
        cab.face([low[j],low[k],high[k],high[j]], outward)

    glass = new('crew_windows', 1, 'glass')
    for sign in (-1, 1):
        for x0, x1 in ((1.24, 2.04), (2.16, 3.37)):
            points = []
            for x, y in ((x0,1.83),(x1,1.83),(x1,2.55),(x0,2.55)):
                width = cab_side_width(x, y)+.004
                points.append((x,y,sign*width))
            glass.face(points, (0,0,sign))
    for z0, z1 in ((-.87,-.025),(.025,.87)):
        points = []
        for y, z in ((1.86,z0),(1.86,z1),(2.55,z1),(2.55,z0)):
            points.append((3.66-.23*(y-1.73)/.99+.004,y,z))
        glass.face(points, (1,.2,0))

    cargo = new('pump_equipment_body', 0, 'body')
    # 차체 전폭의 기준 면. 미러 및 가상의 보정 폭은 만들지 않는다.
    box(cargo, (-3.59, 1.07, -1.149), (.91, 2.61, 1.149))
    box(cargo, (-3.59, 2.45, -1.155), (.91, 2.61, 1.155))
    box(cargo, (-3.59, 1.07, -1.155), (.91, 1.18, 1.155))
    body_skirt = new('equipment_lower_body', 0, 'body')
    for x0, x1 in ((-3.59,-2.57),(-1.43,.91)):
        box(body_skirt, (x0,.72,-1.155), (x1,1.07,1.155))
    shutters = new('equipment_shutters', 6)
    grooves = new('shutter_slats_and_handles', 3)
    stripe = new('reflective_body_stripes', 7)
    for sign in (-1, 1):
        z = sign*1.152
        for x0, x1 in ((-3.4,-2.16),(-2.03,-.72),(-.59,.7)):
            shutters.face([(x0,1.2,z),(x1,1.2,z),(x1,2.43,z),(x0,2.43,z)], (0,0,sign))
            # 장비함 외부면은 전체 차체 폭 안쪽에 둔다.
            for row in range(1, 12):
                y = 1.2+row*.10
                outer = sign*1.154
                grooves.face([(x0,y,outer),(x1,y,outer),(x1,y+.013,outer),(x0,y+.013,outer)], (0,0,sign))
            a, b = sorted((sign*1.142, sign*1.155))
            box(grooves, ((x0+x1)/2-.12,1.27,a), ((x0+x1)/2+.12,1.30,b))
        a, b = sorted((sign*1.143, sign*1.155))
        box(stripe, (-3.48,1.02,a), (.82,1.14,b))
        # 승무원실 문 장식과 반사 띠.
        a, b = sorted((sign*1.075, sign*1.084))
        box(stripe, (1.16,1.47,a), (3.48,1.61,b))
        a, b = sorted((sign*1.08, sign*1.09))
        for x in (1.98, 3.28):
            box(grooves, (x-.10,1.66,a), (x+.10,1.70,b))

    bumpers = new('front_and_rear_bumpers', 6)
    box(bumpers, (3.58,.65,-1.075), (3.77,.91,1.075))
    box(bumpers, (-3.77,.63,-1.12), (-3.56,.80,1.12))
    grille = new('front_grille', 2)
    box(grille, (3.657,1.0,-.55), (3.668,1.40,.55))
    for y in (1.06,1.15,1.24,1.33):
        box(grooves, (3.669,y,-.50), (3.676,y+.027,.50))
    front = new('front_lamps', 4)
    rear = new('rear_lamps', 5)
    for sign in (-1, 1):
        a, b = sorted((sign*.69,sign*.91))
        box(front, (3.66,1.03,a), (3.678,1.31,b))
        a, b = sorted((sign*.89,sign*1.06))
        box(rear, (-3.601,.91,a), (-3.588,1.14,b))

    for axle, x in (('rear',-2.0),('front',2.38)):
        for sign in (-1, 1):
            name = f'wheel_{axle}_{"left" if sign < 0 else "right"}'
            wheel = new(name, 2, 'wheel')
            a, b = sorted((sign*.80,sign*1.12))
            cylinder(wheel,x,.49,a,b,.49,40)
            rim = new(f'{name}_rim', 3, 'wheel')
            a, b = sorted((sign*1.121,sign*1.137))
            cylinder(rim,x,.49,a,b,.285,32)
            hub = new(f'{name}_hub', 2, 'wheel')
            a, b = sorted((sign*1.138,sign*1.15))
            cylinder(hub,x,.49,a,b,.095,24)

    roof = new('equipment_roof_and_rails', 6)
    box(roof, (-3.56,2.61,-1.12), (.88,2.67,1.12))
    for z in (-1.04,1.00):
        box(roof, (-3.48,2.81,z), (.8,2.86,z+.04))
        for x in (-3.43,-1.4,.73):
            box(roof, (x,2.67,z), (x+.045,2.82,z+.04))
    ladder = new('roof_ladder', 3)
    for z in (.12,.64):
        box(ladder, (-3.25,2.76,z), (.50,2.82,z+.055))
    for step in range(12):
        x = -3.14+step*.315
        box(ladder, (x,2.77,.17), (x+.045,2.815,.65))
    hoses = new('roof_suction_hoses', 2)
    for z in (-.82,-.55):
        # 길이 방향의 단순 호스 형상이며 실물의 관경을 나타내지 않는다.
        box(hoses, (-3.31,2.69,z), (.38,2.81,z+.16))
    mounts = new('roof_hose_mounts', 6)
    for x in (-2.95,-1.4,.05):
        box(mounts, (x,2.70,-.87), (x+.065,2.83,-.31))
    beacon_base = new('emergency_light_bar', 2)
    box(beacon_base, (2.82,2.72,-.85), (3.18,2.78,.85))
    beacon_red = new('emergency_beacons_red', 9)
    beacon_blue = new('emergency_beacons_blue', 8)
    box(beacon_red, (2.85,2.78,-.84), (3.15,2.97,-.18))
    box(beacon_blue, (2.85,2.78,.18), (3.15,2.97,.84))
    box(front, (2.86,2.78,-.16), (3.14,2.95,.16))

    scale = (dims['length']/7.54, dims['height']/2.97, dims['body_width']/2.31)
    for mesh in meshes:
        mesh.positions = [tuple(value*factor for value,factor in zip(point,scale,strict=True)) for point in mesh.positions]
        normals = [tuple(value/factor for value,factor in zip(normal,scale,strict=True)) for normal in mesh.normals]
        mesh.normals = [tuple(value/math.sqrt(sum(v*v for v in normal)) for value in normal) for normal in normals]
    return meshes


def encode_model(profile):
    return encode_glb(profile, make_meshes(profile), material_definitions=MATERIALS,
                      generator='FireLane simplified fire engine builder')


def build():
    profile = json.loads((HERE/'fire-engine-profile.json').read_text(encoding='utf-8'))
    meshes = make_meshes(profile)
    data = encode_model(profile)
    output = HERE/'generated'
    output.mkdir(exist_ok=True)
    (output/profile['asset']).write_bytes(data)
    (output/'fire-engine-info.json').write_text(json.dumps(profile,ensure_ascii=False,indent=2)+'\n',encoding='utf-8',newline='\n')
    print(f"Created {profile['asset']}: {len(data):,} bytes, {len(meshes)} meshes, {sum(len(mesh.positions)//3 for mesh in meshes):,} triangles")


if __name__ == '__main__':
    build()
