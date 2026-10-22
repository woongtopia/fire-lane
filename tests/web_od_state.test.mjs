/* 실제 OD 패널 이벤트 회귀. WebGL/카메라 이동만 스텁이며 검색·선택은
   실제 od.js/places.js를 실행한다. node --test tests/web_od_state.test.mjs */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";

// 프로젝트에 설치한 jsdom을 우선하며, 개발 환경의 NODE_PATH도 지원한다.
const { JSDOM } = createRequire(import.meta.url)("jsdom");
globalThis.CONFIG = vm.runInNewContext(
  readFileSync(new URL("../web/config.js", import.meta.url), "utf8") + "\nCONFIG;");
const { S } = await import("../web/js/state.js");
const { createRoutePhotos } = await import("../web/js/ui/route-photos.js");
const { createCctvPhotoViewer } = await import("../web/js/ui/cctv-photos.js");
let caseId = 0;

const point = (name, c) => ({ type:"Feature", properties:{ name, addr:"검수용 합성 주소" },
  geometry:{ type:"Point", coordinates:c } });

async function setup(t,{demo=false,widthDemo=false,autoStart=false,beforeInit=null,vehicleLoad=null,
  routePhotos=null,demoPhotos=null,routeOptions=() => ({}),url="http://localhost/"}={}){
  const stages = demo ? '<nav class="demo-stage-controls"><button type="button" data-demo-stage="overview">1. 동명동 전체 판정</button><button type="button" data-demo-stage="routes">2. 두 경로 비교</button></nav>' : "";
  const dom = new JSDOM(`<!doctype html><body><div id="map"><div id="canvas"><canvas></canvas></div></div>${stages}<div id="od"></div><div id="veh"></div><div id="tip"></div></body>`, {url});
  const w = dom.window;
  globalThis.document = w.document;
  globalThis.location = w.location;
  globalThis.innerWidth = w.innerWidth;
  globalThis.maplibregl = { LngLat:class { distanceTo(){ return 100; } } };
  const noop = () => {};
  w.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, {
    get:(_target, key) => {
      if(key === "getImageData")
        return () => ({ data:new Uint8ClampedArray(4), width:1, height:1 });
      if(key === "createRadialGradient") return () => ({ addColorStop:noop });
      return noop;
    },
  });
  const sources = new Map(), events = new Map(), frames = [], layers = new Map(), jumps = [];
  S.map = {
    getCanvasContainer:() => w.document.getElementById("canvas"),
    project:([lng,lat]) => ({x:(lng-126.91)*10000,y:(35.16-lat)*10000}),
    addSource:(id, source) => sources.set(id, {
      data:source.data, setData(fc){ this.data = fc; },
    }),
    getSource:id => sources.get(id), addLayer:layer => layers.set(layer.id, structuredClone(layer)),
    hasImage:() => false, addImage:noop, getLayer:id => layers.get(id),
    getPaintProperty:(id, key) => layers.get(id)?.paint?.[key],
    setPaintProperty:(id, key, value) => { (layers.get(id).paint ||= {})[key] = value; },
    getLayoutProperty:(id, key) => layers.get(id)?.layout?.[key],
    getStyle:() => ({ layers:[...layers.values()] }),
    setLayoutProperty:(id, key, value) => {
      const layer = layers.get(id);
      layer.layout = { ...layer.layout, [key]:value };
    },
    getCenter:() => [126.92, 35.15], getPitch:() => 12, getBearing:() => 8,
    jumpTo:camera => jumps.push(camera), resize:noop,
    getZoom:() => 17, flyTo:noop, fitBounds:(bounds, options) => frames.push({ bounds, options }),
    on:(event, layerOrCallback, callback) => events.set(callback ? `${event}:${layerOrCallback}` : event, callback || layerOrCallback),
    fire:(event) => events.get(event)?.(),
    off:(event, cb) => {if(events.get(event) === cb) events.delete(event);},
  };
  S.DATA = {
    poiRaw:[point("동명펍", [126.92, 35.15]), point("커피내음", [126.921, 35.151])],
    bldRaw:[], segRaw:[],
    sta:{ features:[{ type:"Feature",
      properties:{ "소방서 및 안전센터명":"동부소방서_지산119센터", "주소":"검수용 센터 주소" },
      geometry:{ type:"Point", coordinates:[126.9208, 35.1501] } }] },
  };
  let vehicleReady = null;
  if(widthDemo){
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async url => {
      if(vehicleLoad) await vehicleLoad;
      const path = String(url).includes("profiles") ? "../web/assets/vehicles/profiles.json" : "../web/data/vehicle_spec.json";
      return {ok:true,json:async () => JSON.parse(readFileSync(new URL(path,import.meta.url)))};
    };
    t.after(() => { globalThis.fetch = originalFetch; });
    const {initVehicleSelect} = await import("../web/js/ui/vehicle.js");
    vehicleReady = initVehicleSelect();
    if(!vehicleLoad) await vehicleReady;
  }
  if(beforeInit) await beforeInit();
  // 모듈의 OD 상태만 테스트별로 분리한다. 소스 코드를 복제/변환하지 않는다.
  const { initOD } = await import(new URL(
    `../web/js/ui/od.js?od-state-test=${++caseId}`, import.meta.url));
  const {createDemoRouteView} = demo ? await import("../web/js/demo/controller.js") : {};
  const routing = initOD({...demo ? {routeView:ctx => createDemoRouteView(ctx,{autoStart,widthDemo,photos:demoPhotos})} : {},routePhotos,routeOptions});
  let removed=false;
  const remove=()=>{if(!removed){removed=true;events.get("remove")?.();}};
  t.after(() => { remove(); w.close(); });
  const find = selector => w.document.querySelector(selector);
  const input = (role, value) => {
    const el = find(`.od-in[data-role="${role}"]`);
    el.focus(); el.value = value;
    el.dispatchEvent(new w.Event("input", { bubbles:true }));
    return el;
  };
  const mapClick = (c = [126.93, 35.16]) => events.get("click")({
    lngLat:{ lng:c[0], lat:c[1] }, point:{ x:100, y:100 },
  });
  return { w, find, input, mapClick, sources, frames, layers, jumps, vehicleReady, remove, routing,
    layerEvent:(event,layer,feature) => events.get(`${event}:${layer}`)?.({features:[feature],point:{x:30,y:30}}) };
}

async function roadFixture({ verdict = "clear" } = {}){
  S.DATA.segRaw = [{ type:"Feature",
    properties:{ seg_uid:"a", verdict, road_name:"검수도로", length_m:100 },
    geometry:{ type:"LineString", coordinates:[[126.92, 35.15], [126.921, 35.15]] } }];
  const { initRoute } = await import("../web/js/ui/route.js");
  initRoute({ a:{ passable:verdict === "blocked" ? 0 : 1, cost:100 } });
}

async function entranceFixture(){
  // 도착 상호의 최근접 골목은 차단됐지만 골목 끝이 넓은 도로와 연결된다.
  S.DATA.segRaw = [
    { type:"Feature", properties:{ seg_uid:"alley", verdict:"blocked", road_name:"검수골목", length_m:30 },
      geometry:{ type:"LineString", coordinates:[[126.92, 35.14996], [126.9203, 35.14996]] } },
    { type:"Feature", properties:{ seg_uid:"main", verdict:"clear", road_name:"검수대로", length_m:70 },
      geometry:{ type:"LineString", coordinates:[[126.9203, 35.14996], [126.921, 35.14996]] } },
  ];
  const { initRoute } = await import("../web/js/ui/route.js");
  initRoute({ alley:{ passable:0, cost:null }, main:{ passable:1, cost:70 } });
}

async function routeChoiceFixture(){
  // 합성 도로망: 짧은 노랑길과 긴 초록길, 직접 지정 실패를 확인할 빨강길.
  const from = [126.9208,35.1501], to = [126.92,35.15];
  const road = (uid,verdict,meters,coordinates) => ({type:"Feature",
    properties:{seg_uid:uid,road_name:`검수 ${uid}`,verdict,length_m:meters},
    geometry:{type:"LineString",coordinates}});
  S.DATA.segRaw = [
    road("short-yellow","needs_cv",80,[from,to]),
    road("long-green","clear",160,[from,[126.921,35.1505],to]),
    road("blocked-red","blocked",50,[from,[126.9204,35.1497],to]),
  ];
  const {initRoute} = await import("../web/js/ui/route.js");
  initRoute({"short-yellow":{passable:1,cost:200},"long-green":{passable:1,cost:160},
    "blocked-red":{passable:0,cost:null}});
}

// 실제 공통 목록과 OD를 실행하고 사진창·설치 선택의 외부 효과만 대신한다.
function routePhotosHarness(){
  let catalog={status:"loading"},selected=null,coverage=null,destroys=0;
  const listeners=new Set(),selectionListeners=new Set(),calls=[],located=[],opened=[];
  const select=siteId=>{
    if(selected===siteId) return;
    selected=siteId;
    for(const listener of [...selectionListeners]) listener(siteId);
  };
  const photos={
    movesMapOnSelection:false,
    getCatalog:()=>catalog,
    getSelectedSiteId:()=>selected,
    subscribeCatalog(listener){listeners.add(listener);return()=>listeners.delete(listener);},
    subscribeSelection(listener){selectionListeners.add(listener);return()=>selectionListeners.delete(listener);},
    setNearbyRoadCoverage(value){coverage=value;},
    closeScopedPhotos(){select(null);},
    openSite(siteId,options){opened.push({siteId,options});select(siteId);return true;},
    locateSite(siteId){located.push(siteId);select(siteId);return true;},
    publish(next){catalog=next;for(const listener of [...listeners]) listener();},
    select,
  };
  return {photos,listeners,selectionListeners,calls,located,opened,
    get coverage(){return coverage;},get destroys(){return destroys;},
    factory(context){
      const view=createRoutePhotos({...context,photos,
        getNearbyCctvs:()=>({cctvFeatures:S.DATA.cctv?.features,radiusM:25}),
        getCctvIconUrl:({selected=false}={})=>`data:image/png;base64,${selected ? "c2VsZWN0ZWQ=" : "Y2FtZXJh"}`});
      return {...view,
        setRoute(next,key){calls.push({ok:next?.ok,features:structuredClone(next?.features || []),key});view.setRoute(next,key);},
        destroy(){destroys++;view.destroy();},
      };
    },
  };
}

function routeChoiceCctvs(){
  // 서로 떨어진 빠른길·안전길의 합성 설치 지점이다. 입력 배열은 진행 순서와 다르게 둔다.
  const camera=(siteId,coordinates)=>({type:"Feature",properties:{cctv_site_id:siteId,
    소재지도로명주소:`합성 설치 주소 ${siteId}`},geometry:{type:"Point",coordinates}});
  const features=[camera("safe-later",[126.9208,35.1504]),
    camera("fast-later",[126.92024,35.15003-24/111320]),
    camera("safe-first",[126.92095,35.1504]),
    camera("fast-first",[126.92056,35.15007-24/111320])];
  S.DATA.cctv={type:"FeatureCollection",features};
  return features;
}

const routeCctvIds=ui=>[...ui.w.document.querySelectorAll("#od .route-photo-sites [data-cctv-site-id]")]
  .map(button=>button.dataset.cctvSiteId);

const cctvKey=(ui,target,key,options={})=>{
  const event=new ui.w.KeyboardEvent("keydown",{key,bubbles:true,cancelable:true,...options});
  target.dispatchEvent(event);
  return event;
};

async function keyboardCctvFixture(t,demo){
  const cctv=routePhotosHarness(),ui=await setup(t,demo
    ? {demo:true,demoPhotos:cctv.photos} : {routePhotos:cctv.factory});
  if(demo){
    await comparisonFixture();
    ui.find('[data-act="demo"]').click();
    // 짧은 발표 예시의 실제 설치 CCTV 수와 분리해 실제 경로 위 세 합성 지점으로 UI를 검사한다.
    const coordinates=[...new Map(ui.sources.get("compare-vehicle").data.features
      .flatMap(feature=>feature.geometry.coordinates).map(coordinate=>[coordinate.join(","),coordinate])).values()];
    assert.ok(coordinates.length>=3);
    S.DATA.cctv={type:"FeatureCollection",features:[coordinates[0],coordinates[Math.floor(coordinates.length/2)],coordinates.at(-1)]
      .map((coordinate,index)=>({type:"Feature",properties:{cctv_site_id:`demo-keyboard-${index}`},
        geometry:{type:"Point",coordinates:coordinate}}))};
    cctv.photos.publish({status:"loading"});
  } else {
    await routeChoiceFixture(); routeChoiceCctvs();
    // 순번 2→3과 양끝 순환을 구분하기 위한 합성 설치 지점이다.
    S.DATA.cctv.features.push({type:"Feature",properties:{cctv_site_id:"fast-middle"},
      geometry:{type:"Point",coordinates:[126.9204,35.15005-24/111320]}});
    chooseStation(ui.find); chooseShop(ui);
  }
  const ids=routeCctvIds(ui);
  assert.ok(ids.length>=3,"연속 순번과 양끝 순환을 검사할 CCTV가 세 곳 이상 있어야 한다");
  return {ui,cctv,ids,button:siteId=>ui.find(`[data-cctv-site-id="${siteId}"]`)};
}

async function comparisonFixture(){
  // 발표 화면도 실제 도로 자료와 배포 비용표로 계산한다. CCTV 결과는 명시적 가정이다.
  S.DATA.segRaw = JSON.parse(readFileSync(new URL("../web/data/segments.geojson", import.meta.url))).features;
  const costs = JSON.parse(readFileSync(new URL("../web/data/route_vehicle.json", import.meta.url)));
  const { initRoute } = await import("../web/js/ui/route.js");
  initRoute(costs);
  S.map.addSource("seg", {type:"geojson",data:{type:"FeatureCollection",features:S.DATA.segRaw}});
  S.map.addLayer({id:"seg-l",type:"line",source:"seg",layout:{visibility:"visible"},
    paint:{"line-width":2,"line-color":["match",["get","verdict"],
      "clear","#4ad18f","needs_cv","#ffab2e","blocked","#ff4d3d","#5a6272"]}});
  return costs;
}

async function widthRouteFixture(){
  // 실제 제원 선택이 통과 여부를 바꿀 수 있는 작은 합성 도로망이다.
  // 좁은 길은 통과하면 노랑(×2)이다. 60m×2=120 < 160m 이므로 통과할 때 선택되고,
  // 80m 로 두면 점수가 160 으로 같아져 동점 처리(미정)에 기대게 된다.
  const from = [126.9208,35.1501], to = [126.92,35.15];
  S.DATA.segRaw = [
    {type:"Feature",properties:{seg_uid:"narrow",road_name:"합성 짧은 길",verdict:"needs_cv",width_min_m:2.7,length_m:60,in_emd:true},
      geometry:{type:"LineString",coordinates:[from,to]}},
    {type:"Feature",properties:{seg_uid:"wide",road_name:"합성 넓은 길",verdict:"clear",width_min_m:4.5,length_m:160,in_emd:true},
      geometry:{type:"LineString",coordinates:[from,[126.921,35.1505],to]}},
  ];
  const {initRoute} = await import("../web/js/ui/route.js");
  initRoute({narrow:{passable:0,cost:null},wide:{passable:1,cost:160}});
  S.map.addSource("seg",{type:"geojson",data:{type:"FeatureCollection",features:S.DATA.segRaw}});
  S.map.addLayer({id:"seg-l",type:"line",source:"seg",layout:{visibility:"visible"},paint:{"line-color":"#888"}});
}

function setDemoWidth(ui,value){
  const input = ui.find('.demo-vehicle-width input[type="number"]');
  input.value = String(value);
  input.dispatchEvent(new ui.w.Event("input",{bubbles:true}));
}

const routeIdentity = features => features.map(f => ({geometry:f.geometry,
  uid:f.properties.seg_uid,length:f.properties.length_m,verdict:f.properties.verdict}));

const localDemoFrom = [126.92638,35.149056];
const routeMeters = features => features.reduce((sum,f) => sum+f.properties.length_m,0);
const displayedMeters = value => value >= 1000 ? `${(value/1000).toFixed(2)} km` : `${Math.round(value)} m`;
const pointDistance = (a,b) => Math.hypot((a[0]-b[0])*111320*Math.cos(35.153*Math.PI/180),(a[1]-b[1])*111320);
function setManualFrom(ui, coordinate){
  ui.find('[data-act="pick"][data-role="from"]').click(); ui.mapClick(coordinate);
  ui.find('[data-act="pick-road"][data-role="from"]').click(); ui.mapClick(coordinate);
  assert.ok(pointDistance(S.od.from.roadC,coordinate) < 0.5);
}
function assertComparisonDisplay(ui){
  const baseline = ui.sources.get("compare-baseline").data.features;
  const vehicle = ui.sources.get("compare-vehicle").data.features;
  for(const [kind,features] of [["baseline",baseline],["vehicle",vehicle]]){
    assert.ok(features.length, `${kind}: 실제 경로가 있어야 한다`);
    for(const [i,f] of features.entries()){
      assert.ok(f.properties.length_m > 0);
      if(i) assert.ok(pointDistance(features[i-1].geometry.coordinates.at(-1),f.geometry.coordinates[0]) <= 0.5,
        `${kind}: 경로 조각 사이에 도로 없는 직선이 생기면 안 된다`);
    }
    assert.equal(ui.find(`.compare-card.${kind} strong`).textContent,displayedMeters(routeMeters(features)),
      "표시 거리는 가중 점수가 아니라 실제 부분 거리 합이다");
    assert.ok(pointDistance(features.at(-1).geometry.coordinates.at(-1),S.od.to.roadC) < 0.5);
  }
  assert.deepEqual(baseline[0].geometry.coordinates[0],vehicle[0].geometry.coordinates[0],"같은 출발 도로점 비교");
  assert.deepEqual(baseline.at(-1).geometry.coordinates.at(-1),vehicle.at(-1).geometry.coordinates.at(-1),"같은 도착 도로점 비교");
  const difference = routeMeters(vehicle)-routeMeters(baseline);
  const text = ui.find(".compare-difference").textContent;
  assert.ok(text.includes(`같은 도로 출발·도착점 · 거리 차이 ${displayedMeters(Math.abs(difference))}`));
  if(Math.abs(difference) >= 0.5) assert.ok(text.includes(difference > 0 ? "더 이동" : "덜 이동"));
  return {baseline,vehicle};
}

