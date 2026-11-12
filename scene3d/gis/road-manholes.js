/* 도로 포장면의 절차적 맨홀 표시. 실측 시설·충돌체·통행폭 입력을 만들지 않는다. */
import { getRoadDisplayPoints, getRoadDisplayWidth, hasDisplayWidth } from "./road-width-review.js";
import { createRoadPlacement } from "../vehicles/playground/road-placement.js";

export const ROAD_MANHOLE_SPEC = Object.freeze({
  revision: "procedural-road-manholes-v1", basis: "ILLUSTRATIVE_NOT_SURVEYED",
  spacing_m: 20, first_station_m: 10, diameter_m: 0.7,
  containment_margin_m: 0.05, radial_segments: 32, texture_size: 128,
  surface: "FLUSH_RGB_DETAIL", collision: false, road_mask: "USE_UNDERLYING_ROAD",
});

/** 원본 중심선의 누적 거리로 배치한다. 카메라·분할 결과·정답 마스크는 입력하지 않는다. */
export function planRoadManholes(roads) {
  if (!Array.isArray(roads)) throw new Error("맨홀 표시에는 도로 목록이 필요합니다.");
  const containment = createRoadPlacement(roads);
  if (containment.summary.invalid_road_count) throw new Error("맨홀 표시의 도로면이 올바르지 않습니다.");
  const ordered = [...roads].sort((a, b) => String(a?.id) < String(b?.id) ? -1 : String(a?.id) > String(b?.id) ? 1 : 0);
  const placements = [], roadCounts = [], ids = new Set(), cells = new Map();
  const { spacing_m: spacing, first_station_m: first, diameter_m: diameter, containment_margin_m: margin } = ROAD_MANHOLE_SPEC;
  const half = diameter / 2 + margin;
  const nearby = ([east, north]) => {
    const x = Math.floor(east / diameter), y = Math.floor(north / diameter), points = [];
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) points.push(...(cells.get(`${x + dx},${y + dy}`) ?? []));
    return points;
  };
  for (const road of ordered) {
    if (road?.id === undefined || road.id === null || ids.has(String(road.id))) throw new Error("맨홀 표시의 도로 ID가 없거나 중복됩니다.");
    const id = String(road.id); ids.add(id);
    const counts = { road_id: id, source_id: road.source_id ?? null, candidates: 0, placed: 0, outside: 0, overlap: 0 };
    roadCounts.push(counts);
    if (!hasDisplayWidth(getRoadDisplayWidth(road))) continue;
    const points = getRoadDisplayPoints(road);
    if (!Array.isArray(points) || points.length < 2 || points.some(p => !Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite))) {
      throw new Error("맨홀 표시에는 유한한 도로 중심선 좌표가 필요합니다.");
    }
    let walked = 0, station = first;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i], length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (!Number.isFinite(walked + length)) throw new Error("맨홀 표시의 중심선 길이가 유효하지 않습니다.");
      if (length === 0) continue;
      while (station <= walked + length) {
        const t = (station - walked) / length;
        const center = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
        // 실제 Float32 원판을 포함하는 사각형을 검사한다. 5cm는 표시용 여백이며 통행 정책이 아니다.
        const [left, bottom, right, top] = [center[0] - half, center[1] - half, center[0] + half, center[1] + half].map(Math.fround);
        const footprint = [[left, bottom], [right, bottom], [right, top], [left, top]];
        counts.candidates++;
        if (!containment.check(footprint).ok) counts.outside++;
        else if (nearby(center).some(p => Math.hypot(p[0] - center[0], p[1] - center[1]) < diameter)) counts.overlap++;
        else {
          placements.push({ road_id: id, source_id: road.source_id ?? null, center_m: center, station_m: station });
          counts.placed++;
          const cell = `${Math.floor(center[0] / diameter)},${Math.floor(center[1] / diameter)}`;
          if (!cells.has(cell)) cells.set(cell, []);
          cells.get(cell).push(center);
        }
        station += spacing;
      }
      walked += length;
    }
  }
  return { placements, summary: { ...ROAD_MANHOLE_SPEC, count: placements.length, road_counts: roadCounts } };
}

function coverPixels(size) {
  const pixels = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = (x + 0.5) / size * 2 - 1, v = (y + 0.5) / size * 2 - 1, radius = Math.hypot(u, v);
    const grain = ((Math.imul(x + 1, 374761393) ^ Math.imul(y + 7, 668265263)) >>> 0) % 7 - 3;
    const hatch = (x + y) % 12 < 2 || (x - y + size * 2) % 12 < 2;
    const slot = (Math.abs(Math.abs(u) - 0.62) < 0.09 && Math.abs(v) < 0.025)
      || (Math.abs(Math.abs(v) - 0.62) < 0.09 && Math.abs(u) < 0.025);
    const shade = (radius > 0.94 ? 48 : radius > 0.86 ? 116 : radius > 0.81 ? 50 : slot ? 39 : hatch ? 76 : 98) + grain;
    pixels.set([shade, shade, shade, 255], (y * size + x) * 4);
  }
  return pixels;
}

