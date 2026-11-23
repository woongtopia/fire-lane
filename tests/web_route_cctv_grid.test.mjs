/* 출발·도착이 정해지면 도착지 150m CCTV를 가까운 순서로 보이는 별도 브라우저 창을 띄우고,
   칸을 누르면 본 화면의 기존 사진창으로 이어지며 목록 창은 남는지 합성 경로·설치 지점·사진으로 확인한다.
   새 창은 JSDOM 창을 돌려주는 openWindow 스텁이다. 현장 통행 가능성이나 CCTV 시야를 검증하는 자료가 아니다.
   node --test tests/web_route_cctv_grid.test.mjs */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
import {createRoutePhotos,routePhotosHTML,collectRoutePhotos,collectDestinationPhotos,displayRoadName} from "../web/js/ui/route-photos.js";
import {createRouteCctvGrid,gridWindowFeatures,tilePhoto} from "../web/js/ui/route-cctv-grid.js";

const {JSDOM} = createRequire(import.meta.url)("jsdom");
const flush = async () => {for(let i=0;i<6;i++) await Promise.resolve();};
const iconUrl = "data:image/png;base64,Y2FtZXJh";
const getCctvIconUrl = ({selected=false}={}) => selected ? "data:image/png;base64,c2VsZWN0ZWQ=" : iconUrl;
// 적도 근방 합성 좌표용 거리이며 실제 현장 거리 검증이 아니다.
const distance = (from,to) => Math.hypot(to[0]-from[0],to[1]-from[1])*111320;
const destination = [.0015,0];

// 합성 자료: 한 경로(두 도로), 도착지 150m·경로 25m 안의 CCTV 세 곳, 두 범위 밖의 CCTV 한 곳.
const road = (id,coordinates,label) => ({type:"Feature",properties:{seg_uid:id,road_name:label},
  geometry:{type:"LineString",coordinates}});
const camera = (id,coordinates,address="") => ({type:"Feature",properties:{cctv_site_id:id,소재지도로명주소:address},
  geometry:{type:"Point",coordinates}});
const route = () => ({ok:true,features:[road("first-road",[[0,0],[.002,0]],"제봉로222번길"),
  road("second-road",[[.002,0],[.004,0]],"제봉로212번길")]});
const cctvFeatures = () => [camera("last",[.0025,0],"광주 동구 제봉로212번길 9"),camera("first",[.0016,0],"광주 동구 제봉로222번길 2"),
  camera("middle",[.002,0]),camera("far",[.001,160/111320],"도착지 밖")];
test("저장 시나리오의 가상 CCTV도 150m 안에서 경로 도로를 비추는 방향만 격자에 넣는다",()=>{
  const first={scenario_id:"S1",camera_id:"virtual-a",display_name:"가상 CCTV 1",longitude:.002,latitude:0,
    heading_deg:270,road_segment_id:"first-road"};
  const options={distance,route:route(),virtualCameraState:{status:"ready",scenarioId:"S1",items:[first,
    {...first,camera_id:"faces-away",heading_deg:90},{...first,camera_id:"wrong-scenario",scenario_id:"S2"},
    {...first,camera_id:"far",longitude:.004},{...first,camera_id:"other-road",road_segment_id:"unrelated"}]}};
  const rows=collectDestinationPhotos(destination,{dataset:"simulation",status:"ready"},options).sites;
  assert.deepEqual(rows.map(row=>row.siteId),["virtual-a"]);
  assert.equal(rows[0].virtualCamera,first);
  assert.deepEqual(collectDestinationPhotos(destination,{dataset:"real",status:"ready"},options).sites,[]);
});
const shot=(url,viewBearingDeg)=>({url,viewBearingDeg,viewBearingBasis:"합성 사진의 관찰 방위"});
const catalog = () => ({status:"ready",dataset:"real",groups:[
  {siteId:"first",label:"첫 지점",photos:[shot("./first.jpg",270),shot("./other-road.jpg",90)]},
  {siteId:"middle",label:"중간 지점",photos:[shot("./middle.jpg",90)]},
  {siteId:"last",label:"끝 지점",photos:[shot("./last.jpg",90)]},
  {siteId:"far",label:"먼 지점",photos:[shot("./far.jpg",270)]},
],roadLinks:new Map([["./first.jpg","first-road"],["./other-road.jpg","elsewhere"],["./middle.jpg","second-road"],["./last.jpg","second-road"],["./far.jpg","first-road"]])});

/* window.open 스텁. 같은 이름의 창처럼 열려 있는 창을 다시 돌려주고, close() 는 pagehide 를 낸 뒤 closed 로 표시한다. */
function windowFactory(){
  const windows = [];
  let current = null, blocked = false;
  return {
    windows,
    get current(){return current;},
    set blocked(value){blocked = value;},
    open(){
      if(blocked) return null;
      if(current && !current.closed) return current;
      const dom = new JSDOM("",{url:"https://example.test/route-cctv"});
      const w = dom.window;
      let closed = false;
      Object.defineProperty(w,"closed",{get:() => closed,configurable:true});
      w.close = () => { if(closed) return; closed = true; w.dispatchEvent(new w.Event("pagehide")); };
      w.focus = () => { w.focused = (w.focused || 0)+1; };
      current = w; windows.push(w);
      return w;
    },
  };
}

