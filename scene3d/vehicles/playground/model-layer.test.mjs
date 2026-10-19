import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createVehicleLayer, validateVehicleTemplate } from "./model-layer.js";
import { handlePose, ROTATE_HANDLE } from "../../view/ground-frame.js";
import { showRotateHandle } from "../../view/rotate-handle.js";
import { VEHICLE_CATALOG } from "../catalog.js";

// GPU 대신 객체/자원 수명만 대역으로 검사한다. GLB 치수는 기존 test_model.py와 화면에서 검사한다.
class Vector3 {
  constructor(x = 0, y = 0, z = 0) { this.set(x, y, z); }
  set(x, y, z) { Object.assign(this, { x, y, z }); return this; }
  copy(other) { return this.set(other.x, other.y, other.z); }
}
class Group {
  constructor() {
    this.isObject3D = true;
    this.children = []; this.parent = null; this.userData = {}; this.visible = true;
    this.position = new Vector3(); this.rotation = new Vector3(); this.scale = new Vector3(1, 1, 1);
  }
  add(child) { child.parent?.remove(child); this.children.push(child); child.parent = this; }
  remove(child) { this.children = this.children.filter((item) => item !== child); child.parent = null; }
  clear() { [...this.children].forEach((child) => this.remove(child)); }
  updateMatrixWorld() {}
  updateWorldMatrix() {}
  traverse(visit) { visit(this); this.children.forEach((child) => child.traverse(visit)); }
  clone() {
    const copy = new Group();
    Object.assign(copy, { isMesh: this.isMesh, geometry: this.geometry, material: this.material });
    copy.userData = structuredClone(this.userData);
    copy.position.copy(this.position); copy.rotation.copy(this.rotation); copy.scale.copy(this.scale);
    this.children.forEach((child) => copy.add(child.clone()));
    return copy;
  }
}
class Material {
  constructor(options = {}) {
    Object.assign(this, options);
    this.disposeCount = 0;
    this.color = { value: options.color ?? 0xffffff, setHex(value) { this.value = value; } };
    this.emissive = { value: 0, setHex(value) { this.value = value; } };
  }
  clone() { const copy = new Material(); this.lastClone = copy; return copy; }
  dispose() { this.disposeCount++; }
}
class Box3 {
  constructor(min = new Vector3(Infinity, Infinity, Infinity), max = new Vector3(-Infinity, -Infinity, -Infinity)) {
    Object.assign(this, { min, max });
  }
  union(other) {
    for (const axis of ["x", "y", "z"]) {
      this.min[axis] = Math.min(this.min[axis], other.min[axis]);
      this.max[axis] = Math.max(this.max[axis], other.max[axis]);
    }
    return this;
  }
  setFromObject(object) {
    object.traverse((node) => { if (node.geometry?.bounds) this.union(node.geometry.bounds); });
    return this;
  }
  getSize(target) { return target.set(this.max.x - this.min.x, this.max.y - this.min.y, this.max.z - this.min.z); }
  isEmpty() { return ["x", "y", "z"].some((axis) => this.min[axis] > this.max[axis]); }
}
class Box3Helper extends Group {
  constructor(box) {
    super(); this.box = box; this.material = new Material();
    this.geometry = { disposeCount: 0, dispose() { this.disposeCount++; } };
  }
}
class Geometry {
  constructor(...args) { this.args = args; this.disposeCount = 0; }
  rotateX(angle) { this.flatRotation = angle; return this; }
  translate() { return this; }
  dispose() { this.disposeCount++; }
}
class BoxGeometry extends Geometry {
  constructor(width, height, depth) {
    super(width, height, depth);
    this.parameters = { width, height, depth };
  }
}
class Shape {
  constructor() { this.points = []; }
  moveTo(x, y) { this.points.push([x, y]); }
  lineTo(x, y) { this.points.push([x, y]); }
  closePath() {}
}
class Mesh extends Group {
  constructor(geometry, material) { super(); Object.assign(this, { geometry, material, isMesh: true }); }
}
const THREE = { Vector3, Group, Box3, Box3Helper, Shape, Mesh,
  RingGeometry: Geometry, ShapeGeometry: Geometry, BoxGeometry,
  MeshBasicMaterial: Material, MeshStandardMaterial: Material, DoubleSide: "DoubleSide" };
const profile = {
  model_id: "test-suv", dimensions_m: { length: 4.485, body_width: 1.855, height: 1.635, mirror_width: 2.1 },
  frame: { units: "m", forward: "+X", up: "+Y", anchor: "bottom_center", status: "MODEL_PREVIEW_PROPOSAL" },
  source: { kind: "USER_DOCUMENT", external_catalog_verified: false },
  geometry_status: "SIMPLIFIED_MODEL", mirror_width_status: "PROVISIONAL_MODEL_VALUE",
};
const record = (id, center_m = [2, 3], heading_deg = 0) => ({ id, center_m, heading_deg });
function fixture() {
  const scene = new Group(), template = new Group(), external = new Group();
  const geometry = { disposeCount: 0, dispose() { this.disposeCount++; } };
  const material = new Material();
  for (const category of ["body", "mirror"]) {
    const mesh = new Group();
    Object.assign(mesh, { isMesh: true, geometry, material, userData: { category } });
    template.add(mesh);
  }
  scene.add(external);
  const layer = createVehicleLayer({ THREE, scene, template, profile });
  const owned = scene.children[1];
  return { layer, scene, template, external, geometry, material, owned };
}
const meshOf = (root) => root.children[0].children[0];
const cubeRecord = (id = "cube", side = 3, center_m = [6, 8], heading_deg = 0) => ({
  id, center_m, heading_deg, source_kind: "OBSTACLE_TRIAL", object_role: "obstruction", shape: "cube",
  dimensions_m: { length: side, width: side, height: side }, value_status: "TEST",
});

test("cube is grounded at its measured size and shares selection, movement, picking and restore", () => {
  const f = fixture(), record = cubeRecord(), cube = f.layer.add(record), mesh = cube.children[0];
  assert.deepEqual(mesh.geometry.args, [3, 3, 3]);
  assert.equal(mesh.position.y, 1.5);
  assert.deepEqual({ ...cube.position }, { x: 6, y: 0, z: -8 });
  assert.equal(cube.userData.role, "obstacle");
  assert.equal(cube.userData.object_role, "obstruction");
  assert.equal(f.layer.matches([record]), true);
  f.layer.select(record.id);
  const outline = f.owned.children[0].children[0];
  assert.deepEqual({ ...outline.box.max }, { x: 1.5, y: 3, z: 1.5 });
  const moved = { ...record, center_m: [-2, 4], heading_deg: 90 };
  f.layer.move(moved);
  assert.equal(f.layer.matches([moved]), true);
  assert.equal(f.layer.matches([record]), false);
  assert.deepEqual(f.layer.pick({ intersectObjects: () => [{ object: mesh, distance: 7 }] }), { id: record.id, distance: 7 });
  assert.throws(() => f.layer.move(cubeRecord(record.id, 4)), /치수/);
  assert.equal(f.layer.matches([moved]), true);
  f.layer.remove(record.id);
  assert.equal(mesh.geometry.disposeCount, 1);
  assert.equal(mesh.material.disposeCount, 1);
  f.layer.restore(moved, 0);
  assert.equal(f.layer.matches([moved]), true);
  f.layer.dispose();
  assert.equal(mesh.geometry.disposeCount, 1);
  assert.equal(f.geometry.disposeCount, 0);
});