/** 모든 원판을 하나의 메시·공유 재질/텍스처로 묶는다. 원래 도로 높이에 표시만 겹친다. */
export function createRoadManholes(THREE, group, roads) {
  const plan = planRoadManholes(roads), heights = new Map();
  group.traverse(object => {
    if (object.userData?.role !== "gis_min_width_band") return;
    const position = object.geometry?.getAttribute("position");
    if (position?.count && Number.isFinite(position.getY(0))) heights.set(String(object.userData.id), position.getY(0));
  });
  for (const placement of plan.placements) if (!heights.has(placement.road_id)) {
    throw new Error(`맨홀 표시의 원본 도로면을 찾을 수 없습니다: ${placement.road_id}`);
  }
  const resources = [], previousSummary = group.userData.roadManholes;
  let mesh = null, disposed = false;
  const own = resource => { resources.push(resource); return resource; };
  function dispose() {
    if (disposed) return;
    disposed = true;
    const errors = [], attempt = action => { try { action(); } catch (error) { errors.push(error); } };
    attempt(() => { if (mesh) group.remove(mesh); });
    for (const resource of resources) attempt(() => resource.dispose());
    if (previousSummary === undefined) delete group.userData.roadManholes;
    else group.userData.roadManholes = previousSummary;
    if (errors.length) throw new AggregateError(errors, "맨홀 표시 자원 정리에 실패했습니다.");
  }
  try {
    if (plan.placements.length) {
      const positions = [], normals = [], uvs = [], radius = ROAD_MANHOLE_SPEC.diameter_m / 2;
      const sides = ROAD_MANHOLE_SPEC.radial_segments;
      for (const { center_m: [east, north], road_id: id } of plan.placements) {
        const y = heights.get(id);
        for (let i = 0; i < sides; i++) {
          const a = i / sides * Math.PI * 2, b = (i + 1) / sides * Math.PI * 2;
          for (const [x, n] of [[0, 0], [Math.cos(a), Math.sin(a)], [Math.cos(b), Math.sin(b)]]) {
            positions.push(east + x * radius, y, -(north + n * radius));
            normals.push(0, 1, 0); uvs.push(x / 2 + 0.5, n / 2 + 0.5);
          }
        }
      }
      const vertices = new Float32Array(positions);
      if (!vertices.every(Number.isFinite)) throw new Error("맨홀 표시의 좌표가 렌더 범위를 넘었습니다.");
      const geometry = own(new THREE.BufferGeometry());
      geometry.setAttribute("position", new THREE.BufferAttribute(vertices, 3));
      geometry.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(normals), 3));
      geometry.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(uvs), 2));
      geometry.computeBoundingSphere();
      const size = ROAD_MANHOLE_SPEC.texture_size;
      const texture = own(new THREE.DataTexture(coverPixels(size), size, size, THREE.RGBAFormat, THREE.UnsignedByteType));
      texture.name = "procedural-manhole-cover-color";
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.magFilter = THREE.LinearFilter; texture.minFilter = THREE.LinearMipmapLinearFilter;
      texture.generateMipmaps = true; texture.anisotropy = 4; texture.needsUpdate = true;
      const material = own(new THREE.MeshStandardMaterial({
        map: texture, color: 0xffffff, roughness: 0.9, metalness: 0.15, side: THREE.DoubleSide,
        transparent: false, opacity: 1, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
      }));
      mesh = new THREE.Mesh(geometry, material);
      mesh.name = "가상 맨홀 표시 · 간격 20m · 실측 아님";
      mesh.userData = { role: "gis_road_manhole", fixed: true, editable: false, illustrative: true, ...plan.summary };
      mesh.visible = false; mesh.castShadow = false; mesh.receiveShadow = true;
      group.add(mesh);
    }
    group.userData.roadManholes = plan.summary;
  } catch (error) {
    try { dispose(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "맨홀 표시 생성과 정리에 실패했습니다.", { cause: error });
    }
    throw error;
  }
  return {
    summary: plan.summary,
    setVisible(value) {
      if (disposed) throw new Error("정리된 맨홀 표시입니다.");
      if (mesh) mesh.visible = Boolean(value);
    },
    dispose,
  };
}
