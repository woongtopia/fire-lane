/* 표시 도로면의 노출된 경계. 원본 GIS·폭·통행 판정은 바꾸지 않으며 실측 경계가 아니다. */
import { getRoadDisplayPoints, getRoadDisplayWidth, hasDisplayWidth } from "./road-width-review.js";

const EPS = 1e-7;
const CAP_TOLERANCE_M = 0.002; // 원본 면 좌표의 mm 반올림만 허용한다.
const MIN_SEGMENT_M = 0.002;
// 페인트만 도로 안으로 옮긴다. 폭 확인에 쓰는 segments는 원래 경계에 남는다.
export const ROAD_EDGE_PAINT_INSET_M = 0.20;
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const cross = (a, b) => a[0] * b[1] - a[1] * b[0];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const interpolate = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
const bounds = (points) => points.reduce((box, p) => [Math.min(box[0], p[0]), Math.min(box[1], p[1]),
  Math.max(box[2], p[0]), Math.max(box[3], p[1])], [Infinity, Infinity, -Infinity, -Infinity]);
const overlaps = (a, b) => a[0] <= b[2] + EPS && b[0] <= a[2] + EPS
  && a[1] <= b[3] + EPS && b[1] <= a[3] + EPS;
const inBounds = (p, box) => p[0] >= box[0] - EPS && p[0] <= box[2] + EPS
  && p[1] >= box[1] - EPS && p[1] <= box[3] + EPS;
const fail = (message) => { throw new Error(`도로 양쪽 경계 오류: ${message}`); };

function inspectPoints(points, minimum, label) {
  if (!Array.isArray(points) || points.length < minimum
      || points.some((p) => !Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite))) {
    fail(`${label}에 유한한 [동, 북] 좌표가 필요합니다.`);
  }
}

function ringEdges(ring) {
  const edges = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    if (distance(a, b) > EPS) edges.push({ a, b, bounds: bounds([a, b]) });
  }
  return edges;
}

function onSegment(point, a, b) {
  const direction = sub(b, a), relative = sub(point, a), length = Math.hypot(...direction);
  return Math.abs(cross(direction, relative)) <= EPS * length
    && dot(relative, direction) >= -EPS * length
    && dot(relative, direction) <= length * length + EPS * length;
}

