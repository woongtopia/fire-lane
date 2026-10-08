// 합성 도로면·중앙선 선택 회귀이며 실제 도로 소속이나 설치 가능 여부를 보증하지 않는다.
import test from "node:test";
import assert from "node:assert/strict";
import { createRoadPlacement, projectPointToLine, ROAD_PLACEMENT_REVIEW_PARAMETERS } from "./road-placement.js";
import { pointInClosedPolygon } from "../core/geometry.js";
import { buildRoadJunctionDisplay } from "../gis/road-junctions.js";

const rectangle = (left, bottom, right, top) => [[left, bottom], [right, bottom], [right, top], [left, top], [left, bottom]];
const vertical = (id, east, width, bottom = 0, top = 80) => ({
  id, points: [[east, bottom], [east, top]],
  width_display: { status: "GIS_DERIVED_MIN_WIDTH", width_m: width,
    polygons: [[rectangle(east - width / 2, bottom, east + width / 2, top)]] },
});
const unknown = (id, east) => ({ id, points: [[east, 0], [east, 80]],
  width_display: { status: "MISSING_WIDTH", width_m: null, polygons: [] } });
const freezeDeep = (value) => {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freezeDeep);
    Object.freeze(value);
  }
  return value;
};
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10, `${actual}와 ${expected}`);

test("중앙선 위 좌표는 엄밀한 선분 포함으로 원래 값을 복사하고 중복 꼭짓점을 건너뛴다", () => {
  const position = freezeDeep([4, 3]);
  const points = freezeDeep([[0, 0], [0, 0], [8, 6]]);
  const result = projectPointToLine(position, points);
  assert.deepEqual(result.point, position);
  assert.notEqual(result.point, position);
  assert.equal(result.distance_m, 0);
  assert.equal(result.edge_index, 1);
  assert.deepEqual(projectPointToLine([4, 5], [[0, 0], [8, 0], [8, 10]]),
    { point: [8, 5], distance_m: 4, edge_index: 1 });
  assert.deepEqual(projectPointToLine([8, 12], [[0, 0], [8, 0], [8, 10]]),
    { point: [8, 10], distance_m: 2, edge_index: 1 });
});

test("중앙선에 이미 있는 좁은 도로의 지점은 넓은 도로면이 겹쳐도 그대로 둔다", () => {
  const roads = freezeDeep([vertical("narrow", 0, 2), vertical("wide", 6, 14)]);
  const before = JSON.stringify(roads), position = freezeDeep([0, 20]);
  const result = createRoadPlacement(roads)(position);
  assert.equal(result.road_id, "narrow");
  assert.deepEqual(result.point, position);
  assert.notEqual(result.point, position);
  assert.equal(result.evidence.placement_mode, "CENTRAL_UNCHANGED");
  assert.equal(result.evidence.road_membership, "ON_ROAD");
  assert.deepEqual(result.evidence.matched_road_ids, ["narrow", "wide"]);
  assert.equal(JSON.stringify(roads), before);
});

test("도로면 안에서는 폭보다 중앙선 거리를 우선해 같은 좁은 도로에만 맞춘다", () => {
  const result = createRoadPlacement([vertical("narrow", 0, 2), vertical("wide", 6, 14)])([0.5, 20]);
  assert.equal(result.road_id, "narrow");
  assert.deepEqual(result.point, [0, 20]);
  assert.equal(result.evidence.placement_mode, "SAME_ROAD_CENTERLINE");
  assert.equal(result.evidence.road_membership, "ON_ROAD");
  assert.equal(result.evidence.edge_distance_m, 0);
  assert.equal(result.evidence.centerline_distance_m, 0.5);
  assert.deepEqual(result.evidence.candidates.map((candidate) => candidate.road_id), ["narrow", "wide"]);
});

test("포함 도로의 중앙선 거리가 같을 때만 폭과 도로 ID로 안정적으로 고른다", () => {
  const roads = [vertical("smaller", -2, 6), vertical("z-wide", 2, 10), vertical("a-wide", 2, 10)];
  const original = createRoadPlacement(roads)([0, 20]);
  const reordered = createRoadPlacement([...roads].reverse())([0, 20]);
  assert.equal(original.road_id, "a-wide");
  assert.deepEqual(original, reordered);
  assert.deepEqual(original.evidence.candidates.map((candidate) => candidate.road_id), ["a-wide", "z-wide", "smaller"]);
});

