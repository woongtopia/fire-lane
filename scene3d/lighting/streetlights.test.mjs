import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createStreetlights, loadLightpoles, selectStreetlightPoles, streetlightArmDirection, createStreetlightArmResolver,
  STREETLIGHT_PARAMETERS } from "./streetlights.js";

function fixture(points = [[0, 0], [10, 0], [30, 0]]) {
  const frame = { source_crs: "EPSG:4326", metric_crs: "EPSG:5186", origin: [200000, 600000],
    origin_lonlat: [127, 38], units: "m", ground_axes: ["east", "north"], height_axis: "up", coordinate_quantization_m: 0.001 };
  const data = { kind: "GIS_LIGHTPOLES", version: 1, frame, site_sha256: "a".repeat(64),
    position_status: "GIS_SOURCE_NO_SNAP", source: { path: "web/data/lightpoles.geojson", sha256: "b".repeat(64), count: points.length },
    poles: points.map((point, index) => ({ id: `lightpole-record:${index}`, source_feature_index: index,
      source_lonlat: [127, 38], pole_kind: "가로등", point })) };
  return { data, site: { frame: structuredClone(frame), bounds: [-200, -200, 200, 200],
    roads: [{ points: [[-200, -5], [200, -5]] }] } };
}

test("validates frame and provenance; keeps each source row and clips without moving poles", () => {
  const { data, site } = fixture([[0, 0], [0, 0], [201, 0], [-200, 200]]);
  const before = structuredClone({ data, site });
  const loaded = loadLightpoles(data, site);
  assert.deepEqual(loaded.poles.map((p) => p.point), [[0, 0], [0, 0], [-200, 200]]);
  assert.equal(loaded.outside_count, 1);
  assert.equal(loaded.poles.length + loaded.outside_count, loaded.source.count);
  loaded.poles[0].point[0] = 55;
  loaded.frame.origin[0] = 0;
  assert.deepEqual({ data, site }, before);
});

test("rejects mismatched scene axes, units, origin, source identity and malformed records", () => {
  const changes = [
    ({ data }) => { data.frame.units = "mm"; },
    ({ site }) => { site.frame.ground_axes.reverse(); },
    ({ site }) => { site.frame.origin[0] += 1; },
    ({ data }) => { data.source.sha256 = "wrong"; },
    ({ data }) => { data.source.path = "web/data/streetlights.geojson"; },
    ({ data }) => { data.source.count += 1; },
    ({ data }) => { data.poles[1].id = data.poles[0].id; },
    ({ data }) => { data.poles[0].point[0] = Infinity; },
    ({ data }) => { data.poles[0].source_lonlat = [38, 190]; },
    ({ data }) => { data.poles[0].pole_kind = "unknown"; },
    ({ site }) => { site.sources = [{ path: "web/data/lightpoles.geojson", sha256: "c".repeat(64) }]; },
  ];
  for (const change of changes) {
    const item = fixture();
    change(item);
    assert.throws(() => loadLightpoles(item.data, item.site), /GIS 가로등 자료 오류/);
  }
});

test("nearest pool is bounded and deterministic on ties; distant rows do not create lights", () => {
  const { data } = fixture([...Array.from({ length: 15 }, (_, i) => [i - 7, 0]), [101, 0]]);
  assert.deepEqual(selectStreetlightPoles(data.poles, [0, 0]).map((p) => p.source_feature_index), [7, 6, 8, 5, 9, 4, 10, 3]);
  assert.equal(selectStreetlightPoles(data.poles, [0, 0]).length, STREETLIGHT_PARAMETERS.max_active_lights);
  assert.deepEqual(selectStreetlightPoles(data.poles, [500, 500]), []);
  assert.deepEqual(selectStreetlightPoles(data.poles, null), []);
});

test("arm direction ignores legacy overrides and uses GIS centerlines without relocating poles", () => {
  const pole = { point: [2, 4] }, before = structuredClone(pole);
  assert.deepEqual(streetlightArmDirection(pole, [{ points: [[0, 0], [10, 0]],
    width_review: { display_points: [[0, 8], [10, 8]] } }]), [0, -1]);
  assert.deepEqual(streetlightArmDirection(pole, [{ points: [[0, 0], [10, 0]] }]), [0, -1]);
  assert.deepEqual(streetlightArmDirection(pole, []), [0, 1]);
  assert.deepEqual(pole, before);
});

