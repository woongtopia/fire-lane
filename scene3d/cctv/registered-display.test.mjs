// 실제 표시 함수를 작은 Three.js 객체 stub으로 검사한다. WebGL·브라우저 영상 검증은 아니다.
import test from "node:test";
import assert from "node:assert/strict";
import { createCctvDisplay } from "./display.js";
import { deriveRoadDirections } from "./road-directions.js";
import { TRIAL_OPTICS } from "./review-data.js";

function harness() {
  const resources = [], cameras = [];
  class Vector3 {
    constructor(x = 0, y = 0, z = 0) { this.set(x, y, z); }
    set(x, y, z) { Object.assign(this, { x, y, z }); return this; }
    copy(other) { return this.set(other.x, other.y, other.z); }
    add(other) { return this.addScaledVector(other, 1); }
    addScaledVector(other, scale) {
      return this.set(this.x + other.x * scale, this.y + other.y * scale, this.z + other.z * scale);
    }
    // 투영 행렬·프러스텀 형상 정확도는 이 수명주기 검사의 대상이 아니다.
    unproject() { return this; }
    toArray() { return [this.x, this.y, this.z]; }
  }
  class Group {
    constructor() {
      Object.assign(this, { children: [], userData: {}, visible: true, position: new Vector3(),
        up: new Vector3(0, 1, 0), rotation: {}, name: "" });
    }
    add(...objects) {
      for (const object of objects) { object.parent?.remove(object); object.parent = this; this.children.push(object); }
    }
    remove(object) { this.children = this.children.filter((child) => child !== object); object.parent = null; }
    clear() { for (const object of [...this.children]) this.remove(object); }
    traverse(callback) { callback(this); for (const child of this.children) child.traverse(callback); }
    lookAt(target) { this.target = target.toArray(); }
    updateMatrixWorld() {}
  }
  class Geometry {
    constructor() { this.disposals = 0; resources.push(this); }
    dispose() { this.disposals++; }
    setFromPoints(points) { this.points = points; return this; }
    rotateX() { return this; }
    translate() { return this; }
  }
  class Material {
    constructor({ color }) {
      this.color = { value: color, set(value) { this.value = value; } };
      this.disposals = 0;
      resources.push(this);
    }
    dispose() { this.disposals++; }
  }
  class DashedMaterial extends Material {}
  class Mesh extends Group {
    constructor(geometry, material) { super(); Object.assign(this, { geometry, material }); }
  }
  class ArrowHelper extends Group {
    constructor(direction, origin) {
      super();
      this.direction = direction;
      this.position.copy(origin);
      this.line = new Mesh(new Geometry(), new Material({ color: 0 }));
      this.cone = new Mesh(new Geometry(), new Material({ color: 0 }));
      this.add(this.line, this.cone);
    }
    setDirection(direction) { this.direction = direction; }
  }
  class Camera extends Group {
    constructor() { super(); cameras.push(this); }
    updateProjectionMatrix() {}
    updateMatrixWorld() {}
    clone() {
      const clone = new Camera();
      for (const key of ["fov", "aspect", "near", "far"]) clone[key] = this[key];
      clone.position.copy(this.position);
      clone.up.copy(this.up);
      return clone;
    }
  }
  class Line extends Mesh { computeLineDistances() {} }
  class CylinderGeometry extends Geometry {}
  const THREE = {
    Vector3, Vector4: class {}, Group, Mesh, PerspectiveCamera: Camera,
    RingGeometry: Geometry, CylinderGeometry, BoxGeometry: Geometry, SphereGeometry: Geometry,
    BufferGeometry: Geometry, ShapeGeometry: Geometry,
    MeshBasicMaterial: Material, MeshStandardMaterial: Material,
    LineBasicMaterial: Material, LineDashedMaterial: DashedMaterial,
    ArrowHelper, Line, LineSegments: Line, LineLoop: Line, DoubleSide: 2,
    Shape: class { moveTo() {} lineTo() {} closePath() {} },
  };
  const scene = new Group();
  return {
    scene, resources, cameras, THREE,
    create(cameras, roadSites) {
      return createCctvDisplay({ THREE, scene, renderer: {} }, { cameras, roadSites, previewElement: {} });
    },
    objects(predicate) {
      const matches = [];
      scene.traverse((object) => { if (predicate(object)) matches.push(object); });
      return matches;
    },
    poles() { return this.objects((object) => object.geometry instanceof CylinderGeometry); },
    bodies() { return this.objects((object) => object.name.endsWith(":body")); },
    markers() { return this.objects((object) => object.userData.role === "virtual-cctv-direction"); },
    links() { return this.objects((object) => object.material instanceof DashedMaterial); },
    arrows() { return this.markers().flatMap((marker) => marker.children.filter((child) => child instanceof ArrowHelper)); },
  };
}

