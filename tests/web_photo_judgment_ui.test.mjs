/* 합성 사진으로 즉시 판단 저장과 사진·도로·차량 전환 중의 응답 경합을 확인한다. */
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import test from "node:test";
import {createCctvPhotoViewer} from "../web/js/ui/cctv-photos.js";

const {JSDOM} = createRequire(import.meta.url)("jsdom");
const groups = [{siteId:"test-site",label:"합성 시험 골목",photos:[
  {url:"./north.jpg",label:"북쪽"},{url:"./south.jpg",label:"남쪽"},
]}];
const point = {spec:{id:"m-cctv"},properties:{cctv_site_id:"test-site"}};
const flush = async () => {for(let i=0;i<6;i++) await Promise.resolve();};
function deferred(){
  let resolve,reject;
  const promise = new Promise((yes,no) => {resolve=yes;reject=no;});
  return {promise,resolve,reject};
}

function setup(t,{withReview=true,management=null,analysis=false,dataset,photos=groups}={}){
  const dom = new JSDOM("<!doctype html><body></body>",{url:"https://example.test/demo.html"});
  const previousDocument = globalThis.document;
  globalThis.document = dom.window.document;
  const state = {enabled:true,contextKey:"truck-a:2.5",vehicleLabel:"합성 중형 소방차",record:null};
  let road = {status:"ready",roadId:"road-a",label:"합성 도로"};
  const listeners = new Set(), saves = [], revocations = [], reasons = [];
  const emit = () => {for(const listener of listeners) listener();};
  const review = {
    getState:() => state,
    saveDecision(photo,target,decision,reason=""){
      saves.push({photo,road:target,decision});
      reasons.push(reason);
      state.record = {decision,photoUrl:photo.url,status:"active",reason:reason.trim() || "관제자 확인"}; emit();
      return {ok:true};
    },
    revoke(photo,target){revocations.push({photo,road:target});state.record=null;emit();return {ok:true};},
    subscribe(listener){listeners.add(listener);return () => listeners.delete(listener);},
  };
  const records=dataset ? photos.map(group=>({...group,photos:group.photos.map(photo=>({...photo,dataset}))})) : photos;
  const viewer = createCctvPhotoViewer({groups:records,getPhotoRoad:()=>road,review:withReview ? review : null,management,analysis});
  viewer.open(point);
  const find = selector => document.querySelector(selector);
  const imageEvent = type => find(".cctv-photo-image").dispatchEvent(new dom.window.Event(type));
  const choose = decision => {
    const radio=find(`[type="radio"][value="${decision}"]`);
    radio.checked=true;
    radio.dispatchEvent(new dom.window.Event("change",{bubbles:true}));
  };
  const selected = () => find('[type="radio"]:checked')?.value ?? null;
  const summary = () => find(".cctv-photo-review-summary").textContent;
  const pendingSave = () => {
    const pending=deferred();
    review.saveDecision=(photo,target,decision)=>{
      saves.push({photo,road:target,decision});
      return pending.promise;
    };
    return pending;
  };
  t.after(() => {viewer.destroy();dom.window.close();globalThis.document=previousDocument;});
  return {viewer,find,imageEvent,choose,selected,summary,pendingSave,state,emit,saves,reasons,revocations,listeners,review,
    setRoad(value){road=value;viewer.refreshRoadInfo();},window:dom.window};
}

test("판단 adapter가 없는 사진창에는 판단 UI를 추가하지 않는다",t => {
  const ui=setup(t,{withReview:false});
  for(const name of ["review","review-toggle","review-panel","review-controls","review-reset","review-summary"])
    assert.equal(ui.find(`.cctv-photo-${name}`),null);
  assert.equal(ui.find(".cctv-photo-navigation select").options.length,2);
});

test("서버 재검토가 확정된 도로의 해당 CCTV 방향만 빨강 알림과 새 AI 통행값을 보인다",t=>{
  const photos=groups.map(group=>({...group,photos:group.photos.map((photo,i)=>({...photo,photoId:`p${i}`,version:1,
    captureItem:{camera_id:group.siteId,direction_id:i===0 ? "north" : "south"}}))}));
  const ui=setup(t,{dataset:"simulation",photos});
  const dialog=ui.find(".cctv-photo-dialog");
  const row={camera_id:"test-site",direction_id:"south",road_segment_id:"road-a",review_analysis_result_id:"result-c",
    review_photo_id:"p0",review_photo_version:1,
    review_ai_color:"red",review_free_width_m:0};
  let rows=[];
  ui.review.pendingRechecks=()=>rows;
  ui.emit();assert.equal(dialog.classList.contains("is-shared-recheck"),false,"첫 변화만으로는 알리지 않는다");
  rows=[row];ui.emit();assert.equal(dialog.classList.contains("is-shared-recheck"),false,"같은 도로·카메라의 북쪽 사진은 해당 방향이 아니다");
  row.direction_id="north";ui.emit();
  assert.equal(dialog.classList.contains("is-shared-recheck"),true);
  assert.match(ui.summary(),/새 AI 판정 · 통행 불가 · 차감 후 통행폭 0\.00 m/);
  row.review_free_width_m=null;row.review_ai_color="yellow";ui.emit();
  assert.match(ui.summary(),/애매 · 차감 후 통행폭 미확인/);
  row.review_photo_id="an-earlier-photo";ui.emit();assert.match(ui.summary(),/새 AI 판정 · 미확인/,"다른 사진에 C의 색을 표시하지 않는다");
  rows=[];ui.emit();assert.equal(dialog.classList.contains("is-shared-recheck"),false);assert.doesNotMatch(ui.summary(),/새 AI 판정/);
});

