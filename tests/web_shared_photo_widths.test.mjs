import test from "node:test";
import assert from "node:assert/strict";
import {createSharedPhotoWidths,SIMULATION_IDLE_REASON} from "../web/js/demo/shared-photo-widths.js";
import {ANALYSIS_DEFAULTS} from "../web/js/api-client.js";
import {createCctvPhotoApi} from "../web/js/ui/cctv-photo-api.js";
import {readFileSync} from "node:fs";
import vm from "node:vm";
globalThis.CONFIG=vm.runInNewContext(readFileSync(new URL("../web/config.js",import.meta.url),"utf8")+"\nCONFIG;");
const {widthEdgePolicy,widthOriginalText,widthTooltipHTML}=await import("../web/js/road-assessment/width-policy.js");
const {createRoadWidths,roadWidthTooltipHTML}=await import("../web/js/demo/road-widths.js");
const vehicle={id:ANALYSIS_DEFAULTS.vehicleProfileId,name:"중형 시험차",input_width_m:2.5};
const narrowVehicle={id:"vehicle-narrow-pumper-team-v1",name:"경형 시험차",input_width_m:1.9};
const catalog=(dataset="real",vehicleProfiles=[vehicle])=>({dataset_id:dataset,vehicle_profiles:vehicleProfiles});
const status=(extra={})=>({road_segment_id:"r1",vehicle_profile_id:vehicle.id,version:2,
  observation_state:"current",analysis_result_id:"result-1",ai_color:"yellow",raw_free_width_m:3.1,
  free_width_m:2.8,effective_passability:"passable",...extra});
const page=(items,extra={})=>({items,next_cursor:null,...extra});
const missingStatus=(roadId="r1")=>status({road_segment_id:roadId,observation_state:"missing",
  analysis_result_id:null,ai_color:null,raw_free_width_m:null,free_width_m:null});
const virtualScope=(scenarioId,road="r1")=>({scenarioId,cameras:[{scenario_id:scenarioId,camera_id:"virtual-cctv-test-1",road_segment_id:road}]});
const virtualPhoto=(scenario_id,extra={})=>({photo_id:"photo-v",camera_id:"virtual-cctv-test-1",source_kind:"simulation",
  scenario_id,road_segment_id:"r2",version:1,storage_status:"available",...extra});
function pollingClock(){
  let serial=0;
  const timers=new Map();
  return {timers,
    schedule(callback,delay){const id=++serial;timers.set(id,{callback,delay});return id;},
    cancel(id){timers.delete(id);},
    async tick(){
      assert.equal(timers.size,1,"진행 요청이 끝나면 다음 조회 예약 하나만 남는다");
      const [id,timer]=timers.entries().next().value;
      assert.equal(timer.delay,15000);timers.delete(id);timer.callback();
      await new Promise(resolve=>setImmediate(resolve));
    },
  };
}
function fixture(t,request,{vehicleProfiles=[vehicle],schedule=()=>1,cancel=()=>{},serverSession=false}={}){
  let login={token:"synthetic",dataset:"real"};
  const baseValue={connection:"online",source:"snapshot",road:{road_id:"r1",observations:[{photo_id:"old"}]}};
  const calls=[];
  const store=createSharedPhotoWidths({base:{get:()=>baseValue,subscribe:()=>()=>{},start:async()=>{},stop(){}},
    request:async(path,options)=>{calls.push({path,...options});return path==="/catalog" ? catalog(login.dataset,vehicleProfiles) : request(path,options);},
    session:()=>login,serverSession,schedule,cancel});
  t.after(()=>store.stop());return {store,baseValue,calls,setSession:value=>{login=value;}};
}
test("선택 차량으로 상태를 다시 조회하고 로딩 중에는 이전 차량의 색·경로를 쓰지 않는다",async t=>{
  const {store,calls}=fixture(t,async(path,{query})=>page([status({vehicle_profile_id:query.vehicle_profile_id,
    raw_free_width_m:2.6,free_width_m:2.3,ai_color:query.vehicle_profile_id===vehicle.id ? "red" : "green"})]),
    {vehicleProfiles:[vehicle,narrowVehicle]});
  await store.start();
  const evaluate=profile=>widthEdgePolicy(profile.input_width_m,{photoStore:store,vehicleProfileId:profile.id})
    ({seg_uid:"r1",width_min_m:4},{meters:10});
  assert.equal(evaluate(vehicle).denied,true);
  const switching=store.setVehicleProfileId(narrowVehicle.id);
  assert.equal(store.get("r1").connection,"connecting");
  assert.equal(store.getPublishedResultId("r1"),null,"차량 전환 중에는 이전 차량의 근거 ID를 주지 않는다");
  assert.equal(evaluate(narrowVehicle).cost,null);
  assert.equal(store.getVehicleSelection().id,narrowVehicle.id);
  assert.deepEqual(store.getVehicleSelection().profiles,[vehicle,narrowVehicle]);
  await switching;
  assert.equal(store.get("r1").statusVehicle.id,narrowVehicle.id);
  assert.equal(store.getPublishedResultId("r1"),"result-1");
  assert.equal(evaluate(narrowVehicle).properties.demo_verdict,"clear");
  assert.equal(evaluate(narrowVehicle).cost,10);
  assert.deepEqual(calls.filter(call=>call.path==="/roads/status").map(call=>call.query.vehicle_profile_id),[vehicle.id,narrowVehicle.id]);
  const count=calls.length;await store.setVehicleProfileId(narrowVehicle.id);
  assert.equal(calls.length,count,"동일 차량 선택은 중복 조회하지 않는다");
  await store.refreshShared();
  assert.equal(calls.at(-1).query.vehicle_profile_id,narrowVehicle.id,"주기 조회도 선택 차량을 유지한다");
});

test("차량 전환 전에 시작한 늦은 응답과 다음 페이지는 새 차량 상태를 덮지 않는다",async t=>{
  let finishMiddle;const delayed=new Promise(resolve=>{finishMiddle=resolve;});
  const {store,calls}=fixture(t,async(path,{query})=>query.vehicle_profile_id===vehicle.id ? delayed
    : page([status({vehicle_profile_id:narrowVehicle.id,ai_color:"green"})]),{vehicleProfiles:[vehicle,narrowVehicle]});
  const initial=store.start();await new Promise(resolve=>setImmediate(resolve));
  const oldRequest=calls.find(call=>call.path==="/roads/status");
  await store.setVehicleProfileId(narrowVehicle.id);
  assert.equal(oldRequest.signal.aborted,true);
  finishMiddle(page([status()],{next_cursor:"old-next"}));await initial;
  assert.equal(store.get("r1").statusVehicle.id,narrowVehicle.id);
  assert.equal(store.get("r1").road.road_status.ai_color,"green");
  assert.equal(calls.some(call=>call.query?.cursor==="old-next"),false,"무효화한 차량의 다음 페이지를 조회하지 않는다");
});

test("차량 변경 전에 시작한 catalog 응답은 새 선택의 목록과 조회를 되돌리지 않는다",async t=>{
  let finishCatalog,catalogCalls=0;const calls=[];
  const delayed=new Promise(resolve=>{finishCatalog=resolve;});
  const store=createSharedPhotoWidths({base:{get:()=>({connection:"idle",road:null}),subscribe:()=>()=>{},start:async()=>{},stop(){}},
    request:async(path,options)=>{
      if(path==="/catalog")return ++catalogCalls===1 ? delayed : catalog("simulation",[vehicle,narrowVehicle]);
      calls.push(options.query.vehicle_profile_id);
      return page([status({vehicle_profile_id:options.query.vehicle_profile_id})]);
    },schedule:()=>1,cancel(){}});
  t.after(()=>store.stop());
  const initial=store.start();await store.setVehicleProfileId(narrowVehicle.id);
  finishCatalog(catalog("real"));await initial;
  assert.deepEqual(calls,[narrowVehicle.id]);
  assert.equal(store.get("r1").dataset,"simulation");
  assert.deepEqual(store.getVehicleSelection().profiles,[vehicle,narrowVehicle]);
});

test("선택 차량 미등록·조회 실패는 중형 판정으로 대체하지 않는다",async t=>{
  const {store,calls}=fixture(t,async(path,{query})=>{
    if(query.vehicle_profile_id===narrowVehicle.id)throw new Error("synthetic unavailable");
    return page([status()]);
  },{vehicleProfiles:[vehicle,narrowVehicle]});
  await store.start();await store.setVehicleProfileId(narrowVehicle.id);
  assert.equal(store.get("r1").connection,"unavailable");
  assert.equal(store.getVehicleSelection().id,narrowVehicle.id);
  assert.equal(widthEdgePolicy(1.9,{photoStore:store,vehicleProfileId:narrowVehicle.id})
    ({seg_uid:"r1",width_min_m:4},{meters:10}).cost,null);
  const count=calls.filter(call=>call.path==="/roads/status").length;
  await store.setVehicleProfileId("unregistered-vehicle");
  assert.equal(store.get("r1").connection,"unavailable");
  assert.equal(store.getVehicleSelection().id,"unregistered-vehicle");
  assert.equal(calls.filter(call=>call.path==="/roads/status").length,count,"미등록 ID로 상태를 조회하거나 중형으로 돌아가지 않는다");
});

test("공통 상태는 차량별 전 페이지를 읽고 누락·미관측을 정적 사진으로 대체하지 않는다",async t=>{
  const missing=status({road_segment_id:"r2",observation_state:"missing",analysis_result_id:null,ai_color:null,raw_free_width_m:null,free_width_m:null});
  const {store,calls}=fixture(t,async(path,options)=>options.query.cursor ? page([missing]) : page([status()],{next_cursor:"next"}));
  await store.start();assert.deepEqual(calls.map(c=>c.path),["/catalog","/roads/status","/roads/status"]);
  assert.equal(calls[1].query.vehicle_profile_id,vehicle.id);assert.equal(calls[2].query.cursor,"next");
  assert.equal(store.get("r1").source,"shared");assert.equal(store.get("r2").road.road_status.observation_state,"missing");
  assert.equal(store.get("absent").road,null);assert.equal(store.get("absent").source,"shared");
});

test("#401 공통 서버의 미관측·누락 도로는 도면 폭을 쓰고 정적 미확정은 회색 가중치를 유지한다",async t=>{
  const {store}=fixture(t,async()=>page([missingStatus()]));
  await store.start();
  for(const roadId of ["r1","absent"]){
    assert.equal(store.get(roadId).useGisWidth,true,"실제 store가 미관측 도로의 GIS 비교를 선택한다");
    const evaluate=widthEdgePolicy(2.5,{photoStore:store,vehicleProfileId:vehicle.id,sharedWidthComparison:true});
    for(const [width,verdict,expected,cost,denied] of [
      [4,"clear","clear",10,false],
      [2.8,"clear","needs_cv",20,false],
      [2.7,"clear","blocked",10,true],
      [4,"unknown","unknown",50,false],
      [null,"clear","unknown",50,false],
    ]){
      const source={seg_uid:roadId,width_min_m:width,verdict},before=structuredClone(source);
      const actual=evaluate(source,{meters:10});
      assert.equal(actual.properties.demo_verdict,expected,`${roadId}: ${width}m ${verdict}`);
      assert.equal(actual.cost,cost);assert.equal(actual.denied,denied);
      assert.equal(actual.properties.demo_width_source,"gis");
      assert.equal(actual.properties.demo_analysis_result_id,null);
      assert.equal(actual.properties.demo_source_ai_color,null);
      assert.equal(actual.properties.demo_ai_complete,false,"정적 폭을 AI 분석 완료로 표시하지 않는다");
      if(width!==null)assert.equal(actual.properties.demo_width_deduction_m,0.3);
      assert.deepEqual(source,before,"원본 도면 폭·판정은 바꾸지 않는다");
    }
  }
});

