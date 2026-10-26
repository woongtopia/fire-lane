/* Synthetic bytes and SegFormer/DaCUP contracts verify attachment lineage and existing
   width/route policy integration, not model accuracy or real photo clearance. */
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import test from "node:test";
import vm from "node:vm";
import {createUploadedPhotoStore} from "../web/js/road-assessment/uploaded-photo-store.js";
import {CITYSCAPES_CLASSES} from "../web/js/segmentation-preview.js";
import {estimatePhotoWidth} from "../tools/estimate_photo_width.mjs";
globalThis.CONFIG=vm.runInNewContext(readFileSync(new URL("../web/config.js",import.meta.url),"utf8")+"\nCONFIG;");
const {widthEdgePolicy}=await import("../web/js/road-assessment/width-policy.js");

const size={width:400,height:400};
const roi=[{x:100,y:80},{x:300,y:80},{x:300,y:320},{x:100,y:320}];
const hash=async bytes=>createHash("sha256").update(new Uint8Array(bytes)).digest("hex");
const file=value=>new Blob([new Uint8Array([value,2,3])],{type:"image/png"});
async function preview(photo,{obstacle=false,source=size}={}){
  const labels=new Uint8Array(1600).fill(2);
  for(let y=5;y<35;y++) labels.fill(0,y*40+10,y*40+30);
  if(obstacle) for(let y=18;y<20;y++) labels.fill(13,y*40+10,y*40+23);
  const runs=[];
  for(const label of labels){
    if(runs.at(-1)?.[0]===label) runs.at(-1)[1]++;
    else runs.push([label,1]);
  }
  return {schema:"firelane.segmentation-preview.v1",source:{...source,sha256:await hash(await photo.arrayBuffer())},
    width_m:null,passability:null,inference_seconds:0,
    labels:CITYSCAPES_CLASSES.map(item=>item.name),mask:{width:40,height:40,runs},
    model:{id:"nvidia/segformer-b0-finetuned-cityscapes-1024-1024",
      revision:"a8df754056355c08d3d8c9c4f5b5988e4bd2f676",
      weights_sha256:"1ed65f56d8c76fc7e11988ed5b7b4302e1c78706ea86583a54c1c9e07133c1d5",
      input_width:512,input_height:512,device:"cpu",weights_provenance:"synthetic test"}};
}
function obstacles(raw,{blocked=false}={}){
  const {width,height}=raw.mask, pixels=new Uint8Array(width*height);
  if(blocked) for(let y=18;y<20;y++) pixels.fill(1,y*width+10,y*width+23);
  const runs=[];
  for(const pixel of pixels){
    if(runs.at(-1)?.[0]===pixel) runs.at(-1)[1]++;
    else runs.push([pixel,1]);
  }
  return {schema:"firelane.obstacle-mask.v1",source:{...raw.source},
    model:"DaCUP-woinpaint",threshold:.5,mask:{width,height,runs}};
}
const response=(preview,mask=obstacles(preview))=>({ok:true,status:200,
  text:async()=>JSON.stringify({preview,obstacles:mask})});
function base(){
  const listeners=new Set(),value={connection:"online",running:false,pollExpired:false,source:"snapshot",road:null};
  return {get:()=>value,subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn);},
    start(){this.started=true;},stop(){this.stopped=true;},publish(){for(const fn of listeners) fn();}};
}
function rig(fetchImpl){
  const original=base(),store=createUploadedPhotoStore({baseStore:original,fetchImpl,hash,imageSize:async()=>size});
  store.setSelection({cameraId:"camera-a",roadId:"road-a",referenceWidth:4});
  return {store,original};
}
const evaluate=store=>widthEdgePolicy(2.5,{photoStore:store})(
  {seg_uid:"road-a",width_min_m:4,verdict:"clear"},{meters:100});
const flush=()=>new Promise(resolve=>setImmediate(resolve));

