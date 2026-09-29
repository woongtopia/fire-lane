// 합성 지붕 도형·소유권 검사. 사진 대응이나 현장 치수 검증은 아니다.
import assert from "node:assert/strict";
import test from "node:test";
import { createRoofDetails } from "./roof-details.js";

const outer = [[0, 0], [12, 0], [12, 10], [0, 10]];
const hole = [[4, 3], [8, 3], [8, 7], [4, 7]];
const concave = [[0, 0], [12, 0], [12, 4], [4, 4], [4, 10], [0, 10]];
const quad = (x0, n0, x1, n1) => [[[x0, n0], [x1, n0], [x1, n1]], [[x0, n0], [x1, n1], [x0, n1]]];
const holeCaps = [...quad(0, 0, 12, 3), ...quad(0, 7, 12, 10), ...quad(0, 3, 4, 7), ...quad(8, 3, 12, 7)];
const concaveCaps = [...quad(0, 0, 12, 4), ...quad(0, 4, 4, 10)];
const roof = (kind = "gable", rings = [outer]) => ({ kind, height_m: 6.6, rings,
  axis: [1, 0], rise_m: 2, material: kind === "flat" ? "roofConcrete" : "roofBlue",
  status: kind === "flat" ? "UNOBSERVED_ROOF_FLAT_FALLBACK" : "PHOTO_ROOF_ESTIMATE", imageNumbers: [3] });
class Attribute {
  constructor(array, itemSize) { Object.assign(this, { array, itemSize, count: array.length / itemSize }); }
  getX(index) { return this.array[index * this.itemSize]; }
  getY(index) { return this.array[index * this.itemSize + 1]; }
  getZ(index) { return this.array[index * this.itemSize + 2]; }
}
const freeze = (value) => {
  if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
};
function fixture(specs = [{ reference: roof(), caps: quad(0, 0, 12, 10) }], options = {}) {
  const geometries = [], meshes = [], materials = new Map(), calls = [];
  class Geometry {
    constructor() { this.attributes = {}; this.disposals = 0; geometries.push(this); }
    setAttribute(name, attribute) { this.attributes[name] = attribute; return this; }
    getAttribute(name) { return this.attributes[name]; }
    dispose() { this.disposals++; if (geometries.indexOf(this) + 1 === options.failDisposeAt) throw new Error("dispose failure"); }
  }
  class Mesh {
    constructor(geometry, material) {
      if (meshes.length + 1 === options.failMeshAt) throw new Error("mesh failure");
      Object.assign(this, { geometry, material, userData: {} }); meshes.push(this);
    }
  }
  const originals = specs.map(({ reference, caps = [], indexed = false, photoReplaced = false }, index) => {
    const points = caps.flatMap((cap) => cap.flatMap(([e, n]) => [e, (reference?.height_m ?? 0) + 0.02, -n]));
    const position = new Attribute(new Float32Array(points), 3);
    const geometry = { getAttribute(name) { return name === "position" ? position : undefined; },
      getIndex() { return indexed ? new Attribute(new Uint16Array(Array.from({ length: position.count }, (_, i) => i)), 1) : null; },
      dispose() { assert.fail("original geometry disposed"); } };
    return { geometry, visible: index % 2 === 0, material: {},
      userData: freeze({ id: `building:${index}`, role: "gis_building", roofReference: reference, photoReplaced }) };
  });
  let traversing = false, adds = 0;
  const group = { children: [...originals], traverse(fn) { traversing = true; this.children.forEach(fn); traversing = false; },
    add(mesh) { assert.equal(traversing, false); this.children.push(mesh); if (++adds === options.failAddAt) throw new Error("add failure"); },
    remove(mesh) { this.children = this.children.filter((value) => value !== mesh); } };
  const mat = (name) => {
    calls.push(name); if (calls.length === options.failMaterialAt) throw new Error("material failure");
    if (!materials.has(name)) materials.set(name, { name, dispose() { assert.fail("shared material disposed"); } });
    return materials.get(name);
  };
  const before = originals.map((source) => ({ source, geometry: source.geometry, material: source.material,
    userData: source.userData, visible: source.visible, positions: [...source.geometry.getAttribute("position").array] }));
  const unchanged = () => {
    before.forEach((old) => { assert.equal(old.source.geometry, old.geometry); assert.equal(old.source.material, old.material);
      assert.equal(old.source.userData, old.userData); assert.equal(old.source.visible, old.visible);
      assert.deepEqual([...old.source.geometry.getAttribute("position").array], old.positions); });
  };
  return { THREE: { BufferGeometry: Geometry, BufferAttribute: Attribute, Mesh }, group, mat, calls, originals,
    geometries, materials, unchanged, added: () => group.children.filter((source) => !originals.includes(source)) };
}
const vec = (attribute, index) => [attribute.getX(index), attribute.getY(index), attribute.getZ(index)];
const sub = (a, b) => a.map((value, index) => value - b[index]);
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a.reduce((sum, value, index) => sum + value * b[index], 0);
const near = (actual, expected, tolerance = 2e-5) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);
function inspect(mesh) {
  const { position, normal, uv } = mesh.geometry.attributes;
  assert.equal(position.count % 3, 0); assert.ok(position.count > 0);
  assert.equal(normal.count, position.count); assert.equal(uv.count, position.count);
  for (const attr of [position, normal, uv]) assert.ok([...attr.array].every(Number.isFinite));
  for (let i = 0; i < position.count; i += 3) {
    const [a, b, c] = [0, 1, 2].map((offset) => vec(position, i + offset));
    const area = cross(sub(b, a), sub(c, a)), length = Math.hypot(...area);
    assert.ok(length > 1e-8);
    for (let j = 0; j < 3; j++) { near(Math.hypot(...vec(normal, i + j)), 1); near(dot(area, vec(normal, i + j)) / length, 1); }
  }
  assert.equal(mesh.userData.role, "roof_detail"); assert.equal(mesh.userData.editable, false);
  assert.equal(mesh.userData.fixed, true); assert.equal(mesh.userData.reference_only, true);
  assert.equal(mesh.castShadow, false); assert.equal(mesh.receiveShadow, false);
}
function surfaceTriangles(mesh) {
  const { position, normal } = mesh.geometry.attributes, result = [];
  for (let i = 0; i < position.count; i += 3) if (normal.getY(i) > 0.001) result.push([0, 1, 2].map((offset) => vec(position, i + offset)));
  return result;
}
const projectedArea = (triangles) => triangles.reduce((sum, [a, b, c]) => sum + Math.abs(cross(sub(b, a), sub(c, a))[1]) / 2, 0);

