/* Four reproducible visual lighting presets, not an astronomical or measured illuminance model. */
import { describeWeather } from "../weather/weather.js";
export const TIME_OF_DAY_REVISION = "illustrative-day-cycle-v1";
export const TIME_PERIODS = Object.freeze(["morning", "day", "evening", "night"]);
const SHADOW = Object.freeze({ map_size: 2048, half_extent_m: 70,
  bias: -0.0002, normal_bias: 0.025, radius: 2 });
const PRESETS = Object.freeze({
  morning: { azimuth: 100, elevation: 20, sunColor: 0xffd3a5, sun: 2.3,
    background: 0xbccfdf, sky: 0xd4def2, ground: 0xb29b87, ambient: 0.85, exposure: 1, lamps: false, weatherTint: 0.65 },
  day: { azimuth: 145, elevation: 62, sunColor: 0xfff1df, sun: 3.15,
    background: 0xe6edf1, sky: 0xe9f1ff, ground: 0xb5a994, ambient: 1.25, exposure: 1, lamps: false, weatherTint: 1 },
  evening: { azimuth: 260, elevation: 12, sunColor: 0xffb477, sun: 1.65,
    background: 0xb67e72, sky: 0xa7a6c5, ground: 0x776466, ambient: 0.55, exposure: 1, lamps: true, weatherTint: 0.26 },
  night: { azimuth: 0, elevation: -18, sunColor: 0x9cb4dd, sun: 0,
    background: 0x070d1b, sky: 0x9ba8c9, ground: 0x50505d, ambient: 0.30, exposure: 1, lamps: true, weatherTint: 0.015 },
});

export function describeTimeOfDay({ period = "day" } = {}) {
  const preset = PRESETS[period];
  if (!Object.hasOwn(PRESETS, period)) throw new TypeError("시간대가 올바르지 않습니다.");
  return Object.freeze({
    schema: "firelane.time-of-day.v1", revision: TIME_OF_DAY_REVISION, period,
    source_kind: "SIMULATION", is_measured: false, basis: "ILLUSTRATIVE_PRESET_NOT_ASTRONOMICAL",
    sun: Object.freeze({ azimuth_deg: preset.azimuth, elevation_deg: preset.elevation,
      color: preset.sunColor, intensity: preset.sun }),
    sky: Object.freeze({ background_color: preset.background, color: preset.sky,
      ground_color: preset.ground, intensity: preset.ambient, weather_tint_scale: preset.weatherTint }),
    exposure: preset.exposure, streetlights_enabled: preset.lamps, shadow: SHADOW,
  });
}

/** East/up/-north unit vector from north-clockwise azimuth and horizon-relative elevation. */
export function sunDirection(azimuthDeg, elevationDeg) {
  if (![azimuthDeg, elevationDeg].every(Number.isFinite) || elevationDeg < -90 || elevationDeg > 90) {
    throw new RangeError("태양 방향이 유효하지 않습니다.");
  }
  const azimuth = azimuthDeg * Math.PI / 180, elevation = elevationDeg * Math.PI / 180;
  return [Math.sin(azimuth) * Math.cos(elevation), Math.sin(elevation), -Math.cos(azimuth) * Math.cos(elevation)];
}

function validateBounds(bounds) {
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)
      || bounds[0] > bounds[2] || bounds[1] > bounds[3]
      || !Number.isFinite(bounds[2] - bounds[0]) || !Number.isFinite(bounds[3] - bounds[1])) {
    throw new TypeError("조명 장면 범위가 유효하지 않습니다.");
  }
}

/** Focus on the viewed ground; near-horizontal cameras use a bounded forward distance. */
export function shadowFocus({ position, direction, bounds, halfExtent = SHADOW.half_extent_m }) {
  validateBounds(bounds);
  if (![position, direction].every((value) => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite))
      || !Number.isFinite(halfExtent) || halfExtent <= 0) throw new TypeError("그림자 관찰 시점이 유효하지 않습니다.");
  const horizontal = Math.hypot(direction[0], direction[2]);
  const groundT = direction[1] < -1e-6 && position[1] >= 0 ? -position[1] / direction[1] : Infinity;
  const forwardT = horizontal > 1e-8 ? Math.min(groundT, 160 / horizontal) : 0;
  const snap = 2 * halfExtent / SHADOW.map_size;
  const east = Math.max(bounds[0], Math.min(bounds[2], position[0] + direction[0] * forwardT));
  const north = Math.max(bounds[1], Math.min(bounds[3], -position[2] - direction[2] * forwardT));
  return [Math.max(bounds[0], Math.min(bounds[2], Math.round(east / snap) * snap)) || 0,
    Math.max(bounds[1], Math.min(bounds[3], Math.round(north / snap) * snap)) || 0];
}

