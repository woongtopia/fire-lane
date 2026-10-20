/* Actual GIS pole locations; fixture dimensions and light output are simulation assumptions. */
import { getRoadDisplayPoints } from "../gis/road-width-review.js";

const SOURCE_PATH = "web/data/lightpoles.geojson";
const HASH = /^[a-f0-9]{64}$/u;
const PERIODS = ["morning", "day", "evening", "night"];
const KINDS = ["가로등", "보안(방범)등", "조명등"];
const point = (p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
const fail = (message) => { throw new Error(`GIS 가로등 자료 오류: ${message}`); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export const STREETLIGHT_PARAMETERS = Object.freeze({
  height_m: 6, arm_length_m: 0.8, pole_radius_m: 0.07,
  light_intensity_cd: 900, light_distance_m: 32, light_angle_rad: Math.PI / 3,
  light_penumbra: 0.8, light_decay: 2, max_active_lights: 8, selection_radius_m: 100,
  cast_shadow: false, orientation_basis: "NEAREST_GIS_ROAD_DISPLAY_CENTERLINE",
});

/** Validate provenance and coordinate frame; preserve row identity and filter only at scene bounds. */
export function loadLightpoles(data, site) {
  if (data?.kind !== "GIS_LIGHTPOLES" || data.version !== 1) fail("지원하지 않는 자료형입니다.");
  const frame = data.frame;
  const required = { source_crs: "EPSG:4326", metric_crs: "EPSG:5186", units: "m",
    ground_axes: ["east", "north"], height_axis: "up", coordinate_quantization_m: 0.001 };
  if (!frame || !site?.frame || !point(frame.origin) || !point(frame.origin_lonlat)) fail("좌표 기준이 없습니다.");
  for (const [name, expected] of Object.entries(required)) {
    if (!same(frame[name], expected) || !same(frame[name], site.frame[name])) fail(`좌표 기준 ${name}이 다릅니다.`);
  }
  if (!same(frame.origin, site.frame.origin) || !same(frame.origin_lonlat, site.frame.origin_lonlat)) fail("장면 원점이 다릅니다.");
  const source = data.source;
  if (source?.path !== SOURCE_PATH || !HASH.test(source.sha256) || !HASH.test(data.site_sha256)
      || !Number.isSafeInteger(source.count) || source.count < 0
      || data.position_status !== "GIS_SOURCE_NO_SNAP") fail("출처 경로·해시·위치 상태가 유효하지 않습니다.");
  // If a scene already registers this source, it must agree. The build/tests verify the raw file hash.
  const registered = site.sources?.filter((entry) => entry.path === SOURCE_PATH) ?? [];
  if (registered.some((entry) => entry.sha256 !== source.sha256)) fail("장면에 등록된 폴 출처 해시가 다릅니다.");
  const bounds = site.bounds;
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)
      || bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) fail("장면 경계가 유효하지 않습니다.");
  if (!Array.isArray(data.poles) || data.poles.length !== source.count) fail("원본 행 수가 다릅니다.");
  const poles = [];
  for (const [index, pole] of data.poles.entries()) {
    if (pole?.id !== `lightpole-record:${index}` || pole.source_feature_index !== index
        || !point(pole.point) || !point(pole.source_lonlat)
        || Math.abs(pole.source_lonlat[0]) > 180 || Math.abs(pole.source_lonlat[1]) > 90
        || !KINDS.includes(pole.pole_kind)) fail(`폴 ${index}의 ID·좌표·구분이 유효하지 않습니다.`);
    const [east, north] = pole.point;
    if (east >= bounds[0] && east <= bounds[2] && north >= bounds[1] && north <= bounds[3]) {
      poles.push(structuredClone(pole));
    }
  }
  return { poles, source: structuredClone(source), frame: structuredClone(frame), outside_count: source.count - poles.length };
}

/** Pure bounded selection makes the main view, preview and capture reproducible per camera. */
export function selectStreetlightPoles(poles, focus) {
  if (!point(focus)) return [];
  const limitSquared = STREETLIGHT_PARAMETERS.selection_radius_m ** 2;
  return poles.map((pole) => ({ pole, distance: (pole.point[0] - focus[0]) ** 2 + (pole.point[1] - focus[1]) ** 2 }))
    .filter((entry) => entry.distance <= limitSquared)
    .sort((a, b) => a.distance - b.distance || a.pole.source_feature_index - b.pole.source_feature_index)
    .slice(0, STREETLIGHT_PARAMETERS.max_active_lights).map((entry) => entry.pole);
}

