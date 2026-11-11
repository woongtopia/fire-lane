import assert from "node:assert/strict";
import test from "node:test";
import {createCctvPhotoApi} from "../web/js/ui/cctv-photo-api.js";
import {apiFetch,saveSession,ApiError} from "../web/js/api-client.js";
import {createSharedPhotoWidths} from "../web/js/demo/shared-photo-widths.js";
import {createPhotoReview} from "../web/js/demo/photo-review.js";
import {createManualJudgments} from "../web/js/demo/manual-judgments.js";

const record=(extra={})=>({photo_id:"photo-a",camera_id:"camera-a",road_segment_id:"road-a",version:1,
  label:"북쪽",captured_at:null,captured_date:"2026-10-23",source_kind:"field_photo",
  masking_status:"masked",privacy_review_ref:"가림 확인",...extra});
const input=(extra={})=>({siteId:"camera-a",photoId:null,expectedVersion:null,label:"북쪽",capturedAt:"2026-10-23",
  roadId:"road-a",sourceKind:"field_photo",maskingStatus:"masked",privacyReviewRef:"가림 확인",
  file:new File(["image"],"photo.jpg",{type:"image/jpeg"}),...extra});
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
test("가상 CCTV 사진은 모든 페이지에서 시나리오와 카메라를 지정하고 응답 출처를 대조한다",async t=>{
  const camera="virtual-cctv-test-1",scenario="scene-a",calls=[];
  let extra={};
  const api=createCctvPhotoApi({dataset:"simulation",request:async(path,{query,signal})=>{
    calls.push({path,query,signal});
    return {items:[record({photo_id:query.cursor ? "photo-2" : "photo-1",camera_id:camera,scenario_id:scenario,
      source_kind:"simulation",scene_version:"v1",...extra})],next_cursor:query.cursor ? null : "next"};
  }});
  t.after(()=>api.destroy());
  const rows=await api.list(camera,{scenarioId:scenario});
  assert.deepEqual(rows.map(row=>[row.photoId,row.scenarioId,row.sceneVersion,row.dataset]),
    [["photo-1",scenario,"v1","simulation"],["photo-2",scenario,"v1","simulation"]]);
  assert.deepEqual(calls.map(call=>[call.path,call.query]),
    [null,"next"].map(cursor=>["/photos",{camera_id:camera,cursor,scenario_id:scenario}]));
  for(extra of [{scenario_id:"scene-b"},{camera_id:"another-camera"},{scenario_id:null},{source_kind:"field_photo"}]){
    await assert.rejects(api.list(camera,{scenarioId:scenario}),/다른|시나리오/);
  }
  const controller=new AbortController();controller.abort();
  const count=calls.length;
  await assert.rejects(api.list(camera,{scenarioId:scenario,signal:controller.signal}),{name:"AbortError"});
  assert.equal(calls.length,count);
});
function fixture(t,request){
  const calls=[],timers=[],cancelled=[],revoked=[],analysis=[];
  const values=new Map(),storage={getItem:key=>values.get(key) ?? null,setItem:(key,value)=>values.set(key,value)};
  saveSession({token:"test-token",dataset:"real"},storage);
  const api=createCctvPhotoApi({storage,request:async(path,options)=>{calls.push({path,...options});if(path==="/photos/photo-a" && !options.method)return record({version:2});return request(path,options);},
    schedule:fn=>{timers.push(fn);return timers.length;},cancel:id=>cancelled.push(id),
    urlApi:()=>({createObjectURL:()=>"blob:verified-source",revokeObjectURL:url=>revoked.push(url)})});
  api.subscribeAnalysis(value=>analysis.push(value));
  t.after(()=>api.destroy());
  return {api,calls,timers,cancelled,revoked,analysis,storage};
}

test("사진 생성은 multipart 메타데이터의 날짜·가림 근거를 보존하고 저장 뒤 분석을 요청한다",async t=>{
  const rig=fixture(t,async path=>path==="/photos" ? record() : {status:"queued",job_id:"job-a"});
  const draft=input(),result=await rig.api.save(draft);
  assert.equal(result.ok,true);assert.equal(result.photo.photoId,"photo-a");
  assert.equal(result.photo.capturedAt,"2026-10-23");
  assert.equal(result.photo.url,"/api/v1/photos/photo-a/content?version=1");
  const [save,analyze]=rig.calls;
  assert.equal(save.method,"POST");assert.ok(save.body instanceof FormData);
  assert.equal(save.body.get("file"),draft.file);
  assert.deepEqual(JSON.parse(save.body.get("metadata")),{camera_id:"camera-a",road_segment_id:"road-a",label:"북쪽",
    captured_at:null,captured_date:"2026-10-23",source_kind:"field_photo",masking_status:"masked",privacy_review_ref:"가림 확인"});
  assert.equal(analyze.path,"/analysis-jobs");assert.equal(analyze.body.photo_id,"photo-a");assert.equal(analyze.body.config_id,"cfg-segformer-b2-corridor-v1");assert.equal(analyze.body.vehicle_profile_id,"vehicle-midsize-pumper-team-v1");assert.equal(analyze.body.expected_version,undefined);
  assert.ok(analyze.body.client_run_id);assert.ok(analyze.idempotencyKey);
  assert.equal(rig.analysis[0].analysis.status,"queued");assert.equal(rig.timers.length,1);
});

