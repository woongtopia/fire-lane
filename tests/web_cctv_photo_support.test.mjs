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
const cctvs = JSON.parse(read("data/cctv.geojson"));
// 팀 추가 지점(§448)에도 등록 사진이 있어 real·로컬 사진 모드처럼 대장과 합쳐 쓴다(§458).
cctvs.features.push(...JSON.parse(read("real-cctv-sites.geojson")).features);
const siteWithoutPhotos = cctvs.features.find(feature =>
  !manifest.groups.some(group => group.siteId === feature.properties.cctv_site_id));
const roadByPhoto = new Map(roadManifest.associations.map(link=>[link.photo_url,link.road_id]));
globalThis.CONFIG = vm.runInNewContext(read("config.js")+"\nCONFIG;");
const {S} = await import("../web/js/state.js");
const {bindMarkerPopups} = await import("../web/js/layers/markers.js");
const {setDispatchScope} = await import("../web/js/layers/dispatch-scope.js");
const {createCctvPhotoSupport} = await import("../web/js/ui/cctv-photo-support.js");
const {createCaptureResults} = await import("../web/js/ui/capture-results.js");
const {createRoutePhotos} = await import("../web/js/ui/route-photos.js");
const {createPhotoReview} = await import("../web/js/demo/photo-review.js");
const {createManualJudgments} = await import("../web/js/demo/manual-judgments.js");
const {setOrthoValidation} = await import("../web/js/ui/ortho-validation.js");
const {readSession,saveSession} = await import("../web/js/api-client.js");
const {createLocalCctvPhotoApi} = await import("../web/js/ui/cctv-photo-local.js");
const {createCctvPhotoAccess} = await import("../web/js/ui/cctv-photo-access.js");
const {createRouteReview} = await import("../web/js/ui/route-review.js");
const {widthEdgePolicy,widthOriginalText,widthPassabilityText} = await import("../web/js/road-assessment/width-policy.js");

