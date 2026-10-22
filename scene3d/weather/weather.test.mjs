import assert from "node:assert/strict";
import test from "node:test";
import { WEATHER_MODES, describeWeather, createSceneWeather, drawWeatherPrecipitation } from "./weather.js";
import { SURFACE_PARAMETERS } from "./surface-spec.js";

function fixture() {
  class Color {
    constructor(hex) {
      this.isColor = true;
      if (hex instanceof Color) this.copy(hex);
      else { this.r = ((hex >> 16) & 255) / 255; this.g = ((hex >> 8) & 255) / 255; this.b = (hex & 255) / 255; }
    }
    copy(other) { this.r = other.r; this.g = other.g; this.b = other.b; return this; }
    clone() { return new Color(this); }
    lerp(other, amount) { for (const c of ["r", "g", "b"]) this[c] += (other[c] - this[c]) * amount; return this; }
    multiplyScalar(amount) { for (const c of ["r", "g", "b"]) this[c] *= amount; return this; }
  }
  class FogExp2 { constructor(color, density) { this.color = color; this.density = density; } }
  const material = { color: new Color(0xdddddd), roughness: 0.98, needsUpdate: false, map: { original: true } };
  const buildingMaterial = { color: new Color(0xaa9988), roughness: 0.8 };
  const sun = { isDirectionalLight: true, intensity: 3.15, color: new Color(0xfff1df) };
  const sky = { isHemisphereLight: true, intensity: 1.25, color: new Color(0xe9f1ff), groundColor: new Color(0xb5a994) };
  const objects = [sun, sky,
    { isMesh: true, userData: { role: "gis_min_width_band" }, material },
    { isMesh: true, userData: { role: "gis_road_junction_band" }, material: [material] },
    { isMesh: true, userData: { role: "gis_building" }, material: buildingMaterial },
  ];
  const scene = { background: new Color(0xe6edf1), fog: { original: true }, traverse: (visit) => objects.forEach(visit) };
  return { THREE: { Color, FogExp2 }, scene, material, buildingMaterial, sun, sky };
}

function recordingContext({ failStroke = false } = {}) {
  const context = {
    commands: [], saved: [], globalAlpha: 0.72, globalCompositeOperation: "multiply", lineWidth: 9,
    strokeStyle: "old stroke", fillStyle: "old fill", lineCap: "butt",
    save() {
      this.saved.push(Object.fromEntries(["globalAlpha", "globalCompositeOperation", "lineWidth", "strokeStyle", "fillStyle", "lineCap"].map((key) => [key, this[key]])));
    },
    restore() { Object.assign(this, this.saved.pop()); },
    beginPath() { this.commands.push(["begin"]); },
    moveTo(...values) { this.commands.push(["move", ...values]); },
    lineTo(...values) { this.commands.push(["line", ...values]); },
    arc(...values) { this.commands.push(["arc", ...values]); },
    stroke() {
      if (failStroke) throw new Error("synthetic canvas failure");
      this.commands.push(["stroke", this.globalAlpha, this.lineWidth]);
    },
    fill() { this.commands.push(["fill", this.globalAlpha]); },
  };
  return context;
}

test("weather metadata records visual assumptions and canonicalizes inactive phase", () => {
  const clear = describeWeather();
  assert.equal(clear.mode, "clear");
  assert.equal(clear.strength, 0);
  assert.equal(clear.phase_s, 0);
  assert.deepEqual(clear, describeWeather({ mode: "clear", strength: 1, phase_s: 18 }));
  assert.equal(clear.source_kind, "SIMULATION");
  assert.equal(clear.is_measured, false);
  assert.equal(clear.basis, "ARBITRARY_VISUAL_PRESET_NOT_MEASURED");
  assert.equal(clear.mask_semantics, "GEOMETRIC_VISIBLE_ROAD_WEATHER_ATTENUATION_IGNORED");
  assert.ok(Object.isFrozen(clear) && Object.isFrozen(clear.preset));
  for (const mode of Object.values(WEATHER_MODES)) {
    const state = describeWeather({ mode, phase_s: 12.25 });
    assert.equal(state.phase_s, ["rain", "snow"].includes(mode) ? 12.25 : 0);
    assert.deepEqual(JSON.parse(JSON.stringify(state)), state);
  }
  assert.equal(describeWeather({ mode: "rain", strength: 0, phase_s: 12 }).phase_s, 0);
});

