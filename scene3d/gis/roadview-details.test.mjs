// 합성 외관·울타리의 도형과 자원 소유권 검사다. 사진 위치나 현장 치수를 검증하지 않는다.
import assert from "node:assert/strict";
import test from "node:test";
import { createRoadviewDetails } from "./roadview-details.js";

const freezeDeep = (value) => {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freezeDeep);
    Object.freeze(value);
  }
  return value;
};
const reference = (face = { a: [10, 20], b: [22, 20], outward: [0, -1] }) => ({
  profile: "grey-office", height_m: 9.9, floors: 3, faces: [face],
});
const siteReference = () => ({
  fences: [{ label: "합성 회색 돌기단·흰 울타리", points: [[0, 3], [6, 3], [6, 8]],
    style: "white", baseHeight: 0.5, height: 1.2 }],
  paving: [{ label: "합성 포장면", bounds: [1, 4, 5, 8], material: "asphalt", height: 0.015 }],
});

class Attribute {
  constructor(array, itemSize) { Object.assign(this, { array, itemSize, count: array.length / itemSize }); }
  getX(index) { return this.array[index * this.itemSize]; }
  getY(index) { return this.array[index * this.itemSize + 1]; }
  getZ(index) { return this.array[index * this.itemSize + 2]; }
}

function fixture({ references = [reference()], site, failMeshAt, failAddAt, failDisposeAt } = {}) {
  const geometries = [], materialCalls = [], materials = new Map();
  let meshCount = 0, additions = 0, traversing = false;
  class Geometry {
    constructor() { this.attributes = {}; this.disposals = 0; geometries.push(this); }
    setAttribute(name, value) { this.attributes[name] = value; return this; }
    getAttribute(name) { return this.attributes[name]; }
    dispose() {
      this.disposals++;
      if (geometries.indexOf(this) + 1 === failDisposeAt) throw new Error("injected geometry disposal failure");
    }
  }
  class Mesh {
    constructor(geometry, material) {
      if (++meshCount === failMeshAt) throw new Error("injected Mesh construction failure");
      Object.assign(this, { geometry, material, userData: {} });
    }
  }
  const THREE = { BufferGeometry: Geometry, BufferAttribute: Attribute, Mesh };
  const mat = (name) => {
    materialCalls.push(name);
    if (!materials.has(name)) materials.set(name, {
      name, disposals: 0, dispose() { this.disposals++; },
    });
    return materials.get(name);
  };
  const originals = references.map((item, index) => ({
    geometry: { position: new Float32Array([10, 0, -20, 22, 9.9, -20]),
      dispose() { assert.fail("원본 geometry를 해제했다"); } },
    material: { dispose() { assert.fail("원본 material을 해제했다"); } },
    userData: freezeDeep({ role: "gis_building", id: `synthetic-building:${index}`,
      sourceId: `synthetic-source:${index}`, roadviewReference: structuredClone(item) }),
    visible: index % 2 === 0,
  }));
  const unrelated = { userData: Object.freeze({ role: "gis_road_centerline" }), visible: true };
  const group = {
    userData: freezeDeep(site ? { roadviewSite: structuredClone(site) } : {}),
    children: [...originals, unrelated],
    traverse(fn) {
      traversing = true;
      try { fn(this); this.children.forEach(fn); } finally { traversing = false; }
    },
    add(object) {
      assert.equal(traversing, false, "원본 순회 도중 장식을 추가했다");
      this.children.push(object);
      if (++additions === failAddAt) throw new Error("injected group attachment failure");
    },
    remove(object) { this.children = this.children.filter((item) => item !== object); },
  };
  const before = { children: [...group.children], data: group.userData,
    original: originals.map((item) => ({ geometry: item.geometry, positions: [...item.geometry.position],
      material: item.material, data: item.userData, visible: item.visible })) };
  const assertOriginals = (removed = false) => {
    assert.equal(group.userData, before.data);
    for (let index = 0; index < originals.length; index++) {
      const object = originals[index], old = before.original[index];
      assert.equal(object.geometry, old.geometry);
      assert.deepEqual([...object.geometry.position], old.positions);
      assert.equal(object.material, old.material);
      assert.equal(object.userData, old.data);
      assert.equal(object.visible, old.visible);
    }
    assert.equal(unrelated.visible, true);
    assert.deepEqual(group.children.slice(0, before.children.length), before.children);
    if (removed) assert.deepEqual(group.children, before.children);
  };
  return { THREE, group, mat, geometries, materials, materialCalls, assertOriginals,
    added: () => group.children.filter((item) => !before.children.includes(item)) };
}

