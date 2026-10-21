import assert from "node:assert/strict";
import test from "node:test";
import { applyMetricUv, createGisAppearance, facadeVariant } from "./appearance.js";

// Attribute/resource doubles check coordinate and ownership boundaries; browser
// verification covers the actual Three renderer, lighting, and surface pixels.
class Attribute {
  constructor(array, itemSize) { this.array = array; this.itemSize = itemSize; this.count = array.length / itemSize; }
  getX(i) { return this.array[i * this.itemSize]; }
  getY(i) { return this.array[i * this.itemSize + 1]; }
  getZ(i) { return this.array[i * this.itemSize + 2]; }
}
const THREE = {
  BufferAttribute: Attribute,
  BufferGeometry: class { constructor() { return geometry([], false); } },
  MeshBasicMaterial: class { constructor(options) { Object.assign(this, resource(), options); } },
  MeshStandardMaterial: class { constructor(options) { Object.assign(this, resource(), options); } },
  DataTexture: class {
    constructor(data, width, height) {
      Object.assign(this, resource(), { image: { data, width, height },
        repeat: { set(x, y) { Object.assign(this, { x, y }); } } });
    }
  },
  Mesh: class {
    constructor(geometry, material) {
      Object.assign(this, { geometry, material, visible: true, castShadow: false, receiveShadow: false, userData: {} });
    }
  },
  DoubleSide: 2,
};
const resource = () => ({ disposals: 0, dispose() { this.disposals++; } });

function geometry(points = [[0, 0.02, 0], [3, 0.02, 4], [3, 6.62, 4]], withUv = true) {
  const attributes = {
    position: new Attribute(new Float32Array(points.flat()), 3),
    normal: new Attribute(new Float32Array(points.flatMap(() => [-0.8, 0, 0.6])), 3),
  };
  if (withUv) attributes.uv = new Attribute(new Float32Array(points.flatMap(() => [0.2, 0.7])), 2);
  return {
    ...resource(), attributes, index: new Uint16Array([0, 1, 2]),
    getAttribute(name) { return this.attributes[name]; },
    setAttribute(name, value) { this.attributes[name] = value; return this; },
    deleteAttribute(name) { delete this.attributes[name]; return this; },
  };
}

function mesh(role, options = {}) {
  return {
    geometry: geometry(), material: resource(), visible: true,
    castShadow: false, receiveShadow: false,
    userData: { role, sourceId: "synthetic-building" }, ...options,
  };
}
const group = (...objects) => ({
  children: objects,
  traverse(visit) { this.children.forEach(visit); },
  add(object) { this.children.push(object); },
  remove(object) { this.children = this.children.filter((child) => child !== object); },
});

function surfaceFixture() {
  const texture = resource();
  const road = { ...resource(), map: texture }, roof = { ...resource(), map: texture };
  const walls = [0, 1, 2, 3].map(() => ({ ...resource(), map: texture }));
  const resources = [road, roof, ...walls, texture];
  const bundle = {
    road, roof, walls, disposals: 0,
    // Deliberately not idempotent: the appearance owner must release once.
    dispose() { this.disposals++; resources.forEach((value) => value.dispose()); },
  };
  return { bundle, resources, factory: () => bundle };
}

test("폭 미확정 교차로는 현실감의 아스팔트와 자료 모드 회색만 전환하고 도색을 만들지 않는다", () => {
  const patch = mesh("gis_junction_display_only", { userData: {
    role: "gis_junction_display_only", sourceId: "test-missing", displayOnly: true, widthM: null, widthStatus: "UNKNOWN",
  } });
  const original = patch.material, originalData = structuredClone(patch.userData);
  const content = group(patch), surfaces = surfaceFixture();
  const appearance = createGisAppearance(THREE, content, surfaces.factory);
  appearance.setMode("realistic");
  assert.equal(patch.material, surfaces.bundle.road);
  assert.equal(patch.visible, true);
  assert.deepEqual(content.children, [patch], "표시 보완은 중앙선·경계 도색을 추가하지 않는다");
  appearance.setMode("data");
  assert.equal(patch.material, original);
  assert.equal(patch.visible, true);
  assert.deepEqual(patch.userData, originalData);
  appearance.dispose();
  assert.equal(patch.material, original);
});

