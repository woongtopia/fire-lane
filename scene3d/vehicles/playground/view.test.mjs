import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createTrialView, validateViewState } from "./view.js";
import { ROAD_SIDE_WALL_SPEC } from "../../gis/roadside-walls.js";

// GIS 모듈의 자원/속성 대역과 같은 경계만 기록한다. 실제 삼각분할·GPU 화질은 검증하지 않는다.
function fixture(t, { failTextureAt, failObserve = false, failDispose = false,
  controlsChange = true, controlsUpdateResult, failRenderAt } = {}) {
  const resources = [], objects = [], controlsList = [], observers = [];
  const MOUSE = { LEFT: 0, MIDDLE: 1, RIGHT: 2, ROTATE: 0, DOLLY: 1, PAN: 2 };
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
    multiplyScalar(scale) { this.value *= scale; return this; }
    lerp(other, alpha) { this.value += (other.value - this.value) * alpha; return this; }
    getHex() { return Math.round(this.value); }
  }
  // 수명주기 테스트에서는 모두 가시 범위로 둔다. 실제 절두체 수학은 브라우저에서 대조한다.
  class Matrix4 { multiplyMatrices() { return this; } }
  class Box3 { constructor(min, max) { Object.assign(this, { min, max }); } }
  class Frustum {
    setFromProjectionMatrix() { return this; }
    intersectsBox() { return true; }
  }
  class Object3D {
    constructor() {
      Object.assign(this, { children: [], userData: {}, position: new Vector3(), rotation: { set(x, y, z) { Object.assign(this, { x, y, z }); } },
        visible: true, castShadow: false, receiveShadow: false,
        matrixAutoUpdate: true, matrixWorldAutoUpdate: true, matrixWorldNeedsUpdate: false,
        matrixUpdates: 0, worldUpdates: 0, localPosition: new Vector3(), worldPosition: new Vector3() });
      objects.push(this);
    }
    add(...children) { for (const child of children) { child.removeFromParent(); child.parent = this; this.children.push(child); } }
    remove(child) { this.children = this.children.filter((value) => value !== child); child.parent = null; }
    removeFromParent() { this.parent?.remove(this); }
    clear() { for (const child of [...this.children]) this.remove(child); }
    traverse(fn) { fn(this); for (const child of this.children) child.traverse(fn); }
    updateMatrix() { this.matrix = {}; }
    getWorldPosition(out) { return out.copy(this.position); }
    getWorldDirection(out) { return out.set(0, -1, 0); }
    updateMatrixWorld(force = false) {
      // Three의 자동 갱신 플래그·부모 force 전파를 따른 위치 전용 대역이다.
      if (this.matrixAutoUpdate) {
        this.localPosition.copy(this.position); this.matrixUpdates++; this.matrixWorldNeedsUpdate = true;
      }
      if (this.matrixWorldNeedsUpdate || force) {
        if (this.matrixWorldAutoUpdate) {
          this.worldPosition.copy(this.localPosition);
          if (this.parent) this.worldPosition.addScaledVector(this.parent.worldPosition, 1);
          this.worldUpdates++;
        }
        this.matrixWorldNeedsUpdate = false; force = true;
      }
      for (const child of this.children) child.updateMatrixWorld(force);
    }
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
    constructor() { super("geometry"); this.attributes = {}; this.groups = []; }
    setAttribute(name, value) { this.attributes[name] = value; return this; }
    getAttribute(name) { return this.attributes[name]; }
    getIndex() { return null; }
    computeVertexNormals() {}
    computeBoundingSphere() {}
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
    constructor(color, intensity) {
      super(); Object.assign(this, { color: new Color(color), intensity, target: new Object3D(), shadow: newShadow() });
    }
  }
  function newShadow(owned = false) {
    const shadow = { kind: "shadow", disposals: 0, autoUpdate: true, needsUpdate: false,
      mapSize: { set(x, y) { Object.assign(this, { x, y }); } }, camera: { updateProjectionMatrix() {} },
      clone() { return newShadow(true); }, dispose() { this.disposals++; } };
    if (owned) resources.push(shadow);
    return shadow;
  }
  class InstancedMesh extends Mesh {
    constructor(...args) { super(...args); this.instanceMatrix = {}; this.disposals = 0; resources.push(this); }
    setMatrixAt() {}
    computeBoundingSphere() {}
    dispose() { this.disposals++; }
  }
  class SpotLight extends Object3D {
    constructor(color, intensity) { super(); Object.assign(this, { color: new Color(color), intensity, target: new Object3D(), disposals: 0 }); resources.push(this); }
    dispose() { this.disposals++; }
  }
  class PerspectiveCamera extends Object3D {
    constructor(fov, aspect, near, far) { super(); Object.assign(this, { fov, aspect, near, far, up: new Vector3() }); }
    lookAt() {}
    updateProjectionMatrix() {}
  }
  class Events {
    constructor() { this.events = new Map(); this.eventCapture = new Map(); }
    addEventListener(name, fn, options = false) {
      this.events.set(name, fn);
      this.eventCapture.set(name, typeof options === "boolean" ? options : Boolean(options.capture));
    }
    removeEventListener(name, fn, options = false) {
      const capture = typeof options === "boolean" ? options : Boolean(options.capture);
      if (this.events.get(name) === fn && this.eventCapture.get(name) === capture) {
        this.events.delete(name); this.eventCapture.delete(name);
      }
    }
  }
  const window = Object.assign(new Events(), { performance: { now: () => 0 },
    requestAnimationFrame() { return 1; }, cancelAnimationFrame() {} });
  const document = Object.assign(new Events(), { defaultView: window, hidden: false,
    hasFocus: () => true, activeElement: {} });
  class WebGLRenderer extends Resource {
    constructor() {
      super("renderer");
      this.shadowMap = { enabled: false };
      this.capabilities = { getMaxAnisotropy: () => 8 };
      this.domElement = Object.assign(new Events(), { ownerDocument: document, isConnected: true,
        style: {}, removed: false, setAttribute() {},
        remove() { this.removed = true; } });
      this.renderCount = 0;
    }
    setPixelRatio() {}
    setSize(width, height) { this.domElement.width = width; this.domElement.height = height; }
    render(scene, camera) {
      this.renderCount++;
      if (this.renderCount === failRenderAt) throw new Error("render failure");
      scene.updateMatrixWorld();
      if (!camera.parent) camera.updateMatrixWorld();
      scene.onBeforeRender?.(this, scene, camera);
    }
    forceContextLoss() { this.contextLost = true; }
  }
  class OrbitControls extends Events {
    constructor() {
      super(); this.target = new Vector3(); this.disposals = 0; this.updates = 0;
      this.panSpeed = 1; this.rotateSpeed = 1; this.enabled = true;
      this.mouseButtons = { LEFT: MOUSE.ROTATE, MIDDLE: MOUSE.DOLLY, RIGHT: MOUSE.PAN };
      controlsList.push(this);
    }
    update() {
      this.updates++;
      if (controlsChange) this.events.get("change")?.();
      return controlsUpdateResult;
    }
    dispose() { this.disposals++; }
  }
  const originalObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor() { this.disconnections = 0; observers.push(this); }
    observe() { if (failObserve) throw new Error("observer failure"); }
    disconnect() { this.disconnections++; }
  };
  t.after(() => { globalThis.ResizeObserver = originalObserver; });
  const THREE = { Vector3, Color, Matrix4, Box3, Frustum, Object3D, Group: Object3D, Scene: Object3D, PerspectiveCamera,
    BufferGeometry, BufferAttribute: Attribute, Shape, Path: Shape, ShapeGeometry, ExtrudeGeometry,
    EdgesGeometry: BufferGeometry, PlaneGeometry, Mesh, Line, LineLoop: Line, LineSegments: Line, Points: Line,
    MeshStandardMaterial: Material, MeshBasicMaterial: Material, LineBasicMaterial: Material, PointsMaterial: Material,
    DataTexture, HemisphereLight, DirectionalLight, SpotLight, InstancedMesh, CylinderGeometry: BufferGeometry,
    BoxGeometry: BufferGeometry, WebGLRenderer, Plane: class {}, MOUSE,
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
  const container = Object.assign(new Events(), {
    clientWidth: 800, clientHeight: 600, children: [], appendChild(child) { this.children.push(child); },
  });
  return { THREE, OrbitControls, container, site, resources, objects, controlsList, observers, window, document,
    create: (options = {}) => createTrialView({ THREE, OrbitControls, container, site, ...options }) };
}

