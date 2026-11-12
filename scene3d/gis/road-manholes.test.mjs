import assert from "node:assert/strict";
import test from "node:test";
import { createRoadManholes, planRoadManholes, ROAD_MANHOLE_SPEC } from "./road-manholes.js";

const road = (id = "r", length = 80, width = 4) => ({ id, source_id: `source-${id}`, points: [[0, 0], [length, 0]],
  width_display: { status: "GIS_DERIVED_MIN_WIDTH", width_m: width,
    polygons: [[[[0, -width / 2], [length, -width / 2], [length, width / 2], [0, width / 2]]]] } });

test("원본 중심선을 따라 10m부터 20m 간격으로 결정적으로 놓고 도로 자료는 보존한다", () => {
  const roads = [road()], before = structuredClone(roads), first = planRoadManholes(roads);
  assert.deepEqual(first.placements.map(p => p.center_m), [[10, 0], [30, 0], [50, 0], [70, 0]]);
  assert.deepEqual(first.placements.map(p => p.station_m), [10, 30, 50, 70]);
  assert.deepEqual(first.summary.road_counts, [{ road_id: "r", source_id: "source-r", candidates: 4, placed: 4, outside: 0, overlap: 0 }]);
  assert.equal(first.summary.count, 4);
  assert.equal(first.summary.basis, "ILLUSTRATIVE_NOT_SURVEYED");
  assert.deepEqual(planRoadManholes(roads), first);
  assert.deepEqual(roads, before);
});

test("꺾인 도로는 각 조각에서 간격을 다시 시작하지 않고 누적 거리를 따른다", () => {
  const bent = road();
  bent.points = [[0, 0], [20, 0], [20, 0], [20, 40]];
  bent.width_display.polygons = [[[[0, -2], [22, -2], [22, 40], [18, 40], [18, 2], [0, 2]]]];
  assert.deepEqual(planRoadManholes([bent]).placements.map(p => p.center_m), [[10, 0], [20, 10], [20, 30]]);
});

test("중심만 도로에 있어도 외곽이 구멍·좁은 경계·끝을 침범하면 배치하지 않는다", () => {
  const holed = road("hole", 50);
  holed.width_display.polygons[0].push([[30.2, -0.1], [30.3, -0.1], [30.3, 0.1], [30.2, 0.1]]);
  const plan = planRoadManholes([holed]);
  assert.deepEqual(plan.placements.map(p => p.center_m), [[10, 0]]);
  assert.equal(plan.summary.road_counts[0].outside, 2, "30m 원판의 내부 구멍과 50m 도로 끝을 제외한다");
  assert.equal(planRoadManholes([road("narrow", 80, 0.6)]).summary.count, 0);
  const unknown = road("unknown");
  unknown.width_display = { status: "MISSING_WIDTH", width_m: null, polygons: [] };
  assert.equal(planRoadManholes([unknown]).summary.road_counts[0].candidates, 0);
});

test("겹치는 도로의 맨홀은 원본 순서와 무관하게 중복하지 않는다", () => {
  const a = road("a"), b = road("b");
  const first = planRoadManholes([a, b]);
  assert.deepEqual(planRoadManholes([b, a]), first);
  assert.equal(first.summary.count, 4);
  assert.equal(first.summary.road_counts[1].overlap, 4);
});

function fixture(roads = [road()], { failAt, disposalFailure } = {}) {
  const resources = [];
  const step = name => { if (failAt === name) throw new Error(`failure:${name}`); };
  class Resource {
    constructor(kind) { step(kind); this.kind = kind; this.disposals = 0; resources.push(this); }
    dispose() { this.disposals++; if (disposalFailure === this.kind) throw new Error(`dispose:${this.kind}`); }
  }
  class Attribute {
    constructor(array, itemSize) { Object.assign(this, { array, itemSize, count: array.length / itemSize }); }
    getY(i) { return this.array[i * this.itemSize + 1]; }
  }
  class BufferGeometry extends Resource {
    constructor() { super("geometry"); this.attributes = {}; }
    setAttribute(name, value) { this.attributes[name] = value; return this; }
    getAttribute(name) { return this.attributes[name]; }
    computeBoundingSphere() { step("bounds"); }
  }
  class DataTexture extends Resource {
    constructor(data, width, height) { super("texture"); this.image = { data, width, height }; }
  }
  class Material extends Resource { constructor(options) { super("material"); Object.assign(this, options); } }
  class Mesh { constructor(geometry, material) { Object.assign(this, { geometry, material, userData: {} }); } }
  const originals = roads.filter(r => r.width_display?.status === "GIS_DERIVED_MIN_WIDTH").map(r => ({
    userData: { role: "gis_min_width_band", id: r.id },
    geometry: { getAttribute() { return { count: 3, getY: () => 0.005 }; } }, material: { unchanged: true },
  }));
  const group = { userData: {}, children: [...originals],
    traverse(visit) { this.children.forEach(visit); },
    add(mesh) { this.children.push(mesh); step("add"); },
    remove(mesh) { this.children = this.children.filter(child => child !== mesh); },
  };
  return { roads, resources, originals, group,
    THREE: { BufferGeometry, BufferAttribute: Attribute, DataTexture, MeshStandardMaterial: Material, Mesh,
      RGBAFormat: "rgba", UnsignedByteType: "byte", SRGBColorSpace: "srgb", DoubleSide: "double",
      LinearFilter: "linear", LinearMipmapLinearFilter: "mipmap-linear" } };
}

