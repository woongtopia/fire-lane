import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { buildJunctionDisplay } from "./junction-display.js";
import { getRoadDisplayWidth, getRoadDisplayPoints, hasDisplayWidth } from "./road-width-review.js";
import { createRoadPlacement } from "../vehicles/playground/road-placement.js";

// 합성 도형은 표시/판정 분리를 검증하며 실제 교차로 경계를 검증하지 않는다.
const frame = { metric_crs: "EPSG:5186", origin: [200000, 500000] };
const ring = (x, y, size) => [[x, y], [x + size, y], [x + size, y + size], [x, y + size], [x, y]];
function fixture() {
  const data = { frame: structuredClone(frame), roads: [{ id: "older-label", source_id: "stable-uid",
    seg_id: "OLD01", points: [[0, 0], [10, 0]],
    width_display: { status: "MISSING_WIDTH", width_m: null, polygons: [] },
    source_properties: { width_min_m: null, verdict: "unknown", unknown_reason: "width" } }] };
  const review = { kind: "JUNCTION_DISPLAY_ONLY", version: 1, sources: [{ path: "source.gpkg", sha256: "a".repeat(64) }],
    patches: [{ id: "junction-display", seg_uid: "stable-uid", label: "합성 교차로", display_only: true, width_status: "UNKNOWN",
      expected_centerline_5186: [[200000, 500000], [200010, 500000]],
      metric_geometry: { type: "MultiPolygon", coordinates: [
        [ring(199998, 499998, 14), ring(200002, 500002, 2)], [ring(200020, 500000, 3)],
      ] } }] };
  return { data, review };
}

test("UID로 이전 seg_id 자료를 연결하고 미터 원점을 한 번 빼며 구멍·다중면을 보존한다", () => {
  const { data, review } = fixture(), before = structuredClone({ data, review });
  const result = buildJunctionDisplay(data, review);
  assert.equal(result.patches.length, 1);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.patches[0].polygons, [[ring(-2, -2, 14), ring(2, 2, 2)], [ring(20, 0, 3)]]);
  assert.deepEqual({ data, review }, before);
  result.patches[0].polygons[0][0][0][0] = 99;
  result.patches[0].sources[0].path = "changed";
  assert.deepEqual({ data, review }, before, "표시 사본 변경도 원본과 정본을 바꾸지 않는다");
});

test("다른 위치·폭이 확인된 도로·동일 UID 중복에는 표시 보완을 적용하지 않는다", () => {
  for (const [mutate, reason] of [
    [(d) => { d.roads[0].points[1][0] += 0.01; }, "CENTERLINE_CHANGED"],
    [(d) => { d.roads[0].points.reverse(); }, "CENTERLINE_CHANGED"],
    [(d) => { d.roads[0].source_id = "different"; }, "SOURCE_NOT_PRESENT"],
    [(d) => { d.roads.push(structuredClone(d.roads[0])); }, "AMBIGUOUS_SOURCE"],
    [(d) => { d.roads[0].width_display.width_m = 4; }, "WIDTH_NOT_MISSING"],
    [(d) => { d.roads[0].source_properties.width_min_m = 4; }, "WIDTH_NOT_MISSING"],
    [(d) => { delete d.roads[0].source_properties.width_min_m; }, "WIDTH_NOT_MISSING"],
    [(d) => { d.roads[0].source_properties.verdict = "blocked"; }, "WIDTH_NOT_MISSING"],
    [(d) => { delete d.roads[0].source_properties.verdict; }, "WIDTH_NOT_MISSING"],
    [(d) => { d.roads[0].source_properties.unknown_reason = "height"; }, "WIDTH_NOT_MISSING"],
    [(d) => { delete d.roads[0].source_properties.unknown_reason; }, "WIDTH_NOT_MISSING"],
    [(d) => { delete d.roads[0].source_properties; }, "WIDTH_NOT_MISSING"],
    [(d) => { d.roads[0].width_review = { width_m: 4 }; }, "WIDTH_NOT_MISSING"],
  ]) {
    const { data, review } = fixture(); mutate(data);
    const result = buildJunctionDisplay(data, review);
    assert.deepEqual(result.patches, []);
    assert.equal(result.skipped[0].reason, reason);
  }
  const { data, review } = fixture();
  data.roads[0].points[1][0] += 0.0005;
  assert.equal(buildJunctionDisplay(data, review).patches.length, 1, "기존 mm 반올림만 허용한다");
});

test("출처 없는 표시·중복 UID·열린 면·비유한 좌표를 거부한다", () => {
  for (const mutate of [
    (r) => { r.sources = []; }, (r) => { r.patches[0].display_only = false; },
    (r) => { r.patches.push(structuredClone(r.patches[0])); },
    (r) => { r.patches[0].metric_geometry.coordinates[0][0].pop(); },
    (r) => { r.patches[0].metric_geometry.coordinates[0][0][1][0] = NaN; },
  ]) {
    const { data, review } = fixture(); mutate(review);
    assert.throws(() => buildJunctionDisplay(data, review), /교차로 표시 자료 오류/);
  }
});

test("표시 면을 얻어도 폭·중심선·폭 상태·객체 배치 판정은 그대로 미확정이다", () => {
  const { data, review } = fixture();
  const originalWidth = getRoadDisplayWidth(data.roads[0]), originalPoints = getRoadDisplayPoints(data.roads[0]);
  assert.equal(buildJunctionDisplay(data, review).patches.length, 1);
  assert.equal(getRoadDisplayWidth(data.roads[0]), originalWidth);
  assert.equal(getRoadDisplayPoints(data.roads[0]), originalPoints);
  assert.equal(hasDisplayWidth(originalWidth), false);
  assert.equal(createRoadPlacement(data.roads).check(ring(0, 0, 1).slice(0, -1)).ok, false);
  assert.equal(data.roads[0].source_properties.verdict, "unknown");
});

test("보존된 아비오 3D 입력은 seg_id 변경과 무관하게 표시 대상이 되며 원본 폭은 null이다", () => {
  const data = JSON.parse(readFileSync(new URL("./generated/site.json", import.meta.url), "utf8"));
  const before = structuredClone(data);
  const result = buildJunctionDisplay(data);
  const patch = result.patches.find((item) => item.source_id === "DM-193321-283644-JFYG");
  assert.ok(patch);
  assert.ok(patch.polygons.length);
  assert.deepEqual(data, before);
  const road = data.roads.find((item) => item.source_id === patch.source_id);
  assert.equal(road.width_display.width_m, null);
});