for (const gisAppearance of [false, true]) {
  test(`${gisAppearance ? "통합" : "차량 시험"} 렌더는 고정 GIS 행렬을 재사용하며 동적 객체·카메라 갱신을 보존한다`, (t) => {
    const f = fixture(t), view = f.create({ gisAppearance });
    const gis = view.scene.children.find((object) => object.userData.role === "fixed_gis_context");
    const fixed = [];
    gis.traverse((object) => fixed.push({ object, local: object.matrixUpdates, world: object.worldUpdates,
      position: object.worldPosition.clone() }));
    assert.ok(fixed.length > 1);
    for (const { object, local, world } of fixed) {
      assert.equal(object.matrixAutoUpdate, false);
      assert.equal(object.matrixWorldAutoUpdate, false);
      assert.ok(local > 0 && world > 0, "고정하기 전에 실제 행렬을 계산한다");
    }
    const vehicle = new f.THREE.Group(), body = new f.THREE.Object3D();
    vehicle.position.set(7, 0, -3); body.position.set(1, 2, 0);
    vehicle.add(body); view.scene.add(vehicle);
    const beforeScene = view.scene.worldUpdates, beforeCamera = view.camera.worldUpdates;
    view.render();
    assert.equal(view.scene.worldUpdates - beforeScene, 1, "renderer 전에 같은 장면을 중복 갱신하지 않는다");
    assert.equal(view.camera.worldUpdates - beforeCamera, 1);
    assert.deepEqual(body.worldPosition, new f.THREE.Vector3(8, 2, -3));
    vehicle.position.set(-4, 0, 6);
    view.scene.updateMatrixWorld(true); // raycast·촬영의 강제 갱신도 고정 계층을 손상시키지 않는다.
    assert.deepEqual(body.worldPosition, new f.THREE.Vector3(-3, 2, 6));
    if (gisAppearance) { view.setGisAppearance("data"); view.setGisAppearance("realistic"); }
    view.render();
    for (const { object, local, world, position } of fixed) {
      assert.equal(object.matrixUpdates, local);
      assert.equal(object.worldUpdates, world);
      assert.deepEqual(object.worldPosition, position);
    }
    assert.equal(vehicle.matrixAutoUpdate, true);
    assert.equal(body.matrixWorldAutoUpdate, true);
    assert.equal(view.camera.matrixWorldAutoUpdate, true);
    vehicle.removeFromParent();
    view.dispose(); assertReleased(f);
  });
}

test("배치 도로는 자료·현실감 모드 모두 원본 GIS 도로를 사용한다", (t) => {
  const f = fixture(t), before = structuredClone(f.site), view = f.create({ gisAppearance: true });
  assert.equal(view.getGisAppearance(), "realistic");
  assert.equal(view.getPlacementRoads(), f.site.roads);
  view.setGisAppearance("data");
  assert.equal(view.getPlacementRoads(), f.site.roads);
  assert.equal(view.getPlacementRoads("realistic"), f.site.roads);
  assert.throws(() => view.getPlacementRoads("unknown"));
  assert.deepEqual(f.site, before);
  view.dispose(); assertReleased(f);
});

test("도로 옆 벽은 명시한 화면에만 추가하고 기존 차량 시험의 지면과 자원 수명을 유지한다", (t) => {
  const plain = fixture(t), normalView = plain.create();
  assert.equal(normalView.getRoadsideWalls(), null);
  assert.equal(plain.objects.some(object => object.userData.role === "gis_roadside_wall"), false);
  normalView.dispose(); assertReleased(plain);

  const f = fixture(t), before = structuredClone(f.site), view = f.create({ gisAppearance: true, roadsideWalls: true });
  const walls = f.objects.filter(object => object.userData.role === "gis_roadside_wall");
  assert.equal(walls.length, 1);
  const [wall] = walls, material = wall.material;
  assert.equal(wall.userData.segment_count, 2);
  assert.equal(view.getRoadsideWalls(), ROAD_SIDE_WALL_SPEC);
  assert.equal(wall.matrixAutoUpdate, false); assert.equal(wall.matrixWorldAutoUpdate, false);
  assert.equal(wall.castShadow, true); assert.equal(wall.receiveShadow, false);
  assert.equal(view.getPlacementRoads(), f.site.roads);
  for (const mode of ["data", "realistic"]) {
    view.setGisAppearance(mode);
    assert.equal(wall.visible, true); assert.equal(wall.material, material);
    assert.equal(view.getPlacementRoads(), f.site.roads);
  }
  assert.deepEqual(f.site, before);
  const ray = captureGroundRayCandidates(f, view);
  ray.blocker = wall;
  assert.match(view.groundPick(400, 300).reason, /벽이 가린 위치/);
  assert.ok(ray.calls.at(-1).objects.includes(wall));
  wall.visible = false;
  assert.equal(view.groundPick(400, 300).ok, true);
  wall.visible = true;
  view.dispose(); view.dispose(); assertReleased(f);
  assert.equal(wall.parent, null);
});

test("도로 옆 벽을 만든 뒤 초기화가 실패해도 geometry·material을 한 번씩 해제한다", (t) => {
  const f = fixture(t, { failObserve: true });
  assert.throws(() => f.create({ roadsideWalls: true }), /observer failure/);
  const wall = f.objects.find(object => object.userData.role === "gis_roadside_wall");
  assert.ok(wall); assert.equal(wall.parent, null); assertReleased(f);
});

test("맨홀은 현실감 보기에서만 원래 도로 높이에 표시하고 도로·배치·가림 후보를 바꾸지 않는다", t => {
  const plain = fixture(t), plainView = plain.create();
  assert.equal(plain.objects.some(o => o.userData.role === "gis_road_manhole"), false);
  plainView.dispose(); assertReleased(plain);
  const f = fixture(t), before = structuredClone(f.site), view = f.create({ gisAppearance: true });
  const covers = f.objects.filter(o => o.userData.role === "gis_road_manhole");
  assert.equal(covers.length, 1);
  const [cover] = covers, geometry = cover.geometry, material = cover.material;
  assert.equal(cover.userData.count, 50);
  assert.equal(cover.parent.userData.roadManholes.road_counts[0].placed, 50);
  assert.equal(cover.visible, true);
  const roadSurface = f.objects.find(o => o.userData.role === "gis_min_width_band");
  assert.equal(geometry.getAttribute("position").getY(0), roadSurface.geometry.getAttribute("position").getY(0));
  assert.equal(view.getPlacementRoads(), f.site.roads);
  const ray = captureGroundRayCandidates(f, view);
  view.groundPick(400, 300);
  assert.ok(ray.calls.every(call => !call.objects.includes(cover)));
  view.setGisAppearance("data"); assert.equal(cover.visible, false);
  view.setGisAppearance("realistic"); assert.equal(cover.visible, true);
  assert.equal(cover.geometry, geometry); assert.equal(cover.material, material);
  assert.deepEqual(f.site, before);
  view.dispose(); view.dispose();
  assert.equal(cover.parent, null); assertReleased(f);
});

test("저장된 화면 위치·각도·확대와 모드를 재배향 없이 복원한다", (t) => {
  const f = fixture(t), view = f.create({ navigation: true });
  view.setMode('top');
  view.controls.target.set(31, 0, -27);
  view.camera.position.set(44, 18, -19); // 위에서 시작한 뒤 사용자가 직접 돌리고 옮긴 시점
  view.controls.update();
  const saved = JSON.parse(JSON.stringify(view.getViewState()));
  view.setMode('perspective'); view.focus([100, 0], 60);
  view.restoreViewState(saved);
  assert.deepEqual(view.getViewState(), saved);
  const independent = view.getViewState(); independent.position[0] = -200;
  assert.equal(view.getViewState().position[0], 44);
  assert.deepEqual(view.validateViewState(saved), saved);
  view.focus([50, 50], 30); // 복원된 top 모드도 내부에 반영됐는지 확인
  assert.ok(Math.abs(view.camera.position.x - view.controls.target.x) < 1e-6);
  view.dispose(); assertReleased(f);
});

test("시나리오의 잘못된 카메라 정보는 적용 전에 거부하고 현재 화면을 보존한다", (t) => {
  const f = fixture(t), view = f.create({ navigation: true });
  const saved = view.getViewState(), count = view.renderer.renderCount;
  for (const invalid of [null, {}, { ...saved, mode: 'side' },
    { ...saved, position: [NaN, 1, 2] }, { ...saved, position: new Array(3) },
    { ...saved, target: [...saved.position] }, { ...saved, up: [0, 0, 0] },
    { ...saved, up: [0, 0, 1] }, { ...saved, position: [saved.target[0], saved.target[1] - 20, saved.target[2]] },
    { ...saved, position: [saved.target[0], saved.target[1] + 1, saved.target[2]] },
    { ...saved, position: [saved.target[0], saved.target[1] + view.controls.maxDistance * 2, saved.target[2]] }]) {
    assert.throws(() => view.restoreViewState(invalid));
    assert.deepEqual(view.getViewState(), saved);
    assert.equal(view.renderer.renderCount, count);
  }
  assert.throws(() => validateViewState({ ...saved, position: [Infinity, 0, 0] }));
  view.dispose(); assertReleased(f);
  assert.throws(() => view.restoreViewState(saved), /준비 후/);
});