function photoSupport(initial=catalog(),{resolvePhotoSource=null}={}){
  let current = initial, selected = null, overviewCloses = 0, backAction = undefined, cameraNavigation = undefined;
  const listeners = new Set(), selectionListeners = new Set(), opened = [], located = [];
  const select = siteId => {
    if(selected === siteId) return;
    selected = siteId;
    for(const listener of [...selectionListeners]) listener(siteId);
  };
  return {
    movesMapOnSelection:false,resolvePhotoSource,
    getCatalog:() => current,
    getSelectedSiteId:() => selected,
    subscribeCatalog(listener){listeners.add(listener);return () => listeners.delete(listener);},
    subscribeSelection(listener){selectionListeners.add(listener);return () => selectionListeners.delete(listener);},
    setNearbyRoadCoverage(){},
    closeScopedPhotos(){select(null);},
    closePhotosForOverview(){overviewCloses++;},
    setBackAction(action){backAction = action;},
    setCameraNavigation(action){cameraNavigation = action;},
    openSite(siteId,options){opened.push({siteId,...options});select(siteId);return true;},
    locateSite(siteId){located.push(siteId);select(siteId);return true;},
    publish(next){current = next;for(const listener of [...listeners]) listener();},
    select,opened,located,
    get backAction(){return backAction;},
    get cameraNavigation(){return cameraNavigation;},
    get overviewCloses(){return overviewCloses;},
    get listenerCount(){return listeners.size+selectionListeners.size;},
  };
}

function setup(t,{support=photoSupport(),cameras=cctvFeatures(),windows=windowFactory(),virtualCameraState=null}={}){
  const dom = new JSDOM('<!doctype html><html data-theme="light"><head><link rel="stylesheet" href="./style.css?v=BUILD"></head><body><div id="od"></div></body></html>',
    {url:"https://example.test/index.html"});
  const previousDocument = globalThis.document;
  globalThis.document = dom.window.document;
  t.after(() => {globalThis.document = previousDocument;});
  let changes = 0, selections = 0;
  const view = createRoutePhotos({photos:support,getNearbyCctvs:() => ({cctvFeatures:cameras,radiusM:25,virtualCameraState}),getCctvIconUrl,distance,
    openGridWindow:windows.open,onChange(){changes++;},onSelectionChange(){selections++;}});
  t.after(() => view.destroy());
  const win = () => windows.current;
  const gridDoc = () => win()?.document ?? null;
  const tiles = () => [...(gridDoc()?.querySelectorAll(".route-cctv-tile button") ?? [])];
  const tile = siteId => tiles().find(button => button.dataset.gridSite === siteId) ?? null;
  const host = dom.window.document.getElementById("od");
  const renderPanel = () => {host.innerHTML = view.summaryHTML();return host;};
  return {view,support,windows,win,gridDoc,tiles,tile,host,renderPanel,
    get changes(){return changes;},get selections(){return selections;}};
}

test("출발·도착을 정하면 화면 절반 크기의 별도 창에 도착지 150m CCTV를 가까운 순서로 보이고 왼쪽 경로 목록은 보존한다",t => {
  const ui = setup(t);
  assert.equal(ui.win(),null,"출발·도착을 정하기 전에는 창을 열지 않는다");
  ui.view.setRoute(route(),"fast",{endpointsKey:"od-1",destination});
  const doc = ui.gridDoc();
  assert.ok(doc && !ui.win().closed);
  assert.equal(ui.view.gridOpen(),true);
  assert.equal(doc.title,"도착지 주변 CCTV · Fire-Lane");
  assert.equal(doc.querySelector("h1").textContent,"도착지 주변 CCTV");
  assert.equal(doc.documentElement.dataset.theme,"light","본 화면의 테마를 따른다");
  assert.deepEqual([...doc.querySelectorAll('link[rel="stylesheet"]')].map(link => link.getAttribute("href")),
    ["https://example.test/style.css?v=BUILD"],"본 화면의 스타일시트를 캐시 스탬프째 읽는다");
  assert.match(doc.querySelector(".route-cctv-grid-lead").textContent,/도착지에서 가까운 순서 · 3개 CCTV · 도착지에서 150m 이내/);
  assert.deepEqual(ui.tiles().map(button => button.dataset.gridSite),["first","middle","last"]);
  assert.deepEqual([...doc.querySelectorAll(".route-cctv-tile .route-photo-order")].map(badge => badge.textContent),["1","2","3"]);
  assert.deepEqual(ui.view.gridSites(),[{siteId:"first",order:1,photoCount:1},{siteId:"middle",order:2,photoCount:1},{siteId:"last",order:3,photoCount:1}]);
  const first = ui.tile("first");
  assert.equal(first.querySelector("img[data-photo-url]").getAttribute("src"),"https://example.test/first.jpg");
  assert.match(first.getAttribute("title"),/제봉로222번길 2/);
  assert.deepEqual([...ui.renderPanel().querySelectorAll("[data-cctv-site-id]")].map(el => el.dataset.cctvSiteId),
    ["first","middle","last"],"왼쪽 목록은 기존 경로 25m·출발→목적지 순서를 유지한다");
  const captionText = tile => [...tile.querySelectorAll(".route-cctv-tile-text > *")].map(el => el.textContent);
  assert.deepEqual(captionText(first),["광주 동구 제봉로222번길 2","사진 1장"],"설치 주소를 제목으로, 사진 상태를 그 아래에 둔다(2026-11-16 사용자 요청)");
  const middle = ui.tile("middle");
  assert.ok(middle.querySelector("img[data-photo-url]"));
  assert.equal(captionText(middle).length,2);
  assert.ok(captionText(middle)[0] && captionText(middle)[0] !== "주소 미제공","주소가 없으면 지점 이름을 제목으로 쓴다");
  assert.equal(captionText(middle)[1],"사진 1장");
  assert.equal(ui.tile("far"),null,"도착지 150m 밖 CCTV는 사진이 있어도 칸을 만들지 않는다");
  assert.equal(ui.win().focused,undefined,"자동으로 열 때는 창에 초점을 옮기지 않는다");
  assert.equal(ui.changes,0,"창 열림은 패널 목록을 다시 만들지 않는다");
  assert.equal(typeof ui.support.backAction,"function","경로가 있으면 사진창 ← 동작을 넣는다");
});

