import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { getRoadDisplayWidth, getRoadDisplayPoints, hasDisplayWidth } from "./road-width-review.js";
import { mergeGisExpansion } from "./expansion.js";
import { inspectGisCandidates } from "./objects.js";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const siteUrl = new URL("./generated/site.json", import.meta.url);
const expansionUrl = new URL("./generated/expansion.json", import.meta.url);
const localDataAvailable = existsSync(siteUrl) && existsSync(expansionUrl);
const targetWidths = new Map([
  ["DM-193450-283667-JFYG", 1.77], ["DM-193454-283710-367J", 2.20], ["DM-193453-283738-367J", 9.69],
]);
const sourceInputs = [
  { role: "roads", path: "data/processed/segments.geojson", key: "seg_uid", count: 1290 },
  { role: "buildings", path: "web/data/buildings.geojson", key: "BUL_MAN_NO", count: 5738 },
];
const localSourcesAvailable = localDataAvailable
  && sourceInputs.every(({ path }) => existsSync(new URL(`../../${path}`, import.meta.url)));

test("실제 1290개 도로 표시·중심선은 GIS 원본이며 GCTV14의 수동 폭·이동선을 적용하지 않는다", {
  skip: localDataAvailable ? false : "로컬 generated/site.json 또는 expansion.json이 없어 실제 자료 결합 검사를 건너뜀",
}, () => {
  const siteBytes = readFileSync(siteUrl), expansionBytes = readFileSync(expansionUrl);
  const base = JSON.parse(siteBytes.toString("utf8")), extension = JSON.parse(expansionBytes.toString("utf8"));
  const before = structuredClone({ base, extension });
  const merged = mergeGisExpansion(base, extension, digest(siteBytes));
  const originals = new Map([...extension.roads, ...base.roads.filter((road) => road.selected)].map((road) => [road.id, road]));
  assert.equal(merged.roads.length, 1290);
  for (const road of merged.roads) {
    const original = originals.get(road.id);
    assert.ok(original, `원본 없는 도로 ${road.id}`);
    assert.deepEqual(road.points, original.points, `원본 중심선 변경 ${road.source_id}`);
    assert.deepEqual(road.width_display, original.width_display, `원본 폭·면 변경 ${road.source_id}`);
    assert.deepEqual(road.source_properties, original.source_properties, `원본 속성 변경 ${road.source_id}`);
    assert.equal(getRoadDisplayPoints(road), road.points);
    assert.equal(getRoadDisplayWidth(road), road.width_display);
    assert.equal(Object.hasOwn(road, "width_review"), false);
    assert.equal(Object.hasOwn(road, "junction_display"), false);
  }
  for (const [id, width] of targetWidths) {
    const road = merged.roads.find((item) => item.source_id === id);
    assert.ok(road, id);
    assert.equal(getRoadDisplayWidth(road).width_m, width, `${id} 원본 GIS 폭`);
  }
  assert.ok(merged.warnings.every((warning) => !warning.includes("도로 표시 시험 보정")));
  assert.doesNotThrow(() => inspectGisCandidates(merged));
  assert.deepEqual({ base, extension }, before);
  assert.equal(digest(readFileSync(siteUrl)), digest(siteBytes));
  assert.equal(digest(readFileSync(expansionUrl)), digest(expansionBytes));
});

