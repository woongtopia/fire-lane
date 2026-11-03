import test from "node:test";
import assert from "node:assert/strict";
import {CITYSCAPES_CLASSES} from "../web/js/segmentation-preview.js";
import {decodeEvidence} from "../web/js/ui/photo-evidence.js";
const preview = () => ({
  schema:"firelane.segmentation-preview.v1",
  source:{sha256:"a".repeat(64),width:400,height:300},
  model:{id:"nvidia/segformer-b0-finetuned-cityscapes-1024-1024",
    revision:"a8df754056355c08d3d8c9c4f5b5988e4bd2f676",
    weights_sha256:"1ed65f56d8c76fc7e11988ed5b7b4302e1c78706ea86583a54c1c9e07133c1d5",
    input_width:512,input_height:512,device:"cpu",weights_provenance:"합성 검사 설정"},
  mask:{width:4,height:3,runs:[[0,3],[13,2],[2,7]]},
  labels:CITYSCAPES_CLASSES.map(item=>item.name),inference_seconds:0.25,
  width_m:null,passability:null,
});

const photoUrl="./assets/demo/cctv/test.jpg", hash="a".repeat(64);
function payload(){
 const p=preview();
 return {schema:"firelane.photo-evidence.v1",preview:p,
 obstacles:{schema:"firelane.obstacle-mask.v1",model:"DaCUP-woinpaint",threshold:.5,source:{...p.source},mask:{width:4,height:3,runs:[[0,6],[1,6]]}},
 observation:{photo_url:photoUrl,source_sha256:hash,source:{...p.source},status:"estimated",reference_width_m:4,width_m:1,ratio:.25,
 method:"connected-road-minimum-v1",measurement_kind:"image_roi_minimum",selection_policy:"widest_complete_corridor",
 scan:{mask_y_start:0,mask_y_end:2,rows_checked:3,roi_points:[{x:0,y:0},{x:400,y:0},{x:400,y:300},{x:0,y:300}]},
 bottleneck:{kind:"row",mask_y:1,mask_y_other:null,reference_line:[{x:0,y:150},{x:400,y:150}],free_line:[{x:100,y:150},{x:200,y:150}],total_px:400,free_px:100,ratio:.25},
 diagnostics:{branch_rows:0,dead_end_runs:0,far_endpoint_count:1,multiple_complete_paths:false}}};
}
test("display uses original RLE and measured endpoints without mutation",()=>{
 const p=payload(),before=structuredClone(p),r=decodeEvidence(p,photoUrl,hash);
 assert.deepEqual([...r.blocked],[0,0,0,0,0,0,1,1,1,1,1,1]);
 assert.deepEqual(r.observation.bottleneck.free_line,[{x:100,y:150},{x:200,y:150}]);
 assert.deepEqual(p,before);
});
test("different photo, corrupt mask and inconsistent measurement cannot be displayed",()=>{
 for(const mutate of [p=>p.observation.photo_url="other",p=>p.preview.source.sha256="b".repeat(64),
 p=>p.obstacles.mask.runs=[[0,11]],p=>p.obstacles.mask.width=8,p=>p.observation.bottleneck.free_line[1].x=250]){
  const p=payload();mutate(p);assert.throws(()=>decodeEvidence(p,photoUrl,hash));
 }
});
test("unavailable width keeps masks but no fabricated measurement",()=>{
 const p=payload();Object.assign(p.observation,{status:"unavailable",width_m:null,bottleneck:null,scan:null,ratio:null});
 assert.equal(decodeEvidence(p,photoUrl,hash).observation.bottleneck,null);
 delete p.preview;assert.throws(()=>decodeEvidence(p,photoUrl,hash));
});

/* 공통 API(simulation) 사진: 저장된 결과만 조회하고, 같은 원본 해시일 때만 그린다(DECISIONS §395). */
const {createHash} = await import("node:crypto");
const {renderSharedPhotoEvidence,sharedResultTarget,SHARED_DACUP_MISSING} = await import("../web/js/ui/photo-evidence.js");
const photoBytes = Buffer.from("synthetic simulation photo bytes");
const photoHash = createHash("sha256").update(photoBytes).digest("hex");
const sourceUrl = `data:image/png;base64,${photoBytes.toString("base64")}`;
const sharedPhoto = (extra={}) => ({shared:true,dataset:"simulation",photoId:"photo-1",version:1,roadId:"road-1",...extra});
function sharedRecords(hash=photoHash){
  const p=payload(),segmentation={...p.preview,source:{...p.preview.source,sha256:hash}};
  const {photo_url,source_sha256,...observation}=p.observation;
  return {segmentation,measurement:{schema:"firelane.photo-width.v2",...observation,source:{...segmentation.source},
    human_confirmed:false,review_required:true,whole_road_minimum_width_m:null,passability:null},
    obstacles:{...p.obstacles,source:{...segmentation.source}}};
}
function canvasStub(t){
  const drawn=[];
  const context=new Proxy({createImageData:(w,h)=>({data:new Uint8ClampedArray(w*h*4)})},
    {get:(target,key)=>key in target ? target[key] : (...args)=>drawn.push([key,...args])});
  // Node에는 화면 그리기 API가 없어 크기만 맞춘 합성 그림판으로 바꾼다.
  globalThis.createImageBitmap=async()=>({width:400,height:300,close(){}});
  globalThis.document={createElement:()=>({getContext:()=>context,toDataURL:()=>"data:image/png;base64,ZHJhd24="})};
  t.after(()=>{delete globalThis.document;delete globalThis.createImageBitmap;});
  return drawn;
}
const recorder = (records,{missing=[]}={}) => {
  const calls=[];
  return {calls,fetchRecord:async(resultId,kind)=>{
    calls.push([resultId,kind]);
    if(missing.includes(kind))throw Object.assign(new Error(`이 분석 결과에는 저장된 ${kind==="measurement" ? "측정 근거" : "분석 그림"}가 없습니다.`),{status:404});
    return structuredClone(records[kind]);
  }};
};

