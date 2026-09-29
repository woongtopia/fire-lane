/* Real viewer controller + WebCrypto with synthetic bytes only.
   Only local File reads and canvas raster encoding are substituted; no real photo or request. */
import assert from "node:assert/strict";
import test from "node:test";
import {createRequire} from "node:module";
import {createHash,webcrypto} from "node:crypto";
import {CITYSCAPES_CLASSES} from "../web/js/segmentation-preview.js";
import {createSegmentationViewer} from "../web/js/ui/roi-segmentation.js";

const {JSDOM}=createRequire(import.meta.url)("jsdom");
const photoBytes=new TextEncoder().encode("synthetic image bytes; no user image");
const sourceHash=createHash("sha256").update(photoBytes).digest("hex");
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const rawResult=()=>({
  schema:"firelane.segmentation-preview.v1",
  source:{sha256:sourceHash,width:400,height:300},
  model:{id:"nvidia/segformer-b0-finetuned-cityscapes-1024-1024",
    revision:"a8df754056355c08d3d8c9c4f5b5988e4bd2f676",
    weights_sha256:"1ed65f56d8c76fc7e11988ed5b7b4302e1c78706ea86583a54c1c9e07133c1d5",
    input_width:512,input_height:512,device:"cpu",weights_provenance:"synthetic fixture"},
  mask:{width:4,height:3,runs:[[0,3],[13,2],[2,7]]},
  labels:CITYSCAPES_CLASSES.map(item=>item.name),
  inference_seconds:0.125,width_m:null,passability:null,
});

function setup(t,{holdBlob=false,requestHandler=null,url="http://localhost/"}={}){
  const dom=new JSDOM('<!doctype html><body><p id="roi-seg-status">outside</p><div id="source-stage"><span>source</span></div><section id="viewer"></section></body>',
    {url});
  const w=dom.window,container=w.document.querySelector("#viewer");
  const stage=w.document.querySelector("#source-stage"),outside=w.document.querySelector("p");
  const descriptors=new Map(["window","document","fetch"].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  const oldCreate=URL.createObjectURL,oldRevoke=URL.revokeObjectURL;
  const urls=[],revoked=[],painted=[],blobCallbacks=[],digestJobs=[],results=[],requests=[],resultModes=[],downloads=[],blobs=[];
  let networkCalls=0,storageWrites=0;
  globalThis.window=w;globalThis.document=w.document;
  const forbidden=()=>{networkCalls++;throw new Error("network is forbidden in this local viewer");};
  const request = requestHandler ? (...args)=>{networkCalls++;requests.push(args);return requestHandler(...args);} : forbidden;
  globalThis.fetch=request;w.fetch=request;
  w.XMLHttpRequest.prototype.open=forbidden;
  w.Storage.prototype.setItem=()=>{storageWrites++;throw new Error("storage write is forbidden");};
  Object.defineProperty(w,"crypto",{configurable:true,value:{subtle:{
    digest(...args){const job=webcrypto.subtle.digest(...args);digestJobs.push(job);return job;},
  }}});
  URL.createObjectURL=blob=>{blobs.push(blob);const url="blob:mask-fixture-"+(urls.length+1);urls.push(url);return url;};
  URL.revokeObjectURL=url=>revoked.push(url);
  w.HTMLCanvasElement.prototype.getContext=function(){
    return {
      createImageData:(width,height)=>({width,height,data:new Uint8ClampedArray(width*height*4)}),
      putImageData:pixels=>painted.push({width:pixels.width,height:pixels.height,data:[...pixels.data]}),
    };
  };
  w.HTMLCanvasElement.prototype.toBlob=function(callback){
    if(holdBlob) blobCallbacks.push(callback);
    else queueMicrotask(()=>callback(new Blob(["synthetic png encoding"],{type:"image/png"})));
  };
  w.HTMLAnchorElement.prototype.click=function(){downloads.push({href:this.href,download:this.download});};
  const viewer=createSegmentationViewer(container,stage,{onResult:(value,mode)=>{results.push(value);resultModes.push(mode);}});
  const el=id=>container.querySelector("#roi-seg-"+id);
  const idle=async()=>{await Promise.resolve();await Promise.resolve();await Promise.all(digestJobs);await Promise.resolve();await Promise.resolve();};
  const waitFor=(predicate,label)=>new Promise((resolve,reject)=>{
    if(predicate()){resolve();return;}
    const observer=new w.MutationObserver(()=>{
      if(predicate()){clearTimeout(timer);observer.disconnect();resolve();}
    });
    const timer=setTimeout(()=>{observer.disconnect();reject(new Error("Timed out: "+label));},3000);
    observer.observe(container,{subtree:true,childList:true,attributes:true,characterData:true});
  });
  const setPhoto=(extra={},fileExtra={})=>{
    const value={url:"blob:source-fixture",width:400,height:300,...extra};
    const file={name:"synthetic.png",size:photoBytes.byteLength,
      arrayBuffer:async()=>photoBytes.slice().buffer,...fileExtra};
    viewer.setPhoto(value,file);
    return {value,file};
  };
  const pick=(raw=rawResult(),extra={})=>{
    const contents=typeof raw==="string" ? raw:JSON.stringify(raw);
    const file={name:"synthetic-result.json",size:contents.length,
      text:async()=>contents,...extra};
    Object.defineProperty(el("file"),"files",{configurable:true,value:[file]});
    el("file").dispatchEvent(new w.Event("change"));
  };
  const shown=()=>waitFor(()=>!el("result").hidden,"mask shown");
  const failed=()=>waitFor(()=>/실패|JSON을 읽을 수/.test(el("status").textContent),"failure message");
  const assertEmpty=()=>{
    assert.equal(results.at(-1),null,"cleared or invalid masks must invalidate downstream measurement");
    assert.equal(el("result").hidden,true);
    assert.equal(el("controls").hidden,true);
    assert.equal(el("overlay").getAttribute("src"),null);
    assert.equal(el("background").getAttribute("src"),null);
    assert.equal(el("legend").children.length,0);
  };
  const finishBlob=(index,blob=new Blob(["synthetic encoded mask"],{type:"image/png"}))=>blobCallbacks[index](blob);
  t.after(()=>{
    viewer.clear();
    if(!requestHandler) assert.equal(networkCalls,0,"saved-result viewing must not request a server");
    assert.equal(storageWrites,0,"viewer must not persist local input");
    assert.equal(outside.textContent,"outside","status updates must stay scoped to the container");
    w.close();URL.createObjectURL=oldCreate;URL.revokeObjectURL=oldRevoke;
    for(const [key,descriptor] of descriptors){
      if(descriptor) Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];
    }
  });
  return {w,container,stage,viewer,el,setPhoto,pick,shown,failed,assertEmpty,idle,waitFor,
    urls,revoked,painted,blobCallbacks,finishBlob,digestJobs,results,requests,resultModes,downloads,blobs};
}

