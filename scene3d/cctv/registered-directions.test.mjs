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

test("레거시 확장 폭은 등록 CCTV의 GIS 도로 소속·방향·근거를 바꾸지 않는다", () => {
  const sources = [camera("legacy-only", [7.5, 20]), camera("gis-inside", [1, 20])], site = scene();
  site.roads[0].width_review = {
    status: "USER_MAP_WIDTH_ESTIMATE", width_m: 9.75, field_verified: false,
    review_id: "synthetic-width-review", source_manifest_sha256: "a".repeat(64),
    polygons: [[ring(-2, 0, 7.75, 80)]], display_points: [[2.875, 0], [2.875, 80]],
  };
  const before = JSON.stringify({ site, sources });
  frozen(site); frozen(sources);
  const result = deriveRegisteredDirections(sources, site);
  assertCardinals(result.get(sources[0].id), sources[0]);
  const entry = result.get(sources[1].id);
  assertRegistered(entry, sources[1]);
  assert.equal(entry.evidence.road_membership, "INSIDE_GIS_ROAD_SURFACE");
  assert.deepEqual(entry.directions.map((d) => d.heading_deg), [0, 180]);
  assert.deepEqual(entry.evidence.matched_road_surfaces, [{
    road_id: "north-south", width_status: "GIS_DERIVED_MIN_WIDTH", width_m: 4,
  }]);
  assert.match(entry.evidence.road_classification_note, /GIS 최소 폭/);
  assert.doesNotMatch(entry.evidence.road_classification_note, /사용자 지도 추정 폭|접속부 보정/);
  entry.evidence.matched_road_surfaces[0].width_m = 100;
  assert.equal(JSON.stringify({ site, sources }), before);
});

test("레거시 연결 보정은 원본 밖 CCTV를 도로 위로 옮기거나 원본 도로면을 제외하지 않는다", () => {
  const sources = [camera("legacy-connection", [3, 20]), camera("gis-center", [0, 20])], site = scene();
  site.roads[0].width_review = {
    status: "GIS_WIDTH_CONNECTION_REVIEW", width_m: 4, field_verified: false,
    width_basis: "GIS_MIN_WIDTH_RETAINED", evidence: { method: "USER_REQUESTED_CONNECTION" },
    review_id: "synthetic-connection", source_manifest_sha256: "b".repeat(64),
    polygons: [[ring(1, 0, 5, 80)]], display_points: [[3, 0], [3, 80]],
  };
  const before = JSON.stringify({ site, sources });
  frozen(site); frozen(sources);
  const result = deriveRegisteredDirections(sources, site);
  assertCardinals(result.get(sources[0].id), sources[0]);
  const entry = result.get(sources[1].id);
  assertRegistered(entry, sources[1]);
  assert.equal(entry.evidence.road_membership, "INSIDE_GIS_ROAD_SURFACE");
  assert.deepEqual(entry.directions.map((d) => d.heading_deg), [0, 180]);
  assert.deepEqual(entry.evidence.matched_road_surfaces, [{
    road_id: "north-south", width_status: "GIS_DERIVED_MIN_WIDTH", width_m: 4,
  }]);
  assert.equal(JSON.stringify({ site, sources }), before);
});

test("레거시 축소 면과 구멍으로 GIS 도로면을 잘라내지 않는다", () => {
  const site = scene();
  site.roads[0].width_review = { status: "USER_MAP_WIDTH_ESTIMATE", width_m: 2,
    polygons: [[ring(-1, 0, 1, 80), ring(-0.5, 19, 0.5, 21)]] };
  const sources = [camera("legacy-removed-area", [1.5, 20]), camera("legacy-boundary", [1, 20]),
    camera("legacy-hole", [0, 20]), camera("legacy-hole-boundary", [0.5, 20])];
  const result = deriveRegisteredDirections(sources, site);
  for (const source of sources) {
    const entry = result.get(source.id);
    assertRegistered(entry, source);
    assert.equal(entry.evidence.road_membership, "INSIDE_GIS_ROAD_SURFACE");
    assert.deepEqual(entry.evidence.matched_road_surfaces, [{
      road_id: "north-south", width_status: "GIS_DERIVED_MIN_WIDTH", width_m: 4,
    }]);
  }
});