test("invalid weather values are rejected, including unknown modes and nonfinite numeric input", () => {
  for (const value of [{ mode: "storm" }, { strength: -0.1 }, { strength: 1.1 }, { strength: NaN },
    { strength: "0.5" }, { phase_s: Infinity }, { phase_s: -1 }]) assert.throws(() => describeWeather(value));
});

test("surface capture settings keep seeded locations and distinguish intensity from physical depth", () => {
  const rainLow = describeWeather({ mode: "rain", strength: 0.1 });
  const rainHigh = describeWeather({ mode: "rain", strength: 1 });
  const snow = describeWeather({ mode: "snow", strength: 0.7 });
  assert.equal(rainLow.revision, "synthetic-weather-v2");
  assert.equal(rainLow.surface.revision, "road-surface-weather-v2");
  assert.equal(rainLow.surface.puddles.animation, "WEATHER_PHASE_S");
  assert.equal(snow.surface.snow.appearance, "LOW_VISUAL_BANKS_WITH_MELTED_EDGES");
  assert.equal(rainLow.surface.seed, rainHigh.surface.seed);
  assert.equal(rainLow.surface.parameters, SURFACE_PARAMETERS);
  assert.equal(rainHigh.surface.parameters, rainLow.surface.parameters);
  assert.equal(rainLow.surface.puddles.strength, 0.1);
  assert.equal(rainHigh.surface.puddles.strength, 1);
  assert.equal(rainHigh.surface.snow.strength, 0);
  assert.equal(snow.surface.snow.strength, 0.7);
  assert.equal(snow.surface.puddles.strength, 0);
  assert.equal(snow.surface.mask_semantics, "UNDERLYING_GEOMETRIC_ROAD");
  for (const state of [rainLow, rainHigh, snow, describeWeather()]) {
    for (const key of ["changes_gis_geometry", "models_drainage", "models_snow_depth"]) {
      assert.equal(state.surface[key], false);
    }
    for (const object of [state.surface, state.surface.parameters, state.surface.snow, state.surface.puddles]) {
      assert.ok(Object.isFrozen(object));
    }
    assert.deepEqual(JSON.parse(JSON.stringify(state)), state);
  }
  assert.throws(() => { snow.surface.parameters.puddle_spacing_m = 1; }, TypeError);
  const inactive = describeWeather({ mode: "snow", strength: 0, phase_s: 8 });
  assert.equal(inactive.surface.snow.strength, 0);
  assert.equal(inactive.surface.puddles.strength, 0);
});

test("rain modifies shared road materials once and restores scene/material/light references exactly", () => {
  const f = fixture(), weather = createSceneWeather(f.THREE, f);
  const original = { background: f.scene.background, fog: f.scene.fog, color: f.material.color,
    colorValue: f.material.color.clone(), map: f.material.map,
    sunColor: f.sun.color.clone(), skyColor: f.sky.color.clone(), groundColor: f.sky.groundColor.clone(),
    buildingColor: f.buildingMaterial.color.clone() };
  const rain = weather.set({ mode: "rain", strength: 1 });
  assert.equal(f.material.color.r, original.colorValue.r * (1 - rain.preset.road_darkening));
  assert.equal(f.material.roughness, rain.preset.road_roughness);
  assert.deepEqual(f.buildingMaterial.color, original.buildingColor);
  assert.equal(f.material.needsUpdate, false);
  assert.equal(f.scene.fog.density, rain.preset.fog_density_per_m);
  assert.ok(f.sun.intensity < 3.15);
  weather.restore();
  weather.restore();
  assert.equal(f.scene.background, original.background);
  assert.equal(f.scene.fog, original.fog);
  assert.equal(f.material.color, original.color);
  assert.deepEqual(f.material.color, original.colorValue);
  assert.equal(f.material.map, original.map);
  assert.equal(f.material.roughness, 0.98);
  assert.deepEqual(f.sun.color, original.sunColor);
  assert.deepEqual(f.sky.color, original.skyColor);
  assert.deepEqual(f.sky.groundColor, original.groundColor);
  assert.equal(f.sun.intensity, 3.15);
  assert.equal(f.sky.intensity, 1.25);
});

