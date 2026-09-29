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
   ★ addVehicle·restoreVehicle 은 같은 생성·삽입 함수를 쓴다. 도형·재질·위치를 장면 밖에서
     만든 뒤 붙인다. 추가는 맨 뒤, 삭제 되돌리기는 원래 순서에 새 객체로 넣는다. 예외가 나면
     새 객체만 빼고 자원을 정리한다. 제거까지 실패해 객체가 남으면 사용 중 자원은 해제하지
     않고 오류를 전달해 편집기가 대조·차단하게 한다. 그리기(render)는 앱이 따로 부른다.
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
   ★ 차량 이동: moveVehicle 은 옮길 차량을 먼저 찾고 새 자세를 모두 계산한 뒤 위치·회전·
     방향 표시를 한 번에 바꾼다. 없는 ID거나 계산이 실패하면 아무것도 바꾸기 전에 던진다.
     vehiclePose 는 표시된 상자의 실제 위치에서 중심을 되읽는다(방향은 함께 적어 둔 값).
     끄는 동안 pickGround 에 끌고 있는 차의 ID 를 넘기면 그 차는 가림 물체에서 뺀다(원래
     자리를 비우는 중이라 조금만 옮길 때 자기 몸에 가려 지면을 못 찾지 않게).
   ★ 미리보기(반투명 상자)는 vehicles 와 따로 둔 previews 그룹의 상자 하나다. 광선 판정과
     차량 목록 대조에 들어가지 않는다. 놓을 수 있으면 차량색(청록), 없으면 빨강이다.
   ★ 회전 고리: 선택한 차 둘레에 눕힌 고리와 앞 방향 화살표 하나다(handles 그룹). vehicles·content
     와 따로 두어 차량 목록 대조·가림 판정에 들어가지 않는다. showRotateHandle 은 자세를 먼저 모두
     계산한 뒤 바꾼다. 앱이 확정 기록(평소) 또는 회전 미리보기 자세(고리를 끄는 동안)를 넘긴다.
     pickRotateHandle 은 고리가 가림 물체보다 가까울 때만 true 다(ground-frame.js decideHandlePick).
     pickGroundPlane 은 가림·캔버스 밖을 따지지 않은 지면 평면 점으로, 고리를 끄는 방향 계산에만 쓴다.
   ★ 차량 삭제: removeVehicle 은 대상과 해제할 자원을 먼저 확인하고 그 차량만 그룹에서 뺀다.
     차량별 도형·재질은 addVehicle 에서 따로 만든 자원이므로 대상 것만 해제한다. 그룹에서
     빠지면 선택 표시도 목록에서 함께 사라진다. 삭제·자원 해제가 일부만 끝나면 예외를 전달해
     편집기가 화면 목록과 메모리를 대조하도록 한다. 남은 차량·기반 객체·미리보기는 건드리지 않는다.
   ════════════════════════════════════════════════════════════ */
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { PICK_CAUSE, VEHICLE_PICK_CAUSE } from "../core/editor.js";
// 진욱 님 화면 검사(cctv/view-extension.test.mjs)는 한 줄 import 만 걷어 내고 실행하므로 한 줄로 둔다.
import { BLOCKING_ROLES, ROTATE_HANDLE, boxPose, decideGroundPick, decideHandlePick, decideVehiclePick, groundToWorldXYZ, handlePose, insideView, worldToGround } from "./ground-frame.js";
import { createGisObjects } from "../gis/objects.js";
import { createGisAppearance } from "../gis/appearance.js";
import { configureGisDaylight } from "../gis/daylight.js";

const COLOR = Object.freeze({
  background: 0xeef1f4, ground: 0xdfe3e8, road: 0x8a9099, building: 0xd8cbb5,
  editFill: 0xf59e0b, editLine: 0xb45309, cctv: 0x2563eb, vehicle: 0x0f766e,
  // 선택 강조. 표시용 색이며 판정 숫자가 아니다. 기본 차량(청록)·편집 구역(주황)·CCTV(파랑)·
  // 겹침 경고로 읽힐 빨강과 구분되는 보라를 쓴다.
  vehicleSelected: 0x7c3aed,
  // 미리보기. 놓을 수 없으면 빨강. 표시용 색·투명도이며 판정 숫자가 아니다.
  previewBad: 0xdc2626,
});
const PREVIEW_OPACITY = 0.45;
// 회전 고리. 편집 구역 면(0.03)·테두리(0.05)보다 조금 위에 그린다. 표시용 높이·투명도이며 판정 숫자가 아니다.
const HANDLE_LIFT = 0.07;
const HANDLE_OPACITY = 0.6;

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