function setup(t,{entry="index",fetcher=async () => ({ok:true,json:async () => manifest}),
  roadFetcher=async () => ({ok:true,json:async () => roadManifest}),supportOptions={},matchMedia}={}){
  const dom = new JSDOM('<!doctype html><button id="map">지도</button>',{
    url:`https://example.github.io/fire-lane/dev/${entry}.html`,
  });
  const previous = {document:globalThis.document,fetch:globalThis.fetch,
    maplibregl:globalThis.maplibregl,map:S.map,od:S.od,data:S.DATA,orthoValidation:S.orthoValidation,warn:console.warn};
  const requests = [], popups = [], warnings = [], handlers = new Map(), flights = [], markers = [];
  const stops = [], flightViews = [], motion = {active:null,bearing:45,pitch:35};
  globalThis.document = dom.window.document;
  if(matchMedia)dom.window.matchMedia=matchMedia;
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
  const nearbyLayers=new Map(["cctv-nearby-road-halo","cctv-nearby-road-line"].map(id=>[id,{
    id,type:"line",source:"cctv-nearby-road",layout:{visibility:"visible"},
  }]));
  const nearbyChanges=[],nearbySource={data:{type:"FeatureCollection",features:[]},
    setData(collection){this.data=structuredClone(collection);nearbyChanges.push(this.data);}};
  const filterChanges=[];
  const map = {
    getLayer:id=>id===sign.id?sign:roadLayers.get(id)||nearbyLayers.get(id),
    getSource:id=>id==="cctv-nearby-road" ? nearbySource : undefined,
    setFilter(id,filter){map.getLayer(id).filter=filter;filterChanges.push({id,filter:structuredClone(filter)});},
    hasImage:id=>["sign-cctv","sign-cctv-selected"].includes(id) || id.startsWith("sign-cctv-needs-review"),
    getLayoutProperty:(id,key)=>map.getLayer(id)?.layout[key],
    setLayoutProperty:(id,key,value)=>{map.getLayer(id).layout[key]=value;},
    getContainer:() => dom.window.document.querySelector("#map"),
    getZoom:() => 16,
    getMinZoom:() => 0,
    getMaxZoom:() => 22,
    getBearing:() => motion.bearing,
    getPitch:() => motion.pitch,
    flyTo(options){
      flights.push(options);
      motion.active=options;
      if(Object.hasOwn(options,"bearing")) motion.bearing=options.bearing;
      if(Object.hasOwn(options,"pitch")) motion.pitch=options.pitch;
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
  S.DATA = {...previous.data,segRaw:segments,cctv:cctvs};
  const photos = createCctvPhotoSupport(supportOptions);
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
    stops,flightViews,motion,roadLayers,filterChanges,nearbySource,nearbyLayers,nearbyChanges,w:dom.window};
}

test("이번 신고의 재확인 방향은 지도에 표시하고 철회·신고 종료 때 강조를 해제한다",async t=>{
  const updates=new Set(),motion=new EventTarget();
  motion.matches=false;
  let rows=[];
  const review={pendingRechecks:()=>rows,subscribe:fn=>{updates.add(fn);return ()=>updates.delete(fn);}};
  const ui=setup(t,{supportOptions:{review},matchMedia:()=>motion});
  await ui.photos.ready;
  setDispatchScope(gallery[0].group.coordinates);
  t.after(()=>setDispatchScope(null));
  const notify=()=>updates.forEach(fn=>fn()),icon=()=>ui.sign.layout["icon-image"];
  const site=gallery[0].group.siteId,row={camera_id:site,direction_id:"north",status:"active"};
  rows=[row];notify();
  assert.equal(icon(),"sign-cctv");
  rows=[{...row,status:"needs_review"},{camera_id:"unconfirmed",status:"needs_review"}];notify();
  assert.ok(icon().flat(Infinity).includes(site));
  assert.ok(icon().flat(Infinity).includes("sign-cctv-needs-review"));
  assert.ok(!icon().flat(Infinity).includes("sign-cctv-needs-review-still"),"재확인 요청만 깜빡인다");
  motion.matches=true;motion.dispatchEvent(new Event("change"));
  assert.ok(icon().flat(Infinity).includes("sign-cctv-needs-review-still"),"동작 줄이기 설정은 빨강을 고정한다");
  rows=[{...row,status:"revoked"}];notify();
  assert.equal(icon(),"sign-cctv");
  rows=[{...row,status:"needs_review"}];notify();
  setDispatchScope(null);ui.photos.syncReviewSigns();
  assert.equal(icon(),"sign-cctv");
});

test("경로와 별도로 사진의 불가·주의 근거만 마커에 표시하고 누르면 해당 방향 사진이 열린다",async t=>{
  const site=manifest.groups[1],picture=site.photos[1],road=roadByPhoto.get(picture.url);
  const states=new Map(),changedRoads=new Set();
  const ui=setup(t,{supportOptions:{review:{getRoadState:id=>states.get(id),changedRoads:()=>[...changedRoads]}}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  setDispatchScope(site.coordinates);
  t.after(()=>setDispatchScope(null));
  const names=()=>{
    ui.photos.syncReviewSigns();
    const icon=ui.sign.layout["icon-image"];
    return Array.isArray(icon) ? icon.flat(Infinity).filter(name=>String(name).startsWith("sign-cctv-needs-review")) : [];
  };
  const marker=()=>names().length>0;
  // 사진을 연 뒤에는 선택 테두리 그림(-selected)도 함께 쓰이므로 깜빡임 여부만 본다.
  const blinking=()=>names().some(name=>!name.includes("-still"));
  for(const verdict of ["blocked","needs_cv"]){
    states.set(road,{originalSource:"photo",originalVerdict:verdict});
    assert.deepEqual(names(),["sign-cctv-needs-review-still"],`${verdict}: 처음부터 불가인 CCTV는 고정 그림을 쓴다`);
  }
  ui.fire("m-cctv-sign",{cctv_site_id:site.siteId});
  assertGalleryPhoto(ui,{group:site,photo:picture});
  states.set(road,{originalSource:"shared",originalVerdict:"blocked",record:{decision:"passable"}});
  assert.equal(marker(),false,"관제자가 통과를 확인하면 같은 도로의 경고가 해제된다");
  for(const state of [{originalSource:"gis",originalVerdict:"blocked"},{originalSource:"photo",originalVerdict:"unknown"},{}]){
    states.set(road,state);assert.equal(marker(),false);
  }
  states.set(road,{originalSource:"shared",originalVerdict:"clear",record:{decision:"impassable"}});
  assert.deepEqual([marker(),blinking()],[true,false],"유효한 관제자 불가도 깜빡이지 않는다");
  changedRoads.add(road);
  assert.equal(blinking(),true,"이 탭의 프레임 정책이 변화 지속을 확인한 도로는 깜빡인다");
  states.set(road,{originalSource:"photo",originalVerdict:"clear"});
  assert.equal(blinking(),true);
  changedRoads.clear();
  assert.equal(marker(),false);
  states.set(road,{originalSource:"shared",originalVerdict:"clear",record:{decision:"impassable"}});
  assert.equal(marker(),true);
  setDispatchScope([125,34]);
  assert.equal(marker(),false,"다른 출동 범위에는 이전 CCTV를 표시하지 않는다");
});

test("확정 전에는 위험을 본 CCTV만 고정 빨강, 관제자의 재확인 때만 깜빡인다",async t=>{
  const site=gallery[0].group;
  const observation={camera_id:site.siteId,direction_id:"west",road_segment_id:"road-a",
    photo_id:"photo-a",photo_version:1,ai_color:"red"};
  const evidence={vehicle_profile_id:"team",confirmed_roads:[{road_segment_id:"road-a",color:"green"}],
    direction_observations:[observation],judgments:[]};
  const ui=setup(t,{supportOptions:{review:{getRoadState:()=>({originalVerdict:"blocked",originalSource:"shared"})},
    getIncidentEvidence:()=>evidence}});
  await ui.photos.ready;
  setDispatchScope(site.coordinates);t.after(()=>setDispatchScope(null));
  function symbols(){
    ui.photos.syncReviewSigns();
    return [ui.sign.layout["icon-image"]].flat(Infinity);
  }
  assert.ok(symbols().includes("sign-cctv-needs-review-still"),"도로가 가능으로 유지돼도 사진 경고를 표시");
  observation.ai_color="green";
  assert.deepEqual(symbols(),["sign-cctv"],"도로 공용 게시색을 아이콘에 쓰지 않음");
  observation.ai_color="yellow";
  evidence.judgments=[{road_segment_id:"road-a",vehicle_profile_id:"team",camera_id:site.siteId,
    status:"active",decision:"passable"}];
  assert.deepEqual(symbols(),["sign-cctv"]);
  evidence.judgments[0].status="needs_review";
  assert.ok(symbols().includes("sign-cctv-needs-review"));
  evidence.judgments=[];observation.camera_id="outside";
  assert.deepEqual(symbols(),["sign-cctv"],"같은 도로여도 다른 CCTV의 관측을 보이지 않음");
});

test("새 경로에 현재 사진이 없는 CCTV도 같은 신고의 검증된 촬영 근거가 있으면 지도에 남는다",async t=>{
  const site=manifest.groups[1],road=roadByPhoto.get(site.photos[1].url);
  const review={getRoadState:id=>id===road ? {originalSource:"shared",originalVerdict:"blocked"} : null};
  const ui=setup(t,{supportOptions:{review,getCaptureCameraRoads:contextId=>
    contextId==="first" ? [{siteId:site.siteId,roadId:road}] : []}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  setDispatchScope(site.coordinates);
  t.after(()=>setDispatchScope(null));
  ui.photos.setCaptureScope({contextId:"first",requestId:"next-round"});
  assert.ok(ui.sign.layout["icon-image"].flat(Infinity).includes(site.siteId));
  assert.equal(ui.photos.getCatalog().groups.flatMap(group=>group.photos).length,0);
  ui.photos.setCaptureScope({contextId:"other",requestId:"new-incident"});
  assert.equal(ui.sign.layout["icon-image"],"sign-cctv");
});

// 경로 모듈이 이미 잘라 전달한 부분선의 전달·정리만 검사하는 합성 자료다.
function coverageFor(siteId=siteWithoutPhotos.properties.cctv_site_id){
  const [lon,lat]=cctvs.features.find(feature=>feature.properties.cctv_site_id===siteId).geometry.coordinates;
  return {siteId,collection:{type:"FeatureCollection",features:[{type:"Feature",properties:{seg_uid:"route-piece"},
    geometry:{type:"LineString",coordinates:[[lon-.00005,lat],[lon+.00005,lat]]}}]}};
}

function assertNearbyRoad(ui,collection={type:"FeatureCollection",features:[]},message){
  assert.deepEqual(ui.nearbySource.data,collection,message);
}

// 사진에 연결된 도로가 있으면 다른 도로의 근접 부분선은 남기지 않는다. 그 도로의 촬영 방향 쪽 부분선만 있을 수 있다.
function assertOnlyPhotoRoad(ui,photo){
  const roadId=roadByPhoto.get(photo.url);
  assert.ok(ui.nearbySource.data.features.every(feature=>feature.properties.seg_uid===roadId),
    "사진 도로가 아닌 근접 부분선을 함께 칠하지 않는다");
}

function layout(element,left,top,width,height){
  element.getBoundingClientRect=()=>({left,top,width,height,right:left+width,bottom:top+height});
}

// 지도 마커로 연 사진창은 그 CCTV의 사진만 넘긴다(#409). 장수·선택 목록도 그 CCTV 기준이다.
function assertGalleryPhoto(ui,{group,photo}){
  const index=group.photos.indexOf(photo);
  assert.ok(index>=0,"현재 CCTV에 속한 사진이어야 한다");
  const coordinates = value=>`${value[1].toFixed(6)}, ${value[0].toFixed(6)}`;
  assert.equal(ui.find("dialog").open,true);
  assert.equal(ui.find(".cctv-photo-image").src,new URL(photo.url,ui.w.location.href).href);
  assert.equal(ui.find(".cctv-photo-site").textContent,group.label);
  assert.equal(ui.find(".cctv-photo-direction").textContent,photo.label);
  assert.equal(ui.find(".cctv-photo-captured").textContent,photo.capturedAt ?? "미확인");
  assert.equal(ui.find(".cctv-photo-site-address").textContent,group.address || "주소 미제공");
  assert.equal(ui.find(".cctv-photo-site-location").textContent,coordinates(group.coordinates));
  assert.equal(ui.find(".cctv-photo-capture-location").textContent,coordinates(photo.captureCoordinates));
  assert.equal(ui.find(".cctv-photo-count").textContent,`사진 ${index+1} / ${group.photos.length}`);
  assert.equal(ui.find(".cctv-photo-locate"),null,"사진의 CCTV를 자동으로 보여 주므로 별도 위치 버튼은 없다");
  assert.equal(ui.find('[data-photo-action="previous"],[data-photo-action="next"]'),null,"사진 아래의 중복 이전·다음 버튼은 없다");
  const select=ui.find('select[aria-label="사진 선택"]');
  assert.ok(select,"지점과 촬영 방향을 함께 고르는 사진 선택 도구를 제공한다");
  assert.equal(select.options.length,group.photos.length);
  assert.equal(select.value,String(index));
}

/* 촬영 방향을 아는 사진은 연결 도로에서 그 방향 쪽 부분선만 근접 도로 원천에 그린다.
   방향을 모르면 종전처럼 seg 원천의 구간 전체를 필터로 표시한다. */
function assertRoadFilter(ui,roadId=""){
  const parts=ui.nearbySource.data.features;
  const directed=Boolean(roadId) && parts.length>0 && parts.every(feature=>feature.properties.seg_uid===roadId)
    && [...ui.roadLayers.values()].every(layer=>layer.filter[2]==="");
  if(directed)return;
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

function assertCoverageAroundSite(ui,siteId){
  const source=cctvs.features.find(feature=>feature.properties.cctv_site_id===siteId);
  const [lon,lat]=source.geometry.coordinates,collection=ui.nearbySource.data;
  assert.ok(collection.features.length>0,"등록 CCTV 주변의 실제 도로 부분선이 있어야 한다");
  for(const feature of collection.features){
    assert.ok(segments.some(road=>road.properties.seg_uid===feature.properties.seg_uid));
    for(const [x,y] of feature.geometry.coordinates){
      const distance=Math.hypot((x-lon)*111320*Math.cos(lat*Math.PI/180),(y-lat)*111320);
      assert.ok(distance<=25.000001,`설치 좌표에서 25m를 벗어난 강조 좌표: ${distance}`);
    }
  }
}

test("위치 이동 모드는 사진·목록·사진 없는 지도 마커를 실제 CCTV로 이동하며 현재 방향과 기울기를 유지한다",async t=>{
  const ui=setup(t,{supportOptions:{autoFocus:true,focusMode:"location",
    getNearbyRoads:()=>({features:S.DATA.segRaw,radiusM:25})}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  assert.equal(ui.photos.movesMapOnSelection,true);
  ui.motion.bearing=137;ui.motion.pitch=42;
  const [first,second]=manifest.groups;
  const noPhotoIds=["CCTV-3af3ecf7ca345bc686b8907b7427afbd","CCTV-62d16493b89a59018d15ca4e26ff02f0"];
  const actions=[
    ["사진 있는 지도 마커",first.siteId,()=>ui.fire("m-cctv-sign",{cctv_site_id:first.siteId})],
    ["반대 방향 사진",first.siteId,()=>ui.find('[data-photo-step="1"]').click()],
    ["목록에서 사진 열기",second.siteId,()=>ui.photos.openSite(second.siteId,{photoUrls:[second.photos[0].url]})],
    ["목록의 사진 없는 CCTV",noPhotoIds[0],()=>ui.photos.locateSite(noPhotoIds[0])],
    ["사진 없는 직접 지도 마커",noPhotoIds[1],()=>ui.fire("m-cctv-sign",{cctv_site_id:noPhotoIds[1]})],
    ["같은 지도 마커 반복",noPhotoIds[1],()=>ui.fire("m-cctv-sign",{cctv_site_id:noPhotoIds[1]})],
  ];
  for(const [name,siteId,act] of actions){
    const count=ui.flights.length;
    act();
    const source=cctvs.features.find(feature=>feature.properties.cctv_site_id===siteId),flight=ui.flights.at(-1);
    assert.equal(ui.flights.length,count+1,`${name}: 설치 위치로 한 번 이동한다`);
    assert.deepEqual(flight.center,source.geometry.coordinates,`${name}: 실제 설치 좌표를 사용한다`);
    assert.equal(Object.hasOwn(flight,"bearing"),false,`${name}: 사진 방향으로 회전하지 않는다`);
    assert.equal(Object.hasOwn(flight,"pitch"),false,`${name}: 기울기를 덮어쓰지 않는다`);
    assert.equal(ui.map.getBearing(),137);
    assert.equal(ui.map.getPitch(),42);
    assert.equal(ui.photos.getSelectedSiteId(),siteId);
    assert.equal(flight.duration,650);
    assert.ok(Number.isFinite(flight.zoom));
    assert.ok(Array.isArray(flight.offset));
  }
  assertCoverageAroundSite(ui,noPhotoIds[1]);
  assert.equal(ui.popups.length,2,"사진 없는 직접 마커의 시설 팝업도 유지한다");
});

test("위치 이동 모드도 정합 검증 중에는 사진·목록·사진 없는 마커로 카메라를 움직이지 않는다",async t=>{
  const ui=setup(t,{supportOptions:{autoFocus:true,focusMode:"location",
    getNearbyRoads:()=>({features:S.DATA.segRaw,radiusM:25})}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  const userMotion={center:[126.9,35.1],bearing:21,pitch:0};
  ui.motion.active=userMotion;ui.motion.bearing=21;ui.motion.pitch=0;S.orthoValidation=true;
  const group=manifest.groups[0],noPhotoId="CCTV-3af3ecf7ca345bc686b8907b7427afbd";
  ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});
  ui.find('[data-photo-step="1"]').click();
  ui.fire("m-cctv-sign",{cctv_site_id:noPhotoId});
  ui.photos.locateSite(noPhotoId);
  assertCoverageAroundSite(ui,noPhotoId);
  ui.photos.closeScopedPhotos();
  assertNearbyRoad(ui);
  assert.equal(ui.flights.length,0);
  assert.equal(ui.stops.length,0);
  assert.equal(ui.motion.active,userMotion);
  assert.equal(ui.map.getBearing(),21);
  assert.equal(ui.map.getPitch(),0);
});

test("기본 데모 모드는 사진의 북·남 방향 회전을 유지하고 사진 없는 직접 마커는 추가 이동하지 않는다",async t=>{
  const ui=setup(t,{entry:"demo"});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  const group=manifest.groups[0];
  ui.motion.bearing=137;ui.motion.pitch=42;
  ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});
  ui.find('[data-photo-step="1"]').click();
  assert.deepEqual(ui.flights.map(flight=>flight.bearing),[0,180]);
  assert.equal(ui.map.getBearing(),180);
  assert.equal(ui.map.getPitch(),42);
  const count=ui.flights.length;
  ui.fire("m-cctv-sign",{cctv_site_id:siteWithoutPhotos.properties.cctv_site_id});
  assert.equal(ui.flights.length,count);
  assert.equal(ui.photos.getSelectedSiteId(),siteWithoutPhotos.properties.cctv_site_id);
});

test("자동 이동 해제 상태는 경로 없이 사진 없는 CCTV 주변을 표시하고 반복·다른 선택에도 카메라를 보존한다",async t=>{
  const ui=setup(t,{supportOptions:{autoFocus:false,getNearbyRoads:()=>({features:S.DATA.segRaw,radiusM:25})}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  assert.equal(ui.photos.movesMapOnSelection,false);
  const siteIds=["CCTV-3af3ecf7ca345bc686b8907b7427afbd","CCTV-62d16493b89a59018d15ca4e26ff02f0"];
  const userMotion={center:[126.9,35.2],zoom:16,pitch:41,bearing:137};
  ui.motion.active=userMotion;ui.motion.bearing=userMotion.bearing;
  for(const method of ["jumpTo","easeTo","setCenter","setZoom","setBearing","setPitch"])
    ui.map[method]=()=>assert.fail(`자동 이동을 끄면 ${method}을 호출하지 않는다`);
  const changes=[];
  ui.photos.subscribeSelection(siteId=>changes.push(siteId));
  let firstCoverage;
  for(const [index,siteId] of [siteIds[0],siteIds[0],siteIds[1]].entries()){
    ui.fire("m-cctv-sign",{cctv_site_id:siteId});
    assert.equal(ui.photos.getSelectedSiteId(),siteId);
    assertCoverageAroundSite(ui,siteId);
    assertRoadFilter(ui);
    if(index===0) firstCoverage=structuredClone(ui.nearbySource.data);
    if(index===1) assert.deepEqual(ui.nearbySource.data,firstCoverage);
    if(index===2) assert.notDeepEqual(ui.nearbySource.data,firstCoverage);
    assert.equal(ui.motion.active,userMotion);
    assert.equal(ui.motion.bearing,137);
  }
  assert.deepEqual(changes,[siteIds[0],null,siteIds[1]],"같은 ID 반복은 선택 알림을 늘리지 않는다");
  assert.equal(ui.popups.length,3,"사진 없는 시설 팝업은 유지한다");
  assert.equal(ui.find("dialog").open,false);
  ui.fire("m-cctv-sign",{cctv_site_id:"missing-installation"});
  assertNearbyRoad(ui);
  assert.equal(ui.photos.getSelectedSiteId(),null);
  assert.equal(ui.motion.active,userMotion);
  assert.equal(ui.flights.length,0);
  assert.equal(ui.stops.length,0);
});

test("자동 이동 없이 사진을 넘겨도 검수 도로를 우선하고 연결 없는 사진은 실제 설치 좌표의 주변 도로를 표시한다",async t=>{
  const data=structuredClone(manifest),group=data.groups[0],links=structuredClone(roadManifest);
  group.coordinates=[group.coordinates[0]+.01,group.coordinates[1]+.01];
  links.associations=links.associations.filter(link=>link.photo_url!==group.photos[1].url);
  const ui=setup(t,{fetcher:async()=>({ok:true,json:async()=>data}),
    roadFetcher:async()=>({ok:true,json:async()=>links}),
    supportOptions:{autoFocus:false,getNearbyRoads:()=>({features:S.DATA.segRaw,radiusM:25})}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  const userMotion={bearing:123,pitch:37};ui.motion.active=userMotion;ui.motion.bearing=123;
  ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});
  assertPhotoRoad(ui,group.photos[0]);
  assertOnlyPhotoRoad(ui,group.photos[0]);
  ui.find('[data-photo-step="1"]').click();
  assert.equal(ui.photos.getSelectedSiteId(),group.siteId);
  assertRoadFilter(ui);
  assertCoverageAroundSite(ui,group.siteId);
  assert.equal(ui.find(".cctv-photo-road").dataset.roadStatus,"unavailable");
  ui.find('[data-photo-step="-1"]').click();
  assertPhotoRoad(ui,group.photos[0]);
  assertOnlyPhotoRoad(ui,group.photos[0]);
  ui.find('[data-photo-step="1"]').click();
  ui.find('[data-photo-step="1"]').click();
  assert.equal(ui.photos.getSelectedSiteId(),data.groups[1].siteId,"마지막 사진의 다음은 사진이 있는 이웃 CCTV로 이어진다(DECISIONS §447)");
  assertPhotoRoad(ui,data.groups[1].photos[0]);
  ui.fire("m-cctv-sign",{cctv_site_id:data.groups[1].siteId});
  assert.equal(ui.photos.getSelectedSiteId(),data.groups[1].siteId);
  assertPhotoRoad(ui,data.groups[1].photos[0]);
  ui.find(".cctv-photo-close").click();
  assert.equal(ui.photos.getSelectedSiteId(),null);
  assertNearbyRoad(ui);
  assertRoadFilter(ui);
  assert.equal(ui.motion.active,userMotion);
  assert.equal(ui.motion.bearing,123);
  assert.equal(ui.flights.length,0);
  assert.equal(ui.stops.length,0);
});

test("검수 사진 도로 다음에는 일치하는 선택 경로 범위를 우선하고 그 범위가 없을 때만 전체 도로를 쓴다",async t=>{
  let nearbyQueries=0;
  const ui=setup(t,{supportOptions:{autoFocus:false,getNearbyRoads:()=>{
    nearbyQueries++;return {features:S.DATA.segRaw,radiusM:25};
  }}}),group=manifest.groups[0],coverage=coverageFor(group.siteId);
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.photos.openSite(group.siteId);
  ui.photos.setNearbyRoadCoverage(coverage);
  assertPhotoRoad(ui,group.photos[0]);
  assertOnlyPhotoRoad(ui,group.photos[0]);
  assert.equal(nearbyQueries,0,"검수된 사진 도로가 있으면 전체 도로 범위를 계산하지 않는다");
  ui.photos.locateSite(group.siteId);
  assertCoverageAroundSite(ui,group.siteId);
  ui.photos.setNearbyRoadCoverage(coverage);
  assertNearbyRoad(ui,coverage.collection);
  const queries=nearbyQueries;
  ui.photos.setNearbyRoadCoverage({siteId:group.siteId,collection:{type:"FeatureCollection",features:[]}});
  assertNearbyRoad(ui);
  assert.equal(nearbyQueries,queries,"선택 경로의 빈 범위도 전체 도로로 임의 확대하지 않는다");
  ui.photos.setNearbyRoadCoverage(coverageFor());
  assertCoverageAroundSite(ui,group.siteId);
  assert.ok(nearbyQueries>queries,"다른 CCTV의 경로 범위는 쓰지 않는다");
  ui.photos.closeScopedPhotos();
  assertNearbyRoad(ui);
  assert.equal(ui.stops.length,0);
});

test("전체 도로 fallback은 설치 자료가 없거나 무효이면 사진 좌표로 대신 계산하지 않는다",async t=>{
  let queries=0;
  const ui=setup(t,{roadFetcher:async()=>({ok:true,json:async()=>({...roadManifest,associations:[]})}),
    supportOptions:{autoFocus:false,getNearbyRoads:()=>{queries++;return {features:segments,radiusM:25};}}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  const group=manifest.groups[0];
  for(const geometry of [null,{type:"Point",coordinates:[181,91]},
    {type:"LineString",coordinates:[[126.9,35.1],[126.91,35.11]]}]){
    S.DATA.cctv={type:"FeatureCollection",features:[{properties:{cctv_site_id:group.siteId},geometry}]};
    ui.photos.openSite(group.siteId);
    assert.equal(ui.find("dialog").open,true,"기존 사진 보기는 유지한다");
    assertNearbyRoad(ui);
    assertRoadFilter(ui);
  }
  assert.equal(queries,0,"카탈로그의 설치 좌표를 실제 시설 좌표로 대체하지 않는다");
  assert.equal(ui.flights.length,0);
  assert.equal(ui.stops.length,0);
});

for(const action of ["invalid","destroy","remove"]){
  test(`자동 이동 해제 상태의 ${action}은 전체 도로 fallback을 정리하고 사용자의 이동을 중단하지 않는다`,async t=>{
    const ui=setup(t,{supportOptions:{autoFocus:false,getNearbyRoads:()=>({features:segments,radiusM:25})}});
    await Promise.all([ui.photos.ready,ui.photos.roadReady]);
    const siteId="CCTV-3af3ecf7ca345bc686b8907b7427afbd",userMotion={zoom:18,bearing:75};
    ui.motion.active=userMotion;
    ui.fire("m-cctv-sign",{cctv_site_id:siteId});
    assertCoverageAroundSite(ui,siteId);
    const writes=ui.nearbyChanges.length;
    if(action==="invalid") ui.photos.locateSite("missing-installation");
    else if(action==="destroy") ui.photos.destroy();
    else {
      ui.map.getLayer=()=>{throw new Error("제거된 스타일 조회 금지");};
      ui.map.getSource=()=>{throw new Error("제거된 원본 조회 금지");};
      ui.remove();
    }
    assert.equal(ui.photos.getSelectedSiteId(),null);
    if(action==="remove") assert.equal(ui.nearbyChanges.length,writes);
    else {
      assertNearbyRoad(ui);
      assert.equal(ui.motion.active,userMotion);
    }
    assert.equal(ui.flights.length,0);
    assert.equal(ui.stops.length,0);
  });
}

test("실제 경로 목록과 사진 지원을 연결하면 CCTV 클릭부터 근접 부분선·선택 전환·경로 정리까지 함께 동작한다",async t=>{
  const ui=setup(t),roadId="DM-192311-284149-W4QT";
  assert.equal(ui.photos.movesMapOnSelection,true,"데모의 기존 자동 이동 기본값은 유지한다");
  const feature=segments.find(feature=>feature.properties.seg_uid===roadId);
  const siteIds=["CCTV-3af3ecf7ca345bc686b8907b7427afbd","CCTV-62d16493b89a59018d15ca4e26ff02f0"];
  assert.ok(feature,"실제 발행 제봉로 구간으로 검사한다");
  assert.ok(siteIds.every(siteId=>!manifest.groups.some(group=>group.siteId===siteId)));
  const sourceBefore=JSON.stringify({feature,cctvs});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  const root=ui.w.document.createElement("section");
  ui.w.document.body.append(root);
  const view=createRoutePhotos({photos:ui.photos,
    getNearbyCctvs:()=>({cctvFeatures:S.DATA.cctv.features,radiusM:25}),
    onSelectionChange:()=>view.updateSelection(root)});
  // 사진·선택·부분선 계산은 실제 모듈을 통과하고 지도 API만 setup의 스텁을 사용한다.
  view.setRoute({ok:true,features:[feature]});
  root.innerHTML=view.summaryHTML();
  root.addEventListener("click",event=>{
    const action=event.target.closest("[data-act]")?.dataset.act;
    if(action) view.handleAction(action);
  });
  const buttons=[...root.querySelectorAll("[data-cctv-site-id]")];
  assert.deepEqual(buttons.map(button=>button.dataset.cctvSiteId),siteIds);
  const assertSelectedCoverage=siteId=>{
    const camera=cctvs.features.find(camera=>camera.properties.cctv_site_id===siteId);
    const [lon,lat]=camera.geometry.coordinates,collection=ui.nearbySource.data;
    assert.equal(ui.photos.getSelectedSiteId(),siteId);
    assert.equal(root.querySelector(".is-selected")?.dataset.cctvSiteId,siteId);
    assert.deepEqual(ui.flights.at(-1).center,camera.geometry.coordinates);
    assert.ok(collection.features.length>0,"실제 근접 source에 길이가 있는 부분선이 들어간다");
    for(const piece of collection.features){
      assert.equal(piece.properties.seg_uid,roadId,"현재 경로에 속한 구간만 강조한다");
      assert.equal(piece.geometry.type,"LineString");
      assert.ok(piece.geometry.coordinates.length>=2);
      assert.notDeepEqual(piece.geometry.coordinates,feature.geometry.coordinates,
        "제봉로 전체 형상을 그대로 강조하지 않고 선택한 CCTV 반경으로 자른다");
      for(const [x,y] of piece.geometry.coordinates){
        const distance=Math.hypot((x-lon)*111320*Math.cos(lat*Math.PI/180),(y-lat)*111320);
        assert.ok(distance<=25.000001,`강조선 좌표는 선택한 설치 지점의 25m 이내여야 한다: ${distance}`);
      }
    }
    assertRoadFilter(ui);
    assert.equal(ui.find("dialog").open,false);
  };
  try {
    buttons[0].click();
    assertSelectedCoverage(siteIds[0]);
    const firstCoverage=structuredClone(ui.nearbySource.data);
    buttons[1].click();
    assertSelectedCoverage(siteIds[1]);
    assert.notDeepEqual(ui.nearbySource.data,firstCoverage,"두 번째 CCTV로 선택하면 근접 범위도 바뀐다");
    ui.photos.closeScopedPhotos();
    assertNearbyRoad(ui);
    assert.equal(root.querySelector(".is-selected"),null);
    buttons[0].click();
    assertSelectedCoverage(siteIds[0]);
    const next=segments.find(feature=>feature.properties.seg_uid==="DM-193292-283547-YR44");
    assert.ok(next);
    view.setRoute({ok:true,features:[next]});
    assertNearbyRoad(ui);
    assert.equal(ui.photos.getSelectedSiteId(),null);
    const flights=ui.flights.length;
    buttons[0].click();
    assertNearbyRoad(ui);
    assert.equal(ui.flights.length,flights,"새 경로에 포함되지 않은 이전 버튼은 이동·강조를 되살리지 않는다");
    assert.equal(JSON.stringify({feature,cctvs}),sourceBefore);
  } finally {
    view.destroy();
    root.remove();
  }
});

test("사진 없는 CCTV 선택에는 전달받은 현재 경로 부분선만 표시하고 선택을 다시 통지하지 않는다",async t=>{
  const ui=setup(t),coverage=coverageFor(),before=JSON.stringify(coverage),changes=[];
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.photos.subscribeSelection(siteId=>{
    changes.push(siteId);
    ui.photos.setNearbyRoadCoverage(siteId===coverage.siteId ? coverage : null);
  });
  assert.equal(ui.photos.locateSite(coverage.siteId),true);
  assertNearbyRoad(ui,coverage.collection);
  assertRoadFilter(ui);
  assert.deepEqual(changes,[coverage.siteId]);
  assert.equal(ui.find("dialog").open,false);
  const flights=ui.flights.length;
  ui.photos.setNearbyRoadCoverage(coverage);
  assertNearbyRoad(ui,coverage.collection);
  assert.deepEqual(changes,[coverage.siteId],"범위 갱신이 선택 구독을 재귀 호출하지 않는다");
  assert.equal(ui.flights.length,flights,"범위 갱신만으로 CCTV 위치에 다시 이동하지 않는다");
  ui.photos.setNearbyRoadCoverage(null);
  assertNearbyRoad(ui);
  assert.equal(ui.photos.getSelectedSiteId(),coverage.siteId,"경로 범위를 비워도 시설 선택 자체는 보존한다");
  assert.equal(JSON.stringify(coverage),before,"전달받은 경로 부분선을 수정하지 않는다");
});

test("다른 CCTV의 범위와 이전 경로 범위는 선택한 CCTV에 재사용하지 않는다",async t=>{
  const ui=setup(t),first=coverageFor();
  const other=cctvs.features.find(feature=>feature.properties.cctv_site_id!==first.siteId &&
    !manifest.groups.some(group=>group.siteId===feature.properties.cctv_site_id));
  const second=coverageFor(other.properties.cctv_site_id);
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.photos.locateSite(first.siteId);
  ui.photos.setNearbyRoadCoverage(first);
  assertNearbyRoad(ui,first.collection);
  ui.photos.setNearbyRoadCoverage(second);
  assertNearbyRoad(ui,undefined,"다른 선택 ID의 범위는 표시하지 않는다");
  ui.photos.locateSite(second.siteId);
  assertNearbyRoad(ui,undefined,"선택 변경 전에 전달된 오래된 범위를 재사용하지 않는다");
  ui.photos.setNearbyRoadCoverage(second);
  assertNearbyRoad(ui,second.collection);
  ui.fire("m-cctv-sign",{cctv_site_id:first.siteId});
  assertNearbyRoad(ui);
  assertRoadFilter(ui);
  ui.photos.setNearbyRoadCoverage(first);
  assertNearbyRoad(ui,first.collection);
  ui.photos.closeScopedPhotos();
  assertNearbyRoad(ui,undefined,"지도의 직접 선택도 경로 범위를 비울 수 있다");
  assert.equal(ui.photos.getSelectedSiteId(),first.siteId);
});

test("사진 도로 연결을 우선하고 같은 CCTV의 연결 미확인 사진에서만 근접 부분선을 재사용한다",async t=>{
  const group=manifest.groups[0],coverage=coverageFor(group.siteId),links=structuredClone(roadManifest);
  links.associations=links.associations.filter(link=>link.photo_url!==group.photos[1].url);
  const ui=setup(t,{roadFetcher:async()=>({ok:true,json:async()=>links})}),changes=[];
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.photos.subscribeSelection(siteId=>{
    changes.push(siteId);
    ui.photos.setNearbyRoadCoverage(siteId===coverage.siteId ? coverage : null);
  });
  ui.photos.openSite(group.siteId);
  assertPhotoRoad(ui,group.photos[0]);
  assertOnlyPhotoRoad(ui,group.photos[0]);
  ui.find('[data-photo-step="1"]').click();
  assertRoadFilter(ui);
  assertNearbyRoad(ui,coverage.collection);
  assert.equal(ui.find(".cctv-photo-road").dataset.roadStatus,"unavailable");
  ui.find('[data-photo-step="-1"]').click();
  assertPhotoRoad(ui,group.photos[0]);
  assertOnlyPhotoRoad(ui,group.photos[0]);
  ui.find('[data-photo-step="1"]').click();
  assertNearbyRoad(ui,coverage.collection);
  assert.deepEqual(changes,[group.siteId],"같은 지점의 사진 전환은 새 선택 알림 없이 범위를 갱신한다");
  ui.find(".cctv-photo-close").click();
  assertNearbyRoad(ui);
  assertRoadFilter(ui);
  ui.photos.openSite(group.siteId,{photoUrls:[group.photos[1].url]});
  assertNearbyRoad(ui,coverage.collection,"새 선택 구독에서 다시 전달한 범위만 사용한다");
});

test("늦게 확인된 사진 도로는 근접 부분선을 대체하고 카메라를 다시 이동시키지 않는다",{timeout:5000},async t=>{
  let resolveRoads;
  const group=manifest.groups[0],coverage=coverageFor(group.siteId);
  const ui=setup(t,{roadFetcher:()=>new Promise(resolve=>{resolveRoads=resolve;})});
  await ui.photos.ready;
  ui.photos.subscribeSelection(siteId=>ui.photos.setNearbyRoadCoverage(siteId===coverage.siteId ? coverage : null));
  ui.photos.openSite(group.siteId);
  assertRoadFilter(ui);
  assertNearbyRoad(ui,coverage.collection);
  const flights=ui.flights.length;
  resolveRoads({ok:true,json:async()=>roadManifest});
  await ui.photos.roadReady;
  assertPhotoRoad(ui,group.photos[0]);
  assertOnlyPhotoRoad(ui,group.photos[0]);
  assert.equal(ui.flights.length,flights);
});

for(const fail of [false,true]){
  test(`사진 없는 CCTV의 근접 부분선은 늦은 사진 도로 자료 ${fail ? "실패" : "도착"} 뒤에도 유지한다`,{timeout:5000},async t=>{
    let resolveRoads;
    const ui=setup(t,{roadFetcher:()=>new Promise(resolve=>{resolveRoads=resolve;})}),coverage=coverageFor();
    await ui.photos.ready;
    ui.photos.locateSite(coverage.siteId);
    ui.photos.setNearbyRoadCoverage(coverage);
    const flights=ui.flights.length;
    resolveRoads(fail ? {ok:false,status:503} : {ok:true,json:async()=>roadManifest});
    await ui.photos.roadReady;
    assertNearbyRoad(ui,coverage.collection);
    assertRoadFilter(ui);
    assert.equal(ui.flights.length,flights);
    assert.equal(ui.warnings.length,Number(fail));
  });
}

for(const action of ["close","invalid","destroy","remove"]){
  test(`${action}: 근접 부분선을 비우고 종료·해제 뒤 이전 범위를 되살리지 않는다`,async t=>{
    const ui=setup(t),coverage=coverageFor(),changes=[];
    await Promise.all([ui.photos.ready,ui.photos.roadReady]);
    ui.photos.subscribeSelection(siteId=>{
      changes.push(siteId);
      if(!siteId) ui.photos.setNearbyRoadCoverage(null);
    });
    ui.photos.locateSite(coverage.siteId);
    ui.photos.setNearbyRoadCoverage(coverage);
    const writes=ui.nearbyChanges.length;
    if(action==="close") ui.photos.closeScopedPhotos();
    else if(action==="invalid") assert.equal(ui.photos.locateSite("not-in-source"),false);
    else if(action==="destroy") ui.photos.destroy();
    else {
      ui.map.getLayer=()=>{throw new Error("제거된 스타일 조회 금지");};
      ui.map.getSource=()=>{throw new Error("제거된 원본 조회 금지");};
      ui.remove();
    }
    assert.equal(ui.photos.getSelectedSiteId(),null);
    assert.deepEqual(changes,[coverage.siteId,null]);
    if(action==="remove") assert.equal(ui.nearbyChanges.length,writes);
    else assertNearbyRoad(ui);
    if(action==="destroy" || action==="remove"){
      const after=ui.nearbyChanges.length;
      ui.photos.setNearbyRoadCoverage(coverage);
      assert.equal(ui.nearbyChanges.length,after);
    } else {
      ui.photos.locateSite(coverage.siteId);
      assertNearbyRoad(ui,undefined,"해제 전 범위는 선택만 다시 해도 되살아나지 않는다");
    }
  });
}

test("정합 검증에서 근접 부분선의 자료만 갱신하고 숨긴 레이어와 카메라는 유지한다",async t=>{
  const ui=setup(t),coverage=coverageFor();
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  S.orthoValidation=true;
  for(const layer of ui.nearbyLayers.values()) layer.layout.visibility="none";
  ui.photos.locateSite(coverage.siteId);
  ui.photos.setNearbyRoadCoverage(coverage);
  assertNearbyRoad(ui,coverage.collection);
  ui.photos.closeScopedPhotos();
  assertNearbyRoad(ui);
  for(const layer of ui.nearbyLayers.values()) assert.equal(layer.layout.visibility,"none");
  assert.equal(ui.flights.length,0);
  assert.equal(ui.stops.length,0);
});

test("사진 연결 카탈로그는 실제 18장·15도로·6지점을 추가 요청 없이 제공한다",async t=>{
  const ui=setup(t);
  assert.equal(ui.photos.getCatalog().status,"loading");
  assert.equal(ui.photos.openSite(manifest.groups[0].siteId),false,"사진 목록 도착 전에는 다른 사진으로 대신하지 않는다");
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  const catalog=ui.photos.getCatalog();
  assert.equal(catalog.status,"ready");
  assert.deepEqual(catalog.groups,manifest.groups);
  assert.equal(catalog.groups.length,6);
  assert.equal(catalog.groups.flatMap(group=>group.photos).length,18);
  assert.deepEqual(catalog.roadLinks,roadByPhoto);
  assert.equal(new Set(catalog.roadLinks.values()).size,15);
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

for(const entry of ["index","demo"]){
  test(`${entry}: 전체 보기의 사진창 닫기는 열린 사진만 정리하고 사진 없는 CCTV 선택은 유지한다`,async t=>{
    const ui=setup(t,{entry}),changes=[];
    await Promise.all([ui.photos.ready,ui.photos.roadReady]);
    ui.photos.subscribeSelection(siteId=>changes.push(siteId));
    const group=manifest.groups[0];
    for(const source of ["route","marker"]){
      if(source==="route") ui.photos.openSite(group.siteId,{photoUrls:group.photos.map(photo=>photo.url),scopeLabel:"추천 경로"});
      else ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});
      assert.equal(ui.find("dialog").open,true);
      assert.equal(ui.photos.getSelectedSiteId(),group.siteId);
      const stops=ui.stops.length,flights=ui.flights.length;
      ui.photos.closePhotosForOverview();
      assert.equal(ui.find("dialog").open,false,`${source}: 전체 경로를 가리던 사진창을 닫는다`);
      assert.equal(ui.photos.getSelectedSiteId(),null,"기존 onClose로 사진 CCTV 선택도 정리한다");
      assert.equal(changes.at(-1),null);
      assert.equal(ui.sign.layout["icon-image"],"sign-cctv");
      assertRoadFilter(ui);
      assert.equal(ui.motion.active,null);
      assert.equal(ui.stops.length,stops+1,"진행 중인 사진 이동을 먼저 멈춘다");
      assert.equal(ui.flights.length,flights,"닫기만으로 다른 CCTV로 이동하지 않는다");
      const notifications=changes.length;
      ui.photos.closePhotosForOverview();
      assert.equal(ui.stops.length,stops+1);
      assert.equal(changes.length,notifications,"이미 닫힌 사진의 선택 해제를 반복하지 않는다");
    }
    const siteId=siteWithoutPhotos.properties.cctv_site_id;
    ui.photos.locateSite(siteId);
    const stops=ui.stops.length,flights=ui.flights.length,notifications=changes.length;
    const sign=structuredClone(ui.sign.layout["icon-image"]),coverage=structuredClone(ui.nearbySource.data);
    ui.photos.closePhotosForOverview();
    assert.equal(ui.photos.getSelectedSiteId(),siteId,"사진 없는 CCTV의 선택과 강조는 유지한다");
    assert.deepEqual(ui.sign.layout["icon-image"],sign);
    assertNearbyRoad(ui,coverage);
    assert.equal(ui.stops.length,stops);
    assert.equal(ui.flights.length,flights);
    assert.equal(changes.length,notifications);
  });
}

test("경로 목록 선택은 공통 선택 ID를 통지하고 같은 CCTV 사진 전환·반복 해제는 중복 통지하지 않는다",async t=>{
  const ui=setup(t),changes=[];
  assert.equal(ui.photos.getSelectedSiteId(),null);
  const unsubscribe=ui.photos.subscribeSelection(siteId=>{
    assert.equal(ui.photos.getSelectedSiteId(),siteId,"통지 중에도 새 선택 ID를 읽을 수 있다");
    changes.push(siteId);
  });
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  assert.deepEqual(changes,[],"자료 로딩과 구독 등록은 선택 변경이 아니다");
  const group=manifest.groups[0],photoUrls=group.photos.map(photo=>photo.url);
  ui.photos.openSite(group.siteId,{photoUrls,scopeLabel:"추천 경로"});
  assert.deepEqual(changes,[group.siteId]);
  ui.find('[data-photo-step="1"]').click();
  ui.find('[data-photo-step="-1"]').click();
  assert.deepEqual(changes,[group.siteId],"같은 CCTV의 사진만 바뀌면 선택 통지를 반복하지 않는다");
  ui.photos.closeScopedPhotos();
  ui.photos.closeScopedPhotos();
  assert.deepEqual(changes,[group.siteId,null]);
  const nearbyId=siteWithoutPhotos.properties.cctv_site_id;
  ui.photos.locateSite(nearbyId);
  ui.photos.locateSite(nearbyId);
  assert.deepEqual(changes,[group.siteId,null,nearbyId]);
  ui.photos.closeScopedPhotos();
  assert.deepEqual(changes,[group.siteId,null,nearbyId,null]);
  unsubscribe();
  unsubscribe();
  ui.photos.openSite(group.siteId);
  assert.equal(ui.photos.getSelectedSiteId(),group.siteId);
  assert.deepEqual(changes,[group.siteId,null,nearbyId,null],"해지한 구독은 다시 호출하지 않는다");
});

test("지도 마커·사진 넘김·사진 닫기가 같은 선택 ID를 갱신한다",async t=>{
  const ui=setup(t),changes=[];
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.photos.subscribeSelection(siteId=>{
    assert.equal(ui.photos.getSelectedSiteId(),siteId);
    changes.push(siteId);
  });
  const [first,next]=manifest.groups;
  ui.fire("m-cctv-sign",{cctv_site_id:first.siteId});
  ui.fire("m-cctv-sign",{cctv_site_id:first.siteId});
  assert.deepEqual(changes,[first.siteId],"같은 마커를 다시 눌러도 선택은 그대로다");
  for(let index=1;index<first.photos.length;index++) ui.find('[data-photo-step="1"]').click();
  assert.equal(ui.photos.getSelectedSiteId(),first.siteId);
  assert.deepEqual(changes,[first.siteId],"같은 CCTV 안의 넘김은 선택을 다시 통지하지 않는다");
  ui.find('[data-photo-step="1"]').click();
  assert.equal(ui.photos.getSelectedSiteId(),next.siteId,"마지막 사진의 다음은 이웃 CCTV를 선택한다(DECISIONS §447)");
  ui.fire("m-cctv-sign",{cctv_site_id:next.siteId});
  assert.equal(ui.photos.getSelectedSiteId(),next.siteId);
  assert.deepEqual(changes.filter(siteId=>siteId!==null),[first.siteId,next.siteId]);
  ui.find(".cctv-photo-close").click();
  assert.equal(ui.photos.getSelectedSiteId(),null);
  assert.equal(changes.at(-1),null);
  const before=changes.length;
  ui.find(".cctv-photo-close").click();
  assert.equal(changes.length,before);
});

test("사진 없는 CCTV 지도 선택은 시설 팝업·지도 위치를 유지하며 경로 선택과 별도로 관리한다",async t=>{
  const ui=setup(t),changes=[];
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.photos.subscribeSelection(siteId=>{
    assert.equal(ui.photos.getSelectedSiteId(),siteId);
    changes.push(siteId);
  });
  const siteId=siteWithoutPhotos.properties.cctv_site_id;
  for(const layer of ["m-cctv-sign","mk-3d"]){
    // 목록에서 선택한 뒤 같은 지도 마커를 누르면 이제 지도의 직접 선택이다.
    ui.photos.locateSite(siteId);
    const flights=ui.flights.length,notifications=changes.length,popups=ui.popups.length;
    ui.fire(layer,{...siteWithoutPhotos.properties,kind:"m-cctv"});
    assert.equal(ui.popups.length,popups+1,"사진 지원은 false를 반환해 기존 시설 팝업을 유지한다");
    assert.equal(ui.photos.getSelectedSiteId(),siteId);
    assert.deepEqual(ui.sign.layout["icon-image"],
      ["match",["get","cctv_site_id"],siteId,"sign-cctv-selected","sign-cctv"]);
    assert.equal(ui.flights.length,flights,"사진 없는 지도 마커는 자동 이동을 추가하지 않는다");
    assert.equal(changes.length,notifications,"같은 CCTV를 지도에서 다시 선택해도 ID는 바뀌지 않는다");
    ui.photos.closeScopedPhotos();
    assert.equal(ui.photos.getSelectedSiteId(),siteId,"경로 변경이 지도의 직접 선택을 해제하지 않는다");
    assert.equal(changes.length,notifications);
    // 다시 목록에서 선택한 상태는 경로 해제와 함께 정리한다.
    ui.photos.locateSite(siteId);
    assert.equal(ui.flights.length,flights+1);
    ui.photos.closeScopedPhotos();
    assert.equal(ui.photos.getSelectedSiteId(),null);
    assert.equal(changes.at(-1),null);
  }
});

test("사진 없는 마커에서 다른 마커·사진 있는 마커·목록으로 바꿔도 선택 ID와 사진창이 일치한다",async t=>{
  const ui=setup(t),changes=[];
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.photos.subscribeSelection(siteId=>changes.push(siteId));
  const unpictured=cctvs.features.filter(feature=>
    !manifest.groups.some(group=>group.siteId===feature.properties.cctv_site_id));
  const [first,next]=unpictured,group=manifest.groups[0];
  const firstId=first.properties.cctv_site_id,nextId=next.properties.cctv_site_id;
  for(const feature of [first,next]){
    ui.fire("m-cctv-sign",feature.properties);
    assert.equal(ui.photos.getSelectedSiteId(),feature.properties.cctv_site_id);
    assert.equal(ui.find("dialog").open,false);
  }
  assert.equal(ui.popups.length,2);
  assert.equal(ui.flights.length,0);
  ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});
  assert.equal(ui.photos.getSelectedSiteId(),group.siteId);
  assert.equal(ui.find("dialog").open,true);
  assert.equal(ui.flights.length,1);
  ui.fire("m-cctv-sign",first.properties);
  assert.equal(ui.photos.getSelectedSiteId(),firstId);
  assert.equal(ui.find("dialog").open,false,"다른 지점의 이전 사진창을 남기지 않는다");
  assert.equal(ui.popups.length,3);
  assert.equal(ui.flights.length,1);
  ui.photos.closeScopedPhotos();
  assert.equal(ui.photos.getSelectedSiteId(),firstId);
  ui.photos.openSite(group.siteId,{photoUrls:group.photos.map(photo=>photo.url),scopeLabel:"추천 경로"});
  assert.equal(ui.photos.getSelectedSiteId(),group.siteId);
  assert.equal(ui.find("dialog").open,true);
  assert.equal(ui.flights.length,2);
  ui.photos.closeScopedPhotos();
  assert.equal(ui.photos.getSelectedSiteId(),null);
  assert.deepEqual(changes.filter(siteId=>siteId!==null),[firstId,nextId,group.siteId,firstId,group.siteId]);
  S.DATA.cctv={type:"FeatureCollection",features:[{...first,
    geometry:{type:"Point",coordinates:[181,91]}}]};
  ui.fire("m-cctv-sign",first.properties);
  assert.equal(ui.photos.getSelectedSiteId(),null,"무효한 설치 좌표의 마커는 선택하지 않는다");
  assert.equal(ui.flights.length,2);
});

test("설치 좌표가 무효인 사진과 시설 선택은 이전 CCTV 선택을 취소한다",async t=>{
  const data=structuredClone(manifest);
  data.groups[0].coordinates=null;
  const ui=setup(t,{fetcher:async()=>({ok:true,json:async()=>data})}),changes=[];
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  S.DATA.cctv={...cctvs,features:cctvs.features.filter(feature=>
    feature.properties.cctv_site_id!==data.groups[0].siteId)};
  ui.photos.subscribeSelection(siteId=>changes.push(siteId));
  ui.photos.openSite(data.groups[1].siteId);
  ui.photos.openSite(data.groups[0].siteId);
  assert.equal(ui.photos.getSelectedSiteId(),null,"양쪽 설치 좌표가 없는 사진은 이전 선택을 남기지 않는다");
  const nearbyId=siteWithoutPhotos.properties.cctv_site_id;
  ui.photos.locateSite(nearbyId);
  S.DATA.cctv={type:"FeatureCollection",features:[{properties:{cctv_site_id:nearbyId},
    geometry:{type:"Point",coordinates:[181,91]}}]};
  assert.equal(ui.photos.locateSite(nearbyId),false);
  assert.equal(ui.photos.getSelectedSiteId(),null);
  assert.deepEqual(changes,[data.groups[1].siteId,null,nearbyId,null]);
});

for(const action of ["destroy","remove"]){
  test(`${action}: 마지막 선택 해제는 한 번 통지하고 종료 후 구독과 늦은 자료는 정리한다`,async t=>{
    let resolveRoads;
    const ui=setup(t,{roadFetcher:()=>new Promise(resolve=>{resolveRoads=resolve;})}),changes=[];
    await ui.photos.ready;
    const group=manifest.groups[0];
    ui.photos.subscribeSelection(siteId=>{
      assert.equal(ui.photos.getSelectedSiteId(),siteId);
      changes.push(siteId);
    });
    ui.photos.openSite(group.siteId);
    if(action==="destroy") ui.photos.destroy(); else ui.remove();
    assert.deepEqual(changes,[group.siteId,null]);
    assert.equal(ui.photos.getSelectedSiteId(),null);
    ui.photos.subscribeSelection(()=>assert.fail("종료 후 구독은 호출하지 않는다"))();
    ui.photos.destroy();
    ui.photos.closeScopedPhotos();
    assert.equal(ui.photos.openSite(group.siteId),false);
    assert.equal(ui.photos.locateSite(siteWithoutPhotos.properties.cctv_site_id),false);
    resolveRoads({ok:true,json:async()=>roadManifest});
    await ui.photos.roadReady;
    assert.deepEqual(changes,[group.siteId,null]);
  });
}

test("낡은 사진 목록의 경로 항목을 열거나 사진을 넘겨도 실제 CCTV 설치 좌표로 이동한다",async t=>{
  const data=structuredClone(manifest),group=data.groups[0];
  const source=cctvs.features.find(feature=>feature.properties.cctv_site_id===group.siteId);
  group.coordinates=[source.geometry.coordinates[0]+.01,source.geometry.coordinates[1]+.01];
  const before=JSON.stringify(data);
  const ui=setup(t,{fetcher:async()=>({ok:true,json:async()=>data})});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  assert.equal(ui.photos.openSite(group.siteId,{photoUrls:group.photos.map(photo=>photo.url),
    scopeLabel:"추천 경로 · 이 CCTV의 연결 사진만"}),true);
  assert.deepEqual(ui.flights.at(-1).center,source.geometry.coordinates,
    "경로 항목의 사진 열기는 실제 설치 위치를 사용한다");
  assert.notDeepEqual(ui.flights.at(-1).center,group.coordinates);
  ui.find('[data-photo-step="1"]').click();
  assert.equal(ui.find(".cctv-photo-image").src,new URL(group.photos[1].url,ui.w.location.href).href);
  ui.find('[data-photo-step="-1"]').click();
  assert.deepEqual(ui.flights.map(flight=>flight.center),Array(3).fill(source.geometry.coordinates),
    "앞뒤 사진 전환에도 낡은 카탈로그 위치로 되돌아가지 않는다");
  assert.deepEqual(ui.flights.map(flight=>flight.bearing),
    [group.photos[0],group.photos[1],group.photos[0]].map(photo=>photo.viewBearingDeg));
  assert.deepEqual(ui.sign.layout["icon-image"],
    ["match",["get","cctv_site_id"],group.siteId,"sign-cctv-selected","sign-cctv"]);
  assert.equal(JSON.stringify(data),before,"사진 카탈로그 원본은 수정하지 않는다");
});

test("유효한 실제 시설 좌표가 없으면 사진 목록의 설치 좌표를 유지한다",async t=>{
  const ui=setup(t);
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  const group=manifest.groups[0];
  for(const geometry of [null,{type:"Point",coordinates:[181,91]},
    {type:"LineString",coordinates:[[126.9,35.1],[126.91,35.11]]}]){
    S.DATA.cctv={type:"FeatureCollection",features:[{properties:{cctv_site_id:group.siteId},geometry}]};
    assert.equal(ui.photos.openSite(group.siteId),true);
    assert.deepEqual(ui.flights.at(-1).center,group.coordinates);
  }
  S.DATA.cctv=undefined;
  ui.find('[data-photo-step="1"]').click();
  assert.deepEqual(ui.flights.at(-1).center,group.coordinates);
});

test("사진 없는 실제 CCTV도 목록 로딩 전에 설치 위치로 이동하고 늦은 사진 목록은 열지 않는다",async t=>{
  const ui=setup(t);
  const siteId=siteWithoutPhotos.properties.cctv_site_id;
  assert.equal(ui.photos.getCatalog().status,"loading");
  assert.equal(ui.photos.locateSite(siteId),true);
  assert.deepEqual(ui.flights.at(-1).center,siteWithoutPhotos.geometry.coordinates);
  assert.equal(ui.flights.at(-1).zoom,17);
  assert.equal(Object.hasOwn(ui.flights.at(-1),"bearing"),false,"관측 방향을 임의로 만들지 않는다");
  assert.equal(ui.find("dialog"),null);
  assert.deepEqual(ui.sign.layout["icon-image"],
    ["match",["get","cctv_site_id"],siteId,"sign-cctv-selected","sign-cctv"]);
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  assert.equal(ui.find("dialog").open,false);
  assert.equal(ui.flights.length,1,"늦은 사진 목록이 새 위치를 다시 이동시키지 않는다");
  assertRoadFilter(ui);
  const stops=ui.stops.length;
  ui.photos.closeScopedPhotos();
  assert.equal(ui.sign.layout["icon-image"],"sign-cctv");
  assert.equal(ui.motion.active,null);
  assert.equal(ui.stops.length,stops+1);
  ui.photos.closeScopedPhotos();
  assert.equal(ui.stops.length,stops+1,"사진 없는 위치 선택도 한 번만 정리한다");
});

test("사진 없는 CCTV로 이동하면 이전 지점 사진창과 도로 강조를 닫고 새 설치 위치를 강조한다",async t=>{
  const ui=setup(t);
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  const group=manifest.groups[0];
  ui.photos.openSite(group.siteId);
  assert.equal(ui.find("dialog").open,true);
  assertPhotoRoad(ui,group.photos[0]);
  const siteId=siteWithoutPhotos.properties.cctv_site_id;
  assert.equal(ui.photos.locateSite(siteId),true);
  assert.equal(ui.find("dialog").open,false,"다른 CCTV의 사진을 현재 지점 사진처럼 남기지 않는다");
  assert.deepEqual(ui.flights.at(-1).center,siteWithoutPhotos.geometry.coordinates);
  assert.deepEqual(ui.sign.layout["icon-image"],
    ["match",["get","cctv_site_id"],siteId,"sign-cctv-selected","sign-cctv"]);
  assertRoadFilter(ui);
  const stops=ui.stops.length;
  ui.photos.closeScopedPhotos();
  assert.equal(ui.stops.length,stops+1);
  assert.equal(ui.sign.layout["icon-image"],"sign-cctv");
});

test("사진 목록 실패와 무관하게 실제 CCTV로 이동하며 일반 마커 사진 보기는 경로 정리에서 보존한다",async t=>{
  const ui=setup(t,{roadFetcher:async()=>({ok:false,status:503})});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  assert.equal(ui.photos.getCatalog().status,"error");
  assert.equal(ui.photos.locateSite(siteWithoutPhotos.properties.cctv_site_id),true);
  const group=manifest.groups[0];
  ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});
  assert.equal(ui.find("dialog").open,true);
  const stops=ui.stops.length;
  ui.photos.closeScopedPhotos();
  assert.equal(ui.find("dialog").open,true);
  assert.equal(ui.stops.length,stops);
  assert.deepEqual(ui.flights.at(-1).center,group.coordinates);
});

test("미등록·잘못된 설치 좌표·종료된 지도는 임의 CCTV 위치로 이동하지 않는다",async t=>{
  const ui=setup(t);
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  for(const siteId of [null,"","없는 CCTV"]){
    assert.equal(ui.photos.locateSite(siteId),false);
  }
  const invalidId="INVALID-CCTV";
  for(const geometry of [null,{type:"LineString",coordinates:[[126.9,35.1],[126.91,35.11]]},
    ...[null,[],[126.9],[126.9,NaN],[181,35],[126,91],["126.9",35],[126.9,35,0]]
      .map(coordinates=>({type:"Point",coordinates}))]){
    S.DATA.cctv={type:"FeatureCollection",features:[{properties:{cctv_site_id:invalidId},geometry}]};
    assert.equal(ui.photos.locateSite(invalidId),false);
  }
  assert.equal(ui.flights.length,0);
  S.DATA.cctv=cctvs;
  const siteId=siteWithoutPhotos.properties.cctv_site_id;
  assert.equal(ui.photos.locateSite(siteId),true);
  ui.remove();
  assert.equal(ui.photos.locateSite(siteId),false);
  assert.equal(ui.flights.length,1);
});

test("정합 검증 중 사진 없는 CCTV 선택과 해제는 지도 카메라를 보존한다",async t=>{
  const ui=setup(t);
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  S.orthoValidation=true;
  assert.equal(ui.photos.locateSite(siteWithoutPhotos.properties.cctv_site_id),true);
  assert.equal(ui.flights.length,0);
  ui.photos.closeScopedPhotos();
  assert.equal(ui.stops.length,0);
  S.orthoValidation=false;
  assert.equal(ui.photos.locateSite(siteWithoutPhotos.properties.cctv_site_id),true);
  assert.equal(ui.flights.length,1);
});

test("경로 사진 이후 일반 마커로 연 사진창은 경로 해제에서 닫지 않는다",async t=>{
  const ui=setup(t);
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  const group=manifest.groups[1];
  ui.photos.openSite(group.siteId,{photoUrls:[group.photos[1].url],scopeLabel:"추천 경로"});
  assert.equal(ui.find("select").options.length,1);
  ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});
  assertGalleryPhoto(ui,{group,photo:group.photos[0]});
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
  test(`${entry}: 사진창은 지도의 선택 CCTV 아이콘을 받아 현재 지점 설명과 함께 표시한다`,async t=>{
    const iconRequests=[],selectedIconUrl="./assets/cctv-selected-fixture.png";
    const ui=setup(t,{entry,supportOptions:{getCctvIconUrl(options){
      iconRequests.push(options);return selectedIconUrl;
    }}});
    await Promise.all([ui.photos.ready,ui.photos.roadReady]);
    assert.deepEqual(iconRequests,[{selected:true}],"지도와 같은 선택 상태 아이콘을 요청한다");
    for(const group of manifest.groups){
      ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});
      const icon=ui.find("img.cctv-photo-camera");
      assert.ok(icon,"사진창 헤더에 선택된 CCTV 아이콘이 있다");
      assert.equal(icon.src,new URL(selectedIconUrl,ui.w.location.href).href);
      assert.equal(icon.alt,"선택된 CCTV");
      assert.equal(icon.hidden,false);
      assert.equal(ui.find(".cctv-photo-site").textContent,group.label);
    }
    ui.find(".cctv-photo-info-toggle").click();
    assert.equal(ui.find(".cctv-photo-info").hidden,false,"아이콘이 표시돼도 정보 버튼을 사용할 수 있다");
  });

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
        assertGalleryPhoto(ui,{group,photo:group.photos[0]});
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
    assert.equal(ui.flights[0].zoom,17);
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
    assert.equal(ui.flights.at(-1).zoom,17,"과하게 확대된 상태에서도 주변 도로가 보이는 줌으로 돌아온다");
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
      // 같은 CCTV의 반대 방향으로 넘기고, 다른 CCTV는 마커로 다시 선택해 onClose 정리 경로도 지난다(#409).
      for(const index of [1,2]){
        if(index===1) ui.find('[data-photo-step="1"]').click();
        else ui.fire("m-cctv-sign",{cctv_site_id:gallery[index].group.siteId});
        assertGalleryPhoto(ui,gallery[index]);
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
      assertGalleryPhoto(ui,gallery[3]);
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
    const cameras=cctvs.features;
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
    test(`${entry}: ${name} 조작은 사진을 넘기며 현재 CCTV 정보·이동 좌표·강조를 함께 갱신한다`,async t=>{
      const ui=setup(t,{entry});
      await Promise.all([ui.photos.ready,ui.photos.roadReady]);
      const sign=siteId=>["match",["get","cctv_site_id"],siteId,"sign-cctv-selected","sign-cctv"];
      const openInfo=()=>{if(ui.find(".cctv-photo-info").hidden) ui.find(".cctv-photo-info-toggle").click();};
      let flights=0;
      // 다른 CCTV는 넘김이 아니라 지도 마커로 선택한다(#409). 같은 CCTV 안에서는 모든 사진을 차례로 넘긴다.
      for(const group of manifest.groups){
        ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});flights++;
        openInfo();
        for(const [index,photo] of group.photos.entries()){
          if(index){navigate(ui,index,1);flights++;}
          assertGalleryPhoto(ui,{group,photo});
          assertPhotoRoad(ui,photo);
          assert.equal(ui.photos.getSelectedSiteId(),group.siteId);
          assert.equal(ui.find(".cctv-photo-info").hidden,false,"사진을 넘겨도 정보 패널을 유지한 채 설명을 갱신한다");
          assert.equal(ui.flights.length,flights,"같은 지점의 방향 변경과 다른 지점 선택 모두 한 번씩 자동 이동한다");
          assert.deepEqual(ui.flightViews.at(-1),{open:true,site:group.label},"현재 사진의 지점 정보를 갱신한 뒤 이동한다");
          assert.deepEqual(ui.flights.at(-1).center,group.coordinates);
          assert.ok(Number.isFinite(photo.viewBearingDeg) && photo.viewBearingDeg>=0 && photo.viewBearingDeg<360,
            `${photo.filename}에 유효한 지도 관찰 방향이 등록되어 있다`);
          assert.equal(Object.hasOwn(ui.flights.at(-1),"bearing"),true);
          assert.equal(ui.flights.at(-1).bearing,photo.viewBearingDeg,"그룹의 첫 방향이 아니라 현재 사진의 방향으로 회전한다");
          assert.notDeepEqual(ui.flights.at(-1).center,photo.captureCoordinates,"촬영 GPS를 CCTV 설치 좌표로 사용하지 않는다");
          assert.deepEqual(ui.sign.layout["icon-image"],sign(group.siteId));
        }
      }
      // 사진이 여러 장인 지점에서 뒤로 넘기기와 순환을 검사한다.
      let group=manifest.groups[1];
      const lastIndex=group.photos.length-1;
      assert.ok(lastIndex>=2,"뒤로 넘기기·순환 검사에는 사진 3장 이상인 지점을 쓴다");
      ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});flights++;
      openInfo();
      for(let index=1;index<=lastIndex;index++){navigate(ui,index,1);flights++;}
      assertGalleryPhoto(ui,{group,photo:group.photos[lastIndex]});
      const previousIndex=lastIndex-1,previous=group.photos[previousIndex];
      navigate(ui,previousIndex,-1);flights++;
      assertGalleryPhoto(ui,{group,photo:previous});
      assertPhotoRoad(ui,previous);
      assert.equal(ui.flights.length,flights,"뒤로 넘겨도 해당 사진의 방향으로 한 번 자동 이동한다");
      assert.deepEqual(ui.flights.at(-1).center,group.coordinates);
      assert.equal(ui.flights.at(-1).bearing,previous.viewBearingDeg,"이전 사진으로 돌아갈 때도 해당 사진의 방향을 복원한다");
      assert.deepEqual(ui.sign.layout["icon-image"],sign(group.siteId));
      if(wraps){
        navigate(ui,lastIndex,1);flights++;
        assertGalleryPhoto(ui,{group,photo:group.photos[lastIndex]});
        assert.equal(ui.find('[data-photo-step="1"]').disabled,false,"마지막 사진에서도 다음 화살표를 누를 수 있다");
        // 마지막 사진의 다음은 사진이 있는 이웃 CCTV로 이어지고, 전체 마지막의 다음은 첫 CCTV의 첫 사진이다(DECISIONS §447).
        const groupIndex=manifest.groups.indexOf(group);
        for(const neighbor of manifest.groups.slice(groupIndex+1)){
          for(const photo of neighbor.photos){
            navigate(ui,0,1);flights++;
            assertGalleryPhoto(ui,{group:neighbor,photo});
            assert.equal(ui.photos.getSelectedSiteId(),neighbor.siteId);
          }
        }
        assert.equal(ui.flights.length,flights,"이웃 CCTV로 넘길 때도 한 번씩 자동 이동한다");
        group=manifest.groups[0];
        const popup=ui.find("dialog"), beforeWrap=ui.flights.length, first=group.photos[0];
        navigate(ui,0,1);
        assertGalleryPhoto(ui,{group,photo:first});
        assertPhotoRoad(ui,first);
        assert.equal(ui.photos.getSelectedSiteId(),group.siteId);
        assert.equal(ui.find("dialog"),popup,"순환할 때 사진창을 닫거나 다시 만들지 않는다");
        assert.equal(ui.find(".cctv-photo-info").hidden,false,"첫 사진으로 순환해도 정보 패널은 열린 채 유지한다");
        assert.equal(ui.flights.length,beforeWrap+1,"마지막에서 첫 사진으로 넘기는 한 번의 조작에 자동 이동도 한 번만 실행한다");
        assert.deepEqual(ui.flightViews.at(-1),{open:true,site:group.label});
        assert.deepEqual(ui.flights.at(-1).center,group.coordinates);
        assert.equal(ui.flights.at(-1).bearing,first.viewBearingDeg);
        assert.deepEqual(ui.sign.layout["icon-image"],sign(group.siteId));
        assert.equal(ui.find('[data-photo-step="-1"]').disabled,true,"첫 사진에서 왼쪽 화살표는 계속 비활성이다");
        navigate(ui,-1,-1);
        assertGalleryPhoto(ui,{group,photo:first});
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
  S.DATA.cctv={...cctvs,features:cctvs.features.filter(feature=>
    feature.properties.cctv_site_id!==data.groups[0].siteId)};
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
      S.DATA.cctv={...cctvs,features:cctvs.features.map(feature=>
        feature.properties.cctv_site_id===first.siteId
          ? {...feature,geometry:{type:"Point",coordinates}} : feature)};
      assert.ok(first.photos[0].captureCoordinates.every(Number.isFinite),"CCTV 설치 좌표가 잘못되어도 촬영 GPS는 있는 자료로 검사한다");
      ui.fire("m-cctv-sign",{cctv_site_id:first.siteId});
      assert.equal(ui.find(".cctv-photo-locate"),null);
      assert.equal(ui.find(".cctv-photo-site-location").textContent,"좌표 미제공");
      assert.equal(ui.flights.length,0,"촬영 GPS로 대체 이동하지 않는다");
      assert.equal(ui.stops.length,0);
      assert.equal(ui.sign.layout["icon-image"],"sign-cctv");
      assertRoadFilter(ui);
      for(let index=1;index<first.photos.length;index++) ui.find('[data-photo-step="1"]').click();
      assert.equal(ui.find(".cctv-photo-site").textContent,first.label);
      assert.equal(ui.find(".cctv-photo-count").textContent,`사진 ${first.photos.length} / ${first.photos.length}`);
      assert.equal(ui.flights.length,0,"같은 CCTV 안에서 넘기는 동안도 촬영 GPS로 이동하지 않는다");
      ui.fire("m-cctv-sign",{cctv_site_id:next.siteId});
      assertGalleryPhoto(ui,{group:next,photo:next.photos[0]});
      assertPhotoRoad(ui,next.photos[0]);
      assert.equal(ui.flights.length,1,"유효한 지점을 선택하면 해당 CCTV로 자동 이동한다");
      assert.deepEqual(ui.flights[0].center,next.coordinates);
      assert.deepEqual(ui.sign.layout["icon-image"],
        ["match",["get","cctv_site_id"],next.siteId,"sign-cctv-selected","sign-cctv"]);
      const stopsBefore=ui.stops.length;
      ui.fire("m-cctv-sign",{cctv_site_id:first.siteId});
      assert.equal(ui.find(".cctv-photo-site-location").textContent,"좌표 미제공");
      assert.equal(ui.stops.length,stopsBefore+1,"좌표가 없는 지점으로 돌아가면 이전 자동 이동을 취소한다");
      assert.equal(ui.motion.active,null);
      assert.equal(ui.sign.layout["icon-image"],"sign-cctv");
      assertRoadFilter(ui);
      assert.equal(ui.flights.length,1,"이전 유효한 좌표나 촬영 GPS를 재사용하지 않는다");
    });
  }
}

