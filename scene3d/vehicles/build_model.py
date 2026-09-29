"""첨부 치수에 맞춘 단순 SUV GLB. 표준 라이브러리만 사용하며 원문은 수정하지 않는다."""
from __future__ import annotations

import json
import math
import struct
from pathlib import Path

HERE = Path(__file__).resolve().parent


def cross(a, b):
    return (a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0])


def sub(a, b):
    return tuple(x-y for x, y in zip(a, b, strict=True))


class Mesh:
    def __init__(self, name, material, category):
        self.name, self.material, self.category = name, material, category
        self.positions, self.normals = [], []

    def face(self, points, outward):
        points = list(points)
        n = cross(sub(points[1], points[0]), sub(points[2], points[0]))
        if sum(x*y for x, y in zip(n, outward, strict=True)) < 0:
            points.reverse()
        for i in range(1, len(points)-1):
            tri = [points[0], points[i], points[i+1]]
            n = cross(sub(tri[1], tri[0]), sub(tri[2], tri[0]))
            length = math.sqrt(sum(v*v for v in n))
            if length < 1e-12:
                continue
            normal = tuple(v/length for v in n)
            self.positions.extend(tri)
            self.normals.extend([normal]*3)


def box(mesh, lo, hi):
    x, y, z = lo
    X, Y, Z = hi
    for points, out in [
        ([(x,y,z),(X,y,z),(X,Y,z),(x,Y,z)],(0,0,-1)),
        ([(x,y,Z),(X,y,Z),(X,Y,Z),(x,Y,Z)],(0,0,1)),
        ([(x,y,z),(x,y,Z),(x,Y,Z),(x,Y,z)],(-1,0,0)),
        ([(X,y,z),(X,y,Z),(X,Y,Z),(X,Y,z)],(1,0,0)),
        ([(x,Y,z),(X,Y,z),(X,Y,Z),(x,Y,Z)],(0,1,0)),
        ([(x,y,z),(X,y,z),(X,y,Z),(x,y,Z)],(0,-1,0)),
    ]:
        mesh.face(points, out)


def cylinder(mesh, x, y, z0, z1, radius, segments=32):
    ring = [(x+radius*math.cos(2*math.pi*i/segments),
             y+radius*math.sin(2*math.pi*i/segments)) for i in range(segments)]
    for i, (a, b) in enumerate(ring):
        c, d = ring[(i+1) % segments]
        mesh.face([(a,b,z0),(c,d,z0),(c,d,z1),(a,b,z1)], (a+c-2*x,b+d-2*y,0))
        mesh.face([(x,y,z0),(a,b,z0),(c,d,z0)], (0,0,-1))
        mesh.face([(x,y,z1),(a,b,z1),(c,d,z1)], (0,0,1))


