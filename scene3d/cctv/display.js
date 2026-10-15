/* 기존 뷰의 scene·WebGLRenderer를 빌려 쓰는 CCTV 표시 확장. GIS·편집 상태를 소유하지 않는다. */
import { groundToWorldXYZ } from "../view/ground-frame.js";
import { cameraGeometry } from "./camera-math.js";
import { trialSettings } from "./review-data.js";

function disposeTree(root) {
  root.traverse((object) => {
    object.geometry?.dispose();
    if (object.material) [].concat(object.material).forEach((material) => material.dispose());
  });
  root.clear();
}

/** 같은 canvas 안에 미리보기를 그린 뒤 주 장면의 렌더 상태를 반드시 복원한다. */
export function renderCctvPreview({ renderer, scene, camera, group, previewElement, viewport, scissor, clipElements = [] }) {
  if (previewElement.closest("[hidden]")) return;
  const canvas = renderer.domElement.getBoundingClientRect();
  const rect = previewElement.getBoundingClientRect();
  if (!canvas.width || !canvas.height || !rect.width || !rect.height) return;
  const x = rect.left - canvas.left, y = canvas.bottom - rect.bottom;
  let left = Math.max(canvas.left, rect.left), top = Math.max(canvas.top, rect.top);
  let right = Math.min(canvas.left + canvas.width, rect.left + rect.width);
  let bottom = Math.min(canvas.bottom, rect.bottom);
  for (const element of clipElements) {
    if (element.hidden || element.closest?.("[hidden]")) return;
    const clip = element.getBoundingClientRect();
    // client 영역은 테두리·스크롤바를 제외한다. 축소된 카드에서도 전체 영상 비율은 보존한다.
    const clipLeft = clip.left + (element.clientLeft ?? 0);
    const clipTop = clip.top + (element.clientTop ?? 0);
    left = Math.max(left, clipLeft);
    top = Math.max(top, clipTop);
    right = Math.min(right, clipLeft + (element.clientWidth ?? clip.width));
    bottom = Math.min(bottom, clipTop + (element.clientHeight ?? clip.height));
  }
  const clippedX = left - canvas.left, clippedY = canvas.bottom - bottom;
  const clippedW = right - left, clippedH = bottom - top;
  if (clippedW <= 0 || clippedH <= 0) return;
  renderer.getViewport(viewport);
  renderer.getScissor(scissor);
  const scissorTest = renderer.getScissorTest(), visible = group.visible;
  try {
    // DOM과 viewport/scissor는 모두 CSS 픽셀이다. DPR을 두 번 적용하지 않는다.
    renderer.setViewport(x, y, rect.width, rect.height);
    renderer.setScissor(clippedX, clippedY, clippedW, clippedH);
    renderer.setScissorTest(true);
    group.visible = false; // 위치 표식과 시야 보조선은 가상 화면에 넣지 않는다.
    renderer.render(scene, camera);
  } finally {
    group.visible = visible;
    renderer.setViewport(viewport);
    renderer.setScissor(scissor);
    renderer.setScissorTest(scissorTest);
  }
}