test("cube resize keeps its pose and selection while geometry, metadata and picking use the new size", () => {
  const f = fixture(), before = cubeRecord("cube", 2, [6, 8], 37);
  const car = f.layer.add(record("car")), root = f.layer.add(before), mesh = root.children[0];
  f.layer.select(before.id);
  const oldGeometry = mesh.geometry, material = mesh.material;
  const position = { ...root.position }, rotation = { ...root.rotation };
  const after = cubeRecord(before.id, 4.5, before.center_m, before.heading_deg);
  assert.equal(f.layer.resize(after), root, "the selected/pickable root keeps its identity");
  assert.deepEqual(mesh.geometry.parameters, { width: 4.5, height: 4.5, depth: 4.5 });
  assert.equal(mesh.position.y, 2.25, "the cube bottom stays on the ground");
  assert.deepEqual(root.userData.dimensions_m, after.dimensions_m);
  assert.deepEqual(mesh.userData.dimensions_m, after.dimensions_m);
  assert.deepEqual({ ...root.position }, position);
  assert.deepEqual({ ...root.rotation }, rotation);
  assert.equal(mesh.material, material);
  assert.equal(oldGeometry.disposeCount, 1);
  assert.equal(material.disposeCount, 0);
  assert.equal(f.layer.matches([record("car"), after]), true);
  assert.equal(f.layer.matches([record("car"), before]), false);
  const selection = f.owned.children[0], outline = selection.children[0];
  assert.deepEqual({ ...outline.box.min }, { x: -2.25, y: 0, z: -2.25 });
  assert.deepEqual({ ...outline.box.max }, { x: 2.25, y: 4.5, z: 2.25 });
  assert.equal(selection.visible, true);
  assert.deepEqual(selection.position, root.position);
  assert.deepEqual(selection.rotation, root.rotation);
  assert.deepEqual(f.layer.pick({ intersectObjects: (roots) => {
    assert.deepEqual(roots, [car, root]);
    return [{ object: mesh, distance: 3 }];
  } }), { id: before.id, distance: 3 });
  const resizedGeometry = mesh.geometry;
  f.layer.resize(before);
  assert.equal(resizedGeometry.disposeCount, 1);
  assert.equal(f.layer.matches([record("car"), before]), true, "Undo can restore the prior dimensions");
  const moved = { ...before, center_m: [4, 5], heading_deg: 83 };
  f.layer.move(moved);
  assert.equal(f.layer.matches([record("car"), moved]), true);
  f.layer.remove(before.id);
  f.layer.restore(moved, 1);
  assert.equal(f.layer.matches([record("car"), moved]), true, "delete/restore still use the current dimensions");
  f.layer.dispose();
  assert.equal(oldGeometry.disposeCount, 1);
  assert.equal(resizedGeometry.disposeCount, 1);
  assert.equal(material.disposeCount, 1);
  assert.equal(f.geometry.disposeCount, 0);
});

test("resize refuses vehicles, malformed cubes and pose changes without changing any existing object", () => {
  const f = fixture(), before = cubeRecord(), root = f.layer.add(before), mesh = root.children[0];
  f.layer.add(record("car"));
  f.layer.select(before.id);
  const geometry = mesh.geometry, data = root.userData, selection = f.owned.children[0];
  const bounds = { min: { ...selection.children[0].box.min }, max: { ...selection.children[0].box.max } };
  const invalid = [record("car"), cubeRecord("car"), cubeRecord("missing"),
    ...[0, -1, Infinity, NaN, "4"].map((size) => cubeRecord(before.id, size)),
    { ...cubeRecord(), dimensions_m: { length: 4, width: 3, height: 4 } },
    cubeRecord(before.id, 4, [7, 8]), cubeRecord(before.id, 4, before.center_m, 90),
    { ...cubeRecord(), source_kind: "VEHICLE_TRIAL" }];
  for (const next of invalid) {
    assert.throws(() => f.layer.resize(next));
    assert.equal(f.layer.matches([before, record("car")]), true);
    assert.equal(root.userData, data);
    assert.equal(mesh.geometry, geometry);
    assert.equal(geometry.disposeCount, 0);
    assert.deepEqual({ ...selection.children[0].box.min }, bounds.min);
    assert.deepEqual({ ...selection.children[0].box.max }, bounds.max);
  }
  assert.equal(f.layer.resize(before), root, "an unchanged size allocates nothing");
  assert.equal(mesh.geometry, geometry);
  f.layer.dispose();
});

test("failed cube resize allocation or scene update rolls back geometry, metadata and selection", () => {
  for (const failure of ["allocation", "mesh", "selection"]) {
    const f = fixture(), before = cubeRecord(), root = f.layer.add(before), mesh = root.children[0];
    f.layer.select(before.id);
    const geometry = mesh.geometry, rootData = root.userData, meshData = mesh.userData;
    const selection = f.owned.children[0], outline = selection.children[0];
    const oldBox = { min: { ...outline.box.min }, max: { ...outline.box.max } };
    let failedGeometry;
    const originalBoxGeometry = THREE.BoxGeometry;
    try {
      if (failure === "allocation") {
        THREE.BoxGeometry = class { constructor() { throw new Error("allocation failed"); } };
      } else {
        const target = failure === "mesh" ? mesh : selection;
        target.updateMatrixWorld = () => { failedGeometry = mesh.geometry; throw new Error("scene update failed"); };
      }
      assert.throws(() => f.layer.resize(cubeRecord(before.id, 5)), /failed/);
    } finally {
      THREE.BoxGeometry = originalBoxGeometry;
    }
    assert.equal(f.layer.matches([before]), true);
    assert.equal(mesh.geometry, geometry);
    assert.equal(root.userData, rootData);
    assert.equal(mesh.userData, meshData);
    assert.equal(mesh.position.y, 1.5);
    assert.equal(geometry.disposeCount, 0);
    assert.equal(mesh.material.disposeCount, 0);
    if (failedGeometry) assert.equal(failedGeometry.disposeCount, 1);
    assert.deepEqual({ ...outline.box.min }, oldBox.min);
    assert.deepEqual({ ...outline.box.max }, oldBox.max);
    assert.equal(selection.visible, true);
    f.layer.dispose();
    assert.equal(geometry.disposeCount, 1);
    if (failedGeometry) assert.equal(failedGeometry.disposeCount, 1);
  }
});

test("cube matching and resize refuse actual mesh or metadata drift despite an unchanged internal size", () => {
  const mutations = [
    (root) => { root.children[0].geometry.parameters.width = 9; },
    (root) => { root.children[0].position.y = 9; },
    (root) => { root.children[0].scale.x = 9; },
    (root) => { root.children[0].rotation.y = 9; },
    (root) => { root.children[0].visible = false; },
    (root) => { root.userData.dimensions_m.length = 9; },
  ];
  for (const mutate of mutations) {
    const f = fixture(), before = cubeRecord(), root = f.layer.add(before);
    mutate(root);
    assert.equal(f.layer.matches([before]), false);
    assert.throws(() => f.layer.resize(cubeRecord(before.id, 4)), /실제 크기/);
    f.layer.dispose();
  }
});

test("cube drag preview replaces size safely, excludes decorations from capture, and keeps vehicles intact", () => {
  const f = fixture(), car = f.layer.add(record("car"));
  f.layer.setObstacleCandidate([0, 0], 2, true);
  const first = f.owned.children.at(-1), mesh = first.children[0];
  assert.equal(first.userData.excludeFromCctvCapture, true);
  assert.equal(f.owned.children[0].userData.excludeFromCctvCapture, true);
  assert.equal(mesh.material.opacity, 0.38);
  assert.deepEqual(mesh.geometry.args, [2, 2, 2]);
  f.layer.setObstacleCandidate([1, 1], 4, false);
  assert.equal(mesh.geometry.disposeCount, 1);
  assert.equal(mesh.material.disposeCount, 1);
  const next = f.owned.children.at(-1);
  assert.deepEqual(next.children[0].geometry.args, [4, 4, 4]);
  assert.equal(next.userData.valid, false);
  assert.deepEqual(f.layer.ids(), ["car"]);
  f.layer.setCandidate([0, 0], 0, true);
  assert.equal(next.children.length, 0);
  assert.equal(f.layer.matches([record("car")]), true);
  assert.equal(meshOf(car).material.disposeCount, 0);
  f.layer.showRotateHandle(cubeRecord());
  assert.equal(f.owned.children.at(-1).userData.excludeFromCctvCapture, true);
  f.layer.dispose();
});

