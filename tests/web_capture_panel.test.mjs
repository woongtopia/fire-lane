import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import vm from "node:vm";
import {createCapturePanel} from "../web/js/ui/capture-panel.js";
import {createCaptureExample} from "../web/js/ui/capture-example.js";
import {createSharedPhotoWidths} from "../web/js/demo/shared-photo-widths.js";
import {apiFetch} from "../web/js/api-client.js";
import {createCaptureExecutor} from "../web/js/ui/capture-executor.js";

const {JSDOM}=createRequire(import.meta.url)("jsdom");
const data=JSON.parse(readFileSync(new URL("../web/data/capture-request-example.json",import.meta.url),"utf8"));
globalThis.CONFIG=vm.runInNewContext(readFileSync(new URL("../web/config.js",import.meta.url),"utf8")+"\nCONFIG;");
const {S}=await import("../web/js/state.js");
const {widthEdgePolicy}=await import("../web/js/road-assessment/width-policy.js");
const {computeRouteChoices}=await import("../web/js/ui/route.js");
const {initVehicleSelect}=await import("../web/js/ui/vehicle.js");
const {createVehicleAssessment}=await import("../web/js/ui/vehicle-assessment.js");
const settle=async()=>{for(let n=0;n<4;n++)await new Promise(resolve=>setImmediate(resolve));};
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const SCENE_FINGERPRINT="a".repeat(64),OLD_FINGERPRINT="b".repeat(64);
const savedScenario=(id,name=id,fingerprint=SCENE_FINGERPRINT)=>({scenario_id:id,name,scene_fingerprint:fingerprint});
const versionResponse=(fingerprint=SCENE_FINGERPRINT)=>Response.json({format:"firelane.scene3d-version",version:1,scene_fingerprint:fingerprint});

async function setup(t,{dataset="real",read,connect,session,exampleData=data,integratedVehicle=false,incidentOptions={},
  scenarioRead=async()=>({items:[savedScenario(exampleData.scenario_id)],next_cursor:null}),sceneVersion=async()=>versionResponse(),
  executorId=exampleData.executor_tab_id,prepareWindow=()=>{},cameraIds=[...new Set(exampleData.directions.map(item=>item.camera_id))]}={}){
  t.mock.timers.enable({apis:["setTimeout","Date"],now:Date.UTC(2026,9,29)});
  const dom=new JSDOM('<!doctype html><div id="veh"></div><div id="host"></div>',{url:"http://localhost:8080/index.html"});
  prepareWindow(dom.window);
  const actualCalls=[],photoPackets=[],photoScopes=[],opens=[],refreshPhotos=[],destinationCalls=[],versionCalls=[];
  const executorCalls={ensure:[],reset:0,open:0,destroy:0};let executorStatus;
  let selectedVehicle=exampleData.catalog.vehicle_profiles[0].id,cancelCount=0;
  const actualRequest=async(path,options={})=>{
    actualCalls.push({path,...options});
    if(path==="/scenarios")return scenarioRead(options);
    if(read)return read(path,options);
    if(path==="/catalog")return {...structuredClone(exampleData.catalog),dataset_id:dataset};
    if(path==="/roads/status")return {items:[],next_cursor:null};
    throw new Error(`예상하지 않은 실제 API: ${path}`);
  };
  const store=createSharedPhotoWidths({base:{get:()=>({connection:"online",source:"snapshot",road:null}),
    subscribe:()=>()=>{},start:async()=>{},stop(){}},request:actualRequest});
  const pauses=[],resumes=[];
  const pause=store.pauseShared,resume=store.resumeShared;
  store.pauseShared=(options)=>{pauses.push(options);return pause(options);};
  store.resumeShared=()=>{resumes.push(true);return resume();};
  const photos={setCaptureScope:scope=>{photoScopes.push(scope);},
    replaceCapturePhotos:packet=>{photoPackets.push(structuredClone(packet));return true;},
    openSite:(siteId,options)=>opens.push({siteId,options}),
    refreshSharedPhotos:async()=>{refreshPhotos.push(true);}};
  const access={connection:connect || (async()=>({mode:"shared",dataset,serverSession:true})),cancelAnalyses:()=>{cancelCount++;}};
  let panel,assessment,unsubscribeVehicle;
  const globals=new Map(),savedVehicle=S.vehicle;
  if(integratedVehicle){
    for(const key of ["document","window","fetch"])globals.set(key,Object.getOwnPropertyDescriptor(globalThis,key));
    globalThis.document=dom.window.document;globalThis.window=dom.window;
    globalThis.fetch=async()=>({ok:true,json:async()=>({profiles:[{id:"pump_medium",width:2500},
      {id:"ambulance_current_example",width:1995}],turn_radius_verified:false})});
    await initVehicleSelect();
    const refresh=()=>{
      if(!assessment)return;
      assessment.update(assessment.overview([]));void panel?.refreshVehicle();
    };
    assessment=createVehicleAssessment(refresh,{photoStore:store});
    unsubscribeVehicle=store.subscribe(refresh);
  }
  panel=createCapturePanel({host:dom.window.document.getElementById("host"),photos,roadWidths:store,access,
    getCctvs:()=>cameraIds.map(id=>({type:"Feature",
      properties:{cctv_site_id:id},geometry:{type:"Point",coordinates:[data.destination.lon,data.destination.lat]}})),
    distance:()=>1,getVehicleProfileId:()=>integratedVehicle ? assessment.captureVehicleProfileId() : selectedVehicle,
    setDestination:point=>{destinationCalls.push(point);void panel.updateDestination(point);},
    createExecutor:options=>{executorStatus=options.onChange;return {
      ensure:scope=>{executorCalls.ensure.push(scope);return true;},
      reset:()=>{executorCalls.reset++;executorStatus({status:"idle",message:"",canOpen:false});},
      open:()=>{executorCalls.open++;return true;},destroy:()=>{executorCalls.destroy++;},
    };},
    request:actualRequest,session,...incidentOptions,loadExample:async()=>structuredClone(exampleData),
    fetchImpl:(url,options)=>{
      assert.equal(String(url),"http://localhost:8080/scene3d/integrated/scene-version.json");
      versionCalls.push({url,options});return sceneVersion(url,options);
    }});
  t.after(()=>{
    unsubscribeVehicle?.();assessment?.destroy();panel.destroy();store.stop();dom.window.close();
    if(integratedVehicle){S.vehicle=savedVehicle;
      for(const [key,descriptor] of globals)if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}
  });
  await settle();
  const find=name=>panel.element.querySelector(`[data-capture="${name}"]`);
  const change=async(name,value)=>{find(name).value=value;find(name).dispatchEvent(new dom.window.Event("change"));await settle();};
  const click=async name=>{find(name).click();await settle();};
  // 기존 합성 전송기의 고정 ID는 수동 설정으로 명시한다. 제품 자동 ID와 혼동하지 않는다.
  if(executorId!==null)await change("executor",executorId);
  return {panel,store,photos,actualCalls,photoPackets,photoScopes,opens,refreshPhotos,destinationCalls,pauses,resumes,assessment,
    executorCalls,executorStatus:value=>executorStatus(value),window:dom.window,versionCalls,
    find,change,click,setVehicle:id=>{selectedVehicle=id;},get cancelCount(){return cancelCount;},
    selectVehicle:async id=>{const select=dom.window.document.querySelector("#veh select");select.value=id;
      select.dispatchEvent(new dom.window.Event("change"));await settle();},
    vehicleSelect:()=>dom.window.document.querySelector("#veh select"),
    advance:async ms=>{t.mock.timers.tick(ms);await settle();}};
}

test("팀 목록 준비를 기다리는 서버 연결에서 예시로 바꾸면 예시 촬영은 기다리지 않는다",async t=>{
  const pending=deferred();let preparations=0;
  const f=await setup(t,{dataset:"simulation",incidentOptions:{prepareCctvs:()=>{preparations++;return pending.promise;}}});
  assert.equal(preparations,1);
  await f.change("mode","example");
  await f.click("location");
  assert.equal(f.panel.getState().status,"running");
  const requestId=f.panel.getState().requestId;
  assert.equal(preparations,1,"예시 모드는 서버 CCTV 목록을 요구하지 않는다");
  pending.resolve();await settle();
  assert.equal(f.panel.getState().requestId,requestId,"늦은 이전 서버 연결이 예시 회차를 바꾸지 않는다");
});

