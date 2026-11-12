/* Exact render conditions for reproducible synthetic captures, not measured illumination. */
const PERIODS = ["morning", "day", "evening", "night"];
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const number = (value, minimum = -Infinity, maximum = Infinity) =>
  Number.isFinite(value) && value >= minimum && value <= maximum;
const integer = (value, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(value) && value >= minimum && value <= maximum;
const vector = (value, length) => Array.isArray(value) && value.length === length && Array.from(value).every(Number.isFinite);
const text = (value) => typeof value === "string" && Boolean(value.trim());

function finiteJson(value, ancestors = new Set()) {
  if (value === null || ["boolean", "string"].includes(typeof value)) return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (!object(value) && !Array.isArray(value) || ancestors.has(value)) return false;
  if (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  ancestors.add(value);
  const valid = (Array.isArray(value) ? Array.from(value) : Object.values(value)).every((item) => finiteJson(item, ancestors));
  ancestors.delete(value);
  return valid;
}

/** Validate before asynchronous image encoding; callers cannot later mutate the saved condition. */
export function snapshotCaptureLighting(lighting) {
  if (!finiteJson(lighting) || !object(lighting)) throw new TypeError("촬영 조명 조건이 유효하지 않습니다.");
  const time = lighting.time_of_day, lamps = lighting.streetlights;
  if (!object(time) || time.schema !== "firelane.time-of-day.v1" || !text(time.revision)
      || !PERIODS.includes(time.period) || time.source_kind !== "SIMULATION" || time.is_measured !== false
      || time.basis !== "ILLUSTRATIVE_PRESET_NOT_ASTRONOMICAL"
      || time.weather_coupling !== "TIME_BASELINE_THEN_WEATHER" || !number(time.exposure, Number.MIN_VALUE)
      || !object(time.weather) || !["clear", "overcast", "rain", "snow", "fog"].includes(time.weather.mode)
      || !number(time.weather.strength, 0, 1) || (time.weather.mode === "clear" && time.weather.strength !== 0)
      || time.streetlights_enabled !== ["evening", "night"].includes(time.period)) {
    throw new TypeError("촬영 시간대 조건이 유효하지 않습니다.");
  }
  const sun = time.sun, sky = time.sky, shadow = time.shadow, camera = shadow?.camera, atmosphere = time.atmosphere;
  if (!object(sun) || !number(sun.azimuth_deg, 0, 360) || !number(sun.elevation_deg, -90, 90)
      || !integer(sun.color, 0, 0xffffff) || !number(sun.intensity, 0)
      || !object(sky) || ![sky.background_color, sky.color, sky.ground_color].every((color) => integer(color, 0, 0xffffff))
      || !number(sky.intensity, 0) || !number(sky.weather_tint_scale, 0, 1)
      || !object(atmosphere) || !integer(atmosphere.background_color, 0, 0xffffff)
      || (atmosphere.fog_color !== null && !integer(atmosphere.fog_color, 0, 0xffffff))
      || !["fog_density_per_m", "sun_intensity", "sky_intensity"].every((key) => number(atmosphere[key], 0))
      || !number(atmosphere.exposure, Number.MIN_VALUE)
      || !object(shadow) || !integer(shadow.map_size, 1)
      || !number(shadow.half_extent_m, Number.MIN_VALUE) || !number(shadow.bias)
      || !number(shadow.normal_bias, 0) || !number(shadow.radius, 0)
      || (Object.hasOwn(shadow, "requested_enabled") && typeof shadow.requested_enabled !== "boolean")
      || shadow.enabled !== ((shadow.requested_enabled ?? true) && sun.intensity > 0) || !vector(shadow.focus_m, 2)
      || !vector(shadow.sun_position_world_m, 3) || !object(camera)
      || ![camera.left, camera.right, camera.bottom, camera.top, camera.near, camera.far].every(Number.isFinite)
      || camera.left >= camera.right || camera.bottom >= camera.top || camera.near <= 0 || camera.far <= camera.near) {
    throw new TypeError("촬영 태양·그림자 조건이 유효하지 않습니다.");
  }
  if (!object(lamps) || lamps.schema !== "firelane.gis-streetlights.v1" || !text(lamps.revision)
      || lamps.source_kind !== "GIS_POSITION_WITH_SIMULATED_LIGHTS" || lamps.position_status !== "GIS_SOURCE_NO_SNAP"
      || lamps.is_measured !== false || lamps.period !== time.period || lamps.enabled !== time.streetlights_enabled) {
    throw new TypeError("촬영 가로등 조건이 유효하지 않습니다.");
  }
  const source = lamps.source, frame = lamps.frame, params = lamps.parameters, ids = lamps.active_ids;
  if (!object(source) || source.path !== "web/data/lightpoles.geojson"
      || typeof source.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(source.sha256) || !integer(source.count)
      || !object(frame) || frame.metric_crs !== "EPSG:5186" || frame.units !== "m" || !vector(frame.origin, 2)
      || !Array.isArray(frame.ground_axes) || frame.ground_axes.length !== 2
      || frame.ground_axes[0] !== "east" || frame.ground_axes[1] !== "north"
      || !integer(lamps.rendered_count) || !integer(lamps.outside_count)
      || lamps.rendered_count + lamps.outside_count !== source.count
      || !object(params) || !["height_m", "arm_length_m", "pole_radius_m", "light_intensity_cd", "light_distance_m",
        "light_angle_rad", "light_decay", "selection_radius_m"].every((key) => number(params[key], Number.MIN_VALUE))
      || params.light_angle_rad > Math.PI / 2 || !number(params.light_penumbra, 0, 1)
      || !integer(params.max_active_lights, 1) || params.cast_shadow !== false
      || params.orientation_basis !== "NEAREST_GIS_ROAD_DISPLAY_CENTERLINE"
      || !Array.isArray(ids) || ids.length > params.max_active_lights || ids.length > lamps.rendered_count
      || new Set(ids).size !== ids.length || (!lamps.enabled && ids.length !== 0)
      || !ids.every((id) => typeof id === "string" && /^lightpole-record:(0|[1-9][0-9]*)$/.test(id)
        && integer(Number(id.split(":")[1]), 0, source.count - 1))) {
    throw new TypeError("촬영 가로등 자료·선택 조건이 유효하지 않습니다.");
  }
  return structuredClone(lighting);
}
