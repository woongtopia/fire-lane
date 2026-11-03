import test from "node:test";
import assert from "node:assert/strict";
import { createCaptureBatch } from "./capture-batch.js";

const cameraId = number => `CCTV-${String(number).padStart(32, "0")}`;
const camera = number => ({ id: `gis-cctv-site-${number}`, source_feature_index: number,
  source_properties: { cctv_site_id: cameraId(number) }, position_status: "GIS_POSITION_UNVERIFIED" });
const road = name => ({ id: name, source_id: name, source_id_field: "seg_uid", source_path: "roads.geojson",
  source_properties: { seg_uid: name, width_min_m: name === "road-b" ? null : 4 } });
const direction = (number, roadId, heading) => ({ id: `gis-cctv-site-${number}:${roadId}:${heading}`,
  source_road_ids: [roadId], heading_deg: 0 });
const request = (suffix = "1") => ({ capture_request_id: `capture-${suffix}`, context_id: `context-${suffix}`,
  scenario_id: "scenario-1", camera_ids: [cameraId(1), cameraId(2)] });
const settings = () => ({ token: "original-secret", sceneVersion: "scene-1", expectedOutcome: "normal",
  expectedBasis: "사전에 고정한 시험 장면", environment: { weather: "clear" } });
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function fixture({ capture: captureImpl, register: registrationImpl, onChange } = {}) {
  const cameraData = { cameras: [camera(1), camera(2)] }, site = { roads: [road("road-a"), road("road-b")] };
  const roadSites = new Map([
    ["gis-cctv-site-1", { directions: [direction(1, "road-a", "north"), direction(1, "road-b", "south")] }],
    ["gis-cctv-site-2", { directions: [direction(2, "road-b", "east")] }],
  ]);
  const captures = [], registrations = [], states = [];
  const batch = createCaptureBatch({ cameraData, roadSites, site,
    capture: async (target, options) => {
      captures.push({ target, options });
      return captureImpl ? captureImpl(target, options) : { blob: new Blob([target.direction.id]), filename: "capture.png" };
    },
    createRegistration: input => {
      registrations.push(input);
      if (registrationImpl) return registrationImpl(input, registrations.length);
      const finish = async () => { const state = { status: "registered", photo_id: `photo-${registrations.indexOf(input) + 1}` };
        input.onChange(state); return state; };
      return { start: finish, retry: finish, stop() {}, dispose() {} };
    },
    onChange: state => { states.push(state); onChange?.(state); },
  });
  return { batch, cameraData, roadSites, site, captures, registrations, states };
}

test("one request captures every direction sequentially, deduplicates CCTV IDs and preserves null road width", async () => {
  const f = fixture(), input = request(); input.camera_ids.push(cameraId(1));
  const result = await f.batch.start(input, settings());
  assert.equal(result.status, "completed");
  assert.deepEqual(f.captures.map(item => item.target.direction.id), [
    "gis-cctv-site-1:road-a:north", "gis-cctv-site-1:road-b:south", "gis-cctv-site-2:road-b:east",
  ]);
  assert.deepEqual(f.captures.map(item => item.target.directionNumber), [1, 2, 1]);
  assert.equal(f.captures[1].target.road.analysis_width_m, null);
  assert.deepEqual(result.items.map(item => item.photo_id), ["photo-1", "photo-2", "photo-3"]);
  assert.ok(f.states.some(state => state.status === "running" && state.items[0].photo_id === "photo-1"
    && state.items[1].status === "pending"));
  assert.ok(!JSON.stringify(result).includes("original-secret"));
});

test("unknown CCTV, duplicate source identity and virtual cameras fail without guessing another source", async () => {
  const f = fixture();
  f.cameraData.cameras.push({ ...camera(3), source_properties: { cctv_site_id: cameraId(1) } });
  f.cameraData.cameras[1].position_status = "USER_PLACED_VIRTUAL";
  const input = request(); input.camera_ids.push(cameraId(99));
  const result = await f.batch.start(input, settings());
  assert.equal(result.status, "failed");
  assert.deepEqual(result.items.map(item => item.status), ["unavailable", "unavailable", "unavailable"]);
  assert.match(result.items[0].reason, /중복/);
  assert.match(result.items[1].reason, /등록 GCTV/);
  assert.match(result.items[2].reason, /장면 자료에 없습니다/);
  assert.equal(f.captures.length, 0);
});

