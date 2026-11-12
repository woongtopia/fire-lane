import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildCaptureMetadata, openCaptureFolder, readCaptureAvailability, saveCaptureFrame } from "./capture-client.js";
import { ROAD_MASK_CONTRACT } from "./capture-frame.js";
import { createCctvFaultSimulation, describeCctvFault,
  LENS_OBSCURATION_EFFECT_REVISION, LENS_OBSCURATION_REGIONS } from "./fault-simulation.js";
import { VEHICLE_CATALOG } from "../vehicles/catalog.js";
import { createTrialState } from "../vehicles/playground/state.js";
import { syntheticTrialRoad } from "../fixtures/trial-road.js";
import { describeWeather } from "../weather/weather.js";
import { describeTimeOfDay } from "../lighting/time-of-day.js";
import { ROAD_SIDE_WALL_SPEC } from "../gis/roadside-walls.js";
import { REGISTERED_GCTV_ONLY, getCaptureRegistrationError } from "./camera-registration.js";

const response = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
const saved = { filename: "GCTV_14_20261014_153000.png", directory: "/tmp/test-captures", width: 1920, height: 1080 };

test("folder opening sends only the selected GCTV number in an explicit POST", async () => {
  const opened = { opened: true, gctv_number: 14, directory: "C:\\촬영 저장\\GCTV14" };
  let calls = 0;
  const result = await openCaptureFolder({ gctvNumber: 14, fetcher: async (url, options) => {
    calls++;
    assert.equal(url, "/api/scene3d/captures/open-folder");
    assert.equal(options.method, "POST");
    assert.equal(options.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(options.body), { gctv_number: 14 });
    assert.ok(options.signal instanceof AbortSignal);
    return response(opened);
  } });
  assert.deepEqual(result, opened);
  assert.equal(calls, 1);
});

test("folder opening rejects invalid numbers before sending a request", async () => {
  for (const gctvNumber of [undefined, true, 0, 1.5, 1000000, "../outside"]) {
    await assert.rejects(openCaptureFolder({ gctvNumber, fetcher: () => assert.fail("must not fetch") }), /GCTV 번호/);
  }
});

test("folder opening surfaces unsupported, missing and denied targets and rejects a mismatched success", async () => {
  for (const [status, message] of [[501, "Windows PC에서만 지원"], [404, "먼저 저장해 주세요"], [403, "지정 위치 밖"]]) {
    await assert.rejects(openCaptureFolder({ gctvNumber: 14, fetcher: async () => response({ error: message }, status) }),
      (error) => error.message === message);
  }
  for (const invalid of [null, {}, { opened: false, gctv_number: 14, directory: "C:\\captures" },
    { opened: true, gctv_number: 3, directory: "C:\\captures\\GCTV3" },
    { opened: true, gctv_number: 14, directory: " " }]) {
    await assert.rejects(openCaptureFolder({ gctvNumber: 14, fetcher: async () => response(invalid) }), /응답의 GCTV/);
  }
});

test("capture availability accepts only an enabled 1920×1080 target and surfaces the server's reason", async () => {
  const target = { available: true, directory: "/tmp/test-captures", width: 1920, height: 1080 };
  assert.deepEqual(await readCaptureAvailability(async (url, options) => {
    assert.equal(url, "/api/scene3d/captures");
    assert.equal(options.cache, "no-store");
    return response(target);
  }), target);
  await assert.rejects(readCaptureAvailability(async () => response({ available: false, message: "저장 폴더 미지정" })), /저장 폴더 미지정/);
  await assert.rejects(readCaptureAvailability(async () => response({ ...target, width: 640 })), /사진 크기/);
  await assert.rejects(readCaptureAvailability(async () => response({ message: "접근 거부" }, 403)), /접근 거부/);
});

test("direction-aware capture refuses an old server until it advertises the filename scheme", async () => {
  const target = { available: true, directory: "/tmp/test-captures", width: 1920, height: 1080,
    road_mask: ROAD_MASK_CONTRACT };
  for (const filename_scheme of [undefined, "gctv-v1", ""]) {
    await assert.rejects(readCaptureAvailability(async () => response({ ...target, filename_scheme }),
      { requireRoadMask: true, requireDirectionNames: true }), /GCTV 방향별 파일명.*서버.*다시 실행/);
  }
  const capable = { ...target, filename_scheme: "gctv-direction-v1" };
  assert.deepEqual(await readCaptureAvailability(async () => response(capable),
    { requireRoadMask: true, requireDirectionNames: true }), capable);
});

test("registered captures record the UI direction number separately from the stable direction ID and heading", () => {
  const input = { selection: { siteId: "gis-3", directionId: "gis-3:road-east",
    config: { heading_deg: 72.948383 } }, gctvNumber: 3, directionNumber: 2,
    placementSnapshot: {}, site: {}, cameraData: {}, appearanceMode: "realistic" };
  const metadata = buildCaptureMetadata(input);
  input.directionNumber = 1;
  input.selection.directionId = "gis-3:road-north";
  input.selection.config.heading_deg = 2;
  assert.equal(metadata.camera.direction_number, 2);
  assert.equal(metadata.camera.display_label, "GCTV 3-2");
  assert.equal(metadata.camera.direction_id, "gis-3:road-east");
  assert.equal(metadata.camera.config.heading_deg, 72.948383);
  for (const directionNumber of [null, true, 0, -1, 1.5, "2", NaN, Infinity, 1000000]) {
    assert.throws(() => buildCaptureMetadata({ ...input, directionNumber }), /GCTV 방향 번호/);
  }
  assert.throws(() => buildCaptureMetadata({ ...input, selection: {} }), /방향 ID/);
  const legacy = buildCaptureMetadata({ ...input, directionNumber: undefined });
  assert.equal(Object.hasOwn(legacy.camera, "direction_number"), false, "old callers do not invent a direction");
});

