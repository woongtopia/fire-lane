/* 기본 진입점의 실제 연결만 실행한다. 지도·목록 내부 동작은 각 모듈의 회귀 검사에 둔다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import vm from "node:vm";
import {createSharedPhotoWidths} from "../web/js/demo/shared-photo-widths.js";
import {ANALYSIS_DEFAULTS} from "../web/js/api-client.js";
import {sharedResultTarget} from "../web/js/ui/photo-evidence.js";

function captureHarness(){
  const calls={options:[],destinations:[],vehicles:0,connections:0,pauses:0,resumes:0,destroys:0,sources:[]};
  let exampleSource,state=null;
  const panel={
    updateDestination(point){calls.destinations.push(point);},refreshVehicle(){calls.vehicles++;},
    refreshConnection(){calls.connections++;},pause(){calls.pauses++;},resume(){calls.resumes++;},
    destroy(){calls.destroys++;},loadSource(photo){calls.sources.push(photo);return exampleSource;},getState:()=>state,
  };
  return {calls,panel,create:options=>{calls.options.push(options);return panel;},
    setExampleSource:value=>{exampleSource=value;},setState:value=>{state=value;}};
}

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
  const photos={ready:Promise.resolve(),onMarkerClick(){},attachToMap(){},getCatalog:()=>({groups:[]}),subscribeCatalog:()=>()=>{}};
  await vm.runInNewContext(`(async()=>{\n${source}\n})()`,{
    S:{DATA:{},map:{on(){}}},CONFIG:{markers:[]},getCctvIconUrl:()=>"",
    window:{addEventListener(){},removeEventListener(){}},document:{getElementById:()=>null},
    roadWidths:store,stopRoadWidthsOnPageHide:()=>store.stop(),cctvPhotoAccess:{},
    createPhotoReview:()=>({destroy(){}}),createCctvPhotoSupport:options=>{support=options;return photos;},
    startMap:async()=>{},initPanelResize(){},initPanelCollapse(){},createCapturePanel:captureHarness().create,
  });
  await new Promise(resolve=>setImmediate(resolve));
  // /photos에서 다시 읽은 사진에는 이 탭의 작업·촬영 회차 결과가 없다.
  const photo={shared:true,dataset:"simulation",photoId:"saved-photo",roadId:"r1",analysis:null};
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
  const capture=captureHarness();
  const store=createSharedPhotoWidths({base:{get:()=>({}),subscribe:()=>()=>{},start(){},stop(){}},
    schedule:()=>1,cancel(){},request:async path=>path==="/catalog"
      ? {dataset_id:"real",vehicle_profiles:[vehicle]}
      : hold ? new Promise(resolve=>{finishStatus=resolve;}) : {items:[status("old")],next_cursor:null}});
  t.after(()=>store.stop());
  store.subscribe(()=>observations.push([shownPhoto,store.get("r1").road?.road_status?.analysis_result_id]));
  const photos={ready:Promise.resolve(),onMarkerClick(){},attachToMap(){},getCatalog:()=>({groups:[]}),
    subscribeCatalog:()=>()=>{},refreshSharedPhotos(){},applyAnalysis(event){shownPhoto=event.photo.photoId;return true;}};
  await vm.runInNewContext(`(async()=>{\n${source}\n})()`,{
    S:{DATA:{},map:{on:(name,fn)=>mapEvents.set(name,fn)}},CONFIG:{markers:[]},getCctvIconUrl:()=>"",
    window:{addEventListener:(name,fn)=>windowEvents.set(name,fn),removeEventListener:name=>windowEvents.delete(name)},
    document:{getElementById:()=>null},roadWidths:store,stopRoadWidthsOnPageHide:()=>store.stop(),
    cctvPhotoAccess:{cancelAnalyses(){cancelled++;}},createPhotoReview:()=>({destroy(){}}),
    createCctvPhotoSupport:options=>{support=options;return photos;},
    startMap:async options=>options.initOD(),initOD:options=>{endpoints=options.onEndpointsChange;return {refresh(){}};},
    initPanelResize(){},initPanelCollapse(){},
    createCapturePanel:capture.create,
  });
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
  assert.equal(cancelled,1);
  assert.deepEqual(capture.calls.destinations,[{c:[2,2]}],"도착지 변경은 촬영 요청 패널에도 전달한다");
  late({items:[status("late")],next_cursor:null});await flush();
  assert.equal(shownPhoto,"new-photo","이전 신고의 완료 응답은 사진을 바꾸지 않는다");
  const afterChange=finishStatus;
  endpoints({from:{c:[1,1]},to:null});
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
  assert.equal(windowEvents.size,0,"지도 제거 후에는 페이지 수명 주기 콜백도 남기지 않는다");
});

test("기본 지도는 방향·기울기를 유지하는 위치 이동과 현재 설치 자료·반경·도로·공통 CCTV 목록을 OD에 연결한다",async()=>{
  const source=readFileSync(new URL("../web/js/main.js",import.meta.url),"utf8")
    .replace(/^import .+;\r?$/gm,"");
  const sourceReads=[],S={DATA:{}},map={on(){}},events=[],sharedApi={fetchEvidence(){},
    loadSource:async photo=>{sourceReads.push(photo);return {url:`blob:actual-${photo.photoId}`};}},sharedRefreshes=[];
  const capture=captureHarness();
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
    S,CONFIG:{markers:[{id:"m-cctv",data:"hydrants",cover:{radius:10}},
      {id:"camera-sites",data:"cctv",cover:{radius:37}}]},getCctvIconUrl,
    window:{addEventListener(){},removeEventListener(){}},
    document:{getElementById:id=>id==="photo-analysis" ? evidenceButton : id==="od" ? odHost : null},
    maplibregl:{LngLat:class{constructor(lon,lat){this.c=[lon,lat];}distanceTo(other){
      assert.deepEqual(this.c,[127,37]);assert.deepEqual(other.c,[128,38]);return 150;
    }}},
    roadWidths:{start(){},stop(){},refreshShared(){sharedRefreshes.push(true);}},stopRoadWidthsOnPageHide(){},
    cctvPhotoAccess:sharedApi,
    createPhotoReview(options){assert.equal(options.fetchImpl,sharedApi.fetchEvidence);return {destroy(){}};},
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
  assert.equal(evidenceButton.disabled,false);
  evidenceButton.click();assert.deepEqual(openedSites,["camera-a"]);
  groups=[];catalogListener();assert.equal(evidenceButton.disabled,true);
  groups=[{siteId:"camera-b",photos:[{url:"./later.jpg"}]}];catalogListener();
  assert.equal(evidenceButton.disabled,false,"비동기 공유 사진 도착 시 분석 진입 버튼을 다시 활성화한다");
  evidenceButton.click();assert.deepEqual(openedSites,["camera-a","camera-b"]);
  const nextCameras=[{id:"updated-camera"}],nextRoads=[{id:"updated-road"}];
  S.DATA.cctv={features:nextCameras};S.DATA.segRaw=nextRoads;
  assert.equal(captureOptions.getCctvs(),nextCameras,"촬영 대상은 최신 CCTV 설치 자료에서 선택한다");
  assert.equal(routeOptions.getNearbyCctvs().cctvFeatures,nextCameras);
  assert.equal(supportOptions.getNearbyRoads().features,nextRoads,"사진 없는 CCTV도 최신 도로 자료를 받는다");
});

test("촬영 연결 설정을 갱신하고 활성 촬영의 페이지 복구에서 전역 도로 조회를 재개하지 않는다",async()=>{
  const source=readFileSync(new URL("../web/js/main.js",import.meta.url),"utf8").replace(/^import .+;\r?$/gm,"");
  const capture=captureHarness(),windowEvents=new Map(),mounted=[];
  const calls={reset:0,photos:0,roads:[],resumes:0},vehicleHost={after:section=>mounted.push(section)};
  let connectionOptions,endpoints;
  const photos={ready:Promise.resolve(),onMarkerClick(){},attachToMap(){},getCatalog:()=>({groups:[]}),
    subscribeCatalog:()=>()=>{},refreshSharedPhotos(){calls.photos++;}};
  await vm.runInNewContext(`(async()=>{\n${source}\n})()`,{
    S:{DATA:{},map:{on(){}}},CONFIG:{markers:[]},getCctvIconUrl:()=>"",
    window:{addEventListener:(name,fn)=>windowEvents.set(name,fn),removeEventListener(){}},
    document:{getElementById:id=>id==="veh" ? vehicleHost : null,createElement:()=>({
      setAttribute(name,value){assert.equal(name,"aria-label");assert.equal(value,"공통 사진 API 연결");},
    })},
    cctvPhotoAccess:{connection:async()=>({mode:"shared",serverSession:false}),reset(){calls.reset++;}},
    roadWidths:{start(){},stop(){},getVehicleSelection:()=>({id:"fallback-vehicle"}),
      pauseShared(){},resumeShared(){calls.resumes++;},refreshShared:options=>calls.roads.push(options)},
    stopRoadWidthsOnPageHide(){},createPhotoReview:()=>({destroy(){}}),createCctvPhotoSupport:()=>photos,
    startMap:async options=>options.initOD(),initOD:options=>{endpoints=options.onEndpointsChange;return {};},
    initPanelResize(){},initPanelCollapse(){},createCapturePanel:capture.create,
    mountTokenForm(host,options){assert.equal(host,mounted[0]);connectionOptions=options;},
  });
  await new Promise(resolve=>setImmediate(resolve));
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
  assert.equal(calls.resumes,0,"현재 도착지 촬영 중에는 전역 도로 상태 조회를 다시 시작하지 않는다");
  windowEvents.get("pagehide")({persisted:true});
  windowEvents.get("pageshow")({persisted:true});
  assert.equal(capture.calls.pauses,1);assert.equal(capture.calls.resumes,1);
  assert.equal(calls.resumes,0,"페이지 복구에서도 활성 촬영의 요청 범위를 유지한다");
  capture.setState(null);
  capture.panel.ownsRoadPolling=()=>true;
  endpoints({from:{c:[1,1]},to:{c:[3,3]}});
  windowEvents.get("pageshow")({persisted:true});
  assert.equal(calls.resumes,0,"예시 종료 후 context가 없어도 패널이 조회를 담당하면 실제 전역 API를 재개하지 않는다");
  capture.panel.ownsRoadPolling=()=>false;
  windowEvents.get("pageshow")({persisted:true});
  assert.equal(calls.resumes,1,"촬영 범위가 없을 때는 기존 도로 상태 조회를 재개한다");
});

for(const mode of ["shared","local"])test(`${mode} 사진 목록이 늦게 도착하거나 비워지면 상단 사진 버튼을 갱신하고 지도 제거 시 구독을 해제한다`,async()=>{
  const source=readFileSync(new URL("../web/js/main.js",import.meta.url),"utf8")
    .replace(/^import .+;\r?$/gm,"");
  const listeners=new Set(),mapEvents=new Map(),buttonEvents=new Map(),openedSites=[];
  const capture=captureHarness();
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
    S,CONFIG:{markers:[]},getCctvIconUrl:()=>"",
    window:{addEventListener(){},removeEventListener(){}},
    document:{getElementById:id=>id==="photo-analysis" ? evidenceButton : null},
    roadWidths:{start(){},stop(){}},stopRoadWidthsOnPageHide(){},
    cctvPhotoAccess:{connection:async()=>({mode,serverSession:true,dataset:mode==="shared" ? "simulation" : "real"})},
    createPhotoReview:()=>({destroy(){}}),createCctvPhotoSupport:()=>photos,startMap:async()=>{},initPanelResize(){},initPanelCollapse(){},
    createCapturePanel:capture.create,
  });
  assert.equal(evidenceButton.disabled,true,"목록을 기다리는 동안 사진 버튼을 비활성화한다");
  resolveReady();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(refreshes,1,"정적 목록 준비 뒤 저장된 사진 목록을 요청한다");
  resolveList([{siteId:"camera-a",photos:[{url:"./first.jpg"}]}]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(evidenceButton.disabled,false,"나중에 받은 사진 1건으로 버튼이 활성화된다");
  replaceGroups([{siteId:"camera-a",photos:[]},{siteId:"camera-b",photos:[{url:"./latest.jpg"}]}]);
  buttonEvents.get("click")();
  assert.deepEqual(openedSites,["camera-b"],"클릭 시 초기 사진 대신 최신 목록의 첫 사진을 연다");
  replaceGroups([{siteId:"camera-b",photos:[]}]);
  assert.equal(evidenceButton.disabled,true,"사진이 모두 없어지면 다시 비활성화한다");
  replaceGroups([{siteId:"camera-c",photos:[{url:"./restored.jpg"}]}]);
  assert.equal(evidenceButton.disabled,false,"사진 재등록 뒤에도 버튼을 갱신한다");
  mapEvents.get("remove")();
  assert.equal(capture.calls.destroys,1,"지도 제거 시 촬영 반복과 요청 결과 연결도 해제한다");
  assert.equal(listeners.size,0,"지도 제거 시 카탈로그 구독을 해제한다");
  assert.equal(buttonEvents.has("click"),false,"지도 제거 시 사진 버튼의 클릭 처리도 해제한다");
  replaceGroups([]);
  assert.equal(evidenceButton.disabled,false,"제거한 지도의 버튼은 이후 목록 알림에 반응하지 않는다");
});