test("GIS 결측 폭을 레거시 추정 폭으로 채우지 않으며 무효 레거시 보정은 GIS 판정을 방해하지 않는다", () => {
  const source = camera("missing-width", [0, 20]), site = scene();
  site.roads[0].width_display = { status: "MISSING_WIDTH", width_m: null, polygons: [] };
  site.roads[0].width_review = { status: "USER_MAP_WIDTH_ESTIMATE", width_m: 9.75,
    polygons: [[ring(-2, 0, 2, 80)]] };
  assertCardinals(deriveRegisteredDirections([source], site).get(source.id), source);
  site.roads[0].width_display = road().width_display;
  for (const invalid of [
    { status: "USER_MAP_WIDTH_ESTIMATE", width_m: NaN, polygons: [] },
    { status: "USER_MAP_WIDTH_ESTIMATE", width_m: 0, polygons: [[ring(-2, 0, 2, 80)]] },
    { status: "UNSUPPORTED_REVIEW", width_m: 9.75, polygons: [] },
  ]) {
    site.roads[0].width_review = invalid;
    assert.equal(deriveRegisteredDirections([source], site).get(source.id).evidence.road_membership,
      "INSIDE_GIS_ROAD_SURFACE");
  }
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
  teamSource: new URL("../../web/real-cctv-sites.geojson", import.meta.url),
};
const snapshotAvailable = Object.values(snapshotPaths).every(existsSync);
const snapshotRequired = process.env.FIRELANE_REQUIRE_SCENE3D_SNAPSHOTS === "1";
const snapshotOptions = { skip: !snapshotRequired && !snapshotAvailable
  && "로컬 GIS/GCTV 확장 자료가 없어 등록 좌표 스냅샷 검사를 건너뜁니다." };

test("local full snapshot preserves registered positions and reflects current source-road connectivity", snapshotOptions, () => {
  assert.ok(snapshotAvailable, "필수 GIS/GCTV 자료가 없습니다. tools/prepare_scene3d.py를 먼저 실행하세요.");
  const bytes = Object.fromEntries(Object.entries(snapshotPaths).map(([key, path]) => [key, readFileSync(path)]));
  const data = Object.fromEntries(Object.entries(bytes).map(([key, value]) => [key, JSON.parse(value)]));
  const site = mergeGisExpansion(data.base, data.expansion, createHash("sha256").update(bytes.base).digest("hex"));
  const cameras = [...data.cameras.cameras, ...data.cameraExpansion.cameras];
  const publicCameras = cameras.filter((source) => Number.isInteger(source.source_feature_index));
  const teamCameras = cameras.filter((source) => source.source_path === "web/real-cctv-sites.geojson");
  assert.equal(publicCameras.length, 104);
  assert.equal(teamCameras.length, 1);
  assert.equal(cameras.length, publicCameras.length + teamCameras.length);
  assert.equal(teamCameras[0].id, data.teamSource.features[0].properties.cctv_site_id);
  assert.deepEqual(teamCameras[0].lonlat, data.teamSource.features[0].geometry.coordinates);
  assert.equal(teamCameras[0].source_feature_index, null, "팀 지점을 공공 대장의 행으로 세지 않는다");
  const before = JSON.stringify({ cameras, site });
  frozen(cameras); frozen(site);
  const result = deriveRegisteredDirections(cameras, site);
  assert.equal(result.size, 105);
  const directionCount = (sources, entries) => sources.reduce((sum, source) => sum + entries.get(source.id).directions.length, 0);
  // 등록 좌표 검토: 공공 104곳의 191개 도로 방향 + 도로 밖 45곳의 180개 방위 방향을 유지한다.
  assert.equal(directionCount(publicCameras, result), 371, "공공 104곳의 등록 좌표 방향은 그대로다");
  assert.equal(directionCount(teamCameras, result), 4, "팀 지점만 네 방향을 추가한다");
  assert.equal(directionCount(cameras, result), 375);
  const teamEntry = result.get(teamCameras[0].id);
  assert.equal(teamEntry.evidence.mode, "GIS_POSITION_ROAD_DIRECTIONS");
  assert.deepEqual(teamEntry.directions.map((direction) => direction.id.split(':').slice(1).join(':')), [
    "DM-193199-283765-367J:north", "DM-193243-283727-367J:east",
    "DM-193192-283724-JFYG:south", "DM-193158-283742-367J:west",
  ]);
  // 제품 촬영은 별도 도로 위 임시 위치 정책이다. 등록 좌표 검토의 375방향으로 대체하지 않는다.
  const productDirections = deriveRoadDirections(cameras, site);
  assert.equal(directionCount(publicCameras, productDirections), 305);
  assert.equal(directionCount(teamCameras, productDirections), 4);
  assert.equal(directionCount(cameras, productDirections), 309);
  assert.deepEqual(cameras.slice(0,16).map((source) => result.get(source.id).directions.length),
    [4, 4, 3, 4, 5, 4, 4, 4, 3, 4, 3, 3, 3, 4, 4, 4],
    "기존 16곳의 등록 좌표는 유지하며 최신 연결 도로로 임시 방향을 계산한다");
  assert.ok(site.roads.every((item) => !Object.hasOwn(item, "width_review")), "장면은 임의 보정 자료를 주입하지 않는다");
  for (const [sourceId, width] of [["DM-193450-283667-JFYG", 1.77],
    ["DM-193453-283738-367J", 9.69], ["DM-193454-283710-367J", 2.2]]) {
    const source = site.roads.find((item) => item.source_id === sourceId);
    assert.equal(source.width_display.status, "GIS_DERIVED_MIN_WIDTH");
    assert.equal(source.width_display.width_m, width);
  }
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
