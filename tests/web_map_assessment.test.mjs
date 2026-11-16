import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
import test from "node:test";
import vm from "node:vm";

// 합성 사진·도로와 실제 UI/정책/경로 모듈을 연결한다. 모델·현장 정확도 검사가 아니다.
globalThis.CONFIG = vm.runInNewContext(readFileSync(new URL("../web/config.js",import.meta.url),"utf8")+"\nCONFIG;");
const {JSDOM} = createRequire(import.meta.url)("jsdom");
const {S} = await import("../web/js/state.js");
const {initVehicleSelect} = await import("../web/js/ui/vehicle.js");
const {createMapAssessment} = await import("../web/js/ui/map-assessment.js");
const {createSharedPhotoWidths} = await import("../web/js/demo/shared-photo-widths.js");
const {ANALYSIS_DEFAULTS} = await import("../web/js/api-client.js");
const {bindTooltip} = await import("../web/js/ui/tooltip.js");
const {initRoute,computeRouteChoices,showRoute} = await import("../web/js/ui/route.js");
const {createPhotoReview} = await import("../web/js/demo/photo-review.js");
const {createManualJudgments} = await import("../web/js/demo/manual-judgments.js");
const point = x => [126.92+x/(111320*Math.cos(35.151*Math.PI/180)),35.151];
const bytes = new Uint8Array([3,1,4,1,5]);
const hash = createHash("sha256").update(bytes).digest("hex");
const photo = {id:"synthetic-photo",url:"./assets/demo/cctv/synthetic.jpg",label:"합성 사진"};
const flush = () => new Promise(resolve=>setImmediate(resolve));
const close = (actual,expected) => assert.ok(Math.abs(actual-expected)<.001,`${actual} ~= ${expected}`);

function observation(width){
  const ratio=width/5;
  return {road_id:"road",photo_id:photo.id,photo_url:photo.url,label:photo.label,captured_at:"2026-09-23",
    status:"estimated",width_m:width,reference_width_m:5,ratio,source_sha256:hash,
    source:{sha256:hash,width:200,height:1000},method:"connected-road-minimum-v1",
    measurement_kind:"image_roi_minimum",selection_policy:"widest_complete_corridor",
    mapping_status:"candidate",human_confirmed:false,
    scan:{mask_y_start:10,mask_y_end:89,rows_checked:80,
      roi_points:[{x:0,y:100},{x:200,y:100},{x:200,y:900},{x:0,y:900}]},
    bottleneck:{kind:"row",mask_y:60,mask_y_other:null,
      reference_line:[{x:0,y:605},{x:200,y:605}],free_line:[{x:0,y:605},{x:200*ratio,y:605}],
      total_px:200,free_px:200*ratio,ratio},
    diagnostics:{branch_rows:0,dead_end_runs:0,far_endpoint_count:1,multiple_complete_paths:false}};
}
function photoSource(width){
  let connection="online", current={road_id:"road",status:"ready",observations:[observation(width)]};
  const listeners=new Set();
  return {get:id=>({connection,source:"live",road:id==="road" ? current : null,running:false,pollExpired:false}),
    subscribe(callback){listeners.add(callback);return ()=>listeners.delete(callback);},
    publish(width,{state="online"}={}){
      connection=state;
      current={road_id:"road",status:"ready",observations:width==null ? [{status:"pending"}] : [observation(width)]};
      for(const callback of [...listeners]) callback();
    },get listenerCount(){return listeners.size;}};
}
function clock(){
  let now=1000,serial=0; const tasks=new Map();
  return {now:()=>now,schedule:(callback,delay)=>{tasks.set(++serial,{callback,due:now+delay});return serial;},
    cancel:id=>tasks.delete(id),advance:duration=>{
      now+=duration;
      for(const [id,task] of [...tasks]) if(task.due<=now){tasks.delete(id);task.callback();}
    }};
}
function mapStub(){
  const sources=new Map(),layers=new Map(),events=new Map(),camera=[]; let writes=0;
  const key=(type,layer)=>`${type}:${layer||""}`;
  const map={addSource(id,value){sources.set(id,{data:value.data,setData(data){this.data=data;writes++;}});},
    getSource:id=>sources.get(id),addLayer:layer=>layers.set(layer.id,layer),getLayer:id=>layers.get(id),
    setPaintProperty(id,name,value){if(layers.has(id)) (layers.get(id).paint||={})[name]=value;},
    setFilter(id,filter){if(layers.has(id)) layers.get(id).filter=filter;},
    on(type,layer,callback){if(typeof layer==="function"){callback=layer;layer="";}
      const name=key(type,layer); if(!events.has(name)) events.set(name,new Set());events.get(name).add(callback);},
    off(type,layer,callback){if(typeof layer==="function"){callback=layer;layer="";}events.get(key(type,layer))?.delete(callback);},
    emit(type,event={},layer=""){for(const callback of [...(events.get(key(type,layer))||[])]) callback(event);},
    fitBounds:(...args)=>camera.push(args),flyTo:(...args)=>camera.push(args),easeTo:(...args)=>camera.push(args),
    jumpTo:(...args)=>camera.push(args),getCanvas:()=>({style:{}})};
  return {map,sources,layers,camera,get writes(){return writes;}};
}

