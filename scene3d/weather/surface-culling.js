/* Cull weather outside each view without changing its vertices, shaders, or blend order. */
const DEFAULT_EXTENT_M = 64;
const DEFAULT_TRIANGLES = 2048;
const BOUNDS_PADDING_M = 0.02;

/** Contiguous, non-indexed triangle ranges; a large triangle remains whole. */
export function buildSurfaceRanges(positions, { maxExtentM = DEFAULT_EXTENT_M, maxTriangles = DEFAULT_TRIANGLES } = {}) {
  if (!positions || positions.length % 9 || !Number.isFinite(maxExtentM) || maxExtentM <= 0
      || !Number.isInteger(maxTriangles) || maxTriangles <= 0) throw new Error("도로 날씨 표시 범위가 유효하지 않습니다.");
  const ranges = [];
  let start = 0, count = 0, minX, minY, minZ, maxX, maxY, maxZ;
  const flush = () => {
    if (count) ranges.push({ start, count,
      min: [minX - BOUNDS_PADDING_M, minY - BOUNDS_PADDING_M, minZ - BOUNDS_PADDING_M],
      max: [maxX + BOUNDS_PADDING_M, maxY + BOUNDS_PADDING_M, maxZ + BOUNDS_PADDING_M] });
  };
  for (let offset = 0; offset < positions.length; offset += 9) {
    const x0 = positions[offset], y0 = positions[offset + 1], z0 = positions[offset + 2];
    const x1 = positions[offset + 3], y1 = positions[offset + 4], z1 = positions[offset + 5];
    const x2 = positions[offset + 6], y2 = positions[offset + 7], z2 = positions[offset + 8];
    const left = Math.min(x0, x1, x2), bottom = Math.min(y0, y1, y2), back = Math.min(z0, z1, z2);
    const right = Math.max(x0, x1, x2), top = Math.max(y0, y1, y2), front = Math.max(z0, z1, z2);
    if (!Number.isFinite(left) || !Number.isFinite(bottom) || !Number.isFinite(back)
        || !Number.isFinite(right) || !Number.isFinite(top) || !Number.isFinite(front)) throw new Error("도로 날씨 좌표가 유효하지 않습니다.");
    if (count && (count >= maxTriangles * 3
        || Math.max(maxX, right) - Math.min(minX, left) > maxExtentM
        || Math.max(maxZ, front) - Math.min(minZ, back) > maxExtentM)) {
      flush(); count = 0;
    }
    if (!count) {
      start = offset / 3;
      minX = left; minY = bottom; minZ = back; maxX = right; maxY = top; maxZ = front;
    } else {
      minX = Math.min(minX, left); minY = Math.min(minY, bottom); minZ = Math.min(minZ, back);
      maxX = Math.max(maxX, right); maxY = Math.max(maxY, top); maxZ = Math.max(maxZ, front);
    }
    count += 3;
  }
  flush();
  return ranges;
}

/**
 * Call update(camera) from scene.onBeforeRender, after world matrices update and before
 * Three builds its render list. Main, CCTV and isolated capture views are culled separately.
 * A single mesh/material preserves transparent sort keys; consecutive visible ranges are
 * combined to limit draw calls. No attribute, geometry, texture or material is re-created.
 */
export function createSurfaceCulling(THREE, { mesh, ...options }) {
  const geometry = mesh.geometry, position = geometry?.getAttribute("position");
  if (!position || position.itemSize !== 3 || position.isInterleavedBufferAttribute || geometry.getIndex()
      || Array.isArray(mesh.material)) throw new Error("도로 날씨 표시에는 단일 재질·비인덱스 좌표가 필요합니다.");
  const ranges = buildSurfaceRanges(position.array, options);
  const boxes = ranges.map(({ min, max }) => new THREE.Box3(new THREE.Vector3(...min), new THREE.Vector3(...max)));
  const projection = new THREE.Matrix4(), localProjection = new THREE.Matrix4(), frustum = new THREE.Frustum();
  const originalGroups = geometry.groups, originalMaterial = mesh.material;
  const materials = [originalMaterial], visibleGroups = [];
  const groupPool = ranges.map(() => ({ start: 0, count: 0, materialIndex: 0 }));
  if (position.count) {
    groupPool[0].count = position.count;
    visibleGroups.push(groupPool[0]);
  }
  const stats = { triangles: position.count / 3, visibleTriangles: position.count / 3,
    ranges: ranges.length, drawCalls: visibleGroups.length };
  let restored = false;
  mesh.material = materials;
  geometry.groups = visibleGroups;

  return {
    update(camera) {
      if (restored) return stats;
      projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      localProjection.multiplyMatrices(projection, mesh.matrixWorld);
      frustum.setFromProjectionMatrix(localProjection, THREE.WebGLCoordinateSystem, camera.reversedDepth);
      visibleGroups.length = 0;
      let previous = null, vertices = 0;
      for (let index = 0; index < ranges.length; index++) {
        if (!frustum.intersectsBox(boxes[index])) { previous = null; continue; }
        const range = ranges[index];
        if (previous) {
          previous.count += range.count;
        } else {
          previous = groupPool[visibleGroups.length];
          previous.start = range.start; previous.count = range.count;
          visibleGroups.push(previous);
        }
        vertices += range.count;
      }
      stats.visibleTriangles = vertices / 3;
      stats.drawCalls = visibleGroups.length;
      return stats;
    },
    restore() {
      if (restored) return;
      restored = true;
      if (mesh.material === materials) mesh.material = originalMaterial;
      if (geometry.groups === visibleGroups) geometry.groups = originalGroups;
    },
  };
}
