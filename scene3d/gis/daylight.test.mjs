import test from "node:test";
import assert from "node:assert/strict";
import { configureGisDaylight } from "./daylight.js";

// GPU 화질 검사가 아닌 상태·소유권·그림자 비활성화용 합성 시험이다.
function fixture({ failAt, disposalFailure, hemisphere = true } = {}) {
  const resources = [];
  const step = (name) => { if (name === failAt) throw new Error(name); };
  class Vector3 {
    constructor(x = 0, y = 0, z = 0) { this.set(x, y, z); }
    set(x, y, z) { Object.assign(this, { x, y, z }); return this; }
    clone() { return new Vector3(this.x, this.y, this.z); }
    copy(other) { return this.set(other.x, other.y, other.z); }
    normalize() { const n = Math.hypot(this.x, this.y, this.z); return this.set(this.x / n, this.y / n, this.z / n); }
    addScaledVector(other, n) { return this.set(this.x + other.x * n, this.y + other.y * n, this.z + other.z * n); }
  }
  class Color {
    constructor(value) { this.value = value; }
    clone() { return new Color(this.value); }
    copy(other) { this.value = other.value; return this; }
    set(value) { this.value = value; return this; }
  }
  class Object3D {
    constructor() { this.children = []; this.position = new Vector3(); this.userData = {}; }
    add(...children) { for (const child of children) { child.parent?.remove(child); child.parent = this; this.children.push(child); } }
    remove(child) { this.children = this.children.filter((item) => item !== child); child.parent = null; }
    traverse(fn) { fn(this); this.children.forEach((child) => child.traverse(fn)); }
    clear() { for (const child of [...this.children]) this.remove(child); }
  }
  class Resource {
    constructor(kind) { step(kind); this.kind = kind; this.disposeCount = 0; resources.push(this); }
    dispose() { this.disposeCount++; if (this.kind === disposalFailure) throw new Error("dispose " + this.kind); }
  }
  class DataTexture extends Resource {
    constructor(pixels, width, height, format) {
      super("texture"); Object.assign(this, { pixels, width, height, format });
      this.repeat = { set(x, y) { Object.assign(this, { x, y }); } };
    }
  }
  class PlaneGeometry extends Resource {
    constructor(width, height) { super("geometry"); Object.assign(this, { width, height }); }
    rotateX(angle) { this.rotationX = angle; }
  }
  class MeshStandardMaterial extends Resource {
    constructor(options) { super("material"); Object.assign(this, options); }
  }
  class Mesh extends Object3D {
    constructor(geometry, material) { super(); Object.assign(this, { geometry, material, castShadow: false, receiveShadow: false }); }
  }
  class HemisphereLight extends Object3D {
    constructor(sky, ground, intensity) {
      super(); Object.assign(this, { isHemisphereLight: true, color: new Color(sky), groundColor: new Color(ground), intensity });
    }
  }
  const THREE = { Vector3, Color, Object3D, Group: Object3D, DataTexture, PlaneGeometry, MeshStandardMaterial,
    Mesh, HemisphereLight, ACESFilmicToneMapping: "aces", RGBAFormat: "rgba",
    RepeatWrapping: "repeat", SRGBColorSpace: "srgb", LinearFilter: "linear", LinearMipmapLinearFilter: "mipmap-linear" };
  const scene = new Object3D();
  scene.background = new Color("original");
  const sun = new Object3D();
  const borrowedShadow = Object.freeze({
    map: Object.freeze({ dispose() { assert.fail("기존 그림자맵을 해제했다"); } }),
    clone() { assert.fail("그림자 자원을 복제했다"); },
    dispose() { assert.fail("기존 그림자 객체를 해제했다"); },
  });
  Object.assign(sun, { color: new Color("sun"), intensity: 1.4, target: new Object3D(),
    castShadow: false, shadow: borrowedShadow });
  sun.position.set(40, 80, 30);
  scene.add(sun);
  const hemi = new HemisphereLight("sky", "earth", 1.2);
  if (hemisphere) scene.add(hemi);
  const marker = new Object3D();
  marker.castShadow = false;
  scene.add(marker);
  if (failAt === "scene.add") {
    const add = scene.add.bind(scene);
    scene.add = (...children) => { add(...children); step("scene.add"); };
  }
  const renderer = {
    toneMapping: "original-tone", toneMappingExposure: 0.8,
    shadowMap: { enabled: false, type: "old", autoUpdate: false, needsUpdate: false },
    capabilities: { getMaxAnisotropy: () => 16 },
    render() { assert.fail("helper가 직접 렌더했다"); },
    setViewport() { assert.fail("helper가 공유 viewport를 바꿨다"); },
  };
  const options = { renderer, scene, sun, bounds: [-80, -20, 140, 70], maxHeight: 40 };
  return { THREE, options, resources, marker, hemi, borrowedShadow };
}