test("prepared arm segments preserve first-source ties, invalid-segment skipping and north fallback", () => {
  const left = { points: [[-5, -5], [-5, 5]] }, right = { points: [[5, -5], [5, 5]] };
  const invalid = { points: [[NaN, 1], [2, 3], [2, 3]] };
  assert.deepEqual(createStreetlightArmResolver([invalid, left, right])({ point: [0, 0] }), [-1, 0]);
  assert.deepEqual(createStreetlightArmResolver([right, left])({ point: [0, 0] }), [1, 0]);
  assert.deepEqual(createStreetlightArmResolver([left])({ point: [-5, 0] }), [0, 1]);
  assert.deepEqual(createStreetlightArmResolver([invalid])({ point: [0, 0] }), [0, 1]);
  assert.deepEqual(createStreetlightArmResolver([])({ point: [0, 0] }), [0, 1]);
});

test("all fixtures reuse one numeric road preparation without rereading source coordinates", () => {
  const { data, site } = fixture(Array.from({ length: 50 }, (_, i) => [i, 0]));
  let reads = 0;
  const points = [[-64, -5], [64, -5]];
  site.roads = [{ get points() { reads += 1; return points; } }];
  const resolver = createStreetlightArmResolver(site.roads);
  for (const pole of data.poles) assert.deepEqual(resolver(pole), [0, -1]);
  assert.equal(reads, 1, "road source is read once for all poles");
  points[0][1] = points[1][1] = 10;
  assert.deepEqual(resolver(data.poles[0]), [0, -1], "prepared numeric segments do not alias mutable source arrays");
  reads = 0;
  const controller = createStreetlights(THREE, { scene: new Object3D(), data, site });
  assert.equal(reads, 1, "controller shares the preparation instead of rebuilding per pole");
  controller.dispose();
});

// Scene-graph doubles verify resource ownership and camera selection, not pixels/real photometry.
class Vector3 {
  constructor(x = 0, y = 0, z = 0) { this.set(x, y, z); }
  set(x, y, z) { Object.assign(this, { x, y, z }); return this; }
  copy(p) { return this.set(p.x, p.y, p.z); }
}
class Object3D {
  constructor() { this.position = new Vector3(); this.rotation = new Vector3(); this.children = []; this.userData = {}; }
  add(...items) { this.children.push(...items); }
  remove(item) { this.children = this.children.filter((entry) => entry !== item); }
  clear() { this.children = []; }
  updateMatrix() { this.matrix = { position: { ...this.position }, rotation: { ...this.rotation } }; }
  updateMatrixWorld() { this.matrixUpdates = (this.matrixUpdates ?? 0) + 1; }
}
class Disposable {
  constructor(...args) { this.args = args; this.disposals = 0; }
  dispose() { this.disposals += 1; }
}
class Material extends Disposable { constructor(options) { super(options); Object.assign(this, options); } }
class InstancedMesh extends Object3D {
  constructor(geometry, material, count) {
    super(); Object.assign(this, { geometry, material, count, instanceMatrix: {}, instances: [], disposals: 0 });
  }
  setMatrixAt(index, matrix) { this.instances[index] = structuredClone(matrix); }
  dispose() { this.disposals += 1; }
}
class SpotLight extends Object3D {
  constructor(color, intensity, distance, angle, penumbra, decay) {
    super(); Object.assign(this, { color, intensity, distance, angle, penumbra, decay, target: new Object3D(), disposals: 0 });
  }
  dispose() { this.disposals += 1; }
}
const THREE = { Vector3, Object3D, Group: Object3D, MeshStandardMaterial: Material, CylinderGeometry: Disposable,
  BoxGeometry: Disposable, InstancedMesh, SpotLight };
const camera = (x, y, z, direction = [0, -1, 0]) => ({ position: new Vector3(x, y, z),
  getWorldPosition: (target) => target.set(x, y, z), getWorldDirection: (target) => target.set(...direction) });