function assertWidthRoute(ui){
  const {baseline,vehicle} = assertComparisonDisplay(ui);
  for(const f of vehicle){
    assert.notEqual(f.properties.demo_verdict,"blocked","현재 폭에서 차단된 도로 제외");
    assert.ok(Number.isFinite(f.properties.width_min_m) && f.properties.demo_margin_m >= 0,
      "실제 도로 폭 근거와 통과 여유가 있는 경로만 사용");
    assert.ok([1,2,5].includes(f.properties.demo_weight));
  }
  if(baseline.every(f => Number.isFinite(f.properties.demo_weight)))
    assert.ok(weightedScore(vehicle) <= weightedScore(baseline)+1e-6,"통과 가능한 거리 최단 경로보다 가중 비용이 크지 않다");
  return {baseline,vehicle};
}

function chooseStation(find, role = "from"){
  find(`[data-act="sta"][data-role="${role}"]`).click();
  find(`.od-field.${role} .od-row`).click();
}

function chooseShop({ find, input }, role = "to", query = "동명"){
  input(role, query);
  find(`.od-field.${role} .od-row`).click();
}

test("긴 아파트 검색 이름은 동 번호를 따로 표시하고 선택한 동의 원이름·접근점을 유지한다", async t => {
  const prefix = "그랜드센트럴아파트";
  const apartments = [
    {dong:"101동", id:"gc-101", c:[126.921,35.151], approach:[126.9211,35.1511]},
    {dong:"102동", id:"gc-102", c:[126.922,35.152], approach:[126.9221,35.1521]},
  ];
  const {w, find, input} = await setup(t, {beforeInit:() => {
    S.DATA.apartments = {places:{type:"FeatureCollection", features:apartments.map(a => ({
      type:"Feature", geometry:{type:"Point", coordinates:a.c},
      properties:{name:`${prefix} ${a.dong}`, dong:a.dong, id:a.id,
        complex_id:"grandcentral", status:"candidate", approach_coordinate:a.approach},
    }))}};
  }});
  input("to", "그랜드센트럴");
  const rows = [...w.document.querySelectorAll(".od-field.to .od-row")];
  assert.equal(rows.length, 2);
  rows.forEach((row, i) => {
    const name = row.querySelector(".nm.apt-nm");
    assert.ok(name, "단지명과 동 번호를 나눠 표시할 이름 영역이 있어야 한다");
    assert.equal(name.querySelector(".apt-name").textContent, prefix);
    assert.equal(name.querySelector(".apt-dong").textContent, apartments[i].dong);
    assert.equal(name.textContent, `${prefix} ${apartments[i].dong}`);
    assert.equal(name.title, `${prefix} ${apartments[i].dong}`);
  });
  rows[1].querySelector(".apt-dong").click();
  assert.equal(S.od.to.name, `${prefix} 102동`);
  assert.equal(S.od.to.apartmentId, "gc-102");
  assert.equal(S.od.to.complexId, "grandcentral");
  assert.deepEqual(S.od.to.c, apartments[1].c);
  assert.deepEqual(S.od.to.roadC, apartments[1].approach);
  const to = input("to", "그랜드센트럴");
  to.dispatchEvent(new w.KeyboardEvent("keydown", {key:"ArrowDown", bubbles:true}));
  to.dispatchEvent(new w.KeyboardEvent("keydown", {key:"Enter", bubbles:true}));
  assert.equal(S.od.to.name, `${prefix} 101동`);
  assert.equal(S.od.to.apartmentId, "gc-101");
  assert.deepEqual(S.od.to.roadC, apartments[0].approach);
  input("to", "동명펍");
  assert.equal(find(".od-field.to .od-row .nm").textContent, "동명펍");
  assert.equal(find(".od-field.to .od-row .apt-dong"), null);
});

test("아파트 동 검색은 접근점을 유지하고 내부 미확인 안내·도로 수정 복귀·맞바꾸기를 연결한다",async t=>{
  const start=[126.9208,35.1501], gate=[126.921,35.1501], approach=[126.921,35.1505], building=[126.9211,35.15055];
  const line=(uid,co,properties)=>({type:"Feature",geometry:{type:"LineString",coordinates:co},
    properties:{seg_uid:uid,road_name:"검수통로",...properties}});
  const ui=await setup(t,{beforeInit:async()=>{
    S.DATA.segRaw=[line("public",[start,gate],{length_m:20,verdict:"clear"})];
    S.DATA.apartments={segments:{type:"FeatureCollection",features:[line("internal",[gate,approach],{
      length_m:40,kind:"apartment_candidate",complex_id:"samsung",status:"candidate",routing_eligible:true,
      vehicle_access:"unknown",width_m:null,verdict:"unknown",route_cost:200})]},
      places:{type:"FeatureCollection",features:[{type:"Feature",geometry:{type:"Point",coordinates:building},
        properties:{name:"삼성아파트 1동",dong:"1동",complex_id:"samsung",bul_man_no:"1",status:"candidate",
          approach_coordinate:approach}}]}};
    const {initRoute}=await import("../web/js/ui/route.js");
    initRoute({public:{cost:20,passable:1}});
  }});
  chooseStation(ui.find); chooseShop(ui,"to","삼성아파트1동");
  assert.deepEqual(S.od.to.c,building); assert.deepEqual(S.od.to.roadC,approach);
  assert.equal(S.od.to.complexId,"samsung"); assert.equal(S.od.to.roadSelection,"apartment");
  assert.match(ui.find("#od").textContent,/아파트 내부 통로 후보 포함/);
  assert.match(ui.find("#od").textContent,/폭·차량 통행 미확인/);
  assert.deepEqual(ui.sources.get("od-route").data.features.map(f=>f.properties.seg_uid),["public","internal"]);
  ui.find('[data-act="pick-road"][data-role="to"]').click(); ui.mapClick(gate);
  assert.equal(S.od.to.roadSelection,"manual");
  ui.find('[data-act="reset-road"][data-role="to"]').click();
  assert.deepEqual(S.od.to.roadC,approach); assert.equal(S.od.to.roadSelection,"apartment");
  ui.find('[data-act="swap"]').click();
  assert.deepEqual(S.od.from.roadC,approach); assert.equal(S.od.from.complexId,"samsung");
  assert.match(ui.find("#od").textContent,/아파트 내부 통로 후보 포함/);
});

test("일반 GIS는 빠른·안전 경로를 비교하고 선택한 안내선과 요약·포커스를 함께 전환한다", async t => {
  const ui = await setup(t);
  await routeChoiceFixture();
  chooseStation(ui.find); chooseShop(ui);
  const button = policy => ui.find(`[data-route-policy="${policy}"]`);
  const displayed = () => ui.sources.get("od-route").data.features.map(f => f.properties.seg_uid);
  const places = structuredClone({from:S.od.from,to:S.od.to});
  assert.equal(ui.w.document.querySelectorAll(".od-route-option").length,2);
  assert.equal(button("fast").getAttribute("aria-pressed"),"true");
  assert.equal(button("safe").getAttribute("aria-pressed"),"false");
  assert.match(button("fast").textContent,/80 m[\s\S]*초록길 0%[\s\S]*노랑·회색 80 m/);
  assert.match(button("safe").textContent,/160 m[\s\S]*초록길 100%[\s\S]*노랑·회색 0 m/);
  assert.deepEqual(displayed(),["short-yellow"],"발행 비용 최소가 아니라 거리 최단을 기본 선택한다");
  assert.equal(ui.find(".od-route-status"),null,"카드 아래 안내 중 문구를 표시하지 않는다");
  const color = policy => CONFIG.routeChoice[policy].color;
  const displayedColor = () => ui.layers.get("od-route-l").paint["line-color"];
  assert.equal(button("fast").style.getPropertyValue("--route-accent"),color("fast"));
  assert.equal(button("safe").style.getPropertyValue("--route-accent"),color("safe"));
  assert.equal(displayedColor(),"#0788f5","경로는 카드 색과 관계없이 파란색으로 채운다");
  assert.equal(ui.layers.get("od-route-casing").paint["line-opacity"],1);
  assert.match(ui.find(".od-rt-eta").textContent,/소요시간 미산출/);
  assert.doesNotMatch(ui.find(".od-route").textContent,/가정 평균|약 \d+분|1분 미만/);
  button("safe").focus(); button("safe").click();
  assert.deepEqual(displayed(),["long-green"]);
  assert.equal(displayedColor(),"#0788f5","안전 경로로 바꿔도 파란 채움을 유지한다");
  assert.equal(ui.find(".od-route-choice-summary").style.getPropertyValue("--route-accent"),color("safe"));
  assert.equal(button("safe").getAttribute("aria-pressed"),"true");
  assert.equal(ui.w.document.activeElement,button("safe"));
  assert.match(ui.find(".od-rt-top").textContent,/160 m/);
  assert.equal(ui.find(".od-route-status"),null);
  assert.deepEqual({from:S.od.from,to:S.od.to},places);
  assert.equal(ui.frames.at(-1).bounds[1][1],35.1505,"먼 우회 구간도 지도 범위에 포함한다");
  button("fast").click();
  assert.deepEqual(displayed(),["short-yellow"]);
  assert.equal(displayedColor(),"#0788f5","경로는 카드 색과 관계없이 파란색으로 채운다");
  assert.match(ui.find(".od-rt-top").textContent,/80 m/);
  assert.equal(ui.w.document.activeElement,button("fast"));
});

test("원본 GIS CCTV 목록은 선택한 빠른·안전 경로만 따르고 CCTV 선택은 경로·시야를 바꾸지 않는다",async t=>{
  const cctv=routePhotosHarness(),ui=await setup(t,{routePhotos:cctv.factory});
  await routeChoiceFixture(); routeChoiceCctvs();
  chooseStation(ui.find); chooseShop(ui);
  const originalPlaces=structuredClone({from:S.od.from,to:S.od.to});
  assert.deepEqual(routeCctvIds(ui),["fast-first","fast-later"]);
  assert.deepEqual(cctv.calls.at(-1).features,ui.sources.get("od-route").data.features,
    "현재 선택 경로의 잘린 형상을 그대로 전달한다");
  assert.deepEqual(cctv.calls.at(-1).features.map(f=>f.properties.seg_uid),["short-yellow"]);
  const camera=ui.find('[data-cctv-site-id="fast-first"]'),calls=cctv.calls.length,frames=ui.frames.length;
  camera.click();
  assert.equal(ui.find('[data-cctv-site-id="fast-first"]'),camera,"선택은 목록 DOM을 다시 만들지 않는다");
  assert.equal(camera.getAttribute("aria-pressed"),"true");
  assert.equal(camera.classList.contains("is-selected"),true);
  assert.deepEqual(cctv.located,["fast-first"]);
  assert.equal(cctv.coverage.siteId,"fast-first");
  assert.deepEqual(cctv.coverage.collection.features.map(f=>f.properties.seg_uid),["short-yellow"]);
  assert.equal(cctv.calls.length,calls);
  assert.equal(ui.frames.length,frames);
  ui.find('[data-route-policy="safe"]').click();
  assert.deepEqual(routeCctvIds(ui),["safe-first","safe-later"]);
  assert.equal(cctv.photos.getSelectedSiteId(),null,"새 경로에는 이전 목록 선택을 남기지 않는다");
  assert.equal(cctv.coverage,null);
  assert.deepEqual(cctv.calls.at(-1).features,ui.sources.get("od-route").data.features);
  assert.deepEqual(cctv.calls.at(-1).features.map(f=>f.properties.seg_uid),["long-green"]);
  assert.equal(ui.w.document.activeElement,ui.find('[data-route-policy="safe"]'));
  assert.deepEqual({from:S.od.from,to:S.od.to},originalPlaces);
  ui.find('[data-route-policy="fast"]').click();
  assert.deepEqual(routeCctvIds(ui),["fast-first","fast-later"]);
  assert.equal(ui.w.document.activeElement,ui.find('[data-route-policy="fast"]'));
  assert.equal(ui.find(".compare-cards"),null);
  assert.equal([...ui.sources.keys()].some(id=>id.startsWith("compare-")),false);
});

async function assessmentRouteFixture(){
  await routeChoiceFixture();
  for(const feature of S.DATA.segRaw){
    const properties = feature.properties;
    properties.width_min_m = {"short-yellow":3,"long-green":4,"blocked-red":2}[properties.seg_uid];
    if(properties.seg_uid === "long-green") properties.length_m = 120;
  }
  routeChoiceCctvs();
}

test("기본 GIS는 차량 폭 갱신 뒤 안전 선택을 유지하며 새 비교색·거리·CCTV를 카메라 이동 없이 표시한다",async t=>{
  const {widthEdgePolicy} = await import("../web/js/road-assessment/width-policy.js");
  let width = 2.5;
  const cctv=routePhotosHarness(),ui=await setup(t,{routePhotos:cctv.factory,
    routeOptions:() => ({edgePolicy:widthEdgePolicy(width)})});
  await assessmentRouteFixture();
  chooseStation(ui.find); chooseShop(ui);
  ui.find('[data-route-policy="safe"]').click();
  assert.deepEqual(ui.sources.get("od-route").data.features.map(f=>f.properties.seg_uid),["long-green"]);
  assert.deepEqual(routeCctvIds(ui),["safe-first","safe-later"]);
  const places=structuredClone({from:S.od.from,to:S.od.to}),frames=ui.frames.length,jumps=ui.jumps.length;
  width = 1.995;
  ui.routing.refresh({frame:false});
  assert.equal(ui.find('[data-route-policy="safe"]').getAttribute("aria-pressed"),"true");
  const features = ui.sources.get("od-route").data.features;
  assert.deepEqual(features.map(f=>f.properties.seg_uid),["short-yellow"]);
  assert.equal(features[0].properties.verdict,"needs_cv","발행 원자료 색은 보존한다");
  assert.equal(features[0].properties.demo_effective_verdict,"clear","표시·집계는 현재 차량의 비교색을 쓴다");
  assert.match(ui.find('[data-route-policy="safe"]').textContent,/80 m[\s\S]*초록길 100%[\s\S]*노랑·회색 0 m/);
  assert.match(ui.find(".od-rt-top").textContent,/80 m/);
  assert.match(ui.find(".od-rt-vd").textContent,/폭 여유 있음 1/);
  assert.doesNotMatch(ui.find(".od-rt-basis").textContent,/사진 AI|사진 근거 미확인/);
  assert.deepEqual(routeCctvIds(ui),["fast-first","fast-later"]);
  assert.deepEqual(cctv.calls.at(-1).features,features);
  assert.equal(ui.frames.length,frames);
  assert.equal(ui.jumps.length,jumps);
  assert.deepEqual({from:S.od.from,to:S.od.to},places);
});

test("기본 GIS는 통행 불가 판단과 철회 refresh에도 빠른 선택을 유지하고 경로·CCTV를 교체한다",async t=>{
  const {widthEdgePolicy} = await import("../web/js/road-assessment/width-policy.js");
  let judgment = null;
  const manualReview = {get:uid => uid === "short-yellow" ? judgment : null};
  const cctv=routePhotosHarness(),ui=await setup(t,{routePhotos:cctv.factory,
    routeOptions:() => ({edgePolicy:widthEdgePolicy(2.5,{manualReview})})});
  await assessmentRouteFixture();
  chooseStation(ui.find); chooseShop(ui);
  assert.deepEqual(routeCctvIds(ui),["fast-first","fast-later"]);
  const frames=ui.frames.length,jumps=ui.jumps.length;
  judgment = {id:"synthetic-review",decision:"impassable",reason:"합성 사진의 통행 불가 판단",expiresAt:Date.now()+60000};
  ui.routing.refresh();
  assert.equal(ui.find('[data-route-policy="fast"]').getAttribute("aria-pressed"),"true");
  assert.deepEqual(ui.sources.get("od-route").data.features.map(f=>f.properties.seg_uid),["long-green"]);
  assert.match(ui.find(".od-rt-top").textContent,/120 m/);
  assert.deepEqual(routeCctvIds(ui),["safe-first","safe-later"]);
  judgment = null;
  ui.routing.refresh();
  assert.equal(ui.find('[data-route-policy="fast"]').getAttribute("aria-pressed"),"true");
  assert.deepEqual(ui.sources.get("od-route").data.features.map(f=>f.properties.seg_uid),["short-yellow"]);
  assert.match(ui.find(".od-rt-top").textContent,/80 m/);
  assert.match(ui.find(".od-rt-vd").textContent,/폭 여유 주의 1/);
  assert.deepEqual(routeCctvIds(ui),["fast-first","fast-later"]);
  assert.equal(ui.frames.length,frames);
  assert.equal(ui.jumps.length,jumps);
});

