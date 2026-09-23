/* scene3d/core/geometry.js — 지면 평면 기하(순수 함수, Three.js 없음)
   ════════════════════════════════════════════════════════════
   좌표는 [동, 북](m). 입력 검증(자기교차 다각형 거부)과 배치 검사가 함께 쓴다.

   ★ 판정에 오차 허용(epsilon)을 두지 않는다. 경계에 정확히 닿는지는 부동소수
     계산 결과를 그대로 따른다. 허용오차는 미정 정책(PLAN #101)이라 코드에 숫자를
     만들지 않는다. 대신 방위각이 90°의 배수면 sin·cos 를 정확한 값으로 돌려,
     같은 배치를 0°·180°·360° 로 적어도 판정이 갈리지 않게 한다.
   ★ 다각형은 단순 다각형(자기교차 없음)을 전제로 한다. 입력 검증이 먼저 거른다.
   ★ 절대 좌표끼리 곱하거나 더하지 않고 좌표끼리의 차이로 계산한다. 방향과 중심은 첫
     꼭짓점 기준, 점 포함의 교차 비교는 각 변의 시작점 기준이다. 절대 좌표를 서로
     곱하면(예: 원점 기준 신발끈 넓이) 큰 좌표에서 반올림 오차가 넓이보다 커져 방향
     부호가 뒤집힌다. 2026-09-23 검토에서 좌표 약 3억 m 이상에서 1×1m 구역이 4×2m
     차량을 받아들이는 결함으로 드러났다.
     그래서 이 파일의 판정 함수는 꼭짓점을 정확히 평행이동한 입력에서 같은 결과를 낸다.
     다만 차량 외곽 꼭짓점(orientedRect)은 절대 중심에 오프셋을 더해 만들므로 반올림
     크기가 좌표 크기를 따른다. 90° 배수가 아닌 방향에서 수학적으로 정확히 닿는 경우는
     원점에서도 반올림에 따라 겹침 여부가 갈리고 위치에 따라서도 달라질 수 있다. 이를
     정하는 허용오차는 미정 정책이다(PLAN #101).
   ════════════════════════════════════════════════════════════ */

/** 방위각(북 0°, 시계 방향, 도) → [sin, cos]. 90° 배수는 정확한 값. */
export function sinCosDeg(deg) {
  const d = ((deg % 360) + 360) % 360;
  if (d === 0) return [0, 1];
  if (d === 90) return [1, 0];
  if (d === 180) return [0, -1];
  if (d === 270) return [-1, 0];
  const rad = (d * Math.PI) / 180;
  return [Math.sin(rad), Math.cos(rad)];
}

/** 방위각 heading 으로 놓인 길이 length·폭 width 직사각형의 꼭짓점 4개(차례대로 이어진 순서). */
export function orientedRect([ce, cn], headingDeg, length, width) {
  const [s, c] = sinCosDeg(headingDeg);
  // 앞 방향 f = (sin, cos), 오른쪽 r = (cos, −sin). 오프셋을 먼저 구하고 중심에 한 번만 더한다.
  const fe = (s * length) / 2, fn = (c * length) / 2;
  const re = (c * width) / 2, rn = (-s * width) / 2;
  return [
    [ce + (fe + re), cn + (fn + rn)],
    [ce + (-fe + re), cn + (-fn + rn)],
    [ce + (-fe - re), cn + (-fn - rn)],
    [ce + (fe - re), cn + (fn - rn)],
  ];
}