function fixture(id = "gis-cctv-site-1", position = [120.25, -85.75], directionPositions = null) {
  const camera = { id, position: [...position], source_feature_index: 1 };
  const directions = [0, 90, 180, 270].map((heading, index) => ({
    id: `${id}:cardinal:${index}`, heading_deg: heading,
    position: [...(directionPositions?.[index] ?? position)],
  }));
  const roadSite = { directions, evidence: { position_status: "REGISTERED_GIS_POSITION" } };
  return { camera, directions, roadSite, roadSites: new Map([[id, roadSite]]) };
}

const cameraState = (camera) => ({
  position: camera.position.toArray(), up: camera.up.toArray(), target: camera.target?.slice(),
  fov: camera.fov, aspect: camera.aspect, near: camera.near, far: camera.far,
});
const markerState = (h) => h.objects(() => true).map((object) => ({
  object, visible: object.visible, position: object.position.toArray(), color: object.material?.color.value,
}));

test("direction capture works without selecting a preview and leaves its camera and scene markers untouched", () => {
  const h = harness(), f = fixture();
  const display = h.create([f.camera], f.roadSites);
  const preview = h.cameras[0], before = cameraState(preview), markers = markerState(h);
  const resources = h.resources.length;
  for (const direction of f.directions) {
    const capture = display.getCapture(f.camera.id, direction.id);
    assert.equal(capture.siteId, f.camera.id);
    assert.equal(capture.directionId, direction.id);
    assert.equal(capture.config.heading_deg, direction.heading_deg);
    assert.deepEqual(capture.camera.position.toArray(), capture.pose.position);
    assert.deepEqual(capture.camera.up.toArray(), capture.pose.up);
    assert.deepEqual(capture.camera.target, capture.pose.position.map((value, i) => value + capture.pose.forward[i]));
    assert.equal(capture.camera.fov, capture.pose.vertical_fov_deg);
    assert.equal(capture.camera.aspect, capture.config.aspect_ratio);
    assert.equal(capture.camera.near, capture.pose.near);
    assert.equal(capture.camera.far, capture.pose.far);
    assert.notEqual(capture.camera, preview);
    assert.equal(capture.settingsStatus, "TRIAL_NOT_FIELD_VERIFIED");
    assert.throws(() => display.getSelectedCapture(), /먼저 선택/);
  }
  assert.deepEqual(cameraState(preview), before);
  assert.deepEqual(markerState(h), markers);
  assert.equal(h.resources.length, resources, "촬영 카메라 복제로 표식·프러스텀 자원을 새로 만들지 않는다");
  display.dispose();
});

test("another direction uses its current optics while preserving selected preview and independent snapshots", () => {
  const h = harness(), f = fixture();
  const display = h.create([f.camera], f.roadSites);
  const target = f.directions[2], { config } = display.select(f.camera.id, target.id);
  Object.assign(config, { height_m: 7, tilt_deg: 35, horizontal_fov_deg: 75, preview_depth_m: 140 });
  display.select(f.camera.id, f.directions[0].id);
  display.setFrustumVisible(true);
  const selected = display.getSelectedCapture(), before = cameraState(h.cameras[0]), markers = markerState(h);
  const capture = display.getCapture(f.camera.id, target.id);
  assert.equal(capture.config.height_m, 7);
  assert.equal(capture.config.tilt_deg, 35);
  assert.equal(capture.config.horizontal_fov_deg, 75);
  assert.equal(capture.config.preview_depth_m, 140);
  assert.deepEqual(capture.camera.position.toArray(), capture.pose.position);
  assert.equal(capture.camera.fov, capture.pose.vertical_fov_deg);
  assert.deepEqual(cameraState(h.cameras[0]), before);
  assert.deepEqual(markerState(h), markers);
  const current = display.getSelectedCapture();
  assert.equal(current.directionId, selected.directionId);
  assert.deepEqual(current.config, selected.config);
  assert.deepEqual(cameraState(current.camera), cameraState(selected.camera));
  capture.config.position[0] = 999;
  capture.config.height_m = 999;
  capture.pose.position[1] = 999;
  capture.camera.position.x = 999;
  const again = display.getCapture(f.camera.id, target.id);
  assert.equal(again.config.height_m, 7);
  assert.deepEqual(again.config.position, f.camera.position);
  assert.equal(again.camera.position.x, f.camera.position[0]);
  assert.equal(again.pose.position[1], 7);
  display.dispose();
});

