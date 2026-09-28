// 합성 기하 검사와 로컬 GIS 스냅샷 검사를 구분한다. 현장 촬영 성능 검사가 아니다.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { deriveRoadDirections } from "./road-directions.js";

const road = (id, points, name = "시험 도로") => ({ id, points, name, selected: false, width_display: { width_m: 4 } });
const camera = (id, position) => ({ id, position, height_m: null, heading_deg: null, tilt_deg: null, horizontal_fov_deg: null });
const building = (id, ring) => ({ id, polygons: [[ring]] });
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const directionAngle = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
const sector = (heading) => Math.floor((heading + 45) / 90) % 4;
const freezeDeep = (value) => {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freezeDeep);
    Object.freeze(value);
  }
  return value;
};
function distanceToRoad(point, source) {
  return Math.min(...source.points.slice(1).map((b, i) => {
    const a = source.points[i], dx = b[0] - a[0], dy = b[1] - a[1];
    const scale = dx * dx + dy * dy;
    if (!scale) return distance(point, a);
    const t = Math.max(0, Math.min(1, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / scale));
    return distance(point, [a[0] + dx * t, a[1] + dy * t]);
  }));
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
  assert.ok(JSON.stringify({ cams, site }) === before, "source data changed");
});

test("the nearest real shared endpoint supplies all context road directions", () => {
  const cams = [camera("synthetic-crossroads", [2, 1])];
  const site = { roads: [
    road("north", [[0, 0], [0, 40]]), road("east", [[0, 0], [40, 0]]),
    road("south", [[0, -40], [0, 0]]), road("west", [[-40, 0], [0, 0]]),
  ], buildings: [] };
  const result = deriveRoadDirections(cams, site).get(cams[0].id);
  assert.equal(result.evidence.mode, "NEAREST_JUNCTION");
  assert.deepEqual(result.directions.map((direction) => direction.heading_deg), [0, 90, 180, 270]);
  assert.equal(result.directions.length, 4);
  assert.ok(site.roads.every((source) => source.selected === false));
});

test("lines crossing without shared GIS endpoints do not invent a junction", () => {
  const cams = [camera("unconnected-crossing", [1, 2])];
  const site = { roads: [road("horizontal", [[-40, 0], [40, 0]]), road("vertical", [[0, -40], [0, 40]])] };
  const result = deriveRoadDirections(cams, site).get(cams[0].id);
  assert.equal(result.evidence.mode, "NEAREST_ROAD_PROJECTION");
  assert.equal(result.directions.length, 2);
});

