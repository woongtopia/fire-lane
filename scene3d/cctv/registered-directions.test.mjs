// Original GIS positions are authoritative for display; this is not field verification.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { deriveRegisteredDirections } from "./registered-directions.js";
import { deriveRoadDirections } from "./road-directions.js";
import { mergeGisExpansion } from "../gis/expansion.js";

const ring = (left, bottom, right, top) =>
  [[left, bottom], [right, bottom], [right, top], [left, top], [left, bottom]];
const road = (id = "north-south", polygons = [[ring(-2, 0, 2, 80)]]) => ({
  id, name: "합성 도로", selected: false, points: [[0, 0], [0, 80]],
  width_display: { status: "GIS_DERIVED_MIN_WIDTH", width_m: 4, polygons },
});
const camera = (id, position) => ({ id, position, height_m: null, heading_deg: null,
  tilt_deg: null, horizontal_fov_deg: null });
const scene = () => ({ roads: [road()], buildings: [] });
const frozen = (value) => {
  if (value && typeof value === "object") {
    Object.values(value).forEach(frozen);
    Object.freeze(value);
  }
  return value;
};
function assertRegistered(entry, source) {
  assert.deepEqual(entry.trial_position, source.position);
  assert.notEqual(entry.trial_position, source.position, "positions must be independent copies");
  assert.equal(entry.evidence.source_to_trial_m, 0);
  assert.equal(entry.evidence.position_status, "GIS_POSITION_UNVERIFIED");
  for (const direction of entry.directions) {
    assert.deepEqual(direction.position, source.position);
    assert.notEqual(direction.position, source.position);
    assert.equal(direction.evidence.visibility_status, "NOT_VERIFIED_AT_GIS_POSITION");
    for (const stale of ["entry_shift_m", "front_check_m", "front_clearance_m", "position_override"])
      assert.equal(Object.hasOwn(direction.evidence, stale), false, stale);
  }
}
function assertCardinals(entry, source) {
  assertRegistered(entry, source);
  assert.equal(entry.evidence.mode, "GIS_POSITION_CARDINAL_FALLBACK");
  assert.equal(entry.evidence.road_membership, "OUTSIDE_GIS_ROAD_SURFACE");
  assert.deepEqual(entry.evidence.matched_road_ids, []);
  assert.deepEqual(entry.directions.map((d) => d.heading_deg), [0, 90, 180, 270]);
  assert.deepEqual(entry.directions.map((d) => d.id),
    ["north", "east", "south", "west"].map((key) => `${source.id}:cardinal:${key}`));
  for (const direction of entry.directions) assert.deepEqual(direction.source_road_ids, []);
}

test("a point on the road surface retains its original off-center position and road headings", () => {
  const source = camera("inside", [1, 20]);
  const entry = deriveRegisteredDirections([source], scene()).get(source.id);
  assertRegistered(entry, source);
  assert.equal(entry.evidence.mode, "GIS_POSITION_ROAD_DIRECTIONS");
  assert.equal(entry.evidence.road_membership, "INSIDE_GIS_ROAD_SURFACE");
  assert.deepEqual(entry.evidence.matched_road_ids, ["north-south"]);
  assert.deepEqual(entry.directions.map((d) => d.heading_deg), [0, 180]);
  assert.ok(entry.directions.every((d) => d.source_road_ids.includes("north-south")));
});

test("사용자 보정 표시 면을 판정에 쓰되 원본 좌표·선형과 미확인 폭 출처를 보존한다", () => {
  const source = camera("review-inside", [7.5, 20]), site = scene();
  assertCardinals(deriveRegisteredDirections([source], site).get(source.id), source);
  site.roads[0].width_review = {
    status: "USER_MAP_WIDTH_ESTIMATE", width_m: 9.75, field_verified: false,
    review_id: "synthetic-width-review", source_manifest_sha256: "a".repeat(64),
    polygons: [[ring(-2, 0, 7.75, 80)]], display_points: [[2.875, 0], [2.875, 80]],
  };
  const before = JSON.stringify({ site, source });
  frozen(site); frozen(source);
  const entry = deriveRegisteredDirections([source], site).get(source.id);
  assertRegistered(entry, source);
  assert.equal(entry.evidence.road_membership, "INSIDE_GIS_ROAD_SURFACE");
  assert.deepEqual(entry.directions.map((d) => d.heading_deg), [0, 180]);
  assert.deepEqual(entry.evidence.matched_road_surfaces, [{
    road_id: "north-south", width_status: "USER_MAP_WIDTH_ESTIMATE", width_m: 9.75,
    field_verified: false, review_id: "synthetic-width-review", source_manifest_sha256: "a".repeat(64),
  }]);
  assert.match(entry.evidence.road_classification_note, /사용자 지도 추정 폭/);
  assert.match(entry.evidence.road_classification_note, /통행 가능 폭 판정이 아닙니다/);
  entry.evidence.matched_road_surfaces[0].width_m = 100;
  assert.equal(JSON.stringify({ site, source }), before);
});

