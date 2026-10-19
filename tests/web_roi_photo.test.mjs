import assert from "node:assert/strict";
import test from "node:test";
import {createRequire} from "node:module";
import {createLocalPhotoLoader, initRoiPhoto, measurePhotoLine, undoMeasurementPoint} from "../web/js/ui/roi-photo.js";

const horizontal = [{x:10,y:20},{x:210,y:20},{x:30,y:20},{x:130,y:20}];
test("a reference width and continuous corridor are required before a metre estimate",() => {
  const pixels = measurePhotoLine(horizontal,null,true);
  assert.equal(pixels.status,"scale_required");
  assert.equal(pixels.ratio,0.5);
  assert.equal(pixels.width_m,null);
  const unconfirmed = measurePhotoLine(horizontal,4,false);
  assert.equal(unconfirmed.status,"confirm_continuity");
  assert.equal(unconfirmed.width_m,null);
  const estimated = measurePhotoLine(horizontal,4,true);
  assert.equal(estimated.width_m,2);
  assert.equal(estimated.color,null);
});
test("a tilted same-line corridor uses projection and is invariant to pixel scale",() => {
  const points = [{x:0,y:0},{x:100,y:100},{x:20,y:20},{x:80,y:80}];
  const one = measurePhotoLine(points,5,true);
  const scaled = measurePhotoLine(points.map(p => ({x:p.x*3+50,y:p.y*3+10})),5,true);
  assert.ok(Math.abs(one.width_m-3)<1e-12);
  assert.ok(Math.abs(scaled.width_m-one.width_m)<1e-12);
});
test("out-of-road, reversed, off-line and degenerate points never produce metres or a verdict",() => {
  const bad = [
    [{x:10,y:20},{x:210,y:20},{x:0,y:20},{x:130,y:20}],
    [{x:10,y:20},{x:210,y:20},{x:30,y:20},{x:220,y:20}],
    [{x:10,y:20},{x:210,y:20},{x:130,y:20},{x:30,y:20}],
    [{x:10,y:20},{x:210,y:20},{x:30,y:35},{x:130,y:20}],
    [{x:10,y:20},{x:10,y:20},{x:10,y:20},{x:10,y:20}],
    [{x:210,y:20},{x:10,y:20},{x:130,y:20},{x:30,y:20}],
    horizontal.map((p,i) => i===0 ? {x:NaN,y:20}:p),
  ];
  for(const points of bad){
    const result = measurePhotoLine(points,4,true);
    assert.equal(result.status,"invalid");
    assert.equal(result.width_m,null);
    assert.equal(result.color,null);
  }
});
test("partial selections and absent or invalid scales do not turn into zero metres",() => {
  for(let count=0;count<4;count++){
    const result = measurePhotoLine(horizontal.slice(0,count),4,true);
    assert.equal(result.status,"incomplete");
    assert.equal(result.width_m,null);
  }
  for(const scale of [0,-1,Infinity,NaN,"4"]){
    const result=measurePhotoLine(horizontal,scale,true);
    assert.equal(result.status,"invalid");
    assert.equal(result.width_m,null);
  }
  assert.equal(measurePhotoLine(horizontal,"",true).status,"scale_required");
});
test("a replaced photo cannot publish late dimensions and its blob is revoked",async () => {
  const waits=[],published=[],revoked=[];
  const loader=createLocalPhotoLoader({
    createURL:file=>"blob:"+file.name,
    revokeURL:url=>revoked.push(url),
    decode:()=>new Promise(resolve=>waits.push(resolve)),
    publish:x=>published.push(x),reject:error=>{throw error;},
  });
  const first=loader.load({name:"first.png",type:"image/png"});
  const second=loader.load({name:"second.png",type:"image/png"});
  waits[1]({width:640,height:480}); await second;
  waits[0]({width:100,height:100}); await first;
  assert.deepEqual(published.map(x=>x.name),["second.png"]);
  assert.deepEqual(revoked,["blob:first.png"]);
  loader.clear();
  assert.deepEqual(revoked,["blob:first.png","blob:second.png"]);
});
test("clear invalidates a decode, rejects unsupported media and releases failed photos",async () => {
  let finish;
  const errors=[],published=[],revoked=[];
  const loader=createLocalPhotoLoader({
    createURL:()=>"blob:photo",revokeURL:url=>revoked.push(url),
    decode:()=>new Promise(resolve=>{finish=resolve;}),
    publish:x=>published.push(x),reject:e=>errors.push(e.message),
  });
  const pending=loader.load({name:"sample.webp",type:"image/webp"});
  loader.clear();finish({width:100,height:100});await pending;
  assert.equal(published.length,0);
  await loader.load({name:"remote.svg",type:"image/svg+xml"});
  assert.match(errors[0],/JPG/);
  const bad=loader.load({name:"bad.png",type:"image/png"});
  finish({width:0,height:480});await bad;
  assert.equal(published.length,0);
  assert.match(errors[1],/크기/);
  assert.equal(revoked.length,2);
});

