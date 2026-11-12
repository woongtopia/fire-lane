import test from "node:test";
import assert from "node:assert/strict";
import { TIME_PERIODS, describeTimeOfDay, sunDirection, shadowFocus, createTimeOfDayLighting } from "./time-of-day.js";

// Tests state, world coordinates and resource ownership; browser evidence verifies rendered appearance.
function fixture() {
  const resources = [];
  class Vector3 {
    constructor(x = 0, y = 0, z = 0) { this.set(x, y, z); }
    set(x, y, z) { Object.assign(this, { x, y, z }); return this; }
    copy(other) { return this.set(other.x, other.y, other.z); }
    clone() { return new Vector3(this.x, this.y, this.z); }
  }
  class Color {
    constructor(value) { this.value = value; }
    set(value) { this.value = value; return this; }
    clone() { return new Color(this.value); }
    copy(other) { return this.set(other.value); }
    multiplyScalar(scale) { this.value *= scale; return this; }
    lerp(other, alpha) { this.value += (other.value - this.value) * alpha; return this; }
    getHex() { return Math.round(this.value); }
  }
  class Object3D {
    constructor() { this.children = []; this.position = new Vector3(); this.userData = {}; }
    add(child) { child.removeFromParent(); child.parent = this; this.children.push(child); }
    removeFromParent() {
      if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
      this.parent = null;
    }
    traverse(fn) { fn(this); for (const child of this.children) child.traverse(fn); }
    updateMatrixWorld() {}
  }
  function newShadow() {
    const shadow = { disposeCount: 0, autoUpdate: true, needsUpdate: false,
      mapSize: { set(x, y) { Object.assign(this, { x, y }); } },
      camera: { updateProjectionMatrix() {} },
      clone() { return newShadow(); }, dispose() { this.disposeCount++; } };
    resources.push(shadow); return shadow;
  }
  const scene = new Object3D(), sun = new Object3D(), hemi = new Object3D(), marker = new Object3D();
  scene.background = new Color("original background");
  Object.assign(sun, { color: new Color("original sun"), intensity: 1.7, target: new Object3D(),
    castShadow: false, shadow: newShadow() });
  sun.position.set(-30, 70, 20);
  Object.assign(hemi, { isHemisphereLight: true, color: new Color("original sky"),
    groundColor: new Color("original ground"), intensity: 1.1 });
  marker.castShadow = false;
  for (const object of [sun, hemi, marker]) scene.add(object);
  const renderer = { toneMappingExposure: 0.85,
    shadowMap: { enabled: false, type: "original type", autoUpdate: true, needsUpdate: false } };
  const THREE = { Vector3, Color, Object3D, PCFSoftShadowMap: "pcf soft" };
  const options = { scene, sun, renderer, bounds: [-500, -500, 500, 500], maxHeight: 110 };
  const camera = (position, direction) => ({
    getWorldPosition(out) { return out.set(...position); }, getWorldDirection(out) { return out.set(...direction); },
  });
  return { THREE, options, resources, hemi, marker, camera };
}

function visualState(input) {
  const { scene, renderer, sun } = input.options;
  return { background: scene.background, exposure: renderer.toneMappingExposure,
    rendererShadow: { ...renderer.shadowMap }, sunPosition: { ...sun.position },
    sunShadow: sun.shadow, sunTarget: sun.target, sunIntensity: sun.intensity,
    sunColor: sun.color.value, sunCastShadow: sun.castShadow,
    hemi: [input.hemi.color.value, input.hemi.groundColor.value, input.hemi.intensity],
    children: [...scene.children], markerCastShadow: input.marker.castShadow };
}

