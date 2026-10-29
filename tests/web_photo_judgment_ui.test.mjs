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

function setup(t,{withReview=true,management=null,analysis=false,dataset}={}){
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
  const records=dataset ? groups.map(group=>({...group,photos:group.photos.map(photo=>({...photo,dataset}))})) : groups;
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

test("분석 보기 실패는 같은 원본으로 돌아가며 즉시 판단을 함께 유지한다",async t => {
  const originalFetch=globalThis.fetch,requests=[];
  globalThis.fetch=async url=>{requests.push(url);return {ok:false,status:503};};
  t.after(()=>{globalThis.fetch=originalFetch;});
  const ui=setup(t,{analysis:true,dataset:"simulation",management:{onSave:()=>({ok:true}),getRoads:()=>[]}});
  assert.ok(ui.find(".cctv-photo-dialog").classList.contains("has-analysis"));
  assert.equal(ui.find(".cctv-photo-image").src,"https://example.test/north.jpg");
  assert.equal(ui.find('[data-photo-manage="add"]'),null,"사진 등록 버튼은 두지 않는다(2026-10-28 제거)");
  assert.deepEqual([...document.querySelectorAll("[data-evidence]")].map(button=>button.dataset.evidence),
    ["original","segformer","dacup","measurement"]);
  ui.find('[data-evidence="dacup"]').click();await flush();
  assert.deepEqual(requests,["/api/road-widths"]);
  assert.match(ui.find(".photo-evidence-caption").textContent,/분석 표시 불가/);
  assert.equal(ui.find(".cctv-photo-image").src,"https://example.test/north.jpg","문자열 원본 URL을 그대로 복원한다");
  ui.imageEvent("load");ui.choose("passable");await flush();
  assert.equal(ui.saves[0].photo.url,"./north.jpg");
  ui.find('[data-evidence="original"]').click();ui.imageEvent("load");
  assert.equal(ui.selected(),"passable");
  ui.find(".cctv-photo-review-reset").click();await flush();
  assert.equal(ui.selected(),null);
});

test("real 사진은 분석 그림 탭을 숨겨도 관제자 판단과 초기화를 유지한다",async t=>{
  const ui=setup(t,{analysis:true,dataset:"real"});
  assert.equal(ui.find('[data-evidence="measurement"]').hidden,true);
  ui.imageEvent("load");ui.choose("passable");await flush();
  assert.equal(ui.saves.length,1);assert.equal(ui.selected(),"passable");
  ui.find(".cctv-photo-review-reset").click();await flush();
  assert.equal(ui.revocations.length,1);assert.equal(ui.selected(),null);
});

test("사진 아래 즉시 판단과 선택 사유를 두고 상세 입력·별도 저장 버튼을 만들지 않는다",t => {
  const ui=setup(t),controls=ui.find(".cctv-photo-review-controls"),panel=ui.find(".cctv-photo-review-panel");
  const decisions=ui.find(".cctv-photo-review-decisions"),reset=ui.find(".cctv-photo-review-reset");
  assert.equal(panel.previousElementSibling,ui.find(".cctv-photo-body"),"판단 묶음은 사진 바로 아래에 온다(2026-10-28 이동)");
  assert.equal(panel.nextElementSibling,ui.find(".cctv-photo-footer"));
  assert.equal(ui.find(".cctv-photo-header .cctv-photo-review-controls"),null,"머리글에는 판단 조작을 두지 않는다");
  assert.equal(controls.parentElement,panel);
  assert.equal(ui.find(".cctv-photo-review-reason").parentElement,panel);
  assert.equal(ui.find(".cctv-photo-review-original").parentElement,panel);
  assert.equal(ui.find(".cctv-photo-review-summary").parentElement,panel);
  assert.equal(decisions.closest(".cctv-photo-review-controls"),controls);
  assert.equal(reset.closest(".cctv-photo-review-controls"),controls);
  assert.equal(reset.getAttribute("aria-label"),"결정 초기화");
  assert.ok(reset.querySelector("svg"));
  assert.equal(reset.disabled,true,"저장된 판단이 없으면 초기화하지 않는다");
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
  ui.state.originalText="AI 원본: 빨강 · 폭 부족 / 차단";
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
  assert.match(ui.summary(),/통행 가능 · 관제자 확인.*주차 차량/);
  assert.match(ui.find(".cctv-photo-review-original").textContent,/AI 원본: 빨강/);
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

test("AI 다시 분석 아이콘 버튼은 분석 보기 줄의 측정선 옆에 두고 등록·수정·공유 연결·가져오기 버튼을 만들지 않는다",t => {
  let saves=0,connections=0;
  const ui=setup(t,{analysis:true,dataset:"simulation",management:{
    onSave:()=>{saves++;return {ok:true};},
    mountConnection:()=>{connections++;},
    getRoads:()=>[{properties:{seg_uid:"road-a",road_name:"합성 도로"}}],
  }});
  const button=ui.find('[data-photo-manage="analyze"]');
  assert.equal(button.getAttribute("aria-label"),"AI 다시 분석");
  assert.equal(button.title,"AI 다시 분석");
  assert.ok(button.querySelector('svg[aria-hidden="true"]'),"다시 분석은 회전 화살표 아이콘 버튼이다");
  assert.ok(button.classList.contains("cctv-photo-analyze-button"));
  assert.equal(button.querySelector("span").className,"cctv-photo-sr-only","버튼 글자는 화면에 보이지 않는 이름으로만 둔다");
  assert.equal(button.hidden,true,"공유 사진이 아니면 다시 분석을 보이지 않는다");
  assert.equal(button.parentElement,ui.find(".photo-evidence-controls"),"다시 분석은 분석 보기 줄에 둔다(2026-10-28 이동)");
  assert.equal(button.previousElementSibling,ui.find('[data-evidence="measurement"]'),"측정선 버튼 바로 오른쪽에 온다");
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
  const ui=setup(t);
  ui.imageEvent("load");
  ui.find(`[value="${decision}"]`).click(); await flush();
  assert.deepEqual(ui.saves,[{photo:groups[0].photos[0],
    road:{status:"ready",roadId:"road-a",label:"합성 도로"},decision}]);
  assert.equal(ui.selected(),decision);
  assert.equal(ui.state.record.decision,decision);
  assert.match(ui.summary(),/저장/);
  assert.equal(ui.find(".cctv-photo-review"),null,"선택 뒤에도 추가 입력창을 만들지 않는다");
  ui.find(`[value="${decision}"]`).click(); await flush();
  assert.equal(ui.saves.length,1,"이미 선택한 라디오를 다시 눌러 중복 저장하지 않는다");
  const reset=ui.find(".cctv-photo-review-reset");
  assert.equal(reset.disabled,false);
  reset.click(); await flush();
  assert.deepEqual(ui.revocations,[{photo:groups[0].photos[0],
    road:{status:"ready",roadId:"road-a",label:"합성 도로"}}]);
  assert.equal(ui.state.record,null);
  assert.equal(ui.selected(),null);
  assert.equal(reset.disabled,true);
  assert.equal(ui.saves.length,1,"초기화를 새 판단 저장으로 처리하지 않는다");
});
}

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
  ui.imageEvent("load");assert.equal(disabled(),false);
  ui.setRoad({status:"unavailable"});await cannotSave();
  ui.setRoad({status:"ready",roadId:"road-a"});
  ui.state.enabled=false;ui.state.message="사진 근거 확인 중";ui.emit();
  assert.match(ui.summary(),/사진 근거 확인 중/);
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
  ui.find(".cctv-photo-review-reset").click();await flush();
  assert.equal(ui.state.record,saved);assert.equal(ui.selected(),"impassable");
  assert.match(ui.summary(),/초기화를 저장하지 못했습니다/);
  assert.equal(ui.find(".cctv-photo-review-reset").disabled,false);
});