test("attachment bytes use same-origin combined analysis and replace only the attached road",async()=>{
  const photo=file(1),raw=await preview(photo),calls=[];
  const {store,original}=rig(async(url,options)=>{calls.push({url,options});return response(raw);});
  let notices=0;store.subscribe(()=>notices++);await store.start();
  assert.equal(original.started,true);
  const result=await store.analyze(photo,{roiPoints:roi,sourceSize:size});
  assert.equal(result.ok,true);assert.equal(result.analysis.status,"estimated");
  assert.equal(result.analysis.width_m,4);assert.equal(result.observation.source_sha256,raw.source.sha256);
  assert.deepEqual(result.preview,raw);assert.equal(result.decoded.source.width,400);
  assert.equal(calls[0].url,"/api/local-photo-analysis");assert.equal(calls[0].options.body,photo);
  assert.equal(calls[0].options.headers["Content-Type"],"application/octet-stream");
  assert.equal(calls[0].options.mode,"same-origin");assert.equal(calls[0].options.redirect,"error");
  assert.equal(evaluate(store).properties.demo_verdict,"clear");
  assert.equal(store.get("other-road"),original.get("other-road"));
  original.publish();assert.ok(notices>=3);store.stop();assert.equal(original.stopped,true);
});

test("DaCUP excludes false-road pixels from attached width, route policy and cached ROI recalculation",async()=>{
  const photo=file(1),raw=await preview(photo),mask=obstacles(raw,{blocked:true});let calls=0;
  const {store}=rig(async()=>{calls++;return response(raw,mask);});
  // SegFormer alone calls the whole corridor road; it contains no vehicle label.
  assert.equal(raw.mask.runs.some(([label])=>label===13),false);
  const without=estimatePhotoWidth({preview:raw,reference_width_m:4,fixed_roi:roi});
  assert.equal(without.width_m,4);
  const result=await store.analyze(photo,{roiPoints:roi,sourceSize:size});
  assert.equal(result.ok,true);assert.equal(result.analysis.status,"estimated");
  assert.ok(Math.abs(result.analysis.width_m-1.4)<1e-9);
  assert.deepEqual(result.analysis.scan,without.scan);
  assert.equal(result.decoded.labels[18*40+10],0);
  assert.equal(result.decoded.obstacles[18*40+10],1);
  assert.equal(evaluate(store).denied,true);
  assert.equal(evaluate(store).properties.demo_verdict,"blocked");
  assert.deepEqual(result.analysis,estimatePhotoWidth({preview:raw,obstacles:mask,reference_width_m:4,fixed_roi:roi}));
  const recalculated=await store.recalculate({roiPoints:roi,sourceSize:size});
  assert.deepEqual(recalculated.analysis,result.analysis);assert.equal(calls,1);
  assert.equal(evaluate(store).denied,true);store.stop();
});

test("missing or mismatched DaCUP evidence clears prior success instead of applying SegFormer alone",async()=>{
  const photo=file(1),raw=await preview(photo);
  const invalid=[null,{},
    {...obstacles(raw),source:{...raw.source,sha256:"b".repeat(64)}},
    {...obstacles(raw),source:{...raw.source,width:401}},
    {...obstacles(raw),mask:{width:20,height:80,runs:[[0,1600]]}},
    {...obstacles(raw),mask:{...raw.mask,runs:[[0,1599]]}}];
  for(const mask of invalid){
    let value=response(raw);const {store}=rig(async()=>value);
    await store.analyze(photo,{roiPoints:roi,sourceSize:size});assert.equal(evaluate(store).cost,100);
    value=response(raw,mask);
    const result=await store.analyze(photo,{roiPoints:roi,sourceSize:size});
    assert.equal(result.ok,false);assert.match(result.reason,/DaCUP/);
    assert.equal(store.get("road-a").road.status,"failed");
    assert.equal(store.get("road-a").road.observations[0].width_m,null);
    assert.equal(evaluate(store).properties.demo_verdict,"unknown");
    assert.equal(evaluate(store).cost,null);
    assert.equal((await store.recalculate({roiPoints:roi})).ok,false);store.stop();
  }
});