test("#401 미관측 도면 비교는 새 사진 대기·실패에 멈추고 게시된 현재 AI 폭이 다시 우선한다",async t=>{
  let response=page([missingStatus()]);
  const {store}=fixture(t,async()=>response);await store.start();
  const road={seg_uid:"r1",width_min_m:4,verdict:"clear"};
  const evaluate=()=>widthEdgePolicy(2.5,{photoStore:store,vehicleProfileId:vehicle.id,sharedWidthComparison:true})(road,{meters:10});
  assert.equal(evaluate().properties.demo_verdict,"clear");
  const photo={photoId:"new-photo",roadId:"r1",version:1};
  for(const state of ["queued","running","failed"]){
    store.noteAnalysis({photo,analysis:{status:state}});await store.refreshShared();
    assert.equal(evaluate().properties.demo_verdict,"unknown",`${state}를 도면 폭으로 숨기지 않는다`);
    assert.equal(evaluate().cost,null);
    assert.notEqual(evaluate().properties.demo_width_source,"gis");
  }
  store.noteAnalysis({photo,analysis:{status:"succeeded",result:{publication_status:"published",analysis_result_id:"new-ai"}}});
  response=page([status({analysis_result_id:"new-ai",ai_color:"red",raw_free_width_m:2.6,free_width_m:2.3})]);
  await store.refreshShared();
  const actual=evaluate();
  assert.equal(actual.properties.demo_verdict,"blocked");assert.equal(actual.denied,true);
  assert.equal(actual.properties.demo_width_source,"shared");
  assert.equal(actual.properties.demo_effective_width_m,2.6);
  assert.equal(actual.properties.demo_corrected_width_m,2.3);
  assert.equal(actual.properties.demo_analysis_result_id,"new-ai");
  assert.notEqual(store.get("r1").useGisWidth,true,"현재 AI 근거를 정적 폭으로 덮지 않는다");
});

test("#401 도면 비교가 가능했던 미관측 도로도 서버 장애 뒤에는 이전 성공색으로 대체하지 않는다",async t=>{
  let response=page([missingStatus()]);
  const {store}=fixture(t,async()=>{if(response instanceof Error)throw response;return response;});
  await store.start();
  const evaluate=()=>widthEdgePolicy(2.5,{photoStore:store,vehicleProfileId:vehicle.id,sharedWidthComparison:true})
    ({seg_uid:"r1",width_min_m:4,verdict:"clear"},{meters:10});
  assert.equal(evaluate().properties.demo_verdict,"clear");
  response=new Error("synthetic offline");await store.refreshShared();
  assert.equal(evaluate().properties.demo_verdict,"unknown");assert.equal(evaluate().cost,null);
  assert.notEqual(evaluate().properties.demo_width_source,"gis");
});

test("#401 GIS 비교 표시가 잘못 붙어도 현재 AI 결과나 불완전한 게시 근거를 도면 폭으로 덮지 않는다",()=>{
  const shared={connection:"online",source:"shared",dataset:"real",statusVehicle:vehicle,useGisWidth:true,
    road:{road_status:status({ai_color:"red",raw_free_width_m:2.6,free_width_m:2.3})}};
  const evaluate=value=>widthEdgePolicy(2.5,{photoStore:{get:()=>value},vehicleProfileId:vehicle.id,sharedWidthComparison:true})
    ({seg_uid:"r1",width_min_m:4,verdict:"clear"},{meters:10});
  const current=evaluate(shared);
  assert.equal(current.properties.demo_verdict,"blocked");assert.equal(current.denied,true);
  assert.equal(current.properties.demo_width_source,"shared");
  const malformed=structuredClone(shared);malformed.road.road_status.observation_state="missing";
  const rejected=evaluate(malformed);
  assert.equal(rejected.properties.demo_verdict,"unknown");assert.equal(rejected.cost,null);
  assert.notEqual(rejected.properties.demo_width_source,"gis","분석값이 남은 missing을 정상 미관측으로 취급하지 않는다");
});
test("서버 실패·다른 차량·중복 도로·미관측 성공값은 과거 성공으로 숨기지 않는다",async t=>{
  for(const response of [new Error("offline"),page([status({vehicle_profile_id:"wrong"})]),page([status(),status()]),page([status({observation_state:"missing"})]),page([status()],{next_cursor:"again"})]){
    let current=page([status()]);const {store}=fixture(t,async()=>{if(current instanceof Error)throw current;return current;});
    await store.start();current=response;await store.refreshShared();assert.equal(store.get("r1").connection,"unavailable");
  }
});
test("real 전환 뒤 simulation의 늦은 응답을 버린다",async t=>{
  let finish,calls=0;const {store,setSession,baseValue}=fixture(t,async()=>++calls===1 ? new Promise(resolve=>{finish=resolve;}) : page([status({analysis_result_id:"real-result"})]));
  setSession({token:"synthetic",dataset:"simulation"});
  const loading=store.start();await new Promise(resolve=>setImmediate(resolve));
  setSession({token:"other",dataset:"real"});await store.refreshShared();
  finish(page([status({analysis_result_id:"old-simulation"})]));await loading;
  assert.equal(store.get("r1").dataset,"real");assert.equal(store.get("r1").road.road_status.analysis_result_id,"real-result");
  setSession(null);await store.refreshShared();assert.equal(store.get("r1"),baseValue);
});
test("simulation 회차 밖의 전역 AI를 쓰지 않고 정적 상태가 미확정인 도로는 회색으로 두며 real은 게시색을 쓴다",async t=>{
  const {store,setSession}=fixture(t,async()=>page([status({ai_color:"red",raw_free_width_m:2.4,free_width_m:2.1})]));
  setSession({token:"synthetic",dataset:"simulation"});await store.start();
  const evaluate=()=>widthEdgePolicy(2.5,{photoStore:store,vehicleProfileId:vehicle.id})({seg_uid:"r1",width_min_m:4},{meters:10});
  assert.equal(store.get("r1").road,null);assert.equal(store.get("r1").captureReason,SIMULATION_IDLE_REASON);
  assert.equal(store.getPublishedResultId("r1"),"result-1","도로색을 숨겨도 사진창의 저장 근거 ID는 조회한다");
  assert.equal(store.getPublishedResultId("absent"),null);
  assert.equal(evaluate().properties.demo_verdict,"unknown");assert.equal(evaluate().denied,false,"과거 빨강으로 경로를 막지 않는다");
  assert.equal(evaluate().cost,50,"정적 verdict가 없는 도로는 미확인 회색 가중치 후보로 남는다");
  assert.equal(evaluate().properties.demo_width_source,"gis");
  assert.equal(evaluate().properties.demo_reason,"서버 관측 없음 · 정적 도로 상태 미확인");
  setSession({token:"synthetic",dataset:"real"});await store.refreshShared();
  assert.equal(evaluate().denied,true,"real은 공통 API 게시색을 그대로 적용한다");
});

test("선택 시나리오 등록 도로와 실제 가상 사진이 연결한 도로만 같은 차량 게시 상태로 표시한다",async t=>{
  const {store,setSession,calls}=fixture(t,async(path,{query})=>{
    if(path==="/photos")return !query.cursor ? page([virtualPhoto(query.scenario_id,{camera_id:"registered-gctv",road_segment_id:"unrelated"})],{next_cursor:"next-photo"})
      : page([virtualPhoto(query.scenario_id)]);
    if(!query.scenario_id)return page([status({road_segment_id:"unrelated"})]);
    assert.deepEqual(query.road_segment_id,["r1","r2"]);
    return page([status(),status({road_segment_id:"r2",ai_color:"red",analysis_result_id:"scoped-red",raw_free_width_m:2.3,free_width_m:2})]);
  });
  setSession({token:"team",dataset:"simulation"});await store.start();
  store.pauseShared(); // 출동 회차가 공통 상태 폴링을 소유해도 가상 CCTV의 조회는 동작한다.
  await store.setVirtualCameraScope(virtualScope("scene-A"));
  assert.equal(store.get("r2").road.road_status.analysis_result_id,"scoped-red");
  assert.equal(store.get("unrelated").road,null);
  assert.match(roadWidthTooltipHTML("r2",store),/시나리오 scene-A 게시 결과/);
  assert.equal(calls.filter(c=>c.path==="/photos").length,2);
  assert.equal(calls.filter(c=>c.path==="/roads/status" && c.query.scenario_id==="scene-A").length,1);
  await store.setVirtualCameraScope(null);
  assert.equal(store.get("r2").road,null);
});

test("사진만 도로에 연결된 가상 카메라의 새 판정과 미산출·실패를 구별하고 과거 색을 버린다",async t=>{
  let result=status({road_segment_id:"r2"}), photoScene="scene-A";
  const {store,setSession}=fixture(t,async(path,{query})=>{
    if(path==="/photos")return page([virtualPhoto(photoScene)]);
    return page(query.scenario_id ? [result] : []);
  });
  setSession({token:"team",dataset:"simulation"});await store.start();
  const target=virtualScope("scene-A",null), evaluate=()=>widthEdgePolicy(2.5,{photoStore:store,
    vehicleProfileId:vehicle.id,sharedWidthComparison:true})({seg_uid:"r2",width_min_m:9,verdict:"clear"},{meters:10});
  await store.setVirtualCameraScope(target);
  assert.equal(evaluate().properties.demo_verdict,"needs_cv");
  for(const invalid of [missingStatus("r2"),status({road_segment_id:"r2",raw_free_width_m:9}),
    status({road_segment_id:"r2",vehicle_profile_id:"other"}),status({road_segment_id:"r2",ai_color:"red"})]){
    result=invalid;await store.setVirtualCameraScope(target);
    assert.equal(evaluate().properties.demo_verdict,"unknown");assert.equal(evaluate().cost,null);
  }
  photoScene="other";
  await store.setVirtualCameraScope(target);
  assert.equal(store.get("r2").connection,"unavailable");
  assert.equal(store.get("r2").road.road_status,null);
});

test("설치 도로에 사진도 게시 상태도 없으면 정적 폭을 사용하고 촬영 후 미관측은 보류한다",async t=>{
  let photos=[],rows=[];
  const {store,setSession}=fixture(t,async(path,{query})=>path==="/photos" ? page(photos) : page(query.scenario_id ? rows : []));
  setSession({token:"team",dataset:"simulation"});await store.start();
  const scope=virtualScope("A"),value=()=>widthEdgePolicy(2.5,{photoStore:store,vehicleProfileId:vehicle.id,sharedWidthComparison:true})
    ({seg_uid:"r1",width_min_m:4,verdict:"clear"},{meters:10});
  for(const result of [[],[missingStatus()]]){
    rows=result;await store.setVirtualCameraScope(scope);
    assert.equal(value().properties.demo_verdict,"clear");assert.equal(value().properties.demo_width_source,"gis");
  }
  photos=[virtualPhoto("A",{road_segment_id:"r1"})];await store.setVirtualCameraScope(scope);
  assert.equal(value().properties.demo_verdict,"unknown");assert.equal(value().cost,null);
});

test("시나리오 사진은 마지막 페이지까지 읽고 빈 중간 페이지·반복 cursor는 거절한다",async t=>{
  let invalid=null,pages=0;
  const {store,setSession}=fixture(t,async(path,{query})=>{
    if(path!=="/photos")return page(query.scenario_id ? [status()] : []);
    pages++;
    if(invalid==="empty")return page([],{next_cursor:"more"});
    const ix=Number(query.cursor ?? 0);
    return page([virtualPhoto("A",{photo_id:`p-${ix}`,road_segment_id:"r1"})],
      {next_cursor:invalid==="repeat" ? "1" : ix<101 ? String(ix+1) : null});
  });
  setSession({token:"team",dataset:"simulation"});await store.start();
  const scope=virtualScope("A");await store.setVirtualCameraScope(scope);
  assert.equal(pages,102);assert.equal(store.get("r1").road.road_status.analysis_result_id,"result-1");
  for(const value of ["empty","repeat"]){
    invalid=value;
    await store.setVirtualCameraScope(scope);assert.equal(store.get("r1").connection,"unavailable");
  }
});

test("차량을 바꾸면 해당 차량의 시나리오 자료를 다시 받은 뒤에만 이전 도로색을 대체한다",async t=>{
  let finish;
  const {store,setSession}=fixture(t,async(path,{query})=>{
    if(path==="/photos")return page([]);
    if(!query.scenario_id)return page([]);
    if(query.vehicle_profile_id===narrowVehicle.id)return new Promise(resolve=>{finish=resolve;});
    return page([status({ai_color:"red",raw_free_width_m:2.3,free_width_m:2})]);
  },{vehicleProfiles:[vehicle,narrowVehicle]});
  setSession({token:"team",dataset:"simulation"});await store.start();
  await store.setVirtualCameraScope(virtualScope("A"));
  assert.equal(store.get("r1").road.road_status.ai_color,"red");
  const switching=store.setVehicleProfileId(narrowVehicle.id);
  assert.equal(store.get("r1").road.road_status,null);
  await new Promise(resolve=>setImmediate(resolve));
  finish(page([status({vehicle_profile_id:narrowVehicle.id,ai_color:"yellow",raw_free_width_m:2.3,free_width_m:2})]));
  await switching;
  assert.equal(store.get("r1").statusVehicle.id,narrowVehicle.id);
  assert.equal(store.get("r1").road.road_status.ai_color,"yellow");
});