test("기존 사진 수정은 최초 배포 원본 연결을 저장 요청과 응답에서 유지한다",async t=>{
  const sourcePhotoRef="assets/demo/cctv/photo-4777.jpg";
  const rig=fixture(t,async path=>path==="/photos" ? record({source_photo_ref:sourcePhotoRef}) : {status:"succeeded"});
  const result=await rig.api.save(input({sourcePhotoRef}));
  assert.equal(JSON.parse(rig.calls[0].body.get("metadata")).source_photo_ref,sourcePhotoRef);
  assert.equal(result.photo.sourcePhotoRef,sourcePhotoRef);
  assert.equal(rig.calls[0].serverSession,true);
});

test("메타데이터 수정은 파일 없이 버전을 보내며 409를 성공이나 신규 등록으로 바꾸지 않는다",async t=>{
  const conflict=new ApiError({status:409,code:"version_conflict",message:"최신 버전 필요"});
  const rig=fixture(t,async()=>{throw conflict;});
  await assert.rejects(rig.api.save(input({photoId:"photo-a",expectedVersion:3,file:null})),error=>error===conflict);
  assert.equal(rig.calls.length,1);assert.equal(rig.calls[0].path,"/photos/photo-a");
  assert.equal(rig.calls[0].method,"PUT");assert.equal(rig.calls[0].body.has("file"),false);
  assert.equal(JSON.parse(rig.calls[0].body.get("metadata")).expected_version,3);
});

test("저장 중 같은 입력은 한 번 전송하고 통신 실패 재시도에는 같은 멱등 키를 쓴다",async t=>{
  const gate=deferred();let attempt=0;
  const rig=fixture(t,async path=>path==="/analysis-jobs" ? {status:"succeeded",result:{status:"estimated"}}
    : ++attempt===1 ? gate.promise : record());
  const draft=input();const a=rig.api.save(draft),b=rig.api.save(draft);
  assert.equal(rig.calls.length,1);gate.reject(new Error("연결 끊김"));
  await assert.rejects(a);await assert.rejects(b);
  await rig.api.save(draft);
  assert.equal(rig.calls[0].idempotencyKey,rig.calls[1].idempotencyKey);
});

test("사진 저장 후 분석 요청 실패는 사진 성공을 보존하고 재시도에서 사진을 중복 등록하지 않는다",async t=>{
  let analyses=0;
  const rig=fixture(t,async path=>{
    if(path==="/photos")return record();
    if(++analyses===1)throw new Error("분석 서버 미연결");
    return {status:"queued",job_id:"job-a"};
  });
  const result=await rig.api.save(input());
  assert.equal(result.ok,true);assert.equal(result.photo.version,1);
  assert.match(result.message,/사진은 저장.*분석 요청.*실패/);
  await result.retryAnalysis();
  assert.equal(rig.calls.filter(call=>call.path==="/photos").length,1);
  assert.equal(rig.calls[1].idempotencyKey,rig.calls[2].idempotencyKey);
  assert.equal(rig.calls[1].body.client_run_id,rig.calls[2].body.client_run_id);
});

test("분석 폴링은 현재 작업의 원본 결과를 통지하고 완료 후 멈춘다",async t=>{
  const result={schema:"firelane.photo-width.v2",status:"estimated",width_m:3.2};
  const rig=fixture(t,async path=>path==="/analysis-jobs" ? {status:"queued",job_id:"job-a"} : {status:"succeeded",result,is_current:true});
  await rig.api.analyze({photoId:"photo-a",version:2});
  await rig.timers[0]();
  assert.equal(rig.calls[1].path,"/analysis-jobs/job-a");
  assert.equal(rig.analysis.at(-1).analysis.result,result);assert.equal(rig.timers.length,1);
});