test("사진별 시간이 붙은 서버 회차도 사진·분석·도로·다음 촬영 탭을 연결한다",async t=>{
  const api=createCaptureExample(structuredClone(data));
  const timings={capture_ms:0,registration_ms:20,analysis_ms:null};
  const f=await setup(t,{dataset:"simulation",read:async(path,options={})=>{
    const response=await api.request(path,options);
    return path.startsWith("/capture-requests/") && !options.method
      ? {...response,items:response.items.map(item=>({...item,...timings}))} : response;
  }});
  await f.change("scenario",data.scenario_id);
  await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]});await settle();
  assert.equal(f.panel.getState().status,"running");
  const firstId=f.panel.getState().requestId;
  const checkTimes=()=>{
    const photos=f.photoPackets.at(-1).photos;assert.ok(photos.length>0);
    for(const photo of photos)for(const [key,value] of Object.entries(timings))assert.equal(photo.captureItem[key],value);
  };
  checkTimes();await f.advance(2000);
  assert.equal(f.panel.getState().status,"completed");checkTimes();
  assert.match(f.find("items").textContent,/분석 완료/);
  const roadId=data.directions.find(item=>item.obstacle_target).road_segment_id;
  assert.equal(f.store.get(roadId).road.road_status.ai_color,"green");
  f.find("items").querySelector("button").click();assert.equal(f.opens.length,1);
  await f.advance(13000);
  assert.notEqual(f.panel.getState().requestId,firstId);
  assert.equal(f.panel.getState().status,"running");
  assert.deepEqual(f.executorCalls.ensure.at(-1),{scenarioId:data.scenario_id,executorTabId:data.executor_tab_id});
});

test("새 문서는 복사된 촬영 탭 대신 새 UUID를 쓰고 HTTP 환경·수동 설정을 구분한다",async t=>{
  const fixture=structuredClone(data),api=createCaptureExample(fixture);
  const f=await setup(t,{dataset:"simulation",read:api.request,executorId:null,prepareWindow:win=>{
    win.sessionStorage.setItem("firelane.capture.executor","tab-copied");
    Object.defineProperty(win.crypto,"randomUUID",{value:undefined});
  }});
  const id=f.find("executor").value;
  assert.match(id,/^tab-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  assert.notEqual(id,"tab-demo-1");assert.notEqual(id,"tab-copied");
  assert.deepEqual(f.executorCalls.ensure,[],"실제 촬영 대상을 정하기 전에는 3D 탭을 열지 않는다");
  fixture.executor_tab_id=id;
  await f.change("scenario",fixture.scenario_id);
  await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]});await settle();
  const post=f.actualCalls.find(call=>call.path==="/capture-requests" && call.method==="POST");
  assert.equal(post.body.executor_tab_id,id);
  assert.deepEqual(f.executorCalls.ensure.at(-1),{scenarioId:fixture.scenario_id,executorTabId:id});
  fixture.executor_tab_id="tab-manual";await f.change("executor","tab-manual");
  await f.change("mode","example");assert.equal(f.find("executor").value,data.executor_tab_id);
  await f.change("mode","server");assert.equal(f.find("executor").value,"tab-manual");
  const otherDom=new JSDOM('<div id="host"></div>',{url:f.window.location.href});
  otherDom.window.sessionStorage.setItem("firelane.capture.executor",id);
  const other=createCapturePanel({host:otherDom.window.document.querySelector("#host"),photos:f.photos,roadWidths:f.store,
    access:{connection:async()=>({mode:"local",dataset:"real"})},
    createExecutor:()=>({reset(){},destroy(){}})});
  assert.notEqual(other.element.querySelector('[data-capture="executor"]').value,id);
  other.destroy();otherDom.window.close();
  assert.equal(f.window.sessionStorage.getItem("firelane.capture.executor"),"tab-manual");
});

test("실제 회차 시작의 팝업 차단 안내와 열기 버튼은 접힌 설정 밖에 표시한다",async t=>{
  const opened=[],api=createCaptureExample(structuredClone(data));let allowOpen=false;
  const f=await setup(t,{dataset:"simulation",read:api.request,incidentOptions:{
    createExecutor:options=>createCaptureExecutor({...options,Channel:null,
      openWindow:(url,name)=>{opened.push({url,name});return allowOpen ? {closed:false} : null;}}),
  }});
  await f.change("scenario",data.scenario_id);
  await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]});await settle();
  await f.advance(300);
  const button=f.find("executor-open"),status=f.find("executor-status");
  assert.equal(opened.length,1);assert.equal(button.hidden,false);assert.equal(status.hidden,false);
  assert.equal(button.closest("details"),null);assert.equal(status.closest("details"),null);
  assert.match(status.textContent,/열리지 않았습니다/);
  allowOpen=true;button.click();assert.equal(opened.length,2,"사용자 클릭 안에서 즉시 연다");
  assert.deepEqual(opened[0],opened[1]);assert.equal(button.hidden,true);
  const url=new URL(opened[0].url);assert.equal(url.origin,"http://localhost:8080");
  assert.equal(url.searchParams.get("scenario_id"),data.scenario_id);
  assert.equal(url.searchParams.get("executor_tab_id"),data.executor_tab_id);
  await f.advance(2000);
  assert.equal(f.panel.getState().status,"completed","탭 연결 안내가 기존 결과 수신을 막지 않는다");
  assert.ok(f.photoPackets.at(-1).photos.length>0);
});

for(const field of ["scenario","executor"]){
  test(`${field} 입력 중인 다음 회차도 서버에 제출한 설정으로 3D를 연결한다`,async t=>{
    const api=createCaptureExample(structuredClone(data));
    const f=await setup(t,{dataset:"simulation",read:api.request});
    await f.change("scenario",data.scenario_id);
    await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]});await settle();
    await f.advance(2000);
    f.find(field).focus();f.find(field).value="unfinished-input";
    f.find(field).dispatchEvent(new f.window.Event("input"));
    await f.advance(13000);
    const posts=f.actualCalls.filter(call=>call.path==="/capture-requests" && call.method==="POST");
    assert.equal(posts.length,2);assert.equal(f.window.document.activeElement,f.find(field));
    for(const post of posts){
      assert.equal(post.body.scenario_id,data.scenario_id);assert.equal(post.body.executor_tab_id,data.executor_tab_id);
    }
    assert.deepEqual(f.executorCalls.ensure.at(-1),{
      scenarioId:posts.at(-1).body.scenario_id,executorTabId:posts.at(-1).body.executor_tab_id,
    });
    f.executorStatus({status:"blocked",message:"팝업 차단",canOpen:true});
    f.find("executor-open").click();
    assert.equal(f.executorCalls.open,1,"수동 열기도 입력 중인 값 대신 현재 제출 회차의 연결을 연다");
  });
}

test("출발지 변경으로 새 회차를 접수해도 같은 설정의 준비 중 3D 창을 재로드하지 않는다",async t=>{
  const opened=[],api=createCaptureExample(structuredClone(data));
  const f=await setup(t,{dataset:"simulation",read:api.request,incidentOptions:{
    createExecutor:options=>createCaptureExecutor({...options,Channel:null,
      openWindow:(url,name)=>{opened.push({url,name});return {closed:false};}}),
  }});
  await f.change("scenario",data.scenario_id);
  const point={c:[data.destination.lon,data.destination.lat]};
  await f.panel.updateDestination(point,"station-a-to-site");await f.advance(300);
  assert.equal(opened.length,1);
  await f.panel.updateDestination(point,"station-b-to-site");await f.advance(300);
  const posts=f.actualCalls.filter(call=>call.path==="/capture-requests" && call.method==="POST");
  assert.equal(posts.length,2);assert.notEqual(posts[0].body.context_id,posts[1].body.context_id);
  assert.equal(opened.length,1,"3D 응답 전 경로를 바꿔도 창 초기화를 다시 시작하지 않는다");
});

for(const action of ["관제 종료","예시 전환","공유 신고 보기","페이지 중단","정리"]){
  test(`${action} 뒤 대기하던 자동 열기는 실행되지 않는다`,async t=>{
    const opened=[],api=createCaptureExample(structuredClone(data));let observer=false;
    const f=await setup(t,{dataset:"simulation",read:api.request,incidentOptions:{isIncidentObserver:()=>observer,
      createExecutor:options=>createCaptureExecutor({...options,Channel:null,
        openWindow:url=>{opened.push(url);return {closed:false};}}),
    }});
    await f.change("scenario",data.scenario_id);
    await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]});await settle();
    if(action==="관제 종료")await f.panel.endSituation();
    else if(action==="예시 전환")await f.change("mode","example");
    else if(action==="공유 신고 보기"){observer=true;await f.panel.refreshVehicle();}
    else if(action==="페이지 중단")f.panel.pause();
    else f.panel.destroy();
    await f.advance(1000);assert.deepEqual(opened,[]);
  });
}

