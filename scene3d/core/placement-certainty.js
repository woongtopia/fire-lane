/* 배치 수치 인증: 실제 거리 허용오차가 아니라 계산으로 증명할 수 있는 범위를 다룬다.
 * Number 입력 자체를 정확한 값으로 해석한다(측량 오차를 추정하지 않는다).
 * 생성 외곽의 각 꼭짓점을 구간으로 감싼다. 그 box들의 볼록 껍질은 가능한 외곽을
 * 모두 포함하므로, 껍질끼리 분리되거나 껍질 전체가 구역 안일 때만 통과시킨다.
 * 겹침/이탈도 증명하지 못하면 UNCERTAIN이다. 임의 epsilon이나 정책 숫자는 없다.
 * 원래 외곽/화면 계산도 구간 안에 포함하므로 라이브러리 sin/cos 차이로 빠지지 않는다.
 */
import { add, sub, mul, div, neg, point, sinCosDegInterval, exactCrossSign } from "./numeric-interval.js";
import {
  exactConvexHull, exactPolygonsMeet, exactConvexInsidePolygon, exactPointInClosedPolygon,
} from "./exact-polygon.js";

export const CERTAINTY = Object.freeze({ YES: "YES", NO: "NO", UNCERTAIN: "UNCERTAIN" });
const edges = (vertices) => vertices.map((p, i) => [p, vertices[(i + 1) % vertices.length]]);
const isPoint = (v) => v.every((x) => x[0] === x[1]);
const values = (v) => v.map((x) => x[0]);
const bounds = (polygon) => [0, 1].map((axis) => polygon.reduce((range, v) =>
  [Math.min(range[0], v[axis]), Math.max(range[1], v[axis])], [Infinity, -Infinity]));

/** 외적의 부호. 구간이 0을 가로지르면 부호를 확정하지 않는다. */
function crossSign(o, a, b) {
  if ([o, a, b].every(isPoint)) return exactCrossSign(values(o), values(a), values(b));
  const r = sub(mul(sub(a[0], o[0]), sub(b[1], o[1])), mul(sub(a[1], o[1]), sub(b[0], o[0])));
  if (!r) return null;
  return r[0] > 0 ? 1 : r[1] < 0 ? -1 : r[0] === 0 && r[1] === 0 ? 0 : null;
}

function properCross(a, b, c, d) {
  const s = [crossSign(a, b, c), crossSign(a, b, d), crossSign(c, d, a), crossSign(c, d, b)];
  return s.every((v) => v === -1 || v === 1) && s[0] !== s[1] && s[2] !== s[3];
}

// 생성 직사각형은 시계 방향이다. 모든 변의 오른쪽임을 확인한 점만 안쪽이다.
function inRectangle(v, rectangle, closed = true) {
  return edges(rectangle.vertices).every(([a, b]) => {
    const s = crossSign(a, b, v);
    return s === -1 || (closed && s === 0);
  });
}

/** 이미 주어진 건물/원천 외곽은 정확한 Number 좌표 다각형으로 취급한다. */
export function fixedPolygon(polygon) {
  return { vertices: polygon.map((v) => v.map(point)), outer: polygon, bounds: bounds(polygon), exact: true, rectangle: false };
}