test("현장 사진은 같은 신고·방향·차량의 요청만 재시도하고 해당 차량의 분석을 받는다",async t=>{
  let fail=true;
  const rig=fixture(t,async(path,{body})=>{
    if(fail){fail=false;throw Error("합성 접수 실패");}
    return path==="/analysis-jobs" ? {job_id:"job-a",status:"queued"} : {job_id:"job-a",status:"succeeded",
      photo_id:"photo-a",result:{vehicle_profile_id:"light",road_segment_id:"road-a"}};
  });
  const scope={incidentId:"af627be0-27d1-4c39-9977-f6e7172141c4",directionId:"north",vehicleProfileId:"light"};
  const photo={photoId:"photo-a",version:2,roadId:"road-a"};
  await assert.rejects(rig.api.analyze(photo,{...scope,directionId:null}),/방향/);
  await assert.rejects(rig.api.analyze(photo,scope),/접수 실패/);
  await rig.api.analyze(photo,scope);
  const [first,retry]=rig.calls;
  assert.equal(retry.idempotencyKey,first.idempotencyKey);
  assert.deepEqual(retry.body,first.body);
  assert.equal(retry.body.incident_id,scope.incidentId);
  assert.equal(retry.body.direction_id,"north");
  assert.equal(retry.body.vehicle_profile_id,"light");
  await rig.timers[0]();assert.equal(rig.analysis.at(-1).analysis.status,"succeeded");
  await rig.api.analyze(photo,{...scope,directionId:"south",vehicleProfileId:"heavy"});
  assert.notEqual(rig.calls.at(-1).idempotencyKey,retry.idempotencyKey);
  await rig.timers[1]();assert.equal(rig.analysis.at(-1).analysis.status,"stale");
});

test("분석 반복 중단은 예약 조회만 취소하고 원본 Blob·진행 중 사진 목록을 보존하며 다시 분석할 수 있다",async t=>{
  const listing=deferred();
  const rig=fixture(t,async path=>path==="/photos" ? listing.promise
    : path.endsWith("/content") ? new Blob(["image"],{type:"image/jpeg"})
    : path==="/analysis-jobs" ? {status:"queued",job_id:"job-a"} : {status:"succeeded"});
  const photo={shared:true,photoId:"photo-a",version:2};
  const source=await rig.api.loadSource(photo),pendingList=rig.api.listAll();
  const listRequest=rig.calls.at(-1);
  await rig.api.analyze(photo);const firstRequest=rig.calls.at(-1);
  rig.api.cancelAnalyses();
  assert.deepEqual(rig.cancelled,[1]);assert.equal(firstRequest.signal.aborted,true);
  assert.equal(listRequest.signal.aborted,false);assert.deepEqual(rig.revoked,[]);
  const before=rig.calls.length;await rig.timers[0]();assert.equal(rig.calls.length,before);
  listing.resolve({items:[record()],next_cursor:null});
  assert.equal((await pendingList)[0].photoId,photo.photoId);
  await rig.api.analyze(photo);const nextRequest=rig.calls.at(-1);
  assert.notEqual(nextRequest.idempotencyKey,firstRequest.idempotencyKey);
  await rig.timers[1]();assert.equal(rig.analysis.at(-1).analysis.status,"succeeded");
  source.release();assert.deepEqual(rig.revoked,["blob:verified-source"]);
});

test("진행 중 분석 POST 중단은 늦은 접수 응답을 무시하고 새 실행을 덮지 않는다",async t=>{
  const gate=deferred();let attempts=0;
  const rig=fixture(t,async()=>++attempts===1 ? gate.promise : {status:"queued",job_id:"new-job"});
  const photo={photoId:"photo-a",version:2},pending=rig.api.analyze(photo);
  const rejected=assert.rejects(pending,{name:"AbortError"});
  rig.api.cancelAnalyses();assert.equal(rig.calls[0].signal.aborted,true);
  await rig.api.analyze(photo);
  gate.resolve({status:"queued",job_id:"old-job"});await rejected;
  assert.deepEqual(rig.analysis.map(event=>event.analysis.job_id),["new-job"]);
  assert.equal(rig.timers.length,1,"늦은 접수는 조회를 다시 예약하지 않는다");
});

test("진행 중 분석 GET 중단은 늦은 완료 알림과 사진 확인·다음 조회를 막는다",async t=>{
  const gate=deferred(),rig=fixture(t,async path=>path==="/analysis-jobs"
    ? {status:"queued",job_id:"job-a"} : gate.promise);
  await rig.api.analyze({photoId:"photo-a",version:2});
  const pending=rig.timers[0](),request=rig.calls.at(-1);
  rig.api.cancelAnalyses();assert.equal(request.signal.aborted,true);
  gate.resolve({status:"succeeded",photo_id:"photo-a"});await pending;
  assert.deepEqual(rig.analysis.map(event=>event.analysis.status),["queued"]);
  assert.equal(rig.calls.length,2);assert.equal(rig.timers.length,1);
});

