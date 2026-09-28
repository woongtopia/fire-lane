import test from "node:test";
import assert from "node:assert/strict";
import { createGisRoadMarkings } from "./road-markings.js";

class Attribute {
  constructor(array, itemSize) { Object.assign(this, { array, itemSize, count: array.length / itemSize }); }
  getX(i) { return this.array[i * this.itemSize]; }
  getY(i) { return this.array[i * this.itemSize + 1]; }
  getZ(i) { return this.array[i * this.itemSize + 2]; }
}
function fixture(lines, { failAt, disposeFailure } = {}) {
  const resources = [];
  let geometries = 0, additions = 0, traversing = false;
  class Resource {
    constructor(kind) { this.kind = kind; this.disposals = 0; resources.push(this); }
    dispose() { this.disposals++; if (disposeFailure === this.kind) throw new Error("dispose " + this.kind); }
  }
  class Geometry extends Resource {
    constructor() {
      if (failAt === "geometry2" && ++geometries === 2) throw new Error("geometry2");
      super("geometry"); this.attributes = {};
    }
    setAttribute(name, value) { this.attributes[name] = value; return this; }
    getAttribute(name) { return this.attributes[name]; }
  }
  class Material extends Resource {
    constructor(options) { super("material"); Object.assign(this, options); }
  }
  class Mesh { constructor(geometry, material) { Object.assign(this, { geometry, material, userData: {} }); } }
  const THREE = { BufferGeometry: Geometry, BufferAttribute: Attribute, MeshBasicMaterial: Material, Mesh, DoubleSide: "double" };
  const originals = lines.map((points, index) => ({
    geometry: { position: new Attribute(new Float32Array(points.flat()), 3),
      getAttribute() { return this.position; }, dispose() { assert.fail("원본 geometry를 해제했다"); } },
    material: { dispose() { assert.fail("원본 material을 해제했다"); } },
    userData: Object.freeze({ role: "gis_road_centerline", id: `road-${index}`, sourceId: `source-${index}` }), visible: true,
  }));
  const unrelated = { userData: { role: "gis_road_marking" }, visible: true };
  const group = {
    children: [...originals, unrelated],
    traverse(fn) { traversing = true; try { fn(this); this.children.forEach(fn); } finally { traversing = false; } },
    add(object) {
      assert.equal(traversing, false, "순회 중 객체를 추가했다");
      this.children.push(object);
      if (failAt === "add2" && ++additions === 2) throw new Error("add2");
    },
    remove(object) { this.children = this.children.filter((item) => item !== object); },
  };
  return { THREE, group, originals, unrelated, resources,
    added: () => group.children.filter((object) => !originals.includes(object) && object !== unrelated) };
}
const pointsOf = (mesh) => {
  const position = mesh.geometry.getAttribute("position");
  return Array.from({ length: position.count }, (_, i) => [position.getX(i), position.getY(i), position.getZ(i)]);
};
const close = (actual, expected, tolerance = 1e-6) => assert.ok(Math.abs(actual - expected) < tolerance, `${actual} != ${expected}`);
const line = [[0, 0.06, 0], [4, 0.06, 0]];

test("직선은 중심 양쪽 0.09m이고 원본 lift·좌표·재질·출처를 보존한다", () => {
  const input = fixture([line]), original = input.originals[0];
  const before = [...original.geometry.position.array], oldMaterial = original.material, oldData = original.userData;
  const markings = createGisRoadMarkings(input.THREE, input.group);
  const [mesh] = input.added();
  assert.equal(mesh.visible, false);
  assert.equal(mesh.castShadow, false);
  assert.equal(mesh.receiveShadow, false);
  assert.deepEqual(mesh.userData, { role: "gis_road_marking", id: "road-0", sourceId: "source-0" });
  assert.equal(mesh.material.color, 0xf6cf32);
  assert.equal(mesh.material.side, "double");
  assert.equal(mesh.material.transparent, false);
  assert.equal(mesh.material.opacity, 1);
  assert.equal(mesh.material.toneMapped, false);
  const points = pointsOf(mesh);
  close(Math.max(...points.map((p) => p[2])) - Math.min(...points.map((p) => p[2])), 0.18);
  for (const [x, y, z] of points) { assert.ok(x === 0 || x === 4); close(y, 0.06); close(Math.abs(z), 0.09); }
  markings.setVisible(true); assert.equal(mesh.visible, true);
  markings.setVisible(false); assert.equal(mesh.visible, false);
  markings.dispose(); markings.dispose();
  assert.deepEqual([...original.geometry.position.array], before);
  assert.equal(original.material, oldMaterial);
  assert.equal(original.userData, oldData);
  assert.equal(original.visible, true);
  assert.equal(input.unrelated.visible, true);
  assert.deepEqual(input.group.children, [original, input.unrelated]);
  assert.ok(input.resources.every((resource) => resource.disposals === 1));
});