// -1: 밖, 0: 경계, 1: 안. 구멍은 도로면에서 제외한다.
function ringLocation(point, edges) {
  let inside = false;
  for (const { a, b } of edges) {
    if (onSegment(point, a, b)) return 0;
    if ((a[1] > point[1]) !== (b[1] > point[1])
        && point[0] < (b[0] - a[0]) * (point[1] - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside ? 1 : -1;
}

function polygonLocation(point, polygon) {
  if (!inBounds(point, polygon.bounds)) return -1;
  const outer = ringLocation(point, polygon.rings[0]);
  if (outer !== 1) return outer;
  for (const hole of polygon.rings.slice(1)) {
    const location = ringLocation(point, hole);
    if (location === 0) return 0;
    if (location === 1) return -1;
  }
  return 1;
}

function capsOf(points, width) {
  if (distance(points[0], points.at(-1)) <= EPS) return [];
  const caps = [];
  for (const sequence of [points, [...points].reverse()]) {
    const endpoint = sequence[0], next = sequence.find((point) => distance(endpoint, point) > EPS);
    if (!next) continue;
    const delta = sub(next, endpoint), length = Math.hypot(...delta);
    caps.push({ endpoint, tangent: delta.map((n) => n / length), halfWidth: width / 2 });
  }
  return caps;
}

function isCap(edge, caps) {
  return caps.some(({ endpoint, tangent, halfWidth }) => {
    if ([edge.a, edge.b].every((point) => {
      const delta = sub(point, endpoint);
      return Math.abs(dot(delta, tangent)) <= CAP_TOLERANCE_M
        && Math.abs(cross(delta, tangent)) <= halfWidth + CAP_TOLERANCE_M;
    })) return true;
    // mm 단위 좌표 반올림은 짧은 첫 중심선 조각의 방향을 크게 흔들 수 있다.
    // 끝점을 가로지르는 실제 면의 단면도 cap으로 인식한다. 도로 밖의 평행선은 제외한다.
    const vector = sub(edge.b, edge.a), length = Math.hypot(...vector);
    const relative = sub(endpoint, edge.a), projection = dot(relative, vector) / (length * length);
    return projection >= -CAP_TOLERANCE_M / length && projection <= 1 + CAP_TOLERANCE_M / length
      && Math.abs(cross(vector, relative)) / length <= CAP_TOLERANCE_M
      && Math.abs(dot(vector, tangent)) / length <= 0.25
      && [edge.a, edge.b].every((point) => distance(point, endpoint) <= halfWidth + CAP_TOLERANCE_M);
  });
}

/** 교차·공선 겹침의 끝을 후보 경계의 0~1 매개변수로 반환한다. */
function splitParameters(edge, other) {
  const r = sub(edge.b, edge.a), s = sub(other.b, other.a), q = sub(other.a, edge.a);
  const denominator = cross(r, s), rLength = Math.hypot(...r), sLength = Math.hypot(...s);
  const clamp = (t) => Math.min(1, Math.max(0, t));
  if (Math.abs(denominator) > EPS * Math.max(rLength, sLength)) {
    const t = cross(q, s) / denominator, u = cross(q, r) / denominator;
    if (t >= -EPS / rLength && t <= 1 + EPS / rLength && u >= -EPS / sLength && u <= 1 + EPS / sLength) {
      return [clamp(t)];
    }
    return [];
  }
  if (Math.abs(cross(q, r)) > EPS * rLength) return [];
  const rr = dot(r, r), values = [dot(q, r) / rr, dot(sub(other.b, edge.a), r) / rr];
  return values.filter((t) => t >= -EPS / rLength && t <= 1 + EPS / rLength).map(clamp);
}

function hiddenInterval(a, b, polygon, neighbours, width) {
  const midpoint = interpolate(a, b, 0.5);
  let coincident = false;
  for (const neighbour of neighbours) {
    const location = polygonLocation(midpoint, neighbour);
    if (location === 1) return true;
    if (location === 0) coincident = true;
  }
  if (!coincident) return false;
  // 맞닿은 면의 양쪽이 도로면이면 내부 이음선이다. 같은 외곽선은 남겨 아래에서 한 번만 그린다.
  const direction = sub(b, a), length = Math.hypot(...direction);
  const probe = Math.min(0.00001, width * 0.01, length * 0.1);
  const normal = [-direction[1] / length * probe, direction[0] / length * probe];
  const unionContains = (point) => polygonLocation(point, polygon) === 1
    || neighbours.some((neighbour) => polygonLocation(point, neighbour) === 1);
  return unionContains([midpoint[0] + normal[0], midpoint[1] + normal[1]])
    && unionContains([midpoint[0] - normal[0], midpoint[1] - normal[1]]);
}

function segmentKey(a, b) {
  const pointKey = (point) => point.map((value) => Math.round(value / EPS)).join(",");
  const keys = [pointKey(a), pointKey(b)].sort();
  return keys.join(";");
}

// 원래 외곽선을 안쪽으로 옮기면 비스듬한 접속부의 끝이 이웃 차도에 다시 들어갈 수 있다.
// 폭 경계는 그대로 두고 이동한 페인트만 이웃 면과 다시 교차·절단한다.
function insetPaintSegments(a, b, shift, polygon) {
  const paint = { a: a.map((value, axis) => value + shift[axis]),
    b: b.map((value, axis) => value + shift[axis]) };
  paint.bounds = bounds([paint.a, paint.b]);
  const sourceMidpoint = interpolate(a, b, 0.5);
  const neighbours = polygon.neighbours.filter((other) => overlaps(paint.bounds, other.bounds)
    // 동일 면/공선 외곽을 공유하는 도로 때문에 정상적인 양쪽 선까지 지우지 않는다.
    && polygonLocation(sourceMidpoint, other) !== 0);
  if (!neighbours.length) return [[paint.a, paint.b]];
  const parameters = [0, 1];
  for (const neighbour of neighbours) {
    for (const ring of neighbour.rings) for (const edge of ring) {
      if (overlaps(paint.bounds, edge.bounds)) parameters.push(...splitParameters(paint, edge));
    }
  }
  parameters.sort((left, right) => left - right);
  const segments = [];
  for (let i = 1; i < parameters.length; i++) {
    const start = interpolate(paint.a, paint.b, parameters[i - 1]);
    const end = interpolate(paint.a, paint.b, parameters[i]);
    if (distance(start, end) < MIN_SEGMENT_M) continue;
    const midpoint = interpolate(start, end, 0.5);
    if (!neighbours.some((other) => polygonLocation(midpoint, other) === 1)) segments.push([start, end]);
  }
  return segments;
}

/**
 * 표시 도로면의 정확한 좌표에서 노출된 양측 경계를 구한다.
 * 끝의 flat cap과 교차로 내부선은 제외한다. 결과는 실측 폭/통행 판정으로 승격하지 않는다.
 * 각 선은 독립 복사본이며 원본 도로·보정 면·중심선을 수정하지 않는다.
 */
export function buildRoadBoundarySegments(roads) {
  if (!Array.isArray(roads)) fail("도로 목록이 필요합니다.");
  const prepared = [], polygons = [];
  for (const road of roads) {
    const width = getRoadDisplayWidth(road);
    if (!hasDisplayWidth(width)) continue;
    if (!Number.isFinite(width.width_m) || width.width_m <= 0 || !Array.isArray(width.polygons) || !width.polygons.length) {
      fail(`${road.id}의 표시 폭·면이 유효하지 않습니다.`);
    }
    const points = getRoadDisplayPoints(road);
    inspectPoints(points, 2, "표시 중심선");
    const entry = { id: road.id, sourceId: road.source_id, widthM: width.width_m,
      widthStatus: width.status, segments: [], paintSegments: [], polygons: [], caps: capsOf(points, width.width_m) };
    for (const rings of width.polygons) {
      if (!Array.isArray(rings) || !rings.length) fail("도로면에 외곽 고리가 필요합니다.");
      for (const ring of rings) inspectPoints(ring, 3, "도로면 고리");
      const polygon = { rings: rings.map(ringEdges), bounds: bounds(rings[0]) };
      if (!polygon.rings[0].length) fail("도로면 외곽 고리가 비어 있습니다.");
      entry.polygons.push(polygon);
      polygons.push(polygon);
    }
    prepared.push(entry);
  }
  // 전체 면의 모든 변을 서로 비교하지 않고 bbox가 닿는 면만 후보로 남긴다.
  for (const polygon of polygons) polygon.neighbours = polygons.filter((other) => other !== polygon && overlaps(polygon.bounds, other.bounds));
  const seen = new Set();
  for (const entry of prepared) {
    for (const polygon of entry.polygons) {
      for (let ringIndex = 0; ringIndex < polygon.rings.length; ringIndex++) {
        const ring = polygon.rings[ringIndex];
        const area2 = ring.reduce((sum, { a, b }) => sum + cross(a, b), 0);
        const roadSide = (area2 > 0 ? 1 : -1) * (ringIndex === 0 ? 1 : -1);
        for (const edge of ring) {
          if (ringIndex === 0 && isCap(edge, entry.caps)) continue;
          const neighbours = polygon.neighbours.filter((other) => overlaps(edge.bounds, other.bounds));
          const parameters = [0, 1];
          for (const neighbour of neighbours) {
            for (const ring of neighbour.rings) for (const other of ring) {
              if (overlaps(edge.bounds, other.bounds)) parameters.push(...splitParameters(edge, other));
            }
          }
          parameters.sort((a, b) => a - b);
          for (let i = 1; i < parameters.length; i++) {
            const a = interpolate(edge.a, edge.b, parameters[i - 1]);
            const b = interpolate(edge.a, edge.b, parameters[i]);
            if (distance(a, b) < MIN_SEGMENT_M || hiddenInterval(a, b, polygon, neighbours, entry.widthM)) continue;
            const key = segmentKey(a, b);
            if (seen.has(key)) continue;
            seen.add(key);
            entry.segments.push([a, b]);
            const direction = sub(b, a), length = Math.hypot(...direction);
            // 극히 좁은 표시 띠에서도 좌우 페인트 중심이 뒤집히지 않게 제한한다.
            const inset = Math.min(ROAD_EDGE_PAINT_INSET_M, entry.widthM / 4);
            const shift = [-direction[1] / length * inset * roadSide, direction[0] / length * inset * roadSide];
            entry.paintSegments.push(...insetPaintSegments(a, b, shift, polygon));
          }
        }
      }
    }
  }
  return prepared.map(({ id, sourceId, widthM, widthStatus, segments, paintSegments }) => ({ id, sourceId, widthM, widthStatus, segments, paintSegments }));
}
