import test from "node:test";
import assert from "node:assert/strict";
import { createAnalysisRun, createPhotoRegistration, normalizeAnalysisApiBase } from "./analysis-api.js";

const CAMERA_ID = "CCTV-" + "1".repeat(32);
const TEAM_PAGE = "https://api.example.test/scene3d/integrated/";
const input = () => ({ blob: new Blob(["synthetic-png-request-fixture"], { type: "image/png" }), filename: "GCTV3-1_0001.png",
  metadata: { road_segment_id: "DM-example", camera_id: CAMERA_ID, source_kind: "simulation",
    captured_at: "2026-10-22T01:00:00Z", masking_status: "not_required", privacy_review_ref: "simulation-test",
    scenario_id: "scenario-a", scene_version: "scene-a" },
  manifest: { kind: "scene-experiment", expected_result: { outcome: "blocked", basis: "synthetic test" } },
  analysis: { config_id: "cfg-segformer-b2-corridor-v1", vehicle_profile_id: "vehicle-a" } });
const response = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const makeResult = (overrides = {}) => ({ analysis_result_id: "result-a", status: "succeeded",
  publication_status: "published", publication_reason_code: null, road_segment_id: "DM-example",
  vehicle_profile_id: "vehicle-a", config_id: "cfg-segformer-b2-corridor-v1", raw_free_width_m: 2.2, passage_deduction_m: .3,
  passage_deduction_state: "applied", free_width_m: 1.9, vehicle_width_m: 2.5, vehicle_width_state: "confirmed",
  margin_m: -.6, color: "red", road_status_version: 7, reason_code: null, ...overrides });
const makeRoad = (overrides = {}) => ({ road_segment_id: "DM-example", vehicle_profile_id: "vehicle-a", version: 7,
  analysis_result_id: "result-a", ai_color: "red", effective_passability: "impassable", manual_judgment: null,
  ...overrides });
function harness({ source = input(), token = "private-test-token", handlers = {}, createRun = createAnalysisRun, ...options } = {}) {
  const calls = [], changes = []; let sequence = 0, run;
  const defaults = {
    photos: () => response({ photo_id: "photo-a", ...source.metadata, storage_status: "available" }, 201),
    analysis: () => response({ job_id: "job-a", photo_id: "photo-a", client_run_id: run.snapshot().client_run_id,
      status: "queued", requested_at: "2026-10-22T01:00:01Z", result: null }, 202),
    job: () => response({ job_id: "job-a", photo_id: "photo-a", client_run_id: run.snapshot().client_run_id,
      status: "succeeded", reason_code: null, result: makeResult() }),
    road: () => response({ items: [makeRoad()], next_cursor: null }),
  };
  run = createRun({ input: source, apiBase: "https://api.example.test", token,
    uuid: () => `uuid-${++sequence}`, pollIntervalMs: 0, maxPolls: 3, requestTimeoutMs: 1000,
    onChange: (value) => changes.push(value),
    fetcher: async (request, requestOptions) => {
      const url = new URL(request.url);
      const kind = url.pathname === "/api/v1/photos" ? "photos" : url.pathname === "/api/v1/analysis-jobs" ? "analysis"
        : url.pathname.startsWith("/api/v1/analysis-jobs/") ? "job" : "road";
      calls.push({ kind, request: request.clone(), options: requestOptions });
      return (handlers[kind] ?? defaults[kind])({ request, requestOptions, run, calls });
    }, ...options });
  return { run, calls, changes, defaults };
}

function virtualInput() {
  const source = input(), id = 'virtual-cctv-session-105';
  source.filename = 'VCCTV1_0001.png';
  source.metadata.camera_id = id; source.metadata.scenario_id = 'scenario-abcd';
  source.manifest.capture = { camera: { site_id: id, cctv_site_id: id, source_feature_index: null,
    position_status: 'USER_PLACED_VIRTUAL', server_registration: {
      camera_id: id, scenario_id: 'scenario-abcd', api_base: 'https://api.example.test/api/v1',
      display_number: 1, longitude: 126.92676, latitude: 35.14899, heading_deg: 180, road_segment_id: 'DM-example',
    } } };
  return source;
}

test('saved virtual photo → analysis → road result uses the same scenario and session credentials', async () => {
  const source = virtualInput();
  const { run, calls } = harness({ source, token: '', pageUrl: TEAM_PAGE });
  const result = await run.start();
  assert.equal(result.status, 'succeeded');
  assert.equal(result.publication_state, 'current');
  assert.deepEqual(calls.map(call => call.kind), ['photos', 'analysis', 'job', 'road']);
  assert.ok(calls.every(call => call.request.credentials === 'same-origin'));
  assert.ok(calls.every(call => call.request.headers.get('Authorization') === null));
  assert.ok(calls.every(call => call.request.headers.get('X-Dataset-Id') === 'simulation'));
  const fields = await calls[0].request.formData();
  assert.equal(fields.get('file').name, 'VCCTV1_0001.png');
  assert.deepEqual(JSON.parse(fields.get('metadata')), source.metadata);
  const manifest = JSON.parse(await fields.get('experiment_manifest').text());
  assert.equal(manifest.capture.camera.server_registration.camera_id, source.metadata.camera_id);
  assert.equal(manifest.capture.camera.server_registration.scenario_id, source.metadata.scenario_id);
  assert.equal(new URL(calls[3].request.url).searchParams.get('scenario_id'), 'scenario-abcd');
});

test('GCTV photos on the same road verify publication within each captured scenario', async () => {
  for (const scenarioId of ['scenario-a', 'scenario-b']) {
    const source = input(); source.metadata.scenario_id = scenarioId;
    const analysisResultId = `result-${scenarioId}`;
    const { run, calls } = harness({ source, handlers: {
      job: ({ run }) => response({ job_id: 'job-a', photo_id: 'photo-a', client_run_id: run.snapshot().client_run_id,
        status: 'succeeded', reason_code: null, result: makeResult({ analysis_result_id: analysisResultId }) }),
      road: ({ request }) => {
        const scoped = new URL(request.url).searchParams.get('scenario_id') === scenarioId;
        return response({ items: [makeRoad({ analysis_result_id: scoped ? analysisResultId : 'other-scenario-result',
          version: scoped ? 7 : 8 })], next_cursor: null });
      },
    } });
    const result = await run.start();
    assert.equal(result.publication_state, 'current');
    assert.equal(result.road_status.analysis_result_id, analysisResultId);
    const fields = await calls[0].request.formData();
    assert.equal(new URL(calls[3].request.url).searchParams.get('scenario_id'), JSON.parse(fields.get('metadata')).scenario_id);
  }
});

