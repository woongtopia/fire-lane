import assert from "node:assert/strict";
import test from "node:test";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import vm from "node:vm";
import {createUploadedPhotoStore} from "../web/js/road-assessment/uploaded-photo-store.js";
import {CITYSCAPES_CLASSES} from "../web/js/segmentation-preview.js";

globalThis.CONFIG=vm.runInNewContext(readFileSync(new URL("../web/config.js",import.meta.url),"utf8")+"\nCONFIG;");
const {JSDOM}=createRequire(import.meta.url)("jsdom");
const {createCctvAnalysis,createCctvAnalysisRouting,roiFromPercent,roiToPercent,analysisRoads,cctvRoadCandidates,registeredPhotoRegion}=await import("../web/js/ui/cctv-analysis.js");
const {photoWidthObservations}=await import("../web/js/demo/road-widths.js");
const {widthEdgePolicy}=await import("../web/js/road-assessment/width-policy.js");
const source={width:200,height:1000};
const points=[{x:20,y:100},{x:180,y:100},{x:190,y:900},{x:10,y:900}];
const hash="a".repeat(64);
const regionConfig=()=>({schema:"firelane.cctv-analysis-regions.v1",kind:"unverified_local_experiment",regions:[{
  source_sha256:hash,source_width:200,source_height:1000,road_id:"road",normalized:true,
  points:points.map(point=>({x:point.x/source.width,y:point.y/source.height})),evidence:"합성 등록 영역 시험"}]});
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test("명시한 퍼센트 영역은 원본 좌표와 수평 단면을 보존하며 결측·교차를 거절한다",()=>{
  const percentages=roiToPercent(points,source);
  assert.deepEqual(roiFromPercent(percentages,source).points,points);
  assert.equal(roiFromPercent(["",90,10,5,95,90],source).status,"invalid");
  assert.equal(roiFromPercent([90,10,10,5,95,90],source).status,"invalid");
  assert.equal(roiFromPercent(null,source).status,"invalid");
  assert.equal(roiFromPercent([10,90,10,5,101,90],source).status,"invalid");
});

const feature=(id,width=5,kind)=>({type:"Feature",geometry:{type:"LineString",coordinates:[[0,0],[1,1]]},
  properties:{seg_uid:id,road_name:"합성 도로",width_min_m:width,kind}});
test("도로 목록은 기존 ID와 기준폭만 쓰며 폭 결측과 아파트 후보를 구분한다",()=>{
  assert.deepEqual(analysisRoads([feature("road"),feature("missing",null),feature("candidate",5,"apartment_candidate")])
    .map(road=>[road.id,road.referenceWidth]),[["missing",null],["road",5]]);
});

test("등록 실험 영역은 SHA·크기·도로의 단일 일치만 허용한다",()=>{
  const config=regionConfig(),original={...source,sha256:hash};
  assert.deepEqual(registeredPhotoRegion(config,original,"road").points,points);
  assert.equal(registeredPhotoRegion(config,{...original,sha256:"b".repeat(64)},"road"),null);
  assert.equal(registeredPhotoRegion(config,{...original,width:201},"road"),null);
  assert.equal(registeredPhotoRegion(config,{...original,height:1001},"road"),null);
  assert.equal(registeredPhotoRegion(config,original,"road-b"),null);
  const duplicate=structuredClone(config);duplicate.regions.push(duplicate.regions[0]);
  assert.equal(registeredPhotoRegion(duplicate,original,"road"),null);
  const tilted=structuredClone(config);tilted.regions[0].points[1].y+=.01;
  assert.equal(registeredPhotoRegion(tilted,original,"road"),null);
});

function result(width=4){
  return {ok:true,analysis:{status:width===null?"unavailable":"estimated",width_m:width,
    reason:width===null?"합성 자동 ROI 실패":"합성 분할 시험",scan:{roi_points:points}},
    decoded:{source:{...source,sha256:hash},width:2,height:2,labels:new Uint8Array([0,0,0,0])}};
}

