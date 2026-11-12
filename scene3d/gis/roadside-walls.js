/* 도로의 노출된 양측 경계에 놓는 가상 벽. 원본 면·폭·배치 허용 구역은 수정하지 않는다. */
import { groundToWorldXYZ } from "../view/ground-frame.js";

const WHITE_WALL_SURFACE = Object.freeze({
  revision: "matte-white-v1", color: "#ffffff", pattern: "UNIFORM_NO_TEXTURE",
  roughness: 1, metalness: 0, color_map: false, bump_map: false,
  basis: "USER_REQUESTED_DISPLAY_NOT_SURVEYED",
});

export const ROAD_SIDE_WALL_SPEC = Object.freeze({
  revision: "roadside-walls-v5-white-matte",
  road_width_lt_m: 6,
  road_width_basis: "GIS_DERIVED_MIN_WIDTH",
  height_m: 10,
  color: WHITE_WALL_SURFACE.color,
  surface: WHITE_WALL_SURFACE,
  thickness_m: 0,
  geometry: "DOUBLE_SIDED_VERTICAL_SURFACE",
  basis: "USER_REQUESTED_VIRTUAL_WALL_NOT_SURVEYED",
});

/** Exact boundaries exclude cross-road end caps and junction interiors upstream. */
export function createRoadsideWalls(THREE, group) {
  const boundaries = group.userData?.roadBoundarySegments ?? [];
  if (!Array.isArray(boundaries)) throw new Error("도로 옆 벽의 경계 목록이 올바르지 않습니다.");
  const positions = [], uvs = [];
  for (const boundary of boundaries) {
    if (!Array.isArray(boundary?.segments)) throw new Error("도로 옆 벽의 경계 구간이 올바르지 않습니다.");
    // 전체 도로면으로 교차로를 먼저 열어 둔 뒤 벽만 거른다. 정확히 6m와 폭 미확정은 제외한다.
    if (boundary.widthStatus !== ROAD_SIDE_WALL_SPEC.road_width_basis
        || !Number.isFinite(boundary.widthM) || boundary.widthM <= 0
        || boundary.widthM >= ROAD_SIDE_WALL_SPEC.road_width_lt_m) continue;
    for (const segment of boundary.segments) {
      if (!Array.isArray(segment) || segment.length !== 2 || segment.some(point =>
        !Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite))) {
        throw new Error("도로 옆 벽에는 유한한 [동, 북] 경계 좌표가 필요합니다.");
      }
      const [a, b] = segment;
      if (a[0] === b[0] && a[1] === b[1]) continue;
      const a0 = groundToWorldXYZ(a), b0 = groundToWorldXYZ(b);
      const a1 = groundToWorldXYZ(a, ROAD_SIDE_WALL_SPEC.height_m);
      const b1 = groundToWorldXYZ(b, ROAD_SIDE_WALL_SPEC.height_m);
      positions.push(...a0, ...b0, ...b1, ...a0, ...b1, ...a1);
      // 흰색 재질에는 맵이 없지만 기존 미터 UV와 기하를 그대로 보존한다.
      // 접선에 투영한 시작값은 같은 직선의 잘린 경계에서도 연속이다.
      const dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
      const u0 = a[0] * (dx / length) + a[1] * (dy / length), u1 = u0 + length;
      const height = ROAD_SIDE_WALL_SPEC.height_m;
      uvs.push(u0, 0, u1, 0, u1, height, u0, 0, u1, height, u0, height);
    }
  }
  // 한 geometry/material로 묶어 도로 조각 수만큼 draw call을 추가하지 않는다.
  const vertices = new Float32Array(positions), textureCoordinates = new Float32Array(uvs);
  if (!vertices.every(Number.isFinite) || !textureCoordinates.every(Number.isFinite)) {
    throw new Error("도로 옆 벽의 좌표가 렌더 범위를 넘었습니다.");
  }
  let geometry = null, material = null, mesh = null, disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    const errors = [];
    for (const cleanup of [() => { if (mesh) group.remove(mesh); },
      () => geometry?.dispose(), () => material?.dispose()]) {
      try { cleanup(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "도로 옆 벽 자원 정리에 실패했습니다.");
  }
  try {
    if (vertices.length) {
      geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.BufferAttribute(vertices, 3));
      geometry.setAttribute("uv", new THREE.BufferAttribute(textureCoordinates, 2));
      geometry.computeVertexNormals();
      geometry.computeBoundingSphere();
      material = new THREE.MeshStandardMaterial({
        color: ROAD_SIDE_WALL_SPEC.color, roughness: WHITE_WALL_SURFACE.roughness,
        metalness: WHITE_WALL_SURFACE.metalness, side: THREE.DoubleSide,
        transparent: false, opacity: 1,
      });
      mesh = new THREE.Mesh(geometry, material);
      mesh.name = "도로 양옆 가상 무광 흰색 벽 · 높이 10m";
      mesh.userData = { role: "gis_roadside_wall", fixed: true, editable: false,
        ...ROAD_SIDE_WALL_SPEC, segment_count: vertices.length / 18 };
      mesh.castShadow = true;
      // 얇은 양면 벽의 자기 그림자 줄무늬를 피한다. 도로에는 벽 그림자를 투영한다.
      mesh.receiveShadow = false;
      group.add(mesh);
    }
  } catch (error) {
    try { dispose(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "도로 옆 벽 생성과 정리에 실패했습니다.");
    }
    throw error;
  }
  return { mesh, dispose };
}