test("기본 GIS의 AI 근거 실패는 이전 경로·집계·CCTV를 지우고 복구 시 기존 안전 선택으로 계산한다",async t=>{
  const {widthEdgePolicy} = await import("../web/js/road-assessment/width-policy.js");
  let connection = "online";
  const photoStore = {get:() => ({connection,road:null,running:false,pollExpired:false})};
  const cctv=routePhotosHarness(),ui=await setup(t,{routePhotos:cctv.factory,
    routeOptions:() => ({edgePolicy:widthEdgePolicy(2.5,{photoStore})})});
  await assessmentRouteFixture();
  chooseStation(ui.find); chooseShop(ui);
  ui.find('[data-route-policy="safe"]').click();
  assert.deepEqual(routeCctvIds(ui),["safe-first","safe-later"]);
  const places=structuredClone({from:S.od.from,to:S.od.to}),frames=ui.frames.length,jumps=ui.jumps.length;
  connection = "unavailable";
  ui.routing.refresh();
  assert.equal(ui.find('[data-route-policy="safe"]').getAttribute("aria-pressed"),"true");
  assert.equal(ui.find('[data-route-policy="safe"]').disabled,true);
  assert.deepEqual(ui.sources.get("od-route").data.features,[]);
  assert.deepEqual(routeCctvIds(ui),[]);
  assert.equal(ui.find(".od-rt-top"),null);
  assert.match(ui.find(".od-route.bad").textContent,/경로 없음/);
  assert.equal(cctv.calls.at(-1).ok,false);
  connection = "online";
  ui.routing.refresh();
  assert.match(ui.find(".od-rt-basis").textContent,/사진 AI·도면 폭/);
  assert.equal(ui.find('[data-route-policy="safe"]').getAttribute("aria-pressed"),"true");
  assert.equal(ui.find('[data-route-policy="safe"]').disabled,false);
  assert.deepEqual(ui.sources.get("od-route").data.features.map(f=>f.properties.seg_uid),["long-green"]);
  assert.match(ui.find(".od-rt-top").textContent,/120 m/);
  assert.deepEqual(routeCctvIds(ui),["safe-first","safe-later"]);
  assert.equal(ui.frames.length,frames);
  assert.equal(ui.jumps.length,jumps);
  assert.deepEqual({from:S.od.from,to:S.od.to},places);
});

for(const demo of [false,true]){
  test(`${demo ? "데모" : "원본"}: CCTV 방향키는 순번과 양끝을 순환하고 사진·늦은 목록 갱신 뒤에도 목록 초점을 유지한다`,async t=>{
    const {ui,cctv,ids,button}=await keyboardCctvFixture(t,demo);
    const second=button(ids[1]);
    second.click();
    assert.equal(ui.w.document.activeElement,second,"사진 없는 CCTV 클릭도 목록에 초점을 둔다");
    // UI 동작만 검증하는 합성 사진 두 지점. 실제 촬영 자료나 분석 결과를 뜻하지 않는다.
    const roadId=ui.sources.get(demo ? "compare-vehicle" : "od-route").data.features[0].properties.seg_uid;
    const groups=ids.slice(1,3).map((siteId,index)=>({siteId,label:`키보드 검수 ${index+2}`,
      coordinates:S.DATA.cctv.features.find(feature=>feature.properties.cctv_site_id===siteId).geometry.coordinates,
      photos:[0,1].map(photo=>({url:`./keyboard-${index}-${photo}.jpg`,label:`검수 사진 ${photo+1}`}))}));
    const catalog={status:"ready",groups,roadLinks:new Map(groups.flatMap(group=>group.photos.map(photo=>[photo.url,roadId])))};
    await Promise.resolve();
    cctv.photos.publish(catalog);
    assert.notEqual(button(ids[1]),second,"사진 도착은 원본의 부분 목록과 데모의 전체 패널을 갱신한다");
    assert.equal(ui.w.document.activeElement,button(ids[1]),"같은 CCTV의 새 목록 버튼에 초점을 복원한다");
    assert.equal(cctv.photos.getSelectedSiteId(),ids[1]);
    const viewer=createCctvPhotoViewer({groups,onPhotoChange:group=>cctv.photos.select(group.siteId),
      onClose:()=>cctv.photos.select(null)});
    t.after(()=>viewer.destroy());
    const open=cctv.photos.openSite,locate=cctv.photos.locateSite;
    cctv.photos.openSite=(siteId,options)=>{open(siteId,options);return viewer.open({spec:{id:"m-cctv"},properties:{cctv_site_id:siteId}},options);};
    cctv.photos.locateSite=siteId=>{viewer.close();return locate(siteId);};
    const scrolls=[];
    ui.w.HTMLElement.prototype.scrollIntoView=function(options){
      if(this.matches(".route-photo-sites button")) scrolls.push({siteId:this.dataset.cctvSiteId,options});
    };
    const sourceIds=demo ? ["compare-baseline","compare-vehicle"] : ["od-route"];
    const routeData=sourceIds.map(id=>ui.sources.get(id).data),frames=ui.frames.length,calls=cctv.calls.length;
    const places=structuredClone({from:S.od.from,to:S.od.to});
    button(ids[0]).click();
    cctvKey(ui,button(ids[0]),"ArrowRight");
    assert.equal(ui.find("dialog").open,true);
    assert.equal(ui.w.document.activeElement,button(ids[1]),"사진창이 열려도 연속 탐색의 초점은 목록에 남는다");
    ui.find(".cctv-photo-info-toggle").focus();
    cctvKey(ui,ui.w.document.activeElement,"Escape");
    assert.equal(ui.find("dialog").open,false);
    assert.equal(ui.w.document.activeElement,button(ids[1]),"사진 없는 첫 CCTV에서 사진 있는 다음 CCTV로 이동한 뒤 Esc도 다음 항목으로 복귀한다");
    button(ids[1]).click();
    for(const [key,index] of [["ArrowRight",2],["ArrowLeft",1],["ArrowDown",2],["ArrowUp",1]]){
      const actionCount=cctv.opened.length+cctv.located.length;
      const event=cctvKey(ui,ui.w.document.activeElement,key);
      assert.equal(event.defaultPrevented,true);
      assert.equal(cctv.photos.getSelectedSiteId(),ids[index],`${key}: 순번에 맞는 CCTV를 선택한다`);
      assert.equal(ui.w.document.activeElement,button(ids[index]));
      assert.equal(button(ids[index]).getAttribute("aria-pressed"),"true");
      assert.equal(cctv.opened.length+cctv.located.length,actionCount+1,"방향키는 기존 클릭 동작을 한 번만 실행한다");
      assert.deepEqual(scrolls.at(-1),{siteId:ids[index],options:{block:"nearest",inline:"nearest"}});
    }
    button(ids.at(-1)).click();
    cctvKey(ui,ui.w.document.activeElement,"ArrowRight");
    assert.equal(cctv.photos.getSelectedSiteId(),ids[0],"마지막 다음은 첫 CCTV다");
    cctvKey(ui,ui.w.document.activeElement,"ArrowLeft");
    assert.equal(cctv.photos.getSelectedSiteId(),ids.at(-1),"첫 CCTV 이전은 마지막이다");
    button(ids[1]).click();
    const info=ui.find(".cctv-photo-info-toggle"),image=ui.find(".cctv-photo-image").src;
    const opened=cctv.opened.length,located=cctv.located.length;
    info.focus();
    cctvKey(ui,info,"ArrowRight");
    assert.notEqual(ui.find(".cctv-photo-image").src,image,"사진창 내부 방향키는 기존 사진 넘김을 수행한다");
    assert.equal(cctv.photos.getSelectedSiteId(),ids[1]);
    assert.equal(cctv.opened.length,opened); assert.equal(cctv.located.length,located);
    assert.equal(ui.w.document.activeElement,info);
    sourceIds.forEach((id,index)=>assert.equal(ui.sources.get(id).data,routeData[index]));
    assert.equal(ui.frames.length,frames); assert.equal(cctv.calls.length,calls);
    assert.deepEqual({from:S.od.from,to:S.od.to},places);
    viewer.close();
    if(demo) ui.find('[data-act="swap"]').click();
    else ui.find('[data-route-policy="safe"]').click();
    const nextIds=routeCctvIds(ui);
    assert.ok(nextIds.length>=2);
    assert.notDeepEqual(nextIds,ids,"경로가 바뀌면 현재 경로의 목록을 사용한다");
    button(nextIds[0]).click();
    cctvKey(ui,ui.w.document.activeElement,"ArrowRight");
    assert.equal(cctv.photos.getSelectedSiteId(),nextIds[1]);
    assert.equal(ui.w.document.activeElement,button(nextIds[1]));
  });

  test(`${demo ? "데모" : "원본"}: 빈 CCTV 목록은 방향키를 가로채지 않고 한 항목은 사진을 다시 열지 않는다`,async t=>{
    const {ui,cctv,ids,button}=await keyboardCctvFixture(t,demo);
    const cameras=S.DATA.cctv.features;
    S.DATA.cctv={type:"FeatureCollection",features:[]};
    cctv.photos.publish({status:"ready",groups:[],roadLinks:new Map()});
    assert.deepEqual(routeCctvIds(ui),[]);
    const section=ui.find(".route-photos");
    section.tabIndex=0; section.focus();
    assert.equal(cctvKey(ui,section,"ArrowDown").defaultPrevented,false);
    assert.deepEqual(cctv.located,[]); assert.deepEqual(cctv.opened,[]);
    S.DATA.cctv={type:"FeatureCollection",features:cameras.filter(feature=>feature.properties.cctv_site_id===ids[0])};
    cctv.photos.publish({status:"ready",groups:[],roadLinks:new Map()});
    assert.deepEqual(routeCctvIds(ui),[ids[0]]);
    const only=button(ids[0]); only.click();
    const located=cctv.located.length,opened=cctv.opened.length;
    for(const key of ["ArrowRight","ArrowDown","ArrowLeft","ArrowUp"]){
      assert.equal(cctvKey(ui,only,key).defaultPrevented,true);
      assert.equal(ui.w.document.activeElement,only);
      assert.equal(cctv.photos.getSelectedSiteId(),ids[0]);
      assert.equal(cctv.located.length,located); assert.equal(cctv.opened.length,opened);
    }
    S.DATA.cctv={type:"FeatureCollection",features:cameras};
    cctv.photos.publish({status:"ready",groups:[],roadLinks:new Map()});
    assert.equal(ui.w.document.activeElement,button(ids[0]),"갱신된 목록에서도 같은 지점의 초점을 유지한다");
    cctvKey(ui,ui.w.document.activeElement,"ArrowRight");
    assert.equal(cctv.photos.getSelectedSiteId(),ids[1],"늦게 늘어난 목록의 다음 항목을 탐색한다");
  });
}

test("CCTV 키보드 탐색은 조합키·편집 입력·목록 밖 동작과 기존 장소 검색을 건드리지 않는다",async t=>{
  const {ui,cctv,ids,button}=await keyboardCctvFixture(t,false);
  const camera=button(ids[0]); camera.click();
  const located=cctv.located.length,opened=cctv.opened.length;
  for(const options of [{altKey:true},{ctrlKey:true},{metaKey:true},{shiftKey:true},{isComposing:true}]){
    assert.equal(cctvKey(ui,camera,"ArrowRight",options).defaultPrevented,false);
    assert.equal(cctv.photos.getSelectedSiteId(),ids[0]);
  }
  const prevented=new ui.w.KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true,cancelable:true});
  prevented.preventDefault(); camera.dispatchEvent(prevented);
  for(const tag of ["input","textarea","select","span"]){
    const control=ui.w.document.createElement(tag);
    if(tag==="span") control.setAttribute("contenteditable","true");
    camera.append(control); control.focus();
    assert.equal(cctvKey(ui,control,"ArrowRight").defaultPrevented,false);
    control.remove();
  }
  for(const outside of [ui.find("#canvas"),ui.find('[data-act="route-frame"]')]){
    outside.tabIndex=0; outside.focus();
    assert.equal(cctvKey(ui,outside,"ArrowDown").defaultPrevented,false);
  }
  assert.equal(cctv.located.length,located); assert.equal(cctv.opened.length,opened);
  assert.equal(cctv.photos.getSelectedSiteId(),ids[0]);
  const to=ui.input("to","커피");
  assert.equal(cctvKey(ui,to,"ArrowRight").defaultPrevented,false,"검색 입력의 좌우 커서 이동은 그대로 둔다");
  assert.equal(cctvKey(ui,to,"ArrowDown").defaultPrevented,true,"검색 목록의 기존 위아래 선택을 유지한다");
  cctvKey(ui,to,"Enter");
  assert.equal(S.od.to.name,"커피내음");
  assert.equal(cctv.located.length,located); assert.equal(cctv.opened.length,opened);
});

test("CCTV 제목의 전체 경로 버튼은 선택 경로와 CCTV를 유지하며 현재 경로 전체를 다시 맞춘다",async t=>{
  const cctv=routePhotosHarness(),ui=await setup(t,{routePhotos:cctv.factory});
  S.map.getPitch=()=>60; S.map.getBearing=()=>38;
  await routeChoiceFixture(); routeChoiceCctvs();
  assert.equal(ui.find('[data-act="route-frame"]'),null);
  chooseStation(ui.find); chooseShop(ui);
  for(const policy of ["fast","safe"]){
    ui.find(`[data-route-policy="${policy}"]`).click();
    const expected=structuredClone(ui.frames.at(-1));
    assert.equal(Object.hasOwn(expected.options,"pitch"),false,"자동 경로 맞춤은 현재 3D 기울기를 유지한다");
    assert.equal(Object.hasOwn(expected.options,"bearing"),false,"자동 경로 맞춤은 현재 지도 방향을 유지한다");
    assert.deepEqual(expected.options.padding,{top:70,bottom:70,left:330,right:70},"자동 맞춤의 기존 여백은 유지한다");
    expected.options.pitch=0; expected.options.bearing=0;
    expected.options.padding={top:130,bottom:130,left:390,right:130};
    const camera=ui.find('[data-cctv-site-id]');
    camera.click();
    const selected=cctv.photos.getSelectedSiteId(),button=ui.find('[data-act="route-frame"]');
    const routeData=ui.sources.get("od-route").data,places=structuredClone({from:S.od.from,to:S.od.to});
    const calls=cctv.calls.length,frames=ui.frames.length,rows=routeCctvIds(ui);
    button.focus(); button.click();
    assert.equal(ui.frames.length,frames+1);
    assert.deepEqual(ui.frames.at(-1),expected,"버튼으로 선택 경로의 우회 구간과 양 끝을 2D 정북 화면에 맞춘다");
    assert.equal(ui.sources.get("od-route").data,routeData,"전체 보기만으로 경로를 다시 계산하거나 그리지 않는다");
    assert.equal(cctv.calls.length,calls);
    assert.equal(cctv.photos.getSelectedSiteId(),selected);
    assert.equal(camera.getAttribute("aria-pressed"),"true");
    assert.equal(ui.find(`[data-route-policy="${policy}"]`).getAttribute("aria-pressed"),"true");
    assert.deepEqual(routeCctvIds(ui),rows);
    assert.deepEqual({from:S.od.from,to:S.od.to},places);
    assert.equal(ui.w.document.activeElement,button);
  }
  ui.find('[data-act="clear"][data-role="to"]').click();
  assert.equal(ui.find('[data-act="route-frame"]'),null,"경로를 해제하면 전체 경로 버튼도 사라진다");
});

test("데모 CCTV 제목의 전체 경로 버튼도 기존 비교 경로 맞춤을 사용하고 분석·경로는 보존한다",async t=>{
  const cctv=routePhotosHarness(),ui=await setup(t,{demo:true,demoPhotos:cctv.photos});
  await comparisonFixture();
  ui.find('[data-act="demo"]').click();
  const whole=structuredClone(ui.frames.at(-1));
  assert.equal(whole.options.pitch,0,"데모의 기존 자동 맞춤은 2D 기울기를 유지한다");
  assert.equal(whole.options.bearing,0,"데모의 기존 자동 맞춤은 정북 방향을 유지한다");
  const original={from:structuredClone(S.od.from),to:structuredClone(S.od.to),
    baseline:ui.sources.get("compare-baseline").data,vehicle:ui.sources.get("compare-vehicle").data};
  const button=ui.find('[data-act="route-frame"]');
  assert.ok(button,"데모도 공용 CCTV 제목행에 전체 경로 버튼을 표시한다");
  ui.find('[data-act="compare-detail"]').click();
  assert.notDeepEqual(ui.frames.at(-1).bounds,whole.bounds);
  const frames=ui.frames.length;
  button.click();
  assert.equal(ui.frames.length,frames+1);
  assert.deepEqual(ui.frames.at(-1),whole,"데모의 기존 전체 경로 범위로 복귀한다");
  assert.equal(ui.sources.get("compare-baseline").data,original.baseline);
  assert.equal(ui.sources.get("compare-vehicle").data,original.vehicle);
  assert.deepEqual({from:S.od.from,to:S.od.to},{from:original.from,to:original.to});
});