test("현실감 모드 왕복은 GIS 좌표·높이·출처와 원본 재질을 보존한다", () => {
  // 휴대 가능한 합성 입력이다. 외곽·내부 구멍·높이·출처는 실제 현장 자료가 아니다.
  const site = { buildings: [{
    id: "synthetic-building", source_id: "synthetic-source", height_m: 6.6,
    height_status: "GIS_FLOORS_ESTIMATE",
    source_properties: { uid: "synthetic-source", flo: 2, name: "합성 시험 건물" },
    height_source: {
      kind: "gis_floors", source_field: "flo", source_value: 2,
      floors: 2, height_per_floor_m: 3.3,
      match: { status: "UNMATCHED", reason: "합성 시험 근거" },
    },
    polygons: [[
      [[2, 2], [14, 2], [14, 14], [2, 14], [2, 2]],
      [[5, 5], [5, 9], [9, 9], [9, 5], [5, 5]],
    ]],
  }] };
  const before = structuredClone(site);
  const buildingData = site.buildings.find((building) => building.height_m > 0);
  const ring = buildingData.polygons[0][0];
  const points = [[ring[0][0], 0.02, -ring[0][1]],
    [ring[1][0], 0.02, -ring[1][1]], [ring[1][0], buildingData.height_m + 0.02, -ring[1][1]]];
  const building = mesh("gis_building", { geometry: geometry(points), castShadow: true, receiveShadow: true, userData: {
    role: "gis_building", sourceId: buildingData.source_id, source: buildingData,
  } });
  const road = mesh("gis_min_width_band");
  const guide = mesh("gis_building_outline", { visible: false });
  const centerline = mesh("gis_road_centerline", { userData: {
    role: "gis_road_centerline", sourceId: "synthetic-road", widthM: 8, widthStatus: "GIS_DERIVED_MIN_WIDTH",
  } });
  const landmark = mesh("gis_landmark");
  const objects = [building, road, guide, centerline, landmark];
  const snapshots = objects.map((object) => ({
    material: object.material, visible: object.visible, castShadow: object.castShadow,
    receiveShadow: object.receiveShadow, position: object.geometry.attributes.position,
    coordinates: [...object.geometry.attributes.position.array], normal: object.geometry.attributes.normal,
    index: object.geometry.index, triangles: [...object.geometry.index], uv: object.geometry.attributes.uv,
    uvArray: object.geometry.attributes.uv.array, uvValues: [...object.geometry.attributes.uv.array],
  }));
  const surfaces = surfaceFixture();
  const scene = group(...objects);
  scene.userData = { roadBoundarySegments: [{ id: "synthetic-road", sourceId: "synthetic-road",
    widthM: 8, widthStatus: "GIS_DERIVED_MIN_WIDTH", segments: [[[0, 4], [10, 4]], [[0, -4], [10, -4]]] }] };
  const appearance = createGisAppearance(THREE, scene, surfaces.factory);
  const marking = scene.children.find((object) => object.userData.role === "gis_road_marking");
  const edgeMarking = scene.children.find((object) => object.userData.role === "gis_road_edge_marking");
  assert.ok(marking);
  assert.ok(edgeMarking);
  assert.equal(marking.visible, false);
  assert.equal(edgeMarking.visible, false);
  objects.forEach((object, i) => assert.strictEqual(object.material, snapshots[i].material));
  assert.strictEqual(building.geometry.attributes.uv, snapshots[0].uv);
  assert.strictEqual(building.geometry.attributes.uv.array, snapshots[0].uvArray);
  appearance.setMode("realistic");
  assert.strictEqual(building.material[0], surfaces.bundle.roof);
  assert.ok(surfaces.bundle.walls.includes(building.material[1]));
  assert.strictEqual(road.material, surfaces.bundle.road);
  assert.equal(building.castShadow, false);
  assert.equal(building.receiveShadow, false);
  assert.equal(road.receiveShadow, false);
  assert.equal(centerline.visible, false);
  assert.equal(marking.visible, true);
  assert.equal(edgeMarking.visible, true);
  assert.equal(marking.castShadow, false);
  assert.equal(marking.receiveShadow, true);
  assert.strictEqual(landmark.material, snapshots[4].material);
  appearance.setMode("data");
  assert.equal(marking.visible, false);
  assert.equal(edgeMarking.visible, false);
  objects.forEach((object, i) => {
    const saved = snapshots[i];
    assert.strictEqual(object.material, saved.material);
    assert.equal(object.visible, saved.visible);
    assert.equal(object.castShadow, saved.castShadow);
    assert.equal(object.receiveShadow, saved.receiveShadow);
  });
  appearance.setMode("realistic");
  assert.equal(marking.visible, true);
  assert.equal(edgeMarking.visible, true);
  appearance.dispose();
  assert.equal(scene.children.includes(marking), false);
  assert.equal(scene.children.includes(edgeMarking), false);
  assert.equal(marking.geometry.disposals, 1);
  assert.equal(marking.material.disposals, 1);
  assert.equal(edgeMarking.geometry.disposals, 1);
  assert.equal(edgeMarking.material.disposals, 1);
  objects.forEach((object, i) => {
    const saved = snapshots[i];
    assert.strictEqual(object.geometry.attributes.position, saved.position);
    assert.deepEqual([...saved.position.array], saved.coordinates);
    assert.strictEqual(object.geometry.attributes.normal, saved.normal);
    assert.strictEqual(object.geometry.index, saved.index);
    assert.deepEqual([...object.geometry.index], saved.triangles);
    assert.strictEqual(object.geometry.attributes.uv, saved.uv);
    assert.strictEqual(object.geometry.attributes.uv.array, saved.uvArray);
    assert.deepEqual([...object.geometry.attributes.uv.array], saved.uvValues);
    assert.strictEqual(object.material, saved.material);
    assert.equal(saved.material.disposals, 0);
    assert.equal(object.geometry.disposals, 0);
  });
  assert.strictEqual(building.userData.source, buildingData);
  assert.deepEqual(site, before);
});

