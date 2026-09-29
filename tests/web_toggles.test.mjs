/* 실제 두 페이지의 토글 이벤트를 실행한다. WebGL 렌더러만 대체한다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
import vm from "node:vm";

const {JSDOM} = createRequire(import.meta.url)("jsdom");
globalThis.CONFIG = vm.runInNewContext(readFileSync(new URL("../web/config.js",import.meta.url),"utf8")+"\nCONFIG;");
globalThis.location = {origin:"http://localhost:8000"};
const {S} = await import("../web/js/state.js");
const {buildToggleRows,bindToggles,bindDispatchFab} = await import("../web/js/ui/toggles.js");
const {addCoverage} = await import("../web/js/layers/coverage.js");

test("CCTV 팝업은 설치 지점 ID를 숨기되 데이터의 ID와 시설 정보는 보존한다",() => {
  const cctv = JSON.parse(readFileSync(new URL("../web/data/cctv.geojson",import.meta.url),"utf8"));
  const popup = CONFIG.markers.find(m => m.id === "m-cctv").popup;
  for(const feature of cctv.features){
    const p = feature.properties;
    const before = structuredClone(p);
    assert.match(p.cctv_site_id,/^CCTV-[0-9a-f]{32}$/);
    const html = popup(p);
    assert.ok(!html.includes(p.cctv_site_id));
    assert.ok(!html.includes("설치 지점 ID"));
    assert.ok(html.includes(`${p.카메라대수}대`));
    assert.deepEqual(p,before);
  }
  assert.ok(!popup({}).includes("미부여"));
  assert.ok(!popup({cctv_site_id:'<img src=x onerror="alert(1)">'}).includes("<img"));
});

function setup(t,page="index.html"){
  const dom = new JSDOM(readFileSync(new URL(`../web/${page}`,import.meta.url),"utf8"));
  globalThis.document = dom.window.document;
  // 이 검사는 차량 제원 fetch와 독립적이다.
  document.getElementById("veh").remove();
  S.dispatchMode = false; S.orthoValidation = false; S.markerOff = new Set(); S.miniMap = null;
  const layers = new Map(), events = new Map(), sources = new Map();
  S.DATA = {streetlights:{type:"FeatureCollection",features:[{type:"Feature",
    properties:{pos_accuracy_m:12},geometry:{type:"Point",coordinates:[126.92,35.15]}}]}};
  const ids = ["seg-l","mk-3d","hyd-pulse","hyd-pulse2","bld-3d","mask-l","mask-soft-l","ortho",
    ...CONFIG.markers.flatMap(m => [m.id+"-sign",m.id+"-cov-f",m.id+"-cov-l",...(m.linkedLayers||[])])];
  for(const id of ids) layers.set(id,{id,layout:{visibility:"visible"},paint:{}});
  S.map = {
    addSource:(id,source) => sources.set(id,source),addLayer:layer => layers.set(layer.id,layer),
    getLayer:id => layers.get(id), getStyle:() => ({layers:[...layers.values()]}),
    getLayoutProperty:(id,key) => layers.get(id).layout[key],
    setLayoutProperty:(id,key,value) => {layers.get(id).layout[key]=value;},
    setPaintProperty:(id,key,value) => {layers.get(id).paint[key]=value;},
    setFilter:(id,value) => {layers.get(id).filter=value;},
    on:(event,callback) => events.set(event,callback),
    fire:(event,data) => events.get(event)?.(data),
    getCenter:() => ({lng:126.92,lat:35.15}), getZoom:() => 16,
    getPitch:() => 30, getBearing:() => 0, easeTo(){},setTerrain(){},
  };
  addCoverage(); buildToggleRows(); bindToggles(); bindDispatchFab(); events.get("load")();
  t.after(() => dom.window.close());
  return {layers,sources,click:key => document.querySelector(`.row[data-t="${key}"]`).click(),
    visible:id => layers.get(id).layout.visibility,
    fab:() => document.getElementById("dispatch-fab").click()};
}

for(const page of ["index.html","demo.html"]){
  test(`${page}: 일반 CCTV → 출동 CCTV·소화전 → 일반 CCTV, 기존 출동 강조와 범위 원 유지`,t => {
    const ui=setup(t,page), before=structuredClone(ui.layers.get("mk-3d"));
    const dispatchEvents=[];
    S.map.on("firelane:dispatch",({on}) => dispatchEvents.push(on));
    assert.equal(ui.visible("m-cctv-sign"),"visible");
    assert.equal(ui.visible("m-hyd-sign"),"none");
    ui.fab();
    assert.equal(S.dispatchMode,true);
    assert.equal(ui.visible("m-cctv-sign"),"visible");
    assert.equal(ui.visible("m-hyd-sign"),"visible");
    assert.equal(ui.visible("m-sta-sign"),"visible");
    assert.equal(ui.visible("m-fs-sign"),"visible");
    assert.equal(ui.visible("m-cctv-cov-f"),"visible","기존 출동 범위 원은 계속 켠다");
    assert.ok(Array.isArray(ui.layers.get("seg-l").paint["line-opacity"]),"기존 도로 강조식 유지");
    assert.equal(document.querySelector('.row.dispatch .tg').classList.contains("on"),true);
    ui.click("dispatch");
    assert.equal(ui.visible("m-cctv-sign"),"visible");
    assert.equal(ui.visible("m-hyd-sign"),"none");
    assert.equal(ui.visible("m-cctv-cov-f"),"none");
    assert.equal(ui.layers.get("seg-l").paint["line-opacity"],0.92);
    assert.equal(document.getElementById("dispatch-fab").classList.contains("on"),false);
    assert.deepEqual(ui.layers.get("mk-3d"),before,"3D 시설 필터·표시 상태를 바꾸지 않는다");
    assert.equal(S.markerOff.size,0);
    assert.deepEqual(dispatchEvents,[true,false],"데모 표시에도 출동 모드 변경을 알린다");
  });
}

test("개별 CCTV·소화전 숨김은 모드 왕복으로 풀리지 않고 다시 켜도 현재 모드를 따른다",t => {
  const ui=setup(t);
  ui.click("m-cctv"); ui.fab();
  assert.equal(ui.visible("m-cctv-sign"),"none","개별 숨김은 출동 중에도 유지한다");
  ui.fab();
  assert.equal(ui.visible("m-cctv-sign"),"none");
  ui.click("m-cctv");
  assert.equal(ui.visible("m-cctv-sign"),"visible");
  ui.click("m-hyd"); ui.fab();
  assert.equal(ui.visible("m-hyd-sign"),"none");
  assert.ok(S.markerOff.has("m-hyd"));
  ui.click("m-hyd");
  assert.equal(ui.visible("m-hyd-sign"),"visible");
  ui.click("m-cctv");
  assert.equal(ui.visible("m-cctv-sign"),"none","출동 중 개별 CCTV를 끌 수 있다");
  ui.click("m-cctv");
  assert.equal(ui.visible("m-cctv-sign"),"visible","출동 중 CCTV를 다시 켜면 표시한다");
  ui.fab(); ui.click("m-hyd"); ui.click("m-hyd");
  assert.equal(ui.visible("m-hyd-sign"),"none","일반 모드에서 소화전을 켜도 표지판은 숨김");
});

for(const page of ["index.html","demo.html"]){
  test(`${page}: 가로등 오차 원 자료는 보존하고 토글·출동·마커 재표시로 켜지지 않는다`,t => {
    const ui=setup(t,page);
    const data=JSON.stringify(S.DATA.streetlights), coverage=JSON.stringify(ui.sources.get("m-light-cov"));
    assert.ok(ui.sources.get("m-light-cov").data.features.length);
    assert.equal(document.querySelector('[data-t="m-light-cov"]'),null);
    assert.ok(document.querySelector('[data-t="m-light"]'));
    assert.ok(document.querySelector('[data-t="m-cctv-cov"]'));
    const checkHidden=() => {
      for(const id of ["m-light-cov-f","m-light-cov-l"]) assert.equal(ui.visible(id),"none");
    };
    checkHidden(); ui.fab(); checkHidden();
    ui.click("m-light"); ui.click("m-light"); checkHidden();
    ui.click("ortho"); ui.click("ortho"); checkHidden();
    ui.fab(); checkHidden();
    assert.equal(JSON.stringify(S.DATA.streetlights),data);
    assert.equal(JSON.stringify(ui.sources.get("m-light-cov")),coverage);
  });
}

test("항공 정합 검증 중 아이콘은 숨기고 종료 시 현재 출동 모드를 반영한다",t => {
  const ui=setup(t);
  ui.click("ortho"); ui.fab();
  assert.equal(ui.visible("m-cctv-sign"),"none");
  assert.equal(ui.visible("m-hyd-sign"),"none");
  ui.click("ortho");
  assert.equal(ui.visible("m-cctv-sign"),"visible");
  assert.equal(ui.visible("m-hyd-sign"),"visible");
});