test("통합 화면에만 지면 이동 배율·회전 0.5배·WASD를 연결하고 종료하면 입력 구독을 정리한다", (t) => {
  const original = fixture(t), plain = original.create();
  assert.equal(plain.controls.panSpeed, 1);
  assert.equal(plain.controls.rotateSpeed, 1);
  assert.equal(original.window.events.size, 0);
  assert.equal(original.document.events.size, 0);
  assert.equal(plain.domElement.events.has("pointerdown"), false);
  assert.equal(plain.domElement.events.has("wheel"), false);
  assert.equal(original.container.events.has("wheel"), false);
  plain.focus([20, 0], 2);
  assert.equal(plain.controls.panSpeed, 1, "독립 화면의 근접 이동 감도는 바꾸지 않는다");
  plain.dispose(); assertReleased(original);
  const enabled = original, view = enabled.create({ navigation: true });
  assert.equal(view.controls.panSpeed, 3, "전체 보기에서도 지면을 목표로 이동한다");
  assert.equal(view.controls.target.y, 0);
  assert.equal(view.controls.minDistance, 2);
  assert.ok(enabled.container.events.has("wheel"));
  assert.equal(view.controls.rotateSpeed, 0.5);
  assert.ok(enabled.window.events.has("keydown"));
  assert.ok(enabled.document.events.has("visibilitychange"));
  view.setMode("top"); view.focus([20, 0]);
  assert.equal(view.controls.panSpeed, 3);
  view.fitAll();
  assert.equal(view.controls.panSpeed, 3);
  assert.equal(view.controls.rotateSpeed, 0.5);
  view.dispose(); assertReleased(enabled);
  assert.equal(enabled.window.events.size, 0);
  assert.equal(enabled.document.events.size, 0);
  assert.equal(enabled.container.events.size, 0);
});

test("줌 거리와 높은 관찰 목표점이 바뀌면 change 렌더에서 지면 이동 배율만 즉시 갱신한다", (t) => {
  const f = fixture(t), view = f.create({ navigation: true });
  const cases = [
    { position: [0, 5, 0], target: [0, 0, 0], scaledDistance: 90 },
    { position: [0, 15, 0], target: [0, 0, 0], scaledDistance: 90 },
    { position: [0, 30, 0], target: [0, 0, 0], scaledDistance: 90 },
    { position: [0, 60, 0], target: [0, 0, 0], scaledDistance: 180 },
    { position: [0, 61.1, 0], target: [0, 56.1, 0], scaledDistance: 183.3 },
    { position: [0, 61.1, 12], target: [0, 56.1, 0], scaledDistance: 476.58 },
  ];
  for (const { position, target, scaledDistance } of cases) {
    view.camera.position.set(...position); view.controls.target.set(...target);
    view.controls.panSpeed = -1;
    const renders = view.renderer.renderCount, updates = view.controls.updates;
    view.controls.events.get("change")();
    assert.ok(Math.abs(view.camera.position.distanceTo(view.controls.target) * view.controls.panSpeed - scaledDistance) < 1e-10);
    assert.equal(view.controls.rotateSpeed, 0.5);
    assert.deepEqual([view.camera.position.x, view.camera.position.y, view.camera.position.z], position);
    assert.deepEqual([view.controls.target.x, view.controls.target.y, view.controls.target.z], target);
    assert.equal(view.renderer.renderCount, renders + 1);
    assert.equal(view.controls.updates, updates, "배율 갱신은 controls.update를 재귀 호출하지 않는다");
  }
  view.dispose(); assertReleased(f);
});

test("포인터와 휠 capture에서 렌더 없이 배율을 준비하고 해제 뒤에는 구독이 남지 않는다", (t) => {
  const f = fixture(t), view = f.create({ navigation: true });
  view.camera.position.set(0, 5, 0); view.controls.target.set(0, 0, 0);
  const renders = view.renderer.renderCount, updates = view.controls.updates;
  for (const name of ["pointerdown", "wheel"]) {
    assert.equal(view.domElement.eventCapture.get(name), true, "OrbitControls보다 앞선 capture 단계다");
    view.controls.panSpeed = -1;
    view.domElement.events.get(name)();
    assert.equal(view.controls.panSpeed, 18);
    assert.equal(view.renderer.renderCount, renders);
    assert.equal(view.controls.updates, updates);
  }
  view.dispose(); assertReleased(f);
  assert.equal(view.domElement.eventCapture.size, 0, "같은 capture 옵션으로 구독을 제거한다");
});

test("마지막 렌더 뒤 시점이 바뀌어도 짧은 WASD 입력에 최신 지면 배율을 연결한다", (t) => {
  const f = fixture(t), view = f.create({ navigation: true });
  view.camera.matrix = { elements: [1, 0, 0] };
  f.window.events.get("keydown")({ code: "KeyW", preventDefault() {} });
  view.camera.position.set(0, 61.1, 0); view.controls.target.set(0, 56.1, 0);
  view.controls.panSpeed = -1;
  f.window.performance.now = () => 80;
  f.window.events.get("keyup")({ code: "KeyW" });
  const expected = 2 * 61.1 * Math.tan(44 * Math.PI / 360) * 3 * 0.08;
  assert.ok(Math.abs(view.controls.target.z + expected) < 1e-10);
  assert.equal(view.camera.position.z, view.controls.target.z);
  assert.equal(view.camera.position.y, 61.1);
  assert.equal(view.controls.target.y, 56.1);
  view.dispose(); assertReleased(f);
});

test("지정 지점 보기로 전체보다 좁은 범위를 맞추고 원자료·지면 좌표·전체 보기 복귀를 보존한다", (t) => {
  const f = fixture(t), view = f.create(), siteBefore = structuredClone(f.site);
  const fullDistance = view.camera.position.distanceTo(view.controls.target);
  const points = [[20, -10], [30, 0], [70, 10], [80, 20]], pointsBefore = structuredClone(points);
  view.fitPoints(points, { maxHeight: 8, padding: 1.2 });
  assert.deepEqual([view.controls.target.x, view.controls.target.y, view.controls.target.z], [50, 4, -5]);
  const selectedDistance = view.camera.position.distanceTo(view.controls.target);
  assert.ok(selectedDistance < fullDistance / 3);
  assert.deepEqual(points, pointsBefore);
  assert.deepEqual(f.site, siteBefore);
  const beforeInvalid = [view.camera.position.clone(), view.controls.target.clone()];
  for (const [invalid, options] of [[[], {}], [[[1, NaN]], {}], [points, { maxHeight: -1 }], [points, { padding: 0.5 }]]) {
    assert.throws(() => view.fitPoints(invalid, options));
    assert.deepEqual([view.camera.position, view.controls.target], beforeInvalid);
  }
  view.setMode("top"); view.fitPoints(points, { maxHeight: 8 });
  assert.ok(view.camera.position.y > view.controls.target.y);
  assert.ok(Math.abs(view.camera.position.x - view.controls.target.x) < 1e-9);
  view.setMode("perspective"); view.fitAll();
  assert.ok(Math.abs(view.camera.position.distanceTo(view.controls.target) - fullDistance) < 1e-9);
  view.dispose(); assertReleased(f);
});

// 관찰 카메라의 실제 위치에서 yaw/pitch로 별도 투영한다. 합성 GIS의 시야 포함 검사다.
function assertFits(view, points, maxHeight) {
  const target = view.controls.target, camera = view.camera;
  const dx = camera.position.x - target.x, dy = camera.position.y - target.y, dz = camera.position.z - target.z;
  const distance = Math.hypot(dx, dy, dz), yaw = Math.atan2(dx, dz), pitch = Math.asin(dy / distance);
  const half = Math.tan(camera.fov * Math.PI / 360);
  for (const [east, north] of points) for (const height of [0, maxHeight]) {
    const x = east - target.x, y = height - target.y, z = -north - target.z;
    const horizontalDepth = Math.sin(yaw) * x + Math.cos(yaw) * z;
    const depth = distance - Math.cos(pitch) * horizontalDepth - Math.sin(pitch) * y;
    assert.ok(depth > 0, "지면과 최고 건물 높이는 카메라 앞에 있다");
    assert.ok(Math.abs((Math.cos(yaw) * x - Math.sin(yaw) * z) / (depth * half * camera.aspect)) <= 1);
    assert.ok(Math.abs((Math.cos(pitch) * y - Math.sin(pitch) * horizontalDepth) / (depth * half)) <= 1);
  }
}