test("capture metadata is a deep snapshot of the selected camera, trial obstacles and actual source hashes", () => {
  const input = {
    roadsideWalls: structuredClone(ROAD_SIDE_WALL_SPEC),
    selection: { siteId: "gis-14", directionId: "gis-14:branch-a", settingsStatus: "TRIAL_NOT_FIELD_VERIFIED",
      config: { position: [2, 3], height_m: 5, tilt_deg: 20, horizontal_fov_deg: 60 },
      pose: { position: [2, 5, -3], forward: [1, 0, 0] } },
    gctvNumber: 14, capturedAt: "2026-10-14T06:30:00.000Z", appearanceMode: "realistic",
    placementSnapshot: { placements: [{ id: "trial-obstacle-1", source_kind: "OBSTACLE_TRIAL",
      object_role: "obstruction", center_m: [4, 5], dimensions_m: { length: 2, width: 2, height: 2 } }],
      value_status: "TEST", area_basis: "DISPLAY_ROAD_SURFACE", road_check: "DISPLAY_ROAD_UNION_CONTAINMENT" },
    site: { kind: "REAL_GIS_REVIEW", version: 1, frame: { units: "m" }, bounds: [-50, -50, 50, 50],
      sources: [{ path: "segments.geojson", sha256: "a".repeat(64) }],
      area_expansion: { selection: { scope_sha256: "b".repeat(64) } } },
    cameraData: { site_sha256: "c".repeat(64), camera_expansion: {
      base_cameras_sha256: "d".repeat(64), gis_expansion_sha256: "e".repeat(64) } },
  };
  const metadata = buildCaptureMetadata(input);
  input.selection.config.position[0] = 999;
  input.selection.pose.position[0] = 999;
  input.placementSnapshot.placements[0].dimensions_m.length = 999;
  input.site.sources[0].sha256 = "changed";
  input.roadsideWalls.height_m = 2;
  assert.equal(metadata.source_kind, "simulation");
  assert.equal(metadata.camera.gctv_number, 14);
  assert.equal(metadata.camera.direction_id, "gis-14:branch-a");
  assert.equal(metadata.camera.config.position[0], 2);
  assert.equal(metadata.camera.pose.position[0], 2);
  assert.equal(metadata.camera.settings_status, "TRIAL_NOT_FIELD_VERIFIED");
  assert.equal(metadata.camera.lens_distortion, "NOT_APPLIED_UNCALIBRATED");
  assert.equal(metadata.placement_snapshot.placements[0].dimensions_m.length, 2);
  assert.equal(metadata.placement_snapshot.area_basis, "DISPLAY_ROAD_SURFACE");
  assert.equal(metadata.placement_snapshot.road_check, "DISPLAY_ROAD_UNION_CONTAINMENT");
  assert.equal(metadata.scene.sources[0].sha256, "a".repeat(64));
  assert.equal(metadata.scene.gis_expansion_sha256, "e".repeat(64));
  assert.deepEqual(metadata.scene.roadside_walls, ROAD_SIDE_WALL_SPEC);
  assert.equal(metadata.validation.passability, null);
  assert.equal(metadata.validation.ai_analysis, "NOT_RUN");
});

test("user-installed camera metadata freezes position, rotated heading and session without claiming a GIS source", () => {
  const selection = { siteId: "virtual-cctv-session-105", directionId: "virtual-cctv-session-105-direction-1",
    settingsStatus: "TRIAL_NOT_FIELD_VERIFIED", config: { position: [15, 20], height_m: 5, heading_deg: 180, tilt_deg: 20 },
    pose: { position: [15, 5, -20] }, installation: { kind: "USER_PLACED_VIRTUAL", position_status: "USER_PLACED_VIRTUAL",
      session_id: "session", number: 105, display_number: 1, display_name: "가상 CCTV 1", is_actual: true } };
  const metadata = buildCaptureMetadata({ selection, gctvNumber: 105, directionNumber: 1, placementSnapshot: {}, site: {}, cameraData: {},
    appearanceMode: "realistic", roadMask: true });
  selection.config.position[0] = 30;
  selection.config.heading_deg = 270;
  selection.installation.session_id = "changed-after-capture";
  selection.installation.display_number = 2;
  selection.installation.display_name = "가상 CCTV 2";
  assert.deepEqual(metadata.camera.installation, { kind: "USER_PLACED_VIRTUAL", position_status: "USER_PLACED_VIRTUAL",
    session_id: "session", number: 105, display_number: 1, display_name: "가상 CCTV 1" });
  assert.equal(metadata.camera.position_status, "USER_PLACED_VIRTUAL");
  assert.equal(metadata.camera.cctv_site_id, null);
  assert.equal(metadata.camera.source_feature_index, null);
  assert.equal(metadata.camera.registration_reason, REGISTERED_GCTV_ONLY);
  assert.deepEqual(metadata.camera.config.position, [15, 20]);
  assert.equal(metadata.camera.config.heading_deg, 180);
  assert.equal(metadata.camera.config.height_m, 5);
  assert.equal(metadata.camera.config.tilt_deg, 20);
  assert.equal(metadata.camera.gctv_number, 105);
  assert.equal(metadata.camera.display_number, 1);
  assert.equal(metadata.camera.display_name, "가상 CCTV 1");
  assert.equal(metadata.camera.display_label, "가상 CCTV 1");
  assert.equal(Object.hasOwn(metadata.camera, "direction_number"), false, "virtual cameras retain their existing filenames");
  assert.equal(metadata.camera.site_id, "virtual-cctv-session-105");
  assert.equal(metadata.source_kind, "simulation");
  assert.equal(metadata.validation.real_camera_match, "NOT_VERIFIED");
  assert.equal(metadata.validation.ai_analysis, "NOT_RUN");
  assert.equal(metadata.validation.passability, null);
  assert.equal(metadata.road_mask.real_world_ground_truth, false);
});