/** Prepare immutable numeric segments once for all pole fixtures, in source order. */
export function createStreetlightArmResolver(roads) {
  const segments = [];
  for (const road of roads ?? []) {
    const points = getRoadDisplayPoints(road) ?? [];
    for (let i = 1; i < points.length; i += 1) {
      const a = points[i - 1], b = points[i];
      if (!point(a) || !point(b)) continue;
      const dx = b[0] - a[0], dy = b[1] - a[1], length = dx * dx + dy * dy;
      if (length !== 0) segments.push({ east: a[0], north: a[1], dx, dy, length });
    }
  }
  return (pole) => {
    let minimum = Infinity, nearestEast = 0, nearestNorth = 1;
    const [east, north] = pole.point;
    for (const segment of segments) {
      const t = Math.max(0, Math.min(1,
        ((east - segment.east) * segment.dx + (north - segment.north) * segment.dy) / segment.length));
      const x = segment.east + segment.dx * t - east, y = segment.north + segment.dy * t - north;
      const distance = x * x + y * y;
      // Strictly less preserves the first source segment on an exact-distance tie.
      if (distance < minimum) { minimum = distance; nearestEast = x; nearestNorth = y; }
    }
    const norm = Math.sqrt(minimum);
    return minimum > 1e-10 && Number.isFinite(minimum) ? [nearestEast / norm, nearestNorth / norm] : [0, 1];
  };
}

/** Infer an arm direction only. Never relocate a GIS pole onto the road. */
export const streetlightArmDirection = (pole, roads) => createStreetlightArmResolver(roads)(pole);

function cameraFocus(THREE, camera) {
  if (!camera) return null;
  const position = new THREE.Vector3();
  if (camera.getWorldPosition) camera.getWorldPosition(position);
  else position.copy(camera.position);
  const direction = new THREE.Vector3();
  camera.getWorldDirection?.(direction);
  if (![position.x, position.y, position.z].every(Number.isFinite)) return null;
  // Center the pool on the viewed ground when looking down; horizontal views use the camera's ground position.
  const t = direction.y < -0.01 && position.y > 0 ? -position.y / direction.y : 0;
  const horizontal = Math.hypot(direction.x, direction.z) * t;
  const amount = horizontal > 100 ? t * 100 / horizontal : t;
  return [position.x + direction.x * amount, -(position.z + direction.z * amount)];
}

