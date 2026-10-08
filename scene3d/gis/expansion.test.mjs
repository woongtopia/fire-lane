import assert from "node:assert/strict";
import test from "node:test";
import { mergeGisExpansion, loadGisExpansion } from "./expansion.js";

const HASH = "a".repeat(64);
const road = (id, source = id, selected = false) => ({ id, source_id: source, selected, points: [[0, 0], [10, 0]] });
const building = (source = 1, status = "GIS_FLOORS_ESTIMATE") => ({
  id: `building:${source}`, source_id: source,
  height_m: status === "REGISTERED_HEIGHT" ? 8 : 6.6, height_status: status,
  height_source: status === "REGISTERED_HEIGHT"
    ? { kind: "building_ledger", source_field: "높이(m)", source_value: "8", floors: 2,
      height_per_floor_m: null, match: { status: "MATCHED" } }
    : { kind: "gis_floors", source_field: "flo", source_value: 2, floors: 2,
      height_per_floor_m: 3.3, match: { status: "UNMATCHED" } },
  polygons: [[[[1, 1], [2, 1], [2, 2], [1, 2], [1, 1]]]],
});
function fixture() {
  const base = {
    kind: "REAL_GIS_REVIEW", version: 1,
    frame: { source_crs: "EPSG:4326", metric_crs: "EPSG:5186", origin: [200000, 500000],
      units: "m", ground_axes: ["east", "north"], height_axis: "up", coordinate_quantization_m: 0.001 },
    selection: { label: "합성 기존 구간", road_ids: ["s1", "s2", "s3"] },
    roads: [road("s1", "s1", true), road("s2", "s2", true), road("s3", "s3", true), road("context")],
    buildings: [building(1, "REGISTERED_HEIGHT")], bounds: [0, 0, 10, 10], landmarks: [],
    sources: ["roads", "buildings", "poi", "building_ledger"].map((role, i) => ({
      role, path: `synthetic/${role}`, sha256: String(i + 1).repeat(64), ...(role === "building_ledger" ? { file_name: "synthetic.csv" } : {}),
    })),
    height_summary: { total_buildings: 1, height_per_floor_m: 3.3 }, warnings: ["합성 자료"],
  };
  const extension = {
    kind: "GIS_AREA_EXPANSION", version: 1, base_site_sha256: HASH,
    frame: structuredClone(base.frame), selection: { label: "합성 확장 구역" },
    roads: [road("context"), road("new")], buildings: [building(1), building(2)],
    bounds: [-10, -10, 20, 20], sources: structuredClone(base.sources),
    height_summary: { total_buildings: 99, registered_height_count: 99 },
  };
  extension.roads[0].points = [[-10, 0], [20, 0]];
  return { base, extension };
}

test("선택 도로와 기존 건물은 보존하고 context 전체 선형·신규 건물을 독립 복사본으로 합친다", () => {
  const { base, extension } = fixture(), before = structuredClone({ base, extension });
  extension.roads.push(...base.roads.filter((item) => item.selected).map((item) => ({ ...structuredClone(item), points: [[-100, 0], [100, 0]] })));
  const extensionBefore = structuredClone(extension);
  const merged = mergeGisExpansion(base, extension, HASH);
  assert.deepEqual(merged.roads.filter((item) => item.selected), base.roads.filter((item) => item.selected));
  assert.deepEqual(merged.roads.find((item) => item.id === "context").points, [[-10, 0], [20, 0]]);
  assert.deepEqual(merged.buildings[0], base.buildings[0]);
  assert.equal(merged.buildings[1].areaExpansion, true);
  assert.equal(merged.buildings[0].areaExpansion, undefined);
  assert.deepEqual(merged.selection, base.selection);
  assert.equal(merged.area_expansion.added_buildings, 1);
  assert.equal(merged.area_expansion.added_roads, 1);
  assert.equal(merged.area_expansion.replaced_context_roads, 1);
  assert.deepEqual(merged.bounds, [-100, -10, 100, 20]);
  assert.equal(merged.height_summary.total_buildings, 2);
  assert.equal(merged.height_summary.registered_height_count, 1);
  assert.equal(merged.height_summary.gis_floor_estimate_count, 1);
  assert.equal(merged.height_summary.estimated_count, 1);
  assert.equal(merged.height_summary.ledger_matched_count, 1);
  assert.equal(merged.height_summary.ledger_unmatched_count, 1);
  assert.equal(merged.height_summary.ledger_file_name, "synthetic.csv");
  merged.roads[0].points[0][0] = 700;
  merged.buildings[0].height_source.match.status = "changed";
  merged.area_expansion.selection.label = "changed";
  assert.deepEqual(base, before.base);
  assert.deepEqual(extension, extensionBefore);
});

test("같은 원본의 clipped :part 도로들을 하나의 전체 선형으로 대체하고 누락 context는 유지한다", () => {
  const { base, extension } = fixture();
  base.roads = [...base.roads.filter((item) => item.selected), road("context:part:0", "context"), road("context:part:1", "context"), road("kept")];
  const merged = mergeGisExpansion(base, extension, HASH);
  assert.deepEqual(merged.roads.map((item) => item.id), ["s1", "s2", "s3", "kept", "context", "new"]);
  assert.equal(merged.area_expansion.replaced_context_roads, 2);
  assert.deepEqual(merged.roads.find((item) => item.id === "kept"), base.roads.at(-1));
});