async function setup(t,{width=4,photoStore=null,wideWidth=2500,detour=false,getConfirmedRoadColors,getIncidentScenarioId}={}){
  const dom=new JSDOM('<!doctype html><body><div id="veh"></div><div id="legend"></div><div id="tip"></div></body>',
    {url:"http://127.0.0.1:8000/index.html"});
  const savedGlobals=new Map(["document","window","fetch","innerWidth"].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  const savedState={DATA:S.DATA,map:S.map,vehicle:S.vehicle,off:S.off,roadAssessment:S.roadAssessment};
  const savedFleet={fleet:CONFIG.fleet,fleetDefault:CONFIG.fleetDefault};
  CONFIG.fleet=[{id:"wide",label:"합성 중형차",profile:"wide",group:"시험",match:"확정",count:1},
    {id:"narrow",label:"합성 소형차",profile:"narrow",group:"시험",match:"확정",count:1},
    {id:"missing",label:"제원 없는 시험차",profile:null,group:"시험",match:"없음",count:1}];
  CONFIG.fleetDefault="wide";
  globalThis.document=dom.window.document;globalThis.window=dom.window;globalThis.innerWidth=1200;
  globalThis.fetch=async url=>({ok:true,json:async()=>String(url).includes("profiles")
    ? {profiles:[{id:"wide",width:wideWidth},{id:"narrow",width:2000}]} : {turn_radius_verified:false}});
  const original={type:"Feature",geometry:{type:"LineString",coordinates:[point(0),point(100)]},
    properties:{seg_uid:"road",road_name:"시험 도로",length_m:100,width_min_m:5,verdict:"clear"}};
  const detourRoad={type:"Feature",geometry:{type:"LineString",coordinates:[point(0),[point(50)[0],point(50)[1]+0.001],point(100)]},
    properties:{seg_uid:"detour",road_name:"합성 우회 도로",length_m:250,width_min_m:5,verdict:"clear"}};
  const rig=mapStub();S.map=rig.map;S.DATA={segRaw:detour ? [original,detourRoad] : [original]};S.off=new Set();
  rig.map.addSource("seg",{data:{type:"FeatureCollection",features:[original]}});
  rig.map.addLayer({id:"seg-l",paint:{}});
  initRoute({road:{passable:1,cost:100},...(detour ? {detour:{passable:1,cost:250}} : {})});
  await initVehicleSelect();
  const photos=photoStore || photoSource(width),time=clock();
  const store=createManualJudgments({storage:dom.window.sessionStorage,...time});
  const review=createPhotoReview({store,photoStore:photos,getFeatures:()=>S.DATA.segRaw,
    fetchImpl:async()=>({ok:true,arrayBuffer:async()=>bytes.buffer}),
    digest:async data=>createHash("sha256").update(new Uint8Array(data)).digest("hex"),
    pageUrl:()=>dom.window.location.href});
  review.setPhotos([{photos:[photo]}]);review.setRoadLinks([{photo_url:photo.url,road_id:"road"}]);
  let assessment,routes=null,routeUpdates=0;
  const onRouteChange=()=>{routeUpdates++;
    routes=computeRouteChoices({c:point(detour ? 0 : 10),roadC:point(detour ? 0 : 10)},
      {c:point(detour ? 100 : 90),roadC:point(detour ? 100 : 90)},assessment.options());
    showRoute(routes.safe);};
  bindTooltip();
  assessment=createMapAssessment({photoStore:photos,manualReview:review,getConfirmedRoadColors,getIncidentScenarioId,onRouteChange});
  assessment.refresh();
  review.getState(photo,{status:"ready",roadId:"road"});await flush();
  t.after(()=>{
    assessment.destroy();review.destroy();dom.window.close();Object.assign(S,savedState);Object.assign(CONFIG,savedFleet);
    for(const [key,descriptor] of savedGlobals) if(descriptor) Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];
  });
  const select=id=>{const select=document.querySelector("#veh select");select.value=id;
    select.dispatchEvent(new dom.window.Event("change",{bubbles:true}));};
  return {...rig,assessment,photos,review,store,time,original,select,
    get routes(){return routes;},get routeUpdates(){return routeUpdates;},
    current:()=>rig.sources.get("seg").data.features[0].properties,
    legend:verdict=>Number(document.querySelector(`.lg[data-v="${verdict}"] .ct`).textContent),
    hover(){rig.map.emit("mousemove",{features:rig.sources.get("seg").data.features,point:{x:50,y:60}},"seg-l");},
    save:decision=>review.save(photo,{status:"ready",roadId:"road"},
      {decision,reason:"합성 사진 확인",scope:"사진에 보이는 입구",expiresAt:5000}),
    revoke:()=>review.revoke(photo,{status:"ready",roadId:"road"})};
}