test("direction capture rejects absent or mismatched site IDs and cannot run after disposal", () => {
  const h = harness(), f = fixture(), other = fixture("gis-cctv-site-2", [25, 10]);
  const display = h.create([f.camera, other.camera], new Map([...f.roadSites, ...other.roadSites]));
  display.select(f.camera.id, f.directions[0].id);
  const before = cameraState(h.cameras[0]), markers = markerState(h);
  for (const [siteId, directionId] of [
    [f.camera.id, "missing"], ["missing", f.directions[0].id],
    [other.camera.id, f.directions[0].id], [null, f.directions[0].id], [f.camera.id, undefined],
  ]) assert.throws(() => display.getCapture(siteId, directionId), /없는 CCTV 가상 방향/);
  assert.deepEqual(cameraState(h.cameras[0]), before);
  assert.deepEqual(markerState(h), markers);
  assert.equal(display.getSelectedCapture().directionId, f.directions[0].id);
  display.dispose();
  assert.throws(() => display.getCapture(f.camera.id, f.directions[0].id), /정리된 CCTV/);
});

test("capture selection is an independent trial snapshot and hides only the display's marker hierarchy", () => {
  const h = harness(), f = fixture();
  const display = h.create([f.camera], f.roadSites);
  assert.throws(() => display.getSelectedCapture(), /먼저 선택/);
  display.select(f.camera.id, f.directions[0].id);
  const snapshot = display.getSelectedCapture();
  assert.equal(snapshot.siteId, f.camera.id);
  assert.equal(snapshot.directionId, f.directions[0].id);
  assert.equal(snapshot.settingsStatus, "TRIAL_NOT_FIELD_VERIFIED");
  assert.deepEqual(snapshot.camera.position.toArray(), snapshot.pose.position);
  assert.equal(snapshot.camera.aspect, 16 / 9);
  assert.equal(h.scene.children[0].userData.excludeFromCctvCapture, true);
  snapshot.config.position[0] = 999;
  snapshot.config.tilt_deg = 89;
  snapshot.pose.position[1] = 999;
  snapshot.camera.position.x = 999;
  const current = display.getSelectedCapture();
  assert.equal(current.config.position[0], f.camera.position[0]);
  assert.equal(current.config.tilt_deg, 20);
  assert.equal(current.camera.position.x, f.camera.position[0]);
  assert.equal(current.pose.position[1], 5);
  display.select(f.camera.id, f.directions[1].id);
  assert.equal(snapshot.directionId, f.directions[0].id);
  assert.equal(display.getSelectedCapture().directionId, f.directions[1].id);
  display.dispose();
  assert.throws(() => display.getSelectedCapture(), /정리된 CCTV/);
});

function virtualFixture(number = 105, position = [10, 20], heading = 0, displayNumber = Math.max(1, number - 104)) {
  const id = `user-cctv:session-a:${number}`, directionId = `${id}:1`;
  const camera = { id, label: `가상 CCTV ${displayNumber}`, position: [...position], lonlat: null,
    source_feature_index: null, position_status: "USER_PLACED_VIRTUAL", session_id: "session-a", gctv_number: number,
    display_number: displayNumber };
  const direction = { id: directionId, position: [...position], heading_deg: heading, label: "사용자 지정",
    source_road_ids: [], evidence: { heading_basis: "USER_ROTATED" } };
  const roadSite = { trial_position: [...position], directions: [direction],
    evidence: { position_status: "USER_PLACED_VIRTUAL" } };
  return { camera, roadSite, direction };
}

