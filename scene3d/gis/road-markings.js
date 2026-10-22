/* 표시 도로 면의 양쪽 경계만 도색한다. 도로 중심 기하는 다른 기능의 입력으로 보존한다. */
import { createRoadPaintMaterial } from "./surface-materials.js";

const EDGE_HALF_WIDTH = 0.09;
const EDGE_LIFT = 0.065;

function ribbonPositions(position, halfWidth = EDGE_HALF_WIDTH) {
  if (!position || position.itemSize < 3 || !Number.isInteger(position.count) || position.count < 0) {
    throw new Error("도로 경계선에는 유효한 position 좌표가 필요합니다.");
  }
  const points = [];
  for (let i = 0; i < position.count; i++) {
    const point = [position.getX(i), position.getY(i), position.getZ(i)];
    if (!point.every(Number.isFinite)) throw new Error("도로 경계선 좌표는 유한해야 합니다.");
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
    if (!Number.isFinite(length) || length === 0) throw new Error("도로 경계선 구간 길이가 유효하지 않습니다.");
    const normal = [-dz / length * halfWidth, dx / length * halfWidth];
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

function boundaryPositions(segments) {
  if (!Array.isArray(segments)) throw new Error("도로 경계선 구간 배열이 필요합니다.");
  const positions = [];
  for (const segment of segments) {
    if (!Array.isArray(segment) || segment.length !== 2
        || !segment.every((point) => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite))) {
      throw new Error("도로 경계선 좌표는 유한한 [동, 북]이어야 합니다.");
    }
    positions.push(...ribbonPositions({
      count: 2, itemSize: 3, getX: (i) => segment[i][0], getY: () => EDGE_LIFT, getZ: (i) => -segment[i][1],
    }, EDGE_HALF_WIDTH));
  }
  return positions;
}

/** 원본 도로는 읽기만 한다. 새 도로별 Mesh는 숨긴 상태로 붙이며 반환 객체가 자원을 소유한다. */
export function createGisRoadMarkings(THREE, group) {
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
    if (errors.length) throw new AggregateError(errors, "도로 표시선 자원 정리에 실패했습니다.");
  }
  try {
    let material;
    const addMarking = (positions, data) => {
      if (!positions.length) return;
      material ??= own(createRoadPaintMaterial(THREE, true)).material;
      const geometry = own(new THREE.BufferGeometry());
      const vertices = new Float32Array(positions);
      geometry.setAttribute("position", new THREE.BufferAttribute(vertices, 3));
      const normals = new Float32Array(positions.length), uv = new Float32Array(positions.length / 3 * 2);
      // Ribbons and bevel joins have different windings. Preserve all original
      // positions and winding, but make normals agree with each triangle so
      // DoubleSide's backface flip still lights the visible top of the paint.
      for (let i = 0; i < vertices.length; i += 9) {
        const abX = vertices[i + 3] - vertices[i], abY = vertices[i + 4] - vertices[i + 1], abZ = vertices[i + 5] - vertices[i + 2];
        const acX = vertices[i + 6] - vertices[i], acY = vertices[i + 7] - vertices[i + 1], acZ = vertices[i + 8] - vertices[i + 2];
        const x = abY * acZ - abZ * acY, y = abZ * acX - abX * acZ, z = abX * acY - abY * acX;
        const length = Math.hypot(x, y, z);
        if (length > 0) for (let offset = 0; offset < 9; offset += 3) {
          normals.set([x / length, y / length, z / length], i + offset);
        }
      }
      for (let i = 0; i < positions.length / 3; i++) {
        uv[i * 2] = positions[i * 3];
        uv[i * 2 + 1] = -positions[i * 3 + 2];
      }
      geometry.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
      geometry.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
      const mesh = new THREE.Mesh(geometry, material);
      mesh.name = "표시 도로 면의 흰색 양쪽 경계선";
      mesh.userData = { role: "gis_road_edge_marking",
        id: data.id, sourceId: data.sourceId, widthM: data.widthM, widthStatus: data.widthStatus };
      mesh.visible = false;
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      meshes.push(mesh);
    };
    for (const boundary of group.userData?.roadBoundarySegments ?? []) {
      // 페인트는 도로 안쪽에 둔다. 정확한 폭 경계인 segments는 표시 두께로 이동하지 않는다.
      addMarking(boundaryPositions(boundary.paintSegments ?? boundary.segments), boundary);
    }
    // 모든 경계를 검증한 뒤 생성한 표시선만 추가한다.
    for (const mesh of meshes) group.add(mesh);
  } catch (error) {
    try { dispose(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "도로 표시선 생성과 정리에 실패했습니다.");
    }
    throw error;
  }
  return {
    setVisible(value) {
      if (disposed) throw new Error("정리된 도로 표시선입니다.");
      for (const mesh of meshes) mesh.visible = Boolean(value);
    },
    dispose,
  };
}