test("차종·AI 결과·제원 결측 변경이 지도·범례·실제 경로에 함께 반영되며 원자료와 카메라는 보존한다",async t=>{
  const ui=await setup(t,{width:2.6}),before=structuredClone(ui.original);
  assert.equal(ui.current().demo_effective_verdict,"blocked");assert.equal(ui.legend("blocked"),1);
  assert.equal(ui.routes.safe.ok,false);
  ui.select("narrow");await flush();
  assert.equal(ui.current().demo_vehicle_width_m,2);assert.equal(ui.current().demo_effective_verdict,"needs_cv");
  assert.equal(ui.legend("needs_cv"),1);assert.equal(ui.routes.safe.ok,true);close(ui.routes.safe.cost,160);
  ui.photos.publish(4);await flush();
  assert.equal(ui.current().demo_effective_verdict,"clear");assert.equal(ui.legend("clear"),1);
  close(ui.routes.safe.cost,80);
  ui.select("missing");await flush();
  assert.equal(ui.current().demo_vehicle_width_m,null);assert.equal(ui.current().demo_effective_verdict,"unknown");
  assert.equal(ui.routes.safe.ok,false);assert.equal(ui.legend("unknown"),1);
  assert.deepEqual(ui.sources.get("od-route").data.features,[]);
  ui.select("wide");await flush();assert.equal(ui.routes.safe.ok,true);
  ui.photos.publish(null,{state:"unavailable"});await flush();
  assert.equal(ui.routes.fast.ok,false);assert.equal(ui.current().demo_effective_verdict,"unknown");
  const toggle=document.querySelector(".vehicle-assessment-ai input");toggle.checked=false;
  toggle.dispatchEvent(new window.Event("change"));await flush();
  assert.equal(ui.routes.safe.ok,true);assert.equal(ui.current().demo_width_source,"gis");
  assert.deepEqual(ui.original,before);assert.deepEqual(ui.camera,[]);
});

