// 합성 기하 검사와 로컬 GIS 스냅샷 검사를 구분한다. 현장 촬영 성능 검사가 아니다.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { deriveRoadDirections } from "./road-directions.js";
import { getRoadDisplayPoints } from "../gis/road-width-review.js";
import { pointInClosedPolygon } from "../core/geometry.js";

const road = (id, points, name = "시험 도로") => ({ id, points, name, selected: false, width_display: { width_m: 4 } });
const camera = (id, position) => ({ id, position, height_m: null, heading_deg: null, tilt_deg: null, horizontal_fov_deg: null });
const building = (id, ring) => ({ id, polygons: [[ring]] });
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const sector = (heading) => Math.floor((heading + 45) / 90) % 4;
const freezeDeep = (value) => {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freezeDeep);
    Object.freeze(value);
  }
  return value;
};
function distanceToRoad(point, source) {
  const points = getRoadDisplayPoints(source);
  return Math.min(...points.slice(1).map((b, i) => {
    const a = points[i], dx = b[0] - a[0], dy = b[1] - a[1];
    const scale = dx * dx + dy * dy;
    if (!scale) return distance(point, a);
    const t = Math.max(0, Math.min(1, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / scale));
    return distance(point, [a[0] + dx * t, a[1] + dy * t]);
  }));
}

function assertCommonAnchor(result, site) {
  const anchorRoad = site.roads.find((source) => source.id === result.evidence.anchor_road_id);
  assert.ok(anchorRoad, "anchor road must be identified");
  assert.ok(distanceToRoad(result.trial_position, anchorRoad) < 1e-7, "anchor lies on its displayed road");
  assert.ok(result.evidence.placement?.placement_mode, "placement and direction topology have separate evidence");
  assert.ok(result.position_reason.length > 0);
  for (const direction of result.directions) {
    assert.deepEqual(direction.position, result.trial_position, "every view uses the same camera anchor");
    assert.equal(direction.evidence.position_override, false);
    assert.equal(direction.evidence.entry_shift_m, 0);
    const sources = site.roads.filter((source) => direction.source_road_ids.includes(source.id));
    assert.ok(sources.some((source) => distanceToRoad(direction.evidence.target_position, source) < 1e-7),
      "target lies on a displayed direction road");
  }
}

test("a camera inside a building gets two virtual road views without modifying its source", () => {
  const cams = freezeDeep([camera("synthetic-camera", [3, 20])]);
  const site = freezeDeep({ roads: [road("road-ns", [[0, 0], [0, 80]])],
    buildings: [building("synthetic-building", [[2, 19], [4, 19], [4, 21], [2, 21]])] });
  const before = JSON.stringify({ cams, site });
  const result = deriveRoadDirections(cams, site).get(cams[0].id);
  assert.equal(result.evidence.mode, "NEAREST_ROAD_PROJECTION");
  assert.deepEqual(result.evidence.source_building_ids, ["synthetic-building"]);
  assert.deepEqual(result.trial_position, [0, 20]);
  assert.deepEqual(result.directions.map((direction) => direction.heading_deg), [0, 180]);
  assert.deepEqual(result.directions.map((direction) => direction.source_road_ids), [["road-ns"], ["road-ns"]]);
  assertCommonAnchor(result, site);
  assert.ok(JSON.stringify({ cams, site }) === before, "source data changed");
});

test("a centerline camera stays exactly in place even near an incident junction", () => {
  const cams = freezeDeep([camera("centerline-camera", [0, 8])]);
  const site = freezeDeep({ roads: [road("north", [[0, 0], [0, 60]]),
    road("east", [[0, 0], [60, 0]]), road("west", [[0, 0], [-60, 0]])], buildings: [] });
  const before = JSON.stringify({ cams, site });
  const result = deriveRoadDirections(cams, site).get(cams[0].id);
  assert.deepEqual(result.trial_position, cams[0].position);
  assert.equal(result.evidence.source_to_trial_m, 0);
  assert.equal(result.evidence.anchor_road_id, "north");
  assert.equal(result.evidence.mode, "NEAREST_JUNCTION");
  assert.equal(result.directions.length, 3);
  assertCommonAnchor(result, site);
  assert.equal(JSON.stringify({ cams, site }), before);
});

