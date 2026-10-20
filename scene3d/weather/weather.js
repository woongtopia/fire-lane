/* Reproducible visual weather presets. No measured weather, road friction or AI verdicts. */
import { describeRoadSurface } from "./surface-spec.js";

export const WEATHER_MODES = Object.freeze({
  CLEAR: "clear", OVERCAST: "overcast", RAIN: "rain", SNOW: "snow", FOG: "fog",
});
export const WEATHER_REVISION = "synthetic-weather-v2";
const MODES = new Set(Object.values(WEATHER_MODES));
const SEED = 82917;
const ROAD_ROLES = new Set([
  "gis_min_width_band", "gis_road_junction_band", "gis_road_marking", "gis_road_edge_marking",
]);

/** Canonical capture condition. Clear/static modes do not retain an irrelevant animation phase. */
export function describeWeather({ mode = "clear", strength = 0.5, phase_s = 0 } = {}) {
  if (!MODES.has(mode)) throw new TypeError("날씨 종류가 올바르지 않습니다.");
  if (!Number.isFinite(strength) || strength < 0 || strength > 1) {
    throw new RangeError("날씨 강도는 0부터 1 사이의 유한한 수여야 합니다.");
  }
  if (!Number.isFinite(phase_s) || phase_s < 0) {
    throw new RangeError("날씨 재생 시간은 0 이상의 유한한 수여야 합니다.");
  }
  const active = mode !== "clear" && strength > 0;
  const precipitation = active && ["rain", "snow"].includes(mode);
  const amount = mode === "clear" ? 0 : strength;
  const profile = {
    clear: { tint: 0xe6edf1, fog: 0, sun: 0, sky: 0 },
    overcast: { tint: 0xa9b4bf, fog: 0.0015, sun: 0.72, sky: 0.08 },
    rain: { tint: 0x738493, fog: 0.006, sun: 0.8, sky: 0.22 },
    snow: { tint: 0xc3cdd5, fog: 0.007, sun: 0.66, sky: -0.04 },
    fog: { tint: 0xbac5ce, fog: 0.018, sun: 0.62, sky: 0.06 },
  }[mode];
  const preset = Object.freeze({
    fog_density_per_m: profile.fog * amount,
    background_tint: profile.tint,
    sun_intensity_scale: 1 - profile.sun * amount,
    sky_intensity_scale: 1 - profile.sky * amount,
    road_darkening: mode === "rain" ? 0.34 * amount : 0,
    // Base-road tint complements the separately rendered edge-first surface layer.
    road_snow_tint: mode === "snow" ? 0.14 * amount : 0,
    road_roughness: mode === "rain" && active ? 0.98 - 0.64 * amount : null,
    precipitation_count: precipitation
      ? Math.round(mode === "rain" ? 100 + 340 * amount : 60 + 160 * amount) : 0,
    precipitation_max_alpha: precipitation ? (mode === "rain" ? 0.44 : 0.68) : 0,
  });
  return Object.freeze({
    schema: "firelane.virtual-weather.v1", revision: WEATHER_REVISION,
    source_kind: "SIMULATION", is_mock: true, is_measured: false,
    basis: "ARBITRARY_VISUAL_PRESET_NOT_MEASURED",
    mode, strength: amount, phase_s: precipitation ? phase_s : 0, seed: SEED, preset,
    surface: describeRoadSurface(mode, amount),
    // Atmosphere and surface layers affect RGB, not the underlying geometric road label.
    mask_semantics: "GEOMETRIC_VISIBLE_ROAD_WEATHER_ATTENUATION_IGNORED",
  });
}

/**
 * Changes only atmosphere/light and existing road materials, once per setting change.
 * Call restore() before replacing appearance materials/daylight, then set(state) to
 * rebase on that appearance. No renderer loop, GPU resources or external assets are owned.
 */