test("같은 중형 API 측정으로 보유 차종을 바꾸면 지도색·실제 우회 경로·판단 기준을 함께 바꾼다",async t=>{
  const profile={id:"vehicle-midsize-pumper-team-v1",name:"합성 API 기준 차량",input_width_m:2.5};
  const calls=[];let unavailable=false;
  const statuses=[{road_segment_id:"road",vehicle_profile_id:profile.id,version:1,observation_state:"current",
    analysis_result_id:"synthetic-analysis",ai_color:"red",raw_free_width_m:2.6,free_width_m:2.3},
    {road_segment_id:"detour",vehicle_profile_id:profile.id,version:1,observation_state:"current",
      analysis_result_id:"detour-analysis",ai_color:"green",raw_free_width_m:4,free_width_m:3.7}];
  const photos=createSharedPhotoWidths({base:{get:()=>({connection:"idle",road:null}),subscribe:()=>()=>{},start:async()=>{},stop(){}},
    request:async(path,options)=>{
      calls.push({path,...options.query});if(unavailable)throw new Error("합성 조회 실패");
      return path==="/catalog" ? {dataset_id:"simulation",vehicle_profiles:[profile]} : {items:structuredClone(statuses),next_cursor:null};
    },schedule:()=>1,cancel(){}});
  await photos.start();t.after(()=>photos.stop());
  const ui=await setup(t,{photoStore:photos,wideWidth:2410,detour:true});
  assert.equal(ui.current().demo_effective_verdict,"clear","촬영 회차 밖에서는 전체 최신 빨강 대신 확인된 도면 폭을 쓴다");
  assert.equal(ui.current().demo_width_source,"gis");
  assert.equal(ui.current().demo_effective_width_m,5);
  assert.equal(ui.current().demo_analysis_result_id,null,"도면색을 AI 분석 결과로 표시하지 않는다");
  assert.equal(photos.getPublishedResultId("road"),"synthetic-analysis","저장 근거 조회는 회차 밖 지도색과 분리한다");
  // 실제 촬영 패널과 같은 순서로 이번 회차의 사진·작업·게시 결과 연결을 준비한다.
  const scope={contextId:"synthetic-context",requestId:"synthetic-capture",dataset:"simulation",
    vehicleProfileId:profile.id,configId:ANALYSIS_DEFAULTS.configId};
  assert.equal(photos.setCaptureScope(scope),true);
  photos.setCaptureEvidence({...scope,version:1,status:"running",entries:[{item:{
    road_segment_id:"road",camera_id:"camera-road",direction_id:"east",analysis_status:"pending"}}]});
  assert.equal(ui.current().demo_effective_verdict,"unknown","지도에는 촬영 중인 도로를 분석 완료로 칠하지 않는다");
  assert.deepEqual(ui.routes.safe.features.map(f=>f.properties.seg_uid),["road"],
    "처음 사진을 기다린다는 이유만으로 도면에서 선택한 직행로가 우회로로 바뀌지 않는다");
  assert.equal(photos.setCaptureEvidence({...scope,version:2,status:"completed",entries:statuses.map(status=>{
    const roadId=status.road_segment_id,photoId=roadId==="road" ? photo.id : "detour-photo",jobId=`job-${roadId}`,cameraId=`camera-${roadId}`;
    return {verified:true,
      item:{camera_id:cameraId,road_segment_id:roadId,analysis_status:"succeeded",
        photo_id:photoId,job_id:jobId,analysis_result_id:status.analysis_result_id},
      photo:{photoId,siteId:cameraId,roadId,version:1,dataset:"simulation",label:"이번 합성 촬영"},
      analysis:{job_id:jobId,photo_id:photoId,status:"succeeded",result:{analysis_result_id:status.analysis_result_id,
        publication_status:"published",road_segment_id:roadId,vehicle_profile_id:profile.id,config_id:scope.configId}}};
  })}),true);
  assert.equal(ui.current().demo_effective_verdict,"unknown","현재 사진 근거만으로 이전 도로 게시값을 재사용하지 않는다");
  await photos.refreshShared();await flush();
  assert.equal(ui.current().demo_capture_request_id,scope.requestId);
  assert.equal(ui.current().demo_capture_context_id,scope.contextId);
  assert.equal(ui.current().demo_photo_id,photo.id);
  const before=structuredClone(photos.get("road")),requestCount=calls.length;
  assert.equal(ui.assessment.options().vehicle.label,S.vehicle.label);
  assert.equal(ui.current().demo_vehicle_width_m,2.41);
  assert.equal(ui.current().demo_effective_verdict,"blocked");
  assert.equal(ui.routes.safe.ok,true);
  const wideDistance=ui.routes.safe.meters;
  assert.equal(document.querySelector(".vehicle-assessment-server"),null);
  ui.select("narrow");await flush();
  const narrow=ui.assessment.options();
  assert.equal(narrow.vehicle.label,"합성 소형차");
  assert.equal(narrow.vehicle.width,2);
  assert.equal(ui.current().demo_effective_verdict,"needs_cv");
  assert.equal(ui.legend("needs_cv"),1);
  assert.equal(ui.routes.safe.ok,true);
  assert.ok(ui.routes.safe.meters<wideDistance,"좁은 차량은 우회로 대신 짧은 원래 도로를 쓴다");
  assert.match(ui.review.getState(photo,{status:"ready",roadId:"road"}).contextKey,/narrow/);
  assert.equal(ui.assessment.captureVehicleProfileId(),profile.id);
  assert.equal(calls.length,requestCount,"차종 변경은 API 재조회·재분석이 필요 없다");
  assert.deepEqual(photos.get("road"),before,"중형의 서버 게시색·측정 근거는 보존한다");
  ui.select("wide");await flush();
  assert.equal(ui.current().demo_effective_verdict,"blocked");
  close(ui.routes.safe.meters,wideDistance);
  assert.equal(ui.save("passable").ok,true);await flush();
  assert.equal(ui.current().demo_manual_decision,"passable");
  ui.select("narrow");await flush();
  assert.equal(ui.current().demo_manual_decision,null,"중형에서 한 관제 판단을 좁은 차량에 넘기지 않는다");
  assert.equal(ui.current().demo_effective_verdict,"needs_cv");
  assert.equal(calls.length,requestCount);
  unavailable=true;await photos.refreshShared();await flush();
  ui.select("narrow");await flush();
  assert.equal(ui.current().demo_effective_verdict,"unknown");assert.equal(ui.routes.safe.ok,false);
  assert.deepEqual(ui.camera,[]);
});