test("반대 방향의 실제 장동로43번길 사진은 같은 후보 구간에서 고른 방향 쪽만 강조하고 원본 형상·숨김을 보존한다",async t=>{
  const ui=setup(t),before=JSON.stringify(segments);
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  const [first,second]=gallery;
  assert.equal(roadByPhoto.get(first.photo.url),roadByPhoto.get(second.photo.url));
  for(const layer of ui.roadLayers.values()) layer.layout.visibility="none";
  ui.fire("m-cctv-sign",{cctv_site_id:first.group.siteId});
  // 2026-11-23 사용자 요청: 같은 도로를 양쪽으로 찍는 CCTV는 고른 사진의 촬영 방향 쪽만 칠한다(DECISIONS §461).
  const site=cctvs.features.find(feature=>feature.properties.cctv_site_id===first.group.siteId).geometry.coordinates;
  const latitudes=()=>ui.nearbySource.data.features.flatMap(feature=>feature.geometry.coordinates.map(point=>point[1]));
  assertPhotoRoad(ui,first.photo);
  assert.equal(first.photo.viewBearingDeg,0);
  assert.ok(latitudes().length>1 && latitudes().every(lat=>lat>=site[1]-1e-9),"북쪽 사진은 설치 지점 북쪽 부분만 칠한다");
  assertRoadFilter(ui);
  ui.find('[data-photo-step="1"]').click();
  assertPhotoRoad(ui,second.photo);
  assert.equal(second.photo.viewBearingDeg,180);
  assert.ok(latitudes().length>1 && latitudes().every(lat=>lat<=site[1]+1e-9),"남쪽 사진은 설치 지점 남쪽 부분만 칠한다");
  assertRoadFilter(ui);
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
    assertGalleryPhoto(ui,gallery[0]);
    assert.equal(ui.flights.length,1);
    assertRoadFilter(ui);
    assert.equal(ui.find(".cctv-photo-road").dataset.roadStatus,"error");
    assert.equal(ui.find(".cctv-photo-road").textContent,"도로 연결 정보를 불러오지 못했습니다");
    const select=ui.find('select[aria-label="사진 선택"]');
    select.value="1";select.dispatchEvent(new ui.w.Event("change",{bubbles:true}));
    assertGalleryPhoto(ui,gallery[1]);
    assert.deepEqual(ui.flights.at(-1).center,gallery[1].group.coordinates);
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
  assertGalleryPhoto(ui,gallery[0]);
  assert.equal(ui.flights.length,1,"선택적 목록이 오기 전에 사진과 자동 이동이 동작한다");
  assert.equal(ui.find(".cctv-photo-road").dataset.roadStatus,"loading");
  assertRoadFilter(ui);
  // 다른 CCTV의 사진은 마커로 그 지점을 선택한 뒤 그 안에서 고른다(#409).
  const index=4,select=ui.find('select[aria-label="사진 선택"]');
  ui.fire("m-cctv-sign",{cctv_site_id:gallery[index].group.siteId});
  select.value=String(gallery[index].group.photos.indexOf(gallery[index].photo));
  select.dispatchEvent(new ui.w.Event("change",{bubbles:true}));
  assertGalleryPhoto(ui,gallery[index]);
  const flightCount=ui.flights.length,changesBefore=ui.filterChanges.length;
  resolve({ok:true,json:async()=>roadManifest});
  await ui.photos.roadReady;
  assertPhotoRoad(ui,gallery[index].photo);
  assert.equal(ui.flights.length,flightCount,"도로 목록 도착은 카메라를 다시 움직이지 않는다");
  assert.ok(ui.filterChanges.slice(changesBefore).every(change=>[roadByPhoto.get(gallery[index].photo.url),""].includes(change.filter[2])),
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
    const index=affected.group.photos.indexOf(affected.photo),select=ui.find('select[aria-label="사진 선택"]');
    select.value=String(index);select.dispatchEvent(new ui.w.Event("change",{bubbles:true}));
    assertGalleryPhoto(ui,affected);
    assertRoadFilter(ui);
    assert.equal(ui.find(".cctv-photo-road").dataset.roadStatus,"unavailable");
    assert.equal(ui.find(".cctv-photo-road").textContent,"연결 도로 정보 없음");
    assert.deepEqual(ui.flights.at(-1).center,affected.group.coordinates);
    ui.fire("m-cctv-sign",{cctv_site_id:gallery[0].group.siteId});
    assertPhotoRoad(ui,gallery[0].photo);
    assert.equal(ui.warnings.length,0,"개별 연결 결측을 전체 목록 로딩 실패로 취급하지 않는다");
  });
}