test("a camera on a narrow road only centers on that road despite a nearby wider road", () => {
  const cams = freezeDeep([camera("narrow-road", [1, 20])]);
  const narrow = { ...road("narrow", [[0, -40], [0, 80]]), width_display: {
    status: "GIS_DERIVED_MIN_WIDTH", width_m: 4, polygons: [[[[-2, -40], [2, -40], [2, 80], [-2, 80]]]],
  } };
  const wide = { ...road("wide", [[8, -40], [8, 80]]), width_display: {
    status: "GIS_DERIVED_MIN_WIDTH", width_m: 10, polygons: [[[[3, -40], [13, -40], [13, 80], [3, 80]]]],
  } };
  const site = freezeDeep({ roads: [wide, narrow], buildings: [] });
  const result = deriveRoadDirections(cams, site).get(cams[0].id);
  assert.equal(result.evidence.anchor_road_id, "narrow");
  assert.equal(result.evidence.placement.placement_mode, "SAME_ROAD_CENTERLINE");
  assert.deepEqual(result.trial_position, [0, 20]);
  assert.equal(result.evidence.source_to_trial_m, 1);
  assert.ok(result.directions.every((direction) => direction.source_road_ids[0] === "narrow"));
  assertCommonAnchor(result, site);
});

test("a nearby junction on an unrelated road cannot replace the selected road's directions", () => {
  const cams = [camera("unrelated-junction", [0, 8])];
  const site = { roads: [road("anchor", [[0, -50], [0, 50]]),
    road("north", [[8, 8], [8, 60]]), road("east", [[8, 8], [60, 8]]),
    road("south", [[8, -50], [8, 8]])], buildings: [] };
  const result = deriveRoadDirections(cams, site).get(cams[0].id);
  assert.equal(result.evidence.mode, "NEAREST_ROAD_PROJECTION");
  assert.equal(result.evidence.anchor_road_id, "anchor");
  assert.deepEqual(result.trial_position, [0, 8]);
  assert.deepEqual(result.directions.map((direction) => direction.source_road_ids), [["anchor"], ["anchor"]]);
  assertCommonAnchor(result, site);
});

test("an off-road camera uses the wider nearby road without jumping to a distant arterial", () => {
  const makeVertical = (id, x, width) => ({ ...road(id, [[x, -40], [x, 80]]), width_display: {
    status: "GIS_DERIVED_MIN_WIDTH", width_m: width,
    polygons: [[[[x - width / 2, -40], [x + width / 2, -40],
      [x + width / 2, 80], [x - width / 2, 80]]]],
  } });
  const site = freezeDeep({ roads: [makeVertical("narrow", 0, 4), makeVertical("nearby-wide", 8, 10),
    makeVertical("distant-arterial", 100, 40)], buildings: [] });
  const cams = freezeDeep([camera("off-road", [2.5, 20])]);
  const before = JSON.stringify({ cams, site });
  const result = deriveRoadDirections(cams, site).get(cams[0].id);
  assert.equal(result.evidence.anchor_road_id, "nearby-wide");
  assert.equal(result.evidence.placement.placement_mode, "NEARBY_WIDER_ROAD");
  assert.deepEqual(result.trial_position, [8, 20]);
  assert.ok(result.directions.every((direction) => direction.source_road_ids[0] === "nearby-wide"));
  assertCommonAnchor(result, site);
  assert.equal(JSON.stringify({ cams, site }), before);
});