test("GIS 폭 유지 연결 보정도 표시 면을 쓰고 지도 측정 폭과 다른 근거를 남긴다", () => {
  const source = camera("connection-inside", [3, 20]), site = scene();
  assertCardinals(deriveRegisteredDirections([source], site).get(source.id), source);
  site.roads[0].width_review = {
    status: "GIS_WIDTH_CONNECTION_REVIEW", width_m: 4, field_verified: false,
    width_basis: "GIS_MIN_WIDTH_RETAINED", evidence: { method: "USER_REQUESTED_CONNECTION" },
    review_id: "synthetic-connection", source_manifest_sha256: "b".repeat(64),
    polygons: [[ring(1, 0, 5, 80)]], display_points: [[3, 0], [3, 80]],
  };
  const before = JSON.stringify({ site, source });
  frozen(site); frozen(source);
  const entry = deriveRegisteredDirections([source], site).get(source.id);
  assertRegistered(entry, source);
  assert.equal(entry.evidence.road_membership, "INSIDE_GIS_ROAD_SURFACE");
  assert.deepEqual(entry.directions.map((d) => d.heading_deg), [0, 180]);
  assert.deepEqual(entry.evidence.matched_road_surfaces, [{ road_id: "north-south",
    width_status: "GIS_WIDTH_CONNECTION_REVIEW", width_m: 4, field_verified: false,
    review_id: "synthetic-connection", source_manifest_sha256: "b".repeat(64),
    width_basis: "GIS_MIN_WIDTH_RETAINED", geometry_method: "USER_REQUESTED_CONNECTION" }]);
  assert.match(entry.evidence.road_classification_note, /GIS 폭을 유지한 접속부/);
  assert.doesNotMatch(entry.evidence.road_classification_note, /GIS 최소 폭과 사용자 지도 추정 폭/);
  assert.equal(JSON.stringify({ site, source }), before);
});

test("보정 면은 원래 면과 합치지 않으며 보정 외곽·구멍 경계를 동일하게 처리한다", () => {
  const site = scene();
  site.roads[0].width_review = { status: "USER_MAP_WIDTH_ESTIMATE", width_m: 2,
    polygons: [[ring(-1, 0, 1, 80), ring(-0.5, 19, 0.5, 21)]] };
  const sources = [camera("removed-area", [1.5, 20]), camera("review-boundary", [1, 20]),
    camera("review-hole", [0, 20]), camera("review-hole-boundary", [0.5, 20])];
  const result = deriveRegisteredDirections(sources, site);
  assertRegistered(result.get("review-boundary"), sources[1]);
  assert.equal(result.get("review-boundary").evidence.road_membership, "INSIDE_GIS_ROAD_SURFACE");
  for (const source of [sources[0], sources[2], sources[3]]) assertCardinals(result.get(source.id), source);
});

test("잘못된 보정 도형·폭은 오류이고 미지원 표시 상태는 원래 면으로 조용히 대체하지 않는다", () => {
  const source = camera("invalid-review", [0, 20]), site = scene();
  for (const width of [
    { status: "USER_MAP_WIDTH_ESTIMATE", width_m: 9.75, polygons: [] },
    { status: "USER_MAP_WIDTH_ESTIMATE", width_m: NaN, polygons: [[ring(-2, 0, 2, 80)]] },
    { status: "USER_MAP_WIDTH_ESTIMATE", width_m: 0, polygons: [[ring(-2, 0, 2, 80)]] },
  ]) {
    site.roads[0].width_review = width;
    assert.throws(() => deriveRegisteredDirections([source], site), TypeError);
  }
  site.roads[0].width_review = { status: "UNSUPPORTED_REVIEW", width_m: 9.75, polygons: [[ring(-2, 0, 2, 80)]] };
  assertCardinals(deriveRegisteredDirections([source], site).get(source.id), source);
});

test("points just outside and far from a road both get cardinal views without distance thresholds", () => {
  const sources = [camera("just-outside", [2.001, 20]), camera("far-outside", [1000, 1000])];
  const results = deriveRegisteredDirections(sources, scene());
  for (const source of sources) assertCardinals(results.get(source.id), source);
});

test("outer polygon boundaries count as road, but hole interiors and hole boundaries do not", () => {
  const site = { roads: [road("with-hole", [[ring(-2, 0, 2, 80), ring(-1, 19, 1, 21)]])] };
  const sources = [camera("outer-edge", [2, 20]), camera("hole", [0, 20]), camera("hole-edge", [1, 20])];
  const results = deriveRegisteredDirections(sources, site);
  assert.equal(results.get("outer-edge").evidence.road_membership, "INSIDE_GIS_ROAD_SURFACE");
  assert.deepEqual(results.get("outer-edge").evidence.matched_road_ids, ["with-hole"]);
  assertRegistered(results.get("outer-edge"), sources[0]);
  assertCardinals(results.get("hole"), sources[1]);
  assertCardinals(results.get("hole-edge"), sources[2]);
});

