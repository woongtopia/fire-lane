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
const { createSharedIncident, incidentRoadColors } = await import("../web/js/shared-incident.js");
const { createCctvPhotoViewer } = await import("../web/js/ui/cctv-photos.js");
let caseId = 0;

const point = (name, c) => ({ type:"Feature", properties:{ name, addr:"검수용 합성 주소" },
  geometry:{ type:"Point", coordinates:c } });

async function setup(t,{beforeInit=null,routePhotos=null,routeOptions=() => ({}),onEndpointsChange=() => {},url="http://localhost/"}={}){
  const dom = new JSDOM(`<!doctype html><body><div id="map"><div id="canvas"><canvas></canvas></div></div><div id="od"></div><div id="veh"></div><div id="tip"></div></body>`, {url});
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
  const sources = new Map(), events = new Map(), frames = [], layers = new Map(), jumps = [], flights = [];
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
    getZoom:() => 17, flyTo:options => flights.push(options), fitBounds:(bounds, options) => frames.push({ bounds, options }),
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
  if(beforeInit) await beforeInit();
  // 모듈의 OD 상태만 테스트별로 분리한다. 소스 코드를 복제/변환하지 않는다.
  const { initOD } = await import(new URL(
    `../web/js/ui/od.js?od-state-test=${++caseId}`, import.meta.url));
  const routing = initOD({routePhotos,routeOptions,onEndpointsChange});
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
  return { w, find, input, mapClick, sources, frames, layers, jumps, flights, remove, routing,
    reinitialize:()=>initOD({routePhotos,routeOptions,onEndpointsChange}),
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

/* 전체 「비우기」 버튼은 2026-11-25 사용자 요청으로 뺐다. 두 칸을 각각 지워 같은 상태를 만든다. */
function clearBoth(ui){
  assert.equal(ui.find('[data-act="reset"]'),null,"전체 비우기 버튼은 두지 않는다");
  for(const role of ["to","from"]) ui.find(`[data-act="clear"][data-role="${role}"]`)?.click();
}

test("공용 촬영 회차는 확정 차단이 반영된 우회 경로가 그려진 프레임까지 기다린다",async t=>{
  const incidentId="3adbd430-d917-4996-883f-b5b287292e59";
  const from={name:"센터",c:[126.9208,35.1501]},to={name:"신고",c:[126.92,35.15]};
  const round={incident_id:incidentId,capture_request_id:"capture-b",context_id:incidentId,version:3};
  const snapshot={incident_id:incidentId,dataset:"simulation",origin:from.c,destination:to.c,
    vehicle_profile_id:"team",scenario_id:"s",judgments:[],direction_observations:[],
    latest_capture:{capture_request_id:"capture-a",context_id:incidentId,version:3},
    confirmed_roads:[{road_segment_id:"short-yellow",color:"green"}]};
  let finishPoll,finishRefresh;
  const replies=[snapshot,new Promise(done=>{finishPoll=done;}),new Promise(done=>{finishRefresh=done;})];
  const store=createSharedIncident({request:async()=>replies.shift()});
  await store.open(incidentId,"simulation",{observer:false});
  const ui=await setup(t,{beforeInit:routeChoiceFixture,routeOptions:()=>{
    const incidentEvidence=store.state().snapshot,colors=incidentRoadColors(incidentEvidence);
    return {incidentEvidence,edgePolicy:p=>({cost:p.length_m,properties:{},
      denied:p.seg_uid==="blocked-red" || colors.get(p.seg_uid)==="red"})};
  }});
  ui.routing.restoreEndpoints(from,to);
  const route=()=>ui.sources.get("od-route").data.features.map(f=>f.properties.seg_uid);
  let sourceReady=false,done=false,requestedFrame=false;
  S.map.isSourceLoaded=()=>sourceReady;
  S.map.triggerRepaint=()=>{requestedFrame=true;};
  const signal=new AbortController().signal;
  const earlierPoll=store.refresh();
  const display=store.refreshForRound(round,signal).then(value=>ui.routing.waitForRoundRender(value,signal)).then(()=>{done=true;});
  finishPoll(snapshot);await earlierPoll;
  assert.deepEqual(route(),["short-yellow"]);assert.equal(done,false);
  finishRefresh({...snapshot,latest_capture:{...round},confirmed_roads:[{road_segment_id:"short-yellow",color:"red"}]});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(route(),["long-green"]);assert.equal(requestedFrame,true);assert.equal(done,false);
  S.map.fire("render");await Promise.resolve();
  assert.equal(done,false,"경로 자료를 아직 불러오는 중인 프레임은 표시 완료가 아니다");
  sourceReady=true;S.map.fire("render");await display;
  assert.equal(done,true);assert.equal(replies.length,0);
  // 동일한 종료 버전은 추가 조회하지 않고, 상황을 끝내면 프레임 대기도 해제한다.
  const abort=new AbortController();
  const reused=await store.refreshForRound(round,abort.signal);
  const cancelled=ui.routing.waitForRoundRender(reused,abort.signal);
  abort.abort();await assert.rejects(cancelled,{name:"AbortError"});
});

test("공유 신고 복원은 두 장소를 한 번에 알리고 허용 구간 계산 중 새 신고는 이전 완료를 받지 않는다",async t=>{
  const from={name:"센터",c:[126.9208,35.1501]}, to={name:"신고",c:[126.92,35.15]};
  const events=[];
  let review=null;
  const edgePolicy=p=>({cost:p.seg_uid==="blocked-red" ? 300 : p.length_m,denied:p.seg_uid==="blocked-red" && !review,
    properties:review && p.seg_uid==="blocked-red" ? {demo_manual_decision:"passable",demo_manual_id:"decision"} : {}});
  const ui=await setup(t,{beforeInit:routeChoiceFixture,onEndpointsChange:value=>events.push(value),
    routeOptions:()=>({edgePolicy,reviewedRoad:review})});
  const shown=()=>ui.sources.get("od-route").data.features.map(f=>f.properties.seg_uid);
  ui.routing.restoreEndpoints(from,to);
  assert.equal(events.length,1);
  assert.deepEqual(events[0],{from,to});
  assert.deepEqual(shown(),["short-yellow"]);
  review={roadId:"blocked-red",judgmentId:"decision"};
  ui.routing.refresh();
  assert.match(ui.find("[data-route-summary]").textContent,/재계산 중/);
  assert.deepEqual(shown(),["short-yellow"]);
  await new Promise(done=>setTimeout(done,0));
  assert.deepEqual(shown(),["blocked-red"]);
  // 관제 판단을 반영한 뒤에는 거리만 보인다(2026-11-16 사용자 요청, DECISIONS §438).
  assert.equal(ui.find("[data-route-summary]").textContent.trim(),"50 m");
  ui.routing.refresh(); // 이전 신고의 두 번째 작업이 예약된 시점에 새 신고를 연다.
  review=null;
  ui.routing.restoreEndpoints(to,from);
  await new Promise(done=>setTimeout(done,0));
  assert.equal(events.length,2);
  assert.deepEqual(shown(),["short-yellow"]);
  assert.doesNotMatch(ui.find("[data-route-summary]").textContent,/구간을 경유/);
  assert.throws(()=>ui.routing.restoreEndpoints(from,{name:"오입력",c:[181,0]}),/좌표/);
  assert.equal(events.length,2);
});

function heldGuideFixture(phase="active"){
  const from={name:"센터",c:[126.9208,35.1501]},to={name:"신고",c:[126.92,35.15]};
  const state={phase,tailBlocked:false,incidentId:"dispatch"};
  const permission={roadId:"middle",judgmentId:"judgment-a"};
  const points=[from.c,[126.9207,35.1504],[126.9202,35.1504],to.c];
  async function beforeInit(){
    const rows=[["direct",0,3,50],["entry",0,1,35],["middle",1,2,40],["tail",2,3,30]];
    S.DATA.segRaw=rows.map(([id,a,b,meters])=>({type:"Feature",properties:{seg_uid:id,length_m:meters,verdict:"clear"},
      geometry:{type:"LineString",coordinates:[points[a],points[b]]}}));
    const {initRoute}=await import("../web/js/ui/route.js");initRoute(null);
  }
  const options=()=>{
    const active=state.phase==="active",waiting=state.phase==="waiting";
    const policy=(p,held=false)=>{
      const middle=p.seg_uid==="middle";
      return {denied:middle && !active && !held || p.seg_uid==="tail" && state.tailBlocked,cost:p.length_m,
        properties:{demo_effective_verdict:middle && !active ? "blocked" : "clear",
          demo_manual_id:middle && active ? permission.judgmentId : null,
          demo_manual_decision:middle && active ? "passable" : null,
          demo_guidance_judgment_id:middle && held ? permission.judgmentId : null}};
    };
    return {incidentId:state.incidentId,judgmentIds:active || waiting ? [permission.judgmentId] : [],
      edgePolicy:p=>policy(p),reviewedRoad:active ? permission : null,previousReviewedRoad:waiting ? permission : null,
      previousGuidancePolicy:waiting ? p=>policy(p,true) : null};
  };
  return {from,to,state,beforeInit,options};
}

test("관제 가능 경유 후 재확인 대기면 이전 선을 유지하고 다른 구간이 차단되거나 판단을 철회하면 해제한다",async t=>{
  const fixture=heldGuideFixture();
  const ui=await setup(t,{beforeInit:fixture.beforeInit,routeOptions:fixture.options});
  const shown=()=>ui.sources.get("od-route").data.features.map(f=>f.properties.seg_uid);
  ui.routing.restoreEndpoints(fixture.from,fixture.to);
  await new Promise(done=>setTimeout(done,0));
  assert.deepEqual(shown(),["entry","middle","tail"]);
  fixture.state.phase="waiting";ui.routing.refresh();
  assert.deepEqual(shown(),["entry","middle","tail"]);
  assert.match(ui.find("[data-route-summary]").textContent,/이전 안내 · 관제 재확인 대기/);
  const middle=ui.sources.get("od-route").data.features[1].properties;
  assert.equal(middle.demo_effective_verdict,"blocked");assert.equal(middle.demo_manual_decision,null);
  fixture.state.tailBlocked=true;ui.routing.refresh();
  assert.deepEqual(shown(),["direct"]);assert.match(ui.find("[data-route-summary]").textContent,/이전 안내 경로를 현재 도로 상태에서 확인할 수 없어/);
  fixture.state.tailBlocked=false;fixture.state.phase="revoked";ui.routing.refresh();
  assert.deepEqual(shown(),["direct"]);assert.doesNotMatch(ui.find("[data-route-summary]").textContent,/재확인 대기/);
});

test("다른 브라우저가 재확인 대기 중인 신고를 처음 열어도 같은 데이터·차량으로 이전 경유 경로를 복원한다",async t=>{
  const fixture=heldGuideFixture("waiting");
  const ui=await setup(t,{beforeInit:fixture.beforeInit,routeOptions:fixture.options});
  const shown=()=>ui.sources.get("od-route").data.features.map(f=>f.properties.seg_uid);
  ui.routing.restoreEndpoints(fixture.from,fixture.to);
  assert.deepEqual(shown(),["entry","middle","tail"]);
  assert.match(ui.find("[data-route-summary]").textContent,/이전 안내 · 관제 재확인 대기/);
  fixture.state.phase="revoked";fixture.state.incidentId="new-dispatch";ui.routing.refresh();
  assert.deepEqual(shown(),["direct"]);assert.doesNotMatch(ui.find("[data-route-summary]").textContent,/재확인 대기/);
});

test("다른 도로의 새 차단으로 이전 안내가 끊겨도 재확인 중인 관제 불가 도로를 우회로로 열지 않는다",async t=>{
  const fixture=heldGuideFixture(), permission={roadId:"direct",judgmentId:"blocked-by-operator"};
  const policy=(p,hold)=>({denied:p.seg_uid==="tail" && fixture.state.tailBlocked ||
    p.seg_uid==="direct" && (hold || fixture.state.phase==="active"),cost:p.length_m});
  const ui=await setup(t,{beforeInit:fixture.beforeInit,routeOptions:()=>({
    incidentId:"dispatch",judgmentIds:[permission.judgmentId],edgePolicy:p=>policy(p,false),
    previousGuidancePolicy:fixture.state.phase==="waiting" ? p=>policy(p,true) : null})});
  ui.routing.restoreEndpoints({...fixture.from,roadC:fixture.from.c},{...fixture.to,roadC:fixture.to.c});
  assert.deepEqual(ui.routing.getRoute().features.map(f=>f.properties.seg_uid),["entry","middle","tail"]);
  fixture.state.phase="waiting";ui.routing.refresh();
  fixture.state.tailBlocked=true;ui.routing.refresh();
  assert.equal(ui.routing.getRoute().ok,false);
  assert.equal(ui.sources.get("od-route").data.features.length,0);
});

// 실제 공통 목록과 OD를 실행하고 사진창·설치 선택의 외부 효과만 대신한다.
// 합성 경로의 안전길 CCTV는 남쪽, 빠른길 CCTV는 북쪽을 보는 촬영 항목이다.
// 사진 대기 중에도 방향 근거가 있는 simulation 목록으로 키보드·선택 동작을 검증한다.
function routeCaptureCatalog(groups=[]){
  const captureDirections=(S.DATA.cctv?.features ?? []).map((feature,index)=>{
    const siteId=feature.properties.cctv_site_id,fast=siteId.startsWith("fast-");
    const roadId=fast ? "short-yellow" : "long-green";
    return {camera_id:siteId,road_segment_id:roadId,
      direction_id:`gis-cctv-site-${index}:${roadId}:${fast ? "north" : "south"}`};
  });
  const items=new Map(captureDirections.map(item=>[item.camera_id,item]));
  const photos=groups.map(group=>({...group,photos:group.photos.map(photo=>({...photo,
    siteId:group.siteId,roadId:items.get(group.siteId)?.road_segment_id,dataset:"simulation",
    captureContextId:"synthetic-context",captureRequestId:"synthetic-round",captureItem:items.get(group.siteId)}))}));
  return {status:"ready",dataset:"simulation",captureScope:{contextId:"synthetic-context",requestId:"synthetic-round"},
    captureDirections,groups:photos,roadLinks:new Map(photos.flatMap(group=>group.photos.map(photo=>[photo.url,photo.roadId])))};
}

function routePhotosHarness(){
  let catalog=null,selected=null,coverage=null,destroys=0;
  const listeners=new Set(),selectionListeners=new Set(),calls=[],located=[],opened=[];
  const select=siteId=>{
    if(selected===siteId) return;
    selected=siteId;
    for(const listener of [...selectionListeners]) listener(siteId);
  };
  const photos={
    movesMapOnSelection:false,
    getCatalog:()=>catalog ?? routeCaptureCatalog(),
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
        distance:(from,to)=>Math.hypot(to[0]-from[0],to[1]-from[1])*111320,
        openGridWindow:()=>null,
        getNearbyCctvs:()=>({cctvFeatures:S.DATA.cctv?.features,radiusM:25}),
        getCctvIconUrl:({selected=false}={})=>`data:image/png;base64,${selected ? "c2VsZWN0ZWQ=" : "Y2FtZXJh"}`});
      return {...view,
        setRoute(next,key,options){
          calls.push({ok:next?.ok,features:structuredClone(next?.features || []),key,options:structuredClone(options)});
          view.setRoute(next,key,options);
        },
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

/* 좌측 목록은 도착지 150m 안에서 추천 경로를 비추는 CCTV를 가까운 순서로 보인다. */
const listCctvIds=ui=>[...ui.w.document.querySelectorAll("#od .route-photo-sites [data-cctv-site-id]")]
  .map(button=>button.dataset.cctvSiteId);
const routeCctvIds=listCctvIds;

const cctvKey=(ui,target,key,options={})=>{
  const event=new ui.w.KeyboardEvent("keydown",{key,bubbles:true,cancelable:true,...options});
  target.dispatchEvent(event);
  return event;
};

async function keyboardCctvFixture(t){
  const cctv=routePhotosHarness(),ui=await setup(t,{routePhotos:cctv.factory});
  await routeChoiceFixture(); routeChoiceCctvs();
  // 순번 2→3과 양끝 순환을 구분하기 위한 합성 설치 지점이다.
  S.DATA.cctv.features.push({type:"Feature",properties:{cctv_site_id:"safe-middle"},
    geometry:{type:"Point",coordinates:[126.9204,35.1502]}});
  chooseStation(ui.find); chooseShop(ui);
  const ids=listCctvIds(ui);
  assert.ok(ids.length>=3,"연속 순번과 양끝 순환을 검사할 CCTV가 세 곳 이상 있어야 한다");
  return {ui,cctv,ids,button:siteId=>ui.find(`[data-cctv-site-id="${siteId}"]`)};
}

function chooseStation(find, role = "from"){
  find(`[data-act="sta"][data-role="${role}"]`).click();
  find(`.od-field.${role} .od-row`).click();
}

function chooseShop({ find, input }, role = "to", query = "동명"){
  input(role, query);
  find(`.od-field.${role} .od-row`).click();
}

test("신고 입력 변경만 외부 반복에 알리고 분석 재계산·같은 지점 선택은 다시 시작하지 않는다",async t=>{
  const changes=[];
  const ui=await setup(t,{onEndpointsChange:context=>changes.push(context)});
  chooseStation(ui.find);chooseShop(ui);
  assert.equal(changes.length,2);
  assert.equal(changes.at(-1).to.name,"동명펍");
  const first=structuredClone(changes.at(-1));
  ui.routing.refresh();chooseShop(ui);
  assert.equal(changes.length,2,"분석 후 경로 갱신과 같은 목적지 재선택은 반복을 재시작하지 않는다");
  chooseShop(ui,"to","커피");
  assert.equal(changes.length,3);
  assert.deepEqual(changes[1],first,"이전 실행의 좌표는 새 입력으로 바뀌지 않는다");
  changes.at(-1).to.c[0]=0;
  ui.routing.refresh();
  assert.notEqual(ui.sources.get("od").data.features.find(f=>f.properties.role==="to").geometry.coordinates[0],0,
    "외부 콜백이 받은 좌표를 바꿔도 OD 원본은 보존한다");
  const exampleDestination={name:"촬영 연결 예시 지점",c:[126.923,35.154],src:"capture-example"};
  ui.routing.setDestination(exampleDestination);
  assert.equal(changes.length,4,"예시 도착지 지정도 기존 OD 경로를 통해 한 번 알린다");
  assert.deepEqual(changes.at(-1).to,exampleDestination);
  ui.routing.setDestination({...exampleDestination,name:"같은 좌표 다시 선택"});ui.routing.refresh();
  assert.equal(changes.length,4,"같은 좌표의 이름 변경·재계산은 촬영을 다시 시작하지 않는다");
  const chosen=structuredClone(ui.sources.get("od").data);
  for(const invalid of [null,{}, {c:[126.9]}, {c:[NaN,35.1]}, {c:[126.9,Infinity]},
    {c:[181,35.1]}, {c:[126.9,91]}, {c:["126.9",35.1]}]){
    assert.throws(()=>ui.routing.setDestination(invalid),/도착지 경위도/);
  }
  assert.equal(changes.length,4);assert.deepEqual(ui.sources.get("od").data,chosen);
  exampleDestination.c[0]=0;ui.routing.refresh();
  assert.equal(ui.sources.get("od").data.features.find(f=>f.properties.role==="to").geometry.coordinates[0],126.923,
    "호출자가 전달한 좌표를 나중에 바꿔도 선택 도착지는 보존한다");
  ui.find('[data-act="swap"]').click();
  assert.equal(changes.length,5);
  ui.find('[data-act="clear"][data-role="to"]').click();
  assert.equal(changes.at(-1).to,null);
  clearBoth(ui);
  assert.deepEqual(changes.at(-1),{from:null,to:null});
});

test("CCTV 창에는 선택한 도착지 원좌표를 전달하고 경로 실패에도 유지하며 한쪽 입력 해제 때 비운다",async t=>{
  const cctv=routePhotosHarness(),ui=await setup(t,{routePhotos:cctv.factory});
  await routeChoiceFixture();routeChoiceCctvs();
  chooseStation(ui.find);chooseShop(ui);
  const first=structuredClone(cctv.calls.at(-1).options);
  assert.deepEqual(first.destination,S.od.to.c);
  assert.equal(first.endpointsKey,JSON.stringify([S.od.from,S.od.to]));
  ui.routing.refresh();
  assert.deepEqual(cctv.calls.at(-1).options,first,"단순 경로 재계산은 촬영 범위를 바꾸지 않는다");

  ui.find('[data-act="pick-road"][data-role="to"]').click();
  ui.mapClick([126.9204,35.1497]);
  assert.equal(cctv.calls.at(-1).ok,false,"직접 고른 차단 도로는 경로를 만들지 못한다");
  assert.ok(S.od.to.roadC);
  assert.notDeepEqual(S.od.to.roadC,S.od.to.c);
  assert.deepEqual(cctv.calls.at(-1).options.destination,first.destination,
    "경로 접근점이나 실패로 도착지 CCTV의 중심을 바꾸지 않는다");

  chooseShop(ui,"to","커피");
  assert.deepEqual(cctv.calls.at(-1).options.destination,[126.921,35.151]);
  assert.notEqual(cctv.calls.at(-1).options.endpointsKey,first.endpointsKey);
  assert.deepEqual(first.destination,[126.92,35.15],"이전 통지의 좌표는 보존한다");
  ui.find('[data-act="clear"][data-role="from"]').click();
  assert.equal(cctv.calls.at(-1).options.destination,null,"도착지만 있어도 창의 대상은 비운다");
  chooseStation(ui.find);
  assert.deepEqual(cctv.calls.at(-1).options.destination,[126.921,35.151]);
  ui.find('[data-act="clear"][data-role="to"]').click();
  assert.equal(cctv.calls.at(-1).options.destination,null);
});

test("최초 출발지는 실제 본서 동부소방서이며 검색 변경과 명시적 비우기는 재초기화해도 보존한다",async t=>{
  const stations=JSON.parse(readFileSync(new URL("../web/data/stations.geojson",import.meta.url),"utf8"));
  const headquarters=stations.features.find(feature=>feature.properties.kind==="station"
    && feature.properties["소방서 및 안전센터명"]==="동부소방서");
  const ui=await setup(t,{beforeInit:()=>{S.DATA.sta=stations;}});
  assert.equal(S.od.from.name,"동부소방서");
  assert.equal(S.od.from.src,"station");
  assert.deepEqual(S.od.from.c,headquarters.geometry.coordinates);
  assert.equal(S.od.from.sub,headquarters.properties["주소"]);
  assert.equal(S.od.to,null);
  assert.equal(ui.find('.od-in[data-role="from"]').value,"동부소방서");
  assert.equal(ui.find('.od-field.from .od-road-choice'),null,"기본 출발지 아래에는 도로 수정 행을 두지 않는다");
  assert.deepEqual(ui.sources.get("od").data.features[0].geometry.coordinates,headquarters.geometry.coordinates);
  assert.equal(ui.frames.length+ui.flights.length+ui.jumps.length,0,"기본 출발지 지정은 지도 시야를 움직이지 않는다");
  chooseShop(ui,"from","커피");
  const selected=structuredClone(S.od.from);ui.reinitialize();
  assert.deepEqual(S.od.from,selected,"기존 사용자 출발지를 동부소방서로 덮지 않는다");
  assert.equal(ui.find('.od-field.from .od-road-choice'),null,"출발지를 검색 변경해도 도로 수정 행은 생기지 않는다");
  chooseShop(ui);
  assert.equal(ui.find('[data-act="pick-road"][data-role="to"]').textContent,"도착 도로 수정");
  ui.find('[data-act="clear"][data-role="from"]').click();ui.reinitialize();
  assert.equal(S.od.from,null,"처음의 기본값을 사용자가 비운 뒤 자동 복원하지 않는다");
});

test("동부소방서 기본 출발지는 뒤편 골목이 아니라 제봉로 선 위의 진출 지점에서 출발한다",async t=>{
  const read=name=>JSON.parse(readFileSync(new URL(`../web/data/${name}`,import.meta.url),"utf8"));
  const stations=read("stations.geojson"),segments=read("segments.geojson").features;
  await setup(t,{beforeInit:()=>{S.DATA.sta=stations;S.DATA.segRaw=segments;}});
  assert.equal(S.od.from.roadSelection,"station");
  const [x,y]=S.od.from.roadC;
  const onRoad=name=>segments.some(f=>f.properties.road_name===name && f.geometry.coordinates.some((a,i,co)=>{
    const b=co[i+1];if(!b)return false;
    const t=((x-a[0])*(b[0]-a[0])+(y-a[1])*(b[1]-a[1]))/((b[0]-a[0])**2+(b[1]-a[1])**2);
    return t>=0 && t<=1 && Math.hypot(a[0]+t*(b[0]-a[0])-x,a[1]+t*(b[1]-a[1])-y)<1e-6;
  }));
  assert.ok(onRoad("제봉로"),"진출 지점이 제봉로 선 위에 있다");
  assert.ok(!onRoad("제봉로212번길") && !onRoad("제봉로222번길"),"뒤편 골목에 붙지 않는다");
});

test("도로 자료에 진출 지점 근처 도로가 없으면 소방서 출발지는 자동 후보로 남는다",async t=>{
  const stations=JSON.parse(readFileSync(new URL("../web/data/stations.geojson",import.meta.url),"utf8"));
  await setup(t,{beforeInit:async()=>{S.DATA.sta=stations;await roadFixture();}});
  assert.equal(S.od.from.src,"station");
  assert.equal(S.od.from.roadC,undefined);
});

test("출발·도착 검색과119·지도 지정은 선택과 경로만 갱신하고 카메라 시야를 보존한다",async t=>{
  const ui=await setup(t);await roadFixture();
  const camera=()=>({center:S.map.getCenter(),zoom:S.map.getZoom(),bearing:S.map.getBearing(),pitch:S.map.getPitch()});
  const before=camera();
  for(const role of ["from","to"]){
    chooseShop(ui,role,role==="from" ? "커피" : "동명");
    assert.equal(S.od[role].src,"search");
    chooseStation(ui.find,role);assert.equal(S.od[role].src,"station");
    const input=ui.input(role,"동명");
    input.dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"Enter",bubbles:true}));
    assert.equal(S.od[role].name,"동명펍");
    ui.find(`[data-act="pick"][data-role="${role}"]`).click();ui.mapClick([126.92,35.15]);
    assert.equal(S.od[role].src,"map");
    assert.equal(ui.find('.od-field.from .od-road-choice'),null);
  }
  assert.deepEqual(camera(),before);
  assert.equal(ui.frames.length+ui.flights.length+ui.jumps.length,0,"선택 이벤트는 flyTo·fitBounds·jumpTo를 호출하지 않는다");
  assert.equal(ui.sources.get("od").data.features.length,2,"양끝 핀은 갱신한다");
  assert.ok(ui.find(".od-route"),"경로 결과는 계속 표시한다");
});

