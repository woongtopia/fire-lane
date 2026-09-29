/* 공개용 현장 사진 모달: 합성 메타데이터로 실제 DOM 이벤트를 검증한다. */
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import test from "node:test";
import {createCctvPhotoViewer} from "../web/js/demo/cctv-photos.js";

const {JSDOM} = createRequire(import.meta.url)("jsdom");
const siteA = "CCTV-11111111111111111111111111111111";
const siteB = "CCTV-22222222222222222222222222222222";
const groups = [{siteId:siteA,label:"합성 골목 입구",address:"검수용 합성 도로 1",coordinates:[126.92015,35.15024],photos:[
  {filename:"north.jpg",label:"북쪽",capturedAt:"2026-09-28 10:00",captureCoordinates:[126.92018,35.15029],captureAccuracyM:3.25,url:"./assets/demo/cctv/north.jpg"},
  {filename:"south.jpg",label:"남쪽",capturedAt:null,url:"./assets/demo/cctv/south.jpg"},
]},{siteId:siteB,label:"합성 빈 지점",photos:[]}];

function setup(t,{url="http://localhost:8000/demo.html",records=groups,native=false}={}){
  const dom = new JSDOM('<!doctype html><body><button id="map-focus">지도</button></body>',{url});
  globalThis.document = dom.window.document;
  if(native){
    dom.window.HTMLDialogElement.prototype.showModal = function(){this.setAttribute("open","");};
    dom.window.HTMLDialogElement.prototype.close = function(){
      this.removeAttribute("open"); this.dispatchEvent(new dom.window.Event("close"));
    };
  }
  const viewer = createCctvPhotoViewer({groups:records});
  viewer.init();
  const find = selector => document.querySelector(selector);
  const open = (id=siteA,spec="m-cctv") => viewer.open({spec:{id:spec},properties:{cctv_site_id:id}});
  const imageEvent = name => find(".cctv-photo-image").dispatchEvent(new dom.window.Event(name));
  t.after(() => {viewer.destroy(); dom.window.close();});
  return {viewer,find,open,imageEvent,w:dom.window};
}

test("등록된 CCTV만 열고 사이트 ID·파일 선택 UI를 표시하지 않는다",t => {
  const ui = setup(t);
  assert.equal(ui.open("unregistered"),false);
  assert.equal(ui.open(siteA,"m-hyd"),false);
  assert.equal(ui.find("dialog").open,false);
  ui.viewer.init();
  assert.equal(document.querySelectorAll("dialog").length,1);
  assert.equal(ui.open(),true);
  assert.equal(ui.find("dialog").open,true);
  assert.equal(ui.find("input[type=file]"),null);
  assert.ok(!ui.find("dialog").textContent.includes(siteA));
  assert.match(ui.find("dialog").textContent,/공개용 가림 처리 사진/);
  assert.match(ui.find("dialog").textContent,/실시간 CCTV 영상이 아닙니다/);
  assert.match(ui.find(".cctv-photo-image").src,/^http:\/\/localhost:8000\/assets\/demo\/cctv\/north.jpg$/);
  assert.equal(ui.find(".cctv-photo-image").alt,"합성 골목 입구 · 북쪽 현장 촬영 사진");
  assert.match(ui.find(".cctv-photo-captured").textContent,/2026-09-28 10:00/);
  assert.equal(ui.find(".cctv-photo-site-location").textContent,"CCTV 위치: 검수용 합성 도로 1 · 35.150240, 126.920150");
  assert.equal(ui.find(".cctv-photo-capture-location").textContent,"사진 촬영 위치: 35.150290, 126.920180 (현장 촬영 · GPS 추정 · 오차 약 3.3 m)");
});