test("외부 취소 신호는 해당 사진 분석만 중단하고 다른 사진의 반복은 유지한다",async t=>{
  const signal=new AbortController(),gate=deferred();
  const rig=fixture(t,async(path,options)=>path==="/analysis-jobs"
    ? {status:"queued",job_id:options.body.photo_id}
    : path==="/analysis-jobs/photo-a" ? gate.promise : {status:"failed"});
  await rig.api.analyze({photoId:"photo-a",version:2},{signal:signal.signal});
  await rig.api.analyze({photoId:"photo-b",version:1});
  const pending=rig.timers[0](),request=rig.calls.at(-1);
  signal.abort();assert.equal(request.signal.aborted,true);
  gate.resolve({status:"running"});await pending;await rig.timers[1]();
  assert.deepEqual(rig.analysis.map(event=>[event.photo.photoId,event.analysis.status]),
    [["photo-a","queued"],["photo-b","queued"],["photo-b","failed"]]);
  const before=rig.calls.length;
  await assert.rejects(rig.api.analyze({photoId:"photo-a",version:2},{signal:signal.signal}),{name:"AbortError"});
  assert.equal(rig.calls.length,before);
});

test("전체 초기화는 외부 신호를 받은 분석 POST도 취소한다",async t=>{
  const signal=new AbortController(),gate=deferred(),rig=fixture(t,()=>gate.promise);
  const pending=rig.api.analyze({photoId:"photo-a",version:2},{signal:signal.signal});
  const rejected=assert.rejects(pending,{name:"AbortError"});
  rig.api.reset();assert.equal(rig.calls[0].signal.aborted,true);assert.equal(signal.signal.aborted,false);
  gate.resolve({status:"queued",job_id:"old-job"});await rejected;
  assert.deepEqual(rig.analysis,[]);assert.deepEqual(rig.timers,[]);
});

test("공유 목록은 CCTV별 페이지를 읽고 다른 CCTV 응답을 거절한다",async t=>{
  const rig=fixture(t,async(path,options)=>options.query.cursor
    ? {items:[record({photo_id:"photo-b"})],next_cursor:null} : {items:[record({sha256:"a".repeat(64)})],next_cursor:"page-b"});
  const listed=await rig.api.list("camera-a");
  assert.equal(listed.length,2);assert.equal(listed[0].sha256,"a".repeat(64));
  assert.equal(rig.calls[1].query.camera_id,"camera-a");assert.equal(rig.calls[1].query.cursor,"page-b");
  const wrong=fixture(t,async()=>({items:[record({camera_id:"camera-other"})],next_cursor:null}));
  await assert.rejects(wrong.api.list("camera-a"),/다른 CCTV/);
});

test("전체 목록은 미연결 현장 사진만 제외하고 정상 CCTV 사진을 보존한다",async t=>{
  const rig=fixture(t,async()=>({items:[record({photo_id:"linked-a"}),
    record({photo_id:"unlinked-field",camera_id:null}),
    record({photo_id:"unlinked-frame",camera_id:null,source_kind:"saved_video_frame"}),
    record({photo_id:"linked-b",camera_id:"camera-b"})],next_cursor:null}));
  const photos=await rig.api.listAll();
  assert.deepEqual(photos.map(photo=>[photo.photoId,photo.siteId]),[["linked-a","camera-a"],["linked-b","camera-b"]]);
  assert.equal(rig.calls[0].query.camera_id,undefined);
});

test("미연결 사진뿐인 페이지도 다음 커서를 따라 정상 사진까지 읽는다",async t=>{
  const rig=fixture(t,async(path,options)=>options.query.cursor
    ? {items:[record({photo_id:"linked-next"})],next_cursor:null}
    : {items:[record({photo_id:"unlinked-first",camera_id:null})],next_cursor:"next-page"});
  const photos=await rig.api.listAll();
  assert.deepEqual(photos.map(photo=>photo.photoId),["linked-next"]);
  assert.equal(rig.calls.length,2);assert.equal(rig.calls[1].query.cursor,"next-page");
  const empty=fixture(t,async()=>({items:[record({camera_id:null})],next_cursor:null}));
  assert.deepEqual(await empty.api.listAll(),[]);
});

test("미연결 사진 제외가 잘못된 ID·버전·출처 형식의 오류를 숨기지 않는다",async t=>{
  const invalid=[{camera_id:""},{camera_id:0},{camera_id:undefined},{camera_id:{}},
    {camera_id:null,photo_id:""},{camera_id:null,photo_id:3},
    {camera_id:null,road_segment_id:""},{camera_id:null,road_segment_id:null},
    {camera_id:null,version:0},{camera_id:null,version:"1"},
    {camera_id:null,source_kind:"simulation"},{camera_id:null,source_kind:"unsupported"}];
  for(const fields of invalid){
    const rig=fixture(t,async()=>({items:[record(),record({photo_id:"invalid",...fields})],next_cursor:null}));
    await assert.rejects(rig.api.listAll(),/공유 사진 응답 형식/,JSON.stringify(fields));
  }
});