test("메타데이터·유효한 위쪽 면이 없거나 교체된 원본이면 지붕을 만들지 않는다", () => {
  for (const specs of [[], [{ reference: undefined }], [{ reference: roof(), caps: [] }],
    [{ reference: roof(), caps: quad(0, 0, 12, 10), photoReplaced: true }]]) {
    const f = fixture(specs); const details = createRoofDetails(f.THREE, f.group, f.mat);
    details.setVisible(true); details.dispose(); details.dispose(); f.unchanged();
    assert.equal(f.added().length, 0); assert.equal(f.geometries.length, 0); assert.equal(f.calls.length, 0);
  }
});

test("박공지붕은 원본 삼각형을 마루에서 나누고 두 경사·막음면을 만든다", () => {
  const f = fixture(); const details = createRoofDetails(f.THREE, f.group, f.mat), mesh = f.added()[0]; inspect(mesh);
  const tops = surfaceTriangles(mesh); near(projectedArea(tops), 120);
  assert.ok(tops.length > 2, "마루를 가로지르는 cap이 분할되지 않았다");
  for (const tri of tops) for (const [e, y, z] of tri) near(y, 6.63 + 2 * (1 - Math.abs(-z - 5) / 5));
  assert.ok(tops.some((tri) => tri.some((point) => Math.abs(point[2] + 5) < 1e-5 && Math.abs(point[1] - 8.63) < 1e-5)));
  for (const tri of tops) assert.ok(tri.every((point) => -point[2] <= 5 + 1e-5) || tri.every((point) => -point[2] >= 5 - 1e-5));
  f.unchanged(); details.dispose();
});

test("경사지붕은 오목 외곽과 중정의 투영 면적·빈 공간을 보존한다", () => {
  for (const kind of ["gable", "hip"]) for (const [rings, caps, area] of [[[concave], concaveCaps, 72], [[outer, hole], holeCaps, 104]]) {
    const reference = roof(kind, rings), f = fixture([{ reference, caps, indexed: true }]);
    const details = createRoofDetails(f.THREE, f.group, f.mat), mesh = f.added()[0]; inspect(mesh);
    const tops = surfaceTriangles(mesh); near(projectedArea(tops), area);
    for (const tri of tops) {
      const [e, , z] = tri.reduce((sum, point) => sum.map((value, i) => value + point[i] / 3), [0, 0, 0]);
      if (rings.length === 2) assert.ok(!(e > 4 && e < 8 && -z > 3 && -z < 7), "중정 위에 지붕 면이 생겼다");
      else assert.ok(!(e > 4 && -z > 4), "오목 외곽 밖으로 지붕 면이 생겼다");
    }
    f.unchanged(); details.dispose();
  }
});

test("모임지붕은 네 경사와 짧은 마루를 만들고 방향 회전에 함께 회전한다", () => {
  for (const rotate of [false, true]) {
    const transform = ([x, n]) => rotate ? [10 + x * 0.6 - n * 0.8, 20 + x * 0.8 + n * 0.6] : [x, n];
    const reference = { ...roof("hip", [outer.map(transform)]), axis: rotate ? [0.6, 0.8] : [1, 0] };
    const f = fixture([{ reference, caps: quad(0, 0, 12, 10).map((cap) => cap.map(transform)) }]);
    const details = createRoofDetails(f.THREE, f.group, f.mat), mesh = f.added()[0]; inspect(mesh);
    const tops = surfaceTriangles(mesh); near(projectedArea(tops), 120, 6e-5);
    const sides = new Set();
    for (const tri of tops) for (const [e, y, z] of tri) {
      const q = rotate ? [e - 10, -z - 20] : [e, -z];
      const x = rotate ? q[0] * 0.6 + q[1] * 0.8 : q[0];
      const n = rotate ? q[0] * -0.8 + q[1] * 0.6 : q[1];
      near(y, 6.63 + Math.max(0, Math.min(x, 12 - x, n, 10 - n)) * 0.4);
      if (Math.abs(y - 8.63) < 2e-5) sides.add(Math.round(x));
    }
    assert.ok(sides.has(5) && sides.has(7), "사방 경사의 양 끝 마루가 없다");
    details.dispose();
  }
});