test("칸을 누르면 도착지 주변의 해당 경로를 비추는 사진만 열고 왼쪽 경로 목록은 보존한다",t => {
  const ui = setup(t);
  ui.view.setRoute(route(),"fast",{endpointsKey:"od-1",destination});
  ui.tile("first").click();
  const {filterPhoto,...opened}=ui.support.opened[0];
  assert.deepEqual(opened,{siteId:"first",photoUrls:["./first.jpg"],scopeLabel:"도착지 주변 · 추천 경로 구간을 비추는 사진"});
  assert.equal(filterPhoto(catalog().groups[0].photos[1]),false,"후속 갱신에서도 다른 도로 사진을 제외한다");
  const changedCatalog=catalog(),replacement={...shot("/api/photos/replacement/content",270),siteId:"first",
    roadId:"first-road",shared:true,version:1,sourcePhotoRef:"first.jpg",
    viewBearingSha256:"a".repeat(64),sha256:"a".repeat(64)};
  changedCatalog.roadLinks.set(replacement.url,"first-road");ui.support.publish(changedCatalog);
  assert.equal(filterPhoto(replacement),true,"새 서버 URL도 원본 방향과 연결 도로가 확인되면 허용한다");
  assert.equal(filterPhoto({...replacement,sha256:"b".repeat(64)}),false,"최초 등록도 이미지가 다르면 방위를 물려받지 않는다");
  assert.equal(filterPhoto({...replacement,version:2}),true,"설명만 수정한 사진은 원래의 검수 방위를 쓴다");
  changedCatalog.roadLinks.set("./first.jpg","different-road");
  assert.equal(filterPhoto(replacement),false,"교체본과 원본 사진의 도로가 다르면 방위를 물려받지 않는다");
  ui.support.publish(catalog());
  assert.equal(ui.win().closed,false,"사진창으로 넘어가도 목록 창은 닫지 않는다");
  assert.equal(ui.tile("first").getAttribute("aria-pressed"),"true");
  assert.equal(ui.tile("first").querySelector(".route-cctv-tile-selected").hidden,false);
  assert.equal(ui.tile("last").getAttribute("aria-pressed"),"false");
  // 사진창을 닫아 선택이 풀리면 표시만 지운다.
  ui.support.select(null);
  assert.equal(ui.tile("first").getAttribute("aria-pressed"),"false");
  assert.equal(ui.win().closed,false);
  ui.tile("middle").click();
  assert.equal(ui.support.opened.at(-1).siteId,"middle");
  assert.equal(ui.tile("middle").getAttribute("aria-pressed"),"true");
  // 패널 목록에서 연 CCTV도 같은 표시를 받는다.
  ui.view.handleAction("route-photo:last");
  assert.equal(ui.tile("last").getAttribute("aria-pressed"),"true");
  assert.equal(ui.tile("middle").getAttribute("aria-pressed"),"false");
  ui.view.handleAction("route-photo:first");
  const {filterPhoto:sidebarFilter,...sidebarOpened}=ui.support.opened.at(-1);
  assert.deepEqual(sidebarOpened,{siteId:"first",photoUrls:["./first.jpg"],
    scopeLabel:"도착지 주변 · 추천 경로 구간을 비추는 사진"},"왼쪽 목록도 같은 방향의 사진만 연다");
  assert.equal(sidebarFilter(catalog().groups[0].photos[1]),false,"왼쪽에서 연 사진창의 후속 갱신도 방향 필터를 유지한다");
});

test("사진창 ← 동작은 사진창을 닫고 목록 창을 앞으로 가져오며 닫힌 창은 다시 연다",t => {
  const ui = setup(t);
  ui.view.setRoute(route(),"fast",{endpointsKey:"od-1",destination});
  const first = ui.win();
  ui.support.backAction();
  assert.equal(ui.support.overviewCloses,1,"사진창을 닫는다");
  assert.equal(first.focused,1,"열려 있는 목록 창을 앞으로 가져온다");
  first.close();
  assert.equal(ui.view.gridOpen(),false);
  ui.support.backAction();
  assert.equal(ui.support.overviewCloses,2);
  assert.ok(ui.win() !== first && !ui.win().closed,"닫혀 있던 목록 창을 다시 연다");
  assert.equal(ui.tiles().length,3);
  ui.view.setRoute(null);
  assert.equal(ui.support.backAction,null,"도착지를 비우면 ← 를 숨긴다");
  assert.equal(ui.win().closed,false,"경로가 없어져도 옮겨 둔 창은 닫지 않는다");
  assert.equal(ui.gridDoc().querySelector(".route-cctv-grid-lead").textContent,"출발지·도착지 미지정");
  assert.match(ui.gridDoc().querySelector(".route-cctv-grid-empty").textContent,/출발지와 도착지를/);
  assert.equal(ui.view.summaryHTML(),"");
});