for(const demo of [false,true]){
  test(`${demo ? "데모" : "원본"}: 전체 경로는 사진창을 닫은 뒤 기존 범위를 맞추고 사진 없는 CCTV 선택은 유지한다`,async t=>{
    const cctv=routePhotosHarness(),ui=await setup(t,demo
      ? {demo:true,demoPhotos:cctv.photos} : {routePhotos:cctv.factory});
    const rectangle=(left,top,width,height)=>({left,top,width,height,right:left+width,bottom:top+height});
    const mapBox=rectangle(0,0,1280,720),panelBox=rectangle(0,0,288,720);
    const map=ui.find("#map"),panel=ui.w.document.createElement("aside");
    panel.id="panel"; panel.getBoundingClientRect=()=>panelBox;
    ui.w.document.body.append(panel);
    map.getBoundingClientRect=()=>mapBox;
    S.map.getContainer=()=>map;
    if(demo){
      await comparisonFixture();
      ui.find('[data-act="demo"]').click();
    } else {
      await routeChoiceFixture(); routeChoiceCctvs();
      chooseStation(ui.find); chooseShop(ui);
      ui.find('[data-route-policy="safe"]').click();
    }
    const button=ui.find('[data-act="route-frame"]');
    assert.ok(button);
    const automaticPadding=structuredClone(ui.frames.at(-1).options.padding);
    if(!demo) assert.deepEqual(automaticPadding,{top:24,bottom:24,left:312,right:24},"패널이 있는 자동 맞춤도 기존 여백을 유지한다");
    const selected=demo ? "selected-demo-camera" : routeCctvIds(ui)[0];
    cctv.photos.select(selected);
    button.click();
    const ordinary=structuredClone(ui.frames.at(-1));
    assert.equal(ordinary.options.pitch,0,"전체 경로 버튼은 사진창이 없어도 2D 화면으로 맞춘다");
    assert.equal(ordinary.options.bearing,0,"전체 경로 버튼은 정북 방향으로 맞춘다");
    assert.deepEqual(ordinary.options.padding,demo ? automaticPadding : {top:84,bottom:84,left:372,right:84},
      "원본 버튼은 핀 높이 절반인 60px 여유를 더하고 데모 맞춤은 기존 여백을 유지한다");
    const places=structuredClone({from:S.od.from,to:S.od.to});
    const sourceIds=demo ? ["compare-baseline","compare-vehicle"] : ["od-route"];
    const routeData=sourceIds.map(id=>ui.sources.get(id).data),calls=cctv.calls.length;
    const photo=ui.w.document.createElement("dialog");
    photo.className="cctv-photo-dialog";
    photo.setAttribute("open","");
    ui.w.document.body.append(photo);
    // 사진 지원의 닫기 효과만 대신한다. 실제 viewer와 onClose는 사진 지원 테스트에서 검사한다.
    cctv.photos.closePhotosForOverview=()=>{
      if(!photo.open) return;
      photo.removeAttribute("open"); cctv.photos.select(null);
    };
    S.map.fitBounds=(bounds,options)=>{
      assert.equal(photo.open,false,"지도를 맞추기 전에 가리는 사진창을 닫는다");
      ui.frames.push({bounds,options});
    };
    const frames=ui.frames.length;
    button.click();
    assert.equal(ui.frames.length,frames+1);
    assert.deepEqual(ui.frames.at(-1),ordinary,"사진창을 닫고 같은 경로 범위·기존 패널 여백·2D 정북 맞춤을 사용한다");
    assert.equal(photo.open,false);
    assert.equal(cctv.photos.getSelectedSiteId(),null,"사진창 닫기의 기존 선택 해제를 허용한다");
    assert.equal(cctv.calls.length,calls,"전체 보기만으로 경로를 다시 계산하지 않는다");
    sourceIds.forEach((id,index)=>assert.equal(ui.sources.get(id).data,routeData[index]));
    assert.deepEqual({from:S.od.from,to:S.od.to},places);
    if(!demo) assert.equal(ui.find('[data-route-policy="safe"]').getAttribute("aria-pressed"),"true");
    cctv.photos.select(selected);
    button.click();
    assert.deepEqual(ui.frames.at(-1),ordinary,"사진창이 닫혀 있어도 같은 전체 경로 맞춤을 사용한다");
    assert.equal(cctv.photos.getSelectedSiteId(),selected,"열린 사진이 없는 CCTV 선택은 해제하지 않는다");
    photo.remove();
    button.click();
    assert.deepEqual(ui.frames.at(-1),ordinary,"사진창이 없을 때 기존 맞춤은 달라지지 않는다");
    assert.equal(cctv.photos.getSelectedSiteId(),selected);
  });
}

test("원본 CCTV 목록은 역방향·도로 접근점 변경을 따르고 실패·한쪽 해제·초기화 때 이전 내용을 지운다",async t=>{
  const cctv=routePhotosHarness(),ui=await setup(t,{routePhotos:cctv.factory});
  await routeChoiceFixture(); routeChoiceCctvs();
  chooseStation(ui.find); chooseShop(ui);
  ui.find('[data-route-policy="safe"]').click();
  ui.find('[data-act="swap"]').click();
  assert.deepEqual(routeCctvIds(ui),["safe-later","safe-first"]);
  const from=structuredClone(S.od.from);
  ui.find('[data-cctv-site-id="safe-later"]').click();
  ui.find('[data-act="pick-road"][data-role="from"]').click();
  ui.mapClick([126.9203,35.15015]);
  assert.deepEqual(S.od.from.c,from.c,"도로 접근점 수정은 시설 위치를 바꾸지 않는다");
  assert.equal(S.od.from.name,from.name);
  assert.ok(S.od.from.roadC);
  assert.equal(S.od.from.roadSelection,"manual");
  assert.equal(ui.find('[data-route-policy="safe"]').getAttribute("aria-pressed"),"true");
  assert.equal(cctv.photos.getSelectedSiteId(),null);
  assert.deepEqual(cctv.calls.at(-1).features,ui.sources.get("od-route").data.features,
    "시설 접근선이나 전체 도로를 경로 CCTV 조회에 섞지 않는다");
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  ui.mapClick([126.9204,35.1497]);
  assert.equal(cctv.calls.at(-1).ok,false);
  assert.deepEqual(routeCctvIds(ui),[]);
  assert.equal(ui.find(".route-photos"),null);
  assert.equal(cctv.coverage,null);
  ui.find('[data-act="reset-road"][data-role="to"]').click();
  assert.ok(routeCctvIds(ui).length);
  ui.find('[data-act="clear"][data-role="from"]').click();
  assert.deepEqual(routeCctvIds(ui),[]);
  assert.deepEqual(cctv.calls.at(-1).features,[]);
  assert.equal(ui.find(".route-photos"),null);
  chooseShop(ui,"from");
  assert.equal(ui.find('[data-route-policy="safe"]').getAttribute("aria-pressed"),"true");
  assert.deepEqual(routeCctvIds(ui),["safe-later","safe-first"]);
  ui.find('[data-act="reset"]').click();
  assert.equal(S.od.from,null); assert.equal(S.od.to,null);
  assert.equal(ui.find(".route-photos"),null);
  assert.equal(cctv.coverage,null);
  chooseStation(ui.find); chooseShop(ui);
  assert.equal(ui.find('[data-route-policy="fast"]').getAttribute("aria-pressed"),"true");
  assert.deepEqual(routeCctvIds(ui),["fast-first","fast-later"]);
});

test("원본 GIS에서 사진이 늦게 와도 검색 입력·결과·포커스·선택 경로·시야를 보존한다",async t=>{
  const cctv=routePhotosHarness(),ui=await setup(t,{routePhotos:cctv.factory});
  await routeChoiceFixture(); routeChoiceCctvs();
  chooseStation(ui.find); chooseShop(ui);
  ui.find('[data-cctv-site-id="fast-first"]').click();
  const input=ui.input("from","커피"),drop=ui.find('.od-field.from .od-drop');
  const row=drop.querySelector(".od-row"),summary=ui.find(".od-route"),policy=ui.find('[data-route-policy="fast"]');
  assert.ok(row); assert.equal(drop.classList.contains("show"),true);
  const calls=cctv.calls.length,frames=ui.frames.length;
  const source=structuredClone(ui.sources.get("od-route").data),places=structuredClone({from:S.od.from,to:S.od.to});
  cctv.photos.publish({status:"ready",groups:[{siteId:"fast-first",label:"합성 CCTV",photos:[{url:"./late.jpg"}]}],
    roadLinks:new Map([["./late.jpg","short-yellow"]])});
  assert.match(ui.find('[data-cctv-site-id="fast-first"]').textContent,/사진 1장/);
  assert.equal(ui.find('[data-cctv-site-id="fast-first"]').getAttribute("aria-pressed"),"true");
  assert.equal(ui.find('.od-in[data-role="from"]'),input);
  assert.equal(input.value,"커피");
  assert.equal(ui.w.document.activeElement,input);
  assert.equal(ui.find('.od-field.from .od-drop'),drop);
  assert.equal(drop.querySelector(".od-row"),row);
  assert.equal(drop.classList.contains("show"),true);
  assert.equal(ui.find(".od-route"),summary);
  assert.equal(ui.find('[data-route-policy="fast"]'),policy);
  assert.deepEqual(ui.sources.get("od-route").data,source);
  assert.deepEqual({from:S.od.from,to:S.od.to},places);
  assert.equal(cctv.calls.length,calls,"늦은 사진은 경로 재계산이나 setRoute를 일으키지 않는다");
  assert.equal(ui.frames.length,frames);
  cctv.photos.select("fast-later");
  assert.equal(ui.find('[data-cctv-site-id="fast-later"]').getAttribute("aria-pressed"),"true");
  assert.equal(ui.w.document.activeElement,input);
  assert.equal(cctv.calls.length,calls);
  assert.equal(ui.frames.length,frames);
});

test("원본 지도 종료는 CCTV 구독·강조를 정리하고 늦은 사진 콜백은 목록을 되살리지 않는다",async t=>{
  const cctv=routePhotosHarness(),ui=await setup(t,{routePhotos:cctv.factory});
  await routeChoiceFixture(); routeChoiceCctvs();
  chooseStation(ui.find); chooseShop(ui);
  ui.find('[data-cctv-site-id="fast-first"]').click();
  assert.equal(cctv.listeners.size,1); assert.equal(cctv.selectionListeners.size,1);
  const queued=[...cctv.listeners][0];
  ui.remove();
  assert.equal(cctv.destroys,1);
  assert.equal(cctv.listeners.size,0); assert.equal(cctv.selectionListeners.size,0);
  assert.equal(cctv.coverage,null);
  assert.equal(cctv.photos.getSelectedSiteId(),null);
  const html=ui.find("#od").innerHTML,calls=cctv.calls.length,frames=ui.frames.length;
  cctv.photos.publish({status:"ready",groups:[],roadLinks:new Map()});
  queued();
  cctv.photos.select("fast-later");
  ui.remove();
  assert.equal(ui.find("#od").innerHTML,html);
  assert.equal(cctv.calls.length,calls);
  assert.equal(ui.frames.length,frames);
  assert.equal(cctv.destroys,1);
});

test("일반 GIS 안전 선택은 맞바꾸기·도로 수정·한쪽 재입력에도 유지되고 전체 비우기만 초기화한다", async t => {
  const ui = await setup(t);
  await routeChoiceFixture();
  chooseStation(ui.find); chooseShop(ui);
  ui.find('[data-route-policy="safe"]').click();
  const assertSafe = () => {
    assert.equal(ui.find('[data-route-policy="safe"]').getAttribute("aria-pressed"),"true");
    assert.equal(ui.find(".od-route-status"),null);
  };
  ui.find('[data-act="swap"]').click(); assertSafe();
  ui.find('[data-act="pick-road"][data-role="from"]').click();
  ui.mapClick([126.9203,35.150125]); assertSafe();
  ui.find('[data-act="reset-road"][data-role="from"]').click(); assertSafe();
  ui.find('[data-act="clear"][data-role="from"]').click();
  assert.equal(ui.find(".od-route-options"),null);
  assert.equal(ui.find(".od-route-status"),null);
  for(const source of ["od-route","od-route-arrows","od-access","od-road-points"])
    assert.deepEqual(ui.sources.get(source).data.features,[]);
  chooseShop(ui,"from"); assertSafe();
  ui.find('[data-act="reset"]').click();
  chooseStation(ui.find); chooseShop(ui);
  assert.equal(ui.find('[data-route-policy="fast"]').getAttribute("aria-pressed"),"true");
  assert.equal(ui.find(".od-route-status"),null,"카드 아래 안내 중 문구를 표시하지 않는다");
});

test("일반 GIS 두 후보가 같아도 선택을 유지하고 같은 경로임을 알린다", async t => {
  const ui = await setup(t);
  await roadFixture();
  chooseStation(ui.find); chooseShop(ui);
  assert.match(ui.find(".od-route-same").textContent,/두 기준의 경로가 같습니다/);
  const before = structuredClone(ui.sources.get("od-route").data);
  ui.find('[data-route-policy="safe"]').click();
  assert.equal(ui.find('[data-route-policy="safe"]').getAttribute("aria-pressed"),"true");
  assert.deepEqual(ui.sources.get("od-route").data,before);
  assert.match(ui.find(".od-access-warning").textContent,/출발 11 m/);
});

test("일반 GIS 직접 지정한 차단 도로는 후보 선택을 막고 이전 안내선을 지운다", async t => {
  const ui = await setup(t);
  await routeChoiceFixture();
  chooseStation(ui.find); chooseShop(ui);
  ui.find('[data-route-policy="safe"]').click();
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  ui.mapClick([126.9204,35.1497]);
  for(const policy of ["fast","safe"]){
    const button = ui.find(`[data-route-policy="${policy}"]`);
    assert.equal(button.disabled,true);
    assert.match(button.textContent,/통행 불가/);
  }
  assert.match(ui.find(".od-route.bad").textContent,/도로상 경로 없음/);
  assert.deepEqual(ui.sources.get("od-route").data.features,[]);
  ui.find('[data-act="reset-road"][data-role="to"]').click();
  assert.equal(ui.find('[data-route-policy="safe"]').getAttribute("aria-pressed"),"true");
  assert.equal(ui.find('[data-route-policy="safe"]').disabled,false);
  assert.deepEqual(ui.sources.get("od-route").data.features.map(f => f.properties.seg_uid),["long-green"]);
});

test("다른 칸을 검색하면 이전 출발 목록이 닫히며 도착 결과만 선택된다", async t => {
  const { find, input } = await setup(t);
  input("from", "동명");
  const staleFromRow = find(".od-field.from .od-row");
  assert.equal(staleFromRow.querySelector(".nm").textContent, "동명펍");
  input("to", "커피");
  assert.equal(find(".od-field.from .od-drop").classList.contains("show"), false);
  // 이전 DOM 참조로 클릭이 들어와도 다른 칸/검색 결과로 해석하지 않는다.
  staleFromRow.click();
  assert.equal(S.od.from, null);
  assert.equal(S.od.to, null);
  find(".od-field.to .od-row").click();
  assert.equal(S.od.from, null);
  assert.equal(S.od.to.name, "커피내음");
  assert.deepEqual(S.od.to.c, [126.921, 35.151]);
});

test("다른 입력칸으로 포커스 이동 뒤 Enter가 이전 칸 결과를 선택하지 않는다", async t => {
  const { w, find, input } = await setup(t);
  input("from", "동명");
  const to = find('.od-in[data-role="to"]');
  to.focus();
  to.dispatchEvent(new w.KeyboardEvent("keydown", { key:"Enter", bubbles:true }));
  assert.equal(S.od.from, null);
  assert.equal(S.od.to, null);
});

test("자기 입력칸의 검색 결과는 키보드로 선택할 수 있다", async t => {
  const { w, input } = await setup(t);
  const from = input("from", "동명");
  from.dispatchEvent(new w.KeyboardEvent("keydown", { key:"ArrowDown", bubbles:true }));
  from.dispatchEvent(new w.KeyboardEvent("keydown", { key:"Enter", bubbles:true }));
  assert.equal(S.od.from.name, "동명펍");
  assert.equal(S.od.to, null);
});

for(const role of ["from", "to"]){
  for(const source of ["station", "search"]){
    test(`${role}: 지도 지정 대기 중 ${source} 선택이 완료되면 다음 지도 클릭을 무시한다`, async t => {
      const { find, input, mapClick } = await setup(t);
      find(`[data-act="pick"][data-role="${role}"]`).click();
      assert.equal(S.od.picking, role);
      if(source === "station") find(`[data-act="sta"][data-role="${role}"]`).click();
      else input(role, "동명");
      find(`.od-field.${role} .od-row`).click();
      const chosen = structuredClone(S.od[role]);
      assert.equal(chosen.src, source);
      assert.equal(S.od.picking, null);
      assert.equal(document.body.classList.contains("od-picking"), false);
      assert.equal(find(`.od-field.${role}`).classList.contains("picking"), false);
      mapClick();
      assert.deepEqual(S.od[role], chosen);
    });
  }
}

test("지도 클릭으로 지정한 경우도 대기를 종료하며 다음 클릭이 위치를 바꾸지 않는다", async t => {
  const { find, mapClick } = await setup(t);
  find('[data-act="pick"][data-role="from"]').click();
  mapClick();
  assert.equal(S.od.from.src, "map");
  assert.equal(S.od.picking, null);
  const chosen = structuredClone(S.od.from);
  mapClick();
  assert.deepEqual(S.od.from, chosen);
});