test("현재 사진에 선택이 없어도 같은 도로·차량의 다른 사진 근거 판단을 초기화한다",async t => {
  const ui=setup(t);
  ui.imageEvent("load");ui.choose("passable");await flush();
  ui.find('[data-photo-step="1"]').click();ui.imageEvent("load");
  assert.equal(ui.selected(),null);
  const reset=ui.find(".cctv-photo-review-reset");
  assert.equal(reset.disabled,false);
  reset.click();await flush();
  assert.equal(ui.revocations.length,1);
  assert.equal(ui.revocations[0].road.roadId,"road-a");
  assert.equal(ui.state.record,null);
});

test("통지 없이 차량이 바뀌면 이전 화면의 클릭을 새 차량에 저장하지 않는다",async t => {
  const ui=setup(t);ui.imageEvent("load");
  ui.state.contextKey="changed-before-save";
  ui.choose("passable");await flush();
  assert.equal(ui.saves.length,0);assert.equal(ui.selected(),null);
  assert.match(ui.summary(),/다시 확인|대상|바뀌/);
  ui.choose("impassable");await flush();
  assert.equal(ui.saves.length,1,"갱신한 대상을 확인하고 다시 선택하면 저장한다");
});

test("통지 없이 대상이 바뀌면 초기화로 새 대상 기록을 철회하지 않는다",async t => {
  const ui=setup(t);
  ui.imageEvent("load");ui.choose("impassable");await flush();
  const other={decision:"passable",photoUrl:groups[0].photos[0].url,status:"active"};
  ui.state.contextKey="changed-before-reset";ui.state.record=other;
  ui.find(".cctv-photo-review-reset").click();await flush();
  assert.equal(ui.revocations.length,0);assert.equal(ui.state.record,other);
  assert.equal(ui.selected(),"passable");
});

