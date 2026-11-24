import test from "node:test";
import assert from "node:assert/strict";
import {createSharedManualJudgments,realDirectionObservation} from "../web/js/shared-manual-judgments.js";

const target = {dataset:"real", incidentId:"incident-A", roadId:"r-1", vehicleProfileId:"pumper",
  photo:{shared:true, dataset:"real", roadId:"r-1", photoId:"photo-1", version:1}};
const input = {decision:"impassable", reason:"주차", observationScope:"선택 사진의 입구"};

test("#517 real 최신 방향의 실패 사진만 AI 없는 판단 근거로 허용하고 오래된 사진·버전·방향 혼입을 막는다",async()=>{
  const {client,photo,status}=fixture();
  photo.camera_id="camera";
  Object.assign(status,{observation_state:"current",analysis_result_id:"other-direction-result"});
  const observed={camera_id:"camera",road_segment_id:"r-1",direction_id:"north",photo_id:"photo-1",photo_version:1,
    analysis_result_id:null,ai_color:null,free_width_m:null};
  const snapshot={dataset:"real",direction_observations:[observed]};
  const selection={photoId:"photo-1",version:1,allowMissingAnalysis:true};
  const directionObservation=realDirectionObservation(snapshot,"r-1","camera",selection);
  assert.equal(directionObservation,observed);
  assert.equal(realDirectionObservation(snapshot,"r-1","camera",{...selection,allowMissingAnalysis:false}),null);
  for(const wrong of [{photoId:"old-photo"},{version:2},{directionId:"south"}])
    assert.equal(realDirectionObservation(snapshot,"r-1","camera",{...selection,...wrong}),null);
  assert.equal(realDirectionObservation({...snapshot,direction_observations:[observed,{...observed,direction_id:"south"}]},
    "r-1","camera",selection),null,"한 사진의 방향이 모호하면 선택하지 않는다");
  const scoped={...target,directionObservation,photo:{...target.photo,siteId:"camera"}};
  assert.equal((await client.inspect(scoped,{incident:true})).writeError,null,"다른 방향의 성공 ID는 요구하지 않는다");
  const failed={status:"failed",photo_id:"photo-1",version:1,result:{road_segment_id:"r-1",reason_code:"width_unavailable"}};
  scoped.photo.analysis=failed;
  assert.equal((await client.inspect(scoped,{incident:true})).writeError,null);
  scoped.photo.analysis={...failed,status:"succeeded",result:{road_segment_id:"r-1",analysis_result_id:"cached-success",
    vehicle_profile_id:"pumper",color:"green",free_width_m:4}};
  assert.equal((await client.inspect(scoped,{incident:true})).writeError,null,"같은 사진의 과거 성공 캐시보다 최신 신고 방향의 실패를 기준으로 삼는다");
  for(const patch of [{status:"queued"},{status:"running"},{status:"stale"},{photo_id:"old-photo"},{version:2},{is_current:false},
    {result:{road_segment_id:"r-2"}}]){
    scoped.photo.analysis={...failed,...patch};
    assert.ok((await client.inspect(scoped,{incident:true})).writeError,JSON.stringify(patch));
  }
  scoped.photo.analysis=failed;
  for(const invalid of [null,{...observed,photo_id:"old-photo"},{...observed,photo_version:2},
    {...observed,camera_id:"other-camera"},{...observed,road_segment_id:"r-2"},{...observed,direction_id:null},
    {...observed,ai_color:"green"},{...observed,free_width_m:4}])
    assert.ok((await client.inspect({...scoped,directionObservation:invalid},{incident:true})).writeError);
  photo.version=2;
  assert.match((await client.inspect(scoped,{incident:true})).writeError,/사진 버전/);
});