const vec = (attribute, index) => [attribute.getX(index), attribute.getY(index), attribute.getZ(index)];
const sub = (a, b) => a.map((value, index) => value - b[index]);
const dot = (a, b) => a.reduce((sum, value, index) => sum + value * b[index], 0);
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const near = (actual, expected, tolerance = 1e-5) =>
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} != ${expected}`);

function inspectMesh(mesh) {
  const { position, normal, uv } = mesh.geometry.attributes;
  assert.equal(position.itemSize, 3);
  assert.equal(normal.itemSize, 3);
  assert.equal(uv.itemSize, 2);
  assert.ok(position.count > 0 && position.count % 3 === 0);
  assert.equal(normal.count, position.count);
  assert.equal(uv.count, position.count);
  for (const attribute of [position, normal, uv]) assert.ok([...attribute.array].every(Number.isFinite));
  for (let index = 0; index < normal.count; index++) near(Math.hypot(...vec(normal, index)), 1);
  for (let index = 0; index < position.count; index += 3) {
    const [a, b, c] = [0, 1, 2].map((offset) => vec(position, index + offset));
    const area = cross(sub(b, a), sub(c, a));
    assert.ok(Math.hypot(...area) > 1e-10, "면적이 없는 장식 삼각형");
    for (let offset = 0; offset < 3; offset++) {
      const n = vec(normal, index + offset);
      assert.ok(dot(area, n) / Math.hypot(...area) > 0.999, "삼각형 앞면과 바깥 법선 방향 불일치");
    }
  }
  assert.equal(mesh.userData.role, "roadview_detail");
  assert.equal(mesh.userData.reference_only, true);
  assert.equal(mesh.userData.editable, false);
  assert.equal(mesh.userData.dimension_status, "PHOTO_RATIO_ESTIMATE");
}

test("메타데이터가 없는 씬은 Three·재질 자원 없이 표시·정리를 무해하게 처리한다", () => {
  const input = fixture({ references: [] });
  const noThree = new Proxy({}, { get() { assert.fail("메타 없는 씬에서 Three를 호출했다"); } });
  const details = createRoadviewDetails(noThree, input.group, null);
  details.setVisible(true); details.setVisible(false); details.dispose(); details.dispose();
  input.assertOriginals(true);
  assert.equal(input.geometries.length, 0);
  assert.equal(input.materialCalls.length, 0);
});

test("사각 면·회색 기단 울타리·포장은 유한한 삼각형과 바깥 법선을 만들고 원본을 보존한다", () => {
  const input = fixture({ site: siteReference() });
  const details = createRoadviewDetails(input.THREE, input.group, input.mat);
  assert.ok(input.added().length > 1);
  input.added().forEach(inspectMesh);
  assert.ok(input.added().some((mesh) => mesh.userData.profiles.includes("site-fence")));
  assert.ok(input.added().some((mesh) => mesh.userData.profiles.includes("site-paving")));
  input.assertOriginals();
  details.dispose();
  input.assertOriginals(true);
});

test("반대 면 순서와 사선에서도 동·북 좌표와 장식이 붙는 바깥쪽을 유지한다", () => {
  const faces = [
    { a: [10, 20], b: [22, 20], outward: [0, -1] },
    { a: [22, 20], b: [10, 20], outward: [0, -1] },
    { a: [10, 20], b: [10, 32], outward: [-1, 0] },
    { a: [10, 32], b: [10, 20], outward: [1, 0] },
    { a: [10, 20], b: [17.2, 29.6], outward: [-0.8, 0.6] },
  ];
  for (const face of faces) {
    const input = fixture({ references: [reference(face)] });
    const details = createRoadviewDetails(input.THREE, input.group, input.mat);
    const delta = sub(face.b, face.a), length = Math.hypot(...delta), tangent = delta.map((value) => value / length);
    for (const mesh of input.added()) {
      inspectMesh(mesh);
      const position = mesh.geometry.getAttribute("position");
      for (let index = 0; index < position.count; index++) {
        const [x, y, z] = vec(position, index), groundOffset = sub([x, -z], face.a);
        const along = dot(groundOffset, tangent), outward = dot(groundOffset, face.outward);
        assert.ok(along >= -1e-5 && along <= length + 1e-5, "알려진 면의 양끝을 벗어났다");
        assert.ok(outward >= -1e-5 && outward < 0.6, "외관이 반대편이나 깊은 곳에 생성됐다");
        assert.ok(y > 0 && y <= 9.921, "장식이 건물 높이를 벗어났다");
      }
    }
    details.dispose(); input.assertOriginals(true);
  }
});

test("울타리·포장만 있어도 만들며 포장 높이는 지면부터 지정한 높이까지다", () => {
  for (const site of [
    { fences: siteReference().fences, paving: [] },
    { fences: [{ ...siteReference().fences[0], style: "green", baseHeight: 0 }], paving: [] },
    { fences: [], paving: siteReference().paving },
  ]) {
    const input = fixture({ references: [], site });
    const details = createRoadviewDetails(input.THREE, input.group, input.mat);
    assert.ok(input.added().length > 0);
    input.added().forEach(inspectMesh);
    if (site.paving.length) {
      const position = input.added()[0].geometry.getAttribute("position");
      const points = Array.from({ length: position.count }, (_, index) => vec(position, index));
      for (const [axis, min, max] of [[0, 1, 5], [1, 0, 0.015], [2, -8, -4]]) {
        near(Math.min(...points.map((point) => point[axis])), min);
        near(Math.max(...points.map((point) => point[axis])), max);
      }
    }
    details.dispose(); input.assertOriginals(true);
  }
});

test("표시 전환은 장식만 바꾸고 공유 재질은 유지하며 자체 geometry는 한 번만 정리한다", () => {
  const input = fixture({ references: [reference(), reference()], site: siteReference() });
  const details = createRoadviewDetails(input.THREE, input.group, input.mat);
  const meshes = input.added();
  assert.ok(meshes.every((mesh) => mesh.visible === false));
  details.setVisible(true);
  assert.ok(meshes.every((mesh) => mesh.visible === true));
  input.assertOriginals();
  details.setVisible(false);
  assert.ok(meshes.every((mesh) => mesh.visible === false));
  assert.equal(new Set(input.materialCalls).size, input.materialCalls.length, "같은 재질을 반복 요청했다");
  for (const mesh of meshes) assert.equal(mesh.material, input.materials.get(mesh.userData.materialName));
  details.dispose(); details.dispose(); details.setVisible(true);
  input.assertOriginals(true);
  assert.ok(input.geometries.length > 1);
  assert.ok(input.geometries.every((geometry) => geometry.disposals === 1));
  assert.ok([...input.materials.values()].every((material) => material.disposals === 0));
});

test("Mesh 생성 또는 부착 중 실패하면 부분 생성물과 geometry를 모두 정리한다", () => {
  for (const failure of [{ failMeshAt: 2 }, { failAddAt: 2 }]) {
    const input = fixture({ site: siteReference(), ...failure });
    assert.throws(() => createRoadviewDetails(input.THREE, input.group, input.mat), /injected/);
    assert.ok(input.geometries.length >= 2, "부분 생성 이후 실패를 시험해야 한다");
    assert.ok(input.geometries.every((geometry) => geometry.disposals === 1));
    assert.ok([...input.materials.values()].every((material) => material.disposals === 0));
    input.assertOriginals(true);
  }
});

test("첫 geometry 정리가 실패해도 나머지를 정리하고 재호출 때 이중 해제하지 않는다", () => {
  const input = fixture({ site: siteReference(), failDisposeAt: 1 });
  const details = createRoadviewDetails(input.THREE, input.group, input.mat);
  assert.throws(() => details.dispose(), (error) => error instanceof AggregateError
    && error.errors.some((item) => /injected geometry disposal/.test(item.message)));
  details.dispose(); details.setVisible(true);
  input.assertOriginals(true);
  assert.ok(input.geometries.every((geometry) => geometry.disposals === 1));
  assert.ok([...input.materials.values()].every((material) => material.disposals === 0));
});

test("잘못된 외관 높이·면·울타리·포장 입력을 자원 생성 전에 거부한다", () => {
  const variants = [
    { references: [{ ...reference(), height_m: Infinity }] },
    { references: [{ ...reference(), profile: "toString" }] },
    { references: [reference({ a: [0, 0], b: [NaN, 2], outward: [1, 0] })] },
    { references: [reference({ a: [0, 0], b: [0, 0], outward: [1, 0] })] },
    { references: [reference({ a: [0, 0], b: [10, 0], outward: [1, 0] })] },
    { site: { ...siteReference(), fences: {} } },
    { site: { fences: [{ ...siteReference().fences[0], height: -1 }] } },
    { site: { fences: [{ ...siteReference().fences[0], points: [[0, 0], [1, Infinity]] }] } },
    { site: { paving: [{ ...siteReference().paving[0], bounds: [5, 4, 1, 8] }] } },
    { site: { paving: [{ ...siteReference().paving[0], height: NaN }] } },

  ];
  for (const variant of variants) {
    const input = fixture(variant);
    assert.throws(() => createRoadviewDetails(input.THREE, input.group, input.mat));
    input.assertOriginals(true);
    assert.equal(input.geometries.length, 0);
    assert.equal(input.materialCalls.length, 0);
  }
});