test('the same published result remains current when its scenario road version has increased', async () => {
  const { run } = harness({ source: virtualInput(), handlers: {
    road: () => response({ items: [makeRoad({ version: 9 })], next_cursor: null }),
  } });
  const result = await run.start();
  assert.equal(result.status, 'succeeded');assert.equal(result.publication_state, 'current');
  assert.equal(result.road_status.analysis_result_id, 'result-a');assert.equal(result.road_status.version, 9);
});

test('virtual photo transport refuses unsaved, mismatched or cross-server registry before network', () => {
  for (const mutate of [
    source => { delete source.manifest.capture; },
    source => { delete source.manifest.capture.camera.server_registration; },
    source => { source.manifest.capture.camera.server_registration.camera_id = 'virtual-cctv-other-106'; },
    source => { source.metadata.scenario_id = 'scenario-ffff'; },
    source => { source.metadata.road_segment_id = 'DM-other'; },
    source => { source.manifest.capture.camera.server_registration.road_segment_id = null; },
    source => { source.manifest.capture.camera.server_registration.api_base = 'https://different.example.test/api/v1'; },
  ]) {
    const source = virtualInput(); mutate(source); let calls = 0;
    assert.throws(() => harness({ source, fetcher: async () => { calls++; throw new Error('unexpected request'); } }),
      /가상 CCTV/);
    assert.equal(calls, 0);
  }
});

test("inactive analysis configurations are rejected before uploading a photo", () => {
  for (const configId of ["cfg-segformer-b2-dacup-corridor-v1", "cfg-segformer-dacup-corridor-v1", "unknown-config"]) {
    const source = input(); source.analysis.config_id = configId;
    let requests = 0;
    assert.throws(() => createAnalysisRun({input:source,apiBase:"https://api.example.test",token:"synthetic-test-token",
      fetcher:async()=>{requests++;throw new Error("사진을 전송하면 안 됩니다.");}}), /SegFormer/);
    assert.equal(requests,0);
  }
});

test("API address accepts HTTPS or this PC and rejects credentials, unsafe paths and redirects", () => {
  assert.equal(normalizeAnalysisApiBase("https://api.example.test"), "https://api.example.test/api/v1");
  assert.equal(normalizeAnalysisApiBase("http://127.0.0.1:8080/api/v1/"), "http://127.0.0.1:8080/api/v1");
  assert.equal(normalizeAnalysisApiBase("/api/v1", "https://app.example.test/scene3d/integrated/"), "https://app.example.test/api/v1");
  for (const bad of ["", "http://remote.example.test", "file:///tmp", "https://token@api.example.test",
    "https://api.example.test/other", "https://api.example.test/api/v1?token=a", "https://api.example.test/#token"]) {
    assert.throws(() => normalizeAnalysisApiBase(bad), /API/);
  }
});

test("blank and /api/v1 API addresses resolve to the same secure or loopback page origin", async () => {
  for (const address of [undefined, "", "  ", "/api/v1"]) {
    assert.equal(normalizeAnalysisApiBase(address, "https://app.example.test/scene3d/integrated/?view=3#camera"),
      "https://app.example.test/api/v1");
    assert.equal(normalizeAnalysisApiBase(address, "http://localhost:8011/scene3d/integrated/"),
      "http://localhost:8011/api/v1");
    assert.throws(() => normalizeAnalysisApiBase(address, "http://remote.example.test/scene3d/integrated/"), /API/);
    assert.throws(() => normalizeAnalysisApiBase(address, "file:///tmp/index.html"), /API/);
  }
  assert.throws(() => normalizeAnalysisApiBase(null, "https://app.example.test"), /API/);
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { href: "http://127.0.0.1:8011/scene3d/integrated/" } });
  try {
    const { run, calls } = harness({ apiBase: "" });
    assert.equal((await run.start()).status, "succeeded");
    assert.ok(calls.every(call => new URL(call.request.url).origin === "http://127.0.0.1:8011"));
    assert.equal(calls[0].request.url, "http://127.0.0.1:8011/api/v1/photos");
  } finally {
    if (previousLocation) Object.defineProperty(globalThis, "location", previousLocation);
    else delete globalThis.location;
  }
});

test("photo → analysis → polling → road publication preserves simulation contract and red is a successful blocked result", async () => {
  const { run, calls, changes } = harness();
  const value = await run.start();
  assert.deepEqual(calls.map(c => c.kind), ["photos", "analysis", "job", "road"]);
  assert.equal(value.status, "succeeded"); assert.equal(value.outcome, "blocked"); assert.equal(value.publication_state, "current");
  assert.equal(value.busy, false); assert.equal(value.photo_id, "photo-a"); assert.equal(value.job_id, "job-a");
  assert.equal(value.stage, "finished"); assert.equal(value.error, null);
  assert.ok(changes.some(s => s.status === "registering")); assert.ok(changes.some(s => s.stage === "verifying"));
  for (const { request, options } of calls) {
    assert.equal(request.headers.get("Authorization"), "Bearer private-test-token");
    assert.equal(request.headers.get("X-Dataset-Id"), "simulation");
    assert.equal(request.redirect, "error"); assert.equal(request.credentials, "omit");
    assert.equal(request.cache, "no-store"); assert.ok(options.signal instanceof AbortSignal);
  }
  const photo = await calls[0].request.formData();
  assert.deepEqual([...photo.keys()], ["file", "metadata", "experiment_manifest"]);
  assert.equal(photo.get("file").name, "GCTV3-1_0001.png");
  assert.equal(JSON.parse(photo.get("metadata")).source_kind, "simulation");
  assert.equal(JSON.parse(photo.get("metadata")).camera_id, CAMERA_ID);
  assert.equal(JSON.parse(await photo.get("experiment_manifest").text()).expected_result.outcome, "blocked");
  const job = await calls[1].request.json();
  assert.deepEqual(job, { client_run_id: value.client_run_id, photo_id: "photo-a", config_id: "cfg-segformer-b2-corridor-v1", vehicle_profile_id: "vehicle-a" });
  assert.equal(JSON.stringify(job).includes("expected_result"), false);
  const roadUrl = new URL(calls[3].request.url);
  assert.equal(roadUrl.searchParams.get("vehicle_profile_id"), "vehicle-a");
  assert.equal(roadUrl.searchParams.get("road_segment_id"), "DM-example");
  const n = calls.length; await run.retry(); assert.equal(calls.length, n, "completed run is not resubmitted");
});

test("lost photo response retries the identical serialized multipart bytes and idempotency key", async () => {
  let attempts = 0;
  const { run, calls } = harness({ handlers: { photos: ({ request }) => {
    if (++attempts === 1) throw new Error("response lost");
    return response({ photo_id: "photo-a", ...input().metadata, storage_status: "available" }, 201);
  } } });
  const first = await run.start();
  assert.equal(first.status, "error"); assert.equal(first.photo_id, null);
  const second = await run.retry(); assert.equal(second.status, "succeeded");
  const photos = calls.filter(c => c.kind === "photos").map(c => c.request);
  assert.equal(photos.length, 2);
  assert.equal(photos[0].headers.get("Idempotency-Key"), photos[1].headers.get("Idempotency-Key"));
  assert.equal(photos[0].headers.get("Content-Type"), photos[1].headers.get("Content-Type"));
  assert.equal(await photos[0].text(), await photos[1].text());
});