test("맨홀 원판은 원래 도로 높이에 한 메시로 공유하고 자료 모드·정리에서 원본을 보존한다", () => {
  const f = fixture(), before = structuredClone(f.roads), layer = createRoadManholes(f.THREE, f.group, f.roads);
  const mesh = f.group.children.find(object => object.userData.role === "gis_road_manhole");
  assert.equal(mesh.visible, false);
  assert.equal(mesh.castShadow, false);
  assert.equal(mesh.receiveShadow, true);
  assert.equal(mesh.userData.collision, false);
  assert.equal(mesh.userData.road_mask, "USE_UNDERLYING_ROAD");
  assert.equal(mesh.material.depthWrite, false);
  assert.equal(mesh.material.polygonOffset, true);
  assert.deepEqual(f.resources.map(r => r.kind), ["geometry", "texture", "material"]);
  const positions = mesh.geometry.getAttribute("position"), normals = mesh.geometry.getAttribute("normal");
  assert.equal(positions.count, 4 * ROAD_MANHOLE_SPEC.radial_segments * 3);
  for (let i = 0; i < positions.count; i++) {
    assert.equal(positions.getY(i), Math.fround(0.005));
    assert.deepEqual([...normals.array.slice(i * 3, i * 3 + 3)], [0, 1, 0]);
  }
  const originalGeometry = f.originals[0].geometry;
  layer.setVisible(true); assert.equal(mesh.visible, true);
  layer.setVisible(false); assert.equal(mesh.visible, false);
  assert.equal(f.group.userData.roadManholes.count, 4);
  assert.deepEqual(f.roads, before);
  layer.dispose(); layer.dispose();
  assert.deepEqual(f.group.children, f.originals);
  assert.equal(f.originals[0].geometry, originalGeometry);
  assert.equal(f.group.userData.roadManholes, undefined);
  assert.ok(f.resources.every(r => r.disposals === 1));
  assert.throws(() => layer.setVisible(true), /정리된/);
});

test("원형 철판 무늬는 외부 자산 없이 결정적이고 불투명하며 테두리·홈을 구별한다", () => {
  const a = fixture(), b = fixture();
  const layers = [createRoadManholes(a.THREE, a.group, a.roads), createRoadManholes(b.THREE, b.group, b.roads)];
  const first = a.resources.find(r => r.kind === "texture"), second = b.resources.find(r => r.kind === "texture");
  assert.deepEqual(first.image, second.image);
  assert.deepEqual([first.image.width, first.image.height], [128, 128]);
  const pixels = first.image.data, shades = new Set();
  for (let i = 0; i < pixels.length; i += 4) {
    assert.equal(pixels[i], pixels[i + 1]); assert.equal(pixels[i], pixels[i + 2]); assert.equal(pixels[i + 3], 255);
    shades.add(pixels[i]);
  }
  assert.ok(Math.max(...shades) - Math.min(...shades) > 60);
  assert.equal(first.colorSpace, "srgb");
  assert.equal(first.generateMipmaps, true);
  layers.forEach(layer => layer.dispose());
});

test("빈 도로는 GPU 자원 없이 0건 근거를 남기며 기존 메타데이터를 복구한다", () => {
  const f = fixture([]), previous = { previous: true };
  f.group.userData.roadManholes = previous;
  const layer = createRoadManholes(f.THREE, f.group, []);
  assert.equal(layer.summary.count, 0); assert.equal(f.resources.length, 0);
  layer.setVisible(true); layer.dispose();
  assert.equal(f.group.userData.roadManholes, previous);
});

test("잘못된 중심선·구멍·중복 ID는 자원 생성 전에 거부한다", () => {
  const badLine = road(); badLine.points[1][0] = NaN;
  const badHole = road(); badHole.width_display.polygons[0].push([[20, 0], [21, 0]]);
  for (const roads of [[badLine], [badHole], [road(), road()]]) {
    const f = fixture(roads);
    assert.throws(() => createRoadManholes(f.THREE, f.group, roads), /맨홀 표시/);
    assert.equal(f.resources.length, 0); assert.deepEqual(f.group.children, f.originals);
  }
});

test("생성·부착 실패와 일부 해제 실패도 모든 소유 자원을 한 번 정리한다", () => {
  for (const failAt of ["geometry", "bounds", "texture", "material", "add"]) {
    const f = fixture([road()], { failAt });
    assert.throws(() => createRoadManholes(f.THREE, f.group, f.roads), /failure/);
    assert.ok(f.resources.every(r => r.disposals === 1));
    assert.deepEqual(f.group.children, f.originals);
  }
  const f = fixture([road()], { disposalFailure: "geometry" }), layer = createRoadManholes(f.THREE, f.group, f.roads);
  assert.throws(() => layer.dispose(), AggregateError); layer.dispose();
  assert.ok(f.resources.every(r => r.disposals === 1));
  assert.deepEqual(f.group.children, f.originals);
});