for(const focusMode of ["location","photo"]){
test(`${focusMode}: 도로 길이와 이전 확대에 관계없이 주변을 보여 주고 지도 줌 제한을 지킨다`,async t=>{
  const ui=setup(t,{supportOptions:{focusMode}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  // 다른 CCTV는 사진 선택 목록이 아니라 마커로 바꾼다(#409).
  const group=manifest.groups[1], other=manifest.groups[2], selectPhoto=index=>{
    const select=ui.find("select");
    select.value=String(index);
    select.dispatchEvent(new ui.w.Event("change"));
  };
  ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});
  assert.equal(ui.flights.at(-1).zoom,17,"긴 백서로도 주변 블록을 함께 보여 준다");
  selectPhoto(3);
  assert.equal(ui.flights.at(-1).zoom,17,"15.5m 진입 골목을 선택해도 과하게 확대하지 않는다");
  assert.deepEqual(ui.flights.at(-1).center,group.coordinates);
  if(focusMode === "photo") assert.equal(ui.flights.at(-1).bearing,group.photos[3].viewBearingDeg);
  else {
    assert.equal(Object.hasOwn(ui.flights.at(-1),"bearing"),false);
    assert.equal(Object.hasOwn(ui.flights.at(-1),"pitch"),false);
  }
  ui.map.getMaxZoom=()=>16;
  ui.fire("m-cctv-sign",{cctv_site_id:other.siteId});
  assert.equal(ui.flights.at(-1).zoom,16,"지도의 최대 줌이 더 낮으면 그 제한을 따른다");
  ui.map.getMaxZoom=()=>22;
  ui.map.getZoom=()=>21;
  ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});
  assert.equal(ui.flights.at(-1).zoom,17,"이전 줌 21을 다음 CCTV에 이어받지 않는다");
  ui.map.getMinZoom=()=>18;
  ui.fire("m-cctv-sign",{cctv_site_id:other.siteId});
  assert.equal(ui.flights.at(-1).zoom,18,"지도의 최소 줌이 더 높으면 그 제한을 따른다");
});
}

const sharedTick=()=>new Promise(resolve=>setImmediate(resolve));
const sharedDeferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
const sharedPhoto=(siteId=manifest.groups[0].siteId,extra={})=>({photoId:"shared-a",version:1,siteId,shared:true,
  url:"/api/v1/photos/shared-a/content",roadId:segments[0].properties.seg_uid,label:"공유 사진",capturedAt:"2026-10-23",
  maskingStatus:"masked",privacyReviewRef:"가림 확인",...extra});

test("다음 촬영 대기 중 빨간 CCTV를 열면 신고의 최신 사진 버전만 표시한다",async t=>{
  const site=manifest.groups[0],roadId=roadByPhoto.get(site.photos[0].url);
  const photo=sharedPhoto(site.siteId,{roadId,dataset:"simulation",scenarioId:"scene",sourceKind:"simulation",version:2});
  const ref={camera_id:site.siteId,direction_id:"north",road_segment_id:roadId,photo_id:photo.photoId,
    photo_version:2,ai_color:"red"};
  const snapshot={incident_id:"dispatch",dataset:"simulation",scenario_id:"scene",judgments:[],direction_observations:[ref]};
  const api=sharedStub({list:async()=>[{...photo,version:1,label:"옛 사진"},photo]});
  const ui=setup(t,{supportOptions:{review:{},getIncidentEvidence:()=>snapshot,sharedApi:api.api}});
  await ui.photos.ready;
  setDispatchScope(site.coordinates);t.after(()=>setDispatchScope(null));
  ui.photos.setCaptureScope({contextId:"dispatch",requestId:"next"});
  ui.fire("m-cctv-sign",{cctv_site_id:site.siteId});
  await sharedTick();
  assert.equal(api.calls.source.at(-1)?.version,2);
  assert.equal(ui.photos.getCatalog().groups.flatMap(group=>group.photos).length,0);
});
function sharedStub(overrides={}){
  const calls={list:[],save:[],source:[],released:[],reset:0,destroy:0},listeners=new Set();
  const api={storage:()=>document.defaultView.sessionStorage,session:()=>readSession(document.defaultView.sessionStorage),
    async list(siteId){calls.list.push(siteId);return [];},
    async save(input){calls.save.push(input);return {ok:true,photo:sharedPhoto(input.siteId),message:"공유 저장 완료"};},
    async loadSource(photo){calls.source.push(photo);return {url:`blob:${photo.photoId}`,release:()=>calls.released.push(photo.photoId)};},
    async analyze(){return {status:"queued"};},reset(){calls.reset++;},destroy(){calls.destroy++;},
    subscribeAnalysis(listener){listeners.add(listener);return()=>listeners.delete(listener);},...overrides};
  return {api,calls,emit:value=>{for(const listener of listeners)listener(value);}};
}
function sharedLogin(ui){saveSession({token:"test-ui-token",dataset:"real"},ui.w.sessionStorage);}

const virtualCamera=(scenario_id,extra={})=>({camera_id:"virtual-cctv-test-1",scenario_id,display_name:"가상 CCTV 1",
  display_number:1,longitude:126.9,latitude:35.15,heading_deg:90,road_segment_id:segments[0].properties.seg_uid,...extra});
const cameraScenario=camera=>({status:"ready",dataset:"simulation",scenarioId:camera.scenario_id,items:[camera]});
const virtualPhoto=(camera,extra={})=>sharedPhoto(camera.camera_id,{scenarioId:camera.scenario_id,
  dataset:"simulation",sourceKind:"simulation",photoId:"photo-"+camera.scenario_id,url:"/api/v1/photos/photo-"+camera.scenario_id+"/content?version=1",
  label:camera.scenario_id+" 방향",sceneVersion:"v1",roadId:segments[1].properties.seg_uid,...extra});

test("가상 아이콘을 선택하면 등록된 시나리오의 사진·도로만 열고 회차·전체 목록에는 주입하지 않는다",async t=>{
  const a=virtualCamera("scenario-a"),b=virtualCamera("scenario-b"),pending=sharedDeferred(),calls=[];
  const rig=sharedStub({list:async(id,{scenarioId,signal})=>{
    calls.push({id,scenarioId,signal});return scenarioId===a.scenario_id ? pending.promise : [virtualPhoto(b)];
  }});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api,analysis:true}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  let notices=0;ui.photos.subscribeCatalog(()=>notices++);
  ui.photos.setVirtualCameraScenario(cameraScenario(a));
  ui.photos.setVirtualCameraScenario(structuredClone(cameraScenario(a)));
  assert.equal(notices,1);
  assert.equal(ui.photos.openVirtualCamera({...a,camera_id:"virtual-cctv-unknown-2"}),false);
  assert.equal(ui.photos.openVirtualCamera(a),true);
  assert.match(ui.find(".cctv-photo-message").textContent,/확인하고/);
  assertRoadFilter(ui,a.road_segment_id);
  ui.photos.setVirtualCameraScenario(cameraScenario(b));
  assert.equal(ui.find("dialog").open,false);assert.equal(calls[0].signal.aborted,true);assertRoadFilter(ui);
  assert.equal(ui.photos.openVirtualCamera(a),false);
  assert.equal(ui.photos.openVirtualCamera(b),true);
  pending.resolve([virtualPhoto(a)]);await sharedTick();
  assert.deepEqual(calls.map(({id,scenarioId})=>[id,scenarioId]),[[a.camera_id,a.scenario_id],[b.camera_id,b.scenario_id]]);
  assert.deepEqual(rig.calls.source.map(photo=>photo.photoId),["photo-scenario-b"]);
  assert.equal(ui.find(".cctv-photo-image").src,"blob:photo-scenario-b");assertRoadFilter(ui,virtualPhoto(b).roadId);
  assert.match(ui.find(".cctv-photo-image").alt,/가상 촬영/);
  assert.equal(ui.photos.getCatalog().groups.some(group=>group.siteId===b.camera_id),false);
  ui.photos.setVirtualCameraScenario({status:"loading",dataset:"real",items:[]});
  assert.equal(ui.find("dialog").open,false);assertRoadFilter(ui);
  assert.deepEqual(rig.calls.released,["photo-scenario-b"]);
});

test("가상 사진 0장·조회 권한 실패·섞인 시나리오를 구별하고 다른 원본을 읽지 않는다",async t=>{
  const camera=virtualCamera("scenario-a",{road_segment_id:null});
  let index=0;
  const rig=sharedStub({list:async()=>{
    if(index++===0)return [];
    if(index===2)throw Object.assign(new Error("forbidden"),{status:403});
    return [virtualPhoto(camera),virtualPhoto(camera,{scenarioId:"other"})];
  }});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api}});await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.photos.setVirtualCameraScenario(cameraScenario(camera));
  for(const message of [/등록된 사진이 없습니다/,/조회할 권한/,/시나리오와 CCTV/] ){
    assert.equal(ui.photos.openVirtualCamera(camera),true);await sharedTick();
    assert.match(ui.find(".cctv-photo-message").textContent,message);
    assertRoadFilter(ui);assert.equal(ui.find(".cctv-photo-image"),null);
  }
  assert.deepEqual(rig.calls.source,[]);
});

test("가상 원본 Blob 응답이 다른 시나리오로 전환된 후 도착하면 버리고 반환한다",async t=>{
  const a=virtualCamera("scenario-a"),b=virtualCamera("scenario-b"),pending=sharedDeferred(),released=[];
  const rig=sharedStub({list:async(id,{scenarioId})=>scenarioId===a.scenario_id ? [virtualPhoto(a)] : [],
    loadSource:()=>pending.promise});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api}});await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.photos.setVirtualCameraScenario(cameraScenario(a));ui.photos.openVirtualCamera(a);await sharedTick();
  ui.photos.setVirtualCameraScenario(cameraScenario(b));ui.photos.openVirtualCamera(b);await sharedTick();
  pending.resolve({url:"blob:scenario-a",release:()=>released.push("scenario-a")});await sharedTick();
  assert.deepEqual(released,["scenario-a"]);assert.equal(ui.find(".cctv-photo-image"),null);
  assert.match(ui.find(".cctv-photo-message").textContent,/등록된 사진이 없습니다/);
});

test("열린 가상 앨범은 후속 등록만 갱신하고 현재 사진·확대·스크롤 및 동시 조회 하나를 유지한다",async t=>{
  const camera=virtualCamera("saved-scene"),state=cameraScenario(camera);
  const photo=id=>virtualPhoto(camera,{photoId:id,url:`/api/v1/photos/${id}/content?version=1`});
  let next=[],reads=0;
  const rig=sharedStub({list:async()=>{reads++;if(next instanceof Error)throw next;return next;}});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api}});await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.photos.setVirtualCameraScenario(state);ui.photos.openVirtualCamera(camera);await sharedTick();
  assert.match(ui.find(".cctv-photo-message").textContent,/등록된 사진이 없습니다/);
  assert.match(ui.photos.getSiteJudgment({virtualCamera:camera,photos:[]}).reason,/열어.*확인/);
  next=[photo("first"),photo("second")];
  ui.photos.setVirtualCameraScenario(state);await sharedTick();
  ui.find('[data-photo-step="1"]').click();await sharedTick();
  const image=ui.find(".cctv-photo-image"),stage=ui.find(".cctv-photo-stage");
  assert.equal(image.src,"blob:second");
  Object.defineProperties(image,{naturalWidth:{value:1000},naturalHeight:{value:700}});
  image.dispatchEvent(new ui.w.Event("load"));
  ui.find('[data-photo-zoom="in"]').click();stage.scrollTop=35;
  const zoom=ui.find(".cctv-photo-zoom-value").textContent;assert.notEqual(zoom,"100%");
  const pending=sharedDeferred();next=pending.promise;
  ui.photos.setVirtualCameraScenario(state);ui.photos.setVirtualCameraScenario(state);ui.photos.openVirtualCamera(camera);
  assert.equal(reads,3,"주기 갱신과 같은 아이콘 재선택을 한 번만 요청한다");
  pending.resolve([photo("new"),photo("first"),photo("second")]);await sharedTick();
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 3 / 3");
  const selectedOption=ui.find('select[aria-label="사진 선택"]').selectedOptions[0];
  next=[photo("new"),photo("first"),photo("second")];ui.photos.setVirtualCameraScenario(state);await sharedTick();
  assert.equal(ui.find('select[aria-label="사진 선택"]').selectedOptions[0],selectedOption);
  assert.equal(ui.find(".cctv-photo-image"),image);assert.equal(stage.scrollTop,35);
  assert.equal(ui.find(".cctv-photo-zoom-value").textContent,zoom);
  next=new Error("연결 끊김");ui.photos.setVirtualCameraScenario(state);await sharedTick();
  assert.match(ui.find(".cctv-photo-management-status").textContent,/마지막으로 확인/);
  assert.equal(ui.find(".cctv-photo-image"),image);
  next=[photo("second")];ui.photos.setVirtualCameraScenario(state);await sharedTick();
  assert.equal(ui.find(".cctv-photo-management-status").textContent,"");assert.equal(ui.find(".cctv-photo-image"),image);
  next=Object.assign(new Error("미인증"),{status:401});ui.photos.setVirtualCameraScenario(state);await sharedTick();
  assert.equal(ui.find(".cctv-photo-image"),null);assert.match(ui.find(".cctv-photo-message").textContent,/조회할 권한/);
});

test("같은 시나리오에서 GCTV 촬영 회차를 생성·교체·취소해도 가상 사진창과 도로는 유지한다",async t=>{
  const camera=virtualCamera("virtual-album"),album=virtualPhoto(camera);
  const rig=sharedStub({list:async()=>[album]});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api}});await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.photos.setVirtualCameraScenario(cameraScenario(camera));ui.photos.openVirtualCamera(camera);await sharedTick();
  const image=ui.find(".cctv-photo-image");
  for(const scope of [{contextId:"context-a",requestId:null},{contextId:"context-a",requestId:"round-a"},
    {contextId:"context-b",requestId:"round-b"},null]){
    assert.equal(ui.photos.setCaptureScope(scope),true);
    if(scope?.requestId){
      const photo=capturePhoto(scope.contextId,scope.requestId);
      assert.equal(ui.photos.replaceCapturePhotos({...scope,version:1,photos:[photo]}),true);
      assert.deepEqual(catalogPhotos(ui).map(row=>row.photoId),[photo.photoId]);
    }
    assert.equal(ui.find("dialog").open,true);assert.equal(ui.find(".cctv-photo-image"),image);
    assertRoadFilter(ui,album.roadId);
  }
  assert.deepEqual(rig.calls.source.map(photo=>photo.photoId),[album.photoId]);
  ui.photos.setVirtualCameraScenario(cameraScenario(virtualCamera("another")));assert.equal(ui.find("dialog").open,false);
  assertRoadFilter(ui);
});

test("같은 가상 사진 목록에서 일시 실패한 원본만 다음 주기 다시 받고 진행 중인 원본은 중복 요청하지 않는다",async t=>{
  const camera=virtualCamera("saved-scene"),state=cameraScenario(camera),source=sharedDeferred();
  let reads=0;
  const rig=sharedStub({list:async()=>[virtualPhoto(camera)],loadSource:async()=>{
    if(++reads===1)throw new Error("원본 연결 실패");
    return source.promise;
  }});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api}});await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.photos.setVirtualCameraScenario(state);ui.photos.openVirtualCamera(camera);await sharedTick();
  assert.match(ui.find(".cctv-photo-message").textContent,/원본 연결 실패/);
  ui.photos.setVirtualCameraScenario(state);await sharedTick();
  ui.photos.setVirtualCameraScenario(state);await sharedTick();assert.equal(reads,2);
  source.resolve({url:"blob:recovered",release(){}});await sharedTick();
  assert.equal(ui.find(".cctv-photo-image").src,"blob:recovered");
});

test("사진 저장 지원이 먼저 만든 viewer에도 simulation 분석 보기를 연결하고 Blob 원본을 유지한다",async t=>{
  const stored=sharedPhoto(undefined,{dataset:"simulation",sourceKind:"simulation"}),rig=sharedStub({list:async()=>[stored]});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api,analysis:true}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.photos.openSite(stored.siteId);await sharedTick();
  ui.photos.openSite(stored.siteId,{photoUrls:[stored.url]});await sharedTick();
  assert.ok(ui.find("dialog").classList.contains("has-analysis"));
  assert.equal(ui.find('[data-photo-manage="add"]'),null,"사진 등록 버튼은 두지 않는다(2026-10-28 제거)");
  assert.equal(ui.find('[data-photo-manage="analyze"]'),null,"AI 다시 분석 버튼은 두지 않는다(2026-10-29 제거)");
  assert.equal(ui.find(".cctv-photo-image").src,"blob:shared-a");
  ui.find('[data-evidence="measurement"]').click();await sharedTick();
  assert.match(ui.find(".photo-evidence-caption").textContent,/분석 표시 불가/);
  assert.equal(ui.find(".cctv-photo-image").src,"blob:shared-a","등록 분석 근거가 없는 공유 사진은 원본을 유지한다");
  ui.find('[data-evidence="original"]').click();await sharedTick();
  assert.equal(ui.find(".cctv-photo-image").src,"blob:shared-a");
});