test("도로 밖 119센터의 도로상 경로와 시설 접근 미확인을 분리해 표시한다", async t => {
  const ui = await setup(t);
  await roadFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  assert.match(ui.find(".od-rt-top b").textContent, /^도로상 경로 80 m$/);
  assert.match(ui.find(".od-rt-eta").textContent, /^도로 구간/);
  assert.equal(ui.find(".od-access-warning b").textContent, "시설 접근 미확인");
  assert.match(ui.find(".od-access-warning").textContent, /출발 11 m/);
  assert.match(ui.find(".od-access-warning").textContent, /주행 경로가 아닙니다/);
  assert.match(ui.find(".od-access-warning").textContent, /거리·시간에서 제외/);
  assert.match(ui.find(".od-field.from .od-road-note").textContent, /도로 연결 후보 · 자동 · 검수도로/);
  assert.equal(S.od.from.roadC, undefined);
});

test("진입 제한 골목의 연결 입구까지 자동 경로를 표시하며 제외 거리와 시설 위치 차이를 구분한다", async t => {
  const ui = await setup(t);
  await entranceFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  assert.equal(ui.find(".od-rt-top b").textContent, "골목 입구까지 경로 50 m");
  assert.match(ui.find(".od-field.to .od-road-note").textContent, /연결된 골목 입구 · 자동 · 검수대로/);
  assert.equal(ui.find('[data-act="pick-road"][data-role="to"]').textContent, "도착 도로 수정");
  assert.match(ui.find(".od-access-entry").textContent, /도착 검수골목 진입 제한/);
  assert.match(ui.find(".od-access-entry").textContent, /입구까지만 차량 경로/);
  assert.match(ui.find(".od-access-entry").textContent, /대상 도로 지점까지 30 m는 차량 경로·시간에서 제외/);
  assert.match(ui.find(".od-access-entry").textContent, /도로와 시설 위치 차이 4 m는 접근 미확인/);
  assert.match(ui.find(".od-access-warning").textContent, /출발 16 m/);
  assert.equal(S.od.to.name, "동명펍");
  assert.deepEqual(S.od.to.c, [126.92, 35.15]);
  assert.equal(S.od.to.roadC, undefined);
  assert.deepEqual(ui.sources.get("od").data.features[1].geometry.coordinates, S.od.to.c);
  // 자동 입구는 원래 시설 두 점보다 남쪽이다. 시설과 도로 지점을 모두 화면에 넣는다.
  assert.deepEqual(ui.frames.at(-1).bounds, [[126.92, 35.14996], [126.9208, 35.1501]]);
});

test("직접 고른 차단 도로는 자동 입구로 바꾸지 않으며 자동 후보 복귀 때만 입구를 제안한다", async t => {
  const ui = await setup(t);
  await entranceFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  ui.mapClick([126.9201, 35.14996]);
  assert.equal(ui.find(".od-rt-top"), null);
  assert.match(ui.find(".od-route.bad").textContent, /통행 불가/);
  assert.match(ui.find(".od-field.to .od-road-note").textContent, /직접 지정한 도로 · 검수골목/);
  assert.deepEqual(S.od.to.roadC, [126.9201, 35.14996]);
  assert.deepEqual(S.od.to.c, [126.92, 35.15]);
  ui.find('[data-act="reset-road"][data-role="to"]').click();
  assert.equal(S.od.to.roadC, undefined);
  assert.equal(ui.find(".od-rt-top b").textContent, "골목 입구까지 경로 50 m");
  assert.match(ui.find(".od-field.to .od-road-note").textContent, /연결된 골목 입구 · 자동/);
});

test("입구 후보를 자동 선택한 장소를 맞바꿔도 원래 시설과 출발 접근 설명을 보존한다", async t => {
  const ui = await setup(t);
  await entranceFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  const origin = structuredClone(S.od.from), destination = structuredClone(S.od.to);
  ui.find('[data-act="swap"]').click();
  assert.deepEqual(S.od.from, destination);
  assert.deepEqual(S.od.to, origin);
  assert.equal(ui.find(".od-rt-top b").textContent, "골목 입구부터 경로 50 m");
  assert.match(ui.find(".od-field.from .od-road-note").textContent, /연결된 골목 입구 · 자동/);
  assert.match(ui.find(".od-access-entry").textContent, /출발 검수골목 진입 제한/);
  assert.match(ui.find(".od-access-entry").textContent, /입구에서 차량 경로가 시작/);
});

test("자동 입구 경로를 비우면 입구와 미확인 접근 표시도 남기지 않는다", async t => {
  const ui = await setup(t);
  await entranceFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  assert.ok(ui.find(".od-access-entry"));
  ui.find('[data-act="reset"]').click();
  assert.equal(S.od.from, null);
  assert.equal(S.od.to, null);
  assert.equal(ui.find(".od-route"), null);
  assert.equal(ui.find(".od-access-entry"), null);
  for(const source of ["od-route", "od-route-arrows", "od-access", "od-road-points"])
    assert.deepEqual(ui.sources.get(source).data.features, []);
});

test("도로 지점을 직접 지정해도 시설 좌표와 이름을 보존하고 접근 검증으로 표시하지 않는다", async t => {
  const ui = await setup(t);
  await roadFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  const original = structuredClone(S.od.from);
  ui.find('[data-act="pick-road"][data-role="from"]').click();
  assert.equal(S.od.picking, "from");
  assert.equal(S.od.pickMode, "road");
  assert.match(ui.find(".od-field.from .od-road-note").textContent, /차량 출입구와 연결되는 도로/);
  ui.mapClick([126.9205, 35.15005]);
  assert.deepEqual(S.od.from.c, original.c);
  assert.equal(S.od.from.name, original.name);
  assert.equal(S.od.from.src, original.src);
  assert.ok(Math.abs(S.od.from.roadC[0] - 126.9205) < 1e-9);
  assert.equal(S.od.from.roadC[1], 35.15);
  assert.equal(S.od.picking, null);
  assert.equal(S.od.pickMode, null);
  assert.deepEqual(ui.sources.get("od").data.features[0].geometry.coordinates, original.c);
  assert.match(ui.find(".od-field.from .od-road-note").textContent, /직접 지정한 도로/);
  assert.equal(ui.find(".od-access-warning b").textContent, "시설 접근 미확인");
  assert.match(ui.find(".od-rt-top b").textContent, /50 m/);
  const chosen = structuredClone(S.od.from);
  ui.mapClick([126.9202, 35.15]);
  assert.deepEqual(S.od.from, chosen);
});

test("직접 지정한 도로를 자동 후보로 되돌리면 옛 도로 좌표와 지도 대기를 지운다", async t => {
  const ui = await setup(t);
  await roadFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  ui.find('[data-act="pick-road"][data-role="from"]').click();
  ui.mapClick([126.9205, 35.15]);
  ui.find('[data-act="pick-road"][data-role="from"]').click();
  ui.find('[data-act="reset-road"][data-role="from"]').click();
  assert.equal(S.od.from.roadC, undefined);
  assert.equal(S.od.picking, null);
  assert.equal(ui.find('[data-act="reset-road"][data-role="from"]'), null);
  assert.match(ui.find(".od-rt-top b").textContent, /80 m/);
  assert.match(ui.find(".od-field.from .od-road-note").textContent, /자동/);
});

test("맞바꾸기는 장소에 연결된 도로 지점도 옮기며 이전 지도 지정 대기를 종료한다", async t => {
  const ui = await setup(t);
  await roadFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  ui.find('[data-act="pick-road"][data-role="from"]').click();
  ui.mapClick([126.9205, 35.15]);
  const origin = structuredClone(S.od.from), destination = structuredClone(S.od.to);
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  ui.find('[data-act="swap"]').click();
  assert.deepEqual(S.od.from, destination);
  assert.deepEqual(S.od.to, origin);
  assert.equal(S.od.picking, null);
  assert.equal(document.body.classList.contains("od-picking"), false);
  assert.match(ui.find(".od-field.to .od-road-note").textContent, /직접 지정/);
  ui.mapClick();
  assert.deepEqual(S.od.to, origin);
});

test("새 장소 검색 선택은 이전 도로 지정을 제거하고 다른 칸의 지도 대기도 취소한다", async t => {
  const ui = await setup(t);
  await roadFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  ui.find('[data-act="pick-road"][data-role="from"]').click();
  ui.mapClick([126.9205, 35.15]);
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  chooseShop(ui, "from", "커피");
  assert.equal(S.od.from.name, "커피내음");
  assert.equal(S.od.from.roadC, undefined);
  assert.equal(S.od.picking, null);
  ui.mapClick();
  assert.equal(S.od.to.name, "동명펍");
});

test("Esc는 도로 지정 모드만 취소하고 기존 장소와 도로를 보존한다", async t => {
  const ui = await setup(t);
  await roadFixture();
  chooseStation(ui.find);
  ui.find('[data-act="pick-road"][data-role="from"]').click();
  ui.mapClick([126.9205, 35.15]);
  const previous = structuredClone(S.od.from);
  ui.find('[data-act="pick-road"][data-role="from"]').click();
  document.dispatchEvent(new ui.w.KeyboardEvent("keydown", { key:"Escape", bubbles:true }));
  assert.equal(S.od.picking, null);
  assert.equal(S.od.pickMode, null);
  assert.deepEqual(S.od.from, previous);
  ui.mapClick();
  assert.deepEqual(S.od.from, previous);
});

test("도로 자료가 없으면 지정 실패를 알리고 기존 시설 지점을 보존한다", async t => {
  const ui = await setup(t);
  const { initRoute } = await import("../web/js/ui/route.js");
  initRoute(null);
  chooseStation(ui.find);
  const original = structuredClone(S.od.from);
  ui.find('[data-act="pick-road"][data-role="from"]').click();
  ui.mapClick();
  assert.deepEqual(S.od.from, original);
  assert.match(ui.find(".od-field.from .od-road-note").textContent, /선택할 도로 자료가 없습니다/);
  ui.find('[data-act="pick-road"][data-role="from"]').click();
  assert.equal(S.od.picking, null);
});

test("최근접 도로가 차단된 경우 도로 경로 실패와 시설 접근 미확인을 각각 표시한다", async t => {
  const ui = await setup(t);
  await roadFixture({ verdict:"blocked" });
  chooseStation(ui.find);
  chooseShop(ui);
  assert.equal(ui.find(".od-route.bad b").textContent, "도로상 경로 없음");
  assert.equal(ui.find(".od-rt-top"), null);
  assert.equal(ui.find(".od-access-warning b").textContent, "시설 접근 미확인");
});

for(const action of ["clear", "reset"]){
  test(`${action}: 장소를 지우면 도로 지정과 경로·접근 선도 지운다`, async t => {
    const ui = await setup(t);
    await roadFixture();
    chooseStation(ui.find);
    chooseShop(ui);
    ui.find('[data-act="pick-road"][data-role="from"]').click();
    ui.mapClick([126.9205, 35.15]);
    ui.find('[data-act="pick-road"][data-role="from"]').click();
    ui.find(`[data-act="${action}"]${action === "clear" ? '[data-role="from"]' : ""}`).click();
    assert.equal(S.od.from, null);
    assert.equal(S.od.picking, null);
    assert.equal(ui.find(".od-route"), null);
    assert.equal(ui.find(".od-access-warning"), null);
    for(const source of ["od-route", "od-route-arrows", "od-access", "od-road-points"])
      assert.deepEqual(ui.sources.get(source).data.features, []);
  });
}

test("좁은 창은 위쪽 패널을 제외한 지도 영역에 시설과 도로 지점을 맞춘다", async t => {
  const ui = await setup(t);
  await roadFixture();
  const panel = document.createElement("aside");
  panel.id = "panel";
  panel.getBoundingClientRect = () => ({ width:500, height:400, top:0, bottom:400, left:0, right:500 });
  document.body.appendChild(panel);
  S.map.getContainer = () => ({ getBoundingClientRect:() => ({ width:500, height:900, top:0, bottom:900, left:0, right:500 }) });
  chooseStation(ui.find);
  chooseShop(ui);
  assert.deepEqual(ui.frames.at(-1).options.padding, {top:424, bottom:24, left:24, right:24});
  assert.equal(ui.frames.at(-1).options.pitch, 0, "좁은 지도 영역은 기울기 없이 양끝을 보여준다");
  S.map.getContainer = () => ({ getBoundingClientRect:() => ({ width:500, height:500, top:400, bottom:900, left:0, right:500 }) });
  chooseShop(ui);
  assert.deepEqual(ui.frames.at(-1).options.padding, {top:24, bottom:24, left:24, right:24},
    "지도가 패널 아래로 분리되면 패널 높이를 두 번 더하지 않는다");
});

test("기본 OD는 이전 데모 URL에서도 비교 버튼·가정·전용 레이어를 만들지 않는다", async t => {
  const ui = await setup(t,{url:"http://localhost/?demo=station-detour&present=1"});
  await roadFixture();
  assert.equal(ui.find('[data-act="demo"]'),null);
  assert.equal(ui.find('[data-act="compare"]'),null);
  assert.equal(ui.find(".route-overlay"),null);
  assert.equal([...ui.sources.keys()].filter(id => id.startsWith("compare-")).length,0);
  assert.equal(S.od.from,null);
  assert.equal(S.od.to,null);
  chooseStation(ui.find);
  chooseShop(ui);
  assert.ok(ui.sources.get("od-route").data.features.length,"기본 단일 경로는 계속 동작한다");
});

test("차량 폭 판정은 음수·0·0.3·0.31m 경계와 이전 0.5m 상한을 구분한다", async () => {
  const {widthEdgePolicy} = await import("../web/js/demo/vehicle-width.js");
  const policy = widthEdgePolicy(2.5);
  // 비용은 실제 거리 × 상태 가중치(초록 1·노랑 2)다. 차단은 가중치 없이 제외한다.
  for(const [width,margin,verdict,denied,cost] of [
    [2.79,-0.01,"blocked",true,100],[2.8,0,"needs_cv",false,200],
    [3.1,0.3,"needs_cv",false,200],[3.11,0.31,"clear",false,100],
    [3.3,0.5,"clear",false,100],
  ]){
    const input = {width_min_m:width,verdict:"needs_cv"}, before = {...input};
    const result = policy(input,{meters:100});
    assert.equal(result.properties.demo_margin_m,margin);
    assert.equal(result.properties.demo_verdict,verdict);
    assert.equal(result.properties.demo_required_width_m,2.8);
    assert.equal(result.denied,denied);
    assert.equal(result.cost,cost);
    assert.equal(result.properties.demo_weight,denied ? null : cost/100);
    assert.deepEqual(input,before);
  }
});

test("전체 폭 판정은 행정동 표기에 관계없이 원본의 모든 도로를 평가하고 원자료를 보존한다", async () => {
  const {evaluateWidthOverview} = await import("../web/js/demo/vehicle-width.js");
  const feature = (id,width,verdict,inEmd) => ({type:"Feature",
    properties:{seg_uid:id,width_min_m:width,verdict,in_emd:inEmd,length_m:10},
    geometry:{type:"LineString",coordinates:[[126.92,35.15],[126.921,35.15]]}});
  const features = [feature("red",2.7,"clear",true),feature("yellow",2.8,"clear",true),
    feature("green",3.6,"needs_cv",true),feature("gray",4,"unknown",true),
    feature("outside",1,"blocked",false),feature("missing",1,"blocked",undefined),
    feature("string",1,"blocked","true")];
  const before = JSON.stringify(features);
  const result = evaluateWidthOverview(features,2.5);
  assert.deepEqual(result.evaluatedFeatures.map(f => f.properties.seg_uid),features.map(f => f.properties.seg_uid));
  assert.deepEqual(result.evaluatedFeatures.map(f => f.properties.demo_verdict),["blocked","needs_cv","clear","unknown","blocked","blocked","blocked"]);
  assert.deepEqual(result.displayVerdicts,{blocked:4,needs_cv:1,clear:1,unknown:1});
  assert.equal(Object.values(result.displayVerdicts).reduce((sum,n) => sum+n,0),result.evaluatedFeatures.length);
  assert.equal(result.evaluatedFeatures[0].properties.verdict,"clear");
  assert.deepEqual(result.evaluatedFeatures[0].geometry,features[0].geometry);
  assert.equal(JSON.stringify(features),before);
  const empty = evaluateWidthOverview(features,null);
  assert.deepEqual(empty.displayVerdicts,{blocked:0,needs_cv:0,clear:0,unknown:7});
});

test("미확인 상태와 폭 누락을 구분하고 CCTV 허용 가정도 폭 부족을 열지 않는다", async () => {
  const {widthEdgePolicy} = await import("../web/js/demo/vehicle-width.js");
  const policy = widthEdgePolicy(2.5);
  const unknown = policy({width_min_m:4,verdict:"unknown"},{meters:100});
  assert.equal(unknown.properties.demo_verdict,"unknown");
  assert.equal(unknown.properties.demo_margin_m,1.2);
  assert.equal(unknown.denied,false);
  assert.equal(unknown.cost,500,"CCTV 미확인 도로는 회색 ×5 후순위 후보로 남긴다");
  assert.equal(unknown.properties.demo_weight,5);
  for(const width of [null,undefined,0,NaN,"4"]){
    const missing = policy({width_min_m:width,verdict:"clear"},{meters:100});
    assert.equal(missing.properties.demo_verdict,"unknown");
    assert.equal(missing.properties.demo_margin_m,null);
    assert.equal(missing.cost,null);
    assert.equal(missing.properties.demo_weight,null,"미산출 도로에 가중치를 만들지 않는다");
    assert.match(missing.properties.demo_reason,/도로 폭 미확인/);
  }
  const closed = policy({width_min_m:8,verdict:"clear"},{meters:100,blocked:true});
  assert.equal(closed.denied,true);
  assert.equal(closed.properties.demo_verdict,"blocked");
  const tooNarrow = policy({width_min_m:2.7,verdict:"needs_cv"},{meters:100,opened:true});
  assert.equal(tooNarrow.denied,true);
  assert.equal(tooNarrow.properties.demo_verdict,"blocked");
  const observed = policy({width_min_m:4,verdict:"unknown"},{meters:100,opened:true});
  assert.equal(observed.properties.demo_verdict,"clear");
  const noVehicle = widthEdgePolicy(null)({width_min_m:4,verdict:"clear"},{meters:100});
  assert.equal(noVehicle.cost,null);
  assert.equal(noVehicle.properties.demo_verdict,"unknown");
});