test("저장 시나리오 목록을 끝까지 읽고 직접 입력한 ID와 촬영 상태를 유지한다",async t=>{
  let refreshed=0;
  const f=await setup(t,{dataset:"simulation",incidentOptions:{onScenarioRefresh:()=>refreshed++},
    scenarioRead:async options=>options.query.cursor
      ? {items:[savedScenario("older","시나리오 1")],next_cursor:null}
      : {items:[savedScenario("newer","시나리오 2")],next_cursor:"previous"},
    read:async(path,options)=>{
      if(path==="/catalog")return data.catalog;
      throw new Error("예상하지 않은 요청 "+path);
    }});
  f.find("scenario").value="entered";
  await f.click("scenario-reload");
  const choices=[...f.panel.element.querySelectorAll("datalist option")];
  assert.deepEqual(choices.map(row=>[row.value,row.label]),[["newer","시나리오 2"],["older","시나리오 1"]]);
  assert.equal(f.find("scenario").value,"entered");assert.equal(refreshed,1);
  assert.ok(!f.actualCalls.some(call=>call.method==="POST"));
});

test("시나리오를 고르지 않으면 서버 목록에서 자동 선택해 출발지·도착지만으로 촬영을 접수한다",async t=>{
  const api=createCaptureExample(structuredClone(data));
  const selections=[];
  const f=await setup(t,{dataset:"simulation",incidentOptions:{onScenarioChange:event=>selections.push(event)},
    scenarioRead:async options=>options.query.cursor
      ? {items:[savedScenario("older","시나리오 1")],next_cursor:null}
      : {items:[savedScenario("newer","시나리오 2")],next_cursor:"previous"},read:api.request});
  // 연결만으로 첫 항목(최신)을 고르고 변경 알림을 보낸다. 사용자가 입력한 것은 없다.
  assert.equal(f.find("scenario").value,"newer");assert.deepEqual(selections,[{user:false}]);
  assert.match(f.find("scenario-notice").textContent,/자동 선택 · 시나리오 2/);
  assert.ok(!f.actualCalls.some(call=>call.method==="POST"),"도착지 전에는 접수하지 않는다");
  await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]});await settle();
  const post=f.actualCalls.find(call=>call.path==="/capture-requests" && call.method==="POST");
  assert.ok(post,"도착지만 정해도 촬영을 접수한다");assert.equal(post.body.scenario_id,"newer");
  // 직접 고른 시나리오는 기억했다가 다음 연결에서 비어 있으면 그것을 먼저 쓴다.
  await f.change("scenario","older");
  assert.deepEqual(selections.at(-1),{user:true});
  const storage=f.panel.element.ownerDocument.defaultView.localStorage;
  assert.equal(storage.getItem("firelane.capture.scenario"),"older");
  f.find("scenario").value="";
  await f.panel.refreshConnection();await settle();
  assert.equal(f.find("scenario").value,"older");
});

test("시나리오 목록을 읽지 못하면 자동 선택 없이 설정 확인 상태로 남고 촬영을 접수하지 않는다",async t=>{
  const api=createCaptureExample(structuredClone(data));
  const f=await setup(t,{dataset:"simulation",read:api.request,scenarioRead:async()=>{throw new Error("목록 읽기 실패");}});
  await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]});await settle();
  assert.equal(f.find("scenario").value,"");
  assert.match(f.find("scenario-notice").textContent,/목록 읽기 실패/);
  assert.match(f.find("status").textContent,/목록 읽기 실패/);
  assert.ok(!f.actualCalls.some(call=>call.method==="POST"));
});

test("최초 차량·분석 목록 조회 실패도 다시 시도 한 번으로 연결하고 선택한 도착지를 촬영한다",async t=>{
  const api=createCaptureExample(structuredClone(data));let ready=false;
  const f=await setup(t,{dataset:"simulation",read:async(path,options)=>{
    if(path==="/catalog" && !ready)throw new Error("목록 일시 오류");
    return api.request(path,options);
  }});
  assert.equal(f.panel.getState(),null);assert.equal(f.find("scenario").value,"");
  assert.equal(f.panel.element.querySelectorAll("datalist option").length,1);
  await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]});await settle();
  assert.ok(!f.actualCalls.some(call=>call.method==="POST"));
  ready=true;await f.click("retry");
  assert.notEqual(f.panel.getState(),null);
  assert.equal(f.panel.scenarioId(),data.scenario_id);
  assert.equal(f.actualCalls.filter(call=>call.path==="/capture-requests" && call.method==="POST").length,1);
  await f.advance(2000);
  assert.equal(f.panel.getState().status,"completed");assert.ok(f.photoPackets.at(-1).photos.length>0);
});

test("기억한 구형 ID와 최신 구형 저장본을 건너뛰고 호환 저장본을 자동 선택한다",async t=>{
  const api=createCaptureExample(structuredClone(data));
  const f=await setup(t,{dataset:"simulation",read:api.request,
    prepareWindow:win=>win.localStorage.setItem("firelane.capture.scenario","old"),
    scenarioRead:async()=>({items:[savedScenario("old","구형",OLD_FINGERPRINT),savedScenario(data.scenario_id,"호환")],next_cursor:null})});
  assert.equal(f.panel.scenarioId(),data.scenario_id);
  assert.equal(f.window.localStorage.getItem("firelane.capture.scenario"),data.scenario_id);
  assert.deepEqual([...f.panel.element.querySelectorAll("datalist option")].map(x=>x.value),[data.scenario_id]);
  await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]});await settle();
  assert.equal(f.actualCalls.find(x=>x.method==="POST").body.scenario_id,data.scenario_id);
  assert.equal(f.executorCalls.ensure.at(-1).scenarioId,data.scenario_id);
});

for(const fingerprint of [OLD_FINGERPRINT,null,"invalid"]){
  test(`호환 저장본 없음(${fingerprint})은 자동·수동 선택 모두 촬영과 3D 열기를 막는다`,async t=>{
    const api=createCaptureExample(structuredClone(data));
    const f=await setup(t,{dataset:"simulation",read:api.request,
      scenarioRead:async()=>({items:[savedScenario(data.scenario_id,"이전 저장본",fingerprint)],next_cursor:null})});
    await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]});await settle();
    assert.equal(f.find("scenario").value,"");assert.match(f.find("status").textContent,/맞는 저장 시나리오가 없습니다/);
    await f.change("scenario",data.scenario_id);
    assert.equal(f.panel.scenarioId(),data.scenario_id,"기존 신고와 저장 사진을 조회할 ID는 보존한다");assert.match(f.find("status").textContent,/자료 버전/);
    await f.click("executor-open");await f.advance(45000);
    assert.equal(f.actualCalls.filter(x=>x.method==="POST").length,0);
    assert.equal(f.executorCalls.ensure.length,0);assert.equal(f.executorCalls.open,0);
  });
}

test("목록에 없는 수동 ID는 촬영하지 않고 목록 갱신으로 확인한 뒤만 시작한다",async t=>{
  const api=createCaptureExample(structuredClone(data));let available=false;
  const f=await setup(t,{dataset:"simulation",read:api.request,
    scenarioRead:async()=>({items:available ? [savedScenario(data.scenario_id)] : [],next_cursor:null})});
  await f.change("scenario",data.scenario_id);
  await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]});await settle();
  assert.match(f.find("status").textContent,/서버 목록에서 확인하지 못했습니다/);
  assert.equal(f.actualCalls.filter(x=>x.method==="POST").length,0);
  available=true;await f.click("scenario-reload");
  assert.equal(f.actualCalls.filter(x=>x.method==="POST").length,1);
  assert.equal(f.panel.scenarioId(),data.scenario_id);
});

test("현재 버전 파일이 없으면 담당 신고의 복원 ID도 차단하고 다시 확인 후 재개한다",async t=>{
  const api=createCaptureExample(structuredClone(data));let available=false;
  const f=await setup(t,{dataset:"simulation",read:api.request,
    sceneVersion:async()=>available ? versionResponse() : new Response("not found",{status:404})});
  f.panel.restoreScenario(data.scenario_id);
  await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]});await settle();
  assert.equal(f.panel.scenarioId(),data.scenario_id);assert.match(f.find("status").textContent,/버전 정보가 서버에 없습니다/);
  assert.equal(f.actualCalls.filter(x=>x.method==="POST").length,0);assert.equal(f.executorCalls.ensure.length,0);
  available=true;await f.click("retry");
  assert.equal(f.actualCalls.filter(x=>x.method==="POST").length,1);
});

test("버전 재조회 중 기존 반복을 보류하고 변경된 버전이면 다음 회차를 보내지 않는다",async t=>{
  const api=createCaptureExample(structuredClone(data)),next=deferred();let reads=0;
  const f=await setup(t,{dataset:"simulation",read:api.request,sceneVersion:async()=>++reads===1 ? versionResponse() : next.promise});
  await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]});await f.advance(2000);
  const posts=f.actualCalls.filter(x=>x.method==="POST").length;
  await f.click("scenario-reload");await f.advance(45000);
  assert.equal(f.actualCalls.filter(x=>x.method==="POST").length,posts);
  next.resolve(versionResponse(OLD_FINGERPRINT));await settle();await f.advance(45000);
  assert.equal(f.actualCalls.filter(x=>x.method==="POST").length,posts);
  assert.equal(f.panel.scenarioId(),data.scenario_id);assert.match(f.find("status").textContent,/현재 3D와 달라/);
});

