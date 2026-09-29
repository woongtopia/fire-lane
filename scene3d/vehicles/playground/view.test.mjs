import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createTrialView } from "./view.js";

// GIS 모듈의 자원/속성 대역과 같은 경계만 기록한다. 실제 삼각분할·GPU 화질은 검증하지 않는다.
function fixture(t, { failTextureAt, failObserve = false, failDispose = false } = {}) {
  const resources = [], objects = [], controlsList = [], observers = [];
  let textureCount = 0;
  class Vector3 {
    constructor(x = 0, y = 0, z = 0) { this.set(x, y, z); }
    set(x, y, z) { Object.assign(this, { x, y, z }); return this; }
    copy(p) { return this.set(p.x, p.y, p.z); }
    clone() { return new Vector3().copy(this); }
    normalize() { const n = Math.hypot(this.x, this.y, this.z); return this.set(this.x / n, this.y / n, this.z / n); }
    addScaledVector(p, n) { return this.set(this.x + p.x * n, this.y + p.y * n, this.z + p.z * n); }
    distanceTo(p) { return Math.hypot(this.x - p.x, this.y - p.y, this.z - p.z); }
  }
  class Color {
    constructor(value) { this.value = value; }
    set(value) { this.value = value; return this; }
    copy(p) { return this.set(p.value); }
    clone() { return new Color(this.value); }
  }
  class Object3D {
    constructor() {
      Object.assign(this, { children: [], userData: {}, position: new Vector3(), rotation: {},
        visible: true, castShadow: false, receiveShadow: false });
      objects.push(this);
    }
    add(...children) { for (const child of children) { child.removeFromParent(); child.parent = this; this.children.push(child); } }
    remove(child) { this.children = this.children.filter((value) => value !== child); child.parent = null; }
    removeFromParent() { this.parent?.remove(this); }
    clear() { for (const child of [...this.children]) this.remove(child); }
    traverse(fn) { fn(this); for (const child of this.children) child.traverse(fn); }
    updateMatrixWorld() {}
  }
  class Resource {
    constructor(kind) { this.kind = kind; this.disposals = 0; resources.push(this); }
    dispose() {
      this.disposals++;
      if (failDispose && this.kind === "texture") throw new Error("texture disposal failure");
    }
  }
  class Attribute {
    constructor(array, itemSize) { Object.assign(this, { array, itemSize, count: array.length / itemSize }); }
    getX(i) { return this.array[i * this.itemSize]; }
    getY(i) { return this.array[i * this.itemSize + 1]; }
    getZ(i) { return this.array[i * this.itemSize + 2]; }
  }
  class BufferGeometry extends Resource {
    constructor() { super("geometry"); this.attributes = {}; }
    setAttribute(name, value) { this.attributes[name] = value; return this; }
    getAttribute(name) { return this.attributes[name]; }
    deleteAttribute(name) { delete this.attributes[name]; }
    setFromPoints(points) {
      return this.setAttribute("position", new Attribute(new Float32Array(points.flatMap((p) => [p.x, p.y, p.z])), 3));
    }
    rotateX() { return this; }
    translate(x, y, z) {
      const a = this.attributes.position?.array;
      for (let i = 0; a && i < a.length; i += 3) { a[i] += x; a[i + 1] += y; a[i + 2] += z; }
      return this;
    }
  }
  class Shape {
    constructor() { this.points = []; }
    moveTo(e, n) { this.points.push([e, n]); }
    lineTo(e, n) { this.points.push([e, n]); }
    closePath() {}
  }
  class ShapeGeometry extends BufferGeometry {
    constructor(shape) {
      super();
      this.setFromPoints(shape.points.map(([e, n]) => new Vector3(e, 0, -n)));
      this.setAttribute("normal", new Attribute(new Float32Array(shape.points.flatMap(() => [0, 1, 0])), 3));
      this.setAttribute("uv", new Attribute(new Float32Array(shape.points.flatMap(() => [0.2, 0.7])), 2));
      this.originalUv = this.getAttribute("uv").array.slice();
    }
  }
  class ExtrudeGeometry extends ShapeGeometry {
    constructor(shape, { depth }) {
      super(shape);
      // 수명주기 대역에 위쪽 캡 삼각형 하나를 제공한다. 실제 외곽/구멍 삼각분할 검사는 지붕 모듈 테스트가 맡는다.
      const cap = shape.points.slice(0, 3);
      const cross = (cap[1][0] - cap[0][0]) * (cap[2][1] - cap[0][1])
        - (cap[1][1] - cap[0][1]) * (cap[2][0] - cap[0][0]);
      if (cross < 0) [cap[1], cap[2]] = [cap[2], cap[1]];
      this.setFromPoints(cap.map(([e, n]) => new Vector3(e, depth, -n)));
      this.setAttribute("normal", new Attribute(new Float32Array(cap.flatMap(() => [0, 1, 0])), 3));
      this.setAttribute("uv", new Attribute(new Float32Array(cap.flatMap(() => [0.2, 0.7])), 2));
      this.originalUv = this.getAttribute("uv").array.slice();
    }
  }
  class PlaneGeometry extends BufferGeometry {}
  class Material extends Resource { constructor(options) { super("material"); Object.assign(this, options); } }
  class Mesh extends Object3D {
    constructor(geometry, material) { super(); Object.assign(this, { isMesh: true, geometry, material, originalMaterial: material }); }
  }
  class Line extends Mesh { constructor(...args) { super(...args); this.isMesh = false; } }
  class DataTexture extends Resource {
    constructor() {
      if (++textureCount === failTextureAt) throw new Error("texture creation failure");
      super("texture"); this.repeat = { set() {} };
    }
  }
  class HemisphereLight extends Object3D {
    constructor(sky, ground, intensity) {
      super(); Object.assign(this, { isHemisphereLight: true, color: new Color(sky), groundColor: new Color(ground), intensity });
    }
  }
  class DirectionalLight extends Object3D {
    constructor(color, intensity) { super(); Object.assign(this, { color: new Color(color), intensity, target: new Object3D() }); }
  }
  class PerspectiveCamera extends Object3D {
    constructor(fov, aspect, near, far) { super(); Object.assign(this, { fov, aspect, near, far, up: new Vector3() }); }
    lookAt() {}
    updateProjectionMatrix() {}
  }
  class Events {
    constructor() { this.events = new Map(); }
    addEventListener(name, fn) { this.events.set(name, fn); }
    removeEventListener(name, fn) { if (this.events.get(name) === fn) this.events.delete(name); }
  }
  class WebGLRenderer extends Resource {
    constructor() {
      super("renderer");
      this.shadowMap = { enabled: false };
      this.capabilities = { getMaxAnisotropy: () => 8 };
      this.domElement = Object.assign(new Events(), { style: {}, removed: false, setAttribute() {},
        remove() { this.removed = true; } });
      this.renderCount = 0;
    }
    setPixelRatio() {}
    setSize() {}
    render() { this.renderCount++; }
    forceContextLoss() { this.contextLost = true; }
  }
  class OrbitControls extends Events {
    constructor() { super(); this.target = new Vector3(); this.disposals = 0; controlsList.push(this); }
    update() { this.events.get("change")?.(); }
    dispose() { this.disposals++; }
  }
  const originalObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor() { this.disconnections = 0; observers.push(this); }
    observe() { if (failObserve) throw new Error("observer failure"); }
    disconnect() { this.disconnections++; }
  };
  t.after(() => { globalThis.ResizeObserver = originalObserver; });
  const THREE = { Vector3, Color, Object3D, Group: Object3D, Scene: Object3D, PerspectiveCamera,
    BufferGeometry, BufferAttribute: Attribute, Shape, Path: Shape, ShapeGeometry, ExtrudeGeometry,
    EdgesGeometry: BufferGeometry, PlaneGeometry, Mesh, Line, LineLoop: Line, LineSegments: Line, Points: Line,
    MeshStandardMaterial: Material, MeshBasicMaterial: Material, LineBasicMaterial: Material, PointsMaterial: Material,
    DataTexture, HemisphereLight, DirectionalLight, WebGLRenderer, Plane: class {},
    MathUtils: { degToRad: (value) => value * Math.PI / 180 }, ACESFilmicToneMapping: "aces", SRGBColorSpace: "srgb" };
  const site = {
    kind: "REAL_GIS_REVIEW",
    frame: { source_crs: "EPSG:4326", metric_crs: "EPSG:5186", origin: [200000, 500000],
      units: "m", ground_axes: ["east", "north"], height_axis: "up" },
    bounds: [0, -2, 1000, 12], landmarks: [],
    roads: [{ id: "r", source_id: "synthetic-road", points: [[0, 0], [1000, 0]], selected: true,
      width_display: { status: "GIS_DERIVED_MIN_WIDTH", width_m: 4, source_field: "width_min_m", source: "ngii1k",
        polygons: [[[[0, -2], [1000, -2], [1000, 2], [0, 2]]]] } }],
    buildings: [{ id: "b", source_id: "synthetic-building", height_m: 6.6, height_status: "GIS_FLOORS_ESTIMATE",
      height_source: { kind: "gis_floors", source_field: "flo", source_value: 2, floors: 2, height_per_floor_m: 3.3 },
      polygons: [[[[2, 3], [12, 3], [12, 12], [2, 12]]]] }],
  };
  const container = { clientWidth: 800, clientHeight: 600, children: [], appendChild(child) { this.children.push(child); } };
  return { THREE, OrbitControls, container, site, resources, objects, controlsList, observers,
    create: (options = {}) => createTrialView({ THREE, OrbitControls, container, site, ...options }) };
}