test("도로 밖의 좁은 길과 큰 길 사이에서는 가까운 후보 범위의 넓은 도로를 선택한다", () => {
  const roads = [vertical("narrow", 0, 2), vertical("wide", 10, 8)];
  const result = createRoadPlacement(roads)([3, 20]);
  assert.equal(result.road_id, "wide");
  assert.deepEqual(result.point, [10, 20]);
  assert.equal(result.evidence.placement_mode, "NEARBY_WIDER_ROAD");
  assert.equal(result.evidence.road_membership, "OFF_ROAD");
  assert.equal(result.evidence.width_m, 8);
  assert.equal(result.evidence.edge_distance_m, 3);
  assert.equal(result.evidence.centerline_distance_m, 7);
  assert.deepEqual(result.evidence.matched_road_ids, []);
  assert.deepEqual(result.evidence.candidates.map((candidate) => candidate.road_id), ["wide", "narrow"]);
  assert.deepEqual(result.evidence.review_parameters, ROAD_PLACEMENT_REVIEW_PARAMETERS);
});

test("경계가 최근접 도로보다 5m 넘게 멀거나 15m 밖인 큰 도로는 후보에서 제외한다", () => {
  const roads = [vertical("near", 0, 2), vertical("local-wide", 10, 8),
    vertical("too-far-from-nearest", 28, 30), vertical("distant-main", 70, 60)];
  const result = createRoadPlacement(roads)([3, 20]);
  assert.equal(result.road_id, "local-wide");
  assert.deepEqual(result.evidence.candidates.map((candidate) => candidate.road_id), ["local-wide", "near"]);
  const noNearby = createRoadPlacement([vertical("near", 0, 2), vertical("far-wide", 60, 30)])([20, 20]);
  assert.equal(noNearby.road_id, "near");
  assert.equal(noNearby.evidence.placement_mode, "NEAREST_ROAD_FALLBACK");
  assert.equal(noNearby.evidence.edge_distance_m, 19);
});

test("5m 차이와 15m 경계는 포함하고 설정값을 바꾸면 같은 기준으로 후보를 제한한다", () => {
  const roads = [vertical("near", 0, 2), vertical("at-margin", 14, 8)];
  // x=3에서 좁은 도로 경계까지 2m, 넓은 도로 경계까지 정확히 7m다.
  assert.equal(createRoadPlacement(roads)([3, 20]).road_id, "at-margin");
  assert.equal(createRoadPlacement(roads, { nearby_margin_m: 4.99 })([3, 20]).road_id, "near");
  const edgeRoads = [vertical("near", 0, 2), vertical("at-limit", 35, 8)];
  // x=16에서 양쪽 도로 경계까지 정확히 15m다.
  assert.equal(createRoadPlacement(edgeRoads)([16, 20]).road_id, "at-limit");
  assert.equal(createRoadPlacement(edgeRoads, { nearby_max_edge_distance_m: 14.99 })([16, 20]).evidence.placement_mode,
    "NEAREST_ROAD_FALLBACK");
});

test("도로 밖 후보의 폭이 같으면 경계거리와 중앙선거리와 ID로 순서를 안정시킨다", () => {
  const roads = [vertical("z", 8, 4), vertical("a", 8, 4), vertical("farther", -10, 4)];
  const result = createRoadPlacement(roads)([0, 20]);
  assert.equal(result.road_id, "a");
  assert.deepEqual(result.evidence.candidates.map((candidate) => candidate.road_id), ["a", "z", "farther"]);
  assert.deepEqual(result, createRoadPlacement([...roads].reverse())([0, 20]));
});

test("도로 끝의 경계거리는 중심선거리에서 반폭을 빼지 않고 실제 면 끝단까지 측정한다", () => {
  const result = createRoadPlacement([vertical("short", 0, 2, 0, 10)])([0, 20]);
  assert.equal(result.evidence.road_membership, "OFF_ROAD");
  assert.equal(result.evidence.edge_distance_m, 10);
  assert.equal(result.evidence.centerline_distance_m, 10);
  assert.deepEqual(result.point, [0, 10]);
});

