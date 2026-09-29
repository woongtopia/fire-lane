/* GIS 중심선을 따라 그리는 표시용 단일 중앙선. 실제 차선 조사 자료가 아니다. */
const HALF_WIDTH = 0.09;

function ribbonPositions(position) {
  if (!position || position.itemSize < 3 || !Number.isInteger(position.count) || position.count < 0) {
    throw new Error("도로 중앙선에는 유효한 position 좌표가 필요합니다.");
  }
  const points = [];
  for (let i = 0; i < position.count; i++) {
    const point = [position.getX(i), position.getY(i), position.getZ(i)];
    if (!point.every(Number.isFinite)) throw new Error("도로 중앙선 좌표는 유한해야 합니다.");
    const previous = points.at(-1);
    if (!previous || previous[0] !== point[0] || previous[2] !== point[2]) points.push(point);
  }
  if (points.length < 2) return [];

  const positions = [], normals = [];
  const offset = (point, normal, side) => [point[0] + normal[0] * side, point[1], point[2] + normal[1] * side];
  const triangle = (a, b, c) => positions.push(...a, ...b, ...c);
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    const dx = b[0] - a[0], dz = b[2] - a[2], length = Math.hypot(dx, dz);
    if (!Number.isFinite(length) || length === 0) throw new Error("도로 중앙선 구간 길이가 유효하지 않습니다.");
    const normal = [-dz / length * HALF_WIDTH, dx / length * HALF_WIDTH];
    normals.push(normal);
    const leftA = offset(a, normal, 1), rightA = offset(a, normal, -1);
    const leftB = offset(b, normal, 1), rightB = offset(b, normal, -1);
    triangle(leftA, rightA, leftB);
    triangle(rightA, rightB, leftB);
  }
  const join = (point, before, after) => {
    if (before[0] * after[1] - before[1] * after[0] === 0) return;
    // 양쪽을 같은 크기로 bevel 연결한다. 급각에서도 긴 miter 돌출이 생기지 않는다.
    triangle(point, offset(point, before, 1), offset(point, after, 1));
    triangle(point, offset(point, before, -1), offset(point, after, -1));
  };
  for (let i = 1; i < points.length - 1; i++) join(points[i], normals[i - 1], normals[i]);
  const first = points[0], last = points.at(-1);
  if (points.length > 2 && first[0] === last[0] && first[2] === last[2]) {
    join(first, normals.at(-1), normals[0]);
  }
  return positions;
}

/** 원본 도로는 읽기만 한다. 새 도로별 Mesh는 숨긴 상태로 붙이며 반환 객체가 자원을 소유한다. */
export function createGisRoadMarkings(THREE, group) {
  const roads = [];
  group.traverse((object) => {
    if (object.userData?.role === "gis_road_centerline") roads.push(object);
  });
  const meshes = [], resources = new Set();
  let disposed = false;
  const own = (resource) => { resources.add(resource); return resource; };
  function dispose() {
    if (disposed) return;
    disposed = true;
    const errors = [];
    const attempt = (action) => { try { action(); } catch (error) { errors.push(error); } };
    for (const mesh of meshes) attempt(() => group.remove(mesh));
    for (const resource of resources) attempt(() => resource.dispose());
    resources.clear();
    meshes.length = 0;
    if (errors.length) throw new AggregateError(errors, "도로 중앙선 자원 정리에 실패했습니다.");
  }
  try {
    let material = null;
    for (const road of roads) {
      const positions = ribbonPositions(road.geometry?.getAttribute("position"));
      if (!positions.length) continue;
      if (!material) material = own(new THREE.MeshBasicMaterial({
        color: 0xf6cf32, side: THREE.DoubleSide, transparent: false, opacity: 1, toneMapped: false,
      }));
      const geometry = own(new THREE.BufferGeometry());
      geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(positions), 3));
      const mesh = new THREE.Mesh(geometry, material);
      mesh.name = "표시용 노란색 단일 중앙선";
      mesh.userData = { role: "gis_road_marking", id: road.userData.id, sourceId: road.userData.sourceId };
      mesh.visible = false;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      meshes.push(mesh);
    }
    // 원본 group 순회를 끝낸 뒤에만 추가한다.
    for (const mesh of meshes) group.add(mesh);
  } catch (error) {
    try { dispose(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "도로 중앙선 생성과 정리에 실패했습니다.");
    }
    throw error;
  }
  return {
    setVisible(value) {
      if (disposed) throw new Error("정리된 도로 중앙선입니다.");
      for (const mesh of meshes) mesh.visible = Boolean(value);
    },
    dispose,
  };
}
