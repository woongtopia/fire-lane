import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { pointInClosedPolygon } from "../core/geometry.js";
import { groundToWorldXYZ, worldToGround } from "../view/ground-frame.js";
import { mergeGisExpansion } from "../gis/expansion.js";
import { createPlaceSearchIndex, normalizePlaceQuery, searchPlaces } from "./place-search.js";

// 합성 좌표는 검색 순위·자료 검사·표시용 대표점의 회귀용이며 실제 장소가 아니다.
const square = (e, n, side) => [[e, n], [e + side, n], [e + side, n + side], [e, n + side], [e, n]];
const building = (id, name, ring = square(10, 20, 10)) => ({
  id: `building:${id}`, source_id: id, name, source_path: "web/data/buildings.geojson",
  source_feature_index: id, source_properties: { BULD_NM: name }, height_m: 9.9, polygons: [[ring]],
});
const place = (index, label, point = [12, 23], buildingSourceId = null) => ({
  id: `poi-record:${index}`, label, point, address: "동구 테스트로 10",
  source_path: "web/data/poi.geojson", source_feature_index: index, source_lonlat: [126.92, 35.14],
  building_source_id: buildingSourceId,
  building_match_reason: buildingSourceId === null ? "no_containing_building" : "unique_containment",
});
function fixture() {
  const site = {
    frame: { source_crs: "EPSG:4326", metric_crs: "EPSG:5186", origin: [193319, 283487],
      units: "m", ground_axes: ["east", "north"], height_axis: "up", coordinate_quantization_m: 0.001 },
    sources: ["buildings", "poi"].map((role, i) => ({ role, path: `web/data/${role}.geojson`, sha256: String(i + 1).repeat(64) })),
    bounds: [-100, -100, 100, 100], buildings: [building(1, "광주중앙도서관"), building(2, null)],
    landmarks: [{ id: "photo:1", label: "사진 후보 이름", point: [1, 1] }],
  };
  return { site, bundle: { version: 1, frame: structuredClone(site.frame), sources: structuredClone(site.sources),
    places: [place(0, "골목카페", [12, 23], 2)] } };
}
const inFootprint = (p, polygons) => polygons.some((rings) => pointInClosedPolygon(p, rings[0])
  && !rings.slice(1).some((hole) => pointInClosedPolygon(p, hole)));

test("건물명·POI를 분리하고 POI 원위치/표시 높이/화면 좌표를 보존한다", () => {
  const { site, bundle } = fixture(), before = structuredClone({ site, bundle });
  site.buildings[1].height_m = 23.1;
  before.site.buildings[1].height_m = 23.1;
  const index = createPlaceSearchIndex(site, bundle);
  assert.equal(index.length, 2);
  const library = index.find((entry) => entry.kind === "building"), cafe = index.find((entry) => entry.kind === "poi");
  assert.deepEqual(library.point, [15, 25]);
  assert.deepEqual(cafe.point, [12, 23]);
  assert.equal(cafe.height_m, 23.1);
  assert.equal(cafe.building_status, "IN_SITE");
  assert.deepEqual(cafe.points, site.buildings[1].polygons[0][0]);
  const world = groundToWorldXYZ(cafe.point, cafe.height_m);
  assert.deepEqual(world, [12, 23.1, -23]);
  assert.deepEqual(worldToGround(world[0], world[2]), cafe.point);
  assert.deepEqual({ site, bundle }, before);
  cafe.point[0] = 999;
  cafe.points[0][0] = 999;
  cafe.source_lonlat[0] = 999;
  library.point[0] = 999;
  assert.deepEqual({ site, bundle }, before, "검색 결과를 변경해도 원본 GIS를 바꾸지 않는다");
});

test("무명 건물·사진 후보명·임시 landmark 이름을 만들거나 검색하지 않는다", () => {
  const { site, bundle } = fixture();
  assert.deepEqual(createPlaceSearchIndex(site, bundle).map((entry) => entry.id).sort(), ["building:1", "poi-record:0"]);
  assert.deepEqual(searchPlaces(createPlaceSearchIndex(site, bundle), "사진"), []);
  site.buildings[1].name = "마음대로 붙인 이름";
  assert.throws(() => createPlaceSearchIndex(site, bundle), /원본 GIS 건물명/);
});