test("#517 real 성공은 같은 최신 방향의 서버 근거를 우선하고 simulation 실패는 계속 막는다",async()=>{
  const {client,photo}=fixture();
  photo.camera_id="camera";
  const observed={camera_id:"camera",road_segment_id:"r-1",direction_id:"north",photo_id:"photo-1",photo_version:1,
    analysis_result_id:"result-north",ai_color:"red",free_width_m:1};
  const analysis={status:"succeeded",photo_id:"photo-1",version:1,
    result:{analysis_result_id:"result-north",road_segment_id:"r-1",vehicle_profile_id:"pumper"}};
  const scoped={...target,directionObservation:observed,photo:{...target.photo,siteId:"camera",analysis}};
  assert.equal((await client.inspect(scoped,{incident:true})).writeError,null);
  const cached={...analysis,result:{...analysis.result,analysis_result_id:"older-result"}};
  assert.equal((await client.inspect({...scoped,photo:{...scoped.photo,analysis:cached}},{incident:true})).writeError,null,
    "최신 방향의 성공이 history_only이면 사진 캐시에 이전 결과 ID가 남아 있어도 판단한다");
  for(const patch of [{photo_id:"other-photo"},{version:2},{result:{...analysis.result,road_segment_id:"r-2"}},
    {status:"queued"},{status:"running"}])
    assert.ok((await client.inspect({...scoped,photo:{...scoped.photo,analysis:{...cached,...patch}}},{incident:true})).writeError);
  Object.assign(photo,{source_kind:"simulation",scenario_id:"scene"});
  const simulation={...target,dataset:"simulation",scenarioId:"scene",contextId:"ctx",photo:{...target.photo,
    dataset:"simulation",captureContextId:"ctx",captureItem:{photo_id:"photo-1",road_segment_id:"r-1",analysis_status:"failed",analysis_result_id:null}}};
  assert.match((await client.inspect(simulation,{incident:true})).writeError,/연결된 분석 사진/);
});

test("신고 판단은 현재 검증된 방향의 결과를 보내며 같은 도로의 나중 게시 방향을 요구하지 않는다",async()=>{
  const {client,photo,status}=fixture();
  Object.assign(photo,{source_kind:"simulation",scenario_id:"scenario",camera_id:"camera"});
  Object.assign(status,{observation_state:"current",analysis_result_id:"other-direction"});
  const t={...target,dataset:"simulation",scenarioId:"scenario",contextId:"ctx",photo:{...target.photo,
    dataset:"simulation",siteId:"camera",captureContextId:"ctx",captureItem:{photo_id:"photo-1",road_segment_id:"r-1",
      analysis_status:"succeeded",analysis_result_id:"narrow-direction"}}};
  assert.equal((await client.inspect(t,{incident:true})).writeError,null);
  assert.match((await client.inspect(t)).writeError,/게시 분석이 다릅니다/);
  t.photo.captureVerificationMessage="분석 근거 확인 중";
  assert.match((await client.inspect(t,{incident:true})).writeError,/연결된 분석 사진/);
  Object.assign(t.photo.captureItem,{analysis_status:"reused",analysis_photo_id:"original-photo"});
  t.photo.captureNeedsReuseProof=true;
  assert.equal((await client.inspect(t,{incident:true})).writeError,null,"원본 대응을 검증하는 신고 POST로만 넘긴다");
  assert.match((await client.inspect(t)).writeError,/연결된 분석 사진/);
});

function fixture(forward) {
  let sequence = 0;
  const calls = [], rows = [], keys = new Map();
  const status = {road_segment_id:"r-1", vehicle_profile_id:"pumper", version:2,
    observation_state:"missing", analysis_result_id:null};
  const photo = {photo_id:"photo-1", version:1, road_segment_id:"r-1", source_kind:"field_photo"};
  async function request(path, opts) {
    calls.push({path, ...opts});
    if (opts.method !== "POST") {
      if (path === "/roads/status") return {items:[{...status}]};
      if (path === "/photos/photo-1") return {...photo};
      assert.equal(path, "/roads/r-1/manual-judgments");
      return {items:structuredClone(rows), next_cursor:null};
    }
    if (keys.has(opts.idempotencyKey)) return keys.get(opts.idempotencyKey);
    if (opts.body.expected_status_version !== status.version)
      throw Object.assign(new Error("최신 결과를 확인하세요."), {status:409, code:"version_conflict"});
    status.version++;
    let row;
    if (path.endsWith("/revocation")) {
      const id = path.split("/")[2];
      rows.find(item => item.judgment_id === id).status = "revoked";
      row = {judgment_id:id, status:"revoked", road_status_version:status.version};
    } else {
      assert.equal(path, "/roads/r-1/manual-judgments");
      row = {...opts.body, road_segment_id:"r-1", judgment_id:"judgment-" + opts.idempotencyKey,
        status:opts.body.expires_at ? "active" : "needs_review", road_status_version:status.version};
      rows.unshift({...row});
    }
    keys.set(opts.idempotencyKey, row);
    return row;
  }
  const client = createSharedManualJudgments({
    createKey:() => "key-" + (++sequence), request:(path, opts) => forward ? forward(path, opts, request) : request(path, opts),
  });
  return {client, calls, rows, status, photo};
}