test("사용자가 닫은 창은 같은 출발·도착(빠른·안전 전환)에서 다시 열지 않고 새 출발·도착이나 한 화면 버튼으로 연다",t => {
  const ui = setup(t);
  ui.view.setRoute(route(),"fast",{endpointsKey:"od-1",destination});
  const panel = ui.renderPanel();
  const button = panel.querySelector('[data-act="route-grid"]');
  assert.ok(button,"추천 경로의 CCTV 제목 옆에 목록 창 버튼이 있다");
  assert.equal(button.getAttribute("aria-pressed"),"true");
  assert.equal(button.parentElement,panel.querySelector('[data-act="route-frame"]').parentElement);
  ui.gridDoc().querySelector(".route-cctv-grid-close").click();
  assert.equal(ui.win().closed,true,"창의 ✕ 는 창을 닫는다");
  ui.view.updateSelection(panel);
  assert.equal(button.getAttribute("aria-pressed"),"false","목록 DOM 을 다시 만들지 않고 버튼 상태만 맞춘다");
  const closedWindows = ui.windows.windows.length;
  ui.view.setRoute(route(),"safe",{endpointsKey:"od-1",destination});
  assert.equal(ui.windows.windows.length,closedWindows,"빠른·안전 전환은 같은 출발·도착이라 다시 열지 않는다");
  assert.equal(ui.view.handleAction("route-frame"),false,"전체 경로 맞춤은 OD 의 기존 지도 동작에 넘긴다");
  assert.equal(ui.support.overviewCloses,1);
  ui.view.setRoute(route(),"fast",{endpointsKey:"od-2",destination});
  assert.equal(ui.windows.windows.length,closedWindows+1,"새 출발·도착은 새 신고로 보고 다시 연다");
  const reopened = ui.win();
  reopened.document.dispatchEvent(new reopened.KeyboardEvent("keydown",{key:"Escape",bubbles:true}));
  assert.equal(reopened.closed,true,"목록 창 안의 Esc 로 닫는다");
  assert.equal(ui.view.handleAction("route-grid"),true);
  assert.ok(ui.win() !== reopened && !ui.win().closed,"닫아 둔 출발·도착에서도 한 화면 버튼으로는 연다");
  assert.equal(ui.win().focused,1,"직접 열면 창을 앞으로 가져온다");
  ui.view.updateSelection(panel);
  assert.equal(button.getAttribute("aria-pressed"),"true");
  assert.equal(routePhotosHTML(collectRoutePhotos(route(),catalog(),{cctvFeatures:cctvFeatures(),radiusM:25})).includes("route-grid"),false,
    "목록 창이 없는 화면의 목록에는 버튼을 두지 않는다");
});

test("팝업이 막히면 열지 못한 상태를 그대로 알리고 본 화면이 닫히면 목록 창도 닫는다",t => {
  const windows = windowFactory();
  windows.blocked = true;
  const ui = setup(t,{windows});
  ui.view.setRoute(route(),"fast",{endpointsKey:"od-1",destination});
  assert.equal(ui.win(),null);
  assert.equal(ui.view.gridOpen(),false);
  assert.equal(ui.view.handleAction("route-grid"),true,"버튼 조작은 받되");
  assert.equal(ui.view.gridOpen(),false,"창을 열지 못하면 열림으로 표시하지 않는다");
  windows.blocked = false;
  assert.equal(ui.view.handleAction("route-grid"),true);
  assert.equal(ui.view.gridOpen(),true);
  const opened = ui.win();
  ui.view.destroy();
  assert.equal(opened.closed,true,"본 화면이 끝나면 목록 창을 닫는다");
  assert.equal(ui.support.backAction,null);
  assert.equal(ui.support.listenerCount,0);
});

test("사진 자료가 늦게 오면 칸에 사진을 붙이고 공유 사진은 blob 원본으로 표시하며 출발·도착이 바뀌면 해제한다",async t => {
  const released = [];
  const resolvePhotoSource = async photo => ({url:`blob:https://example.test/${photo.photoId}`,release(){released.push(photo.photoId);}});
  const support = photoSupport({status:"loading",dataset:"real",groups:[],roadLinks:new Map()},{resolvePhotoSource});
  const ui = setup(t,{support});
  ui.view.setRoute(route(),"fast",{endpointsKey:"od-1",destination});
  assert.deepEqual(ui.tiles(),[],"방향을 확인하기 전에는 근처 설치 CCTV를 모두 나열하지 않는다");
  assert.match(ui.gridDoc().querySelector(".route-cctv-grid-empty").textContent,/촬영 방향을 확인/);
  support.publish({status:"ready",dataset:"real",roadLinks:new Map([["./original.jpg","first-road"],["/api/photos/p1/content","first-road"]]),
    groups:[{siteId:"first",label:"공유 지점",photos:[{...shot("/api/photos/p1/content",270),photoId:"p1",version:1,roadId:"first-road",shared:true,
      label:"서쪽",sourcePhotoRef:"original.jpg",viewBearingSha256:"b".repeat(64),sha256:"b".repeat(64)}]}]});
  const image = ui.tile("first").querySelector("img[data-photo-url]");
  assert.equal(image.hidden,true,"blob 준비 전에는 비워 둔다");
  await flush();
  assert.equal(image.getAttribute("src"),"blob:https://example.test/p1");
  assert.equal(image.hidden,false);
  assert.match(ui.tile("first").textContent,/사진 1장/);
  ui.view.setRoute(route(),"fast",{endpointsKey:"od-2",destination});
  assert.deepEqual(released,["p1"],"다른 출발·도착으로 바뀌면 blob 을 해제한다");
  await flush();
  ui.view.destroy();
  assert.deepEqual(released,["p1","p1"],"종료 시 남은 blob 을 해제한다");
});

test("창 크기는 화면 가로의 절반·오른쪽 자리이며 화면 크기를 모르면 열지 않는다",() => {
  assert.equal(gridWindowFeatures(undefined),null);
  assert.equal(gridWindowFeatures({availWidth:0,availHeight:0}),null);
  const features = gridWindowFeatures({availWidth:2560,availHeight:1400,availLeft:0,availTop:0});
  assert.match(features,/^popup=yes,width=1280,height=1260,left=1280,top=70,/);
  assert.match(gridWindowFeatures({availWidth:800,availHeight:600}),/width=480,height=540/,"너무 작은 화면에서도 최소 크기를 지킨다");
  const previousDocument = globalThis.document;
  delete globalThis.document;
  try {
    const grid = createRouteCctvGrid({getCctvIconUrl,formatRoadName:displayRoadName,openWindow:() => null});
    const evidence = collectDestinationPhotos(destination,catalog(),{cctvFeatures:cctvFeatures(),distance,route:route()});
    grid.setEvidence(evidence,{endpointsKey:"od-1"});
    assert.equal(grid.isOpen(),false);
    assert.equal(grid.open(),false);
    assert.equal(grid.sites().length,3);
    assert.equal(tilePhoto(evidence.sites[0]).url,"./first.jpg");
    assert.equal(tilePhoto(evidence.sites[1]).url,"./middle.jpg");
    grid.destroy();
  } finally { if(previousDocument) globalThis.document = previousDocument; }
});

