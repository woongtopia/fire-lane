/* scene3d/core/geometry.js — 지면 평면 기하(순수 함수, Three.js 없음)
   ════════════════════════════════════════════════════════════
   좌표는 [동, 북](m). 차량 외곽·표시 방향 생성과 입력 다각형의 자기교차 검사에 쓴다.

   ★ 이 기본 기하에는 거리 허용오차(epsilon)를 두지 않는다. 배치 확정은 이 파일의
     부동소수 결과만으로 결정하지 않고 placement-certainty.js의 수치 인증을 거친다.
     허용오차는 미정 정책(PLAN #101)이라 코드에 숫자를 만들지 않는다.
     방위각이 90°의 배수면 sin·cos 를 정확한 값으로 돌려,
     같은 배치를 0°·180°·360° 로 적어도 판정이 갈리지 않게 한다.
   ★ 다각형은 단순 다각형(자기교차 없음)을 전제로 한다. 입력 검증이 먼저 거른다.
   ★ 자기교차 검사에 쓰는 외적은 절대 좌표의 곱 대신 점 사이의 차이로 계산한다.
     배치의 포함·겹침 판정은 exact-polygon.js와 placement-certainty.js가 맡는다.
     차량 외곽 꼭짓점(orientedRect)은 중심에 오프셋을 더해 만들므로 반올림 크기가
     좌표 크기를 따른다. 배치는 생성 과정의 불확실성을 별도로 추적하고, 접촉 여부를
     증명하지 못하면 CONTACT_UNCERTAIN으로 막는다.
     측량 정확도와 실제 허용 간격의 합의는 여전히 별개다(PLAN #101).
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
function cross(o, a, b) {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

/** p 가 닫힌 선분 ab 위인가. */
function onSegment(p, a, b) {
  return cross(a, b, p) === 0
    && Math.min(a[0], b[0]) <= p[0] && p[0] <= Math.max(a[0], b[0])
    && Math.min(a[1], b[1]) <= p[1] && p[1] <= Math.max(a[1], b[1]);
}

/** 닫힌 선분 ab 와 cd 가 한 점이라도 만나는가(끝점 닿음·공선 겹침 포함). */
function segmentsMeet(a, b, c, d) {
  const d1 = cross(c, d, a), d2 = cross(c, d, b), d3 = cross(a, b, c), d4 = cross(a, b, d);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
  return (d1 === 0 && onSegment(a, c, d)) || (d2 === 0 && onSegment(b, c, d))
    || (d3 === 0 && onSegment(c, a, b)) || (d4 === 0 && onSegment(d, a, b));
}

const edges = (poly) => poly.map((p, i) => [p, poly[(i + 1) % poly.length]]);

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