test("photo registration finishes with a photo ID without analysis or road requests", async () => {
  const { run, calls, changes } = harness({ createRun: createPhotoRegistration });
  const value = await run.start();
  assert.deepEqual(calls.map(call => call.kind), ["photos"]);
  assert.equal(value.status, "registered"); assert.equal(value.stage, "finished");
  assert.equal(value.photo_id, "photo-a"); assert.equal(value.job_id, null);
  assert.equal(value.busy, false); assert.equal(value.result, null); assert.equal(value.outcome, null);
  assert.equal(value.road_status, null); assert.equal(value.publication_state, "unverified");
  assert.ok(changes.some(state => state.photo_id === "photo-a"));
  const request = calls[0].request;
  assert.equal(request.headers.get("Authorization"), "Bearer private-test-token");
  assert.equal(request.headers.get("X-Dataset-Id"), "simulation");
  assert.ok(request.headers.get("Idempotency-Key"));
  assert.deepEqual([...(await request.formData()).keys()], ["file", "metadata", "experiment_manifest"]);
  await run.start(); await run.retry();
  assert.equal(calls.length, 1, "finished registration cannot upload the photo again");
});

test("registration-only retry keeps the captured image, multipart bytes and key after a lost reply", async () => {
  const source = input(); let attempts = 0;
  const { run, calls } = harness({ createRun: createPhotoRegistration, source, handlers: { photos: () => {
    if (++attempts === 1) throw new Error("photo response lost");
    return response({ photo_id: "photo-a", ...input().metadata, storage_status: "available" }, 201);
  } } });
  assert.equal((await run.start()).error.code, "connection_failed");
  source.metadata.camera_id = "CCTV-" + "2".repeat(32);
  source.manifest.expected_result.outcome = "changed";
  source.blob = new Blob(["changed image"], { type: "image/png" });
  const value = await run.retry({ token: "replacement-test-token" });
  assert.equal(value.status, "registered"); assert.equal(value.photo_id, "photo-a");
  assert.deepEqual(calls.map(call => call.kind), ["photos", "photos"]);
  const [first, second] = calls.map(call => call.request);
  assert.equal(first.headers.get("Idempotency-Key"), second.headers.get("Idempotency-Key"));
  assert.equal(first.headers.get("Content-Type"), second.headers.get("Content-Type"));
  assert.equal(second.headers.get("Authorization"), "Bearer replacement-test-token");
  assert.equal(await first.clone().text(), await second.clone().text());
  const fields = await second.formData();
  assert.equal(await fields.get("file").text(), "synthetic-png-request-fixture");
  assert.equal(JSON.parse(fields.get("metadata")).camera_id, CAMERA_ID);
  assert.equal(JSON.parse(await fields.get("experiment_manifest").text()).expected_result.outcome, "blocked");
});

test("registration-only preserves input and photo-response validation", async () => {
  for (const change of [source => { source.metadata.camera_id = null; }, source => { source.manifest = null; },
    source => { source.analysis.config_id = ""; }, source => { source.analysis.vehicle_profile_id = ""; }]) {
    const source = input(); change(source);
    assert.throws(() => harness({ createRun: createPhotoRegistration, source }), /촬영 조건/);
  }
  for (const patch of [{ camera_id: "CCTV-" + "2".repeat(32) }, { road_segment_id: "other-road" },
    { scenario_id: "other-scene" }, { storage_status: "unavailable" }]) {
    const { run, calls } = harness({ createRun: createPhotoRegistration, handlers: {
      photos: () => response({ photo_id: "photo-a", ...input().metadata, storage_status: "available", ...patch }, 201),
    } });
    const value = await run.start();
    assert.equal(value.status, "error"); assert.equal(value.error.code, "invalid_response");
    assert.equal(value.photo_id, null); assert.deepEqual(calls.map(call => call.kind), ["photos"]);
  }
});

test("registration-only stop and disposal ignore a late successful upload response", async () => {
  for (const action of ["stop", "dispose"]) {
    let resolvePhoto;
    const { run, calls, changes } = harness({ createRun: createPhotoRegistration, handlers: {
      photos: () => new Promise(resolve => { resolvePhoto = resolve; }),
    } });
    const pending = run.start();
    assert.equal(run.snapshot().busy, true);
    run[action](); const count = changes.length;
    resolvePhoto(response({ photo_id: "late-photo", ...input().metadata, storage_status: "available" }, 201));
    await pending;
    assert.equal(run.snapshot().photo_id, null); assert.equal(run.snapshot().status, "stopped");
    assert.equal(changes.length, count); assert.equal(calls.length, 1);
    run.dispose(); await run.retry(); assert.equal(calls.length, 1);
  }
});

test("caller mutations cannot change the captured registration body, manifest or analysis settings", async () => {
  const source = input();
  source.analysis.expected_result = "must-not-be-analysis-input";
  source.analysis.measurement_input = { reference_width_m: 3.56, reference_source: "gis", reference_ref: "road-source",
    image_width: 1920, image_height: 1080, roi: [[0, 0], [100, 0], [100, 100]], expected_width_m: 1.23 };
  source.analysis.roi = [[0, 0], [100, 0], [100, 100]];
  source.analysis.reference_width_m = 3.56;
  source.analysis.ground_truth = "must-not-be-analysis-input";
  source.analysis.road_mask = "must-not-be-analysis-input";
  source.analysis.client_run_id = "caller-controlled-run";
  source.analysis.photo_id = "caller-controlled-photo";
  const { run, calls } = harness({ source, handlers: {
    photos: () => response({ photo_id: "photo-a", ...input().metadata, storage_status: "available" }, 201),
  } });
  source.metadata.road_segment_id = "changed-road";
  source.metadata.camera_id = "CCTV-" + "2".repeat(32);
  source.metadata.scenario_id = "changed-scenario";
  source.analysis.config_id = "changed-config";
  source.manifest.expected_result.outcome = "changed-expectation";
  const first = await run.start();
  assert.equal(first.status, "succeeded");
  const photoRequest = calls[0].request;
  const photoFields = await photoRequest.formData();
  assert.equal(JSON.parse(photoFields.get("metadata")).road_segment_id, "DM-example");
  assert.equal(JSON.parse(photoFields.get("metadata")).camera_id, CAMERA_ID);
  assert.equal(JSON.parse(photoFields.get("metadata")).scenario_id, "scenario-a");
  assert.equal(new URL(calls.find(call => call.kind === "road").request.url).searchParams.get("scenario_id"), "scenario-a");
  assert.equal(JSON.parse(await photoFields.get("experiment_manifest").text()).expected_result.outcome, "blocked");
  const analysis = await calls[1].request.json();
  assert.deepEqual(analysis, { client_run_id: first.client_run_id, photo_id: "photo-a", config_id: "cfg-segformer-b2-corridor-v1", vehicle_profile_id: "vehicle-a" });
  for (const key of ["measurement_input", "roi", "reference_width_m", "expected_result", "ground_truth", "road_mask"]) {
    assert.equal(Object.hasOwn(analysis, key), false);
  }
});

