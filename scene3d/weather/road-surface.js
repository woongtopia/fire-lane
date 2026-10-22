/* 눈·물웅덩이의 표시용 면. 실제 도로 삼각형으로 잘라 GIS 폭·통행·마스크 정답은 보존한다. */
import { ROAD_SURFACE_SEED, SURFACE_PARAMETERS as P } from "./surface-spec.js";
import { decorateRoadSurfaceMaterial } from "./surface-material.js";

const ROAD_ROLES = new Set(["gis_min_width_band", "gis_road_junction_band"]);
const EPS = 1e-7, CELL_M = 16;
const cross = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
const boxOf = (points) => points.reduce((box, p) => [Math.min(box[0], p[0]), Math.min(box[1], p[1]),
  Math.max(box[2], p[0]), Math.max(box[3], p[1])], [Infinity, Infinity, -Infinity, -Infinity]);
const overlaps = (a, b) => a[0] <= b[2] + EPS && b[0] <= a[2] + EPS && a[1] <= b[3] + EPS && b[1] <= a[3] + EPS;
function hash(text, channel = 0, seed = ROAD_SURFACE_SEED) {
  let value = (seed ^ channel) >>> 0;
  for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619) >>> 0;
  value ^= value >>> 16; value = Math.imul(value, 2246822507); value ^= value >>> 13;
  return (value >>> 0) / 4294967296;
}

/** Convex patches are clipped against already triangulated, hole-preserving road geometry. */
export function clipSurfacePatch(polygon, triangle) {
  let output = polygon.map((p) => p.slice());
  const orientation = Math.sign(cross(...triangle));
  if (!orientation) return [];
  for (let edge = 0; edge < 3 && output.length; edge++) {
    const a = triangle[edge], b = triangle[(edge + 1) % 3], input = output;
    output = [];
    for (let i = 0; i < input.length; i++) {
      const p = input[i], q = input[(i + 1) % input.length];
      const dp = orientation * cross(a, b, p), dq = orientation * cross(a, b, q);
      const insideP = dp >= -EPS, insideQ = dq >= -EPS;
      if (insideP) output.push(p);
      if (insideP !== insideQ) {
        const fraction = dp / (dp - dq);
        output.push([p[0] + fraction * (q[0] - p[0]), p[1] + fraction * (q[1] - p[1])]);
      }
    }
  }
  return output;
}

function triangleIndex(triangles) {
  const cells = new Map();
  const visitCells = (box, fn) => {
    for (let x = Math.floor(box[0] / CELL_M); x <= Math.floor(box[2] / CELL_M); x++) {
      for (let z = Math.floor(box[1] / CELL_M); z <= Math.floor(box[3] / CELL_M); z++) fn(`${x},${z}`);
    }
  };
  triangles.forEach((triangle, index) => {
    const box = boxOf(triangle);
    visitCells(box, (key) => { if (!cells.has(key)) cells.set(key, []); cells.get(key).push(index); });
  });
  const boxes = triangles.map(boxOf);
  return (box) => {
    const found = new Set();
    visitCells(box, (key) => { for (const index of cells.get(key) ?? []) found.add(index); });
    return [...found].filter((index) => overlaps(box, boxes[index]));
  };
}