const byRole = (f, role) => f.objects.filter((object) => object.userData.role === role);
function assertReleased(f) {
  assert.ok(f.resources.length);
  for (const resource of f.resources) assert.equal(resource.disposals, 1, resource.kind + " must dispose once");
  for (const controls of f.controlsList) { assert.equal(controls.disposals, 1); assert.equal(controls.events.size, 0); }
  for (const observer of f.observers) assert.equal(observer.disconnections, 1);
  for (const canvas of f.container.children) { assert.equal(canvas.removed, true); assert.equal(canvas.events.size, 0); }
}

function photoFixture(t) {
  const f = fixture(t);
  const actual = JSON.parse(readFileSync(new URL("../../gis/generated/site.json", import.meta.url), "utf8"));
  const church = actual.buildings.find((building) => building.source_id === 34488);
  assert.ok(church, "사진 보완의 원본 교회 외곽이 필요하다");
  Object.assign(f.site, actual, { roads: [], landmarks: [], buildings: [church] });
  return f;
}

function captureGroundRayCandidates(f, view) {
  const state = { calls: [], blocker: null };
  f.THREE.Vector2 = class { constructor(x, y) { Object.assign(this, { x, y }); } };
  f.THREE.Raycaster = class {
    constructor() {
      this.ray = {
        origin: new f.THREE.Vector3(0, 20, 0),
        intersectPlane: (_plane, target) => target.set(0, 0, 0),
      };
    }
    setFromCamera() {}
    intersectObjects(objects, recursive) {
      state.calls.push({ objects: [...objects], recursive });
      return objects.includes(state.blocker) ? [{ object: state.blocker, distance: 1 }] : [];
    }
  };
  view.renderer.domElement.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 });
  return state;
}