test("undoing a road endpoint invalidates the scale before a new line can reuse it",() => {
  let state = {points:horizontal,referenceWidth:4};
  state = undoMeasurementPoint(state.points,state.referenceWidth);
  assert.equal(state.points.length,3);
  assert.equal(state.referenceWidth,4);
  state = undoMeasurementPoint(state.points,state.referenceWidth);
  assert.equal(state.points.length,2);
  assert.equal(state.referenceWidth,4);
  state = undoMeasurementPoint(state.points,state.referenceWidth);
  assert.equal(state.points.length,1);
  assert.equal(state.referenceWidth,null);
  const replacement = [...state.points,{x:410,y:20},{x:50,y:20},{x:250,y:20}];
  const measured = measurePhotoLine(replacement,state.referenceWidth,true);
  assert.equal(measured.status,"scale_required");
  assert.equal(measured.width_m,null);
  assert.equal(horizontal.length,4);
  assert.equal(undoMeasurementPoint(state.points,5).referenceWidth,null);
});
test("road choices expose real names and numeric lengths while keeping join keys internal",async t => {
  const {JSDOM} = createRequire(import.meta.url)("jsdom");
  const {S} = await import("../web/js/state.js");
  const dom = new JSDOM("<!doctype html><body></body>",{
    url:"http://localhost/?roi-photo=1&road=INTERNAL-ROAD-A",
  });
  const previousWindow = globalThis.window, previousDocument = globalThis.document, previousMap = S.map;
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  const sources = new Map(); let joined = null;
  S.map = {
    addSource:id => sources.set(id,{setData:data => {joined=data;}}),
    getSource:id => sources.get(id),addLayer:()=>{},fitBounds:()=>{},
  };
  t.after(() => {
    dom.window.close(); S.map=previousMap;
    if(previousWindow === undefined) delete globalThis.window; else globalThis.window=previousWindow;
    if(previousDocument === undefined) delete globalThis.document; else globalThis.document=previousDocument;
  });
  const feature = properties => ({type:"Feature",properties,
    geometry:{type:"LineString",coordinates:[[126.9,35.1],[126.9001,35.1001]]}});
  const roads = {type:"FeatureCollection",features:[
    feature({seg_uid:"INTERNAL-ROAD-A",seg_label:"가공 주소범위 A",road_name:"검증길",length_m:31.8}),
    feature({seg_uid:"INTERNAL-ROAD-B",seg_label:"가공 주소범위 B",road_name:"다른길",length_m:"99"}),
    feature({seg_uid:"INTERNAL-ROAD-C",seg_label:"가공 주소범위 C",length_m:NaN}),
  ]};
  initRoiPhoto(roads);
  const panel = dom.window.document.querySelector("#roi-photo-panel");
  const select = panel.querySelector("#roi-photo-road");
  assert.deepEqual([...select.options].map(o=>o.textContent),[
    "검증길 · 약 32 m 구간","다른길","이름 없는 도로",
  ]);
  assert.equal(select.value,"INTERNAL-ROAD-A");
  assert.equal(joined.features[0].properties.road_id,select.value);
  assert.equal(panel.querySelector("#roi-photo-road-id"),null);
  assert.doesNotMatch(panel.textContent,/INTERNAL-ROAD|가공 주소범위|NaN|Infinity/);
  select.value="INTERNAL-ROAD-B";
  select.dispatchEvent(new dom.window.Event("change"));
  assert.equal(joined.features[0].properties.road_id,"INTERNAL-ROAD-B");
  assert.doesNotMatch(panel.textContent,/INTERNAL-ROAD|가공 주소범위|99 m/);
  // X 닫기: 창·모드·주소·지도 강조를 거두고 다시 읽지 않는다.
  assert.equal(dom.window.document.body.classList.contains("roi-photo-mode"),true);
  panel.querySelector("#roi-photo-close").click();
  assert.equal(dom.window.document.querySelector("#roi-photo-panel"),null,"창을 없앤다");
  assert.equal(dom.window.document.body.classList.contains("roi-photo-mode"),false,"기본 지도 패널을 되살린다");
  assert.deepEqual(joined,{type:"FeatureCollection",features:[]},"지도 위 후보 도로 강조를 비운다");
  assert.equal(dom.window.location.search,"","새로고침해도 창이 다시 열리지 않도록 주소를 정리한다");
});