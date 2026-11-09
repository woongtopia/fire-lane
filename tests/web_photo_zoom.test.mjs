/* 사진 확대는 합성 이미지 크기와 포인터로 검증하며 실제 공개용 사본을 바꾸지 않는다. */
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import test from "node:test";
import {createPhotoZoom} from "../web/js/ui/photo-zoom.js";

const {JSDOM} = createRequire(import.meta.url)("jsdom");

function setup(t,{observer=true}={}){
  const dom = new JSDOM(`<div id="stage"><div class="cctv-photo-zoom" role="group">
    <button id="out">−</button><output>100%</output><button id="in">+</button><button id="reset">맞춤</button>
  </div></div>`);
  const w = dom.window, doc = w.document, stage = doc.querySelector("#stage");
  const zoomIn = doc.querySelector("#in"), zoomOut = doc.querySelector("#out");
  const reset = doc.querySelector("#reset"), status = doc.querySelector("output");
  let box = {left:20,top:30,width:800,height:600}, resize, disconnected=false;
  stage.getBoundingClientRect = () => box;
  const captures = [], releases = [];
  stage.setPointerCapture = id => captures.push(id);
  stage.releasePointerCapture = id => releases.push(id);
  if(observer){
    w.ResizeObserver = class {
      constructor(callback){resize=callback;}
      observe(target){assert.equal(target,stage);}
      disconnect(){disconnected=true;}
    };
  }
  const zoom = createPhotoZoom({stage,zoomIn,zoomOut,reset,status});
  function makeImage({width=800,height=600,complete=false}={}){
    const img = doc.createElement("img");
    Object.defineProperties(img,{
      naturalWidth:{value:width,configurable:true},
      naturalHeight:{value:height,configurable:true},
      complete:{value:complete,configurable:true},
    });
    stage.prepend(img); zoom.setImage(img);
    return img;
  }
  function loaded(options){
    const img = makeImage(options); img.dispatchEvent(new w.Event("load")); return img;
  }
  function pointer(type,{id=1,x=420,y=330,target=stage,button=0,primary=true}={}){
    const event = new w.Event(type,{bubbles:true,cancelable:true});
    Object.defineProperties(event,{
      pointerId:{value:id},clientX:{value:x},clientY:{value:y},button:{value:button},isPrimary:{value:primary},
    });
    target.dispatchEvent(event); return event;
  }
  function wheel({target=stage,deltaY=-100,x=420,y=330}={}){
    const event = new w.WheelEvent("wheel",{deltaY,clientX:x,clientY:y,bubbles:true,cancelable:true});
    target.dispatchEvent(event); return event;
  }
  function measure(img){
    // CSSOM은 translate(x, 0px)를 translate(x)로 직렬화할 수 있다.
    const transform = img.style.transform;
    const match = /^translate\(([-.\d]+)px(?:,\s*([-.\d]+)px)?\) scale\(([-.\d]+)\)$/.exec(transform);
    assert.ok(match, `사진 이동·확대 형식을 확인할 수 없습니다: ${transform}`);
    const [,x,y="0",scale] = match;
    return {x:Number(x),y:Number(y),scale:Number(scale)};
  }
  function resizeTo(width,height){
    box={...box,width,height};
    if(observer) resize(); else w.dispatchEvent(new w.Event("resize"));
  }
  t.after(()=>{zoom.destroy();w.close();});
  return {w,doc,stage,zoom,zoomIn,zoomOut,reset,status,makeImage,loaded,pointer,wheel,measure,resizeTo,
    captures,releases,get disconnected(){return disconnected;}};
}

test("사진 로드 전에는 비활성화하고 로드 후 100~400%에서 확대·축소·맞춤한다",t=>{
  const ui=setup(t), img=ui.makeImage();
  for(const control of [ui.zoomIn,ui.zoomOut,ui.reset]){
    assert.equal(control.disabled,true);
    assert.equal(control.getAttribute("aria-disabled"),"true");
  }
  ui.zoomIn.click(); assert.equal(ui.status.textContent,"100%");
  img.dispatchEvent(new ui.w.Event("load"));
  assert.equal(ui.zoomIn.disabled,false);
  assert.equal(img.draggable,false);
  assert.equal(ui.zoomOut.disabled,true);
  ui.zoomIn.click(); assert.equal(ui.status.textContent,"125%");
  assert.equal(ui.stage.classList.contains("is-zoomed"),true);
  for(let i=0;i<20;i++) ui.zoomIn.click();
  assert.equal(ui.status.textContent,"400%");
  assert.equal(ui.zoomIn.disabled,true);
  ui.zoomOut.click(); assert.equal(ui.status.textContent,"375%");
  ui.reset.click();
  assert.deepEqual(ui.measure(img),{x:0,y:0,scale:1});
  assert.equal(ui.status.textContent,"100%");
  assert.equal(ui.reset.disabled,true);
  assert.equal(ui.stage.classList.contains("is-zoomed"),false);
});