test("같은 버전 재조회는 마지막 사진을 유지하고 같은 촬영 문맥을 재개한다",async t=>{
  const api=createCaptureExample(structuredClone(data)),next=deferred();let reads=0;
  const f=await setup(t,{dataset:"simulation",read:api.request,sceneVersion:async()=>++reads===1 ? versionResponse() : next.promise});
  await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]});await f.advance(2000);
  const context=f.panel.getState().contextId,scopes=f.photoScopes.length;
  await f.click("scenario-reload");assert.equal(f.panel.getState().status,"held");assert.equal(f.photoScopes.length,scopes);
  assert.equal(f.panel.scenarioId(),data.scenario_id,"5초 신고 폴링이 재조회 중에도 같은 신고를 유지할 수 있다");
  next.resolve(versionResponse());await settle();
  assert.equal(f.panel.getState().contextId,context);assert.notEqual(f.panel.getState().status,"held");
});

test("호환되지 않는 시나리오 선택은 이전 사진 문맥을 비우고 새 촬영을 보류한다",async t=>{
  const api=createCaptureExample(structuredClone(data)),contexts=[];
  const f=await setup(t,{dataset:"simulation",read:api.request,
    incidentOptions:{onJudgmentContext:value=>contexts.push(value)},
    scenarioRead:async()=>({items:[savedScenario(data.scenario_id),savedScenario("old-scenario","구형",OLD_FINGERPRINT)],next_cursor:null})});
  await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]});await f.advance(2000);
  assert.ok(f.panel.getState().contextId);assert.equal(f.photoPackets.at(-1).photos.length,4);
  const posts=f.actualCalls.filter(x=>x.path==="/capture-requests" && x.method==="POST").length;
  await f.change("scenario","old-scenario");
  assert.equal(f.panel.getState().contextId,null,"다른 시나리오에 이전 촬영 문맥을 남기지 않는다");
  assert.equal(f.photoScopes.at(-1),null,"사진창의 contextId와 scenarioId를 함께 해제한다");
  assert.equal(contexts.at(-1),null,"기존 사람 판단 문맥도 해제한다");
  assert.equal(f.find("items").children.length,0);
  assert.equal(f.panel.scenarioId(),"old-scenario");assert.match(f.find("status").textContent,/자료 버전/);
  await f.advance(45000);
  assert.equal(f.actualCalls.filter(x=>x.path==="/capture-requests" && x.method==="POST").length,posts);
});

for(const field of ["신고","도착지","상황","차량","분석 설정","촬영 탭"]){
  test(`버전 확인 보류 중 ${field} 변경은 이전 사진 문맥을 비우고 촬영하지 않는다`,async t=>{
    const mutable=structuredClone(data),next=deferred(),contexts=[];
    mutable.catalog.analysis_configs.push({...mutable.catalog.analysis_configs[0],id:"config-alternative"});
    mutable.catalog.vehicle_profiles.push({id:"vehicle-alternative",name:"두 번째 예시 차량",input_width_m:1.9});
    const api=createCaptureExample(mutable);let reads=0,incidentId="00000000-0000-4000-8000-000000000459";
    const f=await setup(t,{dataset:"simulation",exampleData:mutable,read:api.request,
      incidentOptions:{getIncidentId:()=>incidentId,onJudgmentContext:value=>contexts.push(value)},
      sceneVersion:async()=>++reads===1 ? versionResponse() : next.promise});
    await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]},"situation-one");await f.advance(2000);
    assert.equal(f.panel.getState().contextId,incidentId);assert.equal(f.photoPackets.at(-1).photos.length,4);
    const posts=f.actualCalls.filter(x=>x.path==="/capture-requests" && x.method==="POST").length;
    await f.click("scenario-reload");assert.equal(f.panel.getState().status,"held");
    if(field==="신고"){incidentId="00000000-0000-4000-8000-000000000460";await f.panel.refreshVehicle();}
    if(field==="도착지")await f.panel.updateDestination({c:[data.destination.lon+0.001,data.destination.lat]},"situation-one");
    if(field==="상황")await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]},"situation-two");
    if(field==="차량"){f.setVehicle("vehicle-alternative");await f.panel.refreshVehicle();}
    if(field==="분석 설정")await f.change("config","config-alternative");
    if(field==="촬영 탭")await f.change("executor","tab-other");
    await settle();
    assert.equal(f.panel.getState().contextId,null,"보류 중에도 변경된 입력의 이전 촬영 문맥을 해제한다");
    assert.equal(f.photoScopes.at(-1),null);assert.equal(contexts.at(-1),null);
    assert.equal(f.find("items").children.length,0);
    await f.advance(45000);
    assert.equal(f.actualCalls.filter(x=>x.path==="/capture-requests" && x.method==="POST").length,posts);
    next.resolve(versionResponse(OLD_FINGERPRINT));await settle();await f.advance(45000);
    assert.equal(f.panel.getState().contextId,null);
    assert.equal(f.actualCalls.filter(x=>x.path==="/capture-requests" && x.method==="POST").length,posts);
  });
}

test("늦은 버전 조회는 새로고침으로 확인한 버전과 시나리오를 덮지 않는다",async t=>{
  const pending=deferred();let reads=0;
  const api=createCaptureExample(structuredClone(data));
  const f=await setup(t,{dataset:"simulation",read:api.request,sceneVersion:async()=>++reads===1 ? pending.promise : versionResponse()});
  await f.click("scenario-reload");assert.equal(f.panel.scenarioId(),data.scenario_id);
  pending.resolve(versionResponse(OLD_FINGERPRINT));await settle();
  assert.equal(f.panel.scenarioId(),data.scenario_id);assert.doesNotMatch(f.find("scenario-notice").textContent,/현재 3D와 달라/);
});

for(const action of ["real","example","destroy"]){
  test(`늦은 버전 조회는 ${action} 전환 후 촬영·화면을 바꾸지 않는다`,async t=>{
    const pending=deferred(),api=createCaptureExample(structuredClone(data));let dataset="simulation";
    const f=await setup(t,{dataset,read:api.request,sceneVersion:()=>pending.promise,
      connect:async()=>({mode:"shared",dataset,serverSession:true})});
    if(action==="real"){dataset="real";await f.panel.refreshConnection();}
    if(action==="example")await f.change("mode","example");
    if(action==="destroy")f.panel.destroy();
    const text=f.panel.element.textContent;
    pending.resolve(versionResponse());await settle();
    assert.equal(f.panel.element.textContent,text);assert.equal(f.executorCalls.ensure.length,0);
    assert.equal(f.actualCalls.filter(x=>x.method==="POST").length,0);
  });
}

test("공유 링크의 두 번째 화면은 자기 신고의 최신 회차만 읽고 촬영을 접수하지 않는다",async t=>{
  const incidentId="00000000-0000-4000-8000-000000000456",id="capture-owner";
  const incident={dataset:"simulation",incident_id:incidentId,destination:[data.destination.lon,data.destination.lat],
    vehicle_profile_id:data.catalog.vehicle_profiles[0].id,scenario_id:data.scenario_id,
    latest_capture:{capture_request_id:id,context_id:incidentId,version:1}};
  const resource={...data.get_response_example,capture_request_id:id,context_id:incidentId,incident_id:incidentId,
    status:"pending",version:1,items:[],created_at:"2026-10-29T00:00:00Z",updated_at:"2026-10-29T00:00:00Z",expires_at:"2026-10-29T00:02:00Z",
    config_id:data.catalog.analysis_configs[0].id,executor_tab_id:"owner-3d",camera_ids:["CCTV-a"],
    radius_m:150,vehicle_profile_id:incident.vehicle_profile_id,scenario_id:incident.scenario_id,destination:data.destination};
  const f=await setup(t,{dataset:"simulation",incidentOptions:{getIncidentId:()=>incidentId,isIncidentObserver:()=>true},
    sceneVersion:async()=>new Response("not found",{status:404}),
    read:async path=>{
      if(path==="/catalog")return structuredClone(data.catalog);
      if(path==="/roads/status")return {items:[],next_cursor:null};
      if(path.endsWith("/"+id))return structuredClone(resource);
      throw new Error("예상하지 않은 호출 "+path);
    }});
  f.panel.restoreScenario(data.scenario_id);await f.panel.updateDestination({c:incident.destination},"dispatch");
  await f.panel.observeSharedIncident(incident);
  assert.equal(f.photoScopes.at(-1)?.requestId,id);
  assert.equal(f.photoPackets.at(-1).status,"pending");
  await f.advance(119999);
  await f.panel.observeSharedIncident(incident);
  assert.equal(f.actualCalls.filter(call=>call.path.endsWith("/"+id)).length,1);
  // 3D가 수령하지 않으면 서버는 버전을 올리지 않고 조회 시점에 만료를 판정한다.
  await f.advance(1);resource.status="expired";
  await f.panel.observeSharedIncident(incident);
  assert.equal(f.photoPackets.at(-1).status,"expired");
  await f.panel.observeSharedIncident(incident);
  assert.equal(f.actualCalls.filter(call=>call.path.endsWith("/"+id)).length,2);
  assert.ok(!f.actualCalls.some(call=>call.method==="POST"));
  resource.version++;resource.incident_id="other";
  await f.panel.observeSharedIncident({...incident,latest_capture:{...incident.latest_capture,version:2}});
  assert.equal(f.photoPackets.at(-1).version,1,"타 신고 응답을 사진창에 올리지 않는다");
});

