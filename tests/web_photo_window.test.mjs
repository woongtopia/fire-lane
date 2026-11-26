/* CCTV 사진창을 별도 브라우저 창에 띄우는 호스트(photo-window.js)와 사진창의 연결을 합성 DOM 으로 확인한다.
   새 창은 JSDOM 창을 돌려주는 openWindow 스텁이다. node --test tests/web_photo_window.test.mjs */
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import test from "node:test";
import {createCctvPhotoViewer} from "../web/js/ui/cctv-photos.js";
import {createPhotoWindow,photoWindowFeatures,sameWindowFeatures,activatedWindow,registerAuxiliaryWindow,unregisterAuxiliaryWindow} from "../web/js/ui/photo-window.js";

const {JSDOM} = createRequire(import.meta.url)("jsdom");
const groups = [{siteId:"site-a",label:"합성 A 지점",address:"합성 주소 1",coordinates:[126.9,35.1],
  photos:[{url:"./a-north.jpg",label:"북쪽"},{url:"./a-south.jpg",label:"남쪽"}]}];
const context = {spec:{id:"m-cctv"},properties:{cctv_site_id:"site-a"}};

function windowFactory(){
  let current = null, blocked = false;
  const windows = [];
  return {
    windows,
    get current(){return current;},
    set blocked(value){blocked = value;},
    open(){
      if(blocked) return null;
      if(current && !current.closed) return current;
      const w = new JSDOM("",{url:"https://example.test/cctv-photo"}).window;
      let closed = false;
      Object.defineProperty(w,"closed",{get:() => closed,configurable:true});
      w.close = () => { if(closed) return; closed = true; w.dispatchEvent(new w.Event("pagehide")); };
      w.focus = () => { w.focused = (w.focused || 0)+1; };
      current = w; windows.push(w);
      return w;
    },
  };
}

function setup(t,{windows=windowFactory()}={}){
  const dom = new JSDOM('<!doctype html><html data-theme="light"><head><link rel="stylesheet" href="./cctv-photos.css?v=BUILD"></head><body><button id="map-focus">지도</button></body></html>',
    {url:"https://example.test/index.html"});
  const previousDocument = globalThis.document;
  globalThis.document = dom.window.document;
  const closes = [];
  const photoWindow = createPhotoWindow({openWindow:windows.open,baseDocument:() => dom.window.document});
  const viewer = createCctvPhotoViewer({groups,photoWindow,onClose:group => closes.push(group.siteId)});
  viewer.init();
  // 정리 순서: 사진창을 먼저 지우고(본 화면 document 가 필요하다) 그 뒤 전역 document 를 되돌린다.
  t.after(() => {viewer.destroy();photoWindow.destroy();globalThis.document = previousDocument;});
  const dialog = () => dom.window.document.querySelector("dialog") ?? windows.current?.document.querySelector("dialog") ?? null;
  return {viewer,photoWindow,windows,dialog,closes,main:dom.window};
}

test("사진창을 열면 본 화면 스타일을 복사한 별도 창으로 dialog 를 옮기고 닫으면 창을 닫고 요소를 되돌린다",t => {
  const ui = setup(t);
  const dialog = ui.dialog();
  assert.equal(dialog.ownerDocument,ui.main.document,"만들 때는 본 화면 문서에 둔다");
  assert.equal(ui.viewer.open(context),true);
  const win = ui.windows.current;
  assert.ok(win && !win.closed,"사진을 열면 별도 창을 연다");
  assert.equal(dialog.ownerDocument,win.document,"dialog 요소를 새 창 문서로 옮긴다");
  assert.equal(dialog.open,true);
  assert.equal(ui.viewer.isHostedInWindow(),true);
  assert.equal(win.document.title,"CCTV 사진 · Fire-Lane");
  assert.equal(win.document.body.className,"cctv-photo-page");
  assert.equal(win.document.documentElement.dataset.theme,"light","본 화면의 테마를 따른다");
  assert.deepEqual([...win.document.querySelectorAll('link[rel="stylesheet"]')].map(link => link.getAttribute("href")),
    ["https://example.test/cctv-photos.css?v=BUILD"]);
  assert.equal(win.focused,1,"새 창을 앞으로 가져온다");
  assert.equal(win.document.querySelector(".cctv-photo-close").parentElement.lastElementChild,win.document.querySelector(".cctv-photo-close"),
    "닫기(✕)는 머리글 오른쪽 끝이다");
  // 같은 창에서 다른 사진으로 바꿔도 창을 다시 열지 않는다.
  ui.viewer.open(context,{preferredPhotoUrl:"./a-south.jpg"});
  assert.equal(ui.windows.windows.length,1);
  assert.equal(ui.viewer.getSelection().photo.url,"./a-south.jpg");
  ui.viewer.close();
  assert.equal(win.closed,true,"사진창을 닫으면 창도 닫는다");
  assert.equal(dialog.ownerDocument,ui.main.document,"요소는 본 화면 문서로 돌아온다");
  assert.equal(dialog.open,false);
  assert.deepEqual(ui.closes,["site-a"]);
  assert.equal(ui.viewer.isHostedInWindow(),false);
  // 다시 열면 새 창을 연다.
  ui.viewer.open(context);
  assert.equal(ui.windows.windows.length,2);
  assert.equal(dialog.ownerDocument,ui.windows.current.document);
});