test("평평한 옥상 테두리는 외곽·중정을 따르고 낮게 유지하며 winding을 가리지 않는다", () => {
  for (const rings of [[outer, hole], [[...outer].reverse(), [...hole].reverse()]]) {
    const f = fixture([{ reference: roof("flat", rings), caps: holeCaps }]);
    const details = createRoofDetails(f.THREE, f.group, f.mat), mesh = f.added()[0]; inspect(mesh);
    const positions = mesh.geometry.getAttribute("position");
    for (let i = 0; i < positions.count; i++) {
      const [e, y, z] = vec(positions, i), n = -z;
      assert.ok(y >= 6.62999 && y <= 6.81001);
      assert.ok(e >= -1e-5 && e <= 12.00001 && n >= -1e-5 && n <= 10.00001);
      assert.ok(!(e > 4.00001 && e < 7.99999 && n > 3.00001 && n < 6.99999), "옥상 테두리가 중정으로 돌출됐다");
      const distance = Math.min(e, 12 - e, n, 10 - n,
        e >= 3.99999 && e <= 8.00001 ? Math.min(Math.abs(n - 3), Math.abs(n - 7)) : Infinity,
        n >= 2.99999 && n <= 7.00001 ? Math.min(Math.abs(e - 4), Math.abs(e - 8)) : Infinity);
      assert.ok(distance <= 0.14001, "테두리가 옥상 내부를 덮었다");
    }
    assert.ok(projectedArea(surfaceTriangles(mesh)) < 16);
    f.unchanged(); details.dispose();
  }
});

test("같은 재질을 공유해 묶고 토글·반복 정리 동안 원본과 공유 재질을 보존한다", () => {
  const f = fixture([{ reference: roof(), caps: quad(0, 0, 12, 10) },
    { reference: roof("hip"), caps: quad(0, 0, 12, 10) },
    { reference: roof("flat"), caps: quad(0, 0, 12, 10) }]);
  const details = createRoofDetails(f.THREE, f.group, f.mat), added = f.added();
  assert.equal(added.length, 2); assert.deepEqual(f.calls, ["roofBlue", "roofConcrete"]);
  assert.deepEqual(added[0].userData.buildingIds, ["building:0", "building:1"]);
  assert.deepEqual(added[0].userData.roofKinds, ["gable", "hip"]);
  for (const value of [false, true, false, true]) { details.setVisible(value); added.forEach((mesh) => assert.equal(mesh.visible, value)); }
  details.dispose(); details.dispose(); details.setVisible(true); f.unchanged();
  assert.deepEqual(f.group.children, f.originals); f.geometries.forEach((geometry) => assert.equal(geometry.disposals, 1));
});

test("중간 생성·부착 실패 시 만든 geometry를 모두 한 번 정리하고 원본을 남긴다", () => {
  const specs = [{ reference: roof(), caps: quad(0, 0, 12, 10) }, { reference: roof("flat"), caps: quad(0, 0, 12, 10) }];
  for (const options of [{ failMaterialAt: 2 }, { failMeshAt: 2 }, { failAddAt: 1 }]) {
    const f = fixture(specs, options);
    assert.throws(() => createRoofDetails(f.THREE, f.group, f.mat), /failure/);
    assert.deepEqual(f.group.children, f.originals); f.unchanged();
    assert.equal(f.geometries.length, 2); f.geometries.forEach((geometry) => assert.equal(geometry.disposals, 1));
  }
});

test("정리 하나가 실패해도 나머지 자원을 정리하며 잘못된 경사지붕은 생성하지 않는다", () => {
  const f = fixture([{ reference: roof(), caps: quad(0, 0, 12, 10) },
    { reference: roof("flat"), caps: quad(0, 0, 12, 10) }], { failDisposeAt: 1 });
  const details = createRoofDetails(f.THREE, f.group, f.mat);
  assert.throws(() => details.dispose(), AggregateError); details.dispose();
  f.geometries.forEach((geometry) => assert.equal(geometry.disposals, 1)); assert.deepEqual(f.group.children, f.originals);
  const invalid = fixture([{ reference: { ...roof(), axis: [0, 0] }, caps: quad(0, 0, 12, 10) }]);
  assert.throws(() => createRoofDetails(invalid.THREE, invalid.group, invalid.mat), /마루/);
  assert.equal(invalid.geometries.length, 0); invalid.unchanged();
});