test("예시 JSON을 선택하고 도착지를 지정하면 실제 서버 호출 없이 사진·분석·도로 상태를 연결한다",async t=>{
  const f=await setup(t);const initialCalls=f.actualCalls.length;
  await f.change("mode","example");
  assert.match(f.find("notice").textContent,/실제 촬영·AI 분석·통행 판정이 아닙니다/);
  assert.equal(f.find("example-actions").hidden,false);
  assert.equal(f.find("scenario").value,data.scenario_id);
  assert.equal(f.find("executor").value,data.executor_tab_id);
  await f.click("location");
  assert.equal(f.destinationCalls[0].src,"capture-example");
  assert.equal(f.panel.getState().status,"running");
  assert.ok(f.photoPackets.at(-1).photos.length>0);
  assert.match(f.find("items").textContent,/사진 수신 · 분석 대기/);
  await f.advance(2000);
  assert.equal(f.panel.getState().status,"completed");
  assert.match(f.find("items").textContent,/분석 완료/);
  const roadId=data.directions.find(item=>item.obstacle_target).road_segment_id;
  assert.equal(f.store.get(roadId).road.road_status.ai_color,"green");
  assert.equal(f.actualCalls.length,initialCalls,"예시의 catalog·사진·분석·도로는 예시 전송기에서만 읽는다");
  const button=f.find("items").querySelector("button");button.click();
  assert.equal(f.opens.length,1);assert.ok(f.opens[0].options.photoUrls.length>0);
  assert.match(f.opens[0].options.preferredPhotoUrl,/example-photo/);
});

test("기존 보유 차량을 바꿔도 중형 기준 API 조회·촬영 문맥은 유지하고 화면의 비교 차량만 바뀐다",async t=>{
  // API·사진은 합성 예시 전송기지만 실제 선택창·평가·촬영 제어를 함께 사용한다.
  const api=createCaptureExample(structuredClone(data)),middle=data.catalog.vehicle_profiles[0].id;
  const f=await setup(t,{dataset:"simulation",read:api.request,integratedVehicle:true});
  assert.equal(f.vehicleSelect().value,"pump-js");
  assert.ok([...f.vehicleSelect().options].some(option=>option.value==="amb-js"));
  assert.equal(f.assessment.captureVehicleProfileId(),middle);
  await f.change("scenario",data.scenario_id);
  await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]});await settle();await f.advance(2000);
  const previous=f.panel.getState();assert.equal(previous.status,"completed");
  assert.equal(previous.resource.vehicle_profile_id,middle);
  const callCount=f.actualCalls.length;

  await f.selectVehicle("amb-js");
  assert.equal(S.vehicle.id,"amb-js");assert.equal(S.vehicle.width,1.995);
  assert.equal(f.assessment.describe().width,1.995);
  assert.equal(f.assessment.captureVehicleProfileId(),middle);
  assert.equal(f.store.getVehicleSelection().id,middle);
  assert.equal(f.panel.getState().contextId,previous.contextId);
  assert.equal(f.panel.getState().requestId,previous.requestId);
  assert.equal(f.actualCalls.length,callCount,"보유 차량 변경만으로 재촬영·재분석·상태 재조회를 하지 않는다");
  const posts=f.actualCalls.filter(call=>call.path==="/capture-requests" && call.method==="POST");
  assert.deepEqual(posts.map(call=>call.body.vehicle_profile_id),[middle]);
  assert.equal(f.actualCalls.some(call=>call.method==="PUT" && call.body.status==="cancelled"),false);
  const roadCalls=f.actualCalls.filter(call=>call.path==="/roads/status");assert.ok(roadCalls.length>0);
  assert.ok(roadCalls.every(call=>call.query.vehicle_profile_id===middle));

  await f.selectVehicle("pump-js");
  assert.equal(f.assessment.describe().width,2.5);
  assert.equal(f.panel.getState().contextId,previous.contextId);
  assert.equal(f.actualCalls.length,callCount);
});

test("같은 도착지·차량은 문맥을 유지하고 촬영 패널에는 시작·끝내기 버튼이 없다",async t=>{
  const f=await setup(t);await f.change("mode","example");await f.click("location");
  await f.advance(2000);const before=f.panel.getState();
  await f.panel.updateDestination(f.destinationCalls[0]);await f.panel.refreshVehicle();await settle();
  assert.equal(f.panel.getState().contextId,before.contextId);
  assert.equal(f.panel.getState().requestId,before.requestId);
  // 멈춤·재개는 사이렌 버튼의 상황 종료·관제 재개가 맡는다(2026-11-18 사용자 요청).
  for(const name of ["start","stop","toggle"])assert.equal(f.find(name),null);
  assert.equal(f.panel.element.querySelector(".capture-icon"),null);
});

test("#416 같은 도착지라도 출발지가 달라진 신고는 새 촬영 문맥을 사용한다",async t=>{
  const api=createCaptureExample(structuredClone(data));
  const f=await setup(t,{dataset:"simulation",read:api.request});
  await f.change("scenario",data.scenario_id);
  const point={c:[data.destination.lon,data.destination.lat]};
  await f.panel.updateDestination(point,"station-a-to-site");
  const first=f.panel.getState().contextId;
  assert.ok(first);
  await f.panel.updateDestination(point,"station-a-to-site");
  assert.equal(f.panel.getState().contextId,first);
  await f.panel.updateDestination(point,"station-b-to-site");
  const second=f.panel.getState().contextId;
  assert.ok(second);assert.notEqual(second,first);
  const requests=f.actualCalls.filter(call=>call.method==="POST" && call.path==="/capture-requests");
  assert.deepEqual(requests.map(call=>call.body.context_id),[first,second]);
  assert.ok(requests.every(call=>!("situationKey" in call.body)),"GIS의 신고 구분값은 서버에 보내지 않는다");
});

test("real 모드에서는 도착지를 바꿔도 촬영 요청을 보내지 않는다",async t=>{
  const f=await setup(t);await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]});
  assert.equal(f.panel.element.querySelector("details").hidden,true,"real에서는 simulation 전용 설정을 숨긴다");
  assert.equal(f.find("status").closest("[hidden]"),null,"등록 사진 분석 진행 상태는 계속 표시한다");
  await f.advance(30000);
  assert.equal(f.panel.getState(),null);
  assert.match(f.find("status").textContent,/real 모드는 등록 사진/);
  f.panel.setRealAnalysisStatus("등록 사진 2장 · 분석 요청 2장");
  assert.match(f.find("status").textContent,/분석 요청 2장/,"real 출동의 등록 사진 자동 분석 진행을 표시한다");
  f.panel.setRealAnalysisStatus("");
  assert.match(f.find("status").textContent,/자동으로 분석 요청/);
  assert.equal(f.actualCalls.some(call=>call.path.startsWith("/capture-requests")),false);
  assert.deepEqual(f.executorCalls.ensure,[],"real 분석 안내가 3D 자동 연결을 시작하지 않는다");
  assert.ok(f.pauses.length===0 || f.resumes.length>0,"real의 기존 도로 조회를 영구 중단하지 않는다");
});

test("real·simulation 전환 시 촬영 설정만 숨기고 시나리오·분석 연결은 유지한다",async t=>{
  let dataset="real";
  const api=createCaptureExample(structuredClone(data));
  const f=await setup(t,{connect:async()=>({mode:"shared",dataset,serverSession:true}),read:api.request});
  const details=f.panel.element.querySelector("details");
  assert.equal(details.hidden,true);
  dataset="simulation";await f.panel.refreshConnection();await settle();
  assert.equal(details.hidden,false);assert.equal(details.open,true);
  await f.change("scenario",data.scenario_id);
  await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]});await f.advance(2000);
  assert.equal(f.panel.getState().status,"completed");
  dataset="real";await f.panel.refreshConnection();await settle();
  assert.equal(details.hidden,true);assert.equal(f.panel.getState(),null);
  f.panel.setRealAnalysisStatus("등록 사진 분석 중");assert.equal(f.find("status").textContent,"등록 사진 분석 중");
  assert.equal(f.find("status").closest("[hidden]"),null);
  dataset="simulation";await f.panel.refreshConnection();await settle();
  assert.equal(details.hidden,false);assert.equal(f.find("scenario").value,data.scenario_id);
  assert.ok(f.find("config").options.length>0);
});