/** Pure scene-unit geometry builder; inputs and the original GIS never change. */
export function buildRoadSurfaceGeometry({ triangles, boundaries = [], paths = [] }, { mode, strength, seed = ROAD_SURFACE_SEED }) {
  if (!["clear", "overcast", "rain", "snow", "fog"].includes(mode)
      || !Number.isFinite(strength) || strength < 0 || strength > 1) throw new Error("도로 날씨 강도가 유효하지 않습니다.");
  const positions = [], colors = [], uv = [], details = [], centers = [];
  const stats = { patches: 0, triangles: 0, roadTriangles: triangles.length };
  if (!strength || !["rain", "snow"].includes(mode) || !triangles.length) return { positions, colors, uv, details, centers, stats };
  const candidates = triangleIndex(triangles);
  const emit = (polygon, sampleAt) => {
    let emitted = false;
    const box = boxOf(polygon);
    for (const index of candidates(box)) {
      const road = triangles[index], clipped = clipSurfacePatch(polygon, road);
      const height = (road[0][2] + road[1][2] + road[2][2]) / 3 + P.visual_elevation_m;
      for (let i = 1; i < clipped.length - 1; i++) {
        const points = [clipped[0], clipped[i], clipped[i + 1]];
        const signedArea = cross(...points);
        if (Math.abs(signedArea) < EPS) continue;
        // EN counterclockwise is upward-facing after north becomes -Z.
        if (signedArea < 0) [points[1], points[2]] = [points[2], points[1]];
        for (const point of points) {
          const sample = sampleAt(point);
          positions.push(point[0], height + (sample.height ?? 0), -point[1]);
          uv.push(point[0] / 1.5, point[1] / 1.5);
          colors.push(1, 1, 1, 1);
          details.push(...sample.detail);
        }
        stats.triangles++; emitted = true;
      }
    }
    return emitted;
  };
  if (mode === "snow") {
    for (const boundary of boundaries) {
      if (!Number.isFinite(boundary.widthM) || boundary.widthM <= 0) continue;
      const width = boundary.widthM * (P.snow_edge_fraction_min + P.snow_edge_fraction_gain * strength ** P.snow_strength_exponent);
      for (const [a, b] of boundary.segments ?? []) {
        const dx = b[0] - a[0], dn = b[1] - a[1], length = Math.hypot(dx, dn);
        if (length <= EPS) continue;
        const steps = Math.max(1, Math.ceil(length / P.snow_segment_m));
        const normal = [-dn / length, dx / length];
        const key = `${boundary.id}:${a}:${b}`;
        const node = (i) => {
          const fraction = i / steps, noisePosition = length * fraction / P.snow_noise_wavelength_m;
          const before = Math.floor(noisePosition), part = noisePosition - before, blend = part * part * (3 - 2 * part);
          const noise = hash(key, before, seed) * (1 - blend) + hash(key, before + 1, seed) * blend;
          const radius = width * (P.snow_ragged_min + (1 - P.snow_ragged_min) * noise);
          const center = [a[0] + dx * fraction, a[1] + dn * fraction];
          return { center, radius, variation: 0.7 + noise * 0.3, along: length * fraction };
        };
        let previous = node(0);
        for (let i = 1; i <= steps; i++) {
          const next = node(i);
          const offset = (n, amount) => n.center.map((value, axis) => value + normal[axis] * n.radius * amount);
          const sampleAt = (point) => {
            const along = (point[0] - a[0]) * dx / length + (point[1] - a[1]) * dn / length;
            const t = Math.max(0, Math.min(1, (along - previous.along) / (next.along - previous.along)));
            const radius = previous.radius + (next.radius - previous.radius) * t;
            const across = ((point[0] - a[0]) * normal[0] + (point[1] - a[1]) * normal[1]) / radius;
            const q = Math.min(1, Math.abs(across));
            const profile = q < P.snow_bank_ridge_fraction
              ? 0.72 + 0.28 * q / P.snow_bank_ridge_fraction
              : Math.max(0, (1 - q) / (1 - P.snow_bank_ridge_fraction));
            return { height: P.snow_bank_height_m * (0.25 + strength * 0.75) * profile
              * (previous.variation + (next.variation - previous.variation) * t),
            detail: [along, across, radius, 0] };
          };
          // Two low facets per side give the bank a raised ridge. All triangles stay clipped
          // to the original road; fine clumps and melted edges are shaded without more mesh.
          const bands = [-1, -P.snow_bank_ridge_fraction, 0, P.snow_bank_ridge_fraction, 1];
          let emitted = false;
          for (let band = 1; band < bands.length; band++) {
            if (emit([offset(previous, bands[band - 1]), offset(previous, bands[band]),
              offset(next, bands[band]), offset(next, bands[band - 1])], sampleAt)) emitted = true;
          }
          if (emitted) stats.patches++;
          previous = next;
        }
      }
    }
  } else {
    for (const path of paths) {
      if (!Number.isFinite(path.widthM) || path.widthM <= 0 || path.points.length < 2) continue;
      const lengths = path.points.slice(1).map((p, i) => Math.hypot(p[0] - path.points[i][0], p[1] - path.points[i][1]));
      const length = lengths.reduce((sum, value) => sum + value, 0);
      if (length < 1) continue;
      const count = Math.max(1, Math.floor(length / P.puddle_spacing_m));
      for (let i = 0; i < count; i++) {
        const key = `${path.id}:${i}`, fraction = (i + 0.22 + hash(key, 1, seed) * 0.56) / count;
        let remainder = length * fraction, segment = 0;
        while (segment < lengths.length - 1 && remainder > lengths[segment]) remainder -= lengths[segment++];
        if (lengths[segment] < EPS) continue;
        const a = path.points[segment], b = path.points[segment + 1], t = remainder / lengths[segment];
        const tangent = [(b[0] - a[0]) / lengths[segment], (b[1] - a[1]) / lengths[segment]], normal = [-tangent[1], tangent[0]];
        const lateral = (hash(key, 2, seed) * 2 - 1) * path.widthM * P.puddle_lateral_width_fraction;
        const center = [a[0] + (b[0] - a[0]) * t + normal[0] * lateral, a[1] + (b[1] - a[1]) * t + normal[1] * lateral];
        const scale = strength ** P.puddle_strength_exponent;
        const longRadius = (P.puddle_long_radius_min_m + (P.puddle_long_radius_max_m - P.puddle_long_radius_min_m) * hash(key, 3, seed)) * scale;
        const crossRadius = Math.min(path.widthM * P.puddle_cross_width_fraction,
          P.puddle_cross_radius_min_m + (P.puddle_cross_radius_max_m - P.puddle_cross_radius_min_m) * hash(key, 4, seed)) * scale;
        const phase = hash(key, 5, seed) * Math.PI * 2;
        const polygon = Array.from({ length: P.puddle_outline_vertices }, (_, n) => {
          const angle = n / P.puddle_outline_vertices * Math.PI * 2;
          const wobble = 1 + P.puddle_outline_wobble * Math.sin(angle * P.puddle_outline_lobes + phase);
          const along = Math.cos(angle) * longRadius * wobble, across = Math.sin(angle) * crossRadius * wobble;
          return center.map((value, axis) => value + tangent[axis] * along + normal[axis] * across);
        });
        const sampleAt = (point) => {
          const delta = [point[0] - center[0], point[1] - center[1]];
          const along = (delta[0] * tangent[0] + delta[1] * tangent[1]) / longRadius;
          const across = (delta[0] * normal[0] + delta[1] * normal[1]) / crossRadius;
          return { detail: [along, across, phase, 0] };
        };
        let emitted = false;
        // The inner region has stable translucency; only the narrow outer ring feathers into
        // asphalt. A single center fan would blur the entire puddle like a light spot.
        const inner = polygon.map((point) => point.map((value, axis) => center[axis]
          + (value - center[axis]) * P.puddle_inner_radius_fraction));
        const wet = polygon.map((point) => point.map((value, axis) => center[axis]
          + (value - center[axis]) * P.puddle_wet_outer_scale));
        for (let vertex = 0; vertex < polygon.length; vertex++) {
          const next = (vertex + 1) % polygon.length;
          if (emit([center, inner[vertex], inner[next]], sampleAt)) emitted = true;
          if (emit([inner[vertex], polygon[vertex], polygon[next], inner[next]], sampleAt)) emitted = true;
          if (emit([polygon[vertex], wet[vertex], wet[next], polygon[next]], sampleAt)) emitted = true;
        }
        if (emitted) { centers.push(center); stats.patches++; }
      }
    }
  }
  return { positions, colors, uv, details, centers, stats };
}