test("user-installed camera shares optics and capture exclusion without claiming a source GIS coordinate", () => {
  const h = harness(), original = fixture(), f = virtualFixture();
  const before = structuredClone(f);
  const display = h.create([original.camera], original.roadSites);
  assert.deepEqual(display.addVirtualCamera(f.camera, f.roadSite), { siteId: f.camera.id, directionId: f.direction.id });
  display.select(f.camera.id, f.direction.id);
  const capture = display.getSelectedCapture();
  for (const [key, value] of Object.entries(TRIAL_OPTICS)) assert.equal(capture.config[key], value, key);
  assert.deepEqual(capture.config.position, [10, 20]);
  assert.deepEqual(capture.camera.position.toArray(), [10, 5, -20]);
  assert.deepEqual(capture.installation, { kind: "USER_PLACED_VIRTUAL", session_id: "session-a", number: 105,
    display_number: 1, display_name: "가상 CCTV 1", position_status: "USER_PLACED_VIRTUAL" });
  capture.installation.number = 999;
  capture.installation.display_number = 999;
  capture.installation.display_name = "가상 CCTV 999";
  capture.config.position[0] = 999;
  assert.equal(display.getSelectedCapture().installation.number, 105);
  assert.equal(display.getSelectedCapture().installation.display_number, 1);
  assert.equal(display.getSelectedCapture().installation.display_name, "가상 CCTV 1");
  assert.deepEqual(display.getSelectedCapture().config.position, [10, 20]);
  assert.equal(h.objects((object) => object.name === `${f.camera.id}:original-gis-position`).length, 0);
  assert.equal(h.scene.children[0].userData.excludeFromCctvCapture, true);
  assert.deepEqual(f, before);
  display.select(original.camera.id, original.directions[0].id);
  assert.equal(display.getSelectedCapture().installation, undefined);
  display.dispose();
  assert.ok(h.resources.every((resource) => resource.disposals === 1));
});

test("moving and rotating a selected installation updates one icon and the capture camera without rebuilding the GIS scene", () => {
  const h = harness(), original = fixture(), f = virtualFixture();
  const display = h.create([original.camera], original.roadSites);
  display.addVirtualCamera(f.camera, f.roadSite);
  display.select(f.camera.id, f.direction.id);
  display.setFrustumVisible(false);
  const oldCapture = display.getSelectedCapture();
  const oldMarkers = h.markers(), oldResources = h.resources.length;
  const changed = virtualFixture(105, [30, -10], 180);
  display.updateVirtualCamera(changed.camera, changed.roadSite);
  const capture = display.getSelectedCapture();
  assert.deepEqual(capture.config.position, [30, -10]);
  assert.equal(capture.config.heading_deg, 180);
  assert.deepEqual(capture.camera.position.toArray(), [30, 5, 10]);
  assert.deepEqual(oldCapture.config.position, [10, 20]);
  assert.equal(oldCapture.config.heading_deg, 0);
  assert.deepEqual(h.markers(), oldMarkers);
  assert.equal(h.resources.length, oldResources, "hidden frustum and existing meshes are reused during dragging");
  const marker = h.markers().find((object) => object.userData.siteId === f.camera.id);
  const body = h.bodies().find((object) => object.parent === marker);
  assert.deepEqual(body.children[0].position.toArray(), [30, 5, 10]);
  assert.deepEqual(h.poles().find((object) => object.parent === marker).position.toArray(), [30, 2.5, 10]);
  const arrow = h.arrows().find((object) => object.parent === marker);
  assert.deepEqual(arrow.position.toArray(), [30, 5, 10]);
  assert.deepEqual(arrow.direction.toArray(), capture.pose.forward);
  display.setFrustumVisible(true);
  assert.ok(h.resources.length > oldResources, "frustum is rebuilt only when requested");
  display.select(original.camera.id, original.directions[0].id);
  assert.deepEqual(display.getSelectedCapture().config.position, original.camera.position);
  display.dispose();
  assert.ok(h.resources.every((resource) => resource.disposals === 1));
});