test("four immutable presets describe illustrative sun directions and night lamp activation", () => {
  assert.deepEqual(TIME_PERIODS, ["morning", "day", "evening", "night"]);
  for (const period of TIME_PERIODS) {
    const value = describeTimeOfDay({ period });
    assert.equal(value.source_kind, "SIMULATION"); assert.equal(value.is_measured, false);
    assert.equal(value.basis, "ILLUSTRATIVE_PRESET_NOT_ASTRONOMICAL");
    assert.ok(Object.isFrozen(value) && Object.isFrozen(value.shadow) && Object.isFrozen(value.sun));
    const direction = sunDirection(value.sun.azimuth_deg, value.sun.elevation_deg);
    assert.ok(Math.abs(Math.hypot(...direction) - 1) < 1e-12);
    assert.equal(direction[1] > 0, period !== "night");
    assert.equal(value.streetlights_enabled, period === "evening" || period === "night");
  }
  assert.ok(sunDirection(describeTimeOfDay({ period: "morning" }).sun.azimuth_deg, 20)[0] > 0);
  assert.ok(sunDirection(describeTimeOfDay({ period: "evening" }).sun.azimuth_deg, 12)[0] < 0);
  assert.deepEqual(sunDirection(0, 0), [0, 0, -1]);
  assert.throws(() => describeTimeOfDay({ period: "toString" }), /시간대/);
  assert.throws(() => sunDirection(0, NaN), /태양/);
});

test("shadow focus follows visible ground with bounded horizontal range and texel snapping", () => {
  const bounds = [-300, -300, 300, 300];
  assert.deepEqual(shadowFocus({ position: [0, 80, 0], direction: [0, -1, 0], bounds }), [0, 0]);
  const angled = shadowFocus({ position: [0, 50, 0], direction: [0.5, -0.5, -Math.sqrt(0.5)], bounds });
  assert.ok(Math.abs(angled[0] - 50) < 0.035 && Math.abs(angled[1] - 70.71) < 0.035);
  const horizontal = shadowFocus({ position: [0, 4, 0], direction: [0, 0, -1], bounds });
  assert.ok(Math.abs(horizontal[1] - 160) < 0.035);
  assert.deepEqual(shadowFocus({ position: [500, 50, -500], direction: [0, -1, 0], bounds: [0, 0, 1, 1] }), [1, 1]);
  assert.throws(() => shadowFocus({ position: [0, NaN, 0], direction: [0, -1, 0], bounds }), /관찰/);
});

test("time switches share one owned shadow and restore every borrowed scene setting", () => {
  const input = fixture(), before = visualState(input), controller = createTimeOfDayLighting(input.THREE, input.options);
  const { renderer, sun } = input.options;
  for (const period of [...TIME_PERIODS, "morning", "day"]) {
    const value = controller.set({ period });
    assert.equal(renderer.shadowMap.enabled, true);
    assert.equal(renderer.shadowMap.type, input.THREE.PCFSoftShadowMap);
    assert.equal(renderer.shadowMap.autoUpdate, false);
    assert.equal(sun.intensity, value.sun.intensity);
    assert.equal(sun.castShadow, period !== "night");
    assert.equal(input.hemi.intensity, value.sky.intensity);
    assert.equal(input.marker.castShadow, false);
    assert.equal(sun.shadow, input.resources[1]);
    assert.equal(sun.shadow.mapSize.x, 2048);
    assert.equal(input.resources.length, 2);
  }
  controller.restore(); assert.deepEqual(visualState(input), before);
  controller.set("night"); controller.dispose(); controller.dispose();
  assert.deepEqual(visualState(input), before);
  assert.equal(input.resources[0].disposeCount, 0); assert.equal(input.resources[1].disposeCount, 1);
  assert.throws(() => controller.set("day"), /정리된/);
});