test("시나리오 전환 중 겹친 조회는 합치고 이전 응답과 real 데이터셋에 가상 도로색을 적용하지 않는다",async t=>{
  let release,slow=false;
  const {store,setSession,calls}=fixture(t,async(path,{query})=>{
    if(path==="/photos")return page([]);
    if(!query.scenario_id)return page([status({analysis_result_id:"real-result"})]);
    if(slow && query.scenario_id==="A")return new Promise(done=>{release=done;});
    return page([status({analysis_result_id:query.scenario_id})]);
  });
  setSession({token:"team",dataset:"simulation"});await store.start();
  await store.setVirtualCameraScope(virtualScope("A"));
  slow=true;
  const old=store.setVirtualCameraScope(virtualScope("A")),duplicate=store.setVirtualCameraScope(virtualScope("A"));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.filter(c=>c.path==="/roads/status" && c.query.scenario_id==="A").length,2);
  const next=store.setVirtualCameraScope(virtualScope("B"));
  assert.equal(store.get("r1").road.road_status,null);
  await next;release(page([status({analysis_result_id:"late-A"})]));await Promise.all([old,duplicate]);
  assert.equal(store.get("r1").road.road_status.analysis_result_id,"B");
  setSession({token:"team",dataset:"real"});await store.refreshShared({reset:true});
  assert.equal(store.get("r1").dataset,"real");assert.equal(store.get("r1").road.road_status.analysis_result_id,"real-result");
});

test("사진 게시 근거 ID는 연결 실패·로그인 해제·데이터셋 전환 뒤 이전 응답을 쓰지 않는다",async t=>{
  let response=page([status()]);
  const {store,setSession}=fixture(t,async()=>{if(response instanceof Error)throw response;return response;});
  setSession({login:true,dataset:"simulation"});
  assert.equal(store.getPublishedResultId("r1"),null);
  await store.start();assert.equal(store.getPublishedResultId("r1"),"result-1");
  response=new Error("offline");await store.refreshShared();
  assert.equal(store.getPublishedResultId("r1"),null,"이전 정상 조회를 연결 실패 뒤 노출하지 않는다");
  response=page([status()]);await store.refreshShared();
  setSession(null);assert.equal(store.getPublishedResultId("r1"),null);
  setSession({login:true,dataset:"real"});assert.equal(store.getPublishedResultId("r1"),null);
  response=page([status({analysis_result_id:"real-result"})]);await store.refreshShared();
  assert.equal(store.getPublishedResultId("r1"),"real-result");
  let finish;response=new Promise(resolve=>{finish=resolve;});
  const previous=store.refreshShared();await new Promise(resolve=>setImmediate(resolve));
  setSession({login:true,dataset:"simulation"});
  assert.equal(store.getPublishedResultId("r1"),null);
  response=page([status({analysis_result_id:"simulation-result"})]);await store.refreshShared();
  finish(page([status({analysis_result_id:"late-real-result"})]));await previous;
  assert.equal(store.getPublishedResultId("r1"),"simulation-result");
  assert.equal(store.get("r1").road,null,"근거 조회가 simulation 전체 도로색을 다시 공개하지 않는다");
  store.stop();assert.equal(store.getPublishedResultId("r1"),null);
});
test("게시 색·차감후폭은 이중차감 없이 적용하며 다른 전폭은 미확인이다",async t=>{
  let response=page([status()]);const {store}=fixture(t,async()=>response);await store.start();
  const p={seg_uid:"r1",width_min_m:4,verdict:"clear"},evaluate=widthEdgePolicy(2.5,{photoStore:store,vehicleProfileId:vehicle.id});
  const actual=evaluate(p,{meters:100});assert.equal(actual.properties.demo_corrected_width_m,2.8);assert.equal(actual.properties.demo_margin_m,0.3);
  assert.equal(actual.properties.demo_verdict,"needs_cv");assert.equal(actual.cost,200);
  assert.equal(actual.properties.demo_status_version,2);assert.equal(actual.properties.demo_analysis_result_id,"result-1");
  assert.equal(widthEdgePolicy(2.4,{photoStore:store,vehicleProfileId:vehicle.id})(p,{meters:100}).properties.demo_verdict,"unknown");
  response=page([status({ai_color:"red",raw_free_width_m:2.4,free_width_m:2.1})]);await store.refreshShared();assert.equal(evaluate(p,{meters:100}).denied,true);
  assert.match(roadWidthTooltipHTML("r1",store),/공통 API 게시 결과/);assert.match(roadWidthTooltipHTML("r1",store),/차감 전 2.40 m · 차감 후 2.10 m/);
});

test("중형 분석의 측정 폭으로 선택 차량을 재비교하되 원본 게시색과 API 차량은 유지한다",async t=>{
  const {store,calls}=fixture(t,async()=>page([status({ai_color:"red",raw_free_width_m:2.6,free_width_m:2.3})]));
  await store.start();
  const original=structuredClone(store.get("r1").road.road_status),road={seg_uid:"r1",width_min_m:4};
  const compare=width=>widthEdgePolicy(width,{photoStore:store,vehicleProfileId:vehicle.id,sharedWidthComparison:true})(road,{meters:100});
  for(const [width,margin,verdict,cost,denied] of [
    [2.41,-0.11,"blocked",100,true],
    [2.3,0,"needs_cv",200,false],
    [2,0.3,"needs_cv",200,false],
    [1.99,0.31,"clear",100,false],
  ]){
    const result=compare(width),p=result.properties;
    assert.equal(p.demo_verdict,verdict);assert.equal(result.cost,cost);assert.equal(result.denied,denied);
    assert.equal(p.demo_margin_m,margin);assert.equal(p.demo_corrected_width_m,2.3);
    assert.equal(p.demo_width_deduction_m,0.3,"서버가 차감한 0.3m를 다시 차감하지 않는다");
    assert.equal(p.demo_source_ai_color,"red");assert.equal(p.demo_source_vehicle_profile_id,vehicle.id);
    assert.equal(p.demo_shared_width_comparison,true);assert.equal(p.demo_vehicle_width_m,width);
  }
  assert.match(widthOriginalText(compare(1.99).properties),/^선택 차량 비교: 초록/);
  assert.match(widthTooltipHTML(compare(1.99).properties),/중형 시험차 서버 판정: 빨강 · 원본 보존/);
  assert.deepEqual(store.get("r1").road.road_status,original);
  assert.deepEqual(calls.map(call=>call.path),["/catalog","/roads/status"],"화면 차종 비교는 재분석·차량별 재조회를 요청하지 않는다");
  assert.equal(calls[1].query.vehicle_profile_id,vehicle.id);
  assert.equal(widthEdgePolicy(1.99,{photoStore:store,vehicleProfileId:vehicle.id})(road,{meters:100}).cost,null,
    "명시적으로 켠 화면 비교 외의 서버 판정 소비는 기존 차량 일치 규칙을 유지한다");
});

test("선택 차량 재비교도 잘못된 측정·다른 원본 차량·분석 대기·연결 실패를 통과색으로 만들지 않는다",()=>{
  const good={connection:"online",source:"shared",dataset:"simulation",statusVehicle:vehicle,
    road:{road_status:status({ai_color:"red",raw_free_width_m:2.6,free_width_m:2.3})}};
  const cases=[
    value=>{value.statusVehicle={...vehicle,id:"other"};},
    value=>{value.road.road_status.vehicle_profile_id="other";},
    value=>{value.road.road_status.road_segment_id="other";},
    value=>{value.statusVehicle={...vehicle,input_width_m:null};},
    value=>{value.connection="unavailable";},
    value=>{value.connection="connecting";},
    value=>{value.road.analysis_state="queued";},
    value=>{value.road.analysis_state="failed";},
    value=>{value.captureReason="현재 촬영과 게시 결과가 다릅니다";},
    ...["raw_free_width_m","free_width_m","analysis_result_id","ai_color"].map(key=>value=>{value.road.road_status[key]=null;}),
    value=>{value.road.road_status.raw_free_width_m=-1;},
    value=>{value.road.road_status.free_width_m=2.6;},
    value=>{value.road.road_status.observation_state="missing";},
  ];
  for(const mutate of cases){
    const value=structuredClone(good);mutate(value);
    const result=widthEdgePolicy(1.9,{photoStore:{get:()=>value},vehicleProfileId:vehicle.id,sharedWidthComparison:true})
      ({seg_uid:"r1",width_min_m:4},{meters:100});
    assert.equal(result.properties.demo_verdict,"unknown");assert.equal(result.cost,null);
    assert.equal(result.properties.demo_corrected_width_m,null);
  }
  const missing={...good,road:{road_status:status({observation_state:"missing",analysis_result_id:null,
    ai_color:null,raw_free_width_m:null,free_width_m:null})}};
  const result=widthEdgePolicy(1.9,{photoStore:{get:()=>missing},vehicleProfileId:vehicle.id,sharedWidthComparison:true})
    ({seg_uid:"r1",width_min_m:4},{meters:100});
  assert.equal(result.properties.demo_verdict,"unknown");assert.equal(result.cost,500,"정상 미관측은 기존 회색 가중치 후보로 남는다");
});
test("최초 서버 404만 정적 배포로 취급하고 연결 뒤 실패는 숨기지 않는다",async t=>{
  let offline=true;const baseValue={connection:"online",source:"snapshot",road:null};
  const store=createSharedPhotoWidths({base:{get:()=>baseValue,subscribe:()=>()=>{},start:async()=>{},stop(){}},
    request:async(path,options)=>{assert.equal(options.serverSession,true);if(offline)throw Object.assign(new Error(),{status:404});return path==="/catalog" ? catalog("simulation") : page([status()]);},schedule:()=>1,cancel(){}});
  t.after(()=>store.stop());await store.start();assert.equal(store.get("r1"),baseValue);
  assert.equal(store.getPublishedResultId("r1"),null,"정적 사진을 공통 API의 게시 결과로 보지 않는다");
  offline=false;await store.refreshShared();assert.equal(store.get("r1").source,"shared");
  offline=true;await store.refreshShared();assert.equal(store.get("r1").connection,"unavailable");
});

test("토큰·로그인 없이 연결하지 않은 화면은 도면 폭으로 비교하고 연결한 서버의 실패는 미확인으로 남긴다",async t=>{
  // DECISIONS §439. 5500 Live Server처럼 /api/photo-mode가 없고 토큰도 넣지 않은 상태다.
  let error=Object.assign(new Error("인증 필요"),{status:0,code:"authentication_required"});
  const store=createSharedPhotoWidths({base:{get:()=>({connection:"idle",road:null}),subscribe:()=>()=>{},start:async()=>{},stop(){}},
    request:async()=>{throw error;},schedule:()=>1,cancel(){}});
  t.after(()=>store.stop());await store.start();
  assert.equal(store.get("r1").connection,"unavailable");assert.equal(store.get("r1").apiAbsent,true);
  const evaluate=()=>widthEdgePolicy(1.9,{photoStore:store})({seg_uid:"r1",width_min_m:4,verdict:"clear"},{meters:100});
  let result=evaluate();
  assert.equal(result.cost,100);assert.equal(result.properties.demo_verdict,"clear");
  assert.equal(result.properties.demo_width_source,"gis");
  for(const failure of [
    Object.assign(new Error("인증 만료"),{status:401,code:"authentication_required"}),
    Object.assign(new Error("서버 오류"),{status:500}),
    Object.assign(new Error("통신 실패"),{status:0,code:"network_error"}),
  ]){
    error=failure;await store.refreshShared();
    assert.equal(store.get("r1").apiAbsent,false);
    result=evaluate();
    assert.equal(result.cost,null);assert.equal(result.properties.demo_verdict,"unknown");
    assert.equal(result.properties.demo_width_source,"photo_unavailable");
  }
});