test("이전·다음과 방향 선택은 사진·설명을 함께 바꾸고 늦은 이미지 사건을 무시한다",t => {
  const ui = setup(t);
  ui.open();
  const oldImage = ui.find(".cctv-photo-image");
  ui.imageEvent("load");
  assert.equal(oldImage.hidden,false);
  assert.equal(ui.find(".cctv-photo-message").hidden,true);
  assert.equal(ui.find('[data-photo-action="previous"]').disabled,true);
  ui.find('[data-photo-action="next"]').click();
  assert.equal(oldImage.isConnected,false);
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 2 / 2");
  assert.equal(ui.find(".cctv-photo-direction").textContent,"촬영 방향: 남쪽");
  assert.equal(ui.find(".cctv-photo-captured").textContent,"촬영 시각: 미제공");
  assert.equal(ui.find(".cctv-photo-capture-location").textContent,"사진 촬영 위치: 좌표 미제공 (현장 촬영)");
  assert.equal(ui.find('[data-photo-action="next"]').disabled,true);
  oldImage.dispatchEvent(new ui.w.Event("error"));
  assert.equal(ui.find(".cctv-photo-message").textContent,"사진을 불러오는 중입니다.");
  ui.find('[data-photo-action="previous"]').click();
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 2");
  ui.find("select").value = "1";
  ui.find("select").dispatchEvent(new ui.w.Event("change"));
  assert.match(ui.find(".cctv-photo-image").src,/south.jpg$/);
});

test("사진 로드 실패·빈 지점을 구분하고 다른 지점에 이전 사진을 남기지 않는다",t => {
  const ui = setup(t);
  ui.open(); ui.imageEvent("error");
  assert.equal(ui.find(".cctv-photo-image").hidden,true);
  assert.equal(ui.find(".cctv-photo-image").hasAttribute("src"),false);
  assert.equal(ui.find(".cctv-photo-message").textContent,"사진을 불러오지 못했습니다.");
  ui.open(siteB);
  assert.equal(ui.find(".cctv-photo-image"),null);
  assert.match(ui.find(".cctv-photo-message").textContent,/연결된 현장 사진이 없습니다/);
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 0장");
  assert.equal(ui.find(".cctv-photo-navigation").hidden,true);
  assert.equal(ui.find(".cctv-photo-site-location").textContent,"CCTV 위치: 주소 미제공 · 좌표 미제공");
});

test("사진을 먼저 표시하고 정보 보기는 옆 패널을 열며 현재 사진의 위치를 유지한다",t => {
  const ui = setup(t);
  ui.open();
  const info = ui.find(".cctv-photo-info"), toggle = ui.find(".cctv-photo-info-toggle");
  assert.equal(info.hidden,true);
  assert.equal(ui.find(".cctv-photo-close"),null,"사진 닫기 버튼을 표시하지 않는다");
  assert.equal(toggle.parentElement,ui.find(".cctv-photo-stage"),"정보 아이콘을 사진 영역에 둔다");
  const icon = toggle.querySelector("svg");
  assert.ok(icon,"정보 버튼에 SVG 아이콘이 있다");
  assert.equal(icon.getAttribute("aria-hidden"),"true");
  assert.equal(toggle.getAttribute("aria-label"),"정보 보기");
  assert.equal(toggle.title,"정보 보기");
  assert.equal(toggle.getAttribute("aria-expanded"),"false");
  assert.equal(toggle.getAttribute("aria-controls"),info.id);
  assert.equal(document.activeElement,toggle);
  const image = ui.find(".cctv-photo-image");
  toggle.click();
  assert.equal(info.hidden,false);
  assert.equal(ui.find("dialog").open,true);
  assert.equal(ui.find("dialog").classList.contains("has-info"),true);
  assert.equal(toggle.getAttribute("aria-expanded"),"true");
  assert.equal(toggle.getAttribute("aria-label"),"정보 닫기");
  assert.equal(toggle.title,"정보 닫기");
  assert.equal(toggle.querySelector("svg"),icon,"토글할 때 아이콘을 텍스트로 바꾸지 않는다");
  assert.equal(ui.find(".cctv-photo-image"),image,"정보를 열어도 사진을 재요청하지 않는다");
  ui.find('[data-photo-action="next"]').click();
  assert.equal(info.hidden,false,"사진 변경 중에도 정보 패널을 유지한다");
  assert.match(info.textContent,/촬영 방향: 남쪽/);
  assert.match(info.textContent,/촬영 위치: 좌표 미제공/);
  toggle.click();
  assert.equal(info.hidden,true);
  assert.equal(ui.find("dialog").classList.contains("has-info"),false);
  assert.equal(toggle.getAttribute("aria-label"),"정보 보기");
  assert.equal(toggle.title,"정보 보기");
  assert.equal(toggle.getAttribute("aria-expanded"),"false");
  assert.equal(toggle.querySelector("svg"),icon);
  assert.match(ui.find(".cctv-photo-image").src,/south.jpg$/);
  toggle.click();
  document.dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true}));
  ui.open();
  assert.equal(info.hidden,true,"다시 열 때는 사진 우선 화면으로 돌아간다");
  assert.equal(toggle.getAttribute("aria-label"),"정보 보기");
  assert.equal(toggle.getAttribute("aria-expanded"),"false");
  assert.equal(toggle.querySelector("svg"),icon,"다시 열어도 같은 정보 아이콘을 유지한다");
  assert.equal(document.activeElement,toggle);
});