test("an incident junction supplies every branch while the camera only centers on its own road", () => {
  const cams = [camera("synthetic-crossroads", [2, 1])];
  const site = { roads: [
    road("north", [[0, 0], [0, 40]]), road("east", [[0, 0], [40, 0]]),
    road("south", [[0, -40], [0, 0]]), road("west", [[-40, 0], [0, 0]]),
  ], buildings: [] };
  const result = deriveRoadDirections(cams, site).get(cams[0].id);
  assert.equal(result.evidence.mode, "NEAREST_JUNCTION");
  assert.equal(result.evidence.anchor_road_id, "east");
  assert.deepEqual(result.trial_position, [2, 0]);
  assert.deepEqual(new Set(result.directions.map((direction) => direction.source_road_ids[0])),
    new Set(["north", "east", "south", "west"]));
  assert.equal(result.directions.length, 4);
  assertCommonAnchor(result, site);
  assert.ok(site.roads.every((source) => source.selected === false));
});

for (const count of [5, 6]) test(`a ${count}-way junction keeps one view for every outgoing road branch`, () => {
  const cams = freezeDeep([camera(`junction-${count}`, [0, 0])]);
  const site = freezeDeep({ roads: Array.from({ length: count }, (_, i) => {
    const angle = i * Math.PI * 2 / count;
    return road(`branch-${i}`, [[0, 0], [Math.sin(angle) * 60, Math.cos(angle) * 60]]);
  }), buildings: [] });
  const before = JSON.stringify({ cams, site });
  const result = deriveRoadDirections(cams, site).get(cams[0].id);
  assert.equal(result.directions.length, count);
  assert.equal(result.evidence.mode, "NEAREST_JUNCTION");
  assert.equal(new Set(result.directions.map((direction) => direction.id)).size, count);
  assert.deepEqual(new Set(result.directions.map((direction) => direction.source_road_ids[0])),
    new Set(site.roads.map((source) => source.id)));
  assert.deepEqual(result.trial_position, [0, 0]);
  assertCommonAnchor(result, site);
  for (const direction of result.directions) {
    assert.ok(Number.isFinite(direction.heading_deg) && direction.heading_deg >= 0 && direction.heading_deg < 360);
    assert.deepEqual(direction.position, [0, 0]);
  }
  assert.equal(JSON.stringify({ cams, site }), before);
});

test("different roads sharing a cardinal label or exactly the same heading remain separate views", () => {
  const cams = [camera("same-heading", [0, 0])];
  const site = { roads: [
    road("north-left", [[0, 0], [0, 30], [-20, 60]]),
    road("north-right", [[0, 0], [0, 30], [20, 60]]),
    road("north-angled", [[0, 0], [15, 60]]),
    road("east", [[0, 0], [60, 0]]), road("south", [[0, 0], [0, -60]]),
  ], buildings: [] };
  const result = deriveRoadDirections(cams, site).get(cams[0].id);
  const north = result.directions.filter((direction) => sector(direction.heading_deg) === 0);
  assert.equal(result.directions.length, 5);
  assert.equal(north.length, 3);
  assert.equal(north.filter((direction) => direction.heading_deg === 0).length, 2);
  assert.deepEqual(new Set(north.map((direction) => direction.source_road_ids[0])),
    new Set(["north-left", "north-right", "north-angled"]));
  assert.equal(new Set(result.directions.map((direction) => direction.id)).size, 5);
  const reordered = deriveRoadDirections(cams, { ...site,
    roads: [...site.roads].reverse().map((source) => ({ ...source, points: [...source.points].reverse() })),
  }).get(cams[0].id);
  assert.deepEqual(reordered.directions.map((direction) => direction.id), result.directions.map((direction) => direction.id));
});