test("휠은 마우스 아래 사진 지점을 유지하고 툴바에서는 사진·뒤쪽 지도를 움직이지 않는다",t=>{
  const ui=setup(t), img=ui.loaded();
  let propagated=0;
  ui.doc.body.addEventListener("wheel",()=>propagated++);
  const event=ui.wheel({x:520,y:380});
  assert.equal(event.defaultPrevented,true);
  assert.deepEqual(ui.measure(img),{x:-25,y:-12.5,scale:1.25});
  ui.wheel({deltaY:100,x:520,y:380});
  assert.deepEqual(ui.measure(img),{x:0,y:0,scale:1});
  ui.wheel({target:ui.zoomIn}); ui.wheel({target:ui.status});
  assert.equal(ui.status.textContent,"100%");
  assert.equal(propagated,0);
});

test("확대한 세로 사진만 드래그하고 원본 비율의 이동 범위를 벗어나지 않는다",t=>{
  const ui=setup(t), img=ui.loaded({width:400,height:800});
  ui.pointer("pointerdown");
  assert.deepEqual(ui.captures,[]);
  for(let i=0;i<4;i++) ui.zoomIn.click();
  ui.pointer("pointerdown",{target:ui.zoomIn});
  ui.pointer("pointerdown",{primary:false});
  ui.pointer("pointerdown",{button:2});
  assert.deepEqual(ui.captures,[]);
  ui.pointer("pointerdown",{id:7});
  assert.deepEqual(ui.captures,[7]);
  assert.equal(ui.stage.classList.contains("is-dragging"),true);
  ui.pointer("pointermove",{id:8,x:500,y:500});
  assert.deepEqual(ui.measure(img),{x:0,y:0,scale:2});
  ui.pointer("pointermove",{id:7,x:5000,y:5000});
  assert.deepEqual(ui.measure(img),{x:0,y:300,scale:2});
  ui.pointer("pointermove",{id:7,x:-5000,y:-5000});
  assert.deepEqual(ui.measure(img),{x:0,y:-300,scale:2});
  ui.pointer("pointerup",{id:7});
  assert.deepEqual(ui.releases,[7]);
  assert.equal(ui.stage.classList.contains("is-dragging"),false);
});

for(const eventName of ["pointercancel","lostpointercapture"]){
  test(`${eventName}는 드래그를 중단한다`,t=>{
    const ui=setup(t), img=ui.loaded();
    ui.zoomIn.click(); ui.pointer("pointerdown"); ui.pointer(eventName);
    ui.pointer("pointermove",{x:520,y:380});
    assert.deepEqual(ui.measure(img),{x:0,y:0,scale:1.25});
    assert.equal(ui.stage.classList.contains("is-dragging"),false);
  });
}

for(const observer of [true,false]){
  test(`${observer ? "ResizeObserver" : "창 resize 대체"}는 사진 영역 크기가 바뀌면 이동 경계를 다시 계산한다`,t=>{
    const ui=setup(t,{observer}), img=ui.loaded({width:400,height:800});
    for(let i=0;i<12;i++) ui.zoomIn.click();
    ui.pointer("pointerdown"); ui.pointer("pointermove",{x:5000,y:5000}); ui.pointer("pointerup");
    assert.deepEqual(ui.measure(img),{x:200,y:900,scale:4});
    ui.resizeTo(1200,300);
    assert.deepEqual(ui.measure(img),{x:0,y:450,scale:4});
    ui.zoom.destroy();
    if(observer) assert.equal(ui.disconnected,true);
  });
}

