import test from "node:test";
import assert from "node:assert/strict";
import { createCaptureBatch } from "./capture-batch.js";
import { REGISTERED_GCTV_ONLY } from "./camera-registration.js";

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
function fixture({ capture: captureImpl, register: registrationImpl, onChange, monotonicNow } = {}) {
  const cameraData = { cameras: [camera(1), camera(2)] }, site = { roads: [road("road-a"), road("road-b")] };
  const roadSites = new Map([
    ["gis-cctv-site-1", { directions: [direction(1, "road-a", "north"), direction(1, "road-b", "south")] }],
    ["gis-cctv-site-2", { directions: [direction(2, "road-b", "east")] }],
  ]);
  const captures = [], registrations = [], states = [];
  const batch = createCaptureBatch({ cameraData, roadSites, site, monotonicNow,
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

test("omitted and null requested roads preserve all directions and the same request identity", async () => {
  const f = fixture(), input = request();
  const first = await f.batch.start(input, settings());
  const second = await f.batch.start({ ...input, road_segment_ids: null }, settings());
  assert.equal(first.status, "completed");
  assert.deepEqual(second.items, first.items);
  assert.equal(f.captures.length, 3, "legacy null must not start another capture batch");
  assert.equal(Object.hasOwn(input, "road_segment_ids"), false, "the caller request is not mutated");
});

test("four-direction camera captures and claims only requested directions 2 and 4, keeping both views of the same road", async () => {
  const f = pipelineFixture({ count: 4 }), claims = [];
  f.roadSites.get("gis-cctv-site-1").directions = [
    direction(1, "road-a", "north"), direction(1, "road-b", "east"),
    direction(1, "road-a", "south"), direction(1, "road-b", "west"),
  ];
  f.input.road_segment_ids = ["road-b"];
  const running = f.batch.start(f.input, f.options, { beforeStart: snapshot => claims.push(snapshot) });
  await tick();
  assert.equal(claims.length, 1);
  assert.deepEqual(claims[0].items.map(item => item.direction_number), [2, 4]);
  assert.deepEqual(claims[0].items.map(item => item.road_segment_id), ["road-b", "road-b"]);
  assert.deepEqual(f.captures.map(item => item.target.directionNumber), [2, 4]);
  assert.deepEqual(f.captures.map(item => item.target.direction.id), [
    "gis-cctv-site-1:road-b:east", "gis-cctv-site-1:road-b:west",
  ]);
  assert.equal(f.runs.length, 2, "unrequested directions never create photo/analysis runs");
  for (const run of f.runs) run.completion.resolve(analyzed(run.number));
  const result = await running;
  assert.equal(result.status, "completed");
  assert.deepEqual(result.items.map(item => item.direction_number), [2, 4]);
  assert.ok(result.items.every(item => item.analysis_status === "succeeded"));
  assert.ok(f.captures.every(item => item.target.road.analysis_width_m === null), "null GIS width remains null");
});

test("a CCTV with no requested road reports one null-direction failure without rendering, uploading or analyzing", async () => {
  const f = fixture(), claims = [];
  f.site.roads.push(road("road-not-viewed"));
  const input = { ...request(), road_segment_ids: ["road-not-viewed"] };
  const result = await f.batch.start(input, { ...settings(), analyze: true }, {
    beforeStart: snapshot => claims.push(snapshot),
  });
  assert.equal(result.status, "failed");
  assert.equal(claims.length, 1);
  assert.equal(result.items.length, 2);
  for (const item of result.items) {
    assert.equal(item.direction_id, null);
    assert.equal(item.road_segment_id, null);
    assert.equal(item.direction_number, null);
    assert.equal(item.analysis_status, "failed");
    assert.equal(item.reason_code, "no_requested_road");
    assert.match(item.reason_message, /요청한 경로 도로/);
    assert.equal(item.photo_id, null);
  }
  assert.equal(new Set(result.items.map(item => item.client_run_id)).size, 2);
  assert.equal(f.captures.length, 0);
  assert.equal(f.registrations.length, 0);
});

test("continuation source roads cannot select a direction whose primary road was not requested", async () => {
  const f = fixture();
  f.roadSites.get("gis-cctv-site-1").directions[0].source_road_ids.push("road-b");
  const result = await f.batch.start({ ...request(), camera_ids: [cameraId(1)], road_segment_ids: ["road-b"] }, settings());
  assert.equal(result.status, "completed");
  assert.deepEqual(f.captures.map(item => item.target.direction.id), ["gis-cctv-site-1:road-b:south"]);
  assert.equal(result.items[0].direction_number, 2);
});

test("invalid road filters are rejected before claims or any capture work", () => {
  for (const road_segment_ids of [[], "road-a", {}, false, [""], [" road-a"], ["road-a\n"], [1], ["road-a", "road-a"]]) {
    const f = fixture(), claims = [];
    assert.throws(() => f.batch.start({ ...request(), road_segment_ids }, { ...settings(), analyze: true }, {
      beforeStart: snapshot => claims.push(snapshot),
    }));
    assert.equal(claims.length, 0);
    assert.equal(f.captures.length, 0);
    assert.equal(f.registrations.length, 0);
    assert.deepEqual(f.batch.snapshot(), { status: "idle", busy: false, items: [] });
  }
});

test("requested road sets are snapshotted before awaiting a frame and changed sets cannot reuse an active request", async () => {
  const wait = deferred(), f = fixture({ capture: async () => {
    await wait.promise; return { blob: new Blob(["image"]), filename: "capture.png" };
  } });
  const input = { ...request(), road_segment_ids: ["road-b"] };
  const running = f.batch.start(input, settings());
  input.road_segment_ids[0] = "road-a";
  assert.throws(() => f.batch.start(input, settings()), /다른 조건/);
  wait.resolve();
  const result = await running;
  assert.equal(result.status, "completed");
  assert.deepEqual(f.captures.map(item => item.target.directionNumber), [2, 1]);
  assert.ok(result.items.every(item => item.road_segment_id === "road-b"));
});

test("the same requested road set in a different order reuses a completed request", async () => {
  const f = fixture(), input = { ...request(), road_segment_ids: ["road-b", "road-a"] };
  await f.batch.start(input, settings());
  await f.batch.start({ ...input, road_segment_ids: ["road-a", "road-b"] }, settings());
  assert.equal(f.captures.length, 3);
  assert.deepEqual(input.road_segment_ids, ["road-b", "road-a"]);
});

test("unknown cameras and invalid camera direction mappings remain distinct from no requested road", async () => {
  const f = fixture();
  f.roadSites.get("gis-cctv-site-1").directions = [direction(1, "road-a", "north"), direction(1, "road-a", "north")];
  const input = { ...request(), camera_ids: [cameraId(1), cameraId(99)], road_segment_ids: ["road-b"] };
  const result = await f.batch.start(input, { ...settings(), analyze: true });
  assert.equal(result.status, "failed");
  assert.ok(result.items.every(item => item.reason_code === "capture_mapping_unavailable"));
  assert.equal(f.captures.length, 0);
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
  assert.equal(result.items[1].reason, REGISTERED_GCTV_ONLY);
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

const analyzed = number => ({status:'succeeded',photo_id:`photo-${number}`,job_id:`job-${number}`,
  result:{status:'succeeded',analysis_result_id:`result-${number}`}});
const frame = target => ({blob:new Blob([target.direction.id]),filename:'capture.png',
  metadata:{captured_at:'2026-11-05T00:00:00.000Z'}});
function pipelineFixture({count=6, capture, upload, onChange, monotonicNow}={}) {
  const runs=[],events=[];
  const f=fixture({capture:target=>{events.push(`capture:${target.directionNumber}`);return capture ? capture(target) : frame(target);},
    onChange,monotonicNow,
    register:(input,number)=>{
      const run={input,number,completion:deferred(),stops:0,disposes:0,retries:0};runs.push(run);
      const perform=async retrying=>{
        if(retrying)run.retries++;
        events.push(`upload:${number}`);
        if(upload)await upload(run,retrying);
        input.onChange({photo_id:`photo-${number}`});
        await input.onRegistered({photo_id:`photo-${number}`});
        events.push(`analysis:${number}`);
        input.onChange({photo_id:`photo-${number}`,job_id:`job-${number}`});
        return run.completion.promise;
      };
      return {start:()=>perform(false),retry:()=>perform(true),
        stop(){run.stops++;},dispose(){run.disposes++;}};
    }});
  f.roadSites.get('gis-cctv-site-1').directions=Array.from({length:count},(_,index)=>direction(1,'road-a',`direction-${index}`));
  const input=request();input.camera_ids=[cameraId(1)];
  return {...f,runs,events,input,options:{...settings(),analyze:true,analysisConcurrency:4}};
}

test("안내 경로의 네 방향을 먼저 접수하고 분석 자리가 나면 차단 도로 재확인을 이어 간다",async()=>{
  const f=pipelineFixture();
  const directions=f.roadSites.get("gis-cctv-site-1").directions;
  directions[0]=direction(1,"road-a","north");
  directions[1]=direction(1,"road-a","south");
  for(let i=2;i<directions.length;i++)directions[i]=direction(1,"road-b",`view-${i}`);
  f.input.road_segment_ids=["road-b","road-a"];
  const running=f.batch.start(f.input,f.options);
  await tick();
  assert.deepEqual(f.captures.map(call=>call.target.directionNumber),[3,4,5,6]);
  assert.equal(f.batch.snapshot().items.length,6);
  for(const run of f.runs)run.completion.resolve(analyzed(run.number));
  await tick();
  assert.deepEqual(f.captures.map(call=>call.target.directionNumber),[3,4,5,6,1,2]);
  for(const run of f.runs)run.completion.resolve(analyzed(run.number));
  assert.equal((await running).status,"completed");
});

test('serial rendering overlaps uploads while each analysis awaits its photo report and unfinished directions stay capped at four',async()=>{
  const captureGates=Array.from({length:6},deferred),uploadGates=Array.from({length:6},deferred),reportGate=deferred();
  let renders=0,maxRenders=0,uploads=0,maxUploads=0,firstReport=true;
  const f=pipelineFixture({capture:async target=>{
    renders++;maxRenders=Math.max(maxRenders,renders);
    await captureGates[target.directionNumber-1].promise;renders--;return frame(target);
  },upload:async run=>{
    uploads++;maxUploads=Math.max(maxUploads,uploads);
    await uploadGates[run.number-1].promise;uploads--;
  }});
  const running=f.batch.start(f.input,f.options,{onProgress:async snapshot=>{
    if(firstReport && snapshot.items[0].photo_id){firstReport=false;await reportGate.promise;}
  }});
  await tick();assert.equal(f.captures.length,1);assert.equal(f.runs.length,0);
  for(let index=0;index<3;index++){
    captureGates[index].resolve();await tick();
    assert.equal(f.captures.length,index+2);assert.equal(f.runs.length,index+1);
  }
  captureGates[3].resolve();await tick();
  assert.equal(f.captures.length,4);assert.equal(f.runs.length,4);
  assert.equal(uploads,4,'pending photo uploads do not block the next render');
  uploadGates[0].resolve();await tick();assert.equal(f.captures.length,4);
  assert.equal(f.events.includes('analysis:1'),false);
  reportGate.resolve();await tick();assert.equal(f.captures.length,4);
  for(let index=1;index<4;index++){uploadGates[index].resolve();await tick();}
  assert.equal(f.captures.length,4);assert.equal(f.runs.length,4);
  assert.equal(f.batch.snapshot().items.filter(item=>item.status==='analyzing').length,4);
  f.runs[2].completion.resolve(analyzed(3));await tick();
  assert.equal(f.captures.length,5);assert.equal(f.runs[2].disposes,1);
  captureGates[4].resolve();await tick();
  assert.equal(f.runs[0].disposes,0);assert.equal(f.runs[1].disposes,0);
  uploadGates[4].resolve();await tick();assert.equal(f.captures.length,5);
  f.runs[0].completion.resolve(analyzed(1));await tick();assert.equal(f.captures.length,6);
  captureGates[5].resolve();await tick();
  uploadGates[5].resolve();await tick();
  for(const run of f.runs)run.completion.resolve(analyzed(run.number));
  const done=await running;
  assert.equal(done.status,'completed');assert.equal(maxRenders,1);assert.equal(maxUploads,4);
  assert.deepEqual(done.items.map(item=>item.analysis_result_id),['result-1','result-2','result-3','result-4','result-5','result-6']);
  assert.ok(f.runs.every(run=>run.disposes===1));
});

test('analysis concurrency defaults to one and rejects limits outside the server capacity',async()=>{
  const f=pipelineFixture({count:2}),options={...f.options};delete options.analysisConcurrency;
  for(const analysisConcurrency of [0,5,1.5,'4']) {
    assert.throws(()=>f.batch.start(f.input,{...options,analysisConcurrency}),/동시 분석 수/);
  }
  const running=f.batch.start(f.input,options);await tick();assert.equal(f.captures.length,1);
  f.runs[0].completion.resolve(analyzed(1));await tick();assert.equal(f.captures.length,2);
  f.runs[1].completion.resolve(analyzed(2));assert.equal((await running).status,'completed');
});

test('a pipeline pause stops every outstanding run and retries the same photos and runs before new directions',async()=>{
  const f=pipelineFixture(),running=f.batch.start(f.input,f.options);await tick();
  assert.equal(f.runs.length,4);
  const retained=f.runs.map(run=>run.input.capture);
  f.runs[1].completion.resolve({status:'error',photo_id:'photo-2',job_id:'job-2',error:{code:'connection_failed',message:'connection lost'}});
  const paused=await running;
  assert.equal(paused.status,'paused');assert.ok(f.runs.every(run=>run.stops===1));
  assert.equal(f.captures.length,4);assert.ok(f.runs.every(run=>run.disposes===0));
  f.runs[0].input.onChange({photo_id:'late-photo',job_id:'late-job'});
  assert.equal(f.batch.snapshot().items[0].photo_id,'photo-1');
  const oldCompletions=f.runs.map(run=>run.completion);
  for(const run of f.runs)run.completion=deferred();
  const resumed=f.batch.retry();await tick();
  assert.equal(f.runs.length,4);assert.equal(f.captures.length,4);
  assert.ok(f.runs.every(run=>run.retries===1));
  assert.deepEqual(f.runs.map(run=>run.input.capture),retained);
  for(let index=0;index<oldCompletions.length;index++)oldCompletions[index].resolve(analyzed(index+1));
  await tick();assert.equal(f.captures.length,4);assert.equal(f.runs[0].disposes,0);
  f.runs[0].completion.resolve(analyzed(1));await tick();assert.equal(f.captures.length,5);
  f.runs[1].completion.resolve(analyzed(2));await tick();assert.equal(f.captures.length,6);
  for(const run of f.runs)run.completion.resolve(analyzed(run.number));
  const done=await resumed;
  assert.equal(done.status,'completed');assert.equal(f.captures.length,6);
  assert.deepEqual(done.items.map(item=>item.photo_id),['photo-1','photo-2','photo-3','photo-4','photo-5','photo-6']);
});

test('stopping the pipeline cancels all local runs and ignores their late results and reports',async()=>{
  const f=pipelineFixture(),running=f.batch.start(f.input,f.options);await tick();
  const stopped=f.batch.stop();assert.equal(stopped.status,'cancelled');
  assert.ok(f.runs.every(run=>run.stops===1 && run.disposes===1));
  for(const run of f.runs){
    run.input.onChange({photo_id:'late-photo',job_id:'late-job'});
    await assert.rejects(run.input.onRegistered({photo_id:'late-photo'}),/중지/);
    run.completion.resolve(analyzed(run.number));
  }
  const done=await running;
  assert.equal(done.status,'cancelled');assert.equal(f.captures.length,4);
  assert.ok(done.items.every(item=>item.analysis_status==='failed'));
  assert.ok(done.items.every(item=>item.analysis_result_id===null));
});

test('a late photo report from a paused attempt cannot start retried analysis or release an unfinished slot',async()=>{
  const f=pipelineFixture({count:5}),oldReport=deferred(),retryReport=deferred();let retrying=false;
  const running=f.batch.start(f.input,f.options,{onProgress:async snapshot=>{
    if(snapshot.items[1].photo_id)await (retrying?retryReport.promise:oldReport.promise);
  }});
  await tick();assert.equal(f.captures.length,4);
  assert.deepEqual(f.events.filter(event=>event.startsWith('analysis:')),['analysis:1']);
  f.runs[0].completion.resolve({status:'error',error:{message:'lost'}});
  assert.equal((await running).status,'paused');
  for(const run of f.runs)run.completion=deferred();
  retrying=true;
  const resumed=f.batch.retry();await tick();assert.equal(f.captures.length,4);
  oldReport.resolve();await tick();assert.equal(f.captures.length,4);
  assert.deepEqual(f.events.filter(event=>event.startsWith('analysis:')),['analysis:1']);
  retryReport.resolve();await tick();assert.equal(f.captures.length,4);
  f.runs[0].completion.resolve(analyzed(1));await tick();assert.equal(f.captures.length,5);
  for(const run of f.runs)run.completion.resolve(analyzed(run.number));
  assert.equal((await resumed).status,'completed');
});

test('reused success preserves current photo and prior analysis provenance and counts as completed',async()=>{
  const f=fixture({capture:frame,register:(input,number)=>{
    const finish=async()=>{
      await input.onRegistered({photo_id:`current-photo-${number}`});
      return {...analyzed(number),photo_id:`current-photo-${number}`,analysis_status:'reused',analysis_photo_id:`original-photo-${number}`};
    };
    return {start:finish,retry:finish,stop(){},dispose(){}};
  }});
  const done=await f.batch.start(request(),{...settings(),analyze:true,analysisConcurrency:4});
  assert.equal(done.status,'completed');assert.ok(done.items.every(item=>item.analysis_status==='reused'));
  for(let index=0;index<done.items.length;index++){
    const item=done.items[index];assert.equal(item.photo_id,`current-photo-${index+1}`);
    assert.equal(item.analysis_photo_id,`original-photo-${index+1}`);
    assert.equal(item.job_id,`job-${index+1}`);assert.equal(item.analysis_result_id,`result-${index+1}`);
    assert.equal(item.publication_reason_code,null,'legacy reused provenance does not invent a publication reason');
  }
});

test('publication reasons are recorded without changing succeeded analysis or inferring reuse from unrelated values',async()=>{
  for(const reason of [null,undefined,'superseded_frame',42,'invalid reason',{}]) {
    const f=fixture({capture:frame,register:(input,number)=>{
      const finish=async()=>{
        await input.onRegistered({photo_id:`photo-${number}`});
        const value=analyzed(number);
        if(reason!==undefined)value.result.publication_reason_code=reason;
        return value;
      };
      return {start:finish,retry:finish,stop(){},dispose(){}};
    }});
    const done=await f.batch.start(request(),{...settings(),analyze:true});
    assert.equal(done.status,'completed');
    for(const [index,item] of done.items.entries()) {
      assert.equal(item.publication_reason_code,reason==='superseded_frame'?reason:null);
      assert.equal(item.analysis_status,'succeeded');assert.equal(item.analysis_photo_id,`photo-${index+1}`);
      assert.equal(item.photo_id,item.analysis_photo_id);assert.equal(item.analysis_result_id,`result-${index+1}`);
      assert.equal(item.reason_code,null,'publication metadata is not a capture failure');
    }
  }
});

test('failed analysis keeps the server diagnosis and removes authentication text from the reported reason',async()=>{
  for(const nested of [false,true]){
    const text='분석 도구 시간 제한: original-secret';
    const f=fixture({capture:frame,register:(input,number)=>{
      const finish=async()=>{
        await input.onRegistered({photo_id:`photo-${number}`});
        return {status:'failed',photo_id:`photo-${number}`,job_id:`job-${number}`,reason_code:'width_unavailable',
          outcome:'analysis_unavailable',...(nested?{result:{reason_message:text}}:{reason_message:text})};
      };
      return {start:finish,retry:finish,stop(){},dispose(){}};
    }});
    const done=await f.batch.start(request(),{...settings(),analyze:true,analysisConcurrency:4});
    assert.equal(done.status,'failed');
    assert.ok(done.items.every(item=>item.reason_code==='width_unavailable'
      && item.reason_message==='분석 도구 시간 제한: [인증 정보 제거]' && item.reason===item.reason_message));
    assert.ok(done.items.every(item=>item.photo_id && item.job_id));
    assert.equal(JSON.stringify(done).includes('original-secret'),false);
  }
});

test('missing or invalid server diagnosis uses the existing fallback within the capture report contract',async()=>{
  for(const reason_message of [undefined,null,{},'', '   ','bad\0message','x'.repeat(501)]){
    const f=fixture({capture:frame,register:(input,number)=>{
      const finish=async()=>{
        await input.onRegistered({photo_id:`photo-${number}`});
        return {status:'failed',photo_id:`photo-${number}`,job_id:`job-${number}`,reason_code:'width_unavailable',
          outcome:'analysis_unavailable',reason_message};
      };
      return {start:finish,retry:finish,stop(){},dispose(){}};
    }});
    const done=await f.batch.start(request(),{...settings(),analyze:true,analysisConcurrency:4});
    assert.equal(done.status,'failed');
    assert.ok(done.items.every(item=>item.reason_message==='해당 사진에서 통행 폭을 산출하지 못했습니다.'
      && item.reason_code==='width_unavailable' && item.analysis_status==='failed'));
  }
});

test('terminal report retry retains the successful result without recapture or rerunning analysis',async()=>{
  let failReport=true;
  const f=pipelineFixture({count:1}),running=f.batch.start(f.input,f.options,{onProgress:snapshot=>{
    if(failReport && snapshot.items[0].analysis_status==='succeeded'){failReport=false;throw new Error('report lost');}
  }});
  await tick();
  const value=analyzed(1);value.result.publication_reason_code='same_frame';
  f.runs[0].completion.resolve(value);
  const paused=await running;
  assert.equal(paused.status,'paused');assert.equal(paused.items[0].publication_reason_code,'same_frame');
  const done=await f.batch.retry();
  assert.equal(done.status,'completed');assert.equal(f.captures.length,1);
  assert.equal(f.runs[0].retries,0);assert.equal(done.items[0].analysis_result_id,'result-1');
  assert.equal(done.items[0].publication_reason_code,'same_frame');
  assert.equal(done.items[0].analysis_status,'succeeded');
  assert.equal(done.items[0].photo_id,paused.items[0].photo_id);
  assert.equal(done.items[0].analysis_photo_id,done.items[0].photo_id);
  assert.equal(JSON.parse(JSON.stringify(f.batch.snapshot())).items[0].publication_reason_code,'same_frame');
});

test('local monotonic timing includes registration retry wait and freezes the completed elapsed value',async()=>{
  let time=10,attempts=0;
  const f=fixture({monotonicNow:()=>time,capture:target=>{time+=5;return frame(target);},register:(input,number)=>{
    const finish=async()=>{
      if(number===1 && attempts++===0){time+=7;return {status:'error',error:{message:'try again'}};}
      time+=3;await input.onRegistered({photo_id:`photo-${number}`});
      time+=11;return analyzed(number);
    };
    return {start:finish,retry:finish,stop(){},dispose(){}};
  }});
  const paused=await f.batch.start(request(),{...settings(),analyze:true});
  assert.equal(paused.status,'paused');assert.equal(paused.items[0].capture_ms,5);assert.equal(paused.elapsed_ms,12);
  time+=100;const done=await f.batch.retry();
  assert.equal(done.status,'completed');assert.equal(done.items[0].registration_ms,110);
  assert.equal(done.items[0].analysis_ms,11);assert.equal(done.elapsed_ms,164);
  time+=1000;assert.equal(f.batch.snapshot().elapsed_ms,164);
});

test('failed capture keeps measured fractional time while unstarted stages stay null',async()=>{
  let time=10;
  const f=pipelineFixture({count:1,monotonicNow:()=>time,capture:()=>{time+=4.25;throw new Error('capture failed');}});
  const result=await f.batch.start(f.input,f.options),value=result.items[0];
  assert.equal(result.status,'failed');assert.equal(value.analysis_status,'failed');
  assert.deepEqual([value.capture_ms,value.registration_ms,value.analysis_ms],[4.25,null,null]);
  time+=100;assert.deepEqual(f.batch.snapshot().items[0],value);
});

test('stop freezes elapsed stages without marking unfinished analysis successful or changing late results',async()=>{
  let time=0;
  const f=pipelineFixture({count:1,monotonicNow:()=>time,capture:target=>{time+=5.25;return frame(target);},
    upload:()=>{time+=3.5;}});
  const running=f.batch.start(f.input,f.options);await tick();
  time+=11.75;
  const result=f.batch.stop(),value=result.items[0];
  assert.equal(result.status,'cancelled');assert.equal(value.analysis_status,'failed');
  assert.deepEqual([value.capture_ms,value.registration_ms,value.analysis_ms],[5.25,3.5,11.75]);
  time+=100;f.runs[0].completion.resolve(analyzed(1));await running;
  assert.deepEqual(f.batch.snapshot().items[0],value);assert.equal(value.analysis_result_id,null);
});

test('pause and immediate retry share an unfinished render before continuing sequential capture',async()=>{
  const rendering=deferred(),firstResult=deferred(),resumedResult=deferred();let firstStarts=0;
  const f=fixture({capture:async target=>{
    if(target.directionNumber===2)await rendering.promise;
    return frame(target);
  },register:(input,number)=>{
    const finish=async()=>{
      await input.onRegistered({photo_id:`photo-${number}`});
      if(number===1)return (++firstStarts===1?firstResult:resumedResult).promise;
      return analyzed(number);
    };
    return {start:finish,retry:finish,stop(){},dispose(){}};
  }});
  const running=f.batch.start(request(),{...settings(),analyze:true,analysisConcurrency:4});
  await tick();assert.equal(f.captures.length,2);
  firstResult.resolve({status:'error',error:{message:'offline'}});assert.equal((await running).status,'paused');
  const retried=f.batch.retry();await tick();assert.equal(f.captures.length,2);
  rendering.resolve();resumedResult.resolve(analyzed(1));
  assert.equal((await retried).status,'completed');assert.equal(f.captures.length,3);
});

test('pause and immediate retry share unfinished run construction and dispose a late construction only on stop',async()=>{
  const setup=deferred(),firstResult=deferred(),resumedResult=deferred();let starts=0,disposed=0,secondInput;
  const f=fixture({capture:frame,register:(input,number)=>{
    if(number===2){secondInput=input;return setup.promise;}
    const finish=async()=>{
      await input.onRegistered({photo_id:`photo-${number}`});
      if(number===1)return (++starts===1?firstResult:resumedResult).promise;
      return analyzed(number);
    };
    return {start:finish,retry:finish,stop(){},dispose(){}};
  }});
  const running=f.batch.start(request(),{...settings(),analyze:true,analysisConcurrency:4});
  await tick();assert.equal(f.registrations.length,3,'run construction can overlap the next captured direction');
  firstResult.resolve({status:'error',error:{message:'offline'}});assert.equal((await running).status,'paused');
  const retried=f.batch.retry();await tick();assert.equal(f.registrations.length,3,'retry keeps the pending factory and the completed third direction');
  const finish=async()=>{await secondInput.onRegistered({photo_id:'photo-2'});return analyzed(2);};
  setup.resolve({start:finish,retry:finish,stop(){},dispose(){disposed++;}});
  resumedResult.resolve(analyzed(1));
  assert.equal((await retried).status,'completed');assert.equal(f.registrations.length,3);assert.equal(disposed,1);

  const late=deferred();let lateDisposed=0;
  const g=fixture({capture:frame,register:()=>late.promise});
  const stopped=g.batch.start(request(),{...settings(),analyze:true,analysisConcurrency:4});await tick();
  g.batch.stop();late.resolve({start(){throw new Error('must not start');},retry(){},dispose(){lateDisposed++;}});
  assert.equal((await stopped).status,'cancelled');await tick();assert.equal(lateDisposed,3);
});

test('a retained factory applies the replacement token before its first upload after retry',async()=>{
  const setup=deferred(),firstResult=deferred(),resumedResult=deferred();let starts=0,secondInput,usedToken;
  const f=fixture({capture:frame,register:(input,number)=>{
    if(number===2){secondInput=input;return setup.promise;}
    const finish=async()=>{
      await input.onRegistered({photo_id:`photo-${number}`});
      if(number===1)return (++starts===1?firstResult:resumedResult).promise;
      return analyzed(number);
    };
    return {start:finish,retry:finish,stop(){},dispose(){}};
  }});
  const running=f.batch.start(request(),{...settings(),analyze:true,analysisConcurrency:4});await tick();
  firstResult.resolve({status:'error',error:{message:'expired'}});assert.equal((await running).status,'paused');
  const retried=f.batch.retry({token:'replacement-secret'});await tick();
  const finish=async token=>{
    usedToken=token;await secondInput.onRegistered({photo_id:'photo-2'});return analyzed(2);
  };
  setup.resolve({start:()=>finish(secondInput.settings.token),retry:({token})=>finish(token),stop(){},dispose(){}});
  resumedResult.resolve(analyzed(1));assert.equal((await retried).status,'completed');
  assert.equal(usedToken,'replacement-secret');assert.equal(f.registrations.length,3);
});


for (const reused of [false, true]) test(`requested-road skips do not make ${reused ? 'reused' : 'successful'} analysis partial`, async () => {
  const f = fixture({capture:frame, register:(input,number) => {
    const finish = async () => {
      await input.onRegistered({photo_id:`photo-${number}`});
      return {...analyzed(number), ...(reused ? {analysis_status:'reused',analysis_photo_id:`prior-photo-${number}`} : {})};
    };
    return {start:finish,retry:finish,stop(){},dispose(){}};
  }});
  const done = await f.batch.start({...request(),road_segment_ids:['road-a']},{...settings(),analyze:true});
  assert.equal(done.status,'completed');
  assert.equal(done.items.length,2);
  assert.equal(done.items[0].analysis_status,reused ? 'reused' : 'succeeded');
  assert.equal(done.items[1].analysis_status,'failed');
  assert.equal(done.items[1].reason_code,'no_requested_road');
  assert.equal(done.items[1].direction_id,null);
  assert.equal(done.items[1].photo_id,null);
  assert.equal(f.captures.length,1);assert.equal(f.registrations.length,1);
});

test('real width failure remains partial alongside a success and a requested-road skip',async()=>{
  const f=fixture({capture:frame,register:(input,number)=>{
    const finish=async()=>{
      await input.onRegistered({photo_id:`photo-${number}`});
      return number===1 ? analyzed(number) : {status:'failed',photo_id:`photo-${number}`,job_id:`job-${number}`,
        reason_code:'width_unavailable',reason_message:'통행 폭을 산출하지 못했습니다.'};
    };
    return {start:finish,retry:finish,stop(){},dispose(){}};
  }});
  f.roadSites.get('gis-cctv-site-1').directions.push(direction(1,'road-a','west'));
  const done=await f.batch.start({...request(),road_segment_ids:['road-a']},{...settings(),analyze:true});
  assert.equal(done.status,'partial_failed');
  assert.deepEqual(done.items.map(item=>item.analysis_status),['succeeded','failed','failed']);
  assert.deepEqual(done.items.map(item=>item.reason_code),[null,'width_unavailable','no_requested_road']);
});