test("DaCUP unavailable response never falls back to the preview-only endpoint or old width",async()=>{
  const photo=file(1),raw=await preview(photo),urls=[];let value=response(raw);
  const {store}=rig(async url=>{urls.push(url);return value;});
  await store.analyze(photo,{roiPoints:roi,sourceSize:size});assert.equal(evaluate(store).cost,100);
  value={ok:false,status:503,text:async()=>JSON.stringify({error:"DaCUP unavailable"})};
  const result=await store.analyze(photo,{roiPoints:roi,sourceSize:size});
  assert.equal(result.ok,false);assert.match(result.reason,/503.*DaCUP unavailable/);
  assert.deepEqual(urls,["/api/local-photo-analysis","/api/local-photo-analysis"]);
  assert.equal(evaluate(store).cost,null);assert.equal(evaluate(store).properties.demo_verdict,"unknown");
  assert.equal((await store.recalculate({roiPoints:roi})).ok,false);store.stop();
});

test("a newer narrow photo replaces the previous observation rather than merging old photographs",async()=>{
  let raw;const {store}=rig(async()=>response(raw));
  const clear=file(1),narrow=file(4);raw=await preview(clear);
  await store.analyze(clear,{roiPoints:roi,sourceSize:size});assert.equal(evaluate(store).denied,false);
  raw=await preview(narrow,{obstacle:true});
  const latest=await store.analyze(narrow,{roiPoints:roi,sourceSize:size});
  assert.equal(latest.ok,true);assert.equal(evaluate(store).denied,true);
  assert.equal(store.get("road-a").road.observations.length,1);
  assert.equal(store.get("road-a").road.observations[0].source_sha256,raw.source.sha256);store.stop();
});

test("ROI editing reuses the verified preview without another AI request or implicit ROI carry",async()=>{
  const photo=file(1),raw=await preview(photo,{obstacle:true});let calls=0;
  const {store}=rig(async()=>{calls++;return response(raw);});
  await store.analyze(photo,{roiPoints:roi,sourceSize:size});assert.equal(evaluate(store).denied,true);
  const fixed=[{x:230,y:80},{x:300,y:80},{x:300,y:320},{x:230,y:320}];
  const next=await store.recalculate({roiPoints:fixed,sourceSize:size});
  assert.equal(next.ok,true);assert.equal(calls,1);assert.equal(next.analysis.width_m,4);
  assert.deepEqual(next.analysis.scan.roi_points,fixed);
  store.cancel();assert.equal((await store.recalculate({roiPoints:fixed})).ok,false);
  assert.equal(evaluate(store).cost,null);store.stop();
});

test("different photo hash, dimensions and HTTP failure never reuse a previous clear result",async()=>{
  const photo=file(1),raw=await preview(photo);
  for(const invalid of [{...raw,source:{...raw.source,sha256:"b".repeat(64)}},
    {...raw,source:{...raw.source,width:800,height:800}},null]){
    let value=response(raw);const {store}=rig(async()=>value);
    await store.analyze(photo,{roiPoints:roi,sourceSize:size});assert.equal(evaluate(store).cost,100);
    value=invalid===null ? {ok:false,status:503,text:async()=>"{}"} : response(invalid);
    const result=await store.analyze(photo,{roiPoints:roi,sourceSize:size});
    assert.equal(result.ok,false);assert.equal(evaluate(store).cost,null);
    assert.equal(evaluate(store).properties.demo_verdict,"unknown");
    assert.equal(store.get("road-a").road.observations[0].width_m,null);store.stop();
  }
});

test("late responses cannot overwrite the new CCTV/road selection",async()=>{
  const photo=file(1),raw=await preview(photo);let resolve,signal;
  const {store}=rig(async(_url,options)=>{signal=options.signal;return new Promise(done=>{resolve=done;});});
  const pending=store.analyze(photo,{roiPoints:roi,sourceSize:size});await flush();
  store.setSelection({cameraId:"camera-b",roadId:"road-b",referenceWidth:4});
  assert.equal(signal.aborted,true);resolve(response(raw));
  const result=await pending;assert.equal(result.stale,true);
  assert.equal(store.get("road-b").road,null);
  assert.equal(store.get("road-a").road.observations[0].width_m,null);store.stop();
});

