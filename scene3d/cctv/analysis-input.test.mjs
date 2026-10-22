import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildAnalysisInput, imagePointFromClient, listAnalysisRoads, validateRoi } from "./analysis-input.js";

const HASH = "a".repeat(64);
const ROAD = "DM-synthetic-road";
const rectangle = () => [[320, 300], [900, 300], [1100, 700], [120, 700]];
function fixture() {
  // Synthetic transport payload. Actual PNG encoding belongs to capture-frame tests/server validation.
  return {
    capture: { blob: new Blob(["synthetic image input"], { type: "image/png" }), filename: "GCTV3-1_0001.png",
      metadata: { kind: "VIRTUAL_CCTV_CAPTURE", version: 2, source_kind: "simulation", value_status: "TEST",
        captured_at: "2026-10-22T01:02:03.000Z", image: { width: 1920, height: 1080, mime_type: "image/png" },
        camera: { site_id: "gctv3", direction_id: "gctv3:east", config: { height_m: 5, heading_deg: 45 } },
        scene: { kind: "GIS_SCENE", frame: { units: "m", origin: [2, 3] },
          sources: [{ role: "roads", path: "data/processed/segments.geojson", sha256: HASH }] },
        placement_snapshot: { placements: [{ id: "cube1", center_m: [3, 4], dimensions_m: { width: 2, height: 2, length: 2 } }] },
        weather: { mode: "rain", strength: 0.5 }, lighting: { time_of_day: { period: "night" } },
        road_mask: { labels: { nonroad: 0, road: 255 }, real_world_ground_truth: false },
        validation: { ai_analysis: "NOT_RUN", passability: null } } },
    road: { id: `${ROAD}:part:0`, source_id: ROAD, source_id_field: "seg_uid", name: "합성 시험 도로", seg_id: "DMTEST",
      source_path: "data/processed/segments.geojson", source_properties: { seg_uid: ROAD, width_min_m: 4.3, verdict: "unknown" },
      width_display: { width_m: 7 } },
    scenarioId: "scn-local-01", sceneVersion: "scene-01", expectedOutcome: "impassable",
    expectedBasis: "장애물을 배치한 합성 시험의 사전 기대 결과", roi: rectangle(),
    configId: "cfg-shared", vehicleProfileId: "server-fire-engine", privacyReviewRef: "simulation-test",
  };
}

test("capture and expected truth stay in manifest; analysis contains only agreed measurement inputs", () => {
  const input = fixture();
  const result = buildAnalysisInput(input);
  assert.deepEqual(result.metadata, { road_segment_id: ROAD, camera_id: null, source_kind: "simulation",
    captured_at: input.capture.metadata.captured_at, masking_status: "not_required", privacy_review_ref: "simulation-test",
    scenario_id: "scn-local-01", scene_version: "scene-01" });
  assert.deepEqual(result.analysis, { config_id: "cfg-shared", vehicle_profile_id: "server-fire-engine",
    measurement_input: { reference_width_m: 4.3, reference_source: "gis", reference_ref: `${ROAD}:sha256:${HASH}`,
      image_width: 1920, image_height: 1080, roi: rectangle() } });
  assert.equal(result.manifest.format_status, "LOCAL_CLIENT_MANIFEST");
  assert.equal(result.manifest.expected_result.outcome, "impassable");
  assert.equal(result.manifest.expected_result.declared_before_analysis, true);
  assert.equal(result.manifest.capture.weather.mode, "rain");
  assert.equal(result.manifest.capture.lighting.time_of_day.period, "night");
  assert.deepEqual(result.manifest.capture.placement_snapshot, input.capture.metadata.placement_snapshot);
  assert.equal(JSON.stringify(result.analysis).includes("expected_result"), false);
  assert.equal(JSON.stringify(result.analysis).includes("road_mask"), false);
  assert.equal(JSON.stringify(result.analysis).includes("center_m"), false);
  assert.equal(result.manifest.road.source_properties.verdict, "unknown");
});