test("차량 제원이 늦게 도착해도 같은 차종의 직접 입력 폭과 경로를 덮지 않는다", async t => {
  let release;
  const vehicleLoad = new Promise(resolve => { release=resolve; });
  const ui = await setup(t,{demo:true,widthDemo:true,vehicleLoad});
  await widthRouteFixture();
  chooseStation(ui.find); chooseShop(ui);
  setDemoWidth(ui,2);
  ui.find('[data-act="compare"]').click();
  const before = routeIdentity(ui.sources.get("compare-vehicle").data.features);
  assert.deepEqual(before.map(f => f.uid),["narrow"]);
  const frameCount = ui.frames.length;
  release(); await ui.vehicleReady;
  assert.equal(S.vehicle.width,2.5,"실제 제원은 도착해 선택 차량에 반영된다");
  assert.equal(ui.find('.demo-vehicle-width input[type="number"]').value,"2");
  assert.match(ui.find(".demo-width-basis").textContent,/직접 입력 2\.000 m/);
  assert.deepEqual(routeIdentity(ui.sources.get("compare-vehicle").data.features),before);
  assert.equal(ui.frames.length,frameCount);
  ui.find(".demo-width-reset").click();
  assert.equal(ui.find('.demo-vehicle-width input[type="number"]').value,"2.5");
  assert.deepEqual(ui.sources.get("compare-vehicle").data.features.map(f => f.properties.seg_uid),["wide"]);
});

test("전폭 화살표는 고정 0.5m, 바는 고정 0.2m 눈금으로 폭과 경로를 갱신한다", async t => {
  const ui = await setup(t,{demo:true,widthDemo:true});
  await widthRouteFixture();
  chooseStation(ui.find); chooseShop(ui);
  ui.find('[data-act="compare"]').click();
  setDemoWidth(ui,2.5);
  const input = ui.find('.demo-width-input input');
  const slider = ui.find('.demo-width-slider');
  assert.equal(input.step,"0.5");
  assert.equal(slider.step,"0.2");
  assert.equal(slider.min,"0.6","슬라이더 격자를 0m 기준 0.2 배수로 고정한다");
  const down = ui.find('[data-width-step="down"]');
  const up = ui.find('[data-width-step="up"]');
  assert.equal(up.getAttribute("aria-label"),"전폭 0.5m 눈금으로 늘리기");
  assert.equal(down.getAttribute("aria-label"),"전폭 0.5m 눈금으로 줄이기");
  const route = () => ui.sources.get("compare-vehicle").data.features.map(f => f.properties.seg_uid);
  down.click();
  assert.equal(input.value,"2");
  assert.deepEqual(route(),["narrow"]);
  up.click();
  assert.equal(input.value,"2.5");
  assert.deepEqual(route(),["wide"]);
  slider.stepDown(); slider.dispatchEvent(new ui.w.Event("input",{bubbles:true}));
  assert.equal(input.value,"2.4");
  assert.deepEqual(route(),["narrow"],"2.7m 도로에서 0.3m 차감 후 2.4m 차량은 여유 0m 노랑 후보이며 비용 120m가 우회 160m보다 작다");
  slider.stepDown(); slider.dispatchEvent(new ui.w.Event("input",{bubbles:true}));
  assert.equal(input.value,"2.2");
  assert.deepEqual(route(),["narrow"]);
  slider.stepUp(); slider.dispatchEvent(new ui.w.Event("input",{bubbles:true}));
  assert.equal(input.value,"2.4");
  assert.deepEqual(route(),["narrow"],"2.7m 도로에서 0.3m 차감 후 2.4m 차량은 여유 0m 노랑 후보이며 비용 120m가 우회 160m보다 작다");
  up.click(); assert.equal(input.value,"2.5","바 사용 후 다음 0.5m 눈금으로 증가한다");
  down.click(); assert.equal(input.value,"2");
  assert.deepEqual(route(),["narrow"]);
  slider.stepUp(); slider.dispatchEvent(new ui.w.Event("input",{bubbles:true}));
  assert.equal(input.value,"2.2","버튼 사용 후 바는 다시 0.2m 눈금으로 이동한다");
  up.click(); assert.equal(input.value,"2.5");
  assert.deepEqual(route(),["wide"]);
});

test("전폭 버튼은 직접 입력을 보존하다가 방향에 맞는 다음 0.5m 눈금으로 이동한다", async t => {
  const ui = await setup(t,{demo:true,widthDemo:true});
  const input = ui.find('.demo-width-input input');
  const up = ui.find('[data-width-step="up"]'),down = ui.find('[data-width-step="down"]');
  setDemoWidth(ui,2.3);
  assert.equal(input.value,"2.3","버튼을 누르기 전 직접 입력은 반올림하지 않는다");
  up.click(); assert.equal(input.value,"2.5");
  up.click(); assert.equal(input.value,"3","격자 위에서는 다음 눈금까지 0.5m 증가한다");
  down.click(); assert.equal(input.value,"2.5");
  down.click(); assert.equal(input.value,"2");
  setDemoWidth(ui,2.3);
  down.click(); assert.equal(input.value,"2","2.3m에서 감소하면 이전 눈금인 2m로 이동한다");
  down.click(); assert.equal(input.value,"1.5");
  setDemoWidth(ui,1.995);
  assert.equal(input.value,"1.995","버튼 조작 전 입력 정밀도를 보존한다");
  up.click(); assert.equal(input.value,"2");
  setDemoWidth(ui,1.995); down.click(); assert.equal(input.value,"1.5");
  setDemoWidth(ui,5.9); up.click(); assert.equal(input.value,"6");
  up.click(); assert.equal(input.value,"6","최댓값을 넘지 않는다");
  down.click(); assert.equal(input.value,"5.5");
  setDemoWidth(ui,0.6); down.click(); assert.equal(input.value,"0.5");
  down.click(); assert.equal(input.value,"0.5","최솟값 아래로 내려가지 않는다");
  up.click(); assert.equal(input.value,"1");
});

test("버튼으로 만든 3.5m에서도 슬라이더 방향키는 고정 0.2m 격자로 증가·감소한다", async t => {
  const ui = await setup(t,{demo:true,widthDemo:true});
  await widthRouteFixture();
  chooseStation(ui.find); chooseShop(ui);
  ui.find('[data-act="compare"]').click();
  const input = ui.find('.demo-width-input input'),slider = ui.find('.demo-width-slider');
  const up = ui.find('[data-width-step="up"]');
  const key = name => {
    const event = new ui.w.KeyboardEvent("keydown",{key:name,bubbles:true,cancelable:true});
    slider.dispatchEvent(event);
    assert.equal(event.defaultPrevented,true,"브라우저의 추가 기본 증감을 막는다");
    assert.equal(slider.min,"0.6");
    assert.equal(slider.step,"0.2");
    return input.valueAsNumber;
  };
  setDemoWidth(ui,3);up.click();
  assert.equal(input.value,"3.5");
  assert.equal(key("ArrowRight"),3.6);
  assert.equal(key("ArrowRight"),3.8);
  assert.equal(key("ArrowUp"),4);
  assert.equal(key("ArrowLeft"),3.8);
  assert.equal(key("ArrowDown"),3.6);
  up.click();assert.equal(input.value,"4","3.6m에서 버튼을 누르면 다음 0.5m 눈금인 4m로 이동한다");
  assert.equal(key("ArrowLeft"),3.8,"버튼 사용 후에도 바는 이전 0.2m 눈금으로 이동한다");
  setDemoWidth(ui,3);up.click();
  assert.equal(key("ArrowLeft"),3.4,"3.5m에서 첫 감소는 3.4m이다");
  assert.equal(key("ArrowDown"),3.2);
  assert.equal(key("ArrowUp"),3.4);
  setDemoWidth(ui,1.995);
  assert.equal(input.value,"1.995","슬라이더 조작 전 차량 제원 정밀도를 보존한다");
  assert.equal(key("ArrowRight"),2);
  setDemoWidth(ui,6);assert.equal(key("ArrowRight"),6);
  setDemoWidth(ui,0.5);assert.equal(key("ArrowLeft"),0.5);
  assert.equal(key("ArrowRight"),0.6);
  assert.equal(key("ArrowLeft"),0.6,"유효 범위 내 첫 0.2m 격자 아래로 이동하지 않는다");
});
test("실제 차량 선택·직접 폭·빈값·복원이 판정색과 경로를 갱신하고 카메라·원본을 보존한다", async t => {
  const ui = await setup(t,{demo:true,widthDemo:true});
  await widthRouteFixture();
  const original = JSON.stringify(S.DATA);
  chooseStation(ui.find); chooseShop(ui);
  ui.find('[data-act="compare"]').click();
  const features = kind => ui.sources.get(`compare-${kind}`).data.features;
  const currentRoute = () => features("vehicle").map(f => f.properties.seg_uid);
  assert.deepEqual(currentRoute(),["wide"]);
  assert.equal(features("baseline")[0].properties.demo_verdict,"blocked");
  const baseline = routeIdentity(features("baseline"));
  const cameraFrames = ui.frames.length;
  const select = ui.find('#veh select');
  select.value = "amb-js";
  select.dispatchEvent(new ui.w.Event("change",{bubbles:true}));
  assert.equal(ui.find('.demo-vehicle-width input[type="number"]').value,"1.995");
  assert.deepEqual(currentRoute(),["narrow"]);
  assert.equal(features("baseline")[0].properties.demo_verdict,"clear");
  assert.equal(features("vehicle")[0].properties.demo_margin_m,0.405);
  setDemoWidth(ui,2.5);
  assert.deepEqual(currentRoute(),["wide"]);
  assert.equal(features("baseline")[0].properties.demo_verdict,"blocked");
  assert.equal(S.vehicle.width,1.995,"입력 폭은 선택 차량의 원래 제원을 덮지 않는다");
  setDemoWidth(ui,"");
  assert.equal(ui.find('.demo-vehicle-width input[type="number"]').getAttribute("aria-invalid"),"true");
  assert.deepEqual(currentRoute(),[],"유효하지 않은 폭이면 이전 차량 경로를 비운다");
  assert.match(ui.find(".compare-card.vehicle").textContent,/차량 폭을 입력/);
  assert.match(ui.find(".compare-card.baseline").textContent,/제외 구간 미산출/);
  assert.equal(features("baseline")[0].properties.demo_verdict,"unknown");
  ui.find(".demo-width-reset").click();
  assert.deepEqual(currentRoute(),["narrow"]);
  assert.equal(ui.find('.demo-vehicle-width input[type="number"]').value,"1.995");
  assert.equal(ui.find('.demo-vehicle-width input[type="number"]').getAttribute("aria-invalid"),"false");
  assert.deepEqual(routeIdentity(features("baseline")),baseline,"차량 조건은 일반 내비의 도로·길이·원판정을 바꾸지 않는다");
  assert.equal(ui.frames.length,cameraFrames,"폭·차종 변경 때 보고 있던 지도 위치를 재설정하지 않는다");
  assert.equal(JSON.stringify(S.DATA),original);
  for(const light of [true,false]){
    S.lightTheme=light; S.map.fire("firelane:theme");
    assert.deepEqual(ui.layers.get("compare-verdicts-line").paint["line-color"][1],
      ["coalesce",["get","demo_effective_verdict"],["get","demo_verdict"],["get","verdict"]]);
    assert.equal(ui.layers.get("seg-l").layout.visibility,"none");
  }
});

// 내부 공유 정점 접속을 복원한 뒤 센터의 전역 경로는 서쪽 골목을 지나지 않는다.
// 전역 경로는 실제 거리·가중 비용을, 골목 폭 경계는 고정 북·남 교차점으로 나누어 검사한다.
const weightedScore = features => features.reduce((sum,f) => sum+f.properties.length_m*f.properties.demo_weight,0);

for(const autoStart of [true,false]) test(`폭 데모 ${autoStart ? "자동 시작" : "대인 예시 버튼"}은 실제 골목의 폭 경계에 따라 색과 가중치 경로를 함께 갱신한다`, async t => {
  let costs;
  const ui = await setup(t,{demo:true,widthDemo:true,autoStart,beforeInit:async () => {
    costs = await comparisonFixture();
  }});
  const original = JSON.stringify({features:S.DATA.segRaw,costs});
  const westUid = "DM-193292-283547-YR44";
  if(autoStart) ui.find('[data-demo-stage="routes"]').click();
  else ui.find('[data-act="demo"]').click();
  assert.equal(S.od.from.name,"대인119안전센터","자동 시작과 예시 버튼은 실제 센터를 선택한다");
  const globalRoutes = assertWidthRoute(ui);
  assert.ok(weightedScore(globalRoutes.vehicle) < weightedScore(globalRoutes.baseline),
    "센터 예시도 같은 종점에서 거리보다 상태 가중 비용을 최소화한다");
  assert.notDeepEqual(routeIdentity(globalRoutes.vehicle),routeIdentity(globalRoutes.baseline));
  setManualFrom(ui,localDemoFrom);
  const features = kind => ui.sources.get(`compare-${kind}`).data.features;
  const baseline = routeIdentity(features("baseline"));
  const places = structuredClone({from:S.od.from,to:S.od.to});
  const west = () => features("baseline").find(f => f.properties.seg_uid === westUid).properties;
  // 결정 268: 옛 우회가 지나던 교차부 단면은 폭을 보류했다. 명목폭으로 채우지 않는다.
  for(const uid of ["DM-193321-283644-JFYG","DM-193575-283843-6Z8Q"]){
    const p = S.DATA.segRaw.find(f => f.properties.seg_uid === uid).properties;
    assert.equal(p.width_min_m,null);
    assert.equal(p.verdict,"unknown");
    assert.equal(p.unknown_reason,"width");
  }
  const assertLocalRoute = usesWest => {
    const {vehicle} = assertWidthRoute(ui);
    assert.equal(vehicle.some(f => f.properties.seg_uid === westUid),usesWest);
    if(usesWest) assert.deepEqual(routeIdentity(vehicle),baseline,"폭을 통과하는 짧은 서쪽 골목 사용");
    else {
      assert.ok(routeMeters(vehicle) > routeMeters(features("baseline")),"차단 골목 대신 실제 연결된 우회로를 사용");
      assert.ok(vehicle.every(f => !["DM-193321-283644-JFYG","DM-193575-283843-6Z8Q"].includes(f.properties.seg_uid)),
        "폭이 미확정인 옛 교차부 우회를 열지 않는다");
    }
  };
  assert.equal(ui.find('.demo-vehicle-width input[type="number"]').value,"2.5");
  // 장동로43번길 서쪽 골목은 2026-10-22 현장 실측 4.47m 가 GIS 3.56m 를 대체했다
  // (data/field/width_measurements.csv · width_src=field). 화면은 발행 폭을 그대로 쓴다.
  assert.equal(west().width_min_m,4.47,"발행 폭을 바꾸거나 임의로 장애물 폭을 차감하지 않는다");
  assert.equal(west().width_src,"field");
  assert.equal(west().width_verified,true);
  assert.equal(west().demo_margin_m,1.67);
  ui.layerEvent("mousemove","compare-verdicts-line",{properties:west()});
  assert.match(ui.find("#tip").textContent,/실측 도로 폭.*4\.47 m/s,"실측 출처 폭은 도면 폭으로 표시하지 않는다");
  assert.equal(west().demo_verdict,"clear","기본 전폭도 여유가 충분하므로 서쪽 차단 가정이 적용되면 안 된다");
  assertLocalRoute(true);
  assert.equal(ui.find(".compare-demo-note"),null);
  assert.equal(ui.find('[data-act="demo-off"]'),null);
  assert.ok(ui.sources.get("compare-points").data.features.every(f => !/차단 가정|통행 불가 가정/.test(f.properties.label)));
  const detailButton = ui.find('[data-act="compare-detail"]');
  assert.ok(detailButton,"고정 차단 가정 없이도 목적지 골목 확대를 제공한다");
  detailButton.click();
  const detail = ui.frames.at(-1);
  assert.equal(detail.options.maxZoom,18.8);
  assert.ok(detail.bounds[1][0]-detail.bounds[0][0] < 0.002,"센터부터 전체 경로 대신 목적지 골목만 확대한다");
  for(const uid of [westUid,"DM-193315-283468-1GLE","DM-193322-283550-1GLE","DM-193325-283628-1GLE"])
    for(const c of S.DATA.segRaw.find(f => f.properties.seg_uid === uid).geometry.coordinates)
      assert.ok(c.every((v,i) => v >= detail.bounds[0][i] && v <= detail.bounds[1][i]),"서쪽과 동쪽 골목을 모두 확대 범위에 포함한다");
  const frames = ui.frames.length;
  // 실측 도로 폭 4.47m에서 단회 차감 0.3m를 적용한 경계. 0·0.3m 여유는 노랑이며 통행 후보다.
  // 노랑 상한을 넘는 0.31m와 이전 상한 0.5m의 여유는 초록이다.
  for(const [width,verdict,margin,usesWest] of [
    [4.31,"blocked",-0.14,false],
    [4.17,"needs_cv",0,true],
    [3.87,"needs_cv",0.3,true],
    [3.86,"clear",0.31,true],
    [3.67,"clear",0.5,true],
    [2.5,"clear",1.67,true],
    [4.31,"blocked",-0.14,false],
  ]){
    setDemoWidth(ui,width);
    assert.equal(west().demo_verdict,verdict);
    assert.equal(west().demo_margin_m,margin);
    assert.equal(features("vehicle").some(f => f.properties.seg_uid === westUid),usesWest);
    assertLocalRoute(usesWest);
    assert.deepEqual(routeIdentity(features("baseline")),baseline,"일반 내비의 거리 경로는 폭 변경과 무관하다");
    assert.deepEqual({from:S.od.from,to:S.od.to},places,"경로 단절과 복원 때 선택 좌표를 옮기지 않는다");
    const westBands = features("verdicts").filter(f => f.properties.seg_uid === westUid);
    assert.ok(westBands.length,"차량이 우회해도 일반 경로의 판정 밴드는 남는다");
    assert.ok(westBands.every(f => f.properties.demo_verdict === verdict),"실제로 그리는 판정 밴드도 같은 현재 색을 쓴다");
  }
  setDemoWidth(ui,5);
  assertLocalRoute(false);
  assert.deepEqual(routeIdentity(features("baseline")),baseline);
  assert.deepEqual({from:S.od.from,to:S.od.to},places);
  assert.equal(ui.frames.length,frames,"폭 변경은 사용자가 보던 지도 위치를 유지한다");
  ui.find('[data-demo-stage="overview"]').click();
  for(const uid of ["DM-193315-283468-1GLE","DM-193322-283550-1GLE"]){
    const p = ui.sources.get("demo-overview").data.features.find(f => f.properties.seg_uid === uid).properties;
    assert.equal(p.demo_verdict,"blocked","동쪽 골목도 통과선보다 좁으면 전체 보기에서 폭 부족으로 표시한다");
    assert.ok(p.demo_margin_m < 0);
  }
  setDemoWidth(ui,4.31);
  const overviewWest = () => ui.sources.get("demo-overview").data.features.find(f => f.properties.seg_uid === westUid).properties;
  assert.equal(overviewWest().demo_verdict,"blocked");
  setDemoWidth(ui,2.5);
  assert.equal(overviewWest().demo_verdict,"clear");
  ui.find('[data-demo-stage="routes"]').click();
  assert.equal(west().demo_verdict,"clear","두 단계 왕복에도 고정 차단이 다시 켜지지 않는다");
  assertLocalRoute(true);
  assert.equal(ui.find(".compare-card.vehicle .compare-error"),null,"폭을 줄여 복원하면 단절 안내도 지운다");
  assert.deepEqual({from:S.od.from,to:S.od.to},places);
  assert.equal(ui.find('.demo-vehicle-width input[type="number"]').value,"2.5");
  assert.equal(JSON.stringify({features:S.DATA.segRaw,costs}),original);
});

