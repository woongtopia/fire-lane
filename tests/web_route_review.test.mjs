/* 선택 경로의 노랑 구간 CCTV 모아보기 창이 사진을 한 번에 보여 주고 판단을 기존 저장소로 넘기는지
   합성 경로·사진으로 확인한다. 현장 통행 가능성이나 AI 추정 정확도를 검증하는 자료가 아니다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
import vm from "node:vm";
import {createCctvPhotoViewer} from "../web/js/ui/cctv-photos.js";

// 폭 판정 라벨 정본(width-policy.js)이 CONFIG를 읽으므로 실제 설정 파일을 먼저 올린다.
globalThis.CONFIG = vm.runInNewContext(
  readFileSync(new URL("../web/config.js", import.meta.url), "utf8") + "\nCONFIG;");
const {collectYellowRoads,createRouteReview} = await import("../web/js/ui/route-review.js");

const {JSDOM} = createRequire(import.meta.url)("jsdom");
const flush = async () => {for(let i=0;i<6;i++) await Promise.resolve();};

// 합성 경로는 경도 0에서 위도 0→1로 북쪽을 향하고, 합성 CCTV는 모두 그 가운데([0,0.5])에 둔다.
// 그래서 북쪽(0°)·남쪽(180°) 사진 모두 경로 구간을 비춘다. 방향이 어긋나는 경우는 아래 전용 검사에서 따로 만든다.
const facing = deg => ({viewBearingDeg:deg,viewBearingBasis:"합성 촬영 방향"});
const groups = [
  {siteId:"site-a",label:"합성 A 지점",photos:[{url:"./a-north.jpg",label:"북쪽",...facing(0)},{url:"./a-south.jpg",label:"남쪽",...facing(180)}]},
  {siteId:"site-b",label:"합성 B 지점",photos:[{url:"./b-east.jpg",label:"동쪽",...facing(0)}]},
];
const cctvAt = (siteId,coordinates=[0,0.5]) => ({type:"Feature",properties:{cctv_site_id:siteId},geometry:{type:"Point",coordinates}});
const roadLinks = new Map([["./a-north.jpg","road-a"],["./a-south.jpg","road-a"],["./b-east.jpg","road-b"]]);
const catalog = {status:"ready",dataset:"real",groups,roadLinks};
const feature = (id,verdict,extra={}) => ({type:"Feature",geometry:{type:"LineString",coordinates:[[0,0],[0,1]]},
  properties:{seg_uid:id,road_name:`${id}번길`,demo_verdict:verdict,demo_effective_verdict:verdict,demo_margin_m:0.12,
    demo_width_source:"photo",...extra}});
const result = (...features) => ({ok:true,features});

function photoSupport(initial=catalog){
  let current = initial;
  const listeners = new Set(), opened = [];
  return {
    getCatalog:() => current,
    subscribeCatalog(listener){listeners.add(listener);return () => listeners.delete(listener);},
    openSite(siteId,options){opened.push({siteId,...structuredClone(options)});return true;},
    publish(next){current = next;for(const listener of [...listeners]) listener();},
    opened,
    get listenerCount(){return listeners.size;},
  };
}

function reviewStub(){
  const listeners = new Set(), saves = [], revocations = [], records = new Map();
  let enabled = true, pendingSave = null;
  const emit = () => {for(const listener of [...listeners]) listener();};
  return {
    saves,revocations,records,
    set enabled(value){enabled = value;emit();},
    holdSave(){pendingSave = {};pendingSave.promise = new Promise((resolve,reject) => Object.assign(pendingSave,{resolve,reject}));return pendingSave;},
    getState(photo,road){
      return {enabled,contextKey:`${road?.roadId}:${photo?.url}`,vehicleLabel:"합성 차량 · 전폭 2.5 m",
        originalText:"AI 원본: 노랑 · 폭 여유 주의",
        message:enabled ? "선택하면 바로 저장됩니다" : "사진 근거를 확인하는 중입니다.",
        record:records.get(road?.roadId) ?? null};
    },
    saveDecision(photo,road,decision,reason=""){
      saves.push({photoUrl:photo.url,roadId:road.roadId,status:road.status,decision});
      if(pendingSave){const hold = pendingSave;pendingSave = null;return hold.promise;}
      records.set(road.roadId,{decision,photoUrl:photo.url,status:"active",reason:reason.trim() || "관제자 확인"});emit();
      return {ok:true};
    },
    revoke(photo,road){revocations.push({photoUrl:photo.url,roadId:road.roadId});records.delete(road.roadId);emit();return {ok:true};},
    subscribe(listener){listeners.add(listener);return () => listeners.delete(listener);},
    get listenerCount(){return listeners.size;},
  };
}

function setup(t,{support=photoSupport(),review=reviewStub(),resolvePhotoSource=null,
  getCctvFeatures=()=>(support.getCatalog().groups || []).map(group=>cctvAt(group.siteId))}={}){
  const dom = new JSDOM("<!doctype html><body></body>",{url:"https://example.test/index.html"});
  const previousDocument = globalThis.document;
  globalThis.document = dom.window.document;
  const changes = [];
  const popup = createRouteReview({photos:support,review,resolvePhotoSource,getCctvFeatures,onChange:() => changes.push(popup.count())});
  const find = selector => document.querySelector(selector);
  const findAll = selector => [...document.querySelectorAll(selector)];
  const dialog = () => find(".route-review-dialog");
  const card = id => findAll(".route-review-road").find(li => li.dataset.roadId === id);
  const choose = (id,decision) => {
    const radio = card(id).querySelector(`input[value="${decision}"]`);
    radio.checked = true;
    radio.dispatchEvent(new dom.window.Event("change",{bubbles:true}));
  };
  const click = element => element.dispatchEvent(new dom.window.MouseEvent("click",{bubbles:true}));
  t.after(() => {popup.destroy();dom.window.close();globalThis.document = previousDocument;});
  return {popup,support,review,find,findAll,dialog,card,choose,click,changes,window:dom.window};
}

test("노랑 구간만 모으고 각 구간에 연결된 사진을 전부 붙인다",() => {
  const collected = collectYellowRoads(result(
    feature("road-a","needs_cv"),feature("road-b","needs_cv",{demo_width_source:"gis"}),
    feature("road-c","clear"),feature("road-d","needs_cv"),feature("road-a","needs_cv")),catalog);
  assert.equal(collected.status,"ready");
  assert.deepEqual(collected.roads.map(road => road.id),["road-a","road-b","road-d"],"초록은 빼고 같은 도로는 한 번만");
  assert.deepEqual(collected.roads[0].photos.map(item => item.photo.url),["./a-north.jpg","./a-south.jpg"]);
  assert.deepEqual(collected.roads[1].photos.map(item => item.photo.url),["./b-east.jpg"]);
  assert.equal(collected.roads[2].photos.length,0,"연결 사진이 없는 노랑 구간도 목록에는 남는다");
  assert.equal(collectYellowRoads({ok:false},catalog).roads.length,0);
  assert.equal(collectYellowRoads(result({type:"Feature",properties:{seg_uid:"raw",verdict:"needs_cv"}}),catalog).roads.length,0,"차량 폭 평가가 없는 원자료 색만으로는 대상이 아니다");
  assert.equal(collectYellowRoads(result(feature("road-a","needs_cv")),{status:"loading",groups:[],roadLinks:new Map()}).roads[0].photos.length,0);
});

test("팀 CCTV의 simulation 사진도 같은 촬영 회차·도로·방향이면 노랑 구간 판단창에 연결한다",t=>{
  const siteId="CCTV-b2353ec753b15bbb98ab7609644b2641";
  const photo=(url,bearing,requestId="request-a")=>({url,shared:true,dataset:"simulation",siteId,roadId:"road-a",
    captureContextId:"context-a",captureRequestId:requestId,
    captureItem:{camera_id:siteId,road_segment_id:"road-a",direction_id:`${siteId}:road-a:${bearing}`}});
  const source={status:"ready",dataset:"simulation",captureScope:{contextId:"context-a",requestId:"request-a"},
    groups:[{siteId,photos:[photo("./team.jpg","north"),photo("./away.jpg","south"),photo("./old.jpg","north","old")]}],
    roadLinks:new Map(["./team.jpg","./away.jpg","./old.jpg"].map(url=>[url,"road-a"]))};
  const ui=setup(t,{support:photoSupport(source),getCctvFeatures:()=>[cctvAt(siteId,[0,0])]});
  ui.popup.setRoute(result(feature("road-a","needs_cv")),"team-route");
  assert.deepEqual(ui.findAll(".route-review-photo").map(row=>row.dataset.photoUrl),["./team.jpg"]);
  ui.support.publish({...source,captureScope:{contextId:"context-a",requestId:"request-b"}});
  assert.deepEqual(ui.findAll(".route-review-photo"),[]);
});

test("분할된 노랑 구간에서 부모 도로로 판단을 저장하고 다른 조각이 남아도 조회·초기화한다",async t => {
  const ui = setup(t);
  const splitRoute = (...pieces) => ({...result(...pieces),splitParents:{"piece-1":"road-a","piece-2":"road-a"}});
  ui.popup.setRoute(splitRoute(feature("piece-1","needs_cv"),feature("piece-2","needs_cv")),"od-1");
  assert.equal(ui.popup.count(),1);
  ui.choose("road-a","passable");
  await flush();
  assert.equal(ui.review.saves[0].roadId,"road-a");
  ui.popup.setRoute(splitRoute(feature("piece-2","clear")),"od-1");
  assert.equal(ui.popup.roads()[0].inRoute,true);
  const card = ui.card("road-a");
  assert.equal(card.querySelector('input[value="passable"]').checked,true);
  assert.equal(card.querySelector(".route-review-reset,[data-review-reset]"),null,"별도 초기화 버튼은 두지 않는다(§436)");
  ui.click(card.querySelector('input[value="passable"]'));
  await flush();
  assert.equal(ui.review.revocations[0].roadId,"road-a","선택된 판단을 한 번 더 누르면 철회한다");
});

test("경로가 뜨면 노랑 구간의 사진을 한 창에 모두 띄우고 사진 없는 구간은 안내만 한다",async t => {
  const ui = setup(t);
  assert.equal(ui.dialog(),null,"경로가 없으면 창을 만들지 않는다");
  ui.popup.setRoute(result(feature("road-a","needs_cv"),feature("road-c","clear"),feature("road-d","needs_cv"),
    feature("road-b","needs_cv")),"od-1");
  const dialog = ui.dialog();
  assert.ok(dialog?.open,"노랑 구간이 있으면 자동으로 연다");
  assert.equal(dialog.getAttribute("aria-modal"),"false","지도 조작을 막지 않는 비모달 창");
  assert.deepEqual(ui.findAll(".route-review-road").map(li => li.dataset.roadId),["road-a","road-d","road-b"],"경로 순서");
  assert.equal(ui.findAll(".route-review-photo").length,3,"연결 사진 3장을 한 번에 보여 준다");
  assert.deepEqual([...ui.card("road-a").querySelectorAll(".route-review-photo img")].map(img => img.getAttribute("src")),
    ["https://example.test/a-north.jpg","https://example.test/a-south.jpg"],"같은 origin 사진만 바로 표시");
  assert.match(ui.card("road-d").querySelector(".route-review-empty").textContent,/연결된 CCTV 사진이 없어/);
  assert.equal(ui.card("road-d").querySelector(".cctv-photo-review-decisions").disabled,true,"사진 없이는 판단하지 않는다");
  assert.match(ui.find(".route-review-lead").textContent,/주의 구간 3개 · 사진 연결 2개/);
  assert.equal(ui.card("road-a").querySelector(".cctv-photo-review-decisions").disabled,false);
  assert.equal(ui.card("road-a").querySelector('.route-review-pick[aria-pressed="true"]').dataset.reviewPick,"./a-north.jpg","첫 사진이 기본 근거");
  assert.equal(document.activeElement,document.body,"자동으로 열릴 때 입력 중인 초점을 빼앗지 않는다");
  assert.ok(ui.changes.length >= 1 && ui.changes.every(n => n === 3),"열림과 목록 갱신을 패널 버튼에 알린다");
});

test("통행 불가를 고르면 선택한 근거 사진·도로로 저장하고 재계산 뒤에도 구간을 유지한다",async t => {
  const ui = setup(t);
  ui.popup.setRoute(result(feature("road-a","needs_cv"),feature("road-b","needs_cv")),"od-1");
  ui.click(ui.card("road-a").querySelector('[data-review-pick="./a-south.jpg"]'));
  assert.equal(ui.card("road-a").querySelector('.route-review-pick[aria-pressed="true"]').dataset.reviewPick,"./a-south.jpg");
  ui.choose("road-a","impassable");
  await flush();
  assert.deepEqual(ui.review.saves,[{photoUrl:"./a-south.jpg",roadId:"road-a",status:"ready",decision:"impassable"}]);
  assert.equal(ui.card("road-a").querySelector('input[value="impassable"]').checked,true);
  assert.match(ui.card("road-a").querySelector(".route-review-summary").textContent,/저장됨 · 통행 불가 · 근거 합성 A 지점 · 남쪽/);
  assert.equal(ui.card("road-a").querySelector('[data-photo-url="./a-south.jpg"] .route-review-evidence').hidden,false);
  // 재계산으로 road-a가 경로에서 빠져도 같은 출발·도착에서는 카드가 남고, 선택된 판단을 다시 눌러 철회할 수 있다.
  ui.popup.setRoute(result(feature("road-b","needs_cv"),feature("road-e","needs_cv")),"od-1");
  assert.deepEqual(ui.findAll(".route-review-road").map(li => li.dataset.roadId),["road-a","road-b","road-e"]);
  assert.match(ui.card("road-a").querySelector(".route-review-road-state").textContent,/현재 추천 경로에서 제외됨 · 통행 불가 판단 적용/);
  const toast=ui.find(".route-review-toast");
  assert.equal(toast.hidden,false);assert.equal(toast.textContent,"선택이 경로에 반영되었습니다","저장에 성공하면 사진창과 같은 알림을 보인다");
  t.mock.timers.enable({apis:["setTimeout"]});
  assert.equal(ui.card("road-a").querySelector('input[value="impassable"]').disabled,false);
  ui.click(ui.card("road-a").querySelector('input[value="impassable"]'));
  await flush();
  assert.deepEqual(ui.review.revocations,[{photoUrl:"./a-south.jpg",roadId:"road-a"}]);
  assert.equal(ui.card("road-a").querySelector('input:checked'),null);
  assert.equal(toast.hidden,false);assert.equal(toast.textContent,"선택이 초기화 되었습니다");
  t.mock.timers.tick(1000);
  assert.equal(toast.hidden,true,"알림은 1초 뒤 사라진다");assert.equal(toast.textContent,"");
});

test("통행 가능 판단은 초록 관제자 확인 안내를 보여 주고 저장 중에는 같은 도로의 조작을 막는다",async t => {
  const ui = setup(t);
  ui.popup.setRoute(result(feature("road-a","needs_cv")),"od-1");
  const hold = ui.review.holdSave();
  ui.choose("road-a","passable");
  await flush();
  assert.equal(ui.card("road-a").querySelector(".route-review-summary").textContent,"판단 저장 중…");
  assert.equal(ui.card("road-a").querySelector(".cctv-photo-review-decisions").disabled,true);
  ui.choose("road-a","impassable");
  await flush();
  assert.equal(ui.review.saves.length,1,"저장 중 두 번째 선택은 보내지 않는다");
  hold.resolve({ok:false,error:"임시 저장에 실패했습니다."});
  await flush();
  assert.equal(ui.card("road-a").querySelector(".route-review-summary").textContent,"임시 저장에 실패했습니다.");
  assert.equal(ui.card("road-a").querySelector("input:checked"),null,"실패하면 선택을 적용하지 않는다");
  ui.choose("road-a","passable");
  await flush();
  ui.popup.setRoute(result(feature("road-a","clear",{demo_manual_decision:"passable"})),"od-1");
  assert.match(ui.card("road-a").querySelector(".route-review-road-state").textContent,/통행 가능 · 관제자 확인 · 초록/);
  assert.equal(ui.card("road-a").querySelector('input[value="passable"]').checked,true);
});

test("경로 검토 카드에는 사유 입력이 없고(#474) 다른 사진에 판단을 자동 복사하지 않는다",async t=>{
  const ui=setup(t);ui.popup.setRoute(result(feature("road-a","needs_cv")),"od-1");
  const card=ui.card("road-a");
  assert.equal(card.querySelector('[name="reason"],[data-review-reason],.cctv-photo-review-reason'),null,"사유 버튼·입력칸을 두지 않는다");
  assert.equal(card.querySelector(".route-review-summary").textContent,"","판단 전에는 '선택하면 …' 안내를 두지 않는다(§436)");
  const open=card.querySelector("[data-review-open]");
  assert.ok(open.classList.contains("route-review-zoom") && open.querySelector("img"),"사진 자체가 크게 보기 버튼이다(§436)");
  assert.match(open.getAttribute("aria-label"),/크게 보기$/);
  assert.equal(card.querySelector(".route-review-open"),null,"별도 + 버튼은 두지 않는다");
  const pick=card.querySelector("[data-review-pick]");
  assert.equal(pick.closest("figcaption") !== null && pick.querySelector("img"),null,"판단 근거 선택은 사진 아래 이름이 맡는다");
  ui.choose("road-a","passable");await flush();
  assert.equal(ui.review.records.get("road-a").reason,"관제자 확인","사유는 기본값으로 저장한다");
  assert.equal(card.querySelector(".cctv-photo-review-original"),null,"AI 원본 줄은 두지 않는다(§436)");
  assert.doesNotMatch(card.querySelector(".route-review-summary").textContent,/사유/,"저장 요약에 사유를 적지 않는다");
  card.querySelector('input[value="impassable"]').click();await flush();
  assert.equal(ui.review.records.get("road-a").decision,"impassable");
  ui.click(card.querySelector('[data-review-pick="./a-south.jpg"]'));
  assert.equal(card.querySelector('input:checked'),null);
  card.querySelector('input[value="impassable"]').click();await flush();
  assert.equal(ui.review.records.get("road-a").photoUrl,"./a-south.jpg","새 사진에서 같은 판단도 명시적으로 저장할 수 있다");
});

test("경로 구간을 비추는 방향의 사진만 붙이고 방향을 모르는 사진·좌표 없는 CCTV는 붙이지 않는다(§433)",t=>{
  // CCTV가 경로 선분의 북쪽 끝에 있으면 북쪽을 보는 사진은 경로를 등지고, 남쪽을 보는 사진만 경로를 비춘다.
  let features=[cctvAt("site-a",[0,1])];
  const ui=setup(t,{getCctvFeatures:()=>features});
  ui.popup.setRoute(result(feature("road-a","needs_cv")),"od-1");
  assert.deepEqual(ui.findAll(".route-review-photo").map(f=>f.dataset.photoUrl),["./a-south.jpg"],"경로를 등진 북쪽 사진은 뺀다");
  // 촬영 방향 기록이 없는 사진은 경로 방향인지 알 수 없으므로 붙이지 않는다.
  ui.support.publish({...catalog,groups:[{siteId:"site-a",label:"합성 A 지점",photos:[{url:"./a-north.jpg",label:"북쪽"},groups[0].photos[1]]}]});
  features=[cctvAt("site-a")];
  ui.support.publish({...catalog,groups:[{siteId:"site-a",label:"합성 A 지점",photos:[{url:"./a-north.jpg",label:"북쪽"},groups[0].photos[1]]}]});
  assert.deepEqual(ui.findAll(".route-review-photo").map(f=>f.dataset.photoUrl),["./a-south.jpg"],"방향 기록이 없는 사진은 뺀다");
  // CCTV 설치 좌표를 찾지 못하면 방향을 대조할 수 없다.
  features=[];ui.support.publish({...catalog});
  assert.equal(ui.findAll(".route-review-photo").length,0);
  assert.match(ui.card("road-a").querySelector(".route-review-summary").textContent,/경로 방향을 찍은 연결 사진이 없어/);
  assert.equal(ui.card("road-a").querySelector(".cctv-photo-review-decisions").disabled,true);
});

test("근거 준비 전에는 저장을 막고 저장소 통지로 다시 연다",async t => {
  const ui = setup(t);
  ui.review.enabled = false;
  ui.popup.setRoute(result(feature("road-a","needs_cv")),"od-1");
  assert.equal(ui.card("road-a").querySelector(".cctv-photo-review-decisions").disabled,true);
  assert.equal(ui.card("road-a").querySelector(".route-review-summary").textContent,"사진 근거를 확인하는 중입니다.");
  ui.choose("road-a","impassable");
  await flush();
  assert.equal(ui.review.saves.length,0);
  ui.review.enabled = true;
  assert.equal(ui.card("road-a").querySelector(".cctv-photo-review-decisions").disabled,false);
});

test("닫은 창은 같은 출발·도착에서 다시 열지 않고 새 경로나 패널 버튼으로 연다",t => {
  const ui = setup(t);
  ui.popup.setRoute(result(feature("road-a","needs_cv")),"od-1");
  ui.click(ui.find(".route-review-close"));
  assert.equal(ui.dialog().open,false);
  ui.popup.setRoute(result(feature("road-a","needs_cv"),feature("road-b","needs_cv")),"od-1");
  assert.equal(ui.dialog().open,false,"재계산은 닫은 창을 다시 열지 않는다");
  assert.equal(ui.popup.count(),2,"목록은 계속 갱신한다");
  assert.equal(ui.popup.handleAction("route-review"),true);
  assert.equal(ui.dialog().open,true);
  assert.equal(document.activeElement,ui.find(".route-review-close"),"버튼으로 열면 창에 초점을 준다");
  assert.equal(ui.popup.handleAction("other"),false);
  assert.match(ui.popup.buttonHTML(),/data-act="route-review"[^>]*aria-pressed="true"/,"패널 버튼은 열림 상태를 보여 준다");
  assert.match(ui.popup.buttonHTML(),/폭 여유 주의 2구간 · 사진 연결 2구간/);
  ui.popup.close();
  ui.popup.setRoute(result(feature("road-b","needs_cv")),"od-2");
  assert.equal(ui.dialog().open,true,"다른 출발·도착은 다시 자동으로 연다");
  assert.deepEqual(ui.findAll(".route-review-road").map(li => li.dataset.roadId),["road-b"],"이전 경로 항목은 비운다");
  ui.popup.setRoute(result(feature("road-c","clear")),"od-3");
  assert.equal(ui.dialog().open,false,"노랑 구간이 없으면 창을 두지 않는다");
  assert.equal(ui.popup.count(),0);
  assert.equal(ui.popup.buttonHTML(),"","노랑 구간이 없으면 패널 버튼도 없다");
  assert.equal(ui.popup.open(),false,"노랑 구간이 없으면 버튼으로도 열 것이 없다");
  ui.popup.setRoute(result(feature("road-d","needs_cv")),"od-4");
  assert.equal(ui.dialog().open,true,"연결 사진이 없는 노랑 구간만 있어도 연다");
  assert.match(ui.card("road-d").querySelector(".route-review-empty").textContent,/연결된 CCTV 사진이 없어/);
  ui.popup.setRoute(null);
  assert.equal(ui.dialog().open,false,"경로 해제 시 닫는다");
});

test("Esc는 창 안에 초점이 있을 때만 닫고 크게 보기는 기존 사진창을 경로 사진 범위로 연다",t => {
  const ui = setup(t);
  ui.popup.setRoute(result(feature("road-a","needs_cv")),"od-1");
  const escape = () => document.activeElement.dispatchEvent(new ui.window.KeyboardEvent("keydown",{key:"Escape",bubbles:true}));
  escape();
  assert.equal(ui.dialog().open,true,"지도에 초점이 있으면 닫지 않는다");
  ui.find(".route-review-close").focus();
  escape();
  assert.equal(ui.dialog().open,false);
  ui.popup.open();
  ui.click(ui.card("road-a").querySelector('[data-review-open="./a-south.jpg"]'));
  assert.deepEqual(ui.support.opened,[{siteId:"site-a",photoUrls:["./a-north.jpg","./a-south.jpg"],
    preferredPhotoUrl:"./a-south.jpg",
    scopeLabel:"추천 경로 노랑 구간 · road-a번길 연결 사진"}]);
});

test("남쪽 사진의 크게 보기는 실제 사진창의 남쪽 사진과 판단 근거를 선택한다",async t=>{
  let viewer;
  t.after(()=>viewer?.destroy());
  const ui=setup(t);
  viewer=createCctvPhotoViewer({groups,review:ui.review,
    getPhotoRoad:photo=>({status:"ready",roadId:roadLinks.get(photo.url),label:"합성 도로"})});
  ui.support.openSite=(siteId,options)=>viewer.open(
    {spec:{id:"m-cctv"},properties:{cctv_site_id:siteId}},options);
  ui.popup.setRoute(result(feature("road-a","needs_cv")),"od-1");
  ui.click(ui.card("road-a").querySelector('[data-review-open="./a-south.jpg"]'));
  assert.equal(viewer.getSelection().photo.url,"./a-south.jpg");
  const photoDialog=ui.find(".cctv-photo-dialog");
  const image=photoDialog.querySelector(".cctv-photo-image");
  assert.equal(image.src,"https://example.test/a-south.jpg");
  assert.equal(photoDialog.querySelector(".cctv-photo-direction").textContent,"남쪽");
  assert.equal(photoDialog.querySelector("select").options.length,2,"다른 도로의 B 지점은 범위에 넣지 않는다");
  image.dispatchEvent(new ui.window.Event("load"));
  const decision=photoDialog.querySelector('input[value="impassable"]');
  decision.checked=true;
  decision.dispatchEvent(new ui.window.Event("change",{bubbles:true}));
  await flush();
  assert.deepEqual(ui.review.saves,[{photoUrl:"./a-south.jpg",roadId:"road-a",status:"ready",decision:"impassable"}]);
  photoDialog.querySelector('[data-photo-step="1"]').click();
  assert.equal(viewer.getSelection().photo.url,"./a-north.jpg","다음 사진도 원래 도로 범위 안에서 순환한다");
});

test("사진 자료가 늦게 오면 현재 목록에 사진을 붙이고 공유 사진은 blob 원본으로 표시한다",async t => {
  const support = photoSupport({status:"loading",groups:[],roadLinks:new Map()});
  const released = [];
  const resolvePhotoSource = async photo => ({url:`blob:https://example.test/${photo.photoId}`,release(){released.push(photo.photoId);}});
  const ui = setup(t,{support,resolvePhotoSource});
  ui.popup.setRoute(result(feature("road-a","needs_cv")),"od-1");
  assert.match(ui.card("road-a").querySelector(".route-review-empty").textContent,/확인하고 있습니다/);
  const shared = {siteId:"site-s",label:"공유 지점",photos:[{url:"/api/photos/p1/content",photoId:"p1",shared:true,label:"서쪽",
    sourcePhotoRef:"a-north.jpg",sha256:"a".repeat(64),viewBearingSha256:"a".repeat(64),...facing(0)}]};
  support.publish({status:"ready",dataset:"real",groups:[...groups,shared],roadLinks:new Map([...roadLinks,["/api/photos/p1/content","road-a"]])});
  assert.equal(ui.findAll(".route-review-photo").length,3);
  const sharedImage = ui.card("road-a").querySelector('[data-photo-url="/api/photos/p1/content"] img');
  assert.equal(sharedImage.hidden,true,"blob 준비 전에는 비워 둔다");
  await flush();
  assert.equal(sharedImage.getAttribute("src"),"blob:https://example.test/p1");
  assert.equal(sharedImage.hidden,false);
  ui.popup.setRoute(result(feature("road-a","needs_cv")),"od-2");
  assert.deepEqual(released,["p1"],"다른 경로로 바뀌면 blob을 해제한다");
  assert.equal(support.listenerCount,1);
  ui.popup.destroy();
  assert.equal(support.listenerCount,0);
  assert.equal(ui.review.listenerCount,0);
  assert.equal(ui.dialog(),null);
});

test("확인 구간은 4개씩 쪽을 나눠 보여 주고 판단한 쪽을 유지하며 새 경로에서 첫 쪽으로 돌아간다",async t => {
  const ui = setup(t);
  const roads = ["r1","r2","r3","r4","r5","r6"];
  const links = new Map(roads.map(id => [`./${id}.jpg`,id]));
  ui.support.publish({status:"ready",dataset:"real",roadLinks:links,
    groups:roads.map(id => ({siteId:`site-${id}`,label:`지점 ${id}`,photos:[{url:`./${id}.jpg`,label:"북쪽",...facing(0)}]}))});
  ui.popup.setRoute(result(...roads.map(id => feature(id,"needs_cv"))),"od-1");
  const ids = () => ui.findAll(".route-review-road").map(li => li.dataset.roadId);
  const status = () => ui.find(".route-review-page-status").textContent;
  assert.deepEqual(ids(),["r1","r2","r3","r4"],"첫 쪽은 4개 구간");
  assert.deepEqual(ui.findAll(".route-review-order").map(e => e.textContent),["1","2","3","4"]);
  assert.equal(ui.find(".route-review-pager").hidden,false);
  assert.equal(status(),"1 / 2 쪽 · 1~4번째 구간");
  assert.equal(ui.find('[data-review-page="-1"]').disabled,true);
  assert.deepEqual(ui.popup.page(),{index:0,pages:2,perPage:4});
  ui.click(ui.find('[data-review-page="1"]'));
  assert.deepEqual(ids(),["r5","r6"]);
  assert.deepEqual(ui.findAll(".route-review-order").map(e => e.textContent),["5","6"],"순번은 전체 기준으로 이어진다");
  assert.equal(status(),"2 / 2 쪽 · 5~6번째 구간");
  assert.equal(ui.find('[data-review-page="1"]').disabled,true);
  ui.choose("r5","impassable");
  await flush();
  assert.deepEqual(ui.review.saves.map(s => s.roadId),["r5"]);
  // 재계산으로 r5가 빠져도 같은 출발·도착에서는 2쪽에 남는다.
  ui.popup.setRoute(result(...roads.filter(id => id !== "r5").map(id => feature(id,"needs_cv"))),"od-1");
  assert.deepEqual(ids(),["r5","r6"]);
  assert.match(ui.card("r5").querySelector(".route-review-road-state").textContent,/제외됨/);
  ui.popup.setRoute(result(feature("r1","needs_cv"),feature("r2","needs_cv")),"od-2");
  assert.deepEqual(ids(),["r1","r2"],"새 출발·도착은 첫 쪽부터");
  assert.equal(ui.find(".route-review-pager").hidden,true,"한 쪽이면 넘김 버튼을 숨긴다");
});
