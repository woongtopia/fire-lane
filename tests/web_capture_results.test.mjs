import test from "node:test";
import assert from "node:assert/strict";
import {capturePhoto,createCaptureResults} from "../web/js/ui/capture-results.js";
import {createIncidentFrameReview} from "../web/js/road-assessment/incident-frame-review.js";

const tick=()=>new Promise(resolve=>setImmediate(resolve));
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const config={vehicleProfileId:"vehicle-1",configId:"config-1"};
const item=(extra={})=>({camera_id:"camera-1",direction_id:"east",road_segment_id:"road-1",client_run_id:"run-1",
  analysis_status:"succeeded",photo_id:"photo-current",captured_at:"2026-10-29T01:02:03Z",scene_version:"scene-1",
  analysis_photo_id:null,job_id:"job-1",analysis_result_id:"result-1",reason_code:null,reason_message:null,...extra});
const round=(extra={})=>({capture_request_id:"capture-1",context_id:"context-1",status:"completed",version:1,
  scenario_id:"scenario-1",vehicle_profile_id:config.vehicleProfileId,config_id:config.configId,items:[item()],...extra});
const photo=(extra={})=>({photo_id:"photo-current",camera_id:"camera-1",road_segment_id:"road-1",source_kind:"simulation",
  scenario_id:"scenario-1",scene_version:"scene-1",captured_at:"2026-10-29T01:02:03Z",version:2,label:"동쪽 사진",...extra});
const analysis=(extra={})=>({job_id:"job-1",photo_id:"photo-current",status:"succeeded",client_run_id:"run-1",
  result:{analysis_result_id:"result-1",road_segment_id:"road-1",vehicle_profile_id:config.vehicleProfileId,
    config_id:config.configId,publication_status:"published"},...extra});

function fixture(read=async path=>path.startsWith("/photos/") ? photo() : analysis(),extraOptions={}){
  const calls=[],events=[],photoPackets=[],evidencePackets=[],itemPackets=[],scopes=[],refreshes=[];
  const results=createCaptureResults({
    photos:{
      setCaptureScope(scope,options){scopes.push({target:"photos",scope,options});},
      replaceCapturePhotos(packet){events.push("photos");photoPackets.push(structuredClone(packet));return true;},
    },
    roadWidths:{
      setCaptureScope(scope){scopes.push({target:"roads",scope});},
      setCaptureEvidence(packet){events.push("evidence");evidencePackets.push(structuredClone(packet));return true;},
      async refreshShared(options){events.push("refresh");refreshes.push(options);},
    },
    request:async(path,options)=>{calls.push({path,...options});return read(path,options);},
    onItems(entries){events.push("items");itemPackets.push(structuredClone(entries));},
    ...extraOptions,
  });
  results.begin({contextId:"context-1",config});
  return {results,calls,events,photoPackets,evidencePackets,itemPackets,scopes,refreshes,
    apply:(value=round(),options={})=>results.apply(value,{contextId:"context-1",signal:new AbortController().signal,...options})};
}

test("시간과 함께 사진·결과·상태·사유가 바뀌면 이전 검증을 재사용하지 않는다",async()=>{
  for(const change of [{photo_id:"photo-next"},{analysis_result_id:"result-next"},{job_id:"job-next"},
    {analysis_status:"reused",analysis_photo_id:"photo-original"},{reason_code:"updated_reason",reason_message:"확인 필요"}]){
    let job=analysis();const f=fixture(async path=>path.startsWith("/photos/") ? photo({photo_id:path.split("/").at(-1)}) : job);
    await f.apply(round({status:"running",items:[item({analysis_ms:null})]}));
    const slow=deferred();job=slow.promise;
    const loading=f.apply(round({version:2,items:[item({analysis_ms:30,...change})]}));await tick();
    const during=f.evidencePackets.at(-1).entries[0];
    slow.resolve(analysis({client_run_id:"wrong-run"}));await loading;
    assert.equal(during.verified,false,JSON.stringify(change));
    assert.equal(f.evidencePackets.at(-1).entries[0].verified,false);
  }
});