test("explicit shadows off preserves illumination across time, weather and capture renderers", () => {
  const enabled = fixture(), disabled = fixture();
  disabled.options.renderer.shadowMap.enabled = true;
  disabled.options.sun.castShadow = true;
  const before = visualState(disabled);
  const control = createTimeOfDayLighting(enabled.THREE, enabled.options);
  const controller = createTimeOfDayLighting(disabled.THREE, { ...disabled.options, shadowsEnabled: false });
  const camera = disabled.camera([20, 4, -60], [0, -0.2, -Math.sqrt(0.96)]);
  for (const period of [...TIME_PERIODS, "day"]) for (const mode of ["clear", "rain", "fog"]) {
    const weather = { mode, strength: mode === "clear" ? 0 : 0.6 };
    control.set(period, { weather }); controller.set(period, { weather });
    control.prepare(camera); controller.prepare(camera);
    assert.deepEqual(controller.finishWeather(), control.finishWeather());
    const original = control.snapshot(camera), actual = controller.snapshot(camera);
    assert.equal(actual.shadow.requested_enabled, false);
    assert.equal(actual.shadow.enabled, false);
    assert.deepEqual({ ...actual, shadow: null }, { ...original, shadow: null });
    assert.deepEqual({ ...actual.shadow, enabled: null, requested_enabled: null },
      { ...original.shadow, enabled: null, requested_enabled: null });
    const { sun, renderer } = disabled.options;
    assert.deepEqual({ ...sun.position }, { ...enabled.options.sun.position },
      "sun direction/position is retained without a shadow map");
    assert.equal(sun.intensity, enabled.options.sun.intensity);
    assert.equal(sun.color.value, enabled.options.sun.color.value);
    assert.deepEqual([disabled.hemi.color.value, disabled.hemi.groundColor.value, disabled.hemi.intensity],
      [enabled.hemi.color.value, enabled.hemi.groundColor.value, enabled.hemi.intensity]);
    assert.equal(renderer.shadowMap.enabled, false); assert.equal(renderer.shadowMap.needsUpdate, false);
    assert.equal(sun.castShadow, false); assert.equal(sun.shadow.needsUpdate, false);
    controller.invalidateShadows(); assert.equal(sun.shadow.needsUpdate, false);
    const captureRenderer = { shadowMap: { enabled: true, needsUpdate: true } };
    const prepared = controller.prepare(camera, captureRenderer);
    assert.equal(prepared.enabled, false); assert.equal(captureRenderer.shadowMap.enabled, false);
    assert.equal(captureRenderer.shadowMap.needsUpdate, false); assert.equal(sun.castShadow, false);
  }
  controller.restore(); assert.deepEqual(visualState(disabled), before);
  controller.set("morning"); controller.dispose(); controller.dispose();
  assert.deepEqual(visualState(disabled), before);
  assert.equal(disabled.resources[0].disposeCount, 0); assert.equal(disabled.resources[1].disposeCount, 1);
  control.dispose();
});

test("CCTV and main cameras use deterministic local shadows, refreshed after placement edits", () => {
  const input = fixture(), controller = createTimeOfDayLighting(input.THREE, input.options);
  const { sun, renderer } = input.options;
  controller.set("morning", { weather: { mode: "rain", strength: 0.8 } });
  const main = input.camera([80, 90, -20], [0, -1, 0]);
  const cctv = input.camera([-40, 4, -140], [0, -0.1, -Math.sqrt(0.99)]);
  const first = controller.prepare(main);
  assert.deepEqual(first, controller.snapshot(main).shadow);
  assert.equal(controller.snapshot(main).weather.strength, 0.8); assert.equal(first.radius, 2);
  assert.equal(sun.intensity, describeTimeOfDay({ period: "morning" }).sun.intensity, "weather dims sun later only once");
  const preview = { shadowMap: { enabled: true, needsUpdate: false } };
  const second = controller.prepare(cctv, preview);
  assert.notDeepEqual(second.focus_m, first.focus_m);
  assert.deepEqual(second, controller.snapshot(cctv).shadow);
  assert.deepEqual([sun.position.x, sun.position.y, sun.position.z], second.sun_position_world_m);
  assert.equal(preview.shadowMap.needsUpdate, true);
  assert.ok(second.camera.far > Math.hypot(sun.position.x - sun.target.position.x,
    sun.position.y, sun.position.z - sun.target.position.z));
  sun.shadow.needsUpdate = false; renderer.shadowMap.needsUpdate = false;
  controller.prepare(cctv);
  assert.equal(sun.shadow.needsUpdate, true); assert.equal(renderer.shadowMap.needsUpdate, true);
  const beforeMask = visualState(input);
  assert.equal(controller.prepare(main, { shadowMap: { enabled: false } }), undefined);
  assert.deepEqual(visualState(input), beforeMask, "binary-mask pass must leave lighting untouched");
  controller.dispose();
});