test("분석 보기 실패는 같은 원본으로 돌아가며 즉시 판단을 함께 유지한다",async t => {
  const originalFetch=globalThis.fetch,requests=[];
  globalThis.fetch=async url=>{requests.push(url);return {ok:false,status:503};};
  t.after(()=>{globalThis.fetch=originalFetch;});
  const ui=setup(t,{analysis:true,dataset:"simulation",management:{onSave:()=>({ok:true}),getRoads:()=>[]}});
  assert.ok(ui.find(".cctv-photo-dialog").classList.contains("has-analysis"));
  assert.equal(ui.find(".cctv-photo-image").src,"https://example.test/north.jpg");
  assert.equal(ui.find('[data-photo-manage="add"]'),null,"사진 등록 버튼은 두지 않는다(2026-10-28 제거)");
  assert.deepEqual([...document.querySelectorAll("[data-evidence]")].map(button=>button.dataset.evidence),
    ["original","segformer","measurement"]);
  ui.find('[data-evidence="segformer"]').click();await flush();
  assert.deepEqual(requests,["/api/road-widths"]);
  assert.match(ui.find(".photo-evidence-caption").textContent,/분석 표시 불가/);
  assert.equal(ui.find(".cctv-photo-image").src,"https://example.test/north.jpg","문자열 원본 URL을 그대로 복원한다");
  ui.imageEvent("load");ui.choose("passable");await flush();
  assert.equal(ui.saves[0].photo.url,"./north.jpg");
  ui.find('[data-evidence="original"]').click();ui.imageEvent("load");
  assert.equal(ui.selected(),"passable");
  ui.find('[value="passable"]').click();await flush();
  assert.equal(ui.selected(),null,"색이 들어온 같은 판단을 다시 누르면 철회한다");
});

test("real 사진은 분석 그림 탭을 숨겨도 관제자 판단과 초기화를 유지한다",async t=>{
  const ui=setup(t,{analysis:true,dataset:"real"});
  assert.equal(ui.find('[data-evidence="measurement"]').hidden,true);
  ui.imageEvent("load");ui.choose("passable");await flush();
  assert.equal(ui.saves.length,1);assert.equal(ui.selected(),"passable");
  ui.find('[value="passable"]').click();await flush();
  assert.equal(ui.revocations.length,1);assert.equal(ui.selected(),null);
});

test("사진 아래 즉시 판단과 선택 사유를 두고 상세 입력·별도 저장 버튼을 만들지 않는다",t => {
  const ui=setup(t),controls=ui.find(".cctv-photo-review-controls"),panel=ui.find(".cctv-photo-review-panel");
  const decisions=ui.find(".cctv-photo-review-decisions");
  // #345(2026-11-06): 사진과 판단 버튼 사이에 다섯 줄 요약(촬영 시각·AI 추정 폭·상태·관제자 판단)을 둔다.
  const facts=ui.find(".cctv-photo-facts");
  assert.equal(facts.previousElementSibling,ui.find(".cctv-photo-body"),"다섯 줄 요약은 사진 바로 아래에 온다");
  assert.equal(panel.previousElementSibling,facts,"판단 버튼은 다섯 줄 요약 바로 아래에 온다");
  assert.equal(panel.nextElementSibling,ui.find(".cctv-photo-footer"));
  assert.equal(ui.find(".cctv-photo-header .cctv-photo-review-controls"),null,"머리글에는 판단 조작을 두지 않는다");
  assert.equal(controls.parentElement,panel);
  assert.equal(ui.find(".cctv-photo-review-reason").parentElement,panel);
  assert.equal(ui.find(".cctv-photo-review-original"),null,"'AI 원본: 색 · 폭' 줄은 두지 않는다(2026-10-30 제거)");
  assert.equal(ui.find(".cctv-photo-review-summary").parentElement,panel);
  assert.equal(decisions.closest(".cctv-photo-review-controls"),controls);
  assert.equal(ui.find(".cctv-photo-review-reset"),null,"결정 초기화 아이콘은 두지 않는다(2026-10-29 제거)");
  assert.equal(controls.children.length,1,"판단 조작 줄에는 O·X 묶음만 둔다");
  for(const name of ["review","review-form","review-toggle","review-feedback","review-close"])
    assert.equal(ui.find(`.cctv-photo-${name}`),null);
  assert.equal(ui.find('[name="scope"],[name="expiresAt"]'),null);
  assert.equal(ui.find('[name="reason"],.cctv-photo-reason-text'),null,"상세 사유 입력은 두지 않는다(2026-10-28 제거)");
  assert.doesNotMatch(ui.find(".cctv-photo-review-panel").textContent,/상세 사유/);
  for(const decision of ["passable","impassable"]){
    const radio=ui.find(`[type="radio"][value="${decision}"]`);
    assert.equal(radio.closest(".cctv-photo-review-decisions"),decisions);
    assert.equal(radio.form,null);
    assert.equal(radio.getAttribute("form"),null);
    assert.equal(radio.checked,false,"판단을 미리 선택하지 않는다");
    const mark=radio.nextElementSibling;
    assert.ok(mark?.classList.contains("cctv-photo-decision-mark"),"라디오 옆에 O·X 표시를 둔다");
    assert.equal(mark.getAttribute("aria-hidden"),"true");
    assert.ok(mark.querySelector(decision==="passable" ? "circle" : "path"),`${decision}은 ${decision==="passable" ? "O" : "X"} 모양`);
  }
});

