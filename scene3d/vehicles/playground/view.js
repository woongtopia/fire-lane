/* 차량 조작 시험의 관찰 화면. GIS 원자료와 기존 편집기의 허용 구역을 변경하지 않는다. */
import { createGisObjects } from "../../gis/objects.js";
import { groundToWorldXYZ } from "../../view/ground-frame.js";

function disposeTree(root) {
  const resources = new Set();
  root.traverse((object) => {
    if (object.geometry) resources.add(object.geometry);
    if (object.material) [].concat(object.material).forEach((material) => resources.add(material));
  });
  resources.forEach((resource) => resource.dispose());
  root.removeFromParent();
  root.clear();
}

export function createTrialView({ THREE, OrbitControls, container, site, onRender, onFailure }) {
  const gis = createGisObjects(THREE, site);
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

  let renderer, controls, observer;
  let afterRender = typeof onRender === "function" ? onRender : null;
  let disposed = false, rendering = false, lost = false, mode = "perspective";
  let width = 1, height = 1;
  const ground = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const oblique = new THREE.Vector3(0.85, 1.15, 1.25).normalize();

  function reportFailure(error) {
    try { onFailure?.(error); } catch { /* 오류 표시 실패가 자원 정리를 막지 않는다. */ }
  }

  function render() {
    if (disposed || lost || rendering || !renderer) return;
    rendering = true;
    try {
      scene.updateMatrixWorld(true);
      camera.updateMatrixWorld(true);
      renderer.render(scene, camera);
      afterRender?.();
    } catch (error) {
      if (onFailure) reportFailure(error);
      else throw error;
    } finally { rendering = false; }
  }

  function orient(distance) {
    const offset = mode === "top" ? new THREE.Vector3(0, 1, 0.00001).normalize() : oblique;
    camera.up.set(0, 1, 0);
    camera.position.copy(controls.target).addScaledVector(offset, distance);
    camera.lookAt(controls.target);
    controls.update();
    render();
  }

  function setMode(next) {
    if (disposed) return;
    if (!["top", "perspective"].includes(next)) throw new Error("지원하지 않는 관찰 시점입니다.");
    const distance = Math.max(controls.minDistance, camera.position.distanceTo(controls.target));
    mode = next;
    orient(distance);
  }

  function focus(center_m, span = 28) {
    if (disposed) return;
    if (!Array.isArray(center_m) || center_m.length !== 2 || !center_m.every(Number.isFinite)
        || !Number.isFinite(span) || span <= 0) throw new Error("관찰할 위치와 범위가 유효하지 않습니다.");
    controls.target.set(...groundToWorldXYZ(center_m));
    const halfFov = THREE.MathUtils.degToRad(camera.fov / 2);
    orient(Math.min(controls.maxDistance, Math.max(controls.minDistance,
      span / (2 * Math.tan(halfFov) * Math.min(1, camera.aspect)))));
  }

  function fitAll() {
    if (disposed) return;
    controls.target.set(...groundToWorldXYZ(centre, gis.maxHeight / 2));
    const radius = Math.max(15, Math.hypot(spanE, spanN, gis.maxHeight) / 2);
    const halfVertical = THREE.MathUtils.degToRad(camera.fov / 2);
    const halfHorizontal = Math.atan(Math.tan(halfVertical) * camera.aspect);
    orient(Math.min(controls.maxDistance, radius / Math.sin(Math.min(halfVertical, halfHorizontal)) * 1.12));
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

  function rayAt(clientX, clientY) {
    if (disposed || lost) return null;
    const rect = renderer.domElement.getBoundingClientRect();
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY) || !rect.width || !rect.height
        || clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return null;
    scene.updateMatrixWorld(true);
    camera.updateMatrixWorld(true);
    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(new THREE.Vector2(
      (clientX - rect.left) / rect.width * 2 - 1,
      1 - (clientY - rect.top) / rect.height * 2,
    ), camera);
    return raycaster;
  }

  function groundPick(clientX, clientY) {
    const raycaster = rayAt(clientX, clientY);
    if (!raycaster) return { ok: false, reason: "장면 안의 지면을 선택해 주세요." };
    const hit = raycaster.ray.intersectPlane(ground, new THREE.Vector3());
    if (!hit) return { ok: false, reason: "이 시점에서는 지면을 선택할 수 없습니다." };
    const building = raycaster.intersectObjects(buildings, true)[0];
    if (building && building.distance <= raycaster.ray.origin.distanceTo(hit) + 1e-6) {
      return { ok: false, reason: "건물이 가린 위치입니다. 시점을 바꾸거나 열린 지면을 선택해 주세요." };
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
    if (controls) controls.enabled = false;
    reportFailure(new Error("3D 그래픽 연결이 끊겼습니다. 페이지를 새로고침해 주세요."));
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    afterRender = null;
    observer?.disconnect();
    controls?.removeEventListener("change", render);
    controls?.dispose();
    renderer?.domElement.removeEventListener("webglcontextlost", contextLost);
    // 호출자는 자기 차량/CCTV 계층을 먼저 정리한다. 다른 scene 자원은 순회하지 않는다.
    disposeTree(gis.group);
    disposeTree(floor);
    for (const light of [sky, sun]) { light.dispose?.(); light.removeFromParent(); }
    sun.target.removeFromParent();
    renderer?.dispose();
    renderer?.forceContextLoss();
    renderer?.domElement.remove();
  }

  try {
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
    controls.enableDamping = false;
    controls.screenSpacePanning = false;
    controls.minDistance = 5;
    controls.maxDistance = Math.max(1000, sceneSpan * 12);
    controls.maxPolarAngle = Math.PI / 2 - 0.02;
    camera.far = Math.max(5000, controls.maxDistance * 3);
    camera.updateProjectionMatrix();
    controls.addEventListener("change", render);
    observer = new ResizeObserver(resize);
    observer.observe(container);
    resize();
    fitAll();
  } catch (error) {
    dispose();
    throw error;
  }

  return {
    scene, camera, renderer, controls, render, setMode, focus, fitAll, project, groundPick, rayAt,
    domElement: renderer.domElement,
    setAfterRender(callback) { afterRender = typeof callback === "function" ? callback : null; },
    dispose,
  };
}
