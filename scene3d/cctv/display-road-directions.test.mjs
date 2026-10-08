// 합성 표시 기하 회귀. 실제 설치 좌표·도로 폭·현장 가시성 검사가 아니다.
import test from "node:test";
import assert from "node:assert/strict";
import { deriveRoadDirections } from "./road-directions.js";
import { trialSettings } from "./review-data.js";
import { cameraGeometry } from "./camera-math.js";

const road = (id, points, displayPoints) => ({
  id, name: "합성 도로", points,
  ...(displayPoints ? { width_review: { display_points: displayPoints } } : {}),
});
const camera = (position) => ({ id: "synthetic-site", position,
  height_m: null, heading_deg: null, tilt_deg: null, horizontal_fov_deg: null });
const freezeDeep = (value) => {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freezeDeep);
    Object.freeze(value);
  }
  return value;
};
const derive = (roads, position = [0, 0]) => deriveRoadDirections([camera(position)], { roads, buildings: [] }).get("synthetic-site");
const closePoint = (actual, expected) => {
  assert.equal(actual.length, 2);
  for (let axis = 0; axis < 2; axis++) assert.ok(Math.abs(actual[axis] - expected[axis]) < 1e-9,
    `좌표 ${actual}와 기대 좌표 ${expected}`);
};
function assertTarget(direction, expected) {
  assert.equal(direction.evidence.centerline_basis, "RENDERED_ROAD_CENTERLINE");
  closePoint(direction.evidence.target_position, expected);
  const delta = expected.map((value, axis) => value - direction.position[axis]);
  const heading = (Math.atan2(delta[0], delta[1]) * 180 / Math.PI + 360) % 360;
  assert.ok(Math.abs(direction.heading_deg - heading) < 1e-9, "시선은 표시 중앙선의 목표점을 향한다");
  const settings = trialSettings(direction), pose = cameraGeometry(settings);
  assert.deepEqual(settings.position, direction.position);
  assert.notEqual(settings.position, direction.position);
  assert.deepEqual(pose.position, [direction.position[0], 5, -direction.position[1]]);
  const horizontal = Math.hypot(pose.forward[0], pose.forward[2]), length = Math.hypot(...delta);
  assert.ok(Math.abs(pose.forward[0] / horizontal - delta[0] / length) < 1e-9);
  assert.ok(Math.abs(-pose.forward[2] / horizontal - delta[1] / length) < 1e-9);
}

test("표시 끝점이 이동한 사거리도 원본 네 가지를 한 도로 중앙선 위치에서 바라본다", () => {
  const roads = [
    road("north", [[0, 0], [0, 60]], [[4, 0], [4, 60]]),
    road("east", [[0, 0], [60, 0]]), road("south", [[0, 0], [0, -60]]),
    road("west", [[0, 0], [-60, 0]]),
  ];
  const input = freezeDeep({ cameras: [camera([1, 1])], site: { roads, buildings: [] } });
  const before = JSON.stringify(input);
  const result = deriveRoadDirections(input.cameras, input.site).get("synthetic-site");
  const original = derive(roads.map(({ width_review, ...source }) => source), [1, 1]);
  assert.equal(result.evidence.mode, "NEAREST_JUNCTION");
  assert.equal(result.directions.length, 4);
  assert.deepEqual(result.trial_position, [1, 0]);
  assert.equal(result.evidence.anchor_road_id, "east");
  assert.deepEqual(result.directions.map((direction) => direction.id), original.directions.map((direction) => direction.id));
  for (const direction of result.directions) {
    const id = direction.source_road_ids[0];
    assert.deepEqual(direction.position, [1, 0]);
    assert.equal(direction.evidence.position_override, false);
    assertTarget(direction, { north: [4, 25], east: [25, 0], south: [0, -25], west: [-25, 0] }[id]);
  }
  assert.equal(JSON.stringify(input), before, "원본 도로·등록 좌표·null 광학값은 보존한다");
});