/** 중심·치수·방향에서 외곽을 만드는 모든 연산에 반올림 구간을 전파한다. */
export function rectangleEnvelope(center, heading, dims, clearance, rendered) {
  const trig = sinCosDegInterval(heading);
  if (!trig) return null;
  const halfLength = div(add(point(dims.length), mul(point(2), point(clearance))), point(2));
  const halfWidth = div(add(point(dims.width), mul(point(2), point(clearance))), point(2));
  const fe = mul(trig.sin, halfLength), fn = mul(trig.cos, halfLength);
  const re = mul(trig.cos, halfWidth), rn = neg(mul(trig.sin, halfWidth));
  const offsets = [[add(fe, re), add(fn, rn)], [sub(re, fe), sub(rn, fn)],
    [neg(add(fe, re)), neg(add(fn, rn))], [sub(fe, re), sub(fn, rn)]];
  const vertices = offsets.map((v, i) => v.map((x, j) => {
    const r = add(point(center[j]), x), n = rendered[i][j];
    return r && Number.isFinite(n) ? [Math.min(r[0], n), Math.max(r[1], n)] : null;
  }));
  if (vertices.some((v) => v.some((x) => x === null))) return null;
  const boxes = vertices.flatMap(([x, y]) => [[x[0], y[0]], [x[0], y[1]], [x[1], y[0]], [x[1], y[1]]]);
  const outer = exactConvexHull(boxes);
  if (!outer) return null;
  return { vertices, outer, bounds: bounds(outer), center, exact: vertices.every(isPoint), rectangle: true };
}

/** 닫힌 외곽끼리 만남을 YES/NO/UNCERTAIN으로 구분한다. */
export function contactCertainty(a, b) {
  if (!a || !b) return CERTAINTY.UNCERTAIN;
  // 구간 껍질의 축정렬 범위가 엄격히 분리되면 추가 계산 없이도 분리가 증명된다.
  if ([0, 1].some((axis) => a.bounds[axis][1] < b.bounds[axis][0] || b.bounds[axis][1] < a.bounds[axis][0])) {
    return CERTAINTY.NO;
  }
  if (!exactPolygonsMeet(a.outer, b.outer)) return CERTAINTY.NO;
  if (a.exact && b.exact) return CERTAINTY.YES;
  // 두 볼록 직사각형의 분리축 정리. 각 변마다 상대 꼭짓점 하나가 확실히 안쪽이면
  // 분리하는 변이 없으므로 내부가 겹친다. 같은 방향의 긴 변이 나란한 겹침도 잡는다.
  if (a.rectangle && b.rectangle && [[a, b], [b, a]].every(([own, other]) =>
    edges(own.vertices).every(([v, w]) => other.vertices.some((p) => crossSign(v, w, p) === -1)))) {
    return CERTAINTY.YES;
  }
  if (edges(a.vertices).some(([v, w]) => edges(b.vertices).some(([p, q]) => properCross(v, w, p, q)))) {
    return CERTAINTY.YES;
  }
  // 실제 외곽에 속하는 꼭짓점/중심이 상대 직사각형 안임을 증명하면 겹침이다.
  for (const [rect, other] of [[a, b], [b, a]]) {
    if (!rect.rectangle) continue;
    if (other.vertices.some((v) => inRectangle(v, rect))) return CERTAINTY.YES;
    if (other.center && inRectangle(other.center.map(point), rect)) return CERTAINTY.YES;
  }
  // 큰 오목 건물이 차량 전체를 둘러싸는 경우도 중심의 실제 포함으로 증명한다.
  if (a.center && b.exact && exactPointInClosedPolygon(a.center, b.outer)) return CERTAINTY.YES;
  if (b.center && a.exact && exactPointInClosedPolygon(b.center, a.outer)) return CERTAINTY.YES;
  return CERTAINTY.UNCERTAIN;
}

/** 구역 경계 포함 정책은 보존한다. 불확실한 경계를 구역 밖이라고 단정하지 않는다. */
export function containmentCertainty(rectangle, area) {
  if (!rectangle) return CERTAINTY.UNCERTAIN;
  if (exactConvexInsidePolygon(rectangle.outer, area)) return CERTAINTY.YES;
  if (rectangle.exact || !exactPointInClosedPolygon(rectangle.center, area)) return CERTAINTY.NO;
  const p = fixedPolygon(area);
  if (p.vertices.some((v) => inRectangle(v, rectangle, false))) return CERTAINTY.NO;
  if (edges(rectangle.vertices).some(([v, w]) => edges(p.vertices).some(([a, b]) => properCross(v, w, a, b)))) {
    return CERTAINTY.NO;
  }
  return CERTAINTY.UNCERTAIN;
}