test("a bent road can move its virtual entry to keep the front ray out of a building", () => {
  const cams = [camera("bent-entry", [0, 0])];
  const site = { roads: [
    road("bent-north", [[0, 0], [4, 4], [4, 45]]),
    road("south", [[0, -40], [0, 0]]), road("west", [[-40, 0], [0, 0]]),
  ], buildings: [building("beside-bend", [[4.5, 8], [10, 8], [10, 40], [4.5, 40]])] };
  const result = deriveRoadDirections(cams, site).get(cams[0].id);
  const north = result.directions.find((direction) => direction.source_road_ids.includes("bent-north"));
  assert.deepEqual(north.position, [4, 4]);
  assert.equal(north.heading_deg, 0);
  assert.equal(north.evidence.position_override, true);
  assert.equal(north.evidence.front_clearance_m, north.evidence.front_check_m);
  assert.deepEqual(result.trial_position, [0, 0]);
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

const sitePath = new URL("../gis/generated/site.json", import.meta.url);
const camerasPath = new URL("./generated/cameras.json", import.meta.url);
const hasSnapshot = existsSync(sitePath) && existsSync(camerasPath);
const snapshotOptions = { skip: !hasSnapshot && "로컬 GIS/CCTV 생성 입력이 없어 실제 스냅샷 검사를 건너뜁니다." };
const loadSnapshot = () => ({
  site: JSON.parse(readFileSync(sitePath, "utf8")), cameras: JSON.parse(readFileSync(camerasPath, "utf8")).cameras,
});

test("local GIS snapshot yields 2/4/3/4 directions and includes the main north road", snapshotOptions, () => {
  const { cameras, site } = loadSnapshot();
  const result = deriveRoadDirections(cameras, site);
  for (const [id, count] of [["gis-cctv-site-51", 2], ["gis-cctv-site-52", 4], ["gis-cctv-site-54", 3], ["gis-cctv-site-56", 4]]) {
    assert.equal(result.get(id).directions.length, count, id);
  }
  const first = result.get("gis-cctv-site-51");
  assert.equal(first.evidence.mode, "NEAREST_ROAD_PROJECTION");
  assert.ok(first.evidence.source_building_ids.length > 0);
  const fourth = result.get("gis-cctv-site-56");
  const roadIds = (segId) => site.roads.find((source) => source.seg_id === segId).id;
  const north = fourth.directions.find((direction) => sector(direction.heading_deg) === 0);
  assert.ok(north.source_road_ids.includes(roadIds("DM02470")));
  assert.ok(north.source_road_ids.includes(roadIds("DM03261")));
  assert.equal(fourth.evidence.mode, "GROUPED_JUNCTION");
  assert.equal(fourth.evidence.grouped_node_count, 2);
  assert.ok(fourth.evidence.connector_length_m > 8 && fourth.evidence.connector_length_m < 8.3);
  assert.ok(north.evidence.position_override);
  for (const id of [roadIds("DM02472"), roadIds("DM02474")]) {
    assert.ok(fourth.evidence.excluded_road_ids.includes(id));
    assert.ok(fourth.directions.every((direction) => !direction.source_road_ids.includes(id)));
  }
});

test("snapshot virtual positions lie on source roads and headings are distinct and north-first", snapshotOptions, () => {
  const { cameras, site } = loadSnapshot();
  const result = deriveRoadDirections(cameras, site);
  const ids = new Set();
  for (const entry of result.values()) {
    assert.ok(site.roads.some((source) => distanceToRoad(entry.trial_position, source) < 1e-7), entry.site_id);
    let lastSector = -1;
    for (const direction of entry.directions) {
      assert.ok(!ids.has(direction.id), "duplicate virtual camera ID");
      ids.add(direction.id);
      assert.ok(direction.id.startsWith(`${entry.site_id}:`));
      assert.ok(Number.isFinite(direction.heading_deg) && direction.heading_deg >= 0 && direction.heading_deg < 360);
      assert.ok(sector(direction.heading_deg) >= lastSector, "directions should begin at north and continue clockwise");
      lastSector = sector(direction.heading_deg);
      const sources = site.roads.filter((source) => direction.source_road_ids.includes(source.id));
      assert.ok(sources.some((source) => distanceToRoad(direction.position, source) < 1e-7), direction.id);
      assert.ok(direction.position_reason.length > 0);
    }
    for (let i = 0; i < entry.directions.length; i++) for (let j = i + 1; j < entry.directions.length; j++) {
      assert.ok(directionAngle(entry.directions[i].heading_deg, entry.directions[j].heading_deg) > 1, "duplicate heading");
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

test("snapshot camera 1 and camera 4 front center rays follow their GIS road-width corridors for 30m", snapshotOptions, () => {
  const { cameras, site } = loadSnapshot();
  const result = deriveRoadDirections(cameras, site);
  for (const id of ["gis-cctv-site-51", "gis-cctv-site-56"]) for (const direction of result.get(id).directions) {
    const heading = direction.heading_deg * Math.PI / 180;
    const roads = site.roads.filter((source) => direction.source_road_ids.includes(source.id));
    // 0.5m 간격의 평면 기하 회귀다. 실측 도로 경계·촬영 가능 범위로 해석하지 않는다.
    for (let meters = 0; meters <= 30; meters += 0.5) {
      const point = [direction.position[0] + Math.sin(heading) * meters, direction.position[1] + Math.cos(heading) * meters];
      assert.ok(roads.some((source) => distanceToRoad(point, source) <= source.width_display.width_m / 2 + 1e-7),
        `${id} ${direction.label}: front ray leaves the GIS road-width corridor at ${meters}m`);
    }
    assert.ok(direction.evidence.front_clearance_m >= 30, `${id} ${direction.label}: building outline intersects the front ray`);
  }
});