function describeShadow(time, focus, maxHeight, weather, shadowsEnabled = true) {
  const strength = weather?.mode && weather.mode !== "clear" ? weather.strength ?? 0 : 0;
  if (!Number.isFinite(strength) || strength < 0 || strength > 1) throw new RangeError("그림자 날씨 강도가 유효하지 않습니다.");
  const distance = 300 + maxHeight * 2, direction = sunDirection(time.sun.azimuth_deg, time.sun.elevation_deg);
  const position = [focus[0] + direction[0] * distance, direction[1] * distance, -focus[1] + direction[2] * distance];
  // PCFSoftShadowMap ignores radius. Weather reduces direct/ambient contrast instead of claiming blur.
  return Object.freeze({ ...time.shadow, requested_enabled: shadowsEnabled,
    enabled: shadowsEnabled && time.sun.intensity > 0,
    focus_m: Object.freeze(focus.slice()), sun_position_world_m: Object.freeze(position),
    camera: Object.freeze({ left: -time.shadow.half_extent_m, right: time.shadow.half_extent_m,
      bottom: -time.shadow.half_extent_m, top: time.shadow.half_extent_m + Math.min(maxHeight, 120),
      near: 0.5, far: distance + maxHeight + 220 }),
  });
}

/**
 * Applies a time baseline before weather.set(). Owns a copy of the sun shadow and its target;
 * Caller owns caster/receiver flags. Every on-demand render refreshes an enabled shadow, including edits.
 * prepare keeps the sun pose when shadows are globally disabled; default-on skips mask renderers.
 */