test("사진창 ←/→ 동작은 도착지에 가까운 순서의 이전·다음 CCTV로 옮기고 양끝에서 순환한다",t => {
  const ui = setup(t);
  assert.equal(ui.support.cameraNavigation,undefined);
  ui.view.setRoute(route(),"fast",{endpointsKey:"od-1",destination});
  const step = ui.support.cameraNavigation;
  assert.equal(typeof step,"function","도착지가 있으면 사진창에 CCTV 이동 동작을 넣는다");
  // 미선택에서 →는 가장 가까운 CCTV, ←는 가장 먼 CCTV다.
  step(1);
  assert.deepEqual(ui.support.opened.map(o => o.siteId),["first"]);
  step(1);
  assert.equal(ui.support.opened.at(-1).siteId,"middle");
  step(1);
  assert.deepEqual(ui.support.opened.map(o => o.siteId),["first","middle","last"]);
  step(1);
  assert.deepEqual(ui.support.opened.map(o => o.siteId),["first","middle","last","first"],"마지막 다음은 첫 CCTV다");
  step(-1);
  assert.deepEqual(ui.support.opened.map(o => o.siteId),["first","middle","last","first","last"],"첫 CCTV 이전은 마지막이다");
  assert.equal(ui.tile("last").getAttribute("aria-pressed"),"true","목록 창의 선택 표시도 따라간다");
  ui.support.select(null);
  step(-1);
  assert.deepEqual(ui.support.opened.at(-1).siteId,"last","선택이 없을 때 ←는 마지막 CCTV다");
  ui.view.setRoute(null);
  assert.equal(ui.support.cameraNavigation,null,"도착지를 비우면 사진 넘기기로 되돌린다");
});

test("도착지 목록은 150m 안에서도 경로를 비추는 사진만 포함하고 연결·방향 근거가 없는 CCTV를 제외한다",() => {
  const source=catalog(),point=[.004,0];
  source.groups.find(group=>group.siteId==="last").photos.push({url:"./other-end-road.jpg",label:"다른 도로"});
  source.roadLinks.set("./other-end-road.jpg","outside-route");
  source.groups.push({siteId:"off-route",label:"경로 밖 지점",photos:[{url:"./off-route.jpg"}]});
  source.roadLinks.set("./off-route.jpg","outside-route");
  const cameras=[camera("last",[.0035,0]),camera("without-photo",[.004,40/111320]),
    camera("off-route",[.0035,60/111320]),camera("far",[.004,151/111320]),camera("first",[.0005,0])];
  source.groups.find(group=>group.siteId==="last").photos.push(shot("./perpendicular.jpg",0),{url:"./unknown.jpg"});
  for(const url of ["./perpendicular.jpg","./unknown.jpg"])source.roadLinks.set(url,"second-road");
  const result=collectDestinationPhotos(point,source,{cctvFeatures:cameras,distance,route:route()});
  assert.deepEqual(result.sites.map(site=>site.siteId),["last"]);
  assert.deepEqual(result.sites[0].photoUrls,["./last.jpg"]);
  const sidebar=collectRoutePhotos(route(),source,{cctvFeatures:cameras,radiusM:25,destination:point,distance});
  assert.deepEqual(sidebar.sites.map(site=>site.siteId),["last"],"왼쪽 목록도 경로와 방향이 확인된 같은 대상만 보인다");
  assert.deepEqual(sidebar.sites[0].photoUrls,["./last.jpg"],"같은 CCTV의 다른 도로·방향 미상 사진도 제외한다");
  assert.deepEqual(collectRoutePhotos(route(),source,{cctvFeatures:cameras,radiusM:25}).sites.map(site=>site.siteId),
    ["first","last"],"왼쪽 기존 목록은 경로 25m 기준을 보존한다");
});

test("좌측 목록의 대표 도로는 가장 가까운 다른 도로가 아니라 사진이 비추는 경로 도로를 따른다",() => {
  const point=[.0015,0],cameras=[camera("first",[.0016,40/111320])];
  const source={status:"ready",dataset:"real",groups:[{siteId:"first",photos:[shot("./toward-second.jpg",90)]}],
    roadLinks:new Map([["./toward-second.jpg","second-road"]])};
  const options={cctvFeatures:cameras,radiusM:25,destination:point,distance};
  const sidebar=collectRoutePhotos(route(),source,options);
  assert.deepEqual(sidebar.sites.map(site=>site.siteId),["first"],"방향 근거가 유효한 CCTV는 별도의 25m 제한으로 빼지 않는다");
  assert.deepEqual(sidebar.sites.map(site=>site.siteId),
    collectDestinationPhotos(point,source,{...options,route:route()}).sites.map(site=>site.siteId));
  assert.equal(sidebar.sites[0].primaryRoad.id,"second-road");
  assert.deepEqual(sidebar.sites[0].roads.map(road=>road.id),["second-road"]);
  assert.deepEqual(sidebar.roads.map(road=>road.photos.map(entry=>entry.photo.url)),[[],["./toward-second.jpg"]]);
});

test("방향이 확인된 가상 CCTV는 좌측과 한 화면에 함께 나타나고 좌측 선택도 가상 사진 조회를 연다",t=>{
  const camera={scenario_id:"S1",camera_id:"virtual-a",display_name:"가상 CCTV 1",longitude:.002,latitude:0,
    heading_deg:270,road_segment_id:"first-road"};
  const support=photoSupport({status:"ready",dataset:"simulation",groups:[],roadLinks:new Map()}),opened=[];
  support.openVirtualCamera=value=>{opened.push(value);return true;};
  const ui=setup(t,{support,cameras:[],virtualCameraState:{status:"ready",scenarioId:"S1",items:[camera]}});
  ui.view.setRoute(route(),"safe",{endpointsKey:"virtual",destination});
  const panel=ui.renderPanel(),ids=[...panel.querySelectorAll("[data-cctv-site-id]")].map(row=>row.dataset.cctvSiteId);
  assert.deepEqual(ids,["virtual-a"]);
  assert.deepEqual(ids,ui.tiles().map(button=>button.dataset.gridSite));
  assert.equal(panel.querySelector(".route-photo-road-name").textContent,displayRoadName("제봉로222번길"));
  assert.match(panel.textContent,/저장된 시나리오 사진 보기/);
  ui.view.handleAction("route-photo:virtual-a");
  assert.deepEqual(opened,[camera]);
  assert.deepEqual(support.located,[]);
});

