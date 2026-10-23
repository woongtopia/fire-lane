import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import vm from "node:vm";

globalThis.CONFIG=vm.runInNewContext(readFileSync(new URL("../web/config.js",import.meta.url),"utf8")+"\nCONFIG;");
const {createCctvAnalysisMap,CCTV_ANALYSIS_ROAD_LAYERS}=await import("../web/js/ui/cctv-analysis-map.js");

function setup(){
  const features=["road-a","road-b"].map(seg_uid=>({type:"Feature",properties:{seg_uid,width_min_m:4},
    geometry:{type:"LineString",coordinates:[[126.92,35.15],[126.921,35.151]]}}));
  const original={id:"seg-l",filter:["!=",["get","verdict"],"unknown"],paint:{"line-color":"red"}};
  const layers=[original,{id:"cctv-photo-road-line",filter:["==",["get","seg_uid"],"road-b"]},
    {id:"m-cctv-sign"},{id:"od-pin"}];
  const handlers=new Map(),canvas={style:{cursor:"grab"}},keyTarget=new EventTarget();
  let hits=[],odPicking=false,cancels=0;
  const picks=[],queries=[],od={from:{c:[126.92,35.15]},to:{c:[126.921,35.151]}};
  const map={
    getStyle:()=>({layers}),getLayer:id=>layers.find(layer=>layer.id===id),getCanvas:()=>canvas,
    addLayer(layer,before){layers.splice(layers.findIndex(item=>item.id===before),0,layer);},
    setFilter(id,value){this.getLayer(id).filter=value;},
    on(name,callback){handlers.set(name,callback);},off(name,callback){if(handlers.get(name)===callback) handlers.delete(name);},
    queryRenderedFeatures(box,options){queries.push({box,options});return hits;},
  };
  let binding;
  binding=createCctvAnalysisMap({map,getFeatures:()=>features,isOdPicking:()=>odPicking,keyTarget,
    onRoadPick:id=>{picks.push(id);return true;},onPickCancel:()=>{cancels++;}});
  return {binding,map,layers,features,original,canvas,keyTarget,picks,queries,handlers,od,
    get cancels(){return cancels;},setOdPicking:value=>{odPicking=value;},setHits:value=>{hits=value;},
    emit:(name,value={point:{x:100,y:120}})=>handlers.get(name)?.(value)};
}

test("CCTV 대상 도로 외곽과 주변 후보는 원래 판정·사진 강조·형상을 보존한다",()=>{
  const rig=setup(),original=structuredClone(rig.original),data=structuredClone(rig.features);
  rig.binding.selectionChanged({roadId:"road-a",candidateRoadIds:["road-a","road-b","missing","road-b"]});
  const [candidate,halo,line]=CCTV_ANALYSIS_ROAD_LAYERS.map(id=>rig.map.getLayer(id));
  assert.deepEqual(candidate.filter,["in",["get","seg_uid"],["literal",["road-b"]]]);
  for(const layer of [halo,line]){
    assert.equal(layer.source,"seg");assert.deepEqual(layer.filter,["==",["get","seg_uid"],"road-a"]);
    assert.ok(layer.paint["line-gap-width"],"원래 판정색 중앙을 채우지 않는 외곽선이다");
    assert.ok(rig.layers.indexOf(layer)<rig.layers.findIndex(item=>item.id==="m-cctv-sign"));
  }
  assert.deepEqual(rig.original,original);assert.deepEqual(rig.features,data);
  assert.deepEqual(rig.map.getLayer("cctv-photo-road-line").filter,["==",["get","seg_uid"],"road-b"]);
  rig.binding.selectionChanged();
  for(const id of CCTV_ANALYSIS_ROAD_LAYERS) assert.deepEqual(rig.map.getLayer(id).filter,["==",["get","seg_uid"],""]);
  rig.binding.destroy();
});

test("지도 도로 선택은 명시한 모드에서 실제 도로만 연결하고 출발·도착은 유지한다",()=>{
  const rig=setup(),od=structuredClone(rig.od);
  rig.setHits([{properties:{seg_uid:"missing"}},...rig.features]);
  rig.emit("click");assert.deepEqual(rig.picks,[]);
  rig.binding.setPicking(true);assert.equal(rig.canvas.style.cursor,"crosshair");
  rig.emit("click");assert.deepEqual(rig.picks,["road-a"]);
  assert.equal(rig.binding.isPicking(),false);assert.equal(rig.canvas.style.cursor,"grab");
  assert.deepEqual(rig.queries[0].options,{layers:["seg-l"]});assert.deepEqual(rig.od,od);
  rig.binding.destroy();
});

test("도로 밖 클릭은 선택하지 않으며 Escape와 종료는 선택 모드와 구독을 정리한다",()=>{
  const rig=setup();rig.binding.setPicking(true);rig.emit("click");
  assert.equal(rig.binding.isPicking(),true);assert.deepEqual(rig.picks,[]);
  const escape=new Event("keydown",{cancelable:true});Object.defineProperty(escape,"key",{value:"Escape"});
  rig.keyTarget.dispatchEvent(escape);
  assert.equal(rig.binding.isPicking(),false);assert.equal(rig.cancels,1);assert.equal(escape.defaultPrevented,true);
  rig.binding.setPicking(true);rig.binding.destroy();
  assert.equal(rig.canvas.style.cursor,"grab");assert.equal(rig.handlers.size,0);
  rig.binding.setPicking(true);rig.keyTarget.dispatchEvent(escape);assert.equal(rig.cancels,1);
});

test("출발·도착 지정 클릭은 CCTV 도로 연결로 중복 사용하지 않는다",()=>{
  const rig=setup();rig.setHits(rig.features);rig.binding.setPicking(true);
  rig.setOdPicking(true);rig.emit("mousedown");
  // The existing OD click handler consumes its picking flag before this handler.
  rig.setOdPicking(false);rig.emit("click");
  assert.deepEqual(rig.picks,[]);assert.equal(rig.binding.isPicking(),false);assert.equal(rig.cancels,1);
  rig.setOdPicking(true);rig.binding.setPicking(true);
  assert.equal(rig.binding.isPicking(),false);assert.equal(rig.cancels,2);
  rig.binding.destroy();
});