test("malformed cube dimensions cannot bypass vehicle model checks or alter existing entries", () => {
  const f = fixture(), original = record("car");
  f.layer.add(original);
  for (const side of [0, -1, Infinity, NaN, "3"]) assert.throws(() => f.layer.add(cubeRecord("bad", side)), /치수/);
  const nonCube = cubeRecord("bad"); nonCube.dimensions_m.width = 2;
  assert.throws(() => f.layer.add(nonCube), /치수/);
  const wrongRole = cubeRecord("bad"); wrongRole.object_role = "fire_engine";
  assert.throws(() => f.layer.add(wrongRole), /치수/);
  assert.throws(() => f.layer.add({ ...original, id: "wrong-size", dimensions_m: { length: 1, width: 1, height: 1 } }), /치수/);
  assert.equal(f.layer.matches([original]), true);
  assert.deepEqual(f.layer.ids(), ["car"]);
  f.layer.dispose();
});

test("instance removal leaves other instances and source geometry/material alive", () => {
  const f = fixture();
  const a = f.layer.add(record("a")), b = f.layer.add(record("b"));
  const ma = meshOf(a).material, mb = meshOf(b).material;
  assert.notEqual(ma, mb);
  assert.notEqual(ma, f.material);
  assert.equal(meshOf(a).geometry, f.geometry);
  assert.equal(a.children[0].children[1].material, ma, "same-instance source materials are reused");
  assert.equal(f.layer.remove("a"), true);
  assert.equal(ma.disposeCount, 1);
  assert.equal(mb.disposeCount, 0);
  assert.equal(f.material.disposeCount, 0);
  assert.equal(f.geometry.disposeCount, 0);
  assert.deepEqual(f.layer.ids(), ["b"]);
  assert.equal(f.scene.children[0], f.external);
  assert.equal(f.template.children.length, 2);
});

test("failed adds and invalid moves preserve existing objects and IDs", () => {
  const f = fixture(), a = f.layer.add(record("a"));
  const original = { ...a.position };
  assert.throws(() => f.layer.add(record("a")));
  assert.throws(() => f.layer.add(record("bad", [NaN, 0])));
  assert.throws(() => f.layer.move(record("a", [Infinity, 0])));
  assert.throws(() => f.layer.move(record("missing")));
  assert.throws(() => f.layer.select("missing"));
  assert.deepEqual({ ...a.position }, original);
  assert.deepEqual(f.layer.ids(), ["a"]);
  assert.equal(f.layer.remove("missing"), false);
});

test("partly failed material cloning releases only the new materials", () => {
  const f = fixture();
  const b = f.layer.add(record("existing"));
  const badMaterial = new Material();
  badMaterial.clone = () => { throw new Error("allocation failed"); };
  f.template.children[1].material = badMaterial;
  assert.throws(() => f.layer.add(record("failed")), /allocation failed/);
  assert.equal(f.material.lastClone.disposeCount, 1);
  assert.equal(meshOf(b).material.disposeCount, 0);
  assert.equal(f.geometry.disposeCount, 0);
  assert.deepEqual(f.layer.ids(), ["existing"]);
  assert.equal(f.owned.children.length, 2, "selection decoration + existing vehicle only");
});

test("ground coordinates, cardinal headings and selected outline move together at original scale", () => {
  const f = fixture(), a = f.layer.add(record("a", [12, -8], 90));
  assert.deepEqual({ ...a.position }, { x: 12, y: 0, z: 8 });
  assert.equal(a.rotation.y, 0);
  f.layer.select("a");
  f.layer.move(record("a", [-5, 9], 0));
  assert.deepEqual({ ...a.position }, { x: -5, y: 0, z: -9 });
  assert.equal(a.rotation.y, Math.PI / 2);
  assert.deepEqual({ ...a.scale }, { x: 1, y: 1, z: 1 });
  const selection = f.owned.children[0];
  assert.equal(selection.visible, true);
  assert.deepEqual(selection.position, a.position);
  assert.deepEqual(selection.rotation, a.rotation);
  f.layer.remove("a");
  assert.equal(selection.visible, false);
});

test("candidate uses separate ghost materials and is absent from IDs and raycast roots", () => {
  const f = fixture(), a = f.layer.add(record("a"));
  f.layer.setCandidate([0, 0], 270, false);
  const candidate = f.owned.children.at(-1);
  assert.equal(meshOf(candidate).material.opacity, 0.38);
  assert.equal(meshOf(candidate).material.depthWrite, false);
  assert.equal(candidate.userData.valid, false);
  assert.equal(meshOf(a).material.color.value, 0xffffff);
  assert.deepEqual(f.layer.ids(), ["a"]);
  let pickedRoots;
  assert.deepEqual(f.layer.pick({ intersectObjects(roots, recursive) {
    pickedRoots = roots;
    assert.equal(recursive, true);
    return [{ object: meshOf(candidate), distance: 1 }, { object: meshOf(a), distance: 4 }];
  } }), { id: "a", distance: 4 });
  assert.deepEqual(pickedRoots, [a]);
  f.layer.clearCandidate();
  assert.equal(candidate.visible, false);
  f.layer.setCandidate([1, 1], 180, true);
  assert.equal(candidate.visible, true);
  assert.equal(candidate.userData.valid, true);
});

test("picking rejects other layer meshes even when their IDs collide", () => {
  const f = fixture(), a = f.layer.add(record("a"));
  const foreign = new Group(); foreign.userData = { vehicle_id: "a" };
  const picker = { intersectObjects() { return [{ object: foreign, distance: 1 }, { object: meshOf(a), distance: 5 }]; } };
  assert.deepEqual(f.layer.pick(picker), { id: "a", distance: 5 });
  assert.equal(f.layer.pick({ intersectObjects() { return [{ object: foreign, distance: 1 }]; } }), null);
});

test("trial/source statuses survive cloning without changing the source profile", () => {
  const f = fixture(), a = f.layer.add(record("a"));
  assert.equal(a.userData.placement_status, "TEST_ONLY");
  assert.equal(a.userData.profile.source.external_catalog_verified, false);
  assert.equal(meshOf(a).userData.category, "body");
  assert.equal(meshOf(a).userData.mirror_width_status, "PROVISIONAL_MODEL_VALUE");
  a.userData.profile.source.external_catalog_verified = true;
  assert.equal(profile.source.external_catalog_verified, false);
  assert.deepEqual(f.template.children[0].userData, { category: "body" });
});

test("disposal is idempotent and leaves all external scene resources untouched", () => {
  const f = fixture(), a = f.layer.add(record("a"));
  const ownMaterial = meshOf(a).material, outline = f.owned.children[0].children[0];
  f.layer.setCandidate([0, 0], 0, true);
  const ghostMaterial = meshOf(f.owned.children.at(-1)).material;
  f.layer.dispose(); f.layer.dispose();
  for (const resource of [ownMaterial, ghostMaterial, outline.material, outline.geometry]) assert.equal(resource.disposeCount, 1);
  assert.equal(f.geometry.disposeCount, 0); assert.equal(f.material.disposeCount, 0);
  assert.deepEqual(f.scene.children, [f.external]);
  assert.deepEqual(f.layer.ids(), []);
  assert.equal(f.layer.pick({}), null);
  assert.throws(() => f.layer.add(record("new")), /종료/);
});

test("delete restoration keeps the original ID, pose and order without selecting or reviving disposed resources", () => {
  const f = fixture();
  const records = [record("a", [1, 2], 90), record("b", [5, -9], 270), record("c", [-2, 3], 180)];
  const originals = records.map((item) => f.layer.add(item));
  const oldMaterial = meshOf(originals[1]).material;
  f.layer.select("b");
  f.layer.remove("b");
  f.layer.setCandidate([8, 8], 0, false);
  const restored = f.layer.restore(records[1], 1);
  assert.deepEqual(f.layer.ids(), ["a", "b", "c"]);
  assert.deepEqual(f.owned.children.filter((node) => node.userData.role === "vehicle"), [originals[0], restored, originals[2]]);
  assert.equal(f.layer.matches(records), true);
  assert.equal(f.owned.children[0].visible, false, "restoration does not select the restored vehicle");
  assert.notEqual(restored, originals[1]);
  assert.notEqual(meshOf(restored).material, oldMaterial);
  assert.equal(oldMaterial.disposeCount, 1);
  assert.equal(meshOf(restored).material.disposeCount, 0);
  assert.equal(meshOf(restored).geometry, f.geometry);
  assert.equal(f.geometry.disposeCount, 0);
  assert.equal(f.material.disposeCount, 0);
  assert.equal(f.scene.children[0], f.external);
});

