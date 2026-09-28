/* Integration of photo selection, verified segmentation and explicit road-candidate choice.
   Synthetic bytes, masks and road geometry only; the actual UI and calculation modules run. */
import assert from "node:assert/strict";
import test from "node:test";
import {createRequire} from "node:module";
import {createHash,webcrypto} from "node:crypto";
import {S} from "../web/js/state.js";
import {initRoiPhoto} from "../web/js/ui/roi-photo.js";
import {CITYSCAPES_CLASSES} from "../web/js/segmentation-preview.js";

const {JSDOM}=createRequire(import.meta.url)("jsdom");
const bytes=new TextEncoder().encode("synthetic photo for split-road line tests");
const sha256=createHash("sha256").update(bytes).digest("hex");
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const result=()=>({
  schema:"firelane.segmentation-preview.v1",source:{sha256,width:1000,height:600},
  model:{id:"nvidia/segformer-b0-finetuned-cityscapes-1024-1024",
    revision:"a8df754056355c08d3d8c9c4f5b5988e4bd2f676",
    weights_sha256:"1ed65f56d8c76fc7e11988ed5b7b4302e1c78706ea86583a54c1c9e07133c1d5",
    input_width:512,input_height:512,device:"cpu",weights_provenance:"synthetic fixture"},
  mask:{width:10,height:6,runs:Array.from({length:6},()=>[[0,3],[13,2],[0,3],[2,2]]).flat()},
  labels:CITYSCAPES_CLASSES.map(item=>item.name),inference_seconds:0.1,width_m:null,passability:null,
});
const road=(id,extra={})=>({type:"Feature",properties:{seg_uid:id,road_name:"시험 도로",width_min_m:4.29,...extra},
  geometry:{type:"LineString",coordinates:[[126.9,35.1],[126.9001,35.1001]]}});

function setup(t){
  const dom=new JSDOM("<!doctype html><body></body>",{url:"http://localhost/?roi-photo=1&road=first"});
  const w=dom.window,oldMap=S.map;
  const saved=new Map(["window","document","Image"].map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  const oldCreate=URL.createObjectURL,oldRevoke=URL.revokeObjectURL;
  const sources=new Map(),revoked=[];let urlCount=0;
  globalThis.window=w;globalThis.document=w.document;
  globalThis.Image=class {
    constructor(){this.naturalWidth=1000;this.naturalHeight=600;}
    set src(_url){queueMicrotask(()=>this.onload());}
  };
  Object.defineProperty(w,"crypto",{configurable:true,value:webcrypto});
  URL.createObjectURL=()=>"blob:line-test-"+(++urlCount);
  URL.revokeObjectURL=url=>revoked.push(url);
  w.HTMLCanvasElement.prototype.getContext=()=>({
    createImageData:(width,height)=>({data:new Uint8ClampedArray(width*height*4)}),
    putImageData:()=>{},
  });
  w.HTMLCanvasElement.prototype.toBlob=function(callback){
    queueMicrotask(()=>callback(new Blob(["synthetic mask"],{type:"image/png"})));
  };
  S.map={addSource:id=>sources.set(id,{setData:()=>{}}),getSource:id=>sources.get(id),
    addLayer:()=>{},fitBounds:()=>{}};
  initRoiPhoto({type:"FeatureCollection",features:[
    road("first",{width_verified:true}),road("second",{width_min_m:3.5}),
    road("width-missing",{width_min_m:undefined}),road("width-null",{width_min_m:null}),
    road("width-string",{width_min_m:"4.29"}),road("width-zero",{width_min_m:0}),
    road("width-negative",{width_min_m:-1}),road("width-infinite",{width_min_m:Infinity}),
  ]});
  const el=id=>w.document.querySelector("#roi-photo-"+id);
  const seg=id=>w.document.querySelector("#roi-seg-"+id);
  const waitFor=(predicate,message)=>new Promise((resolve,reject)=>{
    if(predicate()){resolve();return;}
    const observer=new w.MutationObserver(()=>{
      if(predicate()){clearTimeout(timer);observer.disconnect();resolve();}
    });
    const timer=setTimeout(()=>{observer.disconnect();reject(new Error(message));},3000);
    observer.observe(w.document.body,{subtree:true,childList:true,attributes:true,characterData:true});
  });
  const select=(id,value)=>{el(id).value=value;el(id).dispatchEvent(new w.Event("change"));};
  const input=(id,value)=>{el(id).value=value;el(id).dispatchEvent(new w.Event("input"));};
  const confirm=value=>{el("continuous").checked=value;el("continuous").dispatchEvent(new w.Event("change"));};
  const loadPhoto=async(name="synthetic.png")=>{
    const file={name,type:"image/png",size:bytes.byteLength,arrayBuffer:async()=>bytes.slice().buffer};
    Object.defineProperty(el("file"),"files",{configurable:true,value:[file]});
    el("file").dispatchEvent(new w.Event("change"));
    await waitFor(()=>!el("svg").hasAttribute("hidden"),"photo did not open");
  };
  const pickResult=(raw=result(),extra={})=>{
    const text=JSON.stringify(raw);
    Object.defineProperty(seg("file"),"files",{configurable:true,value:[{
      name:"synthetic.json",size:text.length,text:async()=>text,...extra,
    }]});
    seg("file").dispatchEvent(new w.Event("change"));
  };
  const loadResult=async(raw=result())=>{
    pickResult(raw);await waitFor(()=>!seg("result").hidden,"segmentation did not open");
  };
  const svg=el("svg");
  svg.getScreenCTM=()=>({inverse:()=>({})});
  svg.createSVGPoint=()=>({x:0,y:0,matrixTransform(){return {x:this.x,y:this.y};}});
  const point=(x,y)=>{
    svg.dispatchEvent(new w.MouseEvent("pointerdown",{clientX:x,clientY:y}));
    svg.dispatchEvent(new w.MouseEvent("pointerup",{clientX:x,clientY:y}));
  };
  const line=()=>{point(0,300);point(1000,300);};
  const choose=()=>select("candidate","0");
  const assertNoEstimate=()=>assert.equal(el("estimate").textContent,"—");
  const assertSelectionReset=()=>{
    assert.equal(el("candidate").value,"");
    assert.equal(el("continuous").checked,false);
    assertNoEstimate();
  };
  const assertFullReset=()=>{
    assertSelectionReset();
    assert.equal(el("width").value,"");
    assert.equal(el("coordinates").textContent,"측정점 없음");
  };
  t.after(()=>{
    w.dispatchEvent(new w.Event("pagehide"));w.close();S.map=oldMap;
    URL.createObjectURL=oldCreate;URL.revokeObjectURL=oldRevoke;
    for(const [key,descriptor] of saved){
      if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];
    }
  });
  select("measure-mode","mask"); // These regressions exercise the explicit legacy two-point mode.
  return {w,el,seg,select,input,confirm,loadPhoto,pickResult,loadResult,point,line,choose,
    waitFor,assertNoEstimate,assertSelectionReset,assertFullReset,revoked};
}