test("사진 참고 건물은 현실감에서 교체하고 자료 모드에서는 원형으로 복원한다", () => {
  const original = mesh("gis_building", { userData: { role: "gis_building", sourceId: 34488, photoReplaced: true } });
  const parts = [0, 1].map(() => mesh("gis_building", { visible: false, userData: {
    role: "gis_building", sourceId: 34488, photoReference: { roofColor: 0x4494bd, wallPalette: 0 },
  } }));
  const edges = mesh("gis_building_outline", { visible: false, userData: {
    role: "gis_building_outline", photoReference: { kind: "photo_partition" },
  } });
  const objects = [original, ...parts, edges];
  const saved = objects.map((object) => ({ material: object.material, visible: object.visible,
    position: [...object.geometry.attributes.position.array] }));
  const surfaces = surfaceFixture();
  const appearance = createGisAppearance(THREE, group(...objects), surfaces.factory);
  appearance.setMode("realistic");
  assert.equal(original.visible, false);
  assert.equal(edges.visible, false);
  parts.forEach((part) => assert.equal(part.visible, true));
  const roof = parts[0].material[0];
  assert.strictEqual(roof, parts[1].material[0]);
  assert.equal(roof.color, 0x4494bd);
  assert.strictEqual(roof.map, surfaces.bundle.roof.map);
  assert.strictEqual(parts[0].material[1], surfaces.bundle.walls[0]);
  appearance.setMode("data");
  objects.forEach((object, i) => {
    assert.equal(object.visible, saved[i].visible);
    assert.strictEqual(object.material, saved[i].material);
  });
  appearance.setMode("realistic");
  appearance.dispose(); appearance.dispose();
  assert.equal(roof.disposals, 1);
  surfaces.resources.forEach((resource) => assert.equal(resource.disposals, 1));
  objects.forEach((object, i) => {
    assert.equal(object.visible, saved[i].visible);
    assert.equal(object.material.disposals, 0);
    assert.deepEqual([...object.geometry.attributes.position.array], saved[i].position);
  });
});