/** o→a 와 o→b 의 외적. 양수면 b 가 o→a 의 왼쪽. */
export function cross(o, a, b) {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

/** p 가 닫힌 선분 ab 위인가. */
export function onSegment(p, a, b) {
  return cross(a, b, p) === 0
    && Math.min(a[0], b[0]) <= p[0] && p[0] <= Math.max(a[0], b[0])
    && Math.min(a[1], b[1]) <= p[1] && p[1] <= Math.max(a[1], b[1]);
}

/** 닫힌 선분 ab 와 cd 가 한 점이라도 만나는가(끝점 닿음·공선 겹침 포함). */
export function segmentsMeet(a, b, c, d) {
  const d1 = cross(c, d, a), d2 = cross(c, d, b), d3 = cross(a, b, c), d4 = cross(a, b, d);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
  return (d1 === 0 && onSegment(a, c, d)) || (d2 === 0 && onSegment(b, c, d))
    || (d3 === 0 && onSegment(c, a, b)) || (d4 === 0 && onSegment(d, a, b));
}

const edges = (poly) => poly.map((p, i) => [p, poly[(i + 1) % poly.length]]);

/** 점이 닫힌 다각형(경계 포함) 안인가. */
export function pointInClosedPolygon(p, poly) {
  if (edges(poly).some(([a, b]) => onSegment(p, a, b))) return true;
  let inside = false;
  for (const [[xi, yi], [xj, yj]] of edges(poly)) {
    // 교차점의 x 를 절대 좌표로 만들지 않고 변의 시작점 기준 차이끼리 비교한다.
    if ((yi > p[1]) !== (yj > p[1]) && p[0] - xi < ((xj - xi) * (p[1] - yi)) / (yj - yi)) inside = !inside;
  }
  return inside;
}

/** 다각형 꼭짓점 순서의 방향 부호(반시계 +1, 시계 −1). 첫 꼭짓점 기준 차이로 계산한다. */
function orientation(poly) {
  let twice = 0;
  for (let i = 1; i + 1 < poly.length; i++) twice += cross(poly[0], poly[i], poly[i + 1]);
  return twice > 0 ? 1 : -1;
}

/** 닫힌 다각형 A 와 B 가 한 점이라도 만나는가(변 교차, 닿음, 한쪽이 다른 쪽을 통째로 포함). */
export function polygonsMeet(A, B) {
  const ea = edges(A), eb = edges(B);
  if (ea.some(([a, b]) => eb.some(([c, d]) => segmentsMeet(a, b, c, d)))) return true;
  return A.some((p) => pointInClosedPolygon(p, B)) || B.some((p) => pointInClosedPolygon(p, A));
}

/**
 * 닫힌 선분 ab 가 볼록 다각형 R 의 열린 내부와 만나는가(Liang–Barsky).
 * R 의 각 변 i 에 대해 g_i(t) = s·cross(v_i, v_i+1, a + t(b − a)) 가 모두 0 보다 큰 t ∈ [0, 1] 이
 * 있는지 본다. s 는 R 의 꼭짓점 순서 방향 부호다.
 */
export function segmentMeetsOpenConvex(a, b, R) {
  const s = orientation(R);
  let lo = 0, hi = 1;
  for (const [v, w] of edges(R)) {
    const p0 = s * cross(v, w, a);
    const q = s * (cross(v, w, b) - cross(v, w, a));
    if (q === 0) {
      if (p0 <= 0) return false;
    } else if (q > 0) {
      lo = Math.max(lo, -p0 / q);
    } else {
      hi = Math.min(hi, -p0 / q);
    }
    if (lo >= hi) return false;
  }
  return lo < hi;
}

/**
 * 볼록 다각형 R 이 단순 다각형 P 안(경계 포함)에 완전히 들어가는가.
 * P 의 어떤 변도 R 의 열린 내부와 만나지 않으면 R 의 내부는 통째로 P 안이거나 통째로 밖이다.
 * 그러므로 R 의 중심 한 점이 닫힌 P 안인지로 판정한다. 오목한 P 에서도 성립한다.
 */
export function convexInsidePolygon(R, P) {
  if (edges(P).some(([a, b]) => segmentMeetsOpenConvex(a, b, R))) return false;
  // 중심도 첫 꼭짓점 기준 차이의 평균으로 구해 큰 좌표를 여러 번 더하지 않는다.
  const [ox, oy] = R[0];
  const center = [ox + R.reduce((t, p) => t + (p[0] - ox), 0) / R.length, oy + R.reduce((t, p) => t + (p[1] - oy), 0) / R.length];
  return pointInClosedPolygon(center, P);
}

/** 단순 다각형인가. 아니면 이유 문장을, 맞으면 null 을 돌려준다. 꼭짓점 수의 제곱에 비례한다. */
export function simplePolygonProblem(poly) {
  const es = edges(poly), n = es.length;
  for (let i = 0; i < n; i++) {
    const [a, b] = es[i];
    if (a[0] === b[0] && a[1] === b[1]) return `꼭짓점 ${i}과 다음 꼭짓점이 같다`;
  }
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const [a, b] = es[i], [c, d] = es[j];
      const adjacent = j === i + 1 || (i === 0 && j === n - 1);
      if (!adjacent) {
        if (segmentsMeet(a, b, c, d)) return `변 ${i}과 변 ${j}이 교차하거나 닿는다(자기교차)`;
        continue;
      }
      // 이웃한 변은 공유 꼭짓점에서만 만나야 한다. 한 줄로 되돌아가 겹치면 자기교차다.
      const [p, shared, q] = j === i + 1 ? [a, b, d] : [c, a, b];
      const back = cross(p, shared, q) === 0
        && (shared[0] - p[0]) * (q[0] - shared[0]) + (shared[1] - p[1]) * (q[1] - shared[1]) < 0;
      if (back) return `변 ${i}과 변 ${j}이 한 줄로 되돌아가 겹친다(자기교차)`;
    }
  }
  return null;
}
