/* 화면에 표시한 도로면 전체에 객체가 포함되는지 검사한다.
   원본 도로와 현실감 접속 보정 중 어떤 면을 쓸지는 호출자가 결정한다.
   Number 좌표 자체를 정확하게 다루며 폭 추정·거리 허용오차·추가 버퍼는 없다. */
import { integerPoints } from "../../core/numeric-interval.js";
import { exactConvexInsidePolygon } from "../../core/exact-polygon.js";
import { getRoadDisplayWidth, hasDisplayWidth } from "../../gis/road-width-review.js";

const same = (a, b) => a[0] === b[0] && a[1] === b[1];
const point = (p) => Array.isArray(p) && p.length === 2 && Array.from(p).every(Number.isFinite);
const cross = (a, b, p) => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
const opposite = (a, b) => (a < 0n && b > 0n) || (a > 0n && b < 0n);
const between = (v, a, b) => (a <= v && v <= b) || (b <= v && v <= a);
const onSegment = (p, a, b) => cross(a, b, p) === 0n && between(p[0], a[0], b[0]) && between(p[1], a[1], b[1]);
const failure = (code, reason) => ({ ok: false, code, reason });
const outside = () => failure("OUTSIDE_ROAD", "객체의 전체 외곽이 현재 표시 도로면 안에 있어야 합니다.");

// 공통 원점을 빼고 공통 2의 인수를 제거한다. 정확한 좌표 관계는 보존하면서
// 0 좌표의 2^-1074 배율 때문에 불필요하게 커지는 BigInt를 줄인다.
function integers(points) {
  const exact = integerPoints(points), origin = exact[0];
  const translated = exact.map((p) => [p[0] - origin[0], p[1] - origin[1]]);
  let combined = 0n;
  for (const p of translated) for (const n of p) combined |= n < 0n ? -n : n;
  if (combined === 0n) return translated;
  const binary = combined.toString(2), shift = BigInt(binary.length - binary.lastIndexOf("1") - 1);
  return shift === 0n ? translated : translated.map((p) => p.map((n) => n >> shift));
}

function bounds(ring) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of ring) {
    b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y);
    b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y);
  }
  return b;
}
const boxesMeet = (a, b) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
const boxContains = (a, b) => a[0] <= b[0] && a[1] <= b[1] && a[2] >= b[2] && a[3] >= b[3];

function segmentsMeet(a, b, c, d) {
  const p = cross(a, b, c), q = cross(a, b, d), r = cross(c, d, a), s = cross(c, d, b);
  return (opposite(p, q) && opposite(r, s)) || (p === 0n && onSegment(c, a, b))
    || (q === 0n && onSegment(d, a, b)) || (r === 0n && onSegment(a, c, d)) || (s === 0n && onSegment(b, c, d));
}

function inside(point, ring) {
  let result = false;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    if (onSegment(point, a, b)) return true;
    if ((a[1] > point[1]) !== (b[1] > point[1])) {
      const side = cross(a, b, point);
      if (b[1] > a[1] ? side > 0n : side < 0n) result = !result;
    }
  }
  return result;
}

function ringProblem(ring) {
  let area = 0n;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length], c = ring[(i + 2) % ring.length];
    area += a[0] * b[1] - a[1] * b[0];
    if (same(a, b) || (cross(a, b, c) === 0n && (onSegment(c, a, b) || onSegment(a, b, c)))) {
      return "중복 또는 되접힌 변이 있습니다.";
    }
    for (let j = i + 2; j < ring.length; j++) {
      if (i === 0 && j === ring.length - 1) continue;
      if (segmentsMeet(a, b, ring[j], ring[(j + 1) % ring.length])) return "고리가 자기 자신과 교차하거나 닿습니다.";
    }
  }
  return area === 0n ? "고리의 면적이 0입니다." : null;
}