test("matching local files render road-zero colors, scoped legend and adjustable opacity without requests",async t=>{
  const ui=setup(t);
  assert.equal(ui.el("file").disabled,true);
  assert.equal(ui.el("source-slot").firstElementChild,ui.stage);
  ui.setPhoto();assert.equal(ui.el("file").disabled,false);
  ui.pick();await ui.shown();
  assert.equal(ui.digestJobs.length,1);
  assert.equal(ui.results.at(-1).source.sha256,sourceHash);
  assert.equal(ui.results.at(-1).labels[0],0);
  assert.deepEqual(ui.painted[0].data.slice(0,4),[128,64,128,255]);
  assert.equal(ui.el("background").getAttribute("src"),"blob:source-fixture");
  assert.equal(ui.el("overlay").getAttribute("src"),"blob:mask-fixture-1");
  assert.deepEqual([...ui.el("legend").children].map(x=>x.textContent),["차도","건물","승용차"]);
  assert.match(ui.el("status").textContent,/원본 파일 일치 확인/);
  assert.match(ui.el("status").textContent,/통행 판정 미산출/);
  for(const value of ["0","100"]){
    ui.el("opacity").value=value;ui.el("opacity").dispatchEvent(new ui.w.Event("input"));
    assert.equal(ui.el("overlay").style.opacity,String(Number(value)/100));
    assert.equal(ui.el("opacity-value").textContent,value+"%");
  }
});
test("a digest mismatch or EXIF-oriented size mismatch never paints a mask",async t=>{
  const ui=setup(t);
  ui.setPhoto();
  const wrong=rawResult();wrong.source.sha256="0".repeat(64);
  ui.pick(wrong);await ui.failed();ui.assertEmpty();
  assert.match(ui.el("status").textContent,/다른 사진/);
  ui.setPhoto({width:300,height:400});
  ui.pick();await ui.failed();ui.assertEmpty();
  assert.match(ui.el("status").textContent,/크기·방향/);
  assert.equal(ui.painted.length,0);
  assert.equal(ui.urls.length,0);
});
test("malformed JSON, invalid RLE and oversized result remove old masks and stop before further processing",async t=>{
  const ui=setup(t);
  ui.setPhoto();ui.pick();await ui.shown();
  ui.pick("{broken");await ui.failed();ui.assertEmpty();
  assert.deepEqual(ui.revoked,["blob:mask-fixture-1"]);
  const corrupt=rawResult();corrupt.mask.runs=[[0,13]];
  ui.pick(corrupt);await ui.failed();ui.assertEmpty();
  let readCalls=0;
  ui.pick(rawResult(),{size:16*1024*1024+1,text:async()=>{readCalls++;return "{}";}});
  await ui.failed();ui.assertEmpty();
  assert.match(ui.el("status").textContent,/16 MiB/);
  assert.equal(readCalls,0);
  assert.equal(ui.urls.length,1);
});
test("clearing or replacing a photo during its asynchronous read cannot revive its result",async t=>{
  const ui=setup(t);
  for(const action of ["clear","replace"]){
    const read=deferred(),started=deferred();
    ui.setPhoto({}, {arrayBuffer:()=>{started.resolve();return read.promise;}});
    ui.pick();await started.promise;
    if(action==="clear") ui.viewer.clear();
    else ui.setPhoto({url:"blob:new-source"});
    read.resolve(photoBytes.slice().buffer);
    await ui.idle();ui.assertEmpty();
    assert.equal(ui.el("file").disabled,action==="clear");
  }
  assert.equal(ui.urls.length,0);
});
test("a newer result wins when an older JSON file read resolves late",async t=>{
  const ui=setup(t),old=deferred();
  ui.setPhoto();
  ui.pick(rawResult(),{text:()=>old.promise});
  const current=rawResult();current.mask.runs=[[0,12]];
  ui.pick(current);await ui.shown();
  const currentUrl=ui.el("overlay").getAttribute("src");
  const resultCount=ui.results.length;
  old.resolve(JSON.stringify(rawResult()));
  await ui.idle();
  assert.equal(ui.el("overlay").getAttribute("src"),currentUrl);
  assert.equal(ui.results.length,resultCount,"late JSON must not publish or clear the current measurement");
  assert.deepEqual([...ui.el("legend").children].map(x=>x.textContent),["차도"]);
  assert.equal(ui.urls.length,1);
});
test("late canvas callbacks after a newer result or clear never create stale object URLs",async t=>{
  const ui=setup(t,{holdBlob:true});
  ui.setPhoto();ui.pick();await ui.idle();
  assert.equal(ui.blobCallbacks.length,1);
  const newer=rawResult();newer.mask.runs=[[13,12]];
  ui.pick(newer);await ui.idle();
  assert.equal(ui.blobCallbacks.length,2);
  ui.finishBlob(1);await ui.shown();
  const current=ui.el("overlay").getAttribute("src");
  const resultCount=ui.results.length;
  ui.finishBlob(0);await ui.idle();
  assert.equal(ui.el("overlay").getAttribute("src"),current);
  assert.equal(ui.results.length,resultCount,"late canvas callbacks must not publish stale measurement data");
  assert.deepEqual([...ui.el("legend").children].map(x=>x.textContent),["승용차"]);
  assert.equal(ui.urls.length,1);
  ui.pick();await ui.idle();
  assert.equal(ui.blobCallbacks.length,3);
  ui.viewer.clear();ui.finishBlob(2);await ui.idle();
  ui.assertEmpty();
  assert.equal(ui.urls.length,1);
  assert.deepEqual(ui.revoked,["blob:mask-fixture-1"]);
});
test("photo limits, replacement and canvas failures reset masks, controls and URLs",async t=>{
  const ui=setup(t,{holdBlob:true});
  ui.setPhoto();ui.pick();await ui.idle();ui.finishBlob(0);await ui.shown();
  ui.el("opacity").value="100";ui.el("opacity").dispatchEvent(new ui.w.Event("input"));
  ui.setPhoto({}, {size:40*1024*1024+1});ui.assertEmpty();
  assert.equal(ui.el("file").disabled,true);
  assert.equal(ui.el("opacity").value,"60");
  assert.equal(ui.el("overlay").style.opacity,"0.6");
  assert.deepEqual(ui.revoked,["blob:mask-fixture-1"]);
  ui.setPhoto({width:10000,height:4001});assert.equal(ui.el("file").disabled,true);
  ui.setPhoto();ui.pick();await ui.idle();ui.finishBlob(1,null);
  await ui.failed();ui.assertEmpty();
  assert.match(ui.el("status").textContent,/분할 이미지를 만들 수 없습니다/);
  assert.equal(ui.urls.length,1);
});