test("로컬 조회가 404였어도 공통 서버가 재조회에서 401을 보내면 그 도로는 미확인이다",async t=>{
  for(const reset of [false,true]){
    let failure={status:404};
    const base=createRoadWidths({fetchImpl:async()=>({ok:false,status:404})});
    const store=createSharedPhotoWidths({base,request:async()=>{throw Object.assign(new Error(),failure);},
      schedule:()=>1,cancel(){}});
    t.after(()=>store.stop());
    await store.start();
    assert.equal(store.get("r1").apiAbsent,true);
    failure={status:401,code:"authentication_required"};
    await store.refreshShared({reset});
    assert.equal(store.get("r1").apiAbsent,false);
    const result=widthEdgePolicy(1.9,{photoStore:store})({seg_uid:"r1",width_min_m:4,verdict:"clear"},{meters:100});
    assert.equal(result.properties.demo_verdict,"unknown");assert.equal(result.cost,null);
  }
});

test("공유·로컬 조회가 모두 404면 자동 요청을 멈추고 명시 재조회로 복구한다",async t=>{
  const timer=pollingClock(),calls=[];let missing=true;
  const base=createRoadWidths({...timer,idlePollMs:15000,fetchImpl:async url=>{
    calls.push(url);return {ok:false,status:404};
  }});
  const store=createSharedPhotoWidths({...timer,base,request:async path=>{
    calls.push(`/api/v1${path}`);
    if(missing)throw Object.assign(new Error(),{status:404});
    return path==="/catalog" ? catalog("simulation") : page([status()]);
  }});
  t.after(()=>store.stop());await store.start();
  assert.deepEqual(calls,["/api/v1/catalog","/api/road-widths"]);
  assert.equal(store.get("r1").connection,"unavailable");assert.equal(timer.timers.size,0);
  await store.start();assert.equal(calls.length,2);
  missing=false;await store.refreshShared({reset:true});
  assert.equal(store.get("r1").source,"shared");assert.equal(store.get("r1").connection,"online");
  await timer.tick();assert.equal(calls.length,6);
  missing=true;await timer.tick();
  assert.equal(store.get("r1").connection,"unavailable");assert.equal(timer.timers.size,0);
  assert.equal(calls.filter(path=>path==="/api/road-widths").length,1);
});

test("catalog 확인 뒤 도로 상태 404는 로컬 사진으로 대체하지 않는다",async t=>{
  for(const missingInitially of [false,true]){
    const timer=pollingClock();let starts=0,missing=missingInitially;
    const store=createSharedPhotoWidths({...timer,
      base:{get:()=>({connection:"online",source:"snapshot",road:{road_id:"r1"}}),subscribe:()=>()=>{},start:async()=>{starts++;},stop(){}},
      request:async path=>{
        if(path==="/catalog" && !missing)return catalog("simulation");
        throw Object.assign(new Error(),{status:404});
      }});
    t.after(()=>store.stop());await store.start();
    if(missingInitially){missing=false;await store.refreshShared();}
    assert.equal(starts,missingInitially ? 1 : 0);
    assert.equal(store.get("r1").connection,"unavailable");
    assert.notEqual(store.get("r1").source,"snapshot");assert.equal(timer.timers.size,0);
  }
});

test("공유 조회의 503·통신 단절은 저빈도로 복구하고 토큰 변경 뒤 404 중단도 해제한다",async t=>{
  const timer=pollingClock();let login={token:"first",dataset:"real"},failure=503;
  const store=createSharedPhotoWidths({...timer,serverSession:false,session:()=>login,
    base:{get:()=>({road:null}),subscribe:()=>()=>{},start:async()=>assert.fail("공통 서버 실패의 로컬 대체 금지"),stop(){}},
    request:async path=>{
      if(failure)throw Object.assign(new Error("unavailable"),{status:failure});
      return path==="/catalog" ? catalog(login.dataset) : page([status()]);
    }});
  t.after(()=>store.stop());await store.start();assert.equal(store.get("r1").connection,"unavailable");
  failure="network";await timer.tick();assert.equal(store.get("r1").connection,"unavailable");
  failure=null;await timer.tick();assert.equal(store.get("r1").connection,"online");
  failure=404;await timer.tick();assert.equal(timer.timers.size,0);
  login={token:"second",dataset:"simulation"};failure=null;
  await store.refreshShared({reset:true});
  assert.equal(store.get("r1").dataset,"simulation");assert.equal(store.get("r1").connection,"online");
  await timer.tick();
});

test("이전 404의 늦은 로컬 조회 완료는 명시 재연결 성공을 덮지 않는다",async t=>{
  const timer=pollingClock();let missing=true,finishBase;
  const store=createSharedPhotoWidths({...timer,
    base:{get:()=>({connection:"unavailable",road:null}),subscribe:()=>()=>{},
      start:()=>new Promise(resolve=>{finishBase=resolve;}),stop(){}},
    request:async path=>{
      if(missing)throw Object.assign(new Error(),{status:404});
      return path==="/catalog" ? catalog("simulation") : page([status()]);
    }});
  t.after(()=>store.stop());const first=store.start();
  await new Promise(resolve=>setImmediate(resolve));
  missing=false;await store.refreshShared({reset:true});
  assert.equal(store.get("r1").connection,"online");
  finishBase();await first;
  assert.equal(store.get("r1").connection,"online");assert.equal(store.get("r1").source,"shared");
  assert.equal(timer.timers.size,1);
});

test("인증 재설정 후 404도 이미 확인한 공통 서버를 과거 사진으로 대체하지 않는다",async t=>{
  const timer=pollingClock();let missing=false,starts=0;
  const store=createSharedPhotoWidths({...timer,
    base:{get:()=>({connection:"online",source:"snapshot",road:{road_id:"r1"}}),subscribe:()=>()=>{},start:async()=>{starts++;},stop(){}},
    request:async path=>{
      if(missing)throw Object.assign(new Error(),{status:404});
      return path==="/catalog" ? catalog("simulation") : page([status()]);
    }});
  t.after(()=>store.stop());await store.start();
  missing=true;await store.refreshShared({reset:true});
  assert.equal(starts,0);assert.equal(store.get("r1").connection,"unavailable");
  assert.notEqual(store.get("r1").source,"snapshot");assert.equal(timer.timers.size,0);
});
test("로컬 첨부는 다른 원본을 보존하고 수정한 원본만 대체한다",async t=>{
  const baseRoad={road_id:"r1",observations:[{photo_id:"old-a",photo_url:"./assets/a.jpg",status:"estimated"},{photo_id:"old-b",photo_url:"./assets/b.jpg",status:"failed"}]};
  let current={schema:"firelane.road-widths.v2",photo_storage:"browser",running:true,roads:[{road_id:"r1",observations:[{photo_id:"new-a",road_id:"r1",source_photo_ref:"assets/a.jpg",status:"pending"}]}]};
  const store=createSharedPhotoWidths({base:{get:id=>({connection:"online",running:false,road:id==="r1" ? baseRoad : null}),subscribe:()=>()=>{},start:async()=>{},stop(){}},request:async()=>current,schedule:()=>1,cancel(){}});
  t.after(()=>store.stop());await store.start();assert.deepEqual(store.get("r1").road.observations.map(p=>p.photo_id),["old-b","new-a"]);
  current={...current,roads:[{road_id:"r2",observations:[{...current.roads[0].observations[0],road_id:"r2"}]}]};await store.refreshShared();
  assert.deepEqual(store.get("r1").road.observations.map(p=>p.photo_id),["old-b"]);assert.equal(store.get("r2").road.observations[0].photo_id,"new-a");
});

test("직접 요청의 queued·failed는 이전 게시색을 보류하고 새 게시 결과만 복구한다",async t=>{
  let response=page([status({ai_color:"green"})]);const {store}=fixture(t,async()=>response);await store.start();
  const photo={photoId:"new-photo",roadId:"r1",version:2};
  const evaluate=()=>widthEdgePolicy(2.5,{photoStore:store,vehicleProfileId:vehicle.id})({seg_uid:"r1",width_min_m:4},{meters:10});
  store.noteAnalysis({photo,analysis:{status:"queued"}});await store.refreshShared();
  assert.equal(evaluate().properties.demo_verdict,"unknown");assert.equal(evaluate().cost,null);
  store.noteAnalysis({photo,analysis:{status:"failed"}});await store.refreshShared();
  assert.equal(evaluate().properties.demo_verdict,"unknown");
  response=page([status({analysis_result_id:"unrelated-new-result",ai_color:"green"})]);await store.refreshShared();
  assert.equal(evaluate().properties.demo_verdict,"unknown","다른 결과 게시만으로 실패한 현재 요청을 성공으로 보지 않는다");
  store.noteAnalysis({photo,analysis:{status:"succeeded",result:{publication_status:"published",analysis_result_id:"result-2"}}});
  assert.equal(evaluate().properties.demo_verdict,"unknown","조회가 아직 이전 결과면 적용하지 않는다");
  response=page([status({analysis_result_id:"result-2",ai_color:"green"})]);await store.refreshShared();
  assert.equal(evaluate().properties.demo_verdict,"clear");
});
test("같은 차량의 미관측도 정적 판정이 없으면 회색 가중치 후보이며 다른 프로필의 색은 쓰지 않는다",async t=>{
  const {store}=fixture(t,async()=>page([]));await store.start();
  const p={seg_uid:"r1",width_min_m:4},same=widthEdgePolicy(2.5,{photoStore:store,vehicleProfileId:vehicle.id})(p,{meters:10});
  assert.equal(same.properties.demo_verdict,"unknown");assert.equal(same.cost,50);
  assert.equal(widthEdgePolicy(2.5,{photoStore:store,vehicleProfileId:"other"})(p,{meters:10}).cost,null);
});

test("공통 서버 모드는 로컬 현장 사진 분석을 함께 시작하지 않는다",async t=>{
  let starts=0;
  const store=createSharedPhotoWidths({base:{get:()=>({road:null}),subscribe:()=>()=>{},start:async()=>{starts++;},stop(){}},
    request:async path=>path==="/catalog" ? catalog("simulation") : page([]),schedule:()=>1,cancel(){}});
  t.after(()=>store.stop());await store.start();await store.refreshShared();
  assert.equal(starts,0);assert.equal(store.get("r1").dataset,"simulation");
});

test("다른 사진의 역순 완료는 같은 도로 최신 요청의 실패 보류를 해제하지 않는다",async t=>{
  let current=page([status({analysis_result_id:"result-A",ai_color:"green"})]);
  const {store}=fixture(t,async()=>current);await store.start();
  const timers=[],events=[];let finishA;
  const gate=new Promise(resolve=>{finishA=resolve;});
  const api=createCctvPhotoApi({schedule:fn=>{timers.push(fn);return timers.length;},cancel(){},request:async(path,options)=>{
    if(path==="/analysis-jobs")return {job_id:`job-${options.body.photo_id}`,photo_id:options.body.photo_id,status:"queued"};
    if(path==="/analysis-jobs/job-A")return gate;
    if(path==="/analysis-jobs/job-B")return {job_id:"job-B",photo_id:"B",status:"failed"};
    if(path==="/photos/A")return {photo_id:"A",camera_id:"camera",road_segment_id:"r1",version:1,source_kind:"field_photo"};
    assert.fail(`unexpected ${path}`);
  }});
  t.after(()=>api.destroy());api.subscribeAnalysis(event=>{events.push(event);store.noteAnalysis(event);});
  const a={photoId:"A",roadId:"r1",version:1},b={photoId:"B",roadId:"r1",version:1};
  await api.analyze(a);const lateA=timers[0]();await api.analyze(b);await timers[1]();
  assert.equal(store.get("r1").road.analysis_state,"failed");
  finishA({job_id:"job-A",photo_id:"A",status:"succeeded",result:{status:"succeeded",publication_status:"published",analysis_result_id:"result-A"}});
  await lateA;
  assert.deepEqual(events.map(event=>event.requestSequence),[1,2,2,1]);
  assert.equal(store.get("r1").road.analysis_state,"failed","A의 늦은 성공으로 B의 실패를 지우지 않는다");
  store.noteAnalysis({type:"saved",photo:a});assert.equal(store.get("r1").road.analysis_state,"failed","뒤늦은 저장 알림도 덮지 않는다");
  store.noteAnalysis({photo:b,requestSequence:2,analysis:{status:"succeeded",result:{publication_status:"published",analysis_result_id:"result-B"}}});
  current=page([status({analysis_result_id:"result-B"})]);await store.refreshShared();
  assert.equal(store.get("r1").road.analysis_state,undefined);
  store.noteAnalysis({photo:a,requestSequence:1,analysis:{status:"failed"}});
  assert.equal(store.get("r1").road.analysis_state,undefined,"B 게시 뒤에도 A의 지연 이벤트는 무시한다");
});