test("registered virtual capture freezes the server scenario, camera and road without claiming a GIS source index", () => {
  const id = "virtual-cctv-session-105";
  const registration = { scenario_id: "scenario-abcd", api_base: "https://api.example.test/api/v1", camera_id: id,
    display_number: 1, longitude: 126.92676, latitude: 35.14899, heading_deg: 180, road_segment_id: "DM-virtual-test" };
  const selection = { siteId: id, directionId: `${id}-direction-1`,
    settingsStatus: "TRIAL_NOT_FIELD_VERIFIED", config: { position: [15, 20], height_m: 5, heading_deg: 180, tilt_deg: 20 },
    pose: { position: [15, 5, -20] }, installation: { kind: "USER_PLACED_VIRTUAL", position_status: "USER_PLACED_VIRTUAL",
      session_id: "session", number: 105, display_number: 1, display_name: "가상 CCTV 1" } };
  const metadata = buildCaptureMetadata({ selection, gctvNumber: 105, placementSnapshot: {}, site: {}, cameraData: {},
    appearanceMode: "realistic", roadMask: true, virtualRegistration: registration });
  registration.camera_id = "virtual-cctv-changed-106"; registration.road_segment_id = "DM-changed";
  registration.scenario_id = "scenario-ffff"; selection.config.heading_deg = 270;
  assert.equal(metadata.camera.cctv_site_id, id);
  assert.equal(metadata.camera.source_feature_index, null);
  assert.equal(metadata.camera.server_registration.camera_id, id);
  assert.equal(metadata.camera.server_registration.scenario_id, "scenario-abcd");
  assert.equal(metadata.camera.server_registration.road_segment_id, "DM-virtual-test");
  assert.equal(metadata.camera.server_registration.heading_deg, 180);
  assert.equal(metadata.camera.config.heading_deg, 180);
  assert.equal(getCaptureRegistrationError(metadata.camera), null);
  assert.equal(metadata.validation.real_camera_match, "NOT_VERIFIED");
});

test("user-installed capture provenance rejects mismatched folders or missing sessions while legacy metadata stays unchanged", () => {
  const installation = { kind: "USER_PLACED_VIRTUAL", position_status: "USER_PLACED_VIRTUAL",
    session_id: "session", number: 105, display_number: 1, display_name: "가상 CCTV 1" };
  const input = { selection: { installation }, gctvNumber: 105, placementSnapshot: {}, site: {}, cameraData: {},
    appearanceMode: "realistic" };
  for (const changes of [{ number: 104 }, { number: 1000000 }, { number: 1.5 }, { session_id: "" },
    { session_id: null }, { kind: "GIS_REGISTERED" }, { position_status: "GIS_POSITION_UNVERIFIED" },
    ...[undefined, null, 0, -1, 1.5, NaN, Infinity, 1000000, "1"].map((display_number) => ({ display_number })),
    { display_name: "GCTV 105" }, { display_name: "가상 CCTV 2" }, { display_name: undefined }]) {
    assert.throws(() => buildCaptureMetadata({ ...input, selection: { installation: { ...installation, ...changes } } }),
      /설치 CCTV.*촬영 번호/);
  }
  const legacy = buildCaptureMetadata({ ...input, selection: {} });
  assert.equal(Object.hasOwn(legacy.camera, "installation"), false);
  assert.equal(Object.hasOwn(legacy.camera, "position_status"), false);
  assert.equal(Object.hasOwn(legacy.camera, "display_number"), false);
  assert.equal(Object.hasOwn(legacy.camera, "display_name"), false);
});

test("virtual CCTV 1 uploads and opens storage 105 without reusing the registered GCTV 1 folder", async () => {
  const installation = { kind: "USER_PLACED_VIRTUAL", position_status: "USER_PLACED_VIRTUAL",
    session_id: "session", number: 105, display_number: 1, display_name: "가상 CCTV 1" };
  const metadata = buildCaptureMetadata({ selection: { installation }, gctvNumber: 105,
    placementSnapshot: {}, site: {}, cameraData: {}, appearanceMode: "realistic" });
  await saveCaptureFrame({ blob: new Blob(["test PNG payload"], { type: "image/png" }), gctvNumber: 105,
    metadata, fetcher: async (_url, options) => {
      const body = JSON.parse(options.body);
      assert.equal(body.gctv_number, 105);
      assert.equal(body.metadata.camera.gctv_number, 105);
      assert.equal(body.metadata.camera.display_number, 1);
      assert.equal(body.metadata.camera.display_name, "가상 CCTV 1");
      return response({ ...saved, filename: "GCTV105_1.png", directory: "/tmp/test-captures/GCTV105" }, 201);
    } });
  await openCaptureFolder({ gctvNumber: 105, fetcher: async (_url, options) => {
    assert.deepEqual(JSON.parse(options.body), { gctv_number: 105 });
    return response({ opened: true, gctv_number: 105, directory: "/tmp/test-captures/GCTV105" });
  } });
});