test("invalid updates preserve the previous installation and selected camera", () => {
  const h = harness(), f = virtualFixture(), display = h.create([], new Map());
  display.addVirtualCamera(f.camera, f.roadSite);
  display.select(f.camera.id, f.direction.id);
  const before = display.getSelectedCapture();
  const badInputs = [
    (input) => { input.direction.heading_deg = NaN; },
    (input) => { input.direction.heading_deg = 360; },
    (input) => { input.direction.position[0]++; },
    (input) => { input.roadSite.trial_position[0]++; },
    (input) => { input.camera.position_status = "GIS_POSITION_UNVERIFIED"; },
    (input) => { input.camera.session_id = "another-session"; },
    (input) => { input.camera.gctv_number++; },
    (input) => { input.camera.display_number++; },
    (input) => { input.direction.id += ":other"; },
  ];
  for (const mutate of badInputs) {
    const changed = virtualFixture();
    mutate(changed);
    assert.throws(() => display.updateVirtualCamera(changed.camera, changed.roadSite));
    const actual = display.getSelectedCapture();
    assert.deepEqual(actual.config, before.config);
    assert.deepEqual(actual.pose, before.pose);
    assert.deepEqual(actual.installation, before.installation);
  }
  display.dispose();
});

test("virtual display numbers may match registered GCTV numbers but must be positive and unique among installations", () => {
  const h = harness(), original = fixture(), f = virtualFixture();
  const display = h.create([original.camera], original.roadSites);
  // 등록 GCTV 1과 가상 CCTV 1이 공존해도 저장 번호 1과 105는 분리한다.
  display.addVirtualCamera(f.camera, f.roadSite);
  display.select(f.camera.id, f.direction.id);
  const before = display.getSelectedCapture();
  for (const displayNumber of [undefined, null, 0, -1, 1.5, NaN, Infinity, 1000000, "2"]) {
    const invalid = virtualFixture(106, [12, 20], 0, displayNumber);
    // undefined는 함수 기본값을 적용하므로 잘못된 DTO를 직접 만든다.
    invalid.camera.display_number = displayNumber;
    assert.throws(() => display.addVirtualCamera(invalid.camera, invalid.roadSite));
    const changed = virtualFixture();
    changed.camera.display_number = displayNumber;
    assert.throws(() => display.updateVirtualCamera(changed.camera, changed.roadSite));
    assert.deepEqual(display.getSelectedCapture().installation, before.installation);
  }
  const duplicate = virtualFixture(106, [12, 20], 0, 1);
  assert.throws(() => display.addVirtualCamera(duplicate.camera, duplicate.roadSite), /이미 표시/);
  const second = virtualFixture(106, [12, 20], 0, 2);
  display.addVirtualCamera(second.camera, second.roadSite);
  assert.equal(h.markers().length, original.directions.length + 2);
  assert.equal(display.getSelectedCapture().directionId, before.directionId);
  display.dispose();
});

test("adding duplicate sites or directions cannot overwrite registered or installed cameras", () => {
  const h = harness(), original = fixture(), f = virtualFixture();
  const display = h.create([original.camera], original.roadSites);
  display.addVirtualCamera(f.camera, f.roadSite);
  display.select(original.camera.id, original.directions[0].id);
  const originalCapture = display.getSelectedCapture();
  assert.throws(() => display.addVirtualCamera(f.camera, f.roadSite), /이미 표시/);
  const collision = virtualFixture(106);
  const sameNumber = virtualFixture(1);
  assert.throws(() => display.addVirtualCamera(sameNumber.camera, sameNumber.roadSite), /이미 표시/);
  collision.direction.id = original.directions[0].id;
  assert.throws(() => display.addVirtualCamera(collision.camera, collision.roadSite), /이미 표시/);
  collision.direction.id = f.direction.id;
  assert.throws(() => display.addVirtualCamera(collision.camera, collision.roadSite), /이미 표시/);
  collision.camera.id = original.camera.id;
  assert.throws(() => display.addVirtualCamera(collision.camera, collision.roadSite), /등록 GIS/);
  assert.throws(() => display.updateVirtualCamera(collision.camera, collision.roadSite), /등록 GIS/);
  assert.throws(() => display.removeVirtualCamera(original.camera.id), /등록 GIS/);
  assert.deepEqual(display.getSelectedCapture().config, originalCapture.config);
  assert.equal(h.markers().length, original.directions.length + 1);
  display.dispose();
});