function readInputs(group) {
  const triangles = [], paths = [], sources = [];
  group.traverse((object) => {
    if (object.userData?.role === "gis_road_centerline") {
      const position = object.geometry?.getAttribute("position");
      if (position) paths.push({ id: object.userData.id, widthM: object.userData.widthM,
        points: Array.from({ length: position.count }, (_, i) => [position.getX(i), -position.getZ(i)]) });
    }
    if (!ROAD_ROLES.has(object.userData?.role)) return;
    sources.push([object, object.geometry, object.visible, object.geometry?.getAttribute("position")?.version,
      object.geometry?.getIndex()?.version]);
    if (!object.visible) return;
    const position = object.geometry?.getAttribute("position"), index = object.geometry?.getIndex();
    if (!position) return;
    const count = index ? index.count : position.count;
    for (let i = 0; i + 2 < count; i += 3) {
      triangles.push([0, 1, 2].map((offset) => {
        const vertex = index ? index.getX(i + offset) : i + offset;
        return [position.getX(vertex), -position.getZ(vertex), position.getY(vertex)];
      }));
    }
  });
  return { triangles, paths, sources, boundaries: group.userData?.roadBoundarySegments ?? [] };
}

function surfaceTexture(THREE, snow) {
  const size = 64, pixels = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const noise = hash(String(i), snow ? 12 : 18);
    const value = snow ? Math.round(224 + noise * 27) : Math.round(218 + noise * 24);
    pixels.set([value, value, snow ? Math.min(255, value + 3) : value, 255], i * 4);
  }
  const texture = new THREE.DataTexture(pixels, size, size);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