test("사진창 안의 좌우 방향키는 한 장씩 넘기고 첫/끝 사진과 닫힌 창에서는 유지한다",t => {
  const ui = setup(t);
  const key = (value,target=document,modifiers={}) => {
    const event = new ui.w.KeyboardEvent("keydown",{key:value,bubbles:true,cancelable:true,...modifiers});
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };
  assert.equal(key("ArrowRight"),false,"사진창이 닫혀 있으면 지도 키를 가로채지 않는다");
  ui.open();
  const first = ui.find(".cctv-photo-image");
  assert.equal(key("ArrowLeft"),true);
  assert.equal(ui.find(".cctv-photo-image"),first,"첫 사진에서 불필요하게 다시 로드하지 않는다");
  assert.equal(key("ArrowRight",ui.find("select")),true);
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 2 / 2");
  const last = ui.find(".cctv-photo-image");
  key("ArrowRight");
  assert.equal(ui.find(".cctv-photo-image"),last);
  assert.equal(key("ArrowLeft",document,{altKey:true}),false,"브라우저 단축키를 유지한다");
  assert.equal(ui.find(".cctv-photo-image"),last);
  key("ArrowLeft",ui.find(".cctv-photo-info-toggle"));
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 2");
  key("Escape");
  assert.equal(key("ArrowRight"),false);
});

test("확대된 상태에서 방향키로 사진을 바꾸면 새 사진은 화면 맞춤으로 시작한다",t => {
  const ui = setup(t);
  ui.open();
  const image = ui.find(".cctv-photo-image");
  Object.defineProperties(image,{naturalWidth:{value:1200},naturalHeight:{value:1600}});
  ui.find(".cctv-photo-stage").getBoundingClientRect = () => ({left:0,top:0,width:800,height:600});
  ui.imageEvent("load");
  ui.find('[data-photo-zoom="in"]').click();
  assert.equal(ui.find(".cctv-photo-zoom-value").textContent,"125%");
  document.dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true,cancelable:true}));
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 2 / 2");
  assert.equal(ui.find(".cctv-photo-zoom-value").textContent,"100%");
  assert.equal(ui.find(".cctv-photo-stage").classList.contains("is-zoomed"),false);
});

for(const native of [false,true]){
  test(`${native ? "native" : "fallback"} 모달은 Esc·cancel 후 포커스를 돌리고 재열기·정리를 지원한다`,t => {
    const ui = setup(t,{native});
    const mapFocus = ui.find("#map-focus");
    for(const method of ["escape","cancel"]){
      mapFocus.focus(); ui.open();
      assert.equal(document.activeElement,ui.find(".cctv-photo-info-toggle"));
      assert.equal(ui.find(".cctv-photo-close"),null);
      if(method === "escape") document.dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true}));
      else ui.find("dialog").dispatchEvent(new ui.w.Event("cancel",{cancelable:true}));
      assert.equal(ui.find("dialog").open,false);
      assert.equal(document.activeElement,mapFocus);
      assert.equal(ui.find(".cctv-photo-backdrop").hidden,true);
    }
    ui.open();
    ui.viewer.destroy();
    assert.equal(ui.find("dialog"),null);
    assert.equal(ui.find(".cctv-photo-backdrop"),null);
    assert.equal(ui.open(),false);
  });
}

