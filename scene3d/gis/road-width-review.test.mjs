import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { ROAD_WIDTH_REVIEW } from "../data/gctv14-road-width-review.generated.js";
import { applyRoadWidthReview, getRoadDisplayWidth, getRoadDisplayPoints,
  hasDisplayWidth, REVIEW_WIDTH_STATUS, CONNECTION_REVIEW_STATUS } from "./road-width-review.js";
import { mergeGisExpansion } from "./expansion.js";
import { inspectGisCandidates } from "./objects.js";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const siteUrl = new URL("./generated/site.json", import.meta.url);
const expansionUrl = new URL("./generated/expansion.json", import.meta.url);
const manifestUrl = new URL("../data/gctv14-road-width-review.json", import.meta.url);
const localDataAvailable = existsSync(siteUrl) && existsSync(expansionUrl);
// seg_id는 파이프라인 재생성 때 이동하는 행 번호다. 같은 원천 도로의 최신 표시명을 사용한다.
const targetSourceIds = ["DM-193450-283667-JFYG", "DM-193454-283710-367J"];
const targetSegments = targetSourceIds.map((id) => ROAD_WIDTH_REVIEW.roads.find((road) => road.source_id === id).seg_id).sort();
const connectionSegment = ROAD_WIDTH_REVIEW.roads.find((road) => road.source_id === "DM-193453-283738-367J").seg_id;
const sourceInputs = [
  { role: "roads", path: "data/processed/segments.geojson", key: "seg_uid" },
  { role: "buildings", path: "web/data/buildings.geojson", key: "BUL_MAN_NO", count: 5738 },
];
const localSourcesAvailable = localDataAvailable
  && sourceInputs.every(({ path }) => existsSync(new URL(`../../${path}`, import.meta.url)));

// 정본 검토 자료를 복사한 합성 장면: 런타임 가드·도형 검증용이며 독립 현장 측정 자료가 아니다.
function fixture() {
  const review = structuredClone(ROAD_WIDTH_REVIEW);
  const roads = review.roads.map((item) => ({
    id: item.id, source_id: item.source_id, source_path: item.source_path, seg_id: item.seg_id,
    points: structuredClone(item.expected_points), width_display: structuredClone(item.expected_width_display),
    selected: false, source_properties: { fixture_only: true },
  }));
  return { review, data: { kind: "REAL_GIS_REVIEW", frame: structuredClone(review.frame),
    roads, buildings: [], landmarks: [], bounds: [0, 0, 0, 0] } };
}

function adjustedFixture() {
  const { data, review } = fixture();
  data.roads = applyRoadWidthReview(data.roads, data.frame, review);
  return { data, review };
}

