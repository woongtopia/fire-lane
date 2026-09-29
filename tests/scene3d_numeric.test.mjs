import assert from "node:assert/strict";
import test from "node:test";

import { div, nextDown, nextUp, point, sinCosDegInterval } from "../scene3d/core/numeric-interval.js";
import { exactConvexInsidePolygon, exactPointInClosedPolygon, exactPolygonsMeet } from "../scene3d/core/exact-polygon.js";
import { CERTAINTY, contactCertainty, fixedPolygon, rectangleEnvelope } from "../scene3d/core/placement-certainty.js";
import { CHECK, PLACEMENT_REASON, checkPlacement, vehicleFootprint } from "../scene3d/core/placement.js";

// 합성 수치 회귀다. Number 입력의 계산을 검사하며 실제 측량·허용 간격·TC-09 검증을 대신하지 않는다.
const shifted = (polygon, [east, north]) => polygon.map(([e, n]) => [e + east, n + north]);
const concaveBuilding = [[-20, -20], [20, -20], [20, 20], [8, 20], [8, 8], [-20, 8]];

test("정확 겹침은 건물 안 차량처럼 변이 교차하지 않는 완전 포함도 양방향으로 잡는다", () => {
  const car = [[-1, -2], [1, -2], [1, 2], [-1, 2]];
  const buildings = [[[-20, -20], [20, -20], [20, 20], [-20, 20]], concaveBuilding];
  for (const offset of [[0, 0], [2 ** 28, -(2 ** 28)]]) {
    const vehicle = shifted(car, offset);
    for (const shape of buildings) for (const reverse of [false, true]) {
      const building = shifted(reverse ? [...shape].reverse() : shape, offset);
      assert.ok(building.every((p) => !exactPointInClosedPolygon(p, vehicle)), "건물 꼭짓점은 차량 밖이다");
      assert.equal(exactConvexInsidePolygon(vehicle, building), true);
      assert.equal(exactPolygonsMeet(vehicle, building), true, "첫 다각형이 두 번째 안에 있는 경우");
      assert.equal(exactPolygonsMeet(building, vehicle), true, "두 번째 다각형이 첫 번째 안에 있는 경우");
      assert.equal(exactPolygonsMeet(shifted(vehicle, [50, 0]), building), false, "완전히 떨어진 대조군");
    }
  }
});

test("회전 차량이 큰 오목 건물 안에 있으면 불확실이 아니라 증명된 건물 겹침이다", () => {
  const dims = { length: 4, width: 2, height: 2 };
  const rules = { building: { clearance_m: 0 }, vehicle: { clearance_m: 0 } };
  for (const center of [[0, 0], [2 ** 28, -(2 ** 28)]]) for (const heading of [30, 135, 225, 315]) {
    const building = shifted(concaveBuilding, center);
    const rendered = vehicleFootprint(center, heading, dims);
    const rectangle = rectangleEnvelope(center, heading, dims, 0, rendered);
    assert.equal(rectangle.exact, false, "생성 외곽은 점구간이 아니므로 중심의 실제 포함 증명이 필요하다");
    assert.ok(building.every((p) => !exactPointInClosedPolygon(p, rectangle.outer)));
    assert.equal(contactCertainty(rectangle, fixedPolygon(building)), CERTAINTY.YES);
    assert.equal(contactCertainty(fixedPolygon(building), rectangle), CERTAINTY.YES);
    const area = { area_id: "test-area", vehicle_heading: { deg: heading },
      polygon: shifted([[-50, -50], [50, -50], [50, 50], [-50, 50]], center) };
    const result = checkPlacement({ candidate: { center, area, dims },
      buildings: [{ object_id: "surrounding-building", footprint: building }], others: [], rules });
    assert.equal(result.ok, false);
    assert.deepEqual(result.checks, { edit_area: CHECK.PASSED, building: CHECK.FAILED,
      vehicle: CHECK.PASSED, road: CHECK.NOT_CHECKED });
    assert.deepEqual(result.reasons, [{ code: PLACEMENT_REASON.OVERLAP_BUILDING, against_id: "surrounding-building" }]);
  }
});

/** 제품 DataView 분해와 독립적으로 Number의 정확한 이진 문자열을 분수로 읽는다. */
function ratio(value) {
  const [whole, fraction = ""] = Math.abs(value).toString(2).split(".");
  return [BigInt(`0b${whole}${fraction}`) * (value < 0 ? -1n : 1n), 1n << BigInt(fraction.length)];
}