test("위층 업체를 검색 선택하면 층수와 업종을 보여주고 건물 위치에 핀과 시야를 연결한다", async t => {
  const center=[126.932,35.148];
  const ui=await setup(t,{beforeInit:()=>{
    S.DATA.tenantRaw=[{type:"Feature",properties:{name:"합성검수설계",addr:"광주광역시 동구 지산로57번길 5-4",
      store_id:"upper-floor",floor:5,sub:"건축 설계"},geometry:{type:"Point",coordinates:[126.931,35.149]}}];
    S.DATA.bldRaw=[{type:"Feature",properties:{BUL_MAN_NO:"1",road_address:"지산로57번길 5-4",
      BDTYP_CD:"01003",source_floors:4,place_lng:center[0],place_lat:center[1]},
      geometry:{type:"Polygon",coordinates:[[center,[126.933,35.148],[126.933,35.149],center]]}}];
  }});
  const input=ui.input("to","합성검수설계");
  assert.match(ui.find(".od-field.to .od-row .ad").textContent,/5층.*건축 설계/);
  input.dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"Enter",bubbles:true}));
  assert.deepEqual(S.od.to.c,center);
  assert.match(S.od.to.sub,/5층/);
  assert.deepEqual(ui.sources.get("od").data.features.find(f=>f.properties.role==="to").geometry.coordinates,center);
  assert.equal(ui.flights.length,1);
  assert.deepEqual(ui.flights[0].center,center);
  assert.equal(ui.flights[0].bearing,undefined,"기존 지도 방향을 덮지 않는다");
  assert.equal(ui.flights[0].pitch,undefined,"기존 지도 기울기를 덮지 않는다");
});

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
  assert.deepEqual(ui.sources.get("od-route").data.features.map(f=>f.properties.seg_uid),["public","internal"]);
  ui.find('[data-act="pick-road"][data-role="to"]').click(); ui.mapClick(gate);
  assert.equal(S.od.to.roadSelection,"manual");
  ui.find('[data-act="reset-road"][data-role="to"]').click();
  assert.deepEqual(S.od.to.roadC,approach); assert.equal(S.od.to.roadSelection,"apartment");
  ui.find('[data-act="swap"]').click();
  assert.deepEqual(S.od.from.roadC,approach); assert.equal(S.od.from.complexId,"samsung");
  assert.equal(ui.find('.od-field.from .od-road-choice'),null,"동 접근점이 있는 장소를 출발로 옮겨도 도로 수정 행은 없다");
  assert.ok(ui.find('[data-act="pick-road"][data-role="to"]'));
});