test("unlinked cardinal directions and duplicate direction IDs remain unavailable while valid directions continue", async () => {
  const f = fixture();
  f.roadSites.get("gis-cctv-site-1").directions = [
    { id: "gis-cctv-site-1:cardinal:north", source_road_ids: [] },
    direction(1, "road-a", "south"), direction(1, "road-a", "south"),
  ];
  const result = await f.batch.start(request(), settings());
  assert.equal(result.status, "partial_failed");
  assert.deepEqual(result.items.map(item => item.status), ["unavailable", "unavailable", "unavailable", "registered"]);
  assert.equal(f.captures.length, 1);
});

test("capture failure is recorded per direction and does not prevent the remaining cameras", async () => {
  const f = fixture({ capture: target => {
    if (target.directionNumber === 2) throw new Error("CCTV 고장으로 촬영할 수 없습니다.");
    return { blob: new Blob(["image"]), filename: "capture.png" };
  } });
  const result = await f.batch.start(request(), settings());
  assert.equal(result.status, "partial_failed");
  assert.deepEqual(result.items.map(item => item.status), ["registered", "capture_failed", "registered"]);
  assert.match(result.items[1].reason, /CCTV 고장/);
  assert.equal(f.registrations.length, 2);
});

test("request, source direction and nested settings are copied before asynchronous capture", async () => {
  const wait = deferred();
  const f = fixture({ capture: async () => { await wait.promise; return { blob: new Blob(["image"]), filename: "capture.png" }; } });
  const input = request(), options = settings();
  const running = f.batch.start(input, options);
  input.camera_ids.length = 0; input.scenario_id = "changed"; options.environment.weather = "snow";
  f.roadSites.get("gis-cctv-site-1").directions[0].heading_deg = 180;
  await tick();
  assert.equal(f.captures[0].target.direction.heading_deg, 0);
  assert.equal(f.captures[0].options.environment.weather, "clear");
  wait.resolve();
  const result = await running;
  assert.equal(result.scenario_id, "scenario-1"); assert.equal(result.items.length, 3);
});

test("duplicate request shares work, rejects changed conditions, and completed history does not recapture", async () => {
  const wait = deferred();
  const f = fixture({ capture: async () => { await wait.promise; return { blob: new Blob(["image"]), filename: "capture.png" }; } });
  const first = f.batch.start(request(), settings());
  assert.equal(f.batch.start(request(), settings()), first);
  assert.throws(() => f.batch.start(request(), { ...settings(), sceneVersion: "different" }), /다른 조건/);
  assert.throws(() => f.batch.start(request("2"), settings()), /진행 중/);
  wait.resolve(); await first;
  const prior = await f.batch.start(request(), settings()); prior.items[0].photo_id = "changed";
  assert.equal(f.batch.snapshot().items[0].photo_id, "photo-1");
  assert.equal(f.captures.length, 3);
  await f.batch.start(request("2"), settings());
  assert.equal((await f.batch.start(request(), settings())).items[0].photo_id, "photo-1");
  assert.equal(f.captures.length, 6);
});

test("registration failure pauses with the same capture and run, then retry continues without recapture", async () => {
  let firstInput, retries = 0;
  const f = fixture({ register: (input, number) => {
    if (number > 1) return { start: async () => ({ status: "registered", photo_id: `photo-${number}` }), retry() {}, dispose() {} };
    firstInput = input;
    return { start: async () => ({ status: "error", error: { message: "서버 연결 실패 original-secret" } }),
      retry: async ({ token }) => { retries++; assert.equal(token, "replacement-secret");
        input.onChange({ photo_id: "photo-1" }); return { status: "registered", photo_id: "photo-1" }; },
      dispose() {}, stop() {} };
  } });
  const paused = await f.batch.start(request(), settings());
  assert.equal(paused.status, "paused"); assert.equal(f.captures.length, 1);
  assert.equal(f.registrations.length, 1);
  assert.ok(!JSON.stringify(paused).includes("original-secret"));
  assert.throws(() => f.batch.start(request("2"), settings()), /진행 중/);
  const done = await f.batch.retry({ token: "replacement-secret" });
  assert.equal(done.status, "completed"); assert.equal(retries, 1);
  assert.equal(f.registrations[0], firstInput); assert.equal(f.captures.length, 3);
  assert.equal(f.captures[1].options.token, "replacement-secret");
  assert.ok(f.states.some(state => state.status === "running" && state.items[0].status === "registering" && state.items[0].photo_id === "photo-1"));
  assert.ok(!JSON.stringify(f.states).includes("replacement-secret"));
});

test("stop during a capture does not register its late image or change a newer request", async () => {
  const wait = deferred(); let slow = true;
  const f = fixture({ capture: async () => {
    if (slow) await wait.promise;
    return { blob: new Blob(["image"]), filename: "capture.png" };
  } });
  const oldRun = f.batch.start(request(), settings()); await tick();
  assert.equal(f.batch.stop().status, "cancelled");
  slow = false;
  const next = await f.batch.start(request("2"), settings());
  assert.equal(next.status, "completed"); wait.resolve();
  const old = await oldRun;
  assert.equal(old.capture_request_id, "capture-1"); assert.equal(old.status, "cancelled");
  assert.equal(f.batch.snapshot().capture_request_id, "capture-2");
  assert.equal(f.registrations.length, 3);
});

