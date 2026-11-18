import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ANALYSIS_TRIAL_DEFAULTS, EXPECTED_ANALYSIS_OUTCOMES, buildAnalysisInput, captureExpectation, listAnalysisRoads } from "./analysis-input.js";
import { REGISTERED_GCTV_ONLY } from "./camera-registration.js";

const HASH = "a".repeat(64);
const ROAD = "DM-synthetic-road";
const CAMERA_ID = "CCTV-" + "1".repeat(32);
test('자동 관제 촬영은 사전 정답을 만들지 않으며 명시적 미설정만 허용한다',()=>{
  const unassessed={expectationMode:'unassessed',expectedOutcome:null,expectedBasis:null,expectedFreeWidthM:null};
  const result=buildAnalysisInput({...fixture(),...unassessed});
  assert.deepEqual(result.manifest.expected_result,{scenario:null,expected_free_width_m:null,basis:null,
    declared_before_analysis:false,basis_kind:'UNASSESSED_OPERATIONAL_CAPTURE'});
  assert.equal(JSON.stringify(result.analysis).includes('expectation'),false);
  for(const change of [{expectationMode:'unknown'},{expectationMode:undefined},{expectedOutcome:'normal'},
    {expectedOutcome:undefined},{expectedBasis:'정상 추정'},{expectedFreeWidthM:0}]) {
    assert.throws(()=>captureExpectation({...unassessed,...change}));
  }
  assert.equal(captureExpectation(fixture()).declared_before_analysis,true);
});
function fixture() {
  // Synthetic transport payload. Actual PNG encoding belongs to capture-frame tests/server validation.
  return {
    capture: { blob: new Blob(["synthetic image input"], { type: "image/png" }), filename: "GCTV3-1_0001.png",
      metadata: { kind: "VIRTUAL_CCTV_CAPTURE", version: 2, source_kind: "simulation", value_status: "TEST",
        captured_at: "2026-10-22T01:02:03.000Z", image: { width: 1920, height: 1080, mime_type: "image/png" },
        camera: { site_id: "gis-cctv-site-54", source_feature_index:54, cctv_site_id:CAMERA_ID, direction_id: "gctv3:east", config: { height_m: 5, heading_deg: 45 } },
        scene: { kind: "GIS_SCENE", frame: { units: "m", origin: [2, 3] },
          sources: [{ role: "roads", path: "data/processed/segments.geojson", sha256: HASH }] },
        placement_snapshot: { placements: [{ id: "cube1", center_m: [3, 4], dimensions_m: { width: 2, height: 2, length: 2 } }] },
        weather: { mode: "rain", strength: 0.5 }, lighting: { time_of_day: { period: "night" } },
        road_mask: { labels: { nonroad: 0, road: 255 }, real_world_ground_truth: false },
        validation: { ai_analysis: "NOT_RUN", passability: null } } },
    road: { id: `${ROAD}:part:0`, source_id: ROAD, source_id_field: "seg_uid", name: "합성 시험 도로", seg_id: "DMTEST",
      source_path: "data/processed/segments.geojson", source_properties: { seg_uid: ROAD, width_min_m: 4.3, verdict: "unknown" },
      width_display: { width_m: 7 } },
    scenarioId: "scn-local-01", sceneVersion: "scene-01", expectedOutcome: "blocked",
    expectedBasis: "장애물을 배치한 합성 시험의 사전 기대 결과",
    configId: "cfg-shared", vehicleProfileId: "server-fire-engine", privacyReviewRef: "simulation-test",
  };
}