test("photo response accepts the same capture instant with UTC normalization and rejects a changed timestamp", async () => {
  for (const [capturedAt, expectedStatus] of [["2026-10-22T01:00:00.000+00:00", "succeeded"],
    ["2026-10-22T10:00:00+09:00", "succeeded"], ["2026-10-22T01:00:01Z", "error"], [null, "error"]]) {
    const { run } = harness({ handlers: { photos: () => response({ photo_id: "photo-a", ...input().metadata,
      captured_at: capturedAt, storage_status: "available" }, 201) } });
    const result = await run.start(); assert.equal(result.status, expectedStatus);
    if (expectedStatus === "error") assert.equal(result.error.code, "invalid_response");
  }
  const source = input(); source.metadata.captured_at = null;
  const { run } = harness({source}); assert.equal((await run.start()).status, "succeeded");
});

test("retry refreshes expired tokens while preserving multipart and JSON bytes, keys and accepted IDs", async () => {
  let photos = 0, analyses = 0;
  const unauthorized = () => response({ error: { code: "authentication_required",
    message: "private-test-token refreshed-token final-token", request_id: "request-a" } }, 401);
  const { run, calls } = harness({ handlers: {
    photos: () => ++photos === 1 ? unauthorized()
      : response({ photo_id: "photo-a", ...input().metadata, storage_status: "available" }, 201),
    analysis: ({ run }) => ++analyses === 1 ? unauthorized()
      : response({ job_id: "job-a", photo_id: "photo-a", client_run_id: run.snapshot().client_run_id, status: "queued", result: null }, 202),
  } });
  const initial = await run.start();
  assert.equal(initial.photo_id, null);
  const midway = await run.retry({ token: "refreshed-token" });
  assert.equal(midway.photo_id, "photo-a"); assert.equal(midway.job_id, null);
  assert.equal(JSON.stringify(midway).includes("private-test-token"), false);
  assert.equal(JSON.stringify(midway).includes("refreshed-token"), false);
  const final = await run.retry({ token: "final-token" });
  assert.equal(final.status, "succeeded"); assert.equal(final.client_run_id, initial.client_run_id);
  for (const [kind, expectedTokens] of [["photos", ["private-test-token", "refreshed-token"]],
    ["analysis", ["refreshed-token", "final-token"]]]) {
    const requests = calls.filter(c => c.kind === kind).map(c => c.request);
    assert.deepEqual(requests.map(r => r.headers.get("Authorization")), expectedTokens.map(t => `Bearer ${t}`));
    assert.equal(requests[0].headers.get("Idempotency-Key"), requests[1].headers.get("Idempotency-Key"));
    assert.equal(requests[0].headers.get("Content-Type"), requests[1].headers.get("Content-Type"));
    assert.equal(await requests[0].text(), await requests[1].text());
  }
  run.dispose();
  for (const token of ["private-test-token", "refreshed-token", "final-token"]) {
    assert.equal(JSON.stringify(run.snapshot()).includes(token), false);
  }
});

test("invalid token refresh does not alter an existing run or send a request", async () => {
  const { run, calls } = harness({ handlers: { photos: () => { throw new Error("offline"); } } });
  await run.start(); const before = run.snapshot();
  assert.throws(() => run.retry({ token: "contains space" }), /토큰/);
  assert.deepEqual(run.snapshot(), before); assert.equal(calls.length, 1);
  await run.retry();
  assert.equal(calls[1].request.headers.get("Authorization"), "Bearer private-test-token");
});

test("analysis response loss retains photo ID and reuses exact JSON and client_run_id", async () => {
  let attempts = 0;
  const { run, calls } = harness({ handlers: { analysis: ({ run }) => {
    if (++attempts === 1) throw new Error("response lost");
    return response({ job_id: "job-a", photo_id: "photo-a", client_run_id: run.snapshot().client_run_id, status: "queued", result: null }, 202);
  } } });
  const first = await run.start();
  assert.equal(first.photo_id, "photo-a"); assert.equal(first.job_id, null);
  const second = await run.retry(); assert.equal(second.publication_state, "current");
  assert.equal(calls.filter(c => c.kind === "photos").length, 1);
  const requests = calls.filter(c => c.kind === "analysis").map(c => c.request);
  assert.equal(requests[0].headers.get("Idempotency-Key"), requests[1].headers.get("Idempotency-Key"));
  assert.equal(await requests[0].text(), await requests[1].text());
});

test("server errors preserve code/request ID while token echoes never enter snapshots", async () => {
  for (const [status, code] of [[401, "authentication_required"], [403, "forbidden"], [409, "idempotency_conflict"],
    [422, "invalid_input"], [429, "capacity_exceeded"], [503, "dependency_unavailable"]]) {
    const { run } = harness({ handlers: { photos: () => response({ error: { code,
      message: "Failure private-test-token Bearer another-secret", request_id: "req-private-test-token" } }, status) } });
    const value = await run.start();
    assert.equal(value.outcome, "execution_error"); assert.equal(value.error.code, code);
    assert.equal(value.error.http_status, status); assert.equal(value.photo_id, null);
    assert.equal(JSON.stringify(value).includes("private-test-token"), false);
    assert.equal(JSON.stringify(value).includes("another-secret"), false);
    run.dispose(); assert.equal(JSON.stringify(run.snapshot()).includes("private-test-token"), false);
  }
});

