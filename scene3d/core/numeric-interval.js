/* 숫자 계산의 포괄 구간. 단위가 있는 허용오차나 측정 오차를 정하지 않는다.
   입력 Number 자체를 정확한 이진 유리수로 취급하고 연산 결과를 [하한, 상한]으로 감싼다.
   유한한 구간을 만들 수 없으면 null이다. 임의 거리 epsilon을 사용하지 않는다.

   기본 사칙연산은 Number 결과와 BigInt 정확값을 비교해 필요한 쪽의 인접 Number만 포함한다.
   정확한 연산은 점구간을 유지한다. 삼각함수는 Math.sin/cos의 오차 상한을 가정하지 않고
   π 구간, 정확한 사분면 축약, 교대 급수의 다음 항 잔차 상한을 사용한다. */

const bits = new DataView(new ArrayBuffer(8));
const FRACTION_MASK = (1n << 52n) - 1n;
const SIGN_MASK = 1n << 63n;
const finite = Number.isFinite;
const zero = (value) => value === 0 ? 0 : value;
const finitePoint = (p) => Array.isArray(p) && p.length === 2 && finite(p[0]) && finite(p[1]);

/** 유한 Number 자체를 정확한 n × 2^e로 읽는다. */
function dyadic(value) {
  bits.setFloat64(0, value, false);
  const word = bits.getBigUint64(0, false);
  const exponent = Number((word >> 52n) & 0x7ffn);
  const fraction = word & FRACTION_MASK;
  const n = exponent === 0 ? fraction : fraction + (1n << 52n);
  return { n: word & SIGN_MASK ? -n : n, e: exponent === 0 ? -1074 : exponent - 1075 };
}

function exactAdd(a, b) {
  const e = Math.min(a.e, b.e);
  return { n: (a.n << BigInt(a.e - e)) + (b.n << BigInt(b.e - e)), e };
}

const exactNeg = (a) => ({ n: -a.n, e: a.e });
const exactSub = (a, b) => exactAdd(a, exactNeg(b));
const exactMul = (a, b) => ({ n: a.n * b.n, e: a.e + b.e });

/** 바로 큰/작은 Number. 0의 부호는 구간 의미에 영향이 없어 하나로 다룬다. */
export function nextUp(value) {
  if (Number.isNaN(value) || value === Infinity) return value;
  if (value === -Infinity) return -Number.MAX_VALUE;
  if (value === 0) return Number.MIN_VALUE;
  bits.setFloat64(0, value, false);
  const word = bits.getBigUint64(0, false);
  bits.setBigUint64(0, value > 0 ? word + 1n : word - 1n, false);
  return zero(bits.getFloat64(0, false));
}

export const nextDown = (value) => zero(-nextUp(-value));

/** 유한하고 순서가 맞는 구간인가. */
function valid(value) {
  return Array.isArray(value) && value.length === 2
    && finite(value[0]) && finite(value[1]) && value[0] <= value[1];
}

export const point = (value) => finite(value) ? [zero(value), zero(value)] : null;

/** 정확한 (n / d) × 2^e와 유한 Number를 비교한다. d는 0이 아니다. */
function compareRational(n, d, e, value) {
  if (d < 0n) { n = -n; d = -d; }
  const r = dyadic(value), common = Math.min(e, r.e);
  const left = n << BigInt(e - common);
  const right = (r.n * d) << BigInt(r.e - common);
  return left < right ? -1 : left > right ? 1 : 0;
}

/** 점값 한 쌍의 연산 결과를 필요한 방향만 바깥으로 반올림한다. */
function scalar(a, b, operation) {
  const x = dyadic(a), y = dyadic(b);
  let rounded, result, denominator = 1n;
  if (operation === "add") { rounded = a + b; result = exactAdd(x, y); }
  else if (operation === "sub") { rounded = a - b; result = exactSub(x, y); }
  else if (operation === "mul") { rounded = a * b; result = exactMul(x, y); }
  else {
    if (b === 0) return null;
    rounded = a / b;
    result = { n: x.n, e: x.e - y.e };
    denominator = y.n;
  }
  if (!finite(rounded)) return null;
  const comparison = compareRational(result.n, denominator, result.e, rounded);
  const lo = comparison < 0 ? nextDown(rounded) : zero(rounded);
  const hi = comparison > 0 ? nextUp(rounded) : zero(rounded);
  return finite(lo) && finite(hi) ? [lo, hi] : null;
}

/** 단조 연산. 더하기·빼기는 하한/상한 두 쌍만 계산하면 충분하다. */
function monotone(a, b, operation) {
  if (!valid(a) || !valid(b)) return null;
  const lower = scalar(a[0], b[operation === "sub" ? 1 : 0], operation);
  const upper = scalar(a[1], b[operation === "sub" ? 0 : 1], operation);
  return lower && upper ? [lower[0], upper[1]] : null;
}

export const add = (a, b) => monotone(a, b, "add");
export const sub = (a, b) => monotone(a, b, "sub");
export const neg = (a) => valid(a) ? [zero(-a[1]), zero(-a[0])] : null;

/** 곱·나눗셈의 극값은 끝점 조합에 있다. 0을 포함한 분모는 유한 구간이 아니다. */
function corners(a, b, operation) {
  if (!valid(a) || !valid(b) || (operation === "div" && b[0] <= 0 && b[1] >= 0)) return null;
  const results = [scalar(a[0], b[0], operation), scalar(a[0], b[1], operation),
    scalar(a[1], b[0], operation), scalar(a[1], b[1], operation)];
  if (results.some((value) => value === null)) return null;
  return [Math.min(...results.map((value) => value[0])), Math.max(...results.map((value) => value[1]))];
}

