/* 기본 GIS 차량 UI의 실제 선택 이벤트와 공유 폭 평가를 연결해 확인한다.
   합성 도로를 사용하며 현장 통행이나 사진 AI 정확도 검사가 아니다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
import vm from "node:vm";
import {ANALYSIS_DEFAULTS} from "../web/js/api-client.js";
import {dispatchDefinition} from "../web/js/shared-incident.js";

globalThis.CONFIG = vm.runInNewContext(
  readFileSync(new URL("../web/config.js",import.meta.url),"utf8")+"\nCONFIG;");
const {JSDOM} = createRequire(import.meta.url)("jsdom");
const {S} = await import("../web/js/state.js");
const {initVehicleSelect,setVehicle,setServerVehicleProfiles} = await import("../web/js/ui/vehicle.js");
const {createVehicleAssessment} = await import("../web/js/ui/vehicle-assessment.js");
const {createSharedPhotoWidths} = await import("../web/js/demo/shared-photo-widths.js");
const profiles = JSON.parse(readFileSync(new URL("../web/assets/vehicles/profiles.json",import.meta.url),"utf8"));
const fleet = JSON.parse(readFileSync(new URL("../web/data/fleet_vehicles.json",import.meta.url),"utf8"));
const road = (width=2.6) => ({type:"Feature",geometry:{type:"LineString",coordinates:[[126.9,35.1],[126.901,35.1]]},
  properties:{seg_uid:"synthetic-road",road_name:"합성 도로",verdict:"clear",width_min_m:width,length_m:100}});

let freshVehicleModule=0;
async function initialSharedVehicle(t,{beforeInit=()=>{},deferProfiles=false}={}){
  const dom=new JSDOM('<!doctype html><div id="veh"></div>',{url:"http://localhost/"});
  const globals=new Map(["window","document","fetch"].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  const previousVehicle=S.vehicle;
  delete S.vehicle;
  const module=await import(`../web/js/ui/vehicle.js?initial-shared-${++freshVehicleModule}`);
  let release;
  const profilesReady=new Promise(resolve=>{release=resolve;});
  globalThis.window=dom.window;globalThis.document=dom.window.document;
  globalThis.fetch=async url=>{
    if(deferProfiles)await profilesReady;
    return {ok:true,json:async()=>String(url).includes("profiles") ? profiles
      : String(url).includes("fleet_vehicles") ? fleet : {turn_radius_verified:false}};
  };
  beforeInit(module);
  const ready=module.initVehicleSelect();
  t.after(async()=>{
    release();await ready;dom.window.close();S.vehicle=previousVehicle;
    for(const [key,descriptor] of globals){
      if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];
    }
  });
  return {module,ready,release,select(id){
    const select=dom.window.document.querySelector("#veh select");
    select.value=id;select.dispatchEvent(new dom.window.Event("change",{bubbles:true}));
  },selected:()=>dom.window.document.querySelector("#veh select").value};
}

const sharedDefault={id:ANALYSIS_DEFAULTS.vehicleProfileId,name:"합성 기본차량",input_width_m:2.67};
const sharedOther={id:"synthetic-registered-narrow",name:"합성 다른 차량",input_width_m:1.83};

test("첫 shared catalog의 등록 기본차량을 선택해 별도 차량 조작 없이 신고 입력을 연결한다",async t=>{
  const ui=await initialSharedVehicle(t);await ui.ready;
  assert.equal(S.vehicle.id,CONFIG.fleetDefault);
  ui.module.setServerVehicleProfiles([sharedOther,sharedDefault]);
  assert.equal(ui.selected(),sharedDefault.id);
  assert.equal(S.vehicle.width,sharedDefault.input_width_m,"정본 ID로 찾되 전폭은 실제 catalog 응답을 쓴다");
  assert.equal(S.vehicle.widthSource,"catalog");
  const definition=dispatchDefinition({from:{c:[126.9,35.1]},to:{c:[126.91,35.11]},
    vehicle:S.vehicle,dataset:"simulation",scenarioId:"scenario-current",
    registered:Boolean(ui.module.registeredVehicleId(S.vehicle))});
  assert.equal(definition.error,undefined);
  assert.equal(definition.vehicle_profile_id,sharedDefault.id);
});

test("catalog가 차량 선택 UI보다 먼저 도착해도 초기화·늦은 로컬 제원이 등록 기본차량을 되돌리지 않는다",async t=>{
  const ui=await initialSharedVehicle(t,{deferProfiles:true,
    beforeInit:module=>module.setServerVehicleProfiles([sharedDefault])});
  assert.equal(ui.selected(),sharedDefault.id);
  ui.release();await ui.ready;
  assert.equal(S.vehicle.id,sharedDefault.id);
  assert.equal(S.vehicle.width,sharedDefault.input_width_m);
});

test("로컬 제원을 기다리는 동안 받은 catalog의 기본차량은 제원 응답 뒤에도 유지한다",async t=>{
  const ui=await initialSharedVehicle(t,{deferProfiles:true});
  assert.equal(S.vehicle.id,CONFIG.fleetDefault);
  ui.module.setServerVehicleProfiles([sharedDefault]);
  assert.equal(ui.selected(),sharedDefault.id);
  ui.release();await ui.ready;
  assert.equal(S.vehicle.id,sharedDefault.id);
  assert.equal(ui.module.registeredVehicleId(S.vehicle),sharedDefault.id);
});

test("사용자가 기본 보유차량을 명시적으로 다시 골랐다면 catalog와 늦은 제원은 그 선택을 덮지 않는다",async t=>{
  const ui=await initialSharedVehicle(t,{deferProfiles:true});
  ui.select(CONFIG.fleetDefault);
  ui.module.setServerVehicleProfiles([sharedDefault]);
  ui.release();await ui.ready;
  ui.module.setServerVehicleProfiles([sharedOther,sharedDefault]);
  assert.equal(ui.selected(),CONFIG.fleetDefault);
  assert.equal(S.vehicle.width,2.41,"보유차량의 관리카드 전폭을 그대로 유지한다");
  assert.equal(ui.module.registeredVehicleId(S.vehicle),null);
});

test("공용 신고에서 복원한 등록 차량은 UI 초기화·catalog 재조회·제원 응답보다 우선한다",async t=>{
  const ui=await initialSharedVehicle(t,{deferProfiles:true,beforeInit:module=>{
    module.setServerVehicleProfiles([sharedDefault,sharedOther]);
    module.setVehicle(sharedOther.id);
  }});
  assert.equal(ui.selected(),sharedOther.id);
  ui.release();await ui.ready;
  ui.module.setServerVehicleProfiles([sharedOther,{...sharedDefault,name:"합성 기본차량 갱신"}]);
  assert.equal(S.vehicle.id,sharedOther.id);
  assert.equal(S.vehicle.width,sharedOther.input_width_m);
  await ui.module.initVehicleSelect();
  assert.equal(ui.selected(),sharedOther.id);
});

test("catalog에 유효한 기본 ID가 없으면 다른 등록차량을 임의로 고르지 않는다",async t=>{
  const ui=await initialSharedVehicle(t);await ui.ready;
  ui.module.setServerVehicleProfiles([sharedOther,{...sharedDefault,input_width_m:0}]);
  assert.equal(ui.selected(),CONFIG.fleetDefault);
  assert.equal(ui.module.registeredVehicleId(S.vehicle),null);
  ui.module.setServerVehicleProfiles([sharedOther,sharedDefault]);
  assert.equal(ui.selected(),sharedDefault.id,"명시선택이 없으면 유효한 기본값이 확인된 뒤 연결한다");
});

test("자동 연결 뒤 고른 보유차량은 같은 catalog 반복과 재초기화에도 유지한다",async t=>{
  const ui=await initialSharedVehicle(t);await ui.ready;
  ui.module.setServerVehicleProfiles([sharedDefault]);
  ui.select("amb-js");
  ui.module.setServerVehicleProfiles([sharedDefault]);
  ui.module.setServerVehicleProfiles([sharedOther,sharedDefault]);
  await ui.module.initVehicleSelect();
  assert.equal(ui.selected(),"amb-js");
  assert.equal(S.vehicle.widthSource,"profile");
});

async function setup(t,{aiEnabled=false,connection="online",judgment=null,photoState=null,photoStore=null}={}){
  const dom = new JSDOM('<!doctype html><body><div id="veh"></div></body>',{url:"http://localhost/"});
  const globals = new Map(["window","document","fetch"].map(key => [key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  const previousVehicle = S.vehicle;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.fetch = async url => ({ok:true,json:async () => String(url).includes("profiles")
    ? profiles : String(url).includes("fleet_vehicles") ? fleet : {turn_radius_verified:false}});
  await initVehicleSelect();
  setVehicle("pump-js");
  const vehicles = [];
  let changes = 0;
  photoStore ??= {get:() => photoState || ({connection,source:"snapshot",snapshotCapturedAt:"2026-09-29T04:50:48Z",
    road:null,running:false,pollExpired:false})};
  const manualReview = {setVehicle:vehicle => vehicles.push(vehicle),get:() => judgment};
  const assessment = createVehicleAssessment(() => {changes++;},{photoStore,manualReview,aiEnabled});
  const find = selector => dom.window.document.querySelector(selector);
  const select = id => {
    const element = find("#veh select");
    element.value = id;
    element.dispatchEvent(new dom.window.Event("change",{bubbles:true}));
  };
  const toggle = checked => {
    const input = find('.vehicle-assessment input[type="checkbox"]');
    input.checked = checked;
    input.dispatchEvent(new dom.window.Event("change",{bubbles:true}));
  };
  t.after(() => {
    assessment.destroy();
    dom.window.close();
    S.vehicle = previousVehicle;
    for(const [key,descriptor] of globals){
      if(descriptor) Object.defineProperty(globalThis,key,descriptor); else delete globalThis[key];
    }
  });
  return {assessment,find,select,toggle,vehicles,photoStore,w:dom.window,get changes(){return changes;}};
}

test("차종 선택은 같은 도로의 비교색·통과선과 임시 판단 차량 조건을 함께 바꾼다",async t => {
  const ui = await setup(t);
  const features = [road()], original = structuredClone(features);
  // 지산 펌프차 2대는 관리카드 최대 등록 전폭 2.41m 이며 통과선은 +0.3m 다(DECISIONS §330).
  assert.equal(ui.assessment.describe().width,2.41);
  assert.equal(ui.assessment.describe().required,2.71);
  assert.equal(ui.assessment.describe().widthSource,"card");
  assert.equal(ui.assessment.overview(features).evaluatedFeatures[0].properties.demo_effective_verdict,"blocked");
  ui.select("amb-js");
  assert.equal(ui.changes,1);
  assert.equal(ui.assessment.describe().width,1.995);
  assert.equal(ui.assessment.describe().required,2.295);
  assert.equal(ui.vehicles.at(-1).id,"amb-js");
  assert.equal(ui.vehicles.at(-1).required,2.295);
  const result = ui.assessment.overview(features);
  assert.equal(result.evaluatedFeatures[0].properties.demo_effective_verdict,"clear");
  ui.assessment.update(result);
  assert.match(ui.find(".vehicle-assessment-basis").textContent,/1\.995 m.*2\.295 m.*대표 제원/);
  assert.equal(result.displayVerdicts.clear,1,"구간 수 블록은 화면에서 뺐으므로(DECISIONS §365) 집계 결과로 검사한다");
  assert.deepEqual(features,original,"파생 비교가 발행 도로를 덮지 않는다");
});

test("전폭 없는 차종은 이전 차량 결과를 유지하지 않고 비교와 경로 계산을 보류한다",async t => {
  const ui = await setup(t);
  ui.select("light");
  assert.equal(ui.assessment.describe().width,null);
  assert.equal(ui.assessment.describe().required,null);
  assert.equal(ui.vehicles.at(-1).required,null);
  const evaluated = ui.assessment.options().edgePolicy(road(5).properties,{meters:100});
  assert.equal(evaluated.cost,null);
  assert.equal(evaluated.properties.demo_effective_verdict,"unknown");
  const overview = ui.assessment.overview([road(5)]);
  ui.assessment.update(overview);
  assert.match(ui.find(".vehicle-assessment-basis").textContent,/전폭 미확인.*계산 보류/);
  assert.equal(overview.displayVerdicts.unknown,1);
});

test("공용 서버 차량은 보유차량과 분리해 선택하고 실제 catalog ID·폭을 판단과 촬영에 쓴다",async t=>{
  const ui=await setup(t,{aiEnabled:true});
  const profile={id:"vehicle-test",name:"시험 펌프차",input_width_m:2.5};
  setServerVehicleProfiles([profile]);
  assert.equal(S.vehicle.id,"pump-js");
  assert.equal(S.vehicle.width,2.41);
  ui.select(profile.id);
  assert.equal(ui.vehicles.at(-1).id,profile.id);
  assert.equal(ui.assessment.captureVehicleProfileId(),profile.id);
  assert.equal(ui.assessment.describe().width,2.5);
  setServerVehicleProfiles([]);
  assert.equal(S.vehicle.id,"pump-js");
  assert.equal(S.vehicle.width,2.41);
});

test("사진 AI 근거 실패는 제외로 남고 명시적으로 끈 뒤에만 도면 폭 비교로 전환한다",async t => {
  const ui = await setup(t,{aiEnabled:true,connection:"unavailable"});
  assert.equal(ui.find('.vehicle-assessment input[type="checkbox"]').checked,true);
  let result = ui.assessment.overview([road(5)]);
  assert.equal(result.evaluatedFeatures[0].properties.demo_effective_verdict,"unknown");
  assert.equal(ui.assessment.options().edgePolicy(road(5).properties,{meters:100}).cost,null);
  ui.assessment.update(result);
  assert.match(ui.find(".vehicle-assessment-source").textContent,/연결 실패.*계산 보류/);
  ui.toggle(false);
  assert.equal(ui.changes,1);
  assert.equal(ui.assessment.describe().aiEnabled,false);
  result = ui.assessment.overview([road(5)]);
  assert.equal(result.evaluatedFeatures[0].properties.demo_effective_verdict,"clear");
  ui.assessment.update(result);
  assert.match(ui.find(".vehicle-assessment-source").textContent,/도면 폭 비교.*AI 반영 끔/);
});

test("기록 결과 출처와 사람의 임시 판단을 원본 폭 비교와 구분해 표시한다",async t => {
  const ui = await setup(t,{aiEnabled:true,judgment:{id:"synthetic-judgment",decision:"passable",
    reason:"합성 사진에서 입구 확인",expiresAt:Date.parse("2027-01-01T00:00:00Z")}});
  const result = ui.assessment.overview([road()]);
  const evaluated = result.evaluatedFeatures[0].properties;
  assert.equal(evaluated.demo_verdict,"blocked");
  assert.equal(evaluated.demo_effective_verdict,"clear");
  assert.equal(ui.assessment.options().edgePolicy(road().properties,{meters:100}).cost,100);
  ui.assessment.update(result);
  assert.match(ui.find(".vehicle-assessment-source").textContent,/저장된 AI 분석 결과.*실시간 분석 아님/);
  assert.equal(ui.find(".vehicle-assessment-counts"),null,"판정별 구간 수 블록은 2026-10-28 화면에서 뺐다(DECISIONS §365)");
});

test("차종 UI 재초기화는 비교 패널을 보존하고 종료 후에는 선택·토글 구독을 해제한다",async t => {
  const ui = await setup(t);
  const controls = ui.find(".vehicle-assessment");
  assert.equal(controls.previousElementSibling.id,"veh");
  await initVehicleSelect();
  assert.equal(ui.find(".vehicle-assessment"),controls);
  const toggle = controls.querySelector('input[type="checkbox"]');
  ui.assessment.destroy();
  const changes = ui.changes, vehicles = ui.vehicles.length;
  ui.select("amb-js");
  toggle.checked = true;
  toggle.dispatchEvent(new ui.w.Event("change"));
  assert.equal(ui.changes,changes);
  assert.equal(ui.vehicles.length,vehicles);
  assert.equal(ui.find(".vehicle-assessment"),null);
  ui.assessment.update(ui.assessment.overview([road()]));
  ui.assessment.destroy();
});

test("중형 분석은 고정하고 보유 차량 선택 하나로 같은 측정 폭을 다시 비교한다",async t=>{
  const profile={id:"vehicle-midsize-pumper-team-v1",name:"중형 펌프차 (팀 시연 임시값)",input_width_m:2.5};
  const ui=await setup(t,{aiEnabled:true,photoState:{connection:"online",source:"shared",dataset:"simulation",statusVehicle:profile,
    road:{road_status:{road_segment_id:"synthetic-road",vehicle_profile_id:profile.id,observation_state:"current",ai_color:"red",
      raw_free_width_m:2.6,free_width_m:2.3,version:1,analysis_result_id:"new"}}}});
  assert.equal(S.vehicle.width,2.41);assert.equal(ui.assessment.describe().width,2.41);
  assert.equal(ui.find(".vehicle-assessment-server"),null);
  assert.equal(ui.find(".vehicle-assessment-profile"),null);
  assert.equal(ui.find("#veh select").value,"pump-js");
  assert.match(ui.find(".vehicle-assessment-basis").textContent,/2\.410 m.*관리카드/);
  const first=ui.assessment.overview([road(4)]);
  assert.equal(first.evaluatedFeatures[0].properties.demo_verdict,"blocked");
  assert.equal(ui.vehicles.at(-1).id,"pump-js");
  ui.select("amb-js");
  const next=ui.assessment.overview([road(4)]);
  assert.equal(next.evaluatedFeatures[0].properties.demo_verdict,"clear");
  assert.equal(ui.assessment.describe().width,1.995);assert.equal(ui.vehicles.at(-1).id,"amb-js");
  assert.equal(ui.assessment.captureVehicleProfileId(),profile.id);
  assert.equal(ui.photoStore.get("").road.road_status.ai_color,"red","중형 서버 판정은 원본으로 보존한다");
  ui.assessment.update(next);
  assert.match(ui.find(".vehicle-assessment-source").textContent,/측정 폭.*분석 기준.*중형.*선택 차량 전폭으로 다시 비교/);
  ui.select("light");
  assert.equal(ui.assessment.options().edgePolicy(road(4).properties,{meters:100}).cost,null);
  assert.equal(ui.assessment.captureVehicleProfileId(),profile.id,"선택 차량 제원 누락은 경로만 보류하고 중형 분석 조건을 유지한다");
});