test("the two sides of one bent road get stable distinct IDs when both point into the same cardinal sector", () => {
  const cams = [camera("two-north-exits", [0, 0])];
  const source = road("bent", [[-10, 40], [-1, 0], [0, 0], [1, 0], [10, 40]]);
  const derive = (points) => deriveRoadDirections(cams, { roads: [{ ...source, points }], buildings: [] }).get(cams[0].id);
  const result = derive(source.points), reversed = derive([...source.points].reverse());
  assert.equal(result.evidence.mode, "NEAREST_ROAD_PROJECTION");
  assert.equal(result.directions.length, 2);
  assert.ok(result.directions.every((direction) => sector(direction.heading_deg) === 0));
  assert.deepEqual(new Set(result.directions.map((direction) => direction.id)),
    new Set(["two-north-exits:bent:north:branch-a", "two-north-exits:bent:north:branch-b"]));
  for (const direction of result.directions) {
    const other = reversed.directions.find((candidate) => candidate.id === direction.id);
    assert.ok(other);
    assert.ok(Math.abs(other.heading_deg - direction.heading_deg) < 1e-10);
    assert.deepEqual(other.position, direction.position);
  }
});

test("loop endpoints and exactly retraced paths retain two incidences with stable noncolliding IDs", () => {
  for (const points of [
    [[0, 0], [0, 30], [10, 40], [20, 30], [0, 30], [0, 0]],
    [[0, 0], [0, 40], [0, 0]],
  ]) {
    const cams = [camera("loop-site", [0, 0])];
    const site = { roads: [road("loop", points), road("west", [[0, 0], [-40, 0]])], buildings: [] };
    const result = deriveRoadDirections(cams, site).get(cams[0].id);
    assert.equal(result.directions.length, 3);
    const exits = result.directions.filter((direction) => direction.source_road_ids[0] === "loop");
    assert.equal(exits.length, 2);
    assert.ok(exits.every((direction) => direction.heading_deg === 0));
    assert.deepEqual(new Set(exits.map((direction) => direction.id)),
      new Set(["loop-site:loop:north:branch-a", "loop-site:loop:north:branch-b"]));
    const reversed = deriveRoadDirections(cams, { ...site,
      roads: [...site.roads].reverse().map((source) => ({ ...source, points: [...source.points].reverse() })),
    }).get(cams[0].id);
    assert.deepEqual(reversed.directions, result.directions);
  }
});

test("a loop shorter than the aiming distance uses its outgoing edge when its endpoint returns to the camera", () => {
  const cams = [camera("short-loop", [0, 0])];
  const site = { roads: [road("loop", [[0, 0], [3, 0], [3, 3], [0, 3], [0, 0]]),
    road("northeast", [[0, 0], [30, 30]])], buildings: [] };
  const result = deriveRoadDirections(cams, site).get(cams[0].id);
  const exits = result.directions.filter((direction) => direction.source_road_ids[0] === "loop");
  assert.equal(result.directions.length, 3);
  assert.deepEqual(exits.map((direction) => direction.heading_deg), [0, 90]);
  assert.ok(exits.every((direction) => direction.evidence.front_check_m === 12));
  assert.ok(exits.every((direction) => direction.evidence.front_clearance_m === 12));
  assert.ok(exits.every((direction) => direction.evidence.heading_basis === "짧은 순환 도로의 다음 외향 꼭짓점"));
  const straight = result.directions.find((direction) => direction.source_road_ids[0] === "northeast");
  assert.equal(straight.evidence.heading_basis, "도로 진행 방향 25m 앞 중심선 목표점(남은 길이가 짧으면 끝점)");
});

test("lines crossing without shared GIS endpoints do not invent a junction", () => {
  const cams = [camera("unconnected-crossing", [1, 2])];
  const site = { roads: [road("horizontal", [[-40, 0], [40, 0]]), road("vertical", [[0, -40], [0, 40]])] };
  const result = deriveRoadDirections(cams, site).get(cams[0].id);
  assert.equal(result.evidence.mode, "NEAREST_ROAD_PROJECTION");
  assert.equal(result.directions.length, 2);
});