export function createSceneWeather(THREE, { scene }) {
  if (typeof scene?.traverse !== "function") throw new TypeError("날씨를 적용할 장면이 필요합니다.");
  let previous = null, disposed = false;

  const lightValues = (light) => ({
    intensity: light.intensity, color: light.color.clone(),
    ...(light.groundColor ? { groundColor: light.groundColor.clone() } : {}),
  });
  const materialValues = (material) => ({
    ...(material.color ? { color: material.color.clone() } : {}),
    ...(Number.isFinite(material.roughness) ? { roughness: material.roughness } : {}),
  });

  function restoreSnapshot(saved) {
    const errors = [];
    const attempt = (action) => { try { action(); } catch (error) { errors.push(error); } };
    attempt(() => { scene.background = saved.background; scene.fog = saved.fog; });
    for (const [light, original] of saved.lights) attempt(() => {
      light.intensity = original.intensity;
      light.color.copy(original.color);
      if (original.groundColor) light.groundColor.copy(original.groundColor);
    });
    for (const [material, original] of saved.materials) attempt(() => {
      if (original.color) material.color.copy(original.color);
      if (original.roughness !== undefined) material.roughness = original.roughness;
    });
    if (errors.length) throw new AggregateError(errors, "날씨 장면 복원에 실패했습니다.");
  }

  function restore() {
    if (!previous) return;
    const saved = previous;
    previous = null;
    restoreSnapshot(saved);
  }

  function set(input) {
    if (disposed) throw new Error("종료된 날씨 설정을 다시 사용할 수 없습니다.");
    // Invalid input never removes or modifies the currently active setting.
    const state = describeWeather(input);
    const previousBaseline = previous;
    // Keep the actual applied values/references as well as the clear baseline.
    // If a new preset fails, rollback does not need to construct the old fog again.
    const active = previous ? {
      background: scene.background, fog: scene.fog,
      lights: new Map([...previous.lights.keys()].map((light) => [light, lightValues(light)])),
      materials: new Map([...previous.materials.keys()].map((material) => [material, materialValues(material)])),
    } : null;
    try {
      restore();
      if (state.strength === 0) return state;
      previous = { background: scene.background, fog: scene.fog, lights: new Map(), materials: new Map() };
      const { preset, strength, mode } = state;
      scene.traverse((object) => {
        if (object.isDirectionalLight || object.isHemisphereLight || object.isAmbientLight) {
          previous.lights.set(object, lightValues(object));
          object.intensity *= object.isDirectionalLight ? preset.sun_intensity_scale : preset.sky_intensity_scale;
          object.color.lerp(new THREE.Color(0xdce7f0), 0.35 * strength);
        }
        if (object.isMesh && ROAD_ROLES.has(object.userData?.role) && object.material) {
          for (const material of [].concat(object.material)) {
            if (previous.materials.has(material)) continue;
            previous.materials.set(material, materialValues(material));
            if (material.color) {
              if (preset.road_darkening) material.color.multiplyScalar(1 - preset.road_darkening);
              if (preset.road_snow_tint) material.color.lerp(new THREE.Color(0xdce5ea), preset.road_snow_tint);
            }
            if (mode === "rain" && Number.isFinite(material.roughness)) {
              material.roughness = Math.min(material.roughness, preset.road_roughness);
            }
          }
        }
      });
      const tint = new THREE.Color(preset.background_tint);
      scene.background = previous.background?.isColor
        ? previous.background.clone().lerp(tint, strength) : tint;
      scene.fog = new THREE.FogExp2(scene.background.clone(), preset.fog_density_per_m);
      return state;
    } catch (error) {
      const errors = [error];
      try { restore(); } catch (restoreError) { errors.push(restoreError); }
      if (active) {
        try { restoreSnapshot(active); } catch (restoreError) { errors.push(restoreError); }
        previous = previousBaseline;
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, `${error.message} · 이전 날씨 복원에도 실패했습니다.`, { cause: error });
      }
      throw error;
    }
  }

  function dispose() {
    if (disposed) return;
    restore();
    disposed = true;
  }

  return { set, restore, dispose };
}

function random(index, channel) {
  let value = Math.imul(index + 1, 374761393) ^ Math.imul(channel + SEED, 668265263);
  value = Math.imul(value ^ (value >>> 13), 1274126177);
  return ((value ^ (value >>> 16)) >>> 0) / 4294967296;
}
function fraction(value) { return value - Math.floor(value); }

/**
 * Draw after RGB, before lens dirt. The caller clears an overlay canvas, if needed.
 * Screen-space precipitation is deliberately inexpensive and is not a 3D occlusion
 * or physical weather model. Same phase/seed/settings produce the same normalized
 * frame at preview and capture sizes; canvas state is restored even after errors.
 */
export function drawWeatherPrecipitation(context, width, height, input) {
  const state = describeWeather(input);
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    throw new RangeError("날씨 화면 크기는 0보다 커야 합니다.");
  }
  const { precipitation_count: count, precipitation_max_alpha: alpha } = state.preset;
  if (!count) return 0;
  const t = state.phase_s;
  context.save();
  try {
    context.globalCompositeOperation = "source-over";
    context.strokeStyle = "rgb(205, 224, 240)";
    context.fillStyle = "rgb(240, 246, 250)";
    context.lineCap = "round";
    for (let index = 0; index < count; index++) {
      const depth = random(index, 3), speed = state.mode === "rain" ? 0.65 + depth * 0.5 : 0.055 + depth * 0.075;
      const drift = state.mode === "rain" ? -0.065 * t : 0.012 * t + Math.sin(t * 0.7 + index) * 0.008;
      const x = fraction(random(index, 1) + drift) * width;
      const y = (fraction(random(index, 2) + t * speed) * 1.06 - 0.03) * height;
      context.globalAlpha = alpha * (0.4 + depth * 0.6);
      context.beginPath();
      if (state.mode === "rain") {
        const length = (0.012 + depth * 0.014) * height;
        context.lineWidth = Math.max(0.35, (0.65 + depth) * height / 1080);
        context.moveTo(x, y);
        context.lineTo(x - length * 0.2, y + length);
        context.stroke();
      } else {
        const radius = Math.max(0.4, (1.4 + depth * 2.5) * height / 1080);
        context.arc(x, y, radius, 0, Math.PI * 2);
        context.fill();
      }
    }
    return count;
  } finally { context.restore(); }
}