test("GitHub Pages 하위 경로에서 공개용 사본을 바로 표시하고 파일 선택을 요구하지 않는다",t => {
  const ui = setup(t,{url:"https://example.github.io/fire-lane/dev/demo.html"});
  assert.equal(ui.open(),true);
  assert.equal(ui.find(".cctv-photo-image").src,"https://example.github.io/fire-lane/dev/assets/demo/cctv/north.jpg");
  ui.imageEvent("load");
  assert.equal(ui.find(".cctv-photo-image").hidden,false);
  assert.doesNotMatch(ui.find("dialog").textContent,/로컬|폴더|파일 선택/);
  assert.equal(ui.find("input"),null);
});

test("localhost에서도 외부·data URL은 사진 주소로 사용하지 않는다",t => {
  for(const url of ["https://example.com/photo.jpg","data:image/png;base64,AA==","//127.0.0.1:9000/other.jpg"]){
    const ui = setup(t,{records:[{...groups[0],photos:[{...groups[0].photos[0],url}]}]});
    ui.open();
    assert.equal(ui.find(".cctv-photo-image"),null);
    assert.equal(ui.find(".cctv-photo-message").textContent,"사진을 불러오지 못했습니다.");
    ui.viewer.destroy();
  }
});

test("IPv4·IPv6 루프백에서도 같은 origin 사진을 즉시 연다",t => {
  for(const url of ["http://127.0.0.1:8000/demo.html","http://[::1]:8000/demo.html"]){
    const ui = setup(t,{url});
    ui.open();
    assert.ok(ui.find(".cctv-photo-image"));
    assert.equal(new URL(ui.find(".cctv-photo-image").src).origin,new URL(url).origin);
    ui.viewer.destroy();
  }
});


// 사진 요소 전체가 아닌 실제 object-fit 사진과 검은 여백을 구분해 클릭한다.
function blankClickFixture(ui){
  const stage = ui.find(".cctv-photo-stage"), dialog = ui.find("dialog");
  stage.getBoundingClientRect = () => ({left:100,top:100,right:900,bottom:700,width:800,height:600});
  dialog.getBoundingClientRect = () => ({left:80,top:50,right:920,bottom:750,width:840,height:700});
  Object.defineProperties(ui.find(".cctv-photo-image"),{naturalWidth:{value:400},naturalHeight:{value:600}});
  ui.imageEvent("load");
  function pointer(type,x,y,target=stage){
    const event = new ui.w.Event(type,{bubbles:true,cancelable:true});
    Object.defineProperties(event,{pointerId:{value:1},button:{value:0},isPrimary:{value:true},
      clientX:{value:x},clientY:{value:y}});
    target.dispatchEvent(event);
  }
  function click(x,y,target=stage){
    target.dispatchEvent(new ui.w.MouseEvent("click",{bubbles:true,cancelable:true,button:0,clientX:x,clientY:y}));
  }
  function tap(x,y,target=stage){
    pointer("pointerdown",x,y,target); pointer("pointerup",x,y,target); click(x,y,target);
  }
  return {stage,dialog,pointer,click,tap};
}