for(const mode of ["segformer","measurement"]){
test(`${mode}: 공유 사진 보기는 공통 버전 검사를 거치고 교체된 사진은 원본을 유지한다`,async t=>{
  const stored=sharedPhoto(undefined,{dataset:"simulation",sourceKind:"simulation"}),resolved=[];
  const rig=sharedStub({list:async()=>[stored],
    async resolveAnalysisResult(photo,publishedResultId){
      resolved.push([photo.photoId,photo.version,publishedResultId]);
      throw new Error("사진이 변경되었습니다. 최신 사진을 다시 열어 주세요.");
    },
    fetchAnalysisRecord:()=>assert.fail("사진 검사가 실패하면 기록을 조회하지 않는다"),
    fetchSegmentation:()=>assert.fail("공통 검사와 렌더러를 우회하지 않는다")});
  const mounted=[];
  // 팝업을 막은 브라우저도 같은 viewer의 저장 근거 조회를 쓴다.
  const photoWindow={mount(dialog){mounted.push(dialog);return false;},close(){}};
  const ui=setup(t,{supportOptions:{sharedApi:rig.api,analysis:true,photoWindow,getPublishedResultId:()=>"cached-result"}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.photos.openSite(stored.siteId);await sharedTick();
  ui.photos.openSite(stored.siteId,{photoUrls:[stored.url]});await sharedTick();
  assert.ok(mounted.includes(ui.find("dialog")),"별도 창 연결과 공통 근거 렌더러를 함께 viewer에 전달한다");
  assert.equal(ui.find('[data-evidence="dacup"]'),null,"공유 사진에도 DaCUP 선택을 제공하지 않는다");
  ui.find(`[data-evidence="${mode}"]`).click();await sharedTick();
  assert.deepEqual(resolved,[[stored.photoId,stored.version,"cached-result"]]);
  assert.match(ui.find(".photo-evidence-caption").textContent,/사진이 변경되었습니다/);
  assert.equal(ui.find(".cctv-photo-image").src,"blob:shared-a");
});
}

test("공유 real 사진은 분석 그림 탭을 숨기고 원본만 표시하며 직접 분석을 요청하지 않는다",async t=>{
  const stored=sharedPhoto(undefined,{dataset:"real",sourceKind:"field_photo"});
  let analyses=0;
  const rig=sharedStub({list:async()=>[stored],analyze:async()=>{analyses++;return {status:"queued"};}});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api,analysis:true}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.photos.openSite(stored.siteId);await sharedTick();
  ui.photos.openSite(stored.siteId,{photoUrls:[stored.url]});await sharedTick();
  for(const button of ui.w.document.querySelectorAll("[data-evidence]")){
    assert.equal(button.hidden,true);button.click();
  }
  assert.equal(ui.find(".photo-evidence-caption").hidden,true);
  assert.equal(ui.find(".cctv-photo-image").src,"blob:shared-a");
  assert.equal(ui.find('[data-photo-manage="analyze"]'),null,"AI 다시 분석 버튼은 두지 않는다(2026-10-29 제거)");
  assert.equal(analyses,0,"사진창은 직접 분석을 요청하지 않는다");
  assert.equal(ui.requests.some(request=>request.url==="/api/road-widths"),false);
});

test("사진 없는 실제 CCTV도 등록 버튼·연결 입력 없이 열리며 저장 사진을 조회한다",async t=>{
  const rig=sharedStub(),ui=setup(t,{supportOptions:{sharedApi:rig.api}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.fire("m-cctv-sign",siteWithoutPhotos.properties);
  assert.equal(ui.find("dialog").open,true);assert.equal(ui.popups.length,0);
  assert.equal(ui.photos.getSelectedSiteId(),siteWithoutPhotos.properties.cctv_site_id);
  assert.equal(ui.find('[data-photo-manage="connect"]'),null);assert.equal(rig.calls.list.length,1);
  assert.equal(ui.find('[data-photo-manage="add"]'),null,"사진 등록 버튼은 두지 않는다(2026-10-28 제거)");
  assert.equal(ui.find(".cctv-photo-editor").hidden,true,"편집창은 화면에서 열지 않는다");
  assert.equal(ui.find('[data-photo-manage="analyze"]'),null,"AI 다시 분석 버튼은 두지 않는다(2026-10-29 제거)");
  ui.fire("m-cctv-sign",{cctv_site_id:"unknown-camera"});
  assert.equal(ui.photos.getCatalog().groups.some(group=>group.siteId==="unknown-camera"),false);
});

test("서버 인증 연결은 사진창에 토큰 입력을 만들지 않고 브라우저 저장소를 변경하지 않는다",async t=>{
  const events=[],rig=sharedStub(),ui=setup(t,{supportOptions:{sharedApi:rig.api,onAnalysisChange:event=>events.push(event)}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.fire("m-cctv-sign",siteWithoutPhotos.properties);await sharedTick();
  assert.equal(ui.find(".api-token-form"),null);assert.equal(readSession(ui.w.sessionStorage),null);
  assert.equal(ui.w.localStorage.length,0);assert.deepEqual(rig.calls.list,[siteWithoutPhotos.properties.cctv_site_id]);
  assert.equal(rig.calls.reset,0);assert.deepEqual(events,[]);
});

for(const sameFile of [true,false]){
  test(`시연 녹화일은 같은 파일의 수정본에만 남는다 (동일 파일 ${sameFile})`,async t=>{
    const group=manifest.groups.find(item=>item.photos.some(photo=>photo.demoRecordedOn));
    const original=group.photos.find(photo=>photo.demoRecordedOn);
    const stored=sharedPhoto(group.siteId,{sourcePhotoRef:original.url.replace(/^\.\//,""),version:2,
      roadId:roadByPhoto.get(original.url),sha256:sameFile ? original.viewBearingSha256 : "b".repeat(64)});
    const rig=sharedStub({list:async()=>[stored]}),ui=setup(t,{supportOptions:{sharedApi:rig.api}});
    await Promise.all([ui.photos.ready,ui.photos.roadReady]);
    ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});await sharedTick();
    const photos=ui.photos.getCatalog().groups.find(item=>item.siteId===group.siteId).photos;
    const updated=photos.find(photo=>photo.photoId===stored.photoId);
    assert.equal(updated.demoRecordedOn,sameFile ? "2026-11-19" : undefined);
  });
}

test("DB에 저장된 배포 사진의 설명 수정본은 같은 파일의 방향과 저장 ID를 유지한다",async t=>{
  const group=manifest.groups[0],original=group.photos[0];
  const stored=sharedPhoto(group.siteId,{sourcePhotoRef:original.url.replace(/^\.\//,""),version:3,label:"수정한 설명",
    roadId:roadByPhoto.get(original.url),sha256:original.viewBearingSha256});
  const rig=sharedStub({list:async()=>[stored]}),ui=setup(t,{supportOptions:{sharedApi:rig.api}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});await sharedTick();
  const photos=ui.photos.getCatalog().groups.find(item=>item.siteId===group.siteId).photos;
  assert.equal(photos.length,group.photos.length);assert.equal(photos[0].photoId,stored.photoId);
  assert.equal(photos[0].viewBearingDeg,original.viewBearingDeg,"기존 촬영 방향을 보존한다");
  assert.equal(photos.filter(photo=>photo.url===original.url).length,0);
  ui.photos.openSite(group.siteId);
  assert.equal(ui.find('[data-photo-manage="edit"]'),null,"화면에는 사진 수정 버튼이 없다(2026-10-23 제거)");
  assert.equal(rig.calls.save.length,0);
});

for(const [name,details,direction] of [
  ["파일이 달라 원본 방위를 확인할 수 없음",{sha256:manifest.groups[0].photos[1].viewBearingSha256},null],
  ["현재 파일 해시 없음",{},null],
  ["방위 기록과 현재 파일 해시가 모두 없음",{viewBearingSha256:null},null],
  ["원본 파일과 같은 바이트",{sha256:manifest.groups[0].photos[0].viewBearingSha256},0],
  ["교체한 파일에 기록한 남쪽 방위",{sha256:"a".repeat(64),viewBearingSha256:"a".repeat(64),
    viewBearingDeg:180,viewBearingBasis:"현재 파일을 보고 확인한 남쪽 방향"},180],
]){
test(`#519 공유 원본 교체본 강조: ${name}`,async t=>{
  const group=manifest.groups[0],original=group.photos[0],roadId=roadByPhoto.get(original.url);
  const stored=sharedPhoto(group.siteId,{sourcePhotoRef:original.url.replace(/^\.\//,""),version:2,roadId,...details});
  const pending=sharedDeferred(),rig=sharedStub({list:()=>pending.promise});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});
  const site=cctvs.features.find(feature=>feature.properties.cctv_site_id===group.siteId).geometry.coordinates;
  const latitudes=()=>ui.nearbySource.data.features.flatMap(feature=>feature.geometry.coordinates.map(point=>point[1]));
  assert.ok(latitudes().length>1 && latitudes().every(lat=>lat>=site[1]-1e-9),"원본 사진을 그대로 열면 북쪽 강조를 유지한다");
  pending.resolve([stored]);await sharedTick();
  assert.equal(ui.find(".cctv-photo-image").src,"blob:shared-a");
  if(direction===null){
    assert.deepEqual(ui.nearbySource.data.features,[],"원본의 방향 기록을 다른 파일의 강조에 쓰지 않는다");
    for(const layer of ui.roadLayers.values())assert.deepEqual(layer.filter,["==",["get","seg_uid"],roadId]);
  }else{
    assert.ok(latitudes().length>1 && latitudes().every(lat=>direction===0 ? lat>=site[1]-1e-9 : lat<=site[1]+1e-9),
      "현재 파일에서 확인한 방향 쪽만 칠한다");
    for(const layer of ui.roadLayers.values())assert.deepEqual(layer.filter,["==",["get","seg_uid"],""]);
  }
});
}

test("경로에서 선택한 배포 사진이 DB 수정본으로 바뀌어도 같은 원본 한 장만 유지한다",async t=>{
  const group=manifest.groups[0],original=group.photos[0],gate=sharedDeferred();
  const stored=sharedPhoto(group.siteId,{sourcePhotoRef:original.url.replace(/^\.\//,""),version:2});
  const rig=sharedStub({list:()=>gate.promise}),ui=setup(t,{supportOptions:{sharedApi:rig.api}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.photos.openSite(group.siteId,{photoUrls:[original.url],scopeLabel:"현재 경로"});
  gate.resolve([stored,sharedPhoto(group.siteId,{photoId:"other",url:"/api/v1/photos/other/content"})]);await sharedTick();
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 1");
  assert.equal(ui.find(".cctv-photo-image").src,"blob:shared-a");
  assert.equal(ui.find(".cctv-photo-scope").textContent,"현재 경로");
});

test("공유 사진 조회는 배포 사진을 보존하고 인증 발급 이미지·도로를 연결하며 닫을 때 해제한다",async t=>{
  const site=siteWithoutPhotos.properties.cctv_site_id,photo=sharedPhoto(site),rig=sharedStub({list:async()=>[photo]});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api}});await Promise.all([ui.photos.ready,ui.photos.roadReady]);sharedLogin(ui);
  ui.fire("m-cctv-sign",siteWithoutPhotos.properties);const flights=ui.flights.length;await sharedTick();
  assert.equal(ui.flights.length,flights,"비동기 목록은 지도를 다시 움직이지 않는다");
  assert.equal(ui.find(".cctv-photo-image").src,"blob:shared-a");assertRoadFilter(ui,photo.roadId);
  assert.equal(ui.photos.getCatalog().groups.find(group=>group.siteId===manifest.groups[0].siteId).photos.length,manifest.groups[0].photos.length);
  assert.equal(ui.find('[data-photo-manage="add"]'),null);
  assert.equal(ui.find('[data-photo-manage="edit"]'),null);
  ui.find(".cctv-photo-close").click();assert.deepEqual(rig.calls.released,["shared-a"]);
});

test("공유 분석 사건은 경로 갱신에 전달하고 사진창 상태에 표시한다",async t=>{
  const site=siteWithoutPhotos.properties.cctv_site_id,events=[],photo=sharedPhoto(site,{version:2});
  const rig=sharedStub({list:async()=>[photo]});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api,onAnalysisChange:event=>events.push(event)}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);sharedLogin(ui);ui.fire("m-cctv-sign",siteWithoutPhotos.properties);await sharedTick();
  assert.equal(ui.photos.getCatalog().groups.find(group=>group.siteId===site).photos[0].version,2);
  rig.emit({photo,analysis:{status:"failed"}});
  assert.equal(events.at(-1).analysis.status,"failed");
  assert.match(ui.find(".cctv-photo-management-status").textContent,/사진은 저장되어 있습니다/);
  assert.equal(rig.calls.save.length,0,"사진창에는 등록 입력이 없으므로 저장을 호출하지 않는다");
});

test("다른 CCTV로 이동한 뒤 늦은 목록·이미지 응답은 선택 지점을 바꾸지 않는다",async t=>{
  const list=sharedDeferred(),image=sharedDeferred(),first=siteWithoutPhotos.properties.cctv_site_id;
  const rig=sharedStub({list:site=>site===first ? list.promise : Promise.resolve([]),loadSource:()=>image.promise});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api}});await Promise.all([ui.photos.ready,ui.photos.roadReady]);sharedLogin(ui);
  ui.fire("m-cctv-sign",siteWithoutPhotos.properties);
  const next=manifest.groups[0];ui.fire("m-cctv-sign",{cctv_site_id:next.siteId});
  list.resolve([sharedPhoto(first)]);await sharedTick();
  assert.equal(ui.photos.getSelectedSiteId(),next.siteId,"늦은 목록은 선택 지점을 되돌리지 않는다");
  ui.fire("m-cctv-sign",siteWithoutPhotos.properties);await sharedTick();
  ui.fire("m-cctv-sign",{cctv_site_id:next.siteId});let released=0;
  image.resolve({url:"blob:late-image",release:()=>released++});await sharedTick();
  assert.equal(released,1);assert.notEqual(ui.find(".cctv-photo-image").src,"blob:late-image");
});

test("공유 API 없음은 성공으로 표시하지 않고 배포 사진 목록을 바꾸지 않는다",async t=>{
  const site=manifest.groups[0].siteId,photo=sharedPhoto(site),rig=sharedStub({list:async()=>{throw Object.assign(new Error("없음"),{status:404});}});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api}});await Promise.all([ui.photos.ready,ui.photos.roadReady]);sharedLogin(ui);
  ui.fire("m-cctv-sign",{cctv_site_id:site});await sharedTick();assert.match(ui.find(".cctv-photo-management-status").textContent,/API.*HTTP 404/);
  assert.equal(ui.find('[data-photo-manage="add"]'),null);
  assert.equal(ui.photos.getCatalog().groups.find(group=>group.siteId===site).photos.some(item=>item.photoId===photo.photoId),false);
});

test("경로 범위에서 공유 목록이 늦게 도착해도 지정한 사진 밖으로 갤러리를 확장하지 않는다",async t=>{
  const group=manifest.groups[0],gate=sharedDeferred(),rig=sharedStub({list:()=>gate.promise});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api}});await Promise.all([ui.photos.ready,ui.photos.roadReady]);sharedLogin(ui);
  ui.photos.openSite(group.siteId,{photoUrls:[group.photos[0].url],scopeLabel:"현재 경로"});
  gate.resolve([sharedPhoto(group.siteId)]);await sharedTick();
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 1");
  assert.equal(ui.find(".cctv-photo-image").src,new URL(group.photos[0].url,ui.w.location.href).href);
  assert.equal(ui.find(".cctv-photo-scope").textContent,"현재 경로");
});

test("동일한 사진 목록 재조회는 불가 판단과 열린 우회 경로 사진을 유지하고 실제 사진 변경은 해제한다",async t=>{
  const group=manifest.groups.find(item=>new Set(item.photos.map(photo=>roadByPhoto.get(photo.url))).size>1);
  const photo=group.photos[0],roadId=roadByPhoto.get(photo.url);
  const other=group.photos.find(item=>roadByPhoto.get(item.url)!==roadId);
  const road=segments.find(item=>item.properties.seg_uid===roadId);
  const detour=segments.find(item=>item.properties.seg_uid===roadByPhoto.get(other.url));
  const stored=new Map(),store=createManualJudgments({storage:{getItem:key=>stored.get(key)??null,
    setItem:(key,value)=>stored.set(key,value)}});
  let hashes=0,shared=[];
  const review=createPhotoReview({store,getFeatures:()=>segments,
    pageUrl:()=>"https://example.github.io/fire-lane/dev/index.html",
    fetchImpl:async()=>({ok:true,arrayBuffer:async()=>new Uint8Array([1,2,3]).buffer}),
    digest:async()=>{hashes++;return "a".repeat(64);}});
  t.after(()=>review.destroy());
  review.setVehicle({id:"test-truck",label:"합성 시험 차량",width:2.41,required:2.91});
  const rig=sharedStub({connection:async()=>({mode:"shared",dataset:"real"}),listAll:async()=>shared});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api,review}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);await ui.photos.refreshSharedPhotos();
  const roadInfo={status:"ready",roadId};
  review.getState(photo,roadInfo);await sharedTick();
  assert.equal(review.saveDecision(photo,roadInfo,"impassable").ok,true);await sharedTick();
  const routePhotos=createRoutePhotos({photos:ui.photos,getNearbyCctvs:()=>({cctvFeatures:cctvs.features,radiusM:25})});
  // 경로 소비자가 판단 보류도 즉시 반영하는 앱과 같은 구독 순서다.
  const applied=[];
  const syncRoute=()=>{
    const decision=review.get(roadId)?.decision ?? null;applied.push(decision);
    routePhotos.setRoute({ok:true,features:decision==="impassable" ? [detour] : [road]},"같은 출발·도착");
  };
  const unsubscribe=review.subscribe(syncRoute);
  t.after(()=>{unsubscribe();routePhotos.destroy();});syncRoute();
  assert.equal(routePhotos.handleAction(`route-photo:${group.siteId}`),true);
  await sharedTick();
  assert.equal(ui.find("dialog").open,true,"새 CCTV 조회의 동일 목록이 우회 경로 사진을 닫지 않는다");
  assert.ok(applied.every(decision=>decision==="impassable"),"확인된 불가를 잠시 해제하지 않는다");
  const verified=hashes;
  await ui.photos.refreshSharedPhotos({reset:false});await sharedTick();
  assert.equal(hashes,verified,"동일 목록의 주기 조회는 이미 확인한 사진 바이트를 비우지 않는다");
  assert.equal(ui.find("dialog").open,true);
  shared=[sharedPhoto(group.siteId,{sourcePhotoRef:photo.url.replace(/^\.\//,""),roadId,version:2})];
  await ui.photos.refreshSharedPhotos({reset:false});await sharedTick();
  assert.equal(review.get(roadId),null,"실제 사진·버전 변경은 이전 판단을 적용하지 않는다");
  assert.equal(store.list()[0].status,"needs_review");
  assert.equal(ui.find("dialog").open,false,"실제로 바뀐 경로의 이전 범위 사진은 닫는다");
});

test("공유 관리 초기화가 공개 사진·도로 자료의 로딩 완료를 앞당기지 않는다",async t=>{
  const gate=sharedDeferred(),rig=sharedStub(),ui=setup(t,{fetcher:()=>gate.promise,supportOptions:{sharedApi:rig.api}});
  await ui.photos.roadReady;assert.equal(ui.photos.getCatalog().status,"loading");
  ui.fire("m-cctv-sign",siteWithoutPhotos.properties);assert.equal(ui.photos.getCatalog().status,"loading");
  gate.resolve({ok:true,json:async()=>manifest});await ui.photos.ready;
  assert.equal(ui.photos.getCatalog().status,"ready");
});

test("경로 목록의 사진 없는 CCTV도 관리창을 열고 다른 도로의 기존 사진을 섞지 않는다",async t=>{
  const rig=sharedStub({list:async site=>[sharedPhoto(site)]}),ui=setup(t,{supportOptions:{sharedApi:rig.api}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);sharedLogin(ui);
  for(const siteId of [siteWithoutPhotos.properties.cctv_site_id,manifest.groups[0].siteId]){
    assert.equal(ui.photos.locateSite(siteId),true);await sharedTick();
    assert.equal(ui.find("dialog").open,true);assert.equal(ui.photos.getSelectedSiteId(),siteId);
    assert.equal(ui.find(".cctv-photo-count").textContent,"사진 0장");assert.equal(ui.find(".cctv-photo-image"),null);
    assert.equal(ui.find(".cctv-photo-scope").textContent,"추천 경로 · 연결 사진 없음");
    assert.equal(ui.find('[data-photo-manage="add"]'),null);
    ui.photos.closeScopedPhotos();assert.equal(ui.find("dialog").open,false);assert.equal(ui.photos.getSelectedSiteId(),null);
  }
});

test("simulation 전체 사진은 CCTV 클릭 전에 연결되고 실제 사진·도로 연결과 섞이지 않는다",async t=>{
  let stored=[sharedPhoto(siteWithoutPhotos.properties.cctv_site_id,{sourceKind:"simulation",dataset:"simulation"})];
  const rig=sharedStub({connection:async()=>({mode:"shared",dataset:"simulation"}),listAll:async()=>stored});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api}});await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  await ui.photos.refreshSharedPhotos();
  let catalog=ui.photos.getCatalog();assert.equal(catalog.status,"ready");
  assert.deepEqual(catalog.groups.flatMap(group=>group.photos).map(photo=>photo.photoId),["shared-a"]);
  assert.equal(catalog.roadLinks.size,1);
  stored=[...stored,sharedPhoto(manifest.groups[0].siteId,{photoId:"second",url:"/api/v1/photos/second/content",dataset:"simulation"})];
  await ui.photos.refreshSharedPhotos({reset:false});catalog=ui.photos.getCatalog();
  assert.equal(catalog.groups.flatMap(group=>group.photos).length,2,"후속 3D 사진도 새로 조회한다");
});
test("simulation 사진 조회 실패는 연결 사진 없음 대신 카탈로그 오류를 유지한다",async t=>{
  const rig=sharedStub({connection:async()=>({mode:"shared",dataset:"simulation"}),listAll:async()=>{throw new Error("offline");}});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api}});await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  await ui.photos.refreshSharedPhotos();assert.equal(ui.photos.getCatalog().status,"error");
  assert.equal(ui.photos.getCatalog().groups.flatMap(group=>group.photos).length,0);
});

test("열린 사진의 목록이 실패하면 시각은 미확인이 되고 최신 목록으로 같은 이미지에서 복구된다",async t=>{
  const [site,other]=manifest.groups,photo=sharedPhoto(site.siteId,{dataset:"simulation",capturedTimestamp:"2026-11-05T13:40:55Z"});
  const otherPhoto=sharedPhoto(other.siteId,{photoId:"second",url:"/api/v1/photos/second/content",
    dataset:"simulation",capturedTimestamp:"2026-11-05T01:00:00Z"});
  const offline=Object.assign(new Error("offline"),{status:503});
  let catalog=Promise.resolve([photo,otherPhoto]);
  const siteRead=sharedDeferred(),otherRead=sharedDeferred();
  const rig=sharedStub({connection:async()=>({mode:"shared",dataset:"simulation"}),listAll:()=>catalog,
    list:siteId=>siteId===site.siteId ? siteRead.promise : otherRead.promise});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api}}),time=()=>ui.find(".cctv-photo-timestamp").textContent;
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);await ui.photos.refreshSharedPhotos();
  ui.photos.openSite(site.siteId);await sharedTick();
  const image=ui.find(".cctv-photo-image");image.dispatchEvent(new ui.w.Event("load"));
  assert.equal(time(),"촬영 시각 2026-11-05 22:40:55 (KST)");
  catalog=Promise.reject(offline);await ui.photos.refreshSharedPhotos({reset:false});
  assert.equal(time(),"촬영 시각 미확인");assert.equal(ui.find(".cctv-photo-image"),image);
  assert.match(ui.find(".cctv-photo-management-status").textContent,/503/);
  catalog=Promise.resolve([photo,otherPhoto]);await ui.photos.refreshSharedPhotos({reset:false});
  assert.equal(time(),"촬영 시각 2026-11-05 22:40:55 (KST)");
  assert.equal(ui.find(".cctv-photo-image"),image);assert.doesNotMatch(ui.find(".cctv-photo-management-status").textContent,/503/);

  // 전체 목록을 잃은 뒤 각 CCTV가 독립적으로 재조회한다. 이전 CCTV의 오류는 현재 CCTV에 적용하지 않는다.
  catalog=Promise.reject(offline);await ui.photos.refreshSharedPhotos({reset:false});
  ui.photos.openSite(site.siteId);await sharedTick();
  ui.photos.openSite(other.siteId);await sharedTick();ui.find(".cctv-photo-image").dispatchEvent(new ui.w.Event("load"));
  assert.equal(time(),"촬영 시각 미확인");
  otherRead.resolve([otherPhoto]);await sharedTick();
  assert.equal(time(),"촬영 시각 2026-11-05 10:00:00 (KST)");
  siteRead.reject(offline);await sharedTick();
  assert.equal(time(),"촬영 시각 2026-11-05 10:00:00 (KST)");
  assert.doesNotMatch(ui.find(".cctv-photo-management-status").textContent,/503/);
});

for(const outcome of ["성공","실패"]){
test(`지점 목록이 새 사진을 확인한 뒤 도착한 이전 전체 목록 ${outcome} 응답은 시각을 바꾸지 않는다`,async t=>{
  const site=manifest.groups[0].siteId,photo=sharedPhoto(site,{dataset:"simulation",capturedTimestamp:"2026-11-05T00:00:00Z"});
  const replacement={...photo,version:2,capturedTimestamp:"2026-11-05T01:00:00Z"};
  const previous=sharedDeferred(),offline=Object.assign(new Error("offline"),{status:503});
  const rig=sharedStub({connection:async()=>({mode:"shared",dataset:"simulation"}),listAll:async()=>[photo],list:async()=>[replacement]});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);await ui.photos.refreshSharedPhotos();
  rig.api.listAll=async()=>{throw offline;};await ui.photos.refreshSharedPhotos({reset:false});
  rig.api.listAll=()=>previous.promise;
  const loading=ui.photos.refreshSharedPhotos({reset:false});await sharedTick();
  ui.photos.openSite(site);await sharedTick();ui.find(".cctv-photo-image").dispatchEvent(new ui.w.Event("load"));
  assert.equal(ui.find(".cctv-photo-timestamp").textContent,"촬영 시각 2026-11-05 10:00:00 (KST)");
  if(outcome==="성공")previous.resolve([photo]);else previous.reject(offline);
  await loading;
  assert.equal(ui.find(".cctv-photo-timestamp").textContent,"촬영 시각 2026-11-05 10:00:00 (KST)");
  assert.doesNotMatch(ui.find(".cctv-photo-management-status").textContent,/503/);
});
}

