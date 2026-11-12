/* 차량 조작 시험의 관찰 화면. GIS 원자료와 기존 편집기의 허용 구역을 변경하지 않는다. */
import { createGisObjects } from "../../gis/objects.js";
import { createGisAppearance } from "../../gis/appearance.js";
import { configureGisDaylight } from "../../gis/daylight.js";
import { groundToWorldXYZ } from "../../view/ground-frame.js";
import { fitGroundPointsDistance } from "../../view/fit-points.js";
import { createViewNavigation } from "./navigation.js";
import { syncGroundPanSpeed } from "./pan-scale.js";
import { bindSceneLabelZoom } from "./label-zoom.js";
import { createSceneWeather, describeWeather } from "../../weather/weather.js";
import { createRoadSurfaceWeather } from "../../weather/road-surface.js";
import { createTimeOfDayLighting, describeTimeOfDay } from "../../lighting/time-of-day.js";
import { createStreetlights } from "../../lighting/streetlights.js";
import { createRoadsideWalls, ROAD_SIDE_WALL_SPEC } from "../../gis/roadside-walls.js";
import { createRoadManholes } from "../../gis/road-manholes.js";

/** Validate saved observation geometry before changing the live camera. Ground/world axes stay fixed. */
export function validateViewState(value, { minDistance = 0, maxDistance = Infinity,
  maxPolarAngle = Math.PI / 2 } = {}) {
  const triple = (point) => Array.isArray(point) && point.length === 3
    && Array.from(point).every(Number.isFinite);
  if (!value || !["top", "perspective"].includes(value.mode)
      || !triple(value.position) || !triple(value.target) || !triple(value.up)) {
    throw new TypeError("저장된 화면 위치·각도·확대 정보가 올바르지 않습니다.");
  }
  // The scene and OrbitControls use world +Y as up. Never import a different coordinate frame.
  if (value.up.some((n, index) => n !== [0, 1, 0][index])) {
    throw new RangeError("저장된 화면의 위쪽 축이 현재 장면과 다릅니다.");
  }
  const offset = value.position.map((n, index) => n - value.target[index]);
  const distance = Math.hypot(...offset), epsilon = 1e-6;
  if (!Number.isFinite(distance) || distance <= 0 || distance < minDistance - epsilon
      || distance > maxDistance + epsilon
      || Math.acos(Math.min(1, Math.max(-1, offset[1] / distance))) > maxPolarAngle + epsilon) {
    throw new RangeError("저장된 화면의 거리 또는 관찰 각도가 허용 범위를 벗어납니다.");
  }
  return { mode: value.mode, position: value.position.slice(), target: value.target.slice(), up: value.up.slice() };
}

function disposeTree(root) {
  const resources = new Set();
  root.traverse((object) => {
    if (object.geometry) resources.add(object.geometry);
    if (object.material) [].concat(object.material).forEach((material) => resources.add(material));
  });
  const errors = [];
  const attempt = (action) => { try { action(); } catch (error) { errors.push(error); } };
  resources.forEach((resource) => attempt(() => resource.dispose()));
  attempt(() => root.removeFromParent());
  attempt(() => root.clear());
  if (errors.length) throw new AggregateError(errors, "시험 화면 도형 정리에 실패했습니다.");
}