test("AI candidates use the named GIS default and preserve confirmation when comparing measured scale",async t=>{
  const ui=setup(t);
  assert.equal(ui.el("measure-mode").value,"mask");
  assert.equal(ui.el("width-source").value,"gis");
  assert.equal(ui.el("candidate").disabled,true);
  assert.equal(ui.el("width").disabled,true);
  assert.equal(ui.el("measured-reference").hidden,true);
  assert.equal(ui.el("gis-reference").hidden,false);
  await ui.loadPhoto();await ui.loadResult();ui.line();
  const options=[...ui.el("candidate").options].filter(option=>option.value!=="");
  assert.equal(options.length,2);
  for(const option of options)assert.match(option.textContent,/30\.0%/);
  assert.equal(ui.el("candidate").value,"");
  assert.equal(ui.el("continuous").disabled,true);
  assert.equal(ui.el("width").value,"");
  assert.equal(ui.el("reference-gis-width").textContent,"4.29 m");
  ui.assertNoEstimate();
  ui.choose();
  assert.equal(ui.el("continuous").disabled,false);
  assert.equal(ui.el("ratio").textContent,"30.0 %");
  ui.assertNoEstimate();
  ui.confirm(true);
  assert.equal(ui.el("estimate").textContent,"1.29 m");
  assert.equal(ui.el("status").textContent,"GIS 기반 추정 · 보정 전");
  assert.match(ui.el("reference-used").textContent,/GIS 도로 폭.*4\.29/);
  assert.doesNotMatch(ui.el("reference-used").textContent,/실측/);
  assert.match(ui.el("calculation").textContent,/4\.29/);
  const coordinates=ui.el("coordinates").textContent;
  ui.select("width-source","measured");
  assert.equal(ui.el("width").disabled,false);
  assert.equal(ui.el("measured-reference").hidden,false);
  assert.equal(ui.el("gis-reference").hidden,true);
  assert.equal(ui.el("candidate").value,"0");
  assert.equal(ui.el("continuous").checked,true);
  assert.equal(ui.el("coordinates").textContent,coordinates);
  ui.assertNoEstimate();
  ui.input("width","4");
  assert.equal(ui.el("estimate").textContent,"1.20 m");
  assert.equal(ui.el("status").textContent,"실측 기준 추정 · 보정 전");
  assert.match(ui.el("reference-used").textContent,/실측 기준 폭.*4(?:\.0+)?\s*m/);
  ui.select("width-source","gis");
  assert.equal(ui.el("estimate").textContent,"1.29 m");
  assert.equal(ui.el("width").value,"4");
  assert.equal(ui.el("continuous").checked,true);
  ui.select("width-source","measured");
  assert.equal(ui.el("estimate").textContent,"1.20 m");
  assert.notEqual(ui.el("ratio").textContent,"60.0 %");
  ui.select("candidate","1");
  assert.equal(ui.el("continuous").checked,false);
  ui.assertNoEstimate();
  ui.confirm(true);
  assert.equal(ui.el("estimate").textContent,"1.20 m");
  ui.point(500,500);
  assert.equal(ui.el("coordinates").textContent.split("\n").length,2);
});