test("전체 목록의 데이터셋 경계와 개별 CCTV 조회의 미연결 응답 거절을 유지한다",async t=>{
  const real=fixture(t,async()=>({items:[record({source_kind:"simulation"})],next_cursor:null}));
  await assert.rejects(real.api.listAll(),/다른 데이터셋/);
  const simulation=createCctvPhotoApi({dataset:"simulation",request:async()=>({items:[record({camera_id:null})],next_cursor:null})});
  t.after(()=>simulation.destroy());await assert.rejects(simulation.listAll(),/다른 데이터셋/);
  const invalidSimulation=createCctvPhotoApi({dataset:"simulation",request:async()=>({items:[record({camera_id:null,source_kind:"simulation"})],next_cursor:null})});
  t.after(()=>invalidSimulation.destroy());await assert.rejects(invalidSimulation.listAll(),/공유 사진 응답 형식/);
  const scoped=fixture(t,async()=>({items:[record({camera_id:null})],next_cursor:null}));
  await assert.rejects(scoped.api.list("camera-a"),/다른 CCTV/);
});

test("이미지 fetch는 서버 인증 연결을 쓰고 브라우저 토큰을 보내지 않으며 발급 URL을 해제한다",async t=>{
  const values=new Map(),storage={getItem:key=>values.get(key) ?? null,setItem:(key,value)=>values.set(key,value)};
  saveSession({token:"private-token",dataset:"real"},storage);
  const requests=[],revoked=[];
  const api=createCctvPhotoApi({storage,request:(path,options)=>apiFetch(path,{...options,fetchImpl:async(url,init)=>{
    requests.push({url,init});return new Response(new Blob(["image"],{type:"image/png"}));}}),
    urlApi:()=>({createObjectURL:()=>"blob:authorized",revokeObjectURL:value=>revoked.push(value)})});
  t.after(()=>api.destroy());
  const source=await api.loadSource({shared:true,photoId:"photo-a",version:4});
  assert.equal(requests[0].url,"/api/v1/photos/photo-a/content?version=4");
  assert.equal(requests[0].init.headers.Authorization,undefined);
  assert.equal(requests[0].init.headers["X-Dataset-Id"],undefined);
  assert.equal(requests[0].init.credentials,"same-origin");
  assert.equal(source.url,"blob:authorized");source.release();source.release();
  assert.deepEqual(revoked,["blob:authorized"]);
});

test("연결 초기화 뒤 늦게 도착한 이미지·목록과 제거 후 요청은 사용하지 않는다",async t=>{
  const gate=deferred(),rig=fixture(t,()=>gate.promise);
  const loading=rig.api.loadSource({shared:true,photoId:"photo-a",version:1});
  rig.api.reset();gate.resolve(new Blob(["image"],{type:"image/jpeg"}));
  await assert.rejects(loading,{name:"AbortError"});assert.deepEqual(rig.revoked,[]);
  rig.api.destroy();await assert.rejects(rig.api.list("camera-a"),{name:"AbortError"});
});

test("이미지 버전 충돌은 새 원본으로 대체하지 않고 생성 URL 없이 오류를 반환한다",async t=>{
  const conflict=new ApiError({status:409,code:"version_conflict",message:"사진이 교체됐습니다."});
  const rig=fixture(t,async()=>{throw conflict;});
  await assert.rejects(rig.api.loadSource({shared:true,photoId:"photo-a",version:2}),error=>error===conflict);
  assert.deepEqual(rig.calls[0].query,{version:2});assert.equal(rig.revoked.length,0);
  await assert.rejects(rig.api.loadSource({shared:true,photoId:"photo-a"}),/버전/);assert.equal(rig.calls.length,1);
});

