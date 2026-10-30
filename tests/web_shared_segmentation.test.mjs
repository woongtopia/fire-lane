import assert from "node:assert/strict";
import test from "node:test";
import {createHash} from "node:crypto";
import {CITYSCAPES_CLASSES} from "../web/js/segmentation-preview.js";
import {renderSegmentationOverlay} from "../web/js/ui/photo-evidence.js";
const bytes=new TextEncoder().encode("synthetic source");
const preview=()=>({schema:"firelane.segmentation-preview.v1",source:{sha256:createHash("sha256").update(bytes).digest("hex"),width:4,height:3},
 model:{id:"nvidia/segformer-b0-finetuned-cityscapes-1024-1024",revision:"a8df754056355c08d3d8c9c4f5b5988e4bd2f676",weights_sha256:"1ed65f56d8c76fc7e11988ed5b7b4302e1c78706ea86583a54c1c9e07133c1d5",input_width:512,input_height:512,device:"cpu",weights_provenance:"synthetic fixture"},
 mask:{width:4,height:3,runs:[[0,6],[13,6]]},labels:CITYSCAPES_CLASSES.map(c=>c.name),inference_seconds:0.1,width_m:null,passability:null});
function setup(t,{width=4}={}){
 let closed=0,painted=null,decoded=0;
 t.mock.method(globalThis,"fetch",async()=>({ok:true,arrayBuffer:async()=>bytes.buffer}));
 const previous={document:globalThis.document,bitmap:globalThis.createImageBitmap};
 globalThis.createImageBitmap=async()=>{decoded++;return {width,height:3,close(){closed++;}};};
 globalThis.document={createElement:()=>({getContext:()=>({drawImage(){},createImageData:(w,h)=>({data:new Uint8ClampedArray(w*h*4)}),putImageData(p){painted=p.data;}}),toDataURL:()=>"data:image/png;base64,verified"})};
 t.after(()=>{if(previous.document===undefined)delete globalThis.document;else globalThis.document=previous.document;if(previous.bitmap===undefined)delete globalThis.createImageBitmap;else globalThis.createImageBitmap=previous.bitmap;});
 return {closed:()=>closed,painted:()=>painted,decoded:()=>decoded};
}
test("서버 SegFormer 라벨은 같은 사진 위에 원래 클래스 색으로 표시한다",async t=>{
 const rig=setup(t),result=await renderSegmentationOverlay("blob:source",preview());
 assert.match(result.caption,/서버 분석 저장본/);assert.match(result.url,/^data:image/);
 assert.deepEqual([...rig.painted().slice(0,4)],[...CITYSCAPES_CLASSES[0].color,130]);
 assert.deepEqual([...rig.painted().slice(24,28)],[...CITYSCAPES_CLASSES[13].color,130]);assert.equal(rig.closed(),1);
});
test("다른 사진 결과는 픽셀을 그리기 전에 해시로 거절한다",async t=>{
 const rig=setup(t),p=preview();p.source.sha256="0".repeat(64);
 await assert.rejects(renderSegmentationOverlay("blob:source",p),/해시 불일치/);assert.equal(rig.decoded(),0);assert.equal(rig.painted(),null);
});
test("원본 방향·크기가 다르면 그리지 않고 bitmap을 해제한다",async t=>{
 const rig=setup(t,{width:3});await assert.rejects(renderSegmentationOverlay("blob:source",preview()),/방향·크기/);assert.equal(rig.closed(),1);assert.equal(rig.painted(),null);
});