test("다듬은 도로 면은 현실감에서만 교체하며 왕복·정리 후 원본 폭·좌표·재질을 복원한다", () => {
  const original = mesh("gis_min_width_band", { userData: {
    role: "gis_min_width_band", sourceId: "synthetic-junction", widthM: 50, junctionReplaced: true,
  }, geometry: geometry([[0, 0.005, 25], [8, 0.005, 25], [8, 0.005, -25]]) });
  const replacement = mesh("gis_road_junction_band", { visible: false, userData: {
    role: "gis_road_junction_band", sourceId: "synthetic-junction", widthM: 50, realisticOnly: true,
    junctionAdjustment: { id: "junction", sourceWidthM: 50 },
  }, geometry: geometry([[0, 0.005, 6.5], [8, 0.005, 6.5], [8, 0.005, -6.5]]) });
  const hiddenContext = mesh("gis_min_width_band", { visible: false });
  const objects = [original, replacement, hiddenContext];
  const saved = objects.map((object) => ({
    material: object.material, visible: object.visible, metadata: structuredClone(object.userData),
    geometry: object.geometry, position: object.geometry.attributes.position,
    coordinates: [...object.geometry.attributes.position.array], uv: object.geometry.attributes.uv,
    uvValues: [...object.geometry.attributes.uv.array],
  }));
  const surfaces = surfaceFixture();
  const appearance = createGisAppearance(THREE, group(...objects), surfaces.factory);
  assert.equal(original.visible, true);
  assert.equal(replacement.visible, false);
  for (let cycle = 0; cycle < 2; cycle++) {
    appearance.setMode("realistic");
    assert.equal(original.visible, false);
    assert.equal(replacement.visible, true);
    assert.equal(hiddenContext.visible, false);
    assert.strictEqual(replacement.material, surfaces.bundle.road);
    assert.equal(replacement.castShadow, false);
    assert.equal(replacement.receiveShadow, false);
    appearance.setMode("data");
    objects.forEach((object, i) => {
      assert.equal(object.visible, saved[i].visible);
      assert.strictEqual(object.material, saved[i].material);
      assert.strictEqual(object.geometry, saved[i].geometry);
      assert.strictEqual(object.geometry.attributes.position, saved[i].position);
      assert.deepEqual([...object.geometry.attributes.position.array], saved[i].coordinates);
      assert.deepEqual(object.userData, saved[i].metadata);
    });
  }
  appearance.setMode("realistic");
  appearance.dispose(); appearance.dispose();
  objects.forEach((object, i) => {
    assert.equal(object.visible, saved[i].visible);
    assert.strictEqual(object.material, saved[i].material);
    assert.strictEqual(object.geometry.attributes.uv, saved[i].uv);
    assert.deepEqual([...object.geometry.attributes.uv.array], saved[i].uvValues);
    assert.deepEqual(object.userData, saved[i].metadata);
    assert.equal(object.material.disposals, 0);
    assert.equal(object.geometry.disposals, 0);
  });
  surfaces.resources.forEach((resource) => assert.equal(resource.disposals, 1));
});