test("시간 보강 뒤 분석 재조회가 실패해도 기존 성공을 계속 공개하지 않는다",async()=>{
  let failRead=false;const f=fixture(async path=>{
    if(path.startsWith("/photos/"))return photo();
    if(failRead)throw new Error("분석 조회 실패");
    return analysis();
  });
  await f.apply(round({status:"running",items:[item({analysis_ms:null})]}));failRead=true;
  await f.apply(round({version:2,items:[item({analysis_ms:30})]}));
  assert.equal(f.evidencePackets.at(-1).entries[0].verified,false);
  assert.match(f.evidencePackets.at(-1).entries[0].error,/분석 조회 실패/);
  assert.equal(f.photoPackets.at(-1).photos[0].captureItem.analysis_status,"failed");
});

test("실제 촬영 수신 경로에서 첫 변화는 유지하고 같은 변화가 지속된 두 번째 빨강에서만 수동 판단을 푼다",async()=>{
  const frames=createIncidentFrameReview(), comparisons=[];
  const context={contextId:"context-1",config:{...config,scenarioId:"scenario-1"}};
  frames.setIncident("incident-1");frames.setCaptureContext(context);
  const f=fixture(async path=>{
    const url=new URL(path,"https://local.invalid");
    const [,kind,identifier,action]=url.pathname.split("/");
    const number=Number(identifier.split("-").at(-1));
    if(action==="frame-comparison"){
      const reference=url.searchParams.get("reference_photo_id");
      assert.equal(url.searchParams.get("current_version"),"2");
      assert.equal(url.searchParams.get("reference_version"),"2");
      comparisons.push([reference,identifier]);
      return {photo_id:identifier,version:2,reference_photo_id:reference,reference_version:2,
        comparison:reference==="photo-1" ? "changed" : "unchanged"};
    }
    if(kind==="photos")return photo({photo_id:identifier,captured_at:`2026-11-06T01:00:0${number}Z`,
      sha256:String(number).repeat(64)});
    const free=number===1 ? 3 : 2;
    return analysis({job_id:identifier,photo_id:`photo-${number}`,client_run_id:`run-${number}`,
      result:{...analysis().result,analysis_result_id:`result-${number}`,status:"succeeded",
        vehicle_width_state:"confirmed",vehicle_width_m:2.5,passage_deduction_m:0.3,passage_deduction_state:"applied",
        raw_free_width_m:free+0.3,free_width_m:free,color:number===1 ? "green" : "red"}});
  },{onJudgmentRound:frames.observeRound,catalog:{vehicle_profiles:[{id:"vehicle-1",input_width_m:2.5}]}});
  f.results.begin(context);
  async function capture(number){
    const requestId=`capture-${number}`;
    f.results.beginRound(requestId);
    await f.apply(round({capture_request_id:requestId,items:[item({photo_id:`photo-${number}`,job_id:`job-${number}`,
      captured_at:`2026-11-06T01:00:0${number}Z`,client_run_id:`run-${number}`,analysis_result_id:`result-${number}`})]}));
  }
  await capture(1);
  const saved=frames.save({photo:f.photoPackets.at(-1).photos[0],roadId:"road-1",vehicleKey:"selected",
    decision:"passable",reason:"관제자 확인"});
  assert.ok(saved.ok);
  await capture(2);await capture(2); // 같은 회차 재조회
  assert.equal(frames.get("road-1","selected")?.id,saved.record.id);
  assert.deepEqual(comparisons,[["photo-1","photo-2"]]);
  assert.deepEqual(frames.changedRoads("selected"),[],"변화가 한 프레임뿐이면 깜빡임 대상이 아니다");
  await capture(3);
  assert.deepEqual(comparisons,[["photo-1","photo-2"],["photo-2","photo-3"]]);
  assert.equal(frames.get("road-1","selected"),null);
  assert.equal(frames.inspect("road-1","selected")?.status,"needs_review");
  assert.deepEqual(frames.changedRoads("selected"),["road-1"],"관제자 판단 뒤 변화가 두 회차 이어지고 불가가 된 도로");
  assert.deepEqual(frames.changedRoads("other-vehicle"),[]);
  frames.setIncident("incident-2");
  assert.deepEqual(frames.changedRoads("selected"),[]);
  assert.equal(frames.inspect("road-1","selected"),null);
});