test("배포 사진 가져오기는 같은 출처 원본을 새 multipart 사진으로 등록하며 외부 주소를 거절한다",async t=>{
  const previous=globalThis.location;globalThis.location={href:"https://example.test/dev/index.html"};
  const requests=[],calls=[];
  const api=createCctvPhotoApi({request:async(path,options)=>{calls.push({path,...options});return path==="/photos" ? record() : {status:"succeeded"};},
    fetchImpl:async(url,options)=>{requests.push({url,options});return new Response(new Blob(["image"],{type:"image/jpeg"}));}});
  t.after(()=>{api.destroy();globalThis.location=previous;});
  const result=await api.save(input({file:null,sourcePhotoUrl:"./photos/registered.jpg"}));
  assert.equal(result.ok,true);assert.equal(requests[0].url,"https://example.test/dev/photos/registered.jpg");
  assert.equal(requests[0].options.credentials,"same-origin","팀 사이트의 배포 사진은 로그인 쿠키가 있어야 읽힌다");
  assert.equal(calls[0].method,"POST");
  assert.equal(calls[0].body.get("file").name,"registered.jpg");
  assert.equal(JSON.parse(calls[0].body.get("metadata")).expected_version,undefined);
  await assert.rejects(api.save(input({file:null,sourcePhotoUrl:"https://other.test/photo.jpg"})),/같은 사이트/);
  assert.equal(requests.length,1);assert.equal(calls.length,2);
});

test("다른 버전 분석을 요청한 뒤 도착한 이전 버전의 완료 응답은 통지하지 않는다",async t=>{
  const gate=deferred();let polls=0;
  const rig=fixture(t,async path=>path==="/analysis-jobs" ? {status:"queued",job_id:"job-a"} : ++polls===1 ? gate.promise : {status:"succeeded"});
  const photo={photoId:"photo-a",version:1};await rig.api.analyze(photo);
  const waiting=rig.timers[0]();await rig.api.analyze({...photo,version:2});
  gate.resolve({status:"succeeded",version:1});await waiting;
  assert.equal(rig.analysis.some(event=>event.analysis.status==="succeeded"),false);
  await rig.timers[1]();assert.equal(rig.analysis.at(-1).photo.version,2);
});

test("저장 뒤 분석 상태 통지가 공통 폭 저장소의 현재 사진 결과를 갱신한다",async t=>{
  let observation={photo_id:"photo-a",photo_version:2,road_id:"road-a",status:"pending",width_m:null};
  const store=createSharedPhotoWidths({base:{get:()=>null,subscribe:()=>()=>{},start:async()=>{},stop(){}},
    session:()=>({token:"test",dataset:"real"}),schedule:()=>1,cancel(){},
    request:async()=>({schema:"firelane.road-widths.v2",photo_storage:"browser",running:observation.status==="pending",
      roads:[{road_id:"road-a",status:observation.status,observations:[observation]}]})});
  const rig=fixture(t,async path=>path==="/photos" ? record({version:2})
    : path==="/analysis-jobs" ? {status:"queued",job_id:"job-a",version:2} : {status:"succeeded",version:2,is_current:true,result:{status:"estimated",width_m:3.1}});
  const refreshes=[];rig.api.subscribeAnalysis(()=>refreshes.push(store.refreshShared()));
  t.after(()=>store.stop());await store.start();
  await rig.api.save(input());await Promise.all(refreshes);
  assert.equal(store.get("road-a").road.observations[0].photo_version,2);
  assert.equal(store.get("road-a").road.observations[0].status,"pending");
  observation={...observation,status:"estimated",width_m:3.1};
  await rig.timers[0]();await Promise.all(refreshes);
  assert.equal(store.get("road-a").source,"live");assert.equal(store.get("road-a").running,false);
  assert.equal(store.get("road-a").road.observations[0].photo_id,"photo-a");
  assert.equal(store.get("road-a").road.observations[0].width_m,3.1);
});

for(const reply of [{version:1,is_current:false},{version:2,is_current:true}])
test(`접수 작업 결과의 버전 ${reply.version}·현재 여부 ${reply.is_current}는 v1 사진에 성공으로 적용하지 않는다`,async t=>{
  const rig=fixture(t,async path=>path==="/analysis-jobs" ? {status:"queued",job_id:"accepted-job",version:1}
    : {status:"succeeded",photo_id:"photo-a",result:{width_m:9},...reply});
  await rig.api.analyze({photoId:"photo-a",version:1});await rig.timers[0]();
  assert.equal(rig.calls[1].path,"/analysis-jobs/accepted-job");
  assert.equal(rig.analysis.at(-1).analysis.status,"stale");assert.equal(rig.analysis.at(-1).analysis.result,null);
  assert.equal(rig.timers.length,1,"낡은 작업은 추가 폴링하지 않는다");
});