test("기한을 정하지 않은 판단은 서버 재검토 이력으로 저장하고 같은 신고에서 철회한다", async () => {
  const {client, calls} = fixture();
  const row = await client.save(target, input);
  assert.equal(row.status, "needs_review");
  assert.deepEqual(calls.at(-1).body, {decision:"impassable", reason:"주차", observation_scope:row.observation_scope,
    observed_at:null, expires_at:null, vehicle_profile_id:"pumper", expected_status_version:2,
    based_on_analysis_result_id:null, evidence_ref:"photo-1"});
  assert.equal((await client.read(target)).history[0].judgment_id, row.judgment_id);
  const other = {...target, incidentId:"incident-B"};
  const {history, evidenceHistory} = await client.read(other);
  assert.equal(history.length, 0);
  assert.equal(evidenceHistory[0].judgment_id, row.judgment_id);
  await assert.rejects(client.revoke(other, row.judgment_id, "다른 신고"), /이 신고/);
  const revoked = await client.revoke(target, row.judgment_id, "현장 확인");
  assert.equal(revoked.status, "revoked");
  assert.deepEqual(calls.at(-1).body, {expected_status_version:3, reason:"현장 확인"});
  assert.equal((await client.read(target)).history[0].status, "revoked");
});

test("버전 충돌은 최신 근거를 다시 읽고 사용자에게 알리며 자동 덮어쓰기를 하지 않는다", async () => {
  const {client, status, calls} = fixture();
  await client.read(target);
  status.version++;
  await assert.rejects(client.save(target, input), {status:409, code:"version_conflict"});
  assert.equal(calls.filter(call => call.method === "POST").length, 1);
  assert.equal(calls.at(-1).path, "/roads/r-1/manual-judgments");
  assert.equal((await client.save(target, input)).road_status_version, 4);
});

test("응답 유실 후 같은 판단을 다시 보내면 원래 본문과 재전송 키로 중복 저장을 막는다", async () => {
  let lost = true;
  const {client, calls, rows} = fixture(async (path, opts, request) => {
    const result = await request(path, opts);
    if (opts.method === "POST" && lost) {
      lost = false;
      throw Object.assign(new Error("응답 유실"), {status:0});
    }
    return result;
  });
  await assert.rejects(client.save(target, input), /응답 유실/);
  await client.read(target);
  await client.save(target, input);
  const writes = calls.filter(call => call.method === "POST");
  assert.equal(writes.length, 2);
  assert.equal(writes[0].idempotencyKey, writes[1].idempotencyKey);
  assert.deepEqual(writes[0].body, writes[1].body);
  assert.equal(rows.length, 1);
});

test("simulation 사진·시나리오·근거·차량이 일치할 때만 현재 결과에 판단을 기록한다", async () => {
  const {client, status, photo, calls} = fixture();
  Object.assign(photo, {source_kind:"simulation", scenario_id:"scenario-A"});
  Object.assign(status, {observation_state:"current", analysis_result_id:"result-1"});
  const scoped = {...target, dataset:"simulation", scenarioId:"scenario-A", contextId:"capture-A",
    photo:{...target.photo, dataset:"simulation", captureContextId:"capture-A",
      captureItem:{photo_id:"photo-1", road_segment_id:"r-1", analysis_status:"succeeded", analysis_result_id:"result-1"}}};
  assert.equal((await client.save(scoped, input)).based_on_analysis_result_id, "result-1");
  assert.equal(calls.find(call => call.path === "/roads/status").query.scenario_id, "scenario-A");
  await assert.rejects(client.save({...scoped, scenarioId:"scenario-B"}, input), /시나리오/);
  await assert.rejects(client.save({...scoped, contextId:"capture-B"}, input), /촬영 요청/);
  await assert.rejects(client.save({...scoped, vehicleProfileId:"ladder"}, input), /도로·차량/);
  status.analysis_result_id = "other";
  assert.match((await client.read(scoped)).writeError, /게시 분석/);
  await assert.rejects(client.save(scoped, input), /게시 분석/);
  assert.equal(calls.filter(call => call.method === "POST").length, 1);
});

test("새 탭의 기존 real 사진은 서버가 확인한 사진 버전·도로·차량의 현재 게시 결과만 저장 근거로 쓴다", async () => {
  const {client, status, photo, calls} = fixture();
  Object.assign(status, {observation_state:"current", analysis_result_id:"result-A"});
  const proof = {photo_id:"photo-1", photo_version:1, road_segment_id:"r-1",
    vehicle_profile_id:"pumper", analysis_result_id:"result-A"};
  for (const wrong of [null, {...proof, photo_id:"photo-2"}, {...proof, photo_version:2},
    {...proof, road_segment_id:"r-2"}, {...proof, vehicle_profile_id:"ladder"}, {...proof, analysis_result_id:"old"}]) {
    photo.published_analysis = wrong;
    assert.match((await client.read(target)).writeError, /게시 분석/);
  }
  photo.published_analysis = proof;
  const pending = {...target, photo:{...target.photo, analysis:{status:"queued"}}};
  assert.match((await client.read(pending)).writeError, /분석 결과/);
  assert.equal((await client.read(target)).writeError, null);
  assert.equal((await client.save(target,input)).based_on_analysis_result_id, "result-A");
  assert.ok(calls.filter(call => call.path === "/photos/photo-1").every(call => call.query.vehicle_profile_id === "pumper"));
});