for(const native of [false,true]){
  test((native ? "native" : "fallback")+" 여백 화살표는 창과 정보를 유지하며 방향키·기존 버튼과 한 장씩 이동한다",t=>{
    const records=[{...groups[0],photos:[...groups[0].photos,
      {filename:"west.jpg",label:"서쪽",url:"./assets/demo/cctv/west.jpg"}]}];
    const ui=setup(t,{native,records});ui.open();
    const box=blankClickFixture(ui);
    const previous=ui.find('[data-photo-step="-1"]'),next=ui.find('[data-photo-step="1"]');
    assert.ok(previous&&next,"사진 영역에 좌우 화살표가 있다");
    for(const [button,name,side] of [[previous,"이전 사진","previous"],[next,"다음 사진","next"]]){
      assert.equal(button.type,"button");
      assert.equal(button.getAttribute("aria-label"),name);
      assert.ok(button.classList.contains("cctv-photo-arrow"));
      assert.ok(button.classList.contains(`cctv-photo-arrow-${side}`));
      assert.equal(button.closest(".cctv-photo-stage"),box.stage);
      assert.equal(button.hidden,false);
    }
    const first=ui.find(".cctv-photo-image");
    assert.equal(previous.disabled,true);assert.equal(next.disabled,false);
    previous.click();
    assert.equal(ui.find(".cctv-photo-image"),first,"첫 장의 이전 화살표는 순환·재요청하지 않는다");
    ui.find(".cctv-photo-info-toggle").click();
    ui.find('[data-photo-zoom="in"]').click();
    assert.equal(ui.find(".cctv-photo-zoom-value").textContent,"125%");
    // SVG까지 클릭해도 버튼의 검은 여백을 모달 닫기 클릭으로 해석하지 않는다.
    box.tap(850,400,next.querySelector("svg")||next);
    assert.equal(box.dialog.open,true);
    assert.equal(ui.find(".cctv-photo-count").textContent,"사진 2 / 3","한 번 클릭으로 한 장만 이동한다");
    assert.match(ui.find(".cctv-photo-image").src,/south.jpg$/);
    assert.equal(ui.find(".cctv-photo-zoom-value").textContent,"100%");
    assert.equal(box.stage.classList.contains("is-zoomed"),false);
    assert.equal(ui.find(".cctv-photo-info").hidden,false);
    assert.equal(ui.find(".cctv-photo-direction").textContent,"촬영 방향: 남쪽");
    assert.equal(previous.disabled,false);assert.equal(next.disabled,false);
    next.dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true,cancelable:true}));
    assert.equal(ui.find(".cctv-photo-count").textContent,"사진 3 / 3");
    assert.equal(next.disabled,true);
    assert.equal(ui.find('[data-photo-action="next"]').disabled,true);
    const last=ui.find(".cctv-photo-image");
    next.click();
    document.dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true,cancelable:true}));
    assert.equal(ui.find(".cctv-photo-image"),last,"마지막 장에서 클릭·방향키가 첫 장으로 순환하지 않는다");
    ui.find('[data-photo-action="previous"]').click();
    assert.equal(ui.find(".cctv-photo-count").textContent,"사진 2 / 3");
    assert.equal(next.disabled,false,"기존 footer 버튼도 여백 화살표 상태를 갱신한다");
    box.tap(150,400,previous.querySelector("svg")||previous);
    assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 3");
    assert.equal(previous.disabled,true);
    assert.equal(box.dialog.open,true);
    assert.equal(ui.find(".cctv-photo-info").hidden,false);
    assert.match(ui.find(".cctv-photo-info").textContent,/촬영 방향: 북쪽/);
  });
}

test("사진이 한 장이거나 없는 지점에서는 여백 화살표를 숨기고 여러 장 지점에서 복구한다",t=>{
  const singleSite="CCTV-33333333333333333333333333333333";
  const records=[...groups,{...groups[0],siteId:singleSite,photos:[groups[0].photos[0]]}];
  const ui=setup(t,{records});
  for(const siteId of [singleSite,siteB]){
    ui.open(siteId);
    const arrows=[ui.find('[data-photo-step="-1"]'),ui.find('[data-photo-step="1"]')];
    assert.ok(arrows.every(button=>button?.hidden),"사진이 두 장 미만이면 이동 화살표가 숨겨진다");
    assert.equal(ui.find("dialog").open,true);
  }
  ui.open(siteA);
  assert.equal(ui.find('[data-photo-step="-1"]').hidden,false);
  assert.equal(ui.find('[data-photo-step="1"]').hidden,false);
  assert.equal(ui.find('[data-photo-step="-1"]').disabled,true);
  assert.equal(ui.find('[data-photo-step="1"]').disabled,false);
  ui.find('[data-photo-step="1"]').click();
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 2 / 2");
});

