// WebGL 대신 수명주기 stub으로 실제 interim-view 함수의 확장 후크를 검사한다.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { PICK_CAUSE, VEHICLE_PICK_CAUSE } from "../core/editor.js";
import { BLOCKING_ROLES, ROTATE_HANDLE, boxPose, decideGroundPick, decideHandlePick, decideVehiclePick, groundToWorldXYZ, handlePose, insideView, worldToGround } from "../view/ground-frame.js";

const source = readFileSync(new URL("../view/interim-view.js", import.meta.url), "utf8")
  .replace(/^import .*;\r?\n/gm, "")
  .replace(/^export function /gm, "function ");

function harness({ failAt } = {}) {
  const events = [];
  const instances = {};
  const step = (name) => {
    events.push(name);
    if (failAt === name) throw new Error(`failure: ${name}`);
  };
  class Vector3 {
    constructor(x = 0, y = 0, z = 0) { this.set(x, y, z); }
    set(x, y, z) { Object.assign(this, { x, y, z }); return this; }
    copy(other) { return this.set(other.x, other.y, other.z); }
    addScaledVector(other, scale) { return this.set(this.x + other.x * scale, this.y + other.y * scale, this.z + other.z * scale); }
    normalize() { const length = Math.hypot(this.x, this.y, this.z); return this.set(this.x / length, this.y / length, this.z / length); }
    distanceTo(other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z); }
  }
  class Group {
    constructor() { this.children = []; }
    // 실제 Three.js Group 처럼 부모를 기록하고 remove 를 제공한다(편집 뷰의 삽입·삭제 확인이 부모를 본다).
    add(...objects) { for (const object of objects) object.parent = this; this.children.push(...objects); }
    remove(...objects) {
      this.children = this.children.filter((child) => !objects.includes(child));
      for (const object of objects) object.parent = null;
    }
    traverse(callback) { callback(this); for (const child of this.children) child.traverse(callback); }
    clear() { this.children = []; step("group.clear"); }
  }
  class Scene extends Group {}
  class Light { constructor() { this.position = new Vector3(); } }
  class Camera {
    constructor(fov) { this.fov = fov; this.position = new Vector3(); }
    lookAt() {}
    updateProjectionMatrix() { step("camera.projection"); }
  }
  class Color {
    constructor(hex) { this.hex = hex; }
    set(hex) { this.hex = hex; }
    setHex(hex) { this.hex = hex; }
  }
  class Geometry {
    constructor(...size) { this.size = size; }
    dispose() { step("geometry.dispose"); }
  }
  class Material {
    constructor({ color }) { this.color = new Color(color); }
    dispose() { step("material.dispose"); }
  }
  class Mesh {
    constructor(geometry, material) {
      Object.assign(this, { geometry, material, isMesh: true, userData: {}, rotation: {}, position: new Vector3() });
      (instances.meshes ??= []).push(this);
    }
    traverse(callback) { callback(this); }
  }
  class Raycaster {
    constructor() {
      instances.raycaster = this;
      this.hits = [];
      this.ray = {
        origin: new Vector3(0, 10, 0),
        intersectPlane(plane, target) { return target.set(0, 0, 0); },
      };
    }
    setFromCamera() { step("ray.cast"); }
    intersectObjects(objects) { return this.hits.filter((hit) => objects.includes(hit.object)); }
  }
  class Renderer {
    constructor() {
      step("renderer.create");
      instances.renderer = this;
      this.domElement = {
        remove() { step("dom.remove"); },
        getBoundingClientRect() { return { left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 }; },
      };
    }
    setPixelRatio() { step("renderer.ratio"); }
    setSize() { step("renderer.size"); }
    render() { step("renderer.render"); }
    dispose() { step("renderer.dispose"); }
  }
  class Controls {
    constructor(camera, element) {
      instances.controls = this;
      this.camera = camera;
      this.element = element;
      this.target = new Vector3();
    }
    addEventListener(name, callback) { this.callback = callback; step("controls.listen"); }
    removeEventListener() { step("controls.unlisten"); }
    update() {}
    dispose() { step("controls.dispose"); }
  }
  class Observer {
    constructor(callback) { instances.observer = this; this.callback = callback; step("observer.create"); }
    observe() { step("observer.observe"); }
    disconnect() { step("observer.disconnect"); }
  }
  const THREE = {
    WebGLRenderer: Renderer, Scene, Color, HemisphereLight: Light,
    DirectionalLight: Light, PerspectiveCamera: Camera, Group,
    Raycaster, Plane: class {}, Vector2: class {}, Vector3, Mesh,
    BoxGeometry: Geometry, MeshStandardMaterial: Material,
    MathUtils: { degToRad: (degrees) => degrees * Math.PI / 180 },
  };
  const createInterimView = vm.runInNewContext(`${source}\ncreateInterimView;`, {
    THREE, OrbitControls: Controls, ResizeObserver: Observer, window: { devicePixelRatio: 1 },
    PICK_CAUSE, VEHICLE_PICK_CAUSE, BLOCKING_ROLES, ROTATE_HANDLE, boxPose,
    decideGroundPick, decideHandlePick, decideVehiclePick, groundToWorldXYZ, handlePose, insideView, worldToGround,
    // GIS 도형 생성은 별도 검사 대상이다. 여기서는 실제 showGisCandidates의 모드 전환을 검사한다.
    createGisObjects(three, data) {
      assert.equal(three, THREE);
      step("gis.prepare");
      instances.gisGroup = new Group();
      return { group: instances.gisGroup, bounds: data.bounds, maxHeight: data.maxHeight };
    },
    createGisAppearance(three, group) {
      assert.equal(three, THREE);
      assert.equal(group, instances.gisGroup);
      step("appearance.create");
      instances.appearanceMode = "data";
      return {
        setMode(mode) { step(`appearance.${mode}`); instances.appearanceMode = mode; },
        dispose() { step("appearance.dispose"); instances.appearanceMode = "data"; },
      };
    },
    configureGisDaylight(three, context) {
      assert.equal(three, THREE);
      assert.equal(context.renderer, instances.renderer);
      step("daylight.configure");
      instances.daylightActive = true;
      instances.daylightContext = context;
      return () => { step("daylight.restore"); instances.daylightActive = false; };
    },
  }, { filename: "interim-view.js" });
  const container = { clientWidth: 640, clientHeight: 480, appendChild() { step("dom.append"); } };
  return { createInterimView, container, events, instances, THREE };
}