test("원본 선과 다른 표시 중앙선에 이미 있는 등록 위치는 그대로 사용한다", () => {
  const input = freezeDeep({ cameras: [camera([4, 30])], site: {
    roads: [road("shifted", [[0, 0], [0, 80]], [[4, 0], [4, 80]])], buildings: [],
  } });
  const before = JSON.stringify(input);
  const result = deriveRoadDirections(input.cameras, input.site).get("synthetic-site");
  assert.deepEqual(result.trial_position, [4, 30]);
  assert.equal(result.evidence.source_to_trial_m, 0);
  assert.equal(result.evidence.placement.placement_mode, "CENTRAL_UNCHANGED");
  assert.deepEqual(result.directions.map((direction) => direction.position), [[4, 30], [4, 30]]);
  assertTarget(result.directions[0], [4, 55]);
  assertTarget(result.directions[1], [4, 5]);
  assert.equal(JSON.stringify(input), before);
});

test("원본과 꼭짓점 수가 다른 굽은 표시 중앙선을 따라 25m 목표점을 구한다", () => {
  const result = derive([road("bend", [[0, 0], [0, 80]], [[4, 0], [4, 10], [10, 18], [10, 80]])]);
  assert.equal(result.directions.length, 1);
  const direction = result.directions[0];
  assert.deepEqual(direction.position, [4, 0]);
  // 표시 선의 길이는 첫 수직 10m + 6/8/10m 사선 + 다음 수직 5m다.
  assertTarget(direction, [10, 23]);
  assert.notEqual(direction.heading_deg, 0, "원본 직선의 북향을 그대로 사용하면 안 된다");
});

test("도로 중간 투영은 표시 선에서 다시 구하고 두 가지를 각각 올바르게 자른다", () => {
  const source = road("bend", [[0, 0], [0, 80]], [[4, 0], [4, 20], [10, 28], [10, 80]]);
  const result = derive([source], [0, 40]);
  assert.equal(result.evidence.mode, "NEAREST_ROAD_PROJECTION");
  assert.deepEqual(result.trial_position, [10, 40]);
  assert.equal(result.directions.length, 2);
  const north = result.directions.find((direction) => direction.heading_deg === 0);
  const south = result.directions.find((direction) => direction !== north);
  assert.ok(north && south);
  assert.deepEqual(north.position, [10, 40]);
  assert.deepEqual(south.position, [10, 40]);
  assertTarget(north, [10, 65]);
  assertTarget(south, [4, 17]);
  const reversed = derive([{ ...source, points: [...source.points].reverse(),
    width_review: { display_points: [...source.width_review.display_points].reverse() } }], [0, 40]);
  assert.deepEqual(reversed.directions, result.directions, "원본과 표시 선의 배열 순서를 함께 뒤집어도 같은 가지다");
});

test("표시 선의 연속 중복 꼭짓점은 중앙선 위치와 양쪽 방향·목표점을 바꾸지 않는다", () => {
  const points = [[0, 0], [0, 80]];
  const display = [[4, 0], [4, 20], [10, 28], [10, 80]];
  const clean = freezeDeep([road("bend", points, display)]);
  const repeated = freezeDeep([road("bend", points, display.flatMap((point) => [point.slice(), point.slice()]))]);
  const before = JSON.stringify({ clean, repeated });
  // 중복 뒤 선분에 투영되는 점, 이미 중앙선에 있는 점, 꼭짓점을 각각 대조한다.
  for (const position of [[0, 40], [7, 24], [4, 20]]) {
    const expected = derive(clean, position);
    const actual = derive(repeated, position);
    assert.equal(actual.directions.length, 2);
    assert.deepEqual(actual.trial_position, expected.trial_position);
    assert.deepEqual(actual.directions, expected.directions,
      "중복 제거 전 선분 번호를 재사용해 방향을 자르면 안 된다");
    for (const direction of actual.directions) {
      assert.deepEqual(direction.position, actual.trial_position);
      assertTarget(direction, expected.directions.find((candidate) => candidate.id === direction.id).evidence.target_position);
    }
  }
  assert.equal(JSON.stringify({ clean, repeated }), before, "중복 꼭짓점을 포함한 원본 입력은 수정하지 않는다");
});

