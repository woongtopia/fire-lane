"""첨부 치수를 유지한 QL 참고 절차형 SUV GLB. 외부 자산 없이 표준 라이브러리로 생성한다."""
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
    # QL의 높은 헤드램프·그릴·둥근 SUV 윤곽을 참고한 절차형 외관이다.
    # 실차 설계도/스캔이 아니며 아래 부품·축간거리·마감은 모델 제작용 가정이다.
    meshes = []

    def new(name, material, category='trim'):
        mesh = Mesh(name, material, category)
        meshes.append(mesh)
        return mesh

    def smooth(mesh):
        """같은 표면의 공유 정점만 평균한다. 부품 경계는 별도 mesh로 남긴다."""
        normals = {}
        for p, n in zip(mesh.positions, mesh.normals, strict=True):
            key = tuple(round(v, 7) for v in p)
            normals.setdefault(key, []).append(n)
        result = []
        for p, original in zip(mesh.positions, mesh.normals, strict=True):
            adjacent = normals[tuple(round(v, 7) for v in p)]
            # 급격한 꺾임/바닥에는 기존 법선을 유지해 얇은 패널의 뒤집힘을 피한다.
            selected = [n for n in adjacent if sum(a*b for a,b in zip(n, original, strict=True)) > .45]
            normal = tuple(sum(n[i] for n in selected) for i in range(3))
            length = math.sqrt(sum(v*v for v in normal))
            result.append(tuple(v/length for v in normal))
        mesh.normals = result

    def polyline(mesh, points, width, normal):
        for a, b in zip(points[:-1], points[1:], strict=True):
            tangent = sub(b, a)
            across = cross(tangent, normal)
            length = math.sqrt(sum(v*v for v in across))
            if length < 1e-9:
                continue
            offset = tuple(v*width/(2*length) for v in across)
            mesh.face([tuple(a[i]+offset[i] for i in range(3)),
                       tuple(b[i]+offset[i] for i in range(3)),
                       tuple(b[i]-offset[i] for i in range(3)),
                       tuple(a[i]-offset[i] for i in range(3))], normal)

    def radial_strip(mesh, x, y, z, inner, outer, start=0, end=2*math.pi, segments=40, normal=1):
        for i in range(segments):
            a = start+(end-start)*i/segments
            b = start+(end-start)*(i+1)/segments
            mesh.face([(x+inner*math.cos(a), y+inner*math.sin(a), z),
                       (x+outer*math.cos(a), y+outer*math.sin(a), z),
                       (x+outer*math.cos(b), y+outer*math.sin(b), z),
                       (x+inner*math.cos(b), y+inner*math.sin(b), z)], (0,0,normal))

    def width_at(x):
        return .9275-.105*(max(0, abs(x)-1.62)/.585)**1.45

    def top_at(x):
        return 1.10-.125*max(0, (x-1.65)/.555)-.055*max(0, (-x-1.60)/.605)

    def side_point(x, y, sign, lift=.0015):
        width, top = width_at(x), top_at(x)
        if y <= .80:
            z = width*(.94+.05*(y-.37)/.43)
        elif y <= top-.09:
            z = width*(.99+.01*(y-.80)/(top-.89))
        else:
            z = width-.06*(y-(top-.09))/.09
        return (x, y, sign*min(.9275,z+lift))

    body = new('body_shell', 0, 'body')
    wheel_x = [-1.34, 1.30]
    stations = {-2.205,-2.17,-2.06,-1.9,-1.7,-1.1,-.75,-.4,0,.4,.72,1.0,1.6,1.85,2.04,2.13,2.205}
    for axle in wheel_x:
        stations.update(axle+.405*math.cos(math.pi*i/24) for i in range(25))
    rings = []
    for x in sorted(stations):
        width, top = width_at(x), top_at(x)
        lower = .37
        for axle in wheel_x:
            if abs(x-axle) <= .405:
                lower = max(lower, .35+math.sqrt(max(0, .405**2-(x-axle)**2)))
        rings.append([(x,lower,-width*.94),(x,.80,-width*.99),
                      (x,top-.09,-width),(x,top,-width+.06),(x,top+.025,0),
                      (x,top,width-.06),(x,top-.09,width),(x,.80,width*.99),
                      (x,lower,width*.94)])
    normals = [(0,0,-1),(0,0,-1),(0,1,-1),(0,1,-1),(0,1,1),
               (0,1,1),(0,0,1),(0,0,1),(0,-1,0)]
    for a, b in zip(rings[:-1], rings[1:], strict=True):
        for j, normal in enumerate(normals):
            k = (j+1) % len(a)
            body.face([a[j], b[j], b[k], a[k]], normal)
    body.face(rings[0], (-1,0,0))
    body.face(rings[-1], (1,0,0))
    smooth(body)

    cabin = new('cabin_and_roof', 0, 'body')
    # Rounded roof sections rather than a box; side windows remain on its sloped sides.
    cabin_rings = []
    for x, edge_y, crown_y, half_width in [
        (-1.91,1.085,1.10,.82),(-1.53,1.49,1.53,.754),
        (-1.30,1.565,1.622,.716),(-1.05,1.577,1.635,.707),
        (-.65,1.578,1.635,.705),(-.15,1.57,1.626,.710),
        (.24,1.54,1.598,.727),(.85,1.105,1.135,.840),
    ]:
        cabin_rings.append([(x,1.075,-.853),(x,edge_y,-half_width),
                            (x,crown_y-.012,-half_width*.57),(x,crown_y,0),
                            (x,crown_y-.012,half_width*.57),(x,edge_y,half_width),
                            (x,1.075,.853)])
    cabin_side_triangles = {-1: [], 1: []}
    cabin_roof_triangles = []
    for a,b in zip(cabin_rings[:-1],cabin_rings[1:],strict=True):
        for j, normal in enumerate([(0,0,-1),(0,1,-1),(0,1,-1),(0,1,1),(0,1,1),(0,0,1)]):
            start = len(cabin.positions)
            cabin.face([a[j],b[j],b[j+1],a[j+1]],normal)
            if j in (0,5):
                side = -1 if j == 0 else 1
                cabin_side_triangles[side].extend(cabin.positions[i:i+3] for i in range(start,len(cabin.positions),3))
            else:
                cabin_roof_triangles.extend(cabin.positions[i:i+3] for i in range(start,len(cabin.positions),3))
    cabin.face(cabin_rings[0],(-1,0,0))
    cabin.face(cabin_rings[-1],(1,0,0))
    smooth(cabin)

    glass = new('windows', 1, 'glass')
    surrounds = new('window_surrounds', 2)
    chrome = new('brightwork', 7)
    seams = new('body_panel_seams', 8)

    def projected_barycentric(x, y, triangle):
        a,b,c=triangle
        determinant=(b[1]-c[1])*(a[0]-c[0])+(c[0]-b[0])*(a[1]-c[1])
        if abs(determinant) < 1e-12:
            return None
        u=((b[1]-c[1])*(x-c[0])+(c[0]-b[0])*(y-c[1]))/determinant
        v=((c[1]-a[1])*(x-c[0])+(a[0]-c[0])*(y-c[1]))/determinant
        return (u,v,1-u-v)

    def cabin_side(x, y, sign, lift=.003):
        for triangle in cabin_side_triangles[sign]:
            weights=projected_barycentric(x,y,triangle)
            if weights and min(weights) >= -1e-8:
                z=sum(w*p[2] for w,p in zip(weights,triangle,strict=True))
                return (x,y,z+sign*lift)
        raise ValueError('Cabin surface point is outside the loft')

    def clip_to_triangle(points, triangle):
        # Clip each window to the existing triangulated body surface: no glass cuts through it.
        def cross2(a,b,c):
            return (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0])
        direction=1 if cross2(*triangle)>0 else -1
        clipped=list(points)
        for a,b in zip(triangle,triangle[1:]+triangle[:1],strict=True):
            output=[]
            for start,end in zip(clipped,clipped[1:]+clipped[:1],strict=True):
                sa=direction*cross2(a,b,start)
                sb=direction*cross2(a,b,end)
                if (sa>=0)!=(sb>=0):
                    t=sa/(sa-sb)
                    output.append(tuple(start[i]+t*(end[i]-start[i]) for i in range(2)))
                if sb>=0:
                    output.append(end)
            clipped=output
            if not clipped:
                break
        return clipped

    for sign in [-1,1]:
        window_polygons = [
            [(-.20,1.155),(.718,1.155),(.185,1.495),(-.20,1.525)],
            [(-1.13,1.155),(-.285,1.155),(-.285,1.525),(-1.285,1.510)],
            [(-1.74,1.155),(-1.22,1.155),(-1.375,1.445),(-1.475,1.425)],
        ]
        for points in window_polygons:
            surface = [cabin_side(x,y,sign) for x,y in points]
            for triangle in cabin_side_triangles[sign]:
                clipped=clip_to_triangle(points,triangle)
                if len(clipped)>=3:
                    glass.face([cabin_side(x,y,sign) for x,y in clipped],(0,0,sign))
            polyline(surrounds,surface+[surface[0]],.025,(0,0,sign))
        # Black B-pillar and a restrained bright lower window strip.
        surrounds.face([cabin_side(x,y,sign,.005) for x,y in
                        [(-.285,1.145),(-.20,1.145),(-.20,1.535),(-.285,1.535)]],(0,0,sign))
        belt = [cabin_side(x,1.142,sign,.007) for x in [-1.75,-1.3,-.6,0,.73]]
        polyline(chrome,belt,.011,(0,0,sign))
        for points in [
            [(.73,1.105),(.88,.98),(.80,.54),(.64,.425),(-.19,.425),(-.24,1.105)],
            [(-.25,1.105),(-.24,.425),(-.89,.425),(-.93,.68),(-1.25,.91),(-1.38,1.105)],
        ]:
            polyline(seams,[side_point(x,y,sign,.0025) for x,y in points],.009,(0,0,sign))
        for x in [-.03,-1.06]:
            handle=[side_point(x-.073,.992,sign,.005),side_point(x+.073,.992,sign,.005)]
            polyline(seams,handle,.024,(0,0,sign))
            polyline(chrome,[(p[0],p[1]+.009,p[2]) for p in handle],.012,(0,0,sign))

    # Curved windshield/rear glass use the actual roof cross-sections, including crown.
    for front in [True,False]:
        a,b = (cabin_rings[-2],cabin_rings[-1]) if front else (cabin_rings[0],cabin_rings[1])

        def end_glass_point(t, fraction, a=a, b=b):
            x=a[0][0]+(b[0][0]-a[0][0])*t
            section=[tuple(a[j][i]+(b[j][i]-a[j][i])*t for i in range(3)) for j in range(1,6)]
            z=fraction*abs(section[0][2])
            for left,right in zip(section[:-1],section[1:],strict=True):
                if left[2]-1e-9 <= z <= right[2]+1e-9:
                    u=(z-left[2])/(right[2]-left[2])
                    y=left[1]+(right[1]-left[1])*u
                    return (x,y+.004,z)
            raise ValueError('Glass point is outside roof cross-section')

        fractions=[-.90,-.57,0,.57,.90]
        for left,right in zip(fractions[:-1],fractions[1:],strict=True):
            points=[end_glass_point(t,fraction) for t,fraction in
                    [(.11,left),(.11,right),(.86,right),(.86,left)]]
            for triangle in cabin_roof_triangles:
                projected=[(p[0],p[2],p[1]) for p in triangle]
                clipped=clip_to_triangle([(p[0],p[2]) for p in points],projected)
                if len(clipped)>=3:
                    window=[]
                    for x,z in clipped:
                        weights=projected_barycentric(x,z,projected)
                        y=sum(w*p[1] for w,p in zip(weights,triangle,strict=True))
                        window.append((x,y+.004,z))
                    glass.face(window,(1 if front else -1,1,0))
        outline=[end_glass_point(.11,f) for f in fractions]
        outline += [end_glass_point(.86,f) for f in reversed(fractions)]
        polyline(surrounds,outline+[outline[0]],.022,(1 if front else -1,1,0))

    trim = new('lower_bumpers_and_sills', 2)
    # Follow the lower body skin around each corner, avoiding partly buried black triangles.
    for direction in [-1,1]:
        end=direction*2.2425
        trim.face([(end,.37,-.779),(end,.37,.779),(end,.52,.793),(end,.52,-.793)],(direction,0,0))
        for sign in [-1,1]:
            lower=[side_point(direction*x,.37,sign,.002) for x in [2.06,2.14,2.205]]
            upper=[side_point(direction*x,.52,sign,.002) for x in [2.06,2.14,2.205]]
            lower.append((end,.37,sign*.779))
            upper.append((end,.52,sign*.793))
            for i in range(len(lower)-1):
                trim.face([lower[i],lower[i+1],upper[i+1],upper[i]],(direction,0,sign))
    for sign in [-1,1]:
        a,b=sorted([sign*.884,sign*.909])
        box(trim,(-.93,.35,a),(.89,.44,b))
    arch_trim = new('wheel_arch_trim', 2)
    for axle in wheel_x:
        for sign in [-1,1]:
            for i in range(32):
                angles=[math.pi*i/32,math.pi*(i+1)/32]
                points=[]
                for radius,a in [(.405,angles[0]),(.440,angles[0]),(.440,angles[1]),(.405,angles[1])]:
                    x=axle+radius*math.cos(a)
                    y=.35+radius*math.sin(a)
                    points.append(side_point(x,y,sign,.002))
                arch_trim.face(points,(0,0,sign))

    grille = new('front_grille', 6)
    # Broad waisted grille below the swept-back high lamps (QL, not NQ5 boomerangs).
    grille_outline=[(2.227,.91,-.52),(2.227,.935,-.30),(2.227,.89,0),
                    (2.227,.935,.30),(2.227,.91,.52),(2.227,.70,.57),
                    (2.227,.655,.35),(2.227,.67,0),(2.227,.655,-.35),(2.227,.70,-.57)]
    # A triangle fan around an interior point handles the waisted outline.
    center=(2.227,.79,0)
    for i,p in enumerate(grille_outline):
        grille.face([center,p,grille_outline[(i+1)%len(grille_outline)]],(1,0,0))
    polyline(chrome,[(x+.002,y,z) for x,y,z in grille_outline]+[(2.229,.91,-.52)],.018,(1,0,0))
    grille_detail = new('grille_and_lamp_details', 9)
    for y in [.712,.756,.800,.844]:
        polyline(grille_detail,[(2.232,y,-.49),(2.232,y,.49)],.007,(1,0,0))
    for z in [-.44,-.33,-.22,-.11,0,.11,.22,.33,.44]:
        polyline(grille_detail,[(2.234,.702,z),(2.234,.862,z)],.008,(1,0,0))
    lower_outline=[(2.239,.565,-.46),(2.239,.565,.46),(2.239,.635,.41),(2.239,.635,-.41)]
    grille.face(lower_outline,(1,0,0))
    for y in [.583,.611]:
        polyline(grille_detail,[(2.241,y,-.40),(2.241,y,.40)],.006,(1,0,0))

    headlight = new('front_lamps', 4)
    taillight = new('rear_lamps', 5)
    lamp_housing = new('lamp_housings', 6)
    lamp_inserts = new('lamp_inserts', 7)
    for sign in [-1,1]:
        # Headlamp surface slopes up/back along the bonnet shoulder.
        points=[(2.196,.955,sign*.59),(2.156,1.026,sign*.77),
                (1.62,1.113,sign*.804),(1.82,1.082,sign*.665)]
        headlight.face(points,(1,1,sign))
        # Close the lamp-to-bonnet transition with painted fender faces.
        bases=[]
        for x,y,z in points:
            width=width_at(x)
            bonnet_y=top_at(x)+.025*(1-abs(z)/(width-.06))
            bases.append((x,min(y-.006,bonnet_y),z))
        for i,p in enumerate(points):
            k=(i+1)%len(points)
            body.face([bases[i],bases[k],points[k],p],(p[0]-1.9,.15,sign))
        polyline(lamp_housing,points+[points[0]],.009,(0,1,0))
        for t in [.20,.49,.73]:
            x=2.15-.48*t
            y=1.028+.082*t
            polyline(lamp_inserts,[(x,y,sign*(.675+.025*t)),(x-.025,y+.006,sign*(.765+.025*t))],.018,(1,1,sign))
        # Small lower lamp recesses; no trim-specific four-dot GT-Line signature.
        low=[(2.214,.58,sign*.63),(2.214,.585,sign*.79),
             (2.214,.77,sign*.80),(2.214,.77,sign*.65)]
        lamp_housing.face(low,(1,0,sign))
        polyline(headlight,[(2.216,.645,sign*.66),(2.216,.645,sign*.77)],.026,(1,0,sign))
        rear=[(-2.21,.96,sign*.32),(-2.212,.96,sign*.77),
              (-2.212,1.045,sign*.77),(-2.21,1.04,sign*.32)]
        taillight.face(rear,(-1,0,0))
        side=[(-2.208,.96,sign*.775),(-1.75,.99,sign*.91),
              (-1.72,1.08,sign*.90),(-2.208,1.045,sign*.775)]
        taillight.face(side,(-1,0,sign))
        polyline(lamp_housing,rear+[rear[0]],.011,(-1,0,0))
        polyline(lamp_inserts,[(-2.214,1.008,sign*.37),(-2.214,1.008,sign*.74)],.013,(-1,0,0))
        polyline(taillight,[(-2.24,.56,sign*.59),(-2.24,.56,sign*.75)],.022,(-1,0,0))

    # Rear hatch, unmarked plate recess and roof spoiler, deliberately no invented badge/plate.
    polyline(seams,[(-2.211,.62,-.48),(-2.213,.94,-.50),(-2.211,1.06,-.49)],.009,(-1,0,0))
    polyline(seams,[(-2.211,.62,.48),(-2.213,.94,.50),(-2.211,1.06,.49)],.009,(-1,0,0))
    lamp_housing.face([(-2.214,.71,-.23),(-2.214,.71,.23),(-2.214,.82,.23),(-2.214,.82,-.23)],(-1,0,0))
    polyline(chrome,[(-2.216,.84,-.25),(-2.216,.84,.25)],.014,(-1,0,0))
    spoiler=new('rear_roof_spoiler',0,'body')
    spoiler.face([(-1.61,1.50,-.75),(-1.61,1.50,.75),(-1.31,1.585,.716),(-1.31,1.585,-.716)],(-1,1,0))
    polyline(taillight,[(-1.615,1.50,-.16),(-1.615,1.50,.16)],.014,(-1,1,0))

    for axle_index,x in enumerate(wheel_x):
        for sign in [-1,1]:
            name=f'wheel_{"rear" if axle_index == 0 else "front"}_{"left" if sign < 0 else "right"}'
            tire=new(name,2,'wheel')
            # Rounded sidewalls with a dark inset wheel well, rather than a solid metal disc.
            tire_rings=[]
            for z,radius in [(.6875,.298),(.708,.330),(.735,.350),(.875,.350),(.906,.333),(.916,.302)]:
                tire_rings.append([(x+radius*math.cos(2*math.pi*i/40),
                                    .35+radius*math.sin(2*math.pi*i/40),sign*z) for i in range(40)])
            for a,b in zip(tire_rings[:-1],tire_rings[1:],strict=True):
                for i in range(40):
                    k=(i+1)%40
                    tire.face([a[i],a[k],b[k],b[i]],(a[i][0]-x,a[i][1]-.35,0))
            radial_strip(tire,x,.35,sign*.916,.222,.302,normal=sign)
            cylinder(tire,x,.35,*sorted([sign*.897,sign*.900]),.222,40)
            smooth(tire)
            rim=new(f'{name}_rim',3,'wheel')
            radial_strip(rim,x,.35,sign*.918,.207,.232,normal=sign)
            radial_strip(rim,x,.35,sign*.919,.192,.202,normal=sign)
            # Five split spokes: ten tapered blades, no externally loaded texture/material.
            for i in range(5):
                base=2*math.pi*i/5
                for split in [-1,1]:
                    a=base+split*.115
                    coords=[]
                    for radius,angle in [(.055,base+split*.05-.055),(.215,a-.045),
                                         (.215,a+.045),(.055,base+split*.05+.055)]:
                        coords.append((x+radius*math.cos(angle),.35+radius*math.sin(angle),sign*.920))
                    rim.face(coords,(0,0,sign))
            cylinder(rim,x,.35,*sorted([sign*.917,sign*.922]),.055,24)
            for i in range(5):
                a=2*math.pi*i/5
                cylinder(rim,x+.036*math.cos(a),.35+.036*math.sin(a),*sorted([sign*.922,sign*.924]),.007,8)

    # Only mirrors use the separately documented provisional maximum width.
    model_half_mirror=dims['mirror_width']/2/(dims['body_width']/1.855)
    for sign in [-1,1]:
        mirror=new(f'mirror_{"left" if sign < 0 else "right"}',0,'mirror')
        stem=new(f'{mirror.name}_stem',2,'mirror')
        a,b=sorted([sign*.815,sign*min(.945,model_half_mirror-.014)])
        box(stem,(.49,1.10,a),(.565,1.145,b))
        inner,outer=sign*.90,sign*model_half_mirror
        # Faceted cap has an exact outermost point while looking less box-like.
        ring=[(.44,1.145,inner),(.48,1.235,inner),(.63,1.235,inner),(.70,1.18,inner),(.64,1.12,inner)]
        tip=[(.47,1.15,outer),(.50,1.218,outer),(.61,1.218,outer),(.66,1.18,outer),(.61,1.132,outer)]
        for i in range(5):
            k=(i+1)%5
            mirror.face([ring[i],ring[k],tip[k],tip[i]],(0,ring[i][1]-1.17,sign))
        mirror.face(tip,(0,0,sign))
        surface=new(f'{mirror.name}_glass',1,'mirror')
        a,b=sorted([sign*.93,sign*(model_half_mirror-.014)])
        surface.face([(.455,1.15,a),(.455,1.15,b),(.482,1.207,b),(.482,1.207,a)],(-1,0,0))
        smooth(mirror)

    scale=[dims['length']/4.485,dims['height']/1.635,dims['body_width']/1.855]
    for mesh in meshes:
        mesh.positions=[tuple(v*s for v,s in zip(p,scale,strict=True)) for p in mesh.positions]
        transformed=[tuple(v/s for v,s in zip(n,scale,strict=True)) for n in mesh.normals]
        mesh.normals=[tuple(v/math.sqrt(sum(x*x for x in n)) for v in n) for n in transformed]
        # Trig/cross-product cancellation leaves platform-dependent ~1e-14
        # components on planar surfaces. Canonicalize only these near-zero
        # unit-normal components (including -0.0), below float32's ~1e-7
        # precision at unit scale. Keep positions and nonzero directions exact;
        # shared Mesh/encode_glb and the fire-engine assets remain unchanged.
        mesh.normals=[tuple(0.0 if abs(v) < 1e-12 else v for v in n) for n in mesh.normals]
    return meshes

def encode_glb(profile, meshes, *, material_definitions=None,
               generator='FireLane simplified SUV builder'):
    materials = []
    if material_definitions is None:
        material_definitions = [
        ('pearl_white_paint',[.72,.76,.76,1],.30,.26),
        ('dark_glass',[.035,.065,.083,1],.32,.16),
        ('rubber_and_trim',[.026,.032,.038,1],.0,.79),
        ('wheel_alloy',[.53,.57,.58,1],.78,.23),
        ('headlight',[.77,.86,.9,1],.25,.23),
        ('taillight',[.48,.018,.025,1],.12,.24),
        ('grille_inset',[.012,.018,.023,1],.08,.62),
        ('satin_chrome',[.50,.54,.55,1],.78,.22),
        ('panel_seam',[.11,.14,.15,1],.10,.50),
        ('grille_slats',[.065,.080,.085,1],.35,.38),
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