const count = (events, name) => events.filter((event) => event === name).length;
function assertCleaned(events) {
  for (const event of ["observer.disconnect", "controls.unlisten", "controls.dispose", "renderer.dispose", "dom.remove"]) {
    assert.equal(count(events, event), 1, event);
  }
  // 기반 객체(content)·차량(vehicles)·편집 미리보기(previews)·회전 고리(handles) 묶음을 모두 정리한다.
  assert.equal(count(events, "group.clear"), 4);
}

test("without extension the existing renderer and onRender run once per requested frame", () => {
  const h = harness();
  const view = h.createInterimView(h.container, { onRender() { h.events.push("onRender"); } });
  assert.equal(count(h.events, "renderer.create"), 1);
  assert.equal(count(h.events, "renderer.render"), 1);
  assert.equal(count(h.events, "onRender"), 1);
  view.render();
  assert.equal(count(h.events, "renderer.render"), 2);
  assert.equal(count(h.events, "onRender"), 2);
  assert.equal(view.domElement, h.instances.renderer.domElement);
  view.dispose();
  assertCleaned(h.events);
});

test("extension receives the same renderer and renders after the scene before onRender", () => {
  const h = harness();
  let context;
  const view = h.createInterimView(h.container, {
    onRender() { h.events.push("onRender"); },
    viewExtension(value) {
      context = value;
      return { render() { h.events.push("extension.render"); }, dispose() { h.events.push("extension.dispose"); } };
    },
  });
  assert.equal(context.THREE, h.THREE);
  assert.equal(context.renderer, h.instances.renderer);
  assert.equal(context.camera, h.instances.controls.camera);
  assert.equal(context.render, view.render);
  h.events.length = 0;
  h.instances.controls.callback();
  assert.deepEqual(h.events, ["renderer.render", "extension.render", "onRender"]);
  view.dispose();
  view.dispose();
  view.render();
  h.instances.observer.callback();
  assert.equal(count(h.events, "extension.dispose"), 1);
  assertCleaned(h.events);
  assert.equal(count(h.events, "renderer.render"), 1);
  assert.equal(count(h.events, "renderer.size"), 0);
});

test("factory can request an initial frame and extension render cannot recurse", () => {
  const h = harness();
  let extensions = 0;
  const view = h.createInterimView(h.container, {
    viewExtension({ render }) {
      render();
      return { render() { extensions++; render(); } };
    },
  });
  assert.equal(extensions, 1);
  assert.equal(count(h.events, "renderer.render"), 2);
  view.render();
  assert.equal(extensions, 2);
  assert.equal(count(h.events, "renderer.render"), 3);
  view.dispose();
});

test("factory failure cleans the common resources before constructor throws", () => {
  const h = harness();
  const failure = new Error("factory failure");
  assert.throws(() => h.createInterimView(h.container, { viewExtension() { throw failure; } }),
    (error) => error === failure);
  assertCleaned(h.events);
});