test("render preparation skips atmosphere colors while capture snapshots retain full weather metadata", () => {
  const input = fixture(), controller = createTimeOfDayLighting(input.THREE, input.options);
  controller.set("evening", { weather: { mode: "rain", strength: 0.7 } });
  const camera = input.camera([20, 4, -60], [0, -0.2, -Math.sqrt(0.96)]);
  const before = controller.snapshot(camera), OriginalColor = input.THREE.Color;
  let allocatedColors = 0;
  input.THREE.Color = class extends OriginalColor {
    constructor(...args) { super(...args); allocatedColors += 1; }
  };
  for (let index = 0; index < 20; index += 1) {
    assert.deepEqual(controller.prepare(camera), before.shadow);
    assert.equal(input.options.sun.shadow.needsUpdate, true, "every render still refreshes dynamic object shadows");
  }
  assert.equal(allocatedColors, 0, "rendering no longer builds unused sky/weather metadata colors");
  assert.deepEqual(controller.snapshot(camera), before);
  assert.equal(allocatedColors, 2, "explicit capture metadata still evaluates the same atmosphere");
  controller.dispose();
});

test("invalid inputs and initial attachment failure preserve the scene and can be retried", () => {
  for (const change of [{ bounds: [1, 0, -1, 0] }, { maxHeight: NaN }, { shadowsEnabled: "false" },
    { bounds: [-Number.MAX_VALUE, 0, Number.MAX_VALUE, 1] }]) {
    const input = fixture(), before = visualState(input);
    assert.throws(() => createTimeOfDayLighting(input.THREE, { ...input.options, ...change }));
    assert.deepEqual(visualState(input), before); assert.equal(input.resources.length, 1);
  }
  const input = fixture(), before = visualState(input), controller = createTimeOfDayLighting(input.THREE, input.options);
  const originalAdd = input.options.scene.add;
  input.options.scene.add = function (child) { originalAdd.call(this, child); throw new Error("attach failed"); };
  assert.throws(() => controller.set("day"), /attach failed/);
  assert.deepEqual(visualState(input), before);
  input.options.scene.add = originalAdd;
  controller.set("evening");
  const active = visualState(input);
  for (const action of [() => controller.set("invalid"), () => controller.set("day", { weather: { mode: "rain", strength: NaN } })]) {
    assert.throws(action); assert.deepEqual(visualState(input), active);
  }
  controller.dispose(); assert.deepEqual(visualState(input), before);
});

test("explicit restore permits a new appearance baseline without restoring stale settings", () => {
  const input = fixture(), controller = createTimeOfDayLighting(input.THREE, input.options);
  controller.set("morning"); controller.restore();
  input.options.sun.intensity = 5.5; input.options.renderer.toneMappingExposure = 1.3;
  const newBaseline = visualState(input);
  controller.set("night"); controller.dispose();
  assert.deepEqual(visualState(input), newBaseline);
});

test("weather tint follows time without compounding or brightening night into daylight", () => {
  const input = fixture(), controller = createTimeOfDayLighting(input.THREE, input.options);
  const { scene, sun } = input.options;
  for (const mode of ["overcast", "rain", "snow", "fog"]) {
    for (const period of TIME_PERIODS) {
      controller.set(period, { weather: { mode, strength: 1 } });
      scene.fog = { color: new input.THREE.Color(0xffffff), density: 0.01 };
      const originalSun = sun.intensity, first = controller.finishWeather();
      assert.deepEqual(controller.finishWeather(), first);
      assert.equal(scene.background.getHex(), first.background_color);
      assert.equal(scene.fog.color.getHex(), first.fog_color);
      assert.equal(scene.fog.density, 0.01, "weather retains control of fog density");
      assert.equal(sun.intensity, originalSun, "finishWeather must not double-dim light intensity");
      assert.deepEqual(controller.snapshot().atmosphere, first);
      if (period === "night") {
        assert.equal(first.sun_intensity, 0);
        assert.ok(first.background_color < 0x100000);
      }
    }
  }
  controller.set("night", { weather: { mode: "clear" } });
  assert.equal(controller.finishWeather().background_color, describeTimeOfDay({ period: "night" }).sky.background_color);
  controller.dispose();
});
