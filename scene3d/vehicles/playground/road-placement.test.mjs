import assert from "node:assert/strict";
import test from "node:test";
import { createRoadPlacement } from "./road-placement.js";
import { vehicleFootprint } from "../../core/placement.js";

// 면 포함의 합성 반례다. 실제 도로 폭·통행 가능성이나 화면 픽셀 정확도를 검증하지 않는다.
const rect = (left, bottom, right, top) => [[left, bottom], [right, bottom], [right, top], [left, top]];
const road = (id, polygons, width = 4) => ({ id, source_id: `source-${id}`,
  points: [[-20, 0], [20, 0]], width_display: { status: "GIS_DERIVED_MIN_WIDTH", width_m: width, polygons } });
const freeze = (value) => {
  if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
};
const check = (roads, footprint) => createRoadPlacement(roads).check(footprint);
const outside = (result) => { assert.equal(result.ok, false); assert.equal(result.code, "OUTSIDE_ROAD"); assert.ok(result.reason); };

test("도로 외곽 경계는 포함하지만 중심만 도로 안인 배치와 1ULP 이탈은 거부한다", () => {
  const roads = freeze([road("surface", [[rect(0, 0, 4, 4)]])]);
  const placement = createRoadPlacement(roads);
  assert.deepEqual(placement.check(rect(0, 0, 4, 4)), { ok: true });
  assert.equal(placement.check(rect(1, 1, 3, 3)).ok, true);
  outside(placement.check(rect(-1, 1, 3, 3)));
  outside(placement.check(rect(0, 0, 4 + 2 ** -50, 4)));
  assert.equal(placement.check(rect(0, 0, 4 - 2 ** -50, 4)).ok, true);
});

test("한 도로가 전부 덮지 않아도 공유 경계에 걸친 회전 외곽과 교차로 union을 허용한다", () => {
  const halves = [road("left", [[rect(-2, -2, 0, 2)]]), road("right", [[rect(0, -2, 2, 2)]])];
  const diamond = [[0, -1], [1, 0], [0, 1], [-1, 0]];
  assert.equal(check(halves, diamond).ok, true);
  outside(check([halves[0]], diamond));
  outside(check([halves[1]], diamond));
  const cross = [road("horizontal", [[rect(-5, -1, 5, 1)]]), road("vertical", [[rect(-1, -5, 1, 5)]])];
  assert.equal(check(cross, [[0, -2], [2, 0], [0, 2], [-2, 0]]).ok, true);
  outside(check(cross, rect(-2, -2, 2, 2)));
});

test("대각 공유선과 겹치는 면을 중복 제외하거나 도로 순서에 따라 다르게 판정하지 않는다", () => {
  const roads = [road("lower", [[[[0, 0], [4, 0], [4, 4]]]]),
    road("upper", [[[[0, 0], [4, 4], [0, 4]]]]), road("duplicate", [[rect(0, 0, 4, 4)]])];
  const footprint = rect(0.5, 0.5, 3.5, 3.5);
  assert.equal(check(roads.slice(0, 2), footprint).ok, true);
  assert.equal(check(roads, footprint).ok, true);
  assert.equal(check([...roads].reverse(), footprint).ok, true);
  const reversed = roads.map((source) => ({ ...source, width_display: { ...source.width_display,
    polygons: source.width_display.polygons.map((polygon) => polygon.map((ring) => [...ring].reverse())) } }));
  assert.equal(check(reversed, [...footprint].reverse()).ok, true);
});

test("후보 외곽선 전체가 도로에 있어도 내부 구멍을 덮으면 거부하고 다른 도로가 메우면 허용한다", () => {
  const outer = rect(0, 0, 10, 10), hole = rect(4, 4, 6, 6);
  const ringRoad = road("courtyard", [[outer, hole]]);
  outside(check([ringRoad], rect(3, 3, 7, 7)));
  outside(check([ringRoad], hole));
  assert.equal(check([ringRoad], rect(2, 4, 4, 6)).ok, true, "구멍의 경계만 닿는 배치는 도로 안이다");
  assert.equal(check([ringRoad, road("fills-hole", [[hole]])], rect(3, 3, 7, 7)).ok, true);
  outside(check([ringRoad, road("half-hole", [[rect(4, 4, 5, 6)]])], rect(3, 3, 7, 7)));
});

test("꼭짓점은 도로에 있지만 변과 내부가 U자 오목부를 넘는 배치를 거부한다", () => {
  const u = [[0, 0], [10, 0], [10, 10], [6, 10], [6, 4], [4, 4], [4, 10], [0, 10]];
  const roads = [road("u-shaped", [[u]])];
  outside(check(roads, rect(3, 3, 7, 7)));
  assert.equal(check(roads, rect(1, 1, 9, 4)).ok, true);
  assert.equal(check(roads, rect(1, 5, 4, 9)).ok, true);
});