test("고리 끌기의 방향 평면은 가림·캔버스 밖을 허용하고 배치 클릭은 계속 차단한다", (t) => {
  const f = fixture(t), view = f.create();
  const ray = captureGroundRayCandidates(f,view);
  ray.blocker = byRole(f,"gis_building")[0];
  assert.ok(ray.blocker);
  assert.equal(view.groundPick(100,100).ok,false);
  assert.deepEqual(view.groundPlanePick(100,100),{ok:true,point:[0,-0]});
  assert.equal(view.groundPick(-10,100).ok,false);
  assert.deepEqual(view.groundPlanePick(-10,100),{ok:true,point:[0,-0]});
  assert.equal(view.groundPlanePick(NaN,100).ok,false);
  assert.equal(view.groundPlanePick(100,Infinity).ok,false);
  view.dispose();
  assert.equal(view.groundPlanePick(100,100).ok,false);
  assertReleased(f);
});

test("기본 차량 화면은 기존 조명·바닥·near를 보존하고 GIS 외형을 만들지 않는다", (t) => {
  const f = fixture(t), view = f.create();
  assert.equal(view.getGisAppearance(), "data");
  assert.equal(view.camera.near, 0.1);
  assert.equal(view.controls.minDistance, 5);
  assert.equal(view.renderer.toneMappingExposure, 1.05);
  assert.equal(byRole(f, "trial_ground_display")[0].visible, true);
  assert.equal(f.resources.filter((r) => r.kind === "texture").length, 0);
  assert.throws(() => view.setGisAppearance("realistic"), /GIS 화면 준비/);
  view.dispose(); view.dispose(); assertReleased(f);
});