test("공유 조회 일시 중단은 스냅샷을 보존하고 타이머·진행 중 응답을 취소한 뒤 선택 차량으로 재개한다",async t=>{
  const timers=new Map();let timerId=0,finishOld,delay=false;
  const gate=new Promise(resolve=>{finishOld=resolve;});
  const {store,calls}=fixture(t,async(path,{query})=>delay && query.vehicle_profile_id===vehicle.id
    ? gate : page([status({vehicle_profile_id:query.vehicle_profile_id,ai_color:"green"})]),
    {vehicleProfiles:[vehicle,narrowVehicle],schedule:fn=>{timers.set(++timerId,fn);return timerId;},cancel:id=>timers.delete(id)});
  await store.start();const before=store.get("r1").road;
  assert.equal(timers.size,1,"완료 뒤 다음 조회만 예약한다");
  delay=true;const previous=store.refreshShared();await new Promise(resolve=>setImmediate(resolve));
  const oldRequest=calls.at(-1);store.pauseShared();
  assert.equal(oldRequest.signal.aborted,true);assert.equal(timers.size,0);
  assert.equal(store.get("r1").road,before,"조회 중단만으로 현재 자료를 지우지 않는다");
  const count=calls.length;await store.refreshShared();await store.setVehicleProfileId(narrowVehicle.id);
  assert.equal(calls.length,count,"일시 중단 중 수동 갱신·차량 변경은 조회하지 않는다");
  await store.resumeShared();assert.equal(store.get("r1").statusVehicle.id,narrowVehicle.id);
  assert.equal(timers.size,1);
  let changed=0;store.subscribe(()=>{changed++;});
  finishOld(page([status({ai_color:"red"})],{next_cursor:"old-next"}));await previous;
  assert.equal(changed,0);assert.equal(store.get("r1").road.road_status.ai_color,"green");
  assert.equal(calls.some(call=>call.query?.cursor==="old-next"),false);
  store.stop();await store.resumeShared();assert.equal(timers.size,0,"영구 종료 뒤에는 재개하지 않는다");
});

for(const serverSession of [false,true])test(`일시 중단 중 데이터셋 초기화는 이전 판정·근거·늦은 응답을 비우고 조회를 재개하지 않는다 (${serverSession ? "서버 연결" : "직접 연결"})`,async t=>{
  const clock=pollingClock();let response=page([status({ai_color:"green",raw_free_width_m:4,free_width_m:3.7})]),finish;
  const {store,calls,setSession}=fixture(t,async()=>response,{...clock,serverSession});
  const evaluate=()=>widthEdgePolicy(2.5,{photoStore:store,vehicleProfileId:vehicle.id})
    ({seg_uid:"r1",width_min_m:4},{meters:10});
  await store.start();assert.equal(evaluate().properties.demo_verdict,"clear");
  assert.equal(store.getPublishedResultId("r1"),"result-1");
  store.pauseShared();
  assert.equal(evaluate().properties.demo_verdict,"clear","중단만으로 같은 데이터셋의 확인 결과를 지우지는 않는다");
  response=new Promise(resolve=>{finish=resolve;});
  const previous=store.refreshShared({once:true});await new Promise(resolve=>setImmediate(resolve));
  const oldRequest=calls.at(-1),count=calls.length;
  const seen=[];store.subscribe(()=>seen.push(evaluate().properties.demo_verdict));
  setSession({public:true,dataset:"simulation"});
  await store.refreshShared({reset:true});
  assert.equal(evaluate().properties.demo_verdict,"unknown","새 데이터셋 조회 전에도 이전 초록 판정을 비운다");
  assert.equal(evaluate().properties.demo_analysis_result_id,null);
  assert.equal(store.getPublishedResultId("r1"),null,"사진창에도 이전 데이터셋의 결과 ID를 주지 않는다");
  assert.deepEqual(seen,["unknown"],"지도·경로 구독에 무효화를 즉시 알린다");
  assert.equal(oldRequest.signal.aborted,true);
  assert.equal(calls.length,count,"초기화는 API 조회를 재개하지 않는다");
  assert.equal(clock.timers.size,0,"초기화는 타임아웃·주기 조회도 남기지 않는다");
  finish(page([status({analysis_result_id:"late-real-result",ai_color:"green"})]));await previous;
  assert.equal(store.getPublishedResultId("r1"),null);
  assert.equal(evaluate().properties.demo_verdict,"unknown");
  assert.equal(clock.timers.size,0);
  response=page([status({analysis_result_id:"simulation-result"})]);await store.resumeShared();
  assert.equal(store.get("r1").dataset,"simulation");
  assert.equal(store.getPublishedResultId("r1"),"simulation-result");
  assert.equal(evaluate().properties.demo_verdict,"unknown","촬영 회차 밖 simulation의 색은 미확인을 유지한다");
  assert.equal(clock.timers.size,1);
  store.stop();await store.refreshShared({reset:true});
  assert.equal(clock.timers.size,0,"영구 종료 뒤 초기화도 다시 켜지 않는다");
});

test("같은 게시 결과의 사진 반영이 성공해야 도로색·경로 구독에 공개하고 실패하면 보류한다",async t=>{
  let response=page([status()]),accept=false;const seen=[],order=[];
  const {store}=fixture(t,async()=>response);await store.start();
  const event={photo:{photoId:"current-photo",roadId:"r1",version:3},requestSequence:4,
    analysis:{status:"succeeded",result:{publication_status:"published",analysis_result_id:"current-result"}}};
  const evaluate=()=>widthEdgePolicy(2.5,{photoStore:store,vehicleProfileId:vehicle.id})
    ({seg_uid:"r1",width_min_m:4},{meters:10});
  store.setAnalysisPublisher(value=>{
    seen.push(value);order.push(["photo",store.get("r1").road.road_status.analysis_result_id]);return accept;
  });
  store.noteAnalysis(event);
  store.subscribe(()=>order.push(["map",evaluate().properties.demo_verdict]));
  response=page([status({analysis_result_id:"different-result",ai_color:"green"})]);await store.refreshShared();
  assert.deepEqual(seen,[]);assert.equal(evaluate().properties.demo_verdict,"unknown");
  response=page([status({analysis_result_id:"current-result",ai_color:"green"})]);order.length=0;
  await store.refreshShared();assert.equal(seen[0],event);
  assert.deepEqual(order,[["photo","different-result"],["map","unknown"]]);
  assert.equal(store.get("r1").road.analysis_state,"succeeded","사진 반영 거절 뒤 결과 ID 일치만으로 보류를 풀지 않는다");
  accept=true;order.length=0;await store.refreshShared();
  assert.deepEqual(order,[["photo","current-result"],["map","clear"]]);
  await store.refreshShared();assert.equal(seen.length,2,"완료한 같은 근거를 반복 반영하지 않는다");
});

test("중단 뒤 도착한 이전 도로 응답은 사진 publisher와 지도 알림을 실행하지 않는다",async t=>{
  let finish,response=page([status()]);const gate=new Promise(resolve=>{finish=resolve;});
  const {store}=fixture(t,async()=>response);await store.start();
  const published=[],changed=[];
  store.setAnalysisPublisher(event=>{published.push(event);});
  store.noteAnalysis({photo:{photoId:"old",roadId:"r1",version:1},requestSequence:90,
    analysis:{status:"succeeded",result:{publication_status:"published",analysis_result_id:"old-result"}}});
  store.subscribe(()=>changed.push(store.get("r1")));
  response=gate;const old=store.refreshShared();await new Promise(resolve=>setImmediate(resolve));
  store.pauseShared();finish(page([status({analysis_result_id:"old-result"})]));await old;
  assert.deepEqual(published,[]);assert.deepEqual(changed,[]);
  store.pauseShared({clearPending:true});
  response=page([status({analysis_result_id:"new-result"})]);await store.resumeShared();
  const event={photo:{photoId:"new",roadId:"r1",version:1},requestSequence:1,
    analysis:{status:"succeeded",result:{publication_status:"published",analysis_result_id:"new-result"}}};
  store.noteAnalysis(event);assert.equal(store.get("r1").road.analysis_state,"succeeded","새 세션의 낮은 순번도 등록한다");
  await store.refreshShared();assert.deepEqual(published,[event]);
});

test("사진 반영 중 도착지가 바뀌면 그 조회의 도로 교체·알림을 중단한다",async t=>{
  let response=page([status()]);const {store}=fixture(t,async()=>response);await store.start();
  const previous=store.get("r1").road;
  store.setAnalysisPublisher(()=>{store.pauseShared({clearPending:true});return true;});
  store.noteAnalysis({photo:{photoId:"photo",roadId:"r1",version:1},
    analysis:{status:"succeeded",result:{publication_status:"published",analysis_result_id:"next-result"}}});
  let changed=0;store.subscribe(()=>{changed++;});
  response=page([status({analysis_result_id:"next-result"})]);await store.refreshShared();
  assert.equal(changed,0);assert.equal(store.get("r1").road,previous);
});

test("일시 중단 중 명시한 한 번 조회는 새 분석 사진·도로를 반영하고 정기 조회를 재개하지 않는다",async t=>{
  const timers=new Map();let timerId=0,response=page([status()]);
  const {store,calls}=fixture(t,async()=>response,{schedule:fn=>{timers.set(++timerId,fn);return timerId;},cancel:id=>timers.delete(id)});
  await store.start();store.pauseShared({clearPending:true});
  const published=[],event={photo:{photoId:"manual-photo",roadId:"r1",version:2},requestSequence:1,
    analysis:{status:"succeeded",result:{publication_status:"published",analysis_result_id:"manual-result"}}};
  store.setAnalysisPublisher(value=>{published.push(value);return true;});
  store.noteAnalysis(event);response=page([status({analysis_result_id:"manual-result",ai_color:"green"})]);
  await store.refreshShared({once:true});
  assert.deepEqual(published,[event]);assert.equal(store.get("r1").road.analysis_state,undefined);
  assert.equal(store.get("r1").road.road_status.ai_color,"green");
  assert.equal(timers.size,0,"한 번 갱신 후 정기 조회와 시간 제한 타이머를 남기지 않는다");
  const count=calls.length;await store.refreshShared();assert.equal(calls.length,count,"중단 상태를 유지한다");
});

test("일시 중단 중 한 번 조회도 도착지 변경 뒤 늦은 결과를 공개하지 않는다",async t=>{
  let response=page([status()]),finish;const gate=new Promise(resolve=>{finish=resolve;});
  const {store,calls}=fixture(t,async()=>response);await store.start();store.pauseShared();
  const published=[];store.setAnalysisPublisher(value=>{published.push(value);});
  store.noteAnalysis({photo:{photoId:"manual-photo",roadId:"r1",version:2},
    analysis:{status:"succeeded",result:{publication_status:"published",analysis_result_id:"manual-result"}}});
  response=gate;const updating=store.refreshShared({once:true});await new Promise(resolve=>setImmediate(resolve));
  const request=calls.at(-1);store.pauseShared({clearPending:true});assert.equal(request.signal.aborted,true);
  let changes=0;store.subscribe(()=>{changes++;});
  finish(page([status({analysis_result_id:"manual-result",ai_color:"green"})]));await updating;
  assert.deepEqual(published,[]);assert.equal(changes,0);
  assert.equal(store.get("r1").road.road_status.analysis_result_id,"result-1");
});

const captureScope=(extra={})=>({contextId:"context-1",requestId:"capture-1",dataset:"simulation",
  vehicleProfileId:vehicle.id,configId:ANALYSIS_DEFAULTS.configId,...extra});
