import test from "node:test";
import assert from "node:assert/strict";
import { buildRoadBoundarySegments } from "./road-boundaries.js";
import { createRoadsideWalls, ROAD_SIDE_WALL_SPEC } from "./roadside-walls.js";

function fixture(boundaries = [], { failAt, disposeFailure } = {}) {
  const resources = [];
  class Resource {
    constructor(kind) { this.kind = kind; this.disposals = 0; resources.push(this); }
    dispose() { this.disposals++; if (this.kind === disposeFailure) throw new Error(`dispose ${this.kind}`); }
  }
  class BufferGeometry extends Resource {
    constructor() { super("geometry"); this.attributes = {}; }
    setAttribute(name, value) { this.attributes[name] = value; return this; }
    getAttribute(name) { return this.attributes[name]; }
    computeVertexNormals() { if (failAt === "normals") throw new Error("normals"); this.normalsComputed = true; }
    computeBoundingSphere() { this.boundsComputed = true; }
  }
  class BufferAttribute { constructor(array, itemSize) { Object.assign(this, { array, itemSize, count: array.length / itemSize }); } }
  class DataTexture extends Resource {
    constructor(data, width, height) {
      if (failAt === "texture") throw new Error("texture");
      super("texture"); this.image = { data, width, height };
      this.repeat = { set(x, y) { this.x = x; this.y = y; } };
    }
  }
  class MeshStandardMaterial extends Resource {
    constructor(options) {
      if (failAt === "material") throw new Error("material");
      super("material"); Object.assign(this, options);
    }
  }
  class Mesh { constructor(geometry, material) { Object.assign(this, { geometry, material, userData: {} }); } }
  const original = { unchanged: true };
  const group = { children: [original], userData: { roadBoundarySegments: boundaries },
    add(mesh) { this.children.push(mesh); if (failAt === "add") throw new Error("add"); },
    remove(mesh) { this.children = this.children.filter(value => value !== mesh); },
  };
  return { THREE: { BufferGeometry, BufferAttribute, MeshStandardMaterial, DataTexture, Mesh, DoubleSide: "double",
    RGBAFormat: "rgba", UnsignedByteType: "byte", RepeatWrapping: "repeat", SRGBColorSpace: "srgb",
    NoColorSpace: "data", LinearFilter: "linear", LinearMipmapLinearFilter: "mipmap-linear" },
    resources, group, original };
}
const positions = mesh => {
  const values = mesh.geometry.getAttribute("position").array;
  return Array.from({ length: values.length / 3 }, (_, i) => Array.from(values.slice(i * 3, i * 3 + 3)));
};
const road = (id, [left, bottom, right, top], points, width) => ({ id, points,
  width_display: { status: "GIS_DERIVED_MIN_WIDTH", width_m: width,
    polygons: [[[[left,bottom],[right,bottom],[right,top],[left,top]]]] },
});
const boundary = (segments, overrides = {}) => ({ widthM: 4, widthStatus: "GIS_DERIVED_MIN_WIDTH", segments, ...overrides });

test("창문 외벽은 정확한 양쪽 경계에서 0~5m로 서고 차도 폭과 원본을 보존한다", () => {
  const boundaries = [boundary([[[2, -2], [8, -2]], [[2, 2], [8, 2]]], { id: "road",
    paintSegments: [[[2, -1.8], [8, -1.8]], [[2, 1.8], [8, 1.8]]] })];
  const before = structuredClone(boundaries), f = fixture(boundaries);
  const layer = createRoadsideWalls(f.THREE, f.group), wall = layer.mesh;
  assert.equal(f.group.children.length, 2);
  assert.equal(f.resources.length, 3, "모든 벽이 geometry 1개·material 1개·texture 1개를 공유한다");
  assert.equal(wall.material.color, 0xffffff); assert.equal(wall.material.side, "double");
  assert.ok(wall.material.map); assert.equal(wall.material.bumpMap, undefined);
  assert.equal(wall.material.map.colorSpace, "srgb");
  assert.equal(wall.material.transparent, false);
  assert.equal(wall.userData.revision, "roadside-walls-v8-5m-width-range-window-facade");
  assert.equal(wall.userData.height_m, 5);
  assert.equal(wall.userData.surface.revision, "cream-window-facade-v1");
  assert.deepEqual(wall.userData.surface.tile_m, [2.7, 3.3]);
  assert.equal(wall.material.map.repeat.x * 2.7, 1);
  assert.equal(wall.material.map.repeat.y * 3.3, 1);
  assert.equal(wall.castShadow, true); assert.equal(wall.receiveShadow, false);
  assert.equal(wall.userData.role, "gis_roadside_wall"); assert.equal(wall.userData.segment_count, 2);
  assert.equal(wall.userData.fixed, true); assert.equal(wall.userData.editable, false);
  assert.equal(wall.geometry.normalsComputed, true); assert.equal(wall.geometry.boundsComputed, true);
  const vertices = positions(wall);
  assert.equal(vertices.length, 12);
  assert.deepEqual(new Set(vertices.map(point => point[1])), new Set([0, 5]));
  assert.deepEqual(new Set(vertices.map(point => point[2])), new Set([2, -2]));
  assert.ok(vertices.every(([x]) => x === 2 || x === 8));
  assert.deepEqual(boundaries, before);
  assert.equal(ROAD_SIDE_WALL_SPEC.thickness_m, 0); assert.ok(Object.isFrozen(ROAD_SIDE_WALL_SPEC));
  assert.ok(Object.isFrozen(ROAD_SIDE_WALL_SPEC.surface));
  assert.ok(Object.isFrozen(ROAD_SIDE_WALL_SPEC.surface.tile_m));
  layer.dispose(); layer.dispose();
  assert.deepEqual(f.group.children, [f.original]);
  assert.ok(f.resources.every(resource => resource.disposals === 1));
});