for (const mode of ["top", "perspective"]) for (const aspect of [800 / 600, 400 / 900]) {
  test(`통합 ${mode} 보기(${aspect})는 지면까지 확대하면서 건물 높이도 모두 맞추고 CCTV 광학값은 보존한다`, (t) => {
    const f = fixture(t), beforeSite = structuredClone(f.site);
    const view = f.create({ navigation: true, gisAppearance: true });
    const cctvCamera = new f.THREE.PerspectiveCamera(51, 16 / 9, 0.3, 600);
    cctvCamera.position.set(20, 6, -4);
    view.scene.add(cctvCamera);
    const opticalState = () => ({
      fov: cctvCamera.fov, aspect: cctvCamera.aspect, near: cctvCamera.near, far: cctvCamera.far,
      position: cctvCamera.position.clone(),
    });
    const beforeOptics = opticalState();
    view.camera.aspect = aspect;
    view.setMode(mode); view.fitAll();
    assert.equal(view.controls.target.y, 0, "전체 보기 후에도 도로가 확대 중심이다");
    const footprint = [...f.site.roads[0].width_display.polygons[0][0], ...f.site.buildings[0].polygons[0][0]];
    assertFits(view, footprint, 6.6);

    const points = [[20, -10], [30, 0], [70, 10], [80, 20]], beforePoints = structuredClone(points);
    view.fitPoints(points, { maxHeight: 80 });
    assert.equal(view.controls.target.y, 0, "지정 구역에서도 높은 공중 목표점으로 돌아가지 않는다");
    assertFits(view, points, 80);
    view.focus([50, 5], 0.1, { preserveAngle: true });
    assert.ok(Math.abs(view.camera.position.distanceTo(view.controls.target) - 2) < 1e-10);
    assert.ok(view.camera.position.y < 2.01, "도로 근접 확대가 건물 중간 높이에서 멈추지 않는다");
    assert.equal(view.camera.near, 0.1, "근접 도형을 자르지 않는 관찰 near만 적용한다");
    assert.deepEqual(opticalState(), beforeOptics);
    assert.deepEqual(f.site, beforeSite);
    assert.deepEqual(points, beforePoints);
    cctvCamera.removeFromParent();
    view.dispose(); assertReleased(f);
  });
}

test("통합 전체·지정 구역이 매우 작아도 관찰 거리는 2m 아래로 내려가지 않는다", (t) => {
  const f = fixture(t);
  f.site.buildings = [];
  f.site.roads = [{ id: "tiny", source_id: "synthetic-tiny-road", points: [[0, 0], [0.001, 0]], selected: true }];
  const view = f.create({ navigation: true });
  for (const fit of [() => view.fitAll(), () => view.fitPoints([[0, 0]], { maxHeight: 0 })]) {
    fit();
    assert.equal(view.controls.target.y, 0);
    assert.ok(Math.abs(view.camera.position.distanceTo(view.controls.target) - 2) < 1e-10);
  }
  view.dispose(); assertReleased(f);
});

for (const mode of ["top", "perspective"]) for (const controlsChange of [true, false]) {
  test(`${mode}에서 수동 회전 후 CCTV 위치 집중은 각도와 범위를 보존한다(change=${controlsChange})`, (t) => {
    const f = fixture(t, { controlsChange }), beforeSite = structuredClone(f.site);
    let painted = 0;
    const view = f.create({ gisAppearance: true, navigation: true, onRender: () => painted++ });
    const direction = () => view.camera.position.clone().addScaledVector(view.controls.target, -1).normalize();
    const manual = new f.THREE.Vector3(-3, 4, -5).normalize();
    view.setMode(mode);
    view.controls.target.set(120, 17, -80);
    view.camera.position.copy(view.controls.target).addScaledVector(manual, 72);
    view.controls.update();
    const center = [35, -46], beforeCenter = center.slice();
    const distance = 45 / (2 * Math.tan(44 * Math.PI / 360) * Math.min(1, view.camera.aspect));
    const renders = view.renderer.renderCount, callbacks = painted;
    view.focus(center, 45, { preserveAngle: true });
    assert.deepEqual([view.controls.target.x, view.controls.target.y, view.controls.target.z], [35, 0, 46]);
    assert.ok(direction().distanceTo(manual) < 1e-12, "기억한 보기 모드보다 실제 방위와 경사를 보존한다");
    assert.ok(Math.abs(view.camera.position.distanceTo(view.controls.target) - distance) < 1e-10);
    assert.equal(view.renderer.renderCount, renders + 1);
    assert.equal(painted, callbacks + 1, "change가 없는 controls도 즉시 한 번 그린다");
    view.focus([80, 90], 45, { preserveAngle: true });
    assert.ok(direction().distanceTo(manual) < 1e-12, "다른 지점을 연속 선택해도 각도가 누적 변경되지 않는다");
    assert.equal(view.renderer.renderCount, renders + 2);
    assert.equal(painted, callbacks + 2);

    view.setMode("top");
    assert.ok(direction().distanceTo(new f.THREE.Vector3(0, 1, 0.00001).normalize()) < 1e-12);
    view.setMode("perspective");
    const oblique = new f.THREE.Vector3(0.35, 1, 0.65).normalize();
    assert.ok(direction().distanceTo(oblique) < 1e-12, "명시적인 시점 버튼은 여전히 기본 방향으로 전환한다");
    view.camera.position.copy(view.controls.target).addScaledVector(manual, 72);
    view.focus([10, 20], 45);
    assert.ok(direction().distanceTo(oblique) < 1e-12, "옵션 없는 기존 위치 집중 동작은 유지한다");
    assert.deepEqual(center, beforeCenter);
    assert.deepEqual(f.site, beforeSite);
    view.dispose(); assertReleased(f);
  });
}

for (const [name, controlsChange, controlsUpdateResult] of [
  ["change 이벤트와 true 반환", true, true],
  ["change 이벤트와 기존 undefined 반환", true, undefined],
  ["변화 없는 false 반환", false, false],
  ["이벤트 없는 undefined 반환", false, undefined],
]) {
  test(`${name}에서도 화면 맞춤과 시점 변경은 동기적으로 한 번만 그린다`, (t) => {
    const f = fixture(t, { controlsChange, controlsUpdateResult });
    let afterRender = 0;
    const view = f.create({ navigation: true, onRender: () => afterRender++ });
    assert.equal(view.renderer.renderCount, 2, "초기 resize와 전체 화면 맞춤을 각각 한 번 그린다");
    assert.equal(afterRender, 2);
    f.window.requestAnimationFrame = () => assert.fail("명시적 화면 맞춤을 비동기로 미루지 않는다");
    for (const [label, act] of [
      ["지점 화면 맞춤", () => view.fitPoints([[20, -10], [80, 20]], { maxHeight: 8 })],
      ["같은 지점 다시 맞춤", () => view.fitPoints([[20, -10], [80, 20]], { maxHeight: 8 })],
      ["위치 집중", () => view.focus([45, 12], 20)],
      ["전체 보기", () => view.fitAll()],
      ["위에서 보기", () => view.setMode("top")],
      ["사선 보기", () => view.setMode("perspective")],
    ]) {
      const beforeRender = view.renderer.renderCount, beforeCallback = afterRender;
      view.controls.panSpeed = -1;
      act();
      assert.equal(view.renderer.renderCount, beforeRender + 1, label);
      assert.equal(afterRender, beforeCallback + 1, label + "의 후속 표시도 한 번만 호출한다");
      assert.ok(Number.isFinite(view.controls.panSpeed) && view.controls.panSpeed >= 3,
        label + "은 change가 없는 경우에도 직접 렌더에서 이동 배율을 동기화한다");
    }
    const before = view.renderer.renderCount;
    view.render(); view.render();
    assert.equal(view.renderer.renderCount, before + 2, "직접 render는 촬영 등을 위해 매번 즉시 그린다");
    view.controls.events.get("change")();
    assert.equal(view.renderer.renderCount, before + 3, "마우스·키보드의 독립 change도 즉시 그린다");
    view.dispose(); assertReleased(f);
  });
}

test("화면 맞춤 중 보고한 렌더 오류는 한 번만 시도·전달하고 다음 렌더에서 회복한다", (t) => {
  const f = fixture(t), errors = [], view = f.create({ onFailure: (error) => errors.push(error) });
  const originalRender = view.renderer.render.bind(view.renderer), failure = new Error("synthetic frame failure");
  let attempts = 0, callbacks = 0;
  view.setAfterRender(() => callbacks++);
  view.renderer.render = () => { attempts++; throw failure; };
  assert.doesNotThrow(() => view.fitPoints([[20, 30]], { maxHeight: 5 }));
  assert.equal(attempts, 1, "change의 실패를 같은 orient에서 다시 시도하지 않는다");
  assert.deepEqual(errors, [failure]);
  assert.equal(callbacks, 0);
  view.renderer.render = originalRender;
  const before = view.renderer.renderCount;
  view.focus([20, 30]);
  assert.equal(view.renderer.renderCount, before + 1);
  assert.equal(callbacks, 1, "실패 후 rendering guard가 해제되어 다음 요청이 동작한다");
  view.dispose(); assertReleased(f);
});

test("후속 표시의 render 재호출과 오류 처리도 렌더를 중복하거나 잠그지 않는다", (t) => {
  const f = fixture(t), errors = [], view = f.create({ onFailure: (error) => errors.push(error) });
  let callbacks = 0;
  view.setAfterRender(() => { callbacks++; view.render(); });
  const before = view.renderer.renderCount;
  view.focus([20, 30]);
  assert.equal(view.renderer.renderCount, before + 1);
  assert.equal(callbacks, 1);
  const failure = new Error("synthetic overlay failure");
  view.setAfterRender(() => { throw failure; });
  view.fitAll();
  assert.equal(view.renderer.renderCount, before + 2);
  assert.deepEqual(errors, [failure]);
  view.setAfterRender(() => callbacks++);
  view.render();
  assert.equal(view.renderer.renderCount, before + 3);
  assert.equal(callbacks, 2);
  view.dispose(); assertReleased(f);
});