test("real 분석 안내는 simulation 회차와 자동 촬영 탭 연결 상태를 덮지 않는다",async t=>{
  const api=createCaptureExample(structuredClone(data));
  const f=await setup(t,{dataset:"simulation",read:api.request});
  await f.change("scenario",data.scenario_id);
  await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]});await settle();
  const captureStatus=f.find("status").textContent;
  const captureState=f.panel.getState();
  f.executorStatus({status:"blocked",message:"팝업 차단",canOpen:true});
  f.panel.setRealAnalysisStatus("등록 사진 2장 · 분석 요청 2장");
  f.panel.setRealAnalysisStatus("");
  assert.equal(f.find("status").textContent,captureStatus,"이전 real 요청의 늦은 안내를 무시한다");
  assert.deepEqual(f.panel.getState(),captureState);
  assert.equal(f.find("executor-status").textContent,"팝업 차단");
  assert.equal(f.find("executor-open").hidden,false);
  assert.deepEqual(f.executorCalls.ensure.at(-1),{scenarioId:data.scenario_id,executorTabId:data.executor_tab_id});
  await f.advance(2000);
  assert.equal(f.panel.getState().status,"completed","simulation 사진·분석 수신은 그대로 완료된다");
});

test("예시에서 real 서버로 돌아오면 한 번 다시 읽어 예시 사진·판정·차량 목록을 비운다",async t=>{
  const f=await setup(t,{read:async path=>path==="/catalog" ? {...structuredClone(data.catalog),dataset_id:"real",
    vehicle_profiles:[{...data.catalog.vehicle_profiles[0],name:"현장 차량"}]} : {items:[],next_cursor:null}});
  await f.change("mode","example");await f.click("location");await f.advance(2000);
  const roadId=data.directions.find(item=>item.obstacle_target).road_segment_id;
  assert.equal(f.store.get(roadId).dataset,"simulation");assert.ok(f.store.get(roadId).road.capturePhotoId);
  const before=f.actualCalls.length,refreshes=f.refreshPhotos.length;
  await f.change("mode","server");
  assert.deepEqual(f.actualCalls.slice(before).map(call=>call.path),["/catalog","/roads/status"]);
  assert.equal(f.refreshPhotos.length,refreshes+1);assert.equal(f.photoScopes.at(-1),null);
  assert.equal(f.store.get(roadId).dataset,"real");assert.equal(f.store.get(roadId).road,null);
  assert.equal(f.store.getVehicleSelection().profiles[0].name,"현장 차량");
  assert.equal(f.find("items").children.length,0);assert.equal(f.panel.getState(),null);
  const after=f.actualCalls.length;await f.advance(30000);
  assert.equal(f.actualCalls.length,after,"모드 복귀의 한 번 갱신은 촬영 반복을 시작하지 않는다");
});

test("늦은 이전 real 연결 응답은 이미 실행 중인 예시 모드의 연결을 덮지 않는다",async t=>{
  const oldConnection=deferred(),f=await setup(t,{connect:()=>oldConnection.promise});
  await f.change("mode","example");await f.click("location");await f.advance(2000);
  const current=f.panel.getState();assert.equal(current.status,"completed");
  oldConnection.resolve({mode:"shared",dataset:"real",serverSession:true});await settle();
  await f.panel.refreshVehicle();await settle();
  assert.equal(f.panel.getState().contextId,current.contextId);
  assert.equal(f.panel.getState().status,"completed");
  assert.match(f.find("notice").textContent,/예시 JSON 모드/);
  assert.equal(f.actualCalls.length,0,"이전 real 설정으로 공통 API를 호출하지 않는다");
  await f.advance(13000);await f.advance(2000);
  assert.notEqual(f.panel.getState().requestId,current.requestId);
  assert.equal(f.panel.getState().status,"completed","예시의 다음 회차도 계속 실행한다");
});

test("늦은 이전 서버 catalog는 예시의 선택 차량·분석 설정과 촬영 문맥을 바꾸지 않는다",async t=>{
  const oldCatalog=deferred(),f=await setup(t,{dataset:"simulation",read:()=>oldCatalog.promise});
  // 연결 설정 구역을 펼쳐 두는 동안에는 연결할 때 시나리오 목록도 함께 읽는다(2026-11-18).
  assert.deepEqual(f.actualCalls.map(call=>call.path),["/scenarios","/catalog"]);
  const serverCalls=f.actualCalls.length;
  await f.change("mode","example");await f.click("location");await f.advance(2000);
  const current=f.panel.getState();assert.equal(current.status,"completed");
  oldCatalog.resolve({dataset_id:"simulation",vehicle_profiles:[{id:"obsolete-vehicle",input_width_m:6}],
    analysis_configs:[{id:"obsolete-config"}]});await settle();
  await f.panel.refreshVehicle();await settle();
  assert.equal(f.panel.getState().contextId,current.contextId);
  assert.equal(f.panel.getState().status,"completed");
  assert.equal(f.find("config").value,data.catalog.analysis_configs[0].id);
  assert.equal(f.store.getVehicleSelection().profiles[0].id,data.catalog.vehicle_profiles[0].id);
  assert.equal(f.actualCalls.length,serverCalls,"늦은 응답 이후에도 실제 서버 요청을 추가하지 않는다");
});

test("예시 장애물 변경은 다음 회차에 새 사진과 빨강 상태를 반영한다",async t=>{
  const f=await setup(t);await f.change("mode","example");await f.click("location");await f.advance(2000);
  const first=f.panel.getState(),roadId=data.directions.find(item=>item.obstacle_target).road_segment_id;
  await f.click("obstacle");assert.match(f.find("status").textContent,/다음 15초/);
  await f.advance(13000);
  assert.equal(f.panel.getState().contextId,first.contextId);
  assert.notEqual(f.panel.getState().requestId,first.requestId);
  assert.equal(f.store.get(roadId).road.road_status,null,"새 회차 분석 중에는 이전 초록을 보류한다");
  await f.advance(2000);assert.equal(f.store.get(roadId).road.road_status.ai_color,"red");
  assert.match(f.find("items").textContent,/example-scene-2/);
});

test("#416 방향 없는 CCTV가 함께 있어도 다른 CCTV의 빨강 결과로 합성 3구간 도로망의 차단 구간을 우회한다",async t=>{
  // UI 연결 회귀용 합성 도로망이다. 현장 도로망·AI 정확도·KPI 검증으로 사용하지 않는다.
  const target=data.directions.find(item=>item.obstacle_target);
  const f=await setup(t,{cameraIds:[target.camera_id,"CCTV-unmapped"]});
  await f.change("mode","example");await f.click("location");await f.advance(2000);
  assert.equal(f.panel.getState().status,"partial");
  // #416 G8: 실제 분석 실패만 실패로 세고, 반경 안 CCTV 전체 수("대상 CCTV N곳")는 덧붙이지 않는다.
  assert.match(f.find("status").textContent,/^일부 촬영·분석 실패 · CCTV 1곳 확인 완료 · 1곳 촬영·분석 실패$/);
  const failedRow=f.find("items").querySelector("button:disabled").closest("li");
  assert.match(failedRow.textContent,/CCTV-unmapped · 방향 미확인/);
  assert.match(failedRow.textContent,/실패.*촬영 방향 자료가 없습니다/);
  const oldData=S.DATA;t.after(()=>{S.DATA=oldData;});
  const directId=target.road_segment_id;
  const lat=data.destination.lat,lon=data.destination.lon,mx=111320*Math.cos(lat*Math.PI/180);
  const point=(x,y=0)=>[lon+x/mx,lat+y/111320];
  const edge=(id,coordinates,length)=>({type:"Feature",geometry:{type:"LineString",coordinates},
    properties:{seg_uid:id,road_name:id,width_min_m:5,width_src:"synthetic",verdict:"clear",length_m:length}});
  S.DATA={segRaw:[edge(directId,[point(0),point(100)],100),
    edge("synthetic-detour-a",[point(0),point(50,50)],Math.sqrt(5000)),
    edge("synthetic-detour-b",[point(50,50),point(100)],Math.sqrt(5000))]};
  const from={c:point(0),roadC:point(0)},to={c:point(100),roadC:point(100)};
  const route=()=>computeRouteChoices(from,to,{edgePolicy:widthEdgePolicy(2.5,{photoStore:f.store,
    vehicleProfileId:data.catalog.vehicle_profiles[0].id})}).safe;
  assert.equal(route().ok,true);assert.deepEqual(route().features.map(feature=>feature.properties.seg_uid),[directId]);
  await f.click("obstacle");await f.advance(13000);await f.advance(2000);
  const detour=route();assert.equal(detour.ok,true);
  assert.deepEqual(detour.features.map(feature=>feature.properties.seg_uid),["synthetic-detour-a","synthetic-detour-b"]);
  assert.equal(detour.features.some(feature=>feature.properties.seg_uid===directId),false);
  assert.ok(detour.meters>100);
});