test("미터 UV는 비스듬한 벽에서도 창문 크기를 유지하고 이어진 경계의 무늬를 맞춘다", () => {
  const f = fixture([boundary([[[0,0],[3,4]], [[3,4],[6,8]], [[-2,0],[-2,10]]])]);
  const layer = createRoadsideWalls(f.THREE, f.group);
  const uv = layer.mesh.geometry.getAttribute("uv");
  const values = Array.from(uv.array);
  assert.equal(uv.count, layer.mesh.geometry.getAttribute("position").count);
  assert.equal(values[2] - values[0], 5, "5m 경계를 단위 정사각형에 늘려 붙이지 않는다");
  assert.equal(values[12], values[2], "같은 직선에서 이어지는 두 구간의 UV가 같다");
  assert.equal(values[26] - values[24], 10);
  assert.equal(values[5], 5);
  assert.ok(values.every(Number.isFinite));
  assert.equal(f.resources.filter(resource => resource.kind === "material").length, 1);
  layer.dispose();
});

test("벽은 2.5m 이상·6m 미만에만 만들고 양쪽 경계값을 구분한다", () => {
  const boundaries = [2.499, 2.5, 5.999, 6, 6.001, 12].map((widthM, i) =>
    boundary([[[i * 10, 0], [i * 10 + 2, 0]]], { widthM }));
  const before = structuredClone(boundaries), f = fixture(boundaries);
  const layer = createRoadsideWalls(f.THREE, f.group), vertices = positions(layer.mesh);
  assert.equal(layer.mesh.userData.segment_count, 2);
  assert.deepEqual(new Set(vertices.map(([x]) => x)), new Set([10, 12, 20, 22]));
  assert.equal(layer.mesh.userData.road_width_gte_m, 2.5);
  assert.equal(layer.mesh.userData.road_width_lt_m, 6);
  assert.equal(layer.mesh.userData.road_width_basis, "GIS_DERIVED_MIN_WIDTH");
  assert.deepEqual(boundaries, before);
  layer.dispose();
});

test("벽을 없앤 2.5m 미만 도로도 이웃 도로의 벽 사이 교차 통로를 유지한다", () => {
  const roads = [road("narrow-east", [-10,-1,10,1], [[-10,0],[10,0]], 2),
    road("north", [-2,-10,2,10], [[0,-10],[0,10]], 4)];
  const before = structuredClone(roads), boundaries = buildRoadBoundarySegments(roads), f = fixture(boundaries);
  const layer = createRoadsideWalls(f.THREE, f.group), vertices = positions(layer.mesh);
  assert.equal(layer.mesh.userData.segment_count, 4);
  for (let i = 0; i < vertices.length; i += 6) {
    const a = vertices[i], b = vertices[i + 1];
    const x = (a[0] + b[0]) / 2, north = -(a[2] + b[2]) / 2;
    assert.ok(Math.abs(x) === 2 && Math.abs(north) >= 1,
      "4m 도로 옆에만 벽을 만들고 벽 없는 2m 도로의 교차 통로를 막지 않는다");
  }
  assert.deepEqual(roads, before);
  layer.dispose();
});