for(const [siteId,directionSite] of [["last","gis-cctv-site-0"],
  ["CCTV-b2353ec753b15bbb98ab7609644b2641","CCTV-b2353ec753b15bbb98ab7609644b2641"]])
test(`simulation ${siteId}에서 경로를 보는 촬영 방향이 먼저 도착하면 대기 칸을 남기고 같은 회차·방향의 사진만 붙인다`,() => {
  const item=name=>({camera_id:siteId,road_segment_id:"second-road",direction_id:`${directionSite}:second-road:${name}`});
  const photo=(url,name,requestId="request-a")=>({url,shared:true,dataset:"simulation",siteId,roadId:"second-road",
    captureContextId:"context-a",captureRequestId:requestId,captureItem:item(name)});
  const source={status:"ready",dataset:"simulation",captureScope:{contextId:"context-a",requestId:"request-a"},
    groups:[{siteId,photos:[photo("./toward.jpg","west"),photo("./away.jpg","east"),photo("./old.jpg","west","old")]}],
    captureDirections:[item("west")],roadLinks:new Map()};
  const point=[.004,0],options={cctvFeatures:[camera(siteId,point)],distance,route:route()};
  assert.deepEqual(collectDestinationPhotos(point,source,options).sites[0].photoUrls,["./toward.jpg"]);
  const waiting=collectDestinationPhotos(point,{...source,captureScope:{contextId:"context-a",requestId:null}},options);
  assert.equal(waiting.sites[0].waiting,true);assert.deepEqual(waiting.sites[0].photoUrls,[]);
  const sidebarOptions={...options,destination:point,radiusM:25};
  assert.deepEqual(collectRoutePhotos(route(),source,sidebarOptions).sites[0].photoUrls,["./toward.jpg"]);
  const sidebarWaiting=collectRoutePhotos(route(),{...source,captureScope:{contextId:"context-a",requestId:null}},sidebarOptions);
  assert.equal(sidebarWaiting.sites[0].waiting,true);assert.deepEqual(sidebarWaiting.sites[0].photoUrls,[]);
  assert.match(routePhotosHTML(sidebarWaiting),/이번 회차 사진 미수신/);
  assert.deepEqual(collectRoutePhotos(route(),{...source,captureScope:null},sidebarOptions).sites,[]);
  assert.deepEqual(collectDestinationPhotos(point,{...source,captureScope:null},options).sites,[]);
});

test("도착지 전환은 별도 창과 선택을 갱신하고 경로 실패는 빈 이유를 표시한다",t => {
  const cameras=[...cctvFeatures(),camera("off-route",[.0015,60/111320],"경로 25m 밖")];
  const ui=setup(t,{cameras});
  ui.view.setRoute(route(),"safe",{endpointsKey:"od-a",destination});
  assert.deepEqual(ui.tiles().map(button=>button.dataset.gridSite),["first","middle","last"]);
  // 좌측 목록도 한 화면과 같은 경로·방향 기준을 적용한다. 반경 안에만 있는 off-route는 넣지 않는다.
  const panel=ui.renderPanel(),panelIds=[...panel.querySelectorAll("[data-cctv-site-id]")].map(el=>el.dataset.cctvSiteId);
  assert.deepEqual(panelIds,ui.tiles().map(button=>button.dataset.gridSite));
  const meters=id=>distance(destination,cameras.find(item=>item.properties.cctv_site_id===id).geometry.coordinates);
  assert.deepEqual(panelIds,[...panelIds].sort((a,b)=>meters(a)-meters(b) || a.localeCompare(b)),"도착지에서 가까운 순서다");
  assert.equal(panel.querySelector("h3").textContent,"도착지 주변 CCTV");
  assert.ok(panel.textContent.includes("도착지에서 150m 이내 · 가까운 순서 · 3개 CCTV"));
  assert.equal(panel.querySelector('[data-cctv-site-id="off-route"]'),null);
  ui.tile("first").click();
  assert.equal(ui.support.getSelectedSiteId(),"first");
  const original=ui.win(),oldButton=ui.tile("first");
  ui.view.setRoute(route(),"safe-b",{endpointsKey:"od-b",destination:[.0035,0]});
  assert.equal(ui.win(),original,"같은 이름의 창을 재사용한다");
  assert.deepEqual(ui.tiles().map(button=>button.dataset.gridSite),["last"]);
  assert.equal(ui.support.getSelectedSiteId(),null,"이전 도착지의 선택을 정리한다");
  const opens=ui.support.opened.length;
  oldButton.click();
  assert.equal(ui.support.opened.length,opens,"제거된 옛 CCTV 칸은 사진을 다시 열지 않는다");
  ui.view.setRoute({ok:false},"failed",{endpointsKey:"od-b",destination:[.0035,0]});
  assert.deepEqual(ui.tiles(),[]);
  assert.match(ui.gridDoc().querySelector(".route-cctv-grid-empty").textContent,/추천 경로가 없어/);
  const failedPanel=ui.renderPanel();
  assert.equal(failedPanel.querySelector("h3").textContent,"도착지 주변 CCTV");
  assert.ok(failedPanel.querySelector('[data-act="route-grid"]'),"경로 실패에도 목록 창을 다시 열 수 있다");
  assert.equal(failedPanel.querySelector('[data-act="route-frame"]'),null,"없는 경로의 전체 보기 버튼은 두지 않는다");
  assert.equal(failedPanel.querySelector("[data-cctv-site-id]"),null,"왼쪽 경로 항목은 실패 시 비운다");
  assert.equal(typeof ui.support.cameraNavigation,"function");
  ui.view.setRoute(null,"cleared",{endpointsKey:"od-cleared",destination:null});
  assert.deepEqual(ui.tiles(),[]);
  assert.deepEqual(ui.view.gridSites(),[]);
  assert.equal(ui.support.cameraNavigation,null);
  assert.equal(ui.view.summaryHTML(),"","도착지를 해제하면 창 열기 버튼도 지운다");
  assert.equal(ui.gridDoc().querySelector(".route-cctv-grid-lead").textContent,"출발지·도착지 미지정");
  assert.equal(ui.win().closed,false,"옮겨 둔 창 자체는 닫지 않는다");
});