/** Owns only new meshes/materials. A failed replacement leaves preceding weather intact. */
export function createRoadSurfaceWeather(THREE, { group }) {
  let active = null, disposed = false;
  function updatePhase(phase_s = 0) {
    if (disposed) throw new Error("정리된 도로 날씨입니다.");
    if (!Number.isFinite(phase_s) || phase_s < 0) throw new Error("도로 잔물결 시간이 유효하지 않습니다.");
    active?.detailMaterial.updatePhase(phase_s);
  }
  function release(bundle) {
    if (!bundle) return;
    const errors = [];
    for (const cleanup of [() => bundle.mesh.removeFromParent(), () => bundle.geometry.dispose(),
      () => bundle.material.dispose(), () => bundle.texture.dispose()]) {
      try { cleanup(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "도로 날씨 표시 자원을 정리하지 못했습니다.");
  }
  return {
    set(weather) {
      if (disposed) throw new Error("정리된 도로 날씨입니다.");
      const phase_s = weather.phase_s ?? 0;
      if (!Number.isFinite(phase_s) || phase_s < 0) throw new Error("도로 잔물결 시간이 유효하지 않습니다.");
      const inputs = readInputs(group);
      const key = JSON.stringify([weather.mode, weather.strength, weather.seed ?? ROAD_SURFACE_SEED]);
      if (active?.key === key && active.sources.length === inputs.sources.length
          && active.sources.every((source, i) => source.every((value, j) => value === inputs.sources[i][j]))) {
        updatePhase(phase_s);
        return active.stats;
      }
      const geometryData = buildRoadSurfaceGeometry(inputs, weather);
      if (!geometryData.positions.length) {
        const previous = active;
        try { release(previous); } catch (error) {
          if (previous) { group.add(previous.mesh); previous.mesh.updateMatrixWorld(true); }
          throw error;
        }
        active = null;
        return { ...geometryData.stats, centers: geometryData.centers };
      }
      let geometry, texture, material, mesh, detailMaterial;
      try {
        geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(geometryData.positions), 3));
        geometry.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(geometryData.uv), 2));
        geometry.setAttribute("color", new THREE.BufferAttribute(new Float32Array(geometryData.colors), 4));
        geometry.setAttribute("weatherDetail", new THREE.BufferAttribute(new Float32Array(geometryData.details), 4));
        geometry.computeVertexNormals();
        geometry.computeBoundingSphere();
        const snow = weather.mode === "snow";
        texture = surfaceTexture(THREE, snow);
        material = new THREE.MeshStandardMaterial({ map: texture, bumpMap: texture,
          bumpScale: snow ? 0.014 : 0.001, color: snow ? 0xe4e8e9 : 0xbcc0c1,
          roughness: snow ? 0.92 : 0.10, metalness: snow ? 0 : 0.02,
          emissive: snow ? 0x000000 : 0x5c6870, emissiveIntensity: snow ? 0 : 0.15,
          transparent: true, depthWrite: false, opacity: 1,
          vertexColors: true, side: THREE.FrontSide, polygonOffset: true,
          polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
        detailMaterial = decorateRoadSurfaceMaterial(material, { snow, seed: weather.seed ?? ROAD_SURFACE_SEED, phase_s });
        mesh = new THREE.Mesh(geometry, material);
        mesh.name = snow ? "도로 가장자리 적설" : "도로 물웅덩이";
        mesh.userData = { role: "weather_road_surface", weatherSurface: true, mode: weather.mode,
          strength: weather.strength, seed: weather.seed ?? ROAD_SURFACE_SEED, fixed: true, editable: false,
          stats: geometryData.stats, centers: geometryData.centers };
        mesh.castShadow = false; mesh.receiveShadow = true;
        group.add(mesh);
        mesh.updateMatrixWorld(true);
      } catch (error) {
        const errors = [error];
        for (const cleanup of [() => mesh?.removeFromParent(), () => geometry?.dispose(),
          () => material?.dispose(), () => texture?.dispose()]) {
          try { cleanup(); } catch (cleanupError) { errors.push(cleanupError); }
        }
        if (errors.length > 1) throw new AggregateError(errors, "도로 날씨 생성과 정리에 실패했습니다.");
        throw error;
      }
      const previous = active;
      const next = { mesh, geometry, material, texture, detailMaterial, key, sources: inputs.sources,
        stats: { ...geometryData.stats, centers: geometryData.centers } };
      try { release(previous); } catch (error) {
        const errors = [error];
        try { release(next); } catch (cleanupError) { errors.push(cleanupError); }
        // Three.dispose frees GPU allocations, not the retained attributes/pixels. The preceding
        // surface can be reattached and uploaded again, even after partial cleanup failed.
        if (previous) {
          try { group.add(previous.mesh); previous.mesh.updateMatrixWorld(true); } catch (restoreError) { errors.push(restoreError); }
        }
        if (errors.length > 1) throw new AggregateError(errors, "도로 날씨 교체와 복구에 실패했습니다.");
        throw error;
      }
      active = next;
      return active.stats;
    },
    updatePhase,
    restore() { const previous = active; active = null; release(previous); },
    dispose() { if (disposed) return; disposed = true; const previous = active; active = null; release(previous); },
  };
}
