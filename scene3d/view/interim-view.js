/* scene3d/view/interim-view.js — 합성 시험·실제 GIS 후보 검토용 임시 최소 뷰
   ════════════════════════════════════════════════════════════
   ★ 백진욱의 VE-B(장면 읽기·화면 연결·시점 전환·자원 정리)가 오기 전의
     대역이다. VE-B가 오면 이 파일을 지우고 app/main.js 의 연결 한 곳을 바꾼다.
     렌더러를 두 벌 키우지 않는다.
   ★ 검증을 통과한 장면만 받는다(core/readiness.js 의 result.scene).
     입력을 고치거나 빠진 값을 채우지 않는다. show 는 한 번만 부른다.

   좌표 변환 규약은 view/ground-frame.js 한 곳이다(x = 동, y = 위, z = −북).
   다각형은 XY 평면에 만든 뒤 rotateX(−π/2) 해 같은 변환 (동, 북, 0) → (동, 0, −북) 을
   따른다. CCTV 표식은 위치만 뜻한다. 설치 높이·방향·화각을 그리지 않는다.

   차량(이번 단위: 합성 시험 상자만):
   ★ addVehicle 은 모두 되거나 아무것도 남지 않는다. 도형·재질·위치를 장면 밖에서 만든
     뒤 마지막에 한 번 붙인다. 도중에 예외가 나면 만든 자원을 정리하고 다시 던진다.
     그리기(render)는 붙이기와 따로 앱이 부른다.
   ★ 지면 클릭은 y = 0 평면과 만나는 점이다. 건물·차량·CCTV 표식(가림 물체)만 광선
     판정하고, 그중 처음 맞은 것이 지면보다 가깝거나 같으면 지면 점을 돌려주지 않는다
     (ground-frame.js decideGroundPick). 편집 구역 면·테두리와 도로 면은 판정에 넣지
     않는다. 편집 구역 면·테두리는 조금 띄워 그리므로 낮은 시점에서는 보이는 경계와
     판정 경계가 몇 cm 어긋날 수 있다(VE-B 와 맞출 항목).
   ★ 차량 선택: pickVehicle 은 pickGround 와 같은 광선·가림 규칙으로 누른 차량 ID 를 준다
     (ground-frame.js decideVehiclePick). setSelected 는 강조할 차량을 먼저 찾고, 없는 ID면
     아무것도 바꾸기 전에 던진다. 강조는 차량마다 따로 만든 재질의 색과 userData.selected
     표시만 바꾼다. vehicles 그룹에 보조 객체를 넣거나 순서를 바꾸지 않는다(vehicleIds 가
     자식 전부를 순서대로 읽어 편집기가 대조한다). selectedIds 는 색이 아니라 표시를 읽는다.
   ════════════════════════════════════════════════════════════ */
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { PICK_CAUSE, VEHICLE_PICK_CAUSE } from "../core/editor.js";
import { BLOCKING_ROLES, boxPose, decideGroundPick, decideVehiclePick, groundToWorldXYZ, worldToGround } from "./ground-frame.js";
import { createGisObjects } from "../gis/objects.js";

const COLOR = Object.freeze({
  background: 0xeef1f4, ground: 0xdfe3e8, road: 0x8a9099, building: 0xd8cbb5,
  editFill: 0xf59e0b, editLine: 0xb45309, cctv: 0x2563eb, vehicle: 0x0f766e,
  // 선택 강조. 표시용 색이며 판정 숫자가 아니다. 기본 차량(청록)·편집 구역(주황)·CCTV(파랑)·
  // 겹침 경고로 읽힐 빨강과 구분되는 보라를 쓴다.
  vehicleSelected: 0x7c3aed,
});

export function groundToWorld(point, height = 0) {
  return new THREE.Vector3(...groundToWorldXYZ(point, height));
}

function shapeOf(polygon) {
  const shape = new THREE.Shape();
  polygon.forEach(([e, n], i) => (i === 0 ? shape.moveTo(e, n) : shape.lineTo(e, n)));
  shape.closePath();
  return shape;
}