test("capture and expected truth stay in manifest; analysis contains only configuration IDs", () => {
  const input = fixture();
  const result = buildAnalysisInput(input);
  assert.deepEqual(result.metadata, { road_segment_id: ROAD, camera_id: CAMERA_ID, source_kind: "simulation",
    captured_at: input.capture.metadata.captured_at, masking_status: "not_required", privacy_review_ref: "simulation-test",
    scenario_id: "scn-local-01", scene_version: "scene-01" });
  assert.deepEqual(result.analysis, { config_id: "cfg-shared", vehicle_profile_id: "server-fire-engine" });
  assert.deepEqual(result.manifest.analysis_request, result.analysis);
  assert.equal(result.manifest.format, "firelane.scene3d-experiment/2");
  assert.equal(result.manifest.format_status, "LOCAL_CLIENT_MANIFEST");
  assert.equal(result.manifest.schema_agreement, "PENDING_GAYEON_AGREEMENT");
  assert.equal(result.manifest.expected_result.scenario, "blocked");
  assert.equal(result.manifest.expected_result.expected_free_width_m, null);
  assert.equal(result.manifest.expected_result.declared_before_analysis, true);
  assert.equal(result.manifest.capture.weather.mode, "rain");
  assert.equal(result.manifest.capture.lighting.time_of_day.period, "night");
  assert.deepEqual(result.manifest.capture.placement_snapshot, input.capture.metadata.placement_snapshot);
  assert.equal(JSON.stringify(result.analysis).includes("expected_result"), false);
  assert.equal(JSON.stringify(result.analysis).includes("road_mask"), false);
  assert.equal(JSON.stringify(result.analysis).includes("center_m"), false);
  assert.equal(result.manifest.road.source_properties.verdict, "unknown");
  assert.equal(result.manifest.road.source_path, input.road.source_path);
  assert.equal(result.manifest.road.source_sha256, HASH);
  assert.equal(Object.hasOwn(result.analysis, "measurement_input"), false);
  assert.equal(Object.hasOwn(result.manifest, "vehicle_width_context"), false);
});

test("request is a frozen snapshot even when road, expectations or original capture changes", () => {
  const input = fixture(), before = JSON.stringify(input.capture.metadata);
  input.expectedFreeWidthM = 1.8;
  const result = buildAnalysisInput(input);
  assert.equal(JSON.stringify(input.capture.metadata), before);
  input.capture.metadata.camera.config.heading_deg = 180;
  input.capture.metadata.camera.cctv_site_id = "CCTV-" + "2".repeat(32);
  input.capture.metadata.placement_snapshot.placements[0].center_m[0] = 99;
  input.road.source_properties.width_min_m = 12;
  input.expectedFreeWidthM = 9;
  assert.equal(result.manifest.capture.camera.config.heading_deg, 45);
  assert.equal(result.metadata.camera_id, CAMERA_ID);
  assert.equal(result.manifest.capture.camera.cctv_site_id, CAMERA_ID);
  assert.equal(result.manifest.capture.placement_snapshot.placements[0].center_m[0], 3);
  assert.equal(result.manifest.road.source_properties.width_min_m, 4.3);
  assert.equal(result.manifest.expected_result.expected_free_width_m, 1.8);
  assert.throws(() => { result.metadata.scenario_id = "another"; }, TypeError);
  assert.throws(() => { result.manifest.expected_result.scenario = "normal"; }, TypeError);
  assert.throws(() => { result.analysis.config_id = "another"; }, TypeError);
  assert.throws(() => { result.manifest.road.source_properties.width_min_m = 9; }, TypeError);
});

test("only a registered captured GIS CCTV can become photo metadata; virtual and missing or mismatched source bindings fail", () => {
  for (const change of [
    camera => { delete camera.cctv_site_id; },
    camera => { camera.cctv_site_id = null; },
    camera => { camera.cctv_site_id = "GCTV3"; },
    camera => { camera.source_feature_index = 55; },
    camera => { camera.source_feature_index = "54"; },
    camera => { camera.registration_reason = "source mismatch"; },
  ]) {
    const value = fixture(); change(value.capture.metadata.camera);
    assert.throws(() => buildAnalysisInput(value), /GIS CCTV ID/);
  }
  for (const virtualMarker of [
    {position_status:"USER_PLACED_VIRTUAL"}, {installation:{kind:"USER_PLACED_VIRTUAL"}},
  ]) {
    const value = fixture(); Object.assign(value.capture.metadata.camera, virtualMarker);
    assert.throws(() => buildAnalysisInput(value), error => error.message === REGISTERED_GCTV_ONLY);
  }
});

test("null GIS width allows registration while preserving unknown evidence without filling width", () => {
  const input = fixture();
  input.road.source_properties = { seg_uid: ROAD, width_min_m: null, verdict: "unknown", unknown_reason: "width" };
  input.expectedFreeWidthM = 0;
  const before = JSON.stringify(input.road);
  const result = buildAnalysisInput(input);
  assert.deepEqual(result.manifest.road.source_properties, input.road.source_properties);
  assert.equal(result.manifest.expected_result.expected_free_width_m, 0);
  assert.deepEqual(result.analysis, { config_id: "cfg-shared", vehicle_profile_id: "server-fire-engine" });
  assert.equal(JSON.stringify(input.road), before);
});

