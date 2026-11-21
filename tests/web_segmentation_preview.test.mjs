import assert from "node:assert/strict";
import test from "node:test";
import {CITYSCAPES_CLASSES,decodeSegmentationPreview,makeSegmentationRgba}
  from "../web/js/segmentation-preview.js";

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
const rejected = mutate => {
  const raw=preview();mutate(raw);assert.throws(()=>decodeSegmentationPreview(raw),/[가-힣]/);
};

test("B2 evidence is accepted without allowing B0/B2 identity mixing",()=>{
  const raw=preview();
  raw.model.id="nvidia/segformer-b2-finetuned-cityscapes-1024-1024";
  assert.throws(()=>decodeSegmentationPreview(raw));
  raw.model.revision="0c7deb3b8c00f93d13c5e2d69763810e2114df0d";
  raw.model.weights_sha256="9da37afadcec53d31c5f5c5c8a4eedd6b9d04f89bd1a31c7794c56599a97a550";
  assert.equal(decodeSegmentationPreview(raw).model.id,raw.model.id);
  raw.model.revision=preview().model.revision;
  assert.throws(()=>decodeSegmentationPreview(raw));
});

test("valid RLE preserves road class zero, original order and per-class counts",()=>{
  const raw=preview(),before=structuredClone(raw);
  const decoded=decodeSegmentationPreview(raw);
  assert.ok(decoded.labels instanceof Uint8Array);
  assert.deepEqual([...decoded.labels],[0,0,0,13,13,2,2,2,2,2,2,2]);
  assert.equal(decoded.counts.length,19);
  assert.equal(decoded.counts[0],3);
  assert.equal(decoded.counts[13],2);
  assert.equal(decoded.counts[2],7);
  assert.equal(decoded.counts.reduce((a,b)=>a+b,0),12);
  assert.equal(decoded.inferenceSeconds,0.25);
  assert.deepEqual(raw,before);
  raw.source.width=1;
  assert.equal(decoded.source.width,400);
});
test("standard Cityscapes colors are opaque for every class, including zero",()=>{
  const raw=preview();
  raw.source.width=190;raw.source.height=10;
  raw.mask={width:19,height:1,runs:CITYSCAPES_CLASSES.map(c=>[c.id,1])};
  const decoded=decodeSegmentationPreview(raw),rgba=makeSegmentationRgba(decoded);
  assert.ok(rgba instanceof Uint8ClampedArray);
  assert.deepEqual([...rgba.slice(0,4)],[128,64,128,255]);
  assert.deepEqual([...rgba.slice(13*4,14*4)],[0,0,142,255]);
  for(let i=0;i<19;i++){
    assert.deepEqual([...rgba.slice(i*4,i*4+3)],CITYSCAPES_CLASSES[i].color);
    assert.equal(rgba[i*4+3],255);
  }
});
test("run labels, tuple shape, positive integer lengths and exact total are mandatory",()=>{
  for(const runs of [
    [],[[0,11]],[[0,13]],[[0,6],[13,7]],[[19,12]],[[-1,12]],[[0.5,12]],
    [["0",12]],[[false,12]],[[0,0],[0,12]],[[0,-1],[0,13]],[[0,12.5]],
    [[0,"12"]],[[0,Infinity]],[[0,12,99]],[null],new Array(1),
    Array.from({length:13},()=>[0,1]),
  ]) rejected(raw=>{raw.mask.runs=runs;});
});
test("mask size is bounded before allocation and source image size is limited to 100M pixels",()=>{
  for(const size of [[0,3],[-1,3],[4.5,3],["4",3],[1025,3],[4,1025],[Infinity,3]])
    rejected(raw=>{raw.mask.width=size[0];raw.mask.height=size[1];});
  for(const size of [[0,300],[400,-1],[4.5,300],["400",300],[10001,10000],[Infinity,300]])
    rejected(raw=>{raw.source.width=size[0];raw.source.height=size[1];});
  const edge=preview();
  edge.source.width=10000;edge.source.height=10000;
  edge.mask={width:1024,height:1024,runs:[[0,1024*1024]]};
  assert.equal(decodeSegmentationPreview(edge).labels.length,1024*1024);
});
test("aspect ratio allows pixel rounding but rejects a stretched preview",()=>{
  const rounded=preview();
  rounded.source.width=403;rounded.source.height=301;
  assert.equal(decodeSegmentationPreview(rounded).width,4);
  rejected(raw=>{raw.source.width=100;raw.source.height=1000;});
  const portrait=preview();
  portrait.source={sha256:"b".repeat(64),width:300,height:400};
  portrait.mask={width:3,height:4,runs:[[0,12]]};
  assert.equal(decodeSegmentationPreview(portrait).height,4);
});
test("only the pinned model, weights, 512px CPU input and named label order are accepted",()=>{
  for(const [field,value] of [
    ["id","different-model"],["revision","b".repeat(40)],["weights_sha256","c".repeat(64)],
    ["input_width",1024],["input_height","512"],["device","cuda"],
    ["weights_provenance",""],["weights_provenance",null],
  ]) rejected(raw=>{raw.model[field]=value;});
  rejected(raw=>{raw.labels[0]="background";});
  rejected(raw=>{[raw.labels[0],raw.labels[1]]=[raw.labels[1],raw.labels[0]];});
  rejected(raw=>{raw.labels.pop();});
  rejected(raw=>{raw.labels=new Array(19);});
});
test("wrong schema, missing metadata and any width or verdict reject the preview",()=>{
  for(const value of [null,[],true,"{}"]) assert.throws(()=>decodeSegmentationPreview(value),/[가-힣]/);
  rejected(raw=>{raw.schema="firelane.segmentation-preview.v2";});
  for(const field of ["source","model","mask"]) rejected(raw=>{raw[field]=null;});
  rejected(raw=>{raw.source.sha256="not-a-hash";});
  rejected(raw=>{raw.source.sha256=17;});
  for(const field of ["width_m","passability"]){
    for(const value of [0,3.2,"green",false,undefined]) rejected(raw=>{raw[field]=value;});
  }
  for(const value of [-1,Infinity,NaN,"1",null]) rejected(raw=>{raw.inference_seconds=value;});
  const zero=preview();zero.inference_seconds=0;
  assert.equal(decodeSegmentationPreview(zero).inferenceSeconds,0);
});
test("RGBA conversion rejects malformed decoded buffers without modifying valid labels",()=>{
  const decoded=decodeSegmentationPreview(preview());
  const before=[...decoded.labels];
  makeSegmentationRgba(decoded);
  assert.deepEqual([...decoded.labels],before);
  for(const bad of [null,{...decoded,labels:[...decoded.labels]},
    {...decoded,labels:new Uint8Array(1)},
    {...decoded,labels:new Uint8Array(12).fill(255)},
    {...decoded,width:1025}])
    assert.throws(()=>makeSegmentationRgba(bad),/[가-힣]/);
});