test("restoration supports empty, first and last positions while add still appends", () => {
  const f = fixture();
  f.layer.restore(record("b"), 0);
  f.layer.restore(record("a"), 0);
  f.layer.restore(record("c"), 2);
  f.layer.add(record("d"));
  assert.deepEqual(f.layer.ids(), ["a", "b", "c", "d"]);
  assert.equal(f.layer.matches(["a", "b", "c", "d"].map((id) => record(id))), true);
});

test("restoration validates all inputs before creating resources or changing existing order", () => {
  const f = fixture(), a = f.layer.add(record("a"));
  const originalClone = f.material.lastClone;
  const originalChildren = [...f.owned.children];
  for (const index of [-1, 0.5, 2, undefined, NaN, Infinity, "0"]) {
    assert.throws(() => f.layer.restore(record("b"), index));
  }
  assert.throws(() => f.layer.restore(record("a"), 0));
  for (const item of [record(""), record("b", [0, NaN]), record("b", new Array(2)), record("b", [0, 0], Infinity)]) {
    assert.throws(() => f.layer.restore(item, 0));
  }
  assert.equal(f.material.lastClone, originalClone);
  assert.deepEqual(f.owned.children, originalChildren);
  assert.deepEqual(f.layer.ids(), ["a"]);
  assert.equal(meshOf(a).material.disposeCount, 0);
  assert.equal(f.layer.matches([record("a")]), true);
});

test("failed restoration allocation and attachment preserve previous vehicles and release new materials", () => {
  for (const failure of ["allocation", "attachment", "silent attachment"]) {
    const f = fixture(), a = f.layer.add(record("a"));
    if (failure === "allocation") {
      const badMaterial = new Material();
      badMaterial.clone = () => { throw new Error("allocation failed"); };
      f.template.children[1].material = badMaterial;
    } else if (failure === "attachment") {
      f.owned.add = function (node) { Group.prototype.add.call(this, node); throw new Error("attachment failed"); };
    } else f.owned.add = () => {};
    assert.throws(() => f.layer.restore(record("b"), 0));
    assert.equal(f.material.lastClone.disposeCount, 1);
    assert.equal(meshOf(a).material.disposeCount, 0);
    assert.equal(f.geometry.disposeCount, 0);
    assert.equal(f.material.disposeCount, 0);
    assert.deepEqual(f.layer.ids(), ["a"]);
    assert.deepEqual(f.owned.children, [f.owned.children[0], a]);
    assert.equal(f.layer.matches([record("a")]), true);
  }
});

test("matches reads actual membership and pose while ignoring only the private candidate and selection decoration", () => {
  const f = fixture();
  assert.equal(f.layer.matches([]), true);
  const records = [record("a", [12, -8], 90), record("b", [-7, 5], 0)];
  records.forEach((item) => f.layer.add(item));
  f.layer.select("a");
  f.layer.setCandidate([10, 20], 123, false);
  assert.equal(f.layer.matches(records), true);
  f.layer.clearCandidate();
  assert.equal(f.layer.matches(records), true);
  for (const invalid of [null, {}, [records[0]], [records[1], records[0]], [records[0], records[0]], new Array(2)]) {
    assert.equal(f.layer.matches(invalid), false);
  }
  assert.equal(f.layer.matches([records[0], record("b", [-7, 5], 10)]), false);
  assert.equal(f.layer.matches(records), true, "matching is read-only");
});

test("matches catches ID, position, rotation, scale and visibility drift despite unchanged internal IDs", () => {
  const f = fixture(), a = f.layer.add(record("a"));
  for (const [target, key, value] of [
    [a.position, "x", a.position.x + 0.001], [a.position, "y", 0.2], [a.position, "z", NaN],
    [a.rotation, "x", 0.1], [a.rotation, "y", 0], [a.rotation, "z", 0.2],
    [a.scale, "x", 2], [a.scale, "y", 0.9], [a.scale, "z", 1.1],
    [a.userData, "id", "other"], [a.userData, "vehicle_id", "other"], [a.userData, "role", "building"],
    [a, "visible", false], [f.owned, "visible", false], [f.owned.position, "x", 0.01],
    [f.owned.rotation, "z", 0.1], [f.owned.scale, "z", 2],
  ]) {
    const saved = target[key];
    target[key] = value;
    assert.equal(f.layer.matches([record("a")]), false, `unexpected match after ${key}=${value}`);
    assert.deepEqual(f.layer.ids(), ["a"]);
    target[key] = saved;
    assert.equal(f.layer.matches([record("a")]), true);
  }
});

test("matches catches detachment, unknown children and reordered scene vehicles", () => {
  const f = fixture();
  const a = f.layer.add(record("a")), b = f.layer.add(record("b"));
  const records = [record("a"), record("b")];
  f.scene.remove(f.owned);
  assert.equal(f.layer.matches(records), false);
  f.scene.add(f.owned);
  f.owned.remove(b);
  assert.equal(f.layer.matches(records), false);
  f.owned.add(b);
  const foreign = new Group();
  f.owned.add(foreign);
  assert.equal(f.layer.matches(records), false);
  f.owned.remove(foreign);
  f.owned.children.splice(1, 2, b, a);
  assert.equal(f.layer.matches(records), false);
  f.owned.children.splice(1, 2, a, b);
  assert.equal(f.layer.matches(records), true);
  f.layer.dispose();
  assert.equal(f.layer.matches([]), false);
  assert.throws(() => f.layer.restore(record("a"), 0), /종료/);
});

const fireProfile = {
  ...profile, model_id: "synthetic-fire-engine", size_basis: "BODY_ONLY", mirror_width_status: "NOT_MODELED",
  dimensions_m: { length: 8, body_width: 2.5, height: 3.5 },
  source: { ...profile.source, kind: "PROJECT_LEDGER", registered_sha256: "synthetic-test-hash",
    source_hash_reverified: false, width_scope: "SOURCE_UNSPECIFIED" },
};
function modelTemplate(input) {
  const template = new Group(), material = new Material();
  const d = input.dimensions_m;
  template.userData = structuredClone(input);
  const meshes = [["body", d.body_width]];
  if (input.size_basis !== "BODY_ONLY") meshes.push(["mirror", d.mirror_width]);
  meshes.forEach(([category, width]) => {
    const mesh = new Group();
    mesh.isMesh = true;
    mesh.material = material;
    mesh.userData = { category };
    mesh.geometry = { attributes: { position: {} }, disposeCount: 0, dispose() { this.disposeCount++; },
      bounds: new Box3(new Vector3(-d.length / 2, 0, -width / 2), new Vector3(d.length / 2, d.height, width / 2)) };
    template.add(mesh);
  });
  return { template, material };
}
function mixedFixture() {
  const scene = new Group(), suv = modelTemplate(profile), fire = modelTemplate(fireProfile);
  const layer = createVehicleLayer({ THREE, scene, models: [
    { template: suv.template, profile }, { template: fire.template, profile: fireProfile },
  ] });
  return { scene, layer, suv, fire, owned: scene.children[0] };
}
function typedRecord(id, input, center_m = [0, 0]) {
  const d = input.dimensions_m;
  return { ...record(id, center_m), model_id: input.model_id, size_basis: input.size_basis ?? "WITH_MIRRORS",
    dimensions_m: { length: d.length, width: input.size_basis === "BODY_ONLY" ? d.body_width : d.mirror_width, height: d.height } };
}

