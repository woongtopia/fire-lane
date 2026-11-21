/* 기본 GIS 차량 패널이 관리카드 차량별 등록 전폭을 센터×차종 묶음의 최대값으로
   연결하는지 확인한다. 실제 발행물(web/data/fleet_vehicles.json)과 config.js 를
   읽는 대조 검사이며 실차 치수의 정확도나 현장 통행을 검증하지 않는다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
import vm from "node:vm";

globalThis.CONFIG = vm.runInNewContext(
  readFileSync(new URL("../web/config.js",import.meta.url),"utf8")+"\nCONFIG;");
const {JSDOM} = createRequire(import.meta.url)("jsdom");
const {S} = await import("../web/js/state.js");
const {initVehicleSelect,setVehicle,widthInfo} = await import("../web/js/ui/vehicle.js");
const {widthEdgePolicy,WIDTH_DEDUCTION_M} = await import("../web/js/road-assessment/width-policy.js");
const read = rel => JSON.parse(readFileSync(new URL(rel,import.meta.url),"utf8"));
const profiles = read("../web/assets/vehicles/profiles.json");
const spec = read("../web/data/vehicle_spec.json");
const fleet = read("../web/data/fleet_vehicles.json");

async function setup(t,{fleetResponse=fleet}={}){
  const dom = new JSDOM('<!doctype html><body><div id="veh"></div></body>',{url:"http://localhost/"});
  const globals = new Map(["window","document","fetch"].map(key => [key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  const previousVehicle = S.vehicle;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.fetch = async url => {
    const u = String(url);
    if(u.includes("profiles")) return {ok:true,json:async () => profiles};
    if(u.includes("fleet_vehicles")){
      if(fleetResponse === "fail") throw new Error("synthetic network failure");
      return {ok:true,json:async () => fleetResponse};
    }
    return {ok:true,json:async () => spec};
  };
  await initVehicleSelect();
  t.after(() => {
    dom.window.close();
    S.vehicle = previousVehicle;
    for(const [key,descriptor] of globals){
      if(descriptor) Object.defineProperty(globalThis,key,descriptor); else delete globalThis[key];
    }
  });
  const entry = id => CONFIG.fleet.find(e => e.id === id);
  // 제원표는 2026-10-28 화면에서 뺐다(DECISIONS §365). 근거는 S.vehicle 로 검사한다.
  const sourceTitle = () => dom.window.document.querySelector("#veh select")?.title || "";
  return {entry,sourceTitle};
}

test("config 의 등록번호 묶음은 발행물에 전부 있고 보유 대수와 길이가 같다",() => {
  const plates = new Map(fleet.vehicles.map(v => [v.plate,v]));
  const used = new Set();
  const linked = CONFIG.fleet.filter(e => Array.isArray(e.vehicles));
  assert.ok(linked.length >= 3,"지산·대인 펌프차와 굴절사다리차 묶음이 등록번호를 든다");
  for(const e of linked){
    assert.equal(e.vehicles.length,e.count,`${e.id}: 목록 길이 ≠ 보유 대수`);
    for(const p of e.vehicles){
      assert.ok(plates.has(p),`${e.id}: ${p} 가 fleet_vehicles.json 에 없다`);
      assert.ok(!used.has(p),`${p} 가 두 묶음에 들어 있다`);
      used.add(p);
      assert.ok(plates.get(p).unit.startsWith(e.at),`${e.id}: ${p} 의 소속 ${plates.get(p).unit} 이 ${e.at} 가 아니다`);
    }
  }
  assert.equal(fleet.source,"data/field/fire_vehicle_cards_dongbu_20261006.csv");
  assert.ok(CONFIG.fleetVehicles.endsWith("fleet_vehicles.json"));
});

test("묶음을 고르면 관리카드 최대 등록 전폭과 0.3m 차감 통과선·근거를 S.vehicle 에 남긴다",async t => {
  const ui = await setup(t);
  const expected = [
    ["pump-js",2.41,"998더7329·998더7338"],
    ["pump-di",2.41,"998더7382·998더7376"],
    ["ladder-a",2.48,"998더7380"],
  ];
  for(const [id,width,plates] of expected){
    setVehicle(id);
    assert.equal(S.vehicle.width,width,id);
    assert.equal(S.vehicle.passLine,Math.round((width+WIDTH_DEDUCTION_M)*1e9)/1e9,id);
    assert.equal(S.vehicle.widthSource,"card");
    assert.match(S.vehicle.widthBasis,new RegExp(`관리카드 ${plates.split("·").length}대 최대 등록 전폭 \\(${plates}\\)`));
    assert.match(S.vehicle.widthBasis,/2026-10-06 정리 · 미러 포함 여부 미확인/);
  }
  assert.equal(ui.entry("pump-js").count,2);
  assert.match(ui.sourceTitle(),/보유 대수 — 동부소방서 소방차량현황/,"보유 대수 출처(공공누리 4유형)는 선택 상자의 title 로 남긴다");
  assert.equal(document.querySelector("#veh .veh-sum"),null,"제원표는 그리지 않는다");
  // 등록번호가 없는 묶음은 대표 제원(규격 상한)이며 그 사실을 근거 줄에 적는다.
  setVehicle("tanker");
  assert.equal(S.vehicle.width,2.5);
  assert.equal(S.vehicle.passLine,2.8);
  assert.equal(S.vehicle.widthSource,"profile");
  assert.match(S.vehicle.widthBasis,/^대표 제원 대형 물탱크차 · 실차 미확인$/);
  setVehicle("light");
  assert.equal(S.vehicle.width,null);
  assert.equal(S.vehicle.widthSource,null);
  assert.match(S.vehicle.widthBasis,/^전폭 미확인$/);
});

test("발행물을 못 받거나 등록번호가 빠지면 대표 제원으로 떨어지고 사유를 남긴다",async t => {
  const ui = await setup(t,{fleetResponse:"fail"});
  setVehicle("pump-js");
  assert.equal(S.vehicle.width,2.5);
  assert.equal(S.vehicle.widthSource,"profile");
  assert.match(S.vehicle.widthBasis,/관리카드 발행물 없음/);
  assert.equal(ui.sourceTitle().length > 0,true);
});

test("일부 차량만 카드가 있거나 목록이 보유 대수와 다르면 묶음 최대를 쓰지 않는다",async t => {
  const partial = {...fleet,vehicles:fleet.vehicles.filter(v => v.plate !== "998더7338")};
  await setup(t,{fleetResponse:partial});
  setVehicle("pump-js");
  assert.equal(S.vehicle.width,2.5);
  assert.match(S.vehicle.widthBasis,/관리카드 없음 998더7338/);
  const short = widthInfo({id:"synthetic",profile:"pump_medium",count:3,vehicles:["998더7329"]});
  assert.equal(short.width,2.5);
  assert.equal(short.source,"profile");
  assert.match(short.basis,/관리카드 1대 \/ 보유 3대/);
  const broken = {...fleet,vehicles:fleet.vehicles.map(v => v.plate === "998더7329" ? {...v,width_mm:0} : v)};
  await setup(t,{fleetResponse:broken});
  setVehicle("pump-js");
  assert.equal(S.vehicle.width,2.5,"전폭 0 인 행은 받지 않는다");
});

test("관리카드 전폭 2.41m 의 도면 폭 경계는 2.71 빨강 직전·3.01 노랑·3.02 초록이다",async t => {
  await setup(t);
  setVehicle("pump-js");
  const policy = widthEdgePolicy(S.vehicle.width);
  const verdict = width => policy({seg_uid:"synthetic",width_min_m:width},{meters:100}).properties.demo_effective_verdict;
  assert.equal(verdict(2.70),"blocked");
  assert.equal(verdict(2.71),"needs_cv");
  assert.equal(verdict(3.01),"needs_cv");
  assert.equal(verdict(3.02),"clear");
});