test("initial resize failure disposes the returned extension and common resources", () => {
  const h = harness({ failAt: "renderer.size" });
  assert.throws(() => h.createInterimView(h.container, {
    viewExtension() { return { dispose() { h.events.push("extension.dispose"); } }; },
  }), /failure: renderer.size/);
  assert.equal(count(h.events, "extension.dispose"), 1);
  assertCleaned(h.events);
});

test("initial extension render failure disposes resources before constructor throws", () => {
  const h = harness();
  assert.throws(() => h.createInterimView(h.container, {
    viewExtension() { return {
      render() { throw new Error("extension render failure"); },
      dispose() { h.events.push("extension.dispose"); },
    }; },
  }), /extension render failure/);
  assert.equal(count(h.events, "extension.dispose"), 1);
  assertCleaned(h.events);
});

test("extension disposal error cannot stop common cleanup and disposal remains idempotent", () => {
  const h = harness();
  const view = h.createInterimView(h.container, {
    viewExtension() { return { dispose() { h.events.push("extension.dispose"); throw new Error("extension disposal failure"); } }; },
  });
  assert.throws(() => view.dispose(), (error) => error.errors[0].message === "extension disposal failure");
  view.dispose();
  assert.equal(count(h.events, "extension.dispose"), 1);
  assertCleaned(h.events);
});

test("constructor preserves both initialization and disposal errors after cleaning resources", () => {
  const h = harness({ failAt: "renderer.size" });
  assert.throws(() => h.createInterimView(h.container, {
    viewExtension() { return { dispose() { throw new Error("extension disposal failure"); } }; },
  }), (error) => error.errors[0].message === "failure: renderer.size"
    && error.errors[1].errors[0].message === "extension disposal failure");
  assertCleaned(h.events);
});

test("observer registration failure cleans the observer and renderer", () => {
  const h = harness({ failAt: "observer.observe" });
  assert.throws(() => h.createInterimView(h.container), /failure: observer.observe/);
  assertCleaned(h.events);
});

test("render failure releases reentrancy guard for a later requested frame", () => {
  const h = harness();
  let fail = false;
  const view = h.createInterimView(h.container, {
    viewExtension() { return { render() { if (fail) throw new Error("render failure"); } }; },
  });
  fail = true;
  assert.throws(() => view.render(), /render failure/);
  fail = false;
  view.render();
  assert.equal(count(h.events, "renderer.render"), 3);
  view.dispose();
});

const record = (id) => ({
  placement_id: id, center_m: [2, 3], heading_deg: 0,
  dimensions_m: { length: 4, width: 2, height: 1.5 },
});

test("merged view keeps selection APIs and extension rendering without changing vehicle order or existing selection", () => {
  const h = harness();
  const view = h.createInterimView(h.container, {
    viewExtension() { return { render() { h.events.push("extension.render"); } }; },
  });
  for (const name of ["showGisCandidates", "fitView", "projectPoint", "pickVehicle", "setSelected", "selectedIds"]) {
    assert.equal(typeof view[name], "function", name);
  }
  view.addVehicle(record("veh-1"));
  view.addVehicle(record("veh-2"));
  const [first, second] = h.instances.meshes;
  assert.notEqual(first.material, second.material);
  view.setSelected("veh-1");
  assert.deepEqual(Array.from(view.selectedIds()), ["veh-1"]);
  assert.equal(first.material.color.hex, 0x7c3aed);
  assert.equal(second.material.color.hex, 0x0f766e);
  view.addVehicle(record("veh-3"));
  assert.deepEqual(Array.from(view.selectedIds()), ["veh-1"]);
  assert.deepEqual(Array.from(view.vehicleIds()), ["veh-1", "veh-2", "veh-3"]);
  assert.throws(() => view.setSelected("missing"), /강조할 차량이 화면에 없다/);
  assert.deepEqual(Array.from(view.selectedIds()), ["veh-1"]);
  h.instances.raycaster.hits = [{ object: second, distance: 5 }];
  assert.deepEqual(view.pickVehicle(320, 240), { ok: true, placementId: "veh-2" });
  assert.deepEqual(view.pickGround(320, 240), { ok: false, cause: PICK_CAUSE.VEHICLE_HIT });
  view.setSelected("veh-2");
  assert.deepEqual(Array.from(view.selectedIds()), ["veh-2"]);
  assert.equal(first.material.color.hex, 0x0f766e);
  assert.equal(second.material.color.hex, 0x7c3aed);
  view.setSelected(null);
  assert.deepEqual(Array.from(view.selectedIds()), []);
  assert.equal(second.material.color.hex, 0x0f766e);
  h.events.length = 0;
  view.render();
  assert.deepEqual(h.events, ["renderer.render", "extension.render"]);
  view.dispose();
  assertCleaned(h.events);
});

