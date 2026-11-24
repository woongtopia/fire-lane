/* 합성 사진 바이트·도로 자료로 임시 판단의 근거 묶음과 비동기 수명을 검증한다.
   실제 사진 정확도·현장 통행 가능성을 검증하는 시험은 아니다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import vm from "node:vm";
import {createManualJudgments} from "../web/js/demo/manual-judgments.js";
import {createPhotoReview,reviewVehicleKey} from "../web/js/demo/photo-review.js";
import {createIncidentFrameReview} from "../web/js/road-assessment/incident-frame-review.js";
import {createSharedManualJudgments} from "../web/js/shared-manual-judgments.js";
import {blockedIncidentRoads,createSharedIncident} from "../web/js/shared-incident.js";

globalThis.CONFIG=vm.runInNewContext(readFileSync(new URL("../web/config.js",import.meta.url),"utf8")+"\nCONFIG;");
const {describeRealPhotoOriginal}=await import("../web/js/road-assessment/width-policy.js");

const hash = "a".repeat(64), updatedHash = "b".repeat(64);
const now = 1_800_000_000_000;
const flush = () => new Promise(resolve=>setImmediate(resolve));
const deferred = () => {
  let resolve,reject;
  const promise = new Promise((yes,no)=>{resolve=yes;reject=no;});
  return {promise,resolve,reject};
};
const vehicle = {id:"truck-one",width:2.5,required:3,label:"합성 시험 차량"};
const roadInfo = {status:"ready",roadId:"alley",label:"합성 골목"};
const input = {decision:"impassable",reason:"사진에 주차 장애물이 보임",
  scope:"사진에 보이는 골목 입구",expiresAt:now+60_000};

function memoryStorage(){
  const items=new Map();
  return {getItem:key=>items.get(key)??null,setItem:(key,value)=>items.set(key,value)};
}

function setup(t,{storage=memoryStorage(),fetcher,digest=async()=>hash,initialState={},frames,sharedApi,dispatch,describeOriginal}={}){
  const photos=[{url:"./assets/demo/cctv/one.jpg",label:"입구 방향",capturedAt:"2026-10-14"},
    {url:"./assets/demo/cctv/two.jpg",label:"반대 방향",capturedAt:"2026-10-14"}];
  const groups=[{siteId:"site-one",photos}];
  const associations=photos.map((photo,i)=>({photo_url:photo.url,photo_id:`photo-${i+1}`,road_id:"alley"}));
  const features=[{type:"Feature",geometry:{type:"LineString",coordinates:[[126.92,35.15],[126.921,35.15]]},
    properties:{seg_uid:"alley",width_min_m:5,verdict:"clear",length_m:100}}];
  const state={connection:"online",source:"live",snapshotCapturedAt:null,
    road:{road_id:"alley",status:"ready",observations:photos.map((photo,i)=>({photo_id:`photo-${i+1}`,
      photo_url:photo.url,status:"estimated",width_m:3.5,source_sha256:hash}))}};
  Object.assign(state,initialState);
  const listeners=new Set(),requests=[];
  const photoStore={get:()=>state,getVehicleSelection:()=>({profiles:[{id:vehicle.id,input_width_m:vehicle.width}]}),
    getPublishedRoadVersion:(_roadId,dataset,profile)=>dataset===state.dataset && profile===vehicle.id ? state.road?.road_status?.version ?? null : null,
    subscribe(listener){listeners.add(listener);return()=>listeners.delete(listener);}};
  const store=createManualJudgments({storage,now:()=>now,schedule:()=>1,cancel:()=>{}});
  const review=createPhotoReview({store,photoStore,frames,sharedApi,dispatch,describeOriginal,getFeatures:()=>features,
    pageUrl:()=>"https://example.test/demo.html",digest,
    fetchImpl:async(url,options)=>{
      requests.push({url,options});
      return fetcher ? fetcher(url,options) : {ok:true,arrayBuffer:async()=>new Uint8Array([1,2,3]).buffer};
    }});
  review.setPhotos(groups);review.setRoadLinks(associations);review.setVehicle({...vehicle});
  t.after(()=>review.destroy());
  return {review,store,photoStore,storage,photos,groups,associations,features,state,requests,listeners,
    publish(){for(const listener of [...listeners])listener();},
    async ready(photo=photos[0],road=roadInfo){review.getState(photo,road);await flush();return review.getState(photo,road);},
    save(extra={}){return review.save(photos[0],roadInfo,{...input,...extra});}};
}

test("#519 사진 상태 조회는 선택 사진을 원본 설명에 전달하고 도로 목록 조회는 사진 없이 유지한다",t=>{
  const seen=[];
  const ui=setup(t,{describeOriginal:(roadId,selectedVehicle,feature,photo)=>{
    seen.push({roadId,selectedVehicle,feature,photo});
    return {text:"사진별 근거",verdict:"unknown",widthM:null};
  }});
  for(const photo of ui.photos){
    ui.review.getState(photo,roadInfo);
    assert.equal(seen.at(-1).photo,photo);
    assert.equal(seen.at(-1).roadId,"alley");
    assert.equal(seen.at(-1).selectedVehicle.id,vehicle.id);
    assert.equal(seen.at(-1).feature,ui.features[0]);
  }
  ui.review.getRoadState("alley");
  assert.equal(seen.at(-1).photo,null,"경로·목록의 도로 단위 설명에 사진을 임의로 고르지 않는다");
});

test("공유 사진은 서버 저장 성공 뒤에만 이 신고 경로에 적용하고 타 신고 이력은 참고로 표시한다",async t=>{
  const frames=createIncidentFrameReview(),pending=deferred(),calls=[];
  const other={judgment_id:"another",decision:"impassable",status:"needs_review",created_at:"2026-11-06T01:00:00Z"};
  const api={read:async()=>({history:[],evidenceHistory:[other],writeError:null}),reset(){},
    save(target,input){calls.push({target,input});return pending.promise;},revoke:async()=>({status:"revoked"})};
  const ui=setup(t,{frames,sharedApi:api,initialState:{dataset:"real",source:"shared"}});
  const photo={...ui.photos[0],photoId:"registered-photo",roadId:"alley",dataset:"real",shared:true,version:1};
  ui.review.setPhotos([{photos:[photo]}]);ui.review.setConnection({mode:"shared",dataset:"real"});
  let state=await ui.ready(photo);
  assert.match(state.history,/다른 신고.*참고.*불가/);assert.equal(state.enabled,false);
  assert.equal(ui.review.get("alley"),null);
  ui.review.setIncident("incident-a");state=await ui.ready(photo);
  assert.equal(state.enabled,true);
  const saving=ui.review.saveDecision(photo,roadInfo,"passable","공사 종료");
  assert.equal(ui.review.get("alley"),null);
  assert.equal(calls[0].target.vehicleProfileId,vehicle.id);
  assert.equal(calls[0].input.expiresAt,null);
  pending.resolve({judgment_id:"saved-for-this-tab",status:"needs_review"});
  assert.equal((await saving).ok,true);assert.equal(ui.review.get("alley").decision,"passable");
  ui.state.road.status="pending";ui.publish();
  assert.equal(ui.review.get("alley").decision,"passable","서버 근거 갱신만으로 신고의 판단을 해제하지 않는다");
  assert.equal((await ui.review.revoke(photo,roadInfo)).ok,true);assert.equal(ui.review.get("alley"),null);
  ui.review.setVehicle({...vehicle,id:"unregistered-fleet-id"});
  assert.match(ui.review.getState(photo,roadInfo).message,/등록된 기준 차량/);
  assert.equal((await ui.review.saveDecision(photo,roadInfo,"passable")).ok,false);
  assert.deepEqual(ui.store.list(),[],"서버 기록을 임시 탭 저장소에 대신 쓰지 않는다");
});

test("서버 쓰기 실패와 신고 전환 중 늦게 끝난 저장은 어느 신고의 경로에도 적용하지 않는다",async t=>{
  const pending=deferred(),frames=createIncidentFrameReview();let attempt=0;
  const api={reset(){},read:async()=>({history:[],evidenceHistory:[]}),
    save:async()=>{if(!attempt++)throw new Error("서버 판단 API 연결 실패");return pending.promise;}};
  const ui=setup(t,{frames,sharedApi:api,initialState:{dataset:"real",source:"shared"}});
  const photo={...ui.photos[0],roadId:"alley",dataset:"real",shared:true,photoId:"registered-photo",version:1};
  ui.review.setPhotos([{photos:[photo]}]);ui.review.setConnection({mode:"shared",dataset:"real"});ui.review.setIncident("first");
  await ui.ready(photo);
  assert.match((await ui.review.saveDecision(photo,roadInfo,"impassable")).error,/연결 실패/);
  assert.equal(ui.review.get("alley"),null);
  const delayed=ui.review.saveDecision(photo,roadInfo,"passable");ui.review.setIncident("second");
  pending.resolve({judgment_id:"old",status:"needs_review"});
  assert.equal((await delayed).ok,false);assert.equal(ui.review.get("alley"),null);
});

test("다른 단말에서 서버 이력이 취소되면 도로 버전 갱신 뒤 이 신고의 판단도 해제한다",async t=>{
  const frames=createIncidentFrameReview();let state="needs_review";
  const api={read:async()=>({history:[{judgment_id:"same",status:state}],evidenceHistory:[]}),
    save:async()=>({judgment_id:"same",status:"needs_review"}),reset(){}};
  const ui=setup(t,{frames,sharedApi:api,initialState:{dataset:"real",source:"shared"}});
  const photo={...ui.photos[0],roadId:"alley",dataset:"real",shared:true,photoId:"registered-photo",version:1};
  ui.state.road.road_status={version:8};
  ui.review.setPhotos([{photos:[photo]}]);ui.review.setConnection({mode:"shared",dataset:"real"});ui.review.setIncident("first");
  await ui.ready(photo);await ui.review.saveDecision(photo,roadInfo,"impassable");
  state="revoked";ui.state.road.road_status.version=9;ui.publish();await flush();
  assert.equal(ui.review.get("alley"),null);
});

test("로컬 신고의 사람 판단은 같은 도로 자료 갱신 뒤 유지하며 새 신고에는 넘기지 않는다",async t=>{
  const frames=createIncidentFrameReview(),ui=setup(t,{frames});
  ui.review.setConnection({mode:"local",dataset:"real"});ui.review.setIncident("first");
  await ui.ready();assert.equal(ui.review.saveDecision(ui.photos[0],roadInfo,"impassable").ok,true);
  ui.state.road.observations[0].width_m=1;ui.publish();
  assert.equal(ui.review.get("alley").decision,"impassable");
  ui.review.setIncident("second");assert.equal(ui.review.get("alley"),null);
});

test("촬영 문맥 전환으로 화면 적용이 빠져도 같은 신고·사진의 서버 이력을 취소할 수 있다",async t=>{
  const frames=createIncidentFrameReview(),revoked=[];
  let evidenceHistory=[];
  const api={read:async()=>({history:evidenceHistory,evidenceHistory}),
    save:async(_target,{decision})=>{evidenceHistory=[{judgment_id:"saved",decision,status:"needs_review"}];return evidenceHistory[0];},
    revoke:async(t,id)=>{revoked.push([t.incidentId,id]);return {status:"revoked"};},reset(){}};
  const ui=setup(t,{frames,sharedApi:api,initialState:{dataset:"real",source:"shared"}});
  const photo={...ui.photos[0],roadId:"alley",dataset:"real",shared:true,photoId:"registered-photo",version:1};
  ui.review.setPhotos([{photos:[photo]}]);ui.review.setConnection({mode:"shared",dataset:"real"});ui.review.setIncident("first");
  await ui.ready(photo);await ui.review.saveDecision(photo,roadInfo,"impassable");
  frames.revoke("alley",reviewVehicleKey(vehicle));ui.publish();await flush();
  const state=await ui.ready(photo);assert.equal(state.record,null);assert.equal(state.cancelId,"saved");
  assert.equal((await ui.review.revoke(photo,roadInfo)).ok,true);
  assert.deepEqual(revoked,[["first","saved"]]);
});

test("공용 신고를 연 두 화면은 같은 저장 판단으로 경로를 계산하고 재검토·취소도 서버 상태로 적용한다",async t=>{
  let row=null;const inputs=[],listeners=new Set();
  const snapshot=()=>({incident_id:"one-incident",dataset:"real",vehicle_profile_id:vehicle.id,judgments:row ? [row] : []});
  const dispatch={state:()=>({snapshot:snapshot(),online:true}),current:id=>row?.road_segment_id===id ? row : null,
    subscribe(f){listeners.add(f);return ()=>listeners.delete(f);},
    async save(input){inputs.push(input);row={...input,status:"active",judgment_id:"registered",version:1,
      was_blocked:true,updated_at:"2026-11-06T09:00:00Z"};for(const f of listeners)f();return row;},
    async revoke(){row={...row,version:3,status:"revoked"};for(const f of listeners)f();return row;}};
  const api={inspect:async()=>({status:{version:4,analysis_result_id:null},writeError:null}),reset(){}};
  const open=async()=>{
    const ui=setup(t,{dispatch,sharedApi:api,frames:createIncidentFrameReview(),initialState:{dataset:"real",source:"shared"}});
    const photo={...ui.photos[0],siteId:"site-one",photoId:"registered-photo",roadId:"alley",dataset:"real",shared:true,version:1};
    ui.review.setPhotos([{photos:[photo]}]);ui.review.setConnection({mode:"shared",dataset:"real"});ui.review.setIncident("one-incident");
    await ui.ready(photo);return {...ui,photo};
  };
  const first=await open(),selected=await first.review.saveDecision(first.photo,roadInfo,"passable","주차 차량 이동");
  assert.equal(selected.record.sharedIncident,true);assert.equal(inputs[0].expected_status_version,4);
  assert.equal(inputs[0].expected_version,0);assert.deepEqual(first.store.list(),[]);
  const second=await open();
  assert.equal(second.review.get("alley").decision,"passable");
  assert.deepEqual(second.review.approvedRouteRoad(),{roadId:"alley",judgmentId:"registered"});
  row={...row,was_blocked:false};assert.equal(second.review.approvedRouteRoad(),null,"노랑·초록이던 도로 승인으로 경유를 강제하지 않는다");
  row={...row,version:2,status:"needs_review"};for(const notify of listeners)notify();
  assert.equal(second.review.get("alley"),null);assert.equal(first.review.approvedRouteRoad(),null);
  assert.match(second.review.getState(second.photo,roadInfo).message,/다시 판단/);
  assert.equal((await second.review.revoke(second.photo,roadInfo)).ok,true);assert.equal(row.status,"revoked");
  second.review.setIncident("another-incident");assert.equal(second.review.get("alley"),null);
});

test("#519 신고 방향 관측이 없는 real 사진은 현재 게시 근거로 판단하고 불일치 관측으로 우회하지 않는다",async t=>{
  const incidentId="3adbd430-d917-4996-883f-b5b287292e59",writes=[];
  const observed={camera_id:"site-one",road_segment_id:"alley",direction_id:"north",photo_id:"photo-1",photo_version:1,
    analysis_result_id:"result-1",ai_color:"green",free_width_m:3.5};
  const snapshot={incident_id:incidentId,dataset:"real",vehicle_profile_id:vehicle.id,scenario_id:null,
    origin:[126.91,35.15],destination:[126.92,35.15],judgments:[],direction_observations:[],confirmed_roads:[]};
  const proof={photo_id:"photo-1",photo_version:1,road_segment_id:"alley",vehicle_profile_id:vehicle.id,analysis_result_id:"result-1"};
  const raw={photo_id:"photo-1",version:1,road_segment_id:"alley",camera_id:"site-one",source_kind:"field_photo",published_analysis:proof};
  const status={road_segment_id:"alley",vehicle_profile_id:vehicle.id,version:4,observation_state:"current",analysis_result_id:"result-1"};
  const request=async(path,options={})=>{
    if(path===`/incidents/${incidentId}`)return structuredClone(snapshot);
    if(path==="/photos/photo-1")return structuredClone(raw);
    if(path==="/roads/status")return {items:[{...status}]};
    assert.equal(path,`/incidents/${incidentId}/judgments`);
    assert.equal(options.method,"POST");writes.push(options.body);
    return {...options.body,judgment_id:`saved-${writes.length}`,status:"active",version:options.body.expected_version+1,
      created_at:"2026-11-24T00:00:00Z",updated_at:"2026-11-24T00:00:00Z"};
  };
  const dispatch=createSharedIncident({request}),sharedApi=createSharedManualJudgments({request});
  await dispatch.open(incidentId,"real");
  const ui=setup(t,{dispatch,sharedApi,frames:createIncidentFrameReview(),initialState:{dataset:"real",source:"shared"}});
  const photo={...ui.photos[0],siteId:"site-one",photoId:"photo-1",roadId:"alley",dataset:"real",shared:true,version:1};
  ui.review.setPhotos([{photos:[photo]}]);ui.review.setConnection({mode:"shared",dataset:"real"});ui.review.setIncident(incidentId);
  for(const decision of ["passable","impassable"]){
    assert.equal((await ui.ready(photo)).enabled,true,"방향 관측이 없어도 현재 게시 분석을 대조한다");
    assert.equal((await ui.review.saveDecision(photo,roadInfo,decision)).ok,true);
    assert.equal(writes.at(-1).based_on_analysis_result_id,"result-1");
    assert.equal(writes.at(-1).direction_id,null);assert.equal(writes.at(-1).capture_request_id,null);
    assert.equal(writes.at(-1).reason,"관제자 확인");
    assert.deepEqual(blockedIncidentRoads(dispatch.state().snapshot),decision==="impassable" ? ["alley"] : []);
  }
  snapshot.confirmed_roads=[{road_segment_id:"alley",color:"green"}];
  for(const rows of [[{...observed,photo_id:"new-photo"}],[{...observed,photo_version:2}],
    [observed,{...observed,direction_id:"south"}]]){
    snapshot.direction_observations=rows;await dispatch.refresh();
    assert.equal((await ui.ready(photo)).enabled,false,"관측이 있지만 사진·버전·방향·근거가 맞지 않으면 게시 분석으로 우회하지 않는다");
    assert.equal((await ui.review.saveDecision(photo,roadInfo,"impassable")).ok,false);
    assert.equal(writes.length,2);
  }
  snapshot.direction_observations=[{...observed,camera_id:"another-camera"}];await dispatch.refresh();
  assert.equal((await ui.ready(photo)).enabled,true,"다른 CCTV의 관측은 이 사진의 게시 근거를 막지 않는다");
});

test("#517 실패한 real 사진의 가능·불가를 서버에 기록하고 null AI 근거를 보존한 채 경로 차단에 반영한다",async t=>{
  const incidentId="3adbd430-d917-4996-883f-b5b287292e59",writes=[];
  const observed={camera_id:"site-one",road_segment_id:"alley",direction_id:"north",photo_id:"photo-1",photo_version:1,
    analysis_result_id:null,ai_color:null,free_width_m:null};
  const cachedAnalysis={status:"succeeded",photo_id:"photo-1",version:1,is_current:true,
    result:{road_segment_id:"alley",vehicle_profile_id:vehicle.id,analysis_result_id:"cached-success",color:"green",
      raw_free_width_m:4.3,free_width_m:4}};
  const snapshot={incident_id:incidentId,dataset:"real",vehicle_profile_id:vehicle.id,scenario_id:null,
    origin:[126.91,35.15],destination:[126.92,35.15],judgments:[],
    direction_observations:[{...observed,analysis_result_id:"cached-success",ai_color:"green",free_width_m:4}],
    confirmed_roads:[{road_segment_id:"alley",color:"green"}]};
  const raw={photo_id:"photo-1",version:1,road_segment_id:"alley",camera_id:"site-one",source_kind:"field_photo"};
  const status={road_segment_id:"alley",vehicle_profile_id:vehicle.id,version:4,observation_state:"current",
    analysis_result_id:"another-direction-result"};
  const request=async(path,options={})=>{
    if(path===`/incidents/${incidentId}`)return structuredClone(snapshot);
    if(path==="/photos/photo-1")return {...raw};
    if(path==="/roads/status")return {items:[{...status}]};
    assert.equal(path,`/incidents/${incidentId}/judgments`);
    assert.equal(options.method,"POST");writes.push(options.body);
    return {...options.body,judgment_id:`saved-${writes.length}`,status:"active",version:options.body.expected_version+1,
      created_at:"2026-11-23T08:00:00Z",updated_at:"2026-11-23T08:00:00Z"};
  };
  const dispatch=createSharedIncident({request}),sharedApi=createSharedManualJudgments({request});
  await dispatch.open(incidentId,"real");
  const ui=setup(t,{dispatch,sharedApi,frames:createIncidentFrameReview(),initialState:{dataset:"real",source:"shared",
    statusVehicle:{id:vehicle.id,input_width_m:vehicle.width}},
    describeOriginal:(roadId,selectedVehicle,_feature,photo,proof)=>describeRealPhotoOriginal(photo,roadId,selectedVehicle,
      {photoStore:ui.photoStore,directionSnapshot:dispatch.state().snapshot,proof})});
  let photo={...ui.photos[0],siteId:"site-one",photoId:"photo-1",roadId:"alley",dataset:"real",shared:true,version:1,
    analysis:cachedAnalysis};
  ui.review.setPhotos([{photos:[photo]}]);ui.review.setConnection({mode:"shared",dataset:"real"});ui.review.setIncident(incidentId);
  assert.equal((await ui.ready(photo)).enabled,true);
  snapshot.direction_observations=[{...observed,analysis_result_id:"newer-history-result",ai_color:"green",free_width_m:3.5}];
  await dispatch.refresh();
  assert.equal(ui.review.getState(photo,roadInfo).enabled,false,"최신 성공 결과 ID도 서버 근거를 다시 검사한다");
  assert.equal((await ui.ready(photo)).enabled,true);
  assert.equal((await ui.review.saveDecision(photo,roadInfo,"passable")).ok,true);
  assert.equal(writes.at(-1).based_on_analysis_result_id,"newer-history-result","사진 캐시 A 대신 서버 최신 방향 B로 저장한다");
  assert.equal(writes.at(-1).reason,"관제자 확인");
  // 실제 목록은 같은 버전의 성공 캐시를 보존하고 실패(history_only)는 publisher에서 빠질 수 있다.
  snapshot.direction_observations=[observed];await dispatch.refresh();
  assert.equal(ui.review.getState(photo,roadInfo).enabled,false,"최신 관측이 성공에서 실패로 바뀌면 기존 허용 검사를 다시 사용하지 않는다");
  for(const decision of ["impassable","passable"]){
    assert.equal((await ui.ready(photo)).enabled,true);
    const saved=await ui.review.saveDecision(photo,roadInfo,decision);
    assert.equal(saved.ok,true);
    assert.equal(writes.at(-1).based_on_analysis_result_id,null,"다른 방향의 성공 결과로 null을 대체하지 않는다");
    assert.equal(writes.at(-1).direction_id,"north");
    assert.equal(writes.at(-1).photo_id,"photo-1");assert.equal(writes.at(-1).photo_version,1);
    assert.match(writes.at(-1).reason,/AI 결과 없이 사람이 사진만 보고 판단함/);
    assert.deepEqual(blockedIncidentRoads(dispatch.state().snapshot),decision==="impassable" ? ["alley"] : []);
    assert.equal(ui.review.get("alley").decision,decision);
    const state=ui.review.getState(photo,roadInfo);
    assert.equal(state.originalWidthM,null);assert.equal(state.originalVerdict,"unknown");
    assert.equal(state.originalReason,"width_unavailable");
    assert.deepEqual(dispatch.state().snapshot.direction_observations,[observed]);
    assert.equal(photo.analysis,cachedAnalysis,"보존된 과거 성공 캐시를 AI 없는 판단으로 덮어쓰지 않는다");
  }
  photo={...photo,analysis:{...photo.analysis,status:"queued"}};
  ui.review.setPhotos([{photos:[photo]}]);
  assert.equal((await ui.ready(photo)).enabled,false,"같은 실패 사진 재분석 중에는 앞선 허용 검사를 재사용하지 않는다");
  assert.equal((await ui.review.saveDecision(photo,roadInfo,"impassable")).ok,false);
  assert.equal(writes.length,3);
  photo={...photo,analysis:cachedAnalysis};
  ui.review.setPhotos([{photos:[photo]}]);
  assert.equal((await ui.ready(photo)).enabled,true);
  snapshot.direction_observations=[{...observed,photo_id:"new-photo"}];
  await dispatch.refresh();
  assert.equal((await ui.ready(photo)).enabled,false);
  assert.equal((await ui.review.saveDecision(photo,roadInfo,"impassable")).ok,false);
  assert.equal(writes.length,3,"최신 사진이 바뀌면 캐시된 옛 근거로 POST하지 않는다");
  const pending={...dispatch.current("alley"),status:"needs_review",version:4,direction_id:"south"};
  snapshot.direction_observations=[observed];snapshot.judgments=[pending];await dispatch.refresh();
  assert.equal((await ui.ready(photo)).enabled,false);
  assert.match((await ui.review.saveDecision(photo,roadInfo,"impassable")).error,/재확인을 요청한 CCTV 방향/);
  assert.equal(writes.length,3);
});

test("사진 바이트 SHA 확인이 끝난 뒤 저장하며 도로·AI 원본을 바꾸지 않는다",async t=>{
  const pending=deferred(),digests=[];
  const ui=setup(t,{digest:bytes=>{digests.push([...new Uint8Array(bytes)]);return pending.promise;}});
  const before=structuredClone({features:ui.features,state:ui.state,groups:ui.groups,links:ui.associations});
  assert.equal(ui.review.getState(ui.photos[0],roadInfo).enabled,false);
  assert.equal(ui.save().ok,false);
  await flush();
  assert.deepEqual(digests,[[1,2,3]]);
  assert.equal(ui.requests[0].url,"https://example.test/assets/demo/cctv/one.jpg");
  assert.equal(ui.requests[0].options.cache,"no-store");
  assert.equal(ui.requests[0].options.credentials,"same-origin");
  assert.equal(ui.requests[0].options.signal.aborted,false);
  pending.resolve(hash);await flush();
  assert.equal(ui.review.getState(ui.photos[0],roadInfo).enabled,true);
  const saved=ui.save();
  assert.equal(saved.ok,true);
  assert.equal(ui.review.get("alley").id,saved.record.id);
  assert.equal(ui.review.get("other-road"),null);
  assert.equal(saved.record.vehicleKey,reviewVehicleKey(vehicle));
  assert.match(saved.record.evidenceVersion,new RegExp(hash));
  assert.deepEqual({features:ui.features,state:ui.state,groups:ui.groups,links:ui.associations},before);
});

test("가능·불가 선택은 추가 입력 없이 실제 선택 사실과 기존 근거를 세션 판단으로 저장한다",async t=>{
  const ui=setup(t),before=structuredClone({features:ui.features,state:ui.state,groups:ui.groups,links:ui.associations});
  assert.equal(ui.review.saveDecision(ui.photos[0],roadInfo,"passable").ok,false,"사진 SHA 준비 전에는 즉시 선택도 적용하지 않는다");
  await ui.ready();
  for(const decision of ["passable","impassable"]){
    const saved=ui.review.saveDecision(ui.photos[0],roadInfo,decision);
    assert.equal(saved.ok,true);
    assert.equal(saved.record.decision,decision);
    assert.equal(saved.record.validity,"session");
    assert.equal(saved.record.expiresAt,null,"임의의 적용 종료 시각을 만들지 않는다");
    assert.equal(saved.record.photoUrl,ui.photos[0].url);
    assert.equal(saved.record.vehicleKey,reviewVehicleKey(vehicle));
    assert.match(saved.record.evidenceVersion,new RegExp(hash));
    assert.equal(saved.record.reason,"관제자 확인");
    assert.match(saved.record.scope,/별도 관측 범위 입력 없음/);
    assert.match(saved.record.scope,/사진 밖의 현장 확인을 뜻하지 않음/);
    assert.equal(ui.review.get("alley").id,saved.record.id);
  }
  assert.deepEqual({features:ui.features,state:ui.state,groups:ui.groups,links:ui.associations},before);
  assert.deepEqual(ui.store.list().map(record=>record.status),["active","superseded"]);
  for(const decision of [null,"unknown",true]) assert.equal(ui.review.saveDecision(ui.photos[0],roadInfo,decision).ok,false);
  assert.equal(ui.store.list().length,2);
});

test("빈 사유 기본값과 선택·상세 사유를 같은 사진 판단에 보존한다",async t=>{
  const ui=setup(t);await ui.ready();
  for(const [reason,expected] of [[undefined,"관제자 확인"],[" \n ","관제자 확인"],
    ["주차 차량","주차 차량"],["공사","공사"],["기타","기타"],["  입구 주차 이동 확인  ","입구 주차 이동 확인"]]){
    const result=ui.review.saveDecision(ui.photos[0],roadInfo,"passable",reason);
    assert.equal(result.ok,true);assert.equal(result.record.reason,expected);
    assert.equal(ui.review.get("alley").reason,expected);
  }
  assert.equal(ui.review.saveDecision(ui.photos[0],roadInfo,"passable",{}).ok,false);
});

test("세션 선택의 새로고침 복원은 사진 SHA를 다시 확인하며 사진·분석 변경 때 해제한다",async t=>{
  const first=setup(t);await first.ready();
  const saved=first.review.saveDecision(first.photos[0],roadInfo,"passable");
  assert.equal(saved.ok,true);first.review.destroy();
  const pending=deferred(),second=setup(t,{storage:first.storage,digest:()=>pending.promise});
  assert.equal(second.review.get("alley"),null);
  pending.resolve(hash);await flush();
  assert.equal(second.review.get("alley").id,saved.record.id);
  second.state.road.observations[1].width_m=2.1;second.publish();await flush();
  assert.equal(second.review.get("alley"),null);
  assert.equal(second.store.list()[0].reviewReason,"evidence_changed");
  second.state.road.observations[1].width_m=3.5;second.publish();await flush();
  assert.equal(second.review.get("alley"),null);
});

test("세션 선택도 다른 차량·도로로 새지 않고 저장 실패 때 기존 판단을 보존한다",async t=>{
  const ui=setup(t);await ui.ready();
  const saved=ui.review.saveDecision(ui.photos[0],roadInfo,"passable");
  assert.equal(saved.ok,true);
  assert.equal(ui.review.saveDecision(ui.photos[0],{status:"ready",roadId:"unlinked"},"impassable").ok,false);
  ui.review.setVehicle({...vehicle,id:"other-truck"});
  assert.equal(ui.review.get("alley"),null);
  ui.review.setVehicle({...vehicle});
  ui.storage.setItem=()=>{throw new Error("quota exceeded");};
  assert.equal(ui.review.saveDecision(ui.photos[0],roadInfo,"impassable").ok,false);
  assert.equal(ui.review.get("alley").id,saved.record.id);
  assert.equal(ui.store.list().length,1);
});

test("사진 HTTP·SHA 오류와 외부 origin 사진은 판단 저장을 허용하지 않는다",async t=>{
  for(const options of [{fetcher:async()=>({ok:false})},{digest:async()=>"bad hash"},
    {digest:async()=>{throw new Error("digest unavailable");}}]){
    const ui=setup(t,options),state=await ui.ready();
    assert.equal(state.enabled,false);assert.match(state.message,/사진 근거를 확인하지 못/);
    assert.equal(ui.save().ok,false);assert.equal(ui.review.get("alley"),null);
  }
  const ui=setup(t),photo={url:"https://other.test/private.jpg"};
  ui.review.setPhotos([{photos:[photo]}]);
  ui.review.setRoadLinks([{photo_url:photo.url,road_id:"alley"}]);
  assert.equal((await ui.ready(photo)).enabled,false);
  assert.equal(ui.requests.length,0,"외부 origin에는 사진 바이트 요청을 보내지 않는다");
});

test("사진 도로가 중복 후보이거나 존재하지 않으면 임의 구간에 적용하지 않는다",async t=>{
  const ui=setup(t);
  ui.review.setRoadLinks([...ui.associations,{photo_url:ui.photos[0].url,road_id:"other-road"}]);
  assert.equal((await ui.ready()).enabled,false);assert.equal(ui.save().ok,false);
  assert.equal(ui.requests.length,0);
  ui.review.setRoadLinks(ui.associations);
  ui.features[0].geometry.type="MultiLineString";
  assert.equal((await ui.ready()).enabled,false);assert.equal(ui.save().ok,false);
});

test("같은 도로여도 차량 ID·입력 폭·통과선이 다르면 판단을 공유하지 않는다",async t=>{
  const ui=setup(t);await ui.ready();assert.equal(ui.save().ok,true);
  for(const change of [{id:"other-truck"},{width:2.6},{required:3.1}]){
    ui.review.setVehicle({...vehicle,...change});
    assert.equal(ui.review.get("alley"),null);
    ui.review.setVehicle({...vehicle});
    assert.equal(ui.review.get("alley").decision,"impassable");
  }
  for(const change of [{id:""},{width:null},{required:null},{required:2.4}]){
    ui.review.setVehicle({...vehicle,...change});
    assert.equal(ui.review.get("alley"),null);
    assert.equal(ui.review.getState(ui.photos[0],roadInfo).enabled,false);
    assert.equal(ui.save().ok,false);
  }
});

test("다른 방향 사진의 분석·도로 기하·폭·연결 변경도 이전 판단을 해제한다",async t=>{
  const mutations=[
    ui=>{ui.state.road.observations[1].width_m=2.1;},
    ui=>{ui.state.road.observations[1].status="failed";},
    ui=>{ui.features[0].geometry.coordinates[1][0]+=.001;},
    ui=>{ui.features[0].properties.width_min_m=4.9;},
    ui=>{ui.review.setRoadLinks([...ui.associations,{photo_url:"./three.jpg",road_id:"alley"}]);},
  ];
  for(const mutate of mutations){
    const ui=setup(t);await ui.ready();assert.equal(ui.save().ok,true);
    mutate(ui);ui.publish();await flush();
    assert.equal(ui.review.get("alley"),null);
    assert.equal(ui.store.list()[0].status,"needs_review");
    assert.equal(ui.store.list()[0].reviewReason,"evidence_changed");
  }
});

test("AI 연결·snapshot 출처와 기록 시각 변경은 기존 판단을 재사용하지 않는다",async t=>{
  for(const change of [{connection:"unavailable"},{source:"snapshot",snapshotCapturedAt:"2026-10-14T01:00:00Z"},
    {snapshotCapturedAt:"2026-10-14T02:00:00Z"}]){
    const ui=setup(t);await ui.ready();assert.equal(ui.save().ok,true);
    Object.assign(ui.state,change);ui.publish();await flush();
    assert.equal(ui.review.get("alley"),null);
    Object.assign(ui.state,{connection:"online",source:"live",snapshotCapturedAt:null});
    ui.publish();await flush();
    assert.equal(ui.review.get("alley"),null,"예전 근거가 다시 보여도 재검토 기록을 자동 활성화하지 않는다");
  }
});

test("새로고침 복원은 현재 사진 SHA 검증을 기다리고 바뀐 바이트면 적용을 중단한다",async t=>{
  for(const replacement of [hash,updatedHash]){
    const first=setup(t);await first.ready();assert.equal(first.save().ok,true);first.review.destroy();
    const pending=deferred(),second=setup(t,{storage:first.storage,digest:()=>pending.promise});
    assert.equal(second.review.get("alley"),null);
    pending.resolve(replacement);await flush();
    if(replacement===hash) assert.equal(second.review.get("alley").decision,"impassable");
    else {
      assert.equal(second.review.get("alley"),null);
      assert.equal(second.store.list()[0].reviewReason,"evidence_changed");
    }
  }
});

test("새로고침의 AI idle·connecting 대기는 판단을 폐기하지 않고 같은 online 근거에서 복원한다",async t=>{
  for(const source of ["live","snapshot"]){
    const first=setup(t);await first.ready();
    Object.assign(first.state,{source,snapshotCapturedAt:source==="snapshot"?"2026-10-14T01:00:00Z":null});
    const expectedState=structuredClone(first.state),saved=first.save();
    assert.equal(saved.ok,true);first.review.destroy();
    const second=setup(t,{storage:first.storage,
      initialState:{connection:"idle",source:"live",snapshotCapturedAt:null,road:null}});
    await flush();
    assert.equal(second.review.get("alley"),null,"사진 검증이 완료돼도 AI 초기 로딩 중에는 보류한다");
    assert.equal(second.store.list()[0].status,"active","일시적인 idle을 근거 변경으로 기록하지 않는다");
    assert.equal(second.review.getState(second.photos[0],roadInfo).enabled,false);
    second.state.connection="connecting";second.publish();await flush();
    assert.equal(second.review.get("alley"),null);
    assert.equal(second.store.list()[0].status,"active","연결 진행 상태에서도 기존 기록을 보존한다");
    Object.assign(second.state,expectedState);second.publish();await flush();
    assert.equal(second.review.get("alley")?.id,saved.record.id);
    assert.equal(second.store.list()[0].status,"active");
  }
});

test("최신 판단이 재검토 상태라면 오래된 대체 기록 대신 재확인 안내를 표시한다",async t=>{
  const ui=setup(t);await ui.ready();assert.equal(ui.save().ok,true);
  assert.equal(ui.save({decision:"passable",reason:"주차 장애물 이동 확인"}).ok,true);
  ui.state.road.observations[1].width_m=2;
  assert.equal(ui.review.get("alley"),null);
  assert.match(ui.review.getState(ui.photos[0],roadInfo).message,/이전 판단의 기한 또는 근거가 바뀌/);
});

test("같은 URL의 사진 정보 갱신은 새 바이트를 검증한 뒤에만 재판단한다",async t=>{
  const next=deferred();let calls=0;
  const ui=setup(t,{digest:()=>++calls===1?Promise.resolve(hash):next.promise});
  await ui.ready();assert.equal(ui.save().ok,true);
  ui.review.setPhotos([{siteId:"site-one",photos:[{...ui.photos[0],capturedAt:"2026-10-15"},ui.photos[1]]}]);
  assert.equal(ui.review.getState(ui.photos[0],roadInfo).enabled,false);
  assert.equal(ui.review.get("alley"),null);
  await flush();assert.equal(calls,2);
  next.resolve(updatedHash);await flush();
  const saved=ui.save();assert.equal(saved.ok,true);
  assert.match(saved.record.evidenceVersion,new RegExp(updatedHash));
});

test("다른 사진의 늦은 SHA 완료는 현재 사진을 저장 가능으로 바꾸지 않는다",async t=>{
  const first=deferred(),second=deferred();let calls=0;
  const ui=setup(t,{digest:()=>++calls===1?first.promise:second.promise});
  ui.review.getState(ui.photos[0],roadInfo);await flush();
  ui.review.getState(ui.photos[1],roadInfo);await flush();
  first.resolve(hash);await flush();
  assert.equal(ui.review.getState(ui.photos[1],roadInfo).enabled,false);
  assert.equal(ui.review.save(ui.photos[1],roadInfo,input).ok,false);
  second.resolve(updatedHash);await flush();
  assert.equal(ui.review.getState(ui.photos[1],roadInfo).enabled,true);
  const saved=ui.review.save(ui.photos[1],roadInfo,input);
  assert.equal(saved.ok,true);assert.equal(saved.record.photoUrl,ui.photos[1].url);
});

test("같은 URL 사진을 교체한 뒤 늦게 끝난 이전 SHA 검증을 무시한다",async t=>{
  const oldBytes=deferred(),newBytes=deferred();let calls=0;
  const ui=setup(t,{digest:()=>++calls===1?oldBytes.promise:newBytes.promise});
  ui.review.getState(ui.photos[0],roadInfo);await flush();
  ui.review.setPhotos([{photos:[{...ui.photos[0],capturedAt:"2026-10-15"}]}]);
  ui.review.getState(ui.photos[0],roadInfo);await flush();
  oldBytes.resolve(hash);await flush();
  assert.equal(ui.review.getState(ui.photos[0],roadInfo).enabled,false);
  assert.equal(ui.save().ok,false);
  newBytes.resolve(updatedHash);await flush();
  const saved=ui.save();assert.equal(saved.ok,true);
  assert.match(saved.record.evidenceVersion,new RegExp(updatedHash));
});

test("다른 방향 사진에서 취소해도 같은 도로·차량의 적용 판단을 해제한다",async t=>{
  const ui=setup(t);await ui.ready();assert.equal(ui.save().ok,true);
  const before=structuredClone({features:ui.features,state:ui.state});
  assert.equal(ui.review.revoke(ui.photos[1],roadInfo).ok,true);
  assert.equal(ui.review.get("alley"),null);
  assert.equal(ui.store.list()[0].status,"revoked");
  assert.deepEqual({features:ui.features,state:ui.state},before);
});

test("판단 근거 사진의 도로 연결 제거·재매핑은 되돌려도 이전 판단을 재활성화하지 않는다",async t=>{
  for(const replacement of [[],[{photo_url:"./assets/demo/cctv/one.jpg",road_id:"other-road"}]]){
    const ui=setup(t);await ui.ready();assert.equal(ui.save().ok,true);
    ui.review.setRoadLinks(replacement);
    assert.equal(ui.review.get("alley"),null);
    assert.equal(ui.store.list()[0].status,"needs_review");
    assert.equal(ui.store.list()[0].reviewReason,"evidence_changed");
    ui.review.setRoadLinks(ui.associations);await ui.ready();
    assert.equal(ui.review.get("alley"),null);
    assert.equal(ui.review.get("other-road"),null,"이전 판단을 새 연결 도로로 옮기지 않는다");
  }
});

test("목록에서 제거된 판단 근거 사진이 복구돼도 다시 확인하기 전에는 적용하지 않는다",async t=>{
  const ui=setup(t);await ui.ready();assert.equal(ui.save().ok,true);
  ui.review.setPhotos([{siteId:"site-one",photos:[ui.photos[1]]}]);
  assert.equal(ui.review.get("alley"),null);
  assert.equal(ui.store.list()[0].status,"needs_review");
  ui.review.setPhotos(ui.groups);await ui.ready();
  assert.equal(ui.review.get("alley"),null);
  assert.match(ui.review.getState(ui.photos[0],roadInfo).message,/이전 판단의 기한 또는 근거가 바뀌/);
});

test("다른 차량을 보는 동안 바뀐 분석 근거가 원복돼도 저장 차량의 판단은 되살리지 않는다",async t=>{
  const changes=[
    {change:ui=>{ui.state.road.observations[1].width_m=2.1;},
      restore:ui=>{ui.state.road.observations[1].width_m=3.5;}},
    {change:ui=>{ui.state.connection="unavailable";},
      restore:ui=>{ui.state.connection="online";}},
    {change:ui=>Object.assign(ui.state,{source:"snapshot",snapshotCapturedAt:"2026-10-14T01:00:00Z"}),
      restore:ui=>Object.assign(ui.state,{source:"live",snapshotCapturedAt:null})},
  ];
  for(const {change,restore} of changes){
    const ui=setup(t);await ui.ready();assert.equal(ui.save().ok,true);
    ui.review.subscribe(()=>ui.review.get("alley"));
    ui.review.setVehicle({...vehicle,id:"other-truck"});await flush();
    change(ui);ui.publish();await flush();
    assert.equal(ui.store.list()[0].status,"needs_review","선택되지 않은 차량의 저장 근거 변경도 기록한다");
    assert.equal(ui.store.list()[0].reviewReason,"evidence_changed");
    restore(ui);ui.publish();await flush();
    ui.review.setVehicle({...vehicle});await flush();
    assert.equal(ui.review.get("alley"),null,"이전 차량과 이전 근거가 돌아와도 재판단 전에는 적용하지 않는다");
  }
});

test("다른 차량 선택 중 사진·도로 연결을 제거했다 복원해도 이전 판단을 유지하지 않는다",async t=>{
  for(const kind of ["photos","links"]){
    const ui=setup(t);await ui.ready();assert.equal(ui.save().ok,true);
    ui.review.subscribe(()=>ui.review.get("alley"));
    ui.review.setVehicle({...vehicle,id:"other-truck"});await flush();
    if(kind==="photos") ui.review.setPhotos([{siteId:"site-one",photos:[ui.photos[1]]}]);
    else ui.review.setRoadLinks([]);
    await flush();
    assert.equal(ui.store.list()[0].status,"needs_review",`${kind}: 보이지 않는 차량의 근거 제거를 보존한다`);
    if(kind==="photos") ui.review.setPhotos(ui.groups);
    else ui.review.setRoadLinks(ui.associations);
    await flush();
    ui.review.setVehicle({...vehicle});await flush();
    assert.equal(ui.review.get("alley"),null);
  }
});

test("사진 SHA 재검증 중 관측한 분석 변경도 다른 차량의 판단을 무효화한다",async t=>{
  const pending=deferred();let calls=0;
  const ui=setup(t,{digest:()=>++calls===1?Promise.resolve(hash):pending.promise});
  await ui.ready();assert.equal(ui.save().ok,true);
  ui.review.subscribe(()=>ui.review.get("alley"));
  ui.review.setVehicle({...vehicle,id:"other-truck"});await flush();
  ui.review.setPhotos(ui.groups);await flush();
  assert.equal(calls,2,"같은 사진 목록도 바이트를 다시 확인한다");
  ui.state.road.observations[1].width_m=2.1;ui.publish();await flush();
  assert.equal(ui.store.list()[0].status,"needs_review","바이트 검증 대기 중에도 확인된 분석 변경을 잊지 않는다");
  ui.state.road.observations[1].width_m=3.5;ui.publish();await flush();
  pending.resolve(hash);await flush();
  ui.review.setVehicle({...vehicle});await flush();
  assert.equal(ui.review.get("alley"),null);
});

test("예시 사진은 경로 판단에서도 상태·저장·초기화와 실제 원본 검증을 차단한다",async t=>{
  const ui=setup(t),photo={...ui.photos[0],example:true,url:"/api/v1/photos/example-capture/content?version=1"};
  ui.review.setPhotos([{siteId:"example-site",photos:[photo]}]);
  ui.review.setRoadLinks([{photo_url:photo.url,road_id:roadInfo.roadId}]);
  assert.equal(ui.review.getState(photo,roadInfo).enabled,false);
  assert.match(ui.review.getState(photo,roadInfo).message,/예시 사진/);
  assert.equal(ui.review.saveDecision(photo,roadInfo,"passable").ok,false);
  assert.equal(ui.review.save(photo,roadInfo,input).ok,false);
  assert.equal(ui.review.revoke(photo,roadInfo).ok,false);
  const stalePhoto={...photo,example:false};
  assert.equal(ui.review.getState(stalePhoto,roadInfo).enabled,false,"호출 객체에 표시가 빠져도 등록된 예시 메타데이터로 차단한다");
  assert.equal(ui.review.saveDecision(stalePhoto,roadInfo,"passable").ok,false);
  assert.equal(ui.review.revoke(stalePhoto,roadInfo).ok,false);
  await flush();
  assert.deepEqual(ui.requests,[]);
  assert.deepEqual(ui.store.list(),[]);
});

test("저장된 판단과 같은 URL의 예시 사진도 warmSaved에서 원본을 다시 요청하지 않는다",async t=>{
  const ui=setup(t);await ui.ready();assert.equal(ui.save().ok,true);
  const requests=ui.requests.length,photo={...ui.photos[0],example:true};
  ui.review.setPhotos([{siteId:"example-site",photos:[photo]}]);
  ui.review.setRoadLinks(ui.associations);
  ui.publish();await flush();
  assert.equal(ui.review.get("alley"),null);
  assert.equal(ui.review.getState(photo,roadInfo).enabled,false);
  assert.equal(ui.review.saveDecision(photo,roadInfo,"passable").ok,false);
  assert.equal(ui.review.revoke(photo,roadInfo).ok,false);
  assert.equal(ui.requests.length,requests,"저장 기록 준비·도로 변경 알림·경로 판단 조회 모두 예시 원본 요청을 만들지 않는다");
});

test("지도 제거 후 진행 중 사진 요청·AI 구독·판단 알림을 정리한다",async t=>{
  const pending=deferred(),ui=setup(t,{digest:()=>pending.promise});
  await flush();let notified=0;ui.review.subscribe(()=>notified++);
  ui.review.getState(ui.photos[0],roadInfo);await flush();
  const count=notified;ui.review.destroy();
  assert.equal(ui.requests[0].options.signal.aborted,true);
  assert.equal(ui.listeners.size,0);assert.equal(ui.store.status,"destroyed");
  pending.resolve(hash);ui.publish();await flush();
  assert.equal(notified,count);assert.equal(ui.review.get("alley"),null);
});