function captureEntry({photoId="photo-current",analysisPhotoId=photoId,resultId="result-1",reused=false,...changes}={}){
  return {verified:true,
    item:{camera_id:"camera-1",direction_id:"east",road_segment_id:"r1",client_run_id:"run-1",
      analysis_status:reused ? "reused" : "succeeded",photo_id:photoId,analysis_photo_id:reused ? analysisPhotoId : null,
      job_id:"job-1",analysis_result_id:resultId,reason_code:null,reason_message:null},
    photo:{photoId,siteId:"camera-1",roadId:"r1",version:2,dataset:"simulation",label:"이번 사진"},
    analysis:{job_id:"job-1",photo_id:analysisPhotoId,status:"succeeded",result:{analysis_result_id:resultId,
      publication_status:"published",road_segment_id:"r1",vehicle_profile_id:vehicle.id,config_id:ANALYSIS_DEFAULTS.configId}},
    ...changes};
}
const captureEvidence=(entries,extra={})=>({contextId:"context-1",requestId:"capture-1",version:1,entries,...extra});
const captureVerdict=(store,options={})=>widthEdgePolicy(2.5,{photoStore:store,vehicleProfileId:vehicle.id,...options})
  ({seg_uid:"r1",width_min_m:4,...(options.forRouting ? {verdict:"clear"} : {})},{meters:10});

test("지도 CCTV는 같은 신고 안에서 각 도로의 최신 촬영 회차에 검증된 지점만 유지한다",async t=>{
  let offline=false;
  const {store,setSession}=fixture(t,async()=>{
    if(offline)throw new Error("도로 상태 조회 실패");
    return page([status()]);
  });
  setSession({token:"team",dataset:"simulation"});await store.start();
  const scope=captureScope({scenarioId:"A"});
  store.setCaptureScope(scope);
  function direction(siteId,directionId,requestId=scope.requestId){
    const id=siteId+"-"+directionId,entry=captureEntry({photoId:"photo-"+id,resultId:"result-"+id});
    Object.assign(entry.item,{camera_id:siteId,direction_id:directionId,client_run_id:"run-"+id,job_id:"job-"+id});
    entry.analysis.job_id=entry.item.job_id;
    Object.assign(entry.photo,{siteId,scenarioId:"A",captureContextId:scope.contextId,captureRequestId:requestId});
    return entry;
  }
  const east=direction("camera-A","east"),west=direction("camera-A","west"),example=direction("example","north");
  east.checking=true;west.checking=true; // 같은 결과를 재조회하는 동안에도 이전 검증은 유효하다.
  example.photo.example=true;
  const unverified=direction("unverified","south");unverified.verified=false;
  const wrongCamera=direction("wrong","north");wrongCamera.photo.siteId="different";
  const wrongRound=direction("old","north","another-round");
  store.setCaptureEvidence(captureEvidence([east,west,example,unverified,wrongCamera,wrongRound],{status:"completed"}));
  await store.refreshShared();
  const links=()=>store.getCaptureCameraRoads(scope.contextId);
  assert.deepEqual(links(),[{siteId:"camera-A",roadId:"r1"}]);
  assert.deepEqual(store.getCaptureCameraRoads("other-context"),[]);

  const next={...scope,requestId:"capture-2"};
  store.setCaptureScope(next);
  assert.deepEqual(links(),[{siteId:"camera-A",roadId:"r1"}],"새 회차가 해당 도로를 다루기 전에는 앞 회차 연결을 유지한다");
  const nextCamera=direction("camera-B","north",next.requestId);
  nextCamera.verified=false;
  store.setCaptureEvidence(captureEvidence([nextCamera],{requestId:next.requestId,status:"running"}));
  assert.deepEqual(links(),[],"같은 도로를 다시 촬영하면 이전 지점의 연결을 쓰지 않는다");
  nextCamera.verified=true;
  store.setCaptureEvidence(captureEvidence([nextCamera],{requestId:next.requestId,status:"completed",version:2}));
  assert.deepEqual(links(),[{siteId:"camera-B",roadId:"r1"}]);
  offline=true;await store.refreshShared();assert.deepEqual(links(),[]);
  offline=false;await store.refreshShared();assert.deepEqual(links(),[{siteId:"camera-B",roadId:"r1"}]);
  store.setCaptureScope({...scope,contextId:"another-incident"});
  assert.deepEqual(links(),[]);assert.deepEqual(store.getCaptureCameraRoads("another-incident"),[]);
  store.setCaptureScope(null);assert.deepEqual(links(),[]);
});

test("같은 도로의 회차와 가상 게시값은 서버 버전으로 갱신하고 새 회차 실패를 오래된 분석으로 덮지 않는다",async t=>{
  let common=status(),scoped=status();
  const {store,setSession}=fixture(t,async(path,{query})=>path==="/photos" ? page([virtualPhoto(query.scenario_id,{road_segment_id:"r1"})]) : page([query.scenario_id ? scoped : common]));
  setSession({token:"team",dataset:"simulation"});await store.start();
  const cameras=virtualScope("A");
  store.setCaptureScope(captureScope({scenarioId:"A"}));
  const entry=captureEntry();entry.analysis.result.road_status_version=common.version;
  store.setCaptureEvidence(captureEvidence([entry],{status:"completed"}));await store.refreshShared();
  await store.setVirtualCameraScope(cameras);
  assert.equal(store.get("r1").road.capturePhotoId,"photo-current","같은 게시 결과의 회차 사진 연결을 보존한다");
  scoped=status({version:3,analysis_result_id:"new-virtual-red",ai_color:"red",raw_free_width_m:2.3,free_width_m:2});
  await store.setVirtualCameraScope(cameras);
  assert.equal(captureVerdict(store).denied,true,"별도 회차 폴링이 멈춰 있어도 최신 가상 판정이 적용된다");
  assert.equal(store.get("r1").road.capturePhotoId,undefined,"과거 사진을 새 게시값의 근거로 내주지 않는다");
  common=scoped;await store.refreshShared();
  assert.equal(captureVerdict(store).properties.demo_analysis_result_id,"new-virtual-red","공통 상태가 최신 가상 결과를 읽어도 회차의 이전 버전을 구별한다");
  const pending=captureEntry();pending.item.analysis_status="failed";
  store.setCaptureEvidence(captureEvidence([pending],{status:"failed",version:2}));
  assert.equal(captureVerdict(store).properties.demo_verdict,"unknown","새 회차 실패는 과거 가상 결과를 가져오지 않는다");
  store.setCaptureEvidence(captureEvidence([entry],{status:"completed",version:3}));
  scoped={...missingStatus(),version:4};await store.setVirtualCameraScope(cameras);
  assert.equal(captureVerdict(store).properties.demo_verdict,"unknown","서버가 후속 측정 실패로 관측을 비웠다");
  scoped=status({analysis_result_id:"scenario-B",version:1});await store.setVirtualCameraScope(virtualScope("B"));
  assert.equal(captureVerdict(store).properties.demo_analysis_result_id,"scenario-B","다른 시나리오의 회차는 중첩되지 않는다");
});

test("#401 simulation 회차 밖 도로는 도면 기준이고 이번 회차 대기·실패·중복 근거는 회색을 유지한다",async t=>{
  const {store,setSession}=fixture(t,async()=>page([status({ai_color:"red",raw_free_width_m:2.6,free_width_m:2.3})]));
  setSession({token:"synthetic",dataset:"simulation"});await store.start();
  const evaluate=(roadId="r1")=>widthEdgePolicy(2.5,{photoStore:store,vehicleProfileId:vehicle.id,sharedWidthComparison:true})
    ({seg_uid:roadId,width_min_m:4,verdict:"clear"},{meters:10});
  assert.equal(evaluate().properties.demo_verdict,"clear","시나리오 불명 전역 AI 빨강을 적용하지 않는다");
  assert.equal(evaluate().properties.demo_width_source,"gis");
  assert.equal(evaluate().properties.demo_analysis_result_id,null);
  for(const state of ["queued","failed"]){
    store.noteAnalysis({photo:{photoId:"known-photo",roadId:"r1",version:1},analysis:{status:state}});
    assert.equal(evaluate().properties.demo_verdict,"unknown","회차 없이 접수한 사진도 대기·실패를 도면으로 숨기지 않는다");
    assert.notEqual(evaluate().properties.demo_width_source,"gis");
  }
  store.setCaptureScope(captureScope());await store.refreshShared();
  const entry=captureEntry();
  for(const state of ["pending","failed"]){
    entry.item.analysis_status=state;
    store.setCaptureEvidence(captureEvidence([entry]));
    assert.equal(evaluate().properties.demo_verdict,"unknown");assert.equal(evaluate().cost,50);
    assert.equal(evaluate("outside-capture").properties.demo_verdict,"clear","회차 근거가 없는 다른 도로는 도면 기준을 쓴다");
    assert.equal(evaluate("outside-capture").properties.demo_width_source,"gis");
  }
  const second=captureEntry({photoId:"second-direction"});second.item.direction_id="west";
  store.setCaptureEvidence(captureEvidence([captureEntry(),second]));
  assert.equal(evaluate().properties.demo_verdict,"unknown","같은 작업을 두 방향의 독립 근거로 쓰지 않는다");
  store.setCaptureEvidence(captureEvidence([captureEntry()]));
  assert.equal(evaluate().properties.demo_verdict,"blocked","이번 회차 검증을 통과한 AI 빨강은 정적 초록보다 우선한다");
  assert.equal(evaluate().properties.demo_analysis_result_id,"result-1");
});

test("#401 real의 online 상태를 simulation 촬영 문맥에 넘겨도 새 데이터셋 확인 전에는 도면 성공으로 대체하지 않는다",async t=>{
  const {store,setSession}=fixture(t,async()=>page([missingStatus()]));
  await store.start();
  const evaluate=()=>widthEdgePolicy(2.5,{photoStore:store,vehicleProfileId:vehicle.id,sharedWidthComparison:true})
    ({seg_uid:"r1",width_min_m:4,verdict:"clear"},{meters:10});
  assert.equal(evaluate().properties.demo_verdict,"clear");
  store.setCaptureScope(captureScope());
  assert.equal(store.get("r1").connection,"online","전환 직후에는 이전 real 조회의 연결 상태가 남아 있다");
  assert.notEqual(store.get("r1").useGisWidth,true,"다른 데이터셋의 online만으로 GIS 비교를 허용하지 않는다");
  assert.equal(evaluate().properties.demo_verdict,"unknown");
  assert.notEqual(evaluate().properties.demo_width_source,"gis");
  setSession({token:"simulation-token",dataset:"simulation"});
  assert.notEqual(store.get("r1").useGisWidth,true,"세션만 바꾸고 재조회하지 않은 상태도 거절한다");
  const pending=store.refreshShared();
  assert.equal(evaluate().properties.demo_verdict,"unknown","새 데이터셋 조회 중에는 아직 미확인이다");
  await pending;
  assert.equal(store.get("r1").useGisWidth,true);
  assert.equal(evaluate().properties.demo_verdict,"clear","simulation의 도로·차량 조회가 확인된 뒤 도면 기준을 쓴다");
});

test("촬영 문맥은 전역·정적 사진보다 먼저 적용하고 같은 요청의 검증된 분석 게시만 사용한다",async t=>{
  const {store,setSession}=fixture(t,async()=>page([status()]));
  setSession({token:"synthetic",dataset:"simulation"});await store.start();
  store.setCaptureScope(captureScope());
  assert.equal(store.get("r1").source,"shared");assert.equal(store.get("r1").road.road_status,null);
  assert.equal(store.getPublishedResultId("r1"),null,"촬영 회차는 전역 게시 결과로 대신하지 않는다");
  assert.equal(captureVerdict(store).properties.demo_verdict,"unknown");
  assert.equal(captureVerdict(store).cost,50,"분석 대기는 제외가 아니라 회색 가중치다");
  store.setCaptureEvidence(captureEvidence([captureEntry()]));
  assert.equal(captureVerdict(store).properties.demo_verdict,"unknown","이전 회차의 도로 상태는 비웠다");
  await store.refreshShared();
  assert.equal(store.getPublishedResultId("r1"),"result-1","현재 촬영의 검증된 게시 결과만 돌려준다");
  assert.equal(captureVerdict(store).properties.demo_verdict,"needs_cv");
  assert.equal(captureVerdict(store).properties.demo_photo_id,"photo-current");
  assert.equal(captureVerdict(store).properties.demo_analysis_photo_id,"photo-current");
  assert.equal(captureVerdict(store).properties.demo_capture_context_id,"context-1");
  setSession(null);await store.refreshShared();
  assert.equal(store.getPublishedResultId("r1"),null);
  assert.equal(store.get("r1").source,"shared","로그인 해제 뒤에도 옛 정적 사진으로 대체하지 않는다");
  assert.equal(store.get("r1").road.road_status,null);
});