test("opt-in 외형 왕복은 원본·바닥·조명을 복구하고 종료 시 재질·UV·텍스처를 한 번 정리한다", (t) => {
  const f = fixture(t), before = structuredClone(f.site);
  let afterRender = 0;
  const view = f.create({ gisAppearance: true, onRender: () => afterRender++ });
  const floor = byRole(f, "trial_ground_display")[0];
  const road = byRole(f, "gis_min_width_band")[0], building = byRole(f, "gis_building")[0];
  const coordinates = road.geometry.getAttribute("position").array.slice();
  const material = road.material;
  assert.equal(view.getGisAppearance(), "realistic");
  assert.equal(floor.visible, false);
  assert.equal(view.renderer.shadowMap.enabled, false);
  assert.equal(road.castShadow, false);
  assert.equal(building.castShadow, false);
  assert.equal(Array.isArray(building.material), true);
  assert.equal(byRole(f, "gis_road_centerline")[0].visible, false);
  assert.equal(byRole(f, "gis_road_marking")[0].visible, true);
  assert.equal(view.scene.children.filter((o) => o.userData.role === "gis_presentation_environment").length, 1);
  const count = f.resources.length;
  view.setGisAppearance("realistic");
  assert.equal(f.resources.length, count, "같은 모드는 추가 자원을 만들지 않는다");
  assert.throws(() => view.setGisAppearance("unsupported"), /지원하지 않는 표시/);
  for (let i = 0; i < 2; i++) {
    view.setGisAppearance("data");
    assert.equal(view.getGisAppearance(), "data");
    assert.equal(floor.visible, true);
    assert.equal(road.material, road.originalMaterial);
    assert.equal(building.material, building.originalMaterial);
    assert.equal(byRole(f, "gis_road_centerline")[0].visible, true);
    assert.equal(view.renderer.toneMappingExposure, 1.05);
    assert.equal(view.scene.background.value, 0xecf1f2);
    assert.equal(view.scene.children.some((o) => o.userData.role === "gis_presentation_environment"), false);
    view.setGisAppearance("realistic");
    assert.equal(road.material, material);
    assert.equal(floor.visible, false);
  }
  assert.deepEqual(f.site, before);
  assert.deepEqual(road.geometry.getAttribute("position").array, coordinates);
  assert.ok(afterRender > 0);
  let latest = 0;
  view.setAfterRender(() => latest++); view.render(); assert.equal(latest, 1);
  const borrowed = new f.THREE.Group();
  borrowed.geometry = { dispose() { assert.fail("외부 차량/GCTV 자원 정리 금지"); } };
  view.scene.add(borrowed);
  view.dispose(); view.dispose();
  assert.equal(borrowed.parent, view.scene);
  assert.deepEqual(road.geometry.getAttribute("uv").array, road.geometry.originalUv);
  assert.deepEqual(building.geometry.getAttribute("uv").array, building.geometry.originalUv);
  assert.throws(() => view.setGisAppearance("data"), /GIS 화면 준비/);
  assertReleased(f);
});