test("도로면 바깥 경계와 구멍 경계는 포함하고 구멍 내부는 도로 밖으로 구분한다", () => {
  const source = vertical("with-hole", -4, 10, 0, 40);
  source.width_display.polygons = [[rectangle(-5, 0, 5, 40), rectangle(-2, 10, 2, 30)]];
  const place = createRoadPlacement([source]);
  for (const position of [[-5, 20], [2, 20], [5, 0]]) {
    const result = place(position);
    assert.equal(result.evidence.road_membership, "ON_ROAD", `경계 ${position}`);
    assert.equal(result.evidence.placement_mode, "SAME_ROAD_CENTERLINE");
    assert.equal(result.evidence.edge_distance_m, 0);
  }
  const hole = place([0, 20]);
  assert.equal(hole.evidence.road_membership, "OFF_ROAD");
  assert.equal(hole.evidence.edge_distance_m, 2);
  assert.equal(hole.evidence.candidates[0].contains_position, false);
});

test("구멍 내부의 중앙선 점은 위치를 유지하면서 도로면 밖이라는 근거를 보존한다", () => {
  const source = vertical("centerline-in-hole", 0, 10, 0, 40);
  source.width_display.polygons[0].push(rectangle(-2, 10, 2, 30));
  const position = freezeDeep([0, 20]), roads = freezeDeep([source]);
  const before = JSON.stringify(roads);
  const result = createRoadPlacement(roads)(position);
  assert.deepEqual(result.point, position);
  assert.notEqual(result.point, position);
  assert.equal(result.distance_m, 0);
  assert.equal(result.evidence.placement_mode, "CENTRAL_UNCHANGED");
  assert.equal(result.evidence.road_membership, "OFF_ROAD");
  assert.equal(result.evidence.edge_distance_m, 2);
  assert.equal(result.evidence.candidates[0].contains_position, false);
  assert.equal(JSON.stringify(roads), before);
});

test("가장 가까운 도로의 폭이 없으면 추정 폭으로 큰 도로를 고르지 않고 미확인 중앙선을 쓴다", () => {
  const source = unknown("unknown", 0), roads = freezeDeep([source, vertical("known-wide", 10, 8)]);
  const result = createRoadPlacement(roads)([2, 20]);
  assert.equal(result.road_id, "unknown");
  assert.deepEqual(result.point, [0, 20]);
  assert.equal(result.evidence.placement_mode, "UNKNOWN_WIDTH_CENTERLINE");
  assert.equal(result.evidence.road_membership, "UNKNOWN_WIDTH");
  assert.equal(result.evidence.width_m, null);
  assert.equal(result.evidence.width_status, "MISSING_WIDTH");
  assert.equal(result.evidence.edge_distance_m, null);
  assert.equal(source.width_display.width_m, null);
  const exact = createRoadPlacement(roads)([0, 20]);
  assert.equal(exact.evidence.placement_mode, "CENTRAL_UNCHANGED");
  assert.equal(exact.evidence.road_membership, "UNKNOWN_WIDTH");
  assert.deepEqual(exact.point, [0, 20]);
});

test("포함이 확인된 도로는 근처 폭 미확인 선보다 우선하며 모든 폭이 없어도 중앙선 fallback은 가능하다", () => {
  const roads = [unknown("unknown", 0), vertical("known", 4, 10)];
  const contained = createRoadPlacement(roads)([0.5, 20]);
  assert.equal(contained.road_id, "known");
  assert.equal(contained.evidence.road_membership, "ON_ROAD");
  const missing = createRoadPlacement([unknown("a", 0), unknown("b", 10)])([2, 20]);
  assert.equal(missing.road_id, "a");
  assert.equal(missing.evidence.placement_mode, "UNKNOWN_WIDTH_CENTERLINE");
  assert.equal(missing.evidence.edge_distance_m, null);
});