def make_meshes(profile):
    dims = profile['dimensions_m']
    for key in ('length', 'body_width', 'height', 'mirror_width'):
        val = dims[key]
        if isinstance(val, bool) or not isinstance(val, (float, int)) or not math.isfinite(val) or val <= 0:
            raise ValueError(f'올바른 양수 치수가 아닙니다: {key}')
    if dims['mirror_width'] <= dims['body_width']:
        raise ValueError('미러 포함 폭은 차체 폭보다 커야 합니다.')
    # 아래 윤곽·휠·유리 치수는 실차 설계도가 아닌 단순 모형용 원형 좌표다.
    meshes = []

    def new(name, material, category):
        mesh = Mesh(name, material, category)
        meshes.append(mesh)
        return mesh

    body = new('body_shell', 0, 'body')
    wheel_x = [-1.34, 1.30]
    stations = {-2.215, -2.06, -1.85, -.45, 0, .72, 1.9, 2.09, 2.215}
    for axle in wheel_x:
        stations.update(axle+.405*math.cos(math.pi*i/16) for i in range(17))
    rings = []
    for x in sorted(stations):
        end = max(0, (abs(x)-1.85)/(.365))
        width = .9275-.0775*end
        top = 1.055-.14*max(0, (x-1.4)/.815)-.035*max(0, (-x-1.85)/.365)
        lower = .39
        for axle in wheel_x:
            if abs(x-axle) <= .405:
                lower = max(lower, .34+math.sqrt(max(0, .405**2-(x-axle)**2)))
        rings.append([(x,lower,-width),(x,top-.095,-width),(x,top,-width+.07),
                      (x,top,width-.07),(x,top-.095,width),(x,lower,width)])
    normals = [(0,0,-1),(0,1,-1),(0,1,0),(0,1,1),(0,0,1),(0,-1,0)]
    for a, b in zip(rings[:-1], rings[1:], strict=True):
        for j, normal in enumerate(normals):
            k = (j+1) % 6
            body.face([a[j], b[j], b[k], a[k]], normal)
    body.face(rings[0], (-1,0,0))
    body.face(rings[-1], (1,0,0))

    cabin = new('cabin_and_roof', 0, 'body')
    low = [(-1.87,1.025,-.85),(.98,1.025,-.85),(.98,1.025,.85),(-1.87,1.025,.85)]
    high = [(-1.35,1.635,-.71),(.37,1.635,-.71),(.37,1.635,.71),(-1.35,1.635,.71)]
    cabin.face(high, (0,1,0))
    for i, outward in enumerate([(0,0,-1),(1,0,0),(0,0,1),(-1,0,0)]):
        j = (i+1) % 4
        cabin.face([low[i],low[j],high[j],high[i]], outward)
    glass = new('windows', 1, 'glass')

    def side(x, y, sign):
        return (x,y,sign*(.85-.14*(y-1.025)/.61+.002))

    for sign in [-1,1]:
        for points in [
            [(-.20,1.12),(.815,1.12),(.332,1.55),(-.20,1.55)],
            [(-1.15,1.12),(-.285,1.12),(-.285,1.55),(-1.30,1.55)],
            [(-1.745,1.12),(-1.235,1.12),(-1.385,1.52)],
        ]:
            glass.face([side(x,y,sign) for x,y in points],(0,0,sign))
    for front in [True,False]:
        pts = []
        for y, sign in [(1.12,-1),(1.12,1),(1.55,1),(1.55,-1)]:
            t = (y-1.025)/.61
            x = .98-.61*t+.002 if front else -1.87+.52*t-.002
            pts.append((x,y,sign*(.85-.14*t-.075)))
        glass.face(pts, (1 if front else -1,1,0))

    trim = new('lower_bumpers_and_sills', 2, 'trim')
    box(trim, (-2.2425,.385,-.81), (-2.11,.515,.81))
    box(trim, (2.11,.385,-.81), (2.2425,.535,.81))
    for sign in [-1,1]:
        a, b = sorted([sign*.8975,sign*.9225])
        box(trim, (-.92,.355,a), (.88,.45,b))
    grille = new('front_grille', 2, 'trim')
    grille.face([(2.216,.595,-.57),(2.216,.595,.57),(2.216,.78,.53),(2.216,.78,-.53)], (1,0,0))
    headlight = new('front_lamps', 4, 'trim')
    taillight = new('rear_lamps', 5, 'trim')
    for sign in [-1,1]:
        a,b = sorted([sign*.61,sign*.815])
        headlight.face([(2.216,.806,a),(2.216,.806,b),(2.216,.868,b),(2.216,.868,a)],(1,0,0))
        taillight.face([(-2.216,.81,a),(-2.216,.81,b),(-2.216,.89,b),(-2.216,.89,a)],(-1,0,0))

    for axle_index, x in enumerate(wheel_x):
        for sign in [-1,1]:
            name = f'wheel_{"rear" if axle_index == 0 else "front"}_{"left" if sign < 0 else "right"}'
            tire = new(name, 2, 'wheel')
            a,b = sorted([sign*.6875,sign*.9125])
            cylinder(tire,x,.34,a,b,.34)
            rim = new(f'{name}_rim', 3, 'wheel')
            a,b = sorted([sign*.913,sign*.922])
            cylinder(rim,x,.34,a,b,.205)
            hub = new(f'{name}_hub', 2, 'wheel')
            a,b = sorted([sign*.9221,sign*.923])
            cylinder(hub,x,.34,a,b,.073,16)

    # 미러만 임시 최대폭으로 맞춘다. 차체폭·첨부 치수와 별도로 보관한다.
    model_half_mirror = dims['mirror_width']/2/(dims['body_width']/1.855)
    for sign in [-1,1]:
        mirror = new(f'mirror_{"left" if sign < 0 else "right"}', 0, 'mirror')
        a,b = sorted([sign*.905,sign*model_half_mirror])
        box(mirror,(.51,1.105,a),(.75,1.225,b))
        stem = new(f'{mirror.name}_stem', 2, 'mirror')
        a,b = sorted([sign*.815,sign*min(.945,model_half_mirror-.014)])
        box(stem,(.58,1.085,a),(.665,1.145,b))
        surface = new(f'{mirror.name}_glass', 1, 'mirror')
        a,b = sorted([sign*.92,sign*(model_half_mirror-.014)])
        surface.face([(.509,1.12,a),(.509,1.12,b),(.509,1.208,b),(.509,1.208,a)],(-1,0,0))

    scale = [dims['length']/4.485, dims['height']/1.635, dims['body_width']/1.855]
    for mesh in meshes:
        mesh.positions = [tuple(v*s for v,s in zip(p,scale,strict=True)) for p in mesh.positions]
        transformed = [tuple(v/s for v,s in zip(n,scale,strict=True)) for n in mesh.normals]
        mesh.normals = [tuple(v/math.sqrt(sum(x*x for x in n)) for v in n) for n in transformed]
    return meshes


