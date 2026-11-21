import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { applyBuildingAdjustments } from "./building-adjustments.js";
import { mergeGisExpansion } from "./expansion.js";
import { inspectGisCandidates } from "./objects.js";

// 공개 GIS에서 확인한 도서관 외곽으로 만든 가드 검사용 입력. 현장 높이 검증 자료가 아니다.
function fixture() {
  return {
    kind: "REAL_GIS_REVIEW",
    frame: { source_crs: "EPSG:4326", metric_crs: "EPSG:5186", units: "m",
      origin: [193319.86059711163, 283487.9611762134], ground_axes: ["east", "north"], height_axis: "up" },
    roads: [], landmarks: [], bounds: [-160, 40, -100, 100],
    buildings: [{
      id: "building:5113", source_id: 5113, source_path: "web/data/buildings.geojson", name: "광주중앙도서관",
      polygons: [[[[-101.236, 76.457], [-132.515, 45.638], [-152.455, 65.734], [-121.632, 96.997], [-101.236, 76.457]]]],
      height_m: 3.3, height_status: "GIS_FLOORS_ESTIMATE",
      height_source: { kind: "gis_floors", source_field: "flo", source_value: 1, floors: 1,
        height_per_floor_m: 3.3, match: { status: "UNMATCHED" } },
    }],
  };
}

const siteUrl = new URL("./generated/site.json", import.meta.url);
const expansionUrl = new URL("./generated/expansion.json", import.meta.url);
const localDataAvailable = existsSync(siteUrl) && existsSync(expansionUrl);

test("실제 확장 자료에서 두 본관 높이만 보정하며 부속동·ㄱ자 외곽·원본·추정 집계를 보존한다", {
  skip: localDataAvailable ? false : "로컬 generated/site.json 또는 expansion.json이 없어 실제 자료 결합 검사를 건너뜀",
}, () => {
  const siteBytes = readFileSync(siteUrl);
  const base = JSON.parse(siteBytes.toString("utf8"));
  const extension = JSON.parse(readFileSync(expansionUrl, "utf8"));
  const before = structuredClone({ base, extension });
  const merged = mergeGisExpansion(base, extension, createHash("sha256").update(siteBytes).digest("hex"));
  const originals = new Map([...extension.buildings, ...base.buildings].map((building) => [building.source_id, building]));
  const targets = new Map([[5113, 23.1], [23871, 9.9]]);

  for (const building of merged.buildings) {
    const original = originals.get(building.source_id);
    assert.ok(original, `원본 없는 건물 ${building.source_id}`);
    assert.deepEqual(building.polygons, original.polygons, `외곽 변경 ${building.source_id}`);
    assert.deepEqual(building.source_properties, original.source_properties);
    if (targets.has(building.source_id)) {
      assert.equal(building.height_m, targets.get(building.source_id));
      assert.equal(building.height_status, "USER_FLOORS_ESTIMATE");
      assert.deepEqual(building.height_adjustment.original, {
        height_m: original.height_m, height_status: original.height_status, height_source: original.height_source,
      });
    } else {
      assert.equal(building.height_m, original.height_m);
      assert.equal(building.height_status, original.height_status);
      assert.deepEqual(building.height_source, original.height_source);
    }
  }
  assert.equal(merged.buildings.filter((building) => targets.has(building.source_id)).length, 2);
  assert.equal(merged.buildings.find((building) => building.source_id === 23871).polygons[0][0].length, 9);
  for (const accessoryId of [23860, 11205]) {
    assert.equal(merged.buildings.find((building) => building.source_id === accessoryId)?.height_m, 3.3);
  }
  assert.equal(merged.height_summary.user_floor_estimate_count, 2);
  assert.equal(merged.buildings.length, 5738);
  assert.equal(extension.height_summary.gis_floor_estimate_count, 5484);
  assert.equal(merged.height_summary.gis_floor_estimate_count, 5482);
  assert.equal(merged.height_summary.gis_floor_estimate_count,
    extension.height_summary.gis_floor_estimate_count - targets.size);
  assert.equal(merged.height_summary.registered_height_count, extension.height_summary.registered_height_count);
  assert.equal(merged.height_summary.ledger_floor_estimate_count, extension.height_summary.ledger_floor_estimate_count);
  assert.equal(merged.height_summary.unknown_height_count, 0);
  assert.doesNotThrow(() => inspectGisCandidates(merged));
  assert.deepEqual({ base, extension }, before);
});

test("사용자 층수와 계산 높이 또는 출처가 맞지 않으면 장면 검사에서 거부한다", () => {
  const valid = fixture();
  valid.buildings = applyBuildingAdjustments(valid.buildings, valid.frame, 3.3);
  assert.doesNotThrow(() => inspectGisCandidates(valid));
  for (const corrupt of [
    (building) => { building.height_m = 24; },
    (building) => { building.height_source.source_value = 3; },
    (building) => { building.height_source.kind = "building_ledger"; },
    (building) => { building.height_source.source_note = ""; },
  ]) {
    const data = structuredClone(valid);
    corrupt(data.buildings[0]);
    assert.throws(() => inspectGisCandidates(data), /사용자 지정 층수·추정 높이 근거/);
  }
});

test("같은 건물 ID라도 기준점·좌표계·단위가 다른 장면에는 보정을 적용하지 않는다", () => {
  for (const changeFrame of [
    (frame) => { frame.origin[0] += 1; },
    (frame) => { frame.metric_crs = "EPSG:4326"; },
    (frame) => { frame.units = "ft"; },
  ]) {
    const data = fixture(), before = structuredClone(data.buildings);
    changeFrame(data.frame);
    assert.deepEqual(applyBuildingAdjustments(data.buildings, data.frame, 3.3), before);
  }
});

test("확인한 본관의 외곽·이름·원본 경로가 달라지면 추정 보정을 거부한다", () => {
  for (const changeBuilding of [
    (building) => { building.polygons[0][0][1][0] += 1; },
    (building) => { building.name = "다른 건물"; },
    (building) => { building.source_path = "other/buildings.geojson"; },
  ]) {
    const data = fixture();
    changeBuilding(data.buildings[0]);
    const before = structuredClone(data.buildings);
    assert.throws(() => applyBuildingAdjustments(data.buildings, data.frame, 3.3), /원본 외곽·식별자가 변경/);
    assert.deepEqual(data.buildings, before);
  }
});