export const mul = (a, b) => corners(a, b, "mul");
export const div = (a, b) => corners(a, b, "div");

/** 주어진 Number 점 세 개의 외적 부호. 중간 반올림·underflow 없이 정확하게 구한다. */
export function exactCrossSign(o, a, b) {
  if (![o, a, b].every(finitePoint)) return null;
  const ax = exactSub(dyadic(a[0]), dyadic(o[0])), ay = exactSub(dyadic(a[1]), dyadic(o[1]));
  const bx = exactSub(dyadic(b[0]), dyadic(o[0])), by = exactSub(dyadic(b[1]), dyadic(o[1]));
  const determinant = exactSub(exactMul(ax, by), exactMul(ay, bx)).n;
  return determinant < 0n ? -1 : determinant > 0n ? 1 : 0;
}

/** 모든 점에 같은 양의 배율을 적용해 정확한 BigInt 정수 좌표로 바꾼다. */
export function integerPoints(points) {
  if (!Array.isArray(points) || !Array.from(points).every(finitePoint)) return null;
  if (points.length === 0) return [];
  const values = points.map((p) => p.map(dyadic));
  let exponent = Infinity;
  for (const pair of values) for (const value of pair) exponent = Math.min(exponent, value.e);
  return values.map((pair) => pair.map(({ n, e }) => n << BigInt(e - exponent)));
}

// π의 아래쪽 인접 Number는 Math.PI이고 위쪽은 nextUp(Math.PI)다.
// π = 3.141592653589793238462643383279…이며 두 끝점은 각각
// 3.141592653589793115997963468544… / 3.141592653589793560087173318607…이다.
const PI = Object.freeze([Math.PI, nextUp(Math.PI)]);

/** |degree| mod 360을 BigInt로 정확히 축약한다. 아주 작은 음수에 360을 더해 잃지 않는다. */
function absoluteRemainder(degree) {
  const { n, e } = dyadic(degree), magnitude = n < 0n ? -n : n;
  if (e >= 0) return Number((magnitude << BigInt(e)) % 360n);
  // 잔여 분자는 원래의 최대 53비트 유효숫자보다 크지 않으므로 Number 변환도 정확하다.
  return Number(magnitude % (360n << BigInt(-e))) * (2 ** e);
}

/**
 * 0 <= x <= π/4의 sin/cos 포괄 구간. 교대 급수의 항은 이 구간에서 크기가 감소한다.
 * 16항을 더한 뒤 다음 양의 항 전체를 잔차 상한으로 더한다. 16은 판정 허용오차가 아니라
 * 급수 계산량이며, 어떤 양의 짝수 항수라도 같은 잔차 증명으로 포괄 구간을 만든다.
 */
function firstOctant(x) {
  const square = mul(x, x);
  let sinTerm = x, cosTerm = point(1), sin = x, cos = point(1);
  for (let k = 1; k < 16; k += 1) {
    sinTerm = div(mul(neg(sinTerm), square), point((2 * k) * (2 * k + 1)));
    cosTerm = div(mul(neg(cosTerm), square), point((2 * k - 1) * (2 * k)));
    sin = add(sin, sinTerm);
    cos = add(cos, cosTerm);
    if (!sin || !cos) return null;
  }
  const sinTail = div(mul(neg(sinTerm), square), point(32 * 33));
  const cosTail = div(mul(neg(cosTerm), square), point(31 * 32));
  if (!sinTail || !cosTail) return null;
  sin = add(sin, [0, Math.max(0, sinTail[1])]);
  cos = add(cos, [0, Math.max(0, cosTail[1])]);
  if (!sin || !cos) return null;
  // 이 사분면의 수학적 범위로만 좁힌다. 경험적 epsilon으로 좁히지 않는다.
  return { sin: [Math.max(0, sin[0]), Math.min(1, sin[1])],
    cos: [Math.max(0, cos[0]), Math.min(1, cos[1])] };
}

/** 방위각 도 단위 → { sin: [lo, hi], cos: [lo, hi] }. 90° 배수는 정확한 점구간이다. */
export function sinCosDegInterval(degree) {
  if (!finite(degree)) return null;
  const remainder = absoluteRemainder(degree);
  if (remainder % 90 === 0) {
    const cardinal = [[0, 1], [1, 0], [0, -1], [-1, 0]][remainder / 90];
    return { sin: point(degree < 0 ? -cardinal[0] : cardinal[0]), cos: point(cardinal[1]) };
  }
  let acute, negativeSin = false, negativeCos = false;
  if (remainder < 90) acute = remainder;
  else if (remainder < 180) { acute = 180 - remainder; negativeCos = true; }
  else if (remainder < 270) { acute = remainder - 180; negativeSin = true; negativeCos = true; }
  else { acute = 360 - remainder; negativeSin = true; }
  // 위 뺄셈과 45° 이후의 90-acute는 Sterbenz 조건(두 값의 비가 1/2..2)으로 정확하다.
  const swap = acute > 45;
  const reduced = swap ? 90 - acute : acute;
  const result = firstOctant(div(mul(point(reduced), PI), point(180)));
  if (!result) return null;
  let sin = swap ? result.cos : result.sin, cos = swap ? result.sin : result.cos;
  if (negativeSin !== (degree < 0)) sin = neg(sin);
  if (negativeCos) cos = neg(cos);
  return { sin, cos };
}