test("전체 GIS 병합은 원천 도로·건물의 ID·속성·출처 해시를 일대일 보존하며 폭 결측을 채우지 않는다", {
  skip: localSourcesAvailable ? false : "로컬 GIS 원천 또는 장면 자료가 없어 전체 원천 대응 검사를 건너뜀",
}, () => {
  const siteBytes = readFileSync(siteUrl), expansionBytes = readFileSync(expansionUrl);
  const extension = JSON.parse(expansionBytes.toString("utf8"));
  const merged = mergeGisExpansion(JSON.parse(siteBytes.toString("utf8")), extension, digest(siteBytes));
  assert.equal(extension.selection.selection_mode, "all_available_gis");
  const watched = new Map([[siteUrl, digest(siteBytes)], [expansionUrl, digest(expansionBytes)]]);
  for (const { role, path, key, count } of sourceInputs) {
    const url = new URL(`../../${path}`, import.meta.url), bytes = readFileSync(url);
    watched.set(url, digest(bytes));
    const raw = JSON.parse(bytes.toString("utf8"));
    const originals = new Map(raw.features.map((feature) => [feature.properties[key], feature.properties]));
    const rows = merged[role], actualIds = new Set(rows.map((item) => item.source_id));
    if (count !== undefined) assert.equal(raw.features.length, count, `${role} 원천 개수`);
    assert.equal(originals.size, raw.features.length, `${role} 원천 ID 유일성`);
    assert.equal(rows.length, raw.features.length, `${role} 전체 원천 포함`);
    assert.equal(actualIds.size, rows.length, `${role} 병합 source_id 유일성`);
    assert.equal(new Set(rows.map((item) => item.id)).size, rows.length, `${role} 병합 ID 유일성`);
    assert.deepEqual(actualIds, new Set(originals.keys()), `${role} 누락·추가 원천 ID 없음`);
    for (const item of rows) {
      assert.deepEqual(item.source_properties, originals.get(item.source_id), `${role} ${item.id} 원본 속성 보존`);
      assert.equal(item.source_path, path, `${role} ${item.id} 출처 경로`);
    }
    const source = merged.sources.find((item) => item.role === role);
    assert.equal(source.path, path);
    assert.equal(source.sha256, digest(bytes));
    assert.equal(source.bytes, bytes.length);
    const extent = extension.selection.full_source_extents.find((item) => item.role === role);
    assert.equal(extent.path, path);
    assert.equal(extent.sha256, digest(bytes));
    assert.equal(extent.feature_count, raw.features.length);
  }
  const missingWidths = merged.roads.filter((road) => road.source_properties.width_min_m === null);
  assert.equal(missingWidths.length, 22);
  assert.ok(missingWidths.some((road) => road.source_id === "DM-193321-283644-JFYG"));
  for (const road of missingWidths) {
    assert.equal(road.width_display.status, "MISSING_WIDTH");
    assert.equal(road.width_display.width_m, null);
    assert.deepEqual(road.width_display.polygons, []);
    assert.equal(road.width_review, undefined);
  }
  for (const [url, before] of watched) assert.equal(digest(readFileSync(url)), before, `${url.pathname} 파일 불변`);
});

test("표시 getter는 옛 수동 보정이 섞여도 원본 GIS 선·면만 선택하며 결측 폭을 채우지 않는다", () => {
  const road = { points: [[0, 0], [0, 10]],
    width_display: { status: "GIS_DERIVED_MIN_WIDTH", width_m: 2, polygons: [[[[-1, 0], [1, 0], [1, 10], [-1, 10]]]] },
    width_review: { status: "USER_MAP_WIDTH_ESTIMATE", width_m: 9.75,
      display_points: [[4, 0], [4, 10]], polygons: [[[[-1, 0], [9, 0], [9, 10], [-1, 10]]]] } };
  const before = structuredClone(road);
  assert.equal(getRoadDisplayWidth(road), road.width_display);
  assert.equal(getRoadDisplayPoints(road), road.points);
  assert.equal(hasDisplayWidth(road.width_display), true);
  assert.deepEqual(road, before);
  for (const status of [undefined, "MISSING_WIDTH", "INVALID_WIDTH", "MISSING_SOURCE",
    "USER_MAP_WIDTH_ESTIMATE", "GIS_WIDTH_CONNECTION_REVIEW", "unrecognized"]) {
    assert.equal(hasDisplayWidth(status === undefined ? undefined : { status }), false);
  }
  road.width_display = { status: "MISSING_WIDTH", width_m: null, polygons: [] };
  assert.equal(getRoadDisplayWidth(road).width_m, null);
  assert.equal(hasDisplayWidth(getRoadDisplayWidth(road)), false);
});