test("capture uploads all three fire engines with their registered dimensions and representative versus upper-limit sources", async () => {
  const profiles = VEHICLE_CATALOG.filter((item) => item.role === "fire_engine")
    .map((item) => JSON.parse(readFileSync(new URL(`../vehicles/generated/${item.profileFile}`, import.meta.url), "utf8")));
  const site = { kind: "SYNTHETIC_FIXTURE", version: 1, frame: { units: "m" },
    bounds: [-100, -100, 100, 100], sources: [], buildings: [], roads: syntheticTrialRoad([-100, -100, 100, 100]) };
  const state = createTrialState({ site, profiles });
  const records = profiles.map((profile, index) => {
    const result = state.add([20 * index, 0], 0, undefined, profile.model_id);
    assert.equal(result.ok, true);
    return result.record;
  });
  const placementSnapshot = state.snapshot(), expected = structuredClone(placementSnapshot);
  const metadata = buildCaptureMetadata({
    selection: { siteId: "test-site", directionId: "test-north", settingsStatus: "TRIAL_NOT_FIELD_VERIFIED",
      config: { position: [0, 0], height_m: 5 }, pose: { position: [0, 5, 0] } },
    gctvNumber: 1, placementSnapshot, site, cameraData: { site_sha256: "a".repeat(64) }, appearanceMode: "realistic",
  });
  let uploaded;
  const pending = saveCaptureFrame({ blob: new Blob(["test PNG payload"], { type: "image/png" }), gctvNumber: 1,
    metadata, fetcher: async (_url, options) => { uploaded = JSON.parse(options.body); return response(saved, 201); } });
  state.remove(records[2].id);
  profiles[0].source.dimension_status = "changed after capture";
  placementSnapshot.placements[1].model_source.ledger_ref = "changed after capture";
  await pending;
  const captured = uploaded.metadata.placement_snapshot;
  assert.deepEqual(captured, expected);
  assert.equal(captured.placements.length, 3);
  assert.ok(captured.placements.every((record) => record.object_role === "fire_engine" && record.size_basis === "BODY_ONLY"));
  assert.deepEqual(captured.placements.map((record) => record.dimensions_m), [
    { length: 7.54, width: 2.31, height: 2.97 },
    { length: 5.2, width: 1.9, height: 2.8 },
    { length: 8.5, width: 2.5, height: 3.8 },
  ]);
  assert.deepEqual(captured.placements.map((record) => record.model_source.dimension_status), [
    "DOCUMENT_REPRESENTATIVE_VALUES", "SPECIFICATION_UPPER_LIMITS", "SPECIFICATION_UPPER_LIMITS",
  ]);
  assert.deepEqual(captured.placements.map((record) => record.model_source.source_hash_reverified), [true, false, false]);
  assert.ok(captured.placements.every((record) => record.model_source.width_scope === "SOURCE_UNSPECIFIED"));
  assert.equal(uploaded.metadata.validation.passability, null);
  assert.equal(uploaded.metadata.validation.ai_analysis, "NOT_RUN");
});

test("PNG upload preserves every byte across base64 chunks and sends the capture metadata once", async () => {
  const bytes = new Uint8Array(70001).map((_, index) => index % 256);
  const blob = new Blob([bytes], { type: "image/png" });
  const metadata = { kind: "test", camera: { direction_id: "branch-b" } };
  let calls = 0;
  const result = await saveCaptureFrame({ blob, gctvNumber: 14, metadata, fetcher: async (url, options) => {
    calls++;
    assert.equal(url, "/api/scene3d/captures");
    assert.equal(options.method, "POST");
    assert.equal(options.headers["Content-Type"], "application/json");
    const body = JSON.parse(options.body);
    assert.equal(body.gctv_number, 14);
    assert.deepEqual(body.metadata, metadata);
    assert.deepEqual(new Uint8Array(Buffer.from(body.image_base64, "base64")), bytes);
    return response(saved, 201);
  } });
  assert.equal(calls, 1);
  assert.deepEqual(result, saved);
});

test("save errors and malformed completion responses are rejected without silent retries", async () => {
  const blob = new Blob(["png"], { type: "image/png" });
  let calls = 0;
  const fetcher = async () => { calls++; return response({ message: "저장 공간 부족" }, 500); };
  await assert.rejects(saveCaptureFrame({ blob, gctvNumber: 1, metadata: {}, fetcher }), /저장 공간 부족/);
  assert.equal(calls, 1);
  await assert.rejects(saveCaptureFrame({ blob, gctvNumber: 1, metadata: {}, fetcher: async () => response({}, 201) }), /파일 정보/);
  await assert.rejects(saveCaptureFrame({ blob, gctvNumber: 0, metadata: {}, fetcher }), /GCTV 번호/);
  assert.equal(calls, 1);
});

test("GET and POST preserve the server's string error and structured message without exposing object coercion", async () => {
  const blob = new Blob(["png"], { type: "image/png" });
  for (const [body, expected] of [
    [{ error: "촬영 저장 요청 시간이 초과됐습니다." }, "촬영 저장 요청 시간이 초과됐습니다."],
    [{ error: { message: "저장 권한이 없습니다." } }, "저장 권한이 없습니다."],
    [{ message: "명시한 설명", error: "다른 설명" }, "명시한 설명"],
    [{ error: { code: "NO_MESSAGE" } }, "촬영 저장 요청 실패 (HTTP 500)."],
    [null, "촬영 저장 요청 실패 (HTTP 500)."],
  ]) {
    const fetcher = async () => response(body, 500);
    for (const operation of [
      () => readCaptureAvailability(fetcher),
      () => saveCaptureFrame({ blob, gctvNumber: 14, metadata: {}, fetcher }),
    ]) {
      await assert.rejects(operation, (error) => error.message === expected);
    }
  }
});