test("capacity waits retry only the same analysis body and keys without a retry-count cutoff", async () => {
  const source = input(), stages = [], changes = [];
  let attempts = 0, reports = 0;
  const clientRunId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const { run, calls } = harness({ source, waitForCapacity: true, capacityRetryMs: 1, maxPolls: 1,
    clientRunId, photoIdempotencyKey: "round-photo-a", analysisIdempotencyKey: "round-analysis-a",
    beforeStep: stage => stages.push(stage), onRegistered: () => { reports++; },
    onChange(value) {
      changes.push(value);
      if (value.status === "capacity_wait") {
        source.analysis.config_id = "changed-config";
        source.analysis.vehicle_profile_id = "changed-vehicle";
      }
    },
    handlers: { analysis: () => ++attempts <= 6
      ? response({ error: { code: "capacity_exceeded", message: "private-test-token Bearer hidden-token",
        request_id: "private-test-token" } }, 429)
      : response({ job_id: "job-a", photo_id: "photo-a", client_run_id: clientRunId, status: "queued", result: null }, 202) },
  });
  const value = await run.start();
  assert.equal(value.status, "succeeded"); assert.equal(value.reason_code, null); assert.equal(value.error, null);
  assert.equal(attempts, 7); assert.equal(reports, 1);
  assert.equal(stages.filter(stage => stage === "analysis").length, 7);
  assert.equal(calls.filter(call => call.kind === "photos").length, 1);
  const requests = calls.filter(call => call.kind === "analysis").map(call => call.request);
  const bodies = await Promise.all(requests.map(request => request.clone().text()));
  assert.ok(bodies.every(body => body === bodies[0]));
  assert.deepEqual(JSON.parse(bodies[0]), { client_run_id: clientRunId, photo_id: "photo-a",
    config_id: "cfg-segformer-b2-corridor-v1", vehicle_profile_id: "vehicle-a" });
  assert.ok(requests.every(request => request.headers.get("Idempotency-Key") === "round-analysis-a"));
  const waiting = changes.filter(change => change.status === "capacity_wait");
  assert.equal(waiting.length, 6);
  assert.ok(waiting.every(change => change.busy && change.stage === "capacity_wait" && change.photo_id === "photo-a"
    && change.job_id === null && change.reason_code === "capacity_exceeded" && change.error === null && change.outcome === null));
  for (const secret of ["private-test-token", "hidden-token"]) assert.equal(JSON.stringify(changes).includes(secret), false);
});

test("capacity delay keeps the existing 1500ms cadence independently of faster result polling", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let announce, attempts = 0;
  const waiting = new Promise(resolve => { announce = resolve; });
  const { run, calls } = harness({ waitForCapacity: true, pollIntervalMs: 250,
    onChange(value) { if (value.status === "capacity_wait") announce(); },
    handlers: { analysis: ({ run: active }) => ++attempts === 1
      ? response({ error: { code: "capacity_exceeded", message: "full" } }, 429)
      : response({ job_id: "job-a", photo_id: "photo-a", client_run_id: active.snapshot().client_run_id,
        status: "queued", result: null }, 202) },
  });
  const pending = run.start(); await waiting;
  t.mock.timers.tick(1499);
  assert.equal(calls.filter(call => call.kind === "analysis").length, 1);
  t.mock.timers.tick(1);
  assert.equal((await pending).status, "succeeded"); assert.equal(attempts, 2);
});

test("stop and disposal promptly interrupt capacity waiting without another request", async () => {
  for (const action of ["stop", "dispose"]) {
    let announce;
    const waiting = new Promise(resolve => { announce = resolve; });
    const changes = [];
    const { run, calls } = harness({ waitForCapacity: true, capacityRetryMs: 60000,
      onChange(value) { changes.push(value); if (value.status === "capacity_wait") announce(); },
      handlers: { analysis: () => response({ error: { code: "capacity_exceeded", message: "full" } }, 429) },
    });
    const pending = run.start(); await waiting;
    run[action](); const count = changes.length;
    const value = await pending;
    assert.equal(value.status, "stopped"); assert.equal(value.busy, false); assert.equal(value.photo_id, "photo-a");
    assert.equal(value.job_id, null); assert.equal(changes.length, count);
    assert.deepEqual(calls.map(call => call.kind), ["photos", "analysis"]);
    run.dispose();
  }
});

test("capacity retry rechecks the round before sending and stops when it expires", async () => {
  let checks = 0;
  const { run, calls } = harness({ waitForCapacity: true, capacityRetryMs: 1,
    beforeStep(stage) { if (stage === "analysis" && ++checks === 2) throw new Error("round expired"); },
    handlers: { analysis: () => response({ error: { code: "capacity_exceeded", message: "full" } }, 429) },
  });
  const value = await run.start();
  assert.equal(checks, 2); assert.equal(value.status, "error"); assert.equal(value.error.code, "request_hook_failed");
  assert.equal(value.photo_id, "photo-a"); assert.equal(value.job_id, null);
  assert.deepEqual(calls.map(call => call.kind), ["photos", "analysis"]);
});

test("manual capacity errors and non-capacity failures never retry automatically", async () => {
  const failures = [[401, "authentication_required"], [403, "forbidden"], [409, "idempotency_conflict"],
    [422, "invalid_input"], [429, "rate_limited"], [503, "capacity_exceeded"]];
  for (const [status, code] of failures.concat([[429, "capacity_exceeded"]])) {
    const waitForCapacity = !(status === 429 && code === "capacity_exceeded");
    const { run, calls } = harness({ waitForCapacity, capacityRetryMs: 1,
      handlers: { analysis: () => response({ error: { code, message: "request rejected" } }, status) },
    });
    const value = await run.start();
    assert.equal(value.status, "error"); assert.equal(value.error.code, code); assert.equal(value.error.http_status, status);
    assert.deepEqual(calls.map(call => call.kind), ["photos", "analysis"]);
  }
  const { run, calls } = harness({ waitForCapacity: true, capacityRetryMs: 1,
    handlers: { photos: () => response({ error: { code: "capacity_exceeded", message: "full" } }, 429) },
  });
  assert.equal((await run.start()).status, "error");
  assert.deepEqual(calls.map(call => call.kind), ["photos"]);
});

test("mismatched photo, job or result identifiers stop the chain instead of showing another capture", async () => {
  for (const handlers of [
    { photos: () => response({ photo_id: "photo-a", ...input().metadata, road_segment_id: "wrong-road", storage_status: "available" }, 201) },
    { photos: () => response({ photo_id: "photo-a", ...input().metadata, camera_id: "CCTV-"+"2".repeat(32), storage_status: "available" }, 201) },
    { analysis: () => response({ job_id: "job-a", photo_id: "wrong-photo", client_run_id: "wrong-run", status: "queued", result: null }, 202) },
    { job: ({ run }) => response({ job_id: "other-job", photo_id: "photo-a", client_run_id: run.snapshot().client_run_id, status: "succeeded", result: makeResult() }) },
    { job: ({ run }) => response({ job_id: "job-a", photo_id: "photo-a", client_run_id: run.snapshot().client_run_id, status: "succeeded", result: makeResult({ vehicle_profile_id: "another-vehicle" }) }) },
  ]) {
    const { run, calls } = harness({ handlers }); const value = await run.start();
    assert.equal(value.status, "error"); assert.equal(value.error.code, "invalid_response");
    assert.equal(calls.some(c => c.kind === "road"), false);
  }
});

test("photo transport rejects null, display numbers and malformed camera IDs before network requests", () => {
  for (const id of [null, undefined, "", "GCTV4", "gis-cctv-site-56", 56, ` ${CAMERA_ID}`, CAMERA_ID.slice(0,-1)]) {
    const source = input(); source.metadata.camera_id = id;
    let calls = 0;
    assert.throws(() => harness({source,fetcher:async()=>{calls++;throw new Error("unexpected network");}}), /촬영 조건/);
    assert.equal(calls,0);
  }
});