function virtualInputFixture() {
  const value = fixture(), id = 'virtual-cctv-session-105';
  value.scenarioId = 'scenario-abcd';
  Object.assign(value.capture.metadata.camera, { site_id: id, cctv_site_id: id, source_feature_index: null,
    position_status: 'USER_PLACED_VIRTUAL', direction_id: `${id}-direction-1`,
    server_registration: { camera_id: id, scenario_id: value.scenarioId, api_base: 'https://api.example.test/api/v1',
      display_number: 1, longitude: 126.92676, latitude: 35.14899, heading_deg: 45, road_segment_id: ROAD } });
  return value;
}

test('registered virtual photos retain camera and scenario bindings with null GIS width unchanged', () => {
  const value = virtualInputFixture();
  value.road.source_properties = { seg_uid: ROAD, width_min_m: null, verdict: 'unknown', unknown_reason: 'width' };
  const result = buildAnalysisInput(value);
  assert.equal(result.metadata.camera_id, 'virtual-cctv-session-105');
  assert.equal(result.metadata.scenario_id, 'scenario-abcd');
  assert.equal(result.metadata.road_segment_id, ROAD);
  assert.deepEqual(result.manifest.road.source_properties, value.road.source_properties);
  assert.equal(result.manifest.capture.camera.source_feature_index, null);
  assert.equal(Object.hasOwn(result.analysis, 'measurement_input'), false);
});

test('virtual photo registration cannot be rebound to another saved scenario or road', () => {
  for (const change of [
    value => { value.scenarioId = 'scenario-ffff'; },
    value => { value.capture.metadata.camera.server_registration.road_segment_id = 'DM-another'; },
  ]) {
    const value = virtualInputFixture(); change(value);
    assert.throws(() => buildAnalysisInput(value), /시나리오·도로.*연결/);
  }
  const missingRoad = virtualInputFixture(); missingRoad.capture.metadata.camera.server_registration.road_segment_id = null;
  assert.throws(() => buildAnalysisInput(missingRoad), /연결할 도로/);
  const missingRegistration = virtualInputFixture(); delete missingRegistration.capture.metadata.camera.server_registration;
  assert.throws(() => buildAnalysisInput(missingRegistration), error => error.message === REGISTERED_GCTV_ONLY);
});

test("source UID and actual road data hash are required rather than a hardcoded web version", () => {
  const input = fixture();
  input.capture.metadata.scene.sources[0].sha256 = "b".repeat(64);
  assert.equal(buildAnalysisInput(input).manifest.road.source_sha256, "b".repeat(64));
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
  assert.equal(roads[1].analysis_available, true);
  assert.equal(roads[1].analysis_reason, "");
  assert.equal(buildAnalysisInput({ ...fixture(), road: roads[1] }).manifest.road.source_properties.unknown_reason, "width");
  assert.equal(JSON.stringify(site), before);
  b.source_properties.width_min_m = 5;
  const conflict = listAnalysisRoads(site)[0];
  assert.equal(conflict.analysis_available, false);
  assert.throws(() => buildAnalysisInput({ ...fixture(), road: conflict }), /일치하지 않습니다/);
});

test("actual generated GIS input supplies unchanged source IDs, widths and file hash evidence", () => {
  const site = JSON.parse(readFileSync(new URL("../gis/generated/site.json", import.meta.url), "utf8"));
  const roads = listAnalysisRoads(site);
  assert.equal(roads.length, new Set(site.roads.map(road => road.source_id)).size);
  const selected = roads.find(road => road.analysis_available);
  const input = fixture();
  input.road = selected;
  input.capture.metadata.scene.sources = structuredClone(site.sources);
  const result = buildAnalysisInput(input);
  const source = site.sources.find(source => source.role === "roads" && source.path === selected.source_path);
  assert.equal(result.manifest.road.source_sha256, source.sha256);
  assert.equal(result.manifest.road.road_segment_id, selected.source_id);
  assert.deepEqual(result.manifest.road.source_properties, selected.source_properties);
  assert.equal(result.manifest.expected_result.expected_free_width_m, null);
});

