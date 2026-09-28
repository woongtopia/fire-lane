import assert from "node:assert/strict";
import test from "node:test";
import {inspectMaskLine, estimateMaskCandidate} from "../web/js/segmentation-line.js";

const mask = (rows,sourceWidth=rows[0].length*10,sourceHeight=rows.length*10) => ({
  source:{width:sourceWidth,height:sourceHeight},width:rows[0].length,height:rows.length,
  labels:Uint8Array.from(rows.flat()),
});
const horizontal = (width,y=5) => [{x:0,y},{x:width,y}];
const near = (value,expected) => assert.ok(Math.abs(value-expected)<1e-10,`${value} != ${expected}`);
const noMetres = result => {assert.equal(result.width_m,null);assert.equal(result.color,null);};
const split = () => inspectMaskLine(mask([[0,13,0,0,0]]),horizontal(50));

test("road zero produces separate ordered candidates and every other class blocks the line",() => {
  const result=inspectMaskLine(mask([[0,0,13,0,0,0,1,0,18,0]]),horizontal(100));
  assert.equal(result.status,"ready");
  assert.equal(result.total_px,100);
  assert.equal(result.color,null);
  assert.equal(result.candidates.length,4);
  const ranges=[[0,0.2],[0.3,0.6],[0.7,0.8],[0.9,1]];
  result.candidates.forEach((candidate,index)=>{
    const [start,end]=ranges[index];
    near(candidate.start_t,start);near(candidate.end_t,end);
    near(candidate.ratio,end-start);near(candidate.length_px,100*(end-start));
    near(candidate.start.x,100*start);near(candidate.end.x,100*end);
    assert.equal(candidate.start.y,5);assert.equal(candidate.end.y,5);
  });
});
test("one candidate is still not automatically selected and separated runs are never summed",() => {
  const line=split();
  const missing=estimateMaskCandidate(line,undefined,5,true);
  assert.equal(missing.status,"selection_required");
  assert.equal(missing.free_px,null);assert.equal(missing.ratio,null);noMetres(missing);
  assert.equal(estimateMaskCandidate(line,null,5,true).status,"selection_required");
  const first=estimateMaskCandidate(line,0,5,true), second=estimateMaskCandidate(line,1,5,true);
  near(first.width_m,1);near(second.width_m,3);
  assert.equal(first.color,null);assert.equal(second.color,null);
  const only=inspectMaskLine(mask([[0,0]]),horizontal(20));
  assert.equal(only.candidates.length,1);
  assert.equal(estimateMaskCandidate(only,undefined,5,true).status,"selection_required");
});
test("an all-road line covers the full length while an all-nonroad line has no candidates",() => {
  const road=inspectMaskLine(mask([[0,0,0]]),horizontal(30));
  assert.deepEqual(road.candidates,[{start_t:0,end_t:1,start:{x:0,y:5},end:{x:30,y:5},length_px:30,ratio:1}]);
  for(const label of [1,2,13,18]){
    const line=inspectMaskLine(mask([[label,label,label]]),horizontal(30));
    assert.equal(line.status,"no_road");assert.equal(line.total_px,30);
    assert.deepEqual(line.candidates,[]);assert.equal(line.color,null);
    const result=estimateMaskCandidate(line,0,4,true);
    assert.equal(result.status,"no_road");noMetres(result);
  }
});
test("a diagonal crossing of pixel corners measures road runs in original-photo distance",() => {
  const line=inspectMaskLine(mask([[0,13,13],[13,13,13],[13,13,0]]),[{x:0,y:0},{x:30,y:30}]);
  assert.equal(line.candidates.length,2);
  near(line.total_px,Math.hypot(30,30));
  near(line.candidates[0].end_t,1/3);near(line.candidates[1].start_t,2/3);
  near(line.candidates[0].length_px,Math.hypot(10,10));
  assert.deepEqual(line.candidates[0].end,{x:10,y:10});
  assert.deepEqual(line.candidates[1].start,{x:20,y:20});
});
test("upward tilted lines split at both vertical and horizontal grid boundaries",() => {
  const line=inspectMaskLine(mask([[13,0,0],[0,13,0]],300,200),[{x:30,y:190},{x:270,y:10}]);
  assert.equal(line.status,"ready");assert.equal(line.candidates.length,2);near(line.total_px,300);
  near(line.candidates[0].start_t,0);near(line.candidates[0].end_t,7/24);
  near(line.candidates[0].end.x,100);near(line.candidates[0].end.y,137.5);
  near(line.candidates[1].start_t,0.5);near(line.candidates[1].end_t,1);
  near(line.candidates[1].start.x,150);near(line.candidates[1].start.y,100);
  near(line.candidates[1].length_px,150);
});
test("a single mask-pixel obstacle is preserved even in the maximum-width preview",() => {
  const row=Array(1024).fill(0);row[513]=13;
  const line=inspectMaskLine(mask([row]),horizontal(10240));
  assert.equal(line.candidates.length,2);
  assert.equal(line.candidates[0].end.x,5130);
  assert.equal(line.candidates[1].start.x,5140);
  near(line.candidates[0].ratio+line.candidates[1].ratio,1023/1024);
});
test("a very short positive obstacle crossing is not removed by a run-length threshold",() => {
  const line=inspectMaskLine(mask([[0,13],[0,0]]),[{x:0,y:0},{x:20,y:20-1e-8}]);
  assert.equal(line.candidates.length,2);
  assert.ok(line.candidates[1].start_t>line.candidates[0].end_t);
  assert.ok(line.candidates[0].ratio+line.candidates[1].ratio<1);
});
test("touching an off-line cell at one corner does not create a positive obstacle run",() => {
  const line=inspectMaskLine(mask([[0,13],[13,0]]),[{x:0,y:0},{x:20,y:20}]);
  assert.equal(line.candidates.length,1);assert.equal(line.candidates[0].ratio,1);
});
test("a line on a grid edge uses the floor cell and outer edges clamp to the final cell",() => {
  const decoded=mask([[13,13],[0,0]]);
  assert.equal(inspectMaskLine(decoded,horizontal(20,0)).status,"no_road");
  for(const y of [10,20]){
    const line=inspectMaskLine(decoded,horizontal(20,y));
    assert.equal(line.status,"ready");assert.equal(line.candidates[0].ratio,1);
  }
  const corner=inspectMaskLine(mask([[0],[13],[0]]),[{x:0,y:30},{x:10,y:0}]);
  assert.equal(corner.candidates.length,2);
  near(corner.candidates[0].ratio,1/3);near(corner.candidates[1].ratio,1/3);
});
test("rescaling original-photo coordinates preserves run ratios and scales pixel distances",() => {
  const rows=[[0,13],[13,0]], points=[{x:1,y:3},{x:19,y:17}];
  const first=inspectMaskLine(mask(rows),points);
  const second=inspectMaskLine(mask(rows,200,200),points.map(p=>({x:p.x*10,y:p.y*10})));
  assert.equal(first.candidates.length,second.candidates.length);
  first.candidates.forEach((candidate,index)=>{
    near(candidate.ratio,second.candidates[index].ratio);
    near(candidate.length_px*10,second.candidates[index].length_px);
  });
});
test("the existing decoder permits one preview pixel of aspect-ratio rounding",() => {
  const line=inspectMaskLine(mask([[0],[0]],20,20),horizontal(20));
  assert.equal(line.status,"ready");assert.equal(line.candidates[0].ratio,1);
});
test("corrupt dimensions, arrays, aspect ratio and any invalid label fail closed",() => {
  const good=mask([[0,0],[0,0]]);
  for(const decoded of [null,[],{}, {...good,source:null},
    {...good,source:{width:0,height:20}}, {...good,source:{width:"20",height:20}},
    {...good,source:{width:Infinity,height:20}}, {...good,source:{width:1e8,height:20}},
    {...good,width:2.5}, {...good,height:-1}, {...good,width:1025},
    {...good,width:true},
    {...good,labels:[0,0,0,0]}, {...good,labels:new Uint8ClampedArray(4)},
    {...good,labels:new Uint8Array(3)}, {...good,labels:Uint8Array.from([0,0,0,19])},
    mask([[0,0,0]],30,30),
  ]){
    const line=inspectMaskLine(decoded,horizontal(20));
    assert.equal(line.status,"invalid");assert.equal(line.total_px,null);
    assert.deepEqual(line.candidates,[]);assert.equal(line.color,null);
  }
});
test("partial lines stay incomplete and malformed, reversed, short or outside lines are rejected",() => {
  const decoded=mask([Array(10).fill(0)]);
  for(const points of [[],[{x:0,y:5}]]){
    const line=inspectMaskLine(decoded,points);
    assert.equal(line.status,"incomplete");assert.deepEqual(line.candidates,[]);
    const result=estimateMaskCandidate(line,0,4,true);
    assert.equal(result.status,"incomplete");noMetres(result);
  }
  for(const points of [null,{},new Array(2),[{x:0,y:5},null],
    [...horizontal(100),{x:50,y:5}],horizontal(9),
    [{x:20,y:0},{x:20,y:10}],[{x:20,y:5},{x:10,y:5}],
    [{x:-1,y:5},{x:20,y:5}],[{x:0,y:5},{x:100.001,y:5}],
    [{x:0,y:0},{x:20,y:10.001}],[{x:0,y:-0.01},{x:20,y:5}],
    [{x:"0",y:5},{x:20,y:5}],[{x:false,y:5},{x:20,y:5}],
    [{x:NaN,y:5},{x:20,y:5}],[{x:0,y:Infinity},{x:20,y:5}],
  ]) assert.equal(inspectMaskLine(decoded,points).status,"invalid");
  assert.equal(inspectMaskLine(decoded,horizontal(10)).status,"ready");
});
test("selection is an integer index rather than a coerced string, boolean or negative value",() => {
  for(const index of ["", "0",true,false,-1,0.5,2,Infinity,NaN,{},[]]){
    const result=estimateMaskCandidate(split(),index,4,true);
    assert.equal(result.status,"invalid");assert.equal(result.ratio,null);noMetres(result);
  }
});
test("only explicit continuity confirmation and a positive numeric measured scale permit metres",() => {
  const line=split();
  for(const confirmed of [undefined,null,false,"true",1]){
    const result=estimateMaskCandidate(line,0,4,confirmed);
    assert.equal(result.status,"confirm_continuity");near(result.ratio,0.2);noMetres(result);
  }
  for(const scale of [undefined,null,""]){
    const result=estimateMaskCandidate(line,0,scale,true);
    assert.equal(result.status,"scale_required");near(result.free_px,10);noMetres(result);
  }
  for(const scale of [0,-1,Infinity,NaN,true,false,"4","0"," ",{},[]]){
    const result=estimateMaskCandidate(line,0,scale,true);
    assert.equal(result.status,"invalid");noMetres(result);
  }
  const estimated=estimateMaskCandidate(line,0,4,true);
  assert.equal(estimated.status,"estimated");near(estimated.width_m,0.8);
  assert.equal(estimated.color,null);
  noMetres(estimateMaskCandidate(line,0,Number.MIN_VALUE,true));
});
test("malformed line records cannot manufacture a metric estimate",() => {
  const line=split();
  for(const bad of [null,[],{}, {...line,status:"estimated"}, {...line,total_px:NaN},
    {...line,color:"green"}, {...line,candidates:[]}, {...line,candidates:new Array(1)},
    {...line,candidates:[{...line.candidates[0],ratio:2}]},
    {...line,candidates:[{...line.candidates[0],length_px:20}]},
    {...line,candidates:[{...line.candidates[0],end_t:0}]},
    {...line,candidates:[{...line.candidates[0],start:null}]},
    {...line,candidates:[line.candidates[1],line.candidates[0]]},
  ]){
    const result=estimateMaskCandidate(bad,0,4,true);
    assert.equal(result.status,"invalid");noMetres(result);
  }
});
test("inspection and estimation preserve their inputs and return independent selected coordinates",() => {
  const decoded=mask([[0,13,0,0,0]]), points=horizontal(50);
  const originalMask=structuredClone(decoded), originalPoints=structuredClone(points);
  const line=inspectMaskLine(decoded,points), originalLine=structuredClone(line);
  const estimated=estimateMaskCandidate(line,1,4,true);
  estimated.start.x=999;
  assert.deepEqual(decoded,originalMask);assert.deepEqual(points,originalPoints);
  assert.deepEqual(line,originalLine);
});