test("사진 보완 전환 시 숨긴 교회 원본·보완 건물은 지면 선택의 가림 후보에서 제외한다", (t) => {
  const f = photoFixture(t), before = structuredClone(f.site);
  const view = f.create({ gisAppearance: true });
  const buildings = byRole(f, "gis_building");
  const original = buildings.find((object) => object.userData.photoReplaced);
  const supplements = buildings.filter((object) => object.userData.photoReference);
  const details = byRole(f, "roadview_detail");
  const roofDetails = byRole(f, "roof_detail");
  const buildingShapes = buildings.map((object) => ({ object, geometry: object.geometry,
    positions: object.geometry.getAttribute("position").array.slice(),
    normals: object.geometry.getAttribute("normal").array.slice(),
    height: object.userData.height_m, status: object.userData.height_status }));
  assert.ok(original);
  assert.equal(original.userData.height_m, before.buildings[0].height_m);
  assert.equal(supplements.length, 12);
  assert.deepEqual(supplements.filter((object) => object.userData.photoReference.kind === "photo_partition")
    .map((object) => object.userData.height_m).sort((a, b) => a - b), [6.6, 14.93]);
  assert.equal(supplements.filter((object) => object.userData.photoReference.kind === "gis_context").length, 10);
  assert.equal(original.visible, false);
  assert.ok(supplements.every((object) => object.visible));
  assert.ok(details.length > 0, "실제 교회 자료에서 로드뷰 부품을 생성해야 한다");
  assert.ok(roofDetails.length > 0, "실제 교회 자료에서 지붕·옥상 부품을 생성해야 한다");
  assert.equal(original.userData.roofReference, undefined, "대체된 원본에 중복 지붕을 만들지 않는다");
  assert.ok(supplements.every((object) => object.userData.roofReference?.height_m === object.userData.height_m));
  const detailProfiles = new Set(details.flatMap((object) => object.userData.profiles));
  for (const profile of ["church-white", "church-metal", "site-fence", "site-paving"]) {
    assert.ok(detailProfiles.has(profile), profile + " 부품이 포함되어야 한다");
  }
  assert.equal(detailProfiles.has("site-wall"), false, "철제 펜스와 건물 외관은 유지하고 별도 도로변 담장은 제거한다");
  for (const object of [...details, ...roofDetails]) {
    assert.ok(object.geometry.getAttribute("position").count > 0);
    assert.equal(object.visible, true);
    assert.equal(object.userData.editable, false);
    assert.equal(object.userData.fixed, true);
    assert.equal(object.userData.reference_only, true);
    assert.equal(object.castShadow, false);
    assert.equal(object.receiveShadow, false);
  }

  const ray = captureGroundRayCandidates(f, view);
  ray.blocker = original;
  assert.equal(view.groundPick(400, 300).ok, true, "숨긴 원본은 가림 후보가 될 수 없다");
  assert.deepEqual(ray.calls.at(-1).objects, supplements);
  assert.equal(ray.calls.at(-1).recursive, true);
  ray.blocker = supplements[0];
  assert.equal(view.groundPick(400, 300).ok, false, "보이는 보완 건물은 지면을 가릴 수 있다");
  ray.blocker = details[0];
  assert.equal(view.groundPick(400, 300).ok, true, "표시용 로드뷰 부품은 건물 가림 후보에 추가하지 않는다");
  assert.deepEqual(ray.calls.at(-1).objects, supplements);
  ray.blocker = roofDetails[0];
  assert.equal(view.groundPick(400, 300).ok, true, "표시용 지붕·옥상 부품은 건물 가림 후보에 추가하지 않는다");
  assert.deepEqual(ray.calls.at(-1).objects, supplements);

  view.setGisAppearance("data");
  assert.equal(original.visible, true);
  assert.ok(supplements.every((object) => !object.visible));
  assert.ok(details.every((object) => !object.visible));
  assert.ok(roofDetails.every((object) => !object.visible));
  ray.blocker = supplements[0];
  assert.equal(view.groundPick(400, 300).ok, true, "숨긴 보완 건물은 가림 후보가 될 수 없다");
  assert.deepEqual(ray.calls.at(-1).objects, [original]);
  ray.blocker = original;
  assert.equal(view.groundPick(400, 300).ok, false, "자료 모드의 보이는 원본은 지면을 가릴 수 있다");

  view.setGisAppearance("realistic");
  assert.ok(details.every((object) => object.visible));
  assert.ok(roofDetails.every((object) => object.visible));
  assert.equal(view.groundPick(400, 300).ok, true);
  assert.deepEqual(ray.calls.at(-1).objects, supplements);
  for (const { object, geometry, positions, normals, height, status } of buildingShapes) {
    assert.equal(object.geometry, geometry);
    assert.deepEqual(geometry.getAttribute("position").array, positions);
    assert.deepEqual(geometry.getAttribute("normal").array, normals);
    assert.equal(object.userData.height_m, height);
    assert.equal(object.userData.height_status, status);
  }
  assert.deepEqual(f.site, before);
  view.dispose(); view.dispose(); assertReleased(f);
});