test("실제 근거에 묶인 사람 허용·불가·철회·만료가 지도색과 경로를 함께 갱신한다",async t=>{
  const ui=await setup(t,{width:2.6}),before=structuredClone(ui.original);
  assert.equal(ui.review.getState(photo,{status:"ready",roadId:"road"}).enabled,true);
  assert.equal(ui.save("passable").ok,true);await flush();
  assert.equal(ui.current().demo_verdict,"blocked");assert.equal(ui.current().demo_effective_verdict,"clear");
  assert.equal(ui.legend("clear"),1);assert.equal(ui.routes.safe.ok,true);close(ui.routes.safe.cost,80);
  assert.equal(ui.save("impassable").ok,true);await flush();
  assert.equal(ui.legend("blocked"),1);assert.equal(ui.routes.safe.ok,false);
  assert.equal(ui.revoke().ok,true);await flush();
  assert.equal(ui.current().demo_manual_decision,null);assert.equal(ui.routes.safe.ok,false);
  assert.equal(ui.save("passable").ok,true);await flush();assert.equal(ui.routes.fast.ok,true);
  ui.time.advance(4001);await flush();assert.equal(ui.routes.fast.ok,false);
  assert.equal(ui.current().demo_manual_decision,null);assert.deepEqual(ui.original,before);assert.deepEqual(ui.camera,[]);
});

test("재확인 대기의 과거 가능 판단은 이전 안내선의 비용만 복원하고 지도와 현재 판단은 빨강을 유지한다",async t=>{
  const ui=await setup(t,{width:1.9,detour:true});
  const row={road_segment_id:"road",judgment_id:"review-1",decision:"passable"};
  const {edgePolicy,previousGuidancePolicy}=ui.assessment.options([row]);
  const context={meters:100}, current=edgePolicy(ui.original.properties,context);
  const guidance=previousGuidancePolicy(ui.original.properties,context);
  assert.equal(current.denied,true);assert.equal(guidance.denied,false);
  assert.equal(guidance.cost,100);assert.equal(guidance.properties.demo_guidance_judgment_id,"review-1");
  assert.equal(guidance.properties.demo_manual_decision,null);
  assert.equal(ui.current().demo_effective_verdict,"blocked");assert.equal(ui.review.get("road"),null);
  const restored=computeRouteChoices({c:point(0),roadC:point(0)},{c:point(100),roadC:point(100)},
    {edgePolicy:previousGuidancePolicy,reviewedRoad:{roadId:"road",judgmentId:"review-1"},holdGuidance:true});
  assert.equal(restored.reviewStatus,"awaiting");
  assert.deepEqual(restored.safe.features.map(f=>f.properties.seg_uid),["road"]);
});