const response=(raw=rawResult(),ok=true)=>({ok,headers:new Headers(),text:async()=>JSON.stringify(raw)});

test("AI click posts the exact selected file once, verifies identity, exposes JSON download and does not claim human review",async t=>{
  const job=deferred();const ui=setup(t,{requestHandler:()=>job.promise});
  const {file}=ui.setPhoto();
  assert.equal(ui.requests.length,0,"opening a photo alone must not send it");
  assert.equal(ui.el("saved").open,false);
  ui.el("run").click();ui.el("run").click();
  assert.equal(ui.requests.length,1,"disabled run prevents duplicate inference");
  const [url,options]=ui.requests[0];
  assert.equal(url,"/api/local-segmentation");assert.equal(options.method,"POST");
  assert.equal(options.headers["Content-Type"],"application/octet-stream");
  assert.equal(options.body,file);assert.equal(options.redirect,"error");
  assert.equal(ui.el("file").disabled,true);assert.match(ui.el("status").textContent,/분석 중/);
  job.resolve(response());await ui.shown();await ui.idle();
  assert.deepEqual(ui.resultModes.at(-1),{automatic:true});
  assert.equal(ui.el("run").disabled,false);assert.equal(ui.el("download").hidden,false);
  ui.el("download").click();
  assert.equal(ui.downloads[0].download,"synthetic_segformer.json");
  assert.deepEqual(JSON.parse(await ui.blobs.at(-1).text()),rawResult());
});