test("선택 사유 버튼은 원본 색을 보존하고 눌림 상태로 사유를 보여 주며 기존 판단의 사유를 바로 수정한다",async t=>{
  const ui=setup(t);
  ui.state.originalText="AI 원본: 빨강 · 폭 부족 / 차단";ui.state.originalPassability="통행 불가";
  ui.imageEvent("load");
  const choices=[...document.querySelectorAll("[data-review-reason]")];
  const pressed=()=>choices.map(button=>button.getAttribute("aria-pressed"));
  assert.deepEqual(choices.map(button=>button.textContent),["주차 차량","공사","기타"]);
  assert.deepEqual(pressed(),["false","false","false"]);
  choices[0].click();await flush();
  assert.equal(ui.saves.length,0,"사유 선택만으로 가능 판단을 만들지 않는다");
  assert.deepEqual(pressed(),["true","false","false"],"상세 입력이 없으므로 선택한 사유를 버튼 눌림으로 보여 준다");
  ui.find('input[value="passable"]').click();await flush();
  assert.equal(ui.state.record.reason,"주차 차량");
  assert.equal(ui.summary(),"","성공 저장 안내를 사진 하단에 남기지 않는다");
  assert.equal(ui.find(".cctv-photo-review-summary").hidden,true);
  assert.doesNotMatch(ui.find(".cctv-photo-review-panel").textContent,/AI 원본/,"판단 묶음에 원본 색·폭 줄을 다시 넣지 않는다");
  ui.find('input[value="impassable"]').click();await flush();
  assert.equal(ui.state.record.decision,"impassable","반대 판단 클릭은 선택한 사유를 유지한 채 저장한다");
  assert.equal(ui.state.record.reason,"주차 차량");
  choices[1].click();await flush();
  assert.equal(ui.state.record.reason,"공사","사유 버튼은 기존 판단의 사유를 바로 갱신한다");
  assert.deepEqual(pressed(),["false","true","false"]);
  ui.find('[data-photo-step="1"]').click();
  assert.deepEqual(pressed(),["false","false","false"],"다른 사진에 이전 사유 초안을 복사하지 않는다");
  assert.equal(ui.selected(),null);
  ui.imageEvent("load");ui.find('input[value="passable"]').click();await flush();
  assert.equal(ui.state.record.reason,"관제자 확인","사유를 고르지 않으면 기본값으로 저장한다");
});

test("사진창에 AI 다시 분석·등록·수정·공유 연결·가져오기 버튼을 만들지 않는다",t => {
  let saves=0,connections=0;
  const ui=setup(t,{analysis:true,dataset:"simulation",management:{
    onSave:()=>{saves++;return {ok:true};},
    mountConnection:()=>{connections++;},
    getRoads:()=>[{properties:{seg_uid:"road-a",road_name:"합성 도로"}}],
  }});
  assert.equal(ui.find('[data-photo-manage="analyze"],.cctv-photo-analyze-button'),null,"AI 다시 분석 버튼은 두지 않는다(2026-10-29 제거)");
  assert.equal(ui.find('[data-evidence="measurement"]').nextElementSibling,ui.find(".photo-evidence-caption"),"분석 보기 줄은 측정선 뒤에 설명만 둔다");
  const caption=ui.find(".photo-evidence-caption");
  assert.equal(caption.textContent,"AI 폭 판정 · 미상","통행 표현이 없는 상태는 미상으로 적는다");
  assert.equal(caption.dataset.verdict,"unknown","미상은 회색 표시다");
  assert.ok(caption.classList.contains("is-verdict"),"원본 보기의 판정 줄은 가운데 정렬 표시다");
  assert.doesNotMatch(caption.textContent,/가림 처리|분석 보기를 선택/,"가림 처리·분석 보기 안내 문구는 두지 않는다(2026-10-30 제거)");
  ui.state.originalPassability="통행 가능";ui.state.originalVerdict="clear";ui.imageEvent("load");
  assert.equal(caption.textContent,"AI 폭 판정 · 통행 가능");
  assert.equal(caption.dataset.verdict,"clear","가능은 초록 표시다");
  ui.state.originalPassability="통행 불가";ui.state.originalVerdict="blocked";ui.imageEvent("load");
  assert.equal(caption.dataset.verdict,"blocked","불가는 빨강 표시다");
  assert.equal(ui.find(".cctv-photo-management"),null,"사진 왼쪽의 관리 열은 두지 않는다");
  assert.equal(ui.find(".cctv-photo-body").firstElementChild,ui.find(".cctv-photo-stage"),"사진 무대가 본문의 첫 요소다");
  assert.equal(ui.find('[data-photo-manage="add"]'),null,"사진 등록 버튼은 두지 않는다(2026-10-28 제거)");
  assert.equal(ui.find(".cctv-photo-editor").hidden,true,"편집창은 화면에서 열지 않는다");
  assert.equal(ui.find('[data-photo-manage="edit"]'),null,"사진 수정 버튼은 두지 않는다");
  assert.equal(ui.find('[data-photo-manage="connect"],.cctv-photo-connection,.cctv-photo-token-host'),null);
  assert.doesNotMatch(ui.find(".cctv-photo-dialog").textContent,/공유 연결|공유본으로 가져오기|사진 등록/);
  assert.equal(connections,0,"사진창은 별도 연결 설정을 요구하지 않는다");
  assert.equal(saves,0,"사진창을 열기만 하면 실제 저장은 하지 않는다");
});

