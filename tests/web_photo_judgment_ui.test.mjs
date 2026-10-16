/* 사진·도로·차량을 바꿀 때 임시 판단 초안이 다른 대상으로 새지 않는지 확인한다. */
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import test from "node:test";
import {createCctvPhotoViewer} from "../web/js/ui/cctv-photos.js";

const {JSDOM} = createRequire(import.meta.url)("jsdom");
const groups = [{siteId:"test-site",label:"합성 시험 골목",photos:[
  {url:"./north.jpg",label:"북쪽"},{url:"./south.jpg",label:"남쪽"},
]}];

function setup(t,{withReview=true}={}){
  const dom = new JSDOM("<!doctype html><body></body>",{url:"https://example.test/demo.html"});
  const previousDocument = globalThis.document;
  globalThis.document = dom.window.document;
  const state = {enabled:true,contextKey:"truck-a:2.5",vehicleLabel:"합성 중형 소방차",record:null};
  let road = {status:"ready",roadId:"road-a",label:"합성 도로"};
  const listeners = new Set(), saves = [], revocations = [];
  const emit = () => {for(const listener of listeners) listener();};
  const review = {
    getState:() => state,
    save(photo,target,values){
      saves.push({photo,road:target,values});
      state.record = {...values}; emit();
      return {ok:true};
    },
    revoke(photo,target){revocations.push({photo,road:target}); state.record=null; emit(); return {ok:true};},
    subscribe(listener){listeners.add(listener); return () => listeners.delete(listener);},
  };
  const viewer = createCctvPhotoViewer({groups,getPhotoRoad:()=>road,review:withReview ? review : null});
  viewer.open({spec:{id:"m-cctv"},properties:{cctv_site_id:"test-site"}});
  const find = selector => document.querySelector(selector);
  const input = name => find(`[name="${name}"]`);
  const form = () => find(".cctv-photo-review-form");
  const submit = () => form().dispatchEvent(new dom.window.Event("submit",{bubbles:true,cancelable:true}));
  const imageEvent = type => find(".cctv-photo-image").dispatchEvent(new dom.window.Event(type));
  const fill = () => {
    find('[value="impassable"]').checked=true;
    input("reason").value="  주차 차량으로 진입 폭 부족  ";
    input("scope").value="  입구부터 전봇대까지  ";
    input("expiresAt").value="2099-10-14T10:00";
  };
  t.after(() => {viewer.destroy(); dom.window.close(); globalThis.document=previousDocument;});
  return {viewer,find,input,form,submit,imageEvent,fill,state,emit,saves,revocations,listeners,review,
    setRoad(value){road=value; viewer.refreshRoadInfo();},window:dom.window};
}

test("판단 adapter가 없는 기본 GIS의 사진창에는 판단 UI를 추가하지 않는다",t => {
  const ui=setup(t,{withReview:false});
  assert.equal(ui.find(".cctv-photo-review"),null);
  assert.equal(ui.find(".cctv-photo-review-toggle"),null);
  assert.equal(ui.find(".cctv-photo-navigation select").options.length,2);
});

test("사진 로드 성공·도로 연결·adapter 준비를 모두 확인한 뒤에만 저장한다",t => {
  const ui=setup(t);
  const disabled=()=>ui.find(".cctv-photo-review-form fieldset").disabled;
  ui.fill(); ui.submit();
  assert.equal(disabled(),true);
  assert.equal(ui.saves.length,0);
  ui.imageEvent("error"); ui.submit();
  assert.equal(ui.saves.length,0);
  ui.imageEvent("load");
  assert.equal(disabled(),false);
  ui.setRoad({status:"unavailable"});
  assert.equal(disabled(),true);
  ui.fill(); ui.submit();
  assert.equal(ui.saves.length,0);
  ui.setRoad({status:"ready",roadId:"road-a"});
  ui.state.enabled=false; ui.state.message="사진 근거 확인 중"; ui.emit();
  assert.equal(disabled(),true);
  assert.equal(ui.find(".cctv-photo-review-state").textContent,"사진 근거 확인 중");
  ui.fill(); ui.submit();
  assert.equal(ui.saves.length,0);
});

test("직접 입력한 판단과 종료 시각을 해당 사진·도로에 저장하고 철회한다",t => {
  const ui=setup(t);
  ui.imageEvent("load");
  assert.equal(ui.input("expiresAt").value,"","임의 기본 유효기간을 만들지 않는다");
  ui.fill(); ui.submit();
  assert.deepEqual(ui.saves,[{photo:groups[0].photos[0],road:{status:"ready",roadId:"road-a",label:"합성 도로"},values:{
    decision:"impassable",reason:"주차 차량으로 진입 폭 부족",scope:"입구부터 전봇대까지",
    expiresAt:new Date("2099-10-14T10:00").getTime(),
  }}]);
  assert.match(ui.find(".cctv-photo-review-record").textContent,/통행 불가/);
  assert.match(ui.find(".cctv-photo-review-feedback").textContent,/경로에 반영/);
  assert.equal(ui.find(".cctv-photo-review-revoke").disabled,false);
  ui.find(".cctv-photo-review-revoke").click();
  assert.equal(ui.revocations[0].photo,groups[0].photos[0]);
  assert.equal(ui.revocations[0].road.roadId,"road-a");
  assert.match(ui.find(".cctv-photo-review-record").textContent,/저장된 판단이 없습니다/);
  assert.equal(ui.find(".cctv-photo-review-revoke").disabled,true);
});