test("일반 GIS는 안전 경로 하나를 바로 안내하고 지도와 요약에 같은 경로를 표시한다", async t => {
  const ui = await setup(t);
  await routeChoiceFixture();
  chooseStation(ui.find); chooseShop(ui);
  const displayed = () => ui.sources.get("od-route").data.features.map(f => f.properties.seg_uid);
  const places = structuredClone({from:S.od.from,to:S.od.to});
  assert.equal(ui.w.document.querySelectorAll(".od-route").length,1);
  assert.equal(ui.find("[data-route-policy]"),null);
  assert.equal(ui.find(".od-route-same"),null);
  assert.deepEqual(displayed(),["long-green"]);
  assert.equal(ui.find(".od-route-status"),null,"카드 아래 안내 중 문구를 표시하지 않는다");
  const displayedColor = () => ui.layers.get("od-route-l").paint["line-color"];
  assert.equal(displayedColor(),"#0788f5","안내선은 파란색으로 채운다");
  assert.equal(ui.layers.get("od-route-casing").paint["line-opacity"],1);
  assert.doesNotMatch(ui.find(".od-route").textContent,/가정 평균|약 \d+분|1분 미만/);
  assert.equal(ui.find(".od-route-choice-summary").style.getPropertyValue("--route-accent"),CONFIG.routeChoice.safe.color);
  assert.match(ui.find(".od-rt-top b").textContent,/^160 m$/);
  ui.routing.refresh({frame:true});
  assert.equal(ui.frames.at(-1).bounds[1][1],35.1505,"먼 우회 구간도 지도 범위에 포함한다");
  assert.deepEqual({from:S.od.from,to:S.od.to},places);
});