for (const directionObservation of [undefined, null])
test(`신고 방향 관측이 ${directionObservation === undefined ? "없어도" : "null이어도"} 현재 real 게시 분석을 검증해 판단을 허용한다`, async () => {
  const {client, status, photo, calls} = fixture();
  Object.assign(status, {observation_state:"current", analysis_result_id:"result-A"});
  const proof = {photo_id:"photo-1", photo_version:1, road_segment_id:"r-1",
    vehicle_profile_id:"pumper", analysis_result_id:"result-A"};
  photo.published_analysis = proof;
  const scoped = directionObservation === undefined ? target : {...target, directionObservation};
  assert.equal((await client.inspect(scoped, {incident:true})).writeError, null,
    "다른 화면의 현재 게시 분석 근거는 신고 방향 관측 없이도 사용할 수 있다");

  for (const wrong of [null, {...proof, photo_id:"photo-2"}, {...proof, photo_version:2},
    {...proof, road_segment_id:"r-2"}, {...proof, vehicle_profile_id:"ladder"}, {...proof, analysis_result_id:"old"}]) {
    photo.published_analysis = wrong;
    assert.match((await client.inspect(scoped, {incident:true})).writeError, /게시 분석/,
      "방향 관측이 없어도 사진·버전·도로·차량·게시 결과 일치는 검증한다");
  }
  photo.published_analysis = proof;
  photo.version = 2;
  assert.match((await client.inspect(scoped, {incident:true})).writeError, /사진 버전/);
  photo.version = 1;

  const analysis = {status:"succeeded", photo_id:"photo-1", version:1, is_current:true,
    result:{road_segment_id:"r-1", vehicle_profile_id:"pumper", analysis_result_id:"result-A"}};
  for (const patch of [{status:"failed"}, {status:"queued"}, {status:"running"}, {status:"stale"},
    {is_current:false}, {photo_id:"old-photo"}, {version:2}, {result:{...analysis.result, road_segment_id:"r-2"}}]) {
    const cached = {...scoped, photo:{...scoped.photo, analysis:{...analysis, ...patch}}};
    assert.match((await client.inspect(cached, {incident:true})).writeError, /분석 결과/,
      "현재 게시 근거가 있어도 실패·진행 중·오래되거나 다른 사진의 캐시는 허용하지 않는다");
  }
  assert.equal((await client.inspect({...scoped, photo:{...scoped.photo, analysis}}, {incident:true})).writeError, null);
  assert.equal(calls.filter(call => call.method === "POST").length, 0, "근거 확인은 판단을 저장하지 않는다");
});

test("초기화하면 뒤늦은 이전 신고 읽기가 저장 요청으로 이어지지 않는다", async () => {
  let release;
  const {client, calls} = fixture(async (path, opts, request) => {
    if (path === "/roads/status") await new Promise(resolve => { release = resolve; });
    return request(path, opts);
  });
  const old = client.save(target, input);
  client.reset();
  release();
  await assert.rejects(old, {name:"AbortError"});
  assert.equal(calls.filter(call => call.method === "POST").length, 0);
});

test("사진만 교체돼 도로 버전이 그대로여도 기존 확인 화면에서 저장할 수 없다", async () => {
  const {client, photo, calls} = fixture();
  await client.read(target);
  photo.version++;
  await assert.rejects(client.save(target, input), /사진 버전/);
  assert.equal(calls.filter(call => call.method === "POST").length, 0);
});

test("다른 단말의 미신고 화면은 동일 사진·버전 이력만 참고하고 변경할 수 없다", async () => {
  const {client} = fixture();
  const row = await client.save(target, input);
  client.reset();
  const gallery = {...target, incidentId:null};
  const seen = await client.read(gallery);
  assert.equal(seen.history.length, 0);
  assert.equal(seen.evidenceHistory[0].judgment_id, row.judgment_id);
  assert.match(seen.writeError, /신고/);
  await assert.rejects(client.save(gallery, input), /신고/);
  await assert.rejects(client.revoke(gallery, row.judgment_id, "다른 단말"), /신고/);
});