test("오류 처리기가 없으면 렌더 예외를 보존하고 다음 직접 렌더는 동기적으로 동작한다", (t) => {
  const f = fixture(t), view = f.create(), failure = new Error("synthetic uncaught frame failure");
  const originalRender = view.renderer.render.bind(view.renderer);
  let attempts = 0;
  view.renderer.render = () => { attempts++; throw failure; };
  assert.throws(() => view.focus([20, 30]), (error) => error === failure);
  assert.equal(attempts, 1);
  view.renderer.render = originalRender;
  const before = view.renderer.renderCount;
  view.render();
  assert.equal(view.renderer.renderCount, before + 1);
  view.dispose(); assertReleased(f);
});

function thumbnailCanvas(f, { encoded = new Blob(["thumbnail"], { type: "image/png" }), deferred = false,
  copyFailure, encodingFailure, contextMissing = false, encoderMissing = false } = {}) {
  const canvases = [], copies = [], encodings = [];
  f.document.createElement = name => {
    assert.equal(name, "canvas");
    const canvas = { width: 0, height: 0, getContext(type) {
      assert.equal(type, "2d");
      return contextMissing ? null : { drawImage(source, x, y, width, height) {
        if (copyFailure) throw copyFailure;
        copies.push({ source, frame: source.frame, x, y, width, height });
        canvas.frame = source.frame;
      } };
    } };
    if (!encoderMissing) canvas.toBlob = (callback, type) => {
      assert.equal(type, "image/png");
      if (encodingFailure) throw encodingFailure;
      encodings.push({ callback, frame: canvas.frame });
      if (!deferred) callback(encoded);
    };
    canvases.push(canvas);
    return canvas;
  };
  return { canvases, copies, encodings, complete: () => encodings.forEach(({ callback }) => callback(encoded)) };
}

test("시나리오 미리보기는 새 주 장면을 CCTV 덧그리기 전에 복사하고 PNG 대기 중 원본 상태를 유지한다", async t => {
  const f = fixture(t), view = f.create({ gisAppearance: true, navigation: true });
  const encoded = new Blob(["main scene"], { type: "image/png" });
  const thumbnail = thumbnailCanvas(f, { encoded, deferred: true });
  const render = view.renderer.render.bind(view.renderer);
  const before = { view: view.getViewState(), weather: structuredClone(view.getWeather()),
    near: view.camera.near, exposure: view.renderer.toneMappingExposure, controls: view.controls.enabled,
    width: view.domElement.width, height: view.domElement.height };
  let overlays = 0;
  view.renderer.render = (...args) => { render(...args); view.domElement.frame = "fresh-main"; };
  view.setAfterRender(() => { overlays++; view.domElement.frame = "cctv-overlay"; });
  view.domElement.frame = "stale-frame";
  const renders = view.renderer.renderCount;
  const pending = view.captureThumbnail();
  assert.equal(view.renderer.renderCount, renders + 1);
  assert.equal(thumbnail.copies[0].frame, "fresh-main");
  assert.equal(thumbnail.encodings[0].frame, "fresh-main");
  assert.deepEqual([thumbnail.copies[0].width, thumbnail.copies[0].height], [480, 360]);
  assert.equal(view.domElement.frame, "cctv-overlay"); assert.equal(overlays, 1);
  assert.deepEqual(view.getViewState(), before.view);
  assert.deepEqual(view.getWeather(), before.weather);
  assert.equal(view.camera.near, before.near);
  assert.equal(view.renderer.toneMappingExposure, before.exposure);
  assert.equal(view.controls.enabled, before.controls);
  assert.deepEqual([view.domElement.width, view.domElement.height], [before.width, before.height]);
  view.domElement.frame = "later-frame";
  thumbnail.complete();
  assert.equal(await pending, encoded);
  assert.deepEqual([thumbnail.canvases[0].width, thumbnail.canvases[0].height], [0, 0]);
  view.dispose(); assertReleased(f);
});

test("시나리오 미리보기는 고해상도·세로 화면의 비율을 유지하고 작은 원본을 확대하지 않는다", async t => {
  const f = fixture(t), view = f.create(), thumbnail = thumbnailCanvas(f);
  for (const [width, height, expectedWidth, expectedHeight] of [
    [3840, 2160, 640, 360], [1000, 2000, 180, 360], [320, 200, 320, 200],
  ]) {
    Object.assign(view.domElement, { width, height });
    await view.captureThumbnail();
    const copy = thumbnail.copies.at(-1);
    assert.deepEqual([copy.width, copy.height], [expectedWidth, expectedHeight]);
    assert.deepEqual([view.domElement.width, view.domElement.height], [width, height]);
  }
  view.dispose(); assertReleased(f);
});

test("미리보기 복사·인코딩 실패와 크기 제한은 명확히 거부하며 화면 후속 렌더를 유지한다", async t => {
  const f = fixture(t), failures = [], view = f.create({ onFailure: error => failures.push(error) });
  let overlays = 0;
  view.setAfterRender(() => overlays++);
  const cases = [
    [{ copyFailure: new Error("tainted canvas") }, /복사하지 못했습니다/],
    [{ encodingFailure: new Error("encoder failure") }, /PNG 인코딩에 실패했습니다/],
    [{ encoded: null }, /PNG를 만들지 못했습니다/],
    [{ encoded: new Blob([], { type: "image/png" }) }, /PNG를 만들지 못했습니다/],
    [{ encoded: new Blob(["wrong"], { type: "image/jpeg" }) }, /PNG를 만들지 못했습니다/],
    [{ encoded: new Blob([new Uint8Array(512 * 1024 + 1)], { type: "image/png" }) }, /512KiB/],
  ];
  for (const [options, message] of cases) {
    const thumbnail = thumbnailCanvas(f, options), renders = view.renderer.renderCount, previous = overlays;
    await assert.rejects(view.captureThumbnail(), message);
    assert.equal(view.renderer.renderCount, renders + 1);
    assert.equal(overlays, previous + 1);
    assert.deepEqual([thumbnail.canvases[0].width, thumbnail.canvases[0].height], [0, 0]);
    view.render(); assert.equal(overlays, previous + 2);
  }
  assert.deepEqual(failures, [], "썸네일 실패를 장면 전체의 치명적 오류로 보고하지 않는다");
  view.dispose(); assertReleased(f);
});

test("미리보기 미지원·렌더 실패·그래픽 손실·종료는 빈 이미지를 성공으로 반환하지 않는다", async t => {
  const f = fixture(t), failures = [], view = f.create({ onFailure: error => failures.push(error) });
  await assert.rejects(view.captureThumbnail(), /지원하지 않습니다/);
  for (const options of [{ contextMissing: true }, { encoderMissing: true }]) {
    const thumbnail = thumbnailCanvas(f, options), renders = view.renderer.renderCount;
    await assert.rejects(view.captureThumbnail(), /지원하지 않습니다/);
    assert.equal(view.renderer.renderCount, renders);
    assert.equal(thumbnail.canvases[0].width, 0);
  }
  const thumbnail = thumbnailCanvas(f), render = view.renderer.render.bind(view.renderer);
  const failure = new Error("synthetic thumbnail render failure");
  view.renderer.render = () => { throw failure; };
  await assert.rejects(view.captureThumbnail(), /복사하지 못했습니다/);
  assert.deepEqual(failures, [failure]); assert.equal(thumbnail.copies.length, 0);
  view.renderer.render = render;
  await view.captureThumbnail();
  let nestedCapture;
  view.setAfterRender(() => { nestedCapture = view.captureThumbnail(); });
  view.render();
  await assert.rejects(nestedCapture, /촬영할 수 없습니다/);
  view.domElement.events.get("webglcontextlost")({ preventDefault() {} });
  await assert.rejects(view.captureThumbnail(), /촬영할 수 없습니다/);
  view.dispose();
  await assert.rejects(view.captureThumbnail(), /촬영할 수 없습니다/);
  assertReleased(f);
});

test("초기 전체 화면 맞춤의 렌더 실패도 관찰 자원·구독·DOM을 정리한다", (t) => {
  const f = fixture(t, { failRenderAt: 2 });
  assert.throws(() => f.create({ navigation: true }), /render failure/);
  assertReleased(f);
  assert.equal(f.window.events.size, 0);
  assert.equal(f.document.events.size, 0);
});

const byRole = (f, role) => f.objects.filter((object) => object.userData.role === role);