test("분할 도로의 이전 안내는 계산기가 확인한 부모 도로의 판단만 상속한다",async t=>{
  const ui=await setup(t,{width:1.9});
  const {previousGuidancePolicy}=ui.assessment.options([{road_segment_id:"road",judgment_id:"review-1",decision:"passable"}]);
  const split={...ui.original.properties,seg_uid:"split",parent_seg_uid:"road",width_min_m:2};
  assert.equal(previousGuidancePolicy(split,{meters:50}).denied,true);
  const guidance=previousGuidancePolicy(split,{meters:50,evidenceRoadId:"road"});
  assert.equal(guidance.denied,false);
  assert.equal(guidance.properties.demo_guidance_judgment_id,"review-1");
});

test("가상 CCTV 사진이 연결한 시나리오 도로의 새 분석을 읽으면 지도색과 실제 안전 경로가 함께 전환된다",async t=>{
  const profile={id:ANALYSIS_DEFAULTS.vehicleProfileId,name:"시험 중형",input_width_m:2.5};
  let color="red",scopedReads=0;
  const sensor={camera_id:"virtual-cctv-sample-1",scenario_id:"scenario-test",road_segment_id:null};
  const store=createSharedPhotoWidths({base:{get:()=>({connection:"idle",road:null}),subscribe:()=>()=>{},stop(){}},
    session:()=>({token:"synthetic",dataset:"simulation"}),serverSession:false,schedule:()=>1,cancel(){},
    request:async(path,{query})=>{
      if(path==="/catalog")return {dataset_id:"simulation",vehicle_profiles:[profile]};
      if(path==="/photos")return {items:[{source_kind:"simulation",scenario_id:sensor.scenario_id,camera_id:sensor.camera_id,
        road_segment_id:"road",photo_id:"virtual-road-photo",version:1,storage_status:"available"}],next_cursor:null};
      if(!query.scenario_id)return {items:[],next_cursor:null};
      assert.equal(query.scenario_id,sensor.scenario_id);assert.deepEqual(query.road_segment_id,["road"]);
      scopedReads++;
      const free=color==="red" ? 1.9 : 3.4;
      return {items:[{road_segment_id:"road",vehicle_profile_id:profile.id,version:scopedReads,observation_state:"current",
        analysis_result_id:"result-"+scopedReads,ai_color:color,raw_free_width_m:free+0.3,free_width_m:free}],next_cursor:null};
    }});
  t.after(()=>store.stop());await store.start();
  const ui=await setup(t,{photoStore:store,detour:true});
  const ids=()=>ui.routes.safe.features.map(f=>f.properties.seg_uid);
  assert.deepEqual(ids(),["road"]);
  const scope={scenarioId:sensor.scenario_id,cameras:[sensor]};
  await store.setVirtualCameraScope(scope);
  assert.equal(ui.current().demo_verdict,"blocked");assert.deepEqual(ids(),["detour"]);
  color="green";await store.setVirtualCameraScope(scope);
  assert.equal(ui.current().demo_verdict,"clear");assert.deepEqual(ids(),["road"]);
  assert.equal(scopedReads,2);
});

test("이전 불가 판단을 다시 묻는 동안 현재 AI가 노랑인 도로를 새로 안내하지 않는다",async t=>{
  const ui=await setup(t,{width:3.05,detour:true});
  const {edgePolicy,previousGuidancePolicy}=ui.assessment.options([{road_segment_id:"road",judgment_id:"review-no",decision:"impassable"}]);
  const context={meters:100};
  assert.equal(edgePolicy(ui.original.properties,context).denied,false);
  assert.equal(previousGuidancePolicy(ui.original.properties,context).denied,true);
  const held=computeRouteChoices({c:point(0),roadC:point(0)},{c:point(100),roadC:point(100)},
    {edgePolicy:previousGuidancePolicy,holdGuidance:true});
  assert.equal(held.reviewStatus,"awaiting");
  assert.deepEqual(held.safe.features.map(f=>f.properties.seg_uid),["detour"]);
  assert.equal(ui.current().demo_effective_verdict,"needs_cv");
});