test("실제 골목 내부를 직접 지정하면 폭 차단 시 이전 경로를 지우고 폭 복원 때 같은 지점으로 돌아온다", async t => {
  const ui = await setup(t,{demo:true,widthDemo:true,autoStart:true,beforeInit:comparisonFixture});
  ui.find('[data-demo-stage="routes"]').click();
  const west = S.DATA.segRaw.find(f => f.properties.seg_uid === "DM-193292-283547-YR44");
  const [a,b] = west.geometry.coordinates;
  const interior = a.map((value,i) => (value+b[i])/2);
  setManualFrom(ui,interior);
  const original = assertWidthRoute(ui), places = structuredClone({from:S.od.from,to:S.od.to});
  setDemoWidth(ui,4.31);
  assert.deepEqual(ui.sources.get("compare-vehicle").data.features,[],"직접 지정한 차단 도로를 다른 입구로 바꾸지 않는다");
  assert.equal(ui.find(".compare-card.vehicle strong").textContent,"경로 없음");
  assert.equal(ui.find("#compare-map-key .vehicle strong").textContent,"경로 없음");
  assert.match(ui.find(".compare-card.vehicle .compare-error").textContent,/도로 지점은 기준 차량 통행 불가/);
  assert.equal(ui.find(".compare-difference"),null,"실패한 경로의 거리 차이를 만들지 않는다");
  assert.deepEqual(routeIdentity(ui.sources.get("compare-baseline").data.features),routeIdentity(original.baseline));
  assert.deepEqual({from:S.od.from,to:S.od.to},places);
  setDemoWidth(ui,2.5);
  const restored = assertWidthRoute(ui);
  assert.deepEqual(routeIdentity(restored.vehicle),routeIdentity(original.vehicle));
  assert.equal(ui.find(".compare-card.vehicle .compare-error"),null);
  assert.deepEqual({from:S.od.from,to:S.od.to},places);
});

test("데모 CCTV 표지는 경로 위에서 native 크기·위치·숨김을 따르고 경로 해제 시 정리된다", async t => {
  const ui = await setup(t,{demo:true,widthDemo:true,autoStart:true,beforeInit:async () => {
    await comparisonFixture();
    S.DATA.cctv = {features:[{type:"Feature",properties:{cctv_site_id:"test-camera"},
      geometry:{type:"Point",coordinates:[126.92636,35.14842]}}]};
    S.map.moveLayer = () => {};
    const {addSigns} = await import("../web/js/layers/signs.js");
    const {SIGN_PX} = await import("../web/js/icons/size.js");
    addSigns();
    // WebGL 이미지 버퍼만 합성한다. 크기·줌·배치는 실제 표지판 선언을 쓴다.
    const pixels = new Uint8Array(SIGN_PX*SIGN_PX*4);
    pixels[(SIGN_PX+1)*4+3] = 255;
    S.map.getImage = () => ({data:{width:SIGN_PX,height:SIGN_PX,data:pixels},pixelRatio:2});
    S.map.queryRenderedFeatures = () => S.DATA.cctv.features.map(f => ({...f,layer:{id:"m-cctv-sign"}}));
    S.map.setPaintProperty("m-cctv-sign","icon-translate",[0,-8]);
  }});
  const {signScreenSize} = await import("../web/js/layers/signs.js");
  const {syncFacilitySigns} = await import("../web/js/ui/toggles.js");
  const spec = CONFIG.markers.find(m => m.id === "m-cctv");
  const before = JSON.stringify(S.DATA.cctv);
  const foreground = () => ui.find('.route-overlay [data-marker-layer="m-cctv-sign"]');
  assert.equal(foreground(),null,"경로가 없으면 native 표지만 표시한다");
  ui.find('[data-demo-stage="routes"]').click();
  const {pixels,scale} = signScreenSize(spec,17);
  assert.ok(Math.abs(pixels-40.8) < 1e-9,"192px 원본·pixelRatio 2·줌 17의 보간값을 공유한다");
  const p = S.map.project(S.DATA.cctv.features[0].geometry.coordinates);
  assert.equal(foreground().getAttribute("transform"),`translate(${p.x-pixels/2} ${p.y-8-pixels}) scale(${scale/2})`);
  assert.equal(ui.find(".route-sign-overlay"),null,"native 마커를 별도 canvas로 복제하지 않는다");
  S.map.getZoom = () => 20;
  S.map.setPaintProperty("m-cctv-sign","icon-translate",[0,-20]);
  S.map.fire("render");
  assert.equal(foreground().getAttribute("transform"),`translate(${p.x-86.4/2} ${p.y-20-86.4}) scale(0.45)`);
  const previous = {off:S.markerOff,ortho:S.orthoValidation,dispatch:S.dispatchMode};
  t.after(() => {S.markerOff=previous.off; S.orthoValidation=previous.ortho; S.dispatchMode=previous.dispatch;});
  S.markerOff = new Set(["m-cctv"]);
  syncFacilitySigns(); S.map.fire("render");
  assert.equal(foreground(),null,"개별 CCTV 숨김을 따른다");
  S.markerOff.clear(); S.orthoValidation=true;
  syncFacilitySigns(); S.map.fire("render");
  assert.equal(foreground(),null,"항공 정합 검증 중 표지를 되살리지 않는다");
  S.orthoValidation=false; S.dispatchMode=true;
  syncFacilitySigns(); S.map.fire("render");
  assert.ok(foreground(),"출동 모드에도 같은 표지를 다시 표시한다");
  ui.find('[data-demo-stage="overview"]').click();
  assert.equal(foreground(),null);
  assert.equal(ui.layers.get("m-cctv-sign").layout.visibility,"visible","원래 클릭 대상 표지는 유지한다");
  assert.equal(JSON.stringify(S.DATA.cctv),before);
});

test("폭 데모는 원본 전체 도로에서 시작하고 두 단계 전환에 선택 지점·폭·원자료를 보존한다", async t => {
  const ui = await setup(t,{demo:true,widthDemo:true,autoStart:true,beforeInit:comparisonFixture});
  const original = JSON.stringify(S.DATA.segRaw);
  const originalPaint = structuredClone(ui.layers.get("seg-l").paint);
  const places = structuredClone({from:S.od.from,to:S.od.to});
  assert.equal(places.from.name,"대인119안전센터");
  const overview = () => ui.sources.get("demo-overview").data.features;
  assert.equal(overview().length,S.DATA.segRaw.length,"원본 지도의 모든 구간을 전체 판정에 포함한다");
  assert.deepEqual(overview().map(f => f.properties.seg_uid),S.DATA.segRaw.map(f => f.properties.seg_uid));
  assert.ok(overview().some(f => f.properties.in_emd === false),"주변 연결 도로도 표시한다");
  assert.ok(overview().every(f => f.properties.demo_verdict));
  assert.equal(ui.layers.get("demo-overview-line").layout.visibility,"visible");
  for(const layer of ["od-pin","od-dot"])
    assert.equal(ui.layers.get(layer).layout.visibility,"none","전체 판정에서는 출발·도착 핀을 숨긴다");
  for(const source of ["od-route","compare-baseline","compare-vehicle"])
    assert.deepEqual(ui.sources.get(source).data.features,[],"전체 단계에는 기본 단일 경로나 비교선이 섞이지 않는다");
  assert.match(ui.find(".demo-width-counts").textContent,new RegExp(`전체 도로.*${S.DATA.segRaw.length}`));
  assert.equal(ui.find('[data-demo-stage="overview"]').getAttribute("aria-pressed"),"true");
  const previousVerdicts = overview().map(f => f.properties.demo_verdict);
  const frames = ui.frames.length;
  setDemoWidth(ui,3.4);
  assert.equal(overview().length,S.DATA.segRaw.length);
  assert.notDeepEqual(overview().map(f => f.properties.demo_verdict),previousVerdicts);
  assert.equal(ui.find('[data-demo-stage="overview"]').getAttribute("aria-pressed"),"true");
  assert.equal(ui.frames.length,frames,"전체 단계에서 폭을 바꿔도 단계와 카메라를 유지한다");
  const hovered = overview().find(f => Number.isFinite(f.properties.demo_margin_m));
  ui.layerEvent("mousemove","demo-overview-line",hovered);
  assert.equal(ui.find("#tip").style.display,"block");
  assert.match(ui.find("#tip").textContent,/(도면|실측) 도로 폭.*차량 통과선.*잔여 여유/s);
  assert.match(ui.find("#tip").textContent,/시연/);
  assert.equal(ui.find("#tip .id").textContent,hovered.properties.road_name || "도로명 없음");
  ui.layerEvent("mouseleave","demo-overview-line",hovered);
  assert.equal(ui.find("#tip").style.display,"none");
  ui.find('[data-demo-stage="routes"]').click();
  assert.equal(ui.find('[data-demo-stage="routes"]').getAttribute("aria-pressed"),"true");
  assert.equal(ui.layers.get("demo-overview-line").layout.visibility,"none");
  for(const layer of ["od-pin","od-dot"])
    assert.equal(ui.layers.get(layer).layout.visibility,"visible","경로 비교에서는 저장된 출발·도착 핀을 다시 표시한다");
  assertWidthRoute(ui);
  const baseline = routeIdentity(ui.sources.get("compare-baseline").data.features);
  const wideRoute = routeIdentity(ui.sources.get("compare-vehicle").data.features);
  assert.equal(ui.find(".compare-card.vehicle .compare-error"),null,"복원된 본선의 유효한 폭 근거로 경로가 이어진다");
  const verdictFeatures = ui.sources.get("compare-verdicts").data.features;
  assert.ok(verdictFeatures.length,"실제 비교 경로의 판정 밴드는 남는다");
  assert.ok(verdictFeatures.length < S.DATA.segRaw.length);
  assert.deepEqual({from:S.od.from,to:S.od.to},places);
  assert.equal(ui.find('.demo-vehicle-width input[type="number"]').value,"3.4");
  ui.find('[data-demo-stage="overview"]').click();
  assert.equal(ui.layers.get("demo-overview-line").layout.visibility,"visible");
  assert.equal(overview().length,S.DATA.segRaw.length);
  assert.deepEqual(ui.sources.get("compare-vehicle").data.features,[]);
  assert.deepEqual({from:S.od.from,to:S.od.to},places);
  assert.equal(ui.find('.demo-vehicle-width input[type="number"]').value,"3.4");
  ui.find('[data-demo-stage="routes"]').click();
  assert.deepEqual(routeIdentity(ui.sources.get("compare-vehicle").data.features),wideRoute,"단계 왕복은 실제 경로를 바꾸지 않는다");
  assertWidthRoute(ui);
  const restoredFrames = ui.frames.length;
  setDemoWidth(ui,2.5);
  const restored = ui.sources.get("compare-vehicle").data.features;
  assert.ok(restored.length,"전폭을 줄여도 같은 출발·도착점의 경로를 계산한다");
  assert.notDeepEqual(routeIdentity(restored),baseline,"경로는 거리 최단이 아니라 거리×가중치 최소다");
  assertWidthRoute(ui);
  assert.ok(weightedScore(restored) < weightedScore(ui.sources.get("compare-baseline").data.features));
  assert.equal(ui.find(".compare-card.vehicle .compare-error"),null);
  assert.equal(ui.frames.length,restoredFrames,"폭 복원은 사용자가 보던 지도 위치를 유지한다");
  assert.deepEqual({from:S.od.from,to:S.od.to},places);
  assert.equal(ui.find('.demo-vehicle-width input[type="number"]').value,"2.5");
  assert.equal(JSON.stringify(S.DATA.segRaw),original);
  assert.deepEqual(ui.layers.get("seg-l").paint,originalPaint,"전체와 경로 시연이 기본 도로 색상식을 덮지 않는다");
});

test("데모 출동 모드는 전체·경로 판정색의 빨강·회색만 흐리고 폭 변경 후에도 유지한다", async t => {
  S.dispatchMode=false;
  t.after(() => {S.dispatchMode=false;});
  const ui=await setup(t,{demo:true,widthDemo:true,autoStart:true,beforeInit:comparisonFixture});
  const opacity=id => ui.layers.get(id).paint["line-opacity"];
  assert.equal(opacity("demo-overview-line"),1);
  const original=JSON.stringify(S.DATA.segRaw);
  S.dispatchMode=true; S.map.fire("firelane:dispatch");
  const expected=["match",["coalesce",["get","demo_effective_verdict"],["get","demo_verdict"],["get","verdict"]],
    "clear",1,"needs_cv",1,CONFIG.dispatch.dimAlpha/255];
  for(const id of ["demo-overview-line","compare-verdicts-line"]) assert.deepEqual(opacity(id),expected);
  setDemoWidth(ui,3.4);
  ui.find('[data-demo-stage="routes"]').click();
  assert.deepEqual(opacity("compare-verdicts-line"),expected);
  const routes=JSON.stringify(ui.sources.get("compare-vehicle").data);
  S.dispatchMode=false; S.map.fire("firelane:dispatch");
  assert.equal(opacity("compare-verdicts-line"),1);
  assert.equal(opacity("demo-overview-line"),1);
  assert.equal(JSON.stringify(ui.sources.get("compare-vehicle").data),routes);
  assert.equal(JSON.stringify(S.DATA.segRaw),original);
});

test("초기화는 새 동명동 자료로 전체 판정에 복귀하고 이전 경로를 남기지 않는다", async t => {
  const ui = await setup(t,{demo:true,widthDemo:true});
  await widthRouteFixture();
  chooseStation(ui.find); chooseShop(ui);
  ui.find('[data-act="compare"]').click();
  assert.ok(ui.sources.get("compare-vehicle").data.features.length);
  const replacement = {...structuredClone(S.DATA.segRaw[1]),properties:{...S.DATA.segRaw[1].properties,
    seg_uid:"replacement",width_min_m:3.2}};
  S.DATA.segRaw=[replacement];
  const before=JSON.stringify(replacement);
  ui.find('[data-act="reset"]').click();
  assert.equal(S.od.from,null);
  assert.equal(S.od.to,null);
  assert.equal(ui.find('[data-demo-stage="overview"]').getAttribute("aria-pressed"),"true");
  assert.deepEqual(ui.sources.get("demo-overview").data.features.map(f => f.properties.seg_uid),["replacement"]);
  assert.equal(ui.sources.get("demo-overview").data.features[0].properties.demo_verdict,"clear");
  for(const source of ["od-route","compare-baseline","compare-vehicle"])
    assert.deepEqual(ui.sources.get(source).data.features,[]);
  assert.equal(JSON.stringify(replacement),before);
});