test("request is a frozen snapshot even when selection, ROI or original capture changes", () => {
  const input = fixture(), before = JSON.stringify(input.capture.metadata);
  const result = buildAnalysisInput(input);
  assert.equal(JSON.stringify(input.capture.metadata), before);
  input.capture.metadata.camera.config.heading_deg = 180;
  input.capture.metadata.placement_snapshot.placements[0].center_m[0] = 99;
  input.road.source_properties.width_min_m = 12;
  input.roi[0][0] = 18;
  assert.equal(result.manifest.capture.camera.config.heading_deg, 45);
  assert.equal(result.manifest.capture.placement_snapshot.placements[0].center_m[0], 3);
  assert.equal(result.analysis.measurement_input.reference_width_m, 4.3);
  assert.equal(result.analysis.measurement_input.roi[0][0], 320);
  assert.throws(() => { result.metadata.scenario_id = "another"; }, TypeError);
  assert.throws(() => { result.manifest.expected_result.outcome = "passable"; }, TypeError);
  assert.throws(() => { result.analysis.measurement_input.roi[0][0] = 1; }, TypeError);
});

test("unconfirmed GIS width is not replaced by displayed width or an expected result", () => {
  for (const width of [null, undefined, 0, -1, NaN, Infinity, "4.3", true]) {
    const input = fixture();
    input.road.source_properties.width_min_m = width;
    assert.throws(() => buildAnalysisInput(input), /GIS 기준 폭이 미확정/);
  }
});

test("source UID and actual road data hash are required rather than a hardcoded web version", () => {
  const input = fixture();
  input.capture.metadata.scene.sources[0].sha256 = "b".repeat(64);
  assert.equal(buildAnalysisInput(input).analysis.measurement_input.reference_ref, `${ROAD}:sha256:${"b".repeat(64)}`);
  for (const change of [
    v => { v.road.source_properties.seg_uid = "other-road"; },
    v => { v.road.source_id_field = "seg_id"; },
    v => { v.road.source_path = "other.geojson"; },
    v => { v.capture.metadata.scene.sources = []; },
    v => { v.capture.metadata.scene.sources[0].sha256 = "unknown"; },
    v => { v.capture.metadata.scene.sources.push({ ...v.capture.metadata.scene.sources[0] }); },
  ]) {
    const value = fixture(); change(value);
    assert.throws(() => buildAnalysisInput(value), /원본 ID|원천 자료/);
  }
});

test("road options preserve null widths and deduplicate clipped pieces by original ID", () => {
  const a = fixture().road;
  const b = { ...structuredClone(a), id: `${ROAD}:part:1` };
  const unknown = { ...structuredClone(a), id: "unknown", source_id: "unknown",
    source_properties: { seg_uid: "unknown", width_min_m: null, verdict: "unknown", unknown_reason: "width" } };
  const site = { roads: [a, b, unknown] }, before = JSON.stringify(site);
  const roads = listAnalysisRoads(site);
  assert.equal(roads.length, 2);
  assert.equal(roads[0].analysis_id, ROAD);
  assert.equal(roads[0].analysis_width_m, 4.3);
  assert.equal(roads[0].analysis_available, true);
  assert.equal(roads[1].analysis_width_m, null);
  assert.equal(roads[1].analysis_available, false);
  assert.match(roads[1].analysis_reason, /미확정/);
  assert.equal(JSON.stringify(site), before);
  b.source_properties.width_min_m = 5;
  const conflict = listAnalysisRoads(site)[0];
  assert.equal(conflict.analysis_available, false);
  assert.throws(() => buildAnalysisInput({ ...fixture(), road: conflict }), /일치하지 않습니다/);
});

test("actual generated GIS input supplies source IDs and available/unavailable options", () => {
  const site = JSON.parse(readFileSync(new URL("../gis/generated/site.json", import.meta.url), "utf8"));
  const roads = listAnalysisRoads(site);
  assert.equal(roads.length, new Set(site.roads.map(road => road.source_id)).size);
  const selected = roads.find(road => road.analysis_available);
  const input = fixture();
  input.road = selected;
  input.capture.metadata.scene.sources = structuredClone(site.sources);
  const result = buildAnalysisInput(input);
  const source = site.sources.find(source => source.role === "roads" && source.path === selected.source_path);
  assert.equal(result.analysis.measurement_input.reference_ref, `${selected.source_id}:sha256:${source.sha256}`);
  assert.equal(result.analysis.measurement_input.reference_width_m, selected.source_properties.width_min_m);
});

test("ROI rejects malformed, duplicate, crossing, touching, zero-area and outside-image polygons", () => {
  const invalid = [null, [], [[1, 1], [2, 2]], [[0, 0], [1, 1], [2, 2]],
    [[0, 0], [10, 0], [10, 0], [0, 10]], [[0, 0], [10, 10], [0, 10], [10, 0]],
    [[0, 0], [10, 0], [5, 0], [5, 5]], [[0, 0], [10, 0], [0, 10], [0, 0]],
    [[0, 0], [1920, 1], [1, 20]], [[0, 0], [10, 0], [0, 1080]],
    [[-1, 0], [10, 0], [0, 10]], [[0, 0], [10, 0], [0, NaN]],
    [[0, 0], [10, 0], [0, Infinity]], [[0, 0], [10, 0], [0, "10"]],
    [[0, 0], [10, 0], [0, 10, 1]], new Array(3)];
  for (const roi of invalid) assert.throws(() => validateRoi(roi), /ROI/);
});