test("AI source mismatch stays rejected and server failures remain retryable",async t=>{
  let raw=rawResult();raw.source.sha256="0".repeat(64);
  const ui=setup(t,{requestHandler:async()=>response(raw)});ui.setPhoto();ui.el("run").click();
  await ui.failed();await ui.idle();ui.assertEmpty();
  assert.match(ui.el("status").textContent,/다른 사진/);
  assert.equal(ui.el("run").disabled,false);
  raw=rawResult();ui.el("run").click();await ui.shown();await ui.idle();
  assert.equal(ui.requests.length,2);
});

test("replacing a photo aborts an AI request and a late response cannot revive old results",async t=>{
  const late=deferred();const ui=setup(t,{requestHandler:()=>late.promise});
  ui.setPhoto();ui.el("run").click();
  const signal=ui.requests[0][1].signal;
  ui.setPhoto({url:"blob:new-source"});assert.equal(signal.aborted,true);
  late.resolve(response());await ui.idle();ui.assertEmpty();
  assert.equal(ui.painted.length,0);assert.equal(ui.el("run").disabled,false);
});

test("remote pages cannot send photos and an old local server gives a restart instruction",async t=>{
  const ui=setup(t,{requestHandler:async()=>({ok:false,headers:new Headers(),text:async()=>"<html>404</html>"})});
  ui.setPhoto();ui.el("run").click();await ui.failed();await ui.idle();
  assert.match(ui.el("status").textContent,/다시 실행/);ui.assertEmpty();
  ui.w.history.replaceState({},"","http://localhost/?new=1");
  ui.viewer.clear();
});

test("AI requests are blocked on a non-loopback page before fetch",async t=>{
  const ui=setup(t,{url:"https://example.test/",requestHandler:async()=>response()});
  assert.equal(ui.el("run").disabled,true);
  assert.match(ui.el("run").textContent,/로컬 서버 전용/);
  ui.setPhoto();ui.el("run").click();
  assert.equal(ui.el("run").disabled,true);
  assert.equal(ui.el("file").disabled,false);
  assert.equal(ui.requests.length,0);assert.match(ui.el("status").textContent,/공개 지도에서는 AI를 실행할 수 없습니다/);ui.assertEmpty();
  ui.pick(rawResult());await ui.shown();
  assert.equal(ui.requests.length,0);
});