test("3D가 수령한 방향 계획은 사진 촬영 전에 목록에 전달한다",async()=>{
  const f=fixture();
  await f.apply(round({status:"running",items:[item({analysis_status:"pending",photo_id:null,
    captured_at:null,scene_version:null,job_id:null,analysis_result_id:null})]}));
  assert.deepEqual(f.photoPackets.at(-1).directions,[{camera_id:"camera-1",direction_id:"east",road_segment_id:"road-1"}]);
  assert.deepEqual(f.photoPackets.at(-1).photos,[]);
  assert.equal(f.calls.length,0);
});

test("등록된 원본은 분석 요청이 끝나기 전에 먼저 표시하고 대기 사진에는 작업 조회를 보내지 않는다",async()=>{
  const job=deferred();const f=fixture(async path=>path.startsWith("/photos/") ? photo() : job.promise);
  const updating=f.apply();await tick();
  assert.equal(f.photoPackets.length,1);assert.equal(f.photoPackets[0].photos[0].photoId,"photo-current");
  assert.equal(f.photoPackets[0].photos[0].captureItem.analysis_result_id,null);
  assert.equal(f.evidencePackets.length,1);assert.equal(f.evidencePackets[0].entries[0].verified,false);
  assert.equal(f.refreshes.length,0);
  job.resolve(analysis());await updating;
  assert.equal(f.photoPackets.at(-1).photos[0].captureItem.analysis_result_id,"result-1");
  assert.equal(f.evidencePackets.at(-1).entries[0].verified,true);assert.equal(f.refreshes.length,1);
  const pending=fixture();await pending.apply(round({status:"running",items:[item({analysis_status:"pending",job_id:null,analysis_result_id:null})]}));
  assert.deepEqual(pending.calls.map(call=>call.path),["/photos/photo-current"]);
  assert.equal(pending.photoPackets[0].photos[0].photoId,"photo-current");
  assert.equal(pending.evidencePackets.at(-1).entries[0].verified,false);
});

test("사진·작업·결과·실행 ID가 일치하면 같은 회차 근거를 공개하고 도로 갱신은 마지막에 한다",async()=>{
  const f=fixture();await f.apply();
  const entry=f.evidencePackets.at(-1).entries[0];
  assert.equal(entry.verified,true);assert.equal(entry.photo.version,2);
  assert.equal(entry.photo.captureContextId,"context-1");assert.equal(entry.photo.captureRequestId,"capture-1");
  assert.equal(entry.photo.url,"/api/v1/photos/photo-current/content?version=2");
  assert.equal(entry.analysis.photo_id,"photo-current");
  assert.deepEqual(f.calls.map(call=>call.path),["/photos/photo-current","/analysis-jobs/job-1"],
    "같은 원본 메타데이터는 한 번만 읽는다");
  assert.equal(f.events.at(-1),"refresh");assert.deepEqual(f.refreshes,[{once:true,captureEvidenceVersion:1}]);
});

test("재사용은 이번 사진을 먼저 보여 주고 과거 분석 원본을 별도로 확인한다",async()=>{
  const f=fixture(async path=>path==="/photos/photo-current" ? photo()
    : path==="/photos/photo-original" ? photo({photo_id:"photo-original",version:1,captured_at:"2026-10-28T01:02:03Z"})
    : analysis({photo_id:"photo-original",client_run_id:"original-run",version:1}));
  await f.apply(round({items:[item({analysis_status:"reused",analysis_photo_id:"photo-original"})]}));
  const entry=f.evidencePackets.at(-1).entries[0];
  assert.equal(entry.verified,true);assert.equal(entry.photo.photoId,"photo-current");
  assert.equal(entry.analysis.photo_id,"photo-original");assert.equal(entry.item.analysis_photo_id,"photo-original");
  assert.equal(f.photoPackets[0].photos[0].photoId,"photo-current");
  assert.deepEqual(f.calls.map(call=>call.path),["/photos/photo-current","/analysis-jobs/job-1","/photos/photo-original"]);
});