test("표현 가능한 미세 틈과 작은 내부 구멍을 허용오차나 샘플 간격으로 메우지 않는다", () => {
  for (const gap of [2 ** -30, Number.EPSILON]) {
    const roads = [road("left", [[rect(-2, -2, 1, 2)]]), road("right", [[rect(1 + gap, -2, 4, 2)]])];
    outside(check(roads, rect(0, -1, 2, 1)));
    const holeRoad = road("tiny-hole", [[rect(-2, -2, 4, 4), rect(1, 0, 1 + gap, 1)]]);
    outside(check([holeRoad], rect(0, -1, 2, 2)));
  }
});

test("실제 접속부에서 추출한 두 사선 사이의 틈도 도로 순서와 무관하게 거부한다", () => {
  // realistic 도로 DM-192673-284197-PF48 / DM-192678-284193-PF48의
  // 접속 변을 보존하고 주변 변만 줄인 회귀다. 전체 GIS의 현장 정확도 검증은 아니다.
  // 독립 Fraction 판정에서 아래 점은 후보 내부이며 실제 1,260개 도로면 모두의 밖이다:
  // (-22618186861652889 / 35184372088832, 24854521363659633 / 35184372088832).
  const first = [[-640.832, 708.59], [-645.711, 703.308], [-652.484, 709.564], [-647.605, 714.846]];
  const second = [[-638.899, 706.933], [-643.906, 701.512],
    [-645.7110000473283, 703.3079999482346], [-640.8319999902864, 708.5900000106243]];
  const footprint = rect(-642.9475348244799, 706.3079842297028, -642.7475348244799, 706.5079842297029);
  const roads = [road("original-edge", [[first]]), road("junction-edge", [[second]])];
  outside(check(roads, footprint));
  outside(check([...roads].reverse(), footprint));
  // 비교군에만 정확한 공유 경계를 주면 허용한다. 실제 도로면에는 스냅을 적용하지 않는다.
  const sharedEdge = [second[0], second[1], first[1], first[0]];
  assert.equal(check([roads[0], road("synthetic-shared-edge", [[sharedEdge]])], footprint).ok, true);
});

test("떨어진 MultiPolygon의 두 번째 면은 허용하지만 사이의 빈 공간을 잇지 않는다", () => {
  const source = road("islands", [[rect(-5, -2, -1, 2)], [rect(1, -2, 5, 2)]]);
  assert.equal(check([source], rect(2, -1, 4, 1)).ok, true);
  outside(check([source], rect(-2, -1, 2, 1)));
});

test("큰 좌표에서도 공유 경계 포함과 표현 가능한 틈의 결과가 보존된다", () => {
  const origin = 2 ** 40, shifted = (ring) => ring.map(([x, y]) => [x + origin, y + origin]);
  const footprint = shifted(rect(-1, -1, 1, 1));
  const left = road("left", [[shifted(rect(-2, -2, 0, 2))]]);
  const right = road("right", [[shifted(rect(0, -2, 2, 2))]]);
  assert.equal(check([left, right], footprint).ok, true);
  const separated = road("right-gap", [[shifted(rect(2 ** -10, -2, 2, 2))]]);
  outside(check([left, separated], footprint));
  outside(check([road("large-hole", [[shifted(rect(-3, -3, 3, 3)), shifted(rect(-0.5, -0.5, 0.5, 0.5))]])], footprint));
});

test("차량의 전체 회전 외곽을 검사하며 길이와 폭을 중심점이나 고정 축으로 바꾸지 않는다", () => {
  const placement = createRoadPlacement([road("east-west", [[rect(-20, -2, 20, 2)]])]);
  const dimensions = { length: 6, width: 2, height: 4 };
  assert.equal(placement.check(vehicleFootprint([0, 0], 90, dimensions)).ok, true);
  outside(placement.check(vehicleFootprint([0, 0], 0, dimensions)));
  outside(placement.check(vehicleFootprint([0, 0], 45, dimensions)));
  assert.equal(placement.check(vehicleFootprint([0, 0], 45, { length: 2, width: 2, height: 2 })).ok, true);
});

test("이전 수동 보정값을 무시하고 GIS 원본면을 좁히거나 연결하지 않는다", () => {
  const reviewed = { ...road("reviewed", [[rect(-10, -10, 10, 10)]]),
    width_review: { status: "USER_MAP_WIDTH_ESTIMATE", width_m: 2, polygons: [[rect(-20, -1, 20, 1)]] } };
  const before = structuredClone(reviewed);
  assert.equal(check([reviewed], rect(-1, 2, 1, 3)).ok, true, "수동으로 좁혔던 부분도 원본 GIS 면이면 허용한다");
  assert.equal(check([reviewed], rect(-1, -1, 1, 1)).ok, true);
  outside(check([reviewed], rect(12, -1, 14, 1)));
  assert.deepEqual(reviewed, before);
  const lineRoad = (id, from, to, width) => ({ ...road(id, [[rect(from, -width / 2, to, width / 2)]], width),
    points: [[from, 0], [to, 0]] });
  const raw = [lineRoad("left", -30, 0, 12), lineRoad("connector", 0, 8, 40), lineRoad("right", 8, 38, 14)];
  const original = structuredClone(raw);
  assert.equal(check(raw, rect(2, 12, 6, 14)).ok, true, "짧고 넓은 원본 도로를 임의로 잘라내지 않는다");
  outside(check(raw, rect(2, 19, 6, 21)));
  assert.deepEqual(raw, original);
});

