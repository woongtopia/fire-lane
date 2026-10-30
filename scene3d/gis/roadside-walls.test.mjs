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
  return { THREE: { BufferGeometry, BufferAttribute, MeshStandardMaterial, Mesh, DoubleSide: "double" },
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

test("갈색 벽은 정확한 양쪽 경계에서 0~10m로 서고 차도 폭과 원본을 보존한다", () => {
  const boundaries = [{ id: "road", segments: [[[2, -3], [8, -3]], [[2, 3], [8, 3]]],
    paintSegments: [[[2, -2.8], [8, -2.8]], [[2, 2.8], [8, 2.8]]] }];
  const before = structuredClone(boundaries), f = fixture(boundaries);
  const layer = createRoadsideWalls(f.THREE, f.group), wall = layer.mesh;
  assert.equal(f.group.children.length, 2);
  assert.equal(f.resources.length, 2, "도로 조각마다 geometry/material을 늘리지 않는다");
  assert.equal(wall.material.color, "#8b5a2b"); assert.equal(wall.material.side, "double");
  assert.equal(wall.castShadow, true); assert.equal(wall.receiveShadow, false);
  assert.equal(wall.userData.role, "gis_roadside_wall"); assert.equal(wall.userData.segment_count, 2);
  assert.equal(wall.userData.fixed, true); assert.equal(wall.userData.editable, false);
  assert.equal(wall.geometry.normalsComputed, true); assert.equal(wall.geometry.boundsComputed, true);
  const vertices = positions(wall);
  assert.equal(vertices.length, 12);
  assert.deepEqual(new Set(vertices.map(point => point[1])), new Set([0, 10]));
  assert.deepEqual(new Set(vertices.map(point => point[2])), new Set([3, -3]));
  assert.ok(vertices.every(([x]) => x === 2 || x === 8));
  assert.deepEqual(boundaries, before);
  assert.equal(ROAD_SIDE_WALL_SPEC.thickness_m, 0); assert.ok(Object.isFrozen(ROAD_SIDE_WALL_SPEC));
  layer.dispose(); layer.dispose();
  assert.deepEqual(f.group.children, [f.original]);
  assert.ok(f.resources.every(resource => resource.disposals === 1));
});

test("십자 교차로는 내부선과 네 도로 끝을 막지 않고 노출된 여덟 경계만 벽으로 만든다", () => {
  const roads = [road("east", [-10,-3,10,3], [[-10,0],[10,0]], 6),
    road("north", [-2,-10,2,10], [[0,-10],[0,10]], 4)];
  const before = structuredClone(roads), boundaries = buildRoadBoundarySegments(roads), f = fixture(boundaries);
  const layer = createRoadsideWalls(f.THREE, f.group), vertices = positions(layer.mesh);
  assert.equal(layer.mesh.userData.segment_count, 8);
  for (let i = 0; i < vertices.length; i += 6) {
    const a = vertices[i], b = vertices[i + 1];
    const x = (a[0] + b[0]) / 2, north = -(a[2] + b[2]) / 2;
    assert.ok(Math.abs(x) >= 2 && Math.abs(north) >= 3, "교차로 내부를 횡단하는 벽이 없다");
    assert.ok(!(Math.abs(x) === 10 && a[0] === b[0]), "동서 방향 도로 끝은 열려 있다");
    assert.ok(!(Math.abs(north) === 10 && a[2] === b[2]), "남북 방향 도로 끝은 열려 있다");
  }
  assert.deepEqual(roads, before); layer.dispose();
});

test("T 교차로 입구와 도로 내부 이음은 벽으로 닫지 않는다", () => {
  const boundaries = buildRoadBoundarySegments([road("east", [-10,-3,10,3], [[-10,0],[10,0]], 6),
    road("north", [-2,0,2,10], [[0,0],[0,10]], 4)]);
  const f = fixture(boundaries), layer = createRoadsideWalls(f.THREE, f.group);
  assert.equal(layer.mesh.userData.segment_count, 5);
  const vertices = positions(layer.mesh);
  for (let i = 0; i < vertices.length; i += 6) {
    const [a,b] = vertices.slice(i, i + 2);
    assert.ok(!(a[2] === -3 && b[2] === -3 && Math.abs((a[0] + b[0]) / 2) < 2));
  }
  layer.dispose();
});

test("폭 미확정과 빈 경계에는 벽이나 GPU 자원을 만들지 않는다", () => {
  for (const boundaries of [[], [{ segments: [] }], [{ segments: [[[0,0],[0,0]]] }]]) {
    const f = fixture(boundaries), layer = createRoadsideWalls(f.THREE, f.group);
    assert.equal(layer.mesh, null); assert.equal(f.resources.length, 0);
    layer.dispose(); assert.deepEqual(f.group.children, [f.original]);
  }
});

test("잘못된 경계는 장면에 부착하거나 GPU 자원을 만들기 전에 거부한다", () => {
  for (const boundaries of [{}, [{ segments: null }], [{ segments: [[[0,0],[NaN,1]]] }],
    [{ segments: [[[0,0],[1e300,1]]] }], [{ segments: [[[0,0],["2",1]]] }]]) {
    const f = fixture(boundaries);
    assert.throws(() => createRoadsideWalls(f.THREE, f.group), /경계|유한|렌더 범위/);
    assert.equal(f.resources.length, 0); assert.deepEqual(f.group.children, [f.original]);
  }
});

test("벽 생성·부착 실패는 만든 자원을 회수하고 기존 장면을 보존한다", () => {
  for (const failAt of ["normals", "material", "add"]) {
    const f = fixture([{ segments: [[[0,0],[2,0]]] }], { failAt });
    assert.throws(() => createRoadsideWalls(f.THREE, f.group), new RegExp(failAt));
    assert.deepEqual(f.group.children, [f.original]);
    assert.ok(f.resources.every(resource => resource.disposals === 1));
  }
});

test("geometry 해제 실패도 material 정리와 장면에서 벽 제거를 막지 않는다", () => {
  const f = fixture([{ segments: [[[0,0],[2,0]]] }], { disposeFailure: "geometry" });
  const layer = createRoadsideWalls(f.THREE, f.group);
  assert.throws(() => layer.dispose(), /자원 정리/); layer.dispose();
  assert.deepEqual(f.group.children, [f.original]);
  assert.ok(f.resources.every(resource => resource.disposals === 1));
});