test("history-only success preserves the verdict but is never presented as the current road", async () => {
  const { run, calls } = harness({ handlers: { job: ({ run }) => response({ job_id: "job-a", photo_id: "photo-a",
    client_run_id: run.snapshot().client_run_id, status: "succeeded", reason_code: null,
    result: makeResult({ publication_status: "history_only", publication_reason_code: "superseded_input", road_status_version: null }) }) } });
  const value = await run.start();
  assert.equal(value.status, "succeeded"); assert.equal(value.outcome, "blocked");
  assert.equal(value.publication_state, "history_only"); assert.equal(value.reason_code, "superseded_input");
  assert.equal(calls.filter(c => c.kind === "road").length, 0);
});

test("publication checks result identity and a compatible version, including superseded and missing current records", async () => {
  for (const [items, expected] of [[[], "unverified"], [[makeRoad({ version: 8, analysis_result_id: "new-result" })], "superseded"],
    [[makeRoad({ version: 7, analysis_result_id: "wrong-result" })], "unverified"]]) {
    const { run } = harness({ handlers: { road: () => response({ items, next_cursor: null }) } });
    const value = await run.start(); assert.equal(value.status, "succeeded"); assert.equal(value.publication_state, expected);
  }
});

test("judgment writes that only raise the road version keep the same result current", async () => {
  // 관제자 판단 등록·취소는 결과 ID를 그대로 두고 도로 version만 7 → 8 → 9로 올린다.
  for (const [road, expected, reason] of [
    [makeRoad({ version: 8, effective_passability: "passable" }), "current", null],
    [makeRoad({ version: 9 }), "current", null],
    [makeRoad({ version: 6 }), "unverified", "road_status_changed"],
    [makeRoad({ version: 9, analysis_result_id: "new-result" }), "superseded", "road_status_changed"]]) {
    const { run } = harness({ handlers: { road: () => response({ items: [road], next_cursor: null }) } });
    const value = await run.start();
    assert.equal(value.publication_state, expected); assert.equal(value.reason_code, reason);
  }
});

test("failed analysis and server cancellation are not normal red passability", async () => {
  for (const status of ["failed", "cancelled"]) {
    const { run, calls } = harness({ handlers: { job: ({ run }) => response({ job_id: "job-a", photo_id: "photo-a",
      client_run_id: run.snapshot().client_run_id, status, reason_code: status === "failed" ? "width_unavailable" : "cancelled_by_operator",
      result: status === "failed" ? { status: "failed", color: null, margin_m: null, reason_code: "width_unavailable" } : null }) } });
    const value = await run.start(); assert.equal(value.status, status);
    assert.equal(value.outcome, status === "failed" ? "analysis_unavailable" : "cancelled");
    assert.equal(value.result?.color ?? null, null); assert.equal(calls.some(c => c.kind === "road"), false);
  }
});

test("server execution failures and unspecified failure reasons are distinct from width unavailability", async () => {
  for (const [reason, result, outcome] of [["internal_error", null, "execution_error"],
    ["dependency_unavailable", null, "execution_error"], ["unrecognized_reason", null, "analysis_failed"],
    ["vehicle_data_missing", { status: "failed", color: null, margin_m: null, vehicle_width_state: "unknown" }, "analysis_unavailable"]]) {
    const { run, calls } = harness({ handlers: { job: ({ run }) => response({ job_id: "job-a", photo_id: "photo-a",
      client_run_id: run.snapshot().client_run_id, status: "failed", reason_code: reason, result }) } });
    const value = await run.start();
    assert.equal(value.outcome, outcome); assert.equal(value.reason_code, reason); assert.equal(value.status, "failed");
    assert.equal(calls.some(c => c.kind === "road"), false);
  }
});

test("width failures preserve the server detail in state and result without publishing passability", async () => {
  const message = "연결된 도로 픽셀이 부족합니다. 원본 사진에서 전체 도로 영역을 직접 지정해 주세요.";
  const { run, calls, changes } = harness({ handlers: { job: ({ run }) => response({ job_id: "job-a", photo_id: "photo-a",
    client_run_id: run.snapshot().client_run_id, status: "failed", reason_code: "width_unavailable", reason_message: message,
    result: { status: "failed", color: null, margin_m: null, reason_code: "width_unavailable", reason_message: message } }) } });
  const value = await run.start();
  assert.equal(value.reason_message, message); assert.equal(value.result.reason_message, message);
  assert.equal(value.status, "failed"); assert.equal(value.reason_code, "width_unavailable");
  assert.equal(value.outcome, "analysis_unavailable"); assert.equal(value.result.color, null);
  assert.equal(changes.at(-1).reason_message, message);
  assert.equal(calls.some(c => c.kind === "road"), false);
});

test("invalid or missing details preserve the failure and leave the caller's existing fallback available", async () => {
  for (const message of [undefined, null, "", " \n ", 17, {}, [], "가".repeat(501), "사유\0원문"]) {
    const { run } = harness({ handlers: { job: ({ run }) => response({ job_id: "job-a", photo_id: "photo-a",
      client_run_id: run.snapshot().client_run_id, status: "failed", reason_code: "width_unavailable", reason_message: message,
      result: { status: "failed", color: null, margin_m: null, reason_message: message } }) } });
    const value = await run.start();
    assert.equal(value.status, "failed"); assert.equal(value.outcome, "analysis_unavailable");
    assert.equal(value.reason_message, null); assert.equal(value.result.reason_message, null);
  }
});

test("an available result detail is retained when the job detail is absent, with existing credential redaction", async () => {
  const detail = "도로 경계 부족: private-test-token / Bearer hidden-secret";
  const { run, changes } = harness({ handlers: { job: ({ run }) => response({ job_id: "job-a", photo_id: "photo-a",
    client_run_id: run.snapshot().client_run_id, status: "failed", reason_code: "width_unavailable", reason_message: null,
    result: { status: "failed", color: null, margin_m: null, reason_message: detail } }) } });
  const value = await run.start();
  assert.equal(value.reason_message, value.result.reason_message);
  assert.match(value.reason_message, /도로 경계 부족/);
  assert.doesNotMatch(JSON.stringify([value, changes]), /private-test-token|hidden-secret/);
});

test("nonfinite or missing numeric results never become successful passability", async () => {
  for (const result of [makeResult({ color: null }), makeResult({ raw_free_width_m: null }), makeResult({ vehicle_width_state: "unknown" }),
    makeResult({ road_status_version: -1 }), makeResult({ publication_status: "surprise" })]) {
    const { run } = harness({ handlers: { job: ({ run }) => response({ job_id: "job-a", photo_id: "photo-a",
      client_run_id: run.snapshot().client_run_id, status: "succeeded", result }) } });
    const value = await run.start(); assert.equal(value.status, "error"); assert.equal(value.result, null);
  }
});