test("사선 벽의 UV 간격은 실제 수평 길이·높이이며 지붕과 도로는 지면 미터를 쓴다", () => {
  const wall = geometry();
  const originalPositions = [...wall.attributes.position.array];
  applyMetricUv(THREE, wall, true);
  const uv = wall.attributes.uv;
  assert.ok(Math.abs(uv.getX(1) - uv.getX(0) - 5) < 0.00001);
  assert.ok(Math.abs(uv.getY(2) - uv.getY(1) - 6.6) < 0.00001);
  assert.deepEqual([...wall.attributes.position.array], originalPositions);
  const roof = geometry([[7, 8, -9], [11, 8, -9], [11, 8, -15]]);
  roof.attributes.normal = new Attribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3);
  applyMetricUv(THREE, roof, true);
  assert.deepEqual([...roof.attributes.uv.array], [7, 9, 11, 9, 11, 15]);
  const road = geometry([[7, 0, -9], [11, 0, -9], [11, 0, -15]]);
  applyMetricUv(THREE, road);
  assert.deepEqual([...road.attributes.uv.array], [7, 9, 11, 9, 11, 15]);
});

test("여러 건물이 공유한 재질·텍스처는 한 번만 정리하고 원본 자원은 소유자에게 남긴다", () => {
  const buildings = [mesh("gis_building"), mesh("gis_building")];
  const originals = buildings.map((object) => object.material);
  const originalTexture = resource();
  originals.forEach((material) => { material.map = originalTexture; });
  const surfaces = surfaceFixture();
  const appearance = createGisAppearance(THREE, group(...buildings), surfaces.factory);
  appearance.setMode("realistic");
  assert.strictEqual(buildings[0].material[1], buildings[1].material[1]);
  appearance.dispose();
  appearance.dispose();
  assert.equal(surfaces.bundle.disposals, 1);
  surfaces.resources.forEach((value) => assert.equal(value.disposals, 1));
  originals.forEach((value) => assert.equal(value.disposals, 0));
  assert.equal(originalTexture.disposals, 0);
  assert.throws(() => appearance.setMode("realistic"), /정리된/);
});

test("생성 중 적용 실패는 이미 바꾼 UV를 복원하고 새 자원을 정리한다", () => {
  const originalUvMesh = mesh("gis_building");
  const noUvMesh = mesh("gis_min_width_band", { geometry: geometry(undefined, false) });
  const failingMesh = mesh("gis_building");
  const failure = new Error("synthetic position read failure");
  failingMesh.geometry.attributes.position.getX = () => { throw failure; };
  const originalUv = originalUvMesh.geometry.attributes.uv;
  const originalUvValues = [...originalUv.array];
  const failedUv = failingMesh.geometry.attributes.uv;
  const surfaces = surfaceFixture();
  assert.throws(() => createGisAppearance(THREE,
    group(originalUvMesh, noUvMesh, failingMesh), surfaces.factory), (error) => error === failure);
  assert.strictEqual(originalUvMesh.geometry.attributes.uv, originalUv);
  assert.deepEqual([...originalUv.array], originalUvValues);
  assert.equal(noUvMesh.geometry.attributes.uv, undefined);
  assert.strictEqual(failingMesh.geometry.attributes.uv, failedUv);
  assert.equal(surfaces.bundle.disposals, 1);
  surfaces.resources.forEach((value) => assert.equal(value.disposals, 1));
  for (const object of [originalUvMesh, noUvMesh, failingMesh]) {
    assert.equal(object.geometry.disposals, 0);
    assert.equal(object.material.disposals, 0);
  }
});

test("표시 모드는 명시한 두 값만 허용하고 같은 건물 외벽 선택은 안정적이다", () => {
  const building = mesh("gis_building");
  const material = building.material;
  const surfaces = surfaceFixture();
  const appearance = createGisAppearance(THREE, group(building), surfaces.factory);
  assert.throws(() => appearance.setMode("photograph"), /지원하지 않는/);
  assert.strictEqual(building.material, material);
  for (const id of ["synthetic-1", "synthetic-2", "합성 건물", 7]) {
    const index = facadeVariant(id, surfaces.bundle.walls.length);
    assert.ok(Number.isInteger(index) && index >= 0 && index < surfaces.bundle.walls.length);
    assert.equal(index, facadeVariant(id, surfaces.bundle.walls.length));
  }
  appearance.dispose();
});