for(const decision of ["passable","impassable"]){
test(`${decision}: 선택 즉시 해당 사진·도로에 저장하고 초기화로 철회한다`,async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const ui=setup(t);
  const toast=ui.find(".cctv-photo-review-toast");
  assert.equal(toast.hidden,true,"선택 전에는 알림을 숨긴다");
  assert.equal(toast.getAttribute("role"),"status");
  assert.equal(toast.getAttribute("aria-live"),"polite");
  assert.equal(toast.getAttribute("aria-atomic"),"true");
  ui.imageEvent("load");
  ui.find(`[value="${decision}"]`).click(); await flush();
  assert.deepEqual(ui.saves,[{photo:groups[0].photos[0],
    road:{status:"ready",roadId:"road-a",label:"합성 도로"},decision}]);
  assert.equal(ui.selected(),decision);
  assert.equal(ui.state.record.decision,decision);
  assert.equal(ui.summary(),"");
  assert.equal(ui.find(".cctv-photo-review-summary").hidden,true,"성공 알림은 토스트로만 표시한다");
  assert.equal(toast.hidden,false);
  assert.equal(toast.textContent,"선택이 경로에 반영되었습니다");
  t.mock.timers.tick(999);assert.equal(toast.hidden,false);
  t.mock.timers.tick(1);assert.equal(toast.hidden,true);assert.equal(toast.textContent,"");
  assert.equal(ui.find(".cctv-photo-review"),null,"선택 뒤에도 추가 입력창을 만들지 않는다");
  ui.find(`[value="${decision}"]`).click(); await flush();
  assert.equal(ui.saves.length,1,"이미 선택한 라디오를 다시 눌러 새로 저장하지 않는다");
  assert.deepEqual(ui.revocations,[{photo:groups[0].photos[0],
    road:{status:"ready",roadId:"road-a",label:"합성 도로"}}],"색이 들어온 같은 판단을 한 번 더 누르면 철회한다(2026-10-29)");
  assert.equal(ui.state.record,null);
  assert.equal(ui.selected(),null,"철회 뒤에는 O·X에 색이 들어오지 않는다");
  assert.equal(ui.summary(),"");
  assert.equal(ui.find(".cctv-photo-review-summary").hidden,true);
  assert.equal(toast.hidden,false);
  assert.equal(toast.textContent,"선택이 초기화 되었습니다");
  t.mock.timers.tick(999);assert.equal(toast.hidden,false);
  t.mock.timers.tick(1);assert.equal(toast.hidden,true);assert.equal(toast.textContent,"");
  ui.find(`[value="${decision}"]`).click(); await flush();
  assert.equal(ui.saves.length,2,"철회 뒤 다시 누르면 새 판단으로 저장한다");
  assert.equal(ui.selected(),decision);
  assert.equal(ui.revocations.length,1,"새 저장을 철회로 처리하지 않는다");
});
}

test("연속 선택과 초기화 알림은 마지막 성공부터 1초를 다시 센다",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const ui=setup(t),toast=ui.find(".cctv-photo-review-toast");
  ui.imageEvent("load");
  ui.find('[value="passable"]').click();await flush();
  t.mock.timers.tick(600);
  ui.find('[value="impassable"]').click();await flush();
  assert.equal(toast.textContent,"선택이 경로에 반영되었습니다");
  t.mock.timers.tick(400);assert.equal(toast.hidden,false,"첫 선택의 타이머로 최신 알림을 숨기지 않는다");
  ui.find('[value="impassable"]').click();await flush();
  assert.equal(toast.textContent,"선택이 초기화 되었습니다");
  t.mock.timers.tick(600);assert.equal(toast.hidden,false,"직전 선택의 타이머로 초기화 알림을 숨기지 않는다");
  t.mock.timers.tick(399);assert.equal(toast.hidden,false);
  t.mock.timers.tick(1);assert.equal(toast.hidden,true);assert.equal(toast.textContent,"");
});

test("선택 처리 중에는 알림을 띄우지 않고 성공한 시점부터 1초 동안 표시한다",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const ui=setup(t),toast=ui.find(".cctv-photo-review-toast");
  ui.imageEvent("load");
  const pending=ui.pendingSave();
  ui.find('[value="passable"]').click();await flush();
  t.mock.timers.tick(2000);assert.equal(toast.hidden,true);
  ui.state.record={decision:"passable",photoUrl:groups[0].photos[0].url,status:"active"};ui.emit();
  pending.resolve({ok:true});await flush();
  assert.equal(toast.hidden,false);assert.equal(toast.textContent,"선택이 경로에 반영되었습니다");
  t.mock.timers.tick(999);assert.equal(toast.hidden,false);
  t.mock.timers.tick(1);assert.equal(toast.hidden,true);
});

test("저장·초기화 실패와 사유만 수정하는 저장에는 성공 알림을 띄우지 않는다",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const ui=setup(t),toast=ui.find(".cctv-photo-review-toast");
  ui.imageEvent("load");
  const save=ui.review.saveDecision;
  ui.review.saveDecision=()=>({ok:false,error:"저장 실패"});
  ui.find('[value="passable"]').click();await flush();
  assert.equal(toast.hidden,true);assert.equal(toast.textContent,"");
  ui.review.saveDecision=()=>Promise.reject(new Error("연결 실패"));
  ui.find('[value="impassable"]').click();await flush();
  assert.equal(toast.hidden,true);assert.equal(toast.textContent,"");
  ui.review.saveDecision=save;
  ui.find('[value="passable"]').click();await flush();t.mock.timers.tick(1000);
  ui.find('[data-review-reason="공사"]').click();await flush();
  assert.equal(ui.state.record.reason,"공사","사유 변경은 저장한다");
  assert.equal(toast.hidden,true);assert.equal(toast.textContent,"");
  ui.review.revoke=()=>({ok:false,error:"초기화 실패"});
  ui.find('[value="passable"]').click();await flush();
  assert.equal(ui.selected(),"passable");
  assert.equal(toast.hidden,true);assert.equal(toast.textContent,"");
});

test("사진·차량 변경과 닫기는 알림을 지우고 이전 요청의 늦은 성공도 표시하지 않는다",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const ui=setup(t),toast=ui.find(".cctv-photo-review-toast");
  ui.imageEvent("load");ui.find('[value="passable"]').click();await flush();
  assert.equal(toast.hidden,false);
  ui.find('[data-photo-step="1"]').click();ui.imageEvent("load");
  assert.equal(toast.hidden,true);assert.equal(toast.textContent,"");
  ui.find('[value="impassable"]').click();await flush();
  ui.state.contextKey="truck-b:3.0";ui.state.record=null;ui.emit();
  assert.equal(toast.hidden,true);assert.equal(toast.textContent,"");
  const pending=ui.pendingSave();ui.find('[value="passable"]').click();
  ui.viewer.close();ui.viewer.open(point);ui.imageEvent("load");
  pending.resolve({ok:true});await flush();
  assert.equal(toast.hidden,true);assert.equal(toast.textContent,"");
  t.mock.timers.tick(1000);assert.equal(toast.hidden,true);
});