test("공유 사진 결과 ID는 현재 완료 분석 → 촬영 항목 → 도로 게시 결과 순서로 찾는다",()=>{
  assert.deepEqual(sharedResultTarget(sharedPhoto({captureItem:{analysis_status:"succeeded",analysis_result_id:"capture-result"},
    analysis:{photo_id:"photo-1",status:"succeeded",result:{analysis_result_id:"job-result"}}}),"published"),{resultId:"job-result"});
  assert.deepEqual(sharedResultTarget(sharedPhoto({captureItem:{analysis_status:"succeeded",analysis_result_id:"capture-result"}}),
    "published"),{resultId:"capture-result"});
  assert.deepEqual(sharedResultTarget(sharedPhoto({analysis:{photo_id:"photo-1",status:"succeeded",
    result:{analysis_result_id:"job-result"}}}),"published"),{resultId:"job-result"});
  assert.deepEqual(sharedResultTarget(sharedPhoto(),"published"),{resultId:"published"});
  assert.match(sharedResultTarget(sharedPhoto({analysis:{photo_id:"photo-1",status:"running",result:null}}),"published").reason,/분석 중/);
  assert.match(sharedResultTarget(sharedPhoto({captureItem:{analysis_status:"pending"}}),"published").reason,/대기/);
  assert.match(sharedResultTarget(sharedPhoto(),null).reason,/^재분석 필요/);
  // 다른 사진의 분석 응답이나 바뀐 사진의 이전 분석은 쓰지 않는다.
  assert.deepEqual(sharedResultTarget(sharedPhoto({analysis:{photo_id:"other",result:{analysis_result_id:"x"}}}),null).resultId,undefined);
  assert.deepEqual(sharedResultTarget(sharedPhoto({analysis:{photo_id:"photo-1",is_current:false,result:{analysis_result_id:"x"}}}),null).resultId,undefined);
});

for(const mode of ["segformer","dacup","measurement"]){
test(`${mode}: 오래되거나 미완료인 사진 분석은 게시 결과로 우회해 그리지 않는다`,async()=>{
  for(const change of [{is_current:false},{photo_id:"other"},{version:2},{status:"running"},
    {status:"poll_timeout"},{result:{analysis_result_id:"old",road_segment_id:"other"}},{result:null}]){
    const analysis={photo_id:"photo-1",version:1,status:"succeeded",result:{analysis_result_id:"old"},...change};
    const result=await renderSharedPhotoEvidence({photo:sharedPhoto({analysis}),sourceUrl,mode,publishedResultId:"published",
      fetchRecord:()=>assert.fail("현재 사진에 연결되지 않은 분석 기록은 요청하지 않는다")});
    assert.equal(result.url,null);
    assert.ok(result.caption);
  }
});
}

test("SegFormer 보기는 분할 기록만 조회해 그리고 DaCUP·측정 근거를 요구하지 않는다",async t=>{
  const drawn=canvasStub(t),api=recorder(sharedRecords(),{missing:["measurement"]});
  const result=await renderSharedPhotoEvidence({photo:sharedPhoto(),sourceUrl,mode:"segformer",publishedResultId:"result-1",fetchRecord:api.fetchRecord});
  assert.deepEqual(api.calls,[["result-1","segmentation"]]);
  assert.equal(result.url,"data:image/png;base64,ZHJhd24=");
  assert.match(result.caption,/SegFormer B0[\s\S]*결과 result-1/);
  assert.ok(drawn.some(([name])=>name==="putImageData"));
});