test("main and capture cameras independently select the same recorded pool; day is off and cleanup is idempotent", () => {
  const { data, site } = fixture(Array.from({ length: 12 }, (_, i) => [i * 15, 0]));
  const scene = new Object3D(), existing = new Object3D();
  scene.add(existing);
  const controller = createStreetlights(THREE, { scene, data, site });
  const group = scene.children[1], meshes = group.children.filter((child) => child instanceof InstancedMesh);
  const lights = group.children.filter((child) => child instanceof SpotLight);
  assert.equal(meshes.length, 4);
  assert.equal(meshes[0].count, 12);
  assert.equal(lights.length, 8);
  assert.deepEqual(meshes[0].instances[1].position, { x: 15, y: 3, z: -0 });
  assert.equal(meshes.some((mesh) => mesh.userData.excludeFromRoadMask), false);
  assert.equal(lights.some((light) => light.castShadow), false);
  assert.deepEqual(controller.prepare(camera(0, 10, 0)), []);
  controller.set({ period: "night" });
  const main = camera(0, 100, 0), capture = camera(150, 5, 0, [0, -0.5, -0.866]);
  const mainIds = controller.prepare(main);
  assert.deepEqual(mainIds, controller.snapshot(main).active_ids);
  const captureIds = controller.prepare(capture);
  assert.deepEqual(captureIds, controller.snapshot(capture).active_ids);
  assert.notDeepEqual(mainIds, captureIds);
  assert.deepEqual(controller.prepare(main), mainIds);
  assert.equal(lights.filter((light) => light.intensity > 0).length, mainIds.length);
  assert.equal(lights[0].intensity, 900);
  assert.equal(lights[0].target.position.y, 0);
  assert.ok(lights[0].target.matrixUpdates > 0);
  const snapshot = controller.snapshot(capture);
  assert.equal(snapshot.is_measured, false);
  assert.equal(snapshot.position_status, "GIS_SOURCE_NO_SNAP");
  assert.equal(snapshot.rendered_count + snapshot.outside_count, snapshot.source.count);
  snapshot.source.sha256 = "changed";
  assert.equal(controller.snapshot(capture).source.sha256, "b".repeat(64));
  controller.set({ period: "morning" });
  assert.deepEqual(controller.snapshot(main).active_ids, []);
  assert.ok(lights.every((light) => light.intensity === 0));
  assert.throws(() => controller.set({ period: "invalid" }), /시간대/);
  controller.dispose();
  controller.dispose();
  assert.deepEqual(scene.children, [existing]);
  assert.ok(meshes.every((mesh) => mesh.disposals === 1 && mesh.geometry.disposals === 1 && mesh.material.disposals === 1));
  assert.ok(lights.every((light) => light.disposals === 1));
});

test("cleanup releases remaining instance buffers, geometry, material and lights even when two disposals fail", () => {
  const { data, site } = fixture(), scene = new Object3D(), existing = new Object3D();
  scene.add(existing);
  const controller = createStreetlights(THREE, { scene, data, site });
  const group = scene.children[1], meshes = group.children.filter((child) => child instanceof InstancedMesh);
  const lights = group.children.filter((child) => child instanceof SpotLight);
  const resources = new Set([...meshes, ...meshes.map((mesh) => mesh.geometry), ...meshes.map((mesh) => mesh.material), ...lights]);
  for (const resource of [meshes[0], meshes[1].geometry]) {
    resource.dispose = function () { this.disposals += 1; throw new Error("injected dispose failure"); };
  }
  assert.throws(() => controller.dispose(), (error) => error instanceof AggregateError && error.errors.length === 2);
  assert.ok([...resources].every((resource) => resource.disposals === 1));
  assert.deepEqual(scene.children, [existing]);
  assert.deepEqual(group.children, []);
  controller.dispose();
  assert.ok([...resources].every((resource) => resource.disposals === 1), "failed cleanup attempts are not repeated");
});

test("partial constructor failures release every prior allocation and preserve unrelated scene children", () => {
  for (const failure of ["MeshStandardMaterial", "BoxGeometry", "InstancedMesh", "SpotLight", "scene-add"]) {
    const { data, site } = fixture(), scene = new Object3D(), existing = new Object3D();
    scene.add(existing);
    const created = [], attempts = new Map(), tracked = { ...THREE };
    for (const name of ["MeshStandardMaterial", "CylinderGeometry", "BoxGeometry", "InstancedMesh", "SpotLight"]) {
      tracked[name] = class extends THREE[name] {
        constructor(...args) {
          const attempt = (attempts.get(name) ?? 0) + 1;
          attempts.set(name, attempt);
          if (failure === name && attempt === 2) throw new Error(`injected ${failure}`);
          super(...args);
          created.push(this);
        }
      };
    }
    if (failure === "scene-add") scene.add = function (group) {
      Object3D.prototype.add.call(this, group);
      throw new Error("injected scene-add");
    };
    assert.throws(() => createStreetlights(tracked, { scene, data, site }), /injected/);
    assert.ok(created.length > 0);
    assert.ok(created.every((resource) => resource.disposals === 1), `${failure}: all successfully allocated resources released`);
    assert.deepEqual(scene.children, [existing]);
  }
});

test("checked-in actual pole bundle identifies all source rows and original WGS84 positions", () => {
  const bundle = JSON.parse(readFileSync(new URL("../data/lightpoles.generated.json", import.meta.url)));
  const source = readFileSync(new URL("../../web/data/lightpoles.geojson", import.meta.url));
  const raw = JSON.parse(source);
  assert.equal(bundle.source.sha256, createHash("sha256").update(source).digest("hex"));
  assert.equal(bundle.source.count, 1143);
  const site = { frame: structuredClone(bundle.frame), bounds: [-1410.192, -479.672, 1401.619, 1076.483] };
  const loaded = loadLightpoles(bundle, site);
  assert.equal(loaded.poles.length + loaded.outside_count, 1143);
  for (const pole of bundle.poles) {
    assert.deepEqual(pole.source_lonlat, raw.features[pole.source_feature_index].geometry.coordinates);
  }
});