test("경로 실패로 자동 팝업이 막히거나 창을 닫아도 도착지의 한 화면 버튼으로 다시 열 수 있다",t => {
  const windows=windowFactory();
  windows.blocked=true;
  const ui=setup(t,{windows});
  ui.view.setRoute({ok:false},"failed",{endpointsKey:"od-failed",destination});
  assert.equal(ui.win(),null,"팝업이 차단된 첫 실패에는 열린 창이 없다");
  const panel=ui.renderPanel(),button=panel.querySelector('[data-act="route-grid"]');
  assert.ok(button,"경로가 없어도 사용자가 누를 창 열기 버튼은 남는다");
  assert.equal(button.getAttribute("aria-pressed"),"false");
  assert.equal(panel.querySelector('[data-act="route-frame"]'),null);
  assert.equal(panel.querySelector("[data-cctv-site-id]"),null);

  windows.blocked=false;
  assert.equal(ui.view.handleAction(button.dataset.act),true);
  assert.equal(ui.view.gridOpen(),true);
  assert.deepEqual(ui.tiles(),[]);
  ui.view.updateSelection(panel);
  assert.equal(button.getAttribute("aria-pressed"),"true");
  const first=ui.win();
  ui.gridDoc().querySelector(".route-cctv-grid-close").click();
  ui.view.updateSelection(panel);
  assert.equal(first.closed,true);
  assert.equal(button.getAttribute("aria-pressed"),"false");
  ui.view.setRoute({ok:false},"failed-again",{endpointsKey:"od-failed",destination});
  assert.equal(ui.win(),first,"같은 도착지의 실패 재계산은 닫은 창을 다시 열지 않는다");
  assert.equal(ui.view.gridOpen(),false);
  assert.equal(ui.view.handleAction(button.dataset.act),true);
  assert.notEqual(ui.win(),first,"직접 누르면 닫힌 창을 새로 연다");
  assert.equal(ui.view.gridOpen(),true);
  ui.view.setRoute(null,"cleared",{endpointsKey:"od-cleared",destination:null});
  assert.equal(ui.view.summaryHTML(),"","도착지를 지우면 재열기 버튼도 사라진다");
  assert.deepEqual(ui.view.gridSites(),[]);
});

test("같은 도착지라도 경로가 바뀌면 열린 격자·선택·키보드 이동 범위를 함께 바꾼다",t=>{
  const ui=setup(t);ui.view.setRoute(route(),"safe",{endpointsKey:"same",destination});
  const popup=ui.win(),old=ui.tile("first");old.click();
  const reroute={ok:true,features:[route().features[1]]};
  ui.view.setRoute(reroute,"safe",{endpointsKey:"same",destination});
  assert.equal(ui.win(),popup);assert.equal(ui.support.getSelectedSiteId(),null);
  assert.deepEqual(ui.tiles().map(button=>button.dataset.gridSite),["middle","last"]);
  const count=ui.support.opened.length;old.click();assert.equal(ui.support.opened.length,count);
  ui.support.cameraNavigation(1);assert.equal(ui.support.opened.at(-1).siteId,"middle");
});

