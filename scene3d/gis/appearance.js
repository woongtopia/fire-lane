/* 자체 생성 재질과 사진 참고 보완 표시. 원본 GIS 자료 보기로 복원할 수 있다. */
import { createSurfaceMaterials } from "./surface-materials.js";
import { createGisRoadMarkings } from "./road-markings.js";
import { createRoadviewMaterials } from "./roadview-materials.js";
import { createRoadviewDetails } from "./roadview-details.js";
import { createRoofDetails } from "./roof-details.js";
import { JUNCTION_DISPLAY_ROLE } from "./junction-display.js";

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
  const roadviewMaterials = createRoadviewMaterials(THREE);
  const entries = [];
  const photoRoofs = new Map();
  let markings, roadviewDetails, roofDetails;
  let disposed = false;
  try {
    group.traverse((object) => {
      const role = object.userData?.role;
      const building = role === "gis_building";
      const road = ["gis_min_width_band", JUNCTION_DISPLAY_ROLE].includes(role);
      const guide = ["gis_building_outline", "gis_min_width_edge", "gis_road_centerline", "gis_road_vertices"].includes(role);
      if (!building && !road && !guide) return;
      const reference = object.userData.photoReference;
      let roof = surfaces.roof;
      if (building && Number.isInteger(reference?.roofColor)) {
        if (!photoRoofs.has(reference.roofColor)) photoRoofs.set(reference.roofColor, new THREE.MeshStandardMaterial({
          color: reference.roofColor, map: surfaces.roof.map,
          roughness: 0.97, metalness: 0, side: THREE.DoubleSide,
        }));
        roof = photoRoofs.get(reference.roofColor);
      }
      const wall = Number.isInteger(reference?.wallPalette) && surfaces.walls[reference.wallPalette]
        ? reference.wallPalette : facadeVariant(object.userData.sourceId ?? object.userData.id, surfaces.walls.length);
      const observedWall = building && object.userData.roadviewReference
        ? roadviewMaterials.get(object.userData.roadviewReference.wall) : null;
      const uv = (building || road) ? object.geometry.getAttribute("uv") : null;
      entries.push({ object, material: object.material, visible: object.visible,
        castShadow: object.castShadow, receiveShadow: object.receiveShadow,
        uv, uvValues: uv?.array.slice(), building, road, guide, roof, wall, observedWall });
      if (building || road) applyMetricUv(THREE, object.geometry, building);
    });
    markings = createGisRoadMarkings(THREE, group);
    roadviewDetails = createRoadviewDetails(THREE, group, roadviewMaterials.get);
    roofDetails = createRoofDetails(THREE, group, roadviewMaterials.get);
  } catch (error) {
    for (const entry of entries) restoreUv(entry, true);
    const errors = [error];
    for (const cleanup of [() => roofDetails?.dispose(), () => roadviewDetails?.dispose(), () => markings?.dispose(), disposeMaterials]) {
      try { cleanup(); } catch (cleanupError) { errors.push(cleanupError); }
    }
    if (errors.length > 1) throw new AggregateError(errors, "GIS 외관 생성과 정리에 실패했습니다.");
    throw error;
  }
  function disposeMaterials() {
    const errors = [];
    for (const material of photoRoofs.values()) {
      try { material.dispose(); } catch (error) { errors.push(error); }
    }
    photoRoofs.clear();
    try { roadviewMaterials.dispose(); } catch (error) { errors.push(error); }
    try { surfaces.dispose(); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, "GIS 표시 재질 정리에 실패했습니다.");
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
        ? [entry.roof, entry.observedWall ?? surfaces.walls[entry.wall]]
        : realistic && road
          ? (object.userData.role === JUNCTION_DISPLAY_ROLE ? surfaces.junctionRoad : surfaces.road)
          : entry.material;
      object.visible = realistic
        ? !guide && !object.userData.photoReplaced
          && (object.userData.photoReference || object.userData.realisticOnly ? true : entry.visible)
        : entry.visible;
      object.castShadow = realistic ? false : entry.castShadow;
      object.receiveShadow = realistic ? false : entry.receiveShadow;
    }
    markings.setVisible(realistic);
    roadviewDetails.setVisible(realistic);
    roofDetails.setVisible(realistic);
  }
  return {
    setMode,
    dispose() {
      if (disposed) return;
      setMode("data");
      disposed = true;
      for (const entry of entries) restoreUv(entry);
      const errors = [];
      for (const cleanup of [() => roofDetails.dispose(), () => roadviewDetails.dispose(), () => markings.dispose(), disposeMaterials]) {
        try { cleanup(); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, "GIS 외관 자원 정리에 실패했습니다.");
    },
  };
}