test("a bent road keeps its anchor and honestly reports the building intersecting its front ray", () => {
  const cams = [camera("bent-entry", [0, 0])];
  const site = { roads: [
    road("bent-north", [[0, 0], [4, 4], [4, 45]]),
    road("south", [[0, -40], [0, 0]]), road("west", [[-40, 0], [0, 0]]),
  ], buildings: [building("beside-bend", [[4.5, 8], [10, 8], [10, 40], [4.5, 40]])] };
  const result = deriveRoadDirections(cams, site).get(cams[0].id);
  const north = result.directions.find((direction) => direction.source_road_ids.includes("bent-north"));
  assert.deepEqual(north.position, [0, 0]);
  assert.ok(north.heading_deg > 0 && north.heading_deg < 45);
  assert.equal(north.evidence.position_override, false);
  assert.equal(north.evidence.entry_shift_m, 0);
  // 목표점은 첫 대각선 sqrt(32)m 뒤 북쪽으로 진행한다. 광선은 x=4.5 경계에 처음 닿는다.
  const target = [4, 4 + 25 - Math.sqrt(32)];
  assert.deepEqual(north.evidence.target_position, target);
  const blockedAt = 4.5 * Math.hypot(...target) / target[0];
  assert.ok(Math.abs(north.evidence.front_clearance_m - blockedAt) < 1e-9);
  assert.ok(north.evidence.front_clearance_m < north.evidence.front_check_m);
  assert.deepEqual(result.trial_position, [0, 0]);
  assertCommonAnchor(result, site);
});

test("an anchor overlapping a building stays fixed and records that overlap instead of searching for a clear entry", () => {
  const cams = freezeDeep([camera("overlapping-anchor", [0, 20])]);
  const site = freezeDeep({ roads: [road("north-south", [[0, -40], [0, 80]])],
    buildings: [building("anchor-building", [[-1, 19], [1, 19], [1, 21], [-1, 21]])] });
  const before = JSON.stringify({ cams, site });
  const result = deriveRoadDirections(cams, site).get(cams[0].id);
  assert.deepEqual(result.trial_position, [0, 20]);
  assert.deepEqual(result.evidence.anchor_building_ids, ["anchor-building"]);
  assert.deepEqual(result.evidence.source_building_ids, ["anchor-building"]);
  assert.ok(result.directions.every((direction) => direction.evidence.front_clearance_m === 0));
  assertCommonAnchor(result, site);
  assert.equal(JSON.stringify({ cams, site }), before);
});

test("building bounds retain boundary containment, source order and buildings enclosing the whole ray", () => {
  const cams = freezeDeep([camera("closed-bounds", [0, 0])]);
  const site = freezeDeep({ roads: [road("north-south", [[0, -80], [0, 80]])], buildings: [
    building("z-left-edge", [[-2, -2], [0, -2], [0, 2], [-2, 2]]),
    building("a-right-corner", [[0, 0], [2, 0], [2, 2], [0, 2]]),
    building("enclosing", [[-100, -100], [100, -100], [100, 100], [-100, 100]]),
    building("separate", [[1e-8, 10], [2, 10], [2, 12], [1e-8, 12]]),
  ] });
  const before = JSON.stringify({ cams, site });
  const result = deriveRoadDirections(cams, site).get(cams[0].id);
  assert.deepEqual(result.evidence.source_building_ids, ["z-left-edge", "a-right-corner", "enclosing"]);
  assert.deepEqual(result.evidence.anchor_building_ids, result.evidence.source_building_ids);
  assert.ok(result.directions.every((direction) => direction.evidence.front_clearance_m === 0));
  const enclosingOnly = deriveRoadDirections(cams, { ...site, buildings: [site.buildings[2]] }).get(cams[0].id);
  assert.ok(enclosingOnly.directions.every((direction) => direction.evidence.front_clearance_m === 0),
    "a building enclosing the ray has no crossing edge but still blocks its start");
  assert.equal(JSON.stringify({ cams, site }), before);
});