test("6m 도로와 교차하는 4m 도로의 벽은 넓은 도로와 교차로 입구를 막지 않는다", () => {
  const roads = [road("east", [-10,-3,10,3], [[-10,0],[10,0]], 6),
    road("north", [-2,-10,2,10], [[0,-10],[0,10]], 4)];
  const before = structuredClone(roads), boundaries = buildRoadBoundarySegments(roads), f = fixture(boundaries);
  const layer = createRoadsideWalls(f.THREE, f.group), vertices = positions(layer.mesh);
  assert.equal(layer.mesh.userData.segment_count, 4);
  for (let i = 0; i < vertices.length; i += 6) {
    const a = vertices[i], b = vertices[i + 1];
    const x = (a[0] + b[0]) / 2, north = -(a[2] + b[2]) / 2;
    assert.ok(Math.abs(x) === 2 && Math.abs(north) >= 3, "4m 도로 옆에만 서며 6m 교차 도로를 횡단하는 벽이 없다");
    assert.ok(!(Math.abs(x) === 10 && a[0] === b[0]), "동서 방향 도로 끝은 열려 있다");
    assert.ok(!(Math.abs(north) === 10 && a[2] === b[2]), "남북 방향 도로 끝은 열려 있다");
  }
  assert.deepEqual(roads, before); layer.dispose();
});

test("T 교차로 입구와 도로 내부 이음은 벽으로 닫지 않는다", () => {
  const boundaries = buildRoadBoundarySegments([road("east", [-10,-3,10,3], [[-10,0],[10,0]], 6),
    road("north", [-2,0,2,10], [[0,0],[0,10]], 4)]);
  const f = fixture(boundaries), layer = createRoadsideWalls(f.THREE, f.group);
  assert.equal(layer.mesh.userData.segment_count, 2);
  const vertices = positions(layer.mesh);
  for (let i = 0; i < vertices.length; i += 6) {
    const [a,b] = vertices.slice(i, i + 2);
    assert.ok(!(a[2] === -3 && b[2] === -3 && Math.abs((a[0] + b[0]) / 2) < 2));
  }
  layer.dispose();
});

test("폭 미확정과 빈 경계에는 벽이나 GPU 자원을 만들지 않는다", () => {
  const segment = [[[0,0],[2,0]]];
  for (const boundaries of [[], [boundary([])], [boundary([[[0,0],[0,0]]])],
    ...[undefined, null, NaN, Infinity, -Infinity, -1, 0, 2.499, "4", 6, 12].map(widthM => [boundary(segment, { widthM })]),
    ...[undefined, null, "UNKNOWN"].map(widthStatus => [boundary(segment, { widthStatus })])]) {
    const f = fixture(boundaries), layer = createRoadsideWalls(f.THREE, f.group);
    assert.equal(layer.mesh, null); assert.equal(f.resources.length, 0);
    layer.dispose(); assert.deepEqual(f.group.children, [f.original]);
  }
});

test("잘못된 경계는 장면에 부착하거나 GPU 자원을 만들기 전에 거부한다", () => {
  for (const boundaries of [{}, [boundary(null)], [boundary([[[0,0],[NaN,1]]])],
    [boundary([[[0,0],[1e300,1]]])], [boundary([[[0,0],["2",1]]])]]) {
    const f = fixture(boundaries);
    assert.throws(() => createRoadsideWalls(f.THREE, f.group), /경계|유한|렌더 범위/);
    assert.equal(f.resources.length, 0); assert.deepEqual(f.group.children, [f.original]);
  }
});

test("벽 생성·부착 실패는 만든 자원을 회수하고 기존 장면을 보존한다", () => {
  for (const failAt of ["normals", "texture", "material", "add"]) {
    const f = fixture([boundary([[[0,0],[2,0]]])], { failAt });
    assert.throws(() => createRoadsideWalls(f.THREE, f.group), new RegExp(failAt));
    assert.deepEqual(f.group.children, [f.original]);
    assert.ok(f.resources.every(resource => resource.disposals === 1));
  }
});

test("geometry 해제 실패도 material·texture 정리와 장면에서 벽 제거를 막지 않는다", () => {
  const f = fixture([boundary([[[0,0],[2,0]]])], { disposeFailure: "geometry" });
  const layer = createRoadsideWalls(f.THREE, f.group);
  assert.throws(() => layer.dispose(), /자원 정리/); layer.dispose();
  assert.deepEqual(f.group.children, [f.original]);
  assert.ok(f.resources.every(resource => resource.disposals === 1));
});
