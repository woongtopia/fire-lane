/* 기본 진입점의 실제 연결만 실행한다. 지도·목록 내부 동작은 각 모듈의 회귀 검사에 둔다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
import vm from "node:vm";
import {createSharedPhotoWidths} from "../web/js/demo/shared-photo-widths.js";
import {ANALYSIS_DEFAULTS,apiFetch,mountPublicDataset,newBrowserId,readSession,SESSION_KEY} from "../web/js/api-client.js";
import {createCctvPhotoAccess} from "../web/js/ui/cctv-photo-access.js";
import {sharedResultTarget} from "../web/js/ui/photo-evidence.js";
import {createCapturePanel} from "../web/js/ui/capture-panel.js";
import {createVirtualCameras} from "../web/js/ui/virtual-cameras.js";
import {CAPTURE_INTERVAL_MS} from "../web/js/ui/destination-capture.js";
import {createCaptureExample} from "../web/js/ui/capture-example.js";
import {createIncidentFrameReview} from "../web/js/road-assessment/incident-frame-review.js";
import {createSharedManualJudgments} from "../web/js/shared-manual-judgments.js";
import {blockedIncidentRoads,createSharedIncident,incidentRoadColors} from "../web/js/shared-incident.js";
import {createSharedIncidentPanel} from "../web/js/ui/shared-incident-panel.js";
import {createSharedReviewQuestion} from "../web/js/ui/shared-review-question.js";
import {createPhotoReview} from "../web/js/demo/photo-review.js";
import {createManualJudgments} from "../web/js/demo/manual-judgments.js";
import {createCctvPhotoViewer} from "../web/js/ui/cctv-photos.js";
import {createRealDispatchAnalysis} from "../web/js/ui/real-dispatch-analysis.js";

const {JSDOM}=createRequire(import.meta.url)("jsdom");
globalThis.CONFIG=vm.runInNewContext(readFileSync(new URL("../web/config.js",import.meta.url),"utf8")+"\nCONFIG;");
const {createRealCctvSites}=await import("../web/js/layers/real-cctv-sites.js");
const {widthEdgePolicy,widthOriginalText,widthPassabilityText,describeRealPhotoOriginal}=await import("../web/js/road-assessment/width-policy.js");
const {onVehicleChange,setServerVehicleProfiles,registeredVehicleId,setVehicle}=await import("../web/js/ui/vehicle.js");
const SCENE_FINGERPRINT="a".repeat(64);
const settle=async()=>{for(let n=0;n<4;n++)await new Promise(resolve=>setImmediate(resolve));};
const fixtureScenarioList=fixture=>({items:[{scenario_id:fixture.scenario_id,name:"합성 저장 시나리오",
  scene_fingerprint:SCENE_FINGERPRINT}],next_cursor:null});
function fixtureSceneVersion(url){
  assert.equal(String(url),"http://localhost:8080/scene3d/integrated/scene-version.json");
  return Response.json({format:"firelane.scene3d-version",version:1,scene_fingerprint:SCENE_FINGERPRINT});
}

function captureHarness(){
  const calls={options:[],destinations:[],vehicles:0,connections:0,pauses:0,resumes:0,destroys:0,sources:[],ended:0,opened:[]};
  let exampleSource,state=null;
  const panel={
    updateDestination(point){calls.destinations.push(point);},refreshVehicle(){calls.vehicles++;},
    refreshConnection(){calls.connections++;},pause(){calls.pauses++;},resume(){calls.resumes++;},
    endSituation(){calls.ended++;},openSituation(options){calls.opened.push(options);},
    destroy(){calls.destroys++;},loadSource(photo){calls.sources.push(photo);return exampleSource;},getState:()=>state,
    scenarioId:()=>null,usesExample:()=>false,
  };
  return {calls,panel,create:options=>{calls.options.push(options);return panel;},
    setExampleSource:value=>{exampleSource=value;},setState:value=>{state=value;}};
}

// main.js의 import를 대신하되 창 소유권·출동 상태 전달은 호출 기록으로 검사한다.
const reviewStub=()=>({destroy(){},setIncident(){},setConnection(){},approvedRouteRoad(){return null;}});
// 경로 계산 대역도 목적지 주변에 안내할 실제 선분과 도로 ID를 전달한다.
function fixtureRoute({directions,destination:{lon,lat}}){
  const roads=[...new Set(directions.map(direction=>direction.road_segment_id))];
  return {ok:true,features:roads.map((seg_uid,i)=>({type:"Feature",properties:{seg_uid},
    geometry:{type:"LineString",coordinates:[[lon+(i-1)*0.0001,lat],[lon+i*0.0001,lat]]}}))};
}
function bindExampleToAutomaticExecutor(panel,fixture){
  const executorId=panel.element.querySelector('[data-capture="executor"]').value;
  assert.match(executorId,/^tab-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  assert.notEqual(executorId,fixture.executor_tab_id,"서버 모드는 고정 예시 ID 대신 새 촬영 탭 ID를 발급한다");
  // 서버 대역의 촬영 탭만 최초 연결한다. 이후 요청은 합성 전송기의 동일 ID 검사를 계속 거친다.
  fixture.executor_tab_id=executorId;
  return executorId;
}
function mainUiHarness(){
  const calls={created:0,destroyed:0,modes:[],situations:[],scopes:[]};
  let dispatch;
  const photoWindow={destroy(){calls.destroyed++;}};
  return {calls,photoWindow,clickDispatch(){assert.equal(typeof dispatch,"function");dispatch();},
    globals:{
      createIncidentFrameReview,createSharedManualJudgments,createSharedIncident,blockedIncidentRoads,incidentRoadColors,createSharedIncidentPanel,createSharedReviewQuestion,
      describeRealPhotoOriginal,
      createVirtualCameras(options){
        const cameras=createVirtualCameras(options);
        // 이 VM의 지도 대역은 출동·종료 사건만 구현한다. symbol 동작은 web_virtual_cameras에서 확인한다.
        return {...cameras,attachToMap(map){if(map.off)cameras.attachToMap(map);}};
      },CAPTURE_INTERVAL_MS,
      newBrowserId,setServerVehicleProfiles,onVehicleChange,registeredVehicleId,setVehicle,
      // real 출동의 등록 사진 자동 분석(#448)은 실제 모듈을 쓴다. 요청 내용은 web_real_dispatch_analysis가 검사한다.
      createRealDispatchAnalysis,
      // 팀 추가 CCTV 지점의 불러오기·표시는 web_real_cctv_sites가 검사한다. 이 VM에서는 추가 지점 없이 둔다.
      createRealCctvSites:()=>({setDataset:async()=>false}),
      createPhotoWindow(){calls.created++;return photoWindow;},
      // #459 탭 사이 통로는 이 VM에서 열지 않는다. 요청·수신은 web_cctv_photo_support의 #459 검사가 본다.
      createLiveView:()=>null,
      // 운전자 내비의 차량 위치 통로(CONNECT §5.5)도 이 VM에서 열지 않는다. 수신·표시는 web_vehicle_positions가 검사한다.
      createVehiclePositions:()=>null,attachVehiclePositions:()=>()=>{},
      setDispatchHandler(handler){dispatch=handler;},
      setDispatchMode(active){calls.modes.push(active);},
      setDispatchSituation(state){calls.situations.push(state);},
      setDispatchScope(center){calls.scopes.push(center ? [...center] : null);},
    }};
}

async function delayedTeamSites(t,{publicCameras=true}={}){
  // 지도 화면만 대역이다. main·팀 목록·촬영 패널·회차 모듈은 실제 구현을 연결한다.
  t.mock.timers.enable({apis:["setTimeout","Date"],now:Date.UTC(2026,10,23)});
  const dom=new JSDOM('<!doctype html><div id="od"></div>',{url:"http://localhost:8080/index.html"});
  const data=JSON.parse(readFileSync(new URL("../web/data/capture-request-example.json",import.meta.url),"utf8"));
  const teamId="CCTV-b2353ec753b15bbb98ab7609644b2641",baseIds=[...new Set(data.directions.map(row=>row.camera_id))];
  data.directions.push({...data.directions[0],camera_id:teamId,direction_id:"example-team-north",obstacle_target:false});
  const site=id=>({type:"Feature",properties:{cctv_site_id:id},
    geometry:{type:"Point",coordinates:[data.destination.lon,data.destination.lat]}});
  const base={type:"FeatureCollection",features:publicCameras ? baseIds.map(site) : []};
  const mapEvents=new Map(),state={DATA:{},map:{on:(name,fn)=>mapEvents.set(name,fn)}};
  let finishSites,fetches=0,panel,endpoints,dataset="simulation";
  const waiting=new Promise(resolve=>{finishSites=resolve;}),requests=[],warnings=[];
  const sites=createRealCctvSites({state,config:{markers:[]},fetcher:()=>{fetches++;return waiting;},
    warn:message=>warnings.push(message)});
  const api=createCaptureExample(data);
  const request=(path,options={})=>{
    requests.push({path,...options});
    return path==="/scenarios" ? fixtureScenarioList(data) : api.request(path,options);
  };
  const store=createSharedPhotoWidths({base:{get:()=>({connection:"online",source:"snapshot",road:null}),
    subscribe:()=>()=>{},start:async()=>{},stop(){}},request});
  const photos={ready:Promise.resolve(),onMarkerClick(){},attachToMap(){},getCatalog:()=>({groups:[]}),
    subscribeCatalog:()=>()=>{},refreshSharedPhotos(){},setCaptureScope(){},replaceCapturePhotos(){return true;}};
  t.after(()=>{mapEvents.get("remove")?.();store.stop();dom.window.close();});
  const source=readFileSync(new URL("../web/js/main.js",import.meta.url),"utf8").replace(/^import .+;\r?$/gm,"");
  await vm.runInNewContext(`(async()=>{\n${source}\n})()`,{
    ...mainUiHarness().globals,S:state,CONFIG:{markers:[]},getCctvIconUrl:()=>"",document:dom.window.document,
    window:{addEventListener(){},removeEventListener(){}},
    maplibregl:{LngLat:class {distanceTo(){return 1;}}},
    createRealCctvSites:()=>sites,roadWidths:store,stopRoadWidthsOnPageHide(){},
    cctvPhotoAccess:{connection:async()=>({mode:"shared",dataset,serverSession:true}),cancelAnalyses(){}},
    createPhotoReview:reviewStub,createCctvPhotoSupport:()=>photos,
    startMap:async options=>{
      await settle();
      assert.equal(panel,undefined,"공공 대장 준비 전에는 촬영 패널을 만들지 않는다");
      assert.equal(fetches,0,"팀 목록 검사도 준비된 공공 대장을 기준으로 한다");
      state.DATA.cctv=base;return options.initOD();
    },initOD:options=>{endpoints=options.onEndpointsChange;return {getRoute:()=>fixtureRoute(data)};},
    initPanelResize(){},initPanelCollapse(){},
    createCapturePanel:options=>(panel=createCapturePanel({...options,request,fetchImpl:fixtureSceneVersion,
      createExecutor:()=>({ensure(){},reset(){},destroy(){}})})),
  });
  await settle();bindExampleToAutomaticExecutor(panel,data);
  const scenario=panel.element.querySelector('[data-capture="scenario"]');
  scenario.value=data.scenario_id;scenario.dispatchEvent(new dom.window.Event("change"));
  endpoints({from:{c:[data.destination.lon-0.001,data.destination.lat]},to:{c:[data.destination.lon,data.destination.lat]}});
  await settle();
  return {panel,requests,warnings,baseIds,teamId,state,fetches:()=>fetches,
    posts:()=>requests.filter(call=>call.method==="POST" && call.path==="/capture-requests"),
    resolve:async(ok=true)=>{finishSites({ok,status:ok ? 200 : 503,json:async()=>({type:"FeatureCollection",features:[site(teamId)]})});await settle();},
    real:async()=>{dataset="real";await panel.refreshConnection();await settle();}};
}

for(const publicCameras of [true,false])test(`팀 목록이 늦어도 첫 자동촬영에 팀 CCTV를 포함한다(공공 대상 ${publicCameras ? "있음" : "없음"})`,async t=>{
  const f=await delayedTeamSites(t,{publicCameras});
  assert.equal(f.posts().length,0,"팀 목록이 준비되기 전에 불완전한 대상 목록을 고정하지 않는다");
  await f.resolve();
  assert.equal(f.posts().length,1);
  assert.deepEqual(f.posts()[0].body.camera_ids,[...(publicCameras ? f.baseIds : []),f.teamId].sort());
  const requestId=f.panel.getState().requestId;
  await f.panel.refreshVehicle();await settle();
  assert.equal(f.posts().length,1,"같은 설정 재알림은 진행 중 회차를 중복 접수하지 않는다");
  assert.equal(f.panel.getState().requestId,requestId);
  assert.equal(f.requests.filter(call=>call.method==="PUT").length,0,"준비 완료가 진행 중 회차를 취소하지 않는다");
  assert.equal(f.fetches(),1);
});

for(const action of ["real","pause","end","destroy"])test(`팀 목록 대기 중 ${action} 이후 늦은 목록은 촬영을 시작하지 않는다`,async t=>{
  const f=await delayedTeamSites(t);
  assert.equal(f.posts().length,0);
  if(action==="real")await f.real();
  else if(action==="pause")f.panel.pause();
  else if(action==="end")await f.panel.endSituation();
  else f.panel.destroy();
  await f.resolve();
  assert.equal(f.posts().length,0);
  if(action==="pause" || action==="end"){
    if(action==="pause")await f.panel.resume();else await f.panel.openSituation();
    await settle();
    assert.equal(f.posts().length,1);
    assert.ok(f.posts()[0].body.camera_ids.includes(f.teamId));
  }
});

test("팀 목록 읽기 실패는 공공 CCTV로 한 번만 촬영하며 반복 갱신에도 중복 요청하지 않는다",async t=>{
  const f=await delayedTeamSites(t);
  assert.equal(f.posts().length,0);
  await f.resolve(false);
  assert.equal(f.warnings.length,1);
  assert.equal(f.posts().length,1);
  assert.deepEqual(f.posts()[0].body.camera_ids,[...f.baseIds].sort());
  await f.panel.refreshVehicle();await settle();
  assert.equal(f.posts().length,1);assert.equal(f.fetches(),1);
});

test("#421 기본 GIS는 출동 전 선택한 시나리오의 카메라를 사진창·도로 판정에 전달하고 real 전환 시 해제한다",async t=>{
  const source=readFileSync(new URL("../web/js/main.js",import.meta.url),"utf8").replace(/^import .+;\r?$/gm,"");
  const dom=new JSDOM('<div id="od"></div>',{url:"http://localhost/index.html"});
  t.after(()=>dom.window.close());
  const states=[],roads=[],opened=[],staticSites=[{properties:{cctv_site_id:"gis-1"}}];
  let selected="scenario-one",panel,pick;
  const camera={camera_id:"virtual-cctv-session-1",display_number:1,display_name:"가상 CCTV 1",longitude:127,latitude:35,
    heading_deg:90,road_segment_id:"road",created_at:"2026-11-07T00:00:00Z"};
  const globals=mainUiHarness().globals;
  const settle=()=>new Promise(resolve=>setImmediate(resolve));
  await vm.runInNewContext(`(async()=>{\n${source}\n})()`,{...globals,window:dom.window,document:dom.window.document,
    S:{map:{on(){}},DATA:{cctv:{features:staticSites}}},CONFIG:{markers:[]},createPhotoReview:reviewStub,
    cctvPhotoAccess:{readWidths:async path=>({items:[{...camera,scenario_id:path.split("/")[2]}],next_cursor:null})},
    createVirtualCameras(options){pick=options.onPick;return globals.createVirtualCameras(options);},
    createCctvPhotoSupport:()=>({ready:Promise.resolve(),attachToMap(){},subscribeCatalog:()=>()=>{},getCatalog:()=>({groups:[]}),
      setVirtualCameraScenario:state=>states.push(state),openVirtualCamera:c=>opened.push(c)}),
    roadWidths:{subscribe:()=>()=>{},start(){},setVirtualCameraScope:value=>roads.push(value)},getCctvIconUrl:()=>"",
    initPanelResize(){},initPanelCollapse(){},startMap:async()=>{},
    createCapturePanel:options=>{panel=options;return {scenarioId:()=>selected,usesExample:()=>false};}});
  panel.onConnection({mode:"shared",dataset:"simulation",serverSession:true});
  await settle();
  assert.equal(states.at(-1).items[0].scenario_id,"scenario-one");
  assert.equal(roads.at(-1).cameras[0].road_segment_id,"road");
  pick(states.at(-1).items[0]);assert.equal(opened[0].camera_id,camera.camera_id);
  assert.equal(panel.getCctvs(),staticSites,"저장 카메라를 등록 GCTV 촬영 요청에 넣지 않는다");
  selected="scenario-two";panel.onScenarioChange({user:true});await settle();
  assert.equal(roads.at(-1).scenarioId,"scenario-two");
  panel.onConnection({mode:"shared",dataset:"real",serverSession:true});await settle();
  assert.equal(roads.at(-1),null);assert.equal(states.at(-1).items.length,0);
});

for(const dataset of ["real","simulation"])test(dataset==="real"
  ? "기본 GIS에서 공용 링크를 열면 저장된 출발지·도착지·차량과 승인 도로를 조회하고 촬영 관찰자로 연결한다"
  : "simulation 공유 신고보다 시나리오 목록이 먼저 도착해도 링크와 저장된 시나리오·신고 위치를 복원한다",async t=>{
  const id="65707768-01c3-4d63-b3f3-55c7877be04f";
  const dom=new JSDOM('<div id="veh"></div><div id="od"></div><section id="shared-incident"></section>',
    {url:`http://localhost:8080/index.html?incident=${id}&incidentDataset=${dataset}`});
  const vehicle={id:"registered-truck",name:"테스트 차량",input_width_m:2.5};
  const snapshot={incident_id:id,dataset,origin:[126.91,35.15],destination:[126.92,35.15],
    origin_name:"소방서",destination_name:"신고 지점",vehicle_profile_id:vehicle.id,scenario_id:dataset==="simulation" ? "saved-scene" : null,latest_capture:null,
    judgments:[{judgment_id:"confirmed",road_segment_id:"road-A",vehicle_profile_id:vehicle.id,photo_id:"registered-photo",
      photo_version:1,version:1,status:"active",decision:"passable",reason:"관제자 확인",was_blocked:true,updated_at:"2026-11-06T08:00:00Z"}]};
  const paths=[],points=[],events=new Map(),ui=mainUiHarness();
  let deliverIncident;
  const delayedIncident=new Promise(resolve=>{deliverIncident=resolve;});
  const S={vehicle:{id:"pump-js",width:2.41},DATA:{segRaw:[]},map:{on:(name,fn)=>events.set(name,fn)}};
  const readWidths=async(path,{method="GET"}={})=>{
    paths.push([method,path]);
    if(path==="/catalog")return {dataset_id:dataset,vehicle_profiles:[vehicle],analysis_configs:[{id:"config-1"}]};
    if(path===`/incidents/${id}`)return dataset==="simulation" ? delayedIncident : snapshot;
    if(path==="/scenarios")return {items:[{scenario_id:"newest-scene",name:"최신",scene_fingerprint:SCENE_FINGERPRINT},
      {scenario_id:"saved-scene",name:"원래 신고",scene_fingerprint:SCENE_FINGERPRINT}],next_cursor:null};
    if(path==="/scenarios/saved-scene/virtual-cameras")return {items:[],next_cursor:null};
    throw Error(`예상하지 않은 요청 ${path}`);
  };
  let od,review,panel,captureOptions;
  const source=readFileSync(new URL("../web/js/main.js",import.meta.url),"utf8").replace(/^import .+;\r?$/gm,"");
  t.after(()=>{events.get("remove")?.();dom.window.close();});
  await vm.runInNewContext(`(async()=>{\n${source}\n})()`,{
    ...ui.globals,S,document:dom.window.document,window:dom.window,CONFIG:{markers:[]},AbortSignal,getCctvIconUrl:()=>"",
    cctvPhotoAccess:{readWidths,connection:async()=>({mode:"shared",dataset,serverSession:true})},
    roadWidths:{get:()=>({connection:"online"}),subscribe:()=>()=>{},start(){},stop(){},setCaptureScope(){}},stopRoadWidthsOnPageHide(){},
    registeredVehicleId:v=>v?.id===vehicle.id ? v.id : null,
    setServerVehicleProfiles:profiles=>assert.equal(profiles[0].id,vehicle.id),
    setVehicle:v=>{assert.equal(v,vehicle.id);S.vehicle={id:v,label:vehicle.name,width:vehicle.input_width_m,widthSource:"catalog"};
      review.setVehicle({...S.vehicle,required:2.8});},
    createPhotoReview:options=>(review=createPhotoReview({...options,store:createManualJudgments({storage:dom.window.sessionStorage})})),
    createCctvPhotoSupport:()=>({ready:Promise.resolve(),attachToMap(){},getCatalog:()=>({groups:[]}),
      subscribeCatalog:()=>()=>{},refreshSharedPhotos(){},setCaptureScope(){}}),
    startMap:async options=>options.initOD(),initOD:options=>{od=options;
      return {restoreEndpoints(from,to){points.push([from,to]);options.onEndpointsChange({from,to});}};},
    initPanelResize(){},initPanelCollapse(){},createCapturePanel:options=>{
      captureOptions=options;panel=createCapturePanel({...options,request:readWidths,fetchImpl:fixtureSceneVersion});
      return panel;
    },
  });
  await new Promise(resolve=>setImmediate(resolve));
  if(dataset==="simulation"){
    assert.equal(paths.filter(([,path])=>path===`/incidents/${id}`).length,1);
    assert.ok(paths.some(([,path])=>path==="/scenarios"));
    assert.equal(new URL(dom.window.location.href).searchParams.get("incident"),id,"시나리오 목록 응답이 진행 중인 신고 복원을 취소하면 안 된다");
    assert.equal(panel.scenarioId(),null,"신고를 받기 전에 다른 시나리오를 임시로 선택하지 않는다");
    deliverIncident(snapshot);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(paths.map(([,path])=>path).filter(path=>path.endsWith("/virtual-cameras")),["/scenarios/saved-scene/virtual-cameras"]);
  }
  assert.deepEqual(points.map(p=>p.map(e=>[...e.c])),[[snapshot.origin,snapshot.destination]]);
  assert.equal(paths.every(([method])=>method==="GET"),true,"다른 화면에서 연 링크는 새 신고·촬영을 만들지 않는다");
  assert.equal(captureOptions.getIncidentId(),id);assert.equal(captureOptions.isIncidentObserver(),true);
  assert.equal(panel.scenarioId(),snapshot.scenario_id);
  assert.equal(od.routeOptions().reviewedRoad.judgmentId,"confirmed");
  assert.equal(dom.window.document.querySelector("#shared-incident [data-copy],[data-review]"),null);
  assert.equal(dom.window.document.querySelector("#shared-incident").hidden,true,
    "신고 복원과 판단 반영은 유지하면서 공용 신고 구역은 표시하지 않는다");
});

test("#462 GIS는 현재 신고의 확정 판정을 OD에 전달하고 그 경로의 렌더가 끝날 때까지 기다린다",async t=>{
  const source=readFileSync(new URL("../web/js/main.js",import.meta.url),"utf8").replace(/^import .+;\r?$/gm,"");
  const dom=new JSDOM('<div id="od"></div><section id="shared-incident"></section>',{url:"http://localhost/"});
  t.after(()=>dom.window.close());
  const round={incident_id:"test-incident",context_id:"ctx",capture_request_id:"round-1",version:3};
  const vehicle={id:"test-truck"};
  const evidence={incident_id:round.incident_id,vehicle_profile_id:vehicle.id,dataset:"simulation",
    latest_capture:round,confirmed_roads:[{road_segment_id:"road-a",color:"red"}]};
  const capture=captureHarness(),ui=mainUiHarness(),signal=new AbortController().signal;
  const fresh=Promise.withResolvers(),paint=Promise.withResolvers(),drawing=Promise.withResolvers();
  let snapshot=null,bind,routeOptions;
  const store={state:()=>({binding:{id:round.incident_id},snapshot}),
    async refreshForRound(value,receivedSignal){
      assert.equal(value,round);assert.equal(receivedSignal,signal);
      snapshot=await fresh.promise;return snapshot;
    }};
  await vm.runInNewContext(`(async()=>{\n${source}\n})()`,{
    ...ui.globals,window:dom.window,document:dom.window.document,CONFIG:{markers:[]},
    S:{vehicle,map:{on(){}},DATA:{segRaw:[]}},registeredVehicleId:v=>v.id,getCctvIconUrl:()=>"",
    cctvPhotoAccess:{},createSharedIncident:()=>store,createCapturePanel:capture.create,
    createSharedIncidentPanel:options=>{bind=options.onBound;return {sync(){},restoreDataset:()=>null,boundId:()=>round.incident_id};},
    createSharedReviewQuestion:()=>({close(){}}),createPhotoReview:()=>({...reviewStub(),pendingRechecks:()=>[],routeJudgmentIds:()=>[]}),
    createCctvPhotoSupport:()=>({ready:Promise.resolve(),attachToMap(){},subscribeCatalog:()=>()=>{},getCatalog:()=>({groups:[]})}),
    roadWidths:{start(){},subscribe:()=>()=>{}},initPanelResize(){},initPanelCollapse(){},
    startMap:async options=>options.initOD(),initOD:options=>{routeOptions=options.routeOptions;
      return {waitForRoundRender(value,receivedSignal){
        assert.equal(value,routeOptions().incidentEvidence);assert.equal(receivedSignal,signal);
        drawing.resolve();return paint.promise;
      }};
    },
  });
  const [panel]=capture.calls.options;
  panel.onConnection({mode:"shared",dataset:"simulation",serverSession:true});
  bind(round.incident_id);
  let done=false;
  const display=panel.refreshRoundRoute(round,{signal}).then(()=>{done=true;});
  assert.equal(routeOptions().incidentEvidence,null);
  fresh.resolve(evidence);
  await Promise.race([drawing.promise,display]);
  assert.equal(routeOptions().incidentEvidence,evidence);
  assert.equal(done,false,"도로 확정색만 받은 시점에 표시 완료로 처리하면 안 된다");
  paint.resolve();await display;
  assert.equal(done,true);
});

test("#401 기본 진입점의 simulation 사진 설명은 도면 비교·분석 대기·현재 AI의 출처와 판정을 함께 갱신한다",async t=>{
  const source=readFileSync(new URL("../web/js/main.js",import.meta.url),"utf8").replace(/^import .+;\r?$/gm,"");
  const dom=new JSDOM('<!doctype html><body></body>',{url:"http://localhost:8000/index.html"});
  const previousDocument=globalThis.document;globalThis.document=dom.window.document;
  const vehicle={id:ANALYSIS_DEFAULTS.vehicleProfileId,name:"합성 시험 차량",input_width_m:2.5};
  const feature={type:"Feature",geometry:{type:"LineString",coordinates:[[127,37],[127.001,37]]},
    properties:{seg_uid:"r1",width_min_m:4,verdict:"clear",length_m:10}};
  const photo={shared:true,dataset:"simulation",siteId:"camera-1",photoId:"photo-1",roadId:"r1",version:1,
    url:"./synthetic-caption.jpg",label:"합성 검사용 사진"};
  const groups=[{siteId:photo.siteId,label:"합성 CCTV",photos:[photo]}],road={status:"ready",roadId:"r1"};
  let published={road_segment_id:"r1",vehicle_profile_id:vehicle.id,version:1,observation_state:"missing",
    analysis_result_id:null,ai_color:null,raw_free_width_m:null,free_width_m:null};
  const store=createSharedPhotoWidths({base:{get:()=>({}),subscribe:()=>()=>{},start(){},stop(){}},
    schedule:()=>1,cancel(){},request:async path=>path==="/catalog"
      ? {dataset_id:"simulation",vehicle_profiles:[vehicle]} : {items:[published],next_cursor:null}});
  let review,viewer;
  t.after(()=>{viewer?.destroy();review?.destroy();store.stop();dom.window.close();
    if(previousDocument===undefined)delete globalThis.document;else globalThis.document=previousDocument;});
  await vm.runInNewContext(`(async()=>{\n${source}\n})()`,{
    ...mainUiHarness().globals,S:{DATA:{segRaw:[feature]},map:{on(){}}},CONFIG:{markers:[]},getCctvIconUrl:()=>"",
    window:dom.window,document:dom.window.document,roadWidths:store,stopRoadWidthsOnPageHide(){},cctvPhotoAccess:{},
    widthEdgePolicy,widthOriginalText,widthPassabilityText,
    createPhotoReview(options){
      review=createPhotoReview({...options,store:createManualJudgments({storage:dom.window.sessionStorage}),
        pageUrl:()=>dom.window.location.href,fetchImpl:async()=>new Response(new Uint8Array([1,2,3])),
        digest:async()=>"a".repeat(64)});
      review.setPhotos(groups);review.setRoadLinks([{photo_url:photo.url,road_id:"r1"}]);
      review.setVehicle({id:vehicle.id,label:vehicle.name,width:2.5,required:2.8});return review;
    },
    createCctvPhotoSupport(options){
      viewer=createCctvPhotoViewer({groups,analysis:options.analysis,review:options.review,getPhotoRoad:()=>road});
      viewer.init();
      return {ready:Promise.resolve(),onMarkerClick(){},attachToMap(){},getCatalog:()=>({groups}),subscribeCatalog:()=>()=>{}};
    },
    startMap:async()=>{},initPanelResize(){},initPanelCollapse(){},createCapturePanel:captureHarness().create,
  });
  const settle=()=>new Promise(resolve=>setImmediate(resolve));await settle();
  assert.equal(viewer.open({spec:{id:"m-cctv"},properties:{cctv_site_id:photo.siteId}}),true);await settle();
  const caption=dom.window.document.querySelector(".photo-evidence-caption");
  assert.equal(caption.hidden,false);
  assert.equal(caption.textContent,"도면 폭 비교 · 통행 가능");assert.equal(caption.dataset.verdict,"clear");
  assert.equal(review.getState(photo,road).originalSource,"gis","main의 출처를 실제 review가 사진창까지 전달한다");
  for(const status of ["queued","running","failed"]){
    store.noteAnalysis({photo,analysis:{status}});await settle();
    assert.equal(caption.textContent,"AI 폭 판정 · 미상",`${status}를 도면 통행 가능으로 표시하지 않는다`);
    assert.equal(caption.dataset.verdict,"unknown");
  }
  const scope={contextId:"context-1",requestId:"capture-1",dataset:"simulation",vehicleProfileId:vehicle.id,
    configId:ANALYSIS_DEFAULTS.configId};
  store.setCaptureScope(scope);
  store.setCaptureEvidence({...scope,version:1,entries:[{verified:true,photo,
    item:{camera_id:photo.siteId,direction_id:"east",road_segment_id:"r1",client_run_id:"run-1",
      analysis_status:"succeeded",photo_id:photo.photoId,analysis_photo_id:null,job_id:"job-1",analysis_result_id:"current-ai"},
    analysis:{job_id:"job-1",photo_id:photo.photoId,status:"succeeded",result:{analysis_result_id:"current-ai",
      publication_status:"published",road_segment_id:"r1",vehicle_profile_id:vehicle.id,config_id:scope.configId}},
  }]});await settle();
  assert.equal(caption.textContent,"AI 폭 판정 · 미상","게시 결과가 확인되기 전에는 성공한 작업만으로 색을 복원하지 않는다");
  published={...published,version:2,observation_state:"current",analysis_result_id:"current-ai",ai_color:"red",
    raw_free_width_m:2.6,free_width_m:2.3};
  await store.refreshShared();await settle();
  assert.equal(caption.textContent,"AI 폭 판정 · 통행 불가");assert.equal(caption.dataset.verdict,"blocked");
  assert.equal(review.getState(photo,road).originalSource,"shared");
  assert.equal(dom.window.document.querySelector(".photo-evidence-caption"),caption,"같은 열린 사진창을 구독 알림으로 갱신한다");
  assert.equal(feature.properties.width_min_m,4);assert.equal(feature.properties.verdict,"clear","원본 도면 판정은 보존한다");
});

test("#519 실제 main의 real 사진창은 선택 사진의 근거만 표시하고 실패 사진의 판단 버튼을 유지한다",async t=>{
  const source=readFileSync(new URL("../web/js/main.js",import.meta.url),"utf8").replace(/^import .+;\r?$/gm,"");
  const dom=new JSDOM('<!doctype html><body></body>',{url:"http://localhost:8000/index.html"});
  const previousDocument=globalThis.document;globalThis.document=dom.window.document;
  const vehicle={id:ANALYSIS_DEFAULTS.vehicleProfileId,name:"합성 시험 차량",input_width_m:2.5};
  const feature={type:"Feature",geometry:{type:"LineString",coordinates:[[127,37],[127.001,37]]},
    properties:{seg_uid:"r1",width_min_m:5,verdict:"clear",length_m:10}};
  const incidentId="3adbd430-d917-4996-883f-b5b287292e59";
  const observed={camera_id:"camera-1",road_segment_id:"r1",direction_id:"north",photo_id:"photo-1",photo_version:1,
    analysis_result_id:null,ai_color:null,free_width_m:null};
  const snapshot={incident_id:incidentId,dataset:"real",vehicle_profile_id:vehicle.id,scenario_id:null,
    origin:[127,37],destination:[127.001,37],judgments:[],direction_observations:[observed],confirmed_roads:[]};
  const success={status:"succeeded",photo_id:"photo-1",version:1,is_current:true,
    result:{status:"succeeded",analysis_result_id:"own-result",road_segment_id:"r1",vehicle_profile_id:vehicle.id,
      vehicle_width_state:"confirmed",vehicle_width_m:2.5,passage_deduction_state:"applied",passage_deduction_m:0.3,
      raw_free_width_m:1.3,free_width_m:1,color:"red"}};
  const photo={shared:true,dataset:"real",siteId:"camera-1",photoId:"photo-1",roadId:"r1",version:1,
    url:"./synthetic-selected.jpg",label:"합성 선택 사진",analysis:{...success,
      result:{...success.result,analysis_result_id:"cached-old-result",raw_free_width_m:4,free_width_m:3.7,color:"green"}}};
  const groups=[{siteId:photo.siteId,label:"합성 CCTV",photos:[photo]}],road={status:"ready",roadId:"r1"};
  const raw={photo_id:photo.photoId,version:1,road_segment_id:"r1",camera_id:photo.siteId,source_kind:"field_photo"};
  let published={road_segment_id:"r1",vehicle_profile_id:vehicle.id,version:1,observation_state:"current",
    analysis_result_id:"other-photo-result",ai_color:"green",raw_free_width_m:4,free_width_m:3.7};
  const writes=[];
  const request=async (path,options={})=>{
    if(path==="/catalog")return {dataset_id:"real",vehicle_profiles:[vehicle]};
    if(path==="/roads/status")return {items:[{...published}],next_cursor:null};
    if(path==="/photos/photo-1")return structuredClone(raw);
    if(path===`/incidents/${incidentId}`)return structuredClone(snapshot);
    if(path===`/incidents/${incidentId}/judgments`){
      assert.equal(options.method,"POST");writes.push(structuredClone(options.body));
      return {...options.body,judgment_id:`saved-${writes.length}`,status:"active",version:options.body.expected_version+1,
        created_at:"2026-11-24T08:00:00Z",updated_at:"2026-11-24T08:00:00Z"};
    }
    throw new Error(`예상하지 않은 요청 ${path}`);
  };
  const dispatch=createSharedIncident({request});await dispatch.open(incidentId,"real");
  const store=createSharedPhotoWidths({base:{get:()=>({}),subscribe:()=>()=>{},start(){},stop(){}},
    schedule:()=>1,cancel(){},request});
  let review,viewer;
  t.after(()=>{viewer?.destroy();review?.destroy();store.stop();dispatch.reset();dom.window.close();
    if(previousDocument===undefined)delete globalThis.document;else globalThis.document=previousDocument;});
  await vm.runInNewContext(`(async()=>{\n${source}\n})()`,{
    ...mainUiHarness().globals,S:{DATA:{segRaw:[feature]},map:{on(){}}},CONFIG:{markers:[]},getCctvIconUrl:()=>"",
    window:dom.window,document:dom.window.document,roadWidths:store,stopRoadWidthsOnPageHide(){},
    cctvPhotoAccess:{readWidths:request},widthEdgePolicy,widthOriginalText,widthPassabilityText,
    createSharedIncident:()=>dispatch,
    createSharedIncidentPanel:()=>({sync(){},hasPendingLink:()=>false}),
    createPhotoReview(options){
      review=createPhotoReview({...options,store:createManualJudgments({storage:dom.window.sessionStorage}),
        pageUrl:()=>dom.window.location.href,fetchImpl:async()=>new Response(new Uint8Array([1,2,3])),digest:async()=>"a".repeat(64)});
      review.setPhotos(groups);review.setRoadLinks([{photo_url:photo.url,road_id:"r1"}]);
      review.setVehicle({id:vehicle.id,label:vehicle.name,width:2.5,required:2.8});
      review.setConnection({mode:"shared",dataset:"real"});review.setIncident(incidentId);return review;
    },
    createCctvPhotoSupport(options){
      viewer=createCctvPhotoViewer({groups,analysis:options.analysis,review:options.review,getPhotoRoad:()=>road});viewer.init();
      return {ready:Promise.resolve(),onMarkerClick(){},attachToMap(){},getCatalog:()=>({groups}),subscribeCatalog:()=>()=>{}};
    },startMap:async()=>{},initPanelResize(){},initPanelCollapse(){},createCapturePanel:captureHarness().create,
  });
  const settle=async()=>{for(let n=0;n<3;n++)await new Promise(resolve=>setImmediate(resolve));};
  await settle();
  assert.equal(viewer.open({spec:{id:"m-cctv"},properties:{cctv_site_id:photo.siteId}}),true);
  dom.window.document.querySelector(".cctv-photo-image").dispatchEvent(new dom.window.Event("load"));await settle();
  const width=dom.window.document.querySelector(".cctv-photo-fact-width");
  const facts=dom.window.document.querySelector(".cctv-photo-fact-status");
  const decisions=dom.window.document.querySelector(".cctv-photo-review-decisions");
  const state=review.getState(photo,road);
  assert.equal(state.enabled,true,"정확한 최신 방향의 실패 사진은 관제자가 판단할 수 있다");
  assert.equal(state.originalWidthM,null,"같은 도로의 다른 성공 사진 4m를 선택한 실패 사진에 표시하지 않는다");
  assert.equal(state.originalVerdict,"unknown");assert.equal(state.originalReason,"width_unavailable");
  assert.equal(width.textContent,"미산출");assert.equal(facts.dataset.verdict,"unknown");
  assert.equal(decisions.disabled,false,"폭 미산출과 사람의 판단 가능 여부를 구분한다");

  photo.analysis={status:"failed",photo_id:photo.photoId,version:1,
    result:{road_segment_id:"r1",reason_code:"width_unavailable"}};
  review.setPhotos(groups);await settle();
  assert.equal(review.getState(photo,road).originalWidthM,null);
  assert.equal(review.getState(photo,road).enabled,true);

  photo.analysis=structuredClone(success);
  snapshot.direction_observations=[{...observed,analysis_result_id:"own-result",ai_color:"red",free_width_m:1}];
  snapshot.confirmed_roads=[{road_segment_id:"r1",color:"red"}];
  await dispatch.refresh();await settle();
  assert.equal(review.getState(photo,road).originalWidthM,1.3,"성공한 선택 사진의 차감 전 폭을 표시한다");
  assert.equal(width.textContent,"1.30 m");assert.equal(facts.dataset.verdict,"blocked");
  assert.equal(store.get("r1").road.road_status.raw_free_width_m,4,"도로 대표값과 사진의 측정값을 별도로 유지한다");
  raw.version=2;published.version++;
  await store.refreshShared();await settle();
  const replaced=review.getState(photo,road);
  assert.equal(replaced.originalWidthM,null,"서버 사진이 교체되면 선택 사진의 과거 성공 폭도 표시하지 않는다");
  assert.equal(replaced.originalVerdict,"unknown");assert.equal(replaced.enabled,false);
  assert.equal(width.textContent,"미산출");assert.equal(facts.dataset.verdict,"unknown");
  assert.equal(decisions.disabled,true,"최신 서버 사진과 버전이 다르면 판단도 막는다");
  raw.version=1;published.version++;
  await store.refreshShared();await settle();
  assert.equal(review.getState(photo,road).originalWidthM,1.3);
  assert.equal(review.getState(photo,road).enabled,true);
  for(const patch of [{photo_id:"other-photo"},{version:2},{is_current:false},{status:"running"},
    {result:{...success.result,analysis_result_id:"wrong-result"}},
    {result:{...success.result,road_segment_id:"other-road"}},
    {result:{...success.result,vehicle_profile_id:"other-vehicle"}}]){
    photo.analysis={...success,...patch};
    const invalid=review.getState(photo,road);
    assert.equal(invalid.originalWidthM,null,JSON.stringify(patch));assert.equal(invalid.originalVerdict,"unknown");
  }
  photo.analysis={...success};delete photo.analysis.version;
  assert.equal(review.getState(photo,road).originalWidthM,1.3,"버전을 생략하는 현재 작업 응답은 같은 사진 근거로 허용한다");

  delete photo.analysis;snapshot.direction_observations=[];
  raw.published_analysis={photo_id:photo.photoId,photo_version:1,road_segment_id:"r1",vehicle_profile_id:vehicle.id,
    analysis_result_id:"cold-result"};
  published={...published,version:published.version+1,analysis_result_id:"cold-result",ai_color:"red",raw_free_width_m:2.6,free_width_m:2.3};
  await dispatch.refresh();await store.refreshShared();review.getState(photo,road);await settle();
  assert.equal(review.getState(photo,road).originalWidthM,2.6,"새 탭도 서버가 증명한 동일 사진·버전의 게시 근거를 표시한다");
  assert.equal(review.getState(photo,road).enabled,true);
  assert.equal(width.textContent,"2.60 m");

  // 방향 관측 유무와 관계없이 같은 사진의 재분석 표시·UI 저장이 최신 서버 근거를 함께 쓴다.
  for(const hasDirection of [false,true])await t.test(`재분석된 사진의 방향 관측 ${hasDirection ? "있음" : "없음"}`,async()=>{
    photo.analysis={...success,result:{...success.result,analysis_result_id:"cached-old-result",
      raw_free_width_m:4,free_width_m:3.7,color:"green"}};
    raw.published_analysis={...raw.published_analysis,analysis_result_id:"latest-result"};
    published={...published,version:published.version+1,analysis_result_id:"latest-result",
      ai_color:"red",raw_free_width_m:1.3,free_width_m:1};
    snapshot.direction_observations=hasDirection ? [{...observed,analysis_result_id:"latest-result",ai_color:"red",free_width_m:1}] : [];
    await dispatch.refresh();await store.refreshShared();review.setPhotos(groups);review.getState(photo,road);await settle();
    const displayed={state:review.getState(photo,road),width:width.textContent,verdict:facts.dataset.verdict,status:facts.textContent};
    assert.equal(displayed.state.enabled,true);assert.equal(decisions.disabled,false);
    const before=writes.length,decision=hasDirection ? "impassable" : "passable";
    decisions.querySelector(`input[value="${decision}"]`).click();await settle();
    assert.equal(writes.length,before+1,"실제 사진창의 판단 버튼이 공용 신고 저장을 호출한다");
    const saved=writes.at(-1);
    assert.equal(saved.based_on_analysis_result_id,"latest-result");assert.equal(saved.decision,decision);
    assert.equal(saved.expected_status_version,published.version);
    assert.equal(saved.photo_id,photo.photoId);assert.equal(saved.photo_version,photo.version);
    assert.equal(saved.direction_id,hasDirection ? "north" : null);
    assert.equal(displayed.state.originalWidthM,1.3,"저장 근거와 같은 최신 서버 결과를 캐시 성공 폭보다 우선한다");
    assert.equal(displayed.state.originalVerdict,"blocked");
    assert.equal(displayed.width,"1.30 m");assert.equal(displayed.verdict,"blocked");assert.match(displayed.status,/통행 불가/);
    assert.equal(photo.analysis.result.raw_free_width_m,4,"표시 선택으로 기존 캐시 원본을 고치지 않는다");
  });

  for(const [label,direction,resultId] of [
    ["최신 방향 분석 실패",observed,"latest-result"],
    ["최신 방향과 게시 결과 불일치",{...observed,analysis_result_id:"direction-result",ai_color:"red",free_width_m:1},"other-result"],
    ["같은 결과의 방향 색 불일치",{...observed,analysis_result_id:"latest-result",ai_color:"green",free_width_m:1},"latest-result"],
    ["같은 결과의 방향 폭 불일치",{...observed,analysis_result_id:"latest-result",ai_color:"red",free_width_m:0.9},"latest-result"],
  ])await t.test(label,async()=>{
    snapshot.direction_observations=[direction];
    raw.published_analysis={...raw.published_analysis,analysis_result_id:resultId};
    published={...published,version:published.version+1,analysis_result_id:resultId};
    await dispatch.refresh();await store.refreshShared();review.getState(photo,road);await settle();
    const invalid=review.getState(photo,road);
    assert.equal(invalid.originalWidthM,null,"서버 게시 증명이 있어도 최신 방향의 실패·결과 불일치를 성공 폭으로 대체하지 않는다");
    assert.equal(invalid.originalVerdict,"unknown");
    assert.equal(width.textContent,"미산출");assert.equal(facts.dataset.verdict,"unknown");
  });
});

test("새로고침한 simulation 사진창은 도로색을 회색으로 유지하며 저장된 분석 근거를 찾는다",async t=>{
  const source=readFileSync(new URL("../web/js/main.js",import.meta.url),"utf8").replace(/^import .+;\r?$/gm,"");
  const vehicle={id:ANALYSIS_DEFAULTS.vehicleProfileId,input_width_m:2.5};
  const store=createSharedPhotoWidths({base:{get:()=>({}),subscribe:()=>()=>{},start(){},stop(){}},
    schedule:()=>1,cancel(){},request:async path=>path==="/catalog"
      ? {dataset_id:"simulation",vehicle_profiles:[vehicle]}
      : {items:[{road_segment_id:"r1",vehicle_profile_id:vehicle.id,version:1,
        observation_state:"current",analysis_result_id:"saved-result",ai_color:"red",raw_free_width_m:2,free_width_m:1.7}],next_cursor:null}});
  t.after(()=>store.stop());
  let support;
  const ui=mainUiHarness();
  const photos={ready:Promise.resolve(),onMarkerClick(){},attachToMap(){},getCatalog:()=>({groups:[]}),subscribeCatalog:()=>()=>{}};
  await vm.runInNewContext(`(async()=>{\n${source}\n})()`,{
    ...ui.globals,
    S:{DATA:{},map:{on(){}}},CONFIG:{markers:[]},getCctvIconUrl:()=>"",
    window:{addEventListener(){},removeEventListener(){}},document:{getElementById:()=>null},
    roadWidths:store,stopRoadWidthsOnPageHide:()=>store.stop(),cctvPhotoAccess:{},
    createPhotoReview:reviewStub,createCctvPhotoSupport:options=>{support=options;return photos;},
    startMap:async()=>{},initPanelResize(){},initPanelCollapse(){},createCapturePanel:captureHarness().create,
  });
  await new Promise(resolve=>setImmediate(resolve));
  // /photos에서 다시 읽은 사진에는 이 탭의 작업·촬영 회차 결과가 없다.
  const photo={shared:true,dataset:"simulation",photoId:"saved-photo",roadId:"r1",analysis:null};
  assert.equal(support.photoWindow,ui.photoWindow,"저장 근거 조회와 별도 사진창 연결을 함께 유지한다");
  assert.equal(store.get(photo.roadId).road,null);
  assert.deepEqual(sharedResultTarget(photo,support.getPublishedResultId(photo.roadId)),{resultId:"saved-result"});
  assert.equal(store.get(photo.roadId).road,null,"근거를 찾은 뒤에도 전체 최신색을 경로에 쓰지 않는다");
});

test("완료 사진을 게시 결과와 함께 적용하고 도착지 변경·종료 뒤 늦은 조회는 버린다",async t=>{
  const source=readFileSync(new URL("../web/js/main.js",import.meta.url),"utf8").replace(/^import .+;\r?$/gm,"");
  const vehicle={id:ANALYSIS_DEFAULTS.vehicleProfileId,input_width_m:2.5};
  const status=id=>({road_segment_id:"r1",vehicle_profile_id:vehicle.id,version:1,
    observation_state:"current",analysis_result_id:id,ai_color:"green",raw_free_width_m:4,free_width_m:3.7});
  let finishStatus=null,hold=false,shownPhoto="old",cancelled=0,endpoints,support;
  const observations=[],windowEvents=new Map(),mapEvents=new Map();
  const capture=captureHarness(),ui=mainUiHarness();
  const store=createSharedPhotoWidths({base:{get:()=>({}),subscribe:()=>()=>{},start(){},stop(){}},
    schedule:()=>1,cancel(){},request:async path=>path==="/catalog"
      ? {dataset_id:"real",vehicle_profiles:[vehicle]}
      : hold ? new Promise(resolve=>{finishStatus=resolve;}) : {items:[status("old")],next_cursor:null}});
  t.after(()=>store.stop());
  store.subscribe(()=>observations.push([shownPhoto,store.get("r1").road?.road_status?.analysis_result_id]));
  const photos={ready:Promise.resolve(),onMarkerClick(){},attachToMap(){},getCatalog:()=>({groups:[]}),
    subscribeCatalog:()=>()=>{},refreshSharedPhotos(){},applyAnalysis(event){shownPhoto=event.photo.photoId;return true;}};
  await vm.runInNewContext(`(async()=>{\n${source}\n})()`,{
    ...ui.globals,
    S:{DATA:{},map:{on:(name,fn)=>mapEvents.set(name,fn)}},CONFIG:{markers:[]},getCctvIconUrl:()=>"",
    window:{addEventListener:(name,fn)=>windowEvents.set(name,fn),removeEventListener:name=>windowEvents.delete(name)},
    document:{getElementById:()=>null},roadWidths:store,stopRoadWidthsOnPageHide:()=>store.stop(),
    cctvPhotoAccess:{cancelAnalyses(){cancelled++;}},createPhotoReview:reviewStub,
    createCctvPhotoSupport:options=>{support=options;return photos;},
    startMap:async options=>options.initOD(),initOD:options=>{endpoints=options.onEndpointsChange;return {refresh(){}};},
    initPanelResize(){},initPanelCollapse(){},
    createCapturePanel:capture.create,
  });
  assert.equal(support.photoWindow,ui.photoWindow,"생성한 별도 사진창을 사진 지원에 연결한다");
  const flush=()=>new Promise(resolve=>setImmediate(resolve));await flush();
  hold=true;
  // 수동 분석의 게시색은 real에서 확인한다. simulation은 촬영 회차 결과만 색으로 쓴다.
  const complete=(photoId,resultId)=>({photo:{shared:true,photoId,version:1,roadId:"r1",siteId:"camera",dataset:"real"},
    analysis:{status:"succeeded",result:{publication_status:"published",analysis_result_id:resultId}},requestSequence:resultId==="new" ? 1 : 2});
  support.onAnalysisChange(complete("new-photo","new"));await flush();
  assert.equal(shownPhoto,"old","게시 결과 조회 전에는 사진만 먼저 바꾸지 않는다");
  finishStatus({items:[status("new")],next_cursor:null});await flush();
  assert.deepEqual(observations.at(-1),["new-photo","new"]);
  support.onAnalysisChange(complete("late-photo","late"));await flush();
  const late=finishStatus;
  endpoints({from:{c:[1,1]},to:{c:[2,2]}});await flush();
  assert.equal(ui.calls.situations.at(-1),"active");
  assert.deepEqual(ui.calls.scopes.at(-1),[2,2]);
  assert.equal(cancelled,1);
  assert.deepEqual(capture.calls.destinations,[{c:[2,2]}],"도착지 변경은 촬영 요청 패널에도 전달한다");
  late({items:[status("late")],next_cursor:null});await flush();
  assert.equal(shownPhoto,"new-photo","이전 신고의 완료 응답은 사진을 바꾸지 않는다");
  const afterChange=finishStatus;
  endpoints({from:{c:[1,1]},to:null});
  assert.equal(ui.calls.situations.at(-1),"idle");
  assert.equal(ui.calls.scopes.at(-1),null);
  assert.equal(capture.calls.destinations.at(-1),null,"도착지 종료는 촬영 요청도 비운다");
  afterChange({items:[status("late")],next_cursor:null});await flush();
  assert.equal(store.get("r1").road.road_status.analysis_result_id,"new");
  assert.equal(cancelled,2);
  support.onAnalysisChange({...complete("manual-photo","manual"),requestSequence:3});await flush();
  finishStatus({items:[status("manual")],next_cursor:null});await flush();
  assert.deepEqual(observations.at(-1),["manual-photo","manual"],"비운 뒤 새로 요청한 수동 분석은 한 번 반영한다");
  windowEvents.get("pagehide")({persisted:false});assert.equal(cancelled,3);
  assert.equal(capture.calls.pauses,1,"페이지를 떠나면 현재 촬영 반복을 멈춘다");
  windowEvents.get("pageshow")({persisted:false});assert.equal(capture.calls.resumes,0);
  windowEvents.get("pageshow")({persisted:true});assert.equal(capture.calls.resumes,1,"뒤로 가기로 복구한 페이지는 촬영 패널에 재개를 알린다");
  mapEvents.get("remove")();assert.equal(cancelled,4);
  assert.equal(capture.calls.destroys,1);
  assert.equal(ui.calls.created,1);
  assert.equal(ui.calls.destroyed,1,"지도 제거 시 소유한 별도 사진창도 정리한다");
  assert.equal(windowEvents.size,0,"지도 제거 후에는 페이지 수명 주기 콜백도 남기지 않는다");
});

test("기본 지도는 방향·기울기를 유지하는 위치 이동과 현재 설치 자료·반경·도로·공통 CCTV 목록을 OD에 연결한다",async()=>{
  const source=readFileSync(new URL("../web/js/main.js",import.meta.url),"utf8")
    .replace(/^import .+;\r?$/gm,"");
  const sourceReads=[],S={DATA:{}},map={on(){}},events=[],sharedApi={fetchEvidence(){},
    loadSource:async photo=>{sourceReads.push(photo);return {url:`blob:actual-${photo.photoId}`};}},sharedRefreshes=[];
  const capture=captureHarness(),ui=mainUiHarness();
  const cameraFeatures=[{id:"actual-camera"}],roadFeatures=[{id:"actual-road"}];
  const segments={type:"FeatureCollection",features:roadFeatures};
  const context={onChange(){},onSelectionChange(){}};
  const routeList={summaryHTML:()=>"CCTV 목록"},getCctvIconUrl=()=>"same-map-icon";
  let supportOptions,routeOptions,assessmentOptions,attachedMap,catalogListener,vehicleProfileId="selected-vehicle";
  let groups=[{siteId:"camera-a",photos:[{url:"./test.jpg"}]}];
  const destinationWrites=[],routeRefreshes=[],odHost={},openedSites=[],
    evidenceButton={disabled:true,addEventListener(type,handler){this[type]=handler;}};
  const photos={onMarkerClick(){},attachToMap(value){events.push("attach");attachedMap=value;},ready:Promise.resolve(),
    subscribeCatalog(listener){catalogListener=listener;return()=>{};},
    getCatalog:()=>({groups}),openSite:id=>openedSites.push(id)};
  await vm.runInNewContext(`(async()=>{\n${source}\n})()`,{
    ...ui.globals,
    S,CONFIG:{markers:[{id:"m-cctv",data:"hydrants",cover:{radius:10}},
      {id:"camera-sites",data:"cctv",cover:{radius:37}}]},getCctvIconUrl,
    window:{addEventListener(){},removeEventListener(){}},
    document:{getElementById:id=>id==="photo-analysis" ? evidenceButton : id==="od" ? odHost : null},
    maplibregl:{LngLat:class{constructor(lon,lat){this.c=[lon,lat];}distanceTo(other){
      assert.deepEqual(this.c,[127,37]);assert.deepEqual(other.c,[128,38]);return 150;
    }}},
    roadWidths:{start(){},stop(){},refreshShared(){sharedRefreshes.push(true);}},stopRoadWidthsOnPageHide(){},
    cctvPhotoAccess:sharedApi,
    createPhotoReview(options){assert.equal(options.fetchImpl,sharedApi.fetchEvidence);return reviewStub();},
    createMapAssessment(options){assessmentOptions=options;return {refresh(){},options(){return {};},
      captureVehicleProfileId:()=>vehicleProfileId};},
    createCctvPhotoSupport(options){events.push("support");supportOptions=options;return photos;},
    async startMap(options){
      events.push("map");S.map=map;S.DATA.cctv={features:cameraFeatures};S.DATA.segRaw=roadFeatures;
      assert.equal(options.onMarkerClick,photos.onMarkerClick);
      options.initOD();options.onMapReady({segments});
    },
    initOD(options){events.push("od");assert.equal(options.routePhotos(context),routeList);
      return {setDestination:point=>destinationWrites.push(point),refresh:options=>routeRefreshes.push(options)};},
    createRoutePhotos(options){routeOptions=options;return routeList;},
    initRoiPhoto(){assert.fail("기본 GIS에서 제거한 사진 분석 화면을 초기화하면 안 된다");},
    initPanelResize(){events.push("panel-resize");},
    initPanelCollapse(){events.push("panel-collapse");},
    createCapturePanel:capture.create,
  });
  assert.equal(events[0],"panel-resize","패널 너비 조절은 지도·사진 초기화와 무관하게 먼저 붙인다");
  assert.equal(events[1],"panel-collapse","패널 접기 탭은 너비 손잡이 뒤에 붙으므로 그 다음에 초기화한다(DECISIONS §364)");
  assert.equal(supportOptions.autoFocus,false,"기본 지도는 CCTV·사진 선택 시 보던 화면을 유지하고 위치 이동을 하지 않는다(DECISIONS §363)");
  assert.equal(supportOptions.analysis,true,"사진 등록·판단과 함께 dev의 분석 근거 보기를 유지한다");
  assert.equal(supportOptions.photoWindow,ui.photoWindow);
  assert.equal(supportOptions.sharedApi.fetchEvidence,sharedApi.fetchEvidence);
  assert.deepEqual(await supportOptions.sharedApi.loadSource({photoId:"real-photo"}),{url:"blob:actual-real-photo"});
  const examplePhoto={photoId:"example-photo",example:true},exampleSource={url:"blob:example-photo"};
  capture.setExampleSource(exampleSource);
  assert.equal(await supportOptions.sharedApi.loadSource(examplePhoto),exampleSource);
  assert.deepEqual(capture.calls.sources,[examplePhoto]);
  assert.equal(sourceReads.length,1,"예시 사진 ID를 실제 사진 API로 보내지 않는다");
  supportOptions.onAnalysisChange();assert.equal(sharedRefreshes.length,1);
  assert.equal(supportOptions.focusMode,"location","기본 지도는 사진 방위 대신 현재 방향·기울기를 유지한다");
  assert.equal(supportOptions.getCctvIconUrl,getCctvIconUrl,"사진창과 지도 목록이 같은 CCTV 아이콘 함수를 사용한다");
  assert.equal(supportOptions.getNearbyRoads().features,roadFeatures);
  assert.equal(supportOptions.getNearbyRoads().radiusM,37);
  assert.equal(routeOptions.photos,photos);
  assert.equal(routeOptions.getCctvIconUrl,getCctvIconUrl);
  assert.equal(routeOptions.onChange,context.onChange);
  assert.equal(routeOptions.onSelectionChange,context.onSelectionChange);
  assert.equal(routeOptions.getNearbyCctvs().cctvFeatures,cameraFeatures);
  assert.equal(routeOptions.getNearbyCctvs().radiusM,37);
  assert.equal(attachedMap,map);
  assert.equal(capture.calls.options.length,1);
  const captureOptions=capture.calls.options[0];
  assert.equal(captureOptions.host,odHost);
  assert.equal(captureOptions.photos,photos);
  assert.equal(captureOptions.access,supportOptions.sharedApi);
  assert.equal(captureOptions.getCctvs(),cameraFeatures);
  assert.equal(captureOptions.getVehicleProfileId(),"selected-vehicle");
  vehicleProfileId="changed-vehicle";
  assert.equal(captureOptions.getVehicleProfileId(),"changed-vehicle","촬영 요청은 최신 선택 차량 ID를 사용한다");
  assert.equal(captureOptions.distance([127,37],[128,38]),150);
  const exampleDestination={c:[127,37],label:"예시 도착지"};captureOptions.setDestination(exampleDestination);
  assert.deepEqual(destinationWrites,[exampleDestination],"예시 도착지도 일반 OD 설정으로 연결한다");
  assessmentOptions.onRouteChange();
  assert.equal(routeRefreshes[0].frame,false);
  assert.equal(capture.calls.vehicles,1,"선택 차량이 바뀌면 촬영 요청 조건도 갱신한다");
  assert.deepEqual(events,["panel-resize","panel-collapse","support","map","od","attach"]);
  // 상단 「사진별 분석 보기」 버튼은 2026-11-16 사용자 요청으로 없앴다(DECISIONS §438). 같은 id의 요소가 남아 있어도 건드리지 않는다.
  assert.equal(evidenceButton.disabled,true);assert.equal(evidenceButton.click,undefined);
  assert.equal(catalogListener,undefined,"버튼용 사진 목록 구독도 없다");assert.deepEqual(openedSites,[]);
  const nextCameras=[{id:"updated-camera"}],nextRoads=[{id:"updated-road"}];
  S.DATA.cctv={features:nextCameras};S.DATA.segRaw=nextRoads;
  assert.equal(captureOptions.getCctvs(),nextCameras,"촬영 대상은 최신 CCTV 설치 자료에서 선택한다");
  assert.equal(routeOptions.getNearbyCctvs().cctvFeatures,nextCameras);
  assert.equal(supportOptions.getNearbyRoads().features,nextRoads,"사진 없는 CCTV도 최신 도로 자료를 받는다");
});

test("촬영 연결·페이지 복구는 조회 소유권을 따르고 종료한 상황은 명시적으로 재개할 때만 다시 조회한다",async()=>{
  const source=readFileSync(new URL("../web/js/main.js",import.meta.url),"utf8").replace(/^import .+;\r?$/gm,"");
  const capture=captureHarness(),ui=mainUiHarness(),windowEvents=new Map(),mounted=[];
  const markerScopes=[];
  const calls={reset:0,photos:0,roads:[],resumes:0,pauses:[],cancelled:0,held:0,released:0};
  const vehicleHost=Object.assign(new EventTarget(),{after:section=>mounted.push(section)});
  let connectionOptions,endpoints,supportOptions,roadListener;
  const photos={ready:Promise.resolve(),onMarkerClick(){},attachToMap(){},getCatalog:()=>({groups:[]}),
    subscribeCatalog:()=>()=>{},refreshSharedPhotos(){calls.photos++;},
    holdShared(){calls.held++;},releaseShared(){calls.released++;},
    syncReviewSigns(){markerScopes.push(ui.calls.scopes.at(-1));}};
  await vm.runInNewContext(`(async()=>{\n${source}\n})()`,{
    ...ui.globals,
    S:{DATA:{},map:{on(){}}},CONFIG:{markers:[]},getCctvIconUrl:()=>"",
    window:{addEventListener:(name,fn)=>windowEvents.set(name,fn),removeEventListener(){}},
    document:{getElementById:id=>id==="veh" ? vehicleHost : null,createElement:()=>({
      setAttribute(name,value){assert.equal(name,"aria-label");assert.equal(value,"공통 사진 API 연결");},
    })},
    cctvPhotoAccess:{connection:async()=>({mode:"shared",serverSession:false}),reset(){calls.reset++;},
      cancelAnalyses(){calls.cancelled++;}},
    roadWidths:{start(){},stop(){},getVehicleSelection:()=>({id:"fallback-vehicle"}),
      subscribe(listener){roadListener=listener;return()=>{};},
      pauseShared(options){calls.pauses.push(options);},resumeShared(){calls.resumes++;},refreshShared:options=>calls.roads.push(options)},
    stopRoadWidthsOnPageHide(){},createPhotoReview:reviewStub,
    createCctvPhotoSupport(options){supportOptions=options;return photos;},
    startMap:async options=>options.initOD(),initOD:options=>{endpoints=options.onEndpointsChange;return {};},
    initPanelResize(){},initPanelCollapse(){},createCapturePanel:capture.create,
    mountTokenForm(host,options){assert.equal(host,mounted[0]);connectionOptions=options;},
  });
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(ui.calls.situations,["idle"]);
  ui.clickDispatch();assert.equal(capture.calls.ended,0,"장소가 없는 대기 상태는 버튼만으로 출동하지 않는다");
  assert.equal(mounted.length,1);
  assert.equal(capture.calls.options[0].getVehicleProfileId(),"fallback-vehicle");
  assert.equal(calls.photos,1);
  connectionOptions.onChange();
  assert.equal(calls.reset,1);
  assert.equal(calls.photos,2);
  assert.equal(calls.roads[0].reset,true);
  assert.equal(capture.calls.connections,1,"연결 정보 변경은 촬영 요청 클라이언트에도 전달한다");
  capture.setState({contextId:"active-destination"});
  endpoints({from:{c:[1,1]},to:{c:[2,2]}});
  assert.equal(ui.calls.situations.at(-1),"active");
  assert.equal(ui.calls.modes.at(-1),true);
  assert.equal(capture.calls.opened.at(-1).update,false,"새 장소 갱신 전에 촬영 패널의 종료 상태만 푼다");
  assert.equal(calls.resumes,0,"현재 도착지 촬영 중에는 전역 도로 상태 조회를 다시 시작하지 않는다");
  windowEvents.get("pagehide")({persisted:true});
  windowEvents.get("pageshow")({persisted:true});
  assert.equal(capture.calls.pauses,1);assert.equal(capture.calls.resumes,1);
  assert.equal(calls.resumes,0,"페이지 복구에서도 활성 촬영의 요청 범위를 유지한다");
  capture.setState(null);
  capture.panel.ownsRoadPolling=()=>true;
  endpoints({from:{c:[1,1]},to:{c:[3,3]}});
  assert.deepEqual(markerScopes,[[2,2],[3,3]],"도착지가 바뀌면 새 반경의 CCTV 경고를 바로 갱신한다");
  windowEvents.get("pageshow")({persisted:true});
  assert.equal(calls.resumes,0,"예시 종료 후 context가 없어도 패널이 조회를 담당하면 실제 전역 API를 재개하지 않는다");
  capture.panel.ownsRoadPolling=()=>false;
  windowEvents.get("pageshow")({persisted:true});
  assert.equal(calls.resumes,1,"촬영 범위가 없을 때는 기존 도로 상태 조회를 재개한다");
  const beforeEnd={roads:calls.roads.length,photos:calls.photos,resumes:calls.resumes,
    panelResumes:capture.calls.resumes,destinations:capture.calls.destinations.length,opened:capture.calls.opened.length};
  const released=calls.released,cancelledBeforeEnd=calls.cancelled;
  ui.clickDispatch();
  assert.equal(ui.calls.situations.at(-1),"ended");
  assert.equal(ui.calls.modes.at(-1),false);
  assert.equal(ui.calls.scopes.at(-1),null);
  assert.equal(markerScopes.at(-1),null,"출동을 끝내면 지도 경고를 해제한다");
  assert.equal(capture.calls.ended,1);
  assert.equal(calls.held,1);
  assert.equal(calls.cancelled,cancelledBeforeEnd+1,"상황 종료는 진행 중 분석 조회도 취소한다");
  assert.equal(calls.pauses.at(-1).clearPending,true,"종료 전 응답이 도착해도 게시하지 않도록 조회 문맥을 비운다");
  const cancelled=calls.cancelled;
  windowEvents.get("pageshow")({persisted:true});
  endpoints({from:{c:[1,1]},to:{c:[3,3]}});
  supportOptions.onAnalysisChange();roadListener();
  assert.deepEqual({roads:calls.roads.length,photos:calls.photos,resumes:calls.resumes,
    panelResumes:capture.calls.resumes,destinations:capture.calls.destinations.length,opened:capture.calls.opened.length},
    {...beforeEnd,panelResumes:beforeEnd.panelResumes+1},
  "복원은 패널의 페이지 일시정지만 풀고, 종료한 상황·같은 장소·분석/도로 알림은 사진·도로 조회와 촬영을 재시작하지 않는다");
  assert.equal(calls.cancelled,cancelled,"같은 종료 상황의 재지정은 새 신고를 만들지 않는다");
  ui.clickDispatch();
  assert.equal(ui.calls.situations.at(-1),"active");
  assert.deepEqual(ui.calls.scopes.at(-1),[3,3]);
  assert.equal(capture.calls.opened.length,beforeEnd.opened+1);
  assert.equal(capture.calls.opened.at(-1),undefined,"명시적 재개는 보류한 촬영 문맥도 갱신한다");
  assert.equal(calls.released,released+1,"명시적 재개에서 사진 목록 수신을 다시 허용한다");
  assert.equal(calls.resumes,beforeEnd.resumes+1);
  supportOptions.onAnalysisChange();roadListener();
  assert.equal(calls.roads.length,beforeEnd.roads+1);
  assert.equal(calls.photos,beforeEnd.photos+1);
  const pendingConnections=[];
  capture.panel.refreshConnection=()=>new Promise(resolve=>pendingConnections.push(resolve));
  const earlier=connectionOptions.onChange(),latest=connectionOptions.onChange(),resumes=calls.resumes;
  pendingConnections[0]();await earlier;
  assert.equal(calls.resumes,resumes,"새 연결을 기다리는 동안 늦은 이전 연결이 조회를 재개하지 않는다");
  pendingConnections[1]();await latest;
  assert.equal(calls.resumes,resumes+1,"최신 연결이 완료된 뒤에만 상황의 조회를 재개한다");
});

test("종료한 실제 촬영 패널은 페이지 복원 때 마지막 근거를 유지하고 명시적 관제 재개 때 같은 문맥으로 다시 촬영한다",async t=>{
  // main의 페이지 이벤트와 실제 촬영 패널·도로 저장소를 연결하고 서버 응답만 합성 회차로 대신한다.
  t.mock.timers.enable({apis:["setTimeout","Date"],now:Date.UTC(2026,9,30)});
  const dom=new JSDOM('<!doctype html><div id="od"></div>',{url:"http://localhost:8080/index.html"});
  const data=JSON.parse(readFileSync(new URL("../web/data/capture-request-example.json",import.meta.url),"utf8"));
  const api=createCaptureExample(data),ui=mainUiHarness(),windowEvents=new Map(),mapEvents=new Map();
  const requests=[],packets=[],scopes=[];
  let panel,endpoints,photoReads=0;
  const settle=async()=>{for(let n=0;n<4;n++)await new Promise(resolve=>setImmediate(resolve));};
  const request=(path,options={})=>{
    requests.push({path,method:options.method || "GET"});
    return path==="/scenarios" ? fixtureScenarioList(data) : api.request(path,options);
  };
  const store=createSharedPhotoWidths({base:{get:()=>({connection:"online",source:"snapshot",road:null}),
    subscribe:()=>()=>{},start:async()=>{},stop(){}},request});
  t.after(()=>{mapEvents.get("remove")?.();store.stop();dom.window.close();});
  const photos={ready:Promise.resolve(),onMarkerClick(){},attachToMap(){},getCatalog:()=>({groups:[]}),
    subscribeCatalog:()=>()=>{},refreshSharedPhotos(){photoReads++;},holdShared(){},releaseShared(){},
    setCaptureScope:scope=>scopes.push(structuredClone(scope)),
    replaceCapturePhotos:packet=>{packets.push(structuredClone(packet));return true;}};
  const cctvs=[...new Set(data.directions.map(item=>item.camera_id))].map(id=>({type:"Feature",
    properties:{cctv_site_id:id},geometry:{type:"Point",coordinates:[data.destination.lon,data.destination.lat]}}));
  const source=readFileSync(new URL("../web/js/main.js",import.meta.url),"utf8").replace(/^import .+;\r?$/gm,"");
  await vm.runInNewContext(`(async()=>{\n${source}\n})()`,{
    ...ui.globals,S:{DATA:{cctv:{features:cctvs}},map:{on:(name,fn)=>mapEvents.set(name,fn)}},
    CONFIG:{markers:[]},getCctvIconUrl:()=>"",document:dom.window.document,
    window:{addEventListener:(name,fn)=>windowEvents.set(name,fn),removeEventListener:name=>windowEvents.delete(name)},
    maplibregl:{LngLat:class {distanceTo(){return 1;}}},
    roadWidths:store,stopRoadWidthsOnPageHide(){},
    cctvPhotoAccess:{connection:async()=>({mode:"shared",dataset:"simulation",serverSession:true}),cancelAnalyses(){}},
    createPhotoReview:reviewStub,createCctvPhotoSupport:()=>photos,
    startMap:async options=>options.initOD(),initOD:options=>{endpoints=options.onEndpointsChange;return {getRoute:()=>fixtureRoute(data)};},
    initPanelResize(){},initPanelCollapse(){},
    createCapturePanel:options=>(panel=createCapturePanel({...options,request,fetchImpl:fixtureSceneVersion})),
  });
  await settle();
  bindExampleToAutomaticExecutor(panel,data);
  const scenario=panel.element.querySelector('[data-capture="scenario"]');
  scenario.value=data.scenario_id;scenario.dispatchEvent(new dom.window.Event("change"));
  endpoints({from:{c:[data.destination.lon-0.001,data.destination.lat]},to:{c:[data.destination.lon,data.destination.lat]}});
  await settle();t.mock.timers.tick(2000);await settle();
  const completed=panel.getState(),roadId=data.directions.find(item=>item.obstacle_target).road_segment_id;
  assert.equal(completed.status,"completed");assert.ok(completed.contextId);
  assert.ok(packets.at(-1).photos.length>0);
  assert.equal(store.get(roadId).road.road_status.ai_color,"green");
  const evidence=structuredClone(store.get(roadId).road),lastPhotos=structuredClone(packets.at(-1));
  const items=panel.element.querySelector('[data-capture="items"]').textContent;
  ui.clickDispatch();await settle();
  assert.equal(panel.isEnded(),true);assert.equal(panel.getState().status,"held");
  const heldCounts={requests:requests.length,packets:packets.length,scopes:scopes.length,photoReads};
  windowEvents.get("pagehide")({persisted:true});
  windowEvents.get("pageshow")({persisted:true});
  await settle();t.mock.timers.tick(45000);await settle();
  assert.equal(ui.calls.situations.at(-1),"ended");assert.equal(panel.isEnded(),true);
  assert.equal(panel.getState().status,"held");assert.equal(panel.getState().contextId,completed.contextId);
  assert.deepEqual({requests:requests.length,packets:packets.length,scopes:scopes.length,photoReads},heldCounts,
    "복원과 세 회차 분량의 시간 경과만으로 촬영·사진·도로 상태를 다시 조회하지 않는다");
  assert.deepEqual(packets.at(-1),lastPhotos);assert.deepEqual(store.get(roadId).road,evidence);
  assert.equal(panel.element.querySelector('[data-capture="items"]').textContent,items,"마지막 분석 근거를 지우지 않는다");
  const posts=requests.filter(call=>call.path==="/capture-requests" && call.method==="POST").length;
  ui.clickDispatch();await settle();
  assert.equal(ui.calls.situations.at(-1),"active");assert.equal(panel.isEnded(),false);
  assert.equal(panel.getState().status,"running","페이지 복원에서 일시정지를 풀어 명시적 재개 시 촬영을 활성화한다");
  assert.equal(panel.getState().contextId,completed.contextId,"같은 도착지·차량의 촬영 문맥을 이어 간다");
  assert.notEqual(panel.getState().requestId,completed.requestId);
  assert.equal(requests.filter(call=>call.path==="/capture-requests" && call.method==="POST").length,posts+1);
  assert.ok(packets.length>heldCounts.packets,"새 회차의 수신 사진을 다시 반영한다");
});

for(const mode of ["shared","local"])test(`${mode} 사진 목록이 늦게 도착해도 상단 사진 버튼을 만들거나 갱신하지 않고 지도 제거 시 화면 자원을 정리한다`,async()=>{
  const source=readFileSync(new URL("../web/js/main.js",import.meta.url),"utf8")
    .replace(/^import .+;\r?$/gm,"");
  const listeners=new Set(),mapEvents=new Map(),buttonEvents=new Map(),openedSites=[];
  const capture=captureHarness(),ui=mainUiHarness();
  const map={on:(type,handler)=>mapEvents.set(type,handler)},S={DATA:{},map};
  const evidenceButton={disabled:true,
    addEventListener:(type,handler)=>buttonEvents.set(type,handler),
    removeEventListener:(type,handler)=>{if(buttonEvents.get(type)===handler)buttonEvents.delete(type);}};
  let groups=[],resolveReady,resolveList,refreshes=0;
  const ready=new Promise(resolve=>{resolveReady=resolve;}),list=new Promise(resolve=>{resolveList=resolve;});
  const replaceGroups=next=>{groups=next;for(const listener of [...listeners])listener();};
  const photos={ready,onMarkerClick(){},attachToMap(){},getCatalog:()=>({groups}),
    openSite:siteId=>openedSites.push(siteId),
    subscribeCatalog(listener){listeners.add(listener);return()=>listeners.delete(listener);},
    async refreshSharedPhotos(){refreshes++;replaceGroups(await list);}};
  await vm.runInNewContext(`(async()=>{\n${source}\n})()`,{
    ...ui.globals,
    S,CONFIG:{markers:[]},getCctvIconUrl:()=>"",
    window:{addEventListener(){},removeEventListener(){}},
    document:{getElementById:id=>id==="photo-analysis" ? evidenceButton : null},
    roadWidths:{start(){},stop(){}},stopRoadWidthsOnPageHide(){},
    cctvPhotoAccess:{connection:async()=>({mode,serverSession:true,dataset:mode==="shared" ? "simulation" : "real"})},
    createPhotoReview:reviewStub,createCctvPhotoSupport:()=>photos,startMap:async()=>{},initPanelResize(){},initPanelCollapse(){},
    createCapturePanel:capture.create,
  });
  // 2026-11-16 사용자 요청(DECISIONS §438): 상단 「사진별 분석 보기」 버튼을 없앴다. 사진은 CCTV 마커·경로 목록에서 연다.
  resolveReady();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(refreshes,1,"정적 목록 준비 뒤 저장된 사진 목록을 요청한다");
  resolveList([{siteId:"camera-a",photos:[{url:"./first.jpg"}]}]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(evidenceButton.disabled,true,"같은 id의 요소가 있어도 사진 도착으로 활성화하지 않는다");
  assert.equal(buttonEvents.size,0,"상단 사진 버튼에 클릭 처리를 붙이지 않는다");
  assert.equal(listeners.size,0,"버튼용 사진 목록 구독을 만들지 않는다");
  assert.deepEqual(openedSites,[]);
  mapEvents.get("remove")();
  assert.equal(capture.calls.destroys,1,"지도 제거 시 촬영 반복과 요청 결과 연결도 해제한다");
  assert.equal(ui.calls.destroyed,1,"저장 방식에 관계없이 지도 제거 시 별도 사진창을 정리한다");
});

test("도착지를 비운 뒤 데이터셋을 바꾸면 이전 real 도로색과 분석 근거를 지우고 조회는 멈춘 채 유지한다",async t=>{
  // 실제 main·공개 연결·도로 저장소·폭 정책을 실행하며 지도와 촬영 패널, HTTP 응답만 합성한다.
  t.mock.timers.enable({apis:["setTimeout","Date"],now:Date.UTC(2026,10,3)});
  const dom=new JSDOM('<!doctype html><div id="veh"></div><div id="od"></div>',{url:"http://localhost:8080/index.html"});
  const storage=dom.window.sessionStorage;
  storage.setItem(SESSION_KEY,JSON.stringify({public:true,dataset:"real"}));
  const vehicle={id:ANALYSIS_DEFAULTS.vehicleProfileId,name:"검사용 차량",input_width_m:2.5};
  const requests=[],mapEvents=new Map(),ui=mainUiHarness(),capture=captureHarness();let endpoints;
  const settle=async()=>{for(let n=0;n<5;n++)await new Promise(resolve=>setImmediate(resolve));};
  const fetchImpl=async(path,options={})=>{
    requests.push({path,...options});const dataset=options.headers?.["X-Dataset-Id"];
    if(path==="/api/photo-mode")return Response.json({mode:"shared",auth:"public"});
    if(path==="/api/v1/session")return Response.json({access_mode:"public",datasets:["real","simulation"]});
    if(path==="/api/v1/catalog")return Response.json({dataset_id:dataset,vehicle_profiles:[vehicle]});
    if(path.startsWith("/api/v1/roads/status"))return Response.json({items:[{road_segment_id:"r1",vehicle_profile_id:vehicle.id,
      version:1,observation_state:"current",analysis_result_id:`${dataset}-result`,ai_color:"green",raw_free_width_m:4,free_width_m:3.7}],next_cursor:null});
    throw new Error(`예상하지 않은 HTTP: ${path}`);
  };
  const request=(path,options={})=>apiFetch(path,{...options,storage:options.storage ?? storage,fetchImpl});
  const access=createCctvPhotoAccess({storage,fetchImpl,request});
  const store=createSharedPhotoWidths({base:{get:()=>({connection:"online",source:"snapshot",road:null}),
    subscribe:()=>()=>{},start(){},stop(){}},request:(path,options)=>access.readWidths(path,options)});
  const evaluate=widthEdgePolicy(vehicle.input_width_m,{photoStore:store,vehicleProfileId:vehicle.id,sharedWidthComparison:true});
  const verdict=()=>evaluate({seg_uid:"r1",width_min_m:4,verdict:"clear"},{meters:10}).properties;
  const photos={ready:Promise.resolve(),onMarkerClick(){},attachToMap(){},getCatalog:()=>({groups:[]}),
    subscribeCatalog:()=>()=>{},refreshSharedPhotos(){}};
  t.after(()=>{mapEvents.get("remove")?.();access.destroy();store.stop();dom.window.close();});
  const source=readFileSync(new URL("../web/js/main.js",import.meta.url),"utf8").replace(/^import .+;\r?$/gm,"");
  await vm.runInNewContext(`(async()=>{\n${source}\n})()`,{
    ...ui.globals,S:{DATA:{},map:{on:(name,fn)=>mapEvents.set(name,fn)}},CONFIG:{markers:[]},getCctvIconUrl:()=>"",
    document:dom.window.document,window:dom.window,roadWidths:store,stopRoadWidthsOnPageHide(){},cctvPhotoAccess:access,
    createPhotoReview:reviewStub,createCctvPhotoSupport:()=>photos,
    startMap:async options=>options.initOD(),initOD:options=>{endpoints=options.onEndpointsChange;return {};},
    initPanelResize(){},initPanelCollapse(){},createCapturePanel:capture.create,
    mountPublicDataset:(host,options)=>mountPublicDataset(host,{...options,storage}),
  });
  await settle();
  const from={c:[126.92,35.14]},to={c:[126.93,35.15]};
  endpoints({from,to});await settle();
  assert.equal(verdict().demo_verdict,"clear");assert.equal(store.getPublishedResultId("r1"),"real-result");
  endpoints({from,to:null});await settle();
  assert.equal(ui.calls.situations.at(-1),"idle");
  const before=requests.length,select=dom.window.document.querySelector('.api-public-dataset [role="radiogroup"]');
  select.value="simulation";select.dispatchEvent(new dom.window.Event("change"));
  assert.equal(verdict().demo_verdict,"unknown","새 데이터셋을 선택하는 즉시 이전 초록색을 적용하지 않는다");
  assert.equal(verdict().demo_analysis_result_id,null);assert.equal(store.getPublishedResultId("r1"),null);
  await settle();t.mock.timers.tick(30000);await settle();
  assert.equal(requests.length,before,"도착지가 없을 때 상태 초기화만으로 HTTP나 주기 조회를 재개하지 않는다");
  assert.equal(verdict().demo_verdict,"unknown");assert.equal(store.getPublishedResultId("r1"),null);
  endpoints({from,to});await settle();
  const roads=requests.slice(before).filter(call=>call.path.startsWith("/api/v1/roads/status"));
  assert.equal(roads.length,1);assert.equal(roads[0].headers["X-Dataset-Id"],"simulation");
  assert.equal(store.getPublishedResultId("r1"),"simulation-result","장소를 다시 지정하면 선택한 데이터셋의 새 근거를 읽는다");
  assert.equal(verdict().demo_verdict,"clear","simulation 회차 밖에서도 확인된 도면 폭으로 비교한다");
  assert.equal(verdict().demo_width_source,"gis","simulation 전체 최신 분석값을 도면 바탕과 구분한다");
  assert.equal(verdict().demo_analysis_result_id,null);
});

test("진행 중 simulation 촬영에서 real로 전환하면 같은 장소의 도로 상태 조회와 주기 갱신을 재개한다",async t=>{
  // 실제 main·촬영 패널·공개 연결·도로 저장소를 실행하고 HTTP만 기존 합성 촬영 응답으로 대신한다.
  t.mock.timers.enable({apis:["setTimeout","Date"],now:Date.UTC(2026,10,3)});
  const dom=new JSDOM('<!doctype html><div id="veh"></div><div id="od"></div><section id="shared-incident"></section>',{url:"http://localhost:8080/index.html"});
  const storage=dom.window.sessionStorage;
  storage.setItem(SESSION_KEY,JSON.stringify({public:true,dataset:"simulation"}));
  const fixture=JSON.parse(readFileSync(new URL("../web/data/capture-request-example.json",import.meta.url),"utf8"));
  const api=createCaptureExample(fixture),requests=[],mapEvents=new Map(),ui=mainUiHarness();
  let panel,endpoints;
  const settle=async()=>{for(let n=0;n<5;n++)await new Promise(resolve=>setImmediate(resolve));};
  const fetchImpl=async(path,options={})=>{
    requests.push({path,...options});
    if(path==="http://localhost:8080/scene3d/integrated/scene-version.json")return fixtureSceneVersion(path);
    if(path==="/api/v1/scenarios" || path.startsWith("/api/v1/scenarios?"))return Response.json(fixtureScenarioList(fixture));
    if(path==="/api/photo-mode")return Response.json({mode:"shared",auth:"public"});
    if(path==="/api/v1/session")return Response.json({access_mode:"public",datasets:["real","simulation"]});
    if(path==="/api/v1/catalog")return Response.json({...fixture.catalog,dataset_id:options.headers["X-Dataset-Id"]});
    if(path.startsWith("/api/v1/roads/status"))return Response.json({items:[],next_cursor:null});
    return Response.json(await api.request(path.replace(/^\/api\/v1/,""),{...options,
      body:options.body ? JSON.parse(options.body) : undefined,idempotencyKey:options.headers["Idempotency-Key"]}));
  };
  const request=(path,options={})=>apiFetch(path,{...options,storage:options.storage ?? storage,fetchImpl});
  const access=createCctvPhotoAccess({storage,fetchImpl,request});
  const store=createSharedPhotoWidths({base:{get:()=>({}),subscribe:()=>()=>{},start(){},stop(){}},
    request:(path,options)=>access.readWidths(path,options)});
  const photos={ready:Promise.resolve(),onMarkerClick(){},attachToMap(){},getCatalog:()=>({groups:[]}),
    subscribeCatalog:()=>()=>{},refreshSharedPhotos(){},setCaptureScope(){},replaceCapturePhotos(){return true;}};
  const cctvs=[...new Set(fixture.directions.map(item=>item.camera_id))].map(id=>({type:"Feature",
    properties:{cctv_site_id:id},geometry:{type:"Point",coordinates:[fixture.destination.lon,fixture.destination.lat]}}));
  t.after(()=>{mapEvents.get("remove")?.();access.destroy();store.stop();dom.window.close();});
  const source=readFileSync(new URL("../web/js/main.js",import.meta.url),"utf8").replace(/^import .+;\r?$/gm,"");
  await vm.runInNewContext(`(async()=>{\n${source}\n})()`,{
    ...ui.globals,S:{vehicle:{id:"pump-js",width:2.41,widthSource:"card"},DATA:{cctv:{features:cctvs}},
      map:{on:(name,fn)=>mapEvents.set(name,fn)}},CONFIG:{markers:[]},getCctvIconUrl:()=>"",
    document:dom.window.document,window:dom.window,roadWidths:store,stopRoadWidthsOnPageHide(){},cctvPhotoAccess:access,
    maplibregl:{LngLat:class {distanceTo(){return 1;}}},
    createPhotoReview:reviewStub,createCctvPhotoSupport:()=>photos,
    startMap:async options=>options.initOD(),initOD:options=>{endpoints=options.onEndpointsChange;return {getRoute:()=>fixtureRoute(fixture)};},
    initPanelResize(){},initPanelCollapse(){},
    createCapturePanel:options=>(panel=createCapturePanel({...options,request,fetchImpl,session:()=>readSession(storage)})),
    mountPublicDataset:(host,options)=>mountPublicDataset(host,{...options,storage}),
  });
  await settle();
  const executorId=bindExampleToAutomaticExecutor(panel,fixture);
  const scenario=panel.element.querySelector('[data-capture="scenario"]');
  scenario.value=fixture.scenario_id;scenario.dispatchEvent(new dom.window.Event("change"));
  endpoints({from:{c:[fixture.destination.lon-0.001,fixture.destination.lat]},to:{c:[fixture.destination.lon,fixture.destination.lat]}});
  await settle();
  assert.equal(panel.getState().status,"running");assert.equal(panel.ownsRoadPolling(),true);
  assert.match(dom.window.document.querySelector("#shared-incident [data-notice]").textContent,/서버에 등록된 기준 차량/);
  assert.equal(requests.some(r=>r.path.startsWith("/api/v1/incidents/")),false);
  const dispatched=requests.find(r=>r.path==="/api/v1/capture-requests" && r.method==="POST");
  assert.ok(dispatched,"서버에 등록되지 않은 보유차량으로도 기존 도착지 촬영을 계속한다");
  assert.equal(JSON.parse(dispatched.body).executor_tab_id,executorId);
  assert.equal(JSON.parse(dispatched.body).incident_id??null,null);
  const before=requests.length,select=dom.window.document.querySelector('.api-public-dataset [role="radiogroup"]');
  select.value="real";select.dispatchEvent(new dom.window.Event("change"));await settle();
  const realReads=()=>requests.slice(before).filter(call=>call.path.startsWith("/api/v1/roads/status") && call.headers["X-Dataset-Id"]==="real");
  assert.equal(panel.ownsRoadPolling(),false);
  assert.equal(realReads().length,1,"도착지를 다시 지정하지 않아도 real 도로 상태를 즉시 읽는다");
  assert.equal(store.get("road").dataset,"real");
  const cancellation=requests.slice(before).find(call=>call.method==="PUT");
  assert.equal(cancellation.headers["X-Dataset-Id"],"simulation","이전 촬영의 취소는 원래 데이터셋으로 보낸다");
  t.mock.timers.tick(15000);await settle();
  assert.equal(realReads().length,2,"촬영 때문에 멈췄던 15초 도로 상태 갱신을 다시 예약한다");
  ui.clickDispatch();await settle();
  t.mock.timers.tick(15000);await settle();
  assert.equal(realReads().length,2,"상황 종료 뒤에는 다시 시작한 주기 갱신도 멈춘다");
});

for(const failures of [0,2])test(`공개 연결 ${failures ? "실패 후 재시도" : "최초 성공"} 때 데이터셋 선택란을 한 번 연결하고 선택한 자료로 요청한다`,async t=>{
  // main 진입점·실제 촬영 패널·공개 연결·도로 저장소를 실행하고 지도와 HTTP 응답만 합성한다.
  const dom=new JSDOM('<!doctype html><div id="veh"></div><div id="od"></div>',{url:"http://localhost:8080/index.html"});
  const storage=dom.window.sessionStorage;
  storage.setItem(SESSION_KEY,JSON.stringify({public:true,dataset:"real"}));
  const fixture=JSON.parse(readFileSync(new URL("../web/data/capture-request-example.json",import.meta.url),"utf8"));
  const requests=[],mapEvents=new Map(),ui=mainUiHarness();let sessions=0,resets=0,panel;
  const settle=async()=>{for(let n=0;n<5;n++)await new Promise(resolve=>setImmediate(resolve));};
  const fetchImpl=async(path,options={})=>{
    requests.push({path,...options});
    if(path==="/api/photo-mode")return Response.json({mode:"shared",auth:"public"});
    if(path==="/api/v1/session")return ++sessions<=failures ? new Response(null,{status:503})
      : Response.json({access_mode:"public",datasets:["real","simulation"]});
    if(path==="/api/v1/catalog")return Response.json({...fixture.catalog,dataset_id:options.headers["X-Dataset-Id"]});
    if(path.startsWith("/api/v1/roads/status"))return Response.json({items:[],next_cursor:null});
    throw new Error(`예상하지 않은 HTTP: ${path}`);
  };
  const request=(path,options={})=>apiFetch(path,{...options,storage:options.storage ?? storage,fetchImpl});
  const access=createCctvPhotoAccess({storage,fetchImpl,request});
  const reset=access.reset;access.reset=()=>{resets++;reset();};
  const store=createSharedPhotoWidths({base:{get:()=>({}),subscribe:()=>()=>{},start(){},stop(){}},
    request:(path,options)=>access.readWidths(path,options),schedule:()=>1,cancel(){}});
  const photos={ready:Promise.resolve(),onMarkerClick(){},attachToMap(){},getCatalog:()=>({groups:[]}),
    subscribeCatalog:()=>()=>{},refreshSharedPhotos(){},setCaptureScope(){},replaceCapturePhotos(){return true;}};
  t.after(()=>{mapEvents.get("remove")?.();access.destroy();store.stop();dom.window.close();});
  const source=readFileSync(new URL("../web/js/main.js",import.meta.url),"utf8").replace(/^import .+;\r?$/gm,"");
  await vm.runInNewContext(`(async()=>{\n${source}\n})()`,{
    ...ui.globals,S:{DATA:{},map:{on:(name,fn)=>mapEvents.set(name,fn)}},CONFIG:{markers:[]},getCctvIconUrl:()=>"",
    document:dom.window.document,window:dom.window,roadWidths:store,stopRoadWidthsOnPageHide(){},cctvPhotoAccess:access,
    createPhotoReview:reviewStub,createCctvPhotoSupport:()=>photos,startMap:async()=>{},initPanelResize(){},initPanelCollapse(){},
    createCapturePanel:options=>(panel=createCapturePanel({...options,request,session:()=>readSession(storage)})),
    mountPublicDataset:(host,options)=>mountPublicDataset(host,{...options,storage}),
  });
  await settle();
  const select=()=>dom.window.document.querySelector('.api-public-dataset [role="radiogroup"]');
  for(let attempt=0;attempt<failures;attempt++){
    assert.equal(select(),null,"연결 실패를 성공한 공개 연결로 표시하지 않는다");
    const retry=panel.element.querySelector('[data-capture="retry"]');assert.equal(retry.hidden,false);
    retry.click();await settle();
  }
  assert.ok(select(),"재시도 성공도 초기 성공과 같은 데이터셋 선택란을 만든다");
  assert.equal(select().value,"real");
  await store.refreshShared({once:true});
  assert.equal(requests.filter(call=>call.path.startsWith("/api/v1/roads/status")).at(-1).headers["X-Dataset-Id"],"real");
  for(let n=0;n<2;n++){await panel.refreshConnection();await settle();}
  assert.equal(dom.window.document.querySelectorAll('.api-public-dataset').length,1,"재연결할 때 선택란을 중복 생성하지 않는다");
  const before=requests.length;
  select().value="simulation";select().dispatchEvent(new dom.window.Event("change"));await settle();
  assert.equal(resets,1,"재연결 횟수와 무관하게 change 처리는 한 번만 실행한다");
  const switched=requests.slice(before),roads=switched.filter(call=>call.path.startsWith("/api/v1/roads/status"));
  assert.equal(roads.length,1,"데이터셋 전환으로 도로 상태를 한 번 요청한다");
  assert.equal(roads[0].headers["X-Dataset-Id"],"simulation");
  assert.ok(switched.every(call=>call.credentials==="omit" && call.headers.Authorization===undefined));
  assert.equal(select().value,"simulation");
  assert.equal(dom.window.document.querySelectorAll('.api-public-dataset').length,1);
  const finalCount=requests.length;await settle();assert.equal(requests.length,finalCount,"연결 알림이 재조회 반복을 만들지 않는다");
});

for(const swapped of [true,false])test(swapped
  ? "팀 추가 CCTV 지점을 바꿔 끼운 뒤 공용 사진 목록을 한 번 더 읽는다(DECISIONS §455)"
  : "팀 추가 CCTV 지점이 그대로면 공용 사진 목록을 더 읽지 않는다",async()=>{
  const source=readFileSync(new URL("../web/js/main.js",import.meta.url),"utf8").replace(/^import .+;\r?$/gm,"");
  const capture=captureHarness(),ui=mainUiHarness(),refreshes=[],datasets=[];
  let finishSwap;
  const swap=new Promise(resolve=>{finishSwap=resolve;});
  const photos={ready:Promise.resolve(),onMarkerClick(){},attachToMap(){},getCatalog:()=>({groups:[]}),
    subscribeCatalog:()=>()=>{},refreshSharedPhotos(options){refreshes.push(options);},
    holdShared(){},releaseShared(){},syncReviewSigns(){}};
  const settle=()=>new Promise(resolve=>setImmediate(resolve));
  await vm.runInNewContext(`(async()=>{\n${source}\n})()`,{
    ...ui.globals,
    // 공용 사진 목록이 지점 파일보다 먼저 도착하는 순서를 만든다.
    createRealCctvSites:()=>({setDataset(dataset){datasets.push(dataset);return swap;}}),
    S:{DATA:{},map:{on(){}}},CONFIG:{markers:[]},getCctvIconUrl:()=>"",
    window:{addEventListener(){},removeEventListener(){}},
    document:{getElementById:id=>id==="veh" ? Object.assign(new EventTarget(),{after(){}}) : null,
      createElement:()=>({setAttribute(){}})},
    cctvPhotoAccess:{connection:async()=>({mode:"shared",dataset:"real",serverSession:false}),reset(){},cancelAnalyses(){}},
    roadWidths:{start(){},stop(){},getVehicleSelection:()=>({id:"fallback-vehicle"}),subscribe:()=>()=>{},
      pauseShared(){},resumeShared(){},refreshShared(){}},
    stopRoadWidthsOnPageHide(){},createPhotoReview:reviewStub,createCctvPhotoSupport:()=>photos,
    startMap:async options=>options.initOD(),initOD:()=>({}),initPanelResize(){},initPanelCollapse(){},
    createCapturePanel:capture.create,mountTokenForm(){},
  });
  await settle();
  assert.deepEqual(datasets,["real"]);
  assert.equal(refreshes.length,1,"연결 직후의 첫 조회는 지점 파일을 기다리지 않는다");
  finishSwap(swapped);await settle();
  assert.equal(refreshes.length,swapped ? 2 : 1);
  if(swapped)assert.equal(refreshes.at(-1)?.reset,false,"이미 받은 사진은 비우지 않고 다시 묶는다");
});