// 자율 콜백(시점·크기 변경)의 오류는 onError 가 있으면 앱에 전달한다(편집 화면은 반드시 넘긴다).
// 없으면 기존처럼 예외가 그대로 나간다(GIS·GCTV 검토 화면). 뷰가 편집 상태나 로그를 직접 다루지 않는다.
export function createInterimView(container, { onRender, viewExtension, onError } = {}) {
  if (onError !== undefined && typeof onError !== "function") throw new TypeError("화면 오류 처리기는 함수여야 한다");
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
  const previews = new THREE.Group();
  const handles = new THREE.Group();
  scene.add(content, vehicles, previews, handles);
  let ghost = null;  // 미리보기 상자. 처음 보일 때 만든다
  let handle = null;  // 회전 고리(고리·화살표). 처음 보일 때 만든다
  const raycaster = new THREE.Raycaster();
  const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  let shown = false;
  let gisReview = false;
  let gisBounds = null;
  let gisMaxHeight = 0;
  let gisAppearance = null;
  let clearDaylight = null;
  let appearanceMode = "data";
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
  // 공개 render는 예외를 호출자에게 돌려준다. 복구 재그리기까지 이 경계로 감싸면
  // 재그리기 실패 → 오류 보고 → 재그리기가 재귀하므로 자율 콜백만 감싼다.
  const guarded = (fn) => (onError ? () => {
    try { fn(); } catch (error) { onError(error); }
  } : fn);
  const onControlChange = guarded(render);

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
    const prepared = createGisObjects(THREE, data, { photoReference: true }); // 빈/비유한 좌표는 content·camera 변경 전에 거부한다.
    shown = true;
    gisReview = true;
    gisBounds = prepared.bounds;
    gisMaxHeight = prepared.maxHeight ?? 0;
    content.add(prepared.group);
    controls.maxPolarAngle = Math.PI / 2 - 0.04;
    scene.background.set(0xf1f3f3);
    gisAppearance = createGisAppearance(THREE, prepared.group);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    setGisAppearance("realistic");
    fitView("perspective");
  }

  /** 같은 GIS 형상의 재질/자료 색상 전환. 실제 현장 외관을 확정하지 않는다. */
  function setGisAppearance(mode) {
    if (disposed || !gisAppearance) throw new Error("GIS 화면 준비 후 표시 방식을 바꿀 수 있습니다.");
    if (!["realistic", "data"].includes(mode)) throw new Error("지원하지 않는 표시 방식입니다.");
    if (mode === appearanceMode) return;
    if (mode === "realistic") {
      clearDaylight = configureGisDaylight(THREE, { renderer, scene, sun, bounds: gisBounds, maxHeight: gisMaxHeight });
    } else {
      clearDaylight?.();
      clearDaylight = null;
    }
    gisAppearance.setMode(mode);
    appearanceMode = mode;
    render();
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
    // 수백 m 전체뷰에서도 도로와 6 cm 아래 표시용 바닥의 깊이를 구분한다.
    // GCTV 광학 카메라는 별도이며 이 관찰 카메라의 near만 조정한다.
    camera.near = Math.max(span / 100, 0.1);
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

  /** 화면 좌표로 광선을 맞춘다(raycaster). 화면 크기가 0이면 false. */
  function aim(clientX, clientY) {
    const rect = renderer.domElement.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return false;
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    return true;
  }

  /**
   * 화면 좌표에서 광선을 쏜다. 화면 크기가 0이면 null. ignoreId 차량은 가림 물체에서 뺀다.
   * → { blocker: { role, distance, placementId } | null, groundDistance, groundPoint }
   */
  function cast(clientX, clientY, ignoreId = null) {
    if (!aim(clientX, clientY)) return null;
    const blockers = [...content.children, ...vehicles.children]
      .filter((o) => o.isMesh && Object.hasOwn(BLOCKING_ROLES, o.userData.role)
        && (ignoreId === null || o.userData.placementId !== ignoreId));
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

  /**
   * 화면 좌표 → { ok: true, point: [동, 북] } | { ok: false, cause }.
   * ignoreId 는 끌고 있는 차량 ID(가림 물체에서 뺀다). 캔버스 밖 좌표는 지면 점을 내지 않는다.
   * GIS 후보 검토 화면은 읽기 전용이라 지면 점을 내지 않는다.
   */
  function pickGround(clientX, clientY, ignoreId = null) {
    if (gisReview) return { ok: false, cause: "GIS_READ_ONLY" };
    const rect = renderer.domElement.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return { ok: false, cause: PICK_CAUSE.VIEW_HAS_NO_SIZE };
    if (!insideView(clientX, clientY, rect)) return { ok: false, cause: PICK_CAUSE.OUTSIDE_VIEW };
    const c = cast(clientX, clientY, ignoreId);
    if (!c) return { ok: false, cause: PICK_CAUSE.VIEW_HAS_NO_SIZE };
    return decideGroundPick(c.blocker, c.groundDistance, c.groundPoint);
  }

  /** 화면 좌표 → { ok: true, placementId } | { ok: false, cause } */
  function pickVehicle(clientX, clientY) {
    const c = cast(clientX, clientY);
    if (!c) return { ok: false, cause: VEHICLE_PICK_CAUSE.VIEW_HAS_NO_SIZE };
    return decideVehiclePick(c.blocker, c.groundDistance);
  }

  /** 화면 좌표가 보이는 회전 고리를 누르는가. 캔버스 밖·숨긴 고리·앞을 가린 물체면 false. */
  function pickRotateHandle(clientX, clientY) {
    if (!handle?.visible) return false;  // 광선 판정은 숨김 여부를 보지 않는다
    const rect = renderer.domElement.getBoundingClientRect();
    if (!insideView(clientX, clientY, rect)) return false;
    const c = cast(clientX, clientY);
    if (!c) return false;
    const hit = raycaster.intersectObjects(handle.children, false)[0];
    return decideHandlePick(hit ? hit.distance : null, c.blocker);
  }

  /**
   * 화면 좌표의 광선이 지면 평면(y = 0)과 만나는 점. 가림 물체·캔버스 밖을 따지지 않는다(고리를 끄는
   * 방향 계산용이며 배치 지점이 아니다). → { ok: true, point: [동, 북] } | { ok: false }
   */
  function pickGroundPlane(clientX, clientY) {
    if (gisReview || !aim(clientX, clientY)) return { ok: false };
    const hit = new THREE.Vector3();
    if (raycaster.ray.intersectPlane(groundPlane, hit) === null) return { ok: false };
    return { ok: true, point: worldToGround(hit.x, hit.z) };
  }

  /**
   * 회전 고리 한 벌. 고리와 화살표(앞 방향 +x)를 반지름 1(= 차량 반 대각선, ROTATE_HANDLE) 기준으로 눕혀 만들고 크기는
   * scale 로 맞춘다. 만들다 실패하면 화면에 붙이지 않고 그때까지 만든 도형·재질을 해제한 뒤 던진다(차량 생성과 같다).
   */
  function makeHandle() {
    const created = [];  // 만든 도형·재질. 화면에 붙기 전에 실패하면 이것만 해제한다
    const keep = (resource) => {
      created.push(resource);
      return resource;
    };
    const material = () => new THREE.MeshBasicMaterial({ color: COLOR.vehicleSelected, transparent: true,
      opacity: HANDLE_OPACITY, depthWrite: false, side: THREE.DoubleSide });
    const group = new THREE.Group();
    try {
      const { inner, outer, arrow } = ROTATE_HANDLE;
      const tip = new THREE.Shape();
      tip.moveTo(outer + arrow, 0);
      tip.lineTo(inner, arrow);
      tip.lineTo(inner, -arrow);
      tip.closePath();
      for (const make of [() => new THREE.RingGeometry(inner, outer, 64), () => new THREE.ShapeGeometry(tip)]) {
        const geometry = keep(make());
        const mesh = new THREE.Mesh(flat(geometry, 0), keep(material()));
        mesh.userData.role = "rotate_handle";
        group.add(mesh);
      }
      group.visible = false;
      handles.add(group);
      return group;
    } catch (e) {
      // 화면에 붙은 뒤의 예외면 그 자원은 전체 정리(dispose)가 해제한다. 쓰일 수 있는 자원을 여기서 해제하지 않는다.
      if (handles.children.includes(group)) throw e;
      const failures = [e];
      for (const resource of created) {
        try { resource.dispose(); } catch (cleanupError) { failures.push(cleanupError); }
      }
      if (failures.length > 1) throw new AggregateError(failures, "회전 고리 생성과 오류 정리가 실패했다");
      throw e;
    }
  }

  /** 회전 고리를 pose({ center_m, heading_deg, dimensions_m }) 둘레에 보인다. 화살표가 차량 앞을 가리킨다. */
  function showRotateHandle(pose) {
    const p = handlePose(pose, HANDLE_LIFT);  // 계산이 실패하면 고리를 바꾸기 전에 던진다
    if (!handle) handle = makeHandle();
    handle.scale.set(p.radius, 1, p.radius);
    handle.rotation.y = p.yaw;
    handle.position.set(...p.position);
    handle.visible = true;
  }

  function hideRotateHandle() {
    if (handle) handle.visible = false;
  }

  /** 새 상자 하나를 지정한 순서에 넣는다. 기존 차량의 객체·강조·상대 순서는 바꾸지 않는다. */
  function insertVehicle(record, index) {
    if (gisReview) throw new Error("GIS 후보 검토에서는 차량을 편집하지 않는다");
    if (!Number.isInteger(index) || index < 0 || index > vehicles.children.length) {
      throw new RangeError("차량을 복원할 순서가 올바르지 않다");
    }
    if (vehicles.children.some((m) => m.userData.placementId === record.placement_id)) {
      throw new Error(`이미 있는 차량 ID: ${record.placement_id}`);
    }
    const pose = boxPose(record);  // 계산이 실패하면 자원을 만들거나 화면을 바꾸기 전에 던진다.
    let geometry, material, mesh;
    try {
      geometry = new THREE.BoxGeometry(...pose.size);
      material = new THREE.MeshStandardMaterial({ color: COLOR.vehicle });
      mesh = new THREE.Mesh(geometry, material);
      mesh.rotation.y = pose.yaw;
      mesh.position.set(...pose.position);
      mesh.userData.role = "vehicle";
      mesh.userData.placementId = record.placement_id;
      mesh.userData.headingDeg = record.heading_deg;
      mesh.userData.selected = false;
      vehicles.add(mesh);
      const attached = vehicles.children.indexOf(mesh);
      if (attached === -1 || mesh.parent !== vehicles) throw new Error("차량이 화면에 연결되지 않았다");
      if (attached !== index) {
        // Group.add 가 설정한 부모는 유지하고 새 객체 하나의 순서만 옮긴다.
        vehicles.children.splice(attached, 1);
        vehicles.children.splice(index, 0, mesh);
      }
    } catch (e) {
      const failures = [e];
      if (mesh && vehicles.children.includes(mesh)) {
        try { vehicles.remove(mesh); } catch (cleanupError) { failures.push(cleanupError); }
      }
      // 부착 중 예외라도 화면에 남은 객체의 자원은 해제하지 않는다. core 가 부분 실패를 판정한다.
      if (!mesh || !vehicles.children.includes(mesh)) {
        for (const resource of [geometry, material]) {
          try { resource?.dispose(); } catch (cleanupError) { failures.push(cleanupError); }
        }
      }
      if (failures.length > 1) throw new AggregateError(failures, "차량 삽입과 오류 정리가 실패했다");
      throw e;
    }
  }

  /** 새 확정 차량은 항상 맨 뒤에 붙인다. */
  function addVehicle(record) {
    insertVehicle(record, vehicles.children.length);
  }

  /** 삭제 되돌리기: 해제한 객체를 재사용하지 않고 원래 ID·순서의 새 상자를 만든다. */
  function restoreVehicle(record, index) {
    insertVehicle(record, index);
  }

  const vehicleIds = () => vehicles.children.map((m) => m.userData.placementId);
  const vehicleMesh = (id) => vehicles.children.find((m) => m.userData.placementId === id);

  /** 차량 하나를 제거하고 그 차량의 도형·재질만 해제한다. 없는 ID면 아무것도 바꾸지 않는다. */
  function removeVehicle(placementId) {
    const mesh = vehicleMesh(placementId);
    if (!mesh) throw new Error("지울 차량이 화면에 없다");
    // 현재 상자는 차량마다 독립 자원을 쓴다. 제거 전에 해제할 자원과 함수를 모두 확인한다.
    const resources = [...new Set([mesh.geometry, ...[].concat(mesh.material)])];
    if (resources.some((resource) => !resource || typeof resource.dispose !== "function")) {
      throw new TypeError("지울 차량의 도형·재질을 해제할 수 없다");
    }
    const failures = [];
    try { vehicles.remove(mesh); } catch (e) { failures.push(e); }
    if (vehicles.children.includes(mesh)) {
      // 아직 그려질 수 있는 자원을 해제하지 않는다. 호출자가 삭제 실패로 처리한다.
      if (failures.length) throw failures[0];
      throw new Error("차량이 화면에서 제거되지 않았다");
    }
    // 제거 알림이나 자원 하나의 해제가 실패해도 나머지 자원 해제를 시도한다. 실패는 숨기지 않는다.
    for (const resource of resources) {
      try { resource.dispose(); } catch (e) { failures.push(e); }
    }
    if (failures.length) throw failures[0];
  }

  /** 같은 ID 차량을 새 확정 기록의 자리·방향으로 옮긴다. 강조·목록 순서는 바꾸지 않는다. */
  function moveVehicle(record) {
    const mesh = vehicleMesh(record.placement_id);
    if (!mesh) throw new Error("옮길 차량이 화면에 없다");
    const pose = boxPose(record);  // 계산이 실패하면 아무것도 바꾸기 전에 던진다
    mesh.rotation.y = pose.yaw;
    mesh.position.set(...pose.position);
    mesh.userData.headingDeg = record.heading_deg;
  }

  /** 화면 차량의 { center_m, heading_deg }. 중심은 표시된 상자의 위치에서 되읽는다. 없으면 null. */
  function vehiclePose(id) {
    const mesh = vehicleMesh(id);
    return mesh ? { center_m: worldToGround(mesh.position.x, mesh.position.z), heading_deg: mesh.userData.headingDeg } : null;
  }

  /** 미리보기 상자를 pose({ center_m, heading_deg, dimensions_m }) 에 보인다. ok 가 아니면 빨강. */
  function showPreview(pose, ok) {
    const p = boxPose(pose);
    if (!ghost) {
      ghost = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({
        transparent: true, opacity: PREVIEW_OPACITY, depthWrite: false }));
      ghost.userData.role = "preview";
      previews.add(ghost);
    }
    ghost.scale.set(...p.size);
    ghost.rotation.y = p.yaw;
    ghost.position.set(...p.position);
    ghost.material.color.setHex(ok ? COLOR.vehicle : COLOR.previewBad);
    ghost.visible = true;
  }

  function hidePreview() {
    if (ghost) ghost.visible = false;
  }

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
   * 추가 모드 동안과 선택한 차나 그 회전 고리를 누른 동안 시점이 움직이지 않게 시점 조작을 끈다. 그 밖의
   * 선택 도구에서는 켜 둔다(끌면 시점이 돈다). 누름과 끌기의 판정은 app/press.js 가 한다.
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
    cleanup(() => controls.removeEventListener("change", onControlChange));
    cleanup(() => controls.dispose());
    cleanup(() => clearDaylight?.());
    cleanup(() => gisAppearance?.dispose());
    cleanup(() => disposeTree(content));
    cleanup(() => disposeTree(vehicles));
    cleanup(() => disposeTree(previews));
    ghost = null;
    cleanup(() => disposeTree(handles));
    handle = null;
    cleanup(() => renderer.dispose());
    cleanup(() => renderer.domElement.remove());
    if (errors.length) throw new AggregateError(errors, "장면 자원 정리 중 오류가 발생했습니다.");
  }

  try {
    controls.addEventListener("change", onControlChange);
    observer = new ResizeObserver(guarded(resize));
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
    show, showGisCandidates, fitView, projectPoint, setGisAppearance,
    getGisAppearance: () => appearanceMode,
    dispose, render, pickGround, pickVehicle, addVehicle, restoreVehicle, removeVehicle, vehicleIds, setSelected, selectedIds,
    moveVehicle, vehiclePose, showPreview, hidePreview, setControlsEnabled,
    showRotateHandle, hideRotateHandle, pickRotateHandle, pickGroundPlane,
    domElement: renderer.domElement,
  };
}