test("mask availability rejects old servers with restart instructions and distinguishes synthetic labels from Cityscapes", async () => {
  const target = { available: true, directory: "/tmp/test-captures", width: 1920, height: 1080 };
  await assert.rejects(readCaptureAvailability(async () => response(target), { requireRoadMask: true }), /서버.*다시 실행/);
  const capable = { ...target, road_mask: ROAD_MASK_CONTRACT };
  assert.deepEqual(await readCaptureAvailability(async () => response(capable), { requireRoadMask: true }), capable);
  for (const mask of [
    { ...ROAD_MASK_CONTRACT, label_space: "firelane.visible-road.binary.v1", labels: { nonroad: 0, road: 1 } },
    { ...ROAD_MASK_CONTRACT, labels: { nonroad: 0, road: 1 } },
  ]) {
    await assert.rejects(readCaptureAvailability(async () => response({ ...target, road_mask: mask }),
      { requireRoadMask: true }), /흑백.*서버.*다시 실행/);
  }
  assert.equal(ROAD_MASK_CONTRACT.label_space, "firelane.visible-road.binary.v2");
  assert.equal(ROAD_MASK_CONTRACT.labels.road, 255);
  assert.equal(ROAD_MASK_CONTRACT.model_mapping.road_train_id, 0);
  assert.equal(ROAD_MASK_CONTRACT.model_mapping.sidewalk_included, false);
});

test("directional uploads preserve camera metadata and reject wrong-direction or unpaired success responses", async () => {
  const metadata = { camera: { gctv_number: 14, direction_number: 2,
    direction_id: "gis-14:east", display_label: "GCTV 14-2" } };
  const input = { blob: new Blob(["png"], { type: "image/png" }), gctvNumber: 14, metadata };
  const completion = { ...saved, filename: "GCTV14-2_0001.png",
    metadata_filename: "GCTV14-2_0001.json", relative_path: "GCTV14/GCTV14-2_0001.png" };
  assert.deepEqual(await saveCaptureFrame({ ...input, fetcher: async (_url, options) => {
    assert.deepEqual(JSON.parse(options.body).metadata, metadata);
    return response(completion, 201);
  } }), completion);
  for (const changes of [
    { filename: "GCTV14-1_0001.png" }, { filename: "GCTV14_1.png" },
    { filename: "GCTV15-2_0001.png" }, { filename: "GCTV14-2_0000.png" },
    { filename: "../GCTV14-2_0001.png" }, { filename: "GCTV14-2_1.png" },
    { metadata_filename: "GCTV14-1_0001.json" }, { metadata_filename: undefined },
    { relative_path: "GCTV15/GCTV14-2_0001.png" },
  ]) {
    await assert.rejects(saveCaptureFrame({ ...input,
      fetcher: async () => response({ ...completion, ...changes }, 201) }), /GCTV 방향·파일명/);
  }
  for (const camera of [{ ...metadata.camera, direction_number: 0 },
    { ...metadata.camera, gctv_number: 15 }]) {
    await assert.rejects(saveCaptureFrame({ ...input, metadata: { camera },
      fetcher: () => assert.fail("invalid identity must not upload") }), /GCTV.*번호/);
  }
});

test("paired save posts both exact PNGs and rejects missing, mismatched or mislabeled mask responses", async () => {
  const blob = new Blob(["RGB test bytes"], { type: "image/png" });
  const roadMaskBlob = new Blob(["mask test bytes"], { type: "image/png" });
  const digest = async (blob) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()))]
    .map((value) => value.toString(16).padStart(2, "0")).join("");
  const imageHash = await digest(blob), maskHash = await digest(roadMaskBlob);
  const completion = { ...saved, filename: "GCTV14_1.png", image_sha256: imageHash,
    road_mask: { ...ROAD_MASK_CONTRACT, filename: "GCTV14_1_road_mask.png", width: 1920, height: 1080,
      sha256: "a".repeat(64), transport_sha256: maskHash, paired_image_sha256: imageHash } };
  let calls = 0;
  const input = { blob, roadMaskBlob, gctvNumber: 14, metadata: { road_mask: ROAD_MASK_CONTRACT } };
  const result = await saveCaptureFrame({ ...input, fetcher: async (_url, options) => {
    calls++;
    const body = JSON.parse(options.body);
    assert.equal(Buffer.from(body.image_base64, "base64").toString(), "RGB test bytes");
    assert.equal(Buffer.from(body.road_mask_base64, "base64").toString(), "mask test bytes");
    return response(completion, 201);
  } });
  assert.equal(calls, 1);
  assert.deepEqual(result, completion);
  for (const changes of [
    { road_mask: undefined },
    { road_mask: { ...completion.road_mask, filename: "GCTV14_2_road_mask.png" } },
    { road_mask: { ...completion.road_mask, labels: { road: 0, nonroad: 1 } } },
    { road_mask: { ...completion.road_mask, label_space: "firelane.visible-road.binary.v1", labels: { road: 1, nonroad: 0 } } },
    { road_mask: { ...completion.road_mask, width: 960 } },
    { road_mask: { ...completion.road_mask, paired_image_sha256: "b".repeat(64) } },
    { road_mask: { ...completion.road_mask, transport_sha256: "b".repeat(64) } },
    { image_sha256: "b".repeat(64) },
  ]) {
    await assert.rejects(saveCaptureFrame({ ...input, fetcher: async () => response({ ...completion, ...changes }, 201) }), /마스크.*맞지/);
  }
  await assert.rejects(saveCaptureFrame({ ...input, roadMaskBlob: undefined,
    fetcher: () => assert.fail("missing mask must not write an image-only capture") }), /마스크 PNG/);
});

test("paired metadata records displayed-scene ground truth, exact appearance revision and immutable label definitions", () => {
  const metadata = buildCaptureMetadata({ selection: {}, gctvNumber: 1, placementSnapshot: {},
    site: {}, cameraData: {}, appearanceMode: "realistic", appearanceRevision: "test-road-v2", roadMask: true });
  assert.equal(metadata.version, 2);
  assert.equal(metadata.scene.appearance_revision, "test-road-v2");
  assert.equal(metadata.road_mask.basis, "DISPLAYED_SCENE_GEOMETRY");
  assert.equal(metadata.road_mask.real_world_ground_truth, false);
  assert.equal(metadata.road_mask.visibility, "VISIBLE_ONLY");
  assert.deepEqual(metadata.road_mask.labels, { nonroad: 0, road: 255 });
  metadata.road_mask.labels.road = 99;
  assert.equal(ROAD_MASK_CONTRACT.labels.road, 255);
});