test("merged GIS review still rejects ground editing and adding vehicles before raycast or allocation", () => {
  const h = harness();
  const view = h.createInterimView(h.container);
  assert.equal(view.pickGround(320, 240).ok, true, "기본 화면의 지면 판정은 무조건 거부하지 않는다");
  view.showGisCandidates({ bounds: [0, 0, 10, 20], maxHeight: 4 });
  assert.equal(count(h.events, "gis.prepare"), 1);
  const casts = count(h.events, "ray.cast");
  const result = view.pickGround(320, 240);
  assert.equal(result.ok, false);
  assert.equal(result.cause, "GIS_READ_ONLY");
  assert.equal(count(h.events, "ray.cast"), casts);
  assert.throws(() => view.addVehicle(record("forbidden")), /GIS 후보 검토에서는 차량을 편집하지 않는다/);
  assert.equal(h.instances.meshes, undefined);
  assert.deepEqual(Array.from(view.vehicleIds()), []);
  assert.deepEqual(Array.from(view.selectedIds()), []);
  view.dispose();
});

test("GIS appearance round trips retain one renderer and one prepared geometry without moving the camera", () => {
  const h = harness();
  const view = h.createInterimView(h.container);
  assert.throws(() => view.setGisAppearance("realistic"), /GIS 화면 준비 후/);
  const data = { bounds: [0, 0, 10, 20], maxHeight: 4 };
  const before = structuredClone(data);
  view.showGisCandidates(data);
  const camera = h.instances.controls.camera;
  const position = { ...camera.position }, target = { ...h.instances.controls.target };
  assert.equal(h.instances.appearanceMode, "realistic");
  assert.equal(h.instances.daylightActive, true);
  assert.equal(h.instances.daylightContext.bounds, data.bounds);
  assert.equal(h.instances.daylightContext.maxHeight, data.maxHeight);
  const renders = count(h.events, "renderer.render");
  view.setGisAppearance("realistic");
  assert.equal(count(h.events, "renderer.render"), renders, "같은 모드는 자원을 다시 만들지 않는다");
  view.setGisAppearance("data");
  assert.equal(h.instances.appearanceMode, "data");
  assert.equal(h.instances.daylightActive, false);
  view.setGisAppearance("data");
  assert.equal(count(h.events, "daylight.restore"), 1);
  view.setGisAppearance("realistic");
  assert.equal(h.instances.appearanceMode, "realistic");
  assert.equal(h.instances.daylightActive, true);
  assert.equal(count(h.events, "gis.prepare"), 1);
  assert.equal(count(h.events, "appearance.create"), 1);
  assert.equal(count(h.events, "renderer.create"), 1);
  assert.equal(count(h.events, "geometry.dispose"), 0);
  assert.deepEqual({ ...camera.position }, position);
  assert.deepEqual({ ...h.instances.controls.target }, target);
  assert.deepEqual(data, before);
  assert.throws(() => view.setGisAppearance("photograph"), /지원하지 않는/);
  assert.equal(h.instances.appearanceMode, "realistic");
  view.dispose();
  assertCleaned(h.events);
});

test("GIS disposal restores appearance before content traversal and only releases each owner once", () => {
  const h = harness();
  const view = h.createInterimView(h.container, {
    viewExtension() { return { dispose() { h.events.push("extension.dispose"); } }; },
  });
  view.showGisCandidates({ bounds: [0, 0, 10, 20], maxHeight: 4 });
  view.dispose();
  view.dispose();
  for (const event of ["extension.dispose", "daylight.restore", "appearance.dispose"]) {
    assert.equal(count(h.events, event), 1, event);
  }
  const order = ["extension.dispose", "daylight.restore", "appearance.dispose", "group.clear", "renderer.dispose"];
  for (let i = 1; i < order.length; i++) {
    assert.ok(h.events.indexOf(order[i - 1]) < h.events.indexOf(order[i]), `${order[i - 1]} precedes ${order[i]}`);
  }
  assert.equal(h.instances.appearanceMode, "data");
  assert.equal(h.instances.daylightActive, false);
  assert.throws(() => view.setGisAppearance("realistic"), /GIS 화면 준비 후/);
  assertCleaned(h.events);
});

test("GIS appearance cleanup failure still releases content and the shared renderer", () => {
  const h = harness({ failAt: "appearance.dispose" });
  const view = h.createInterimView(h.container);
  view.showGisCandidates({ bounds: [0, 0, 10, 20], maxHeight: 4 });
  assert.throws(() => view.dispose(), (error) => error.errors[0].message === "failure: appearance.dispose");
  view.dispose();
  assert.equal(count(h.events, "appearance.dispose"), 1);
  assert.equal(count(h.events, "daylight.restore"), 1);
  assertCleaned(h.events);
});