test("같은 예시 장면의 다음 회차는 새 원본 사진을 유지하면서 이전 분석 출처를 표시한다",async t=>{
  const f=await setup(t);await f.change("mode","example");await f.click("location");await f.advance(2000);
  const roadId=data.directions.find(item=>item.obstacle_target).road_segment_id;
  const first=f.store.get(roadId).road;
  assert.equal(first.analysisReused,false);assert.equal(first.capturePhotoId,first.analysisPhotoId);
  await f.advance(13000);await f.advance(2000);
  const next=f.store.get(roadId).road;
  assert.equal(next.analysisReused,true);assert.notEqual(next.capturePhotoId,first.capturePhotoId);
  assert.equal(next.analysisPhotoId,first.capturePhotoId);
  assert.equal(next.road_status.analysis_result_id,first.road_status.analysis_result_id);
  assert.ok(f.photoPackets.at(-1).photos.some(photo=>photo.photoId===next.capturePhotoId));
  assert.match(f.find("items").textContent,/이전 분석 재사용/);
  assert.ok(f.find("items").textContent.includes(`분석 원본 ${first.capturePhotoId}`));
});

test("서버 연결에서 시나리오·탭·분석 설정·차량 변경은 새 문맥을 만들고 이전 요청을 취소한다",async t=>{
  const mutable=structuredClone(data);
  mutable.catalog.analysis_configs.push({...mutable.catalog.analysis_configs[0],id:"config-alternative"});
  mutable.catalog.vehicle_profiles.push({id:"vehicle-alternative",name:"두 번째 예시 차량",input_width_m:1.9});
  const api=createCaptureExample(mutable);
  const f=await setup(t,{dataset:"simulation",exampleData:mutable,read:api.request,
    scenarioRead:async()=>({items:[savedScenario(mutable.scenario_id),savedScenario("scenario-other")],next_cursor:null})});
  await f.change("scenario",mutable.scenario_id);
  await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]});await settle();
  let previous=f.panel.getState().contextId;
  for(const [field,value] of [["scenario","scenario-other"],["executor","tab-other"],["config","config-alternative"]]){
    if(field==="scenario")mutable.scenario_id=value;
    if(field==="executor")mutable.executor_tab_id=value;
    await f.change(field,value);
    assert.notEqual(f.panel.getState().contextId,previous,field);previous=f.panel.getState().contextId;
  }
  f.setVehicle("vehicle-alternative");await f.panel.refreshVehicle();await settle();
  assert.notEqual(f.panel.getState().contextId,previous);
  const posts=f.actualCalls.filter(call=>call.path==="/capture-requests" && call.method==="POST");
  assert.equal(posts.length,5);assert.equal(new Set(posts.map(call=>call.body.context_id)).size,5);
  assert.deepEqual(posts.at(-1).body,{...posts[0].body,context_id:posts.at(-1).body.context_id,
    scenario_id:"scenario-other",executor_tab_id:"tab-other",config_id:"config-alternative",vehicle_profile_id:"vehicle-alternative"});
  assert.equal(f.actualCalls.filter(call=>call.method==="PUT" && call.body.status==="cancelled").length,4);
});

test("페이지 일시 중단·재개는 새 문맥으로 시작하고 제거 뒤에는 요청하지 않는다",async t=>{
  const f=await setup(t);await f.change("mode","example");await f.click("location");
  const previous=f.panel.getState().contextId;f.panel.pause();await settle();
  await f.panel.refreshVehicle();await f.panel.updateDestination(f.destinationCalls[0]);await settle();
  assert.equal(f.panel.getState().contextId,null,"외부 차량·도로 알림은 일시 중단을 풀지 않는다");
  assert.ok(["idle","disabled"].includes(f.panel.getState().status));
  const packets=f.photoPackets.length;await f.advance(30000);
  assert.equal(f.photoPackets.length,packets);
  await f.panel.resume();await settle();assert.notEqual(f.panel.getState().contextId,previous);
  f.panel.destroy();const after=f.photoPackets.length;
  await f.advance(30000);assert.equal(f.photoPackets.length,after);
  assert.equal(f.panel.element.isConnected,false);
});

test("상황 종료는 촬영 반복·도로 조회를 멈추되 종료 뒤 재조회와 사진 범위 해제를 하지 않고, 재개는 같은 문맥으로 잇는다",async t=>{
  const f=await setup(t);await f.change("mode","example");await f.click("location");
  const contextId=f.panel.getState().contextId;assert.ok(contextId);
  const packets=f.photoPackets.length,scopes=f.photoScopes.length,refreshes=f.refreshPhotos.length;
  await f.panel.endSituation();await settle();
  assert.equal(f.panel.isEnded(),true);
  assert.equal(f.panel.getState().status,"held");
  assert.equal(f.panel.getState().contextId,contextId,"문맥을 유지한다");
  assert.equal(f.photoScopes.length,scopes,"사진 범위를 비우지 않아 마지막 사진이 남는다");
  assert.equal(f.refreshPhotos.length,refreshes,"종료 뒤 한 번 더 조회하지 않는다");
  assert.equal(f.panel.ownsRoadPolling(),true,"종료 중에도 전역 도로 조회로 돌아가지 않는다");
  await f.advance(45000);
  assert.equal(f.photoPackets.length,packets,"종료 중에는 새 회차의 사진을 받지 않는다");
  // 종료 중 외부 차량·도착지 알림은 촬영을 다시 시작하지 않는다.
  await f.panel.refreshVehicle();await f.panel.updateDestination(f.destinationCalls[0]);await settle();
  assert.equal(f.panel.getState().status,"held");
  f.panel.pause();await settle();
  assert.equal(f.panel.getState().contextId,contextId,"페이지 숨김도 종료한 상황의 문맥을 비우지 않는다");
  await f.panel.resume();await settle();
  assert.equal(f.panel.getState().status,"held","페이지 복원은 종료한 상황을 다시 켜지 않는다");
  await f.panel.openSituation();await settle();
  assert.equal(f.panel.isEnded(),false);
  assert.equal(f.panel.getState().contextId,contextId,"같은 도착지·차량의 재개는 같은 문맥을 잇는다");
  // 재개는 같은 문맥의 다음 회차다. 문맥을 비우지(null) 않으므로 열린 사진창·선택은 유지되고 새 회차 사진이 도착하면 교체된다.
  assert.ok(f.photoScopes.slice(scopes).every(scope=>scope?.contextId===contextId));
  await f.advance(100);
  assert.ok(f.photoPackets.length>packets,"재개 뒤 새 회차의 사진이 온다");
});

test("종료 중 도착지가 바뀌면 재개(openSituation 뒤 갱신) 때 새 문맥으로 시작한다",async t=>{
  const f=await setup(t);await f.change("mode","example");await f.click("location");
  const contextId=f.panel.getState().contextId;
  await f.panel.endSituation();await settle();
  const moved={...f.destinationCalls[0],c:[f.destinationCalls[0].c[0]+0.001,f.destinationCalls[0].c[1]]};
  await f.panel.openSituation({update:false});await f.panel.updateDestination(moved);await settle();
  assert.ok(f.panel.getState().contextId);
  assert.notEqual(f.panel.getState().contextId,contextId);
  assert.equal(f.photoScopes.at(-1)?.contextId,f.panel.getState().contextId);
});

test("real 전환 뒤에도 이전 촬영의 취소·표시 보고·재전송은 simulation에 보낸다",async t=>{
  const api=createCaptureExample(structuredClone(data)),fetches=[],reports=[];
  let selected="simulation";
  const f=await setup(t,{dataset:"simulation",session:()=>({public:true,dataset:selected}),
    connect:async()=>({mode:"shared",serverSession:false,dataset:selected,publicAccess:{access_mode:"public",datasets:["real","simulation"]}}),
    read:async(path,options)=>options.storage ? apiFetch(path,{...options,fetchImpl:async(url,init)=>{
      fetches.push({url,...init});
      if(url.endsWith("/display")){
        reports.push(init);
        if(reports.length===1)return Response.json({error:{code:"unavailable",message:"다시 시도"}},{status:503});
        return Response.json({capture_request_id:url.split("/").at(-2),outcome:"cancelled",recorded:true});
      }
      return Response.json(await api.request(path,options));
    }}) : api.request(path,options)});
  await f.change("scenario",data.scenario_id);
  await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]});await settle();
  const capture=fetches.find(call=>call.url==="/api/v1/capture-requests" && call.method==="POST");
  assert.ok(capture);assert.ok(capture.headers["Idempotency-Key"]);
  assert.equal(JSON.parse(capture.body).scenario_id,data.scenario_id);
  selected="real";await f.panel.refreshConnection();await settle();
  const cancel=fetches.find(call=>call.method==="PUT" && JSON.parse(call.body).status==="cancelled");
  assert.ok(cancel,"전환 전에 열려 있던 요청을 취소한다");
  assert.equal(cancel.headers["X-Dataset-Id"],"simulation");
  assert.equal(reports.length,1);
  await f.advance(2000);
  assert.equal(reports.length,2);
  assert.equal(JSON.parse(reports[0].body).outcome,"cancelled");
  assert.equal(reports[1].body,reports[0].body);
  assert.ok(reports[0].headers["Idempotency-Key"]);
  assert.equal(reports[1].headers["Idempotency-Key"],reports[0].headers["Idempotency-Key"]);
  assert.deepEqual(reports.map(call=>call.headers["X-Dataset-Id"]),["simulation","simulation"]);
  assert.ok(fetches.every(call=>call.credentials==="omit" && call.headers.Authorization===undefined));
  assert.match(f.find("status").textContent,/real 모드는 등록 사진/);
});