test("측정선 보기는 저장된 ROI·병목 좌표를 그대로 그리고 다시 계산하지 않는다",async t=>{
  const drawn=canvasStub(t),api=recorder(sharedRecords());
  const result=await renderSharedPhotoEvidence({photo:sharedPhoto(),sourceUrl,mode:"measurement",publishedResultId:"result-1",fetchRecord:api.fetchRecord});
  assert.deepEqual(api.calls.map(([,kind])=>kind).sort(),["measurement","segmentation"]);
  assert.match(result.caption,/GIS 4\.00m × \(100\.0 \/ 400\.0px\) = 1\.000m/);
  assert.match(result.caption,/A \(100\.0, 150\.0\) → B \(200\.0, 150\.0\)/);
  // 원본 400×300 좌표를 4×3 마스크 격자로만 옮긴다: A(100,150) → (1,1.5).
  assert.ok(drawn.some(([name,x,y])=>name==="arc" && x===1 && y===1.5));
});

test("기록 없는 과거 결과는 재분석 필요, 다른 사진의 결과는 겹쳐 그리지 않는다",async t=>{
  canvasStub(t);
  const missing=recorder(sharedRecords(),{missing:["measurement"]});
  const old=await renderSharedPhotoEvidence({photo:sharedPhoto(),sourceUrl,mode:"measurement",publishedResultId:"old",fetchRecord:missing.fetchRecord});
  assert.equal(old.url,null);
  assert.equal(old.caption,"재분석 필요 · 이 분석 결과에는 저장된 측정 근거가 없습니다.");
  const other=recorder(sharedRecords("b".repeat(64)));
  const mismatch=await renderSharedPhotoEvidence({photo:sharedPhoto(),sourceUrl,mode:"segformer",publishedResultId:"newer",fetchRecord:other.fetchRecord});
  assert.equal(mismatch.url,null);
  assert.match(mismatch.caption,/^재분석 필요 · 결과 newer는 다른 사진/);
  const reused=await renderSharedPhotoEvidence({photo:sharedPhoto({captureItem:{analysis_status:"reused",analysis_result_id:"prior",analysis_photo_id:"photo-0"}}),
    sourceUrl,mode:"segformer",fetchRecord:other.fetchRecord});
  assert.match(reused.caption,/이전 분석 재사용 · 분석 원본 사진 photo-0/);
  const records=sharedRecords();records.measurement.bottleneck.free_line[1].x=250;
  await assert.rejects(renderSharedPhotoEvidence({photo:sharedPhoto(),sourceUrl,mode:"measurement",publishedResultId:"r",
    fetchRecord:recorder(records).fetchRecord}),/측정선 근거가 유효하지 않습니다/);
});

test("DaCUP 보기는 SegFormer + DaCUP 결과에 저장된 장애물 마스크를 그대로 그린다",async t=>{
  const drawn=canvasStub(t),api=recorder(sharedRecords());
  const result=await renderSharedPhotoEvidence({photo:sharedPhoto(),sourceUrl,mode:"dacup",publishedResultId:"dacup-result",fetchRecord:api.fetchRecord});
  assert.deepEqual(api.calls.map(([,kind])=>kind).sort(),["obstacles","segmentation"]);
  assert.match(result.caption,/^DaCUP · 빨강=장애물 의심 영역[\s\S]*결과 dacup-result/);
  // 저장 마스크 [[0,6],[1,6]]의 아래 6칸만 빨강으로 칠한다(알파 180).
  const [,image]=drawn.find(([name])=>name==="putImageData");
  assert.deepEqual(Array.from({length:12},(_,i)=>image.data[i*4+3]),[0,0,0,0,0,0,180,180,180,180,180,180]);
  const other=sharedRecords();other.obstacles.source.sha256="b".repeat(64);
  await assert.rejects(renderSharedPhotoEvidence({photo:sharedPhoto(),sourceUrl,mode:"dacup",publishedResultId:"r",
    fetchRecord:recorder(other).fetchRecord}),/사진 해시 또는 마스크 좌표/);
});

test("다른 사진의 결과를 현재 사진의 DaCUP 미사용으로 설명하지 않는다",async()=>{
  const other=recorder(sharedRecords("b".repeat(64)),{missing:["obstacles"]});
  const dacup=await renderSharedPhotoEvidence({photo:sharedPhoto(),sourceUrl,mode:"dacup",publishedResultId:"newer",fetchRecord:other.fetchRecord});
  assert.equal(dacup.url,null);assert.match(dacup.caption,/다른 사진/);assert.notEqual(dacup.caption,SHARED_DACUP_MISSING);
});

test("SegFormer만 쓴 결과의 DaCUP 보기와 real 사진은 그림을 만들지 않는다",async()=>{
  const segformerOnly=recorder(sharedRecords(),{missing:["obstacles"]});
  const dacup=await renderSharedPhotoEvidence({photo:sharedPhoto(),sourceUrl,mode:"dacup",publishedResultId:"r",fetchRecord:segformerOnly.fetchRecord});
  assert.deepEqual(dacup,{url:null,caption:SHARED_DACUP_MISSING});
  const api=recorder(sharedRecords());
  await assert.rejects(renderSharedPhotoEvidence({photo:sharedPhoto({dataset:"real"}),sourceUrl,mode:"segformer",
    publishedResultId:"r",fetchRecord:api.fetchRecord}),/simulation/);
  assert.deepEqual(api.calls,[]);
});