test("사진 보완·로드뷰·지붕 부품은 관찰·재질 왕복 시 자원을 재사용하고 한 번씩 정리한다", (t) => {
  const f = photoFixture(t), before = structuredClone(f.site);
  const view = f.create({ gisAppearance: true });
  const supplements = byRole(f, "gis_building").filter((object) => object.userData.photoReference);
  const details = byRole(f, "roadview_detail");
  const roofDetails = byRole(f, "roof_detail");
  assert.equal(supplements.length, 12);
  assert.ok(details.length > 0);
  assert.ok(roofDetails.length > 0);
  const roofs = new Map(supplements.map((object) => [object, object.material[0]]));
  const walls = new Map(supplements.map((object) => [object, object.material[1]]));
  const detailResources = [...details, ...roofDetails].map((object) => ({ object, geometry: object.geometry, material: object.material,
    attributes: Object.fromEntries(["position", "normal", "uv"].map((name) =>
      [name, object.geometry.getAttribute(name).array.slice()])) }));
  const roofMaterials = new Set(roofs.values());
  assert.ok(roofMaterials.size > 1, "사진의 서로 다른 지붕색 재질을 실제로 검사한다");
  const roofMaps = new Set([...roofMaterials].map((material) => material.map));
  assert.equal(roofMaps.size, 1);
  const [sharedTexture] = roofMaps;
  assert.equal(sharedTexture.name, "generic-flat-roof-color");
  for (let i = 0; i < 2; i++) {
    view.setGisAppearance("data");
    assert.ok(details.every((object) => !object.visible));
    assert.ok(roofDetails.every((object) => !object.visible));
    for (const object of supplements) {
      assert.equal(object.material, object.originalMaterial);
      assert.equal(object.visible, false);
    }
    view.setMode("top");
    view.focus([45, 70], 22);
    assert.ok(details.every((object) => !object.visible), "관찰 시점 변경이 자료 모드의 부품을 드러내지 않는다");
    assert.ok(roofDetails.every((object) => !object.visible), "관찰 시점 변경이 자료 모드의 지붕을 드러내지 않는다");
    view.setGisAppearance("realistic");
    view.setMode("perspective");
    view.fitAll();
    for (const object of supplements) {
      assert.equal(object.material[0], roofs.get(object), "모드 왕복 때 지붕 재질을 다시 만들지 않는다");
      assert.equal(object.material[1], walls.get(object), "관찰·모드 왕복 때 외벽 재질도 유지한다");
      assert.equal(object.material[0].map, sharedTexture);
      assert.equal(object.visible, true);
    }
    assert.deepEqual(byRole(f, "roadview_detail"), details, "왕복 때 부품을 중복 생성하지 않는다");
    assert.deepEqual(byRole(f, "roof_detail"), roofDetails, "왕복 때 지붕·옥상을 중복 생성하지 않는다");
    for (const { object, geometry, material, attributes } of detailResources) {
      assert.equal(object.visible, true);
      assert.equal(object.geometry, geometry);
      assert.equal(object.material, material);
      assert.equal(geometry.disposals, 0);
      assert.equal(material.disposals, 0);
      for (const [name, values] of Object.entries(attributes)) {
        assert.deepEqual(geometry.getAttribute(name).array, values, "관찰·모드 전환은 부품 형상을 바꾸지 않는다");
      }
    }
  }
  assert.deepEqual(f.site, before);
  view.dispose(); view.dispose();
  for (const { object, geometry, material } of detailResources) {
    assert.equal(object.parent, null);
    assert.equal(object.visible, false);
    assert.equal(geometry.disposals, 1);
    assert.equal(material.disposals, 1);
  }
  for (const object of supplements) assert.deepEqual(object.geometry.getAttribute("uv").array, object.geometry.originalUv);
  assertReleased(f);
});