test("오목한 건물과 중정 건물은 빈 공간이 아닌 외곽 내부에 표시한다", () => {
  for (const rings of [
    [[[0, 0], [10, 0], [10, 2], [2, 2], [2, 10], [0, 10], [0, 0]]],
    [square(0, 0, 12), square(2, 2, 8)],
  ]) {
    const { site, bundle } = fixture();
    site.buildings[0].polygons = [rings];
    const entry = createPlaceSearchIndex(site, bundle).find((item) => item.kind === "building");
    assert.ok(inFootprint(entry.point, [rings]), JSON.stringify(entry.point));
    assert.deepEqual(entry.points, rings[0]);
  }
});

test("여러 외곽인 건물은 가장 큰 부분에 이름을 놓고 전체 외곽을 화면 맞춤에 제공한다", () => {
  const { site, bundle } = fixture();
  site.buildings[0].polygons = [[square(0, 0, 2)], [square(30, 40, 10)]];
  const first = createPlaceSearchIndex(site, bundle).find((item) => item.kind === "building");
  assert.deepEqual(first.point, [35, 45]);
  assert.equal(first.points.length, 10);
  site.buildings[0].polygons.reverse();
  assert.deepEqual(createPlaceSearchIndex(site, bundle).find((item) => item.kind === "building").point, first.point);
});

test("이름 완전 일치를 부분 이름과 주소보다 우선하고 중복 후보를 안정적으로 보존한다", () => {
  const { site, bundle } = fixture();
  site.buildings.push(building(3, "광주중앙도서관"), building(4, "광주중앙도서관별관"));
  bundle.places.push(place(1, "광주중앙도서관"), { ...place(2, "다른 장소"), address: "광주중앙도서관 앞" });
  const index = createPlaceSearchIndex(site, bundle);
  const expected = ["building:1", "building:3", "poi-record:1", "building:4", "poi-record:2"];
  assert.deepEqual(searchPlaces(index, "  광주 중앙 도서관  ").map((entry) => entry.id), expected);
  assert.deepEqual(searchPlaces([...index].reverse(), "광주중앙도서관").map((entry) => entry.id), expected);
  site.buildings.reverse();
  bundle.places.reverse();
  assert.deepEqual(searchPlaces(createPlaceSearchIndex(site, bundle), "광주중앙도서관").map((entry) => entry.id), expected);
  assert.equal(normalizePlaceQuery("  ＡＬＣＣ\t센터 "), "alcc센터");
  assert.deepEqual(searchPlaces(index, " \n "), []);
  assert.deepEqual(searchPlaces(index, "검색에없는곳"), []);
  assert.equal(searchPlaces(index, "테스트로10")[0].id, "poi-record:0");
});

test("연결 건물이 장면에 없거나 범위 밖이어도 원본 POI를 지우거나 다른 위치로 옮기지 않는다", () => {
  const { site, bundle } = fixture();
  bundle.places.push(place(1, "장면 밖 가게", [150, -200], 999), place(2, "연결 없는 가게", [-20, -30]));
  const index = createPlaceSearchIndex(site, bundle), missing = searchPlaces(index, "장면 밖 가게")[0];
  assert.equal(missing.location_status, "OUTSIDE_SITE_BOUNDS");
  assert.equal(missing.building_status, "NOT_IN_SITE");
  assert.equal(missing.building_match_reason, "unique_containment");
  assert.deepEqual(missing.point, [150, -200]);
  assert.deepEqual(missing.points, [[150, -200]]);
  assert.equal(missing.height_m, 0);
  assert.equal(searchPlaces(index, "연결 없는 가게")[0].building_status, "UNMATCHED");
});

test("기준점·축·미터 단위·원본 해시가 다르면 그럴듯한 좌표여도 명시적으로 거부한다", () => {
  const changes = [
    ({ bundle }) => { bundle.frame.origin[0] += 1; },
    ({ bundle }) => { bundle.frame.ground_axes.reverse(); },
    ({ bundle }) => { bundle.frame.units = "degrees"; },
    ({ bundle }) => { bundle.sources[0].sha256 = "e".repeat(64); },
    ({ bundle }) => { bundle.sources[1].path = "other/poi.geojson"; },
    ({ bundle }) => { bundle.sources.pop(); },
    ({ bundle }) => { bundle.sources.push(bundle.sources[0]); },
    ({ bundle }) => { bundle.version = 2; },
    ({ site, bundle }) => { site.frame.units = bundle.frame.units = "degrees"; },
  ];
  for (const change of changes) {
    const data = fixture();
    change(data);
    assert.throws(() => createPlaceSearchIndex(data.site, data.bundle), /장소 검색 자료 오류/);
  }
  const { site, bundle } = fixture();
  bundle.frame = Object.fromEntries(Object.entries(bundle.frame).reverse());
  bundle.sources.reverse();
  assert.equal(createPlaceSearchIndex(site, bundle).length, 2, "JSON 속성/출처 나열 순서는 좌표계를 바꾸지 않는다");
});