test("a canceled old response cannot overwrite a newer successful attachment",async()=>{
  const first=file(1),second=file(4),rawFirst=await preview(first),rawSecond=await preview(second,{obstacle:true});
  let resolve,count=0;
  const {store}=rig(async()=>++count===1 ? new Promise(done=>{resolve=done;}) : response(rawSecond));
  const pending=store.analyze(first,{roiPoints:roi,sourceSize:size});await flush();
  const latest=await store.analyze(second,{roiPoints:roi,sourceSize:size});assert.equal(latest.ok,true);
  resolve(response(rawFirst));assert.equal((await pending).stale,true);
  assert.equal(evaluate(store).denied,true);assert.equal(store.get("road-a").road.observations[0].source_sha256,rawSecond.source.sha256);
  store.stop();
});

test("selection reference changes and explicit cancel invalidate the current photo cache",async()=>{
  const photo=file(1),raw=await preview(photo),{store,original}=rig(async()=>response(raw));
  await store.analyze(photo,{roiPoints:roi,sourceSize:size});
  store.setSelection({cameraId:"camera-a",roadId:"road-a",referenceWidth:5});
  assert.equal(evaluate(store).cost,null);assert.equal((await store.recalculate({roiPoints:roi})).ok,false);
  store.clear("road-a");assert.equal(store.get("road-a"),original.get("road-a"));store.stop();
});

test("malformed manual ROI is unavailable while Node and browser adapters share the same result",async()=>{
  const photo=file(1),raw=await preview(photo),{store}=rig(async()=>response(raw));
  const expected=estimatePhotoWidth({preview:raw,reference_width_m:4,fixed_roi:roi});
  const result=await store.analyze(photo,{roiPoints:roi,sourceSize:size});
  assert.deepEqual(result.analysis,expected);
  const invalid=await store.recalculate({roiPoints:[]});
  assert.equal(invalid.ok,true);assert.equal(invalid.analysis.status,"unavailable");
  assert.equal(evaluate(store).cost,null);assert.match(invalid.reason,/고정 ROI/);store.stop();
});

test("analysis requires a selected CCTV/road and validates input bytes before HTTP",async()=>{
  let calls=0;const {store}=rig(async()=>{calls++;throw new Error("unexpected request");});
  store.setSelection(null);assert.equal((await store.analyze(file(1),{sourceSize:size})).ok,false);
  store.setSelection({cameraId:"camera-a",roadId:"road-a",referenceWidth:4});
  assert.equal((await store.analyze(new Blob([]),{sourceSize:size})).ok,false);
  assert.equal(calls,0);store.stop();
});

test("external cancellation and timeout cannot apply a late result as a successful road observation",async()=>{
  const photo=file(1),raw=await preview(photo);
  for(const method of ["signal","timeout"]){
    const external=new AbortController();let resolve,expire;
    const {store}=(()=>{
      const original=base();
      const store=createUploadedPhotoStore({baseStore:original,hash,imageSize:async()=>size,
        schedule:callback=>{expire=callback;return 1;},cancelTimer:()=>{},
        fetchImpl:async()=>new Promise(done=>{resolve=done;})});
      store.setSelection({cameraId:"camera-a",roadId:"road-a",referenceWidth:4});return {store};
    })();
    const pending=store.analyze(photo,{roiPoints:roi,sourceSize:size,signal:external.signal});
    await flush();
    if(method==="signal") external.abort(); else expire();
    resolve(response(raw));const result=await pending;
    assert.equal(result.ok,false);assert.equal(evaluate(store).cost,null);
    assert.equal(store.get("road-a").road.observations[0].width_m,null);store.stop();
  }
});