test("알림 표시 중 창을 닫거나 종료하면 알림과 예약된 숨김을 정리한다",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const ui=setup(t),toast=ui.find(".cctv-photo-review-toast");
  ui.imageEvent("load");ui.find('[value="passable"]').click();await flush();
  t.mock.timers.tick(600);ui.viewer.close();
  assert.equal(toast.hidden,true);assert.equal(toast.textContent,"");
  ui.viewer.open(point);ui.imageEvent("load");
  assert.equal(toast.hidden,true,"다시 열어도 닫기 전 알림을 복원하지 않는다");
  ui.find('[value="passable"]').click();await flush();
  assert.equal(toast.textContent,"선택이 초기화 되었습니다");
  t.mock.timers.tick(400);assert.equal(toast.hidden,false,"닫기 전의 타이머가 새 알림을 숨기지 않는다");
  ui.viewer.destroy();
  assert.equal(toast.hidden,true);assert.equal(toast.textContent,"");
  assert.equal(toast.isConnected,false);
  assert.doesNotThrow(()=>t.mock.timers.tick(1000));
});

test("사진 로드 성공·도로 연결·판단 근거 준비를 모두 확인한 뒤에만 저장한다",async t => {
  const ui=setup(t),disabled=()=>ui.find(".cctv-photo-review-decisions").disabled;
  const cannotSave=async()=>{
    assert.equal(disabled(),true);
    ui.choose("passable");await flush();
    assert.equal(ui.saves.length,0);
    assert.equal(ui.selected(),null,"강제로 발생한 change도 미저장 선택으로 남기지 않는다");
  };
  await cannotSave();
  ui.imageEvent("error");await cannotSave();
  ui.imageEvent("load");await cannotSave(); // 실패해서 src가 제거된 이미지의 늦은 이벤트
  ui.viewer.updateGroups(groups); // 목록 재조회로 같은 사진의 원본을 다시 요청한다.
  assert.equal(ui.find(".cctv-photo-image").src,"https://example.test/north.jpg");
  ui.imageEvent("load");assert.equal(disabled(),false);
  ui.setRoad({status:"unavailable"});await cannotSave();
  ui.setRoad({status:"ready",roadId:"road-a"});
  ui.state.enabled=false;ui.state.message="사진 근거 확인 중";ui.emit();
  assert.match(ui.summary(),/사진 근거 확인 중/);
  assert.equal(ui.find(".cctv-photo-review-summary").hidden,false,"준비 안내는 계속 표시한다");
  await cannotSave();
});

test("다른 선택의 저장 실패는 이전 저장값으로 복원하고 오류를 알린다",async t => {
  const ui=setup(t);
  ui.imageEvent("load");ui.choose("impassable");await flush();
  const saved=ui.state.record;
  ui.review.saveDecision=()=>({ok:false,error:"이 탭의 저장 공간을 사용할 수 없습니다."});
  ui.choose("passable");await flush();
  assert.equal(ui.state.record,saved);
  assert.equal(ui.selected(),"impassable");
  assert.match(ui.summary(),/저장 공간/);
  assert.equal(ui.find(".cctv-photo-review-summary").hidden,false,"저장 실패 사유는 숨기지 않는다");
  assert.equal(ui.find(".cctv-photo-review-decisions").disabled,false);
});

test("저장 예외는 선택을 남기지 않고 외부 오류 문구를 텍스트로만 표시한다",async t => {
  const ui=setup(t);ui.imageEvent("load");
  ui.review.saveDecision=()=>{throw new Error("저장소 실패");};
  ui.choose("passable");await flush();
  assert.equal(ui.selected(),null);assert.match(ui.summary(),/저장|실패/);
  ui.review.saveDecision=()=>({ok:false,error:'<img src=x onerror="alert(1)"><script>test</script>'});
  ui.choose("impassable");await flush();
  assert.equal(ui.find(".cctv-photo-review-summary img,.cctv-photo-review-summary script"),null);
  assert.match(ui.summary(),/<img/);assert.equal(ui.selected(),null);
});

test("초기화 실패는 기존 기록과 라디오를 유지하고 오류를 알린다",async t => {
  const ui=setup(t);
  ui.imageEvent("load");ui.choose("impassable");await flush();
  const saved=ui.state.record;
  ui.review.revoke=()=>({ok:false,error:"판단 초기화를 저장하지 못했습니다."});
  ui.find('[value="impassable"]').click();await flush();
  assert.equal(ui.state.record,saved);assert.equal(ui.selected(),"impassable");
  assert.equal(ui.saves.length,1,"실패한 철회를 재저장으로 바꾸지 않는다");
  assert.match(ui.summary(),/초기화를 저장하지 못했습니다/);
  assert.equal(ui.find(".cctv-photo-review-summary").hidden,false);
});

test("현재 사진에 선택이 없으면 같은 도로·차량의 다른 사진 근거 판단을 철회하지 않고 새 판단으로 저장한다",async t => {
  const ui=setup(t);
  ui.imageEvent("load");ui.choose("passable");await flush();
  ui.find('[data-photo-step="1"]').click();ui.imageEvent("load");
  assert.equal(ui.selected(),null,"다른 사진의 저장값은 이 사진의 O·X에 색을 넣지 않는다");
  ui.find('[value="passable"]').click();await flush();
  assert.equal(ui.revocations.length,0,"색이 꺼진 라디오 클릭은 철회가 아니다");
  assert.equal(ui.saves.length,2);
  assert.equal(ui.state.record.photoUrl,groups[0].photos[1].url,"현재 사진 근거의 새 판단으로 저장한다");
  assert.equal(ui.selected(),"passable");
});