test("같은 방향의 이력 결과 재사용은 원본 ID를 관제 판단 입력에 남기고 미검증 폭은 경로에 넣지 않는다",async()=>{
  const job=analysis({photo_id:"photo-original",client_run_id:"old-run",version:1});
  Object.assign(job.result,{publication_status:"history_only",publication_reason_code:"superseded_input"});
  const f=fixture(async path=>path==="/photos/photo-current" ? photo() : path==="/photos/photo-original" ?
    photo({photo_id:"photo-original",version:1}) : job);
  await f.apply(round({items:[item({analysis_status:"reused",analysis_photo_id:"photo-original"})]}));
  const shown=f.photoPackets.at(-1).photos[0],entry=f.evidencePackets.at(-1).entries[0];
  assert.equal(shown.photoId,"photo-current");assert.equal(shown.captureItem.analysis_result_id,"result-1");
  assert.equal(shown.captureItem.analysis_photo_id,"photo-original");assert.equal(shown.captureNeedsReuseProof,true);
  assert.match(shown.captureVerificationMessage,/서버/);assert.equal(shown.captureTrafficValue,undefined);
  assert.equal(entry.verified,false);
  job.result.publication_reason_code="other";
  await f.apply(round({version:2,items:[item({analysis_status:"reused",analysis_photo_id:"photo-original"})]}));
  assert.equal(f.photoPackets.at(-1).photos[0].captureItem.analysis_result_id,null);
});

test("사진 ID·시나리오·장면·시각·도로·카메라·버전 불일치는 받은 사진으로 표시하지 않는다",async()=>{
  for(const change of [{photo_id:"other"},{scenario_id:"other"},{scene_version:"other"},{captured_at:"2026-10-28T01:02:03Z"},
    {road_segment_id:"other"},{camera_id:"other"},{source_kind:"field_photo"},{version:0}]){
    const f=fixture(async()=>photo(change));await f.apply();
    assert.deepEqual(f.photoPackets[0].photos,[],JSON.stringify(change));
    const entry=f.evidencePackets.at(-1).entries[0];
    assert.equal(entry.verified,false);assert.match(entry.error,/이번 촬영 사진/);
    assert.deepEqual(f.calls.map(call=>call.path),["/photos/photo-current"]);
  }
});

test("분석 ID·차량·설정·사진·작업·실행·게시 상태가 다르면 사진만 유지한다",async()=>{
  const wrongResults=[{analysis_result_id:"other"},{road_segment_id:"other"},{vehicle_profile_id:"other"},
    {config_id:"other"},{publication_status:"history_only"}].map(change=>analysis({result:{...analysis().result,...change}}));
  for(const bad of [...wrongResults,analysis({photo_id:"other"}),analysis({job_id:"other"}),
    analysis({client_run_id:"other"}),analysis({is_current:false}),analysis({status:"failed"}),analysis({version:1})]){
    const f=fixture(async path=>path.startsWith("/photos/") ? photo() : bad);await f.apply();
    assert.equal(f.photoPackets[0].photos.length,1);
    assert.equal(f.photoPackets.at(-1).photos[0].captureItem.analysis_result_id,null);
    assert.match(f.photoPackets.at(-1).photos[0].captureVerificationMessage,/실제 분석 원본/);
    assert.equal(f.evidencePackets.at(-1).entries[0].verified,false);
    assert.match(f.evidencePackets.at(-1).entries[0].error,/실제 분석 원본/);
  }
});

test("재사용 분석의 원본 메타데이터 ID·시나리오·도로가 다르면 성공 근거로 쓰지 않는다",async()=>{
  for(const change of [{photo_id:"wrong-source"},{scenario_id:"other"},{road_segment_id:"other"}]){
    const f=fixture(async path=>path==="/photos/photo-current" ? photo()
      : path==="/photos/photo-original" ? photo({photo_id:"photo-original",...change})
      : analysis({photo_id:"photo-original",client_run_id:"original-run"}));
    await f.apply(round({items:[item({analysis_status:"reused",analysis_photo_id:"photo-original"})]}));
    assert.equal(f.evidencePackets.at(-1).entries[0].verified,false,JSON.stringify(change));
  }
});