function copyRing(value) {
  if (!Array.isArray(value) || value.length < 3 || !Array.from(value).every(point)) throw new Error("유한한 좌표로 된 고리가 필요합니다.");
  const ring = value.map((p) => p.slice());
  if (same(ring[0], ring.at(-1))) ring.pop();
  if (ring.length < 3) throw new Error("고리의 꼭짓점이 3개 미만입니다.");
  const problem = ringProblem(integers(ring));
  if (problem) throw new Error(problem);
  return ring;
}

function ringsMeet(a, b) {
  for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) {
    if (segmentsMeet(a[i], a[(i + 1) % a.length], b[j], b[(j + 1) % b.length])) return true;
  }
  return false;
}

function copyPolygon(value) {
  if (!Array.isArray(value) || !value.length) throw new Error("도로면의 바깥 고리가 없습니다.");
  const rings = Array.from(value, copyRing), exact = integers(rings.flat());
  let offset = 0;
  const normalized = rings.map((ring) => {
    const result = exact.slice(offset, offset + ring.length); offset += ring.length; return result;
  });
  for (let i = 1; i < normalized.length; i++) {
    const hole = normalized[i];
    if (!inside(hole[0], normalized[0]) || ringsMeet(normalized[0], hole)) {
      throw new Error("구멍 고리가 바깥 고리의 내부에 분리되어 있지 않습니다.");
    }
    for (let j = 1; j < i; j++) {
      if (ringsMeet(hole, normalized[j]) || inside(hole[0], normalized[j]) || inside(normalized[j][0], hole)) {
        throw new Error("구멍 고리들이 닿거나 겹치거나 서로 포함됩니다.");
      }
    }
  }
  return { rings, bounds: bounds(rings[0]) };
}

// 고정 개수의 leaf는 성능 설정일 뿐 도로 포함 판정의 수치 기준이 아니다.
function index(polygons) {
  if (!polygons.length) return null;
  const b = polygons.reduce((out, p) => [Math.min(out[0], p.bounds[0]), Math.min(out[1], p.bounds[1]),
    Math.max(out[2], p.bounds[2]), Math.max(out[3], p.bounds[3])], [Infinity, Infinity, -Infinity, -Infinity]);
  if (polygons.length <= 8) return { bounds: b, polygons };
  const axis = b[2] - b[0] >= b[3] - b[1] ? 0 : 1;
  const sorted = [...polygons].sort((a, c) => a.bounds[axis] - c.bounds[axis]), middle = Math.floor(sorted.length / 2);
  return { bounds: b, left: index(sorted.slice(0, middle)), right: index(sorted.slice(middle)) };
}

function candidates(node, box, out = []) {
  if (!node || !boxesMeet(node.bounds, box)) return out;
  if (node.polygons) { for (const p of node.polygons) if (boxesMeet(p.bounds, box)) out.push(p); }
  else { candidates(node.left, box, out); candidates(node.right, box, out); }
  return out;
}

function containsPoint(polygon, p) {
  const exact = integers([p, ...polygon.rings.flat()]), position = exact[0];
  let offset = 1;
  for (const [i, ring] of polygon.rings.entries()) {
    const normalized = exact.slice(offset, offset + ring.length); offset += ring.length;
    const included = inside(position, normalized);
    if (i === 0 && !included) return false;
    if (i > 0 && included && !normalized.some((a, j) => onSegment(position, a, normalized[(j + 1) % normalized.length]))) return false;
  }
  return true;
}

const fraction = (n, d = 1n) => d < 0n ? [-n, -d] : [n, d];
const compare = (a, b) => {
  const n = a[0] * b[1] - b[0] * a[1]; return n < 0n ? -1 : n > 0n ? 1 : 0;
};
const middle = (a, b) => [a[0] * b[1] + b[0] * a[1], 2n * a[1] * b[1]];

function edges(rings, group) {
  return rings.flatMap((ring) => ring.map((a, i) => {
    const b = ring[(i + 1) % ring.length];
    return { a, b, group, minX: a[0] < b[0] ? a[0] : b[0], maxX: a[0] > b[0] ? a[0] : b[0],
      minY: a[1] < b[1] ? a[1] : b[1], maxY: a[1] > b[1] ? a[1] : b[1] };
  }));
}