test("mixed models keep native geometry and update the selection box for each vehicle", () => {
  const f = mixedFixture();
  const suvRecord = typedRecord("suv", profile), fireRecord = typedRecord("fire", fireProfile, [10, 0]);
  const suv = f.layer.add(suvRecord), fire = f.layer.add(fireRecord);
  assert.equal(meshOf(suv).geometry, f.suv.template.children[0].geometry);
  assert.equal(meshOf(fire).geometry, f.fire.template.children[0].geometry);
  const outline = f.owned.children[0].children[0];
  f.layer.select("fire");
  assert.deepEqual({ ...outline.box.min }, { x: -4, y: 0, z: -1.25 });
  assert.deepEqual({ ...outline.box.max }, { x: 4, y: 3.5, z: 1.25 });
  f.layer.select("suv");
  assert.equal(outline.box.max.x, profile.dimensions_m.length / 2);
  assert.equal(outline.box.max.z, profile.dimensions_m.mirror_width / 2);
  assert.equal(f.layer.matches([suvRecord, fireRecord]), true);
});

test("unknown model IDs and dimension/model mismatches never silently create or move another vehicle", () => {
  const f = mixedFixture(), original = typedRecord("fire", fireProfile);
  const root = f.layer.add(original);
  const badSize = { ...original, dimensions_m: { ...original.dimensions_m, width: 2.1 } };
  for (const bad of [record("legacy"), { ...original, id: "unknown", model_id: "not-registered" }, { ...badSize, id: "bad-size" }]) {
    assert.throws(() => f.layer.add(bad));
  }
  assert.throws(() => f.layer.move(badSize), /치수/);
  assert.throws(() => f.layer.move(typedRecord("fire", profile, [30, 0])), /모델/);
  assert.deepEqual({ ...root.position }, { x: 0, y: 0, z: -0 });
  assert.equal(f.layer.matches([original]), true);
  assert.equal(f.layer.matches([typedRecord("fire", profile)]), false);
  assert.equal(f.layer.matches([badSize]), false);
  root.userData.model_id = profile.model_id;
  assert.equal(f.layer.matches([original]), false);
});

test("switching candidate models replaces only ghost resources and preserves both source models", () => {
  const f = mixedFixture(), actual = f.layer.add(typedRecord("fire", fireProfile));
  f.layer.setCandidate([0, 10], 0, true, profile.model_id);
  const suvGhost = f.owned.children.at(-1), oldGhostMaterial = meshOf(suvGhost).material;
  f.layer.setCandidate([0, 20], 90, false, fireProfile.model_id);
  const fireGhost = f.owned.children.at(-1);
  assert.notEqual(fireGhost, suvGhost);
  assert.equal(oldGhostMaterial.disposeCount, 1);
  assert.equal(suvGhost.parent, null);
  assert.equal(fireGhost.userData.model_id, fireProfile.model_id);
  assert.equal(meshOf(fireGhost).geometry, f.fire.template.children[0].geometry);
  assert.equal(meshOf(fireGhost).material.opacity, 0.38);
  assert.equal(meshOf(actual).material.disposeCount, 0);
  assert.throws(() => f.layer.setCandidate([0, 0], 0, true, "missing"));
  assert.equal(f.owned.children.at(-1), fireGhost);
  f.layer.dispose();
  for (const source of [f.suv, f.fire]) {
    assert.equal(source.material.disposeCount, 0);
    assert.equal(source.template.children[0].geometry.disposeCount, 0);
  }
});

test("mixed-model delete restoration keeps the fire engine's model, metadata and original order", () => {
  const f = mixedFixture();
  const records = [typedRecord("a", profile), typedRecord("fire", fireProfile, [10, 0]), typedRecord("b", profile, [20, 0])];
  const roots = records.map((item) => f.layer.add(item));
  const oldMaterial = meshOf(roots[1]).material;
  f.layer.remove("fire");
  const restored = f.layer.restore(records[1], 1);
  assert.equal(f.layer.matches(records), true);
  assert.deepEqual(f.layer.ids(), ["a", "fire", "b"]);
  assert.equal(restored.userData.model_id, fireProfile.model_id);
  assert.equal(restored.userData.profile.size_basis, "BODY_ONLY");
  assert.equal(meshOf(restored).userData.mirror_width_status, "NOT_MODELED");
  assert.equal(meshOf(restored).geometry, f.fire.template.children[0].geometry);
  assert.equal(oldMaterial.disposeCount, 1);
  assert.notEqual(meshOf(restored).material, oldMaterial);
});

const handleOf = (owned) => owned.children.find((child) => child.name === "vehicle-rotation-handles")?.children[0];
const resizeHandlesOf = (owned) => owned.children.find((child) => child.name === "vehicle-resize-handles");
const rayWith = (hits) => ({ intersectObjects(roots, recursive) {
  const objects = new Set();
  roots.forEach((root) => { if (recursive) root.traverse((node) => objects.add(node)); else objects.add(root); });
  return hits.filter((hit) => objects.has(hit.object)).sort((a, b) => a.distance - b.distance);
} });

test("shared handle keeps its default ring and arrow colors while playground colors only the triangle green", () => {
  for (const color of [undefined, 0x482a7e]) {
    const parent = new Group();
    const handle = showRotateHandle(THREE, parent, null, cubeRecord(), color);
    assert.deepEqual(handle.children.map((mesh) => mesh.userData.part), ["ring", "arrow"]);
    assert.deepEqual(handle.children.map((mesh) => mesh.userData.role), ["rotate_handle", "rotate_handle"]);
    assert.deepEqual(handle.children.map((mesh) => mesh.material.color.value),
      [color ?? 0x7c3aed, color ?? 0x7c3aed], "the base editor keeps its existing single color");
  }
  const f = fixture(), item = cubeRecord();
  f.layer.add(item); f.layer.select(item.id); f.layer.showRotateHandle(item);
  const handle = handleOf(f.owned);
  const ring = handle.children.find((mesh) => mesh.userData.part === "ring");
  const arrow = handle.children.find((mesh) => mesh.userData.part === "arrow");
  assert.equal(ring.material.color.value, 0x7c3aed);
  assert.equal(arrow.material.color.value, 0x218a52);
  const resources = handle.children.flatMap((mesh) => [mesh.geometry, mesh.material]);
  f.layer.showRotateHandle({ ...item, heading_deg: 45 });
  assert.equal(handleOf(f.owned), handle);
  assert.equal(ring.material.color.value, 0x7c3aed);
  assert.equal(arrow.material.color.value, 0x218a52);
  f.layer.dispose(); f.layer.dispose();
  for (const resource of resources) assert.equal(resource.disposeCount, 1);
});

test("rotation arrow picking accepts only its visible triangle and keeps vehicle and fixed occlusion", () => {
  const f = fixture(), item = cubeRecord(), vehicle = f.layer.add(item);
  const buildingGroup = new Group(), building = new Mesh(new Geometry(), new Material());
  buildingGroup.add(building); f.scene.add(buildingGroup);
  assert.equal(f.layer.pickRotateArrow(rayWith([])), false);
  f.layer.select(item.id); f.layer.showRotateHandle(item);
  const handle = handleOf(f.owned);
  const arrow = handle.children.find((mesh) => mesh.userData.part === "arrow");
  const ring = handle.children.find((mesh) => mesh.userData.part === "ring");
  const arrowHit = { object: arrow, distance: 5 };
  assert.equal(f.layer.pickRotateArrow(rayWith([arrowHit])), true);
  assert.equal(f.layer.pickRotateArrow(rayWith([{ object: ring, distance: 5 }])), false);
  assert.equal(f.layer.pickRotateArrow(rayWith([{ object: vehicle.children[0], distance: 5 }])), false);
  handle.children.reverse();
  assert.equal(f.layer.pickRotateArrow(rayWith([arrowHit])), true, "part metadata, not child order, identifies the triangle");
  for (const obstacle of [vehicle.children[0], building]) {
    for (const distance of [4, 5]) {
      assert.equal(f.layer.pickRotateArrow(rayWith([arrowHit, { object: obstacle, distance }]), [building]), false);
    }
    assert.equal(f.layer.pickRotateArrow(rayWith([arrowHit, { object: obstacle, distance: 6 }]), [building]), true);
  }
  buildingGroup.visible = false;
  assert.equal(f.layer.pickRotateArrow(rayWith([arrowHit, { object: building, distance: 1 }]), [building]), true);
  for (const distance of [NaN, Infinity, -1]) {
    assert.equal(f.layer.pickRotateArrow(rayWith([{ object: arrow, distance }])), false);
  }
  const outside = new Mesh(new Geometry(), new Material());
  outside.userData = { role: "rotate_handle", part: "arrow" };
  for (const object of [outside, ring, vehicle.children[0]]) {
    assert.equal(f.layer.pickRotateArrow({ intersectObjects: () => [{ object, distance: 1 }] }), false,
      "foreign results or unrelated real meshes cannot impersonate the triangle");
  }
  arrow.visible = false;
  assert.equal(f.layer.pickRotateArrow(rayWith([arrowHit])), false);
  arrow.visible = true;
  f.owned.visible = false;
  assert.equal(f.layer.pickRotateArrow(rayWith([arrowHit])), false);
  f.owned.visible = true;
  f.layer.hideRotateHandle();
  assert.equal(f.layer.pickRotateArrow(rayWith([arrowHit])), false);
  f.layer.showRotateHandle(item);
  f.layer.select(null);
  assert.equal(f.layer.pickRotateArrow(rayWith([arrowHit])), false);
  f.layer.dispose();
  assert.equal(f.layer.pickRotateArrow(rayWith([arrowHit])), false);
});