test("사진·지점 전환, 로드 실패, 정리 후에는 이전 확대와 이벤트를 남기지 않는다",t=>{
  const ui=setup(t), old=ui.loaded();
  ui.zoomIn.click(); ui.pointer("pointerdown");
  ui.zoom.setImage(null);
  assert.equal(ui.status.textContent,"100%");
  assert.equal(ui.stage.classList.contains("is-dragging"),false);
  assert.equal(ui.zoomIn.disabled,true);
  const next=ui.makeImage();
  old.dispatchEvent(new ui.w.Event("load"));
  assert.equal(ui.zoomIn.disabled,true,"이미 교체된 사진의 늦은 load는 무시한다");
  next.dispatchEvent(new ui.w.Event("load")); ui.zoomIn.click();
  next.dispatchEvent(new ui.w.Event("error"));
  assert.deepEqual(ui.measure(next),{x:0,y:0,scale:1});
  assert.equal(ui.zoomIn.disabled,true);
  ui.makeImage({complete:true});
  assert.equal(ui.zoomIn.disabled,false,"캐시된 사진은 바로 확대할 수 있다");
  ui.zoom.destroy();
  next.dispatchEvent(new ui.w.Event("load"));
  ui.zoomIn.disabled=false; ui.zoomIn.click();
  assert.equal(ui.wheel().defaultPrevented,false,"정리 뒤 휠 이벤트를 더 이상 가로채지 않는다");
  assert.equal(ui.status.textContent,"100%");
});

test("잘못된 자연 크기 또는 표시 크기가 0인 동안에는 이동이 안정적이다",t=>{
  const ui=setup(t), invalid=ui.loaded({width:0,height:0});
  assert.equal(ui.zoomIn.disabled,true);
  assert.deepEqual(ui.measure(invalid),{x:0,y:0,scale:1});
  const img=ui.loaded(); ui.resizeTo(0,0); ui.wheel({x:900,y:900});
  assert.deepEqual(ui.measure(img),{x:0,y:0,scale:1.25});
});

function photoPosition(stage){
  const value=name=>{
    const raw=stage.style.getPropertyValue(name);
    assert.match(raw,/^-?[\d.]+px$/,"사진 기준 위치는 stage 상대 px 값이다");
    return Number.parseFloat(raw);
  };
  return {left:value("--photo-left"),top:value("--photo-top")};
}

test("사진 왼쪽 위치 이동 아이콘의 기준 위치가 세로 사진 확대·이동·크기 변경·맞춤을 따른다",t=>{
  const ui=setup(t);
  ui.loaded({width:400,height:800});
  assert.deepEqual(photoPosition(ui.stage),{left:250,top:0},"800×600 안의 300×600 사진");
  for(let i=0;i<8;i++) ui.zoomIn.click();
  assert.deepEqual(photoPosition(ui.stage),{left:-50,top:-600},"3배 사진의 잘린 가장자리도 실제 좌표로 전달한다");
  ui.pointer("pointerdown");
  ui.pointer("pointermove",{x:450,y:430});
  ui.pointer("pointerup");
  assert.deepEqual(photoPosition(ui.stage),{left:-20,top:-500},"좌우·상하 이동을 모두 반영한다");
  ui.resizeTo(1200,300);
  assert.deepEqual(photoPosition(ui.stage),{left:375,top:-200},"새 contain 비율과 이동 제한을 적용한다");
  ui.reset.click();
  assert.deepEqual(photoPosition(ui.stage),{left:525,top:0});
});

test("다른 비율의 사진을 열면 이전 확대 위치 대신 새 사진의 실제 왼쪽·위쪽을 사용한다",t=>{
  const ui=setup(t);
  ui.loaded({width:400,height:800});ui.zoomIn.click();
  assert.deepEqual(photoPosition(ui.stage),{left:212.5,top:-75});
  ui.loaded({width:1600,height:800});
  assert.deepEqual(photoPosition(ui.stage),{left:0,top:100},"가로 사진의 위아래 여백을 반영한다");
  ui.zoomIn.click();
  assert.deepEqual(photoPosition(ui.stage),{left:-100,top:50});
  ui.makeImage({width:800,height:800,complete:true});
  assert.deepEqual(photoPosition(ui.stage),{left:100,top:0},"캐시된 정사각 사진도 즉시 새 기준 위치를 쓴다");
});