test("building bounds preserve courtyard exclusion, its closed boundary and separate polygon parts", () => {
  const outer = [[-5, -60], [5, -60], [5, 60], [-5, 60]];
  const hole = [[-2, -10], [2, -10], [2, 10], [-2, 10]];
  const cases = [
    { id: "inside-hole", position: [0, 0], polygons: [[outer, hole]], north: 10, south: 10 },
    { id: "hole-boundary", position: [0, 10], polygons: [[outer, hole]], north: 0, south: 20 },
    { id: "second-polygon", position: [0, 0], polygons: [
      [[[100, 100], [102, 100], [102, 102], [100, 102]]],
      [[[-1, 10], [1, 10], [1, 12], [-1, 12]]],
    ], north: 10, south: 35 },
  ];
  for (const fixture of cases) {
    const cams = freezeDeep([camera(fixture.id, fixture.position)]);
    const site = freezeDeep({ roads: [road("north-south", [[0, -80], [0, 80]])],
      buildings: [{ id: "complex-building", polygons: fixture.polygons }] });
    const before = JSON.stringify({ cams, site });
    const result = deriveRoadDirections(cams, site).get(fixture.id);
    assert.deepEqual(result.evidence.source_building_ids, [], fixture.id);
    assert.deepEqual(result.evidence.anchor_building_ids, [], fixture.id);
    for (const [heading, expected] of [[0, fixture.north], [180, fixture.south]]) {
      const direction = result.directions.find((entry) => entry.heading_deg === heading);
      assert.equal(direction.evidence.front_clearance_m, expected, `${fixture.id}: ${heading}`);
    }
    assert.equal(JSON.stringify({ cams, site }), before);
  }
});

test("inclusive ray bounds preserve vertex, collinear edge and endpoint contact evidence", () => {
  const cases = [
    { id: "collinear-edge", ring: [[0, 10], [2, 10], [2, 12], [0, 12]], clearance: 10 },
    // 같은 t의 두 교차를 제거하지 않는다. 기존 닫힌 경계 판정의 꼭짓점 접촉도 보존한다.
    { id: "vertex-touch", ring: [[0, 10], [2, 12], [2, 8]], clearance: 10 },
    { id: "start-touch", ring: [[0, 0], [2, 0], [2, 10], [0, 10]], clearance: 0 },
    { id: "end-touch", ring: [[-1, 35], [1, 35], [1, 40], [-1, 40]], clearance: 35 },
    { id: "just-outside", ring: [[1e-8, 10], [2, 10], [2, 12], [1e-8, 12]], clearance: 35 },
  ];
  for (const fixture of cases) {
    const cams = freezeDeep([camera(fixture.id, [0, 0])]);
    const site = freezeDeep({ roads: [road("north-south", [[0, -80], [0, 80]])],
      buildings: [building("contact-building", fixture.ring)] });
    const before = JSON.stringify({ cams, site });
    const result = deriveRoadDirections(cams, site).get(fixture.id);
    const north = result.directions.find((direction) => direction.heading_deg === 0);
    assert.equal(north.evidence.front_check_m, 35, fixture.id);
    assert.equal(north.evidence.front_clearance_m, fixture.clearance, fixture.id);
    assert.equal(JSON.stringify({ cams, site }), before);
  }
});

test("invalid road and camera inputs fail without silently filling missing directions", () => {
  const validSite = { roads: [road("r", [[0, 0], [0, 40]])] };
  assert.throws(() => deriveRoadDirections(null, validSite), TypeError);
  assert.throws(() => deriveRoadDirections([], { roads: [] }), TypeError);
  assert.throws(() => deriveRoadDirections([camera("a", ["0", 0])], validSite), TypeError);
  assert.throws(() => deriveRoadDirections([camera("a", [0, 0]), camera("a", [0, 1])], validSite), TypeError);
  assert.throws(() => deriveRoadDirections([], { roads: [road("r", [[0, 0], [0, 0]])] }), TypeError);
  assert.throws(() => deriveRoadDirections([], { roads: [road("r", [[0, 0], [NaN, 1]])] }), TypeError);
});