/** [하한 분자, 상한 분자, 양의 분모]를 Number 구간이 모두 포함하는가. */
function containsRational(interval, [lo, hi, denominator], label) {
  assert.ok(interval && interval.every(Number.isFinite) && interval[0] <= interval[1], label);
  const [lower, lowerDenominator] = ratio(interval[0]), [upper, upperDenominator] = ratio(interval[1]);
  assert.ok(lower * denominator <= lo * lowerDenominator, `${label}: 하한`);
  assert.ok(upper * denominator >= hi * upperDenominator, `${label}: 상한`);
}

/** 독립 참조: 정수 이분 탐색의 제곱 비교로 sqrt(k)를 40자리 분수 구간에 감싼다. */
function squareRootBounds(k) {
  const scale = 10n ** 40n, target = BigInt(k) * scale * scale;
  let low = 0n, high = BigInt(k) * scale;
  while (high - low > 1n) {
    const middle = (low + high) / 2n;
    if (middle * middle <= target) low = middle;
    else high = middle;
  }
  assert.ok(low * low <= target && high * high > target);
  return [low, high, scale];
}

const negative = ([lo, hi, d]) => [-hi, -lo, d];

test("2·3·4사분면 sin/cos 구간은 독립 대수식 참조와 올바른 부호·주기를 보존한다", () => {
  const r2 = squareRootBounds(2), r3 = squareRootBounds(3), r6 = squareRootBounds(6);
  const s15 = [r6[0] - r2[1], r6[1] - r2[0], 4n * r2[2]];
  const c15 = [r6[0] + r2[0], r6[1] + r2[1], 4n * r2[2]];
  const half = [1n, 1n, 2n], root3half = [r3[0], r3[1], 2n * r3[2]];
  const root2half = [r2[0], r2[1], 2n * r2[2]];
  const refs = [[15, s15, c15], [30, half, root3half], [45, root2half, root2half],
    [60, root3half, half], [75, c15, s15]];
  for (const [acute, sin, cos] of refs) {
    const quadrants = [[90 + acute, cos, negative(sin)],
      [180 + acute, negative(sin), negative(cos)], [270 + acute, negative(cos), sin]];
    for (const [degree, expectedSin, expectedCos] of quadrants) for (const sign of [-1, 1]) {
      const angle = sign * degree, actual = sinCosDegInterval(angle);
      const expected = { sin: sign < 0 ? negative(expectedSin) : expectedSin, cos: expectedCos };
      for (const field of ["sin", "cos"]) {
        containsRational(actual[field], expected[field], `${angle}° ${field}`);
        assert.ok(expected[field][0] > 0n ? actual[field][0] > 0 : actual[field][1] < 0,
          `${angle}° ${field}의 부호를 0을 포함하는 넓은 구간으로 숨기지 않는다`);
      }
      assert.deepEqual(sinCosDegInterval(angle + 360), actual);
      assert.deepEqual(sinCosDegInterval(angle - 720), actual);
    }
  }
});

test("음수 분모의 구간 나눗셈은 부호와 정확한 반올림 방향·끝점 극값을 보존한다", () => {
  assert.deepEqual(div(point(1), point(-3)), [nextDown(-1 / 3), -1 / 3]);
  assert.deepEqual(div(point(-1), point(-3)), [1 / 3, nextUp(1 / 3)]);
  assert.deepEqual(div(point(Number.MIN_VALUE), point(-2)), [-Number.MIN_VALUE, 0]);
  assert.deepEqual(div(point(-Number.MIN_VALUE), point(-2)), [0, Number.MIN_VALUE]);
  assert.deepEqual(div([2, 6], [-4, -2]), [-3, -0.5]);
  assert.deepEqual(div([-6, -2], [-4, -2]), [0.5, 3]);
  assert.deepEqual(div([-2, 3], [-4, -2]), [-1.5, 1]);
  assert.deepEqual(div(point(0), [-9, -1]), [0, 0]);
  for (const [a, b] of [[[2, 7], [-7, -3]], [[-7, -2], [-7, -3]], [[-2, 7], [-9, -3]]]) {
    const actual = div(a, b);
    for (const numerator of a) for (const denominator of b) {
      // 입력은 정수이고 분모는 음수다. 정확값 n/d의 양쪽 부호를 함께 바꿔 독립 비교한다.
      containsRational(actual, [-BigInt(numerator), -BigInt(numerator), -BigInt(denominator)], "음수 분모 끝점");
    }
  }
  for (const denominator of [[-1, 0], [-1, 1], [0, 0]]) assert.equal(div(point(1), denominator), null);
  assert.equal(div(point(Number.MAX_VALUE), point(-0.5)), null, "넘친 값을 유한한 구간으로 가장하지 않는다");
});