test("repeated settings do not accumulate and invalid input preserves current weather", () => {
  const f = fixture(), weather = createSceneWeather(f.THREE, f);
  weather.set({ mode: "rain" });
  const first = f.material.color.clone(), intensity = f.sun.intensity;
  for (let i = 0; i < 8; i++) weather.set({ mode: "rain" });
  assert.deepEqual(f.material.color, first);
  assert.equal(f.sun.intensity, intensity);
  const fog = f.scene.fog;
  assert.throws(() => weather.set({ mode: "rain", strength: Infinity }));
  assert.equal(f.scene.fog, fog);
  weather.set({ mode: "clear" });
  assert.equal(f.material.roughness, 0.98);
  assert.equal(f.sun.intensity, 3.15);
});

test("appearance can restore, replace materials/daylight, and rebase weather without stale restoration", () => {
  const f = fixture(), weather = createSceneWeather(f.THREE, f);
  weather.set({ mode: "snow" });
  weather.restore();
  const appearanceBackground = new f.THREE.Color(0x123456);
  f.scene.background = appearanceBackground;
  f.material.color.copy(new f.THREE.Color(0x778899));
  const appearanceColor = f.material.color.clone();
  f.sun.intensity = 2;
  weather.set({ mode: "fog" });
  weather.dispose();
  weather.dispose();
  assert.equal(f.scene.background, appearanceBackground);
  assert.deepEqual(f.material.color, appearanceColor);
  assert.equal(f.sun.intensity, 2);
  assert.throws(() => weather.set({ mode: "rain" }), /종료/);
});

test("zero strength leaves the original scene untouched in all modes", () => {
  for (const mode of Object.values(WEATHER_MODES)) {
    const f = fixture(), weather = createSceneWeather(f.THREE, f);
    const background = f.scene.background, fog = f.scene.fog, color = f.material.color.clone();
    weather.set({ mode, strength: 0 });
    assert.equal(f.scene.background, background);
    assert.equal(f.scene.fog, fog);
    assert.deepEqual(f.material.color, color);
    assert.equal(f.material.roughness, 0.98);
    assert.equal(f.sun.intensity, 3.15);
  }
});

test("failed atmospheric application restores preceding mutations", () => {
  const f = fixture(), background = f.scene.background, fog = f.scene.fog;
  f.THREE.FogExp2 = class { constructor() { throw new Error("synthetic fog failure"); } };
  const weather = createSceneWeather(f.THREE, f);
  assert.throws(() => weather.set({ mode: "rain" }), /synthetic fog failure/);
  assert.equal(f.scene.background, background);
  assert.equal(f.scene.fog, fog);
  assert.equal(f.material.roughness, 0.98);
  assert.equal(f.sun.intensity, 3.15);
});

test("failed weather replacement preserves the active rain and its original clear baseline", () => {
  const f = fixture(), background = f.scene.background, fog = f.scene.fog;
  const weather = createSceneWeather(f.THREE, f);
  const state = weather.set({ mode: "rain", strength: 0.7, phase_s: 4.25 });
  const before = {
    background: f.scene.background, fog: f.scene.fog, material: f.material,
    roadColor: f.material.color.clone(), roughness: f.material.roughness,
    sunColor: f.sun.color.clone(), sunIntensity: f.sun.intensity,
    skyColor: f.sky.color.clone(), skyIntensity: f.sky.intensity,
  };
  const BaseFog = f.THREE.FogExp2;
  let attempts = 0;
  f.THREE.FogExp2 = class extends BaseFog {
    constructor(...args) {
      if (++attempts === 1) throw new Error("synthetic replacement fog failure");
      super(...args);
    }
  };
  assert.throws(() => weather.set({ mode: "fog", strength: 0.9 }), /synthetic replacement fog failure/);
  assert.equal(attempts, 1, "rollback reuses the previous fog and never re-applies a possibly failing preset");
  assert.equal(f.scene.background, before.background);
  assert.equal(f.scene.fog, before.fog);
  assert.equal(f.material, before.material);
  assert.deepEqual(f.material.color, before.roadColor);
  assert.equal(f.material.roughness, before.roughness);
  assert.deepEqual(f.sun.color, before.sunColor);
  assert.equal(f.sun.intensity, before.sunIntensity);
  assert.deepEqual(f.sky.color, before.skyColor);
  assert.equal(f.sky.intensity, before.skyIntensity);
  assert.deepEqual(state, describeWeather({ mode: "rain", strength: 0.7, phase_s: 4.25 }));
  assert.ok(Object.isFrozen(state));
  weather.set({ mode: "clear" });
  assert.equal(f.scene.background, background);
  assert.equal(f.scene.fog, fog);
  assert.equal(f.material.roughness, 0.98);
  assert.equal(f.sun.intensity, 3.15);
});