test("all polygon parts and overlapping matched road IDs are inspected", () => {
  const second = road("second", [[ring(50, 10, 60, 30)], [ring(-2, 0, 2, 80)]]);
  const first = road("first");
  const source = camera("overlap", [1, 20]);
  const entry = deriveRegisteredDirections([source], { roads: [second, first] }).get(source.id);
  assert.deepEqual(new Set(entry.evidence.matched_road_ids), new Set(["first", "second"]));
  assertRegistered(entry, source);
});

test("missing or unverified road widths never infer an on-road result from a nearby centerline", () => {
  const source = camera("unverified", [0, 20]);
  for (const width of [undefined, { width_m: 100 },
    { status: "MISSING_WIDTH", width_m: null, polygons: [] },
    { status: "UNVERIFIED", width_m: 100, polygons: [[ring(-50, 0, 50, 80)]] }]) {
    const r = road(); r.width_display = width;
    assertCardinals(deriveRegisteredDirections([source], { roads: [r] }).get(source.id), source);
  }
  assertCardinals(deriveRegisteredDirections([source], { roads: [] }).get(source.id), source);
});

test("building overlap is recorded without relocating either on-road or off-road registered points", () => {
  const sources = [camera("inside-road-building", [1, 20]), camera("outside-road-building", [3, 20])];
  const site = { roads: [road()], buildings: [{ id: "source-building", polygons: [[ring(0.5, 19, 4, 21)]] }] };
  const results = deriveRegisteredDirections(sources, site);
  for (const source of sources) {
    const entry = results.get(source.id);
    assertRegistered(entry, source);
    assert.deepEqual(entry.evidence.source_building_ids, ["source-building"]);
  }
  assert.equal(results.get(sources[0].id).evidence.mode, "GIS_POSITION_ROAD_DIRECTIONS");
  assertCardinals(results.get(sources[1].id), sources[1]);
});

test("only road direction identity and orientation survive, not clearance evidence for old virtual positions", () => {
  const source = camera("no-stale-evidence", [1, 20]), site = scene();
  const previous = deriveRoadDirections([source], site).get(source.id);
  assert.notDeepEqual(previous.trial_position, source.position);
  assert.ok(previous.directions.every((d) => Object.hasOwn(d.evidence, "front_clearance_m")));
  const entry = deriveRegisteredDirections([source], site).get(source.id);
  assertRegistered(entry, source);
  assert.notEqual(entry.evidence.mode, previous.evidence.mode);
  for (let i = 0; i < entry.directions.length; i++) {
    for (const field of ["id", "label", "heading_deg", "source_road_ids"])
      assert.deepEqual(entry.directions[i][field], previous.directions[i][field]);
    assert.equal(Object.hasOwn(entry.evidence, "review_parameters"), false);
  }
});

test("frozen source inputs are unchanged and returned positions and source IDs can be edited independently", () => {
  const sources = [camera("inside", [1, 20]), camera("outside", [3, 20])], site = scene();
  const before = JSON.stringify({ sources, site });
  frozen(sources); frozen(site);
  const result = deriveRegisteredDirections(sources, site);
  result.get("inside").trial_position[0] = 999;
  result.get("inside").directions[0].position[0] = 888;
  result.get("inside").directions[0].source_road_ids.push("extra");
  assert.deepEqual(result.get("inside").directions[1].position, [1, 20]);
  assert.deepEqual(result.get("inside").directions[1].source_road_ids, ["north-south"]);
  result.get("outside").directions[0].position[0] = 777;
  assert.deepEqual(result.get("outside").directions[1].position, [3, 20]);
  assert.equal(JSON.stringify({ sources, site }), before);
});

test("malformed available polygons and invalid camera inputs fail instead of silently using fallback", () => {
  const source = camera("bad-input", [0, 20]);
  for (const polygons of [undefined, [], [[]], [[[[0, 0], [1, 1]]]],
    [[[[0, 0], [1, NaN], [2, 0], [0, 0]]]], [[ring(0, 0, 0, 0)]]]) {
    const broken = road("broken"); broken.width_display.polygons = polygons;
    assert.throws(() => deriveRegisteredDirections([source], { roads: [broken] }), TypeError);
  }
  assert.throws(() => deriveRegisteredDirections(null, scene()), TypeError);
  assert.throws(() => deriveRegisteredDirections([source, source], scene()), TypeError);
  assert.throws(() => deriveRegisteredDirections([camera("nonfinite", [Infinity, 20])], scene()), TypeError);
  assert.throws(() => deriveRegisteredDirections([source], { roads: null }), TypeError);
});