function intersectionX(first, second) {
  if (first.maxX < second.minX || second.maxX < first.minX || first.maxY < second.minY || second.maxY < first.minY) return null;
  const { a, b } = first, { a: c, b: d } = second;
  const rx = b[0] - a[0], ry = b[1] - a[1], sx = d[0] - c[0], sy = d[1] - c[1];
  let denominator = rx * sy - ry * sx;
  if (denominator === 0n) return null; // 같은 직선 위 구간의 끝은 이미 꼭짓점 이벤트에 있다.
  let t = (c[0] - a[0]) * sy - (c[1] - a[1]) * sx;
  let u = (c[0] - a[0]) * ry - (c[1] - a[1]) * rx;
  if (denominator < 0n) { denominator = -denominator; t = -t; u = -u; }
  if (t < 0n || t > denominator || u < 0n || u > denominator) return null;
  return [a[0] * denominator + rx * t, denominator];
}

function sections(boundary, x) {
  const crossings = [];
  for (const { a, b, minX, maxX } of boundary) {
    // x는 모든 꼭짓점·교차점 사이의 열린 구간에 있으므로 끝점 처리나 epsilon이 필요 없다.
    if (minX * x[1] >= x[0] || maxX * x[1] <= x[0]) continue;
    const dx = b[0] - a[0];
    crossings.push(fraction(a[1] * dx * x[1] + (b[1] - a[1]) * (x[0] - a[0] * x[1]), dx * x[1]));
  }
  crossings.sort(compare);
  const intervals = [];
  for (let i = 0; i < crossings.length; i += 2) intervals.push([crossings[i], crossings[i + 1]]);
  return intervals;
}

function covered(required, available) {
  available.sort((a, b) => compare(a[0], b[0]) || compare(a[1], b[1]));
  const union = [];
  for (const interval of available) {
    const previous = union.at(-1);
    if (!previous || compare(previous[1], interval[0]) < 0) union.push(interval.slice());
    else if (compare(previous[1], interval[1]) < 0) previous[1] = interval[1];
  }
  return required.every(([lo, hi]) => union.some(([a, b]) => compare(a, lo) <= 0 && compare(hi, b) <= 0));
}

function unionContains(footprint, polygons) {
  const allRings = [footprint, ...polygons.flatMap((p) => p.rings)], exact = integers(allRings.flat());
  let offset = 0;
  const rings = allRings.map((ring) => {
    const result = exact.slice(offset, offset + ring.length); offset += ring.length; return result;
  });
  const area = (ring) => {
    const result = ring.reduce((sum, a, i) => {
      const b = ring[(i + 1) % ring.length]; return sum + a[0] * b[1] - a[1] * b[0];
    }, 0n);
    return result < 0n ? -result : result;
  };
  let surfaceArea = 0n, areaOffset = 1;
  for (const polygon of polygons) {
    surfaceArea += area(rings[areaOffset++]);
    for (let i = 1; i < polygon.rings.length; i++) surfaceArea -= area(rings[areaOffset++]);
  }
  // 겹친 면을 중복 합산한 상한조차 객체 면적보다 작으면 전체 포함은 불가능하다.
  if (surfaceArea < area(rings[0])) return false;
  const required = edges([rings[0]], 0);
  let ringOffset = 1;
  const surfaces = polygons.map((p, i) => {
    const result = edges(rings.slice(ringOffset, ringOffset + p.rings.length), i + 1);
    ringOffset += p.rings.length; return result;
  });
  const xMin = required.reduce((x, edge) => x < edge.minX ? x : edge.minX, required[0].minX);
  const xMax = required.reduce((x, edge) => x > edge.maxX ? x : edge.maxX, required[0].maxX);
  const boundary = [required, ...surfaces].flat().filter((edge) => edge.maxX >= xMin && edge.minX <= xMax);
  const events = [fraction(xMin), fraction(xMax)];
  for (const edge of boundary) for (const p of [edge.a, edge.b]) {
    if (xMin < p[0] && p[0] < xMax) events.push(fraction(p[0]));
  }
  for (let i = 0; i < boundary.length; i++) for (let j = i + 1; j < boundary.length; j++) {
    if (boundary[i].group === boundary[j].group) continue;
    const x = intersectionX(boundary[i], boundary[j]);
    if (x && xMin * x[1] < x[0] && x[0] < xMax * x[1]) events.push(x);
  }
  events.sort(compare);
  const unique = events.filter((x, i) => i === 0 || compare(x, events[i - 1]) !== 0);
  for (let i = 0; i + 1 < unique.length; i++) {
    const x = middle(unique[i], unique[i + 1]);
    if (!covered(sections(required, x), surfaces.flatMap((surface) => sections(surface, x)))) return false;
  }
  // 모든 경계 교차 x에서 분할하므로 구간 내부에서 단면의 순서는 바뀌지 않는다.
  // 도로 union은 닫힌 집합이므로 면적이 있는 footprint 내부의 포함은 경계의 포함도 보장한다.
  return true;
}