test("한 사진 조회 실패는 다른 사진 표시와 분석 확인을 막지 않는다",async()=>{
  const f=fixture(async path=>{
    if(path==="/photos/missing")throw new Error("사진 원본을 찾을 수 없습니다");
    return path.startsWith("/photos/") ? photo() : analysis();
  });
  await f.apply(round({status:"partial",items:[item({photo_id:"missing",direction_id:"west"}),item()]}));
  assert.deepEqual(f.photoPackets[0].photos.map(value=>value.photoId),["photo-current"]);
  assert.match(f.evidencePackets.at(-1).entries[0].error,/원본을 찾을 수/);
  assert.equal(f.evidencePackets.at(-1).entries[1].verified,true);
});

test("느린 사진 조회 중 문맥이 바뀌면 이전 사진·분석·도로 알림을 적용하지 않는다",async()=>{
  const slow=deferred(),f=fixture(async()=>slow.promise);
  const loading=f.apply();await tick();f.results.begin({contextId:"context-2",config});
  const itemCount=f.itemPackets.length;slow.resolve(photo());
  await assert.rejects(loading,{name:"AbortError"});
  assert.deepEqual(f.photoPackets,[]);assert.deepEqual(f.evidencePackets,[]);assert.deepEqual(f.refreshes,[]);
  assert.equal(f.itemPackets.length,itemCount);
});

test("느린 분석 조회 중 취소되면 이미 표시한 원본 뒤로 늦은 결과를 적용하지 않는다",async()=>{
  const slow=deferred(),f=fixture(async path=>path.startsWith("/photos/") ? photo() : slow.promise);
  const controller=new AbortController(),loading=f.apply(round(),{signal:controller.signal});await tick();
  assert.equal(f.photoPackets.length,1);controller.abort();
  const itemCount=f.itemPackets.length,evidenceCount=f.evidencePackets.length;
  slow.resolve(analysis());await assert.rejects(loading,{name:"AbortError"});
  assert.equal(f.itemPackets.length,itemCount);assert.equal(f.evidencePackets.length,evidenceCount);
  assert.deepEqual(f.refreshes,[]);
});

test("새 회차로 바뀐 뒤 늦게 전달된 이전 회차는 문맥을 되돌리지 않는다",async()=>{
  const f=fixture();f.results.beginRound("capture-2");
  await assert.rejects(f.apply(round()),{name:"AbortError"});
  assert.deepEqual(f.calls,[]);assert.deepEqual(f.photoPackets,[]);
  assert.equal(f.scopes.at(-1).scope.requestId,"capture-2");
});

test("다음 회차 대기에는 직전 사진을 표시하되 현재 분석 근거에 섞지 않고 새 사진이 오면 교체한다",async()=>{
  const nextTime="2026-10-29T01:02:18Z";
  const f=fixture(async path=>path==="/photos/photo-next"
    ? photo({photo_id:"photo-next",captured_at:nextTime})
    : path.startsWith("/photos/") ? photo() : analysis());
  await f.apply();
  const original=f.itemPackets.at(-1)[0].photo;
  const displayStart=f.itemPackets.length,readCount=f.calls.length;
  f.results.beginRound(null);
  f.results.beginRound("capture-2");
  assert.equal(f.scopes.at(-1).scope.requestId,"capture-2","도로 근거는 새 회차를 기다린다");
  await f.apply(round({capture_request_id:"capture-2",status:"pending",camera_ids:["camera-1"],items:[]}));
  assert.equal(f.calls.length,readCount,"대기 사진을 표시하려고 이전 원본을 다시 조회하지 않는다");
  assert.ok(f.itemPackets.length>displayStart);
  for(const entries of f.itemPackets.slice(displayStart)){
    assert.equal(entries.length,1,"제출·대기 중에 표시 목록을 잠깐 비우지 않는다");
    assert.equal(entries[0].previousRound,true);
    assert.deepEqual(entries[0].photo,original,"원래 회차 ID와 촬영 시각을 그대로 표시한다");
  }
  assert.equal(f.evidencePackets.at(-1).requestId,"capture-2");
  assert.deepEqual(f.evidencePackets.at(-1).entries,[],"직전 사진을 새 회차 분석 근거로 보내지 않는다");
  assert.equal(f.photoPackets.at(-1).requestId,"capture-2");
  assert.deepEqual(f.photoPackets.at(-1).photos,[]);

  await f.apply(round({capture_request_id:"capture-2",version:2,status:"running",items:[item({
    photo_id:"photo-next",client_run_id:"run-next",captured_at:nextTime,
    analysis_status:"pending",job_id:null,analysis_result_id:null})]}));
  const shown=f.itemPackets.at(-1);
  assert.deepEqual(shown.map(entry=>entry.photo?.photoId),["photo-next"]);
  assert.equal(shown[0].previousRound,undefined,"새 사진은 이전 회차 표시가 아니다");
  assert.equal(shown[0].photo.captureRequestId,"capture-2");
  assert.equal(shown[0].photo.capturedTimestamp,nextTime);
  assert.deepEqual(f.evidencePackets.at(-1).entries.map(entry=>entry.photo?.photoId),["photo-next"]);
  assert.equal(f.evidencePackets.at(-1).entries[0].verified,false,"새 사진 분석 대기는 그대로 유지한다");
});