test("같은 사진의 저장값을 복원하되 다른 사진·차량에 선택을 복사하지 않는다",async t => {
  const ui=setup(t);
  ui.imageEvent("load");ui.choose("passable");await flush();
  const saved=ui.state.record;
  ui.viewer.close();ui.viewer.open(point);ui.imageEvent("load");
  assert.equal(ui.selected(),"passable");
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
  assert.equal(ui.selected(),null);assert.equal(ui.find(".cctv-photo-review-reset").disabled,true);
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

test("라디오·초기화의 방향키는 사진을 넘기지 않고 정보 창을 판단 입력창으로 바꾸지 않는다",async t => {
  const ui=setup(t);ui.imageEvent("load");
  ui.find(".cctv-photo-info-toggle").click();
  ui.choose("impassable");await flush();
  for(const target of [ui.find('[value="impassable"]'),ui.find(".cctv-photo-review-reset")]){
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
  assert.equal(ui.find(".cctv-photo-review-reset").disabled,true);
  ui.choose("impassable");ui.find(".cctv-photo-review-reset").click();
  assert.equal(ui.saves.length,1);assert.equal(ui.revocations.length,0);
  ui.emit();
  assert.equal(ui.find(".cctv-photo-review-decisions").disabled,true,"구독 통지도 진행 중 중복 저장을 허용하지 않는다");
  ui.state.record={decision:"passable",photoUrl:groups[0].photos[0].url,status:"active"};ui.emit();
  pending.resolve({ok:true});await flush();
  assert.equal(ui.selected(),"passable");assert.match(ui.summary(),/저장/);
  assert.equal(ui.find(".cctv-photo-review-decisions").disabled,false);
  assert.equal(ui.find(".cctv-photo-review-reset").disabled,false);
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
  const reset=ui.find(".cctv-photo-review-reset");reset.click();reset.click();
  assert.equal(ui.revocations.length,1);assert.equal(reset.disabled,true);
  assert.equal(ui.find(".cctv-photo-review-decisions").disabled,true);
  ui.state.record=null;ui.emit();pending.resolve({ok:true});await flush();
  assert.equal(ui.selected(),null);assert.equal(reset.disabled,true);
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
  ui.find(".cctv-photo-review-reset").click();
  ui.state.contextKey="truck-b:3.0";
  ui.state.record={decision:"passable",photoUrl:groups[0].photos[0].url,status:"active"};ui.emit();
  const message=ui.summary();
  pending.resolve({ok:true});await flush();
  assert.equal(ui.selected(),"passable");assert.equal(ui.summary(),message);
  assert.equal(ui.find(".cctv-photo-review-reset").disabled,false);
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