test("공유 사진 수동 판단은 인증한 동일 버전 바이트를 해시하고 정적 사진 fetch도 유지한다",async t=>{
  const calls=[],staticCalls=[],pageUrl=()=>"https://example.test/dev/index.html";
  const values=new Map(),storage={getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value)};
  const api=createCctvPhotoApi({pageUrl,storage,request:async(path,options)=>{
    calls.push({path,...options});if(options.query.version===2)throw new ApiError({status:409,code:"version_conflict",message:"사진 교체"});
    return new Blob(["image"],{type:"image/jpeg"});},fetchImpl:async(url,options)=>{
    staticCalls.push({url,options});return new Response("static image");}});
  const photo={shared:true,photoId:"photo-a",version:1,url:"/api/v1/photos/photo-a/content?version=1"};
  const features=[{properties:{seg_uid:"road-a"},geometry:{type:"LineString",coordinates:[[0,0],[1,1]]}}];
  const store=createManualJudgments({storage,schedule:()=>1,cancel(){}}),bytes=[],digested=deferred();
  const review=createPhotoReview({store,getFeatures:()=>features,pageUrl,fetchImpl:api.fetchEvidence,
    photoStore:{get:()=>({connection:"online",source:"live",road:null}),subscribe:()=>()=>{}},
    digest:async value=>{bytes.push(new TextDecoder().decode(value));digested.resolve();return "a".repeat(64);}});
  t.after(()=>{review.destroy();api.destroy();});
  review.setVehicle({id:"truck",label:"차량",width:2.5,required:2.8});
  const road={status:"ready",roadId:"road-a"};
  const select=photo=>{review.setPhotos([{photos:[photo]}]);review.setRoadLinks([{photo_url:photo.url,road_id:"road-a"}]);review.getState(photo,road);};
  select(photo);await digested.promise;await new Promise(resolve=>setImmediate(resolve));
  assert.equal(review.getState(photo,road).enabled,true);assert.deepEqual(bytes,["image"]);
  assert.equal(calls[0].path,"/photos/photo-a/content");assert.deepEqual(calls[0].query,{version:1});assert.equal(calls[0].responseType,"blob");
  const conflict={...photo,version:2,url:"/api/v1/photos/photo-a/content?version=2"};select(conflict);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(review.getState(conflict,road).enabled,false);assert.match(review.getState(conflict,road).message,/사진 근거를 확인하지 못/);
  await api.fetchEvidence("https://example.test/dev/old.jpg",{cache:"no-store"});assert.equal(staticCalls.length,1);
  await assert.rejects(api.fetchEvidence("/api/v1/photos/photo-a/content"),/버전/);
});

test("저장된 분석 근거는 결과 ID로 GET만 하고 분석 작업을 만들지 않는다",async t=>{
  const rig=fixture(t,async path=>({schema:path.endsWith("/measurement") ? "firelane.photo-width.v2"
    : path.endsWith("/obstacles") ? "firelane.obstacle-mask.v1" : "firelane.segmentation-preview.v1"}));
  assert.equal((await rig.api.fetchAnalysisRecord("analysis-1","segmentation")).schema,"firelane.segmentation-preview.v1");
  assert.equal((await rig.api.fetchAnalysisRecord("analysis/2","measurement")).schema,"firelane.photo-width.v2");
  assert.equal((await rig.api.fetchAnalysisRecord("analysis-3","obstacles")).schema,"firelane.obstacle-mask.v1");
  assert.deepEqual(rig.calls.map(call=>[call.path,call.method]),[
    ["/analysis-results/analysis-1/segmentation",undefined],["/analysis-results/analysis%2F2/measurement",undefined],
    ["/analysis-results/analysis-3/obstacles",undefined]]);
  await assert.rejects(rig.api.fetchAnalysisRecord("analysis-1","photo"),/근거 종류/);
  await assert.rejects(rig.api.fetchAnalysisRecord("","segmentation"),/결과 ID/);
  assert.equal(rig.calls.length,3);
});