for (const gisAppearance of [false, true]) {
  test(`${gisAppearance ? "통합" : "차량 시험"} 뷰는 왼쪽 이동·오른쪽 회전으로 교환하고 가운데 확대·축소를 유지한다`, (t) => {
    const f = fixture(t), mouseConstants = structuredClone(f.THREE.MOUSE);
    const view = f.create({ gisAppearance });
    assert.equal(view.controls, f.controlsList[0], "반환한 실제 관찰 controls에 연결한다");
    const swapped = { LEFT: f.THREE.MOUSE.PAN, MIDDLE: f.THREE.MOUSE.DOLLY, RIGHT: f.THREE.MOUSE.ROTATE };
    assert.deepEqual(view.controls.mouseButtons, swapped);
    view.setMode("top"); view.focus([500, 0], 22);
    view.setMode("perspective"); view.fitAll();
    if (gisAppearance) { view.setGisAppearance("data"); view.setGisAppearance("realistic"); }
    assert.deepEqual(view.controls.mouseButtons, swapped, "시점·외형 전환이 조작 설정을 되돌리지 않는다");
    assert.deepEqual(f.THREE.MOUSE, mouseConstants, "Three.js의 공용 상수는 바꾸지 않는다");
    const other = new f.OrbitControls();
    assert.deepEqual(other.mouseButtons, { LEFT: f.THREE.MOUSE.ROTATE, MIDDLE: f.THREE.MOUSE.DOLLY, RIGHT: f.THREE.MOUSE.PAN },
      "교환은 생성한 뷰 한정이며 다른 controls의 기본값을 바꾸지 않는다");
    assert.notEqual(other.mouseButtons, view.controls.mouseButtons);
    other.dispose(); view.dispose(); assertReleased(f);
  });
}

// 서로 떨어진 합성 직선 도로다. GIS 폭·중심선 소비만 검사하며 실제 도로를 재생성하지 않는다.
function markingRoad({ id, north, width }) {
  const polygons = (n, w) => [[[[0, n - w / 2], [1000, n - w / 2],
    [1000, n + w / 2], [0, n + w / 2]]]];
  const road = {
    id, source_id: `synthetic-${id}`, selected: false, points: [[0, north], [1000, north]],
    width_display: width === null ? { status: "MISSING_WIDTH", width_m: null, polygons: [] }
      : { status: "GIS_DERIVED_MIN_WIDTH", width_m: width, source_field: "width_min_m", source: "ngii1k",
        polygons: polygons(north, width) },
  };
  return road;
}

function assertReleased(f) {
  assert.ok(f.resources.length);
  for (const resource of f.resources) assert.equal(resource.disposals, 1, resource.kind + " must dispose once");
  for (const controls of f.controlsList) { assert.equal(controls.disposals, 1); assert.equal(controls.events.size, 0); }
  for (const observer of f.observers) assert.equal(observer.disconnections, 1);
  for (const canvas of f.container.children) { assert.equal(canvas.removed, true); assert.equal(canvas.events.size, 0); }
  assert.equal(f.window.events.size, 0);
  assert.equal(f.document.events.size, 0);
  assert.equal(f.container.events.size, 0);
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

test("확장 건물은 기본 외곽과 높이만 만들고 기존 교회의 상세는 유지한다", (t) => {
  const f = photoFixture(t);
  const actual = JSON.parse(readFileSync(new URL("../../gis/generated/site.json", import.meta.url), "utf8"));
  // 원래 관측 외관이 있는 건물도 확장 대상으로 표시하면 새 상세를 생성하지 않는다.
  const added = structuredClone(actual.buildings.find((building) => building.source_id === 5108));
  added.areaExpansion = true;
  f.site.buildings.push(added);
  const before = structuredClone(f.site);
  const view = f.create({ gisAppearance: true });
  const mesh = byRole(f, "gis_building").find((object) => object.userData.sourceId === 5108);
  assert.ok(mesh);
  assert.equal(mesh.userData.height_m, added.height_m);
  assert.equal(mesh.userData.roadviewReference, undefined);
  assert.equal(mesh.userData.roofReference, undefined);
  assert.ok(byRole(f, "roadview_detail").length > 0, "기존 교회 외관은 유지한다");
  view.setGisAppearance("data");
  assert.equal(mesh.visible, true);
  view.setGisAppearance("realistic");
  assert.equal(mesh.visible, true);
  assert.deepEqual(f.site, before);
  view.dispose(); assertReleased(f);
});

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
  assert.equal(byRole(f, "gis_road_marking").length, 0, "기본 합성 도로 4m에는 중앙선을 만들지 않는다");
  const edges = byRole(f, "gis_road_edge_marking");
  assert.equal(edges.length, 1, "좁은 도로에도 양쪽 흰 경계선을 만든다");
  assert.ok(edges.every((edge) => edge.visible));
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
    assert.ok(edges.every((edge) => !edge.visible), "자료 모드에서 흰 표시선을 숨긴다");
    assert.equal(view.renderer.toneMappingExposure, 1.05);
    assert.equal(view.scene.background.value, 0xecf1f2);
    assert.equal(view.scene.children.some((o) => o.userData.role === "gis_presentation_environment"), false);
    view.setGisAppearance("realistic");
    assert.equal(road.material, material);
    assert.equal(floor.visible, false);
    assert.ok(edges.every((edge) => edge.visible));
    assert.equal(byRole(f, "gis_road_marking").length, 0, "표현 전환이 좁은 도로의 중앙선을 만들지 않는다");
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

test("폭과 무관하게 중앙선 도색을 생략하고 18cm 경계선의 안쪽 배치와 전환 수명주기를 유지한다", (t) => {
  const f = fixture(t);
  const cases = [
    { id: "under-threshold", width: 5.999 },
    { id: "at-threshold", width: 6 },
    { id: "above-threshold", width: 6.001 },
    { id: "very-narrow", width: 0.6 },
    { id: "missing-width", width: null },
    { id: "narrow-source", width: 1.77 },
    { id: "other-narrow-source", width: 2.20 },
    { id: "wide-source", width: 9.69 },
  ].map((entry, index) => ({ ...entry, north: index * 30 }));
  f.site.roads = cases.map(markingRoad);
  f.site.bounds = [0, -10, 1000, 230];
  const before = structuredClone(f.site), view = f.create({ gisAppearance: true });
  const centers = byRole(f, "gis_road_marking"), edges = byRole(f, "gis_road_edge_marking");
  assert.deepEqual(centers, [], "넓은 GIS 도로에도 노란 중앙선을 생성하지 않는다");
  assert.deepEqual(edges.map((mesh) => mesh.userData.id), cases.filter((entry) => entry.width !== null).map((entry) => entry.id));
  for (const entry of cases) {
    const edge = edges.find((mesh) => mesh.userData.id === entry.id);
    if (entry.width === null) {
      assert.equal(edge, undefined, "폭 없는 도로에 선을 임의 생성하지 않는다");
      continue;
    }
    const displayWidth = entry.width, displayNorth = entry.north;
    assert.equal(edge.userData.widthM, displayWidth);
    assert.equal(edge.userData.widthStatus, "GIS_DERIVED_MIN_WIDTH");
    assert.equal(edge.material.name, "generic-worn-white-road-paint");
    assert.ok(edge.material.map, "백색선에 마모 텍스처를 연결한다");
    const boundaryData = byRole(f, "fixed_gis_context")[0].userData.roadBoundarySegments
      .find((boundary) => boundary.id === entry.id);
    const inset = Math.min(0.2, displayWidth / 4);
    for (const segment of boundaryData.segments) for (const [, north] of segment) {
      assert.ok(Math.abs(Math.abs(north - displayNorth) - displayWidth / 2) < 1e-8,
        "정확한 경계 segments는 선 두께나 안쪽 이동으로 축소하지 않는다");
    }
    for (const segment of boundaryData.paintSegments) for (const [, north] of segment) {
      assert.ok(Math.abs(Math.abs(north - displayNorth) - (displayWidth / 2 - inset)) < 1e-8,
        "paintSegments만 경계에서 20cm 안쪽으로, 아주 좁으면 폭의 1/4까지만 옮긴다");
    }
    const boundary = edge.geometry.getAttribute("position");
    assert.equal(boundary.count, 12, "고립된 직선 도로의 양측만 그리며 끝을 막는 cap은 만들지 않는다");
    for (let i = 0; i < boundary.count; i++) {
      const fromMiddle = Math.abs(boundary.getZ(i) + displayNorth);
      assert.ok(Math.abs(Math.abs(fromMiddle - (displayWidth / 2 - inset)) - 0.09) < 2e-5,
        `${entry.id}: 흰 선 폭은 18cm이며 현재 표시 면 경계의 안쪽 페인트 중심을 따른다`);
    }
  }
  const markings = [...centers, ...edges].map((object) => ({ object, geometry: object.geometry,
    material: object.material, position: object.geometry.getAttribute("position").array.slice() }));
  for (const { object } of markings) {
    assert.equal(object.visible, true);
    assert.equal(object.castShadow, false); assert.equal(object.receiveShadow, true);
    assert.equal(object.material.toneMapped, true);
  }
  for (let i = 0; i < 2; i++) {
    view.setGisAppearance("data");
    assert.ok(markings.every(({ object }) => !object.visible));
    view.setMode("top"); view.focus([500, 90], 30);
    assert.ok(markings.every(({ object }) => !object.visible), "시점 변경이 자료 모드에서 표시선을 드러내지 않는다");
    view.setGisAppearance("realistic"); view.setMode("perspective"); view.fitAll();
    assert.deepEqual(byRole(f, "gis_road_marking"), centers);
    assert.deepEqual(byRole(f, "gis_road_edge_marking"), edges);
    for (const { object, geometry, material, position } of markings) {
      assert.equal(object.visible, true); assert.equal(object.geometry, geometry); assert.equal(object.material, material);
      assert.equal(geometry.disposals, 0); assert.equal(material.disposals, 0);
      assert.deepEqual(geometry.getAttribute("position").array, position, "전환·관찰로 표시선을 다시 만들거나 이동하지 않는다");
    }
  }
  assert.deepEqual(f.site, before, "원본 GIS 폭·중심선 입력은 불변이다");
  view.dispose(); view.dispose();
  for (const { object } of markings) assert.equal(object.parent, null);
  assertReleased(f);
});

// 공유 뷰의 렌더링·페인트·배치가 모두 GIS 입력을 사용하며 시점 전환에도 면을 바꾸지 않는다.
for (const sample of [
  { name: "짧은 과대 접속부", id: "connector", width: 40,
    roads: [["left", -30, 0, 12], ["connector", 0, 8, 40], ["right", 8, 38, 14]] },
  { name: "맞닿은 연속 도로", id: "wide", width: 8,
    roads: [["narrow", -30, 0, 4], ["wide", 0, 60, 8]] },
]) {
  test(`${sample.name}를 임의로 다듬지 않고 모든 표시 모드에서 원본 GIS 면을 유지한다`, (t) => {
    const f = fixture(t);
    f.site.roads = sample.roads.map(([id, from, to, width]) => ({
      id, source_id: `synthetic-${id}`, selected: false, points: [[from, 0], [to, 0]],
      source_properties: { width_min_m: width, width_verified: false },
      width_display: { status: "GIS_DERIVED_MIN_WIDTH", width_m: width, source: "ngii1k", source_field: "width_min_m",
        polygons: [[[[from, -width / 2], [to, -width / 2], [to, width / 2],
          [from, width / 2], [from, -width / 2]]]] },
    }));
    f.site.bounds = [-30, -20, 60, 20];
    const before = structuredClone(f.site), view = f.create({ gisAppearance: true });
    const group = byRole(f, "fixed_gis_context")[0];
    const originals = byRole(f, "gis_min_width_band");
    const original = originals.find((mesh) => mesh.userData.id === sample.id);
    assert.equal(group.userData.roadJunctionAdjustments, undefined);
    assert.deepEqual(byRole(f, "gis_road_junction_band"), []);
    assert.equal(originals.length, sample.roads.length);
    assert.equal(view.getPlacementRoads(), f.site.roads);
    for (const band of originals) {
      const source = before.roads.find((road) => road.id === band.userData.id);
      assert.equal(band.userData.widthM, source.width_display.width_m);
      assert.equal(band.userData.junctionReplaced, undefined);
      assert.equal(band.visible, true);
      assert.equal(band.userData.fixed, true);
      assert.equal(band.userData.editable, false);
      const positions = band.geometry.getAttribute("position");
      const points = Array.from({ length: positions.count }, (_, index) =>
        [positions.getX(index), -positions.getZ(index)]);
      assert.deepEqual(points, source.width_display.polygons[0][0], "그린 면의 모든 좌표가 원본 GIS 면과 같다");
    }
    const boundary = group.userData.roadBoundarySegments.find((entry) => entry.id === sample.id);
    assert.equal(boundary.widthM, sample.width);
    assert.ok(boundary.segments.length > 0 && boundary.paintSegments.length > 0);
    assert.notDeepEqual(boundary.paintSegments, boundary.segments, "정확한 GIS 경계와 안쪽 페인트를 구별한다");
    assert.ok(boundary.segments.flat().some(([, north]) => Math.abs(north) === sample.width / 2),
      "접속부 원폭을 좁히지 않는다");
    assert.ok(boundary.segments.every(([a, b]) => Math.abs(a[0] - b[0]) > 1e-8),
      "접속부 가로 cap 선을 도로 경계선에 넣지 않는다");
    const edge = byRole(f, "gis_road_edge_marking").find((mesh) => mesh.userData.id === sample.id);
    const paint = edge.geometry.getAttribute("position");
    assert.equal(paint.count, boundary.paintSegments.length * 6);
    for (const [index, [a, b]] of boundary.paintSegments.entries()) {
      const start = index * 6;
      for (const [expected, first, second] of [[a, start, start + 1], [b, start + 2, start + 4]]) {
        assert.ok(Math.abs((paint.getX(first) + paint.getX(second)) / 2 - expected[0]) < 1e-5);
        assert.ok(Math.abs(-(paint.getZ(first) + paint.getZ(second)) / 2 - expected[1]) < 1e-5,
          "표시선 Mesh는 원본 GIS 면의 paintSegments를 사용한다");
        assert.ok(Math.abs(Math.hypot(paint.getX(first) - paint.getX(second),
          paint.getZ(first) - paint.getZ(second)) - 0.18) < 1e-5);
      }
    }
    const unchanged = [...originals, edge].map((object) => ({ object,
      geometry: object.geometry, material: object.material,
      positions: object.geometry.getAttribute("position").array.slice() }));
    for (let i = 0; i < 2; i++) {
      view.setGisAppearance("data");
      assert.ok(originals.every((band) => band.visible));
      assert.equal(original.material, original.originalMaterial);
      assert.equal(edge.visible, false);
      assert.equal(view.getPlacementRoads(), f.site.roads);
      view.setMode("top"); view.focus([0, 0], 20);
      assert.ok(originals.every((band) => band.visible));
      view.setGisAppearance("realistic"); view.fitAll();
      assert.ok(originals.every((band) => band.visible));
      assert.equal(edge.visible, true);
      assert.equal(view.getPlacementRoads(), f.site.roads);
      assert.deepEqual(byRole(f, "gis_road_junction_band"), []);
      for (const { object, geometry, material, positions } of unchanged) {
        assert.equal(object.geometry, geometry);
        assert.equal(object.material, material, "모드 왕복은 원본 도로·페인트 재질을 재사용한다");
        assert.equal(geometry.disposals, 0);
        assert.equal(material.disposals, 0);
        assert.deepEqual(geometry.getAttribute("position").array, positions);
      }
    }
    assert.deepEqual(f.site, before, "표시·배치 모드와 시점 전환은 원본 폭·점·출처를 바꾸지 않는다");
    view.dispose(); view.dispose();
    assert.equal(edge.parent, null);
    assertReleased(f);
  });
}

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
  for (const profile of ["church-white", "church-metal"]) {
    assert.ok(detailProfiles.has(profile), profile + " 부품이 포함되어야 한다");
  }
  for (const profile of ["site-fence", "site-paving", "site-wall"]) {
    assert.equal(detailProfiles.has(profile), false, "삭제한 교회 주변 부지 보완물은 생성하지 않는다: " + profile);
  }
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
  ["맨홀 표면 생성", { failTextureAt: 8 }],
  ["낮 조명 생성", { failTextureAt: 9 }],
  ["화면 크기 구독", { failObserve: true }],
]) {
  test(name + " 실패도 초기화된 자원과 DOM을 정리한다", (t) => {
    const f = fixture(t, options);
    assert.throws(() => f.create({ gisAppearance: true, navigation: true }), /failure/);
    assertReleased(f);
    for (const object of byRole(f, "gis_min_width_band")) {
      assert.deepEqual(object.geometry.getAttribute("uv").array, object.geometry.originalUv);
    }
  });
}

