/* 유한한 Number 좌표를 같은 양의 배율의 BigInt 정수로 옮겨 판정하는 순수 기하 함수.
   입력 Number 자체를 정확한 좌표로 보고, 허용 거리나 반올림한 중간 좌표를 도입하지 않는다.
   단순 다각형을 전제로 한다. convexInside의 첫 인자는 넓이가 있는 볼록 다각형이어야 한다.
   구간 외곽의 안팎을 증명할 때 쓴다. 삼각함수 오차 범위나 배치 정책은 여기서 정하지 않는다. */
import { integerPoints } from "./numeric-interval.js";

const cross = (a, b, p) => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
const opposite = (a, b) => (a < 0n && b > 0n) || (a > 0n && b < 0n);
const between = (v, a, b) => (a <= v && v <= b) || (b <= v && v <= a);
const onSegment = (p, a, b) => cross(a, b, p) === 0n && between(p[0], a[0], b[0]) && between(p[1], a[1], b[1]);

/** 모든 도형을 함께 정규화해 배율을 맞춘다. 무효 입력으로 안전 증명을 만들지 않는다. */
function normalize(...polygons) {
  const points = integerPoints(polygons.flat());
  if (points === null) throw new TypeError("정확 기하 판정에 유한한 좌표가 필요하다");
  let offset = 0;
  return polygons.map((p) => {
    const out = points.slice(offset, offset + p.length);
    offset += p.length;
    return out;
  });
}

function requirePolygon(poly) {
  if (!Array.isArray(poly) || poly.length < 3) throw new TypeError("면적이 있는 다각형이 필요하다");
}

function segmentsMeet(a, b, c, d) {
  const abC = cross(a, b, c), abD = cross(a, b, d), cdA = cross(c, d, a), cdB = cross(c, d, b);
  if (opposite(abC, abD) && opposite(cdA, cdB)) return true;
  return (abC === 0n && onSegment(c, a, b)) || (abD === 0n && onSegment(d, a, b))
    || (cdA === 0n && onSegment(a, c, d)) || (cdB === 0n && onSegment(b, c, d));
}

/** 정수 좌표의 닫힌 다각형. 교점을 나눗셈으로 만들지 않고 외적 부호로 오른쪽 교차를 센다. */
function pointInClosedPolygon(point, polygon) {
  let inside = false;
  for (let i = 0; i < polygon.length; i += 1) {
    const a = polygon[i], b = polygon[(i + 1) % polygon.length];
    if (onSegment(point, a, b)) return true;
    if ((a[1] > point[1]) !== (b[1] > point[1])) {
      const side = cross(a, b, point);
      if (b[1] > a[1] ? side > 0n : side < 0n) inside = !inside;
    }
  }
  return inside;
}

/** 점들을 포함하는 최소 볼록 다각형. 중복·공선 중간점을 빼고 넓이가 없으면 null. */
export function exactConvexHull(points) {
  const normalized = integerPoints(points);
  if (normalized === null || normalized.length < 3) return null;
  const sorted = normalized.map((point, index) => ({ point, index })).sort((a, b) => {
    if (a.point[0] !== b.point[0]) return a.point[0] < b.point[0] ? -1 : 1;
    return a.point[1] === b.point[1] ? 0 : a.point[1] < b.point[1] ? -1 : 1;
  }).filter((entry, i, list) => i === 0 || entry.point[0] !== list[i - 1].point[0] || entry.point[1] !== list[i - 1].point[1]);
  if (sorted.length < 3) return null;
  const half = (entries) => {
    const out = [];
    for (const entry of entries) {
      while (out.length >= 2 && cross(out.at(-2).point, out.at(-1).point, entry.point) <= 0n) out.pop();
      out.push(entry);
    }
    return out;
  };
  const lower = half(sorted), upper = half([...sorted].reverse());
  const hull = [...lower.slice(0, -1), ...upper.slice(0, -1)];
  return hull.length >= 3 ? hull.map(({ index }) => [points[index][0], points[index][1]]) : null;
}

/** 점이 닫힌 다각형에 포함되는가. 변·꼭짓점 위도 포함한다. */
export function exactPointInClosedPolygon(point, polygon) {
  requirePolygon(polygon);
  const [[p], poly] = normalize([point], polygon);
  return pointInClosedPolygon(p, poly);
}

/** 닫힌 다각형 사이의 닿음·교차·포함. 부동소수 외적을 쓰지 않는다. */
export function exactPolygonsMeet(A, B) {
  requirePolygon(A);
  requirePolygon(B);
  const [a, b] = normalize(A, B);
  for (let i = 0; i < a.length; i += 1) {
    for (let j = 0; j < b.length; j += 1) {
      if (segmentsMeet(a[i], a[(i + 1) % a.length], b[j], b[(j + 1) % b.length])) return true;
    }
  }
  return a.some((point) => pointInClosedPolygon(point, b)) || b.some((point) => pointInClosedPolygon(point, a));
}

const fractionLess = (a, b) => a[0] * b[1] < b[0] * a[1];  // 분모는 항상 양수다.

/** 선분이 볼록 다각형의 열린 내부에 들어오는가. Liang–Barsky 경계를 정확한 분수로 비교한다. */
function segmentMeetsOpenConvex(a, b, polygon, sign) {
  let low = [0n, 1n], high = [1n, 1n];
  for (let i = 0; i < polygon.length; i += 1) {
    const v = polygon[i], w = polygon[(i + 1) % polygon.length];
    const p0 = sign * cross(v, w, a), q = sign * (cross(v, w, b) - cross(v, w, a));
    if (q === 0n) {
      if (p0 <= 0n) return false;
    } else if (q > 0n) {
      const bound = [-p0, q];
      if (fractionLess(low, bound)) low = bound;
    } else {
      const bound = [p0, -q];
      if (fractionLess(bound, high)) high = bound;
    }
    if (!fractionLess(low, high)) return false;
  }
  return fractionLess(low, high);
}

/** 볼록 R이 단순 P의 닫힌 영역에 모두 포함되는가. P가 오목해도 변의 내부 침범을 찾는다. */
export function exactConvexInsidePolygon(R, P) {
  requirePolygon(R);
  requirePolygon(P);
  const [r, p] = normalize(R, P);
  let area = 0n;
  for (let i = 1; i + 1 < r.length; i += 1) area += cross(r[0], r[i], r[i + 1]);
  if (area === 0n) throw new TypeError("포함 검사할 볼록 다각형의 넓이가 0이다");
  const sign = area > 0n ? 1n : -1n;
  for (let i = 0; i < p.length; i += 1) {
    if (segmentMeetsOpenConvex(p[i], p[(i + 1) % p.length], r, sign)) return false;
  }
  // 볼록 도형의 꼭짓점 평균은 내부에 있다. Number로 반올림하지 않고 P를 꼭짓점 수만큼 곱해 비교한다.
  const count = BigInt(r.length);
  const sum = r.reduce((acc, point) => [acc[0] + point[0], acc[1] + point[1]], [0n, 0n]);
  return pointInClosedPolygon(sum, p.map((point) => [point[0] * count, point[1] * count]));
}