function segmentationRig(t,{analysis=null,captureItem=null,version=1,previewError=null}={}){
  const calls=[],preview={schema:"firelane.segmentation-preview.v1"};
  const photo={shared:true,dataset:"simulation",photoId:"photo-seg",version:1,roadId:"road-a",analysis,captureItem};
  const api=createCctvPhotoApi({dataset:"simulation",request:async(path,options)=>{
    calls.push({path,...options});
    if(path==="/photos/photo-seg")return record({photo_id:"photo-seg",source_kind:"simulation",version});
    if(path==="/roads/status")return {items:[{road_segment_id:"road-a",analysis_result_id:"result-road"}]};
    if(path.startsWith("/analysis-results/")){if(previewError)throw previewError;return preview;}
    throw new Error(`unexpected ${path}`);
  }});t.after(()=>api.destroy());return {api,photo,calls,preview};
}
test("SegFormer는 현재 도로 결과 ID로 조회하며 사진 버전을 먼저 검사한다",async t=>{
  const {api,photo,calls,preview}=segmentationRig(t);
  assert.equal(await api.fetchSegmentation(photo),preview);
  assert.deepEqual(calls.map(c=>c.path),["/photos/photo-seg","/roads/status","/analysis-results/result-road/segmentation"]);
  assert.deepEqual(calls[1].query,{road_segment_id:"road-a",vehicle_profile_id:"vehicle-midsize-pumper-team-v1"});
});
for(const status of ["succeeded","failed"])test(`SegFormer ${status} 결과는 도로 게시 여부와 관계없이 해당 결과를 조회한다`,async t=>{
  const {api,photo,calls}=segmentationRig(t,{analysis:{status,photo_id:"photo-seg",result:{analysis_result_id:"result-own"}}});
  await api.fetchSegmentation(photo);assert.deepEqual(calls.map(c=>c.path),["/photos/photo-seg","/analysis-results/result-own/segmentation"]);
});
test("촬영 회차의 결과 ID를 사용하고 결과 없는 회차는 다른 도로 결과로 대체하지 않는다",async t=>{
  const a=segmentationRig(t,{captureItem:{analysis_result_id:"result-capture"}});
  await a.api.fetchSegmentation(a.photo);assert.equal(a.calls.at(-1).path,"/analysis-results/result-capture/segmentation");
  const b=segmentationRig(t,{captureItem:{analysis_status:"pending"}});
  await assert.rejects(b.api.fetchSegmentation(b.photo),/아직 없습니다/);assert.equal(b.calls.length,1);
});
test("real 사진은 API 요청 없이 거절한다",async t=>{
  const {api,photo,calls}=segmentationRig(t);await assert.rejects(api.fetchSegmentation({...photo,dataset:"real"}),/simulation/);assert.equal(calls.length,0);
});
test("교체된 사진과 이전 입력 결과는 분석 그림을 조회하지 않는다",async t=>{
  const a=segmentationRig(t,{version:2});await assert.rejects(a.api.fetchSegmentation(a.photo),/변경/);assert.equal(a.calls.length,1);
  const b=segmentationRig(t,{analysis:{status:"succeeded",is_current:false,result:{analysis_result_id:"old"}}});
  await assert.rejects(b.api.fetchSegmentation(b.photo),/이전 입력/);assert.equal(b.calls.length,1);
});
test("그림 없는 404는 원본 유지 안내로 전달하며 인증 오류는 숨기지 않는다",async t=>{
  const a=segmentationRig(t,{previewError:new ApiError({status:404,code:"not_found",message:"none"})});
  await assert.rejects(a.api.fetchSegmentation(a.photo),/저장된 SegFormer 그림이 없습니다/);
  const error=new ApiError({status:403,code:"forbidden",message:"권한 없음"});
  const b=segmentationRig(t,{previewError:error});await assert.rejects(b.api.fetchSegmentation(b.photo),e=>e===error);
});

test("공통 결과 조회는 현재 사진을 확인한 뒤 기존 게시 결과 캐시를 사용한다",async t=>{
  const {api,photo,calls}=segmentationRig(t);
  const resultId=await api.resolveAnalysisResult(photo,"cached-result");
  assert.equal(resultId,"cached-result");
  await api.fetchAnalysisRecord(resultId,"measurement");
  await api.fetchAnalysisRecord(resultId,"obstacles");
  assert.deepEqual(calls.map(c=>c.path),["/photos/photo-seg","/analysis-results/cached-result/measurement",
    "/analysis-results/cached-result/obstacles"]);
});

test("모든 저장 근거 조회는 교체·진행 중·이전 분석을 게시 결과로 대체하지 않는다",async t=>{
  for(const options of [{version:2},{captureItem:{analysis_status:"pending"}},
    ...[{is_current:false},{version:2},{photo_id:"other"},{status:"running"},{status:"poll_timeout"},
      {result:{analysis_result_id:"old",road_segment_id:"other"}},{result:null}]
      .map(change=>({analysis:{photo_id:"photo-seg",version:1,status:"succeeded",result:{analysis_result_id:"old"},...change}}))]){
    const {api,photo,calls}=segmentationRig(t,options);
    await assert.rejects(api.resolveAnalysisResult(photo,"cached-result"));
    assert.deepEqual(calls.map(c=>c.path),["/photos/photo-seg"],"메타데이터 확인 뒤 다른 결과를 찾지 않는다");
  }
});

test("공통 결과 조회에서도 완료된 현재 분석이 촬영 회차보다 우선한다",async t=>{
  const {api,photo}=segmentationRig(t,{analysis:{photo_id:"photo-seg",version:1,status:"succeeded",result:{analysis_result_id:"current"}},
    captureItem:{analysis_status:"succeeded",analysis_result_id:"capture"}});
  assert.equal(await api.resolveAnalysisResult(photo,"published"),"current");
});