test("새 신고 또는 같은 신고의 차량·분석 설정 변경은 보존한 이전 사진 표시를 초기화한다",async()=>{
  for(const next of [
    {contextId:"context-2",config},
    {contextId:"context-1",config:{...config,vehicleProfileId:"vehicle-2"}},
    {contextId:"context-1",config:{...config,configId:"config-2"}},
  ]){
    const f=fixture();await f.apply();
    f.results.beginRound("capture-2");
    assert.equal(f.itemPackets.at(-1)[0]?.previousRound,true);
    const readCount=f.calls.length;
    f.results.begin(next);
    assert.deepEqual(f.itemPackets.at(-1),[],JSON.stringify(next));
    const photoScope=f.scopes.findLast(scope=>scope.target==="photos");
    assert.deepEqual(photoScope.scope,{contextId:next.contextId,requestId:null,scenarioId:null});
    assert.equal(photoScope.options?.reset,true,"같은 신고 ID여도 차량·설정 변경은 표시 사진을 강제로 초기화한다");
    assert.equal(f.scopes.at(-1).scope.vehicleProfileId,next.config.vehicleProfileId);
    assert.equal(f.scopes.at(-1).scope.configId,next.config.configId);
    assert.equal(f.calls.length,readCount,"초기화하면서 이전 사진을 다시 조회하지 않는다");
  }
});

test("같은 회차의 낮은 버전과 잘못된 버전은 적용하지 않는다",async()=>{
  const f=fixture();await f.apply(round({version:3}));const count=f.photoPackets.length;
  await assert.rejects(f.apply(round({version:2})),{name:"AbortError"});
  for(const version of [0,-1,undefined,NaN,1.5])await assert.rejects(f.apply(round({version})),/ID·버전/);
  assert.equal(f.photoPackets.length,count);
});

test("같은 회차의 느린 이전 분석 응답도 새 버전의 실패 사유를 덮지 않는다",async()=>{
  const slow=deferred(),f=fixture(async path=>path.startsWith("/photos/") ? photo() : slow.promise);
  const previous=f.apply();await tick();
  await f.apply(round({version:2,status:"failed",items:[item({analysis_status:"failed",reason_message:"새 실패"})]}));
  const count=f.itemPackets.length,evidenceCount=f.evidencePackets.length;
  slow.resolve(analysis());await assert.rejects(previous,{name:"AbortError"});
  assert.equal(f.itemPackets.length,count);assert.equal(f.evidencePackets.length,evidenceCount);
  assert.equal(f.itemPackets.at(-1)[0].item.reason_message,"새 실패");
});

test("메타데이터를 정규화할 때 원본 촬영 시각과 예시 표시를 보존한다",()=>{
  const normalized=capturePhoto(photo({example:true}),item(),round());
  assert.equal(normalized.example,true);assert.equal(normalized.capturedTimestamp,item().captured_at);
  assert.equal(normalized.sourceKind,"simulation");assert.equal(normalized.shared,true);
});