test("updating an unselected installation preserves the selected registered camera and its input record", () => {
  const h = harness(), original = fixture(), f = virtualFixture();
  const originalInput = structuredClone(original);
  const display = h.create([original.camera], original.roadSites);
  display.addVirtualCamera(f.camera, f.roadSite);
  display.select(original.camera.id, original.directions[2].id);
  const before = display.getSelectedCapture();
  const changed = virtualFixture(105, [25, 75], 270);
  display.updateVirtualCamera(changed.camera, changed.roadSite);
  assert.equal(display.getSelectedCapture().directionId, before.directionId);
  assert.deepEqual(display.getSelectedCapture().config, before.config);
  assert.deepEqual(original, originalInput);
  display.select(changed.camera.id, changed.direction.id);
  assert.equal(display.getSelectedCapture().config.heading_deg, 270);
  assert.deepEqual(display.getSelectedCapture().config.position, [25, 75]);
  display.dispose();
});

test("a failed dynamic marker build cleans its partial resources and preserves existing selection", () => {
  const h = harness(), original = fixture(), f = virtualFixture();
  const display = h.create([original.camera], original.roadSites);
  display.select(original.camera.id, original.directions[1].id);
  const before = display.getSelectedCapture(), resourceCount = h.resources.length, markerCount = h.markers().length;
  const Arrow = h.THREE.ArrowHelper;
  h.THREE.ArrowHelper = class { constructor() { throw new Error("marker build failure"); } };
  assert.throws(() => display.addVirtualCamera(f.camera, f.roadSite), /marker build failure/);
  assert.equal(h.markers().length, markerCount);
  assert.deepEqual(display.getSelectedCapture().config, before.config);
  assert.ok(h.resources.slice(resourceCount).every((resource) => resource.disposals === 1));
  h.THREE.ArrowHelper = Arrow;
  display.addVirtualCamera(f.camera, f.roadSite);
  display.select(f.camera.id, f.direction.id);
  assert.equal(display.getSelectedCapture().siteId, f.camera.id);
  display.dispose();
  assert.ok(h.resources.every((resource) => resource.disposals === 1));
});

test("removing one installation releases its resources and clears only its own selection", () => {
  const h = harness(), original = fixture(), a = virtualFixture(), b = virtualFixture(106);
  const display = h.create([original.camera], original.roadSites);
  display.addVirtualCamera(a.camera, a.roadSite);
  display.addVirtualCamera(b.camera, b.roadSite);
  display.select(b.camera.id, b.direction.id);
  assert.equal(display.removeVirtualCamera(a.camera.id), true);
  assert.equal(display.getSelectedCapture().siteId, b.camera.id);
  assert.equal(display.removeVirtualCamera(a.camera.id), false);
  assert.throws(() => display.select(a.camera.id, a.direction.id), /없는 CCTV/);
  assert.equal(display.removeVirtualCamera(b.camera.id), true);
  assert.throws(() => display.getSelectedCapture(), /먼저 선택/);
  assert.equal(h.markers().length, original.directions.length);
  display.select(original.camera.id, original.directions[1].id);
  display.clearSelection();
  assert.throws(() => display.getSelectedCapture(), /먼저 선택/);
  assert.deepEqual(h.bodies().filter((body) => body.visible).map((body) => body.name), [`${original.directions[0].id}:body`]);
  display.dispose();
  assert.ok(h.resources.every((resource) => resource.disposals === 1));
  assert.throws(() => display.addVirtualCamera(a.camera, a.roadSite), /정리된 CCTV/);
  assert.throws(() => display.updateVirtualCamera(a.camera, a.roadSite), /정리된 CCTV/);
  assert.throws(() => display.removeVirtualCamera(a.camera.id), /정리된 CCTV/);
  assert.throws(() => display.clearSelection(), /정리된 CCTV/);
});

test("installation picking respects actual mesh ownership, hidden ancestors and nearer blockers", () => {
  const h = harness(), f = virtualFixture(), display = h.create([], new Map());
  display.addVirtualCamera(f.camera, f.roadSite);
  const housing = h.bodies()[0].children[0], pole = h.poles()[0];
  const blocker = new h.THREE.Group(), hidden = new h.THREE.Group();
  blocker.add(hidden);
  let hits = [{ object: housing, distance: 10 }];
  const raycaster = { intersectObjects(objects, recursive) {
    const belongs = (object) => {
      for (let node = object; node; node = recursive ? node.parent : null) if (objects.includes(node)) return true;
      return false;
    };
    return hits.filter((hit) => belongs(hit.object));
  } };
  assert.deepEqual(display.pickVirtualCamera(raycaster), { id: f.camera.id, distance: 10 });
  hits.push({ object: hidden, distance: 9 });
  assert.equal(display.pickVirtualCamera(raycaster, [blocker]), null);
  blocker.visible = false;
  assert.deepEqual(display.pickVirtualCamera(raycaster, [blocker]), { id: f.camera.id, distance: 10 });
  housing.parent.visible = false;
  assert.equal(display.pickVirtualCamera(raycaster), null);
  hits.push({ object: pole, distance: 12 });
  assert.deepEqual(display.pickVirtualCamera(raycaster), { id: f.camera.id, distance: 12 });
  h.markers()[0].visible = false;
  assert.equal(display.pickVirtualCamera(raycaster), null);
  h.markers()[0].visible = true;
  const foreign = new h.THREE.Group();
  const spoofed = { intersectObjects: () => [{ object: foreign, distance: 1 }] };
  assert.equal(display.pickVirtualCamera(spoofed), null);
  display.dispose();
  assert.equal(display.pickVirtualCamera(raycaster), null);
});