test("출발·도착을 비운 뒤에도 전체 단계는 범위를 한 번 맞추고 폭 입력은 시야를 유지한다", async t => {
  const ui = await setup(t,{demo:true,widthDemo:true});
  const priorView = S.VIEW;
  S.VIEW = {emdBounds:[[126.9198,35.1498],[126.9212,35.1507]]};
  t.after(() => { S.VIEW = priorView; });
  await widthRouteFixture();
  chooseStation(ui.find); chooseShop(ui);
  ui.find('[data-demo-stage="routes"]').click();
  const priorFrames = ui.frames.length;
  ui.find('[data-demo-stage="overview"]').click();
  assert.equal(ui.frames.length,priorFrames+1,"선택 지점이 있는 전체 전환도 중복 프레임하지 않는다");
  const bounds = structuredClone(ui.frames.at(-1).bounds);
  assert.deepEqual(bounds,S.VIEW.emdBounds);
  setDemoWidth(ui,2.1);
  assert.equal(ui.frames.length,priorFrames+1,"전체 화면의 폭 입력은 지도 범위를 바꾸지 않는다");
  ui.find('[data-demo-stage="routes"]').click();
  ui.find('[data-act="reset"]').click();
  assert.equal(S.od.from,null);
  assert.equal(S.od.to,null);
  ui.find('[data-demo-stage="routes"]').click();
  const emptyFrames = ui.frames.length;
  ui.find('[data-demo-stage="overview"]').click();
  assert.equal(ui.frames.length,emptyFrames+1,"지점이 없어도 전체 도로 범위로 복귀한다");
  assert.deepEqual(ui.frames.at(-1).bounds,bounds);
  assert.equal(ui.find('[data-demo-stage="overview"]').getAttribute("aria-pressed"),"true");
  assert.equal(ui.sources.get("demo-overview").data.features.length,2);
  assert.deepEqual(ui.sources.get("compare-vehicle").data.features,[]);
});

test("발표 예시는 대인센터부터 같은 남쪽 교차점까지 실제 경로를 비교하고 센터 접근을 분리한다", async t => {
  const ui = await setup(t,{demo:true});
  await comparisonFixture();
  const originalRoad = structuredClone({data:ui.sources.get("seg").data,paint:ui.layers.get("seg-l").paint});
  ui.find('[data-act="demo"]').click();
  assert.equal(ui.layers.get("seg-l").layout.visibility, "none", "비교 중 도로 판정색만 숨긴다");
  assert.deepEqual({data:ui.sources.get("seg").data,paint:ui.layers.get("seg-l").paint}, originalRoad,
    "판정색 숨김은 원본 도로 형상·판정·폭·색상식을 수정하지 않는다");
  assertComparisonDisplay(ui);
  assert.match(ui.find(".compare-demo-note").textContent, /원자료는 노랑.*서쪽 통행 불가.*동쪽 통행 가능/);
  assert.match(ui.find(".compare-basis").textContent, /발표 시나리오.*실제 CCTV 분석 결과가 아닙니다/);
  assert.match(ui.find(".compare-basis").textContent, /거리 기준 시뮬레이션/);
  const baseline = ui.sources.get("compare-baseline").data.features;
  const vehicle = ui.sources.get("compare-vehicle").data.features;
  const verdicts = ui.sources.get("compare-verdicts").data.features;
  assert.deepEqual(verdicts,[...baseline,...vehicle],"판정 밴드는 두 경로의 실제 부분 형상만 포함한다");
  for(const f of verdicts)
    assert.equal(f.properties.verdict,S.DATA.segRaw.find(raw => raw.properties.seg_uid === f.properties.seg_uid).properties.verdict,
      "발표 가정으로 원자료 판정색을 바꾸지 않는다");
  const order = [...ui.layers.keys()];
  assert.ok(order.indexOf("compare-verdicts-line") < order.indexOf("compare-baseline-halo"),"판정색은 안내선·테두리 아래에 그린다");
  const overlay = ui.find(".route-overlay");
  assert.equal(overlay.style.display,"block","건물 깊이와 별개인 화면 경로를 표시한다");
  assert.equal(overlay.querySelectorAll('[data-role="line"]').length,2);
  for(const kind of ["baseline","vehicle"]){
    assert.equal(ui.layers.get(`compare-${kind}-line`).layout.visibility,"none","지면 안내선을 중복 표시하지 않는다");
    assert.equal(ui.layers.get(`compare-${kind}-line`).paint["line-offset"],0);
  }
  assert.ok(vehicle.every(f => f.properties.seg_uid !== "DM-193292-283547-YR44"));
  assert.equal(S.od.from.name, "대인119안전센터");
  assert.deepEqual(S.od.from.c, [126.914765,35.154579]);
  assert.equal(S.od.from.roadC, undefined, "실제 센터 좌표를 임의의 도로 출발점으로 바꾸지 않는다");
  assert.equal(S.od.to.name, "쭈꾸미잡스 남쪽 교차점");
  assert.deepEqual(S.od.to.c, [126.926339,35.147476]);
  assert.deepEqual(S.od.to.roadC, S.od.to.c, "도착은 실제 가게 대표점이 아닌 공통 교차점이다");
  assert.match(S.od.to.sub, /장동로 · 장동로43번길 만나는 곳/);
  const notes = ui.w.document.querySelectorAll(".compare-access-note");
  assert.equal(notes.length, 2);
  for(const note of notes){
    assert.match(note.textContent, /출발: 시설과 도로 사이 24 m 접근 미확인/);
    assert.doesNotMatch(note.textContent, /도착:/);
  }
  const access = ui.sources.get("compare-access").data.features;
  assert.equal(access.length, 2, "센터 접근선만 두 경로에 각각 표시한다");
  for(const f of access) assert.deepEqual(f.geometry.coordinates.at(-1), S.od.from.c);
  const { computeRouteComparison } = await import("../web/js/ui/route.js");
  const actual = computeRouteComparison(S.od.from, S.od.to);
  assert.deepEqual(routeIdentity(baseline),routeIdentity(actual.baseline.features));
  assert.equal(actual.baseline.features[0].properties.seg_uid,"DM-192213-284293-5ICV","센터의 같은 최근접 도로 유지");
  assert.ok(Math.abs(actual.baseline.access[0].distance - 24.11) < 0.5,"도로점 정합 허용치 안이며 먼 도로로 바꾸지 않는다");
  assert.ok(Math.abs(actual.baseline.access[0].distance-pointDistance(S.od.from.c,baseline[0].geometry.coordinates[0])) < 0.001,
    "접근 거리는 실제 선택한 도로점까지 따로 표시한다");
  assert.equal(actual.baseline.access[1].distance, 0);
  assert.deepEqual(baseline[0].geometry.coordinates[0], vehicle[0].geometry.coordinates[0]);
  assert.deepEqual(baseline.at(-1).geometry.coordinates.at(-1), S.od.to.c);
  assert.deepEqual(vehicle.at(-1).geometry.coordinates.at(-1), S.od.to.c);
  const labels = ui.sources.get("compare-points").data.features;
  assert.equal(labels.length, 2);
  assert.deepEqual(labels.map(f => f.properties.label), ["서쪽 골목 · 통행 불가 가정", "동쪽 골목 · 통행 가능 가정"]);
  assert.deepEqual(labels.map(f => f.properties.color), ["#dbe6f3", "#439bff"],
    "발표 표식도 두 안내선 색을 사용하며 빨강·초록 판정색을 다시 만들지 않는다");
  assert.deepEqual(ui.sources.get("od-route").data.features, [], "비교 시 기존 단일 경로는 겹쳐 남기지 않는다");
});

test("발표 가정 해제는 같은 지점의 원자료 경로로 돌아가며 도로·비용을 수정하지 않는다", async t => {
  const ui = await setup(t,{demo:true});
  const costs = await comparisonFixture();
  const before = JSON.stringify({ features:S.DATA.segRaw, costs });
  ui.find('[data-act="demo"]').click();
  const places = structuredClone({ from:S.od.from, to:S.od.to });
  ui.find('[data-act="demo-off"]').click();
  assert.equal(ui.layers.get("seg-l").layout.visibility, "none", "가정만 해제하고 두 경로 비교 중이면 판정색을 계속 숨긴다");
  assertComparisonDisplay(ui);
  assert.match(ui.find(".compare-card.vehicle").textContent, /현재 중형펌프차 비용 기준/);
  assert.equal(ui.find(".compare-demo-note"), null);
  assert.doesNotMatch(ui.find(".compare-basis").textContent, /발표 시나리오/);
  assert.deepEqual({ from:S.od.from, to:S.od.to }, places);
  assert.equal(JSON.stringify({ features:S.DATA.segRaw, costs }), before);
  assert.deepEqual(ui.sources.get("compare-baseline").data.features,
    ui.sources.get("compare-vehicle").data.features);
  assert.deepEqual(ui.sources.get("compare-points").data.features, [], "가정 표식도 해제한다");
  assert.equal(ui.find('[data-act="compare-detail"]'), null);
});

test("경로 판정색은 끝점 밖 도로·실패한 경로를 포함하지 않고 다음 비교에서 교체된다", async t => {
  const ui = await setup(t,{demo:true});
  await roadFixture();
  const {drawComparison,clearComparison} = await import("../web/js/demo/route-comparison.js");
  const raw = structuredClone(S.DATA.segRaw);
  const partial = {...raw[0],geometry:{type:"LineString",coordinates:[[126.9202,35.15],[126.9207,35.15]]}};
  drawComparison({baseline:{ok:true,features:[partial]},vehicle:{ok:false,features:raw}});
  assert.deepEqual(ui.sources.get("compare-verdicts").data.features,[partial]);
  assert.deepEqual(S.DATA.segRaw,raw,"배경 도로의 전체 형상은 수정하지 않는다");
  drawComparison({baseline:{ok:false,features:[]},vehicle:{ok:false,features:[]}});
  assert.deepEqual(ui.sources.get("compare-verdicts").data.features,[],"실패 시 이전 경로의 판정색을 남기지 않는다");
  clearComparison();
});

test("비교 끄기와 초기화는 비교선을 지우고 원본 판정색 표시 상태를 복구한다", async t => {
  const ui = await setup(t,{demo:true});
  await comparisonFixture();
  const originalRoad = structuredClone({data:ui.sources.get("seg").data,paint:ui.layers.get("seg-l").paint});
  for(const action of ["compare", "reset"]){
    ui.find('[data-act="demo"]').click();
    assert.equal(ui.layers.get("seg-l").layout.visibility, "none");
    assert.ok(ui.sources.get("compare-vehicle").data.features.length);
    ui.find(`[data-act="${action}"]`).click();
    assert.equal(ui.layers.get("seg-l").layout.visibility, "visible");
    assert.deepEqual({data:ui.sources.get("seg").data,paint:ui.layers.get("seg-l").paint}, originalRoad);
    for(const suffix of ["baseline", "vehicle", "access", "points", "verdicts"])
      assert.deepEqual(ui.sources.get(`compare-${suffix}`).data.features, []);
    assert.equal(ui.find(".route-overlay").style.display,"none");
    assert.equal(ui.find(".route-overlay").children.length,0,"비교 종료 시 화면 위 경로도 지운다");
    assert.equal(ui.find(".compare-cards"), null);
    assert.equal(ui.find(".compare-demo-note"), null);
    if(action === "compare") assert.ok(ui.sources.get("od-route").data.features.length);
    else {
      assert.equal(S.od.from, null);
      assert.equal(S.od.to, null);
      assert.deepEqual(ui.sources.get("od-route").data.features, []);
    }
  }
});

test("GIS 화면에서 발표 예시와 전체·골목 확대를 사용해도 시설 표시와 두 경로를 보존한다", async t => {
  const ui = await setup(t,{demo:true});
  await comparisonFixture();
  S.map.addLayer({ id:"m-test-visible", type:"symbol", layout:{ visibility:"visible" } });
  S.map.addLayer({ id:"m-hyd-sign", type:"symbol", layout:{ visibility:"visible" },paint:{"icon-opacity":0.8} });
  S.map.addLayer({ id:"hyd-test-hidden", type:"symbol", layout:{ visibility:"none" } });
  S.map.addLayer({ id:"roads-keep", type:"line", layout:{ visibility:"visible" } });
  S.map.setLayoutProperty("seg-l", "visibility", "none");
  chooseStation(ui.find);
  ui.find('[data-act="pick-road"][data-role="from"]').click();
  assert.equal(S.od.picking, "from");
  ui.find('[data-act="demo"]').click();
  assert.equal(ui.layers.get("m-hyd-sign").paint["icon-opacity"],0.8,"비교 중에도 소화전 아이콘의 원래 농도를 유지한다");
  const before = structuredClone({ from:S.od.from, to:S.od.to,
    baseline:ui.sources.get("compare-baseline").data, vehicle:ui.sources.get("compare-vehicle").data });
  assert.equal(S.od.picking, null);
  assert.equal(S.od.pickMode, null);
  assert.equal(document.body.classList.contains("od-picking"), false);
  assert.equal(document.body.classList.contains("route-presentation"), false);
  assert.equal(ui.find("#route-presentation"), null);
  assert.equal(ui.find('[data-act="present"]'), null);
  const overview = structuredClone(ui.frames.at(-1));
  assert.ok(overview.bounds[0][0] <= S.od.from.c[0] && overview.bounds[1][0] >= S.od.from.c[0]);
  ui.find('[data-act="compare-detail"]').click();
  const detail = ui.frames.at(-1);
  assert.ok(detail.bounds[0][0] > S.od.from.c[0], "골목 확대는 센터를 포함한 전체 경로와 다르다");
  assert.ok(detail.bounds[1][0] - detail.bounds[0][0] < overview.bounds[1][0] - overview.bounds[0][0]);
  assert.equal(detail.options.pitch, 0);
  assert.equal(detail.options.maxZoom, 18.8);
  ui.find('[data-act="compare-frame"]').click();
  assert.deepEqual(ui.frames.at(-1).bounds, overview.bounds);
  assert.equal(ui.frames.at(-1).options.maxZoom, 17.6);
  ui.mapClick([126.927, 35.148]);
  assert.deepEqual({ from:S.od.from, to:S.od.to,
    baseline:ui.sources.get("compare-baseline").data, vehicle:ui.sources.get("compare-vehicle").data }, before);
  assert.equal(ui.layers.get("m-test-visible").layout.visibility, "visible");
  assert.equal(ui.layers.get("hyd-test-hidden").layout.visibility, "none");
  assert.equal(ui.layers.get("roads-keep").layout.visibility, "visible");
  assert.equal(ui.layers.get("seg-l").layout.visibility, "none");
  ui.find('[data-act="compare"]').click();
  assert.equal(ui.layers.get("m-hyd-sign").paint["icon-opacity"],0.8,"비교 종료 시 원래 아이콘 농도를 복원한다");
  assert.equal(ui.layers.get("m-hyd-sign").layout.visibility,"visible");
  assert.equal(ui.layers.get("seg-l").layout.visibility, "none", "비교 전에 숨긴 판정색은 종료해도 숨김을 유지한다");
});

test("장소 변경과 맞바꾸기 이후에도 차단·허용 가정은 명시적으로 해제할 때까지 유지한다", async t => {
  const ui = await setup(t,{demo:true});
  await comparisonFixture();
  ui.find('[data-act="demo"]').click();
  // 센터의 새 전역 최단 경로는 두 골목을 지나지 않는다. 가정의 효과와
  // 맞바꾸기는 실제 북·남 교차점 사이에서 서쪽 차단·동쪽 우회를 확인한다.
  setManualFrom(ui,localDemoFrom);
  assert.deepEqual(S.od.from.c, localDemoFrom);
  const assertAssumption = () => {
    assert.ok(ui.find(".compare-demo-note"));
    assert.ok(ui.find('[data-act="compare-detail"]'));
    assert.match(ui.find(".compare-card.vehicle").textContent, /CCTV 확인 결과 가정/);
    const vehicle = ui.sources.get("compare-vehicle").data.features;
    assert.ok(vehicle.length);
    assert.ok(vehicle.every(f => f.properties.seg_uid !== "DM-193292-283547-YR44"));
    for(const uid of ["DM-193315-283468-1GLE", "DM-193322-283550-1GLE", "DM-193325-283628-1GLE"])
      assert.ok(vehicle.some(f => f.properties.seg_uid === uid));
  };
  assertAssumption();
  const beforeSwap = structuredClone({ from:S.od.from, to:S.od.to });
  ui.find('[data-act="swap"]').click();
  assert.deepEqual(S.od.from, beforeSwap.to);
  assert.deepEqual(S.od.to, beforeSwap.from);
  assertAssumption();
  ui.find('[data-act="demo-off"]').click();
  assert.equal(ui.find(".compare-demo-note"), null);
  assert.equal(ui.find('[data-act="compare-detail"]'), null);
  assert.ok(ui.sources.get("compare-vehicle").data.features.some(f => f.properties.seg_uid === "DM-193292-283547-YR44"));
});