function setup(t,{analyzeResult=result(),regions=null,catalog=null,cctvFeatures=[],
  sourceSize=source,injectedStore=null,roadWidth=5}={}){
  const dom=new JSDOM('<!doctype html><section id="cctv-analysis"></section>',{url:"http://127.0.0.1:8072/index.html"});
  const originals=new Map(["document","window","Option","Image","URL"].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  Object.assign(globalThis,{document:dom.window.document,window:dom.window,Option:dom.window.Option,
    Image:class{naturalWidth=sourceSize.width;naturalHeight=sourceSize.height;async decode(){}},
    URL:{createObjectURL:()=>"blob:synthetic-photo",revokeObjectURL(){}}});
  dom.window.HTMLCanvasElement.prototype.getContext=()=>({
    createImageData:(w,h)=>({data:new Uint8ClampedArray(w*h*4)}),putImageData(){}});
  let selected="camera-a",selectionListener=null,catalogListener=null;
  const calls={cancel:0,clear:[],analyze:[],recalculate:[],selection:[],roadSelection:[],picking:[]};
  let currentCatalog=catalog || {status:"ready",groups:["camera-a","camera-b"].map(siteId=>({siteId,
    photos:[{url:"a.png"},{url:"b.png"}]})),roadLinks:new Map([["a.png","road"],["b.png","road-b"]])};
  const photos={getSelectedSiteId:()=>selected,getCatalog:()=>currentCatalog,
    subscribeSelection(callback){selectionListener=callback;return ()=>{selectionListener=null;};},
    subscribeCatalog(callback){catalogListener=callback;return ()=>{catalogListener=null;};},
    select(id){selected=id;selectionListener?.(id);},openSite(){},
    updateCatalog(catalog){currentCatalog=catalog;catalogListener?.();}};
  const store=injectedStore || {cancel(){calls.cancel++;},clear(id){calls.clear.push(id);},
    setSelection(value){calls.selection.push(value);},
    async analyze(file,options){calls.analyze.push({file,options});return await analyzeResult;},
    async recalculate(options){calls.recalculate.push(options);return result(3);}};
  const panel=createCctvAnalysis({container:document.querySelector("section"),photos,photoStore:store,
    getFeatures:()=>[feature("road",roadWidth),feature("road-b",roadWidth)],getCctvs:()=>cctvFeatures,loadRegions:async()=>regions,
    getCandidateRadius:()=>25,onRoadSelection:value=>calls.roadSelection.push(value),onPickRoad:active=>calls.picking.push(active)});
  const el=id=>document.querySelector(`#ca-${id}`),change=node=>node.dispatchEvent(new dom.window.Event("change"));
  const selectRoad=id=>{el("road").value=id;change(el("road"));};
  const chooseFile=async (name,file={name,type:"image/png"})=>{
    Object.defineProperty(el("file"),"files",{configurable:true,value:[file]});
    change(el("file"));await tick();return file;
  };
  t.after(()=>{
    panel.destroy();dom.window.close();
    for(const [key,descriptor] of originals){if(descriptor) Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}
  });
  return {el,calls,photos,store,panel,selectRoad,chooseFile,tick,dom,get subscribers(){return [selectionListener,catalogListener];}};
}

test("새 사진 pending의 경로 변경은 CCTV·도로·파일 선택을 지우지 않고 일반 OD 정리는 유지한다",async t=>{
  const rig=setup(t);rig.selectRoad("road");
  let selection={cameraId:"camera-a",roadId:"road"},closed=0;
  const context=createCctvAnalysisRouting({closeScopedPhotos(){closed++;rig.photos.select(null);}},
    {getSelection:()=>selection});
  const routing={refresh(options){assert.deepEqual(options,{frame:false});context.photos.closeScopedPhotos();}};
  // The real cancel() publishes the pending observation synchronously.
  const originalCancel=rig.store.cancel;
  rig.store.cancel=()=>{originalCancel();context.refresh(routing);};
  await rig.chooseFile("pending.png");
  assert.equal(rig.calls.cancel,1);
  assert.equal(closed,0);assert.equal(rig.el("road").value,"road");assert.equal(rig.el("analyze").disabled,false);
  context.photos.closeScopedPhotos();assert.equal(closed,1);assert.equal(rig.el("road").value,"");
  selection=null;context.refresh(routing);assert.equal(closed,2,"첨부 선택이 없으면 AI 갱신도 원래 정리를 수행한다");
});

test("CCTV·도로 단순 선택은 기존 결과를 무효화하지 않고 분석은 선택 사진·도로로만 요청한다",async t=>{
  const rig=setup(t);
  assert.equal(rig.el("road").value,"");assert.equal(rig.el("file").disabled,true);
  rig.selectRoad("road");rig.selectRoad("road-b");assert.equal(rig.calls.cancel,0);
  const file=await rig.chooseFile("synthetic.png");assert.equal(rig.calls.cancel,1);
  rig.el("analyze").click();await tick();
  assert.equal(rig.calls.analyze.length,1);assert.equal(rig.calls.analyze[0].file,file);
  assert.deepEqual(rig.calls.analyze[0].options.sourceSize,source);
  assert.equal(rig.calls.analyze[0].options.roiPoints,null);
  assert.deepEqual(rig.calls.selection.at(-1),{cameraId:"camera-a",roadId:"road-b",referenceWidth:5});
  assert.equal(rig.el("result").dataset.status,"estimated");assert.match(rig.el("status").textContent,/출발·도착은 유지/);
  rig.el("roi-apply").click();await tick();
  assert.equal(rig.calls.analyze.length,1,"영역 재계산은 모델 요청을 추가하지 않는다");
  assert.equal(rig.calls.recalculate.length,1);
  assert.deepEqual(rig.calls.recalculate[0].roiPoints,points);
});

test("ROI 재사용은 사용자 확인 때만 허용하고 다른 CCTV 선택은 파일·영역을 초기화한다",async t=>{
  const rig=setup(t);rig.selectRoad("road");await rig.chooseFile("first.png");
  rig.el("analyze").click();await tick();
  assert.equal(rig.el("reuse").checked,false);
  rig.el("reuse").checked=true;await rig.chooseFile("same-view.png");
  rig.el("analyze").click();await tick();
  assert.deepEqual(rig.calls.analyze.at(-1).options.roiPoints,points);
  rig.photos.select("camera-b");
  assert.equal(rig.el("road").value,"");assert.equal(rig.el("reuse").checked,false);
  assert.equal(rig.el("roi-far-left").value,"");assert.equal(rig.el("stage").hidden,true);
});

test("늦은 이전 사진 응답은 새 CCTV와 도로의 화면에 게시하지 않는다",async t=>{
  let finish;const rig=setup(t,{analyzeResult:new Promise(resolve=>{finish=resolve;})});
  rig.selectRoad("road");await rig.chooseFile("old.png");rig.el("analyze").click();
  rig.photos.select("camera-b");finish(result());await tick();
  assert.match(rig.el("result").textContent,/결과 없음/);assert.equal(rig.el("stage").hidden,true);
  assert.equal(rig.el("analyze").disabled,true);assert.equal(rig.el("road").value,"");
});

test("실제 분할 성공도 폭 미산출이면 성공 폭으로 표시하지 않고 ROI 수정은 허용한다",async t=>{
  const rig=setup(t,{analyzeResult:result(null)});rig.selectRoad("road");await rig.chooseFile("unknown.png");
  rig.el("analyze").click();await tick();
  assert.equal(rig.el("result").dataset.status,"unavailable");assert.match(rig.el("result").textContent,/폭 미산출/);
  assert.equal(rig.el("roi-apply").disabled,false);assert.match(rig.el("status").textContent,/미확인/);
});

test("큰 사진의 한 행 ROI는 실제 저장소·지도·UI에서 미산출이고 두 행으로 넓히면 재추론 없이 복구한다",async t=>{
  // Synthetic model masks reproduce the review's accepted image/mask sizes.
  // This exercises the real UI -> store -> minimum -> GIS/route path, not model accuracy.
  const sourceSize={width:7680,height:4320},width=1024,height=576;
  const photo=new Blob([new Uint8Array([1,2,3])],{type:"image/png"});
  const digest=async bytes=>createHash("sha256").update(new Uint8Array(bytes)).digest("hex");
  const original={...sourceSize,sha256:await digest(await photo.arrayBuffer())};
  const preview={schema:"firelane.segmentation-preview.v1",source:original,
    width_m:null,passability:null,inference_seconds:0,
    labels:CITYSCAPES_CLASSES.map(item=>item.name),mask:{width,height,runs:[[0,width*height]]},
    model:{id:"nvidia/segformer-b0-finetuned-cityscapes-1024-1024",
      revision:"a8df754056355c08d3d8c9c4f5b5988e4bd2f676",
      weights_sha256:"1ed65f56d8c76fc7e11988ed5b7b4302e1c78706ea86583a54c1c9e07133c1d5",
      input_width:512,input_height:512,device:"cpu",weights_provenance:"synthetic test"}};
  const obstacles={schema:"firelane.obstacle-mask.v1",source:original,
    model:"DaCUP-woinpaint",threshold:.5,mask:{width,height,runs:[[0,width*height]]}};
  let requests=0;
  const store=createUploadedPhotoStore({hash:digest,imageSize:async()=>sourceSize,
    baseStore:{get:()=>({connection:"online",road:null}),subscribe:()=>()=>{}},
    fetchImpl:async()=>{requests++;return {ok:true,status:200,text:async()=>JSON.stringify({preview,obstacles})};}});
  const rig=setup(t,{sourceSize,injectedStore:store,roadWidth:4});t.after(()=>store.stop());
  rig.selectRoad("road");await rig.chooseFile("synthetic-8k.png",photo);
  const setRoi=bottom=>{
    const values=roiToPercent([{x:100,y:80},{x:900,y:80},{x:900,y:bottom},{x:100,y:bottom}],sourceSize);
    for(const [i,key] of ["far-left","far-right","far-y","near-left","near-right","near-y"].entries()){
      const input=rig.el(`roi-${key}`);input.value=values[i];
      input.dispatchEvent(new rig.dom.window.Event("input"));
    }
    assert.equal(roiFromPercent(values,sourceSize).status,"ready");
  };
  const policy=()=>widthEdgePolicy(2.5,{photoStore:store})(
    {seg_uid:"road",width_min_m:4,verdict:"clear"},{meters:100});
  const unavailable=()=>{
    const observation=store.get("road").road.observations[0];
    assert.equal(observation.status,"unavailable");assert.equal(observation.width_m,null);
    assert.equal(observation.bottleneck,null);assert.equal(observation.scan,null);
    assert.equal(photoWidthObservations("road",4,store).observations.length,0);
    assert.equal(policy().cost,null);assert.equal(policy().properties.demo_verdict,"unknown");
    assert.equal(rig.el("result").dataset.status,"unavailable");
    assert.match(rig.el("result").textContent,/폭 미산출/);
    assert.match(rig.el("status").textContent,/미확인/);
    assert.doesNotMatch(rig.el("status").textContent,/반영했습니다/);
  };
  setRoi(91);rig.el("analyze").click();await tick();unavailable();
  assert.equal(rig.el("roi-apply").disabled,false);
  setRoi(94);rig.el("roi-apply").click();await tick();
  assert.equal(store.get("road").road.observations[0].scan.rows_checked,2);
  assert.equal(photoWidthObservations("road",4,store).kind,"complete");
  assert.equal(policy().cost,100);assert.equal(policy().properties.demo_verdict,"clear");
  assert.equal(rig.el("result").dataset.status,"estimated");
  assert.match(rig.el("result").textContent,/4\.000 m/);
  setRoi(91);rig.el("roi-apply").click();await tick();unavailable();
  assert.equal(requests,1,"ROI 수정은 두 모델의 같은 결과를 재사용한다");
});

test("사진 네 점 클릭은 먼·가까운 단면을 각각 수평으로 맞춘다",async t=>{
  const rig=setup(t);rig.selectRoad("road");await rig.chooseFile("manual.png");
  rig.el("stage").getBoundingClientRect=()=>({left:0,top:0,width:200,height:1000});
  rig.el("roi-pick").click();
  for(const [x,y] of [[20,100],[180,110],[190,900],[10,890]])
    rig.el("stage").dispatchEvent(new rig.dom.window.MouseEvent("click",{clientX:x,clientY:y}));
  const inputs=["far-left","far-right","far-y","near-left","near-right","near-y"].map(key=>rig.el(`roi-${key}`).value);
  assert.deepEqual(roiFromPercent(inputs,source).points,points);
});

test("등록 영역은 실제 분할 뒤 재계산만 하며 사용자 수동 영역을 덮지 않는다",async t=>{
  const rig=setup(t,{regions:regionConfig()});rig.selectRoad("road");await rig.chooseFile("registered.png");
  rig.el("analyze").click();await tick();
  assert.equal(rig.calls.analyze.length,1);assert.equal(rig.calls.recalculate.length,1);
  assert.deepEqual(rig.calls.recalculate[0].roiPoints,points);
  assert.match(rig.el("region-source").textContent,/등록된 실험 측정영역 적용/);
  rig.el("roi-far-left").value="15";rig.el("roi-far-left").dispatchEvent(new rig.dom.window.Event("input"));
  rig.el("analyze").click();await tick();
  assert.equal(rig.calls.analyze.length,2);assert.equal(rig.calls.recalculate.length,1);
  assert.equal(rig.calls.analyze[1].options.roiPoints[0].x,30);
  assert.match(rig.el("region-source").textContent,/사용자가 지정/);
});

test("다른 CCTV 선택은 이전 성공 도로를 사진 교체로 무효화하지 않는다",async t=>{
  const rig=setup(t);rig.selectRoad("road");await rig.chooseFile("first-camera.png");
  rig.el("analyze").click();await tick();
  const cancelled=rig.calls.cancel;
  rig.photos.select("camera-b");rig.selectRoad("road-b");
  assert.equal(rig.calls.cancel,cancelled,"단순 선택 변경은 store.setSelection에 맡긴다");
  assert.deepEqual(rig.calls.selection.at(-1),{cameraId:"camera-b",roadId:"road-b",referenceWidth:5});
});

test("사진 확대는 사이드바의 잘림을 벗어나며 접을 때 원래 위치로 돌아온다",t=>{
  const rig=setup(t),panel=document.querySelector("#cctv-analysis"),marker=panel.previousSibling;
  const sidebar=document.createElement("aside");panel.before(sidebar);
  // The home marker and original panel both belong to the sidebar.
  sidebar.append(marker,panel);
  rig.el("expand").click();assert.equal(panel.parentElement,document.body);assert.equal(panel.classList.contains("ca-expanded"),true);
  rig.el("expand").click();assert.equal(panel.parentElement,sidebar);assert.equal(panel.classList.contains("ca-expanded"),false);
});

const catalogFor=ids=>({status:"ready",groups:[{siteId:"camera-a",photos:ids.map((id,index)=>({url:`${index}.png`}))}],
  roadLinks:new Map(ids.map((id,index)=>[`${index}.png`,id]))});

test("등록 단일 도로는 자동 연결하고 여러 연결은 해당 도로만 지도 후보로 전달한다",t=>{
  const rig=setup(t,{catalog:catalogFor(["road"])});
  assert.equal(rig.el("road").value,"road");assert.equal(rig.el("file").disabled,false);
  assert.equal(rig.el("road").hidden,true);assert.equal(rig.calls.selection.at(-1).roadId,"road");
  assert.match(rig.el("road-basis").textContent,/등록 사진이 연결된 도로를 자동 선택/);
  assert.deepEqual(rig.calls.roadSelection.at(-1).candidateRoadIds,["road"]);
  assert.equal([...rig.el("road").options].some(option=>option.textContent.includes("road")),false,"도로 ID를 화면에 표시하지 않는다");
  rig.photos.select("camera-b");rig.photos.updateCatalog({status:"loading",groups:[],roadLinks:new Map()});
  rig.photos.select("camera-a");assert.equal(rig.el("file").disabled,true);
  rig.photos.updateCatalog(catalogFor(["road","road-b"]));
  assert.equal(rig.el("road").value,"");assert.equal(rig.el("file").disabled,true);
  assert.equal(rig.el("road").options.length,3);
  assert.deepEqual(rig.calls.roadSelection.at(-1).candidateRoadIds,["road","road-b"]);
  assert.equal(rig.calls.roadSelection.at(-1).roadId,null);
  rig.selectRoad("road-b");assert.equal(rig.el("file").disabled,false);
});

test("미등록 CCTV는 실제 선분의 최근접 도로를 추천하며 반경 밖 도로는 후보에 넣지 않는다",()=>{
  const center=[126.92,35.151],latScale=111320,lngScale=latScale*Math.cos(center[1]*Math.PI/180);
  const line=(id,y)=>({...feature(id),geometry:{type:"LineString",coordinates:[
    [center[0]-100/lngScale,center[1]+y/latScale],[center[0]+100/lngScale,center[1]+y/latScale]]}});
  const camera={type:"Feature",geometry:{type:"Point",coordinates:center},properties:{cctv_site_id:"camera-a"}};
  const actual=[line("far",60),line("near",4),line("other",19)];
  const proposed=cctvRoadCandidates({cameraId:"camera-a",catalog:{status:"ready",groups:[],roadLinks:new Map()},
    features:actual,cctvFeatures:[camera],radiusM:25});
  assert.equal(proposed.suggestedId,"near");assert.deepEqual(proposed.roads.map(road=>road.id),["near","other"]);
  assert.match(proposed.reason,/촬영 도로는 미확인/);
  const registered=cctvRoadCandidates({cameraId:"camera-a",catalog:catalogFor(["other"]),
    features:actual,cctvFeatures:[camera],radiusM:25});
  assert.equal(registered.suggestedId,"other","등록 연결은 최근접 추정보다 우선한다");
});

test("지도 도로 선택은 전체 목록 없이 명시한 도로를 연결하고 취소·CCTV 변경 때 선택 모드를 끝낸다",t=>{
  const rig=setup(t,{catalog:catalogFor(["road"])});
  rig.el("road-pick").click();assert.equal(rig.panel.isPickingRoad(),true);assert.equal(rig.calls.picking.at(-1),true);
  assert.equal(rig.panel.selectRoad("road-b",{reason:"지도에서 직접 선택"}),true);
  assert.equal(rig.el("road").value,"road-b");assert.match(rig.el("road-basis").textContent,/지도에서 직접 선택/);
  assert.equal(rig.panel.isPickingRoad(),false);
  assert.equal(rig.panel.selectRoad("nonexistent"),false);
  rig.el("road-pick").click();rig.panel.cancelRoadPick();assert.equal(rig.el("road-pick").getAttribute("aria-pressed"),"false");
  rig.el("road-pick").click();rig.photos.select("camera-b");assert.equal(rig.panel.isPickingRoad(),false);
});