test("출동 경로와 도로색은 확정 판정만 반영하고 막힌 다른 길을 유지하며 해제된 원래 길로 돌아간다",async t=>{
  const confirmed=new Map();
  const ui=await setup(t,{width:1.9,detour:true,getConfirmedRoadColors:()=>confirmed});
  const ids=()=>ui.routes.safe.features.map(f=>f.properties.seg_uid);
  // 같은 도로의 현재 사진은 빨강이지만, 신고에 확정 근거가 없을 때는 도면으로 안내한다.
  assert.equal(ui.current().demo_width_source,"gis");
  assert.deepEqual(ids(),["road"]);
  confirmed.set("road","green");ui.assessment.refresh();
  assert.equal(ui.current().demo_verdict,"blocked");
  assert.equal(ui.current().demo_effective_verdict,"clear");
  assert.deepEqual(ids(),["road"]);
  confirmed.set("road","red");ui.assessment.refresh();
  assert.deepEqual(ids(),["detour"]);
  confirmed.set("detour","red");ui.assessment.refresh();
  assert.equal(ui.routes.safe.ok,false);
  confirmed.set("road","yellow");ui.assessment.refresh();
  assert.deepEqual(ids(),["road"]);
  assert.equal(ui.current().demo_effective_verdict,"needs_cv");
  assert.equal(ui.current().demo_effective_weight,2);
  assert.equal(ui.sources.get("seg").data.features[1].properties.demo_effective_verdict,"blocked");
  confirmed.set("road","red");ui.assessment.refresh();
  assert.equal(ui.save("passable").ok,true);await flush();
  assert.equal(ui.current().demo_manual_decision,"passable");
  assert.deepEqual(ids(),["road"]);
});

test("공유 실패·측정값 불일치는 확정 대기 중에도 도면색으로 덮지 않는다",async t=>{
  const confirmed=new Map(),profile={id:ANALYSIS_DEFAULTS.vehicleProfileId,name:"합성 차량",input_width_m:2.5};
  const status={road_segment_id:"road",vehicle_profile_id:profile.id,observation_state:"current",
    analysis_result_id:"result-a",ai_color:"red",raw_free_width_m:2.3,free_width_m:2};
  const road={road_status:status},store={get:()=>({connection:"online",source:"shared",dataset:"real",statusVehicle:profile,road}),
    subscribe:()=>()=>{}};
  const ui=await setup(t,{photoStore:store,getConfirmedRoadColors:()=>confirmed});
  assert.equal(ui.current().demo_effective_verdict,"clear");
  confirmed.set("road","unknown");ui.assessment.refresh();
  assert.equal(ui.current().demo_effective_verdict,"unknown");
  assert.equal(ui.current().demo_effective_weight,5);
  assert.equal(ui.current().demo_ai_complete,false);
  assert.match(ui.current().demo_reason,/분석 실패/);
  assert.equal(ui.routes.safe.ok,true);
  confirmed.clear();
  road.analysis_state="failed";ui.assessment.refresh();
  assert.equal(ui.current().demo_effective_verdict,"unknown");
  assert.equal(ui.routes.safe.ok,false);
  delete road.analysis_state;status.free_width_m=null;ui.assessment.refresh();
  assert.equal(ui.current().demo_effective_verdict,"unknown");
  assert.equal(ui.routes.safe.ok,false);
  confirmed.set("road","green");ui.assessment.refresh();
  assert.equal(ui.current().demo_effective_verdict,"clear");
  assert.equal(ui.routes.safe.ok,true);
});