def encode_glb(profile, meshes, *, material_definitions=None,
               generator='FireLane simplified SUV builder'):
    materials = []
    if material_definitions is None:
        material_definitions = [
        ('warm_white',[.80,.82,.80,1],.12,.33),
        ('dark_glass',[.028,.068,.093,1],.22,.19),
        ('rubber_and_trim',[.026,.032,.038,1],.0,.79),
        ('wheel_alloy',[.30,.35,.38,1],.6,.30),
        ('headlight',[.77,.86,.9,1],.25,.23),
        ('taillight',[.45,.025,.025,1],.05,.32),
        ]
    for name, color, metal, rough in material_definitions:
        materials.append({'name':name,'pbrMetallicRoughness':{
            'baseColorFactor':color,'metallicFactor':metal,'roughnessFactor':rough}})
    doc = {'asset':{'version':'2.0','generator':generator},
           'scene':0,'scenes':[{'nodes':[0]}],
           'nodes':[{'name':profile['model_id'],'children':[], 'extras':profile}],
           'meshes':[],'materials':materials,'accessors':[],'bufferViews':[]}
    binary = bytearray()

    def accessor(values, bounds=False):
        offset = len(binary)
        for v in values:
            binary.extend(struct.pack('<3f', *v))
        view = len(doc['bufferViews'])
        doc['bufferViews'].append({'buffer':0,'byteOffset':offset,'byteLength':len(binary)-offset,'target':34962})
        a = {'bufferView':view,'componentType':5126,'count':len(values),'type':'VEC3'}
        if bounds:
            a['min'] = [min(v[i] for v in values) for i in range(3)]
            a['max'] = [max(v[i] for v in values) for i in range(3)]
        index = len(doc['accessors'])
        doc['accessors'].append(a)
        return index

    for mesh in meshes:
        pos = accessor(mesh.positions, True)
        norm = accessor(mesh.normals)
        index = len(doc['meshes'])
        doc['meshes'].append({'name':mesh.name,'primitives':[{
            'attributes':{'POSITION':pos,'NORMAL':norm},'material':mesh.material,'mode':4}]})
        doc['nodes'][0]['children'].append(len(doc['nodes']))
        doc['nodes'].append({'name':mesh.name,'mesh':index,'extras':{'category':mesh.category}})
    doc['buffers'] = [{'byteLength':len(binary)}]
    encoded = json.dumps(doc,ensure_ascii=False,separators=(',',':'),allow_nan=False).encode('utf-8')
    encoded += b' '*((-len(encoded))%4)
    binary += b'\x00'*((-len(binary))%4)
    total = 12+8+len(encoded)+8+len(binary)
    return (struct.pack('<4sII',b'glTF',2,total)+struct.pack('<I4s',len(encoded),b'JSON')+encoded
            +struct.pack('<I4s',len(binary),b'BIN\x00')+binary)


def build():
    profile = json.loads((HERE/'profile.json').read_text(encoding='utf-8'))
    meshes = make_meshes(profile)
    data = encode_glb(profile, meshes)
    output = HERE/'generated'
    output.mkdir(exist_ok=True)
    (output/profile['asset']).write_bytes(data)
    (output/'model-info.json').write_text(json.dumps(profile,ensure_ascii=False,indent=2)+'\n',encoding='utf-8',newline='\n')
    print(f"Created {profile['asset']}: {len(data):,} bytes, {len(meshes)} meshes, {sum(len(m.positions)//3 for m in meshes):,} triangles")


if __name__ == '__main__':
    build()