test("lens capture metadata snapshots the simulated fault, exact effect and unusable input without inventing an AI verdict", async () => {
  const faultSimulation = { ...describeCctvFault("gis-14", "lens_obscured", "gis-14:north"),
    is_mock: false, is_actual_failure: true, analysis_status: "SUCCESS", passability: true };
  const metadata = buildCaptureMetadata({ selection: { siteId: "gis-14", directionId: "gis-14:north" }, gctvNumber: 14,
    placementSnapshot: {}, site: {}, cameraData: {}, appearanceMode: "realistic", roadMask: true, faultSimulation });
  faultSimulation.mode = "normal";
  faultSimulation.direction_id = "gis-14:south";
  faultSimulation.reason = "changed after capture";
  assert.equal(metadata.image.overlays, "SIMULATED_LENS_OBSCURATION");
  assert.equal(metadata.fault_simulation.mode, "lens_obscured");
  assert.equal(metadata.fault_simulation.direction_id, "gis-14:north");
  assert.equal(metadata.camera.direction_id, "gis-14:north");
  assert.equal(metadata.fault_simulation.is_mock, true);
  assert.equal(metadata.fault_simulation.is_actual_failure, false);
  assert.equal(metadata.fault_simulation.analysis_status, "NOT_RUN");
  assert.equal(metadata.fault_simulation.passability, null);
  assert.equal(metadata.fault_simulation.effect.revision, LENS_OBSCURATION_EFFECT_REVISION);
  assert.equal(metadata.fault_simulation.effect.basis, "ARBITRARY_TEST_PRESET_NOT_MEASURED");
  assert.equal(metadata.fault_simulation.effect.road_mask_semantics, "OPAQUE_LENS_REGIONS_AS_NONROAD_0");
  assert.deepEqual(metadata.fault_simulation.effect.regions_normalized, LENS_OBSCURATION_REGIONS);
  assert.equal(metadata.validation.analysis_input_usable, false);
  assert.equal(metadata.validation.input_reason_code, "SIMULATED_LENS_OBSCURED");
  assert.equal(metadata.validation.ai_analysis, "NOT_RUN");
  assert.equal(metadata.validation.passability, null);
  metadata.fault_simulation.effect.regions_normalized[0].x = 99;
  assert.equal(LENS_OBSCURATION_REGIONS[0].x, 0.12);
  delete metadata.road_mask;
  let uploaded;
  await saveCaptureFrame({ blob: new Blob(["simulated dirty PNG"], { type: "image/png" }),
    gctvNumber: 14, metadata, fetcher: async (_url, options) => {
      uploaded = JSON.parse(options.body).metadata;
      return response(saved, 201);
    } });
  assert.deepEqual(uploaded, JSON.parse(JSON.stringify(metadata)));
});

test("normal fault snapshots add no image effect and metadata rejects a fault from another camera site", () => {
  const input = { selection: { siteId: "gis-1", directionId: "gis-1:north" }, gctvNumber: 1, placementSnapshot: {},
    site: {}, cameraData: {}, appearanceMode: "realistic" };
  const legacy = buildCaptureMetadata(input);
  assert.equal(Object.hasOwn(legacy, "fault_simulation"), false);
  const normal = buildCaptureMetadata({ ...input, faultSimulation: describeCctvFault("gis-1", "normal", "gis-1:north") });
  assert.equal(normal.image.overlays, "NONE");
  assert.equal(normal.fault_simulation.warning, false);
  assert.equal(normal.fault_simulation.direction_id, "gis-1:north");
  assert.equal(Object.hasOwn(normal.fault_simulation, "effect"), false);
  assert.equal(normal.validation.analysis_input_usable, true);
  assert.equal(normal.validation.ai_analysis, "NOT_RUN");
  assert.throws(() => buildCaptureMetadata({ ...input,
    faultSimulation: describeCctvFault("gis-2", "lens_obscured", "gis-2:north") }),
    /촬영 지점.*다릅니다/);
});

test("offline fault metadata cannot upload a fabricated PNG or trigger a save request", async () => {
  const metadata = buildCaptureMetadata({ selection: { siteId: "gis-1", directionId: "gis-1:north" }, gctvNumber: 1,
    placementSnapshot: {}, site: {}, cameraData: {}, appearanceMode: "realistic",
    faultSimulation: describeCctvFault("gis-1", "camera_offline", "gis-1:north") });
  assert.equal(metadata.validation.input_reason_code, "SIMULATED_CAMERA_OFFLINE");
  assert.equal(metadata.validation.analysis_input_usable, false);
  await assert.rejects(saveCaptureFrame({ blob: new Blob(["fake image"], { type: "image/png" }),
    gctvNumber: 1, metadata, fetcher: () => assert.fail("offline cannot save a fabricated image") }),
  /입력 영상이 없어/);
});

test("capture metadata rejects a different direction or an unscoped fault even when the camera site matches", () => {
  const input = { selection: { siteId: "gis-1", directionId: "gis-1:north" }, gctvNumber: 1,
    placementSnapshot: {}, site: {}, cameraData: {}, appearanceMode: "realistic" };
  for (const mode of ["normal", "camera_offline", "lens_obscured"]) {
    assert.throws(() => buildCaptureMetadata({ ...input,
      faultSimulation: describeCctvFault("gis-1", mode, "gis-1:south") }), /방향 ID가 다릅니다/);
    assert.throws(() => buildCaptureMetadata({ ...input,
      faultSimulation: describeCctvFault("gis-1", mode) }), /방향 ID가 필요합니다/);
    assert.throws(() => buildCaptureMetadata({ ...input, selection: { siteId: "gis-1" },
      faultSimulation: describeCctvFault("gis-1", mode, "gis-1:north") }), /방향 ID가 다릅니다/);
  }
});

