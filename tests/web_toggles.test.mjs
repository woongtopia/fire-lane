/* 실제 페이지의 토글 이벤트를 실행한다. WebGL 렌더러만 대체한다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
import vm from "node:vm";

const {JSDOM} = createRequire(import.meta.url)("jsdom");
globalThis.CONFIG = vm.runInNewContext(readFileSync(new URL("../web/config.js",import.meta.url),"utf8")+"\nCONFIG;");
globalThis.location = {origin:"http://localhost:8000"};
const {S} = await import("../web/js/state.js");
const {buildToggleRows,bindToggles} = await import("../web/js/ui/toggles.js");
const {addCoverage} = await import("../web/js/layers/coverage.js");
const {addMask,addBuildings} = await import("../web/js/layers/mask.js");
const {addPoles} = await import("../web/js/layers/poles.js");
const {addPoi} = await import("../web/js/layers/poi.js");
const {createMap} = await import("../web/js/map.js");
const {addApartmentCandidates, apartmentView, APARTMENT_LAYERS} = await import("../web/js/layers/apartments.js");
const maskData = JSON.parse(readFileSync(new URL("../web/data/mask.geojson",import.meta.url),"utf8"));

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
  const eventErrors=[];
  dom.window.addEventListener("error",event => {
    eventErrors.push(event.error?.message || event.message);
    event.preventDefault();
  });
  // 이 검사는 차량 제원 fetch와 독립적이다.
  document.getElementById("veh").remove();
  S.dispatchMode = false; S.orthoValidation = false; S.lightTheme = false; S.markerOff = new Set();
  const layers = new Map(), events = new Map(), sources = new Map(), terrainChanges = [], cameraChanges = [];
  S.DATA = {streetlights:{type:"FeatureCollection",features:[{type:"Feature",
    properties:{pos_accuracy_m:12},geometry:{type:"Point",coordinates:[126.92,35.15]}}]}};
  const ids = ["seg-l","mk-3d","hyd-pulse","hyd-pulse2","bg","base","base-tint","bnd-l","ortho",
    ...CONFIG.markers.flatMap(m => [m.id+"-sign",m.id+"-cov-f",m.id+"-cov-l",...(m.linkedLayers||[])])];
  for(const id of ids) layers.set(id,{id,layout:{visibility:"visible"},paint:{}});
  sources.set("base",{setTiles(tiles){ this.tiles=tiles; }});
  S.map = {
    addSource:(id,source) => sources.set(id,source),addLayer:layer => layers.set(layer.id,layer),
    getSource:id => sources.get(id),
    getLayer:id => layers.get(id), getStyle:() => ({layers:[...layers.values()]}),
    getLayoutProperty:(id,key) => layers.get(id).layout?.[key],
    setLayoutProperty:(id,key,value) => {(layers.get(id).layout ??= {})[key]=value;},
    setPaintProperty:(id,key,value) => {layers.get(id).paint[key]=value;},
    setFilter:(id,value) => {layers.get(id).filter=value;},
    on:(event,callback) => events.set(event,callback),
    once:(event,callback) => events.set(event,callback),
    fire:(event,data) => events.get(event)?.(data),
    getCenter:() => ({lng:126.92,lat:35.15}), getZoom:() => 16,
    getPitch:() => 30, getBearing:() => -18, easeTo:value => cameraChanges.push(value),
    setTerrain:value => terrainChanges.push(value),
  };
  addMask(maskData);
  // 건물의 실제 paint 설정을 확인하며 이 검사에서는 형상 렌더링을 하지 않는다.
  addBuildings({type:"FeatureCollection",features:[]});
  addCoverage(); buildToggleRows(); bindToggles(); events.get("style.load")();
  t.after(() => {
    dom.window.close();
    assert.deepEqual(eventErrors,[],"토글 이벤트 중 브라우저 오류가 없어야 한다");
  });
  return {layers,sources,terrainChanges,cameraChanges,click:key => document.querySelector(`.row[data-t="${key}"]`).click(),
    visible:id => layers.get(id).layout?.visibility || "visible"};
}

for(const activeBeforeLayers of [false,true]){
test(`항공 검증 하나로 모든 아파트 영상을 전환하고 통로 후보는 유지한다 · 레이어 추가 전 검증 ${activeBeforeLayers ? "켜짐" : "꺼짐"}`,t=>{
  const ui=setup(t);
  assert.equal(document.querySelector('[data-t="apartments"]'),null);
  assert.equal(document.querySelector('[data-t="apartment-ortho"]'),null);
  S.DATA.apartments={segments:{type:"FeatureCollection",features:[{type:"Feature",
    properties:{seg_uid:"apt-1",kind:"apartment_candidate",status:"candidate",routing_eligible:true,
      width_m:null,vehicle_access:"unknown",verdict:"unknown",complex_id:"samsung",route_cost:50},
    geometry:{type:"LineString",coordinates:[[126.92,35.15],[126.921,35.15]]}}]},
    imagery:["samsung","grandcentral"].map(id=>({id,url:`./data/apartment_ortho/${id}.jpg`,
      coordinates:[[126.92,35.16],[126.93,35.16],[126.93,35.15],[126.92,35.15]]}))};
  const before=structuredClone(S.DATA.apartments);
  ui.layers.set("od-route-l",{id:"od-route-l",layout:{visibility:"visible"},paint:{}});
  ui.layers.set("od-pin",{id:"od-pin",layout:{visibility:"visible"},paint:{}});
  if(activeBeforeLayers) ui.click("ortho");
  addApartmentCandidates(S.DATA.apartments);
  assert.deepEqual(Object.keys(ui.sources.get("apartment-ortho-samsung")).sort(),["coordinates","type","url"],
    "MapLibre image source는 attribution 등 미지원 속성을 받지 않는다");
  const images=["ortho","apartment-ortho-samsung","apartment-ortho-grandcentral"];
  for(const id of images.slice(1)) assert.equal(ui.visible(id),activeBeforeLayers ? "visible" : "none");
  APARTMENT_LAYERS.forEach(id=>assert.equal(ui.visible(id),"visible"));
  if(!activeBeforeLayers) ui.click("ortho");
  images.forEach(id=>assert.equal(ui.visible(id),"visible"));
  APARTMENT_LAYERS.forEach(id=>assert.equal(ui.visible(id),"visible","검증 중에도 통로 후보를 표시한다"));
  assert.equal(ui.terrainChanges.at(-1),null,"항공사진은 지형을 꺼 이미지 잘림을 막는다");
  assert.deepEqual(ui.cameraChanges.at(-1),{pitch:0,bearing:0,zoom:18,duration:550});
  assert.equal(ui.visible("od-route-l"),"none"); assert.equal(ui.visible("od-pin"),"none");
  ui.click("ortho");
  images.forEach(id=>assert.equal(ui.visible(id),"none"));
  APARTMENT_LAYERS.forEach(id=>assert.equal(ui.visible(id),"visible","항공사진을 꺼도 통로 후보는 유지한다"));
  assert.deepEqual(ui.terrainChanges.at(-1),{source:"dem",exaggeration:CONFIG.terrain.exaggeration});
  assert.deepEqual(ui.cameraChanges.at(-1),{center:[126.92,35.15],zoom:16,pitch:30,bearing:-18,duration:550});
  assert.equal(ui.visible("od-route-l"),"visible"); assert.equal(ui.visible("od-pin"),"visible");
  assert.deepEqual(S.DATA.apartments,before,"통로 후보·폭 미확인 상태와 영상 좌표는 변경하지 않는다");
});
}

for(const page of ["index.html"]){
test(`${page}: 아파트 자료나 영상 레이어가 없어도 항공 검증과 지형 복원이 동작한다`,t=>{
  const ui=setup(t,page);
  for(const bundle of [undefined,{imagery:[{id:"missing",url:"./data/apartment_ortho/missing.jpg",
    coordinates:[[126.92,35.16],[126.93,35.16],[126.93,35.15],[126.92,35.15]]}]}]){
    S.DATA.apartments=bundle;
    ui.click("ortho");
    assert.equal(ui.visible("ortho"),"visible");
    assert.equal(ui.terrainChanges.at(-1),null);
    assert.equal(S.orthoValidation,true);
    ui.click("ortho");
    assert.equal(ui.visible("ortho"),"none");
    assert.deepEqual(ui.terrainChanges.at(-1),{source:"dem",exaggeration:CONFIG.terrain.exaggeration});
    assert.equal(S.orthoValidation,false);
  }
});
}

test("아파트 항공사진 출처는 ImageSource 대신 지도 출처 컨트롤에 안전한 텍스트로 전달한다",t=>{
  const previous=globalThis.maplibregl, previousMap=S.map;
  let options;
  globalThis.maplibregl={Map:class{
    constructor(value){options=value;} on(){} addControl(){}
  },NavigationControl:class{}};
  t.after(()=>{globalThis.maplibregl=previous; S.map=previousMap;});
  const image={id:"samsung",url:"./data/apartment_ortho/samsung.jpg",source:"국토지리정보원 <항공사진>",
    coordinates:[[126.92,35.16],[126.93,35.16],[126.93,35.15],[126.92,35.15]]};
  createMap(apartmentView({maxBounds:[[126.9,35.1],[127,35.2]]},{imagery:[image,{...image,id:"grandcentral"}]}));
  assert.deepEqual(options.attributionControl.customAttribution,["국토지리정보원 &lt;항공사진&gt;"],
    "동일 출처를 중복하지 않고 마크업으로 실행하지 않는다");
  createMap({maxBounds:[[126.9,35.1],[127,35.2]]});
  assert.equal(options.attributionControl,undefined,"이미지 없는 데모의 기존 출처 컨트롤 설정을 유지한다");
});

for(const page of ["index.html"]){
  test(`${page}: 일반 CCTV → 출동 CCTV·소화전 → 일반 CCTV, 기존 출동 강조와 범위 원 유지`,t => {
    const ui=setup(t,page), before=structuredClone(ui.layers.get("mk-3d"));
    const dispatchEvents=[];
    S.map.on("firelane:dispatch",({on}) => dispatchEvents.push(on));
    assert.equal(ui.visible("m-cctv-sign"),"visible");
    assert.equal(ui.visible("m-hyd-sign"),"none");
    ui.click("dispatch");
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
    assert.equal(document.querySelector('.row.dispatch').classList.contains("on"),false);
    assert.equal(document.getElementById("dispatch-fab"),null,"지도 위 출동 버튼은 없다 — 패널 행이 유일한 조작이다");
    assert.deepEqual(ui.layers.get("mk-3d"),before,"3D 시설 필터·표시 상태를 바꾸지 않는다");
    assert.equal(S.markerOff.size,0);
    assert.deepEqual(dispatchEvents,[true,false],"데모 표시에도 출동 모드 변경을 알린다");
  });
}

test("개별 CCTV·소화전 숨김은 모드 왕복으로 풀리지 않고 다시 켜도 현재 모드를 따른다",t => {
  const ui=setup(t);
  ui.click("m-cctv"); ui.click("dispatch");
  assert.equal(ui.visible("m-cctv-sign"),"none","개별 숨김은 출동 중에도 유지한다");
  ui.click("dispatch");
  assert.equal(ui.visible("m-cctv-sign"),"none");
  ui.click("m-cctv");
  assert.equal(ui.visible("m-cctv-sign"),"visible");
  ui.click("m-hyd"); ui.click("dispatch");
  assert.equal(ui.visible("m-hyd-sign"),"none");
  assert.ok(S.markerOff.has("m-hyd"));
  ui.click("m-hyd");
  assert.equal(ui.visible("m-hyd-sign"),"visible");
  ui.click("m-cctv");
  assert.equal(ui.visible("m-cctv-sign"),"none","출동 중 개별 CCTV를 끌 수 있다");
  ui.click("m-cctv");
  assert.equal(ui.visible("m-cctv-sign"),"visible","출동 중 CCTV를 다시 켜면 표시한다");
  ui.click("dispatch"); ui.click("m-hyd"); ui.click("m-hyd");
  assert.equal(ui.visible("m-hyd-sign"),"none","일반 모드에서 소화전을 켜도 표지판은 숨김");
});

for(const page of ["index.html"]){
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
    checkHidden(); ui.click("dispatch"); checkHidden();
    ui.click("m-light"); ui.click("m-light"); checkHidden();
    ui.click("ortho"); ui.click("ortho"); checkHidden();
    ui.click("dispatch"); checkHidden();
    assert.equal(JSON.stringify(S.DATA.streetlights),data);
    assert.equal(JSON.stringify(ui.sources.get("m-light-cov")),coverage);
  });
}

test("항공 정합 검증 중 아이콘은 숨기고 종료 시 현재 출동 모드를 반영한다",t => {
  const ui=setup(t);
  ui.click("ortho"); ui.click("dispatch");
  assert.equal(ui.visible("m-cctv-sign"),"none");
  assert.equal(ui.visible("m-hyd-sign"),"none");
  ui.click("ortho");
  assert.equal(ui.visible("m-cctv-sign"),"visible");
  assert.equal(ui.visible("m-hyd-sign"),"visible");
});

test("원룸 위치·이름은 건물 토글과 항공 정합 검증에서 함께 숨기고 복원한다",t => {
  const ui=setup(t);
  const ids=["building-place-dot", "building-place-label"];
  for(const id of ids) ui.layers.set(id,{id,layout:{visibility:"visible"},paint:{}});
  const all=["bld-3d", ...ids];
  ui.click("buildings");
  for(const id of all) assert.equal(ui.visible(id),"none");
  ui.click("ortho"); ui.click("ortho");
  for(const id of all) assert.equal(ui.visible(id),"none","검증 종료가 사용자의 숨김을 풀지 않는다");
  ui.click("buildings");
  for(const id of all) assert.equal(ui.visible(id),"visible");
  ui.click("ortho");
  for(const id of all) assert.equal(ui.visible(id),"none");
  ui.click("ortho");
  for(const id of all) assert.equal(ui.visible(id),"visible");
});

test("가로등은 실제 위치만 표시하고 주변 밝기를 나누는 면·발광을 만들지 않는다",t => {
  const ui=setup(t);
  const poles=JSON.parse(readFileSync(new URL("../web/data/lightpoles.geojson",import.meta.url),"utf8"));
  const original=structuredClone(poles);
  addPoles(poles);
  assert.equal(ui.sources.get("poles").data,poles);
  assert.deepEqual(poles,original,"표시를 바꿔도 원천 좌표·속성은 유지한다");
  assert.equal(ui.layers.get("pole-dot").type,"circle");
  assert.equal(ui.layers.has("pole-heat"),false);
  assert.equal(ui.layers.has("pole-glow"),false);
  ui.click("m-light");
  assert.equal(ui.visible("pole-dot"),"none");
  ui.click("m-light");
  assert.equal(ui.visible("pole-dot"),"visible");
});

test("상가 점은 줌 16·상호는 줌 17부터 표시하고 토글 없이 기본 활성화한다",t => {
  const ui=setup(t);
  const poi=JSON.parse(readFileSync(new URL("../web/data/poi.geojson",import.meta.url),"utf8"));
  const original=structuredClone(poi);
  const view=JSON.parse(readFileSync(new URL("../web/data/view.json",import.meta.url),"utf8"));
  addPoi(poi);
  for(const [id,minZoom] of [["poi-dot",16],["poi-label",17]]){
    const layer=ui.layers.get(id);
    assert.equal(layer.minzoom,minZoom,`${id}는 예전 확대 단계에서만 표시한다`);
    assert.ok((layer.maxzoom ?? 24) > view.maxZoom,`${id}를 지도 최대 줌까지 표시한다`);
    assert.equal(ui.visible(id),"visible");
  }
  const dot=ui.layers.get("poi-dot"), label=ui.layers.get("poi-label");
  assert.equal(label.minzoom,CONFIG.poi.labelFromZoom,"상호 확대 기준은 공통 설정을 사용한다");
  assert.equal(document.querySelector('[data-t="poi"]'),null,"표시 토글은 복원하지 않는다");
  assert.equal(label.layout["text-allow-overlap"],false,"축소해도 상호가 서로 겹쳐 그려지지 않는다");
  assert.notEqual(label.layout["text-ignore-placement"],true);
  assert.deepEqual(label.layout["text-field"],["get","name"]);
  assert.deepEqual(dot.paint["circle-color"],label.paint["text-color"],"점과 상호는 같은 업종 색을 쓴다");
  assert.deepEqual(dot.layout["circle-sort-key"],["-",0,label.layout["symbol-sort-key"]],
    "같은 위치의 점과 상호는 같은 상가를 우선한다");
  assert.equal(ui.sources.get("poi").data,poi);
  assert.deepEqual(poi.features.map(({properties:{si,...properties},...feature}) => ({...feature,properties})),
    original.features,"표시 순서 속성 외 상호·업종·주소·좌표는 보존한다");
  ui.click("theme");
  assert.equal(ui.visible("poi-label"),"visible");
  ui.click("ortho");
  assert.equal(ui.visible("poi-label"),"none","항공 정합 검증 중에만 기존처럼 보조 상호를 숨긴다");
  ui.click("ortho");
  ui.click("theme");
  assert.equal(ui.visible("poi-label"),"visible","검증·테마 왕복 뒤 상호가 다시 표시된다");
  assert.equal(ui.visible("poi-dot"),"visible");
});

test("확대해서 표시된 상가는 기존 위치 점 클릭 정보창과 포인터 동작을 유지한다",t => {
  setup(t);
  const handlers=new Map(), canvas={style:{cursor:""}}, shown=[];
  S.map.on=(event,layer,handler) => handlers.set(`${event}:${layer}`,handler);
  S.map.getCanvas=() => canvas;
  const previous=globalThis.maplibregl;
  globalThis.maplibregl={Popup:class {
    constructor(options){ this.options=options; }
    setLngLat(coordinates){ this.coordinates=coordinates; return this; }
    setHTML(html){ this.html=html; return this; }
    addTo(map){ this.map=map; shown.push(this); return this; }
  }};
  t.after(() => { globalThis.maplibregl=previous; });
  const poi=JSON.parse(readFileSync(new URL("../web/data/poi.geojson",import.meta.url),"utf8"));
  addPoi(poi);
  const feature=poi.features[0];
  handlers.get("click:poi-dot")({features:[feature]});
  assert.equal(shown.length,1);
  assert.equal(shown[0].map,S.map);
  assert.deepEqual(shown[0].coordinates,feature.geometry.coordinates);
  for(const key of ["name","cat","sub","addr"])
    if(feature.properties[key]) assert.ok(shown[0].html.includes(feature.properties[key]));
  handlers.get("mouseenter:poi-dot")();
  assert.equal(canvas.style.cursor,"pointer");
  handlers.get("mouseleave:poi-dot")();
  assert.equal(canvas.style.cursor,"");
});

test("지형은 지도 스타일 로드 시 기본 굴곡값으로 적용한다",t => {
  const events=new Map(), terrainChanges=[];
  const oldMaplibre=globalThis.maplibregl, oldMap=S.map;
  globalThis.maplibregl={
    Map:class {
      on(event,handler){ events.set(event,handler); }
      addControl(){}
      setTerrain(value){ terrainChanges.push(value); }
    },
    NavigationControl:class {},
  };
  t.after(() => { globalThis.maplibregl=oldMaplibre; S.map=oldMap; });
  const view=JSON.parse(readFileSync(new URL("../web/data/view.json",import.meta.url),"utf8"));
  createMap(view);
  events.get("style.load")();
  assert.equal(CONFIG.terrain.enabled,true);
  assert.deepEqual(terrainChanges,[{source:"dem",exaggeration:CONFIG.terrain.exaggeration}]);
});

for(const page of ["index.html"]){
  test(`${page}: 굴곡 토글 없이 항공 정합 검증을 왕복해도 기본 지형을 복원한다`,t => {
    const ui=setup(t,page);
    assert.equal(document.querySelector('[data-t="terrain"]'),null);
    ui.click("ortho");
    assert.equal(ui.terrainChanges.at(-1),null,"항공 정합 확인 중에만 평면으로 전환한다");
    ui.click("ortho");
    assert.deepEqual(ui.terrainChanges.at(-1),{source:"dem",exaggeration:CONFIG.terrain.exaggeration});
    assert.equal(S.orthoValidation,false);
  });
}

for(const page of ["index.html"]){
  test(`${page}: 가리개는 기존 외곽만 생성하고 토글이 내부 지도·건물을 바꾸지 않는다`,t => {
    const original=structuredClone(maskData), ui=setup(t,page);
    assert.equal(ui.sources.has("mask-soft"),false,"지도 내부 밝기 면을 만들지 않는다");
    assert.equal(ui.layers.has("mask-soft-l"),false);
    assert.equal(ui.sources.get("mask").data,maskData,"외곽 경계를 다시 만들거나 축소하지 않는다");
    assert.equal(ui.layers.get("mask-l").type,"fill");
    assert.equal(ui.visible("mask-l"),"visible");
    const otherLayers=() => [...ui.layers].filter(([id]) => id!=="mask-l");
    const before=structuredClone(otherLayers());
    for(const visibility of ["none","visible"]){
      ui.click("mask");
      assert.equal(ui.visible("mask-l"),visibility);
      assert.deepEqual(otherLayers(),before,"외곽 토글로 내부 지도·건물·시설 설정이 변하지 않는다");
      assert.equal(document.querySelector('[data-t="mask"] .tg').classList.contains("on"),visibility==="visible");
    }
    assert.deepEqual(maskData,original,"원본 외곽 도형은 보존한다");
  });

  test(`${page}: 테마를 바꿔도 내부 면은 없고 외곽 가리개의 색·숨김을 유지한다`,t => {
    const ui=setup(t,page);
    ui.click("mask");
    for(const [light,color,opacity] of [[true,"#ccd2da",.82],[false,"#05070b",.9]]){
      ui.click("theme");
      assert.equal(S.lightTheme,light);
      assert.equal(ui.layers.get("mask-l").paint["fill-color"],color);
      assert.equal(ui.layers.get("mask-l").paint["fill-opacity"],opacity);
      assert.equal(ui.visible("mask-l"),"none","테마 전환은 사용자가 끈 가리개를 되살리지 않는다");
      assert.equal(ui.sources.has("mask-soft"),false);
      assert.equal(ui.layers.has("mask-soft-l"),false);
    }
    ui.click("mask");
    assert.equal(ui.visible("mask-l"),"visible");
    assert.equal(ui.layers.get("mask-l").paint["fill-color"],"#05070b");
  });

  for(const initiallyOn of [true,false]){
    test(`${page}: 항공 검증 왕복 후 외곽 가리개의 ${initiallyOn ? "켜짐" : "꺼짐"} 선택을 복원한다`,t => {
      const ui=setup(t,page);
      if(!initiallyOn) ui.click("mask");
      ui.click("ortho");
      assert.equal(ui.visible("mask-l"),"none");
      ui.click("ortho");
      assert.equal(ui.visible("mask-l"),initiallyOn ? "visible" : "none");
      assert.equal(document.querySelector('[data-t="mask"] .tg').classList.contains("on"),initiallyOn);
      assert.equal(ui.sources.has("mask-soft"),false);
      assert.equal(ui.layers.has("mask-soft-l"),false);
    });
  }

  test(`${page}: 항공 검증 중 바꾼 외곽 가리개 선택은 종료 스냅샷에 덮이지 않는다`,t => {
    const ui=setup(t,page);
    ui.click("ortho");
    assert.equal(ui.visible("mask-l"),"none");
    ui.click("mask");
    assert.equal(ui.visible("mask-l"),"visible");
    ui.click("ortho");
    assert.equal(ui.visible("mask-l"),"visible","항공 모드 진입 때 저장한 숨김보다 최신 선택을 우선한다");
    assert.equal(document.querySelector('[data-t="mask"] .tg').classList.contains("on"),true);
    ui.click("ortho");
    ui.click("mask");
    ui.click("mask");
    ui.click("ortho");
    assert.equal(ui.visible("mask-l"),"none","항공 모드에서 다시 끈 선택도 유지한다");
    assert.equal(document.querySelector('[data-t="mask"] .tg').classList.contains("on"),false);
  });
}

test("index.html: 출동 버튼 처리기를 등록하면 클릭은 상태 결정자에게 넘기고 setDispatchMode가 표시를 맞춘다",async t => {
  const {setDispatchMode,setDispatchHandler,setDispatchSituation} = await import("../web/js/ui/toggles.js");
  const f = setup(t);
  const row = document.querySelector('.row[data-t="dispatch"]');
  let requests = 0;
  setDispatchHandler(() => { requests++; });
  t.after(() => setDispatchHandler(null));
  f.click("dispatch");
  assert.equal(requests,1);
  assert.equal(S.dispatchMode,false,"처리기가 있으면 클릭만으로 모드를 바꾸지 않는다");
  assert.equal(row.classList.contains("on"),false);
  assert.equal(row.querySelector(".tg").classList.contains("on"),false);
  setDispatchMode(true);
  assert.equal(S.dispatchMode,true);
  assert.equal(row.classList.contains("on"),true);
  assert.equal(f.visible("m-hyd-sign"),"visible","출동 중에는 소화전 표지판을 보인다");
  setDispatchSituation("active");
  assert.equal(row.dataset.situation,"active");
  assert.match(row.getAttribute("aria-label"),/상황 종료/);
  assert.equal(row.dataset.caption,undefined,"버튼 아래 설명 문구는 두지 않는다(2026-10-30)");
  assert.equal(row.getAttribute("aria-disabled"),"false");
  setDispatchMode(false);setDispatchSituation("ended");
  assert.equal(S.dispatchMode,false);
  assert.equal(f.visible("m-hyd-sign"),"none");
  assert.match(row.getAttribute("aria-label"),/관제 재개/);
  setDispatchSituation("idle");
  assert.equal(row.getAttribute("aria-disabled"),"true");
  // 처리기를 풀면 종전 표시 모드 토글로 돌아간다.
  setDispatchHandler(null);
  f.click("dispatch");
  assert.equal(S.dispatchMode,true);
  assert.equal(requests,1);
});

test("index.html: 출동 중 표시 범위는 도착지 150m 안의 CCTV·소화전만 남기고 풀면 원래 필터로 돌아간다",async t => {
  const {setDispatchScope,getDispatchScope,scopedIds,markerFilter,DISPATCH_SCOPE_RADIUS_M} = await import("../web/js/layers/dispatch-scope.js");
  const {CAPTURE_RADIUS_M} = await import("../web/js/ui/destination-capture.js");
  assert.equal(DISPATCH_SCOPE_RADIUS_M,CAPTURE_RADIUS_M,"반경은 도착지 촬영 반경과 같은 정본을 쓴다");
  const f = setup(t);
  t.after(() => setDispatchScope(null));
  const point = (c,props) => ({type:"Feature",properties:props,geometry:{type:"Point",coordinates:c}});
  // 위도 1도 ≈ 111km → 0.001도 ≈ 111m, 0.002도 ≈ 222m.
  const center = [126.92,35.15];
  S.DATA.cctv = {type:"FeatureCollection",features:[point([126.92,35.151],{cctv_site_id:"near"}),point([126.92,35.152],{cctv_site_id:"far"}),
    point([126.92,35.1501],{cctv_site_id:""}),{type:"Feature",properties:{cctv_site_id:"line"},geometry:{type:"LineString",coordinates:[[0,0],[1,1]]}}]};
  S.DATA.hyd = {type:"FeatureCollection",features:[point([126.9205,35.15],{시설번호:"H1"}),point([126.93,35.15],{시설번호:"H2"})]};
  for(const id of ["m-cctv-sign","m-cctv-cov-f","m-cctv-cov-l","m-hyd-sign","hyd-pulse","hyd-pulse2"]) f.layers.get(id).filter = null;
  f.layers.get("m-hyd-sign").filter = ["==",["get","kind"],"hyd"]; // 원래 필터가 있는 경우
  S.map.getFilter = id => f.layers.get(id)?.filter ?? null;
  assert.deepEqual(scopedIds(S.DATA.cctv.features,center),["near"]);
  assert.equal(setDispatchScope(center),true);
  assert.deepEqual(getDispatchScope().ids,{"m-cctv":["near"],"m-hyd":["H1"]});
  assert.deepEqual(f.layers.get("m-cctv-sign").filter,["in",["get","cctv_site_id"],["literal",["near"]]]);
  assert.deepEqual(f.layers.get("hyd-pulse").filter,["in",["get","시설번호"],["literal",["H1"]]]);
  assert.deepEqual(f.layers.get("m-hyd-sign").filter,["all",["==",["get","kind"],"hyd"],["in",["get","시설번호"],["literal",["H1"]]]],"원래 필터는 보존하고 범위를 더한다");
  assert.deepEqual(f.layers.get("mk-3d").filter,["all",
    ["any",["!=",["get","kind"],"m-cctv"],["in",["get","cctv_site_id"],["literal",["near"]]]],
    ["any",["!=",["get","kind"],"m-hyd"],["in",["get","시설번호"],["literal",["H1"]]]]],"다른 시설 마커는 그대로 보인다");
  assert.equal(setDispatchScope(center),false,"같은 중심은 다시 계산하지 않는다");
  // 마커 숨김과 합친다.
  f.click("m-light");
  assert.deepEqual(f.layers.get("mk-3d").filter[1],["!",["in",["get","kind"],["literal",["m-light"]]]]);
  f.click("m-light");
  assert.equal(setDispatchScope(null),true);
  assert.equal(f.layers.get("m-cctv-sign").filter,null);
  assert.deepEqual(f.layers.get("m-hyd-sign").filter,["==",["get","kind"],"hyd"],"범위를 풀면 원래 필터로 돌아간다");
  assert.equal(f.layers.get("mk-3d").filter,null);
  assert.equal(markerFilter(),null);
  delete S.DATA.cctv; delete S.DATA.hyd;
});