for(const native of [false,true]){
  test((native ? "native" : "fallback")+" 사진 안·확대 버튼은 유지하고 검은 여백 클릭만 닫는다",t=>{
    const ui=setup(t,{native}), focus=ui.find("#map-focus");
    focus.focus(); ui.open();
    const box=blankClickFixture(ui);
    const toggle=ui.find(".cctv-photo-info-toggle"), icon=toggle.querySelector("svg");
    box.tap(125,125,icon);
    assert.equal(box.dialog.open,true,"사진 왼쪽 위 아이콘 클릭은 여백 닫기로 처리하지 않는다");
    assert.equal(ui.find(".cctv-photo-info").hidden,false);
    assert.equal(toggle.querySelector("svg"),icon);
    box.tap(125,125,icon);
    assert.equal(box.dialog.open,true);
    assert.equal(ui.find(".cctv-photo-info").hidden,true);
    box.tap(500,400);
    assert.equal(box.dialog.open,true,"실제 사진 클릭은 닫지 않는다");
    box.tap(500,650,ui.find('[data-photo-zoom="in"]'));
    assert.equal(ui.find(".cctv-photo-zoom-value").textContent,"125%");
    box.tap(275,400);
    assert.equal(box.dialog.open,true,"확대해 사진이 된 영역은 닫지 않는다");
    box.tap(150,400);
    assert.equal(box.dialog.open,false,"확대 후에도 남은 검은 여백은 닫힌다");
    assert.equal(document.activeElement,focus);
  });
  test((native ? "native" : "fallback")+" 창 내부 패딩은 유지하고 창 밖 배경 클릭으로 닫는다",t=>{
    const ui=setup(t,{native}); ui.open();
    const box=blankClickFixture(ui);
    box.tap(90,90,box.dialog);
    assert.equal(box.dialog.open,true);
    box.tap(20,20,native ? box.dialog : ui.find(".cctv-photo-backdrop"));
    assert.equal(box.dialog.open,false);
  });
}

test("사진·검은 여백에서 시작한 드래그와 취소된 포인터는 사진창을 닫지 않는다",t=>{
  const ui=setup(t); ui.open();
  const box=blankClickFixture(ui);
  ui.find('[data-photo-zoom="in"]').click();
  for(const startX of [500,150]){
    box.pointer("pointerdown",startX,400);
    box.pointer("pointermove",200,500);
    box.pointer("pointermove",startX,400);
    box.pointer("pointerup",startX,400);
    box.click(startX,400);
    assert.equal(box.dialog.open,true,"왕복 드래그도 클릭으로 처리하지 않는다");
  }
  box.pointer("pointerdown",150,400);
  box.pointer("pointercancel",150,400);
  box.click(150,400);
  assert.equal(box.dialog.open,true);
  box.tap(150,400);
  assert.equal(box.dialog.open,false,"드래그·취소 뒤 새 여백 클릭은 정상 동작한다");
});

test("fallback에서 정보 아이콘이 첫 포커스이며 닫기 버튼 없이 Tab 순환을 유지한다",t=>{
  const ui=setup(t),mapFocus=ui.find("#map-focus");
  mapFocus.focus();ui.open();
  blankClickFixture(ui);
  const toggle=ui.find(".cctv-photo-info-toggle");
  const controls=[...ui.find("dialog").querySelectorAll("button:not([disabled]),select:not([disabled])")]
    .filter(control=>!control.closest("[hidden]"));
  assert.equal(controls[0],toggle);
  assert.equal(document.activeElement,toggle);
  const last=controls.at(-1);
  last.focus();
  const tab=new ui.w.KeyboardEvent("keydown",{key:"Tab",bubbles:true,cancelable:true});
  last.dispatchEvent(tab);
  assert.equal(tab.defaultPrevented,true);
  assert.equal(document.activeElement,toggle);
  const back=new ui.w.KeyboardEvent("keydown",{key:"Tab",shiftKey:true,bubbles:true,cancelable:true});
  toggle.dispatchEvent(back);
  assert.equal(back.defaultPrevented,true);
  assert.equal(document.activeElement,last);
  last.dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true}));
  assert.equal(ui.find("dialog").open,false);
  assert.equal(document.activeElement,mapFocus);
});