export function createStreetlights(THREE, { scene, data, site }) {
  const loaded = loadLightpoles(data, site), parameters = STREETLIGHT_PARAMETERS;
  const group = new THREE.Group();
  group.name = "gis-streetlights";
  group.userData = { role: "gis_streetlights", editable: false, positionStatus: "GIS_SOURCE_NO_SNAP" };
  const armDirection = createStreetlightArmResolver(site.roads);
  const poles = loaded.poles.map((pole) => ({ ...pole, armDirection: armDirection(pole) }));
  const resources = new Set();
  const own = (resource) => { resources.add(resource); return resource; };
  let materials = [], lights = [], period = "day", disposed = false;
  try {
    materials = [
      own(new THREE.MeshStandardMaterial({ color: 0x626a6c, roughness: 0.55, metalness: 0.65 })),
      own(new THREE.MeshStandardMaterial({ color: 0x474f52, roughness: 0.55, metalness: 0.45 })),
      own(new THREE.MeshStandardMaterial({ color: 0xffedc4, emissive: 0xffd69a, emissiveIntensity: 0, roughness: 0.45 })),
    ];
    const geometries = [
      own(new THREE.CylinderGeometry(parameters.pole_radius_m * 0.75, parameters.pole_radius_m, parameters.height_m, 6)),
      own(new THREE.BoxGeometry(parameters.arm_length_m, 0.08, 0.08)),
      own(new THREE.BoxGeometry(0.54, 0.13, 0.28)),
      own(new THREE.BoxGeometry(0.45, 0.025, 0.21)),
    ];
    const meshes = geometries.map((geometry, i) => {
      const mesh = own(new THREE.InstancedMesh(geometry, materials[i === 0 || i === 1 ? 0 : i === 2 ? 1 : 2], poles.length));
      mesh.name = ["gis-lightpoles", "gis-lightpole-arms", "gis-lightpole-fixtures", "gis-lightpole-bulbs"][i];
      mesh.userData = { role: "gis_streetlight", editable: false, physicalOccluder: true };
      mesh.castShadow = i !== 3;
      mesh.receiveShadow = true;
      group.add(mesh);
      return mesh;
    });
    const dummy = new THREE.Object3D();
    for (const [index, pole] of poles.entries()) {
      const [e, n] = pole.point, [de, dn] = pole.armDirection;
      const arm = parameters.arm_length_m, height = parameters.height_m;
      const fixtures = [[e, height / 2, -n, 0],
        [e + de * arm / 2, height - 0.13, -(n + dn * arm / 2), Math.atan2(dn, de)],
        [e + de * arm, height - 0.18, -(n + dn * arm), Math.atan2(dn, de)],
        [e + de * arm, height - 0.255, -(n + dn * arm), Math.atan2(dn, de)]];
      fixtures.forEach(([x, y, z, yaw], i) => {
        dummy.position.set(x, y, z);
        dummy.rotation.set(0, yaw, 0);
        dummy.updateMatrix();
        meshes[i].setMatrixAt(index, dummy.matrix);
      });
    }
    for (const mesh of meshes) {
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere?.();
    }
    lights = Array.from({ length: parameters.max_active_lights }, () => {
      const light = own(new THREE.SpotLight(0xffe1b3, 0, parameters.light_distance_m,
        parameters.light_angle_rad, parameters.light_penumbra, parameters.light_decay));
      light.castShadow = parameters.cast_shadow;
      light.name = "gis-streetlight-pool";
      // Keep pool size constant while switching periods, avoiding light-count shader recompilation.
      group.add(light, light.target);
      return light;
    });
    scene.add(group);
  } catch (error) {
    try { dispose(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "GIS 가로등 생성과 자원 정리에 실패했습니다.", { cause: error });
    }
    throw error;
  }
  const enabled = () => period === "evening" || period === "night";
  const selected = (camera) => enabled() && !disposed ? selectStreetlightPoles(poles, cameraFocus(THREE, camera)) : [];

  function prepare(camera) {
    if (disposed) return [];
    const active = selected(camera);
    lights.forEach((light, index) => {
      const pole = active[index];
      light.intensity = pole ? parameters.light_intensity_cd : 0;
      if (!pole) return;
      const [east, north] = pole.point, [de, dn] = pole.armDirection;
      const x = east + de * parameters.arm_length_m, z = -(north + dn * parameters.arm_length_m);
      light.position.set(x, parameters.height_m - 0.29, z);
      light.target.position.set(x, 0, z);
      // onBeforeRender runs after the normal scene matrix traversal.
      light.updateMatrixWorld(true);
      light.target.updateMatrixWorld(true);
    });
    return active.map((pole) => pole.id);
  }

  function snapshot(camera) {
    return {
      schema: "firelane.gis-streetlights.v1", revision: "gis-lightpoles-v1",
      source_kind: "GIS_POSITION_WITH_SIMULATED_LIGHTS", position_status: "GIS_SOURCE_NO_SNAP", is_measured: false,
      period, enabled: enabled(), source: structuredClone(loaded.source),
      frame: { metric_crs: loaded.frame.metric_crs, origin: [...loaded.frame.origin],
        units: loaded.frame.units, ground_axes: [...loaded.frame.ground_axes] },
      rendered_count: poles.length, outside_count: loaded.outside_count,
      active_ids: selected(camera).map((pole) => pole.id), parameters: { ...parameters },
    };
  }

  function set({ period: nextPeriod }) {
    if (!PERIODS.includes(nextPeriod)) throw new Error("지원하지 않는 가로등 시간대입니다.");
    if (disposed) return;
    period = nextPeriod;
    materials[2].emissiveIntensity = enabled() ? 1.8 : 0;
    // Main/preview/capture each prepare their own pool at render time.
    for (const light of lights) light.intensity = 0;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    const errors = [];
    const attempt = (action) => { try { action(); } catch (error) { errors.push(error); } };
    attempt(() => scene.remove(group));
    // InstancedMesh.dispose releases its instance buffers; geometry.dispose alone does not own them.
    for (const resource of [...resources].reverse()) attempt(() => resource.dispose?.());
    resources.clear();
    attempt(() => group.clear());
    if (errors.length) throw new AggregateError(errors, "GIS 가로등 자원 정리에 실패했습니다.");
  }

  return { set, prepare, snapshot, dispose };
}