test("사용자가 창을 닫으면 사진창을 닫은 것으로 처리하고 Esc 는 새 창 안에서도 닫는다",t => {
  const ui = setup(t);
  ui.viewer.open(context);
  const win = ui.windows.current, dialog = ui.dialog();
  const main=ui.main.document,adopt=main.adoptNode.bind(main);
  let imageOnRestore;
  main.adoptNode=node=>{
    imageOnRestore=node.querySelector(".cctv-photo-image");
    return adopt(node);
  };
  assert.ok(dialog.querySelector(".cctv-photo-image"));
  win.close();
  assert.equal(imageOnRestore,null,"원본 이미지를 제거한 뒤 본창에 돌려보내 임시 주소가 다시 로드되지 않는다");
  assert.equal(dialog.open,false);
  assert.equal(dialog.ownerDocument,ui.main.document);
  assert.deepEqual(ui.closes,["site-a"]);
  ui.viewer.open(context);
  const next = ui.windows.current;
  next.document.querySelector(".cctv-photo-info-toggle").focus();
  next.document.dispatchEvent(new next.KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true}));
  assert.equal(dialog.open,false,"새 창 문서의 Esc 로 닫는다");
  assert.equal(next.closed,true);
  assert.deepEqual(ui.closes,["site-a","site-a"]);
});

test("팝업을 열지 못하면 종전처럼 본 화면 안에 띄우고 본 화면이 끝나면 창을 닫는다",t => {
  const windows = windowFactory();
  windows.blocked = true;
  const ui = setup(t,{windows});
  ui.viewer.open(context);
  const dialog = ui.dialog();
  assert.equal(dialog.open,true);
  assert.equal(dialog.ownerDocument,ui.main.document,"본 화면 안에 띄운다");
  assert.equal(ui.viewer.isHostedInWindow(),false);
  ui.viewer.close();
  windows.blocked = false;
  ui.viewer.open(context);
  const win = windows.current;
  assert.equal(dialog.ownerDocument,win.document);
  ui.photoWindow.destroy();
  assert.equal(win.closed,true,"본 화면 종료 시 창을 닫는다");
  assert.equal(dialog.ownerDocument,ui.main.document);
});

test("창 크기는 화면 왼쪽 절반 가운데이며 사용자 조작이 살아 있는 보조 창에서 연다",() => {
  assert.equal(photoWindowFeatures(undefined),null);
  assert.match(photoWindowFeatures({availWidth:2560,availHeight:1400,availLeft:0,availTop:0}),/^popup=yes,width=820,height=820,left=230,top=290,/);
  assert.match(photoWindowFeatures({availWidth:1280,availHeight:720}),/width=576,height=648,left=32,top=36/);
  const main = {name:"main"}, idle = {closed:false,navigator:{userActivation:{isActive:false}}};
  const active = {closed:false,navigator:{userActivation:{isActive:true}}};
  const closed = {closed:true,navigator:{userActivation:{isActive:true}}};
  assert.equal(activatedWindow([idle,closed,active],main),active);
  assert.equal(activatedWindow([idle,closed],main),main);
  registerAuxiliaryWindow(active);
  assert.equal(activatedWindow(undefined,main),active,"등록한 보조 창(목록 창)을 본다");
  unregisterAuxiliaryWindow(active);
  assert.equal(activatedWindow(undefined,main),main);
});

test("별도 창에서는 빈 곳을 눌러 초점이 body 여도 ←/→ 키로 CCTV를 옮긴다",t => {
  const ui = setup(t);
  const steps = [];
  ui.viewer.setCameraNavigation(delta => steps.push(delta));
  ui.viewer.open(context);
  const win = ui.windows.current;
  win.document.body.focus?.();
  const event = new win.KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true,cancelable:true});
  win.document.body.dispatchEvent(event);
  assert.equal(event.defaultPrevented,true);
  assert.deepEqual(steps,[1]);
  win.document.body.dispatchEvent(new win.KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true,cancelable:true}));
  assert.deepEqual(steps,[1,-1]);
});