test("expected free width is optional, accepts zero, and never derives from GIS width", () => {
  for (const width of [null, undefined, 0, 1.25]) {
    const result = buildAnalysisInput({ ...fixture(), expectedFreeWidthM: width });
    assert.equal(result.manifest.expected_result.expected_free_width_m, width ?? null);
  }
  for (const width of [-1, NaN, Infinity, -Infinity, "", "2.5", false, [], {}]) {
    assert.throws(() => buildAnalysisInput({ ...fixture(), expectedFreeWidthM: width }), /기대 가용 폭/);
  }
});

test("server selects ROI and width; supplied legacy measurements and mask cannot become analysis inputs", () => {
  const input = fixture();
  input.roi = [[0, 0], [10, 0], [0, 10]];
  input.measurement_input = { reference_width_m: 9, roi: input.roi };
  const result = buildAnalysisInput(input);
  assert.deepEqual(result.analysis, { config_id: "cfg-shared", vehicle_profile_id: "server-fire-engine" });
  assert.equal(JSON.stringify(result.manifest).includes("measurement_input"), false);
  assert.equal(JSON.stringify(result.manifest).includes('"roi"'), false);
});

test("expectations and connection IDs remain explicit, with only the agreed scenario categories", () => {
  assert.deepEqual(EXPECTED_ANALYSIS_OUTCOMES, ["normal", "detour", "blocked", "analysis_unavailable"]);
  for (const expectedOutcome of EXPECTED_ANALYSIS_OUTCOMES) {
    assert.equal(buildAnalysisInput({ ...fixture(), expectedOutcome }).manifest.expected_result.scenario, expectedOutcome);
  }
  for (const expectedOutcome of ["passable", "impassable", "review_required"]) {
    assert.throws(() => buildAnalysisInput({ ...fixture(), expectedOutcome }), /기대 결과/);
  }
  for (const [key, value] of [["expectedOutcome", ""], ["expectedBasis", " "], ["configId", ""],
    ["vehicleProfileId", ""], ["privacyReviewRef", ""], ["scenarioId", ""], ["sceneVersion", ""]]) {
    assert.throws(() => buildAnalysisInput({ ...fixture(), [key]: value }));
  }
  const multiline = "도로 오른쪽에 상자 배치\n남은 통로와 차량 제원 비교";
  assert.equal(buildAnalysisInput({ ...fixture(), expectedBasis: multiline }).manifest.expected_result.basis, multiline);
});

test("temporary server profile width mismatch stays in manifest and does not alter scene dimensions", () => {
  assert.deepEqual(ANALYSIS_TRIAL_DEFAULTS, {
    configId: "cfg-segformer-b2-corridor-v1", vehicleProfileId: "vehicle-midsize-pumper-team-v1",
    decisionWidthM: 2.5, sceneModelWidthM: 2.31,
  });
  assert.ok(Object.isFrozen(ANALYSIS_TRIAL_DEFAULTS));
  const input = fixture();
  input.configId = ANALYSIS_TRIAL_DEFAULTS.configId;
  input.vehicleProfileId = ANALYSIS_TRIAL_DEFAULTS.vehicleProfileId;
  input.capture.metadata.placement_snapshot.placements[0].dimensions_m.width = 2.31;
  const before = JSON.stringify(input.capture.metadata);
  const result = buildAnalysisInput(input);
  assert.deepEqual(result.manifest.vehicle_width_context, {
    vehicle_profile_id: input.vehicleProfileId, decision_width_m: 2.5, scene_model_width_m: 2.31,
    status: "TEMPORARY_PROFILE_MODEL_WIDTH_MISMATCH", scene_model_modified: false,
  });
  assert.equal(result.manifest.capture.placement_snapshot.placements[0].dimensions_m.width, 2.31);
  assert.equal(JSON.stringify(input.capture.metadata), before);
  assert.equal(Object.hasOwn(result.analysis, "vehicle_width_context"), false);
  assert.equal(result.manifest.expected_result.expected_free_width_m, null);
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
  assert.equal(result.manifest.expected_result.scenario, "analysis_unavailable");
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