test("uncomputable building bounds preserve existing errors and do not hide a valid polygon part", () => {
  const roads = [road("north-south", [[0, -80], [0, 80]])];
  const cams = [camera("invalid-building", [0, 0])];
  assert.throws(() => deriveRoadDirections(cams, { roads, buildings: [{ id: "missing-outer", polygons: [[]] }] }), TypeError);
  assert.throws(() => deriveRoadDirections(cams, { roads, buildings: [null] }), TypeError);
  assert.deepEqual(deriveRoadDirections([], { roads, buildings: [null] }), new Map());
  const polygons = [[[[NaN, 100], [102, 100], [102, 102], [100, 102]]],
    [[[-1, -1], [1, -1], [1, 1], [-1, 1]]]];
  const result = deriveRoadDirections(cams, { roads, buildings: [{ id: "valid-second-part", polygons }] }).get(cams[0].id);
  assert.deepEqual(result.evidence.source_building_ids, ["valid-second-part"]);
  assert.deepEqual(result.evidence.anchor_building_ids, ["valid-second-part"]);
});

const sitePath = new URL("../gis/generated/site.json", import.meta.url);
const camerasPath = new URL("./generated/cameras.json", import.meta.url);
const hasSnapshot = existsSync(sitePath) && existsSync(camerasPath);
const snapshotOptions = { skip: !hasSnapshot && "로컬 GIS/CCTV 생성 입력이 없어 실제 스냅샷 검사를 건너뜁니다." };
const loadSnapshot = () => ({
  site: JSON.parse(readFileSync(sitePath, "utf8")), cameras: JSON.parse(readFileSync(camerasPath, "utf8")).cameras,
});

test("local GIS snapshot keeps every outward branch of the grouped junction and excludes only its connector", snapshotOptions, () => {
  const { cameras, site } = loadSnapshot();
  const result = deriveRoadDirections(cameras, site);
  for (const [id, count] of [["gis-cctv-site-51", 2], ["gis-cctv-site-52", 4], ["gis-cctv-site-54", 3]]) {
    assert.equal(result.get(id).directions.length, count, id);
  }
  const first = result.get("gis-cctv-site-51");
  assert.equal(first.evidence.mode, "NEAREST_ROAD_PROJECTION");
  assert.ok(first.evidence.source_building_ids.length > 0);
  const fourth = result.get("gis-cctv-site-56");
  // Display numbers and millimeter rounding change when the GIS is regenerated.
  // Match the same source roads and require their actual shared northbound endpoint.
  const northRoad = site.roads.find((source) => source.source_id === "DM-193314-283654-JFYG");
  const continuation = site.roads.find((source) => source.source_id === "DM-193308-283672-JFYG");
  assert.ok(northRoad && continuation);
  assert.equal(northRoad.points.length, 2);
  assert.equal(continuation.points.length, 2);
  assert.deepEqual(northRoad.points.at(-1), continuation.points[0], "두 원천 도로는 같은 끝점에서 연결된다");
  assert.ok(northRoad.points[0][1] < northRoad.points.at(-1)[1]
    && continuation.points[0][1] < continuation.points.at(-1)[1], "기존 두 도로는 모두 북쪽으로 이어진다");
  const north = fourth.directions.find((direction) => direction.source_road_ids[0] === northRoad.id);
  assert.ok(north.source_road_ids.includes(northRoad.id));
  assert.ok(north.source_road_ids.includes(continuation.id));
  assert.equal(fourth.evidence.mode, "GROUPED_JUNCTION");
  assert.equal(fourth.evidence.grouped_node_count, 2);
  assert.ok(fourth.evidence.connector_length_m > 8 && fourth.evidence.connector_length_m < 8.3);
  assertCommonAnchor(fourth, site);
  const connector = site.roads.find((source) => source.id === fourth.evidence.connector_road_id);
  const groupEnds = [connector.points[0], connector.points.at(-1)].map((point) => JSON.stringify(point));
  const outgoing = site.roads.filter((source) => source.id !== connector.id)
    .flatMap((source) => [source.points[0], source.points.at(-1)]
      .filter((point) => groupEnds.includes(JSON.stringify(point))).map(() => source.id));
  assert.equal(fourth.directions.length, outgoing.length);
  assert.deepEqual(fourth.directions.map((direction) => direction.source_road_ids[0]).sort(), outgoing.sort());
  assert.deepEqual(fourth.evidence.excluded_road_ids, [connector.id]);
  assert.ok(fourth.directions.every((direction) => !direction.source_road_ids.includes(connector.id)));
  assert.match(fourth.evidence.exclusion_reason, /내부 연결도로만 제외/);
});