test("GIS 전체뷰의 깊이와 차량 5m 근접 near를 분리하며 외부 광학 카메라는 건드리지 않는다", (t) => {
  const f = fixture(t), view = f.create({ gisAppearance: true });
  const optical = new f.THREE.PerspectiveCamera(30, 2, 0.01, 450);
  view.scene.add(optical);
  assert.equal(view.camera.near, 10);
  const direction = view.camera.position.clone().addScaledVector(view.controls.target, -1).normalize();
  assert.ok(Math.abs(direction.x / direction.y - 0.35) < 1e-8);
  view.focus([500, 0], 22);
  assert.ok(view.camera.near < 0.5);
  view.camera.position.copy(view.controls.target).addScaledVector(new f.THREE.Vector3(0, 1, 0), 5);
  view.controls.update();
  assert.equal(view.camera.near, 0.1);
  assert.equal(optical.near, 0.01);
  assert.equal(optical.far, 450);
  view.fitAll(); assert.equal(view.camera.near, 10);
  view.dispose(); assertReleased(f);
});

for (const [name, options] of [
  ["재질 텍스처 생성", { failTextureAt: 2 }],
  ["낮 조명 생성", { failTextureAt: 8 }],
  ["화면 크기 구독", { failObserve: true }],
]) {
  test(name + " 실패도 초기화된 자원과 DOM을 정리한다", (t) => {
    const f = fixture(t, options);
    assert.throws(() => f.create({ gisAppearance: true }), /failure/);
    assertReleased(f);
    for (const object of byRole(f, "gis_min_width_band")) {
      assert.deepEqual(object.geometry.getAttribute("uv").array, object.geometry.originalUv);
    }
  });
}

test("일부 텍스처 정리가 실패해도 다른 자원·renderer·DOM을 빠짐없이 정리한다", (t) => {
  const f = fixture(t, { failDispose: true }), view = f.create({ gisAppearance: true });
  assert.throws(() => view.dispose(), AggregateError);
  view.dispose(); assertReleased(f);
});