test("촬영 문맥·회차 변경은 이전 응답을 취소하고 역순 증거 버전을 받지 않는다",async t=>{
  let response=page([status()]),finish;
  const {store,setSession,calls}=fixture(t,async()=>response);
  setSession({token:"synthetic",dataset:"simulation"});await store.start();
  store.setCaptureScope(captureScope());
  store.setCaptureEvidence(captureEvidence([captureEntry()],{version:3}));
  assert.equal(store.setCaptureEvidence(captureEvidence([],{version:2})),false);
  await store.refreshShared();assert.equal(captureVerdict(store).properties.demo_verdict,"needs_cv");
  response=new Promise(resolve=>{finish=resolve;});const old=store.refreshShared();
  await new Promise(resolve=>setImmediate(resolve));const oldCall=calls.at(-1);
  store.setCaptureScope(captureScope({contextId:"context-2",requestId:null}));
  assert.equal(store.getPublishedResultId("r1"),null);
  assert.equal(oldCall.signal.aborted,true);
  assert.equal(store.setCaptureEvidence(captureEvidence([captureEntry()])),false);
  finish(page([status({ai_color:"red"})]));await old;
  assert.equal(store.getPublishedResultId("r1"),null,"이전 촬영의 늦은 결과도 근거 조회에 노출하지 않는다");
  assert.equal(store.get("r1").road.road_status,null);
  store.setCaptureScope(captureScope({contextId:"context-2",requestId:"capture-2"}));
  assert.equal(store.setCaptureEvidence(captureEvidence([captureEntry()],{contextId:"context-2"})),false,
    "같은 문맥에서도 이전 회차 결과는 거절한다");
});

test("같은 요청 버전에서 검증을 보완하되 다른 사진·작업·도로·차량 결과는 채택하지 않는다",async t=>{
  const {store,setSession}=fixture(t,async()=>page([status()]));
  setSession({token:"synthetic",dataset:"simulation"});await store.start();store.setCaptureScope(captureScope());
  await store.refreshShared();
  for(const mutate of [
    entry=>{entry.verified=false;},entry=>{entry.photo.photoId="other";},entry=>{entry.photo.version=0;},
    entry=>{entry.photo.dataset="real";},entry=>{entry.photo.siteId="other";},entry=>{entry.analysis.job_id="other";},
    entry=>{entry.analysis.photo_id="other";},entry=>{entry.analysis.result.road_segment_id="other";},
    entry=>{entry.analysis.result.vehicle_profile_id="other";},entry=>{entry.analysis.result.config_id="other";},
    entry=>{entry.analysis.result.analysis_result_id="other";},entry=>{entry.analysis.status="failed";},
  ]){
    const entry=captureEntry();mutate(entry);
    assert.equal(store.setCaptureEvidence(captureEvidence([entry])),true);
    assert.equal(store.get("r1").road.road_status,null);assert.equal(captureVerdict(store).cost,50);
  }
  store.setCaptureEvidence(captureEvidence([captureEntry()]));
  assert.equal(captureVerdict(store).properties.demo_verdict,"needs_cv","같은 버전의 후속 검증 성공을 반영한다");
});

test("전역 최신 도로 결과가 다른 요청이면 현재 촬영의 성공 결과도 회색으로 유지한다",async t=>{
  let response=page([status()]);const {store,setSession}=fixture(t,async()=>response);
  setSession({token:"synthetic",dataset:"simulation"});await store.start();store.setCaptureScope(captureScope());
  store.setCaptureEvidence(captureEvidence([captureEntry()]));await store.refreshShared();
  assert.equal(captureVerdict(store).properties.demo_verdict,"needs_cv");
  response=page([status({analysis_result_id:"another-request-result",ai_color:"green"})]);await store.refreshShared();
  assert.equal(store.getPublishedResultId("r1"),null,"다른 요청의 전역 게시 결과를 현재 촬영에 섞지 않는다");
  assert.equal(captureVerdict(store).properties.demo_verdict,"unknown");assert.equal(captureVerdict(store).cost,50);
  assert.match(captureVerdict(store).properties.demo_reason,/이번 사진의 분석 결과와 다릅니다/);
  response=Promise.reject(new Error("offline"));await store.refreshShared();
  assert.equal(store.get("r1").road.road_status,null,"조회 실패도 이전 성공을 복원하지 않는다");
});

test("재사용 결과는 이번 사진과 실제 분석 원본을 따로 남기고 원본 연결 불일치를 거절한다",async t=>{
  const {store,setSession}=fixture(t,async()=>page([status()]));
  setSession({token:"synthetic",dataset:"simulation"});await store.start();store.setCaptureScope(captureScope());
  const entry=captureEntry({reused:true,analysisPhotoId:"photo-analyzed-before"});
  store.setCaptureEvidence(captureEvidence([entry]));await store.refreshShared();
  const shown=captureVerdict(store).properties;
  assert.equal(shown.demo_verdict,"needs_cv");assert.equal(shown.demo_photo_id,"photo-current");
  assert.equal(shown.demo_analysis_photo_id,"photo-analyzed-before");assert.equal(shown.demo_analysis_reused,true);
  assert.match(shown.demo_reason,/이전 분석 재사용/);
  entry.item.analysis_photo_id="unrelated-original";
  store.setCaptureEvidence(captureEvidence([entry],{version:2}));
  assert.equal(captureVerdict(store).properties.demo_verdict,"unknown");
});

test("같은 실행·분석 ID를 두 방향에 중복 보고하면 미확인이고 실패 사유도 과거 성공을 복원하지 않는다",async t=>{
  const {store,setSession}=fixture(t,async()=>page([status()]));
  setSession({token:"synthetic",dataset:"simulation"});await store.start();store.setCaptureScope(captureScope());
  const east=captureEntry(),west=captureEntry({photoId:"photo-west"});west.item.direction_id="west";
  store.setCaptureEvidence(captureEvidence([east,west]));await store.refreshShared();
  assert.equal(captureVerdict(store).properties.demo_verdict,"unknown");assert.equal(captureVerdict(store).cost,50);
  assert.match(captureVerdict(store).properties.demo_reason,/여러 촬영 결과/);
  east.item.analysis_status="failed";east.item.reason_message="촬영 범위 밖";
  store.setCaptureEvidence(captureEvidence([east],{version:2}));
  assert.equal(captureVerdict(store).properties.demo_verdict,"unknown");
  assert.equal(captureVerdict(store).properties.demo_reason,"촬영 범위 밖");
});

test("촬영 문맥의 예시 API 어댑터는 실제 요청과 분리하고 종료 후 원래 요청으로 돌아간다",async t=>{
  let actualCalls=0,exampleCalls=0;
  const {store,setSession}=fixture(t,async()=>{actualCalls++;return page([status({ai_color:"red"})]);});
  setSession({token:"synthetic",dataset:"simulation"});await store.start();
  store.setCaptureScope(captureScope({request:async path=>{
    exampleCalls++;return path==="/catalog" ? catalog("simulation") : page([status()]);
  }}));
  store.setCaptureEvidence(captureEvidence([captureEntry()]));await store.refreshShared();
  assert.equal(actualCalls,1);assert.equal(exampleCalls,2);
  assert.equal(captureVerdict(store).properties.demo_verdict,"needs_cv");
  assert.equal("request" in store.get("r1"),false);
  store.setCaptureScope(null);await store.refreshShared();
  assert.equal(actualCalls,2);assert.equal(store.get("r1").road,null,"촬영 종료 뒤에도 simulation 전체 최신색을 쓰지 않는다");
  assert.equal(store.get("r1").captureReason,SIMULATION_IDLE_REASON);
});

function earlierDirection(freeWidth,color){
  const entry=captureEntry({photoId:"west-photo",resultId:"west-result"});
  Object.assign(entry.item,{direction_id:"west",client_run_id:"west-run",job_id:"west-job"});
  Object.assign(entry.analysis,{client_run_id:"west-run",job_id:"west-job"});
  Object.assign(entry.analysis.result,{publication_status:"history_only",publication_reason_code:"superseded_input",
    status:"succeeded",color,raw_free_width_m:freeWidth+0.3,free_width_m:freeWidth,
    passage_deduction_m:0.3,passage_deduction_state:"applied",vehicle_width_state:"confirmed",
    vehicle_width_m:vehicle.input_width_m,road_status_version:null});
  return entry;
}

test("#416 같은 도로의 두 방향 중 최소폭을 쓰고 먼저 분석한 방향·사진·실제 회차를 보존한다",async t=>{
  const {store,setSession}=fixture(t,async()=>page([status()]));
  setSession({token:"synthetic",dataset:"simulation"});await store.start();
  store.setCaptureScope(captureScope());await store.refreshShared();
  const east=captureEntry(),west=earlierDirection(2.6,"yellow");
  for(const entries of [[east,west],[west,east]]){
    store.setCaptureEvidence(captureEvidence(entries));
    const shown=captureVerdict(store).properties;
    assert.equal(shown.demo_corrected_width_m,2.6);
    assert.equal(shown.demo_photo_id,"west-photo");assert.equal(shown.demo_analysis_result_id,"west-result");
    assert.deepEqual(JSON.parse(shown.demo_photo_ids).sort(),["photo-current","west-photo"]);
    assert.equal(shown.demo_photo_count,2);
    assert.equal(store.getPublishedResultId("r1"),null,"집계 대표가 이력인 경우 게시 ID로 노출하지 않는다");
    assert.equal(store.getPublishedRoadVersion("r1","simulation",vehicle.id),2,"표시 근거가 이력일 때도 서버 판단의 취소·대체는 원 도로 버전으로 감지한다");
    assert.equal(store.getPublishedRoadVersion("r1","real",vehicle.id),null);
    assert.equal(store.getPublishedRoadVersion("r1","simulation",narrowVehicle.id),null);
  }
  Object.assign(west.analysis.result,{publication_status:"published",publication_reason_code:null,road_status_version:1});
  store.setCaptureEvidence(captureEvidence([east,west],{version:2}));
  assert.equal(captureVerdict(store).properties.demo_photo_id,"west-photo","먼저 게시된 같은 회차 방향도 접수 순서와 독립이다");
});

test("#416 차단 우선은 선택한 차폭 기준이며 나머지 방향의 실패·대기를 통과로 표시하지 않는다",async t=>{
  const {store,setSession}=fixture(t,async()=>page([status()]));
  setSession({token:"synthetic",dataset:"simulation"});await store.start();
  store.setCaptureScope(captureScope());await store.refreshShared();
  const west=earlierDirection(2.1,"red"),east=captureEntry();
  const compare=width=>widthEdgePolicy(width,{photoStore:store,vehicleProfileId:vehicle.id,sharedWidthComparison:true})
    ({seg_uid:"r1",width_min_m:4,verdict:"clear"},{meters:10});
  for(const analysisStatus of ["pending","failed"]){
    east.item.analysis_status=analysisStatus;
    store.setCaptureEvidence(captureEvidence([east,west]));
    assert.equal(compare(2.5).denied,true);assert.equal(compare(2.5).properties.demo_photo_id,"west-photo");
    assert.equal(compare(1.9).properties.demo_verdict,"unknown","경형에 통과 폭인 한 방향만으로 전체를 통과로 볼 수 없다");
  }
  east.item.analysis_status="succeeded";
  store.setCaptureEvidence(captureEvidence([east,west]));
  assert.equal(compare(1.9).properties.demo_verdict,"needs_cv","두 방향이 모두 확인되면 경형의 최소폭으로 다시 비교한다");
});

test("#416 게시 버전 충돌·폭 불일치·다른 차량·다른 작업 이력은 집계 근거가 될 수 없다",async t=>{
  const {store,setSession}=fixture(t,async()=>page([status()]));
  setSession({token:"synthetic",dataset:"simulation"});await store.start();
  store.setCaptureScope(captureScope());await store.refreshShared();
  for(const mutation of [{publication_reason_code:"status_version_changed"},{road_status_version:8},
    {vehicle_profile_id:"other-vehicle"},{vehicle_width_m:4},{free_width_m:4},{color:"green"},
    {analysis_result_id:"another-result"},{passage_deduction_state:"unresolved"},
    {raw_free_width_m:2.2,passage_deduction_m:0.1}]){
    const invalid=earlierDirection(2.1,"red");Object.assign(invalid.analysis.result,mutation);
    store.setCaptureEvidence(captureEvidence([invalid,captureEntry()]));
    assert.equal(captureVerdict(store).properties.demo_verdict,"unknown",JSON.stringify(mutation));
  }
  const red=earlierDirection(2.1,"red"),bad=captureEntry(),duplicate=captureEntry();
  store.setCaptureEvidence(captureEvidence([bad,red,duplicate]));
  assert.equal(captureVerdict(store).denied,true,"다른 두 방향이 근거를 중복 보고해도 독립적인 차단 근거는 유지한다");
});