test("poll limit retains job ID and retry resumes GET, without creating another job", async () => {
  let polls = 0;
  const { run, calls } = harness({ maxPolls: 2, handlers: { job: ({ run }) => response({ job_id: "job-a", photo_id: "photo-a",
    client_run_id: run.snapshot().client_run_id, status: ++polls <= 2 ? "running" : "succeeded", reason_code: null,
    result: polls <= 2 ? null : makeResult() }) } });
  const value = await run.start(); assert.equal(value.status, "timeout"); assert.equal(value.job_id, "job-a");
  assert.equal(value.error.code, "poll_timeout");
  const resumed = await run.retry(); assert.equal(resumed.status, "succeeded");
  assert.equal(calls.filter(c => c.kind === "photos").length, 1); assert.equal(calls.filter(c => c.kind === "analysis").length, 1);
});

test("a failed publication GET resumes publication verification without another analysis job", async () => {
  let count = 0;
  const { run, calls } = harness({ handlers: { road: () => ++count === 1
    ? response({ error: { code: "dependency_unavailable", message: "DB unavailable" } }, 503)
    : response({ items: [makeRoad()], next_cursor: null }) } });
  const initial = await run.start(); assert.equal(initial.status, "error"); assert.equal(initial.result.color, "red");
  assert.equal(initial.publication_state, "unverified");
  const final = await run.retry(); assert.equal(final.publication_state, "current");
  assert.equal(calls.filter(c => c.kind === "job").length, 1);
});

test("late replies after stop/dispose cannot advance the run or launch downstream requests", async () => {
  let resolvePhoto;
  const { run, calls, changes } = harness({ handlers: { photos: () => new Promise(resolve => { resolvePhoto = resolve; }) } });
  const pending = run.start(); assert.equal(run.snapshot().busy, true);
  run.stop(); assert.equal(run.snapshot().status, "stopped");
  const changeCount = changes.length;
  resolvePhoto(response({ photo_id: "late-photo", ...input().metadata, storage_status: "available" }, 201));
  await pending;
  assert.equal(run.snapshot().photo_id, null); assert.equal(run.snapshot().status, "stopped");
  assert.equal(calls.length, 1); assert.equal(changes.length, changeCount);
  run.dispose(); await run.retry(); assert.equal(calls.length, 1);
});

test("request deadline stops even a transport that ignores AbortSignal; repeated start shares one request", async () => {
  const { run, calls } = harness({ requestTimeoutMs: 10, handlers: { photos: () => new Promise(() => {}) } });
  const first = run.start(), second = run.start(); assert.equal(first, second);
  const result = await first; assert.equal(result.status, "timeout"); assert.equal(result.error.code, "request_timeout");
  assert.equal(calls.length, 1); run.dispose();
});

test("server-supplied status_path is ignored; URLs always use encoded IDs on the configured API", async () => {
  const jobId = "job/a?token=never-follow";
  const { run, calls } = harness({ handlers: {
    analysis: ({ run }) => response({ job_id: jobId, photo_id: "photo-a", client_run_id: run.snapshot().client_run_id,
      status: "queued", result: null, status_path: "https://untrusted.example.test/collect" }, 202),
    job: ({ run }) => response({ job_id: jobId, photo_id: "photo-a", client_run_id: run.snapshot().client_run_id,
      status: "failed", reason_code: "width_unavailable", result: null }),
  } });
  await run.start();
  assert.equal(calls[2].request.url, `https://api.example.test/api/v1/analysis-jobs/${encodeURIComponent(jobId)}`);
});

test("invalid configuration is rejected before transport and subscribers cannot mutate state or duplicate requests", async () => {
  for (const patch of [{ token: "contains space" }, { maxPolls: 0 }, { requestTimeoutMs: 0 }, { apiBase: "https://user:pass@example.test" },
    { waitForCapacity: "true" }, { capacityRetryMs: 0 }, { capacityRetryMs: -1 }, { capacityRetryMs: Infinity }, { capacityRetryMs: 60001 }]) {
    assert.throws(() => harness(patch));
  }
  const { run, calls } = harness({ onChange: state => { state.photo_id = "tampered"; throw new Error("UI failed"); } });
  const final = await run.start(); assert.equal(final.photo_id, "photo-a"); assert.equal(final.status, "succeeded");
  assert.equal(calls.filter(c => c.kind === "photos").length, 1);
});

test("capture round UUID, hooks and idempotency keys survive a lost analysis response with either authentication mode", async () => {
  const clientRunId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  for (const token of ["private-test-token", ""]) {
    let attempts = 0;
    const stages = [];
    const { run, calls } = harness({ token, apiBase: "/api/v1", pageUrl: TEAM_PAGE,
      clientRunId, photoIdempotencyKey: "round-photo-a", analysisIdempotencyKey: "round-analysis-a",
      beforeStep(stage, value) {
        stages.push(stage);
        assert.equal(value.client_run_id, clientRunId);
      },
      handlers: { analysis: () => {
        if (++attempts === 1) throw new Error("reply lost");
        return response({ job_id: "job-a", photo_id: "photo-a", client_run_id: clientRunId, status: "queued", result: null }, 202);
      } } });
    assert.equal((await run.start()).status, "error");
    assert.equal((await run.retry()).status, "succeeded");
    assert.equal(run.snapshot().client_run_id, clientRunId);
    assert.deepEqual(stages, ["photo", "analysis", "analysis", "poll"]);
    assert.equal(calls[0].request.headers.get("Idempotency-Key"), "round-photo-a");
    const analyses = calls.filter(call => call.kind === "analysis");
    assert.equal(analyses.length, 2);
    assert.ok(analyses.every(call => call.request.headers.get("Idempotency-Key") === "round-analysis-a"));
    assert.deepEqual(await analyses[0].request.clone().json(), await analyses[1].request.clone().json());
    assert.equal((await analyses[1].request.json()).client_run_id, clientRunId);
    assert.equal(calls.filter(call => call.kind === "photos").length, 1);
    for (const { request } of calls) {
      assert.equal(request.headers.get("Authorization"), token ? `Bearer ${token}` : null);
      assert.equal(request.credentials, token ? "omit" : "same-origin");
    }
  }
});