test("POI의 깨진 좌표·출처·번호·중복과 건물의 빈 기하를 거부한다", () => {
  const changes = [
    ({ bundle }) => { bundle.places[0].point[0] = Infinity; },
    ({ bundle }) => { bundle.places[0].source_lonlat = [126.9, 200]; },
    ({ bundle }) => { bundle.places[0].id = "poi-record:99"; },
    ({ bundle }) => { bundle.places[0].source_path = "invented.geojson"; },
    ({ bundle }) => { bundle.places[0].building_source_id = undefined; },
    ({ bundle }) => { bundle.places.push(bundle.places[0]); },
    ({ site }) => { site.buildings[0].polygons = []; },
    ({ site }) => { site.buildings[0].polygons = [[[[0, 0], [1, 0], [2, 0]]]]; },
    ({ site }) => { site.buildings[0].height_m = -1; },
    ({ site }) => { site.buildings.push(site.buildings[0]); },
  ];
  for (const change of changes) {
    const data = fixture();
    change(data);
    assert.throws(() => createPlaceSearchIndex(data.site, data.bundle), /장소 검색 자료 오류/);
  }
});

const generated = (name) => new URL(`../gis/generated/${name}.json`, import.meta.url);
const actualFiles = ["site", "expansion", "places"].map(generated);
test("실제 GIS 전체 이름·POI 원본 위치와 도서관/초등학교 사용자 높이가 검색에도 동일하다", {
  skip: actualFiles.every(existsSync) ? false : "로컬 generated/site·expansion·places 자료가 없어 실제 자료 결합 검사를 건너뜀",
}, () => {
  const bytes = readFileSync(actualFiles[0]);
  const base = JSON.parse(bytes.toString("utf8")), expansion = JSON.parse(readFileSync(actualFiles[1], "utf8"));
  const bundle = JSON.parse(readFileSync(actualFiles[2], "utf8"));
  const site = mergeGisExpansion(base, expansion, createHash("sha256").update(bytes).digest("hex"));
  const index = createPlaceSearchIndex(site, bundle);
  const sourcePoi = JSON.parse(readFileSync(new URL("../../web/data/poi.geojson", import.meta.url), "utf8"));
  const byId = new Map(index.map((entry) => [entry.id, entry]));
  assert.equal(index.filter((entry) => entry.kind === "building").length, site.buildings.filter((item) => item.name?.trim()).length);
  assert.equal(index.filter((entry) => entry.kind === "poi").length, bundle.places.length);
  for (const item of site.buildings.filter((candidate) => candidate.name?.trim())) {
    const entry = byId.get(item.id);
    assert.equal(entry.label, item.source_properties.BULD_NM.trim());
    assert.ok(inFootprint(entry.point, item.polygons), `건물 밖 대표점 ${item.id}`);
    assert.equal(entry.height_m, item.height_m);
  }
  for (const item of bundle.places) {
    const entry = byId.get(item.id), source = sourcePoi.features[item.source_feature_index];
    assert.equal(entry.label, source.properties.name.trim());
    assert.equal(entry.address, source.properties.addr.trim());
    assert.deepEqual(entry.source_lonlat, source.geometry.coordinates);
    assert.deepEqual(entry.point, item.point, `POI를 중심점으로 옮김 ${item.id}`);
  }
  for (const [sourceId, expectedHeight] of [[5113, 23.1], [23871, 9.9]]) {
    const item = site.buildings.find((candidate) => candidate.source_id === sourceId);
    const entry = byId.get(item.id);
    assert.equal(entry.height_m, expectedHeight);
    assert.ok(searchPlaces(index, item.name).some((candidate) => candidate.id === item.id));
  }
  // 기존 GIS landmark와도 같은 국소 좌표계인지 고정 실자료 좌표로 확인한다.
  assert.deepEqual(byId.get("poi-record:1949").point, [-17.845, -29.001]);
  assert.deepEqual(byId.get("poi-record:623").point, [2.165, 168.02]);
});
