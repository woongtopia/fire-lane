/* 사진으로 확인한 지붕과 미확인 건물의 낮은 옥상 테두리. 원본 높이·삼각형은 바꾸지 않는다. */
import { groundToWorldXYZ } from "../view/ground-frame.js";

const BASE_LIFT = 0.03; // 원본 건물 lift 0.02m + 겹침 방지 0.01m.
const EPS = 1e-8;
const RIM_WIDTH = 0.14;
const RIM_HEIGHT = 0.18;
const finitePoint = (point) => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite);
const dot2 = (a, b) => a[0] * b[0] + a[1] * b[1];
const sub = (a, b) => a.map((value, index) => value - b[index]);
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const area2 = (ring) => ring.reduce((sum, point, index) => {
  const next = ring[(index + 1) % ring.length];
  return sum + point[0] * next[1] - next[0] * point[1];
}, 0);

function inspectReference(reference) {
  if (!["flat", "gable", "hip"].includes(reference?.kind) || !Number.isFinite(reference.height_m) || reference.height_m <= 0
      || !["roofConcrete", "roofBlue", "roofTile"].includes(reference.material)
      || !Array.isArray(reference.rings) || !reference.rings.length) throw new Error("지붕 종류·높이·재질·외곽이 유효하지 않습니다.");
  for (const ring of reference.rings) {
    if (!Array.isArray(ring) || ring.length < 3 || !ring.every(finitePoint) || Math.abs(area2(ring)) < EPS) {
      throw new Error("지붕 외곽과 내부 구멍에는 유효한 좌표가 필요합니다.");
    }
  }
  if (reference.kind !== "flat" && (!finitePoint(reference.axis) || Math.hypot(...reference.axis) < EPS
      || !Number.isFinite(reference.rise_m) || reference.rise_m <= 0)) throw new Error("경사지붕의 마루 방향·높이가 유효하지 않습니다.");
}

/** 원본의 위쪽 수평 삼각형만 복사한다. 오목 외곽·중정은 원래 삼각분할 그대로 보존된다. */
function capTriangles(geometry, height) {
  const position = geometry?.getAttribute?.("position"), indices = geometry?.getIndex?.() ?? geometry?.index;
  if (!position) return [];
  const count = indices?.count ?? position.count, triangles = [];
  const at = (index) => {
    const vertex = indices ? indices.getX(index) : index;
    return [position.getX(vertex), position.getY(vertex), position.getZ(vertex)];
  };
  for (let i = 0; i + 2 < count; i += 3) {
    const triangle = [at(i), at(i + 1), at(i + 2)];
    if (!triangle.every((point) => point.every(Number.isFinite) && Math.abs(point[1] - height - 0.02) < 0.002)) continue;
    if (cross(sub(triangle[1], triangle[0]), sub(triangle[2], triangle[0]))[1] <= EPS) continue;
    triangles.push(triangle.map(([east, , z]) => [east, -z]));
  }
  return triangles;
}