test("출동 중에도 신고와 같은 시나리오에 저장된 가상 CCTV 결과로 도로를 막고 회차 확정 색을 우선한다",async t=>{
  // #481의 재현 입력: 가상 CCTV 도로의 게시 빨강(차감 전 1.8m), 차량 2.5m. 합성 도로의 도면 폭은 5m다.
  const confirmed=new Map(),profile={id:ANALYSIS_DEFAULTS.vehicleProfileId,name:"합성 차량",input_width_m:2.5};
  const status={road_segment_id:"road",vehicle_profile_id:profile.id,observation_state:"current",version:1,
    analysis_result_id:"result-virtual",ai_color:"red",raw_free_width_m:1.8,free_width_m:1.5};
  const base={connection:"online",source:"shared",dataset:"simulation",statusVehicle:profile};
  let saved={scenarioId:"scene-a"},incidentScenario="scene-a",incident=true;
  const store={get:id=>id==="road" ? {...base,...saved,road:{road_status:status}} : {...base,useGisWidth:true,road:null},
    subscribe:()=>()=>{}};
  const ui=await setup(t,{photoStore:store,detour:true,getConfirmedRoadColors:()=>incident ? confirmed : null,
    getIncidentScenarioId:()=>incident ? incidentScenario : null});
  const ids=()=>ui.routes.safe.features.map(f=>f.properties.seg_uid);
  // 이번 신고가 아직 확정하지 않은 도로여도 같은 시나리오의 저장 결과는 경로에서 뺀다.
  assert.equal(ui.current().demo_width_source,"shared");
  assert.equal(ui.current().demo_effective_verdict,"blocked");
  assert.match(ui.current().demo_reason,/저장된 가상 CCTV 결과/);
  assert.deepEqual(ids(),["detour"]);
  // 촬영 회차가 그 도로를 확정하면 회차의 색이 우선한다.
  confirmed.set("road","green");ui.assessment.refresh();
  assert.equal(ui.current().demo_verdict,"blocked");
  assert.equal(ui.current().demo_effective_verdict,"clear");
  assert.doesNotMatch(ui.current().demo_reason,/저장된 가상 CCTV 결과/);
  assert.deepEqual(ids(),["road"]);
  confirmed.clear();ui.assessment.refresh();
  assert.deepEqual(ids(),["detour"]);
  // 다른 시나리오의 저장 결과와 다른 촬영 회차의 게시색은 전처럼 쓰지 않고 도면 폭으로 안내한다.
  incidentScenario="scene-b";ui.assessment.refresh();
  assert.equal(ui.current().demo_width_source,"gis");
  assert.deepEqual(ids(),["road"]);
  incidentScenario="scene-a";saved={scenarioId:"scene-a",captureContextId:"other-round"};ui.assessment.refresh();
  assert.equal(ui.current().demo_width_source,"gis");
  assert.deepEqual(ids(),["road"]);
  // 신고가 없을 때의 시나리오 보기는 바뀌지 않는다.
  incident=false;saved={scenarioId:"scene-a"};ui.assessment.refresh();
  assert.equal(ui.current().demo_effective_verdict,"blocked");
  assert.doesNotMatch(ui.current().demo_reason,/이번 신고/);
  assert.deepEqual(ids(),["detour"]);
});

test("열린 도로 설명은 AI·차종 최신값으로 갱신하고 지도 제거 후에는 구독과 재계산을 멈춘다",async t=>{
  const ui=await setup(t,{width:4});ui.hover();
  const tip=document.querySelector("#tip");
  assert.match(tip.textContent,/4\.00 m/);assert.match(tip.textContent,/2\.500 m/);
  ui.photos.publish(2.6);await flush();
  assert.match(tip.textContent,/2\.60 m/);assert.match(tip.textContent,/폭 부족/);
  ui.select("narrow");await flush();
  assert.match(tip.textContent,/2\.000 m/);assert.match(tip.textContent,/폭 여유 주의/);
  ui.map.emit("remove");
  const before=ui.routeUpdates,source=structuredClone(ui.sources.get("seg").data);
  ui.photos.publish(4);ui.select("wide");ui.assessment.refresh();await flush();
  assert.equal(ui.routeUpdates,before);assert.deepEqual(ui.sources.get("seg").data,source);
  assert.equal(document.querySelector(".vehicle-assessment"),null);
  assert.equal(ui.photos.listenerCount,1,"지도 구독은 해제하고 별도 photoReview 구독만 남긴다");
  assert.deepEqual(ui.camera,[]);
});

test("지도 클릭과 팝업 위 이동은 도로 툴팁과 갱신 상태를 닫아 건물 상세를 가리지 않는다",async t=>{
  const ui=await setup(t,{width:4});ui.hover();
  const tip=document.querySelector("#tip");
  assert.equal(tip.style.display,"block");
  const originalText=tip.textContent;
  ui.map.emit("click");
  assert.equal(tip.style.display,"none");
  ui.photos.publish(2.6);await flush();
  assert.equal(tip.textContent,originalText,"클릭 뒤 닫힌 도로 툴팁의 실시간 갱신도 멈춘다");
  ui.hover();assert.equal(tip.style.display,"block");
  const popup=document.createElement("div");popup.className="maplibregl-popup";
  const content=document.createElement("div");popup.append(content);document.body.append(popup);
  ui.map.emit("mousemove",{features:ui.sources.get("seg").data.features,point:{x:50,y:60},
    originalEvent:{target:content}},"seg-l");
  assert.equal(tip.style.display,"none");
  ui.hover();assert.equal(tip.style.display,"block","다시 도로 위로 나오면 호버를 정상 재개한다");
});
