/* Whole photo UI exercised with synthetic image bytes, Cityscapes masks and GIS roads.
   No model inference, actual photo or field-accuracy claim is involved. */
import assert from "node:assert/strict";
import test from "node:test";
import {createRequire} from "node:module";
import {createHash,webcrypto} from "node:crypto";
import {S} from "../web/js/state.js";
import {initRoiPhoto} from "../web/js/ui/roi-photo.js";
import {CITYSCAPES_CLASSES} from "../web/js/segmentation-preview.js";

const {JSDOM}=createRequire(import.meta.url)("jsdom");
const bytes=new TextEncoder().encode("synthetic photo for four-corner road ROI UI tests");
const sha256=createHash("sha256").update(bytes).digest("hex");
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const rectangle=[[100,100],[900,100],[900,500],[100,500]];
const maskRuns=()=>{
  const runs=[];
  for(let y=0;y<24;y++){
    for(let x=0;x<40;x++){
      const label=x<4||x>=36 ? 2 : (x>=20&&x<24&&y>=8&&y<16 ? 13 : 0);
      if(runs.length&&runs.at(-1)[0]===label)runs.at(-1)[1]++;
      else runs.push([label,1]);
    }
  }
  return runs;
};
const result=()=>({
  schema:"firelane.segmentation-preview.v1",source:{sha256,width:1000,height:600},
  model:{id:"nvidia/segformer-b0-finetuned-cityscapes-1024-1024",
    revision:"a8df754056355c08d3d8c9c4f5b5988e4bd2f676",
    weights_sha256:"1ed65f56d8c76fc7e11988ed5b7b4302e1c78706ea86583a54c1c9e07133c1d5",
    input_width:512,input_height:512,device:"cpu",weights_provenance:"synthetic fixture"},
  mask:{width:40,height:24,runs:maskRuns()},
  labels:CITYSCAPES_CLASSES.map(item=>item.name),inference_seconds:0.1,width_m:null,passability:null,
});
const road=(id,width)=>({type:"Feature",properties:{seg_uid:id,road_name:"ROI 시험 도로",width_min_m:width},
  geometry:{type:"LineString",coordinates:[[126.9,35.1],[126.9001,35.1001]]}});