function convex(ring) {
  let sign = 0n;
  for (let i = 0; i < ring.length; i++) {
    const c = cross(ring[i], ring[(i + 1) % ring.length], ring[(i + 2) % ring.length]);
    if (c !== 0n) {
      if (opposite(c, sign)) return false;
      sign = c;
    }
  }
  return true;
}

/** 표시 도로를 한 번 복사·검사한다. 무효 hole을 제거해 바깥 면만 허용하지 않는다. */
export function createRoadPlacement(roads) {
  const polygons = [], rejected = [];
  let roadCount = 0, missingWidthCount = 0;
  const list = Array.isArray(roads) ? roads : [];
  for (const [roadIndex, road] of list.entries()) {
    if (!road || typeof road !== "object" || Array.isArray(road)) {
      rejected.push({ road_index: roadIndex, road_id: null, reason: "도로 자료가 객체가 아닙니다." }); continue;
    }
    const width = getRoadDisplayWidth(road);
    if (!hasDisplayWidth(width) || !Number.isFinite(width.width_m) || width.width_m <= 0) { missingWidthCount++; continue; }
    try {
      if (!Array.isArray(width.polygons) || !width.polygons.length) throw new Error("표시 도로면이 없습니다.");
      const copied = Array.from(width.polygons, copyPolygon);
      polygons.push(...copied); roadCount++;
    } catch (error) {
      rejected.push({ road_index: roadIndex, road_id: road.id ?? null, reason: error.message });
    }
  }
  const tree = index(polygons);
  const summary = Object.freeze({ road_count: roadCount, polygon_count: polygons.length,
    missing_width_road_count: missingWidthCount, invalid_road_count: rejected.length,
    rejected_roads: Object.freeze(rejected.map(Object.freeze)) });
  return {
    summary,
    check(value) {
      let footprint;
      try { footprint = copyRing(value); }
      catch (error) { return failure("INVALID_FOOTPRINT", `객체 외곽을 검사할 수 없습니다. ${error.message}`); }
      if (!tree) return failure("ROAD_GEOMETRY_UNAVAILABLE", "폭과 도로면이 확인된 표시 도로가 없어 배치할 수 없습니다.");
      const box = bounds(footprint), nearby = candidates(tree, box);
      if (!nearby.length) return outside();
      // 초기 배치 검색과 드래그의 일반적인 단일 도로 내부는 union 분할 없이 증명한다.
      if (convex(integers(footprint)) && nearby.some((p) => p.rings.length === 1
          && boxContains(p.bounds, box) && exactConvexInsidePolygon(footprint, p.rings[0]))) return { ok: true };
      // 꼭짓점 검사로는 승인하지 않는다. 큰 드래그 영역의 확실한 도로 이탈만 일찍 거부한다.
      if (footprint.some((p) => !candidates(tree, [p[0], p[1], p[0], p[1]]).some((surface) => containsPoint(surface, p)))) return outside();
      return unionContains(footprint, nearby) ? { ok: true } : outside();
    },
  };
}