test("snapshot views share their displayed road anchor and preserve distinct north-first branch IDs", snapshotOptions, () => {
  const { cameras, site } = loadSnapshot();
  const result = deriveRoadDirections(cameras, site);
  const ids = new Set();
  for (const entry of result.values()) {
    assertCommonAnchor(entry, site);
    let lastSector = -1;
    for (const direction of entry.directions) {
      assert.ok(!ids.has(direction.id), "duplicate virtual camera ID");
      ids.add(direction.id);
      assert.ok(direction.id.startsWith(`${entry.site_id}:`));
      assert.ok(Number.isFinite(direction.heading_deg) && direction.heading_deg >= 0 && direction.heading_deg < 360);
      assert.ok(sector(direction.heading_deg) >= lastSector, "directions should begin at north and continue clockwise");
      lastSector = sector(direction.heading_deg);
      assert.ok(direction.position_reason.length > 0);
    }
  }
});

test("snapshot direction IDs survive source ordering changes while original coordinates and optics remain intact", snapshotOptions, () => {
  const { cameras, site } = loadSnapshot();
  const before = JSON.stringify({ cameras, site });
  freezeDeep(cameras);
  freezeDeep(site);
  const original = deriveRoadDirections(cameras, site);
  const reordered = deriveRoadDirections([...cameras].reverse(), {
    ...site, roads: [...site.roads].reverse().map((source) => ({ ...source, points: [...source.points].reverse() })),
  });
  for (const [id, entry] of original) {
    assert.deepEqual(entry.directions.map((direction) => direction.id), reordered.get(id).directions.map((direction) => direction.id));
  }
  assert.ok(JSON.stringify({ cameras, site }) === before, "source data changed");
  assert.ok(cameras.every((source) => ["height_m", "heading_deg", "tilt_deg", "horizontal_fov_deg"].every((key) => source[key] === null)));
});

test("snapshot front-ray evidence is measured from each unchanged common anchor", snapshotOptions, () => {
  const { cameras, site } = loadSnapshot();
  const result = deriveRoadDirections(cameras, site);
  const buildingsAt = (point) => site.buildings.filter((source) => source.polygons.some((polygon) =>
    pointInClosedPolygon(point, polygon[0]) && !polygon.slice(1).some((ring) => pointInClosedPolygon(point, ring))))
    .map((source) => source.id);
  for (const entry of result.values()) {
    assert.deepEqual(entry.evidence.anchor_building_ids, buildingsAt(entry.trial_position));
    for (const direction of entry.directions) {
      assert.deepEqual(direction.position, entry.trial_position);
      const { front_check_m: checked, front_clearance_m: clearance, target_position: target } = direction.evidence;
      assert.ok(Number.isFinite(clearance) && clearance >= 0 && clearance <= checked);
      assert.ok(checked > 0 && checked <= entry.evidence.review_parameters.front_check_m);
      const length = distance(direction.position, target);
      const pointAt = (meters) => direction.position.map((value, axis) => value
        + (target[axis] - value) * meters / length);
      // 5cm 간격의 독립 평면 표본으로 근거를 대조한다. 30m 가시성 보장을 요구하지 않는다.
      for (let meters = 0.025; meters < clearance - 1e-7; meters += 0.05) {
        assert.deepEqual(buildingsAt(pointAt(meters)), [], `${direction.id}: reported clear ray enters a building`);
      }
      if (clearance + 0.025 < checked) {
        assert.ok(buildingsAt(pointAt(clearance + 0.025)).length > 0,
          `${direction.id}: reported obstruction must occur on the ray from the anchor`);
      }
    }
  }
});