test("사선도 월드 XZ 기준 중심 대칭 폭을 유지한다", () => {
  const input = fixture([[[2, 0.06, -3], [5, 0.06, 1]]]);
  const markings = createGisRoadMarkings(input.THREE, input.group);
  for (const [x, y, z] of pointsOf(input.added()[0])) {
    close(Math.abs((x - 2) * -0.8 + (z + 3) * 0.6), 0.09);
    close(y, 0.06);
  }
  markings.dispose();
});

test("굽은 선의 연결은 중심 양쪽 대칭이고 급각·되돌림에서 긴 돌출이나 NaN이 없다", () => {
  for (const end of [[4, 0.06, 4], [0.001, 0.06, 0.001], [0, 0.06, 0]]) {
    const input = fixture([[...line, end]]);
    const markings = createGisRoadMarkings(input.THREE, input.group);
    const points = pointsOf(input.added()[0]);
    assert.ok(points.flat().every(Number.isFinite));
    const corner = points.filter(([x, , z]) => Math.hypot(x - 4, z) <= 0.091);
    for (const [x, y, z] of corner) {
      close(y, 0.06);
      assert.ok(corner.some(([otherX, , otherZ]) => Math.abs(otherX + x - 8) < 1e-6 && Math.abs(otherZ + z) < 1e-6));
    }
    assert.ok(points.every(([x, , z]) => x >= -0.091 && x <= 4.091 && z >= -0.091 && z <= 4.091));
    if (end[2] === 4) {
      // 두 직선 사각 띠 사이 외측 bevel 삼각형이 끊긴 모서리를 메운다.
      assert.ok(points.some(([x, , z]) => x > 4.08 && Math.abs(z) < 1e-6));
      assert.ok(points.some(([x, , z]) => Math.abs(x - 4) < 1e-6 && z < -0.08));
      assert.ok(points.some(([x, , z]) => x === 4 && z === 0));
    }
    markings.dispose();
  }
});

test("연속 중복점은 안전하게 생략하고 길이가 없는 도로에는 자원을 만들지 않는다", () => {
  const clean = fixture([line]), repeated = fixture([[line[0], line[0], line[1], line[1]]]);
  const a = createGisRoadMarkings(clean.THREE, clean.group), b = createGisRoadMarkings(repeated.THREE, repeated.group);
  assert.deepEqual(pointsOf(clean.added()[0]), pointsOf(repeated.added()[0]));
  a.dispose(); b.dispose();
  const empty = fixture([[], [line[0]], [line[0], line[0]]]);
  const noMarkings = createGisRoadMarkings(empty.THREE, empty.group);
  assert.equal(empty.added().length, 0);
  assert.equal(empty.resources.length, 0);
  noMarkings.setVisible(true); noMarkings.dispose();
});

test("여러 도로는 재질 하나를 공유하고 모든 자체 자원을 한 번만 해제한다", () => {
  const input = fixture([line, [[0, 0.06, 2], [4, 0.06, 2]]]);
  const markings = createGisRoadMarkings(input.THREE, input.group);
  const [first, second] = input.added();
  assert.equal(first.material, second.material);
  assert.notEqual(first.geometry, second.geometry);
  assert.equal(second.userData.sourceId, "source-1");
  markings.dispose(); markings.dispose();
  assert.equal(input.added().length, 0);
  assert.equal(input.resources.length, 3);
  assert.ok(input.resources.every((resource) => resource.disposals === 1));
  assert.throws(() => markings.setVisible(true), /정리된/);
});

test("후속 도로가 잘못되거나 생성·부착이 실패해도 원본만 남고 생성 자원은 정리된다", () => {
  for (const failAt of ["invalid", "geometry2", "add2"]) {
    const input = fixture([line, failAt === "invalid" ? [[0, 0.06, 0], [NaN, 0.06, 4]] : line], { failAt });
    assert.throws(() => createGisRoadMarkings(input.THREE, input.group), /유한|geometry2|add2/);
    assert.equal(input.added().length, 0);
    assert.deepEqual(input.group.children, [...input.originals, input.unrelated]);
    assert.ok(input.resources.every((resource) => resource.disposals === 1));
  }
});

test("일부 해제 실패도 나머지 자원 정리와 추가 객체 제거를 막지 않는다", () => {
  const input = fixture([line, line], { disposeFailure: "material" });
  const markings = createGisRoadMarkings(input.THREE, input.group);
  assert.throws(markings.dispose, (error) => error instanceof AggregateError && /dispose material/.test(error.errors[0].message));
  assert.equal(input.added().length, 0);
  assert.ok(input.resources.every((resource) => resource.disposals === 1));
  markings.dispose();
});
