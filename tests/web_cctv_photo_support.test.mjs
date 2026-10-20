/* 기본 GIS·데모가 같은 검수 사진을 연결하며 지도 조작과 수명을 보존하는지 확인한다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
import vm from "node:vm";

const {JSDOM} = createRequire(import.meta.url)("jsdom");
const read = path => readFileSync(new URL(`../web/${path}`,import.meta.url),"utf8");
const manifest = JSON.parse(read("demo-photo-sites.json"));
const gallery = manifest.groups.flatMap(group=>group.photos.map(photo=>({group,photo})));
const roadManifest = JSON.parse(read("demo-road-photos.json"));
const segments = JSON.parse(read("data/segments.geojson")).features;
const roadByPhoto = new Map(roadManifest.associations.map(link=>[link.photo_url,link.road_id]));
globalThis.CONFIG = vm.runInNewContext(read("config.js")+"\nCONFIG;");
const {S} = await import("../web/js/state.js");
const {bindMarkerPopups} = await import("../web/js/layers/markers.js");
const {createCctvPhotoSupport} = await import("../web/js/ui/cctv-photo-support.js");
const {setOrthoValidation} = await import("../web/js/ui/ortho-validation.js");

function setup(t,{entry="index",fetcher=async () => ({ok:true,json:async () => manifest}),
  roadFetcher=async () => ({ok:true,json:async () => roadManifest})}={}){
  const dom = new JSDOM('<!doctype html><button id="map">지도</button>',{
    url:`https://example.github.io/fire-lane/dev/${entry}.html`,
  });
  const previous = {document:globalThis.document,fetch:globalThis.fetch,
    maplibregl:globalThis.maplibregl,map:S.map,od:S.od,data:S.DATA,orthoValidation:S.orthoValidation,warn:console.warn};
  const requests = [], popups = [], warnings = [], handlers = new Map(), flights = [], markers = [];
  const stops = [], flightViews = [], motion = {active:null,bearing:45};
  globalThis.document = dom.window.document;
  globalThis.fetch = (url,options) => {
    requests.push({url,options});
    if(url === "./demo-photo-sites.json") return fetcher(url,options);
    if(url === "./demo-road-photos.json") return roadFetcher(url,options);
    throw new Error(`예상하지 않은 사진 요청: ${url}`);
  };
  console.warn = (...values) => warnings.push(values);
  const sign = {id:"m-cctv-sign",type:"symbol",source:"pt-cctv",layout:{
    "icon-image":"sign-cctv","icon-anchor":"bottom","icon-offset":[0,0],visibility:"visible"}};
  const roadLayers=new Map(["cctv-photo-road-halo","cctv-photo-road-line"].map(id=>[id,{
    id,type:"line",source:"seg",filter:["==",["get","seg_uid"],""],layout:{visibility:"visible"},
  }]));
  const filterChanges=[];
  const map = {
    getLayer:id=>id===sign.id?sign:roadLayers.get(id),
    setFilter(id,filter){roadLayers.get(id).filter=filter;filterChanges.push({id,filter:structuredClone(filter)});},
    hasImage:id=>["sign-cctv","sign-cctv-selected"].includes(id),
    getLayoutProperty:(_id,key)=>sign.layout[key],
    setLayoutProperty:(_id,key,value)=>{sign.layout[key]=value;},
    getContainer:() => dom.window.document.querySelector("#map"),
    getZoom:() => 16,
    getMaxZoom:() => 22,
    getBearing:() => motion.bearing,
    flyTo(options){
      flights.push(options);
      motion.active=options;
      if(Object.hasOwn(options,"bearing")) motion.bearing=options.bearing;
      flightViews.push({open:document.querySelector("dialog")?.open,
        site:document.querySelector(".cctv-photo-site")?.textContent});
      return this;
    },
    stop(){stops.push(motion.active);motion.active=null;return this;},
    on(type,layer,handler){
      if(typeof layer === "function"){handler=layer;layer="";}
      const key=`${type}:${layer}`;
      if(!handlers.has(key)) handlers.set(key,new Set());
      handlers.get(key).add(handler);
      return this;
    },
    off(type,handler){handlers.get(`${type}:`)?.delete(handler);return this;},
  };
  globalThis.maplibregl = {Marker:class {
    constructor(options){this.options=options;this.removed=false;markers.push(this);}
    setLngLat(coordinates){this.coordinates=coordinates;return this;}
    addTo(map){map.getContainer().append(this.options.element);this.removed=false;return this;}
    remove(){this.options.element.remove();this.removed=true;return this;}
  },Popup:class {
    setLngLat(){return this;}
    setHTML(html){this.html=html;return this;}
    addTo(){popups.push(this.html);return this;}
  }};
  S.map = map;
  S.od = {picking:null};
  S.orthoValidation = false;
  S.DATA = {...previous.data,segRaw:segments};
  const photos = createCctvPhotoSupport();
  photos.attachToMap(map);
  bindMarkerPopups({onMarkerClick:photos.onMarkerClick});
  const find = selector => document.querySelector(selector);
  const fire = (layer,properties) => {
    for(const handler of handlers.get(`click:${layer}`) || [])
      handler({features:[{properties}],lngLat:{lng:126.92,lat:35.15}});
  };
  const remove = () => {
    motion.active=null; // 실제 지도 제거는 자체 애니메이션을 먼저 정리한다.
    for(const handler of [...handlers.get("remove:") || []]) handler();
  };
  t.after(() => {
    photos.destroy();
    dom.window.close();
    Object.assign(globalThis,{document:previous.document,fetch:previous.fetch,maplibregl:previous.maplibregl});
    S.map=previous.map;S.od=previous.od;S.DATA=previous.data;
    S.orthoValidation=previous.orthoValidation;console.warn=previous.warn;
  });
  return {photos,find,fire,remove,map,sign,handlers,requests,popups,warnings,flights,markers,
    stops,flightViews,motion,roadLayers,filterChanges,w:dom.window};
}

function layout(element,left,top,width,height){
  element.getBoundingClientRect=()=>({left,top,width,height,right:left+width,bottom:top+height});
}

function assertGalleryPhoto(ui,{group,photo},index){
  const coordinates = value=>`${value[1].toFixed(6)}, ${value[0].toFixed(6)}`;
  assert.equal(ui.find("dialog").open,true);
  assert.equal(ui.find(".cctv-photo-image").src,new URL(photo.url,ui.w.location.href).href);
  assert.equal(ui.find(".cctv-photo-site").textContent,group.label);
  assert.equal(ui.find(".cctv-photo-direction").textContent,photo.label);
  assert.equal(ui.find(".cctv-photo-captured").textContent,photo.capturedAt);
  assert.equal(ui.find(".cctv-photo-site-address").textContent,group.address);
  assert.equal(ui.find(".cctv-photo-site-location").textContent,coordinates(group.coordinates));
  assert.equal(ui.find(".cctv-photo-capture-location").textContent,coordinates(photo.captureCoordinates));
  assert.equal(ui.find(".cctv-photo-count").textContent,`사진 ${index+1} / ${gallery.length}`);
  assert.equal(ui.find(".cctv-photo-locate"),null,"사진의 CCTV를 자동으로 보여 주므로 별도 위치 버튼은 없다");
  assert.equal(ui.find('[data-photo-action="previous"],[data-photo-action="next"]'),null,"사진 아래의 중복 이전·다음 버튼은 없다");
  const select=ui.find('select[aria-label="사진 선택"]');
  assert.ok(select,"지점과 촬영 방향을 함께 고르는 사진 선택 도구를 제공한다");
  assert.equal(select.options.length,gallery.length);
  assert.equal(select.value,String(index));
}

function assertRoadFilter(ui,roadId=""){
  for(const layer of ui.roadLayers.values())
    assert.deepEqual(layer.filter,["==",["get","seg_uid"],roadId],`${layer.id}는 현재 사진의 연결 구간만 표시한다`);
}

function assertPhotoRoad(ui,photo){
  const roadId=roadByPhoto.get(photo.url);
  const road=segments.find(feature=>feature.properties.seg_uid===roadId);
  assert.ok(road,"실제 사진 연결 ID가 발행 도로 자료에 존재한다");
  assertRoadFilter(ui,roadId);
  const status=ui.find(".cctv-photo-road");
  assert.equal(status.hidden,false);
  assert.equal(status.dataset.roadStatus,"ready");
  assert.equal(status.textContent,`사진 도로 · ${road.properties.road_name}`);
  assert.ok(!status.textContent.includes(roadId),"내부 구간 ID를 사진창에 노출하지 않는다");
}

test("사진 연결 카탈로그는 실제 7장·5도로·3지점을 추가 요청 없이 제공한다",async t=>{
  const ui=setup(t);
  assert.equal(ui.photos.getCatalog().status,"loading");
  assert.equal(ui.photos.openSite(manifest.groups[0].siteId),false,"사진 목록 도착 전에는 다른 사진으로 대신하지 않는다");
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  const catalog=ui.photos.getCatalog();
  assert.equal(catalog.status,"ready");
  assert.deepEqual(catalog.groups,manifest.groups);
  assert.equal(catalog.groups.length,3);
  assert.equal(catalog.groups.flatMap(group=>group.photos).length,7);
  assert.deepEqual(catalog.roadLinks,roadByPhoto);
  assert.equal(new Set(catalog.roadLinks.values()).size,5);
  assert.equal(ui.requests.length,2,"기존 사진·도로 목록을 재사용한다");
});

for(const first of ["photos","roads"]){
  test(`${first} 목록이 먼저 도착해도 카탈로그는 두 목록 도착 후에만 ready를 통지한다`,async t=>{
    let resolvePhotos,resolveRoads;
    const ui=setup(t,{fetcher:()=>new Promise(resolve=>{resolvePhotos=resolve;}),
      roadFetcher:()=>new Promise(resolve=>{resolveRoads=resolve;})});
    const states=[],unsubscribed=[];
    const unsubscribe=ui.photos.subscribeCatalog(()=>states.push(ui.photos.getCatalog().status));
    const stop=ui.photos.subscribeCatalog(()=>unsubscribed.push(ui.photos.getCatalog().status));
    const photos=()=>resolvePhotos({ok:true,json:async()=>manifest});
    const roads=()=>resolveRoads({ok:true,json:async()=>roadManifest});
    assert.equal(ui.photos.getCatalog().status,"loading");
    if(first==="photos"){photos();await ui.photos.ready;}
    else {roads();await ui.photos.roadReady;}
    assert.equal(ui.photos.getCatalog().status,"loading");
    assert.deepEqual(states,["loading"]);
    assert.deepEqual(unsubscribed,["loading"]);
    stop();
    if(first==="photos"){roads();await ui.photos.roadReady;}
    else {photos();await ui.photos.ready;}
    assert.equal(ui.photos.getCatalog().status,"ready");
    assert.deepEqual(states,["loading","ready"]);
    assert.deepEqual(unsubscribed,["loading"],"해지한 구독에는 늦은 목록 도착을 통지하지 않는다");
    unsubscribe();
  });
}

for(const failed of ["photos","roads"]){
  test(`${failed} 목록 HTTP 실패는 빈 카탈로그 성공 대신 error로 제공한다`,async t=>{
    const failure=async()=>({ok:false,status:503});
    const ui=setup(t,failed==="photos" ? {fetcher:failure} : {roadFetcher:failure});
    const states=[];
    ui.photos.subscribeCatalog(()=>states.push(ui.photos.getCatalog().status));
    await Promise.all([ui.photos.ready,ui.photos.roadReady]);
    assert.equal(ui.photos.getCatalog().status,"error");
    assert.equal(states.at(-1),"error");
    assert.ok(!states.includes("ready"));
    assert.equal(ui.warnings.length,1);
    assert.equal(ui.requests.length,2);
  });
}

test("경로 CCTV 항목은 지정 도로 사진만 열고 경로 해제 때 사진창·CCTV·도로 강조를 정리한다",async t=>{
  const ui=setup(t);
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  const group=manifest.groups[1],roadId="DM-193322-283550-1GLE";
  const photoUrls=roadManifest.associations.filter(link=>link.road_id===roadId).map(link=>link.photo_url);
  const first=group.photos.find(photo=>photoUrls.includes(photo.url));
  assert.equal(ui.photos.openSite(group.siteId,{photoUrls,scopeLabel:"추천 경로 · 이 CCTV의 연결 사진만"}),true);
  assert.equal(ui.find("dialog").open,true);
  assert.equal(ui.find("select").options.length,2);
  assert.equal(ui.find(".cctv-photo-image").src,new URL(first.url,ui.w.location.href).href);
  assert.deepEqual(ui.flights.at(-1).center,group.coordinates);
  assert.deepEqual(ui.sign.layout["icon-image"],
    ["match",["get","cctv_site_id"],group.siteId,"sign-cctv-selected","sign-cctv"]);
  assertPhotoRoad(ui,first);
  const stops=ui.stops.length;
  ui.photos.closeScopedPhotos();
  assert.equal(ui.find("dialog").open,false);
  assert.equal(ui.find(".cctv-photo-scope").textContent,"");
  assert.equal(ui.sign.layout["icon-image"],"sign-cctv");
  assertRoadFilter(ui);
  assert.equal(ui.motion.active,null);
  assert.equal(ui.stops.length,stops+1);
  ui.photos.closeScopedPhotos();
  assert.equal(ui.stops.length,stops+1,"이미 정리한 경로 사진을 다시 정리하지 않는다");
});

test("경로 사진 이후 일반 마커로 연 사진창은 경로 해제에서 닫지 않는다",async t=>{
  const ui=setup(t);
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  const group=manifest.groups[1];
  ui.photos.openSite(group.siteId,{photoUrls:[group.photos[1].url],scopeLabel:"추천 경로"});
  assert.equal(ui.find("select").options.length,1);
  ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});
  assertGalleryPhoto(ui,{group,photo:group.photos[0]},2);
  const image=ui.find(".cctv-photo-image"),stops=ui.stops.length;
  ui.photos.closeScopedPhotos();
  assert.equal(ui.find("dialog").open,true);
  assert.equal(ui.find(".cctv-photo-image"),image);
  assert.equal(ui.find(".cctv-photo-scope").hidden,true);
  assert.equal(ui.stops.length,stops);
  assertPhotoRoad(ui,group.photos[0]);
  assert.deepEqual(ui.sign.layout["icon-image"],
    ["match",["get","cctv_site_id"],group.siteId,"sign-cctv-selected","sign-cctv"]);
});

test("사진 지원 종료 뒤 늦은 목록·새 구독은 카탈로그 통지와 사진창을 되살리지 않는다",async t=>{
  let resolveRoads;
  const ui=setup(t,{roadFetcher:()=>new Promise(resolve=>{resolveRoads=resolve;})});
  const states=[];
  ui.photos.subscribeCatalog(()=>states.push(ui.photos.getCatalog().status));
  await ui.photos.ready;
  assert.deepEqual(states,["loading"]);
  const group=manifest.groups[0];
  ui.photos.openSite(group.siteId,{photoUrls:[group.photos[0].url],scopeLabel:"추천 경로"});
  ui.photos.destroy();
  ui.photos.subscribeCatalog(()=>assert.fail("종료 후 구독은 통지하지 않는다"))();
  assert.equal(ui.photos.openSite(group.siteId,{photoUrls:[group.photos[0].url]}),false);
  assert.equal(ui.find("dialog"),null);
  const flights=ui.flights.length,filters=ui.filterChanges.length;
  resolveRoads({ok:true,json:async()=>roadManifest});
  await ui.photos.roadReady;
  assert.deepEqual(states,["loading"],"종료 전 구독도 늦은 응답을 받지 않는다");
  assert.equal(ui.find("dialog"),null);
  assert.equal(ui.flights.length,flights);
  assert.equal(ui.filterChanges.length,filters);
  assert.ok(ui.requests.every(request=>request.options.signal.aborted));
  assert.doesNotThrow(()=>ui.photos.closeScopedPhotos());
});

for(const entry of ["index","demo"]){
  test(`${entry}: CCTV 표지판·3D 마커는 같은 공개 사진을 열고 미등록 시설 정보는 유지한다`,async t => {
    const ui=setup(t,{entry});
    await Promise.all([ui.photos.ready,ui.photos.roadReady]);
    assert.deepEqual(ui.requests.map(request=>request.url),["./demo-photo-sites.json","./demo-road-photos.json"],"공통 정적 목록 두 개만 읽고 AI 분석 API를 요청하지 않는다");
    for(const layer of ["m-cctv-sign","mk-3d"]){
      for(const group of manifest.groups){
        ui.fire(layer,{kind:"m-cctv",cctv_site_id:group.siteId});
        assert.equal(ui.find("dialog").open,true);
        assert.equal(ui.find("dialog").getAttribute("aria-modal"),"false");
        assert.equal(ui.find(".cctv-photo-image").src,
          new URL(group.photos[0].url,`https://example.github.io/fire-lane/dev/${entry}.html`).href);
        assert.equal(ui.find(".cctv-photo-site").textContent,group.label);
        const firstIndex=gallery.findIndex(item=>item.group===group);
        assertGalleryPhoto(ui,gallery[firstIndex],firstIndex);
        assertPhotoRoad(ui,group.photos[0]);
        ui.find(".cctv-photo-close").click();
        assertRoadFilter(ui);
      }
    }
    assert.equal(ui.popups.length,0,"등록 지점에 시설 팝업을 겹쳐 표시하지 않는다");
    ui.fire("m-cctv-sign",{cctv_site_id:"unregistered",카메라대수:3});
    ui.fire("m-hyd-sign",{시설번호:"H-1"});
    assert.equal(ui.popups.length,2);
    assert.equal(ui.find("dialog").open,false);
    assertRoadFilter(ui);
    ui.fire("m-cctv-sign",{cctv_site_id:manifest.groups[0].siteId});
    ui.remove();
    assert.equal(ui.find("dialog"),null,"지도 제거 시 사진창과 키보드 처리를 함께 정리한다");
    assert.equal(ui.requests[0].options.signal.aborted,true);
    assert.equal(ui.handlers.get("remove:").size,0);
    assert.equal(ui.photos.onMarkerClick({spec:{id:"m-cctv"},properties:{cctv_site_id:manifest.groups[0].siteId}}),false);
  });
}

test("출발·도착 지도 지정 중에는 등록 사진과 기존 시설 팝업 모두 열지 않는다",async t => {
  const ui=setup(t);
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  for(const picking of ["from","to"]){
    S.od.picking=picking;
    for(const layer of ["m-cctv-sign","mk-3d"])
      ui.fire(layer,{kind:"m-cctv",cctv_site_id:manifest.groups[0].siteId});
    ui.fire("m-cctv-sign",{cctv_site_id:"unregistered"});
    ui.fire("m-hyd-sign",{시설번호:"H-1"});
    assert.equal(ui.find("dialog").open,false);
    assert.equal(ui.popups.length,0);
    assert.equal(ui.flights.length,0,"출발·도착 지정 클릭으로 CCTV에 자동 이동하지 않는다");
  }
  S.od.picking=null;
  ui.fire("m-cctv-sign",{cctv_site_id:manifest.groups[0].siteId});
  assert.equal(ui.find("dialog").open,true,"지도 지정 종료 후 사진을 열 수 있다");
});

test("사진 목록 로딩을 기다리지 않고 지도 시설 정보와 출발·도착 지정을 쓸 수 있다",async t => {
  let resolve;
  const ui=setup(t,{fetcher:() => new Promise(done => {resolve=done;})});
  assert.equal(ui.find("dialog"),null);
  ui.fire("m-cctv-sign",{cctv_site_id:manifest.groups[0].siteId});
  assert.equal(ui.popups.length,1,"사진 목록을 아직 못 받았어도 시설 정보가 열린다");
  S.od.picking="from";
  ui.fire("m-cctv-sign",{cctv_site_id:manifest.groups[0].siteId});
  assert.equal(ui.popups.length,1);
  S.od.picking=null;
  resolve({ok:true,json:async()=>manifest});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.fire("m-cctv-sign",{cctv_site_id:manifest.groups[0].siteId});
  assert.equal(ui.find("dialog").open,true);
});

for(const [name,fetcher] of [
  ["HTTP 실패",async()=>({ok:false,status:404})],
  ["네트워크 실패",async()=>{throw new Error("연결 실패");}],
  ["JSON 오류",async()=>({ok:true,json:async()=>{throw new SyntaxError("잘못된 JSON");}})],
  ["목록 누락",async()=>({ok:true,json:async()=>({})})],
  ["사진 목록 형식 오류",async()=>({ok:true,json:async()=>({groups:[{siteId:"test",photos:null}]})})],
]){
  test(`${name}에서는 지도 시설 팝업을 유지한다`,async t => {
    const ui=setup(t,{fetcher});
    await Promise.all([ui.photos.ready,ui.photos.roadReady]);
    assert.equal(ui.warnings.length,1);
    assert.equal(ui.find("dialog"),null);
    ui.fire("m-cctv-sign",{cctv_site_id:manifest.groups[0].siteId,카메라대수:1});
    assert.equal(ui.popups.length,1);
    assert.equal(ui.requests.length,2,"독립 정적 목록 외에 오류를 숨기려고 다른 데이터나 AI 서버로 우회하지 않는다");
  });
}

test("지도 제거 후 늦게 온 사진 목록은 사진창과 이벤트를 다시 만들지 않는다",async t => {
  let resolve;
  const ui=setup(t,{fetcher:()=>new Promise(done=>{resolve=done;})});
  ui.remove();
  assert.equal(ui.requests[0].options.signal.aborted,true);
  resolve({ok:true,json:async()=>manifest});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  assert.equal(ui.find("dialog"),null);
  assert.equal(ui.warnings.length,0,"정상적인 지도 정리는 목록 오류로 기록하지 않는다");
  assert.equal(ui.handlers.get("remove:").size,0);
});

for(const entry of ["index","demo"]){
  test(`${entry}: 사진을 열고 넘기면 설치 CCTV로 자동 이동하며 닫으면 진행 중 이동을 멈춘다`,async t => {
    const ui=setup(t,{entry});
    await Promise.all([ui.photos.ready,ui.photos.roadReady]);
    const group=manifest.groups[0];
    ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});
    assert.equal(ui.flights.length,1,"사진 열기 한 번에 자동 이동을 한 번만 시작한다");
    assert.equal(ui.find(".cctv-photo-locate"),null);
    assert.deepEqual(ui.flights[0].center,group.coordinates);
    assert.notDeepEqual(ui.flights[0].center,group.photos[0].captureCoordinates);
    assert.equal(ui.flights[0].zoom,18);
    assert.equal(ui.flights[0].padding,0,"이전 경로 보기의 패딩을 설치지점 이동에 누적하지 않는다");
    assert.equal(ui.find("dialog").open,true);
    assert.deepEqual(ui.flightViews[0],{open:true,site:group.label},"사진창을 연 뒤 현재 지점의 가림 회피 위치를 계산한다");
    const selected=["match",["get","cctv_site_id"],group.siteId,"sign-cctv-selected","sign-cctv"];
    assert.deepEqual(ui.sign.layout["icon-image"],selected,"선택한 CCTV의 기존 표지판만 보라 선택 표지로 바꾼다");
    assert.equal(ui.markers.length,0,"별도 DOM 핀이나 원을 설치 좌표에 덧그리지 않는다");
    assert.equal(ui.find(".cctv-site-highlight-label"),null);
    ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});
    assert.equal(ui.flights.length,2,"같은 마커를 다시 열어도 현재 CCTV를 한 번만 다시 보여 준다");
    assert.deepEqual(ui.sign.layout["icon-image"],selected,"반복 클릭으로 강조를 중복 생성하지 않는다");
    ui.find('[data-photo-step="1"]').click();
    assert.equal(ui.flights.length,3,"같은 CCTV의 다른 방향 사진도 자동으로 다시 집중한다");
    assert.deepEqual(ui.flights.at(-1).center,group.coordinates);
    assert.deepEqual(ui.sign.layout["icon-image"],selected,"같은 CCTV의 사진 방향 변경은 강조를 유지한다");
    const stopsBeforeClose=ui.stops.length;
    ui.find(".cctv-photo-close").click();
    assert.equal(ui.stops.length,stopsBeforeClose+1,"닫을 때 사진 때문에 진행 중인 지도 이동을 취소한다");
    assert.equal(ui.motion.active,null);
    assert.equal(ui.sign.layout["icon-image"],"sign-cctv");
    assert.deepEqual(ui.sign.layout["icon-offset"],[0,0]);
    assert.equal(ui.find(".cctv-site-highlight"),null);
    ui.map.getZoom=()=>19.5;
    ui.fire("mk-3d",{kind:"m-cctv",cctv_site_id:group.siteId});
    assert.equal(ui.flights.length,4);
    assert.equal(ui.flights.at(-1).zoom,19.5,"이미 확대된 지도는 축소하지 않는다");
    ui.map.getLayer=()=>{throw new Error("제거된 지도는 스타일을 조회할 수 없다");};
    ui.remove();
    assert.equal(ui.find("dialog"),null,"스타일이 먼저 제거되어도 사진창을 정리한다");
    assert.equal(ui.handlers.get("remove:").size,0);
  });
}

for(const entry of ["index","demo"]){
  test(`${entry}: 정합 검증 중 사진 전환은 카메라를 보존하고 종료 후 자동 이동을 재개한다`,async t=>{
    const ui=setup(t,{entry});
    await Promise.all([ui.photos.ready,ui.photos.roadReady]);
    ui.fire("m-cctv-sign",{cctv_site_id:gallery[0].group.siteId});
    assert.equal(ui.flights.length,1);
    const initialCamera={center:gallery[0].group.coordinates,zoom:18,pitch:40,bearing:ui.motion.bearing};
    const cameraRequests=[],terrainRequests=[];
    const layers=[ui.sign,...ui.roadLayers.values()];
    Object.assign(ui.map,{
      getStyle:()=>({layers}),
      getCenter:()=>({lng:initialCamera.center[0],lat:initialCamera.center[1]}),
      getZoom:()=>initialCamera.zoom,
      getPitch:()=>initialCamera.pitch,
      getLayoutProperty:(id,key)=>ui.map.getLayer(id).layout[key],
      setLayoutProperty:(id,key,value)=>{ui.map.getLayer(id).layout[key]=value;},
      setTerrain:value=>terrainRequests.push(value),
      easeTo(options){
        cameraRequests.push(options);ui.motion.active=options;ui.motion.bearing=options.bearing;
        return this;
      },
    });
    const stopsBefore=ui.stops.length;
    try {
      setOrthoValidation(true);
      assert.equal(S.orthoValidation,true);
      const entering=cameraRequests.at(-1);
      assert.deepEqual(entering,{pitch:0,bearing:0,zoom:18,duration:550});
      assert.equal(terrainRequests.at(-1),null);
      // 같은 CCTV의 반대 방향과 다른 CCTV로 넘겨 onClose 정리 경로도 지난다.
      for(const index of [1,2]){
        ui.find('[data-photo-step="1"]').click();
        assertGalleryPhoto(ui,gallery[index],index);
        assertPhotoRoad(ui,gallery[index].photo);
        assert.equal(ui.flights.length,1,"사진 방향·위치로 정합 카메라를 덮지 않는다");
        assert.equal(ui.stops.length,stopsBefore,"지점 전환도 진행 중인 정합 진입을 중단하지 않는다");
        assert.equal(ui.motion.active,entering);
        assert.equal(ui.motion.bearing,0);
        assert.equal(cameraRequests.length,1);
        for(const layer of layers) assert.equal(layer.layout.visibility,"none");
      }
      assert.notEqual(roadByPhoto.get(gallery[0].photo.url),roadByPhoto.get(gallery[2].photo.url));
      setOrthoValidation(false);
      assert.equal(S.orthoValidation,false);
      assert.deepEqual(cameraRequests.at(-1),{...initialCamera,duration:550});
      assert.equal(cameraRequests.length,2,"복귀 요청을 사진 갱신으로 대체하지 않는다");
      assert.equal(ui.motion.active,cameraRequests.at(-1));
      assert.equal(ui.stops.length,stopsBefore);
      assert.equal(ui.flights.length,1,"검증 종료 자체가 사진 자동 이동을 재실행하지 않는다");
      for(const layer of layers) assert.equal(layer.layout.visibility,"visible");
      assertPhotoRoad(ui,gallery[2].photo);
      assert.deepEqual(ui.sign.layout["icon-image"],
        ["match",["get","cctv_site_id"],gallery[2].group.siteId,"sign-cctv-selected","sign-cctv"]);
      ui.find('[data-photo-step="1"]').click();
      assertGalleryPhoto(ui,gallery[3],3);
      assertPhotoRoad(ui,gallery[3].photo);
      assert.equal(ui.flights.length,2,"일반 모드에서 다음 사진을 고르면 자동 이동을 재개한다");
      assert.deepEqual(ui.flights.at(-1).center,gallery[3].group.coordinates);
      assert.equal(ui.flights.at(-1).bearing,gallery[3].photo.viewBearingDeg);
    } finally {
      if(S.orthoValidation) setOrthoValidation(false);
    }
  });
}

for(const entry of ["index","demo"]){
  test(`${entry}: 사진창을 연 채 세 CCTV를 차례로 선택하면 이동 좌표와 강조 ID가 새 지점을 따른다`,async t=>{
    const ui=setup(t,{entry});
    await Promise.all([ui.photos.ready,ui.photos.roadReady]);
    const cameras=JSON.parse(read("data/cctv.geojson")).features;
    const selected=[...manifest.groups,manifest.groups[0]];
    for(const [index,group] of selected.entries()){
      const source=cameras.find(feature=>feature.properties.cctv_site_id===group.siteId);
      assert.ok(source,"실제 CCTV 자료에 등록된 지점을 선택한다");
      assert.deepEqual(group.coordinates,source.geometry.coordinates,"사진 목록과 원본 CCTV 설치 좌표가 일치한다");
      const layer=index%2===0 ? "m-cctv-sign" : "mk-3d";
      ui.fire(layer,{...source.properties,...(layer==="mk-3d" ? {kind:"m-cctv"} : {})});
      assert.equal(ui.find("dialog").open,true,"다른 지점을 선택해도 같은 사진창에서 바꾼다");
      assert.equal(ui.find(".cctv-photo-site").textContent,group.label);
      assert.equal(ui.find(".cctv-photo-locate"),null);
      assert.equal(ui.flights.length,index+1,"등록 지점 선택 한 번에 해당 CCTV로 한 번만 자동 이동한다");
      assert.deepEqual(ui.flights.at(-1).center,group.coordinates,"이전 그룹을 붙잡지 않고 현재 CCTV 설치 지점으로 이동한다");
      assert.deepEqual(ui.sign.layout["icon-image"],
        ["match",["get","cctv_site_id"],group.siteId,"sign-cctv-selected","sign-cctv"]);
    }
    assert.deepEqual(ui.flights.map(flight=>flight.center),selected.map(group=>group.coordinates));
    assert.equal(ui.popups.length,0,"등록 사진을 바꾸는 동안 일반 시설 팝업을 겹치지 않는다");
  });
}

for(const entry of ["index","demo"]){
  for(const [name,navigate,wraps=false] of [
    ["사진 위 화살표",(ui,_index,step)=>ui.find(`[data-photo-step="${step}"]`).click(),true],
    ["키보드 방향키",(ui,_index,step)=>{
      const control=ui.find(".cctv-photo-info-toggle");
      control.focus();
      control.dispatchEvent(new ui.w.KeyboardEvent("keydown",{
        key:step>0 ? "ArrowRight" : "ArrowLeft",bubbles:true,cancelable:true,
      }));
    },true],
    ["사진 선택",(ui,index)=>{
      const select=ui.find('select[aria-label="사진 선택"]');
      select.value=String(index);
      select.dispatchEvent(new ui.w.Event("change",{bubbles:true}));
    }],
  ]){
    test(`${entry}: ${name} 조작으로 전체 사진을 넘기면 현재 CCTV 정보·이동 좌표·강조가 함께 바뀐다`,async t=>{
      const ui=setup(t,{entry});
      await Promise.all([ui.photos.ready,ui.photos.roadReady]);
      ui.fire("m-cctv-sign",{cctv_site_id:gallery[0].group.siteId});
      ui.find(".cctv-photo-info-toggle").click();
      for(const [index,item] of gallery.entries()){
        if(index) navigate(ui,index,1);
        assertGalleryPhoto(ui,item,index);
        assertPhotoRoad(ui,item.photo);
        assert.equal(ui.find(".cctv-photo-info").hidden,false,"다른 지점 사진도 정보 패널을 유지한 채 설명을 갱신한다");
        assert.equal(ui.flights.length,index+1,"같은 지점의 방향 변경과 다른 지점 사진 모두 한 번씩 자동 이동한다");
        assert.deepEqual(ui.flightViews.at(-1),{open:true,site:item.group.label},"현재 사진의 지점 정보를 갱신한 뒤 이동한다");
        assert.deepEqual(ui.flights.at(-1).center,item.group.coordinates);
        assert.ok(Number.isFinite(item.photo.viewBearingDeg) && item.photo.viewBearingDeg>=0 && item.photo.viewBearingDeg<360,
          `${item.photo.filename}에 유효한 지도 관찰 방향이 등록되어 있다`);
        assert.equal(Object.hasOwn(ui.flights.at(-1),"bearing"),true);
        assert.equal(ui.flights.at(-1).bearing,item.photo.viewBearingDeg,"그룹의 첫 방향이 아니라 현재 사진의 방향으로 회전한다");
        assert.notDeepEqual(ui.flights.at(-1).center,item.photo.captureCoordinates,"촬영 GPS를 CCTV 설치 좌표로 사용하지 않는다");
        assert.deepEqual(ui.sign.layout["icon-image"],
          ["match",["get","cctv_site_id"],item.group.siteId,"sign-cctv-selected","sign-cctv"]);
      }
      const previousIndex=gallery.length-2, previous=gallery[previousIndex];
      navigate(ui,previousIndex,-1);
      assertGalleryPhoto(ui,previous,previousIndex);
      assertPhotoRoad(ui,previous.photo);
      assert.equal(ui.flights.length,gallery.length+1,"뒤로 지점 경계를 넘어가도 해당 CCTV로 한 번 자동 이동한다");
      assert.deepEqual(ui.flights.at(-1).center,previous.group.coordinates);
      assert.equal(ui.flights.at(-1).bearing,previous.photo.viewBearingDeg,"이전 사진으로 돌아갈 때도 해당 사진의 방향을 복원한다");
      assert.deepEqual(ui.sign.layout["icon-image"],
        ["match",["get","cctv_site_id"],previous.group.siteId,"sign-cctv-selected","sign-cctv"]);
      if(wraps){
        const lastIndex=gallery.length-1;
        navigate(ui,lastIndex,1);
        assertGalleryPhoto(ui,gallery[lastIndex],lastIndex);
        assert.equal(ui.find('[data-photo-step="1"]').disabled,false,"마지막 사진에서도 다음 화살표를 누를 수 있다");
        const popup=ui.find("dialog"), beforeWrap=ui.flights.length, first=gallery[0];
        navigate(ui,0,1);
        assertGalleryPhoto(ui,first,0);
        assertPhotoRoad(ui,first.photo);
        assert.equal(ui.find("dialog"),popup,"순환할 때 사진창을 닫거나 다시 만들지 않는다");
        assert.equal(ui.find(".cctv-photo-info").hidden,false,"첫 사진으로 순환해도 정보 패널은 열린 채 유지한다");
        assert.equal(ui.flights.length,beforeWrap+1,"마지막에서 첫 사진으로 넘기는 한 번의 조작에 자동 이동도 한 번만 실행한다");
        assert.deepEqual(ui.flightViews.at(-1),{open:true,site:first.group.label});
        assert.deepEqual(ui.flights.at(-1).center,first.group.coordinates);
        assert.equal(ui.flights.at(-1).bearing,first.photo.viewBearingDeg);
        assert.deepEqual(ui.sign.layout["icon-image"],
          ["match",["get","cctv_site_id"],first.group.siteId,"sign-cctv-selected","sign-cctv"]);
        assert.equal(ui.find('[data-photo-step="-1"]').disabled,true,"첫 사진에서 왼쪽 화살표는 계속 비활성이다");
        navigate(ui,-1,-1);
        assertGalleryPhoto(ui,first,0);
        assert.equal(ui.flights.length,beforeWrap+1,"첫 사진의 이전 조작으로 마지막 사진에 역순환하거나 추가 이동하지 않는다");
      }
      assert.equal(ui.popups.length,0);
    });
  }
}

for(const entry of ["index","demo"]){
  test(`${entry}: 같은 CCTV의 북쪽·남쪽 사진은 설치 좌표를 유지하며 0도·180도로 회전한다`,async t=>{
    const data=structuredClone(manifest);
    const group=data.groups[0];
    // 실제 사진의 방향 근거를 바꾸지 않는 합성 방위 입력이다.
    group.photos[0].label="합성 북쪽 방향";
    group.photos[0].viewBearingDeg=0;
    group.photos[1].label="합성 남쪽 방향";
    group.photos[1].viewBearingDeg=180;
    const ui=setup(t,{entry,fetcher:async()=>({ok:true,json:async()=>data})});
    await Promise.all([ui.photos.ready,ui.photos.roadReady]);
    ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});
    assert.equal(ui.flights.length,1);
    assert.equal(Object.hasOwn(ui.flights[0],"bearing"),true,"북쪽 0도를 방향 누락으로 취급하지 않는다");
    assert.equal(ui.flights[0].bearing,0);
    ui.find('[data-photo-step="1"]').click();
    assert.equal(ui.flights.length,2);
    assert.equal(ui.flights[1].bearing,180);
    assert.deepEqual(ui.flights.map(flight=>flight.center),[group.coordinates,group.coordinates],"방향만 바뀌고 같은 CCTV 설치 좌표를 유지한다");
    assert.deepEqual(ui.sign.layout["icon-image"],
      ["match",["get","cctv_site_id"],group.siteId,"sign-cctv-selected","sign-cctv"]);
    ui.find('[data-photo-step="-1"]').click();
    assert.equal(ui.flights.at(-1).bearing,0);
    assert.equal(ui.map.getBearing(),0);
  });

  test(`${entry}: 없거나 잘못된 사진 방향은 현재 회전을 유지하면서 CCTV 위치와 강조를 갱신한다`,async t=>{
    const group=structuredClone(manifest.groups[0]);
    const template=group.photos[0];
    // NaN·Infinity는 JSON 파일과 별개로 API 경계의 숫자 검증을 확인하는 합성 입력이다.
    const cases=[["미제공",undefined],["null",null],["문자열","90"],["NaN",NaN],
      ["음수",-1],["360도",360],["무한대",Infinity]];
    group.photos=cases.map(([name,value])=>{
      const photo={...template,label:`합성 방향 ${name}`};
      delete photo.viewBearingDeg;
      if(value!==undefined) photo.viewBearingDeg=value;
      return photo;
    });
    const ui=setup(t,{entry,fetcher:async()=>({ok:true,json:async()=>({groups:[group]})})});
    await Promise.all([ui.photos.ready,ui.photos.roadReady]);
    ui.motion.bearing=137;
    ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});
    for(const [index,[name]] of cases.entries()){
      if(index) ui.find('[data-photo-step="1"]').click();
      const flight=ui.flights.at(-1);
      assert.equal(ui.flights.length,index+1);
      assert.equal(Object.hasOwn(flight,"bearing"),false,`${name} 방향은 flyTo에 bearing 키를 전달하지 않는다`);
      assert.equal(ui.map.getBearing(),137,`${name} 방향을 임의의 0도로 대체하지 않는다`);
      assert.deepEqual(flight.center,group.coordinates);
      assert.deepEqual(ui.sign.layout["icon-image"],
        ["match",["get","cctv_site_id"],group.siteId,"sign-cctv-selected","sign-cctv"]);
    }
  });
}

test("다른 등록 CCTV는 즉시 새 위치를 강조하고 미등록 CCTV는 이전 이동과 강조를 해제한다",async t => {
  const ui=setup(t);
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  for(const siteId of [manifest.groups[1].siteId,"unregistered"]){
    ui.fire("m-cctv-sign",{cctv_site_id:manifest.groups[0].siteId});
    const flightsBefore=ui.flights.length, stopsBefore=ui.stops.length;
    ui.fire("m-cctv-sign",{cctv_site_id:siteId});
    const group=manifest.groups.find(item=>item.siteId===siteId);
    if(group){
      assert.equal(ui.flights.length,flightsBefore+1);
      assert.deepEqual(ui.flights.at(-1).center,group.coordinates);
      assert.deepEqual(ui.sign.layout["icon-image"],
        ["match",["get","cctv_site_id"],siteId,"sign-cctv-selected","sign-cctv"]);
      assertPhotoRoad(ui,group.photos[0]);
    } else {
      assert.equal(ui.flights.length,flightsBefore,"미등록 CCTV로 임의의 자동 이동을 만들지 않는다");
      assert.equal(ui.stops.length,stopsBefore+1,"목적 사진을 찾지 못하면 이전 자동 이동을 취소한다");
      assert.equal(ui.motion.active,null);
      assert.equal(ui.sign.layout["icon-image"],"sign-cctv");
      assertRoadFilter(ui);
    }
    assert.equal(ui.find(".cctv-site-highlight"),null);
  }
});

test("살아 있는 지도에서 사진 지원을 종료하면 자동 이동을 멈추고 선택 표지와 offset을 복원한다",async t=>{
  const ui=setup(t);
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.fire("m-cctv-sign",{cctv_site_id:manifest.groups[0].siteId});
  assert.equal(ui.flights.length,1);
  ui.photos.destroy();
  assert.equal(ui.stops.length,1);
  assert.equal(ui.motion.active,null);
  assert.equal(ui.sign.layout["icon-image"],"sign-cctv");
  assert.deepEqual(ui.sign.layout["icon-offset"],[0,0]);
  assertRoadFilter(ui);
  assert.equal(ui.find("dialog"),null);
  ui.photos.destroy();
  assert.equal(ui.stops.length,1,"종료를 반복해도 이미 정리한 사진 이동을 다시 취소하지 않는다");
});

for(const [name,canvas,panel,photo] of [
  ["데스크톱",[0,0,1280,720],[0,0,288,720],[724,230,540,474]],
  ["모바일",[0,397,390,447],[0,0,390,397],[8,8,374,354]],
]){
  test(`${name}: CCTV 설치 위치는 패널과 사진창에 가리지 않는 지도 영역으로 이동한다`,async t => {
    const ui=setup(t);
    await Promise.all([ui.photos.ready,ui.photos.roadReady]);
    layout(ui.map.getContainer(),...canvas);
    const sidebar=ui.w.document.createElement("aside");
    sidebar.id="panel";ui.w.document.body.append(sidebar);
    layout(sidebar,...panel);
    // 목록 로딩 시 만들어진 닫힌 사진창에 실제 배치를 적용한다.
    layout(ui.find("dialog"),...photo);
    ui.fire("m-cctv-sign",{cctv_site_id:manifest.groups[0].siteId});
    assert.equal(ui.flights.length,1);
    assert.equal(ui.flightViews[0].open,true,"열린 사진창을 가림 요소로 계산해야 한다");
    const offset=ui.flights[0].offset;
    const point=[canvas[0]+canvas[2]/2+offset[0],canvas[1]+canvas[3]/2+offset[1]];
    for(const obstacle of [panel,photo]){
      const [left,top,width,height]=obstacle;
      assert.ok(point[0]<left || point[0]>left+width || point[1]<top || point[1]>top+height,
        `설치 위치 ${point}가 화면 요소 ${obstacle}에 가려지면 안 된다`);
    }
    assert.ok(point[0]>canvas[0] && point[0]<canvas[0]+canvas[2]);
    assert.ok(point[1]>canvas[1] && point[1]<canvas[1]+canvas[3]);
  });
}

test("설치 좌표가 없으면 사진만 열고 촬영 GPS로 대체 이동하지 않는다",async t => {
  const data=structuredClone(manifest);
  data.groups[0].coordinates=null;
  const ui=setup(t,{fetcher:async()=>({ok:true,json:async()=>data})});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.fire("m-cctv-sign",{cctv_site_id:data.groups[0].siteId});
  assert.equal(ui.find("dialog").open,true);
  assert.equal(ui.find(".cctv-photo-locate"),null);
  assert.equal(ui.flights.length,0);
  assert.equal(ui.markers.length,0);
  assert.equal(ui.stops.length,0,"사진이 시작한 이동이 없으면 지도 조작을 취소하지 않는다");
  ui.photos.destroy();
  assert.equal(ui.stops.length,0);
});

for(const entry of ["index","demo"]){
  for(const [name,coordinates] of [["좌표 누락",null],["좌표 범위 오류",[181,91]]]){
    test(`${entry}: ${name} 사진은 자동 이동하지 않고 유효한 CCTV 사진에서만 이동을 시작한다`,async t=>{
      const data=structuredClone(manifest);
      data.groups[0].coordinates=coordinates;
      const ui=setup(t,{entry,fetcher:async()=>({ok:true,json:async()=>data})});
      await Promise.all([ui.photos.ready,ui.photos.roadReady]);
      const first=data.groups[0], next=data.groups[1];
      assert.ok(first.photos[0].captureCoordinates.every(Number.isFinite),"CCTV 설치 좌표가 잘못되어도 촬영 GPS는 있는 자료로 검사한다");
      ui.fire("m-cctv-sign",{cctv_site_id:first.siteId});
      assert.equal(ui.find(".cctv-photo-locate"),null);
      assert.equal(ui.find(".cctv-photo-site-location").textContent,"좌표 미제공");
      assert.equal(ui.flights.length,0,"촬영 GPS로 대체 이동하지 않는다");
      assert.equal(ui.stops.length,0);
      assert.equal(ui.sign.layout["icon-image"],"sign-cctv");
      assertRoadFilter(ui);
      for(let index=0;index<first.photos.length;index++) ui.find('[data-photo-step="1"]').click();
      assertGalleryPhoto(ui,{group:next,photo:next.photos[0]},first.photos.length);
      assertPhotoRoad(ui,next.photos[0]);
      assert.equal(ui.flights.length,1,"유효한 지점 사진을 선택하면 해당 CCTV로 자동 이동한다");
      assert.deepEqual(ui.flights[0].center,next.coordinates);
      assert.deepEqual(ui.sign.layout["icon-image"],
        ["match",["get","cctv_site_id"],next.siteId,"sign-cctv-selected","sign-cctv"]);
      const stopsBefore=ui.stops.length;
      ui.find('[data-photo-step="-1"]').click();
      assert.equal(ui.find(".cctv-photo-site-location").textContent,"좌표 미제공");
      assert.equal(ui.stops.length,stopsBefore+1,"좌표가 없는 사진으로 돌아가면 이전 자동 이동을 취소한다");
      assert.equal(ui.motion.active,null);
      assert.equal(ui.sign.layout["icon-image"],"sign-cctv");
      assertRoadFilter(ui);
      assert.equal(ui.flights.length,1,"이전 유효한 좌표나 촬영 GPS를 재사용하지 않는다");
    });
  }
}

test("반대 방향의 실제 장동로43번길 사진은 같은 후보 구간을 강조하고 원본 형상·숨김을 보존한다",async t=>{
  const ui=setup(t),before=JSON.stringify(segments);
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  const [first,second]=gallery;
  assert.equal(roadByPhoto.get(first.photo.url),roadByPhoto.get(second.photo.url));
  for(const layer of ui.roadLayers.values()) layer.layout.visibility="none";
  ui.fire("m-cctv-sign",{cctv_site_id:first.group.siteId});
  assertPhotoRoad(ui,first.photo);
  const firstFilter=structuredClone([...ui.roadLayers.values()].map(layer=>layer.filter));
  ui.find('[data-photo-step="1"]').click();
  assertPhotoRoad(ui,second.photo);
  assert.deepEqual([...ui.roadLayers.values()].map(layer=>layer.filter),firstFilter,
    "같은 후보 구간을 임의로 촬영 방향에 따라 잘라 나누지 않는다");
  assert.deepEqual(ui.flights.map(flight=>flight.bearing),[0,180]);
  for(const layer of ui.roadLayers.values()) assert.equal(layer.layout.visibility,"none");
  assert.equal(S.DATA.segRaw,segments);
  assert.equal(JSON.stringify(segments),before,"발행 도로의 형상·판정·속성을 수정하지 않는다");
});

for(const [name,roadFetcher] of [
  ["HTTP 실패",async()=>({ok:false,status:404})],
  ["네트워크 실패",async()=>{throw new Error("도로 목록 연결 실패");}],
  ["형식 오류",async()=>({ok:true,json:async()=>({schema:"unknown",associations:[]})})],
]){
  test(`선택적 도로 목록 ${name}에도 사진과 CCTV 자동 이동은 계속된다`,async t=>{
    const ui=setup(t,{roadFetcher});
    await Promise.all([ui.photos.ready,ui.photos.roadReady]);
    ui.fire("m-cctv-sign",{cctv_site_id:gallery[0].group.siteId});
    assertGalleryPhoto(ui,gallery[0],0);
    assert.equal(ui.flights.length,1);
    assertRoadFilter(ui);
    assert.equal(ui.find(".cctv-photo-road").dataset.roadStatus,"error");
    assert.equal(ui.find(".cctv-photo-road").textContent,"도로 연결 정보를 불러오지 못했습니다");
    const select=ui.find('select[aria-label="사진 선택"]');
    select.value="2";select.dispatchEvent(new ui.w.Event("change",{bubbles:true}));
    assertGalleryPhoto(ui,gallery[2],2);
    assert.deepEqual(ui.flights.at(-1).center,gallery[2].group.coordinates);
    assert.equal(ui.flights.length,2);
    assertRoadFilter(ui);
    assert.equal(ui.warnings.length,1,"선택적 도로 실패만 기록하며 사진 실패로 바꾸지 않는다");
    assert.equal(ui.requests.length,2,"서버 분석이나 대체 자료를 추가 요청하지 않는다");
  });
}

test("늦은 도로 목록은 즉시 열린 사진을 막지 않고 현재 사진의 도로만 추가 이동 없이 갱신한다",{timeout:5000},async t=>{
  let resolve;
  const ui=setup(t,{roadFetcher:()=>new Promise(done=>{resolve=done;})});
  await ui.photos.ready;
  ui.fire("m-cctv-sign",{cctv_site_id:gallery[0].group.siteId});
  assertGalleryPhoto(ui,gallery[0],0);
  assert.equal(ui.flights.length,1,"선택적 목록이 오기 전에 사진과 자동 이동이 동작한다");
  assert.equal(ui.find(".cctv-photo-road").dataset.roadStatus,"loading");
  assertRoadFilter(ui);
  const index=4,select=ui.find('select[aria-label="사진 선택"]');
  select.value=String(index);select.dispatchEvent(new ui.w.Event("change",{bubbles:true}));
  assertGalleryPhoto(ui,gallery[index],index);
  const flightCount=ui.flights.length,changesBefore=ui.filterChanges.length;
  resolve({ok:true,json:async()=>roadManifest});
  await ui.photos.roadReady;
  assertPhotoRoad(ui,gallery[index].photo);
  assert.equal(ui.flights.length,flightCount,"도로 목록 도착은 카메라를 다시 움직이지 않는다");
  assert.ok(ui.filterChanges.slice(changesBefore).every(change=>change.filter[2]===roadByPhoto.get(gallery[index].photo.url)),
    "목록 도착 당시의 현재 사진만 적용하며 먼저 열었던 사진을 재강조하지 않는다");
});

for(const action of ["close","remove"]){
  test(`사진 ${action} 후 늦은 도로 목록은 강조·이동·사진창을 되살리지 않는다`,{timeout:5000},async t=>{
    let resolve;
    const ui=setup(t,{roadFetcher:()=>new Promise(done=>{resolve=done;})});
    await ui.photos.ready;
    ui.fire("m-cctv-sign",{cctv_site_id:gallery[0].group.siteId});
    if(action==="close") ui.find(".cctv-photo-close").click();
    else {
      ui.map.getLayer=()=>{throw new Error("제거된 스타일을 늦은 도로 응답이 조회하면 안 된다");};
      ui.remove();
    }
    const flights=ui.flights.length,changes=ui.filterChanges.length;
    resolve({ok:true,json:async()=>roadManifest});
    await ui.photos.roadReady;
    assert.equal(ui.flights.length,flights);
    assert.equal(ui.motion.active,null);
    assertRoadFilter(ui);
    if(action==="close") assert.equal(ui.find("dialog").open,false);
    else {
      assert.equal(ui.find("dialog"),null);
      assert.equal(ui.filterChanges.length,changes,"지도 제거 뒤에는 필터를 쓰지 않는다");
      assert.equal(ui.requests[1].options.signal.aborted,true);
      assert.equal(ui.handlers.get("load:").size,0);
    }
    assert.ok(ui.filterChanges.slice(changes).every(change=>change.filter[2]===""));
    assert.equal(ui.warnings.length,0);
  });
}

for(const [name,change] of [
  ["모호한 중복 후보",data=>{
    const original=data.associations[0];
    data.associations.push({...original,road_id:data.associations[1].road_id},{...original});
  }],
  ["발행 도로에 없는 ID",data=>{data.associations[0].road_id="missing-seg-uid";}],
  ["현재 사진의 연결 누락",data=>{data.associations.shift();}],
]){
  test(`${name}는 임의 구간을 강조하지 않고 다른 사진의 유효한 연결은 유지한다`,async t=>{
    const links=structuredClone(roadManifest);change(links);
    const ui=setup(t,{roadFetcher:async()=>({ok:true,json:async()=>links})});
    await Promise.all([ui.photos.ready,ui.photos.roadReady]);
    const affected=gallery.find(item=>item.photo.url===roadManifest.associations[0].photo_url);
    // 첫 사진이 아닌 연결 실패도 선택 목록으로 정확히 조회한다.
    ui.fire("m-cctv-sign",{cctv_site_id:affected.group.siteId});
    const index=gallery.indexOf(affected),select=ui.find('select[aria-label="사진 선택"]');
    select.value=String(index);select.dispatchEvent(new ui.w.Event("change",{bubbles:true}));
    assertGalleryPhoto(ui,affected,index);
    assertRoadFilter(ui);
    assert.equal(ui.find(".cctv-photo-road").dataset.roadStatus,"unavailable");
    assert.equal(ui.find(".cctv-photo-road").textContent,"연결 도로 정보 없음");
    assert.deepEqual(ui.flights.at(-1).center,affected.group.coordinates);
    ui.fire("m-cctv-sign",{cctv_site_id:gallery[0].group.siteId});
    assertPhotoRoad(ui,gallery[0].photo);
    assert.equal(ui.warnings.length,0,"개별 연결 결측을 전체 목록 로딩 실패로 취급하지 않는다");
  });
}


test("짧은 연결 골목은 더 가까이 보여 주되 최대 줌과 사용자의 기존 확대를 지킨다",async t=>{
  const ui=setup(t);
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  const group=manifest.groups[1], selectPhoto=index=>{
    const select=ui.find("select");
    select.value=String(index);
    select.dispatchEvent(new ui.w.Event("change"));
  };
  ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});
  assert.equal(ui.flights.at(-1).zoom,18,"긴 백서로 구간은 기존 최소 줌을 유지한다");
  selectPhoto(5);
  assert.equal(ui.flights.at(-1).zoom,20,"15.5m 진입 골목이 CCTV 아이콘 아래에 묻히지 않게 확대한다");
  assert.deepEqual(ui.flights.at(-1).center,group.coordinates);
  assert.equal(ui.flights.at(-1).bearing,group.photos[3].viewBearingDeg);
  ui.map.getMaxZoom=()=>19;
  selectPhoto(6);
  assert.equal(ui.flights.at(-1).zoom,19,"가까이 볼 때도 지도의 최대 줌을 넘지 않는다");
  ui.map.getMaxZoom=()=>22;
  ui.map.getZoom=()=>21;
  selectPhoto(5);
  assert.equal(ui.flights.at(-1).zoom,21,"이미 더 확대한 지도는 축소하지 않는다");
});