test("registered GCTV views retain the GIS coordinates and produce no relocation lines", () => {
  const h = harness(), f = fixture(), before = structuredClone(f.camera);
  const display = h.create([f.camera], f.roadSites);
  for (const direction of f.directions) {
    const { config, pose } = display.select(f.camera.id, direction.id);
    assert.deepEqual(config.position, f.camera.position);
    assert.deepEqual(pose.position, [120.25, 5, 85.75]);
    assert.equal(config.heading_deg, direction.heading_deg);
  }
  assert.deepEqual(f.camera, before);
  assert.equal(h.links().length, 0);
  assert.ok(h.markers().every((marker) => marker.userData.positionStatus === f.roadSite.evidence.position_status));
  display.dispose();
});

test("four colocated directions show one pole and body while retaining every direction arrow", () => {
  const h = harness(), f = fixture();
  const display = h.create([f.camera], f.roadSites);
  assert.equal(h.poles().length, 1);
  assert.deepEqual(h.poles()[0].position.toArray(), [120.25, 2.5, 85.75]);
  assert.equal(h.bodies().length, 4);
  assert.equal(h.bodies().filter((body) => body.visible).length, 1);
  assert.equal(h.arrows().length, 4);
  for (const direction of [...f.directions].reverse()) {
    display.select(f.camera.id, direction.id);
    assert.deepEqual(h.bodies().filter((body) => body.visible).map((body) => body.name), [`${direction.id}:body`]);
    assert.ok(h.arrows().every((arrow) => arrow.visible && arrow.parent.visible));
    assert.equal(h.poles().length, 1);
  }
  display.dispose();
});

test("road directions at distinct positions move the camera with their visible bodies and poles", () => {
  const positions = [[100, 0], [110, 0], [100, 10], [100, -10]];
  const h = harness(), f = fixture("legacy", [90, 0], positions);
  delete f.roadSite.evidence.position_status;
  const display = h.create([f.camera], f.roadSites);
  assert.equal(h.poles().length, 4);
  assert.equal(h.links().length, 4);
  for (const direction of f.directions) {
    const { config, pose } = display.select(f.camera.id, direction.id);
    assert.deepEqual(config.position, direction.position);
    assert.deepEqual(pose.position, [direction.position[0], 5, -direction.position[1]]);
    assert.equal(config.tilt_deg, 20);
    assert.equal(h.bodies().filter((body) => body.visible).length, 4);
  }
  assert.ok(h.markers().every((marker) => marker.userData.positionStatus === "TRIAL_ROAD_POSITION"));
  display.dispose();
});

test("colocated grouping stays independent for different GIS site IDs", () => {
  const h = harness(), first = fixture("site-a"), second = fixture("site-b");
  const display = h.create([first.camera, second.camera], new Map([...first.roadSites, ...second.roadSites]));
  assert.equal(h.poles().length, 2);
  display.select(second.camera.id, second.directions[2].id);
  assert.deepEqual(h.bodies().filter((body) => body.visible).map((body) => body.name).sort(),
    [`${first.directions[0].id}:body`, `${second.directions[2].id}:body`].sort());
  display.select(first.camera.id, first.directions[3].id);
  const visible = h.bodies().filter((body) => body.visible).map((body) => body.name).sort();
  // 비선택 지점은 첫 대표 외형으로 돌아가며, 두 지점이 같은 좌표여도 모두 표시한다.
  assert.deepEqual(visible, [`${first.directions[3].id}:body`, `${second.directions[0].id}:body`].sort());
  assert.equal(h.arrows().length, 8);
  display.dispose();
});

