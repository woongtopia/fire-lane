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