test("일부 텍스처 정리가 실패해도 다른 자원·renderer·DOM을 빠짐없이 정리한다", (t) => {
  const f = fixture(t, { failDispose: true }), view = f.create({ gisAppearance: true, navigation: true });
  assert.throws(() => view.dispose(), AggregateError);
  view.dispose(); assertReleased(f);
});

test("그림자 OFF는 시간·날씨·표시 왕복과 별도 카메라에서도 유지하고 가로등 선택은 계속 갱신한다", (t) => {
  const f = fixture(t);
  f.THREE.DirectionalLight.prototype.isDirectionalLight = true;
  f.THREE.Color.prototype.isColor = true;
  f.THREE.FogExp2 = class { constructor(color, density) { Object.assign(this, { color, density }); } };
  for (const name of ["MeshStandardMaterial", "MeshBasicMaterial"]) {
    const Base = f.THREE[name];
    f.THREE[name] = class extends Base {
      constructor(options) { super({ ...options, color: new f.THREE.Color(options.color ?? 0xffffff) }); }
    };
  }
  Object.assign(f.site.frame, { origin_lonlat: [127, 38], coordinate_quantization_m: 0.001 });
  const poles = [40, 940].map((east, index) => ({ id: `lightpole-record:${index}`, source_feature_index: index,
    source_lonlat: [127, 38], pole_kind: "가로등", point: [east, 1] }));
  const streetlightData = { kind: "GIS_LIGHTPOLES", version: 1, frame: structuredClone(f.site.frame),
    site_sha256: "a".repeat(64), position_status: "GIS_SOURCE_NO_SNAP",
    source: { path: "web/data/lightpoles.geojson", sha256: "b".repeat(64), count: poles.length }, poles };
  const view = f.create({ gisAppearance: true, timeOfDay: true, streetlightData, shadowsEnabled: false });
  const sun = f.objects.find((object) => object.isDirectionalLight);
  view.camera.position.set(40, 5, -1);
  for (const period of ["morning", "day", "evening", "night", "day"]) {
    view.setTimeOfDay(period);
    for (const mode of ["fog", "clear"]) {
      view.setWeather({ mode, strength: 0.6 });
      for (const appearance of ["data", "realistic"]) {
        view.setGisAppearance(appearance);
        const lighting = view.getLightingSnapshot().time_of_day;
        assert.equal(lighting.period, period); assert.equal(lighting.weather.mode, mode);
        assert.equal(lighting.shadow.requested_enabled, false); assert.equal(lighting.shadow.enabled, false);
        assert.equal(view.renderer.shadowMap.enabled, false); assert.equal(view.renderer.shadowMap.needsUpdate, false);
        assert.equal(sun.castShadow, false); assert.equal(sun.shadow.needsUpdate, false);
        assert.equal(sun.intensity, lighting.atmosphere.sun_intensity);
        assert.deepEqual([sun.position.x, sun.position.y, sun.position.z], lighting.shadow.sun_position_world_m);
      }
    }
  }
  view.setTimeOfDay("night");
  const active = () => f.objects.filter((object) => object.name === "gis-streetlight-pool" && object.intensity > 0);
  assert.equal(active().length, 1); assert.equal(active()[0].position.x, 40);
  const captureCamera = new f.THREE.PerspectiveCamera(50, 1, 0.1, 2000);
  captureCamera.position.set(940, 5, -1);
  const captureRenderer = { shadowMap: { enabled: false, needsUpdate: false } };
  view.scene.onBeforeRender(captureRenderer, view.scene, captureCamera);
  assert.equal(active().length, 1); assert.equal(active()[0].position.x, 940);
  assert.equal(captureRenderer.shadowMap.enabled, false); assert.equal(captureRenderer.shadowMap.needsUpdate, false);
  assert.deepEqual(view.getLightingSnapshot(captureCamera).streetlights.active_ids, ["lightpole-record:1"]);
  view.render(); assert.equal(active()[0].position.x, 40);
  view.dispose(); view.dispose(); assertReleased(f);
  assert.equal(view.renderer.shadowMap.enabled, false); assert.equal(sun.castShadow, false);
  assert.equal(sun.intensity, 2.7, "종료하면 표시·시간·날씨 적용 전 빌린 조명으로 복구한다");
});