test("same-site camera directions capture independent fault and normal records with immutable screen identities", () => {
  const faults = createCctvFaultSimulation();
  faults.set("gis-1", "gis-1:north", "lens_obscured");
  const input = { gctvNumber: 1, placementSnapshot: {}, site: {}, cameraData: {}, appearanceMode: "realistic" };
  const capture = (directionId) => buildCaptureMetadata({ ...input, selection: { siteId: "gis-1", directionId },
    faultSimulation: faults.get("gis-1", directionId) });
  const north = capture("gis-1:north"), south = capture("gis-1:south");
  assert.equal(north.fault_simulation.mode, "lens_obscured");
  assert.equal(north.image.overlays, "SIMULATED_LENS_OBSCURATION");
  assert.equal(north.validation.analysis_input_usable, false);
  assert.equal(south.fault_simulation.mode, "normal");
  assert.equal(south.image.overlays, "NONE");
  assert.equal(south.validation.analysis_input_usable, true);
  for (const [metadata, direction] of [[north, "gis-1:north"], [south, "gis-1:south"]]) {
    assert.equal(metadata.fault_simulation.site_id, "gis-1");
    assert.equal(metadata.fault_simulation.direction_id, direction);
    assert.equal(metadata.camera.direction_id, direction);
    assert.equal(metadata.fault_simulation.is_mock, true);
    assert.equal(metadata.fault_simulation.is_actual_failure, false);
    assert.equal(metadata.validation.ai_analysis, "NOT_RUN");
    assert.equal(metadata.validation.passability, null);
  }
  faults.set("gis-1", "gis-1:south", "camera_offline");
  faults.clear("gis-1", "gis-1:north");
  assert.equal(north.fault_simulation.mode, "lens_obscured");
  assert.equal(south.fault_simulation.mode, "normal");
  assert.equal(capture("gis-1:south").fault_simulation.mode, "camera_offline");
  assert.equal(capture("gis-1:north").fault_simulation.mode, "normal");
});

test("weather metadata freezes the exact atmospheric preset and precipitation phase without claiming measured weather or analysis", () => {
  const weather = { mode: "rain", strength: 0.7, phase_s: 12.5, is_mock: false, is_measured: true };
  const expected = describeWeather(weather);
  const metadata = buildCaptureMetadata({ selection: {}, gctvNumber: 1, placementSnapshot: {},
    site: {}, cameraData: {}, appearanceMode: "realistic", roadMask: true, weather });
  weather.mode = "snow";
  weather.strength = 0.1;
  weather.phase_s = 99;
  assert.deepEqual(metadata.weather, expected);
  assert.equal(metadata.weather.source_kind, "SIMULATION");
  assert.equal(metadata.weather.is_mock, true);
  assert.equal(metadata.weather.is_measured, false);
  assert.equal(metadata.weather.basis, "ARBITRARY_VISUAL_PRESET_NOT_MEASURED");
  assert.equal(metadata.weather.mask_semantics, "GEOMETRIC_VISIBLE_ROAD_WEATHER_ATTENUATION_IGNORED");
  assert.equal(metadata.image.overlays, "SIMULATED_RAIN");
  assert.equal(metadata.validation.ai_analysis, "NOT_RUN");
  assert.equal(metadata.validation.passability, null);
  assert.equal(metadata.road_mask.visibility, "VISIBLE_ONLY");
  metadata.weather.preset.fog_density_per_m = 99;
  assert.notEqual(describeWeather({ mode: "rain", strength: 0.7 }).preset.fog_density_per_m, 99);
});

test("rain and snow metadata records overlay order before lens dirt while legacy and nonprecipitating weather add no particles", () => {
  const input = { selection: { siteId: "gis-1", directionId: "gis-1:north" }, gctvNumber: 1,
    placementSnapshot: {}, site: {}, cameraData: {}, appearanceMode: "realistic" };
  assert.equal(Object.hasOwn(buildCaptureMetadata(input), "weather"), false);
  for (const mode of ["rain", "snow"]) {
    const metadata = buildCaptureMetadata({ ...input, weather: { mode, strength: 0.4, phase_s: 3 },
      faultSimulation: describeCctvFault("gis-1", "lens_obscured", "gis-1:north") });
    assert.equal(metadata.image.overlays, `SIMULATED_${mode.toUpperCase()}+SIMULATED_LENS_OBSCURATION`);
    assert.equal(metadata.weather.phase_s, 3);
    assert.equal(metadata.fault_simulation.direction_id, "gis-1:north");
  }
  for (const mode of ["clear", "overcast", "fog"]) {
    const metadata = buildCaptureMetadata({ ...input, weather: { mode, strength: 0.4, phase_s: 3 } });
    assert.equal(metadata.image.overlays, "NONE");
    assert.equal(metadata.weather.phase_s, 0);
  }
  const dry = buildCaptureMetadata({ ...input, weather: { mode: "rain", strength: 0, phase_s: 99 } });
  assert.equal(dry.image.overlays, "NONE");
  assert.equal(dry.weather.phase_s, 0);
});