test("통행 검토 요약은 순번 옆 배지 없이 칸의 제목과 data-judgment 에 남고 판단 변경에도 선택·포커스를 보존한다",t=>{
  const dom=new JSDOM('<!doctype html><body></body>',{url:"https://example.test/index.html"});
  const previousDocument=globalThis.document;globalThis.document=dom.window.document;
  const windows=windowFactory(),grid=createRouteCctvGrid({getCctvIconUrl,openWindow:windows.open});
  t.after(()=>{grid.destroy();dom.window.close();globalThis.document=previousDocument;});
  const evidence=collectDestinationPhotos(destination,catalog(),{cctvFeatures:cctvFeatures(),distance,route:route()});
  for(const site of evidence.sites)delete site.judgment;
  grid.setEvidence(evidence,{endpointsKey:"judgment-od"});
  const doc=windows.current.document,find=id=>doc.querySelector(`[data-grid-site="${id}"]`);
  assert.equal(doc.querySelector(".route-cctv-tile-judgment"),null,"순번 옆 가능·불가·보류 배지는 그리지 않는다(2026-11-19 사용자 요청, DECISIONS §449)");
  for(const site of evidence.sites){
    assert.equal(find(site.siteId).dataset.judgment,"pending","판단을 받기 전에는 사진 유무와 무관하게 보류다");
    assert.match(find(site.siteId).title,/ · 통행 검토 보류$/);
    assert.equal(find(site.siteId).querySelector(".route-cctv-tile-identity").children.length,1,"순번 묶음에는 번호만 둔다");
  }
  const reasons=["관제자 확인",'진입 불가 <기록> & "사유"',"판단 확인 중"];
  evidence.sites.forEach((site,index)=>{site.judgment={decision:["passable","impassable",null][index],reason:reasons[index]};});
  grid.setEvidence(evidence,{endpointsKey:"judgment-od"});
  const style=doc.createElement("style");
  style.textContent=readFileSync(new URL("../web/cctv-photos.css",import.meta.url),"utf8");doc.head.append(style);
  for(const [index,site] of evidence.sites.entries()){
    const tile=find(site.siteId),label=["가능","불가","보류"][index];
    assert.equal(tile.dataset.judgment,["passable","impassable","pending"][index]);
    assert.ok(tile.title.endsWith(` · 통행 검토 ${label} · ${reasons[index]}`),"마우스 안내에 요약과 전달받은 사유를 함께 남긴다");
    assert.ok(tile.title.startsWith(tile.dataset.title),"원래 안내 문구를 유지한다");
  }
  const button=find("first"),image=button.querySelector("img[data-photo-url]"),selected=button.querySelector(".route-cctv-tile-selected");
  grid.setSelected("first");button.focus();
  const markers=button.querySelector(".route-cctv-tile-markers");
  assert.equal(selected.parentElement,markers,"선택 표시는 순번과 같은 배치 안에 둔다");
  assert.equal(windows.current.getComputedStyle(markers).flexWrap,"wrap","좁은 카드에서는 표시를 다음 줄로 배치한다");
  for(const [decision,label] of [["impassable","불가"],[null,"보류"],["passable","가능"]]){
    evidence.sites[0].judgment={decision,reason:`바뀐 ${label} 사유`};
    grid.setEvidence(evidence,{endpointsKey:"judgment-od"});
    assert.equal(button.dataset.judgment,decision || "pending");
    assert.ok(button.title.endsWith(` · 통행 검토 ${label} · 바뀐 ${label} 사유`));
    assert.equal(find("first"),button,"판단 변경만으로 카드 DOM을 다시 만들지 않는다");
    assert.equal(button.querySelector("img[data-photo-url]"),image,"같은 사진을 다시 로드하지 않는다");
    assert.equal(doc.activeElement,button,"키보드 포커스를 유지한다");
    assert.equal(button.getAttribute("aria-pressed"),"true");assert.equal(button.classList.contains("is-selected"),true);
    assert.equal(selected.hidden,false,"사진창 선택 표시는 판단과 별도로 유지한다");
  }
  evidence.sites[0].judgment.reason="같은 판단의 새 사유";
  grid.setEvidence(evidence,{endpointsKey:"judgment-od"});
  assert.ok(button.title.endsWith(" · 통행 검토 가능 · 같은 판단의 새 사유"),"판단값이 같아도 사유 변경을 반영한다");
  delete evidence.sites[0].judgment;
  grid.setEvidence(evidence,{endpointsKey:"judgment-od"});
  assert.equal(button.dataset.judgment,"pending");assert.ok(button.title.endsWith(" · 통행 검토 보류"),"이전 판단의 사유를 남기지 않는다");
});

test("한 화면 창의 칸은 전달받은 통행 판단을 주소 줄 배지와 칸 상자 색으로 보이고 바뀌면 칸을 다시 만들지 않고 갱신한다",t=>{
  const dom=new JSDOM('<!doctype html><body></body>',{url:"https://example.test/index.html"});
  const previousDocument=globalThis.document;globalThis.document=dom.window.document;
  const windows=windowFactory(),grid=createRouteCctvGrid({getCctvIconUrl:({verdict}={})=>`icon:${verdict || "default"}`,openWindow:windows.open});
  t.after(()=>{grid.destroy();dom.window.close();globalThis.document=previousDocument;});
  const evidence=collectDestinationPhotos(destination,catalog(),{cctvFeatures:cctvFeatures(),distance,route:route()});
  const [first,second]=evidence.sites;
  first.verdict="needs_cv";first.verdictLabel="통행 가능 · 주의";
  first.photos=[];first.iconVerdict="blocked";first.recheck=true;
  grid.setEvidence(evidence,{endpointsKey:"verdict-od"});
  const doc=windows.current.document,tile=id=>doc.querySelector(`[data-grid-site="${id}"]`);
  const pill=id=>tile(id).querySelector(".route-cctv-tile-caption .route-cctv-tile-verdict");
  assert.equal(pill(first.siteId).hidden,false);
  assert.equal(pill(first.siteId).textContent,"통행 가능 · 주의");
  assert.equal(pill(first.siteId).dataset.verdict,"needs_cv");
  assert.equal(tile(first.siteId).querySelector(".cctv-icon-recheck").alt,"관제 재확인 필요");
  assert.equal(tile(first.siteId).querySelector(".route-cctv-tile-icon").getAttribute("src"),"icon:blocked");
  assert.ok(pill(first.siteId).classList.contains("route-photo-verdict"),"판정색 변수를 정하는 공통 배지 클래스를 쓴다");
  assert.equal(pill(first.siteId).previousElementSibling.className,"route-cctv-tile-text","배지는 주소 줄의 오른쪽에 둔다");
  assert.equal(tile(first.siteId).dataset.verdict,"needs_cv","칸 상자를 판단색으로 칠하도록 칸에 남긴다");
  assert.equal(tile(second.siteId).dataset.verdict,undefined,"통행 판단이 없는 칸은 상자를 칠하지 않는다");
  assert.equal(pill(second.siteId).hidden,true,"통행 판단이 없는 칸은 배지를 숨긴다");
  assert.equal(pill(second.siteId).textContent,"");
  const kept=tile(first.siteId);
  first.verdict="blocked";first.verdictLabel="통행 불가";
  first.recheck=false;
  grid.setEvidence(evidence,{endpointsKey:"verdict-od"});
  assert.equal(tile(first.siteId),kept,"판단만 바뀌면 칸과 포커스를 유지한다");
  assert.equal(tile(first.siteId).querySelector(".cctv-icon-recheck"),null);
  assert.equal(pill(first.siteId).textContent,"통행 불가");assert.equal(pill(first.siteId).dataset.verdict,"blocked");
  assert.equal(tile(first.siteId).dataset.verdict,"blocked");
});