export function createTrialView({ THREE, OrbitControls, container, site, onRender, onFailure,
  gisAppearance = false, navigation = false, canNavigate, timeOfDay = false, streetlightData = null,
  roadsideWalls = false, shadowsEnabled = true }) {
  if (typeof shadowsEnabled !== "boolean") throw new TypeError("그림자 표시 설정은 참 또는 거짓이어야 합니다.");
  const gis = createGisObjects(THREE, site, { photoReference: gisAppearance });
  if (roadsideWalls) gis.maxHeight = Math.max(gis.maxHeight, ROAD_SIDE_WALL_SPEC.height_m);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xecf1f2);
  const camera = new THREE.PerspectiveCamera(44, 1, 0.1, 5000);
  const [minE, minN, maxE, maxN] = gis.bounds;
  const spanE = maxE - minE, spanN = maxN - minN;
  const sceneSpan = Math.max(spanE, spanN, gis.maxHeight, 30);
  const centre = [(minE + maxE) / 2, (minN + maxN) / 2];
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(sceneSpan + 200, sceneSpan + 200),
    new THREE.MeshStandardMaterial({ color: 0xe7ece7, roughness: 1, metalness: 0 }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(...groundToWorldXYZ(centre, -0.015));
  floor.userData = { role: "trial_ground_display", fixed: true, editable: false };
  gis.group.userData = { ...gis.group.userData, role: "fixed_gis_context", fixed: true, editable: false };
  const buildings = [];
  gis.group.traverse((object) => {
    object.userData.fixed = true;
    object.userData.editable = false;
    if (object.isMesh && ["gis_building", "gis_building_footprint"].includes(object.userData.role)) buildings.push(object);
  });
  const sky = new THREE.HemisphereLight(0xffffff, 0x839485, 2.4);
  const sun = new THREE.DirectionalLight(0xffffff, 2.7);
  sun.position.set(centre[0] + 80, 150, -centre[1] + 60);
  sun.target.position.set(...groundToWorldXYZ(centre));
  scene.add(gis.group, floor, sky, sun, sun.target);

  let renderer, controls, observer, keyboard, labelZoom;
  let appearance = null, clearDaylight = null, appearanceMode = "data";
  let weather = null, roadWeather = null, weatherState = describeWeather();
  let timeLighting = null, streetlights = null, timePeriod = "day", wallLayer = null, manholeLayer = null;
  const originalBeforeRender = scene.onBeforeRender;
  let afterRender = typeof onRender === "function" ? onRender : null;
  let disposed = false, rendering = false, lost = false, mode = "perspective";
  let renderAttempts = 0;
  let width = 1, height = 1;
  const ground = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const oblique = new THREE.Vector3(...(gisAppearance ? [0.35, 1, 0.65] : [0.85, 1.15, 1.25])).normalize();

  function reportFailure(error) {
    try { onFailure?.(error); } catch { /* 오류 표시 실패가 자원 정리를 막지 않는다. */ }
  }

  function syncNavigationSpeed() {
    if (navigation && controls && !disposed) syncGroundPanSpeed(camera, controls);
  }

  function configurePhysicalShadows() {
    if (!timeLighting) return;
    // 고정 GIS의 물리 도형만 그림자를 만든다. 표식·선·배치 핸들은 제외한다.
    gis.group.traverse((object) => {
      if (!object.isMesh) return;
      const role = object.userData?.role ?? "";
      object.receiveShadow = role !== "gis_roadside_wall";
      object.castShadow = role === "gis_building" || role === "gis_roadside_wall"
        || role.includes("roof") || role.includes("roadview");
    });
    floor.receiveShadow = true;
    scene.traverse((object) => {
      if (object.userData?.role === "gis_presentation_ground") object.receiveShadow = true;
    });
  }

  function applyAtmosphere(period, condition) {
    weather ??= createSceneWeather(THREE, { scene });
    if (timeLighting) {
      // 날씨의 이전 기준을 먼저 돌려놓고 새 시간대에 한 번만 배율을 적용한다.
      weather.restore();
      timeLighting.set({ period }, { weather: condition });
    }
    weather.set(condition);
    timeLighting?.finishWeather();
    streetlights?.set({ period });
  }

  function setTimeOfDay(input) {
    if (disposed || lost || !timeLighting) throw new Error("시간대 조명이 준비되지 않았습니다.");
    const next = describeTimeOfDay(typeof input === "string" ? { period: input } : input);
    try { applyAtmosphere(next.period, weatherState); }
    catch (error) {
      try { applyAtmosphere(timePeriod, weatherState); }
      catch (rollbackError) { throw new AggregateError([error, rollbackError], "시간대 변경과 복구에 실패했습니다."); }
      throw error;
    }
    timePeriod = next.period;
    render();
    return next;
  }

  function render(options, copyMainFrame) {
    if (disposed || lost || rendering || !renderer) return;
    rendering = true;
    renderAttempts += 1;
    try {
      syncNavigationSpeed();
      if (gisAppearance && controls) {
        // 전체뷰는 GIS 화면과 같은 깊이 정밀도를 쓰되, 차량 근접 확대는 잘리지 않게 한다.
        // GCTV 광학 카메라에는 적용하지 않는 관찰 카메라 전용 near이다.
        const near = Math.max(0.1, Math.min(sceneSpan / 100, camera.position.distanceTo(controls.target) / 100));
        if (camera.near !== near) {
          camera.near = near;
          camera.updateProjectionMatrix();
        }
      }
      // WebGLRenderer가 scene·독립 camera의 행렬을 갱신한다. 같은 트리를 먼저 강제 갱신하지 않는다.
      renderer.render(scene, camera);
      copyMainFrame?.();
      afterRender?.({ weatherPhaseOnly: options?.weatherPhaseOnly === true });
    } catch (error) {
      if (onFailure) reportFailure(error);
      else throw error;
    } finally { rendering = false; }
  }

  /** 주 관찰 장면만 복사한다. 같은 canvas에 이어 그리는 CCTV 미리보기와 DOM UI는 제외한다. */
  async function captureThumbnail() {
    if (disposed || lost || rendering || !renderer) throw new Error("현재 3D 화면의 미리보기를 촬영할 수 없습니다.");
    const source = renderer.domElement;
    if (!Number.isSafeInteger(source.width) || source.width <= 0
        || !Number.isSafeInteger(source.height) || source.height <= 0) {
      throw new Error("3D 화면 크기를 확인한 뒤 시나리오를 저장해 주세요.");
    }
    const document = source.ownerDocument;
    if (typeof document?.createElement !== "function") throw new Error("이 환경은 시나리오 미리보기 촬영을 지원하지 않습니다.");
    const output = document.createElement("canvas");
    try {
      const scale = Math.min(1, 640 / source.width, 360 / source.height);
      output.width = Math.max(1, Math.round(source.width * scale));
      output.height = Math.max(1, Math.round(source.height * scale));
      const context = output.getContext?.("2d");
      if (!context || typeof context.drawImage !== "function" || typeof output.toBlob !== "function") {
        throw new Error("이 환경은 시나리오 미리보기 PNG 저장을 지원하지 않습니다.");
      }
      let copied = false, copyError = null;
      render(undefined, () => {
        try {
          context.drawImage(source, 0, 0, output.width, output.height);
          copied = true;
        } catch (error) { copyError = error; }
      });
      // 복사 실패가 기존 CCTV 후속 렌더와 화면 상태를 중단시키지 않는다.
      if (!copied) throw new Error("3D 장면을 시나리오 미리보기로 복사하지 못했습니다.", { cause: copyError });
      const blob = await new Promise((resolve, reject) => {
        try {
          output.toBlob(value => {
            if (!value || value.type !== "image/png" || !value.size) reject(new Error("시나리오 미리보기 PNG를 만들지 못했습니다."));
            else if (value.size > 512 * 1024) reject(new Error("시나리오 미리보기 PNG가 512KiB 제한을 넘었습니다."));
            else resolve(value);
          }, "image/png");
        } catch (error) { reject(new Error("시나리오 미리보기 PNG 인코딩에 실패했습니다.", { cause: error })); }
      });
      return blob;
    } finally { output.width = output.height = 0; }
  }

  /** 통합 화면에서만 사용하는 표시 전환. GIS 형상과 차량·GCTV 설정은 바꾸지 않는다. */
  function setGisAppearance(next) {
    if (disposed || !appearance) throw new Error("GIS 화면 준비 후 표시 방식을 바꿀 수 있습니다.");
    if (!["realistic", "data"].includes(next)) throw new Error("지원하지 않는 표시 방식입니다.");
    if (next === appearanceMode) return;
    weather?.restore();
    roadWeather?.restore();
    const rebuildLighting = Boolean(timeLighting);
    timeLighting?.dispose();
    timeLighting = null;
    try {
      if (next === "realistic") {
        const cleanup = configureGisDaylight(THREE, { renderer, scene, sun, bounds: gis.bounds, maxHeight: gis.maxHeight });
        try {
          appearance.setMode(next);
          manholeLayer?.setVisible(true);
        } catch (error) {
          const errors = [error];
          try { appearance.setMode("data"); } catch (rollbackError) { errors.push(rollbackError); }
          try { manholeLayer?.setVisible(false); } catch (rollbackError) { errors.push(rollbackError); }
          try { cleanup(); } catch (cleanupError) { errors.push(cleanupError); }
          if (errors.length > 1) throw new AggregateError(errors, "GIS 표시 전환과 복구에 실패했습니다.");
          throw error;
        }
        clearDaylight = cleanup;
        floor.visible = false; // daylight가 소유한 표시용 바닥과 겹치지 않는다.
      } else {
        const cleanup = clearDaylight;
        clearDaylight = null;
        const errors = [];
        try { cleanup?.(); } catch (error) { errors.push(error); }
        try { appearance.setMode(next); } catch (error) { errors.push(error); }
        try { manholeLayer?.setVisible(false); } catch (error) { errors.push(error); }
        floor.visible = true;
        appearanceMode = next;
        if (errors.length) throw new AggregateError(errors, "GIS 자료 색상 복구에 실패했습니다.");
      }
      appearanceMode = next;
    } finally {
      if (rebuildLighting) {
        timeLighting = createTimeOfDayLighting(THREE, { scene, renderer, sun, bounds: gis.bounds,
          maxHeight: gis.maxHeight, shadowsEnabled });
        configurePhysicalShadows();
        applyAtmosphere(timePeriod, weatherState);
      } else weather?.set(weatherState);
      roadWeather?.set(weatherState);
    }
    render();
  }

  function setWeather(input) {
    if (disposed || lost) throw new Error("3D 화면 준비 후 날씨를 바꿀 수 있습니다.");
    const next = describeWeather(input);
    try {
      applyAtmosphere(timePeriod, next);
      if (["rain", "snow"].includes(next.mode) && next.strength > 0) {
        roadWeather ??= createRoadSurfaceWeather(THREE, { group: gis.group });
      }
      roadWeather?.set(next);
      if (timeLighting) gis.group.traverse((object) => {
        if (object.userData?.weatherSurface) object.receiveShadow = true;
      });
    } catch (error) {
      // 새 도로 효과 생성 실패 시 조명과 촬영 조건도 이전 상태에 남긴다.
      try { applyAtmosphere(timePeriod, weatherState); } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "도로 날씨 적용과 이전 날씨 복구에 실패했습니다.");
      }
      throw error;
    }
    weatherState = next;
    render();
  }

  function setWeatherPhase(phase_s, { renderFrame = true } = {}) {
    if (disposed || lost) throw new Error("3D 화면 준비 후 날씨를 바꿀 수 있습니다.");
    const next = describeWeather({ ...weatherState, phase_s });
    if (!["rain", "snow"].includes(next.mode) || next.strength === 0) return;
    // 강수 프레임은 도로 전체 순회·조명 재적용 없이 공유 shader 위상만 바꾼다.
    roadWeather?.updatePhase(next.phase_s);
    weatherState = next;
    if (renderFrame) render({ weatherPhaseOnly: true });
  }

  function orient(distance, offset = mode === "top" ? new THREE.Vector3(0, 1, 0.00001).normalize() : oblique) {
    camera.up.set(0, 1, 0);
    camera.position.copy(controls.target).addScaledVector(offset, distance);
    camera.lookAt(controls.target);
    const beforeUpdate = renderAttempts;
    controls.update();
    // change가 동기적으로 그렸으면 중복하지 않는다. 변화가 없어도 명시적 화면 맞춤은 그린다.
    if (renderAttempts === beforeUpdate) render();
  }

  function setMode(next) {
    if (disposed) return;
    if (!["top", "perspective"].includes(next)) throw new Error("지원하지 않는 관찰 시점입니다.");
    const distance = Math.max(controls.minDistance, camera.position.distanceTo(controls.target));
    mode = next;
    orient(distance);
  }

  function getViewState() {
    const xyz = (point) => [point.x, point.y, point.z];
    return { mode, position: xyz(camera.position), target: xyz(controls.target), up: xyz(camera.up) };
  }

  function checkViewState(value) {
    return validateViewState(value, { minDistance: controls.minDistance, maxDistance: controls.maxDistance,
      maxPolarAngle: controls.maxPolarAngle });
  }

  function restoreViewState(value) {
    const next = checkViewState(value);
    if (disposed || lost) throw new Error("3D 화면 준비 후 시점을 복원할 수 있습니다.");
    const previous = getViewState();
    const apply = (pose) => {
      mode = pose.mode;
      camera.up.set(...pose.up);
      controls.target.set(...pose.target);
      camera.position.set(...pose.position);
      camera.lookAt(controls.target);
      const beforeUpdate = renderAttempts;
      controls.update();
      if (renderAttempts === beforeUpdate) render();
    };
    keyboard?.stop();
    try { apply(next); }
    catch (error) {
      try { apply(previous); }
      catch (rollbackError) { throw new AggregateError([error, rollbackError], "관찰 시점과 이전 화면 복원에 실패했습니다."); }
      throw error;
    }
  }

  function focus(center_m, span = 28, { preserveAngle = false } = {}) {
    if (disposed) return;
    if (!Array.isArray(center_m) || center_m.length !== 2 || !center_m.every(Number.isFinite)
        || !Number.isFinite(span) || span <= 0) throw new Error("관찰할 위치와 범위가 유효하지 않습니다.");
    let offset;
    if (preserveAngle) {
      const distance = camera.position.distanceTo(controls.target);
      if (!Number.isFinite(distance) || distance <= 0) throw new Error("현재 관찰 각도를 확인할 수 없습니다.");
      // target을 옮기기 전에 사용자가 직접 돌려 놓은 방위와 기울기를 보존한다.
      offset = new THREE.Vector3(camera.position.x - controls.target.x,
        camera.position.y - controls.target.y, camera.position.z - controls.target.z).normalize();
    }
    controls.target.set(...groundToWorldXYZ(center_m));
    const halfFov = THREE.MathUtils.degToRad(camera.fov / 2);
    orient(Math.min(controls.maxDistance, Math.max(controls.minDistance,
      span / (2 * Math.tan(halfFov) * Math.min(1, camera.aspect)))), offset);
  }

  function fitAll() {
    if (disposed) return;
    // 통합 화면의 확대 중심은 도로면이다. 높은 건물 중간에 두면 휠이 그 높이에서 멈춘다.
    controls.target.set(...groundToWorldXYZ(centre, navigation ? 0 : gis.maxHeight / 2));
    const radius = Math.max(15, Math.hypot(spanE, spanN, gis.maxHeight) / 2);
    const halfVertical = THREE.MathUtils.degToRad(camera.fov / 2);
    const halfHorizontal = Math.atan(Math.tan(halfVertical) * camera.aspect);
    const distance = site.area_expansion || navigation ? fitGroundPointsDistance({
      points: gis.points, maxHeight: gis.maxHeight,
      target: [controls.target.x, controls.target.y, controls.target.z],
      direction: mode === "top" ? [0, 1, 0.00001] : [oblique.x, oblique.y, oblique.z],
      verticalFovDeg: camera.fov, aspect: camera.aspect,
    }) : radius / Math.sin(Math.min(halfVertical, halfHorizontal)) * 1.12;
    orient(Math.min(controls.maxDistance, Math.max(controls.minDistance, distance)));
  }

  /** 지정 GCTV 지점들의 지면·건물 높이를 기존 관찰 시야에 맞춘다. 원자료는 읽기만 한다. */
  function fitPoints(points, { maxHeight = gis.maxHeight, padding = 1.2 } = {}) {
    if (disposed) return;
    if (!Array.isArray(points) || !points.length || !points.every((point) => Array.isArray(point)
        && point.length === 2 && point.every(Number.isFinite))) {
      throw new Error("관찰 범위에는 유효한 지면 좌표가 필요합니다.");
    }
    const east = points.map((point) => point[0]), north = points.map((point) => point[1]);
    const target = groundToWorldXYZ([(Math.min(...east) + Math.max(...east)) / 2,
      (Math.min(...north) + Math.max(...north)) / 2], navigation ? 0 : maxHeight / 2);
    const distance = fitGroundPointsDistance({ points, maxHeight, target, padding,
      direction: mode === "top" ? [0, 1, 0.00001] : [oblique.x, oblique.y, oblique.z],
      verticalFovDeg: camera.fov, aspect: camera.aspect });
    controls.target.set(...target);
    orient(Math.min(controls.maxDistance, Math.max(controls.minDistance, distance)));
  }

  function project(center_m, elevation = 0) {
    const point = new THREE.Vector3(...groundToWorldXYZ(center_m, elevation));
    camera.updateMatrixWorld(true);
    point.project(camera);
    return {
      x: (point.x + 1) * width / 2,
      y: (1 - point.y) * height / 2,
      visible: !disposed && [point.x, point.y, point.z].every(Number.isFinite)
        && Math.abs(point.x) <= 1 && Math.abs(point.y) <= 1 && Math.abs(point.z) <= 1,
    };
  }

  function rayAt(clientX, clientY, allowOutside = false) {
    if (disposed || lost) return null;
    const rect = renderer.domElement.getBoundingClientRect();
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY) || !rect.width || !rect.height
        || (!allowOutside && (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom))) return null;
    scene.updateMatrixWorld(true);
    camera.updateMatrixWorld(true);
    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(new THREE.Vector2(
      (clientX - rect.left) / rect.width * 2 - 1,
      1 - (clientY - rect.top) / rect.height * 2,
    ), camera);
    return raycaster;
  }

  // 고리를 잡은 뒤에는 가림·캔버스 밖과 무관하게 같은 지면 평면에서 방향만 계산한다.
  function groundPlanePick(clientX, clientY) {
    const raycaster = rayAt(clientX,clientY,true);
    const hit = raycaster?.ray.intersectPlane(ground,new THREE.Vector3());
    return hit && [hit.x,hit.z].every(Number.isFinite)
      ? {ok:true,point:[hit.x,-hit.z]} : {ok:false,reason:'지면 방향을 정할 수 없습니다.'};
  }

  function groundPick(clientX, clientY) {
    const raycaster = rayAt(clientX, clientY);
    if (!raycaster) return { ok: false, reason: "장면 안의 지면을 선택해 주세요." };
    const hit = raycaster.ray.intersectPlane(ground, new THREE.Vector3());
    if (!hit) return { ok: false, reason: "이 시점에서는 지면을 선택할 수 없습니다." };
    // 사진 보완/원본 자료 전환으로 숨긴 외곽은 현재 화면의 가림 대상이 아니다.
    const building = raycaster.intersectObjects(buildings.filter((object) => object.visible), true)[0];
    if (building && building.distance <= raycaster.ray.origin.distanceTo(hit) + 1e-6) {
      return { ok: false, reason: `${building.object?.userData?.role === "gis_roadside_wall" ? "벽" : "건물"}이 가린 위치입니다. 시점을 바꾸거나 열린 지면을 선택해 주세요.` };
    }
    return { ok: true, point: [hit.x, -hit.z] };
  }

  function resize() {
    if (disposed) return;
    width = Math.max(1, container.clientWidth);
    height = Math.max(1, container.clientHeight);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
    render();
  }

  function contextLost(event) {
    event.preventDefault();
    lost = true;
    keyboard?.stop();
    if (controls) controls.enabled = false;
    reportFailure(new Error("3D 그래픽 연결이 끊겼습니다. 페이지를 새로고침해 주세요."));
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    afterRender = null;
    const errors = [];
    const attempt = (action) => { try { action(); } catch (error) { errors.push(error); } };
    attempt(() => observer?.disconnect());
    attempt(() => keyboard?.dispose());
    attempt(() => labelZoom?.dispose());
    attempt(() => renderer?.domElement.removeEventListener("pointerdown", syncNavigationSpeed, true));
    attempt(() => renderer?.domElement.removeEventListener("wheel", syncNavigationSpeed, true));
    attempt(() => controls?.removeEventListener("change", render));
    attempt(() => controls?.dispose());
    attempt(() => renderer?.domElement.removeEventListener("webglcontextlost", contextLost));
    // 먼저 원래 조명·재질·UV를 복구한다. 공유 외형 자원은 해당 소유자가 한 번만 정리한다.
    attempt(() => roadWeather?.dispose());
    roadWeather = null;
    attempt(() => weather?.dispose());
    weather = null;
    scene.onBeforeRender = originalBeforeRender;
    attempt(() => timeLighting?.dispose());
    timeLighting = null;
    attempt(() => streetlights?.dispose());
    streetlights = null;
    attempt(() => clearDaylight?.());
    clearDaylight = null;
    attempt(() => appearance?.dispose());
    appearance = null;
    attempt(() => manholeLayer?.dispose());
    manholeLayer = null;
    attempt(() => wallLayer?.dispose());
    wallLayer = null;
    // 호출자는 자기 차량/CCTV 계층을 먼저 정리한다. 다른 scene 자원은 순회하지 않는다.
    attempt(() => disposeTree(gis.group));
    attempt(() => disposeTree(floor));
    for (const light of [sky, sun]) {
      attempt(() => light.dispose?.());
      attempt(() => light.removeFromParent());
    }
    attempt(() => sun.target.removeFromParent());
    attempt(() => renderer?.dispose());
    attempt(() => renderer?.forceContextLoss());
    attempt(() => renderer?.domElement.remove());
    if (errors.length) throw new AggregateError(errors, "시험 화면 자원 정리에 실패했습니다.");
  }

  try {
    if (roadsideWalls) {
      wallLayer = createRoadsideWalls(THREE, gis.group);
      if (wallLayer.mesh) buildings.push(wallLayer.mesh);
    }
    renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(globalThis.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.domElement.setAttribute("aria-label", "차량 배치 시험용 3D 장면");
    renderer.domElement.style.display = "block";
    renderer.domElement.style.width = "100%";
    renderer.domElement.style.height = "100%";
    renderer.domElement.addEventListener("webglcontextlost", contextLost);
    container.appendChild(renderer.domElement);
    controls = new OrbitControls(camera, renderer.domElement);
    controls.mouseButtons.LEFT = THREE.MOUSE.PAN;
    controls.mouseButtons.RIGHT = THREE.MOUSE.ROTATE;
    controls.enableDamping = false;
    controls.screenSpacePanning = false;
    if (navigation) {
      syncNavigationSpeed();
      controls.rotateSpeed = 0.5;
      renderer.domElement.addEventListener("pointerdown", syncNavigationSpeed, true);
      renderer.domElement.addEventListener("wheel", syncNavigationSpeed, true);
      labelZoom = bindSceneLabelZoom({ container, canvas: renderer.domElement, controls });
    }
    controls.minDistance = navigation ? 2 : 5;
    controls.maxDistance = Math.max(1000, sceneSpan * 12);
    controls.maxPolarAngle = Math.PI / 2 - 0.02;
    camera.far = Math.max(5000, controls.maxDistance * 3);
    camera.updateProjectionMatrix();
    controls.addEventListener("change", render);
    if (navigation) keyboard = createViewNavigation({ camera, controls, element: renderer.domElement,
      canNavigate, beforeMove: syncNavigationSpeed, onFailure: reportFailure });
    if (gisAppearance) {
      appearance = createGisAppearance(THREE, gis.group);
      manholeLayer = createRoadManholes(THREE, gis.group, site.roads);
      setGisAppearance("realistic");
    }
    if (timeOfDay) {
      timeLighting = createTimeOfDayLighting(THREE, { scene, renderer, sun, bounds: gis.bounds,
        maxHeight: gis.maxHeight, shadowsEnabled });
      streetlights = createStreetlights(THREE, { scene, data: streetlightData, site });
      configurePhysicalShadows();
      applyAtmosphere(timePeriod, weatherState);
    }
    scene.onBeforeRender = function (activeRenderer, activeScene, activeCamera, ...rest) {
      originalBeforeRender?.call(this, activeRenderer, activeScene, activeCamera, ...rest);
      // Three의 행렬 갱신 뒤, render list 생성 전에 현재 카메라 밖의 날씨 표면을 제외한다.
      roadWeather?.prepare(activeCamera);
      // RGB·미리보기에는 각 카메라의 근처 조명을 사용한다. 이진 정답 마스크는 조명을 쓰지 않는다.
      // 그림자 OFF는 햇빛 방향이나 가로등의 시점별 선택을 끄지 않는다.
      if (activeRenderer.shadowMap.enabled || !shadowsEnabled) {
        timeLighting?.prepare(activeCamera, activeRenderer);
        streetlights?.prepare(activeCamera);
      }
    };
    // 이 뷰의 scene 루트는 항등 변환이고 GIS 계층은 편집하지 않는다. 외관 도형까지
    // 만든 뒤 월드 행렬을 한 번 확정한다. 이후 재질/가시성 전환과 촬영은 그대로 허용한다.
    // 차량·장애물·CCTV·카메라·조명은 별도 계층이므로 자동 갱신을 유지한다.
    gis.group.updateMatrixWorld(true);
    gis.group.traverse((object) => {
      object.matrixAutoUpdate = false;
      object.matrixWorldAutoUpdate = false;
    });
    observer = new ResizeObserver(resize);
    observer.observe(container);
    resize();
    fitAll();
  } catch (error) {
    try { dispose(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "시험 화면 생성과 정리에 실패했습니다.");
    }
    throw error;
  }

  return {
    scene, camera, renderer, controls, render, setMode, focus, fitAll, fitPoints, project, groundPick, groundPlanePick, rayAt,
    getViewState, restoreViewState, validateViewState: checkViewState, captureThumbnail,
    setGisAppearance, getGisAppearance: () => appearanceMode,
    setWeather, setWeatherPhase, getWeather: () => weatherState,
    setTimeOfDay, getTimeOfDay: () => timePeriod,
    getRoadsideWalls: () => roadsideWalls ? ROAD_SIDE_WALL_SPEC : null,
    getLightingSnapshot: (selectedCamera = camera) => timeLighting
      ? { time_of_day: timeLighting.snapshot(selectedCamera), streetlights: streetlights.snapshot(selectedCamera) } : null,
    getPlacementRoads(next = appearanceMode) {
      if (!["data", "realistic"].includes(next)) throw new Error("지원하지 않는 표시 방식입니다.");
      return gis.roadDisplay[next];
    },
    domElement: renderer.domElement,
    setAfterRender(callback) { afterRender = typeof callback === "function" ? callback : null; },
    dispose,
  };
}