test("valid concave and clockwise ROIs keep original pixel coordinates", () => {
  const concave = [[0, 0], [1919, 0], [1000, 500], [1919, 1079], [0, 1079]];
  assert.deepEqual(validateRoi(concave), concave);
  assert.deepEqual(validateRoi([...concave].reverse()), [...concave].reverse());
  const input = rectangle(), result = validateRoi(input);
  input[0][0] = 10;
  assert.equal(result[0][0], 320);
});

test("pointer coordinates scale from actual image rectangle to original pixels", () => {
  const rect = { left: 100, top: 50, width: 960, height: 540 };
  assert.deepEqual(imagePointFromClient({ clientX: 580, clientY: 320, rect }), [960, 540]);
  assert.deepEqual(imagePointFromClient({ clientX: 100, clientY: 50, rect }), [0, 0]);
  assert.deepEqual(imagePointFromClient({ clientX: 1060, clientY: 590, rect }), [1919, 1079]);
  for (const point of [[99, 50], [1061, 50], [100, 49], [100, 591], [NaN, 100]]) {
    assert.equal(imagePointFromClient({ clientX: point[0], clientY: point[1], rect }), null);
  }
  assert.equal(imagePointFromClient({ clientX: 100, clientY: 100, rect: { ...rect, width: 0 } }), null);
});

test("ground truth is not a substitute for an explicitly designated ROI and expected basis", () => {
  const input = fixture();
  input.roi = undefined;
  assert.throws(() => buildAnalysisInput(input), /ROI/);
  for (const [key, value] of [["expectedOutcome", ""], ["expectedBasis", " "], ["configId", ""],
    ["vehicleProfileId", ""], ["privacyReviewRef", ""], ["scenarioId", ""], ["sceneVersion", ""]]) {
    assert.throws(() => buildAnalysisInput({ ...fixture(), [key]: value }));
  }
  const multiline = "도로 오른쪽에 상자 배치\n남은 통로와 차량 제원 비교";
  assert.equal(buildAnalysisInput({ ...fixture(), expectedBasis: multiline }).manifest.expected_result.basis, multiline);
});

test("only a real capture snapshot is accepted; unavailable frames and unrelated files are rejected", () => {
  for (const change of [
    v => { v.capture.blob = new Blob([], { type: "image/png" }); },
    v => { v.capture.blob = new Blob(["jpeg"], { type: "image/jpeg" }); },
    v => { v.capture.metadata.source_kind = "field_photo"; },
    v => { v.capture.metadata.image.width = 640; },
    v => { delete v.capture.metadata.camera; },
    v => { delete v.capture.metadata.placement_snapshot; },
    v => { v.capture.metadata.captured_at = "2026-02-30T01:00:00Z"; },
    v => { v.capture.metadata.captured_at = "unknown"; },
    v => { v.capture.filename = "../../capture.png"; },
    v => { v.capture.metadata.fault_simulation = { mode: "camera_offline" }; },
  ]) {
    const input = fixture(); change(input);
    assert.throws(() => buildAnalysisInput(input));
  }
});

test("lens contamination is retained for an analysis-unavailable experiment, not rejected as blocked", () => {
  const input = fixture();
  input.expectedOutcome = "analysis_unavailable";
  input.capture.metadata.fault_simulation = { mode: "lens_obscured", image_available: true, analysis_input_usable: false };
  const result = buildAnalysisInput(input);
  assert.equal(result.manifest.capture.fault_simulation.mode, "lens_obscured");
  assert.equal(result.manifest.expected_result.outcome, "analysis_unavailable");
  assert.equal(result.manifest.capture.validation.passability, null);
  assert.equal(result.metadata.source_kind, "simulation");
});

test("connection settings accidentally placed beside capture metadata are not serialized", () => {
  const input = fixture();
  input.capture.metadata.token = "secret-test-token";
  input.capture.metadata.api_base = "https://api.example.test";
  const result = buildAnalysisInput(input);
  assert.equal(JSON.stringify(result).includes("secret-test-token"), false);
  assert.equal(JSON.stringify(result).includes("api.example.test"), false);
});