test("통지 없이 차량이 바뀌면 이전 화면의 클릭을 새 차량에 저장하지 않는다",async t => {
  const ui=setup(t);ui.imageEvent("load");
  ui.state.contextKey="changed-before-save";
  ui.choose("passable");await flush();
  assert.equal(ui.saves.length,0);assert.equal(ui.selected(),null);
  assert.match(ui.summary(),/다시 확인|대상|바뀌/);
  assert.equal(ui.find(".cctv-photo-review-summary").hidden,false,"대상이 바뀐 오류 안내는 표시한다");
  ui.choose("impassable");await flush();
  assert.equal(ui.saves.length,1,"갱신한 대상을 확인하고 다시 선택하면 저장한다");
});

test("통지 없이 대상이 바뀌면 초기화로 새 대상 기록을 철회하지 않는다",async t => {
  const ui=setup(t);
  ui.imageEvent("load");ui.choose("impassable");await flush();
  const other={decision:"passable",photoUrl:groups[0].photos[0].url,status:"active"};
  ui.state.contextKey="changed-before-reset";ui.state.record=other;
  ui.find('[value="impassable"]').click();await flush();
  assert.equal(ui.revocations.length,0,"화면의 색과 다른 새 대상 기록을 재클릭으로 철회하지 않는다");
  assert.equal(ui.saves.length,1);assert.equal(ui.state.record,other);
  ui.emit();assert.equal(ui.selected(),"passable");
});

test("같은 사진의 저장값을 복원하되 다른 사진·차량에 선택을 복사하지 않는다",async t => {
  const ui=setup(t);
  ui.imageEvent("load");ui.choose("passable");await flush();
  const saved=ui.state.record;
  ui.viewer.close();ui.viewer.open(point);ui.imageEvent("load");
  assert.equal(ui.selected(),"passable");
  assert.equal(ui.summary(),"");
  assert.equal(ui.find(".cctv-photo-review-summary").hidden,true,"다시 열어도 저장 성공 안내를 복원하지 않는다");
  ui.find('[data-photo-step="1"]').click();ui.imageEvent("load");
  assert.equal(ui.state.record,saved);assert.equal(ui.selected(),null);
  ui.find('[data-photo-step="-1"]').click();ui.imageEvent("load");
  assert.equal(ui.selected(),"passable");
  ui.state.contextKey="truck-b:3.0";ui.state.vehicleLabel="다른 차량";ui.state.record=null;ui.emit();
  assert.equal(ui.selected(),null);
});

test("저장 판단의 무효화 통지는 같은 문맥에서도 라디오 선택을 해제한다",async t => {
  const ui=setup(t);
  ui.imageEvent("load");ui.choose("impassable");await flush();
  ui.state.record=null;ui.emit();
  assert.equal(ui.selected(),null);
});

test("사진 전환 뒤 이전 사진의 늦은 load는 새 사진의 저장을 허용하지 않는다",async t => {
  const ui=setup(t);ui.imageEvent("load");
  const oldImage=ui.find(".cctv-photo-image");
  ui.find('[data-photo-step="1"]').click();
  oldImage.dispatchEvent(new ui.window.Event("load"));
  assert.equal(ui.find(".cctv-photo-review-decisions").disabled,true);
  ui.choose("passable");await flush();assert.equal(ui.saves.length,0);
  ui.imageEvent("load");ui.choose("impassable");await flush();
  assert.equal(ui.saves[0].photo,groups[0].photos[1]);
});

test("라디오의 방향키는 사진을 넘기지 않고 정보 창을 판단 입력창으로 바꾸지 않는다",async t => {
  const ui=setup(t);ui.imageEvent("load");
  ui.find(".cctv-photo-info-toggle").click();
  ui.choose("impassable");await flush();
  for(const target of [ui.find('[value="impassable"]'),ui.find('[value="passable"]')]){
    const event=new ui.window.KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true,cancelable:true});
    target.dispatchEvent(event);
    assert.equal(event.defaultPrevented,false);
    assert.equal(ui.find(".cctv-photo-navigation select").value,"0");
  }
  assert.equal(ui.find(".cctv-photo-review"),null);
  assert.equal(ui.find(".cctv-photo-info").hidden,false);
});

test("비동기 저장 중에는 중복 선택·초기화를 막고 성공 후 저장값을 표시한다",async t => {
  const ui=setup(t);ui.imageEvent("load");
  const pending=ui.pendingSave();ui.choose("passable");
  assert.equal(ui.find(".cctv-photo-review-decisions").disabled,true);
  assert.match(ui.summary(),/판단 저장 중/);
  assert.equal(ui.find(".cctv-photo-review-summary").hidden,false,"진행 중 안내는 유지한다");
  ui.choose("impassable");ui.find('[value="passable"]').click();
  assert.equal(ui.saves.length,1);assert.equal(ui.revocations.length,0,"저장 중에는 같은 판단 재클릭도 철회하지 않는다");
  ui.emit();
  assert.equal(ui.find(".cctv-photo-review-decisions").disabled,true,"구독 통지도 진행 중 중복 저장을 허용하지 않는다");
  ui.state.record={decision:"passable",photoUrl:groups[0].photos[0].url,status:"active"};ui.emit();
  pending.resolve({ok:true});await flush();
  assert.equal(ui.selected(),"passable");assert.equal(ui.summary(),"");
  assert.equal(ui.find(".cctv-photo-review-summary").hidden,true);
  assert.equal(ui.find(".cctv-photo-review-decisions").disabled,false);
});

test("비동기 저장 거절은 이전 기록을 복원하고 재선택을 허용한다",async t => {
  const ui=setup(t);ui.imageEvent("load");ui.choose("impassable");await flush();
  const pending=ui.pendingSave();ui.choose("passable");
  pending.reject(new Error("연결 실패"));await flush();
  assert.equal(ui.selected(),"impassable");assert.match(ui.summary(),/저장|실패/);
  assert.equal(ui.find(".cctv-photo-review-decisions").disabled,false);
});