function captureLighting(period = "night") {
  const time = structuredClone(describeTimeOfDay({ period }));
  time.weather_coupling = "TIME_BASELINE_THEN_WEATHER";
  time.weather = { mode: "clear", strength: 0 };
  time.atmosphere = { background_color: time.sky.background_color, fog_color: null, fog_density_per_m: 0,
    sun_intensity: time.sun.intensity, sky_intensity: time.sky.intensity, exposure: time.exposure };
  Object.assign(time.shadow, { enabled: time.sun.intensity > 0, focus_m: [10, 20],
    sun_position_world_m: [10, 200, -20],
    camera: { left: -70, right: 70, bottom: -70, top: 100, near: 0.5, far: 600 } });
  return { time_of_day: time, streetlights: {
    schema: "firelane.gis-streetlights.v1", revision: "gis-lightpoles-v1",
    source_kind: "GIS_POSITION_WITH_SIMULATED_LIGHTS", position_status: "GIS_SOURCE_NO_SNAP", is_measured: false,
    period, enabled: time.streetlights_enabled,
    source: { path: "web/data/lightpoles.geojson", sha256: "a".repeat(64), count: 1143 },
    frame: { metric_crs: "EPSG:5186", origin: [193319, 283487], units: "m", ground_axes: ["east", "north"] },
    rendered_count: 1000, outside_count: 143, active_ids: time.streetlights_enabled ? ["lightpole-record:2"] : [],
    parameters: { height_m: 6, arm_length_m: 0.8, pole_radius_m: 0.07, light_intensity_cd: 900,
      light_distance_m: 32, light_angle_rad: Math.PI / 3, light_penumbra: 0.8, light_decay: 2,
      max_active_lights: 8, selection_radius_m: 100, cast_shadow: false,
      orientation_basis: "NEAREST_GIS_ROAD_DISPLAY_CENTERLINE" },
  } };
}

test("lighting capture keeps the exact camera-specific shadow and GIS lamp selection independently of later edits", () => {
  const input = { selection: {}, gctvNumber: 1, placementSnapshot: {}, site: {}, cameraData: {}, appearanceMode: "realistic" };
  assert.equal(Object.hasOwn(buildCaptureMetadata(input), "lighting"), false);
  for (const period of ["morning", "day", "evening", "night"]) {
    const lighting = captureLighting(period), expected = structuredClone(lighting);
    const metadata = buildCaptureMetadata({ ...input, lighting, roadMask: true });
    lighting.time_of_day.shadow.focus_m[0] = 900;
    lighting.streetlights.active_ids.push("lightpole-record:20");
    lighting.streetlights.source.sha256 = "b".repeat(64);
    assert.deepEqual(metadata.lighting, expected);
    assert.equal(metadata.validation.ai_analysis, "NOT_RUN");
    assert.equal(metadata.validation.passability, null);
    assert.equal(metadata.road_mask.real_world_ground_truth, false);
  }
});

test("explicit shadow OFF preserves daylight and legacy records keep their original rule", () => {
  const input = { selection: {}, gctvNumber: 1, placementSnapshot: {}, site: {}, cameraData: {}, appearanceMode: "realistic" };
  for (const period of ["day", "night"]) {
    const lighting = captureLighting(period), sun = structuredClone(lighting.time_of_day.sun);
    Object.assign(lighting.time_of_day.shadow, { requested_enabled: false, enabled: false });
    const saved = buildCaptureMetadata({ ...input, lighting }).lighting;
    assert.deepEqual(saved.time_of_day.sun, sun);
    assert.equal(saved.time_of_day.shadow.requested_enabled, false);
    assert.equal(saved.time_of_day.shadow.enabled, false);
  }
  for (const requested of [null, 0, 1, "false"]) {
    const lighting = captureLighting("day");
    Object.assign(lighting.time_of_day.shadow, { requested_enabled: requested, enabled: false });
    assert.throws(() => buildCaptureMetadata({ ...input, lighting }), /그림자/);
  }
  for (const requested of [undefined, true, false]) {
    const lighting = captureLighting("day");
    if (requested !== undefined) lighting.time_of_day.shadow.requested_enabled = requested;
    lighting.time_of_day.shadow.enabled = requested === false;
    assert.throws(() => buildCaptureMetadata({ ...input, lighting }), /그림자/);
  }
  const night = captureLighting("night");
  Object.assign(night.time_of_day.shadow, { requested_enabled: true, enabled: true });
  assert.throws(() => buildCaptureMetadata({ ...input, lighting: night }), /그림자/);
});

test("lighting metadata rejects malformed or falsely measured lighting before an image can be saved", () => {
  const input = { selection: {}, gctvNumber: 1, placementSnapshot: {}, site: {}, cameraData: {}, appearanceMode: "realistic" };
  for (const corrupt of [
    (x) => { x.time_of_day.period = "noon"; },
    (x) => { x.time_of_day.source_kind = "OBSERVED"; },
    (x) => { x.time_of_day.is_measured = true; },
    (x) => { x.time_of_day.weather.strength = NaN; },
    (x) => { x.time_of_day.shadow.focus_m = [1]; },
    (x) => { x.time_of_day.shadow.focus_m = new Array(2); },
    (x) => { x.time_of_day.shadow.sun_position_world_m[1] = Infinity; },
    (x) => { x.time_of_day.shadow.camera.far = 0; },
    (x) => { x.streetlights.enabled = false; },
    (x) => { x.streetlights.is_measured = true; },
    (x) => { x.streetlights.source.sha256 = "missing"; },
    (x) => { x.streetlights.frame.origin = [1, null]; },
    (x) => { x.streetlights.active_ids = ["lightpole-record:2", "lightpole-record:2"]; },
    (x) => { x.streetlights.active_ids = ["lightpole-record:1143"]; },
    (x) => { x.streetlights.parameters.light_intensity_cd = -1; },
    (x) => { x.extra = { nested: undefined }; },
  ]) {
    const lighting = captureLighting();
    corrupt(lighting);
    assert.throws(() => buildCaptureMetadata({ ...input, lighting }), /촬영 .*조건이 유효하지/);
  }
  for (const lighting of [null, {}, []]) {
    assert.throws(() => buildCaptureMetadata({ ...input, lighting }), /촬영 .*조건이 유효하지/);
  }
});