test("표시 끝점만 맞닿은 도로들은 원본에 없는 교차부나 방향을 만들지 않는다", () => {
  const result = derive([
    road("north", [[0, 0], [0, 60]], [[4, 0], [4, 60]]),
    road("east", [[20, 0], [60, 0]], [[4, 0], [60, 0]]),
    road("west", [[-20, 0], [-60, 0]], [[4, 0], [-60, 0]]),
  ], [4, 1]);
  assert.equal(result.evidence.mode, "NEAREST_ROAD_PROJECTION");
  assert.equal(result.directions.length, 2);
  assert.deepEqual(result.trial_position, [4, 1]);
  assert.ok(result.directions.every((direction) => direction.source_road_ids.length === 1
    && direction.source_road_ids[0] === "north"));
  assertTarget(result.directions[0], [4, 26]);
  assertTarget(result.directions[1], [4, 0]);
});

test("원본 내부점이 표시 끝점에 가장 가까우면 길이 비율로 더 멀리 옮기지 않는다", () => {
  const result = derive([road("shifted", [[0, 0], [0, 40]], [[4, -40], [4, 0]])], [0, 20]);
  assert.equal(result.directions.length, 1);
  assert.deepEqual(result.trial_position, [4, 0]);
  assert.deepEqual(result.directions[0].position, [4, 0]);
  assert.equal(result.directions[0].heading_deg, 180);
  assertTarget(result.directions[0], [4, -25]);
});

test("원본 끝점 대응보다 같은 표시 도로의 가장 가까운 중앙선 위치를 사용한다", () => {
  for (const fixture of [
    { position: [0, 0], display: [[4, -40], [4, 0]], start: [4, 0], target: [4, -25], heading: 180 },
    { position: [0, 40], display: [[4, 40], [4, 80]], start: [4, 40], target: [4, 65], heading: 0 },
  ]) {
    const result = derive([road("shifted", [[0, 0], [0, 40]], fixture.display)], fixture.position);
    assert.equal(result.directions.length, 1, "표시 중앙선 끝점에서는 실제 남아 있는 쪽을 바라본다");
    assert.deepEqual(result.trial_position, fixture.start);
    assert.deepEqual(result.directions[0].position, fixture.start);
    assert.equal(result.directions[0].heading_deg, fixture.heading);
    assertTarget(result.directions[0], fixture.target);
  }
});

test("원본상 연결돼도 표시 끝점 사이에 틈이 있으면 없는 중앙선을 만들어 연장하지 않는다", () => {
  const result = derive([
    road("first", [[0, 0], [0, 10]], [[4, 0], [4, 10]]),
    road("next", [[0, 10], [0, 60]], [[8, 10], [8, 60]]),
  ]);
  assert.equal(result.directions.length, 1);
  const direction = result.directions[0];
  assert.deepEqual(direction.source_road_ids, ["first"]);
  assert.equal(direction.evidence.front_check_m, 10);
  assertTarget(direction, [4, 10]);
});

test("원본과 표시 끝점이 모두 이어진 도로는 표시 선을 따라 다음 도로까지 연장한다", () => {
  const result = derive([
    road("first", [[0, 0], [0, 10]], [[4, 0], [4, 5], [4, 10]]),
    road("next", [[0, 10], [0, 60]], [[4, 10], [4, 15], [4, 60]]),
  ]);
  assert.equal(result.directions.length, 1);
  assert.deepEqual(result.directions[0].source_road_ids, ["first", "next"]);
  assertTarget(result.directions[0], [4, 25]);
});

test("잘못된 표시 선을 원본 선으로 조용히 대체하지 않고 거부한다", () => {
  for (const points of [[], [[4, 0]], [[4, 0], [4, 0]], [[4, 0], [NaN, 40]],
    [[4, 0], [4, Infinity]], [[4, 0], ["4", 40]], [[4, 0], [4, 40, 0]]]) {
    const source = road("invalid-display", [[0, 0], [0, 40]], points);
    assert.throws(() => derive([source]), TypeError);
  }
});