test("비동기 초기화는 중복 철회를 막고 성공한 뒤 선택을 해제한다",async t => {
  const ui=setup(t);ui.imageEvent("load");ui.choose("impassable");await flush();
  const pending=deferred();
  ui.review.revoke=(photo,road)=>{ui.revocations.push({photo,road});return pending.promise;};
  const radio=ui.find('[value="impassable"]');radio.click();radio.click();
  assert.equal(ui.revocations.length,1,"철회 진행 중의 재클릭은 중복 철회하지 않는다");
  assert.equal(ui.find(".cctv-photo-review-decisions").disabled,true);
  ui.state.record=null;ui.emit();pending.resolve({ok:true});await flush();
  assert.equal(ui.selected(),null);
  assert.equal(ui.find(".cctv-photo-review-decisions").disabled,false);
});

test("다른 사진으로 넘어간 뒤 이전 저장 응답은 현재 사진의 선택과 안내를 덮지 않는다",async t => {
  const ui=setup(t);ui.imageEvent("load");
  const originalSave=ui.review.saveDecision,pending=ui.pendingSave();ui.choose("passable");
  ui.find('[data-photo-step="1"]').click();ui.imageEvent("load");
  assert.equal(ui.find(".cctv-photo-review-decisions").disabled,false);
  assert.equal(ui.selected(),null);
  ui.review.saveDecision=originalSave;ui.choose("impassable");await flush();
  const message=ui.summary();
  pending.resolve({ok:true});await flush();
  assert.equal(ui.selected(),"impassable");assert.equal(ui.summary(),message);
  assert.equal(ui.state.record.photoUrl,groups[0].photos[1].url);
});

test("다른 차량으로 바뀐 뒤 이전 저장 실패는 현재 화면에 표시하지 않는다",async t => {
  const ui=setup(t);ui.imageEvent("load");
  const pending=ui.pendingSave();ui.choose("passable");
  ui.state.contextKey="truck-b:3.0";ui.state.record=null;ui.emit();
  const message=ui.summary();
  pending.resolve({ok:false,error:"이전 차량의 늦은 실패"});await flush();
  assert.equal(ui.selected(),null);assert.equal(ui.summary(),message);
  assert.equal(ui.find(".cctv-photo-review-decisions").disabled,false);
});

test("초기화 응답이 늦어도 새 차량의 저장된 선택과 안내를 바꾸지 않는다",async t => {
  const ui=setup(t);ui.imageEvent("load");ui.choose("impassable");await flush();
  const pending=deferred();ui.review.revoke=()=>pending.promise;
  ui.find('[value="impassable"]').click();
  ui.state.contextKey="truck-b:3.0";
  ui.state.record={decision:"passable",photoUrl:groups[0].photos[0].url,status:"active"};ui.emit();
  const message=ui.summary();
  pending.resolve({ok:true});await flush();
  assert.equal(ui.selected(),"passable");assert.equal(ui.summary(),message);
  assert.equal(ui.find(".cctv-photo-review-decisions").disabled,false);
});

test("닫고 같은 사진을 다시 열어도 이전 요청의 늦은 실패를 새 화면에 표시하지 않는다",async t => {
  const ui=setup(t);ui.imageEvent("load");
  const pending=ui.pendingSave();ui.choose("passable");
  ui.viewer.close();ui.viewer.open(point);ui.imageEvent("load");
  const message=ui.summary();
  pending.resolve({ok:false,error:"닫기 전 요청 실패"});await flush();
  assert.equal(ui.selected(),null);assert.equal(ui.summary(),message);
  assert.equal(ui.find(".cctv-photo-review-decisions").disabled,false);
});

test("서로 다른 사진창의 라디오 선택은 같은 문서에서도 간섭하지 않는다",async t => {
  const ui=setup(t);ui.imageEvent("load");ui.choose("passable");await flush();
  const otherState={enabled:true,contextKey:"truck-b:3.0",record:null};
  const otherViewer=createCctvPhotoViewer({groups,getPhotoRoad:()=>({status:"ready",roadId:"road-b"}),review:{
    getState:()=>otherState,
    saveDecision(photo,road,decision){otherState.record={photoUrl:photo.url,decision};return {ok:true};},
  }});
  try {
    otherViewer.open(point);
    const otherDialog=[...document.querySelectorAll(".cctv-photo-dialog")].at(-1);
    otherDialog.querySelector(".cctv-photo-image").dispatchEvent(new ui.window.Event("load"));
    const otherRadio=otherDialog.querySelector('[value="impassable"]');
    assert.notEqual(otherRadio.name,ui.find('[type="radio"]').name);
    otherRadio.click();await flush();
    assert.equal(ui.selected(),"passable");assert.equal(otherRadio.checked,true);
  } finally {otherViewer.destroy();}
});

test("종료 시 구독을 정리하고 진행 중 저장의 늦은 응답을 안전하게 무시한다",async t => {
  const ui=setup(t);ui.imageEvent("load");
  const pending=ui.pendingSave();ui.choose("passable");
  assert.equal(ui.listeners.size,1);
  ui.viewer.destroy();assert.equal(ui.listeners.size,0);
  assert.doesNotThrow(ui.emit);
  pending.resolve({ok:false,error:"종료한 창의 응답"});await flush();
  assert.equal(ui.find(".cctv-photo-dialog"),null);
});

// #345: 어느 CCTV를 열어도 사진 아래 같은 자리에 같은 줄이 있고, 값이 없으면 이유를 적는다. 합성 상태로 표시만 검사한다.
const factText=ui=>[...ui.find(".cctv-photo-facts").children].map(row=>
  [row.querySelector("dt").textContent,row.querySelector("dd").textContent]);