test("실제 확장 결합은 두 도로만 9.75m로 넓히고 북쪽 연결 도로의 GIS 9.69m 폭과 모든 원본 자료를 보존한다", {
  skip: localDataAvailable ? false : "로컬 generated/site.json 또는 expansion.json이 없어 실제 자료 결합 검사를 건너뜀",
}, () => {
  const siteBytes = readFileSync(siteUrl), expansionBytes = readFileSync(expansionUrl);
  const base = JSON.parse(siteBytes.toString("utf8")), extension = JSON.parse(expansionBytes.toString("utf8"));
  const before = structuredClone({ base, extension });
  const merged = mergeGisExpansion(base, extension, digest(siteBytes));
  const originals = new Map([...base.roads, ...extension.roads].map((road) => [road.id, road]));
  const adjusted = merged.roads.filter((road) => road.width_review);
  assert.deepEqual(adjusted.map((road) => road.seg_id).sort(), [...targetSegments, connectionSegment]);
  assert.equal(adjusted.filter((road) => road.width_review.status === REVIEW_WIDTH_STATUS).length, 2);
  assert.equal(adjusted.filter((road) => road.width_review.status === CONNECTION_REVIEW_STATUS).length, 1);
  for (const road of merged.roads) {
    const original = originals.get(road.id);
    assert.ok(original, `원본 없는 도로 ${road.id}`);
    assert.deepEqual(road.points, original.points, `원본 중심선 변경 ${road.seg_id}`);
    assert.deepEqual(road.width_display, original.width_display, `원본 폭 변경 ${road.seg_id}`);
    assert.deepEqual(road.source_properties, original.source_properties, `원본 속성 변경 ${road.seg_id}`);
    if (targetSegments.includes(road.seg_id)) {
      assert.equal(getRoadDisplayWidth(road).width_m, 9.75);
      assert.equal(road.width_review.status, REVIEW_WIDTH_STATUS);
      assert.equal(road.width_review.width_basis, "USER_MAP_RANGE_MIDPOINT");
      assert.equal(road.width_review.field_verified, false);
      assert.deepEqual(road.width_review.evidence.range_m, [9.5, 10]);
      assert.equal(road.width_review.evidence.sample_count, 3);
      assert.notDeepEqual(getRoadDisplayPoints(road), road.points);
    } else if (road.seg_id !== connectionSegment) assert.equal(road.width_review, undefined);
  }
  const northRoad = merged.roads.find((road) => road.seg_id === connectionSegment);
  assert.ok(northRoad);
  assert.equal(northRoad.source_id, "DM-193453-283738-367J");
  assert.equal(getRoadDisplayWidth(northRoad).width_m, 9.69);
  assert.equal(northRoad.width_review.width_m, northRoad.width_display.width_m);
  assert.equal(northRoad.width_review.status, CONNECTION_REVIEW_STATUS);
  assert.equal(northRoad.width_review.width_basis, "GIS_MIN_WIDTH_RETAINED");
  assert.equal(northRoad.width_review.source, northRoad.width_display.source);
  assert.equal(northRoad.width_review.source_field, "width_min_m");
  assert.equal(northRoad.width_review.evidence.method, "USER_REQUESTED_CONNECTION");
  assert.equal(northRoad.width_review.evidence.range_m, null);
  assert.equal(northRoad.width_review.evidence.sample_count, null);
  assert.equal(northRoad.width_review.field_verified, false);
  assert.equal(merged.roads.length, extension.selection.full_source_extents.find((source) => source.role === "roads").feature_count);
  assert.doesNotThrow(() => inspectGisCandidates(merged));
  assert.deepEqual({ base, extension }, before);
  assert.equal(digest(readFileSync(siteUrl)), digest(siteBytes));
  assert.equal(digest(readFileSync(expansionUrl)), digest(expansionBytes));
  assert.equal(ROAD_WIDTH_REVIEW.source_manifest_sha256, digest(readFileSync(manifestUrl)));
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

test("남쪽 두 표시 도로와 북쪽 연결 도로의 끝점은 공유하고 북쪽 원래 끝점은 유지한다", () => {
  const { data } = adjustedFixture();
  const first = data.roads.find((road) => road.source_id === targetSourceIds[0]);
  const second = data.roads.find((road) => road.source_id === targetSourceIds[1]);
  const north = data.roads.find((road) => road.seg_id === connectionSegment);
  assert.ok(first && second && north);
  assert.deepEqual(getRoadDisplayPoints(second)[0], getRoadDisplayPoints(first).at(-1));
  assert.deepEqual(getRoadDisplayPoints(north)[0], getRoadDisplayPoints(second).at(-1));
  assert.deepEqual(getRoadDisplayPoints(north).at(-1), north.points.at(-1));
  assert.notDeepEqual(getRoadDisplayPoints(north)[0], north.points[0]);
  assert.ok(hasDisplayWidth(north.width_review));
  assert.equal(getRoadDisplayWidth(north), north.width_review);
  assert.doesNotThrow(() => inspectGisCandidates(data));
});

test("표시 getter는 검토 선·면을 사용하고 근거와 도형은 정본과 분리된 복사본이다", () => {
  const { data, review } = fixture(), before = structuredClone({ data, review });
  assert.equal(getRoadDisplayWidth(data.roads[0]), data.roads[0].width_display);
  assert.equal(getRoadDisplayPoints(data.roads[0]), data.roads[0].points);
  const roads = applyRoadWidthReview(data.roads, data.frame, review);
  assert.equal(getRoadDisplayWidth(roads[0]), roads[0].width_review);
  assert.equal(getRoadDisplayPoints(roads[0]), roads[0].width_review.display_points);
  assert.ok(hasDisplayWidth(roads[0].width_review));
  assert.ok(hasDisplayWidth(roads[0].width_display));
  for (const status of [undefined, "MISSING_WIDTH", "INVALID_WIDTH", "MISSING_SOURCE", "unrecognized"]) {
    assert.equal(hasDisplayWidth(status === undefined ? undefined : { status }), false);
  }
  assert.deepEqual(applyRoadWidthReview(roads, data.frame, review), roads);
  roads[0].width_review.evidence.range_m[0] = 999;
  roads[0].width_review.polygons[0][0][0][0] += 999;
  roads[0].width_review.display_points[0][0] += 999;
  assert.deepEqual({ data, review }, before);
});

test("검토 면·표시 중심선까지 실제 외곽 계산과 유한 좌표 검증에 포함한다", () => {
  const { data } = adjustedFixture();
  const result = inspectGisCandidates(data);
  const expectedPoints = data.roads.flatMap((road) => [
    ...road.points, ...road.width_display.polygons.flat(2),
    ...road.width_review.display_points, ...road.width_review.polygons.flat(2),
  ]);
  const expectedBounds = expectedPoints.reduce((b, [e, n]) => [Math.min(b[0], e), Math.min(b[1], n),
    Math.max(b[2], e), Math.max(b[3], n)], [Infinity, Infinity, -Infinity, -Infinity]);
  assert.deepEqual(result.bounds, expectedBounds);
  for (const road of data.roads) {
    for (const point of [...road.width_review.polygons.flat(2), ...road.width_review.display_points]) {
      assert.ok(result.points.some(([e, n]) => e === point[0] && n === point[1]));
    }
  }
  for (const corrupt of [
    (width) => { width.polygons = []; },
    (width) => { width.polygons[0][0] = [[0, 0], [1, 1], [2, 2]]; },
    (width) => { width.polygons[0][0][0][0] = Infinity; },
    (width) => { width.display_points = []; },
    (width) => { width.display_points[0][0] = NaN; },
  ]) {
    for (const segment of [targetSegments[0], connectionSegment]) {
      const invalid = structuredClone(data); corrupt(invalid.roads.find((road) => road.seg_id === segment).width_review);
      assert.throws(() => inspectGisCandidates(invalid), /GIS 검토 자료 오류/);
    }
  }
});

test("시험 보정을 끄거나 frame이 다르면 같은 ID에도 적용하지 않는다", () => {
  const { data, review } = fixture();
  review.enabled = false;
  assert.equal(applyRoadWidthReview(data.roads, data.frame, review), data.roads);
  review.enabled = true;
  for (const change of [
    (frame) => { frame.origin[0] += 1; },
    (frame) => { frame.metric_crs = "EPSG:4326"; },
    (frame) => { frame.units = "ft"; },
  ]) {
    const frame = structuredClone(data.frame); change(frame);
    assert.equal(applyRoadWidthReview(data.roads, frame, review), data.roads);
  }
});

test("같은 ID의 원본 중심선·폭·출처가 바뀌면 검토 자료 재확인을 요구한다", () => {
  for (const change of [
    (road) => { road.points[0][0] += 0.001; },
    (road) => { road.width_display.width_m += 0.01; },
    (road) => { road.width_display.polygons[0][0][0][0] += 0.001; },
    (road) => { road.source_id = "different-id"; },
    (road) => { road.source_path = "different.geojson"; },
    (road) => { road.seg_id = "DM00000"; },
  ]) {
    for (const segment of [targetSegments[0], connectionSegment]) {
      const { data, review } = fixture(); change(data.roads.find((road) => road.seg_id === segment));
      const before = structuredClone(data);
      assert.throws(() => applyRoadWidthReview(data.roads, data.frame, review), /원본 선형·폭·출처/);
      assert.deepEqual(data, before);
    }
  }
});

test("유효하지 않은 검토 버전·출처 해시·중복 대상·음수 폭을 거부한다", () => {
  for (const change of [
    (review) => { review.version = 2; },
    (review) => { review.status = "FIELD_VERIFIED"; },
    (review) => { review.source_manifest_sha256 = "unverified"; },
    (review) => { review.roads.push(structuredClone(review.roads[0])); },
    (review) => { review.roads[0].proposed_width_m = -1; },
  ]) {
    const { data, review } = fixture(); change(review);
    assert.throws(() => applyRoadWidthReview(data.roads, data.frame, review), /도로 폭 보정 오류/);
  }
});

test("표시 폭의 상태·측정 근거·출처를 원본 GIS나 실측으로 바꿔 표시할 수 없다", () => {
  const { data } = adjustedFixture();
  for (const corrupt of [
    (width) => { width.status = "GIS_DERIVED_MIN_WIDTH"; },
    (width) => { width.width_basis = "GIS_MIN_WIDTH_RETAINED"; },
    (width) => { width.source = "ngii"; },
    (width) => { width.source_field = "width_min_m"; },
    (width) => { width.field_verified = true; },
    (width) => { width.source_manifest_sha256 = "bad"; },
    (width) => { width.evidence = null; },
    (width) => { width.evidence.range_m = [10, 9.5]; },
    (width) => { width.evidence.sample_count = 0; },
    (width) => { width.width_m = 10.5; },
    (width) => { width.expansion_side = "unknown"; },
  ]) {
    const invalid = structuredClone(data); corrupt(invalid.roads[0].width_review);
    assert.throws(() => inspectGisCandidates(invalid), /GIS 검토 자료 오류/);
  }
});

test("북쪽 연결 보정은 GIS 원래 폭과 별도 연결 근거를 유지하며 측정 폭으로 바꿔 표시할 수 없다", () => {
  const { data } = adjustedFixture();
  for (const corrupt of [
    (width) => { width.status = REVIEW_WIDTH_STATUS; },
    (width) => { width.status = "GIS_DERIVED_MIN_WIDTH"; },
    (width) => { width.width_basis = "USER_MAP_RANGE_MIDPOINT"; },
    (width) => { width.width_m = 9.75; },
    (width) => { width.source = "user_naver_map_distance"; },
    (width) => { width.source_field = "proposed_width_m"; },
    (width) => { width.field_verified = true; },
    (width) => { width.source_manifest_sha256 = "bad"; },
    (width) => { width.evidence = null; },
    (width) => { width.evidence.method = "USER_NAVER_MAP_DISTANCE"; },
    (width) => { width.evidence.range_m = [9.5, 10]; },
    (width) => { width.evidence.sample_count = 3; },
  ]) {
    const invalid = structuredClone(data);
    corrupt(invalid.roads.find((road) => road.seg_id === connectionSegment).width_review);
    assert.throws(() => inspectGisCandidates(invalid), /GIS 검토 자료 오류/);
  }
});