function setup(t,{requestHandler=null,firstWidth=4.29}={}){
  const dom=new JSDOM("<!doctype html><body></body>",{url:"http://localhost/?roi-photo=1&road=first"});
  const w=dom.window,oldMap=S.map;
  const saved=new Map(["window","document","Image","fetch"].map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  const oldCreate=URL.createObjectURL,oldRevoke=URL.revokeObjectURL;
  const sources=new Map();let urlCount=0;
  globalThis.window=w;globalThis.document=w.document;
  globalThis.fetch=requestHandler || (()=>{throw new Error("unexpected network request");});
  globalThis.Image=class {
    constructor(){this.naturalWidth=1000;this.naturalHeight=600;}
    set src(_url){queueMicrotask(()=>this.onload());}
  };
  Object.defineProperty(w,"crypto",{configurable:true,value:webcrypto});
  URL.createObjectURL=()=>"blob:road-roi-test-"+(++urlCount);
  URL.revokeObjectURL=()=>{};
  w.HTMLCanvasElement.prototype.getContext=()=>({
    createImageData:(width,height)=>({data:new Uint8ClampedArray(width*height*4)}),putImageData:()=>{},
  });
  w.HTMLCanvasElement.prototype.toBlob=function(callback){
    queueMicrotask(()=>callback(new Blob(["synthetic mask"],{type:"image/png"})));
  };
  S.map={addSource:id=>sources.set(id,{setData:()=>{}}),getSource:id=>sources.get(id),
    addLayer:()=>{},fitBounds:()=>{}};
  initRoiPhoto({type:"FeatureCollection",features:[road("first",firstWidth),road("second",3.5)]});
  const el=id=>w.document.querySelector("#roi-photo-"+id);
  const area=id=>w.document.querySelector("#roi-area-"+id);
  const seg=id=>w.document.querySelector("#roi-seg-"+id);
  const waitFor=(predicate,message)=>new Promise((resolve,reject)=>{
    if(predicate()){resolve();return;}
    const observer=new w.MutationObserver(()=>{
      if(predicate()){clearTimeout(timer);observer.disconnect();resolve();}
    });
    const timer=setTimeout(()=>{observer.disconnect();reject(new Error(message));},3000);
    observer.observe(w.document.body,{subtree:true,childList:true,attributes:true,characterData:true});
  });
  const change=(node,value)=>{node.value=value;node.dispatchEvent(new w.Event("change"));};
  const select=(id,value)=>change(el(id),value);
  const selectArea=(id,value)=>change(area(id),value);
  const input=(id,value)=>{el(id).value=value;el(id).dispatchEvent(new w.Event("input"));};
  const check=(node,value)=>{node.checked=value;node.dispatchEvent(new w.Event("change"));};
  const confirm=value=>check(area("confirm"),value);
  const continuity=value=>check(el("continuous"),value);
  const pickPhoto=(name="synthetic.png",extra={})=>{
    const file={name,type:"image/png",size:bytes.byteLength,arrayBuffer:async()=>bytes.slice().buffer,...extra};
    Object.defineProperty(el("file"),"files",{configurable:true,value:[file]});
    el("file").dispatchEvent(new w.Event("change"));
  };
  const loadPhoto=async(name="synthetic.png")=>{
    pickPhoto(name);await waitFor(()=>!el("svg").hasAttribute("hidden"),"photo did not open");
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
  const manual=(corners=rectangle)=>{area("manual").click();for(const [x,y] of corners)point(x,y);};
  const assertNoEstimate=()=>assert.equal(el("estimate").textContent,"—");
  const assertSelectionReset=()=>{
    assert.equal(el("candidate").value,"");assert.equal(el("continuous").checked,false);assertNoEstimate();
  };
  const assertRoiReset=()=>{
    assert.equal(area("confirm").checked,false);assert.equal(area("line").disabled,true);
    assert.equal(el("width").value,"");assert.equal(el("coordinates").textContent,"측정점 없음");
    assertSelectionReset();
  };
  const choose=()=>select("candidate","0");
  const estimate=()=>{choose();continuity(true);assert.notEqual(el("estimate").textContent,"—");};
  const ready=async()=>{await loadPhoto();await loadResult();manual();confirm(true);};
  t.after(()=>{
    w.dispatchEvent(new w.Event("pagehide"));w.close();S.map=oldMap;
    URL.createObjectURL=oldCreate;URL.revokeObjectURL=oldRevoke;
    for(const [key,descriptor] of saved){
      if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];
    }
  });
  return {w,el,area,seg,select,selectArea,input,confirm,continuity,pickPhoto,loadPhoto,pickResult,
    loadResult,point,manual,choose,estimate,ready,waitFor,assertNoEstimate,assertSelectionReset,assertRoiReset};
}

test("ROI is the default but neither a missing photo nor a drafted area can produce an estimate",async t=>{
  const ui=setup(t);
  assert.equal(ui.el("measure-mode").value,"roi");
  assert.equal(ui.el("width-source").value,"gis");
  assert.equal(ui.el("undo").hidden,true);assert.equal(ui.el("reset").hidden,true);
  assert.equal(ui.area("propose").disabled,true);assert.equal(ui.area("manual").disabled,true);
  ui.assertRoiReset();
  await ui.loadPhoto();
  assert.equal(ui.area("manual").disabled,false);assert.equal(ui.area("propose").disabled,true);
  await ui.loadResult();ui.area("propose").click();
  assert.equal(ui.area("confirm").disabled,false);
  assert.equal(ui.area("confirm").checked,false);
  assert.equal(ui.area("line").disabled,true);
  assert.equal(ui.el("candidate").disabled,true);
  assert.equal(ui.el("coordinates").textContent,"측정점 없음");
  ui.assertNoEstimate();
  ui.confirm(true);
  assert.equal(ui.area("line").options.length,7);
  assert.equal(ui.area("line").value,"3");
  assert.equal(ui.el("candidate").disabled,false);
  assert.equal(ui.el("candidate").value,"");
  ui.assertNoEstimate();
});

test("confirmed manual corners yield an interior section and still require one corridor plus continuity",async t=>{
  const ui=setup(t);await ui.ready();
  assert.equal(ui.area("line").value,"3");
  assert.match(ui.el("coordinates").textContent,/\(100\.0, 300\.0\)/);
  assert.match(ui.el("coordinates").textContent,/\(900\.0, 300\.0\)/);
  assert.equal(ui.el("coordinates").textContent.split("\n").length,2);
  const options=[...ui.el("candidate").options].filter(option=>option.value!=="");
  assert.equal(options.length,2);
  assert.equal(ui.el("continuous").disabled,true);
  ui.assertNoEstimate();ui.choose();
  assert.equal(ui.el("continuous").disabled,false);
  assert.equal(ui.el("ratio").textContent,"50.0 %");
  ui.assertNoEstimate();ui.continuity(true);
  assert.equal(ui.el("estimate").textContent,"2.15 m");
  assert.equal(ui.el("status").textContent,"GIS 기반 추정 · 보정 전");
  assert.match(ui.el("reference-used").textContent,/GIS 도로 폭.*4\.29/);
  assert.doesNotMatch(ui.el("reference-used").textContent,/실측/);
  assert.notEqual(ui.el("ratio").textContent,"87.5 %","separated road runs must not be summed");
  // Every selectable section stays strictly between the ROI's near and far edges.
  for(const option of [...ui.area("line").options]){
    ui.selectArea("line",option.value);
    const coords=[...ui.el("coordinates").textContent.matchAll(/\((\d+\.\d+), (\d+\.\d+)\)/g)]
      .map(match=>({x:Number(match[1]),y:Number(match[2])}));
    assert.equal(coords.length,2);
    assert.equal(coords[0].x,100);assert.equal(coords[1].x,900);
    assert.ok(coords.every(p=>p.y>100&&p.y<500));
  }
});

test("GIS and measured source changes preserve the reviewed ROI and candidate but never invent scale",async t=>{
  const ui=setup(t);await ui.ready();ui.estimate();
  const coordinates=ui.el("coordinates").textContent;
  ui.select("width-source","measured");ui.assertNoEstimate();
  assert.equal(ui.area("confirm").checked,true);assert.equal(ui.area("line").value,"3");
  assert.equal(ui.el("candidate").value,"0");assert.equal(ui.el("continuous").checked,true);
  assert.equal(ui.el("coordinates").textContent,coordinates);
  ui.input("width","4");assert.equal(ui.el("estimate").textContent,"2.00 m");
  ui.select("width-source","gis");assert.equal(ui.el("estimate").textContent,"2.15 m");
  assert.equal(ui.el("width").value,"4");assert.equal(ui.area("confirm").checked,true);
  ui.select("width-source","measured");assert.equal(ui.el("estimate").textContent,"2.00 m");
});

test("changing sections, correcting corners, unconfirming and regenerating invalidate stale estimates",async t=>{
  const ui=setup(t);await ui.ready();ui.estimate();
  ui.select("width-source","measured");ui.input("width","4");
  ui.selectArea("line","2");
  assert.equal(ui.area("confirm").checked,true);assert.equal(ui.el("width").value,"");
  ui.assertSelectionReset();
  ui.select("width-source","gis");ui.estimate();
  ui.selectArea("corner","0");ui.point(125,100);
  ui.assertRoiReset();
  assert.equal(ui.area("confirm").disabled,false);
  ui.confirm(true);ui.estimate();
  ui.confirm(false);ui.assertRoiReset();
  ui.confirm(true);ui.estimate();
  ui.area("propose").click();ui.assertRoiReset();
  assert.equal(ui.area("confirm").disabled,false);
  ui.confirm(true);ui.estimate();
  ui.area("manual").click();ui.assertRoiReset();
  assert.equal(ui.area("confirm").disabled,true);
});

test("incomplete, crossing and out-of-image corners cannot be confirmed into measurement lines",async t=>{
  const ui=setup(t);await ui.loadPhoto();await ui.loadResult();
  ui.manual(rectangle.slice(0,3));
  assert.equal(ui.area("confirm").disabled,true);ui.assertRoiReset();
  ui.manual([[100,100],[900,500],[900,100],[100,500]]);
  assert.equal(ui.area("confirm").disabled,true);ui.assertRoiReset();
  ui.manual();ui.confirm(true);ui.estimate();
  const coordinates=ui.el("coordinates").textContent;
  const estimate=ui.el("estimate").textContent;
  // An unarmed image click must never silently replace a reviewed corner.
  ui.point(200,200);
  assert.equal(ui.el("coordinates").textContent,coordinates);
  assert.equal(ui.el("estimate").textContent,estimate);
  const polygon=ui.el("svg").querySelector(".roi-area-polygon").getAttribute("points");
  ui.selectArea("corner","0");ui.assertRoiReset();
  ui.point(-10,50);ui.point(1010,50);
  assert.equal(ui.el("svg").querySelector(".roi-area-polygon").getAttribute("points"),polygon);
  ui.assertRoiReset();
  ui.point(150,100);ui.assertRoiReset();
});

test("photo, road and mode changes clear reviewed regions and require a new explicit confirmation",async t=>{
  const ui=setup(t);await ui.ready();ui.estimate();
  await ui.loadPhoto("replacement.png");ui.assertRoiReset();
  assert.equal(ui.area("confirm").disabled,true);assert.equal(ui.seg("result").hidden,true);
  await ui.loadResult();ui.manual();ui.confirm(true);ui.estimate();
  ui.select("road","second");ui.assertRoiReset();
  assert.equal(ui.el("image").getAttribute("href"),null);
  assert.equal(ui.area("manual").disabled,true);assert.equal(ui.area("propose").disabled,true);
  assert.equal(ui.el("reference-gis-width").textContent,"3.50 m");
  await ui.loadPhoto();await ui.loadResult();ui.manual();ui.confirm(true);ui.estimate();
  assert.equal(ui.el("estimate").textContent,"1.75 m");
  ui.select("measure-mode","mask");
  assert.equal(ui.el("coordinates").textContent,"측정점 없음");
  assert.equal(ui.el("undo").hidden,false);ui.assertSelectionReset();
  ui.select("measure-mode","roi");ui.assertRoiReset();
  assert.equal(ui.area("confirm").disabled,true);
});

test("replaced and stale asynchronous masks cannot restore a region, candidate or old width",async t=>{
  const ui=setup(t);await ui.ready();ui.estimate();
  const late=deferred();ui.pickResult(result(),{text:()=>late.promise});
  ui.assertRoiReset();assert.equal(ui.area("propose").disabled,true);
  const blocked=result();blocked.mask.runs=[[13,40*24]];
  await ui.loadResult(blocked);
  ui.area("propose").click();
  assert.equal(ui.area("confirm").disabled,true);ui.assertRoiReset();
  late.resolve(JSON.stringify(result()));await Promise.resolve();await Promise.resolve();
  assert.equal(ui.area("confirm").disabled,true);ui.assertRoiReset();
  await ui.loadResult();
  assert.equal(ui.area("confirm").disabled,true,"loading a new mask must not restore old corners");
  ui.manual();ui.confirm(true);ui.estimate();
  const pending=deferred();ui.pickResult(result(),{text:()=>pending.promise});
  ui.select("road","second");
  pending.resolve(JSON.stringify(result()));await Promise.resolve();await Promise.resolve();
  ui.assertRoiReset();assert.equal(ui.seg("result").hidden,true);
  assert.equal(ui.el("image").getAttribute("href"),null);
});
const automaticResponse=()=>({ok:true,headers:new Headers(),text:async()=>JSON.stringify(result())});

test("one AI action renders ROI, seven conditional rows and a suggested corridor while both human confirmations remain unchecked",async t=>{
  const ui=setup(t,{requestHandler:async()=>automaticResponse()});
  await ui.loadPhoto();ui.seg("run").click();
  await ui.waitFor(()=>!ui.el("auto-draft").hidden,"automatic table did not appear");
  assert.equal(ui.el("auto-draft-rows").children.length,7);
  assert.match(ui.el("auto-draft-status").textContent,/4.29 m/);
  assert.match(ui.el("auto-draft-rows").textContent,/AI 초안 · 미확인/);
  assert.equal(ui.area("confirm").checked,false);
  assert.equal(ui.el("continuous").checked,false);
  assert.ok(ui.el("svg").querySelector(".roi-area-polygon"));
  assert.ok(ui.el("svg").querySelector(".roi-auto-draft-line"));
  assert.ok(ui.el("svg").querySelector(".roi-auto-draft-candidate"));
  ui.assertNoEstimate();
  const chosen=ui.el("auto-draft-line").value;
  ui.confirm(true);
  assert.equal(ui.area("line").value,chosen,"review keeps the AI representative section");
  assert.notEqual(ui.el("candidate").value,"");
  assert.equal(ui.el("continuous").checked,false);ui.assertNoEstimate();
  ui.continuity(true);assert.notEqual(ui.el("estimate").textContent,"—");
  ui.selectArea("corner","0");ui.point(120,100);
  assert.equal(ui.el("auto-draft").hidden,true,"edited corners invalidate automatic values");
  ui.assertRoiReset();
});

test("automatic drafts keep pixels without GIS scale and road changes remove every draft",async t=>{
  const ui=setup(t,{requestHandler:async()=>automaticResponse(),firstWidth:null});
  await ui.loadPhoto();ui.seg("run").click();
  await ui.waitFor(()=>!ui.el("auto-draft").hidden,"automatic draft did not appear");
  assert.match(ui.el("auto-draft-status").textContent,/정보 없음/);
  const rows=[...ui.el("auto-draft-rows").children];
  assert.equal(rows.length,7);assert.ok(rows.some(row=>row.children[1].textContent.includes("%")));
  assert.ok(rows.every(row=>row.children[2].textContent==="—"));
  ui.assertNoEstimate();ui.select("road","second");
  assert.equal(ui.el("auto-draft").hidden,true);
  assert.equal(ui.el("auto-draft-rows").children.length,0);
  assert.equal(ui.seg("download").hidden,true);ui.assertRoiReset();
});