function flat(geometry, lift) {
  geometry.rotateX(-Math.PI / 2);
  geometry.translate(0, lift, 0);
  return geometry;
}

function disposeTree(root) {
  root.traverse((o) => {
    o.geometry?.dispose();
    if (o.material) [].concat(o.material).forEach((m) => m.dispose());
  });
  root.clear();
}

export function createInterimView(container, { onRender, viewExtension } = {}) {
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(window.devicePixelRatio);
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(COLOR.background);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8899aa, 1.2));
  const sun = new THREE.DirectionalLight(0xffffff, 1.4);
  sun.position.set(40, 80, 30);
  scene.add(sun);

  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 5000);
  const controls = new OrbitControls(camera, renderer.domElement);
  const content = new THREE.Group();
  const vehicles = new THREE.Group();
  scene.add(content, vehicles);
  const raycaster = new THREE.Raycaster();
  const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  let shown = false;
  let gisReview = false;
  let gisBounds = null;
  let gisMaxHeight = 0;
  let extension = null;
  let rendering = false;
  let disposed = false;

  const render = () => {
    if (disposed || rendering) return;
    rendering = true;
    try {
      renderer.render(scene, camera);
      extension?.render?.();
      onRender?.();
    } finally {
      rendering = false;
    }
  };

  const resize = () => {
    if (disposed) return;
    const w = Math.max(container.clientWidth, 1), h = Math.max(container.clientHeight, 1);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    render();
  };
  let observer = null;

  function add(geometry, material, role) {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.userData.role = role;
    content.add(mesh);
    return mesh;
  }

  function show(pkg) {
    if (shown) throw new Error("show 는 한 번만 부른다. 장면을 바꾸려면 페이지를 새로 연다");
    shown = true;
    const points = [];
    for (const o of pkg.base_objects) {
      if (o.role === "road") {
        add(flat(new THREE.ShapeGeometry(shapeOf(o.footprint)), 0.01),
          new THREE.MeshStandardMaterial({ color: COLOR.road }), "road");
        points.push(...o.footprint);
      } else if (o.role === "building") {
        const g = new THREE.ExtrudeGeometry(shapeOf(o.footprint), { depth: o.height_m, bevelEnabled: false });
        add(flat(g, 0), new THREE.MeshStandardMaterial({ color: COLOR.building }), "building");
        points.push(...o.footprint);
      } else if (o.role === "cctv") {
        const marker = add(new THREE.SphereGeometry(0.6, 16, 12),
          new THREE.MeshStandardMaterial({ color: COLOR.cctv }), "cctv");
        marker.position.copy(groundToWorld(o.position, 0.6));
        points.push(o.position);
      }
    }
    for (const a of pkg.edit_areas) {
      add(flat(new THREE.ShapeGeometry(shapeOf(a.polygon)), 0.03), new THREE.MeshBasicMaterial({
        color: COLOR.editFill, transparent: true, opacity: 0.25, depthWrite: false }), "edit_area");
      const ring = new THREE.BufferGeometry().setFromPoints(a.polygon.map((p) => groundToWorld(p, 0.05)));
      const line = new THREE.LineLoop(ring, new THREE.LineBasicMaterial({ color: COLOR.editLine }));
      line.userData.role = "edit_area";
      content.add(line);
      points.push(...a.polygon);
    }

    const box = new THREE.Box3().setFromPoints(points.map((p) => groundToWorld(p, 0)));
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const span = Math.max(size.x, size.z, 10);
    const ground = add(flat(new THREE.PlaneGeometry(span * 3, span * 3), -0.01),
      new THREE.MeshStandardMaterial({ color: COLOR.ground }), "ground");
    ground.position.x = center.x;
    ground.position.z = center.z;

    controls.target.copy(center);
    camera.position.set(center.x + span * 0.6, span * 0.8, center.z + span * 0.9);
    camera.near = span / 1000;
    camera.far = span * 20;
    camera.updateProjectionMatrix();
    controls.update();
    resize();
  }

  /** 편집 장면으로 가장하지 않는 읽기 전용 실제 도로·건물 높이 검토. */
  function showGisCandidates(data) {
    if (shown) throw new Error("show 는 한 번만 부른다. 장면을 바꾸려면 페이지를 새로 연다");
    const prepared = createGisObjects(THREE, data); // 빈/비유한 좌표는 content·camera 변경 전에 거부한다.
    shown = true;
    gisReview = true;
    gisBounds = prepared.bounds;
    gisMaxHeight = prepared.maxHeight ?? 0;
    content.add(prepared.group);
    controls.maxPolarAngle = Math.PI / 2 - 0.04;
    scene.background.set(0xf1f3f3);
    fitView("perspective");
  }

  /** GIS 후보 전체 맞춤. top은 북쪽이 화면 위인 수직에 가까운 시점이다. */
  function fitView(mode = "perspective") {
    if (!gisBounds) return;
    if (mode !== "perspective" && mode !== "top") throw new Error(`지원하지 않는 시점: ${mode}`);
    const [minE, minN, maxE, maxN] = gisBounds;
    const center = groundToWorld([minE + (maxE - minE) / 2, minN + (maxN - minN) / 2], gisMaxHeight / 2);
    const span = Math.max(maxE - minE, maxN - minN, gisMaxHeight, 10);
    const aspect = Math.max(container.clientWidth, 1) / Math.max(container.clientHeight, 1);
    const halfFov = THREE.MathUtils.degToRad(camera.fov / 2);
    const limitingFov = Math.atan(Math.tan(halfFov) * Math.min(aspect, 1));
    const radius = Math.hypot(maxE - minE, maxN - minN, gisMaxHeight) / 2;
    const distance = Math.max(radius, 5) / Math.sin(limitingFov) * 1.15;
    const direction = mode === "top" ? new THREE.Vector3(0, 1, 0.00001)
      : new THREE.Vector3(0.35, 1, 0.65).normalize();
    controls.target.copy(center);
    camera.position.copy(center).addScaledVector(direction, distance);
    camera.near = Math.max(span / 10000, 0.001);
    camera.far = Math.max(span * 30, distance * 4);
    controls.minDistance = span * 0.03;
    controls.maxDistance = distance * 4;
    camera.lookAt(center);
    camera.updateProjectionMatrix();
    controls.update();
    resize();
  }

  /** 컨테이너 안 CSS 픽셀. GIS 표식의 HTML 라벨 배치용이며 입력 좌표를 바꾸지 않는다. */
  function projectPoint(point, height = 0.1) {
    if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite)
        || !Number.isFinite(height)) return { x: 0, y: 0, visible: false };
    const p = groundToWorld(point, height).project(camera);
    const x = (p.x + 1) * container.clientWidth / 2;
    const y = (1 - p.y) * container.clientHeight / 2;
    return { x, y, visible: shown && Number.isFinite(x) && Number.isFinite(y)
      && Math.abs(p.x) <= 1 && Math.abs(p.y) <= 1 && p.z >= -1 && p.z <= 1 };
  }

  /**
   * 화면 좌표에서 광선을 쏜다. 화면 크기가 0이면 null.
   * → { blocker: { role, distance, placementId } | null, groundDistance, groundPoint }
   */
  function cast(clientX, clientY) {
    const rect = renderer.domElement.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const blockers = [...content.children, ...vehicles.children]
      .filter((o) => o.isMesh && Object.hasOwn(BLOCKING_ROLES, o.userData.role));
    const first = raycaster.intersectObjects(blockers, false)[0];
    const hit = new THREE.Vector3();
    const onGround = raycaster.ray.intersectPlane(groundPlane, hit) !== null;
    return {
      blocker: first
        ? { role: first.object.userData.role, distance: first.distance, placementId: first.object.userData.placementId }
        : null,
      groundDistance: onGround ? raycaster.ray.origin.distanceTo(hit) : null,
      groundPoint: onGround ? worldToGround(hit.x, hit.z) : null,
    };
  }

  /** 화면 좌표 → { ok: true, point: [동, 북] } | { ok: false, cause } */
  function pickGround(clientX, clientY) {
    if (gisReview) return { ok: false, cause: "GIS_READ_ONLY" };
    const c = cast(clientX, clientY);
    if (!c) return { ok: false, cause: PICK_CAUSE.VIEW_HAS_NO_SIZE };
    return decideGroundPick(c.blocker, c.groundDistance, c.groundPoint);
  }

  /** 화면 좌표 → { ok: true, placementId } | { ok: false, cause } */
  function pickVehicle(clientX, clientY) {
    const c = cast(clientX, clientY);
    if (!c) return { ok: false, cause: VEHICLE_PICK_CAUSE.VIEW_HAS_NO_SIZE };
    return decideVehiclePick(c.blocker, c.groundDistance);
  }

  /** 확정 기록 하나를 상자로 붙인다. 모두 되거나 아무것도 남지 않는다. */
  function addVehicle(record) {
    if (gisReview) throw new Error("GIS 후보 검토에서는 차량을 편집하지 않는다");
    if (vehicles.children.some((m) => m.userData.placementId === record.placement_id)) {
      throw new Error(`이미 있는 차량 ID: ${record.placement_id}`);
    }
    let geometry, material;
    try {
      const pose = boxPose(record);
      geometry = new THREE.BoxGeometry(...pose.size);
      material = new THREE.MeshStandardMaterial({ color: COLOR.vehicle });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.rotation.y = pose.yaw;
      mesh.position.set(...pose.position);
      mesh.userData.role = "vehicle";
      mesh.userData.placementId = record.placement_id;
      mesh.userData.selected = false;
      vehicles.add(mesh);
    } catch (e) {
      geometry?.dispose();
      material?.dispose();
      throw e;
    }
  }

  const vehicleIds = () => vehicles.children.map((m) => m.userData.placementId);

  /** 차량 하나만 강조한다(null 이면 모두 푼다). 없는 ID면 아무것도 바꾸기 전에 던진다. */
  function setSelected(placementId) {
    if (placementId !== null && !vehicles.children.some((m) => m.userData.placementId === placementId)) {
      throw new Error("강조할 차량이 화면에 없다");
    }
    for (const m of vehicles.children) {
      const on = m.userData.placementId === placementId;
      m.userData.selected = on;
      m.material.color.setHex(on ? COLOR.vehicleSelected : COLOR.vehicle);
    }
  }

  /** 강조한 차량 ID 배열. 색이 아니라 표시(userData.selected)를 읽는다. */
  const selectedIds = () => vehicles.children.filter((m) => m.userData.selected).map((m) => m.userData.placementId);

  /**
   * 추가 모드 동안 시점이 움직이지 않게 시점 조작을 끈다. 선택 도구에서는 켜 둔다(끌면 시점이
   * 돈다). 누름과 끌기의 판정은 app/press.js 가 한다(누른 뒤 좌표가 한 번이라도 바뀌면 끌기).
   */
  function setControlsEnabled(on) {
    controls.enabled = on;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    const errors = [];
    const cleanup = (action) => {
      try { action(); } catch (error) { errors.push(error); }
    };
    cleanup(() => extension?.dispose?.());
    cleanup(() => observer?.disconnect());
    cleanup(() => controls.removeEventListener("change", render));
    cleanup(() => controls.dispose());
    cleanup(() => disposeTree(content));
    cleanup(() => disposeTree(vehicles));
    cleanup(() => renderer.dispose());
    cleanup(() => renderer.domElement.remove());
    if (errors.length) throw new AggregateError(errors, "장면 자원 정리 중 오류가 발생했습니다.");
  }

  try {
    controls.addEventListener("change", render);
    observer = new ResizeObserver(resize);
    observer.observe(container);
    // 확장은 같은 렌더러·장면을 사용한다. 팩토리가 도중에 만든 자원은 팩토리가 정리한다.
    extension = viewExtension?.({ THREE, scene, renderer, camera, render }) ?? null;
    resize();
  } catch (error) {
    try {
      dispose();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "장면 초기화와 자원 정리에 실패했습니다.");
    }
    throw error;
  }

  return {
    show, showGisCandidates, fitView, projectPoint,
    dispose, render, pickGround, pickVehicle, addVehicle, vehicleIds, setSelected, selectedIds, setControlsEnabled,
    domElement: renderer.domElement,
  };
}