export function createTimeOfDayLighting(THREE, { scene, renderer, sun, bounds, maxHeight = 0,
  shadowsEnabled = true }) {
  validateBounds(bounds);
  if (!Number.isFinite(maxHeight) || !Number.isFinite(300 + maxHeight * 3 + 220)
      || maxHeight < 0 || typeof shadowsEnabled !== "boolean" || !sun?.shadow?.clone || !renderer?.shadowMap) {
    throw new TypeError("시간대 조명에 태양과 그림자 설정이 필요합니다.");
  }
  const target = new THREE.Object3D();
  target.name = "시간대 태양 목표점";
  target.userData = { role: "time_of_day_sun_target", illustrative: true };
  const ownedShadow = sun.shadow.clone();
  ownedShadow.mapSize.set(SHADOW.map_size, SHADOW.map_size);
  ownedShadow.autoUpdate = false;
  let baseline = null, disposed = false, state = describeTimeOfDay(), weatherState = describeWeather({ mode: "clear" });

  const capture = () => {
    const hemispheres = [];
    scene.traverse((object) => {
      if (object.isHemisphereLight) hemispheres.push({ object, color: object.color.clone(),
        groundColor: object.groundColor.clone(), intensity: object.intensity });
    });
    return { background: scene.background, exposure: renderer.toneMappingExposure,
      shadowEnabled: renderer.shadowMap.enabled, shadowType: renderer.shadowMap.type,
      shadowAutoUpdate: renderer.shadowMap.autoUpdate, shadowNeedsUpdate: renderer.shadowMap.needsUpdate,
      sunColor: sun.color.clone(), sunIntensity: sun.intensity, sunPosition: sun.position.clone(),
      sunTarget: sun.target, sunCastShadow: sun.castShadow, sunShadow: sun.shadow, hemispheres };
  };
  function restoreValues(saved) {
    scene.background = saved.background;
    renderer.toneMappingExposure = saved.exposure;
    Object.assign(renderer.shadowMap, { enabled: saved.shadowEnabled, type: saved.shadowType,
      autoUpdate: saved.shadowAutoUpdate, needsUpdate: saved.shadowNeedsUpdate });
    sun.color.copy(saved.sunColor); sun.intensity = saved.sunIntensity; sun.position.copy(saved.sunPosition);
    sun.target = saved.sunTarget; sun.castShadow = saved.sunCastShadow; sun.shadow = saved.sunShadow;
    for (const savedLight of saved.hemispheres) {
      savedLight.object.color.copy(savedLight.color); savedLight.object.groundColor.copy(savedLight.groundColor);
      savedLight.object.intensity = savedLight.intensity;
    }
  }
  function restore() {
    if (!baseline) return;
    const saved = baseline; baseline = null;
    target.removeFromParent();
    restoreValues(saved);
  }
  function focusFor(camera) {
    if (!camera) return [bounds[0] + (bounds[2] - bounds[0]) / 2, bounds[1] + (bounds[3] - bounds[1]) / 2];
    const position = camera.getWorldPosition(new THREE.Vector3()), direction = camera.getWorldDirection(new THREE.Vector3());
    return shadowFocus({ position: [position.x, position.y, position.z], direction: [direction.x, direction.y, direction.z], bounds });
  }
  function atmosphere() {
    const background = new THREE.Color(state.sky.background_color);
    if (weatherState.strength > 0) {
      const tint = new THREE.Color(weatherState.preset.background_tint).multiplyScalar(state.sky.weather_tint_scale);
      background.lerp(tint, weatherState.strength);
    }
    return { background, values: Object.freeze({
      background_color: background.getHex(), fog_color: weatherState.strength > 0 ? background.getHex() : null,
      fog_density_per_m: weatherState.preset.fog_density_per_m,
      sun_intensity: state.sun.intensity * weatherState.preset.sun_intensity_scale,
      sky_intensity: state.sky.intensity * weatherState.preset.sky_intensity_scale,
      exposure: state.exposure,
    }) };
  }
  function snapshot(camera) {
    return Object.freeze({ ...state, shadow: describeShadow(state, focusFor(camera), maxHeight, weatherState, shadowsEnabled),
      weather: Object.freeze({ mode: weatherState.mode, strength: weatherState.strength }),
      atmosphere: atmosphere().values,
      weather_coupling: "TIME_BASELINE_THEN_WEATHER" });
  }
  // Call after weather.set(). Fog density is owned by weather; only the tint is corrected here.
  function finishWeather() {
    if (disposed || !baseline) return;
    const current = atmosphere();
    scene.background = current.background;
    if (weatherState.strength > 0 && scene.fog?.color) scene.fog.color.copy(current.background);
    return current.values;
  }
  function prepare(camera, activeRenderer = renderer) {
    if (disposed || !baseline || (shadowsEnabled && activeRenderer.shadowMap?.enabled === false)) return;
    // Rendering needs only the shadow pose. Full atmosphere/capture metadata is computed on request.
    const shadow = describeShadow(state, focusFor(camera), maxHeight, weatherState, shadowsEnabled);
    sun.position.set(...shadow.sun_position_world_m);
    target.position.set(shadow.focus_m[0], 0, -shadow.focus_m[1]);
    target.updateMatrixWorld(true); sun.updateMatrixWorld(true);
    Object.assign(ownedShadow.camera, shadow.camera);
    ownedShadow.camera.updateProjectionMatrix();
    ownedShadow.bias = shadow.bias; ownedShadow.normalBias = shadow.normal_bias; ownedShadow.radius = shadow.radius;
    ownedShadow.needsUpdate = shadow.enabled;
    activeRenderer.shadowMap.needsUpdate = shadow.enabled;
    if (!shadowsEnabled) {
      activeRenderer.shadowMap.enabled = false;
      sun.castShadow = false;
    }
    return shadow;
  }
  function set(input = {}, { weather = { mode: "clear", strength: 0 } } = {}) {
    if (disposed) throw new Error("정리된 시간대 조명입니다.");
    const next = describeTimeOfDay(typeof input === "string" ? { period: input } : input);
    const nextWeather = describeWeather(weather);
    // Validate everything that can reject before removing the current baseline.
    describeShadow(next, [0, 0], maxHeight, nextWeather, shadowsEnabled);
    const previous = capture(), previousBaseline = baseline, previousState = state, previousWeather = weatherState;
    const previousShadow = snapshot(null).shadow, previousTarget = target.position.clone();
    baseline ??= previous;
    try {
      state = next; weatherState = nextWeather;
      scene.background = new THREE.Color(state.sky.background_color);
      renderer.toneMappingExposure = state.exposure;
      renderer.shadowMap.enabled = shadowsEnabled; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
      renderer.shadowMap.autoUpdate = false;
      for (const saved of baseline.hemispheres) {
        saved.object.color.set(state.sky.color); saved.object.groundColor.set(state.sky.ground_color);
        saved.object.intensity = state.sky.intensity;
      }
      sun.color.set(state.sun.color); sun.intensity = state.sun.intensity;
      sun.shadow = ownedShadow; sun.castShadow = shadowsEnabled && state.sun.intensity > 0; sun.target = target;
      if (target.parent !== scene) scene.add(target);
      prepare(null);
      return state;
    } catch (error) {
      if (!previousBaseline) target.removeFromParent();
      restoreValues(previous); baseline = previousBaseline; state = previousState; weatherState = previousWeather;
      target.position.copy(previousTarget);
      Object.assign(ownedShadow.camera, previousShadow.camera);
      ownedShadow.camera.updateProjectionMatrix();
      ownedShadow.bias = previousShadow.bias; ownedShadow.normalBias = previousShadow.normal_bias;
      ownedShadow.radius = previousShadow.radius;
      throw error;
    }
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    try { restore(); } finally { target.removeFromParent(); ownedShadow.dispose(); }
  }
  return { set, restore, prepare, snapshot, finishWeather, dispose,
    invalidateShadows() { if (!disposed && baseline) ownedShadow.needsUpdate = shadowsEnabled && state.sun.intensity > 0; } };
}
