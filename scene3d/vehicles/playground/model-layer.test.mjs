import test from "node:test";
import assert from "node:assert/strict";
import { createVehicleLayer, validateVehicleTemplate } from "./model-layer.js";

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
  constructor() {
    this.disposeCount = 0;
    this.color = { value: 0xffffff, setHex(value) { this.value = value; } };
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
const THREE = { Vector3, Group, Box3, Box3Helper };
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