function state(input) {
  const { renderer, scene, sun } = input.options;
  return { toneMapping: renderer.toneMapping, exposure: renderer.toneMappingExposure,
    shadowMap: { ...renderer.shadowMap }, background: scene.background, sunShadow: sun.shadow,
    position: { ...sun.position }, target: sun.target, intensity: sun.intensity, color: sun.color.value,
    castShadow: sun.castShadow, children: [...scene.children],
    hemi: [input.hemi.color.value, input.hemi.groundColor.value, input.hemi.intensity] };
}

test("공유 화면 설정과 태양은 적용 후 그대로 복원하며 빌린 자원을 해제하지 않는다", () => {
  const input = fixture(), before = state(input), bounds = [...input.options.bounds];
  const cleanup = configureGisDaylight(input.THREE, input.options);
  const { renderer, scene, sun } = input.options;
  assert.equal(renderer.toneMapping, "aces");
  assert.equal(renderer.shadowMap.enabled, false);
  assert.equal(sun.castShadow, false);
  assert.equal(input.marker.castShadow, false);
  assert.equal(sun.shadow, input.borrowedShadow);
  assert.deepEqual(input.resources.map((resource) => resource.kind), ["texture", "geometry", "material"]);
  assert.deepEqual(input.options.bounds, bounds);
  const group = scene.children.at(-1), ground = group.children.find((child) => child.material);
  assert.equal(ground.receiveShadow, false);
  assert.equal(ground.castShadow, false);
  assert.ok(ground.position.y < 0);
  assert.ok(ground.geometry.width >= 1200);
  assert.equal(ground.material.map.anisotropy, 4);
  assert.equal(ground.material.map.minFilter, "mipmap-linear");
  assert.equal(ground.material.map.generateMipmaps, true);
  assert.equal(sun.target.parent, group);
  cleanup(); cleanup();
  assert.deepEqual(state(input), before);
  assert.ok(input.resources.every((resource) => resource.disposeCount === 1));
});

test("기존 그림자가 켜져 있어도 낮 조명에서는 끄고 정리 뒤 이전 상태를 복원한다", () => {
  for (const [bounds, maxHeight] of [[[-80, -20, 140, 70], 40], [[0, 0, 1, 800], 160], [[3, 7, 3, 7], 0]]) {
    for (const enabled of [false, true]) {
      const input = fixture();
      Object.assign(input.options, { bounds, maxHeight });
      const { renderer, sun } = input.options;
      Object.assign(renderer.shadowMap, { enabled, autoUpdate: true, needsUpdate: true });
      sun.castShadow = enabled;
      const before = state(input);
      const cleanup = configureGisDaylight(input.THREE, input.options);
      assert.equal(renderer.shadowMap.enabled, false);
      assert.equal(sun.castShadow, false);
      assert.equal(sun.shadow, input.borrowedShadow);
      assert.deepEqual(renderer.shadowMap, { ...before.shadowMap, enabled: false });
      assert.ok(Object.values(sun.position).every(Number.isFinite));
      const dx = sun.position.x - sun.target.position.x, dy = sun.position.y - sun.target.position.y;
      const dz = sun.position.z - sun.target.position.z;
      assert.ok(dy > 0);
      assert.ok(Math.abs(dx / dy + 0.55) < 1e-12);
      assert.ok(Math.abs(dz / dy - 0.4) < 1e-12);
      assert.deepEqual(input.resources.map((resource) => resource.kind), ["texture", "geometry", "material"]);
      cleanup();
      assert.deepEqual(state(input), before);
    }
  }
});