/** convex polygon ∩ { dot(point, normal) >= offset }. */
function clip(polygon, normal, offset) {
  const result = [];
  for (let index = 0; index < polygon.length; index++) {
    const a = polygon[index], b = polygon[(index + 1) % polygon.length];
    const da = dot2(a, normal) - offset, db = dot2(b, normal) - offset;
    const insideA = da >= -EPS, insideB = db >= -EPS;
    if (insideA) result.push(a);
    if (insideA !== insideB) {
      const t = da / (da - db);
      result.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return result.filter((point, index) => {
    const previous = result[(index + result.length - 1) % result.length];
    return Math.hypot(point[0] - previous[0], point[1] - previous[1]) > EPS;
  });
}

function triangle(bucket, points, uv, desired) {
  // 법선·퇴화 판정도 GPU에 보낼 Float32 좌표로 한다. 아주 얇은 절단 조각은 버린다.
  let [a, b, c] = points.map((point) => point.map(Math.fround)), [ta, tb, tc] = uv;
  let normal = cross(sub(b, a), sub(c, a));
  const length = Math.hypot(...normal);
  if (length < EPS) return;
  if (desired && normal.reduce((sum, value, index) => sum + value * desired[index], 0) < 0) {
    [b, c] = [c, b]; [tb, tc] = [tc, tb]; normal = normal.map((value) => -value);
  }
  normal = normal.map((value) => value / length);
  bucket.position.push(...a, ...b, ...c);
  bucket.normal.push(...normal, ...normal, ...normal);
  bucket.uv.push(...ta, ...tb, ...tc);
}

function topPolygon(bucket, polygon, heightAt, axis = [1, 0]) {
  const world = polygon.map((point) => groundToWorldXYZ(point, heightAt(point)));
  const uv = polygon.map((point) => [dot2(point, axis), dot2(point, [-axis[1], axis[0]])]);
  for (let i = 1; i + 1 < polygon.length; i++) triangle(bucket,
    [world[0], world[i], world[i + 1]], [uv[0], uv[i], uv[i + 1]], [0, 1, 0]);
}

function side(bucket, a, b, lower, upperAt, outward) {
  const world = [groundToWorldXYZ(a, lower), groundToWorldXYZ(b, lower),
    groundToWorldXYZ(b, upperAt(b)), groundToWorldXYZ(a, upperAt(a))];
  const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const uv = [[0, 0], [length, 0], [length, upperAt(b) - lower], [0, upperAt(a) - lower]];
  for (const order of [[0, 1, 2], [0, 2, 3]]) triangle(bucket,
    order.map((index) => world[index]), order.map((index) => uv[index]), groundToWorldXYZ(outward));
}

function ringEdges(rings, callback) {
  rings.forEach((ring, ringIndex) => {
    // 바깥 링은 내부 쪽, 중정 링은 구멍의 바깥 쪽이 건물이다. 입력 winding과 무관하다.
    const insideSign = Math.sign(area2(ring)) * (ringIndex === 0 ? 1 : -1);
    ring.forEach((a, index) => {
      const b = ring[(index + 1) % ring.length], dx = b[0] - a[0], dn = b[1] - a[1];
      const length = Math.hypot(dx, dn);
      if (length < EPS) return;
      const tangent = [dx / length, dn / length], inward = [-tangent[1] * insideSign, tangent[0] * insideSign];
      callback(a, b, tangent, inward, length);
    });
  });
}

function flatRim(bucket, reference, caps) {
  const bottom = reference.height_m + BASE_LIFT, top = bottom + RIM_HEIGHT;
  ringEdges(reference.rings, (a, b, tangent, inward, length) => {
    const across = dot2(a, inward), along = dot2(a, tangent);
    for (const cap of caps) {
      let polygon = clip(cap, inward, across);
      polygon = clip(polygon, inward.map((value) => -value), -across - RIM_WIDTH);
      polygon = clip(polygon, tangent, along);
      polygon = clip(polygon, tangent.map((value) => -value), -along - length);
      if (polygon.length < 3 || Math.abs(area2(polygon)) < EPS) continue;
      topPolygon(bucket, polygon, () => top);
      const direction = Math.sign(area2(polygon));
      polygon.forEach((point, index) => {
        const next = polygon[(index + 1) % polygon.length];
        const dx = next[0] - point[0], dn = next[1] - point[1], edgeLength = Math.hypot(dx, dn);
        if (edgeLength > EPS) side(bucket, point, next, bottom, () => top, [direction * dn / edgeLength, -direction * dx / edgeLength]);
      });
    }
  });
}

function gable(bucket, reference, caps) {
  const axisLength = Math.hypot(...reference.axis), axis = reference.axis.map((value) => value / axisLength);
  const across = [-axis[1], axis[0]], projection = reference.rings[0].map((point) => dot2(point, across));
  const min = Math.min(...projection), max = Math.max(...projection), mid = (min + max) / 2, half = (max - min) / 2;
  if (half < EPS) throw new Error("경사지붕의 폭이 유효하지 않습니다.");
  const bottom = reference.height_m + BASE_LIFT;
  const heightAt = (point) => bottom + reference.rise_m * Math.max(0, 1 - Math.abs(dot2(point, across) - mid) / half);
  for (const cap of caps) {
    // 마루를 가로지르는 원본 삼각형을 먼저 자르므로 면 하나가 마루를 평평하게 덮지 않는다.
    for (const [normal, limit] of [[across, mid], [across.map((value) => -value), -mid]]) {
      topPolygon(bucket, clip(cap, normal, limit), heightAt, axis);
    }
  }
  ringEdges(reference.rings, (a, b, tangent, inward) => {
    const da = dot2(a, across) - mid, db = dot2(b, across) - mid;
    const points = [a];
    if (da * db < -EPS) {
      const t = da / (da - db);
      points.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
    points.push(b);
    for (let i = 1; i < points.length; i++) side(bucket, points[i - 1], points[i], bottom, heightAt, inward.map((value) => -value));
  });
}

function hip(bucket, reference, caps) {
  const axisLength = Math.hypot(...reference.axis), axis = reference.axis.map((value) => value / axisLength);
  const perpendicular = [-axis[1], axis[0]];
  const limits = [axis, perpendicular].map((direction) => {
    const values = reference.rings[0].map((point) => dot2(point, direction));
    return [Math.min(...values), Math.max(...values)];
  });
  const half = Math.min(...limits.map(([min, max]) => (max - min) / 2));
  if (half < EPS) throw new Error("모임지붕의 폭이 유효하지 않습니다.");
  const slope = reference.rise_m / half, bottom = reference.height_m + BASE_LIFT;
  const planes = [axis, perpendicular].flatMap((direction, index) => {
    const [min, max] = limits[index];
    return [{ normal: direction.map((value) => value * slope), constant: -min * slope },
      { normal: direction.map((value) => -value * slope), constant: max * slope }];
  });
  const planeHeight = (plane, point) => dot2(point, plane.normal) + plane.constant;
  const heightAt = (point) => bottom + Math.max(0, Math.min(...planes.map((plane) => planeHeight(plane, point))));
  for (const cap of caps) for (const plane of planes) {
    let polygon = cap;
    for (const other of planes) {
      if (other === plane) continue;
      polygon = clip(polygon, sub(other.normal, plane.normal), plane.constant - other.constant);
    }
    topPolygon(bucket, polygon, heightAt, axis);
  }
  ringEdges(reference.rings, (a, b, tangent, inward) => {
    const cuts = [0, 1];
    // 외곽·중정의 세로 막음면도 경사면 경계를 따라 나눠 옆면 위쪽이 처지지 않게 한다.
    for (let i = 0; i < planes.length; i++) for (let j = i + 1; j < planes.length; j++) {
      const da = planeHeight(planes[i], a) - planeHeight(planes[j], a);
      const db = planeHeight(planes[i], b) - planeHeight(planes[j], b);
      if (da * db < -EPS) cuts.push(da / (da - db));
    }
    cuts.sort((x, y) => x - y);
    for (let i = 1; i < cuts.length; i++) {
      if (cuts[i] - cuts[i - 1] < EPS) continue;
      const point = (t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      side(bucket, point(cuts[i - 1]), point(cuts[i]), bottom, heightAt, inward.map((value) => -value));
    }
  });
}

/** materials는 외부 mat(name) 함수. 이 모듈은 추가 geometry만 소유하며 시작할 때 숨긴다. */
export function createRoofDetails(THREE, group, materials) {
  const sources = [];
  group.traverse((object) => {
    if (object.userData?.role === "gis_building" && !object.userData.photoReplaced && object.userData.roofReference) sources.push(object);
  });
  if (!sources.length) return { setVisible() {}, dispose() {} };
  if (typeof materials !== "function") throw new Error("지붕에는 mat(name) 재질 함수가 필요합니다.");
  const buckets = new Map(), geometries = new Set(), meshes = [];
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    const errors = [];
    for (const mesh of meshes) { try { group.remove(mesh); } catch (error) { errors.push(error); } }
    for (const geometry of geometries) { try { geometry.dispose(); } catch (error) { errors.push(error); } }
    meshes.length = 0; geometries.clear(); buckets.clear();
    if (errors.length) throw new AggregateError(errors, "지붕 도형 정리에 실패했습니다.");
  }
  try {
    for (const source of sources) {
      const reference = source.userData.roofReference;
      inspectReference(reference);
      const caps = capTriangles(source.geometry, reference.height_m);
      // 수평 위쪽 면이 없는 단순 대역·비표준 도형에는 임의 외곽을 만들어 씌우지 않는다.
      if (!caps.length) continue;
      if (!buckets.has(reference.material)) buckets.set(reference.material, {
        position: [], normal: [], uv: [], ids: new Set(), kinds: new Set(), statuses: new Set(), imageNumbers: new Set(),
      });
      const bucket = buckets.get(reference.material);
      bucket.ids.add(source.userData.id); bucket.kinds.add(reference.kind); bucket.statuses.add(reference.status);
      for (const number of reference.imageNumbers ?? []) bucket.imageNumbers.add(number);
      if (reference.kind === "gable") gable(bucket, reference, caps);
      else if (reference.kind === "hip") hip(bucket, reference, caps);
      else flatRim(bucket, reference, caps);
    }
    for (const [name, bucket] of buckets) {
      if (!bucket.position.length) continue;
      const geometry = new THREE.BufferGeometry();
      geometries.add(geometry);
      geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(bucket.position), 3));
      geometry.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(bucket.normal), 3));
      geometry.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(bucket.uv), 2));
      const material = materials(name);
      if (!material) throw new Error(`지붕 재질이 없습니다: ${name}`);
      const mesh = new THREE.Mesh(geometry, material);
      mesh.name = `로드뷰 참고 지붕 · ${name}`;
      mesh.userData = { role: "roof_detail", editable: false, fixed: true, reference_only: true,
        materialName: name, buildingIds: [...bucket.ids], roofKinds: [...bucket.kinds], statuses: [...bucket.statuses],
        imageNumbers: [...bucket.imageNumbers], dimension_status: "PHOTO_RATIO_ESTIMATE" };
      mesh.visible = false; mesh.castShadow = false; mesh.receiveShadow = false;
      meshes.push(mesh);
    }
    for (const mesh of meshes) group.add(mesh);
  } catch (error) {
    try { dispose(); } catch (cleanupError) { throw new AggregateError([error, cleanupError], "지붕 생성과 정리에 실패했습니다."); }
    throw error;
  }
  return { setVisible(value) { if (!disposed) for (const mesh of meshes) mesh.visible = Boolean(value); }, dispose };
}