test("전체 목록이 새 촬영 시각을 확인한 뒤 도착한 이전 지점 응답은 현재 사진과 시각을 보존한다",async t=>{
  const site=manifest.groups[0].siteId,old=sharedPhoto(site,{dataset:"simulation",capturedTimestamp:"2026-11-04T00:00:00Z"});
  const current={...old,version:2,capturedTimestamp:"2026-11-05T01:00:00Z"};
  const pending=sharedDeferred();
  const rig=sharedStub({connection:async()=>({mode:"shared",dataset:"simulation"}),list:()=>pending.promise,listAll:async()=>[current]});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  ui.photos.openSite(site);await sharedTick();
  await ui.photos.refreshSharedPhotos({reset:false});await sharedTick();
  const image=ui.find(".cctv-photo-image");image.dispatchEvent(new ui.w.Event("load"));
  pending.resolve([old]);await sharedTick();
  assert.equal(ui.find(".cctv-photo-image"),image);
  assert.equal(ui.find(".cctv-photo-timestamp").textContent,"촬영 시각 2026-11-05 10:00:00 (KST)");
  assert.equal(ui.find(".cctv-photo-management-status").textContent,"");
});

// 합성 사진과 메모리 저장소로 새 페이지의 실제 로컬 API→접속 어댑터→카탈로그→경로 창을 확인한다.
// IndexedDB 브라우저 동작이나 실제 AI 정확도를 검사하는 자료는 아니다.
function localRestoreFixture(t,{loadError=null}={}){
  const rows=new Map();
  const store={
    async list(){if(loadError)throw loadError;return [...rows.values()].map(row=>structuredClone(row));},
    async update(id,change){const row=change(structuredClone(rows.get(id) ?? null));rows.set(id,structuredClone(row));return structuredClone(row);},
  };
  const createLocal=()=>createLocalCctvPhotoApi({store,getRoads:()=>segments,inspect:async()=>({width:800,height:800}),
    fetchImpl:async()=>Response.json({error:"합성 검사: 분석 서버 없음"},{status:503}),
    urlApi:()=>({createObjectURL:()=>"blob:restored-photo",revokeObjectURL(){}})});
  const writer=createLocal();t.after(()=>writer.destroy());
  const access=createCctvPhotoAccess({fetchImpl:async()=>Response.json({mode:"local"}),createLocal});
  t.after(()=>access.destroy());
  return {writer,access,store};
}