test("shared rotation handle follows each model's true dimensions and is absent from vehicle matching and picking", () => {
  const f = mixedFixture();
  const records = [typedRecord("suv", profile, [-10, 4]), typedRecord("fire", fireProfile, [10, -4])];
  const roots = records.map((item) => f.layer.add(item));
  let firstHandle;
  for (const [index, original] of records.entries()) {
    const pose = { ...original, heading_deg: index ? 90 : 30 };
    f.layer.select(original.id);
    f.layer.showRotateHandle(pose);
    const handle = handleOf(f.owned), expected = handlePose(pose, 0.07);
    if (firstHandle) assert.equal(handle, firstHandle, "차종 변경에도 고리 도형 한 벌을 재사용한다");
    firstHandle = handle;
    assert.equal(handle.visible, true);
    assert.deepEqual([handle.position.x, handle.position.y, handle.position.z], expected.position);
    assert.equal(handle.rotation.y, expected.yaw);
    assert.deepEqual([handle.scale.x, handle.scale.y, handle.scale.z], [expected.radius, 1, expected.radius]);
    assert.deepEqual(handle.children[0].geometry.args, [ROTATE_HANDLE.inner, ROTATE_HANDLE.outer, 64]);
    assert.equal(handle.children[0].geometry.flatRotation, -Math.PI / 2);
    assert.equal(f.layer.matches(records), true, "미리보기 방향 고리는 확정 차량 자세를 바꾸지 않는다");
    assert.deepEqual(f.layer.ids(), ["suv", "fire"]);
    const ray = rayWith([{ object: handle.children[0], distance: 1 }, { object: meshOf(roots[index]), distance: 3 }]);
    assert.deepEqual(f.layer.pick(ray), { id: original.id, distance: 3 }, "고리는 차량 선택 대상이 아니다");
  }
  const before = handleOf(f.owned).rotation.y;
  assert.throws(() => f.layer.showRotateHandle({ ...records[0], heading_deg: NaN }), RangeError);
  assert.equal(handleOf(f.owned).rotation.y, before, "잘못된 자세는 기존 고리를 바꾸지 않는다");
  f.layer.select(null);
  assert.equal(firstHandle.visible, false);
});

test("rotation handle requires a visible nearer hit than both vehicles and fixed occluders", () => {
  const f = mixedFixture(), item = typedRecord("a", profile), vehicle = f.layer.add(item);
  const buildingGroup = new Group(), building = new Mesh(new Geometry(), new Material());
  buildingGroup.add(building); f.scene.add(buildingGroup);
  assert.equal(f.layer.pickRotateHandle(rayWith([]), [building]), false);
  f.layer.select(item.id); f.layer.showRotateHandle(item);
  const handle = handleOf(f.owned), ring = handle.children[0];
  const ringHit = { object: ring, distance: 5 };
  assert.equal(f.layer.pickRotateHandle(rayWith([ringHit]), [building]), true);
  for (const obstacle of [meshOf(vehicle), building]) {
    for (const distance of [4, 5]) {
      assert.equal(f.layer.pickRotateHandle(rayWith([ringHit, { object: obstacle, distance }]), [building]), false);
    }
    assert.equal(f.layer.pickRotateHandle(rayWith([ringHit, { object: obstacle, distance: 6 }]), [building]), true);
  }
  buildingGroup.visible = false;
  assert.equal(f.layer.pickRotateHandle(rayWith([ringHit, { object: building, distance: 1 }]), [building]), true,
    "상위 그룹이 숨긴 건물도 가리지 않는다");
  f.owned.visible = false;
  assert.equal(f.layer.pickRotateHandle(rayWith([ringHit]), []), false);
  f.owned.visible = true;
  f.layer.hideRotateHandle();
  assert.equal(f.layer.pickRotateHandle(rayWith([ringHit]), []), false);
  f.layer.showRotateHandle(item);
  for (const distance of [NaN, Infinity, -1]) {
    assert.equal(f.layer.pickRotateHandle(rayWith([{ object: ring, distance }]), []), false);
  }
  f.layer.remove(item.id);
  assert.equal(handle.visible, false, "선택 차량을 삭제하면 고리도 숨긴다");
});

test("rotation handle resources are released once while templates survive, including disposal failures", () => {
  for (const failRing of [false, true]) {
    const f = mixedFixture(), item = typedRecord("a", profile);
    f.layer.add(item); f.layer.showRotateHandle(item);
    const handle = handleOf(f.owned);
    const resources = handle.children.flatMap((mesh) => [mesh.geometry, mesh.material]);
    if (failRing) {
      const ring = resources[0];
      ring.dispose = () => { ring.disposeCount++; throw new Error("synthetic ring disposal failure"); };
      assert.throws(() => f.layer.dispose(), AggregateError);
    } else f.layer.dispose();
    f.layer.dispose();
    for (const resource of resources) assert.equal(resource.disposeCount, 1);
    assert.equal(f.scene.children.includes(f.owned), false);
    assert.equal(f.layer.pickRotateHandle(rayWith([])), false);
    assert.throws(() => f.layer.showRotateHandle(item), /종료/);
    for (const source of [f.suv, f.fire]) {
      assert.equal(source.material.disposeCount, 0);
      for (const mesh of source.template.children) assert.equal(mesh.geometry.disposeCount, 0);
    }
  }
});