test("GIS CCTV 목록은 도착지 150m 안의 안전 경로를 비추는 CCTV만 보이며 선택해도 경로와 시야를 유지한다",async t=>{
  const cctv=routePhotosHarness(),ui=await setup(t,{routePhotos:cctv.factory});
  await routeChoiceFixture(); routeChoiceCctvs();
  chooseStation(ui.find); chooseShop(ui);
  const originalPlaces=structuredClone({from:S.od.from,to:S.od.to});
  assert.deepEqual(routeCctvIds(ui),["safe-later","safe-first"]);
  assert.deepEqual(listCctvIds(ui),["safe-later","safe-first"],"반경 안의 빠른길 CCTV는 추천 경로를 비추지 않아 제외한다");
  assert.deepEqual(cctv.calls.at(-1).features,ui.sources.get("od-route").data.features,
    "현재 선택 경로의 잘린 형상을 그대로 전달한다");
  assert.deepEqual(cctv.calls.at(-1).features.map(f=>f.properties.seg_uid),["long-green"]);
  const camera=ui.find('[data-cctv-site-id="safe-first"]'),calls=cctv.calls.length,frames=ui.frames.length;
  camera.click();
  assert.equal(ui.find('[data-cctv-site-id="safe-first"]'),camera,"선택은 목록 DOM을 다시 만들지 않는다");
  assert.equal(camera.getAttribute("aria-pressed"),"true");
  assert.equal(camera.classList.contains("is-selected"),true);
  assert.deepEqual(cctv.located,["safe-first"]);
  assert.equal(cctv.coverage.siteId,"safe-first");
  assert.deepEqual(cctv.coverage.collection.features.map(f=>f.properties.seg_uid),["long-green"]);
  assert.equal(cctv.calls.length,calls);
  assert.equal(ui.frames.length,frames);
  assert.deepEqual({from:S.od.from,to:S.od.to},originalPlaces);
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

test("공유 API 경로는 선택 차량 전폭과 AI 반영 상태에 따라 안전 경로를 다시 계산한다",async t=>{
  const {createMapAssessment} = await import("../web/js/ui/map-assessment.js");
  const {initVehicleSelect} = await import("../web/js/ui/vehicle.js");
  const previousVehicle = S.vehicle;
  const previousFleet = {fleet:CONFIG.fleet,fleetDefault:CONFIG.fleetDefault};
  t.after(()=>{S.vehicle=previousVehicle;Object.assign(CONFIG,previousFleet);});
  CONFIG.fleet=[{id:"wide",label:"합성 중형차",profile:"wide",group:"시험",count:1},
    {id:"narrow",label:"합성 소형차",profile:"narrow",group:"시험",count:1}];
  CONFIG.fleetDefault="wide";
  t.mock.method(globalThis,"fetch",async url=>({ok:true,json:async()=>String(url).includes("profiles")
    ? {profiles:[{id:"wide",width:2410},{id:"narrow",width:1995}]} : {turn_radius_verified:false}}));
  const profile={id:"vehicle-midsize-pumper-team-v1",name:"서버 중형펌프차",input_width_m:2.5};
  // 서버 중형 판정과 GIS 선택 전폭은 별개다(DECISIONS §391). 도로·원본 차량 ID가 맞는 합성 게시 근거를 쓴다.
  const statuses=new Map([
    ["short-yellow",{ai_color:"red",raw_free_width_m:2.61,free_width_m:2.31}],
    ["long-green",{ai_color:"green",raw_free_width_m:4.3,free_width_m:4}],
    ["blocked-red",{ai_color:"red",raw_free_width_m:2,free_width_m:1.7}],
  ].map(([id,widths])=>[id,{road_segment_id:id,vehicle_profile_id:profile.id,
    observation_state:"current",version:1,analysis_result_id:`synthetic-${id}`,...widths}]));
  const originalStatuses=structuredClone(statuses),originalProfile=structuredClone(profile);
  const photoStore={subscribe:()=>()=>{},getVehicleSelection:()=>profile,
    get:id=>({source:"shared",connection:"online",dataset:"simulation",statusVehicle:profile,
      road:statuses.has(id) ? {road_id:id,road_status:statuses.get(id)} : null})};
  let assessment;
  const ui=await setup(t,{routeOptions:()=>assessment?.options() || {}});
  const legend=ui.w.document.createElement("div");legend.id="legend";
  ui.w.document.body.append(legend);
  await assessmentRouteFixture();
  const originalRoads=structuredClone(S.DATA.segRaw);
  await initVehicleSelect();
  assessment=createMapAssessment({photoStore,onRouteChange:()=>ui.routing.refresh()});
  t.after(()=>assessment.destroy());
  chooseStation(ui.find);chooseShop(ui);
  // 선택 차량 줄은 2026-10-28 화면에서 뺐다(DECISIONS §365). 계산에 쓴 전폭은 경로 선 속성으로 검사한다.
  const routeProperties=()=>{
    const features=ui.sources.get("od-route").data.features;
    assert.equal(features.length,1,"유효한 게시 근거와 선택 전폭으로 합성 경로 한 곳을 표시한다");
    return features[0].properties;
  };
  const select=id=>{const element=ui.find("#veh select");element.value=id;
    element.dispatchEvent(new ui.w.Event("change",{bubbles:true}));};
  const toggleAi=checked=>{const input=ui.find(".vehicle-assessment-ai input");input.checked=checked;
    input.dispatchEvent(new ui.w.Event("change"));};
  assert.equal(ui.find(".od-rt-basis"),null);
  assert.equal(routeProperties().seg_uid,"long-green","넓은 선택 차량은 서버 측정 폭이 부족한 짧은 도로를 우회한다");
  assert.equal(routeProperties().demo_vehicle_width_m,2.41);
  assert.equal(routeProperties().demo_width_source,"shared");
  assert.equal(routeProperties().demo_source_vehicle_profile_id,profile.id);
  assert.equal(routeProperties().demo_analysis_result_id,"synthetic-long-green");
  ui.routing.refresh();
  assert.equal(routeProperties().demo_vehicle_width_m,2.41,"재계산도 서버 중형 전폭으로 되돌리지 않는다");
  select("narrow");
  assert.equal(ui.find("[data-route-policy]"),null);
  assert.equal(routeProperties().seg_uid,"short-yellow","같은 측정 근거에서 좁은 차량은 짧은 도로를 쓴다");
  assert.equal(routeProperties().demo_vehicle_width_m,1.995);
  assert.equal(routeProperties().demo_effective_verdict,"clear");
  assert.equal(routeProperties().demo_source_ai_color,"red","서버 중형의 원본 판정과 선택 차량 비교색을 구분한다");
  assert.equal(routeProperties().demo_corrected_width_m,2.31);
  assert.equal(routeProperties().demo_width_deduction_m,0.3,"이미 차감된 서버 폭에서 다시 차감하지 않는다");
  assert.equal(assessment.captureVehicleProfileId(),profile.id);
  select("wide");
  assert.equal(routeProperties().seg_uid,"long-green");
  toggleAi(false);
  assert.equal(routeProperties().demo_vehicle_width_m,2.41);
  assert.equal(routeProperties().demo_width_source,"gis");
  assert.equal(routeProperties().demo_corrected_width_m,3.7);
  toggleAi(true);
  assert.equal(routeProperties().demo_width_source,"shared");
  assert.equal(routeProperties().demo_corrected_width_m,4);
  assert.equal(routeProperties().demo_vehicle_width_m,2.41);
  assert.deepEqual(statuses,originalStatuses,"차종·AI 반영 변경이 서버 게시색과 측정값을 덮지 않는다");
  assert.deepEqual(profile,originalProfile);
  assert.deepEqual(S.DATA.segRaw,originalRoads,"발행 도로 원자료도 보존한다");
  ui.find('[data-act="clear"][data-role="to"]').click();
  assert.equal(ui.find(".od-rt-top"),null);
});

test("기본 GIS는 차량 폭 갱신 뒤 안전 경로의 비교색·거리·CCTV를 카메라 이동 없이 표시한다",async t=>{
  const {widthEdgePolicy} = await import("../web/js/road-assessment/width-policy.js");
  let width = 2.5;
  const cctv=routePhotosHarness(),ui=await setup(t,{routePhotos:cctv.factory,
    routeOptions:() => ({edgePolicy:widthEdgePolicy(width)})});
  await assessmentRouteFixture();
  chooseStation(ui.find); chooseShop(ui);
  assert.deepEqual(ui.sources.get("od-route").data.features.map(f=>f.properties.seg_uid),["long-green"]);
  assert.deepEqual(routeCctvIds(ui),["safe-later","safe-first"]);
  const places=structuredClone({from:S.od.from,to:S.od.to}),frames=ui.frames.length,jumps=ui.jumps.length;
  width = 1.995;
  ui.routing.refresh({frame:false});
  const features = ui.sources.get("od-route").data.features;
  assert.deepEqual(features.map(f=>f.properties.seg_uid),["short-yellow"]);
  assert.equal(features[0].properties.verdict,"needs_cv","발행 원자료 색은 보존한다");
  assert.equal(features[0].properties.demo_effective_verdict,"clear","표시·집계는 현재 차량의 비교색을 쓴다");
  assert.match(ui.find(".od-rt-top b").textContent,/^80 m$/);
  assert.deepEqual(routeCctvIds(ui),["fast-later","fast-first"]);
  assert.deepEqual(cctv.calls.at(-1).features,features);
  assert.equal(ui.frames.length,frames);
  assert.equal(ui.jumps.length,jumps);
  assert.deepEqual({from:S.od.from,to:S.od.to},places);
});

test("기본 GIS는 통행 불가 판단과 철회에 따라 안전 경로와 CCTV를 교체한다",async t=>{
  const {widthEdgePolicy} = await import("../web/js/road-assessment/width-policy.js");
  let judgment = null;
  const manualReview = {get:uid => uid === "short-yellow" ? judgment : null};
  const cctv=routePhotosHarness(),ui=await setup(t,{routePhotos:cctv.factory,
    routeOptions:() => ({edgePolicy:widthEdgePolicy(1.995,{manualReview})})});
  await assessmentRouteFixture();
  chooseStation(ui.find); chooseShop(ui);
  assert.deepEqual(ui.sources.get("od-route").data.features.map(f=>f.properties.seg_uid),["short-yellow"]);
  assert.deepEqual(routeCctvIds(ui),["fast-later","fast-first"]);
  const frames=ui.frames.length,jumps=ui.jumps.length;
  judgment = {id:"synthetic-review",decision:"impassable",reason:"합성 사진의 통행 불가 판단",expiresAt:Date.now()+60000};
  ui.routing.refresh();
  assert.deepEqual(ui.sources.get("od-route").data.features.map(f=>f.properties.seg_uid),["long-green"]);
  assert.match(ui.find(".od-rt-top").textContent,/120 m/);
  assert.deepEqual(routeCctvIds(ui),["safe-later","safe-first"]);
  judgment = null;
  ui.routing.refresh();
  assert.deepEqual(ui.sources.get("od-route").data.features.map(f=>f.properties.seg_uid),["short-yellow"]);
  assert.match(ui.find(".od-rt-top").textContent,/80 m/);
  assert.deepEqual(routeCctvIds(ui),["fast-later","fast-first"]);
  assert.equal(ui.frames.length,frames);
  assert.equal(ui.jumps.length,jumps);
});

test("기본 GIS의 AI 근거 실패는 이전 경로와 CCTV를 지우고 복구 시 안전 경로를 다시 안내한다",async t=>{
  const {widthEdgePolicy} = await import("../web/js/road-assessment/width-policy.js");
  let connection = "online";
  const photoStore = {get:() => ({connection,road:null,running:false,pollExpired:false})};
  const cctv=routePhotosHarness(),ui=await setup(t,{routePhotos:cctv.factory,
    routeOptions:() => ({edgePolicy:widthEdgePolicy(2.5,{photoStore})})});
  await assessmentRouteFixture();
  chooseStation(ui.find); chooseShop(ui);
  assert.deepEqual(routeCctvIds(ui),["safe-later","safe-first"]);
  const places=structuredClone({from:S.od.from,to:S.od.to}),frames=ui.frames.length,jumps=ui.jumps.length;
  connection = "unavailable";
  ui.routing.refresh();
  assert.equal(ui.find("[data-route-policy]"),null);
  assert.deepEqual(ui.sources.get("od-route").data.features,[]);
  assert.deepEqual(routeCctvIds(ui),[]);
  assert.equal(ui.find(".od-rt-top"),null);
  assert.match(ui.find(".od-route.bad").textContent,/경로 없음/);
  assert.equal(cctv.calls.at(-1).ok,false);
  connection = "online";
  ui.routing.refresh();
  assert.deepEqual(ui.sources.get("od-route").data.features.map(f=>f.properties.seg_uid),["long-green"]);
  assert.match(ui.find(".od-rt-top").textContent,/120 m/);
  assert.deepEqual(routeCctvIds(ui),["safe-later","safe-first"]);
  assert.equal(ui.frames.length,frames);
  assert.equal(ui.jumps.length,jumps);
  assert.deepEqual({from:S.od.from,to:S.od.to},places);
});

test("원본: CCTV 방향키는 순번과 양끝을 순환하고 사진·늦은 목록 갱신 뒤에도 목록 초점을 유지한다",async t=>{
  const {ui,cctv,ids,button}=await keyboardCctvFixture(t);
  const second=button(ids[1]);
  second.click();
  assert.equal(ui.w.document.activeElement,second,"사진 없는 CCTV 클릭도 목록에 초점을 둔다");
  // UI 동작만 검증하는 합성 사진 두 지점. 실제 촬영 자료나 분석 결과를 뜻하지 않는다.
  const catalog=routeCaptureCatalog(ids.slice(1,3).map((siteId,index)=>({siteId,label:`키보드 검수 ${index+2}`,
    coordinates:S.DATA.cctv.features.find(feature=>feature.properties.cctv_site_id===siteId).geometry.coordinates,
    photos:[0,1].map(photo=>({url:`./keyboard-${index}-${photo}.jpg`,label:`검수 사진 ${photo+1}`}))})));
  const {groups}=catalog;
  await Promise.resolve();
  cctv.photos.publish(catalog);
  assert.notEqual(button(ids[1]),second,"사진 도착은 원본의 부분 목록을 갱신한다");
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
  const routeData=ui.sources.get("od-route").data,frames=ui.frames.length,calls=cctv.calls.length;
  const places=structuredClone({from:S.od.from,to:S.od.to});
  button(ids[0]).click();
  cctvKey(ui,button(ids[0]),"ArrowRight");
  // 경로 CCTV 격자 창(route-cctv-grid.js)도 dialog 라 사진창은 클래스로 고른다.
  assert.equal(ui.find(".cctv-photo-dialog").open,true);
  assert.equal(ui.w.document.activeElement,button(ids[1]),"사진창이 열려도 연속 탐색의 초점은 목록에 남는다");
  ui.find(".cctv-photo-info-toggle").focus();
  cctvKey(ui,ui.w.document.activeElement,"Escape");
  assert.equal(ui.find(".cctv-photo-dialog").open,false);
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
  assert.equal(ui.sources.get("od-route").data,routeData);
  assert.equal(ui.frames.length,frames); assert.equal(cctv.calls.length,calls);
  assert.deepEqual({from:S.od.from,to:S.od.to},places);
  viewer.close();
  ui.find('[data-act="swap"]').click();
  const nextIds=listCctvIds(ui);
  assert.ok(nextIds.length>=2);
  assert.notDeepEqual(nextIds,ids,"출발·도착을 맞바꾸면 새 도착지 기준으로 목록을 다시 만든다");
  button(nextIds[0]).click();
  cctvKey(ui,ui.w.document.activeElement,"ArrowRight");
  assert.equal(cctv.photos.getSelectedSiteId(),nextIds[1]);
  assert.equal(ui.w.document.activeElement,button(nextIds[1]));
});

test("원본: 빈 CCTV 목록은 방향키를 가로채지 않고 한 항목은 사진을 다시 열지 않는다",async t=>{
  const {ui,cctv,ids,button}=await keyboardCctvFixture(t);
  const cameras=S.DATA.cctv.features;
  S.DATA.cctv={type:"FeatureCollection",features:[]};
  cctv.photos.publish(routeCaptureCatalog());
  assert.deepEqual(listCctvIds(ui),[]);
  const section=ui.find(".route-photos");
  section.tabIndex=0; section.focus();
  assert.equal(cctvKey(ui,section,"ArrowDown").defaultPrevented,false);
  assert.deepEqual(cctv.located,[]); assert.deepEqual(cctv.opened,[]);
  S.DATA.cctv={type:"FeatureCollection",features:cameras.filter(feature=>feature.properties.cctv_site_id===ids[0])};
  cctv.photos.publish(routeCaptureCatalog());
  assert.deepEqual(listCctvIds(ui),[ids[0]]);
  const only=button(ids[0]); only.click();
  const located=cctv.located.length,opened=cctv.opened.length;
  for(const key of ["ArrowRight","ArrowDown","ArrowLeft","ArrowUp"]){
    assert.equal(cctvKey(ui,only,key).defaultPrevented,true);
    assert.equal(ui.w.document.activeElement,only);
    assert.equal(cctv.photos.getSelectedSiteId(),ids[0]);
    assert.equal(cctv.located.length,located); assert.equal(cctv.opened.length,opened);
  }
  S.DATA.cctv={type:"FeatureCollection",features:cameras};
  cctv.photos.publish(routeCaptureCatalog());
  assert.equal(ui.w.document.activeElement,button(ids[0]),"갱신된 목록에서도 같은 지점의 초점을 유지한다");
  cctvKey(ui,ui.w.document.activeElement,"ArrowRight");
  assert.equal(cctv.photos.getSelectedSiteId(),ids[1],"늦게 늘어난 목록의 다음 항목을 탐색한다");
});

test("CCTV 키보드 탐색은 조합키·편집 입력·목록 밖 동작과 기존 장소 검색을 건드리지 않는다",async t=>{
  const {ui,cctv,ids,button}=await keyboardCctvFixture(t);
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
  ui.routing.refresh({frame:true});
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
  assert.ok(ui.find(".od-rt-top .od-rt-km"),"경로 요약을 표시한다");
  assert.deepEqual(routeCctvIds(ui),rows);
  assert.deepEqual({from:S.od.from,to:S.od.to},places);
  assert.equal(ui.w.document.activeElement,button);
  ui.find('[data-act="clear"][data-role="to"]').click();
  assert.equal(ui.find('[data-act="route-frame"]'),null,"경로를 해제하면 전체 경로 버튼도 사라진다");
});

test("원본: 전체 경로는 사진창을 닫은 뒤 기존 범위를 맞추고 사진 없는 CCTV 선택은 유지한다",async t=>{
  const cctv=routePhotosHarness(),ui=await setup(t,{routePhotos:cctv.factory});
  const rectangle=(left,top,width,height)=>({left,top,width,height,right:left+width,bottom:top+height});
  const mapBox=rectangle(0,0,1280,720),panelBox=rectangle(0,0,288,720);
  const map=ui.find("#map"),panel=ui.w.document.createElement("aside");
  panel.id="panel"; panel.getBoundingClientRect=()=>panelBox;
  ui.w.document.body.append(panel);
  map.getBoundingClientRect=()=>mapBox;
  S.map.getContainer=()=>map;
  await routeChoiceFixture(); routeChoiceCctvs();
  chooseStation(ui.find); chooseShop(ui);
  ui.routing.refresh({frame:true});
  const button=ui.find('[data-act="route-frame"]');
  assert.ok(button);
  const automaticPadding=structuredClone(ui.frames.at(-1).options.padding);
  assert.deepEqual(automaticPadding,{top:24,bottom:24,left:312,right:24},"패널이 있는 자동 맞춤도 기존 여백을 유지한다");
  const selected=routeCctvIds(ui)[0];
  cctv.photos.select(selected);
  button.click();
  const ordinary=structuredClone(ui.frames.at(-1));
  assert.equal(ordinary.options.pitch,0,"전체 경로 버튼은 사진창이 없어도 2D 화면으로 맞춘다");
  assert.equal(ordinary.options.bearing,0,"전체 경로 버튼은 정북 방향으로 맞춘다");
  assert.deepEqual(ordinary.options.padding,{top:84,bottom:84,left:372,right:84},
    "원본 버튼은 핀 높이 절반인 60px 여유를 더한다");
  const places=structuredClone({from:S.od.from,to:S.od.to});
  const routeData=ui.sources.get("od-route").data,calls=cctv.calls.length;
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
  assert.equal(ui.sources.get("od-route").data,routeData);
  assert.deepEqual({from:S.od.from,to:S.od.to},places);
  assert.ok(ui.find(".od-rt-top .od-rt-km"),"경로 요약을 표시한다");
  cctv.photos.select(selected);
  button.click();
  assert.deepEqual(ui.frames.at(-1),ordinary,"사진창이 닫혀 있어도 같은 전체 경로 맞춤을 사용한다");
  assert.equal(cctv.photos.getSelectedSiteId(),selected,"열린 사진이 없는 CCTV 선택은 해제하지 않는다");
  photo.remove();
  button.click();
  assert.deepEqual(ui.frames.at(-1),ordinary,"사진창이 없을 때 기존 맞춤은 달라지지 않는다");
  assert.equal(cctv.photos.getSelectedSiteId(),selected);
});

test("원본 CCTV 목록은 역방향·도로 접근점 변경을 따르고 실패·한쪽 해제·초기화 때 이전 내용을 지운다",async t=>{
  const cctv=routePhotosHarness(),ui=await setup(t,{routePhotos:cctv.factory});
  await routeChoiceFixture(); routeChoiceCctvs();
  chooseStation(ui.find); chooseShop(ui);
  ui.find('[data-act="swap"]').click();
  assert.deepEqual(routeCctvIds(ui),["safe-later","safe-first"]);
  const destination=structuredClone(S.od.to);
  ui.find('[data-cctv-site-id="safe-later"]').click();
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  ui.mapClick([126.9203,35.15015]);
  assert.deepEqual(S.od.to.c,destination.c,"도로 접근점 수정은 시설 위치를 바꾸지 않는다");
  assert.equal(S.od.to.name,destination.name);
  assert.ok(S.od.to.roadC);
  assert.equal(S.od.to.roadSelection,"manual");
  assert.ok(ui.find(".od-rt-top .od-rt-km"),"경로 요약을 표시한다");
  assert.equal(cctv.photos.getSelectedSiteId(),null);
  assert.deepEqual(cctv.calls.at(-1).features,ui.sources.get("od-route").data.features,
    "시설 접근선이나 전체 도로를 경로 CCTV 조회에 섞지 않는다");
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  ui.mapClick([126.9204,35.1497]);
  assert.equal(cctv.calls.at(-1).ok,false);
  assert.deepEqual(routeCctvIds(ui),[]);
  const destinationPanel=ui.find(".route-photos");
  assert.ok(destinationPanel,"경로 실패에도 도착지 CCTV 창을 다시 열 수 있다");
  assert.equal(destinationPanel.querySelector("h3").textContent,"도착지 주변 CCTV");
  assert.match(destinationPanel.querySelector('[data-act="route-grid"]').textContent,/한 화면/);
  assert.equal(destinationPanel.querySelector("[data-cctv-site-id]"),null);
  assert.equal(destinationPanel.querySelector('[data-act="route-frame"]'),null);
  assert.equal(cctv.coverage,null);
  ui.find('[data-act="reset-road"][data-role="to"]').click();
  assert.ok(routeCctvIds(ui).length);
  ui.find('[data-act="clear"][data-role="from"]').click();
  assert.deepEqual(routeCctvIds(ui),[]);
  assert.deepEqual(cctv.calls.at(-1).features,[]);
  assert.equal(ui.find(".route-photos"),null);
  chooseShop(ui,"from");
  assert.ok(ui.find(".od-rt-top .od-rt-km"),"경로 요약을 표시한다");
  assert.deepEqual(routeCctvIds(ui),["safe-later","safe-first"]);
  clearBoth(ui);
  assert.equal(S.od.from,null); assert.equal(S.od.to,null);
  assert.equal(ui.find(".route-photos"),null);
  assert.equal(cctv.coverage,null);
  chooseStation(ui.find); chooseShop(ui);
  assert.equal(ui.find("[data-route-policy]"),null);
  assert.deepEqual(routeCctvIds(ui),["safe-later","safe-first"]);
});

test("원본 GIS에서 사진이 늦게 와도 검색 입력·결과·포커스·선택 경로·시야를 보존한다",async t=>{
  const cctv=routePhotosHarness(),ui=await setup(t,{routePhotos:cctv.factory});
  await routeChoiceFixture(); routeChoiceCctvs();
  chooseStation(ui.find); chooseShop(ui);
  ui.find('[data-cctv-site-id="safe-first"]').click();
  const input=ui.input("from","커피"),drop=ui.find('.od-field.from .od-drop');
  const row=drop.querySelector(".od-row"),summary=ui.find(".od-route");
  assert.ok(row); assert.equal(drop.classList.contains("show"),true);
  const calls=cctv.calls.length,frames=ui.frames.length;
  const source=structuredClone(ui.sources.get("od-route").data),places=structuredClone({from:S.od.from,to:S.od.to});
  cctv.photos.publish(routeCaptureCatalog([{siteId:"safe-first",label:"합성 CCTV",photos:[{url:"./late.jpg"}]}]));
  assert.match(ui.find('[data-cctv-site-id="safe-first"]').textContent,/사진 1장/);
  assert.equal(ui.find('[data-cctv-site-id="safe-first"]').getAttribute("aria-pressed"),"true");
  assert.equal(ui.find('.od-in[data-role="from"]'),input);
  assert.equal(input.value,"커피");
  assert.equal(ui.w.document.activeElement,input);
  assert.equal(ui.find('.od-field.from .od-drop'),drop);
  assert.equal(drop.querySelector(".od-row"),row);
  assert.equal(drop.classList.contains("show"),true);
  assert.equal(ui.find(".od-route"),summary);
  assert.equal(ui.find("[data-route-policy]"),null);
  assert.deepEqual(ui.sources.get("od-route").data,source);
  assert.deepEqual({from:S.od.from,to:S.od.to},places);
  assert.equal(cctv.calls.length,calls,"늦은 사진은 경로 재계산이나 setRoute를 일으키지 않는다");
  assert.equal(ui.frames.length,frames);
  cctv.photos.select("safe-later");
  assert.equal(ui.find('[data-cctv-site-id="safe-later"]').getAttribute("aria-pressed"),"true");
  assert.equal(ui.w.document.activeElement,input);
  assert.equal(cctv.calls.length,calls);
  assert.equal(ui.frames.length,frames);
});

test("원본 지도 종료는 CCTV 구독·강조를 정리하고 늦은 사진 콜백은 목록을 되살리지 않는다",async t=>{
  const cctv=routePhotosHarness(),ui=await setup(t,{routePhotos:cctv.factory});
  await routeChoiceFixture(); routeChoiceCctvs();
  chooseStation(ui.find); chooseShop(ui);
  ui.find('[data-cctv-site-id="safe-first"]').click();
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
  cctv.photos.select("safe-later");
  ui.remove();
  assert.equal(ui.find("#od").innerHTML,html);
  assert.equal(cctv.calls.length,calls);
  assert.equal(ui.frames.length,frames);
  assert.equal(cctv.destroys,1);
});

test("일반 GIS는 맞바꾸기·도로 수정·한쪽 재입력·전체 비우기 후 재입력에도 안전 경로를 표시한다", async t => {
  const ui = await setup(t);
  await routeChoiceFixture();
  chooseStation(ui.find); chooseShop(ui);
  const assertSafe = () => {
    assert.ok(ui.find(".od-rt-top .od-rt-km"),"경로 요약을 표시한다");
    assert.equal(ui.find("[data-route-policy]"),null);
    assert.equal(ui.find(".od-route-status"),null);
  };
  ui.find('[data-act="swap"]').click(); assertSafe();
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  ui.mapClick([126.9203,35.150125]); assertSafe();
  ui.find('[data-act="reset-road"][data-role="to"]').click(); assertSafe();
  ui.find('[data-act="clear"][data-role="from"]').click();
  assert.equal(ui.find(".od-route-options"),null);
  assert.equal(ui.find(".od-route-status"),null);
  for(const source of ["od-route","od-route-arrows","od-access","od-road-points"])
    assert.deepEqual(ui.sources.get(source).data.features,[]);
  chooseShop(ui,"from"); assertSafe();
  clearBoth(ui);
  chooseStation(ui.find); chooseShop(ui);
  assertSafe();
  assert.equal(ui.find(".od-route-status"),null,"카드 아래 안내 중 문구를 표시하지 않는다");
});

test("일반 GIS는 두 기준으로 찾은 길이 같아도 안전 경로 카드 하나만 표시한다", async t => {
  const ui = await setup(t);
  await roadFixture();
  chooseStation(ui.find); chooseShop(ui);
  assert.equal(ui.find(".od-route-same"),null);
  assert.equal(ui.w.document.querySelectorAll(".od-route").length,1);
  assert.equal(ui.find("[data-route-policy]"),null);
  assert.ok(ui.find(".od-rt-top .od-rt-km"),"경로 요약을 표시한다");
  assert.deepEqual(ui.sources.get("od-route").data.features.map(f=>f.properties.seg_uid),["a"]);
});

test("일반 GIS 직접 지정한 차단 도로는 실패 사유를 보이고 이전 안내선을 지운다", async t => {
  const ui = await setup(t);
  await routeChoiceFixture();
  chooseStation(ui.find); chooseShop(ui);
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  ui.mapClick([126.9204,35.1497]);
  assert.equal(ui.find("[data-route-policy]"),null);
  assert.match(ui.find(".od-route.bad").textContent,/통행 불가/);
  assert.match(ui.find(".od-route.bad").textContent,/도로상 경로 없음/);
  assert.deepEqual(ui.sources.get("od-route").data.features,[]);
  ui.find('[data-act="reset-road"][data-role="to"]').click();
  assert.ok(ui.find(".od-rt-top .od-rt-km"),"경로 요약을 표시한다");
  assert.equal(ui.find(".od-route.bad"),null);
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
  assert.match(ui.find(".od-rt-top b").textContent, /^80 m$/);
  assert.equal(ui.find(".od-field.from .od-road-note"), null, "도로 지정 중이 아니면 설명 줄을 두지 않는다(DECISIONS §365)");
  assert.equal(ui.find('.od-field.from .od-road-choice'),null);
  assert.match(ui.find('[data-act="pick-road"][data-role="to"]').title, /도로 연결 후보 · 자동 · 검수도로/);
  assert.equal(S.od.from.roadC, undefined);
});

test("진입 제한 골목의 연결 입구까지 자동 경로를 표시하며 제외 거리와 시설 위치 차이를 구분한다", async t => {
  const ui = await setup(t);
  await entranceFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  assert.equal(ui.find(".od-rt-top b").textContent, "골목 입구까지 · 50 m");
  assert.match(ui.find('[data-act="pick-road"][data-role="to"]').title, /연결된 골목 입구 · 자동 · 검수대로/);
  assert.equal(ui.find('[data-act="pick-road"][data-role="to"]').textContent, "도착 도로 수정");
  assert.equal(S.od.to.name, "동명펍");
  assert.deepEqual(S.od.to.c, [126.92, 35.15]);
  assert.equal(S.od.to.roadC, undefined);
  assert.deepEqual(ui.sources.get("od").data.features[1].geometry.coordinates, S.od.to.c);
  // 자동 입구는 원래 시설 두 점보다 남쪽이다. 시설과 도로 지점을 모두 화면에 넣는다.
  assert.equal(ui.frames.length,0,"장소 선택만으로 연결 입구를 향해 지도를 옮기지 않는다");
  ui.routing.refresh({frame:true});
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
  assert.match(ui.find('[data-act="pick-road"][data-role="to"]').title, /직접 지정한 도로 · 검수골목/);
  assert.deepEqual(S.od.to.roadC, [126.9201, 35.14996]);
  assert.deepEqual(S.od.to.c, [126.92, 35.15]);
  ui.find('[data-act="reset-road"][data-role="to"]').click();
  assert.equal(S.od.to.roadC, undefined);
  assert.equal(ui.find(".od-rt-top b").textContent, "골목 입구까지 · 50 m");
  assert.match(ui.find('[data-act="pick-road"][data-role="to"]').title, /연결된 골목 입구 · 자동/);
});

test("입구 후보를 자동 선택한 장소를 맞바꿔도 시설과 경로를 보존하고 출발 도로 수정 행은 숨긴다", async t => {
  const ui = await setup(t);
  await entranceFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  const origin = structuredClone(S.od.from), destination = structuredClone(S.od.to);
  ui.find('[data-act="swap"]').click();
  assert.deepEqual(S.od.from, destination);
  assert.deepEqual(S.od.to, origin);
  assert.equal(ui.find(".od-rt-top b").textContent, "골목 입구부터 · 50 m");
  assert.equal(ui.find('.od-field.from .od-road-choice'),null);
  assert.ok(ui.find('[data-act="pick-road"][data-role="to"]'));
});

test("자동 입구 경로를 비우면 입구와 미확인 접근 표시도 남기지 않는다", async t => {
  const ui = await setup(t);
  await entranceFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  clearBoth(ui);
  assert.equal(S.od.from, null);
  assert.equal(S.od.to, null);
  assert.equal(ui.find(".od-route"), null);
  for(const source of ["od-route", "od-route-arrows", "od-access", "od-road-points"])
    assert.deepEqual(ui.sources.get(source).data.features, []);
});

test("도로 지점을 직접 지정해도 시설 좌표와 이름을 보존하고 접근 검증으로 표시하지 않는다", async t => {
  const ui = await setup(t);
  await roadFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  ui.find('[data-act="swap"]').click();
  const original = structuredClone(S.od.to);
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  assert.equal(S.od.picking, "to");
  assert.equal(S.od.pickMode, "road");
  assert.match(ui.find(".od-field.to .od-road-note").textContent, /차량 출입구와 연결되는 도로/);
  ui.mapClick([126.9205, 35.15005]);
  assert.deepEqual(S.od.to.c, original.c);
  assert.equal(S.od.to.name, original.name);
  assert.equal(S.od.to.src, original.src);
  assert.ok(Math.abs(S.od.to.roadC[0] - 126.9205) < 1e-9);
  assert.equal(S.od.to.roadC[1], 35.15);
  assert.equal(S.od.picking, null);
  assert.equal(S.od.pickMode, null);
  assert.deepEqual(ui.sources.get("od").data.features[1].geometry.coordinates, original.c);
  assert.match(ui.find('[data-act="pick-road"][data-role="to"]').title, /직접 지정한 도로/);
  assert.match(ui.find(".od-rt-top b").textContent, /50 m/);
  const chosen = structuredClone(S.od.to);
  ui.mapClick([126.9202, 35.15]);
  assert.deepEqual(S.od.to, chosen);
});

test("직접 지정한 도로를 자동 후보로 되돌리면 옛 도로 좌표와 지도 대기를 지운다", async t => {
  const ui = await setup(t);
  await roadFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  ui.mapClick([126.9205, 35.15]);
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  ui.find('[data-act="reset-road"][data-role="to"]').click();
  assert.equal(S.od.to.roadC, undefined);
  assert.equal(S.od.picking, null);
  assert.equal(ui.find('[data-act="reset-road"][data-role="to"]'), null);
  assert.match(ui.find(".od-rt-top b").textContent, /80 m/);
  assert.match(ui.find('[data-act="pick-road"][data-role="to"]').title, /자동/);
});

test("맞바꾸기는 장소에 연결된 도로 지점도 옮기며 이전 지도 지정 대기를 종료한다", async t => {
  const ui = await setup(t);
  await roadFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  ui.mapClick([126.9205, 35.15]);
  const origin = structuredClone(S.od.from), destination = structuredClone(S.od.to);
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  ui.find('[data-act="swap"]').click();
  assert.deepEqual(S.od.from, destination);
  assert.deepEqual(S.od.to, origin);
  assert.equal(S.od.picking, null);
  assert.equal(document.body.classList.contains("od-picking"), false);
  assert.equal(ui.find('.od-field.from .od-road-choice'),null,"직접 지정한 도로가 출발로 이동해도 수정 행은 없다");
  assert.match(ui.find('[data-act="pick-road"][data-role="to"]').title, /자동/);
  ui.mapClick();
  assert.deepEqual(S.od.to, origin);
  assert.deepEqual(S.od.from, destination);
  ui.find('[data-act="swap"]').click();
  assert.deepEqual(S.od.to,destination,"다시 도착으로 옮겨도 직접 지정한 도로를 보존한다");
  assert.match(ui.find('[data-act="pick-road"][data-role="to"]').title, /직접 지정/);
  assert.ok(ui.find('[data-act="reset-road"][data-role="to"]'));
});

test("새 장소 검색 선택은 이전 도로 지정을 제거하고 다른 칸의 지도 대기도 취소한다", async t => {
  const ui = await setup(t);
  await roadFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  ui.mapClick([126.9205, 35.15]);
  ui.find('[data-act="swap"]').click();
  assert.ok(S.od.from.roadC,"도착 도로를 지정한 뒤 맞바꾸면 출발에 연결된 도로도 유지한다");
  const destination=structuredClone(S.od.to);
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  chooseShop(ui, "from", "커피");
  assert.equal(S.od.from.name, "커피내음");
  assert.equal(S.od.from.roadC, undefined);
  assert.equal(S.od.picking, null);
  ui.mapClick();
  assert.deepEqual(S.od.to,destination);
});

test("Esc는 도로 지정 모드만 취소하고 기존 장소와 도로를 보존한다", async t => {
  const ui = await setup(t);
  await roadFixture();
  chooseStation(ui.find,"to");
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  ui.mapClick([126.9205, 35.15]);
  const previous = structuredClone(S.od.to);
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  document.dispatchEvent(new ui.w.KeyboardEvent("keydown", { key:"Escape", bubbles:true }));
  assert.equal(S.od.picking, null);
  assert.equal(S.od.pickMode, null);
  assert.deepEqual(S.od.to, previous);
  ui.mapClick();
  assert.deepEqual(S.od.to, previous);
});

test("도로 자료가 없으면 지정 실패를 알리고 기존 시설 지점을 보존한다", async t => {
  const ui = await setup(t);
  const { initRoute } = await import("../web/js/ui/route.js");
  initRoute(null);
  chooseStation(ui.find,"to");
  const original = structuredClone(S.od.to);
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  ui.mapClick();
  assert.deepEqual(S.od.to, original);
  assert.match(ui.find(".od-field.to .od-road-note").textContent, /선택할 도로 자료가 없습니다/);
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  assert.equal(S.od.picking, null);
});

test("최근접 도로가 차단된 경우 도로 경로 실패와 시설 접근 미확인을 각각 표시한다", async t => {
  const ui = await setup(t);
  await roadFixture({ verdict:"blocked" });
  chooseStation(ui.find);
  chooseShop(ui);
  assert.equal(ui.find(".od-route.bad b").textContent, "도로상 경로 없음");
  assert.equal(ui.find(".od-rt-top"), null);
  assert.equal(ui.find(".od-access-warning"), null, "시설 접근 블록은 2026-10-28 화면에서 뺐다(DECISIONS §365)");
});

for(const action of ["clear"]){
  test(`${action}: 장소를 지우면 도로 지정과 경로·접근 선도 지운다`, async t => {
    const ui = await setup(t);
    await roadFixture();
    chooseStation(ui.find);
    chooseShop(ui);
    ui.find('[data-act="pick-road"][data-role="to"]').click();
    ui.mapClick([126.9205, 35.15]);
    ui.find('[data-act="pick-road"][data-role="to"]').click();
    ui.find(`[data-act="${action}"]${action === "clear" ? '[data-role="to"]' : ""}`).click();
    assert.equal(S.od.to, null);
    assert.equal(S.od.picking, null);
    assert.equal(ui.find(".od-route"), null);
    assert.equal(ui.find(".od-access-warning"), null);
    for(const source of ["od-route", "od-route-arrows", "od-access", "od-road-points"])
      assert.deepEqual(ui.sources.get(source).data.features, []);
  });
}

test("명시적으로 요청한 지도 맞춤은 좁은 창의 위쪽 패널을 제외하고 시설과 도로 지점을 표시한다", async t => {
  const ui = await setup(t);
  await roadFixture();
  const panel = document.createElement("aside");
  panel.id = "panel";
  panel.getBoundingClientRect = () => ({ width:500, height:400, top:0, bottom:400, left:0, right:500 });
  document.body.appendChild(panel);
  S.map.getContainer = () => ({ getBoundingClientRect:() => ({ width:500, height:900, top:0, bottom:900, left:0, right:500 }) });
  chooseStation(ui.find);
  chooseShop(ui);
  assert.equal(ui.frames.length,0,"좁은 창에서도 장소 선택은 지도 시야를 보존한다");
  ui.routing.refresh({frame:true});
  assert.deepEqual(ui.frames.at(-1).options.padding, {top:424, bottom:24, left:24, right:24});
  assert.equal(ui.frames.at(-1).options.pitch, 0, "좁은 지도 영역은 기울기 없이 양끝을 보여준다");
  S.map.getContainer = () => ({ getBoundingClientRect:() => ({ width:500, height:500, top:400, bottom:900, left:0, right:500 }) });
  chooseShop(ui);
  ui.routing.refresh({frame:true});
  assert.deepEqual(ui.frames.at(-1).options.padding, {top:24, bottom:24, left:24, right:24},
    "지도가 패널 아래로 분리되면 패널 높이를 두 번 더하지 않는다");
});

test("차량 폭 판정은 음수·0·0.3·0.31m 경계와 이전 0.5m 상한을 구분한다", async () => {
  const {widthEdgePolicy} = await import("../web/js/road-assessment/width-policy.js");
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
  const {evaluateWidthOverview} = await import("../web/js/road-assessment/width-policy.js");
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
  const {widthEdgePolicy} = await import("../web/js/road-assessment/width-policy.js");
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

test("도착(신고 지점)을 넣으면 발생 시간을 남기고, 같은 곳 재선택은 유지, 다른 곳·비우기는 바꾼다", async t => {
  const ui = await setup(t);
  assert.equal(S.od.incidentAt, null, "도착지가 없으면 발생 시간도 없다");
  const before = Date.now();
  chooseShop(ui, "to", "동명");
  assert.ok(S.od.incidentAt >= before && S.od.incidentAt <= Date.now(), "도착지를 넣은 시각을 남긴다");
  // 과거에 넣은 사건처럼 꾸며 두고 같은 곳을 다시 고르면 처음 시각을 지킨다.
  S.od.incidentAt = 1000;
  chooseShop(ui, "to", "동명");
  assert.equal(S.od.incidentAt, 1000, "같은 장소 재선택은 새 사건이 아니다");
  chooseShop(ui, "to", "커피");
  assert.ok(S.od.incidentAt >= before, "다른 장소는 새 사건으로 본다");
  S.od.incidentAt = 1000;
  chooseStation(ui.find, "from");
  assert.equal(S.od.incidentAt, 1000, "출발지 변경은 발생 시간을 건드리지 않는다");
  ui.find('[data-act="swap"]').click();
  assert.equal(S.od.to.src, "station");
  assert.ok(S.od.incidentAt !== 1000 && S.od.incidentAt >= before, "맞바꾸기로 도착지가 바뀌면 시각도 바뀐다");
  ui.find('[data-act="clear"][data-role="to"]').click();
  assert.equal(S.od.to, null);
  assert.equal(S.od.incidentAt, null, "도착지를 비우면 시각도 비운다");
  chooseShop(ui, "to", "동명");
  assert.ok(S.od.incidentAt != null);
  clearBoth(ui);
  assert.equal(S.od.incidentAt, null, "전체 비우기도 시각을 지운다");
});

test("시계에서 직접 넣은 사건 시각은 도착지를 바꿔도 유지하고 비우면 지운다", async t => {
  const ui = await setup(t);
  chooseShop(ui, "to", "동명");
  S.od.incidentAt = 1000; S.od.incidentManual = true;
  chooseShop(ui, "to", "커피");
  assert.equal(S.od.incidentAt, 1000, "직접 입력한 시각은 다른 장소를 골라도 유지한다");
  assert.equal(S.od.incidentManual, true);
  ui.find('[data-act="clear"][data-role="to"]').click();
  assert.equal(S.od.incidentAt, null);
  assert.equal(S.od.incidentManual, false, "도착지를 비우면 직접 입력 표시도 지운다");
  chooseShop(ui, "to", "동명");
  assert.notEqual(S.od.incidentAt, 1000, "비운 뒤 다시 넣으면 자동 시각이다");
});

test("경로 요약 카드에는 거리만 보이고 「N구간」 버튼과 판정 색별 펼침은 없다", async t => {
  // 2026-11-16 사용자 요청(DECISIONS §438). 2026-11-10의 「N구간」 펼침을 뺐다.
  const ui = await setup(t);
  await routeChoiceFixture();
  chooseStation(ui.find); chooseShop(ui);
  assert.equal(ui.find(".od-rt-top .od-rt-km").textContent,"160 m","거리 숫자만 따로 강조한다");
  assert.equal(ui.find(".od-rt-top").textContent.trim(),"160 m","거리 말고 다른 글자는 없다");
  assert.equal(ui.find('[data-act="route-breakdown"]'),null);
  assert.equal(ui.find(".od-rt-breakdown"),null);
});
