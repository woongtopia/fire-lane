/* 현장 사진이 아닌 자체 생성 재질. GIS 좌표·높이·가림 형상은 바꾸지 않는다. */
import { createSurfaceMaterials } from "./surface-materials.js";
import { createGisRoadMarkings } from "./road-markings.js";

export function facadeVariant(id, count) {
  let hash = 2166136261;
  for (const char of String(id)) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return (hash >>> 0) % count;
}

/** 회전된 도형에서 미터 단위 UV만 만든다. 원본 위치/법선/삼각형은 보존한다. */
export function applyMetricUv(THREE, geometry, walls = false) {
  const position = geometry.getAttribute("position");
  const normal = geometry.getAttribute("normal");
  const uv = new Float32Array(position.count * 2);
  for (let i = 0; i < position.count; i++) {
    const x = position.getX(i), y = position.getY(i), z = position.getZ(i);
    const side = walls && Math.abs(normal.getY(i)) < 0.5;
    uv[i * 2] = side ? x * normal.getZ(i) - z * normal.getX(i) : x;
    uv[i * 2 + 1] = side ? y - 0.02 : -z;
  }
  const existing = geometry.getAttribute("uv");
  if (existing) {
    // GPU에 올라간 attribute의 소유권을 유지한다. 교체하면 기존 버퍼가 해제에서 빠질 수 있다.
    existing.array.set(uv);
    existing.needsUpdate = true;
  } else geometry.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
}

export function createGisAppearance(THREE, group, materialFactory = createSurfaceMaterials) {
  const surfaces = materialFactory(THREE);
  const entries = [];
  let markings;
  let disposed = false;
  try {
    group.traverse((object) => {
      const role = object.userData?.role;
      const building = role === "gis_building";
      const road = role === "gis_min_width_band";
      const guide = ["gis_building_outline", "gis_min_width_edge", "gis_road_centerline", "gis_road_vertices"].includes(role);
      if (!building && !road && !guide) return;
      const uv = (building || road) ? object.geometry.getAttribute("uv") : null;
      entries.push({ object, material: object.material, visible: object.visible,
        castShadow: object.castShadow, receiveShadow: object.receiveShadow,
        uv, uvValues: uv?.array.slice(), building, road, guide });
      if (building || road) applyMetricUv(THREE, object.geometry, building);
    });
    markings = createGisRoadMarkings(THREE, group);
  } catch (error) {
    for (const entry of entries) restoreUv(entry, true);
    surfaces.dispose();
    throw error;
  }
  function restoreUv(entry, rollback = false) {
    if (!entry.building && !entry.road) return;
    if (entry.uv) {
      entry.uv.array.set(entry.uvValues);
      entry.uv.needsUpdate = true;
    } else if (rollback) entry.object.geometry.deleteAttribute("uv");
    // 렌더된 신규 UV는 geometry 소유자가 최종 dispose할 때 함께 해제한다.
  }
  function setMode(mode) {
    if (disposed) throw new Error("정리된 GIS 재질입니다.");
    if (!["realistic", "data"].includes(mode)) throw new Error("지원하지 않는 표시 방식입니다.");
    const realistic = mode === "realistic";
    for (const entry of entries) {
      const { object, building, road, guide } = entry;
      object.material = realistic && building
        ? [surfaces.roof, surfaces.walls[facadeVariant(object.userData.sourceId ?? object.userData.id, surfaces.walls.length)]]
        : realistic && road ? surfaces.road : entry.material;
      object.visible = realistic && guide ? false : entry.visible;
      object.castShadow = realistic ? false : entry.castShadow;
      object.receiveShadow = realistic ? false : entry.receiveShadow;
    }
    markings.setVisible(realistic);
  }
  return {
    setMode,
    dispose() {
      if (disposed) return;
      setMode("data");
      disposed = true;
      for (const entry of entries) restoreUv(entry);
      try { markings.dispose(); }
      finally { surfaces.dispose(); }
    },
  };
}