test("이미 열린 사진창에서 다른 CCTV를 열면 창을 앞으로 가져온다(focus 와 같은 이름 open 재호출)",t => {
  const ui = setup(t);
  assert.equal(ui.viewer.open(context),true);
  const win = ui.windows.current;
  assert.equal(win.focused,1);
  // 본 화면에서 다른 CCTV를 누른 상황: 조작이 살아 있는 보조 창이 같은 이름으로 open 을 다시 불러 그 창을 올린다.
  const opens = [];
  const aux = {closed:false,navigator:{userActivation:{isActive:true}},open(url,name){opens.push([url,name]);return win;}};
  registerAuxiliaryWindow(aux);
  t.after(() => unregisterAuxiliaryWindow(aux));
  ui.viewer.open(context,{preferredPhotoUrl:"./a-south.jpg"});
  assert.equal(ui.windows.windows.length,1,"창을 새로 열지 않는다");
  assert.deepEqual(opens,[["","firelane-cctv-photo"]],"빈 URL·같은 이름으로 open 을 불러 탐색 없이 앞으로 가져온다");
  assert.equal(win.focused,3,"focus 를 open 전후로 부른다");
  // open 이 다른 창을 돌려주면(이름 충돌) 그 창에는 손대지 않는다.
  unregisterAuxiliaryWindow(aux);
  const other = {focused:0,focus(){this.focused++;}};
  const stranger = {closed:false,navigator:{userActivation:{isActive:true}},open:() => other};
  registerAuxiliaryWindow(stranger);
  t.after(() => unregisterAuxiliaryWindow(stranger));
  ui.photoWindow.focus();
  assert.equal(other.focused,0);assert.equal(win.focused,4);
});

test("이미 열린 사진창에서 CCTV를 다시 누르면 같은 자리의 새 창으로 다시 띄우고 옛 창을 닫는다",t => {
  // 이름이 다르면 새 창을 여는 브라우저 동작을 흉내 낸다.
  const base = windowFactory(), calls = [];
  let named = null;
  const windows = {
    windows:base.windows,
    get current(){return named ?? base.current;},
    open(options){
      calls.push(options ?? null);
      if(!options?.name) return base.open();
      const w = new JSDOM("",{url:"https://example.test/cctv-photo"}).window;
      let closed = false;
      Object.defineProperty(w,"closed",{get:() => closed,configurable:true});
      w.close = () => { if(closed) return; closed = true; w.dispatchEvent(new w.Event("pagehide")); };
      w.focus = () => { w.focused = (w.focused || 0)+1; };
      named = w; base.windows.push(w);
      return w;
    },
  };
  const ui = setup(t,{windows});
  const steps = [];
  ui.viewer.setCameraNavigation(delta => steps.push(delta));
  assert.equal(ui.viewer.open(context),true);
  const first = base.current, dialog = first.document.querySelector("dialog");
  assert.equal(ui.viewer.open(context,{preferredPhotoUrl:"./a-south.jpg"}),true);
  const second = named;
  assert.ok(second && second !== first,"새 창을 연다");
  assert.equal(first.closed,true,"옛 창은 닫는다");
  assert.equal(calls[1].name,"firelane-cctv-photo-1");
  assert.match(calls[1].features,/^popup=yes,width=1024,height=768,left=0,top=0,/,"옛 창의 자리와 크기를 그대로 쓴다");
  assert.equal(dialog.ownerDocument,second.document,"사진창 요소를 새 창으로 옮긴다");
  assert.equal(dialog.open,true,"옛 창을 닫아도 사진창은 열린 채다");
  assert.equal(ui.closes.length,0,"닫힘으로 처리하지 않는다");
  assert.equal(ui.viewer.getSelection().photo.url,"./a-south.jpg");
  assert.equal(second.document.title,"CCTV 사진 · Fire-Lane");
  assert.equal(second.focused,1);
  // 키보드 연결도 새 창으로 옮긴다.
  second.document.body.dispatchEvent(new second.KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true,cancelable:true}));
  assert.deepEqual(steps,[1]);
  // 새 창을 닫으면 종전처럼 요소가 본 화면으로 돌아온다.
  ui.viewer.close();
  assert.equal(second.closed,true);
  assert.equal(dialog.ownerDocument,ui.main.document);
});

test("최소화되었거나 크기를 읽을 수 없는 창은 기본 자리로 다시 연다",() => {
  assert.equal(sameWindowFeatures({innerWidth:600,innerHeight:700,screenX:-32000,screenY:-32000}),null);
  assert.equal(sameWindowFeatures({innerWidth:0,innerHeight:0,screenX:10,screenY:10}),null);
  assert.equal(sameWindowFeatures(null),null);
  assert.equal(sameWindowFeatures({innerWidth:600.4,innerHeight:700,screenX:-1200,screenY:40}),
    "popup=yes,width=600,height=700,left=-1200,top=40,resizable=yes,scrollbars=yes");
});