test("#416 같은 신고의 차단은 새 회차에 다른 도로를 확인해도 유지하고 새 사진·다른 신고와 섞지 않는다",async t=>{
  let response=page([status({ai_color:"red",raw_free_width_m:2.3,free_width_m:2})]);
  const {store,setSession}=fixture(t,async()=>response);
  setSession({token:"synthetic",dataset:"simulation"});await store.start();store.setCaptureScope(captureScope());
  store.setCaptureEvidence(captureEvidence([captureEntry()]));await store.refreshShared();
  store.setCaptureScope(captureScope({requestId:null}));
  assert.equal(captureVerdict(store).denied,true,"접수 전에도 앞 회차의 차단을 해제하지 않는다");
  store.setCaptureScope(captureScope({requestId:"capture-2"}));
  response=page([status({ai_color:"green",analysis_result_id:"other-context-result"})]);await store.refreshShared();
  store.setCaptureEvidence(captureEvidence([],{requestId:"capture-2"}));
  const old=captureVerdict(store).properties;
  assert.equal(old.demo_verdict,"blocked");assert.equal(old.demo_capture_request_id,"capture-1");
  assert.match(old.demo_reason,/앞 회차/);assert.equal(store.getPublishedResultId("r1"),null);
  const fresh=captureEntry({photoId:"new-photo"});
  fresh.item.analysis_status="pending";
  store.setCaptureEvidence(captureEvidence([fresh],{requestId:"capture-2",version:2}));
  assert.equal(captureVerdict(store,{forRouting:true}).denied,true,"안내 경로는 새 측정 대기로 앞 회차 차단을 해제하지 않는다");
  assert.equal(captureVerdict(store).properties.demo_verdict,"unknown","지도는 새 사진의 대기를 표시한다");
  const narrow=widthEdgePolicy(1.9,{photoStore:store,vehicleProfileId:vehicle.id,sharedWidthComparison:true})
    ({seg_uid:"r1",width_min_m:4},{meters:10});
  assert.equal(narrow.properties.demo_verdict,"unknown","경형에도 불가였던 경우만 앞 회차 차단을 사용한다");
  assert.equal(captureVerdict(store,{forRouting:true}).properties.demo_capture_request_id,"capture-1");
  Object.assign(fresh.item,{analysis_status:"failed",reason_message:"새 촬영의 분석 실패"});
  store.setCaptureEvidence(captureEvidence([fresh],{requestId:"capture-2",version:3}));
  assert.equal(captureVerdict(store).properties.demo_verdict,"unknown");
  assert.equal(captureVerdict(store).properties.demo_photo_id,"new-photo");
  store.setCaptureScope(captureScope({contextId:"new-context",requestId:null}));
  assert.equal(store.get("r1").road.capturePhotoIds.length,0);
  assert.equal(captureVerdict(store).properties.demo_analysis_result_id,null);
});

test("#416 첫 분석은 GIS로 안내하고 확인된 게시 불일치·실패·연결 끊김에는 초기 경로를 쓰지 않는다",async t=>{
  let response=page([]);const {store,setSession}=fixture(t,async()=>response);
  setSession({token:"synthetic",dataset:"simulation"});await store.start();store.setCaptureScope(captureScope());
  const route=()=>captureVerdict(store,{forRouting:true,sharedWidthComparison:true}).properties;
  const display=()=>captureVerdict(store,{sharedWidthComparison:true}).properties;
  const entry=captureEntry();entry.item.analysis_status="pending";
  store.setCaptureEvidence(captureEvidence([entry],{status:"running"}));
  assert.equal(route().demo_width_source,"gis");assert.equal(route().demo_verdict,"clear");
  assert.match(route().demo_reason,/분석 대기/);assert.equal(route().demo_photo_id,null);
  assert.equal(display().demo_verdict,"unknown");assert.equal(display().demo_photo_id,"photo-current");
  entry.item.analysis_status="succeeded";
  store.setCaptureEvidence(captureEvidence([entry],{status:"completed",version:2}));
  assert.equal(route().demo_width_source,"gis","현재 버전의 게시 상태 요청 중에는 기존 안내를 유지한다");
  await store.refreshShared();
  assert.equal(route().demo_verdict,"unknown","조회 완료 후 실제 게시 ID가 다르면 명시적 불일치다");
  assert.match(route().demo_reason,/다릅니다/);
  entry.item.analysis_status="failed";entry.item.reason_message="폭 산출 실패";
  store.setCaptureEvidence(captureEvidence([entry],{status:"failed",version:3}));
  assert.equal(route().demo_verdict,"unknown");assert.equal(route().demo_reason,"폭 산출 실패");
  entry.item.analysis_status="pending";entry.item.reason_message=null;
  store.setCaptureEvidence(captureEvidence([entry],{status:"expired",version:4}));
  assert.equal(route().demo_verdict,"unknown");assert.match(route().demo_reason,/촬영이 종료/);
  store.setCaptureEvidence(captureEvidence([entry],{status:"running",version:5}));
  response=Promise.reject(new Error("offline"));await store.refreshShared();
  assert.equal(route().demo_verdict,"unknown");assert.notEqual(route().demo_width_source,"gis");
});

test("#416 처음 연결된 simulation 카탈로그가 인증·차량과 맞으면 도로 조회 전에 GIS 안내를 시작한다",async t=>{
  const {store,setSession}=fixture(t,async()=>page([]));
  setSession({token:"synthetic",dataset:"simulation"});
  const route=()=>captureVerdict(store,{forRouting:true,sharedWidthComparison:true}).properties;
  const entry=captureEntry();entry.item.analysis_status="pending";
  store.setCaptureScope(captureScope({catalog:catalog("simulation")}));
  store.setCaptureEvidence(captureEvidence([entry],{status:"running"}));
  assert.equal(route().demo_width_source,"gis");assert.equal(captureVerdict(store).properties.demo_verdict,"unknown");
  setSession({token:"other",dataset:"real"});assert.notEqual(route().demo_width_source,"gis");
  setSession(null);assert.notEqual(route().demo_width_source,"gis");
  setSession({token:"synthetic",dataset:"simulation"});
  for(const invalid of [catalog("real"),catalog("simulation",[narrowVehicle])]){
    store.setCaptureScope(null);store.setCaptureScope(captureScope({catalog:invalid}));
    assert.notEqual(route().demo_width_source,"gis");
  }
});

test("#416 재촬영 안내는 이전에 확인한 주의 폭을 유지하고 중간 회차를 재개해도 첫 GIS로 돌아가지 않는다",async t=>{
  const {store,setSession}=fixture(t,async()=>page([status()]));
  setSession({token:"synthetic",dataset:"simulation"});await store.start();
  const route=()=>captureVerdict(store,{forRouting:true,sharedWidthComparison:true});
  store.setCaptureScope(captureScope());
  store.setCaptureEvidence(captureEvidence([captureEntry()],{status:"completed"}));
  await store.refreshShared();assert.equal(route().cost,20);
  for(const requestId of ["capture-2","capture-3"]){
    store.setCaptureScope(captureScope({requestId}));
    const pending=captureEntry({photoId:"next-photo"});
    pending.item.analysis_status="pending";
    store.setCaptureEvidence(captureEvidence([pending],{requestId,status:"running"}));
    await store.refreshShared();
    assert.equal(route().cost,20);assert.equal(route().properties.demo_capture_request_id,"capture-1");
    assert.equal(route().properties.demo_photo_id,"photo-current");assert.match(route().properties.demo_reason,/새 촬영 결과 확인 중/);
    assert.equal(captureVerdict(store).properties.demo_verdict,"unknown");
    assert.equal(captureVerdict(store).properties.demo_photo_id,"next-photo");
  }
  const bad=captureEntry();bad.analysis.result.config_id="other-config";
  store.setCaptureEvidence(captureEvidence([bad],{requestId:"capture-3",version:2,status:"running"}));
  assert.equal(route().properties.demo_verdict,"unknown","검증을 마친 실제 근거 불일치는 이전 주의로 덮지 않는다");
});

test("촬영 요청의 API 없음·브라우저 저장 응답은 정적 사진 분석을 시작하거나 성공으로 대체하지 않는다",async t=>{
  for(const response of [Object.assign(new Error("no API"),{status:404}),
    {schema:"firelane.road-widths.v2",photo_storage:"browser",running:false,roads:[]}]){
    let starts=0;
    const store=createSharedPhotoWidths({base:{get:()=>({source:"snapshot",road:{road_id:"r1"}}),
      subscribe:()=>()=>{},start:async()=>{starts++;},stop(){}},request:async()=>{
      if(response instanceof Error)throw response;return response;
    },schedule:()=>1,cancel(){}});
    t.after(()=>store.stop());store.setCaptureScope(captureScope());
    store.setCaptureEvidence(captureEvidence([captureEntry()]));await store.start();
    assert.equal(starts,0);assert.equal(store.get("r1").source,"shared");
    assert.equal(store.get("r1").road.road_status,null);assert.equal(store.get("r1").connection,"unavailable");
  }
});

for(const reason of ["same_frame","frame_unchanged"]){
  test(`${reason} 재사용 게시 뒤 현재 사진의 색과 경로 대기가 해제된다`,async t=>{
    let response=page([status({ai_color:"green"})]);
    const {store}=fixture(t,async()=>response);await store.start();
    const photo={photoId:"new-photo",roadId:"r1",version:1};
    const evaluate=()=>widthEdgePolicy(2.5,{photoStore:store,vehicleProfileId:vehicle.id})
      ({seg_uid:"r1",width_min_m:4},{meters:10});
    store.noteAnalysis({photo,analysis:{status:"queued"}});await store.refreshShared();
    assert.equal(evaluate().cost,null);
    store.noteAnalysis({photo,analysis:{status:"succeeded",result:{publication_status:"published",
      publication_reason_code:reason,analysis_result_id:"reused-new"}}});
    await store.refreshShared();assert.equal(evaluate().cost,null,"게시 ID가 일치하기 전에는 대기를 유지한다");
    response=page([status({analysis_result_id:"reused-new",ai_color:"green"})]);await store.refreshShared();
    assert.equal(evaluate().properties.demo_verdict,"clear");assert.equal(evaluate().cost,10);
  });
}

test("선택 차량 폭 비교는 촬영 재사용의 사진 계보를 보존하고 다른 회차의 폭은 쓰지 않는다",async t=>{
  const {store,setSession}=fixture(t,async()=>page([status()]));
  setSession({token:"synthetic",dataset:"simulation"});await store.start();store.setCaptureScope(captureScope());
  const entry=captureEntry({reused:true,analysisPhotoId:"previous-analysis-photo"});
  store.setCaptureEvidence(captureEvidence([entry]));await store.refreshShared();
  const compare=()=>widthEdgePolicy(1.9,{photoStore:store,vehicleProfileId:vehicle.id,sharedWidthComparison:true})
    ({seg_uid:"r1",width_min_m:4},{meters:10});
  const current=compare().properties;
  assert.equal(current.demo_verdict,"clear");assert.equal(current.demo_source_ai_color,"yellow");
  assert.equal(current.demo_photo_id,"photo-current");assert.equal(current.demo_analysis_photo_id,"previous-analysis-photo");
  assert.equal(current.demo_analysis_reused,true);assert.match(current.demo_reason,/이전 분석 재사용/);
  entry.item.analysis_photo_id="unrelated-photo";store.setCaptureEvidence(captureEvidence([entry],{version:2}));
  assert.equal(compare().properties.demo_verdict,"unknown");assert.equal(compare().properties.demo_corrected_width_m,null);
  store.setCaptureScope(captureScope({contextId:"another-context",requestId:null}));
  assert.equal(compare().properties.demo_verdict,"unknown");assert.equal(compare().properties.demo_analysis_result_id,null);
});