test("#519 실제 로컬 저장의 파일 교체는 방위를 비우고 현재 파일에 다시 기록한 방향만 강조한다",async t=>{
  const {writer,access}=localRestoreFixture(t),group=manifest.groups[0],original=group.photos[0];
  const roadId=roadByPhoto.get(original.url),input={siteId:group.siteId,roadId,label:"교체 사진",capturedAt:"2026-10-23",
    sourcePhotoRef:original.url.replace(/^\.\//,"")};
  let result=await writer.save({...input,file:new File(["synthetic south photo"],"south.jpg",{type:"image/jpeg"})});
  const ui=setup(t,{supportOptions:{sharedApi:access}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  await ui.photos.refreshSharedPhotos();
  ui.photos.openSite(group.siteId,{photoUrls:[result.photo.url]});await sharedTick();
  const wholeRoad=()=>{
    assert.deepEqual(ui.nearbySource.data.features,[]);
    for(const layer of ui.roadLayers.values())assert.deepEqual(layer.filter,["==",["get","seg_uid"],roadId]);
  };
  wholeRoad();
  const update=async patch=>{
    result=await writer.save({...input,photoId:result.photo.photoId,expectedVersion:result.photo.version,...patch});
    await ui.photos.refreshSharedPhotos({reset:false});await sharedTick();
  };
  await update({viewBearingDeg:180});
  const site=cctvs.features.find(feature=>feature.properties.cctv_site_id===group.siteId).geometry.coordinates;
  const southRoad=()=>{
    const latitudes=ui.nearbySource.data.features.flatMap(feature=>feature.geometry.coordinates.map(point=>point[1]));
    assert.ok(latitudes.length>1 && latitudes.every(lat=>lat<=site[1]+1e-9));
    for(const layer of ui.roadLayers.values())assert.deepEqual(layer.filter,["==",["get","seg_uid"],""]);
  };
  southRoad();
  await update({label:"사진 파일은 그대로 두고 설명만 수정"});southRoad();
  await update({file:new File(["different synthetic photo"],"changed.jpg",{type:"image/jpeg"})});wholeRoad();
});

test("로컬 사진 보관함을 다시 열면 CCTV 클릭 전 경로 창에 저장 사진과 원본 교체본을 복원한다",async t=>{
  const {writer,access,store}=localRestoreFixture(t),group=manifest.groups[0],original=group.photos[0];
  const roadId=roadByPhoto.get(original.url),site=siteWithoutPhotos.properties.cctv_site_id;
  const input={roadId,label:"복원할 사진",capturedAt:"2026-10-23",file:new File(["synthetic photo"],"photo.jpg",{type:"image/jpeg"})};
  const added=await writer.save({...input,siteId:site});
  const replaced=await writer.save({...input,siteId:group.siteId,sourcePhotoRef:original.url.replace(/^\.\//,"")});
  const directed=await writer.save({...input,siteId:group.siteId,label:"방향을 기록한 사진",viewBearingDeg:original.viewBearingDeg});
  assert.equal(added.ok,true);assert.equal(replaced.ok,true);writer.destroy();
  const gate=sharedDeferred(),read=store.list;t.after(()=>gate.resolve());
  store.list=async()=>{await gate.promise;return read();};
  let route;t.after(()=>route?.destroy());
  const ui=setup(t,{supportOptions:{sharedApi:access}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  assert.equal(ui.photos.getCatalog().status,"loading","공개 사진만 읽은 시점에는 복원이 완료되지 않았다");
  const restoring=ui.photos.refreshSharedPhotos();await sharedTick();
  assert.equal(ui.photos.getCatalog().status,"loading","보관함 읽기가 끝날 때까지 사진 없음으로 표시하지 않는다");
  gate.resolve();await restoring;
  const catalog=ui.photos.getCatalog(),photos=catalog.groups.flatMap(item=>item.photos);
  assert.equal(catalog.status,"ready");assert.equal(photos.length,gallery.length+2);
  assert.ok(photos.some(photo=>photo.photoId===added.photo.photoId));
  assert.ok(photos.some(photo=>photo.photoId===replaced.photo.photoId));
  assert.equal(photos.some(photo=>photo.url===original.url),false,"배포 원본은 해당 로컬 교체본 한 장으로 바뀐다");
  assert.equal(catalog.roadLinks.get(added.photo.url),roadId);
  assert.equal(catalog.roadLinks.get(replaced.photo.url),roadId);
  assert.equal((await access.readWidths("/catalog")).roads.flatMap(road=>road.observations).length,3);
  route=createRouteReview({photos:ui.photos,resolvePhotoSource:ui.photos.resolvePhotoSource,getCctvFeatures:()=>cctvs.features,
    review:{getState:()=>({enabled:false,message:"합성 경로 검사"}),subscribe:()=>()=>{}}});
  const feature=segments.find(item=>item.properties.seg_uid===roadId);
  route.setRoute({ok:true,features:[{...feature,properties:{...feature.properties,demo_verdict:"needs_cv"}}]},"restored-route");
  // 노랑 구간 창은 경로 구간을 비추는 방향이 확인된 사진만 붙인다(DECISIONS §433). 촬영 방향 기록이 없는 새 로컬 사진과,
  // 원본과 파일이 달라 원본의 방향 기록을 쓸 수 없는 교체본은 붙지 않는다. 방향이 기록된 배포 사진 한 장과,
  // 등록할 때 방향을 기록한 로컬 사진(§434)이 남는다.
  assert.equal(directed.ok,true);assert.equal(route.roads()[0].photoCount,2);
  assert.equal(ui.photos.getSelectedSiteId(),null);assert.equal(ui.flights.length,0,"복원을 위해 CCTV를 선택하거나 지도를 이동하지 않는다");
});

test("로컬 보관함 복원 실패는 경로 카탈로그를 사진 없음으로 완료하지 않는다",async t=>{
  const {access}=localRestoreFixture(t,{loadError:new Error("브라우저 사진 저장소 읽기 실패")});
  const ui=setup(t,{supportOptions:{sharedApi:access}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  await ui.photos.refreshSharedPhotos();
  assert.equal(ui.photos.getCatalog().status,"error");
  await ui.photos.refreshSharedPhotos({reset:false});
  assert.equal(ui.photos.getCatalog().status,"error","후속 폭 조회 알림도 복원 실패를 지우지 않는다");
});


test("공유 분석 실패의 구체적 사유를 안전한 텍스트로 표시한다",async t=>{
  const photo=sharedPhoto(siteWithoutPhotos.properties.cctv_site_id),rig=sharedStub({list:async()=>[photo]});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);sharedLogin(ui);
  ui.fire("m-cctv-sign",siteWithoutPhotos.properties);await sharedTick();
  const reason="도로 경계 단서가 부족합니다. <img src=x onerror=alert(1)>";
  rig.emit({photo,analysis:{status:"failed",reason_message:reason,result:{reason_message:reason}}});
  const status=ui.find(".cctv-photo-management-status");
  assert.ok(status.textContent.includes(reason));
  assert.equal(status.querySelector("img"),null);
  rig.emit({photo,analysis:{status:"failed",result:{reason_message:"전체 도로 영역을 지정해 주세요."}}});
  assert.match(status.textContent,/전체 도로 영역을 지정해 주세요/);
  rig.emit({photo,analysis:{status:"failed",is_current:false,reason_message:reason}});
  assert.match(status.textContent,/이전 분석은 적용하지 않습니다/);
  assert.ok(!status.textContent.includes(reason));
});

// 합성 공통 API 사진·작업으로 결과와 표시의 연결을 검사한다. 실제 AI/서버 실행은 아니다.
async function analysisSyncFixture(t,{photos=null,supportOptions={}}={}){
  const first=sharedPhoto(undefined,{dataset:"simulation",sourceKind:"simulation"});
  let records=photos || [first];
  const rig=sharedStub({connection:async()=>({mode:"shared",dataset:"simulation"}),
    listAll:async()=>structuredClone(records),list:async site=>structuredClone(records.filter(photo=>photo.siteId===site))});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api,analysis:true,autoFocus:false,...supportOptions}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  await ui.photos.refreshSharedPhotos();
  return {...ui,rig,first,setRecords:next=>{records=next;}};
}
const completedAnalysis=(photo,id="result-new")=>({photo_id:photo.photoId,version:photo.version,status:"succeeded",
  result:{publication_status:"published",analysis_result_id:id,road_segment_id:photo.roadId}});

test("같은 공유 사진의 재분석 완료는 열린 분석 그림을 갱신하고 이후 목록 조회에서 근거를 유지한다",async t=>{
  const ui=await analysisSyncFixture(t),photo=ui.first;
  ui.photos.openSite(photo.siteId,{photoUrls:[photo.url]});await sharedTick();
  ui.find('[data-evidence="measurement"]').click();await sharedTick();
  const before=ui.requests.filter(request=>request.url==="/api/road-widths").length;
  assert.equal(ui.photos.applyAnalysis({photo,analysis:completedAnalysis(photo),requestSequence:2}),true);
  await sharedTick();
  assert.equal(ui.requests.filter(request=>request.url==="/api/road-widths").length,before+1);
  const image=ui.find(".cctv-photo-image");
  await ui.photos.refreshSharedPhotos({reset:false});await sharedTick();
  assert.equal(ui.find(".cctv-photo-image"),image,"분석 필드 없는 같은 목록은 재분석 상태를 지우지 않는다");
  assert.equal(ui.photos.getCatalog().groups.flatMap(group=>group.photos)[0].analysis.result.analysis_result_id,"result-new");
  assert.equal(ui.flights.length,0,"완료 갱신은 지도를 움직이지 않는다");
});

test("완료 사진은 같은 CCTV·도로의 열린 사진만 교체하고 다른 도로·CCTV·닫힌 창의 선택을 보존한다",async t=>{
  const first=sharedPhoto(undefined,{dataset:"simulation",sourceKind:"simulation"});
  const otherRoad=sharedPhoto(first.siteId,{...first,photoId:"other-road",url:"/api/v1/photos/other-road/content",
    roadId:segments[1].properties.seg_uid});
  const otherSite=sharedPhoto(manifest.groups[1].siteId,{...first,siteId:manifest.groups[1].siteId,
    photoId:"other-site",url:"/api/v1/photos/other-site/content"});
  const ui=await analysisSyncFixture(t,{photos:[first,otherRoad,otherSite]});
  ui.photos.openSite(first.siteId,{photoUrls:[first.url]});await sharedTick();
  const next={...first,photoId:"next-capture",url:"/api/v1/photos/next-capture/content",label:"이번 촬영"};
  assert.equal(ui.photos.applyAnalysis({photo:next,analysis:completedAnalysis(next),requestSequence:1}),true);
  await sharedTick();assert.equal(ui.find(".cctv-photo-image").src,"blob:next-capture");
  for(const selected of [otherRoad,otherSite]){
    ui.photos.openSite(selected.siteId,{photoUrls:[selected.url]});await sharedTick();
    const image=ui.find(".cctv-photo-image");
    assert.equal(ui.photos.applyAnalysis({photo:next,analysis:completedAnalysis(next,"newer"),requestSequence:2}),true);
    await sharedTick();assert.equal(ui.find(".cctv-photo-image"),image);
  }
  ui.photos.closePhotosForOverview();assert.equal(ui.find("dialog").open,false);
  assert.equal(ui.photos.applyAnalysis({photo:next,analysis:completedAnalysis(next,"latest"),requestSequence:3}),true);
  assert.equal(ui.find("dialog").open,false,"완료 알림은 닫은 사진창을 다시 열지 않는다");
});

test("사진 완료 적용은 다른 데이터셋·구버전·이전 요청·게시되지 않은 결과를 거부한다",async t=>{
  const ui=await analysisSyncFixture(t),photo={...ui.first,version:2,url:"/api/v1/photos/shared-a/content?version=2"};
  assert.equal(ui.photos.applyAnalysis({photo,analysis:completedAnalysis(photo),requestSequence:10}),true);
  const current=()=>ui.photos.getCatalog().groups.flatMap(group=>group.photos).find(item=>item.photoId===photo.photoId);
  for(const event of [
    {photo:{...photo,dataset:"real"},analysis:completedAnalysis(photo),requestSequence:11},
    {photo:ui.first,analysis:completedAnalysis(ui.first),requestSequence:11},
    {photo,analysis:completedAnalysis(photo,"older"),requestSequence:9},
    {photo,analysis:{...completedAnalysis(photo),is_current:false},requestSequence:11},
    {photo,analysis:{...completedAnalysis(photo),photo_id:"different-photo"},requestSequence:11},
    {photo,analysis:{...completedAnalysis(photo),result:{publication_status:"history_only"}},requestSequence:11},
  ])assert.equal(ui.photos.applyAnalysis(event),false);
  assert.equal(current().version,2);assert.equal(current().analysis.result.analysis_result_id,"result-new");
  ui.setRecords([{...photo,version:3,url:"/api/v1/photos/shared-a/content?version=3"}]);
  await ui.photos.refreshSharedPhotos({reset:false});
  assert.equal(current().version,3);assert.equal(current().analysis,undefined,"새 사진 버전에 이전 분석을 물려주지 않는다");
});

test("진행 중인 목록의 늦은 응답은 같은 버전의 방금 완료된 사진 분석을 덮지 않는다",async t=>{
  const ui=await analysisSyncFixture(t),photo=ui.first,gate=sharedDeferred();
  ui.rig.api.listAll=()=>gate.promise;
  const loading=ui.photos.refreshSharedPhotos({reset:false});await sharedTick();
  assert.equal(ui.photos.applyAnalysis({photo,analysis:completedAnalysis(photo),requestSequence:1}),true);
  gate.resolve([{...photo,analysis:null}]);await loading;
  const result=ui.photos.getCatalog().groups.flatMap(group=>group.photos)[0];
  assert.equal(result.analysis.result.analysis_result_id,"result-new");
});

function capturePhoto(contextId="context-a",requestId="request-a",{item={},...extra}={}){
  const photo=sharedPhoto(undefined,{photoId:"capture-a",dataset:"simulation",sourceKind:"simulation",...extra});
  photo.url=`/api/v1/photos/${photo.photoId}/content?version=${photo.version}`;
  return {...photo,captureContextId:contextId,captureRequestId:requestId,captureItem:{camera_id:photo.siteId,
    direction_id:"north",road_segment_id:photo.roadId,client_run_id:"capture-run",analysis_status:"pending",
    photo_id:photo.photoId,captured_at:"2026-10-29T01:00:00Z",scene_version:"scene-v2",...item}};
}
const catalogPhotos=ui=>ui.photos.getCatalog().groups.flatMap(group=>group.photos);

function missedCaptureFixture(ui,group,roadId){
  const config={scenarioId:"scene-a",configId:"config-a",vehicleProfileId:"vehicle-a"};
  const saved=(photoId,capturedTimestamp)=>sharedPhoto(group.siteId,{photoId,capturedTimestamp,roadId,
    capturedAt:capturedTimestamp.slice(0,10),dataset:"simulation",sourceKind:"simulation",scenarioId:config.scenarioId,
    url:`/api/v1/photos/${photoId}/content?version=1`});
  const fresh=capturePhoto("context-a","request-b",{siteId:group.siteId,roadId,item:{captured_at:"2026-11-12T04:00:00Z"}});
  const results=createCaptureResults({photos:ui.photos,roadWidths:{setCaptureScope(){},setCaptureEvidence(){},refreshShared(){}},
    request:async path=>{
      assert.equal(path,`/photos/${fresh.photoId}`);
      return {photo_id:fresh.photoId,version:fresh.version,camera_id:group.siteId,road_segment_id:roadId,
        source_kind:"simulation",scenario_id:config.scenarioId,scene_version:fresh.captureItem.scene_version,
        captured_at:fresh.captureItem.captured_at};
    }});
  results.begin({contextId:"context-a",config,cameraIds:[group.siteId]});
  const apply=(requestId,version,status,items=[])=>results.apply({capture_request_id:requestId,context_id:"context-a",
    vehicle_profile_id:config.vehicleProfileId,config_id:config.configId,scenario_id:config.scenarioId,
    camera_ids:[group.siteId],items,version,status},{contextId:"context-a"});
  return {apply,results,saved,fresh};
}

// 3D가 받지 않은 요청은 서버의 만료 응답에도 방향·사진 항목이 없다.
// 신고 화면의 결과 전달기를 그대로 써서 창을 열기 전과 연 뒤 만료되는 두 경우를 검사한다.
for(const entry of ["지도 마커","경로 목록"]){
  test(`#347 ${entry}에서 빈 회차가 만료되면 실제 촬영 시각과 마지막 저장 사진·미수신 안내를 함께 표시한다`,async t=>{
    const ui=await analysisSyncFixture(t),group=manifest.groups[0];
    const roadId=roadByPhoto.get(group.photos[0].url);
    const road=segments.find(feature=>feature.properties.seg_uid===roadId);
    const route=createRoutePhotos({photos:ui.photos,getNearbyCctvs:()=>({cctvFeatures:cctvs.features,radiusM:25})});
    t.after(()=>route.destroy());
    const {apply,results,saved,fresh}=missedCaptureFixture(ui,group,roadId);
    const latest=saved("last-saved","2026-11-05T13:40:55Z");
    const lists=[];
    ui.rig.api.list=async(siteId,{scenarioId})=>{
      lists.push([siteId,scenarioId]);
      return [saved("older","2026-11-05T11:00:00Z"),latest,saved("oldest","2026-11-04T23:00:00Z")];
    };
    await apply("request-a",1,"pending");
    route.setRoute({ok:true,features:[road]},"route-a");
    if(entry==="지도 마커"){
      ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});await sharedTick();
      assert.equal(ui.find(".cctv-photo-image")?.src,"blob:last-saved","만료 전에도 저장 사진을 열 수 있다");
      assert.match(ui.find(".cctv-photo-management-status").textContent,/아직 받지 못/);
    }
    await apply("request-a",1,"expired");
    if(entry==="경로 목록")assert.equal(route.handleAction(`route-photo:${group.siteId}`),true);
    await sharedTick();
    const popup=ui.find("dialog"),image=ui.find(".cctv-photo-image");
    assert.equal(popup?.open,true);
    assert.ok(lists.length>0 && lists.every(([site,scenario])=>site===group.siteId && scenario==="scene-a"),
      "선택한 CCTV와 시나리오에 한정해 저장 목록을 읽는다");
    assert.equal(image?.src,"blob:last-saved","응답 순서와 관계없이 가장 최근에 촬영한 한 장");
    image.dispatchEvent(new ui.w.Event("load"));
    assert.equal(image.hidden,false);
    assert.equal(ui.find(".cctv-photo-timestamp").textContent,"촬영 시각 2026-11-05 22:40:55 (KST)");
    assert.match(ui.find(".cctv-photo-fact-status").textContent,/마지막 저장 사진/);
    assert.match(ui.find(".cctv-photo-management-status").textContent,/만료.*새 사진을 받지 못/);
    assert.equal(ui.find('[data-evidence="segformer"]').hidden,true,"과거 사진을 새 분석 근거로 조작할 수 없다");
    assert.deepEqual(catalogPhotos(ui),[],"저장 사진을 현재 회차의 사진으로 집계하지 않는다");

    results.beginRound("request-b");
    await apply("request-b",2,"running",[fresh.captureItem]);await sharedTick();
    assert.equal(popup.open,true);
    assert.equal(ui.find(".cctv-photo-image")?.src,`blob:${fresh.photoId}`,"열린 창에서 새 사진이 우선한다");
    assert.doesNotMatch(ui.find(".cctv-photo-management-status").textContent,/미수신|받지 못/);
    assert.deepEqual(catalogPhotos(ui).map(item=>item.photoId),[fresh.photoId]);
  });
}

test("#347 만료 뒤 시작한 저장 목록 조회가 늦게 끝나도 다음 회차의 새 사진을 덮지 않는다",async t=>{
  const ui=await analysisSyncFixture(t),group=manifest.groups[0],gate=sharedDeferred();
  const {apply,results,saved,fresh}=missedCaptureFixture(ui,group,roadByPhoto.get(group.photos[0].url));
  let reads=0;
  ui.rig.api.list=()=>{reads++;return gate.promise;};
  await apply("request-a",1,"expired");
  ui.fire("m-cctv-sign",{cctv_site_id:group.siteId});await sharedTick();
  assert.ok(reads>0,"저장 목록 조회가 시작된 상태");
  results.beginRound("request-b");
  await apply("request-b",2,"running",[fresh.captureItem]);await sharedTick();
  const image=ui.find(".cctv-photo-image");
  assert.equal(image?.src,`blob:${fresh.photoId}`);
  gate.resolve([saved("late","2026-11-05T13:40:55Z")]);await sharedTick();
  assert.equal(ui.find(".cctv-photo-image"),image);
  assert.doesNotMatch(ui.find(".cctv-photo-management-status").textContent,/미수신|받지 못/);
});

test("#347 이전 회차에서 보던 방향은 같은 도로에 더 최근 사진이 있어도 확인한 방향 사진만 이어서 표시한다",async t=>{
  const ui=await analysisSyncFixture(t),group=manifest.groups[0];
  const {apply,results,saved,fresh}=missedCaptureFixture(ui,group,roadByPhoto.get(group.photos[0].url));
  await apply("request-a",2,"running",[fresh.captureItem]);
  ui.photos.openSite(group.siteId,{photoUrls:[fresh.url],preferredPhotoUrl:fresh.url});await sharedTick();
  assert.equal(ui.find(".cctv-photo-image")?.src,`blob:${fresh.photoId}`);
  // 저장 목록에는 direction_id가 없다. 같은 도로·CCTV만으로 방향 일치를 추측하지 않는다.
  ui.rig.api.list=async()=>[saved("unknown-direction","2026-11-12T04:05:00Z"),
    saved(fresh.photoId,fresh.captureItem.captured_at)];
  results.beginRound("request-b");
  await apply("request-b",1,"expired");await sharedTick();
  assert.equal(ui.find(".cctv-photo-image")?.src,`blob:${fresh.photoId}`);
  assert.match(ui.find(".cctv-photo-management-status").textContent,/만료.*새 사진을 받지 못/);
  assert.deepEqual(catalogPhotos(ui).map(photo=>photo.photoId),[fresh.photoId],"확인한 이전 회차 사진은 표시 목록에 남긴다");
  assert.equal(ui.photos.getCatalog().captureScope.requestId,"request-a","표시 사진의 원래 회차를 유지한다");
  ui.photos.closePhotosForOverview();
  assert.equal(ui.find(".cctv-photo-image"),null,"창을 닫을 때 해제한 임시 주소를 가진 이미지를 남기지 않는다");
});

test("도착지 목록과 열린 사진창은 경로 구간을 비추는 방향만 쓰고 사진 대기와 상황 종료를 구분한다",async t=>{
  const ui=await analysisSyncFixture(t);
  const group=manifest.groups[0],roadId=roadByPhoto.get(group.photos[0].url);
  const index=cctvs.features.findIndex(f=>f.properties.cctv_site_id===group.siteId);
  const makePhoto=(requestId,photoId,road=roadId,side="north")=>capturePhoto("context-a",requestId,{
    photoId,roadId:road,item:{direction_id:`gis-cctv-site-${index}:${road}:${side}`}});
  const photo=makePhoto("request-a","capture-a");
  const camera=cctvs.features.find(feature=>feature.properties.cctv_site_id===photo.siteId);
  const view=createRoutePhotos({photos:ui.photos,
    getNearbyCctvs:()=>({cctvFeatures:cctvs.features,radiusM:25}),
    distance:(a,b)=>Math.hypot(b[0]-a[0],b[1]-a[1])*111320,
    openGridWindow:()=>null});
  t.after(()=>view.destroy());
  const options={endpointsKey:"dispatch-a",destination:camera.geometry.coordinates};
  view.setRoute({ok:false},"safe",options);
  assert.deepEqual(view.gridSites(),[],"경로가 없으면 반경만으로 표시할 CCTV를 정하지 않는다");
  const route={ok:true,features:[segments.find(f=>f.properties.seg_uid===roadId)]};
  view.setRoute(route,"safe",options);

  ui.photos.setCaptureScope({contextId:"context-a",requestId:"request-a"});
  assert.equal(ui.photos.getCatalog().dataset,"simulation");
  const copiedScope=ui.photos.getCatalog().captureScope;
  copiedScope.requestId="outside-mutation";
  const direction={camera_id:photo.siteId,direction_id:photo.captureItem.direction_id,road_segment_id:roadId};
  ui.photos.replaceCapturePhotos({contextId:"context-a",requestId:"request-a",version:1,photos:[],directions:[direction]});
  assert.deepEqual(view.gridSites(),[{siteId:photo.siteId,order:1,photoCount:0}],"3D가 보고한 경로 방향은 사진보다 먼저 보인다");
  assert.equal(ui.photos.replaceCapturePhotos({contextId:"context-a",requestId:"request-a",version:1,photos:[photo]}),true);
  assert.equal(view.gridSites()[0].photoCount,1,"카탈로그 구독으로 이번 회차 사진을 붙인다");

  ui.photos.openSite(photo.siteId);await sharedTick();
  ui.find(".cctv-photo-info-toggle").dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true,cancelable:true}));
  await sharedTick();
  assert.equal(ui.find(".cctv-photo-image").src,"blob:capture-a");
  assert.match(ui.find("dialog").textContent,/추천 경로 구간/);
  const otherRoad=makePhoto("request-a","capture-other-road","other-road","south");
  assert.equal(ui.photos.replaceCapturePhotos({contextId:"context-a",requestId:"request-a",version:2,
    photos:[photo,otherRoad]}),true);
  await sharedTick();
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 1",
    "같은 CCTV라도 경로 밖 도로의 새 사진은 열려 있는 사진창에 들어가지 않는다");
  assert.equal(ui.find(".cctv-photo-image").src,"blob:capture-a","선택한 사진은 유지한다");
  ui.photos.holdShared();
  assert.equal(view.gridSites()[0].photoCount,1,"상황 종료는 마지막 회차의 경로 방향 사진을 남긴다");
  assert.equal(ui.find("dialog").open,true);

  ui.photos.setCaptureScope({contextId:"context-a",requestId:"request-next"});
  assert.equal(view.gridSites()[0].photoCount,1,"새 회차 사진이 오기 전에는 마지막 경로 사진을 남긴다");
  const nextOther=makePhoto("request-next","next-other","other-road","south");
  ui.photos.replaceCapturePhotos({contextId:"context-a",requestId:"request-next",version:1,photos:[nextOther]});
  await sharedTick();
  assert.equal(ui.find(".cctv-photo-image"),null,"선택 방향이 아직 없으면 다른 도로 사진으로 대신하지 않는다");
  const nextPhoto=makePhoto("request-next","next-north");
  ui.photos.replaceCapturePhotos({contextId:"context-a",requestId:"request-next",version:2,photos:[nextPhoto,nextOther]});
  await sharedTick();
  assert.equal(ui.find(".cctv-photo-image").src,"blob:next-north");
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 1","새 회차에서도 일치하는 사진만 연다");

  ui.photos.openSite(nextPhoto.siteId,{photoUrls:[nextPhoto.url],scopeLabel:"추천 경로"});
  ui.photos.replaceCapturePhotos({contextId:"context-a",requestId:"request-next",version:3,photos:[nextPhoto,nextOther]});
  await sharedTick();
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 1","기존 경로 사진 열기로 돌아오면 도로 범위도 복원한다");

  ui.photos.setCaptureScope({contextId:"context-b",requestId:"request-b"});
  assert.deepEqual(view.gridSites(),[],"새 촬영 문맥은 이전 방향과 사진을 비운다");
  assert.equal(ui.photos.replaceCapturePhotos({contextId:"context-a",requestId:"request-a",version:2,photos:[photo]}),false);
  assert.deepEqual(view.gridSites(),[],"늦은 이전 회차가 목록으로 되돌아오지 않는다");
});

test("촬영 scope는 과거 사진을 비우고 분석 전 등록 사진부터 현재 촬영시각으로 표시한다",async t=>{
  const ui=await analysisSyncFixture(t),photo=capturePhoto();
  ui.photos.openSite(ui.first.siteId);await sharedTick();
  assert.equal(ui.photos.setCaptureScope({contextId:"context-a",requestId:null}),true);
  assert.equal(ui.find("dialog").open,false);assert.deepEqual(catalogPhotos(ui),[]);
  assert.equal(ui.photos.replaceCapturePhotos({contextId:"context-a",requestId:"request-a",version:1,photos:[photo]}),false);
  ui.photos.setCaptureScope({contextId:"context-a",requestId:"request-a"});
  assert.equal(ui.photos.replaceCapturePhotos({contextId:"context-a",requestId:"request-a",version:1,photos:[photo]}),true);
  assert.deepEqual(catalogPhotos(ui).map(item=>item.photoId),[photo.photoId]);
  assert.equal(ui.photos.openSite(photo.siteId,{photoUrls:[photo.url]}),true);await sharedTick();
  assert.equal(ui.find(".cctv-photo-image").src,"blob:capture-a");
  assert.equal(ui.find(".cctv-photo-captured").textContent,"2026-10-29T01:00:00Z");
  assert.match(ui.find(".cctv-photo-capture-basis").textContent,/방향 north · 장면 scene-v2/);
  assert.equal(catalogPhotos(ui)[0].captureItem.analysis_status,"pending");
});

test("촬영 scope와 일반 공유 사진 모두 사진창에서 직접 분석 API를 호출하지 않는다(2026-10-29 버튼 제거)",async t=>{
  const ui=await analysisSyncFixture(t),photo=capturePhoto(),analyses=[];
  ui.rig.api.analyze=async selected=>{analyses.push(selected.photoId);return {status:"queued"};};
  ui.photos.setCaptureScope({contextId:"context-a",requestId:"request-a"});
  ui.photos.replaceCapturePhotos({contextId:"context-a",requestId:"request-a",version:1,photos:[photo]});
  ui.photos.openSite(photo.siteId);await sharedTick();
  assert.equal(ui.find('[data-photo-manage="analyze"]'),null);
  ui.photos.setCaptureScope(null);await ui.photos.refreshSharedPhotos();
  ui.photos.openSite(ui.first.siteId,{photoUrls:[ui.first.url]});await sharedTick();
  assert.equal(ui.find('[data-photo-manage="analyze"]'),null);
  assert.deepEqual(analyses,[],"사진창은 공유 사진의 직접 분석을 요청하지 않는다");
});

test("촬영 scope는 전역 목록·CCTV 클릭·늦은 옛 목록·직접 분석 결과의 유입을 차단한다",async t=>{
  const ui=await analysisSyncFixture(t),gate=sharedDeferred(),photo=capturePhoto();let lists=0,all=0;
  ui.rig.api.listAll=()=>{all++;return gate.promise;};
  ui.rig.api.list=async()=>{lists++;return [ui.first];};
  const old=ui.photos.refreshSharedPhotos({reset:false});await sharedTick();
  ui.photos.setCaptureScope({contextId:"context-a",requestId:"request-a"});
  ui.photos.replaceCapturePhotos({contextId:"context-a",requestId:"request-a",version:1,photos:[photo]});
  await ui.photos.refreshSharedPhotos();await ui.photos.refreshSharedPhotos({reset:false});
  ui.fire("m-cctv-sign",{cctv_site_id:manifest.groups[1].siteId});await sharedTick();
  assert.equal(ui.find(".cctv-photo-image"),null,"다른 CCTV의 과거 사진을 대신 열지 않는다");
  assert.equal(lists,0);assert.equal(all,1,"scope에서는 새로운 전역 조회를 시작하지 않는다");
  assert.equal(ui.photos.applyAnalysis({photo:ui.first,analysis:completedAnalysis(ui.first),requestSequence:99}),false);
  gate.resolve([ui.first]);await old;
  assert.deepEqual(catalogPhotos(ui).map(item=>item.photoId),[photo.photoId]);
});

test("촬영 scope는 다른 context·회차·낮은 버전·사진 대응 오류를 거부하고 동일 재전송은 유지한다",async t=>{
  const ui=await analysisSyncFixture(t),photo=capturePhoto();
  ui.photos.setCaptureScope({contextId:"context-a",requestId:"request-a"});
  const snapshot={contextId:"context-a",requestId:"request-a",version:2,photos:[photo]};
  assert.equal(ui.photos.replaceCapturePhotos(snapshot),true);
  ui.photos.openSite(photo.siteId);await sharedTick();const image=ui.find(".cctv-photo-image");
  assert.equal(ui.photos.replaceCapturePhotos(structuredClone(snapshot)),true);
  for(const invalid of [
    {...snapshot,contextId:"old-context"}, {...snapshot,requestId:"old-request"}, {...snapshot,version:1},
    {...snapshot,version:3,photos:[{...photo,dataset:"real"}]},
    {...snapshot,version:3,photos:[{...photo,captureItem:{...photo.captureItem,photo_id:"another"}}]},
    {...snapshot,version:3,photos:[{...photo,captureRequestId:"old-request"}]},
  ])assert.equal(ui.photos.replaceCapturePhotos(invalid),false);
  await sharedTick();assert.equal(ui.find(".cctv-photo-image"),image);
  assert.deepEqual(catalogPhotos(ui).map(item=>item.photoId),[photo.photoId]);
});

test("같은 context 다음 촬영은 마지막 사진·도로·방향을 유지하고 새 사진이 도착하면 교체한다",async t=>{
  const ui=await analysisSyncFixture(t),first=capturePhoto(),next=capturePhoto("context-a","request-b",{photoId:"capture-b"});
  ui.photos.setCaptureScope({contextId:"context-a",requestId:"request-a"});
  ui.photos.replaceCapturePhotos({contextId:"context-a",requestId:"request-a",version:1,photos:[first]});
  ui.photos.openSite(first.siteId);await sharedTick();
  const popup=ui.find("dialog");
  ui.photos.setCaptureScope({contextId:"context-a",requestId:"request-b"});
  assert.equal(ui.find("dialog"),popup);assert.equal(popup.open,true);
  assert.equal(ui.photos.getSelectedSiteId(),first.siteId);assert.equal(ui.find(".cctv-photo-image").src,"blob:capture-a");
  assert.match(ui.find(".cctv-photo-fact-status").textContent,/새 사진 미수신.*마지막 저장 사진/);
  const other=capturePhoto("context-a","request-b",{photoId:"other-road",roadId:segments[1].properties.seg_uid,
    item:{direction_id:"east"}});
  ui.photos.replaceCapturePhotos({contextId:"context-a",requestId:"request-b",version:1,photos:[other]});await sharedTick();
  assert.equal(ui.find(".cctv-photo-image"),null,"현재 방향 미수신을 다른 도로의 사진으로 대신하지 않는다");
  ui.photos.replaceCapturePhotos({contextId:"context-a",requestId:"request-b",version:2,photos:[other,next]});await sharedTick();
  assert.equal(popup.open,true);assert.equal(ui.find(".cctv-photo-image").src,"blob:capture-b");
  assertRoadFilter(ui,next.roadId);assert.equal(ui.flights.length,0);
  ui.photos.setCaptureScope({contextId:"context-b",requestId:"request-c"});
  assert.equal(popup.open,false);assert.equal(ui.photos.getSelectedSiteId(),null);assert.deepEqual(catalogPhotos(ui),[]);
});

test("사진 없는 새 회차와 상황 종료에도 마지막 사진은 남기되 현재 판단·분석에는 쓰지 않는다",async t=>{
  const registered=[],links=[],saves=[];let stateReads=0;
  const review={setPhotos:groups=>registered.push(groups.flatMap(group=>group.photos)),setRoadLinks:rows=>links.push(rows),
    getState(){stateReads++;return {enabled:true};},saveDecision:async(...args)=>{saves.push(args);return {ok:true};}};
  const ui=await analysisSyncFixture(t,{supportOptions:{review}}),first=capturePhoto();
  const initial=structuredClone(first),scope={contextId:"context-a",scenarioId:"scene-a"};
  ui.photos.setCaptureScope({...scope,requestId:"request-a"});
  ui.photos.replaceCapturePhotos({contextId:scope.contextId,requestId:"request-a",version:1,photos:[first]});
  ui.photos.openSite(first.siteId);await sharedTick();
  const popup=ui.find("dialog"),image=ui.find(".cctv-photo-image");
  image.dispatchEvent(new ui.w.Event("load"));
  const timestamp=ui.find(".cctv-photo-timestamp").textContent;
  assert.equal(registered.at(-1)[0].photoId,first.photoId);

  // 실제 자동 회차의 submitting(null) → accepted → pending → cancelled 순서를 재현한다.
  for(const requestId of [null,"request-b"]){
    ui.photos.setCaptureScope({...scope,requestId});await sharedTick();
    assert.equal(ui.find(".cctv-photo-image"),image,"받은 사진과 열린 창을 그대로 유지한다");
    assert.equal(ui.photos.getCatalog().captureScope.requestId,"request-a");
    assert.deepEqual(registered.at(-1),[],"이전 표시 사진은 현재 검수 사진으로 등록하지 않는다");
    assert.deepEqual(links.at(-1),[],"이전 도로 연결도 현재 판단에 등록하지 않는다");
  }
  for(const [version,status] of [[1,"pending"],[2,"cancelled"]]){
    assert.equal(ui.photos.replaceCapturePhotos({contextId:scope.contextId,requestId:"request-b",version,status,photos:[]}),true);
    await sharedTick();assert.equal(ui.find(".cctv-photo-image"),image);
  }
  assert.equal(ui.find(".cctv-photo-timestamp").textContent,timestamp);
  assert.match(ui.find(".cctv-photo-fact-status").textContent,/새 사진 미수신.*마지막 저장 사진/);
  assert.match(ui.find(".cctv-photo-management-status").textContent,/이전 회차의 마지막 사진/);
  assert.equal(ui.find(".cctv-photo-review-panel").hidden,true);
  assert.equal(ui.find('[data-evidence="segformer"]').hidden,true);
  const reads=stateReads;
  ui.find('.cctv-photo-review-decisions input[value="passable"]').dispatchEvent(new ui.w.Event("change",{bubbles:true}));
  await sharedTick();assert.deepEqual(saves,[]);assert.equal(stateReads,reads,"표시용 사진으로 판단 원본 검증도 시작하지 않는다");
  assert.equal(ui.photos.holdShared(),true);await sharedTick();
  assert.equal(popup.open,true);assert.equal(ui.find(".cctv-photo-image"),image);
  assert.deepEqual(catalogPhotos(ui).map(photo=>photo.photoId),[first.photoId]);
  assert.deepEqual(first,initial,"원래 요청 ID와 촬영 시각을 새 회차 값으로 바꾸지 않는다");
  assert.equal(ui.photos.replaceCapturePhotos({contextId:scope.contextId,requestId:"request-a",version:9,photos:[first]}),false);

  ui.photos.releaseShared();
  const next=capturePhoto("context-a","request-b",{photoId:"capture-b"});
  ui.photos.replaceCapturePhotos({contextId:scope.contextId,requestId:"request-b",version:3,photos:[next]});await sharedTick();
  assert.equal(ui.photos.getCatalog().captureScope.requestId,"request-b");
  assert.deepEqual(catalogPhotos(ui).map(photo=>photo.photoId),[next.photoId]);
  assert.equal(ui.find(".cctv-photo-image").src,"blob:capture-b");
  assert.equal(ui.find(".cctv-photo-review-panel").hidden,false,"새로 받은 사진은 종전 검수 흐름으로 돌아간다");
});

for(const change of ["context","scenario","vehicle/config"]){
  test(`마지막 사진 보존은 다른 ${change} 설정으로 넘어갈 때 정리한다`,async t=>{
    const ui=await analysisSyncFixture(t),photo=capturePhoto();
    const scope={contextId:"context-a",scenarioId:"scene-a"};
    ui.photos.setCaptureScope({...scope,requestId:"request-a"});
    ui.photos.replaceCapturePhotos({contextId:scope.contextId,requestId:"request-a",version:1,photos:[photo]});
    ui.photos.openSite(photo.siteId);await sharedTick();
    ui.photos.setCaptureScope({...scope,requestId:"request-b"});
    assert.equal(catalogPhotos(ui).length,1);
    ui.photos.setCaptureScope({...scope,requestId:null,...(change==="context" ? {contextId:"context-b"}
      : change==="scenario" ? {scenarioId:"scene-b"} : {})},{reset:change==="vehicle/config"});
    assert.deepEqual(catalogPhotos(ui),[]);assert.equal(ui.find("dialog").open,false);
  });
}

test("촬영 scope는 같은 도로의 여러 방향과 reused의 원본 분석 사진 ID를 모두 보존한다",async t=>{
  const ui=await analysisSyncFixture(t),north=capturePhoto(),south=capturePhoto("context-a","request-a",{
    photoId:"capture-south",item:{direction_id:"south",analysis_status:"reused",analysis_photo_id:"earlier-analysis-photo",
      analysis_result_id:"reused-result"}});
  ui.photos.setCaptureScope({contextId:"context-a",requestId:"request-a"});
  assert.equal(ui.photos.replaceCapturePhotos({contextId:"context-a",requestId:"request-a",version:1,photos:[north,south]}),true);
  assert.equal(catalogPhotos(ui).length,2);assert.equal(ui.photos.getCatalog().roadLinks.size,2);
  assert.equal(catalogPhotos(ui)[1].captureItem.analysis_photo_id,"earlier-analysis-photo");
  assert.equal(catalogPhotos(ui)[1].captureItem.photo_id,"capture-south");
  assert.equal(catalogPhotos(ui)[1].analysis,undefined,"재사용 결과를 이번 사진의 분석으로 바꾸지 않는다");
  ui.photos.openSite(south.siteId,{photoUrls:[south.url]});await sharedTick();
  assert.equal(ui.find(".cctv-photo-image").src,"blob:capture-south");
  assert.match(ui.find(".cctv-photo-capture-basis").textContent,/분석 원본 사진 earlier-analysis-photo/);
  south.captureItem.analysis_photo_id="changed-outside";
  assert.equal(catalogPhotos(ui)[1].captureItem.analysis_photo_id,"earlier-analysis-photo","호출자가 원본 입력을 바꿔도 표시 출처는 보존한다");
});

test("같은 촬영 요청 버전에서 사진 조회를 재시도하면 나중에 확인한 방향 사진도 반영한다",async t=>{
  const ui=await analysisSyncFixture(t),north=capturePhoto(),south=capturePhoto("context-a","request-a",{
    photoId:"capture-south",item:{direction_id:"south"}});
  ui.photos.setCaptureScope({contextId:"context-a",requestId:"request-a"});
  const snapshot={contextId:"context-a",requestId:"request-a",version:2};
  assert.equal(ui.photos.replaceCapturePhotos({...snapshot,photos:[north]}),true);
  ui.photos.openSite(north.siteId);await sharedTick();const image=ui.find(".cctv-photo-image");
  assert.equal(ui.photos.replaceCapturePhotos({...snapshot,photos:[north,south]}),true);
  await sharedTick();
  assert.deepEqual(catalogPhotos(ui).map(photo=>photo.photoId),[north.photoId,south.photoId]);
  assert.equal(ui.find(".cctv-photo-image"),image,"이미 확인한 선택 사진은 유지한다");
  assert.equal(ui.photos.replaceCapturePhotos({...snapshot,version:1,photos:[north]}),false,"이전 서버 버전은 여전히 거부한다");
});

test("촬영 scope 종료는 창을 닫고 명시적인 전체 사진 조회 뒤 기존 카탈로그를 복구한다",async t=>{
  const ui=await analysisSyncFixture(t),photo=capturePhoto();
  ui.photos.setCaptureScope({contextId:"context-a",requestId:"request-a"});
  ui.photos.replaceCapturePhotos({contextId:"context-a",requestId:"request-a",version:1,photos:[photo]});
  ui.photos.openSite(photo.siteId);await sharedTick();
  assert.equal(ui.photos.setCaptureScope(null),true);
  assert.equal(ui.find("dialog").open,false);assert.deepEqual(catalogPhotos(ui),[]);
  assert.equal(ui.photos.replaceCapturePhotos({contextId:"context-a",requestId:"request-a",version:2,photos:[photo]}),false);
  await ui.photos.refreshSharedPhotos();
  assert.deepEqual(catalogPhotos(ui).map(item=>item.photoId),[ui.first.photoId]);
});

test("상황 종료(holdShared)는 진행 중 목록 조회의 늦은 응답을 버리되 현재 사진 목록·사진창은 남기고, 재개 뒤 새 조회는 반영한다",async t=>{
  let stored=[sharedPhoto(siteWithoutPhotos.properties.cctv_site_id,{sourceKind:"simulation",dataset:"simulation"})];
  const pending=sharedDeferred();let slow=false;
  const rig=sharedStub({connection:async()=>({mode:"shared",dataset:"simulation"}),listAll:async()=>slow ? pending.promise : stored});
  const ui=setup(t,{supportOptions:{sharedApi:rig.api}});await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  await ui.photos.refreshSharedPhotos();
  const before=ui.photos.getCatalog().groups.flatMap(group=>group.photos).map(photo=>photo.photoId);
  assert.deepEqual(before,["shared-a"]);
  ui.photos.openSite(stored[0].siteId,{photoUrls:[stored[0].url]});await sharedTick();
  assert.equal(ui.find("dialog").open,true);
  slow=true;const late=ui.photos.refreshSharedPhotos({reset:false});await sharedTick();
  assert.equal(ui.photos.holdShared(),true);
  assert.match(ui.find(".cctv-photo-management-status, [data-photo-manage-status], .cctv-photo-status")?.textContent ?? "상황 종료 당시",/상황 종료 당시/);
  pending.resolve([...stored,sharedPhoto(manifest.groups[0].siteId,{photoId:"late",url:"/api/v1/photos/late/content",dataset:"simulation"})]);
  await late;await sharedTick();
  assert.deepEqual(ui.photos.getCatalog().groups.flatMap(group=>group.photos).map(photo=>photo.photoId),before,"종료 전에 보낸 조회의 늦은 응답은 목록을 바꾸지 않는다");
  assert.equal(ui.find("dialog").open,true,"종료는 마지막 사진창을 닫지 않는다");
  slow=false;stored=[...stored,sharedPhoto(manifest.groups[0].siteId,{photoId:"second",url:"/api/v1/photos/second/content",dataset:"simulation"})];
  ui.photos.releaseShared();await ui.photos.refreshSharedPhotos({reset:false});
  assert.equal(ui.photos.getCatalog().groups.flatMap(group=>group.photos).length,2,"재개 뒤 새 조회는 반영한다");
});

test("CCTV 판단 배지는 AI 최초 결과에서 사람 선택·철회·근거 변경까지 실제 review 구독으로 갱신한다",async t=>{
  const group=manifest.groups[0],photo=group.photos[0],roadId=roadByPhoto.get(photo.url);
  assert.equal(new Set(group.photos.map(item=>roadByPhoto.get(item.url))).size,1,"두 방향 사진이 같은 도로에 연결된 fixture다");
  const vehicle={id:"badge-test-truck",label:"배지 검사용 합성 차량",width:2.5,required:2.8};
  let current={connection:"online",source:"shared",statusVehicle:{id:vehicle.id,name:vehicle.label,input_width_m:vehicle.width},
    road:{road_id:roadId,observations:[],road_status:{road_segment_id:roadId,vehicle_profile_id:vehicle.id,version:1,
      observation_state:"current",analysis_result_id:"ai-green",ai_color:"green",raw_free_width_m:4,free_width_m:3.7}}};
  const listeners=new Set(),photoStore={get:id=>id===roadId ? current : null,
    subscribe(listener){listeners.add(listener);return()=>listeners.delete(listener);}};
  const stored=new Map(),store=createManualJudgments({storage:{getItem:key=>stored.get(key)??null,
    setItem:(key,value)=>stored.set(key,value),removeItem:key=>stored.delete(key)}});
  let evidenceFetches=0;
  const review=createPhotoReview({store,photoStore,getFeatures:()=>segments,
    pageUrl:()=>"https://example.github.io/fire-lane/dev/index.html",
    fetchImpl:async()=>{evidenceFetches++;return {ok:true,arrayBuffer:async()=>new Uint8Array([1,2,3]).buffer};},
    digest:async()=>"a".repeat(64),describeOriginal:(_id,selected,feature)=>{
      if(!feature)return "AI 원본: 확인할 결과 없음";
      const original=widthEdgePolicy(selected?.width,{photoStore,vehicleProfileId:vehicle.id,sharedWidthComparison:true})
        (feature.properties,{meters:feature.properties.length_m}).properties;
      return {text:widthOriginalText(original),passability:widthPassabilityText(original.demo_verdict),
        verdict:original.demo_verdict,source:original.demo_width_source};
    }});
  t.after(()=>review.destroy());review.setVehicle(vehicle);
  const ui=setup(t,{supportOptions:{review,autoFocus:false}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);await sharedTick();
  const camera=cctvs.features.find(item=>item.properties.cctv_site_id===group.siteId);
  const popup=new JSDOM("",{url:"https://example.github.io/fire-lane/dev/cctv-grid"});
  const view=createRoutePhotos({photos:ui.photos,getNearbyCctvs:()=>({cctvFeatures:[camera],radiusM:25}),
    distance:(a,b)=>Math.hypot(b[0]-a[0],b[1]-a[1])*111320,openGridWindow:()=>popup.window});
  t.after(()=>{view.destroy();popup.window.close();});
  view.setRoute({ok:true,features:[segments.find(f=>f.properties.seg_uid===roadId)]},"badge-test",
    {endpointsKey:"badge-od",destination:camera.geometry.coordinates});
  const tile=popup.window.document.querySelector(`[data-grid-site="${group.siteId}"]`);
  // 순번 옆 배지는 2026-11-19 화면에서 뺐다(DECISIONS §449). 같은 요약을 칸의 data-judgment·제목에서 읽는다.
  const badge={get textContent(){return {passable:"가능",impassable:"불가",pending:"보류"}[tile.dataset.judgment];},get title(){return tile.title;}};
  const image=tile.querySelector("img[data-photo-url]");
  assert.equal(tile.querySelector(".route-cctv-tile-judgment"),null);
  assert.equal(badge.textContent,"가능");assert.match(badge.title,/AI 판단/);
  assert.equal(review.getRoadState(roadId).record,null);
  assert.equal(evidenceFetches,0,"최초 목록 배지를 그리려고 모든 사진 원본을 다운로드하지 않는다");
  tile.click();await sharedTick();
  ui.find(".cctv-photo-image").dispatchEvent(new ui.w.Event("load"));await sharedTick();
  assert.equal(ui.find(".cctv-photo-review-decisions").disabled,false,"사진을 연 뒤 근거 확인이 끝나면 판단할 수 있다");
  const choose=async decision=>{ui.find(`input[value="${decision}"]`).click();await sharedTick();};
  await choose("impassable");
  assert.equal(badge.textContent,"불가");assert.match(badge.title,/관제자 확인/);
  assert.equal(review.getRoadState(roadId).originalVerdict,"clear","사람의 불가 판단으로 AI 원본 초록을 바꾸지 않는다");
  assert.equal(review.getRoadState(roadId).record.decision,"impassable");
  await choose("impassable");
  assert.equal(review.getRoadState(roadId).record,null,"같은 판단을 다시 누르면 철회한다");
  assert.equal(badge.textContent,"가능");assert.match(badge.title,/AI 판단/);
  await choose("passable");
  const manual=review.getRoadState(roadId).record;
  assert.equal(manual.decision,"passable");assert.match(badge.title,/관제자 확인/);
  current={...current,road:{...current.road,road_status:{...current.road.road_status,version:2,
    analysis_result_id:"ai-red",ai_color:"red",raw_free_width_m:2.6,free_width_m:2.3}}};
  for(const listener of [...listeners])listener();await sharedTick();
  assert.equal(review.getRoadState(roadId).record,null,"새 AI 근거는 이전 사람 판단을 재확인 대상으로 바꾼다");
  assert.equal(store.list().find(record=>record.id===manual.id).status,"needs_review");
  assert.equal(badge.textContent,"불가");assert.match(badge.title,/AI 판단/);
  current={...current,useGisWidth:true,road:{...current.road,road_status:{...current.road.road_status,version:3,
    observation_state:"missing",analysis_result_id:null,ai_color:null,raw_free_width_m:null,free_width_m:null}}};
  for(const listener of [...listeners])listener();await sharedTick();
  assert.equal(review.getRoadState(roadId).originalSource,"gis");
  assert.equal(badge.textContent,"보류","AI가 없는 도면 비교를 AI 판단 배지의 가능으로 올리지 않는다");
  assert.equal(tile.querySelector("img[data-photo-url]"),image);
  assert.equal(tile.getAttribute("aria-pressed"),"true","사람 판단과 AI 갱신 중에도 선택 CCTV 표시는 남는다");
  let notifications=0;const unsubscribe=ui.photos.subscribeJudgments(()=>notifications++);
  for(const listener of [...listeners])listener();await sharedTick();assert.equal(notifications,1);
  unsubscribe();for(const listener of [...listeners])listener();await sharedTick();assert.equal(notifications,1,"판단 구독을 해제할 수 있다");
});

test("CCTV 판단 배지는 유효한 AI 초록·빨강만 먼저 표시하고 사람 판단을 우선하며 주의·도면·미상은 보류한다",async t=>{
  let state;
  const ui=setup(t,{supportOptions:{review:{getRoadState:()=>state,subscribe:()=>()=>{}}}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  const site={photos:[gallery[0].photo]};
  for(const source of ["shared","photo"]){
    for(const [verdict,decision] of [["clear","passable"],["blocked","impassable"],["needs_cv",null],["unknown",null]]){
      state={originalSource:source,originalVerdict:verdict,record:null};
      assert.equal(ui.photos.getSiteJudgment(site).decision,decision,`${source} / ${verdict}`);
      assert.match(ui.photos.getSiteJudgment(site).reason,/AI 판단/);
    }
  }
  for(const source of ["gis","photo_unavailable",null,undefined]){
    for(const verdict of ["clear","blocked"]){
      state={originalSource:source,originalVerdict:verdict,record:null};
      assert.equal(ui.photos.getSiteJudgment(site).decision,null,`${source}의 ${verdict}는 AI 결과가 아니다`);
    }
  }
  state=undefined;assert.equal(ui.photos.getSiteJudgment(site).decision,null,"판단 정보가 없으면 보류한다");
  for(const [decision,verdict] of [["passable","blocked"],["impassable","clear"]]){
    state={originalSource:"shared",originalVerdict:verdict,record:{decision}};
    assert.equal(ui.photos.getSiteJudgment(site).decision,decision);
    assert.match(ui.photos.getSiteJudgment(site).reason,/관제자 확인/);
    state.originalSource="gis";
    assert.equal(ui.photos.getSiteJudgment(site).decision,decision,"AI가 없어도 유효한 사람 판단은 표시한다");
  }
});

test("CCTV 판단은 고유 연결 도로를 집계하고 불가·누락·예시·같은 도로의 다른 CCTV를 구분한다",async t=>{
  const states=new Map(),reads=[],reviewListeners=new Set();
  const ui=setup(t,{supportOptions:{review:{getRoadState:id=>{reads.push(id);return states.get(id);},
    subscribe(listener){reviewListeners.add(listener);return()=>reviewListeners.delete(listener);}}}});
  await Promise.all([ui.photos.ready,ui.photos.roadReady]);
  const roadIds=[...new Set(roadManifest.associations.map(link=>link.road_id))].slice(0,2);
  const photos=roadIds.map((roadId,index)=>({shared:true,roadId,photoId:`guard-${index}`,url:`./guard-${index}.jpg`}));
  const ai=verdict=>({originalSource:"shared",originalVerdict:verdict,record:null});
  states.set(roadIds[0],ai("clear"));states.set(roadIds[1],ai("clear"));
  const judgment=items=>ui.photos.getSiteJudgment({siteId:"guard-site",photos:items});
  assert.equal(judgment(photos).decision,"passable","서로 다른 모든 연결 도로가 가능일 때만 가능이다");
  states.set(roadIds[1],ai("needs_cv"));assert.equal(judgment(photos).decision,null);
  states.set(roadIds[0],ai("blocked"));assert.equal(judgment(photos).decision,"impassable","주의 도로가 있어도 확인된 불가를 숨기지 않는다");
  const missing={url:"./unmapped.jpg"};
  assert.equal(judgment([photos[0],missing]).decision,"impassable","일부 연결 누락도 확인된 불가를 숨기지 않는다");
  states.set(roadIds[0],ai("clear"));assert.equal(judgment([photos[0],missing]).decision,null,"가능 도로에 연결 누락이 섞이면 보류한다");
  reads.length=0;
  const duplicated=judgment([photos[0],{...photos[0],photoId:"opposite",url:"./opposite.jpg"}]);
  assert.equal(duplicated.decision,"passable");assert.match(duplicated.reason,/도로 1곳/);
  assert.deepEqual(reads,[roadIds[0]],"같은 도로의 여러 방향 사진을 여러 도로처럼 집계하지 않는다");
  states.set(roadIds[0],{...ai("blocked"),record:{decision:"passable"}});
  for(const siteId of ["camera-a","camera-b"])
    assert.equal(ui.photos.getSiteJudgment({siteId,photos:[{...photos[0],siteId}]}).decision,"passable",
      "같은 도로의 유효한 사람 판단은 다른 CCTV에도 일관되게 보인다");
  reads.length=0;
  for(const items of [[],[missing],[{...photos[0],roadId:"not-in-gis"}],[{...photos[0],example:true}]])
    assert.equal(judgment(items).decision,null,"사진·도로 근거가 없거나 예시이면 보류한다");
  assert.deepEqual(reads,[],"예시와 연결 실패는 다른 도로의 판단을 조회하지 않는다");
  assert.equal(ui.photos.getSiteJudgment().decision,null);
  let notifications=0;ui.photos.subscribeJudgments(()=>notifications++);
  ui.photos.destroy();assert.equal(reviewListeners.size,0,"지원 종료 때 review 구독도 해제한다");
  ui.photos.subscribeJudgments(()=>assert.fail("종료 뒤에는 판단 구독을 되살리지 않는다"))();
  for(const listener of [...reviewListeners])listener();assert.equal(notifications,0);
  assert.equal(judgment([photos[0]]).decision,null,"종료된 지원의 과거 판단을 성공으로 표시하지 않는다");
});

// #345: 합성 공통 API로 경로 밖 CCTV의 사진 조회 범위를 검사한다. 실제 3D 촬영·서버 실행은 아니다.
test("#345 촬영 방향이 정해진 뒤 경로 밖 CCTV를 누르면 그 CCTV의 최신 사진 한 장만 보이고 회차 목록에는 넣지 않는다",async t=>{
  const ui=await analysisSyncFixture(t),photo=capturePhoto(),outside=manifest.groups[1].siteId,lists=[];
  const stored=(photoId,capturedTimestamp)=>sharedPhoto(outside,{photoId,capturedTimestamp,dataset:"simulation",sourceKind:"simulation",
    scenarioId:"scene-a",url:`/api/v1/photos/${photoId}/content?version=1`});
  let records=[stored("old","2026-11-12T01:00:00Z"),stored("latest","2026-11-12T03:00:00Z"),stored("middle","2026-11-12T02:00:00Z")];
  ui.rig.api.list=async(siteId,options)=>{lists.push([siteId,options?.scenarioId]);return structuredClone(records);};
  const direction={camera_id:photo.siteId,direction_id:"north",road_segment_id:photo.roadId};
  const round=(requestId,version=1)=>ui.photos.replaceCapturePhotos({contextId:"context-a",requestId,version,
    photos:[{...photo,captureRequestId:requestId}],directions:[direction]});
  ui.photos.setCaptureScope({contextId:"context-a",requestId:"request-a",scenarioId:"scene-a"});
  assert.equal(round("request-a"),true);

  ui.fire("m-cctv-sign",{cctv_site_id:outside});await sharedTick();
  assert.deepEqual(lists,[[outside,"scene-a"]],"누른 CCTV ID와 회차의 시나리오로만 찾는다");
  assert.equal(ui.find(".cctv-photo-image").src,"blob:latest","촬영 시각이 가장 늦은 한 장");
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 1");
  assert.equal(ui.find(".cctv-photo-fact-status").textContent,"경로 밖 CCTV · 분석하지 않음");
  assert.equal(ui.find(".cctv-photo-review-panel")?.hidden ?? true,true);
  assert.equal(ui.find('[data-photo-manage="analyze"]'),null);
  assert.equal(ui.find(".cctv-photo-management-status").textContent,"","경로 위 CCTV의 사진 대기 문구를 쓰지 않는다");
  assert.deepEqual(catalogPhotos(ui).map(item=>item.photoId),[photo.photoId],"경로 밖 사진은 회차 목록·판단 근거에 들어가지 않는다");

  // 다음 회차로 넘어가도 열어 둔 경로 밖 사진은 남고 다시 조회하지 않는다.
  ui.photos.setCaptureScope({contextId:"context-a",requestId:"request-b",scenarioId:"scene-a"});
  await sharedTick();
  assert.equal(ui.find(".cctv-photo-image").src,"blob:latest","이전 경로 사진을 보존하는 대기 중에도 경로 밖 미리보기를 유지한다");
  assert.equal(ui.find(".cctv-photo-fact-status").textContent,"경로 밖 CCTV · 분석하지 않음");
  assert.equal(round("request-b"),true);await sharedTick();
  assert.equal(ui.find(".cctv-photo-image").src,"blob:latest");assert.equal(lists.length,1);

  // 경로 위 CCTV는 종전처럼 이번 회차 사진만 열고 CCTV별 조회를 하지 않는다.
  ui.photos.openSite(photo.siteId);await sharedTick();
  assert.equal(ui.find(".cctv-photo-image").src,"blob:capture-a");
  assert.notEqual(ui.find(".cctv-photo-fact-status").textContent,"경로 밖 CCTV · 분석하지 않음");
  assert.equal(lists.length,1);

  // 사진이 없으면 다른 CCTV 사진으로 대신하지 않고 "가상 사진 없음"을 적는다.
  records=[];
  ui.fire("m-cctv-sign",{cctv_site_id:outside});await sharedTick();
  assert.equal(ui.find(".cctv-photo-image"),null);
  assert.equal(ui.find(".cctv-photo-message").textContent,"가상 사진 없음");
  assert.deepEqual(catalogPhotos(ui).map(item=>item.photoId),[photo.photoId]);
});

test("#345 경로 밖 CCTV의 사진 조회 실패는 사진 없음과 구분해 적는다",async t=>{
  const ui=await analysisSyncFixture(t),photo=capturePhoto(),outside=manifest.groups[1].siteId;
  ui.rig.api.list=async()=>{throw new Error("연결 실패");};
  ui.photos.setCaptureScope({contextId:"context-a",requestId:"request-a"});
  ui.photos.replaceCapturePhotos({contextId:"context-a",requestId:"request-a",version:1,photos:[photo],
    directions:[{camera_id:photo.siteId,direction_id:"north",road_segment_id:photo.roadId}]});
  ui.fire("m-cctv-sign",{cctv_site_id:outside});await sharedTick();
  assert.match(ui.find(".cctv-photo-message").textContent,/최신 사진을 불러오지 못했습니다\. 연결 실패/);
});

// #459: 합성 통로로 3D 지금 화면의 요청·수신·무시 조건을 검사한다. 실제 3D 탭·BroadcastChannel 연결은 아니다.
function liveStub(){
  const sent=[];let listener=null,destroyed=0;
  return {sent,get destroyed(){return destroyed;},
    emit(cameraId,scenarioId,directions,message){
      listener?.({cameraId,scenarioId,message:message ?? null,frames:(directions ?? []).map(directionId=>
        ({directionId,capturedAt:"2026-11-12T04:00:00Z",image:new Blob([directionId],{type:"image/jpeg"})}))});
    },
    view:{available:true,watch(message){sent.push(message);return true;},
      subscribe(next){listener=next;return ()=>{listener=null;};},destroy(){destroyed++;}}};
}
async function liveFixture(t,{records=[],liveWaitMs=20}={}){
  const live=liveStub(),ui=await analysisSyncFixture(t,{supportOptions:{liveView:live.view,liveWaitMs}});
  const photo=capturePhoto(),outside=manifest.groups[1].siteId;
  ui.rig.api.list=async()=>structuredClone(records);
  const start=(contextId="context-a",scenarioId="scene-a")=>{
    ui.photos.setCaptureScope({contextId,requestId:"request-a",scenarioId});
    return ui.photos.replaceCapturePhotos({contextId,requestId:"request-a",version:1,
      photos:[{...photo,captureContextId:contextId}],
      directions:[{camera_id:photo.siteId,direction_id:"north",road_segment_id:photo.roadId}]});
  };
  assert.equal(start(),true);
  return {...ui,live,photo,outside,start};
}
const liveWait=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test("#459 경로 밖 CCTV를 누르면 3D에 지금 화면을 요청하고 받은 화면을 분석 없이 보여 준다",async t=>{
  const ui=await liveFixture(t,{liveWaitMs:1000});
  ui.fire("m-cctv-sign",{cctv_site_id:ui.outside});await sharedTick();
  assert.deepEqual(ui.live.sent,[{scenarioId:"scene-a",cameraId:ui.outside}],"누른 CCTV와 회차의 시나리오로 한 번만 요청한다");
  assert.equal(ui.find(".cctv-photo-message").textContent,"가상 사진 없음");

  ui.live.emit(ui.outside,"scene-a",["north","east"]);
  const first=ui.find(".cctv-photo-image").src;
  assert.match(first,/^blob:/);
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 2");
  assert.equal(ui.find(".cctv-photo-fact-status").textContent,"3D 지금 화면 · 분석하지 않음");
  assert.equal(ui.find(".cctv-photo-review-panel")?.hidden ?? true,true,"보기 전용이라 가능·불가 버튼을 두지 않는다");
  assert.deepEqual(catalogPhotos(ui).map(item=>item.photoId),[ui.photo.photoId],"3D 지금 화면은 회차 목록·판단 근거에 넣지 않는다");
  assert.equal(ui.rig.calls.source.some(item=>item.live),false,"서버에서 사진을 읽지 않는다");

  // 3D에서 장면이 바뀌어 다시 온 화면으로 그림만 바꾸고, 보던 방향은 유지한다.
  ui.find('[data-photo-step="1"]').click();
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 2 / 2");
  ui.live.emit(ui.outside,"scene-a",["north","east"]);
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 2 / 2");
  assert.notEqual(ui.find(".cctv-photo-image").src,first);
  assert.equal(ui.live.sent.length,1,"화면을 받은 뒤에는 다시 요청하지 않는다");

  // 장면에 없는 CCTV라는 3D의 안내는 그림을 치우고 문구로 보인다.
  ui.live.emit(ui.outside,"scene-a",null,"이 시나리오의 장면에 없는 CCTV입니다.");
  assert.equal(ui.find(".cctv-photo-image"),null);
  assert.equal(ui.find(".cctv-photo-message").textContent,"이 시나리오의 장면에 없는 CCTV입니다.");
});

test("#459 다른 시나리오·다른 CCTV·창을 닫은 뒤의 3D 화면은 표시하지 않는다",async t=>{
  const ui=await liveFixture(t,{liveWaitMs:1000});
  ui.fire("m-cctv-sign",{cctv_site_id:ui.outside});await sharedTick();
  ui.live.emit(ui.outside,"scene-old",["north"]);
  ui.live.emit(manifest.groups[2].siteId,"scene-a",["north"]);
  assert.equal(ui.find(".cctv-photo-image"),null,"시나리오나 CCTV가 다르면 무시한다");

  // 경로 위 CCTV는 종전처럼 이번 회차의 분석 사진을 보여 주고 3D에 요청하지 않는다.
  ui.photos.openSite(ui.photo.siteId);await sharedTick();
  assert.equal(ui.find(".cctv-photo-image").src,"blob:capture-a");
  assert.equal(ui.live.sent.length,1);
  ui.live.emit(ui.outside,"scene-a",["north"]);
  assert.equal(ui.find(".cctv-photo-image").src,"blob:capture-a","다른 CCTV로 옮긴 뒤 온 화면은 무시한다");

  // 시나리오를 바꾼 뒤 앞 시나리오의 화면이 뒤늦게 와도 표시하지 않는다.
  ui.fire("m-cctv-sign",{cctv_site_id:ui.outside});await sharedTick();
  assert.equal(ui.start("context-b","scene-b"),true);
  ui.live.emit(ui.outside,"scene-a",["north"]);
  assert.equal(ui.find(".cctv-photo-dialog").open,false);
  ui.photos.destroy();
  assert.equal(ui.live.destroyed,1);
  ui.live.emit(ui.outside,"scene-b",["north"]);
});

test("#459 3D 화면을 제때 받지 못하면 안내하고, 늦게 온 화면은 같은 CCTV를 보고 있으면 표시한다",async t=>{
  const stored=sharedPhoto(manifest.groups[1].siteId,{photoId:"latest",capturedTimestamp:"2026-11-12T03:00:00Z",
    dataset:"simulation",sourceKind:"simulation",scenarioId:"scene-a",url:"/api/v1/photos/latest/content?version=1"});
  const ui=await liveFixture(t,{records:[stored],liveWaitMs:20});
  ui.fire("m-cctv-sign",{cctv_site_id:ui.outside});await sharedTick();
  assert.equal(ui.find(".cctv-photo-image").src,"blob:latest","3D 화면이 오기 전에는 저장된 최신 사진을 보인다");
  assert.equal(ui.find(".cctv-photo-management-status").textContent,"");
  await liveWait(60);
  const missing="3D 화면을 아직 받지 못했습니다. 3D 탭이 열려 있는지 확인해 주세요.";
  assert.equal(ui.find(".cctv-photo-management-status").textContent,missing);
  assert.equal(ui.find(".cctv-photo-image").src,"blob:latest");

  ui.live.emit(ui.outside,"scene-a",["north"]);
  assert.match(ui.find(".cctv-photo-image").src,/^blob:(?!latest)/,"늦게 온 화면이 저장 사진을 대신한다");
  assert.equal(ui.find(".cctv-photo-fact-status").textContent,"3D 지금 화면 · 분석하지 않음");
  assert.equal(ui.find(".cctv-photo-management-status").textContent,"");
});

test("#459 탭 사이 통로는 CONNECT §5.4의 이름과 형식만 주고받는다",async t=>{
  const {createLiveView,readLiveFrame,LIVE_VIEW_CHANNEL}=await import("../web/js/ui/live-view.js");
  assert.equal(LIVE_VIEW_CHANNEL,"firelane-live-view");
  const image=structuredClone(new Blob(["x"],{type:"image/jpeg"})),base={type:"frame",scenario_id:"scene-a",camera_id:"cam-1"};
  assert.deepEqual(readLiveFrame({...base,frames:[{direction_id:"north",captured_at:"2026-11-12T04:00:00Z",image}]}),
    {scenarioId:"scene-a",cameraId:"cam-1",message:null,frames:[{directionId:"north",capturedAt:"2026-11-12T04:00:00Z",image}]});
  assert.equal(readLiveFrame({...base,message:"장면에 없는 CCTV"}).message,"장면에 없는 CCTV");
  for(const bad of [{...base,type:"watch"},{...base,camera_id:""},{...base,frames:[]},
    {...base,frames:[{direction_id:"north",image:"https://example.com/a.jpg"}]},
    {...base,frames:[{direction_id:"north",image},{direction_id:"south",image:{size:1,type:"image/jpeg"}}]},
    {...base,frames:[{direction_id:"north",image:new Blob([],{type:"image/jpeg"})}]},
    {...base,frames:[{direction_id:"north",image:new Blob(["x"],{type:"text/html"})}]},
    {...base,frames:[{direction_id:"north",image},{direction_id:"north",image}]}])
    assert.equal(readLiveFrame(bad),null);

  const posted=[];
  class Channel{constructor(name){this.name=name;}postMessage(message){posted.push([this.name,message]);}
    addEventListener(type,listener){this.listener=listener;}removeEventListener(){this.listener=null;}close(){posted.push("closed");}}
  const view=createLiveView({Channel}),frames=[];
  view.subscribe(frame=>frames.push(frame));
  assert.equal(view.watch({scenarioId:"scene-a",cameraId:"cam-1"}),true);
  assert.deepEqual(posted,[["firelane-live-view",{type:"watch",scenario_id:"scene-a",camera_id:"cam-1"}]]);
  assert.equal(view.watch({scenarioId:"",cameraId:"cam-1"}),false);
  view.destroy();assert.equal(view.watch({scenarioId:"scene-a",cameraId:"cam-1"}),false);
  const none=createLiveView({Channel:null});
  assert.equal(none.available,false);assert.equal(none.watch({scenarioId:"scene-a",cameraId:"cam-1"}),false,"통로가 없어도 오류 없이 넘어간다");
});