test("확장 도로의 selected 표시는 기존 선택 범위를 늘리지 않으며 sources는 중복 없이 합친다", () => {
  const { base, extension } = fixture();
  extension.roads[1].selected = true;
  extension.sources.push({ role: "area_boundary", path: "synthetic/boundary", sha256: "e".repeat(64) });
  const merged = mergeGisExpansion(base, extension, HASH);
  assert.equal(merged.roads.find((item) => item.id === "new").selected, false);
  assert.equal(merged.sources.length, base.sources.length + 1);
});

test("틀린 원본 SHA·frame·자료형·선택 범위는 거부한다", () => {
  for (const mutate of [
    (d) => { d.extension.base_site_sha256 = "b".repeat(64); },
    (d) => { d.extension.frame.origin[0]++; },
    (d) => { d.extension.frame.coordinate_quantization_m = 1; },
    (d) => { d.extension.kind = "REAL_GIS_REVIEW"; },
    (d) => { d.extension.version = 2; },
    (d) => { d.extension.selection.label = ""; },
  ]) {
    const d = fixture(); mutate(d);
    assert.throws(() => mergeGisExpansion(d.base, d.extension, HASH), /GIS 확장 자료 오류/);
  }
  const { base, extension } = fixture();
  for (const hash of [undefined, "", "A".repeat(64), "a".repeat(63)]) assert.throws(() => mergeGisExpansion(base, extension, hash), /SHA-256/);
});

test("기존 원본 출처 변경·누락·중복은 거부한다", () => {
  for (const mutate of [
    (d) => { d.extension.sources[0].sha256 = "b".repeat(64); },
    (d) => { d.extension.sources[1].path = "changed.geojson"; },
    (d) => { d.extension.sources.splice(2, 1); },
    (d) => { d.extension.sources[3].sha256 = "e".repeat(64); },
    (d) => { d.extension.sources.push(structuredClone(d.extension.sources[0])); },
    (d) => { d.extension.sources.push({ role: "new_source", path: d.base.sources[0].path, sha256: "e".repeat(64) }); },
  ]) {
    const d = fixture(); mutate(d);
    assert.throws(() => mergeGisExpansion(d.base, d.extension, HASH), /출처/);
  }
});

test("도로·건물 ID/source_id 중복·잘못된 유형과 다른 원본을 가리키는 ID를 거부한다", () => {
  for (const mutate of [
    (d) => { d.extension.roads.push(structuredClone(d.extension.roads[0])); },
    (d) => { d.extension.roads.push(road("other-id", "context")); },
    (d) => { d.extension.roads[0].source_id = 12; },
    (d) => { d.extension.roads[0].source_id = "different-source"; },
    (d) => { d.extension.buildings.push(structuredClone(d.extension.buildings[0])); },
    (d) => { d.extension.buildings.push({ ...building(2), id: "other-building-id" }); },
    (d) => { d.extension.buildings[0].source_id = {}; },
    (d) => { d.extension.buildings[0].source_id = 400; },
    (d) => { d.extension.buildings[0].id = "changed-id"; },
    (d) => { d.base.roads.push(road("unexpected", "context")); },
  ]) {
    const d = fixture(); mutate(d);
    assert.throws(() => mergeGisExpansion(d.base, d.extension, HASH), /GIS 확장 자료 오류/);
  }
});

test("기존 우선으로 가려질 입력에도 NaN·잘못된 높이·기하 오류가 있으면 거부한다", () => {
  for (const mutate of [
    (d) => { d.extension.roads[0].points[0][0] = NaN; },
    (d) => { d.extension.roads[0].points = []; },
    (d) => { d.extension.buildings[0].polygons[0][0] = [[0, 0], [1, 1], [2, 2]]; },
    (d) => { d.extension.buildings[0].height_m = -1; },
    (d) => { d.base.buildings[0].height_m = Infinity; },
    (d) => { d.extension.bounds = [20, 20, 0, 0]; },
  ]) {
    const d = fixture(); mutate(d);
    assert.throws(() => mergeGisExpansion(d.base, d.extension, HASH), /GIS 검토 자료 오류/);
  }
});

test("누락·네트워크·잘못된 JSON 오류를 좁은 장면 fallback으로 숨기지 않는다", async () => {
  const { base, extension } = fixture();
  await assert.rejects(loadGisExpansion(base, HASH, "synthetic.json", async () => ({ ok: false, status: 404 })), /HTTP 404.*build_expansion\.py/);
  await assert.rejects(loadGisExpansion(base, HASH, "synthetic.json", async () => { throw new Error("network error"); }), /network error/);
  await assert.rejects(loadGisExpansion(base, HASH, "synthetic.json", async () => ({ ok: true, json: async () => { throw new Error("invalid"); } })), /유효한 JSON/);
  const merged = await loadGisExpansion(base, HASH, "synthetic.json", async (url, options) => {
    assert.equal(url, "synthetic.json"); assert.equal(options.cache, "no-store");
    return { ok: true, json: async () => extension };
  });
  assert.equal(merged.buildings.length, 2);
});