test("폭이 있더라도 표시 면이 없으면 도로 포함을 발명하지 않는다", () => {
  const source = vertical("no-surface", 0, 6);
  source.width_display.polygons = [];
  const result = createRoadPlacement([source])([1, 20]);
  assert.equal(result.evidence.placement_mode, "UNKNOWN_WIDTH_CENTERLINE");
  assert.equal(result.evidence.road_membership, "UNKNOWN_WIDTH");
  assert.equal(result.evidence.width_m, 6, "기록된 폭 자체는 보존한다");
  assert.equal(result.evidence.candidates[0].surface_status, "UNKNOWN_WIDTH_OR_SURFACE");
});

test("원본과 다른 표시 중앙선·표시 면을 사용하고 결과를 수정해도 원본과 다음 결과는 보존한다", () => {
  const source = vertical("reviewed", 0, 2);
  source.width_review = { status: "USER_MAP_WIDTH_ESTIMATE", width_m: 8,
    display_points: [[4, 0], [4, 20], [4, 80]], polygons: [[rectangle(0, 0, 8, 80)]] };
  const roads = freezeDeep([source]), before = JSON.stringify(roads), place = createRoadPlacement(roads);
  const result = place([5, 30]);
  assert.deepEqual(result.point, [4, 30]);
  assert.equal(result.edge_index, 1);
  assert.equal(result.evidence.width_m, 8);
  assert.equal(result.evidence.placement_mode, "SAME_ROAD_CENTERLINE");
  result.point[0] = 999;
  result.evidence.candidates[0].width_m = 999;
  result.evidence.review_parameters.nearby_margin_m = 999;
  assert.deepEqual(place([5, 30]).point, [4, 30]);
  assert.equal(place([5, 30]).evidence.width_m, 8);
  assert.equal(place([5, 30]).evidence.review_parameters.nearby_margin_m, 5);
  assert.equal(JSON.stringify(roads), before);
});

test("현실감 접속부에서 잘려나간 과대 면을 도로 위라고 취급하지 않는다", () => {
  const horizontal = (id, from, to, width) => ({ id, points: [[from, 0], [to, 0]],
    width_display: { status: "GIS_DERIVED_MIN_WIDTH", width_m: width,
      polygons: [[rectangle(from, -width / 2, to, width / 2)]] } });
  const roads = freezeDeep([horizontal("left", -30, 0, 12), horizontal("connector", 0, 8, 40),
    horizontal("right", 8, 38, 14)]);
  const before = JSON.stringify(roads), position = [4, 15];
  assert.ok(pointInClosedPolygon(position, roads[1].width_display.polygons[0][0]));
  const rendered = buildRoadJunctionDisplay(roads).roads.find((road) => road.id === "connector");
  assert.ok(!pointInClosedPolygon(position, rendered.width_display.polygons[0][0]));
  const result = createRoadPlacement(roads)(position);
  assert.equal(result.road_id, "connector");
  assert.equal(result.evidence.road_membership, "OFF_ROAD");
  assert.equal(result.evidence.placement_mode, "NEARBY_WIDER_ROAD");
  close(result.evidence.edge_distance_m, 8.5 / Math.hypot(1, 1 / 8));
  assert.equal(result.evidence.candidates[0].junction_adjustment, "SHORT_WIDE_CONNECTOR_TRIM");
  assert.equal(JSON.stringify(roads), before);
});

test("무효 위치·선·도로 ID·설정은 조용히 추정하지 않고 거부한다", () => {
  const valid = [vertical("road", 0, 4)];
  for (const position of [null, [0], [0, NaN], ["0", 20], [0, 20, 1]]) {
    assert.throws(() => projectPointToLine(position, [[0, 0], [0, 40]]), TypeError);
    assert.throws(() => createRoadPlacement(valid)(position), TypeError);
  }
  for (const points of [[], [[0, 0]], [[0, 0], [0, 0]], [[0, 0], [Infinity, 1]]]) {
    assert.throws(() => projectPointToLine([0, 0], points), TypeError);
    assert.throws(() => createRoadPlacement([{ ...valid[0], points }]), TypeError);
  }
  assert.throws(() => createRoadPlacement([]), TypeError);
  assert.throws(() => createRoadPlacement([valid[0], valid[0]]), TypeError);
  for (const settings of [{ nearby_margin_m: -1 }, { nearby_max_edge_distance_m: NaN },
    { nearby_margin_m: "5" }, { unrecognized: 1 }, null]) assert.throws(() => createRoadPlacement(valid, settings), TypeError);
});