test("cube corner knobs follow rotated bottom corners and stay separate from object records and picking", () => {
  const f = fixture(), item = cubeRecord("box", 4, [11, -7], 37), root = f.layer.add(item);
  f.layer.select(item.id);
  f.layer.showResizeHandles(item, 0.45);
  const handles = resizeHandlesOf(f.owned);
  assert.deepEqual([handles.position.x, handles.position.y, handles.position.z], [11, 0, 7]);
  assert.equal(handles.rotation.y, handlePose(item, 0).yaw);
  assert.equal(handles.userData.excludeFromCctvCapture, true);
  assert.equal(handles.children.length, 4);
  assert.deepEqual(handles.children.map((knob) => knob.userData.corner), [[-1, -1], [-1, 1], [1, -1], [1, 1]]);
  for (const knob of handles.children) {
    const [forward, right] = knob.userData.corner;
    assert.deepEqual([knob.position.x, knob.position.y, knob.position.z], [forward * 2, 0.1, right * 2]);
    assert.deepEqual([knob.scale.x, knob.scale.y, knob.scale.z], [0.45, 0.08, 0.45]);
    assert.equal(knob.material.depthTest, false);
    assert.equal(knob.material.depthWrite, false);
    assert.equal(knob.userData.excludeFromCctvCapture, true);
    assert.ok(knob.renderOrder > 5);
    const ray = rayWith([{ object: knob, distance: 5 }, { object: root.children[0], distance: 1 }]);
    assert.deepEqual(f.layer.pickResizeHandle(ray, [f.owned]), { corner: [forward, right] },
      "the selected cube does not hide its own corner knob, even through an occluder parent");
    assert.deepEqual(f.layer.pick(ray), { id: item.id, distance: 1 }, "knobs are absent from ordinary object picking");
  }
  assert.equal(f.layer.matches([item]), true);
  assert.deepEqual(f.layer.ids(), [item.id]);
  const [geometry, material] = [handles.children[0].geometry, handles.children[0].material];
  f.layer.showResizeHandles(cubeRecord(item.id, 2, item.center_m, 90), 0.6);
  assert.equal(resizeHandlesOf(f.owned), handles);
  assert.equal(handles.children[0].geometry, geometry);
  assert.equal(handles.children[3].material, material);
  assert.equal(handles.children[3].position.x, 1);
  assert.equal(f.layer.matches([item]), true, "preview knob positions do not alter confirmed dimensions");
  for (const invalid of [cubeRecord(item.id, 0), { ...item, heading_deg: NaN }]) {
    assert.throws(() => f.layer.showResizeHandles(invalid));
    assert.equal(handles.children[3].position.x, 1, "invalid records preserve existing handle positions");
  }
  for (const size of [0, NaN, Infinity, -1]) assert.throws(() => f.layer.showResizeHandles(item, size));
  f.layer.hideResizeHandles();
  assert.equal(handles.visible, false);
  f.layer.showResizeHandles(item);
  f.layer.select(null);
  assert.equal(handles.visible, false);
  f.layer.showResizeHandles(item);
  f.layer.showResizeHandles(record("vehicle"));
  assert.equal(handles.visible, false, "vehicles never expose resize knobs");
  f.layer.showResizeHandles(item);
  f.layer.remove(item.id);
  assert.equal(handles.visible, false);
  f.layer.dispose(); f.layer.dispose();
  assert.equal(geometry.disposeCount, 1);
  assert.equal(material.disposeCount, 1);
});

test("resize knob picking respects other objects and fixed occluders, visibility and genuine handle membership", () => {
  const f = fixture(), item = cubeRecord("box"), root = f.layer.add(item), other = f.layer.add(record("car"));
  const buildingGroup = new Group(), building = new Mesh(new Geometry(), new Material());
  buildingGroup.add(building); f.scene.add(buildingGroup);
  assert.equal(f.layer.pickResizeHandle(rayWith([])), null);
  f.layer.select(item.id); f.layer.showResizeHandles(item);
  const handles = resizeHandlesOf(f.owned), knob = handles.children[0], knobHit = { object: knob, distance: 5 };
  for (const obstacle of [meshOf(other), building]) {
    for (const distance of [4, 5]) {
      assert.equal(f.layer.pickResizeHandle(rayWith([knobHit, { object: obstacle, distance }]), [building]), null);
    }
    assert.deepEqual(f.layer.pickResizeHandle(rayWith([knobHit, { object: obstacle, distance: 6 }]), [building]),
      { corner: [-1, -1] });
  }
  buildingGroup.visible = false;
  assert.deepEqual(f.layer.pickResizeHandle(rayWith([knobHit, { object: building, distance: 1 }]), [building]),
    { corner: [-1, -1] });
  for (const distance of [NaN, Infinity, -1]) {
    assert.equal(f.layer.pickResizeHandle(rayWith([{ object: knob, distance }])), null);
  }
  const outside = new Mesh(new Geometry(), new Material());
  assert.equal(f.layer.pickResizeHandle({ intersectObjects: () => [{ object: outside, distance: 1 }] }), null);
  assert.deepEqual(f.layer.pickResizeHandle({ intersectObjects: () => [knobHit,
    { object: outside, distance: 1 }, { object: root.children[0], distance: 0.5 }] }), { corner: [-1, -1] });
  f.owned.visible = false;
  assert.equal(f.layer.pickResizeHandle(rayWith([knobHit])), null);
  f.owned.visible = true;
  f.layer.hideResizeHandles();
  assert.equal(f.layer.pickResizeHandle(rayWith([knobHit])), null);
  f.layer.dispose();
  assert.equal(f.layer.pickResizeHandle(rayWith([knobHit])), null);
  assert.throws(() => f.layer.showResizeHandles(item), /종료/);
});

test("resize knob creation and cleanup own shared resources once, including allocation, attach and disposal failures", () => {
  for (const failure of ["material", "attached", "dispose"]) {
    const f = fixture(), item = cubeRecord(), root = f.layer.add(item);
    const OriginalGeometry = THREE.BoxGeometry, OriginalMaterial = THREE.MeshBasicMaterial;
    let geometry;
    THREE.BoxGeometry = class extends OriginalGeometry { constructor(...args) { super(...args); geometry = this; } };
    try {
      if (failure === "material") {
        THREE.MeshBasicMaterial = class { constructor() { throw new Error("synthetic material failure"); } };
        assert.throws(() => f.layer.showResizeHandles(item), /material failure/);
        assert.equal(geometry.disposeCount, 1);
        assert.equal(resizeHandlesOf(f.owned), undefined);
        assert.equal(f.layer.matches([item]), true);
      } else {
        if (failure === "attached") {
          const originalAdd = f.owned.add;
          f.owned.add = function(child) { originalAdd.call(this, child); throw new Error("synthetic attached failure"); };
          assert.throws(() => f.layer.showResizeHandles(item), /attached failure/);
          f.owned.add = originalAdd;
          assert.equal(f.layer.matches([item]), true);
        } else f.layer.showResizeHandles(item);
        const material = resizeHandlesOf(f.owned).children[0].material;
        if (failure === "dispose") {
          geometry.dispose = () => { geometry.disposeCount++; throw new Error("synthetic geometry disposal failure"); };
          assert.throws(() => f.layer.dispose(), AggregateError);
        } else f.layer.dispose();
        f.layer.dispose();
        assert.equal(geometry.disposeCount, 1);
        assert.equal(material.disposeCount, 1);
      }
    } finally {
      THREE.BoxGeometry = OriginalGeometry; THREE.MeshBasicMaterial = OriginalMaterial;
      f.layer.dispose();
    }
    assert.equal(root.children.length, 0);
    assert.equal(f.geometry.disposeCount, 0);
    assert.equal(f.material.disposeCount, 0);
  }
});

test("resize previews hide only the confirmed cube and restore its exact visibility without mutating dimensions", () => {
  const f = fixture(), item = cubeRecord("box", 4), root = f.layer.add(item), geometry = root.children[0].geometry;
  f.layer.select(item.id);
  const selection = f.owned.children[0];
  assert.equal(selection.visible, true);
  f.layer.setResizeCandidate(cubeRecord(item.id, 2), true);
  let ghost = f.owned.children.find((node) => node.name === "vehicle-placement-candidate");
  assert.equal(root.visible, false, "the larger original cannot cover a smaller preview");
  assert.equal(selection.visible, false);
  f.layer.select(item.id);
  assert.equal(selection.visible, false, "reselecting the same cube cannot revive the old preview outline");
  assert.equal(ghost.visible, true);
  assert.equal(ghost.children[0].geometry.parameters.width, 2);
  assert.equal(ghost.userData.excludeFromCctvCapture, true);
  f.layer.setResizeCandidate(cubeRecord(item.id, 5), false);
  ghost = f.owned.children.find((node) => node.name === "vehicle-placement-candidate");
  assert.equal(ghost.userData.valid, false);
  assert.equal(ghost.children[0].geometry.parameters.width, 5);
  assert.equal(root.visible, false);
  assert.equal(root.children[0].geometry, geometry);
  assert.equal(root.userData.dimensions_m.length, 4);
  assert.deepEqual(f.layer.ids(), [item.id]);
  f.layer.clearCandidate(); f.layer.clearCandidate();
  assert.equal(root.visible, true);
  assert.equal(selection.visible, true);
  assert.equal(ghost.visible, false);
  assert.equal(f.layer.matches([item]), true);
  root.visible = false; selection.visible = false;
  f.layer.setResizeCandidate(cubeRecord(item.id, 2), true); f.layer.clearCandidate();
  assert.equal(root.visible, false, "an initially hidden cube stays hidden after preview cancellation");
  assert.equal(selection.visible, false);
  f.layer.dispose();
});