test("#345 사진 아래 다섯 줄은 촬영 시각·AI 추정 폭·상태·관제자 판단 순서로 고정한다",t=>{
  const photos=[{siteId:"test-site",label:"합성 시험 골목",photos:[
    {url:"./north.jpg",label:"북쪽",capturedTimestamp:"2026-11-12T01:02:03Z"}]}];
  const ui=setup(t,{photos});
  Object.assign(ui.state,{originalVerdict:"needs_cv",originalPassability:"통행 가능 · 주의",originalSource:"shared",
    originalWidthM:3.126,originalReason:"합성 사유"});
  ui.imageEvent("load");
  assert.deepEqual(factText(ui),[["촬영 시각","2026-11-12 10:02:03 (KST)"],["AI 추정 폭","3.13 m"],
    ["상태","노랑 · 통행 가능 · 주의"],["관제자 판단","판단 없음"]]);
  assert.equal(ui.find(".cctv-photo-fact-status").dataset.verdict,"needs_cv");
  for(const removed of ["사진 출처","도로 기준 폭","차감","우회"])
    assert.doesNotMatch(ui.find(".cctv-photo-facts").textContent,new RegExp(removed),`${removed} 줄은 두지 않는다`);
  ui.choose("impassable");
  assert.equal(ui.find(".cctv-photo-fact-judgment").textContent,"통행 불가 · 관제자 확인");
  assert.equal(ui.find(".cctv-photo-fact-judgment").dataset.decision,"impassable");
  assert.equal(ui.find(".cctv-photo-fact-status").textContent,"노랑 · 통행 가능 · 주의","관제자 판단이 AI 상태 줄을 바꾸지 않는다");
});

test("#345 분석 실패·대기·미확인은 회색과 사유를 상태 줄에 적고 폭은 미산출로 둔다",t=>{
  const item=(direction,extra)=>({camera_id:"test-site",direction_id:direction,...extra});
  const photos=[{siteId:"test-site",label:"합성 시험 골목",photos:[
    {url:"./north.jpg",label:"북쪽",captureItem:item("north",{analysis_status:"failed",reason_message:"도로 영역을 찾지 못했습니다."})},
    {url:"./south.jpg",label:"남쪽",captureItem:item("south",{analysis_status:"pending"})},
    {url:"./east.jpg",label:"동쪽"}]}];
  const ui=setup(t,{photos});
  // 같은 도로의 다른 방향이 초록이어도 실패한 사진에는 그 폭과 색을 적지 않는다.
  Object.assign(ui.state,{originalVerdict:"clear",originalPassability:"통행 가능",originalSource:"shared",originalWidthM:4});
  ui.emit();
  const rows=()=>Object.fromEntries(factText(ui));
  assert.equal(rows()["상태"],"회색 · 분석 실패 · 도로 영역을 찾지 못했습니다.");
  assert.equal(rows()["AI 추정 폭"],"미산출");
  assert.equal(ui.find(".cctv-photo-fact-status").dataset.verdict,"unknown");
  ui.find('[data-photo-step="1"]').click();
  assert.equal(rows()["상태"],"회색 · 분석 대기");assert.equal(rows()["AI 추정 폭"],"미산출");
  ui.find('[data-photo-step="1"]').click();
  assert.equal(rows()["상태"],"초록 · 통행 가능");assert.equal(rows()["AI 추정 폭"],"4.00 m");
  Object.assign(ui.state,{originalVerdict:"unknown",originalPassability:"미상",originalWidthM:null,originalReason:"서버의 현재 관측 없음"});
  ui.emit();
  assert.equal(rows()["상태"],"회색 · 미확인 · 서버의 현재 관측 없음");assert.equal(rows()["AI 추정 폭"],"미산출");
  Object.assign(ui.state,{originalVerdict:"clear",originalPassability:"통행 가능",originalSource:"gis",originalWidthM:null});
  ui.emit();
  assert.equal(rows()["상태"],"초록 · 통행 가능 · 도면 폭 비교","도면 폭 판정을 AI 결과처럼 적지 않는다");
  assert.equal(rows()["AI 추정 폭"],"미산출");
});

test("#345 경로 밖 CCTV 사진은 같은 다섯 줄 자리에 사진·촬영 시각만 보이고 판단·분석 조작을 숨긴다",t=>{
  const photos=[{siteId:"test-site",label:"합성 시험 골목",offRoute:true,photos:[
    {url:"./north.jpg",label:"북쪽",capturedTimestamp:"2026-11-12T01:02:03Z",dataset:"simulation"}]}];
  const ui=setup(t,{photos,analysis:true});
  Object.assign(ui.state,{originalVerdict:"blocked",originalPassability:"통행 불가",originalSource:"shared",originalWidthM:2});
  ui.imageEvent("load");
  assert.deepEqual(factText(ui),[["촬영 시각","2026-11-12 10:02:03 (KST)"],["AI 추정 폭","미산출"],
    ["상태","경로 밖 CCTV · 분석하지 않음"],["관제자 판단","판단 대상 아님"]]);
  assert.equal(ui.find(".cctv-photo-review-panel").hidden,true);
  assert.equal(ui.find(".photo-evidence-controls").hidden,true,"분석 그림 탭도 두지 않는다");
  assert.equal(ui.find('[data-photo-manage="analyze"]'),null,"분석 버튼은 없다");
});

test("#345 사진 없는 CCTV는 지점이 넘긴 안내(가상 사진 없음)와 빈 다섯 줄을 보인다",t=>{
  const ui=setup(t,{photos:[{siteId:"test-site",label:"합성 시험 골목",offRoute:true,emptyMessage:"가상 사진 없음",photos:[]}]});
  assert.equal(ui.find(".cctv-photo-message").textContent,"가상 사진 없음");
  assert.deepEqual(factText(ui),[["촬영 시각","미확인"],["AI 추정 폭","미산출"],["상태","사진 없음"],["관제자 판단","판단할 사진 없음"]]);
});