test("표현용 바닥은 실제 객체보다 먼저 그리며 깊이를 가리지 않고 크기·높이·실제 재질을 보존한다", () => {
  for (const span of [220, 2811.811, 8000]) {
    const input = fixture();
    input.options.bounds = [0, 0, span, 70];
    const road = input.marker;
    road.renderOrder = 0;
    road.material = { depthWrite: true, depthTest: true };
    road.position.y = 0.005;
    const before = { material: { ...road.material }, y: road.position.y, order: road.renderOrder };
    const cleanup = configureGisDaylight(input.THREE, input.options);
    const ground = input.options.scene.children.at(-1).children.find((child) => child.material);
    assert.ok(ground.renderOrder < road.renderOrder);
    assert.equal(ground.material.depthWrite, false);
    assert.equal(ground.position.y, -0.06);
    assert.equal(ground.geometry.width, Math.max(1200, span * 6));
    assert.equal(ground.geometry.height, ground.geometry.width);
    assert.equal(ground.geometry.rotationX, -Math.PI / 2);
    assert.deepEqual({ material: road.material, y: road.position.y, order: road.renderOrder }, before);
    cleanup();
    assert.deepEqual({ material: road.material, y: road.position.y, order: road.renderOrder }, before);
    assert.ok(input.resources.every((resource) => resource.disposeCount === 1));
  }
});

test("잘못된 bounds/높이는 자원 생성이나 환경 변경 전에 거부한다", () => {
  const cases = [{ bounds: [] }, { bounds: [0, 0, NaN, 1] }, { bounds: [2, 0, 1, 3] },
    { bounds: [-Number.MAX_VALUE, 0, Number.MAX_VALUE, 1] }, { maxHeight: -1 }, { maxHeight: Infinity }];
  for (const change of cases) {
    const input = fixture(), before = state(input);
    Object.assign(input.options, change);
    assert.throws(() => configureGisDaylight(input.THREE, input.options), /GIS 낮 조명/);
    assert.deepEqual(state(input), before);
    assert.equal(input.resources.length, 0);
  }
});

test("생성 도중 또는 scene에 붙인 직후 실패해도 이전 상태와 모든 생성 자원을 회수한다", () => {
  for (const failAt of ["texture", "geometry", "material", "scene.add"]) {
    const input = fixture({ failAt }), before = state(input);
    assert.throws(() => configureGisDaylight(input.THREE, input.options), new RegExp(failAt));
    assert.deepEqual(state(input), before);
    assert.ok(input.resources.every((resource) => resource.disposeCount === 1));
  }
});

test("일부 자원 해제 실패 뒤에도 나머지 자원을 정리하고 상태를 복원한다", () => {
  const input = fixture({ disposalFailure: "texture" }), before = state(input);
  const cleanup = configureGisDaylight(input.THREE, input.options);
  assert.throws(cleanup, (error) => error instanceof AggregateError && /dispose texture/.test(error.errors[0].message));
  assert.deepEqual(state(input), before);
  assert.ok(input.resources.every((resource) => resource.disposeCount === 1));
  cleanup();
});

test("하늘 조명이 없으면 소유 그룹에만 추가하고 생성 입자는 재실행에도 동일하다", () => {
  const first = fixture({ hemisphere: false }), before = state(first);
  const cleanup = configureGisDaylight(first.THREE, first.options);
  assert.equal(first.options.scene.children.at(-1).children.filter((child) => child.isHemisphereLight).length, 1);
  const pixels = [...first.resources.find((resource) => resource.kind === "texture").pixels];
  cleanup();
  assert.deepEqual(state(first), before);
  const second = fixture(), cleanupSecond = configureGisDaylight(second.THREE, second.options);
  assert.deepEqual([...second.resources.find((resource) => resource.kind === "texture").pixels], pixels);
  cleanupSecond();
});