test("잘못된 그림자 옵션은 장면 자원을 만들기 전에 거부한다", (t) => {
  const f = fixture(t);
  assert.throws(() => f.create({ shadowsEnabled: "false" }), /참 또는 거짓/);
  assert.equal(f.resources.length, 0);
});

test('날씨는 표시 전환 후 유지되고 맑음·종료 시 재질과 조명을 복구하며 GIS를 바꾸지 않는다',t=>{
  const f=fixture(t),before=structuredClone(f.site);
  // 색 변화의 GPU 품질 대신 공유 재질·기준 조명 복구와 수명주기를 검사한다.
  Object.assign(f.THREE.Color.prototype,{isColor:true,
    lerp(color,amount){this.value=this.value+(color.value-this.value)*amount;return this;},
    multiplyScalar(amount){this.value*=amount;return this;}});
  f.THREE.DirectionalLight.prototype.isDirectionalLight=true;
  f.THREE.FogExp2=class {constructor(color,density){Object.assign(this,{color,density});}};
  for(const name of ['MeshStandardMaterial','MeshBasicMaterial']) {
    const Base=f.THREE[name];
    f.THREE[name]=class extends Base {constructor(options){super({...options,color:new f.THREE.Color(options.color??0xffffff)});}};
  }
  const view=f.create({gisAppearance:true});
  const background=view.scene.background,sun=f.objects.find(o=>o.isDirectionalLight),intensity=sun.intensity;
  const road=byRole(f,'gis_min_width_band')[0],material=road.material,color=material.color.clone(),roughness=material.roughness;
  const coordinates=road.geometry.getAttribute('position').array.slice();
  const resources=f.resources.length;
  view.setWeather({mode:'rain',strength:.8,phase_s:3});
  assert.equal(view.getWeather().mode,'rain');assert.ok(sun.intensity<intensity);assert.ok(material.roughness<roughness);
  assert.ok(f.resources.length>resources,'도로 날씨는 별도 표시 면을 만들고 원래 GIS 자산은 유지한다');
  const weatherResources=f.resources.length;
  view.setWeather({mode:'rain',strength:.8,phase_s:4});
  assert.equal(f.resources.length,weatherResources,'강수 입자 위상은 도로 도형을 다시 만들지 않는다');
  assert.ok(view.scene.fog.density>0);
  const surface=byRole(f,'weather_road_surface').find(o=>o.parent);
  const shader=()=>({uniforms:{},vertexShader:'#include <common>\n#include <begin_vertex>',
    fragmentShader:'#include <common>\n#include <color_fragment>\n#include <roughnessmap_fragment>\n#include <normal_fragment_maps>'});
  const displayShader=shader(),captureShader=shader();
  surface.material[0].onBeforeCompile(displayShader);surface.material[0].onBeforeCompile(captureShader);
  assert.equal(surface.geometry.groups.reduce((sum,group)=>sum+group.count,0),
    surface.geometry.getAttribute('position').count,'장면 훅이 렌더마다 가시 날씨 범위를 준비한다');
  assert.equal(displayShader.uniforms.weatherSurfacePhase,captureShader.uniforms.weatherSurfacePhase);
  const phaseFog=view.scene.fog,phaseSun=sun.intensity,phaseGeometry=surface.geometry;
  const rendered=view.renderer.renderCount;
  const frameKinds=[];
  view.setAfterRender(frame=>frameKinds.push(frame.weatherPhaseOnly));
  view.setWeatherPhase(4.15,{renderFrame:false});
  assert.equal(view.getWeather().phase_s,4.15);assert.equal(view.renderer.renderCount,rendered);
  assert.deepEqual(frameKinds,[]);
  assert.equal(captureShader.uniforms.weatherSurfacePhase.value,4.15,'촬영 renderer도 같은 위상을 사용한다');
  view.setWeatherPhase(4.2);
  assert.equal(view.renderer.renderCount,rendered+1);
  assert.deepEqual(frameKinds,[true],'위상 렌더도 CCTV 후속 렌더를 호출하고 배치 생략을 알린다');
  view.render();
  assert.deepEqual(frameKinds,[true,false],'일반 렌더에서는 카메라·이름표를 다시 배치한다');
  assert.equal(displayShader.uniforms.weatherSurfacePhase.value,4.2);
  assert.equal(f.resources.length,weatherResources);assert.equal(surface.geometry,phaseGeometry);
  assert.equal(view.scene.fog,phaseFog);assert.equal(sun.intensity,phaseSun,'위상 변경은 조명을 재적용하지 않는다');
  for(const phase of [-1,NaN,Infinity,'4'])assert.throws(()=>view.setWeatherPhase(phase));
  assert.equal(view.getWeather().phase_s,4.2);
  assert.equal(displayShader.uniforms.weatherSurfacePhase.value,4.2);
  const applied=view.getWeather(),density=view.scene.fog.density;
  const BaseGeometry=f.THREE.BufferGeometry;
  f.THREE.BufferGeometry=class {constructor(){throw new Error('surface allocation failure');}};
  assert.throws(()=>view.setWeather({mode:'snow',strength:1}),/surface allocation failure/);
  f.THREE.BufferGeometry=BaseGeometry;
  assert.equal(view.getWeather(),applied);assert.equal(view.scene.fog.density,density);
  assert.ok(byRole(f,'weather_road_surface').filter(o=>o.parent).every(o=>o.userData.mode==='rain'));
  const current=view.scene.fog;
  assert.throws(()=>view.setWeather({mode:'storm'}),/날씨/);assert.equal(view.scene.fog,current);
  view.setGisAppearance('data');assert.equal(view.getWeather().mode,'rain');assert.ok(view.scene.fog.density>0);
  view.setWeather({mode:'clear'});assert.equal(view.scene.background.value,0xecf1f2);
  const clearRenders=view.renderer.renderCount;view.setWeatherPhase(12);
  assert.equal(view.getWeather().phase_s,0);assert.equal(view.renderer.renderCount,clearRenders);
  assert.equal(sun.intensity,2.7);assert.equal(view.scene.fog,undefined);
  view.setGisAppearance('realistic');
  assert.equal(sun.intensity,intensity);assert.equal(road.material,material);
  assert.equal(road.material.color.value,color.value);assert.equal(road.material.roughness,roughness);
  view.setWeather({mode:'fog',strength:1});view.setWeather({mode:'clear'});
  assert.equal(view.scene.background.value,background.value);assert.equal(sun.intensity,intensity);
  assert.deepEqual(road.geometry.getAttribute('position').array,coordinates);assert.deepEqual(f.site,before);
  view.setWeather({mode:'snow',strength:.7});view.dispose();view.dispose();assertReleased(f);
  assert.throws(()=>view.setWeather({mode:'clear'}),/3D 화면 준비/);
  assert.throws(()=>view.setWeatherPhase(0),/3D 화면 준비/);
});