const snapshotPaths = {
  base: new URL("../gis/generated/site.json", import.meta.url),
  expansion: new URL("../gis/generated/expansion.json", import.meta.url),
  cameras: new URL("./generated/cameras.json", import.meta.url),
  cameraExpansion: new URL("./generated/camera-expansion.json", import.meta.url),
};
const snapshotOptions = { skip: !Object.values(snapshotPaths).every(existsSync)
  && "로컬 GIS/GCTV 확장 자료가 없어 등록 좌표 스냅샷 검사를 건너뜁니다." };

test("local full snapshot preserves all registered positions and the old sixteen-site classification", snapshotOptions, () => {
  const bytes = Object.fromEntries(Object.entries(snapshotPaths).map(([key, path]) => [key, readFileSync(path)]));
  const data = Object.fromEntries(Object.entries(bytes).map(([key, value]) => [key, JSON.parse(value)]));
  const site = mergeGisExpansion(data.base, data.expansion, createHash("sha256").update(bytes.base).digest("hex"));
  const cameras = [...data.cameras.cameras, ...data.cameraExpansion.cameras];
  const before = JSON.stringify({ cameras, site });
  frozen(cameras); frozen(site);
  const result = deriveRegisteredDirections(cameras, site);
  assert.equal(result.size, 104);
  // 등록 좌표·도로면 분류는 유지하며 도로 안의 방향 목록만 공용 도로 방향 계산에서 받는다.
  // 같은 도로 유지 정책의 167개 도로 방향 + 기존 도로 밖 45곳의 180개 방위 방향이다.
  assert.equal([...result.values()].reduce((sum, entry) => sum + entry.directions.length, 0), 347);
  assert.equal(cameras.slice(0,16).reduce((sum, source) => sum + result.get(source.id).directions.length, 0), 55,
    "기존 16곳의 등록 좌표 기준 임시 방향은 유지한다");
  assert.deepEqual(site.roads.filter((r) => r.width_review).map((r) =>
    [r.seg_id, r.width_review.status, r.width_review.width_m]).sort(),
  [["DM00935", "USER_MAP_WIDTH_ESTIMATE", 9.75], ["DM00936", "USER_MAP_WIDTH_ESTIMATE", 9.75],
    ["DM03264", "GIS_WIDTH_CONNECTION_REVIEW", 9.69]]);
  assert.equal(site.roads.find((road) => road.seg_id === "DM03264").source_id, "DM-193453-283738-367J");
  const fallbackIndices = [51,65,67,68,0,4,5,8,10,12,14,17,18,19,22,26,32,33,37,38,39,42,43,44,
    48,55,57,59,60,64,66,69,72,73,77,80,81,85,86,90,91,94,95,96,103];
  const roadDirections = deriveRoadDirections(cameras.filter((source) => !fallbackIndices.includes(source.source_feature_index)),
    { ...site, buildings: [] });
  assert.deepEqual(cameras.filter((c) => result.get(c.id).evidence.mode === "GIS_POSITION_CARDINAL_FALLBACK")
    .map((c) => c.source_feature_index), fallbackIndices);
  assert.deepEqual(cameras.slice(0,16).filter((c) => result.get(c.id).evidence.mode === "GIS_POSITION_CARDINAL_FALLBACK")
    .map((c) => c.source_feature_index), [51,65,67,68]);
  const insideBuildings = new Map([[51,9503],[4,1417],[8,3462],[10,19452],[18,1190],[26,16898],
    [32,23982],[43,11696],[44,11722],[57,24577],[85,20913],[90,1964],[103,20392]]);
  for (const source of cameras) {
    const entry = result.get(source.id);
    assertRegistered(entry, source);
    if (fallbackIndices.includes(source.source_feature_index)) assertCardinals(entry, source);
    else {
      assert.equal(entry.evidence.mode, "GIS_POSITION_ROAD_DIRECTIONS");
      assert.ok(entry.evidence.matched_road_ids.length > 0);
      const directionIdentity = (direction) => ({ id: direction.id, label: direction.label,
        heading_deg: direction.heading_deg, source_road_ids: direction.source_road_ids });
      assert.deepEqual(entry.directions.map(directionIdentity), roadDirections.get(source.id).directions.map(directionIdentity),
        `${source.id}: 공용 도로 방향만 받아오고 촬영 위치는 원본 등록 좌표에 고정한다`);
    }
    const buildingId = insideBuildings.get(source.source_feature_index);
    assert.deepEqual(entry.evidence.source_building_ids, buildingId === undefined ? [] : [`building:${buildingId}`]);
  }
  assert.equal(JSON.stringify({ cameras, site }), before);
});