test("disposing after direction changes releases hidden bodies and every owned resource once", () => {
  const h = harness(), f = fixture();
  const display = h.create([f.camera], f.roadSites);
  for (const direction of f.directions) display.select(f.camera.id, direction.id);
  assert.ok(h.bodies().some((body) => !body.visible));
  display.dispose();
  display.dispose();
  assert.equal(h.scene.children.length, 0);
  assert.ok(h.resources.length > 0);
  assert.ok(h.resources.every((resource) => resource.disposals === 1));
  assert.throws(() => display.select(f.camera.id, f.directions[0].id), /정리된 CCTV/);
});

test("six and twelve derived road branches remain individually displayed and selectable at twenty degrees", () => {
  for (const branchCount of [6, 12]) {
    const h = harness();
    const camera = { id: `junction-${branchCount}`, source_feature_index: 1, position: [4, 3],
      height_m: null, heading_deg: null, tilt_deg: null, horizontal_fov_deg: null };
    const site = { buildings: [], roads: Array.from({ length: branchCount }, (_, index) => {
      const radians = index * 2 * Math.PI / branchCount;
      return { id: `branch-${index}`, name: `시험 갈래 ${index + 1}`,
        points: [[0, 0], [Math.sin(radians) * 60, Math.cos(radians) * 60]] };
    }) };
    const before = structuredClone({ camera, site });
    const roadSites = deriveRoadDirections([camera], site);
    const roadSite = roadSites.get(camera.id), { directions, trial_position: anchor } = roadSite;
    // 두 합성 교차부 모두 [4, 3]에서 가장 가까운 가지는 북 기준 60°다.
    // 단위 방향 [sqrt(3)/2, 1/2]에 내적 투영한 좌표를 독립적으로 계산한다.
    const expectedAnchor = [3 + 3 * Math.sqrt(3) / 4, Math.sqrt(3) + 3 / 4];
    expectedAnchor.forEach((value, axis) => assert.ok(Math.abs(anchor[axis] - value) < 1e-12));
    assert.equal(roadSite.evidence.anchor_road_id, `branch-${branchCount / 6}`);
    assert.equal(roadSite.evidence.mode, "NEAREST_JUNCTION");
    assert.equal(directions.length, site.roads.length);
    assert.deepEqual(new Set(directions.map((direction) => direction.source_road_ids[0])),
      new Set(site.roads.map((road) => road.id)));
    assert.equal(new Set(directions.map((direction) => direction.id)).size, branchCount);
    const display = h.create([camera], roadSites);
    try {
      assert.equal(h.markers().length, site.roads.length);
      assert.equal(h.arrows().length, site.roads.length);
      assert.equal(h.bodies().length, site.roads.length);
      assert.equal(h.poles().length, 1);
      const worldAnchor = [anchor[0], 5, -anchor[1]];
      assert.deepEqual(h.poles()[0].position.toArray(), [anchor[0], 2.5, -anchor[1]]);
      for (const arrow of h.arrows()) assert.deepEqual(arrow.position.toArray(), worldAnchor);
      for (const body of h.bodies()) assert.deepEqual(body.children[0].position.toArray(), worldAnchor);
      const original = h.objects((object) => object.name === `${camera.id}:original-gis-position`);
      assert.equal(original.length, 1);
      assert.deepEqual(original[0].position.toArray(), [4, 0.14, -3]);
      for (const direction of directions) {
        const { config, pose } = display.select(camera.id, direction.id);
        assert.deepEqual(config.position, direction.position);
        assert.deepEqual(config.position, anchor);
        assert.equal(config.heading_deg, direction.heading_deg);
        assert.equal(config.tilt_deg, 20);
        assert.deepEqual(pose.position, worldAnchor);
        assert.deepEqual(h.bodies().filter((body) => body.visible).map((body) => body.name), [`${direction.id}:body`]);
        assert.ok(h.arrows().every((arrow) => arrow.visible && arrow.parent.visible));
      }
      assert.deepEqual({ camera, site }, before);
    } finally {
      display.dispose();
    }
    assert.equal(h.scene.children.length, 0);
    assert.ok(h.resources.every((resource) => resource.disposals === 1));
  }
});