test("사유·관측 범위·미래의 종료 시각을 빠짐없이 입력해야 저장한다",t => {
  const ui=setup(t);
  ui.imageEvent("load");
  for(const [name,value] of [["reason",""],["reason","   "],["scope",""],["scope","   "],
    ["expiresAt",""],["expiresAt","2000-01-01T00:00"]]){
    ui.fill(); ui.input(name).value=value; ui.submit();
    assert.equal(ui.saves.length,0,`${name}: ${JSON.stringify(value)}`);
  }
  ui.fill(); ui.find('[value="impassable"]').checked=false; ui.submit();
  assert.equal(ui.saves.length,0);
});

test("같은 대상의 상태 통지는 입력·포커스를 보존하고 차량 변경은 초안을 비운다",t => {
  const ui=setup(t);
  ui.imageEvent("load"); ui.find(".cctv-photo-review-toggle").click(); ui.fill();
  ui.input("reason").focus(); ui.input("reason").setSelectionRange(2,4);
  ui.state.record={decision:"passable",reason:"이전 판단",scope:"골목 입구",expiresAt:Date.now()+60000};
  ui.emit();
  assert.equal(document.activeElement,ui.input("reason"));
  assert.equal(ui.input("reason").value,"  주차 차량으로 진입 폭 부족  ");
  assert.deepEqual([ui.input("reason").selectionStart,ui.input("reason").selectionEnd],[2,4]);
  ui.state.contextKey="truck-b:3.0"; ui.state.vehicleLabel="합성 대형 소방차"; ui.emit();
  assert.equal(ui.input("reason").value,"");
  assert.equal(ui.input("scope").value,"");
  assert.equal(ui.input("expiresAt").value,"");
  assert.equal(ui.find('[value="impassable"]').checked,false);
  assert.match(ui.find(".cctv-photo-review-vehicle").textContent,/대형 소방차/);
  ui.submit();
  assert.equal(ui.saves.length,0);
});

test("구독 통지 없이 차량이 바뀌어도 이전 초안을 새 차량에 저장하지 않는다",t => {
  const ui=setup(t);
  ui.imageEvent("load"); ui.fill();
  ui.state.contextKey="changed-before-submit";
  ui.submit();
  assert.equal(ui.saves.length,0);
  assert.equal(ui.input("reason").value,"");
  assert.match(ui.find(".cctv-photo-review-feedback").textContent,/다시 확인/);
});

test("사진 전환은 초안을 비우고 이전 사진의 늦은 load로 저장을 허용하지 않는다",t => {
  const ui=setup(t);
  ui.imageEvent("load"); ui.fill();
  const oldImage=ui.find(".cctv-photo-image");
  ui.find('[data-photo-step="1"]').click();
  assert.equal(ui.input("reason").value,"");
  assert.equal(ui.input("expiresAt").value,"");
  oldImage.dispatchEvent(new ui.window.Event("load"));
  assert.equal(ui.find("fieldset").disabled,true);
  ui.fill(); ui.submit();
  assert.equal(ui.saves.length,0);
  ui.imageEvent("load"); ui.submit();
  assert.equal(ui.saves[0].photo,groups[0].photos[1]);
});

test("판단 폼의 방향키는 사진을 넘기지 않고 정보 패널은 겹치지 않는다",t => {
  const ui=setup(t);
  ui.imageEvent("load"); ui.find(".cctv-photo-review-toggle").click();
  assert.equal(ui.find(".cctv-photo-review").hidden,false);
  for(const target of [ui.find('[value="impassable"]'),ui.input("scope"),ui.find(".cctv-photo-review-revoke")]){
    const event=new ui.window.KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true,cancelable:true});
    target.dispatchEvent(event);
    assert.equal(event.defaultPrevented,false);
    assert.equal(ui.find(".cctv-photo-navigation select").value,"0");
  }
  ui.find(".cctv-photo-info-toggle").click();
  assert.equal(ui.find(".cctv-photo-review").hidden,true);
  assert.equal(ui.find(".cctv-photo-info").hidden,false);
  ui.find(".cctv-photo-review-toggle").click();
  assert.equal(ui.find(".cctv-photo-info").hidden,true);
  assert.equal(ui.find(".cctv-photo-review").hidden,false);
});

test("외부 판단 값은 텍스트로 표시하고 저장 오류·구독 정리를 처리한다",t => {
  const ui=setup(t);
  ui.imageEvent("load"); ui.fill();
  ui.state.record={decision:"impassable",reason:'<img src=x onerror="alert(1)">',scope:"<script>test</script>",expiresAt:Date.now()+60000};
  ui.emit();
  assert.equal(ui.find(".cctv-photo-review-record img,.cctv-photo-review-record script"),null);
  assert.match(ui.find(".cctv-photo-review-record").textContent,/<img/);
  ui.review.save=()=>({ok:false,error:"이 탭의 저장 공간을 사용할 수 없습니다."});
  ui.submit();
  assert.match(ui.find(".cctv-photo-review-feedback").textContent,/저장 공간/);
  assert.equal(ui.listeners.size,1);
  ui.viewer.destroy();
  assert.equal(ui.listeners.size,0);
  assert.doesNotThrow(ui.emit);
});