test("#416 다른 방향의 사진 조회가 늦어도 먼저 확인한 같은 회차의 superseded_input 근거를 전달한다",async()=>{
  const otherPhoto=deferred(),history=analysis();
  Object.assign(history.result,{publication_status:"history_only",publication_reason_code:"superseded_input"});
  const west=item({direction_id:"west",photo_id:"west-photo",job_id:"west-job",client_run_id:"west-run",
    analysis_result_id:"west-result"});
  const f=fixture(async path=>{
    if(path==="/photos/west-photo")return otherPhoto.promise;
    if(path==="/photos/photo-current")return photo();
    if(path==="/analysis-jobs/job-1")return history;
    return analysis({job_id:"west-job",photo_id:"west-photo",client_run_id:"west-run",
      result:{...analysis().result,analysis_result_id:"west-result"}});
  });
  const loading=f.apply(round({items:[west,item()]}));await tick();
  assert.deepEqual(f.evidencePackets.at(-1).entries.map(e=>e.verified),[false,true]);
  assert.equal(f.refreshes.length,1,"다른 방향의 메타데이터를 기다리지 않고 도로 상태를 대조한다");
  otherPhoto.resolve(photo({photo_id:"west-photo"}));await loading;
  assert.deepEqual(f.evidencePackets.at(-1).entries.map(e=>e.verified),[true,true]);
  assert.equal(f.photoPackets.at(-1).photos.length,2);
  for(const reason of ["same_frame","status_version_changed","analysis_failed"]){
    history.result.publication_reason_code=reason;
    await f.apply(round({items:[west,item()],version:2}));
    assert.equal(f.evidencePackets.at(-1).entries[1].verified,false,reason);
  }
  history.result.publication_reason_code="superseded_input";
  await f.apply(round({items:[item()],version:3}));
  assert.equal(f.evidencePackets.at(-1).entries[0].verified,false,"한 방향만 찍은 과거 결과를 집계하지 않는다");
});

test("같은 방향의 완료 결과를 다시 조회하는 동안 이전 검증을 보존하고 새 불일치는 즉시 거절한다",async()=>{
  let job=analysis();const f=fixture(async path=>path.startsWith("/photos/") ? photo() : job);
  await f.apply();const count=f.evidencePackets.length,slow=deferred();job=slow.promise;
  const loading=f.apply(round({version:2}));await tick();
  assert.ok(f.evidencePackets.length>count);
  assert.equal(f.evidencePackets.at(-1).entries[0].verified,true);
  slow.resolve(analysis({client_run_id:"wrong-run"}));await loading;
  assert.equal(f.evidencePackets.at(-1).entries[0].verified,false);
  assert.ok(f.evidencePackets.at(-1).entries[0].error);
});

test("사진별 시간만 보강한 회차는 재조회 중에도 같은 사진의 검증 근거를 보존한다",async()=>{
  for(const previous of [{},{capture_ms:0,registration_ms:20,analysis_ms:null}]){
    const timings={capture_ms:0,registration_ms:20,analysis_ms:30};
    let job=analysis();const f=fixture(async path=>path.startsWith("/photos/") ? photo() : job);
    await f.apply(round({status:"running",items:[item(previous)]}));
    const slow=deferred();job=slow.promise;
    const loading=f.apply(round({version:2,items:[item(timings)]}));await tick();
    const during=f.evidencePackets.at(-1).entries[0],displayed=f.photoPackets.at(-1).photos[0];
    slow.resolve(analysis({client_run_id:"wrong-run"}));await loading;
    assert.equal(during.verified,true,"시간 보강은 기존 사진·분석 근거를 바꾸지 않는다");
    for(const [key,value] of Object.entries(timings))assert.equal(during.item[key],value);
    assert.equal(displayed.captureItem.analysis_status,"succeeded");
    assert.equal(f.evidencePackets.at(-1).entries[0].verified,false,"재조회한 실제 분석 불일치는 거절한다");
  }
});