test("서버가 토큰을 보관하는 연결은 탭 세션 없이 촬영과 표시 보고를 같은 프록시로 보낸다",async t=>{
  const api=createCaptureExample(structuredClone(data)),reports=[];
  const f=await setup(t,{dataset:"simulation",session:()=>null,read:async(path,options)=>{
    if(!path.endsWith("/display"))return api.request(path,options);
    return apiFetch(path,{...options,fetchImpl:async(url,init)=>{
      reports.push({url,...init});
      return Response.json({capture_request_id:url.split("/").at(-2),outcome:"displayed",recorded:true});
    }});
  }});
  await f.change("scenario",data.scenario_id);
  await f.panel.updateDestination({c:[data.destination.lon,data.destination.lat]});
  await f.advance(2000);
  assert.equal(reports.length,1);
  const [report]=reports;
  assert.equal(report.url,`/api/v1/capture-requests/${f.panel.getState().requestId}/display`);
  assert.equal(JSON.parse(report.body).outcome,"displayed");
  assert.equal(report.method,"POST");
  assert.equal(report.credentials,"same-origin");
  assert.equal(report.headers.Authorization,undefined);
  assert.equal(report.headers["X-Dataset-Id"],undefined,"프록시가 회차의 simulation 헤더를 붙인다");
  assert.equal(report.headers["Idempotency-Key"],`display-${f.panel.getState().requestId}`);
});

// 기존 패널→회차 처리기→결과 반영을 함께 실행한다. HTTP 409만 추가 주입하며,
// 저장된 진행 회차·사진·분석·완료 응답은 기존 합성 전송기가 제공한다.
for(const navigation of ["reload","back_forward"]){
  test(`담당 GIS ${navigation}는 저장한 촬영 탭으로 409 기존 회차와 사진 수신을 이어 간다`,async t=>{
    const incidentId="00000000-0000-4000-8000-000000000484",executorId="tab-original-owner";
    const fixture=structuredClone(data);fixture.executor_tab_id=executorId;
    const cameraIds=[...new Set(fixture.directions.map(item=>item.camera_id))];
    const api=createCaptureExample(fixture,{now:()=>"2026-10-29T00:00:00Z"});
    const original=await api.request("/capture-requests",{method:"POST",idempotencyKey:"before-reload",body:{
      context_id:incidentId,incident_id:incidentId,executor_tab_id:executorId,scenario_id:fixture.scenario_id,
      destination:fixture.destination,radius_m:150,camera_ids:cameraIds,
      vehicle_profile_id:fixture.catalog.vehicle_profiles[0].id,config_id:fixture.catalog.analysis_configs[0].id,
    }});
    const f=await setup(t,{dataset:"simulation",executorId:null,exampleData:fixture,
      prepareWindow:win=>{
        win.history.replaceState(null,"",`?incident=${incidentId}&incidentDataset=simulation`);
        win.sessionStorage.setItem("firelane.capture-owner.v1",incidentId);
        win.sessionStorage.setItem("firelane.capture.executor",executorId);
        Object.defineProperty(win.performance,"getEntriesByType",{value:type=>type==="navigation" ? [{type:navigation}] : []});
      },
      incidentOptions:{getIncidentId:()=>incidentId,isIncidentObserver:()=>false},
      read:async(path,options)=>{
        if(path==="/scenarios")return {items:[{scenario_id:fixture.scenario_id,name:"복원할 합성 시나리오"}],next_cursor:null};
        if(path==="/capture-requests" && options.method==="POST"){
          assert.equal(options.body.incident_id,incidentId);
          throw Object.assign(new Error("이 신고는 기존 촬영 회차가 진행 중입니다."),
            {status:409,fields:{capture_request_id:original.capture_request_id}});
        }
        return api.request(path,options);
      },
    });
    await f.panel.updateDestination({c:[fixture.destination.lon,fixture.destination.lat]});await settle();
    const submissions=()=>f.actualCalls.filter(call=>call.path==="/capture-requests" && call.method==="POST");
    assert.equal(submissions().length,1);
    assert.ok(f.actualCalls.some(call=>call.path===`/capture-requests/${original.capture_request_id}`
      && !call.method),"POST 409 뒤 기존 회차의 GET 응답까지 검증한다");
    assert.equal(f.panel.getState().status,"running",f.find("status").textContent);
    assert.equal(f.find("executor").value,executorId,"현재 담당 신고를 복원하는 문서만 같은 촬영 탭을 사용한다");
    assert.equal(submissions()[0].body.executor_tab_id,executorId);
    assert.equal(f.panel.getState().requestId,original.capture_request_id);
    assert.deepEqual(f.executorCalls.ensure.at(-1),{scenarioId:fixture.scenario_id,executorTabId:executorId});
    assert.ok(f.photoPackets.at(-1).photos.length>0,"복원한 진행 중 회차의 사진도 기존 사진창에 전달한다");
    await f.advance(2000);
    assert.equal(f.panel.getState().status,"completed",f.find("status").textContent);
    assert.equal(f.panel.getState().requestId,original.capture_request_id);
    assert.equal(submissions().length,1,"409 뒤에는 새 회차를 만들지 않고 기존 회차를 계속 조회한다");
    assert.equal(f.photoPackets.at(-1).photos.length,fixture.directions.length);
    assert.ok(f.photoPackets.at(-1).photos.every(photo=>photo.captureRequestId===original.capture_request_id
      && photo.captureItem.analysis_status==="succeeded"));
  });
}

for(const value of [
  {label:"새 navigate 문서",navigation:"navigate",owner:"00000000-0000-4000-8000-000000000484",saved:"tab-copied",withIncident:true},
  {label:"다른 신고의 담당 저장소",navigation:"reload",owner:"00000000-0000-4000-8000-000000000485",saved:"tab-copied",withIncident:true},
  {label:"신고 주소가 없는 문서",navigation:"reload",owner:"00000000-0000-4000-8000-000000000484",saved:"tab-copied",withIncident:false},
  {label:"잘못된 저장 탭 ID",navigation:"reload",owner:"00000000-0000-4000-8000-000000000484",saved:"../unsafe",withIncident:true},
]){
  test(`${value.label}는 복사된 실행기 ID를 복원하지 않는다`,async t=>{
    const f=await setup(t,{executorId:null,prepareWindow:win=>{
      if(value.withIncident)win.history.replaceState(null,"","?incident=00000000-0000-4000-8000-000000000484&incidentDataset=simulation");
      win.sessionStorage.setItem("firelane.capture-owner.v1",value.owner);
      win.sessionStorage.setItem("firelane.capture.executor",value.saved);
      Object.defineProperty(win.performance,"getEntriesByType",{value:()=>[{type:value.navigation}]});
    }});
    assert.match(f.find("executor").value,/^tab-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
    assert.notEqual(f.find("executor").value,value.saved);assert.equal(f.executorCalls.ensure.length,0);
  });
}

test("수동으로 정한 유효 탭 ID는 보존하고 잘못된 입력·예시 탭은 저장값을 덮지 않는다",async t=>{
  const api=createCaptureExample(structuredClone(data));
  const f=await setup(t,{dataset:"simulation",read:api.request,executorId:null});
  await f.change("executor","tab-manual-resume");
  assert.equal(f.window.sessionStorage.getItem("firelane.capture.executor"),"tab-manual-resume");
  await f.change("executor","../invalid");
  assert.equal(f.window.sessionStorage.getItem("firelane.capture.executor"),"tab-manual-resume");
  await f.change("executor","tab-manual-resume");
  await f.change("mode","example");assert.equal(f.find("executor").value,data.executor_tab_id);
  assert.equal(f.window.sessionStorage.getItem("firelane.capture.executor"),"tab-manual-resume");
  await f.change("mode","server");assert.equal(f.find("executor").value,"tab-manual-resume");
});