test("stop during registration ignores late success and does not claim server cancellation", async () => {
  const wait = deferred(); let listener, stopped = 0, disposed = 0;
  const f = fixture({ register: input => {
    listener = input.onChange;
    return { start: () => wait.promise, retry() {}, stop() { stopped++; }, dispose() { disposed++; } };
  } });
  const running = f.batch.start(request(), settings()); await tick();
  const stoppedState = f.batch.stop();
  assert.equal(stopped, 1); assert.equal(disposed, 1);
  assert.match(stoppedState.items[0].reason, /서버 등록 취소를 뜻하지 않습니다/);
  listener({ photo_id: "late-photo" }); wait.resolve({ status: "registered", photo_id: "late-photo" });
  const result = await running;
  assert.equal(result.status, "cancelled"); assert.equal(result.items[0].photo_id, null);
  assert.equal(f.captures.length, 1);
});

test("malformed request is rejected before capture and disposed execution cannot restart", () => {
  const f = fixture();
  for (const invalid of [null, {}, { ...request(), camera_ids: [] }, { ...request(), camera_ids: ["GCTV 1"] },
    { ...request(), context_id: "" }, { ...request(), scenario_id: "bad\nvalue" }]) {
    assert.throws(() => f.batch.start(invalid, settings()), /촬영 요청/);
  }
  assert.equal(f.captures.length, 0);
  f.batch.dispose(); assert.throws(() => f.batch.start(request(), settings()), /종료/);
});

test("a failing observer cannot duplicate or interrupt registration", async () => {
  const f = fixture({ onChange: () => { throw new Error("UI failure"); } });
  const result = await f.batch.start(request(), settings());
  assert.equal(result.status, "completed"); assert.equal(f.captures.length, 3);
});

test("an observer stopping at the registration transition cannot send a photo afterwards", async () => {
  let batch;
  const f = fixture({ onChange: state => {
    if (state.items.some(item => item.status === "registering")) batch.stop();
  } });
  batch = f.batch;
  const result = await batch.start(request(), settings());
  assert.equal(result.status, "cancelled");
  assert.equal(f.captures.length, 1); assert.equal(f.registrations.length, 0);
});

test('server mode fixes a unique UUID and explicit failure per unmappable camera before capture',async()=>{
  const f=fixture(),claims=[];
  f.roadSites.get('gis-cctv-site-1').directions=[direction(1,'road-a','north'),direction(1,'road-a','north')];
  const input=request();input.camera_ids=[cameraId(1),cameraId(99)];
  const result=await f.batch.start(input,{...settings(),analyze:true},{beforeStart:snapshot=>claims.push(snapshot)});
  assert.equal(result.status,'failed');assert.equal(f.captures.length,0);assert.equal(claims.length,1);
  assert.equal(claims[0].items.length,2);
  for(const item of claims[0].items) {
    assert.equal(item.analysis_status,'failed');assert.equal(item.direction_id,null);assert.equal(item.road_segment_id,null);
    assert.equal(item.reason_code,'capture_mapping_unavailable');assert.ok(item.reason_message);
    assert.match(item.client_run_id,/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
    for(const field of ['photo_id','captured_at','scene_version','analysis_photo_id','job_id','analysis_result_id'])assert.equal(item[field],null);
  }
  assert.notEqual(claims[0].items[0].client_run_id,claims[0].items[1].client_run_id);
});

test('a request check failure before capture pauses with no work, and stop preserves the claimed target IDs',async()=>{
  const f=fixture();let claimed;
  const result=await f.batch.start(request(),{...settings(),analyze:true},{
    beforeStart:snapshot=>{claimed=snapshot;},beforeStep:()=>{throw Object.assign(new Error('private server detail'),{status:409});},
  });
  assert.equal(result.status,'paused');assert.equal(result.hook_error.http_status,409);
  assert.equal(result.hook_error.stage,'capture');assert.equal(f.captures.length,0);
  assert.equal(JSON.stringify(result).includes('private server detail'),false);
  const stopped=f.batch.stop();assert.equal(stopped.status,'cancelled');
  assert.deepEqual(stopped.items.map(item=>item.client_run_id),claimed.items.map(item=>item.client_run_id));
  assert.ok(stopped.items.every(item=>item.analysis_status==='failed' && item.reason_code==='capture_stopped'));
});