test("resize preview failures preserve the current preview and switching tools or deletion restores safely", () => {
  for (const next of ["vehicle", "obstacle", "selection", "delete"]) {
    const f = fixture(), item = cubeRecord("box", 4), root = f.layer.add(item);
    f.layer.select(item.id);
    f.layer.setResizeCandidate(cubeRecord(item.id, 2), true);
    const ghost = f.owned.children.find((node) => node.name === "vehicle-placement-candidate");
    const OriginalGeometry = THREE.BoxGeometry;
    THREE.BoxGeometry = class { constructor() { throw new Error("synthetic preview allocation failure"); } };
    try {
      assert.throws(() => f.layer.setResizeCandidate(cubeRecord(item.id, 3), true), /allocation failure/);
    } finally { THREE.BoxGeometry = OriginalGeometry; }
    assert.equal(root.visible, false);
    assert.equal(ghost.visible, true);
    assert.equal(ghost.children[0].geometry.parameters.width, 2);
    assert.throws(() => f.layer.setResizeCandidate(record(item.id), true), /상자 장애물/);
    assert.equal(root.visible, false);
    if (next === "vehicle") f.layer.setCandidate([1, 2], 0, true);
    else if (next === "obstacle") f.layer.setObstacleCandidate([1, 2], 3, true);
    else if (next === "selection") f.layer.select(null);
    else f.layer.remove(item.id);
    if (next === "delete") {
      f.layer.clearCandidate();
      assert.deepEqual(f.layer.ids(), []);
      assert.equal(f.owned.children[0].visible, false);
      assert.equal(f.layer.matches([]), true);
    } else {
      assert.equal(root.visible, true);
      assert.equal(f.layer.matches([item]), true);
    }
    f.layer.dispose();
  }
});

test("a failed first resize preview leaves the confirmed cube and selection visible", () => {
  const f = fixture(), item = cubeRecord("box", 4), root = f.layer.add(item);
  f.layer.select(item.id);
  const OriginalGeometry = THREE.BoxGeometry;
  THREE.BoxGeometry = class { constructor() { throw new Error("synthetic first preview failure"); } };
  try {
    assert.throws(() => f.layer.setResizeCandidate(cubeRecord(item.id, 2), true), /first preview failure/);
  } finally { THREE.BoxGeometry = OriginalGeometry; }
  assert.equal(root.visible, true);
  assert.equal(f.owned.children[0].visible, true);
  assert.equal(f.layer.matches([item]), true);
  f.layer.clearCandidate();
  assert.equal(root.visible, true);
  f.layer.dispose();
});

test("template validation accepts body-only geometry and rejects hidden mirrors or mismatched dimensions", () => {
  const body = modelTemplate(fireProfile);
  assert.equal(validateVehicleTemplate(THREE, body.template, fireProfile).meshCount, 1);
  const suv = modelTemplate(profile);
  assert.equal(validateVehicleTemplate(THREE, suv.template, profile).meshCount, 2);
  body.template.children[0].geometry.bounds.max.z += 0.1;
  assert.throws(() => validateVehicleTemplate(THREE, body.template, fireProfile), /실제 외곽/);
  const hiddenMirror = modelTemplate(fireProfile);
  hiddenMirror.template.add(suv.template.children[1].clone());
  assert.throws(() => validateVehicleTemplate(THREE, hiddenMirror.template, fireProfile), /실제 외곽/);
  suv.template.remove(suv.template.children[1]);
  assert.throws(() => validateVehicleTemplate(THREE, suv.template, profile), /실제 외곽/);
});

test("template validation preserves the declared source hash verification and width-scope statuses", () => {
  for (const [key, changed] of [["registered_sha256", "different-hash"], ["source_hash_reverified", true], ["width_scope", "MIRRORS_EXCLUDED"]]) {
    const fixture = modelTemplate(fireProfile);
    fixture.template.userData.source[key] = changed;
    assert.throws(() => validateVehicleTemplate(THREE, fixture.template, fireProfile), /출처 상태/);
  }
  const missing = modelTemplate(fireProfile);
  delete missing.template.userData.source.width_scope;
  assert.throws(() => validateVehicleTemplate(THREE, missing.template, fireProfile), /출처 상태/);
});

test("three registered fire-engine profiles keep individual extents, source metadata and owned resources", () => {
  // 실제 생성 프로필을 소비하되 장면 객체는 대역이다. GLB 실제 정점·GPU 검증은 별도다.
  const profiles = VEHICLE_CATALOG.filter((item) => item.role === "fire_engine")
    .map((item) => JSON.parse(readFileSync(new URL(`../generated/${item.profileFile}`, import.meta.url), "utf8")));
  assert.equal(profiles.length, 3);
  assert.deepEqual(profiles.map((item) => item.dimensions_m), [
    { length: 7.54, body_width: 2.31, height: 2.97 },
    { length: 5.2, body_width: 1.9, height: 2.8 },
    { length: 8.5, body_width: 2.5, height: 3.8 },
  ]);
  const scene = new Group(), sources = profiles.map(modelTemplate);
  const models = profiles.map((input, index) => ({ profile: input, template: sources[index].template }));
  for (const model of models) assert.equal(validateVehicleTemplate(THREE, model.template, model.profile).meshCount, 1);
  const layer = createVehicleLayer({ THREE, scene, models });
  const records = profiles.map((input, index) => ({ ...typedRecord(`registered-${index}`, input, [20 * index, 5]),
    heading_deg: index * 90, object_role: "fire_engine", model_source: structuredClone(input.source) }));
  const roots = records.map((item) => layer.add(item));
  const materials = roots.map((root) => meshOf(root).material);
  const owned = scene.children[0], outline = owned.children[0].children[0];
  records.forEach((item, index) => {
    layer.select(item.id);
    assert.deepEqual({ ...outline.box.min }, { x: -item.dimensions_m.length / 2, y: 0, z: -item.dimensions_m.width / 2 });
    assert.deepEqual({ ...outline.box.max }, { x: item.dimensions_m.length / 2, y: item.dimensions_m.height, z: item.dimensions_m.width / 2 });
    assert.deepEqual({ ...roots[index].position }, { x: item.center_m[0], y: 0, z: -item.center_m[1] });
    assert.deepEqual({ ...roots[index].scale }, { x: 1, y: 1, z: 1 }, "차종별 모형을 별도 배율로 맞추지 않는다");
    assert.equal(roots[index].userData.object_role, "fire_engine");
    assert.deepEqual(roots[index].userData.profile.source, profiles[index].source);
    assert.deepEqual(meshOf(roots[index]).userData.model_source, profiles[index].source);
  });
  let ghost = null;
  for (const input of [profiles[1], profiles[2], profiles[0], profiles[1]]) {
    const previous = ghost, oldMaterial = previous && meshOf(previous).material;
    layer.setCandidate([60, 0], 0, true, input.model_id);
    ghost = owned.children.at(-1);
    assert.equal(ghost.userData.model_id, input.model_id);
    assert.equal(ghost.userData.excludeFromCctvCapture, true);
    if (previous) {
      assert.equal(previous.parent, null);
      assert.equal(oldMaterial.disposeCount, 1);
    }
  }
  layer.remove(records[2].id);
  const restored = layer.restore(records[2], 2);
  assert.deepEqual(restored.userData.profile.source, profiles[2].source);
  assert.equal(layer.matches(records), true);
  const restoredMaterial = meshOf(restored).material, ghostMaterial = meshOf(ghost).material;
  layer.dispose();
  for (const material of [...materials, restoredMaterial, ghostMaterial]) assert.equal(material.disposeCount, 1);
  for (const source of sources) {
    assert.equal(source.material.disposeCount, 0);
    assert.equal(source.template.children[0].geometry.disposeCount, 0);
  }
  assert.deepEqual(scene.children, []);
});