export function createCctvDisplay({ THREE, scene, renderer }, { cameras, roadSites, previewElement, previewClipElements = [] }) {
  const group = new THREE.Group();
  group.name = "GIS 등록 위치와 가까운 도로의 임시 CCTV 시점";
  group.userData.excludeFromCctvCapture = true;
  const markers = new THREE.Group(), frustum = new THREE.Group();
  group.add(markers, frustum);
  const settings = new Map();
  const markerMaterials = new Map();
  const coLocatedBodies = new Map();
  const previewCamera = new THREE.PerspectiveCamera();
  let selected = null;
  let disposed = false;
  const viewport = new THREE.Vector4(), scissor = new THREE.Vector4();

  const mesh = (geometry, color) => new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color }));
  try {
    for (const record of cameras) {
      const roadSite = roadSites.get(record.id);
      const original = new THREE.Mesh(new THREE.RingGeometry(1.1, 1.8, 32),
        new THREE.MeshBasicMaterial({ color: 0x377d90, side: THREE.DoubleSide }));
      original.name = `${record.id}:original-gis-position`;
      original.rotation.x = -Math.PI / 2;
      original.position.set(...groundToWorldXYZ(record.position, 0.14));
      markers.add(original);
      for (const direction of roadSite.directions) {
        const config = trialSettings(direction);
        settings.set(direction.id, { siteId: record.id, config });
        const pose = cameraGeometry(config);
        const marker = new THREE.Group();
        marker.name = direction.id;
        marker.userData = { role: "virtual-cctv-direction", siteId: record.id, directionId: direction.id,
          sourceFeatureIndex: record.source_feature_index,
          positionStatus: roadSite.evidence?.position_status ?? "TRIAL_ROAD_POSITION" };
        markers.add(marker); // 생성 도중 실패해도 이 지점의 앞서 만든 자원을 회수한다.
        const positionKey = JSON.stringify([record.id, config.position, config.height_m]);
        if (!coLocatedBodies.has(positionKey)) coLocatedBodies.set(positionKey, []);
        const bodies = coLocatedBodies.get(positionKey);
        // 지주·하우징 치수는 위치를 알아보기 위한 아이콘 크기이며 실제 장비 모델이 아니다.
        if (!bodies.length) {
          const pole = mesh(new THREE.CylinderGeometry(0.09, 0.14, config.height_m, 10), 0x83949a);
          pole.position.set(...groundToWorldXYZ(config.position, config.height_m / 2));
          marker.add(pole);
        }
        // 같은 좌표의 여러 방향은 장비 외형 하나만 표시해 겹친 면의 깜빡임을 막는다.
        const body = new THREE.Group();
        body.name = `${direction.id}:body`;
        body.visible = bodies.length === 0;
        bodies.push({ id: direction.id, body });
        marker.add(body);
        const housing = mesh(new THREE.BoxGeometry(0.8, 0.65, 1.5), 0xe3a343);
        housing.position.set(...pose.position);
        housing.up.set(...pose.up);
        housing.lookAt(new THREE.Vector3(...pose.position).add(new THREE.Vector3(...pose.forward)));
        body.add(housing);
        const dot = mesh(new THREE.SphereGeometry(0.26, 12, 8), 0x263f48);
        dot.position.copy(housing.position).addScaledVector(new THREE.Vector3(...pose.forward), 0.8);
        body.add(dot);
        const base = new THREE.Mesh(new THREE.RingGeometry(0.9, 1.5, 32),
          new THREE.MeshBasicMaterial({ color: 0xc18a39, side: THREE.DoubleSide }));
        base.rotation.x = -Math.PI / 2;
        base.position.set(...groundToWorldXYZ(config.position, 0.13));
        body.add(base);
        const arrow = new THREE.ArrowHelper(new THREE.Vector3(...pose.forward), new THREE.Vector3(...pose.position), 8, 0xc8ad83, 1.7, 0.8);
        marker.add(arrow);
        if (Math.hypot(...config.position.map((n, i) => n - record.position[i])) > 0.1) {
          const link = new THREE.Line(new THREE.BufferGeometry().setFromPoints(
            [record.position, config.position].map((p) => new THREE.Vector3(...groundToWorldXYZ(p, 0.17)))),
          new THREE.LineDashedMaterial({ color: 0x759ca5, dashSize: 0.8, gapSize: 0.7, transparent: true, opacity: 0.65 }));
          link.computeLineDistances();
          marker.add(link);
        }
        markerMaterials.set(direction.id, [housing.material, base.material, arrow.line.material, arrow.cone.material]);
      }
    }
    scene.add(group);
  } catch (error) {
    disposeTree(group);
    throw error;
  }

  function select(siteId, directionId) {
    if (disposed) throw new Error("정리된 CCTV 표시입니다.");
    const setting = settings.get(directionId);
    if (!setting || setting.siteId !== siteId) throw new Error(`없는 CCTV 가상 방향: ${directionId}`);
    const { config } = setting;
    const pose = cameraGeometry(config);
    disposeTree(frustum);
    selected = directionId;
    for (const bodies of coLocatedBodies.values()) {
      const visible = bodies.find((entry) => entry.id === directionId) ?? bodies[0];
      for (const entry of bodies) entry.body.visible = entry === visible;
    }
    for (const [key, materials] of markerMaterials) materials.forEach((m) => m.color.set(key === directionId ? 0xb87316 : 0xc8ad83));
    previewCamera.fov = pose.vertical_fov_deg;
    previewCamera.aspect = config.aspect_ratio;
    previewCamera.near = pose.near;
    previewCamera.far = pose.far;
    previewCamera.position.set(...pose.position);
    previewCamera.up.set(...pose.up);
    previewCamera.lookAt(new THREE.Vector3(...pose.position).add(new THREE.Vector3(...pose.forward)));
    previewCamera.updateProjectionMatrix();
    previewCamera.updateMatrixWorld(true);

    const corners = [-1, 1].flatMap((z) => [[-1, -1], [1, -1], [1, 1], [-1, 1]]
      .map(([x, y]) => new THREE.Vector3(x, y, z).unproject(previewCamera)));
    const indices = [[0,1],[1,2],[2,3],[3,0],[4,5],[5,6],[6,7],[7,4],[0,4],[1,5],[2,6],[3,7]];
    const outline = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(indices.flatMap(([a,b]) => [corners[a], corners[b]])),
      new THREE.LineBasicMaterial({ color: 0xba7b22, transparent: true, opacity: 0.38 }));
    frustum.add(outline);
    const direction = new THREE.ArrowHelper(new THREE.Vector3(...pose.forward), new THREE.Vector3(...pose.position), 12, 0xac6410, 2, 1);
    frustum.add(direction);
    if (pose.ground_polygon.length >= 3) {
      const shape = new THREE.Shape();
      pose.ground_polygon.forEach(([e, n], i) => i ? shape.lineTo(e, n) : shape.moveTo(e, n));
      shape.closePath();
      const geometry = new THREE.ShapeGeometry(shape);
      geometry.rotateX(-Math.PI / 2);
      geometry.translate(0, 0.11, 0);
      frustum.add(new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
        color: 0xf1b848, transparent: true, opacity: 0.17, depthWrite: false, side: THREE.DoubleSide,
      })));
      const ring = new THREE.BufferGeometry().setFromPoints(pose.ground_polygon.map((p) => new THREE.Vector3(...groundToWorldXYZ(p, 0.12))));
      frustum.add(new THREE.LineLoop(ring, new THREE.LineBasicMaterial({ color: 0xd69a36, transparent: true, opacity: 0.65 })));
    }
    return { config, pose };
  }

  function render() {
    if (disposed || selected === null) return;
    renderCctvPreview({ renderer, scene, camera: previewCamera, group, previewElement, viewport, scissor,
      clipElements: previewClipElements });
  }

  return {
    select, render,
    getSelectedCapture() {
      if (disposed) throw new Error("정리된 CCTV 표시입니다.");
      if (selected === null) throw new Error("촬영할 CCTV 방향을 먼저 선택해 주세요.");
      const { siteId, config } = settings.get(selected);
      const snapshot = { ...config, position: config.position.slice() };
      return { siteId, directionId: selected, config: snapshot, pose: cameraGeometry(snapshot),
        camera: previewCamera.clone(), settingsStatus: "TRIAL_NOT_FIELD_VERIFIED" };
    },
    setFrustumVisible(value) { frustum.visible = Boolean(value); },
    dispose() {
      if (disposed) return;
      disposed = true;
      scene.remove(group);
      disposeTree(group);
      markerMaterials.clear();
      coLocatedBodies.clear();
      settings.clear();
    },
  };
}