test("weather replacement preserves the primary error and reports rollback failures", () => {
  const f = fixture(), weather = createSceneWeather(f.THREE, f);
  weather.set({ mode: "rain" });
  const rainFog = f.scene.fog, copy = f.sun.color.copy;
  let copies = 0;
  f.sun.color.copy = function (value) {
    if (++copies === 2) throw new Error("synthetic rollback copy failure");
    return copy.call(this, value);
  };
  f.THREE.FogExp2 = class { constructor() { throw new Error("synthetic replacement failure"); } };
  assert.throws(() => weather.set({ mode: "snow" }), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.cause.message, /synthetic replacement failure/);
    assert.match(error.errors[1].errors[0].message, /synthetic rollback copy failure/);
    return true;
  });
  assert.equal(f.scene.fog, rainFog, "remaining rollback actions still run");
  weather.dispose();
  assert.equal(f.material.roughness, 0.98);
  assert.equal(f.sun.intensity, 3.15);
});

test("precipitation is repeatable, changes with phase, stays translucent, and restores canvas state", () => {
  for (const mode of ["rain", "snow"]) {
    const first = recordingContext(), second = recordingContext(), later = recordingContext();
    const state = describeWeather({ mode, strength: 0.7, phase_s: 3.25 });
    const count = drawWeatherPrecipitation(first, 1920, 1080, state);
    drawWeatherPrecipitation(second, 1920, 1080, state);
    drawWeatherPrecipitation(later, 1920, 1080, { ...state, phase_s: 3.3 });
    assert.equal(count, state.preset.precipitation_count);
    assert.deepEqual(first.commands, second.commands);
    assert.notDeepEqual(first.commands, later.commands);
    const strokes = first.commands.filter(([kind]) => kind === "stroke" || kind === "fill");
    assert.equal(strokes.length, count);
    assert.ok(strokes.every(([, alpha]) => alpha > 0 && alpha < 1));
    assert.equal(first.globalAlpha, 0.72);
    assert.equal(first.globalCompositeOperation, "multiply");
    assert.equal(first.lineWidth, 9);
    assert.equal(first.fillStyle, "old fill");
    assert.equal(first.saved.length, 0);
  }
});

test("preview and capture share normalized rain positions without clearing the underlying RGB", () => {
  const full = recordingContext(), preview = recordingContext(), state = { mode: "rain", phase_s: 7 };
  drawWeatherPrecipitation(full, 1920, 1080, state);
  drawWeatherPrecipitation(preview, 480, 270, state);
  const positions = (ctx) => ctx.commands.filter(([kind]) => ["move", "line"].includes(kind));
  assert.deepEqual(positions(full).map(([kind, x, y]) => [kind, x / 4, y / 4]), positions(preview));
  assert.ok(!full.commands.some(([kind]) => kind === "clear"));
  for (const mode of ["clear", "fog", "overcast"]) {
    const ctx = recordingContext();
    assert.equal(drawWeatherPrecipitation(ctx, 1920, 1080, { mode }), 0);
    assert.deepEqual(ctx.commands, []);
  }
});

test("precipitation failure restores canvas state and invalid dimensions fail before drawing", () => {
  const ctx = recordingContext({ failStroke: true });
  assert.throws(() => drawWeatherPrecipitation(ctx, 1920, 1080, { mode: "rain" }), /synthetic canvas failure/);
  assert.equal(ctx.globalAlpha, 0.72);
  assert.equal(ctx.globalCompositeOperation, "multiply");
  assert.equal(ctx.saved.length, 0);
  assert.throws(() => drawWeatherPrecipitation(ctx, 0, 1080, { mode: "rain" }));
});