test("mode changes, undo, photo replacement and road changes clear measurement assumptions",async t=>{
  const ui=setup(t);
  await ui.loadPhoto();await ui.loadResult();ui.line();ui.choose();ui.confirm(true);
  ui.select("width-source","measured");ui.input("width","4");
  ui.el("undo").click();
  assert.equal(ui.el("width").value,"");
  assert.equal(ui.el("candidate").disabled,true);
  assert.equal(ui.el("continuous").disabled,true);
  ui.assertSelectionReset();
  ui.select("measure-mode","manual");ui.assertFullReset();
  ui.select("width-source","measured");
  assert.equal(ui.el("auto-options").hidden,true);
  for(const [x,y] of [[0,300],[1000,300],[0,300],[300,300]])ui.point(x,y);
  ui.confirm(true);ui.input("width","4");
  assert.equal(ui.el("estimate").textContent,"1.20 m");
  ui.select("measure-mode","mask");ui.assertFullReset();
  ui.select("width-source","measured");
  ui.line();ui.choose();ui.confirm(true);ui.input("width","4");
  await ui.loadPhoto("replacement.png");
  ui.assertFullReset();
  assert.equal(ui.el("candidate").disabled,true);
  assert.equal(ui.seg("result").hidden,true);
  await ui.loadResult();ui.line();ui.choose();ui.confirm(true);
  ui.select("width-source","measured");ui.input("width","4");
  ui.select("road","second");ui.assertFullReset();
  assert.equal(ui.el("candidate").disabled,true);
  assert.equal(ui.seg("file").disabled,true);
  assert.equal(ui.el("image").getAttribute("href"),null);
  assert.equal(ui.el("reference-gis-width").textContent,"3.50 m");
  await ui.loadPhoto("second-road.png");await ui.loadResult();ui.line();ui.choose();
  ui.select("width-source","gis");ui.confirm(true);
  assert.equal(ui.el("estimate").textContent,"1.05 m");
  assert.match(ui.el("reference-used").textContent,/GIS 도로 폭.*3\.50/);
});

test("new or failed segmentation clears selected candidates and late result reads cannot restore them",async t=>{
  const ui=setup(t);
  await ui.loadPhoto();await ui.loadResult();ui.line();ui.choose();ui.confirm(true);
  assert.equal(ui.el("estimate").textContent,"1.29 m");
  const pending=deferred();
  ui.pickResult(result(),{text:()=>pending.promise});
  ui.assertSelectionReset();
  assert.equal(ui.el("candidate").disabled,true);
  const blocked=result();blocked.mask.runs=[[13,60]];
  await ui.loadResult(blocked);
  assert.equal(ui.el("candidate").disabled,true);
  assert.equal([...ui.el("candidate").options].filter(o=>o.value!=="").length,0);
  ui.assertNoEstimate();
  pending.resolve(JSON.stringify(result()));
  await Promise.resolve();await Promise.resolve();
  assert.equal(ui.el("candidate").disabled,true);
  assert.equal(ui.el("status").textContent,"도로 영역 후보 없음");
  await ui.loadResult();ui.choose();ui.confirm(true);
  assert.equal(ui.el("estimate").textContent,"1.29 m");
  const wrong=result();wrong.source.sha256="0".repeat(64);
  ui.pickResult(wrong);
  await ui.waitFor(()=>/실패/.test(ui.seg("status").textContent),"wrong-photo result did not fail");
  ui.assertSelectionReset();
  assert.equal(ui.el("candidate").disabled,true);
});

test("missing, string, nonfinite and nonpositive GIS widths never coerce or fall back to a measured value",async t=>{
  const ui=setup(t);
  for(const id of ["width-missing","width-null","width-string","width-zero","width-negative","width-infinite"]){
    ui.select("road",id);
    await ui.loadPhoto(id+".png");await ui.loadResult();ui.line();ui.choose();
    ui.select("width-source","gis");ui.confirm(true);
    assert.equal(ui.el("ratio").textContent,"30.0 %");
    ui.assertNoEstimate();
    ui.select("width-source","measured");
    ui.assertNoEstimate();
    ui.input("width","4");
    assert.equal(ui.el("estimate").textContent,"1.20 m");
    ui.select("width-source","gis");
    assert.equal(ui.el("width").value,"4");
    assert.equal(ui.el("continuous").checked,true);
    ui.assertNoEstimate();
    assert.doesNotMatch(ui.el("reference-used").textContent,/실측/);
  }
});