test("invalid supplied round identifiers and hook values fail before network calls", () => {
  for (const value of [null, "", "3d-run-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "not-a-uuid", 17]) {
    assert.throws(() => harness({ clientRunId: value }), /UUID/);
  }
  for (const key of ["photoIdempotencyKey", "analysisIdempotencyKey"]) {
    for (const value of [null, "", "contains space", "a".repeat(129), "bad\nheader", 4]) {
      assert.throws(() => harness({ [key]: value }), /재전송 키/);
    }
  }
  for (const key of ["beforeStep", "onRegistered"]) assert.throws(() => harness({ [key]: true }), /설정/);
});

test("round reporting is awaited between the photo registration and analysis submission", async () => {
  let release, announce;
  const entered = new Promise(resolve => { announce = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const events = [];
  const { run, calls } = harness({
    beforeStep(stage, value) { events.push(stage); value.photo_id = "cannot-mutate-live-state"; },
    async onRegistered(value) {
      assert.equal(value.photo_id, "photo-a"); assert.equal(value.job_id, null);
      events.push("registered"); announce(); await gate;
    },
  });
  const pending = run.start(); await entered;
  assert.deepEqual(calls.map(call => call.kind), ["photos"]);
  assert.equal(run.snapshot().busy, true);
  release(); const value = await pending;
  assert.equal(value.status, "succeeded");
  assert.deepEqual(events, ["photo", "registered", "analysis", "poll"]);
  assert.equal(value.photo_id, "photo-a");
});

test("a failed round report preserves the photo and retries the report before analysis", async () => {
  let reports = 0;
  const { run, calls } = harness({ onRegistered() {
    if (++reports === 1) throw new Error("private-test-token Bearer hidden-token https://secret.invalid/path");
  } });
  const first = await run.start();
  assert.equal(first.error.code, "request_hook_failed"); assert.equal(first.photo_id, "photo-a");
  assert.equal(first.job_id, null); assert.deepEqual(calls.map(call => call.kind), ["photos"]);
  assert.equal(JSON.stringify(first).includes("hidden-token"), false);
  assert.equal(JSON.stringify(first).includes("secret.invalid"), false);
  assert.equal((await run.retry()).status, "succeeded");
  assert.equal(reports, 2); assert.deepEqual(calls.map(call => call.kind), ["photos", "analysis", "job", "road"]);
});

test("stopping during a pending round hook settles without submitting later requests", async () => {
  for (const hook of ["beforeStep", "onRegistered"]) {
    let announce;
    const entered = new Promise(resolve => { announce = resolve; });
    const { run, calls, changes } = harness({ [hook]: () => { announce(); return new Promise(() => {}); } });
    const pending = run.start(); await entered;
    run.stop(); const count = changes.length;
    assert.equal((await pending).status, "stopped");
    assert.deepEqual(calls.map(call => call.kind), hook === "beforeStep" ? [] : ["photos"]);
    assert.equal(changes.length, count); run.dispose();
  }
});

test("a stop before an awaited hook begins prevents the hook itself from being called", async () => {
  let callsToHook = 0;
  const { run, calls } = harness({ beforeStep() { callsToHook++; } });
  const pending = run.start(); run.stop();
  assert.equal((await pending).status, "stopped");
  assert.equal(callsToHook, 0); assert.equal(calls.length, 0);
});

test("round cancellation check before polling preserves the accepted job for same-run retry", async () => {
  let blocked = true;
  const { run, calls } = harness({ beforeStep(stage) {
    if (stage === "poll" && blocked) throw new Error("round status could not be checked");
  } });
  const first = await run.start();
  assert.equal(first.error.code, "request_hook_failed"); assert.equal(first.job_id, "job-a");
  assert.deepEqual(calls.map(call => call.kind), ["photos", "analysis"]);
  blocked = false; assert.equal((await run.retry()).status, "succeeded");
  assert.deepEqual(calls.map(call => call.kind), ["photos", "analysis", "job", "road"]);
});

test("registration-only uses the same awaited report hook without starting analysis", async () => {
  const reports = [];
  const { run, calls } = harness({ createRun: createPhotoRegistration, onRegistered: value => reports.push(value.photo_id) });
  assert.equal((await run.start()).status, "registered");
  assert.deepEqual(reports, ["photo-a"]); assert.deepEqual(calls.map(call => call.kind), ["photos"]);
});

// 팀 사이트 로그인 세션(DECISIONS §399). 토큰을 비우면 같은 출처 쿠키만 쓰고 Authorization을 보내지 않는다.

test("an empty token uses the same-origin login session for every request", async () => {
  for (const token of ["", null]) {  // 하네스는 undefined를 기본 토큰으로 바꾼다
    const { run, calls } = harness({ token, apiBase: "/api/v1", pageUrl: TEAM_PAGE });
    const value = await run.start();
    assert.equal(value.status, "succeeded"); assert.equal(value.publication_state, "current");
    assert.deepEqual(calls.map(c => c.kind), ["photos", "analysis", "job", "road"]);
    for (const { request } of calls) {
      assert.equal(request.headers.get("Authorization"), null);
      assert.equal(request.headers.get("X-Dataset-Id"), "simulation");
      assert.equal(request.credentials, "same-origin"); assert.equal(request.redirect, "error");
    }
    assert.ok(calls[0].request.headers.get("Idempotency-Key"));
    assert.equal(JSON.stringify(value).includes("[인증 정보 제거]"), false);  // 빈 토큰으로 문구를 지우지 않는다
  }
});

test("a login session never leaves this origin; another API address still needs a token", () => {
  for (const pageUrl of ["https://other.example.test/scene3d/integrated/", undefined]) {
    assert.throws(() => harness({ token: "", apiBase: "https://api.example.test", pageUrl }), /로그인 세션/);
  }
  const { run } = harness({ token: "private-test-token", pageUrl: "https://other.example.test/" });
  assert.equal(run.snapshot().status, "ready");
});

test("an expired login asks to sign in again and the same request resumes with the new cookie", async () => {
  let photos = 0;
  const { run, calls } = harness({ token: "", apiBase: "/api/v1", pageUrl: TEAM_PAGE, handlers: {
    photos: () => ++photos === 1
      ? response({ error: { code: "authentication_required", message: "유효한 인증이 필요합니다.", request_id: "req-login" } }, 401)
      : response({ photo_id: "photo-a", ...input().metadata, storage_status: "available" }, 201),
  } });
  const expired = await run.start();
  assert.equal(expired.status, "error"); assert.equal(expired.error.code, "authentication_required");
  assert.equal(expired.error.http_status, 401); assert.equal(expired.error.request_id, "req-login");
  assert.match(expired.error.message, /다시 로그인/);
  assert.throws(() => run.retry({ token: "private-test-token" }), /새로 촬영/);
  const resumed = await run.retry({ token: "" });
  assert.equal(resumed.status, "succeeded"); assert.equal(resumed.photo_id, "photo-a");
  const sent = calls.filter(c => c.kind === "photos");
  assert.equal(sent.length, 2);
  assert.equal(sent[0].request.headers.get("Idempotency-Key"), sent[1].request.headers.get("Idempotency-Key"));
  assert.equal(await sent[0].request.text(), await sent[1].request.text());
});