test("폭이나 면이 미확인인 중심선으로 도로를 만들어 허용하지 않는다", () => {
  const valid = road("valid", [[rect(0, 0, 4, 4)]]);
  const unknowns = [
    { id: "centerline-only", points: [[-20, 0], [20, 0]] },
    { ...valid, id: "unknown-width", width_display: { ...valid.width_display, status: "MISSING_WIDTH" } },
    { ...valid, id: "no-surface", width_display: { ...valid.width_display, polygons: [] } },
    { ...valid, id: "invalid-surface", width_display: { ...valid.width_display, polygons: [[[[0, 0], [NaN, 0], [1, 1]]]] } },
  ];
  for (const roads of [undefined, null, [], unknowns]) {
    const result = check(roads, rect(1, 1, 2, 2));
    assert.equal(result.ok, false);
    assert.equal(result.code, "ROAD_GEOMETRY_UNAVAILABLE");
    assert.ok(result.reason);
  }
  assert.equal(check([...unknowns, valid], rect(1, 1, 2, 2)).ok, true);
  outside(check([...unknowns, valid], rect(-2, -1, -1, 1)));
});

test("폐합 반복점은 허용하되 잘못된 내부 링이나 두 번째 면을 버려 도로를 채우지 않는다", () => {
  const outer = rect(0, 0, 8, 8), hole = rect(3, 3, 5, 5);
  const closed = (ring) => [...ring, ring[0].slice()];
  const valid = road("closed-rings", [[closed(outer), closed(hole)]]);
  assert.equal(check([valid], closed(rect(1, 1, 2, 2))).ok, true);
  outside(check([valid], closed(rect(2, 2, 6, 6))));
  for (const invalid of [
    road("invalid-hole", [[outer, [[3, 3], [5, 5]]]]),
    road("invalid-second-part", [[outer], [[[20, 0], [21, 1]]]]),
    road("sparse-polygons", Array(1)),
    road("sparse-rings", [Array(1)]),
    road("sparse-points", [[Array(3)]]),
    road("sparse-coordinate", [[[[0, 0], Array(2), [1, 1]]]]),
  ]) {
    const result = check([invalid], rect(1, 1, 2, 2));
    assert.equal(result.ok, false);
    assert.equal(result.code, "ROAD_GEOMETRY_UNAVAILABLE");
  }
});

test("자기 교차와 바깥·접촉·중첩 구멍은 해당 도로 전체를 제외한다", () => {
  const outer = rect(0, 0, 10, 10), valid = road("separate-valid", [[rect(20, 20, 30, 30)]]);
  for (const invalid of [
    road("self-cross", [[[[0, 0], [8, 8], [0, 8], [8, 0]]]]),
    road("outside-hole", [[outer, rect(8, 8, 12, 12)]]),
    road("touching-hole", [[outer, rect(0, 2, 4, 4)]]),
    road("overlapping-holes", [[outer, rect(2, 2, 5, 5), rect(4, 4, 7, 7)]]),
    road("nested-holes", [[outer, rect(2, 2, 8, 8), rect(3, 3, 4, 4)]]),
  ]) {
    const placement = createRoadPlacement([invalid, valid]);
    assert.equal(placement.summary.invalid_road_count, 1, invalid.id);
    outside(placement.check(rect(1, 1, 2, 2)));
    assert.equal(placement.check(rect(21, 21, 22, 22)).ok, true);
  }
});

test("기하 없는 후보를 승인하지 않으며 생성 후 원본 면 변경이 검사기를 바꾸지 않는다", () => {
  const roads = [road("source", [[rect(0, 0, 4, 4)]])], original = structuredClone(roads);
  const placement = createRoadPlacement(roads);
  assert.deepEqual(roads, original);
  roads[0].width_display.polygons[0][0][1][0] = 100;
  outside(placement.check(rect(8, 0.5, 9, 1)));
  for (const footprint of [null, [], [[0, 0], [1, 0]], rect(0, 0, 0, 1), [[0, 0], [NaN, 1], [1, 0]]]) {
    const result = placement.check(footprint);
    assert.equal(result.ok, false);
    assert.equal(result.code, "INVALID_FOOTPRINT");
    assert.ok(result.reason);
  }
  const footprint = freeze(rect(1, 1, 3, 3));
  assert.equal(placement.check(footprint).ok, true);
  assert.deepEqual(footprint, rect(1, 1, 3, 3));
});
