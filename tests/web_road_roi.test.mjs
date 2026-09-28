import assert from "node:assert/strict";
import test from "node:test";
import {proposeRoadRoi,validateRoadRoi,makeRoiMeasurementLines,ROAD_ROI_METHOD,proposeAutomaticRoadAnalysis} from "../web/js/road-roi.js";
import {inspectMaskLine} from "../web/js/segmentation-line.js";

const source = {width:1000,height:600};
const rectangle = () => [{x:200,y:100},{x:800,y:100},{x:800,y:500},{x:200,y:500}];
const trapezoid = () => [{x:400,y:100},{x:600,y:120},{x:900,y:550},{x:100,y:500}];
const mask = (width=40,height=40) => ({source:{width:width*10,height:height*10},
  width,height,labels:new Uint8Array(width*height).fill(2)});
const paint = (decoded,x0,y0,x1,y1,label=0) => {
  for(let y=y0;y<y1;y++) decoded.labels.fill(label,y*decoded.width+x0,y*decoded.width+x1);
  return decoded;
};
const near = (actual,expected) => assert.ok(Math.abs(actual-expected)<1e-9,`${actual} != ${expected}`);
const validDraft = draft => {
  assert.equal(draft.status,"ready");
  assert.equal(draft.method,ROAD_ROI_METHOD);
  assert.match(draft.reason,/초안/);
  assert.match(draft.reason,/확인·수정/);
  assert.equal(draft.width_m,undefined);
  assert.equal(draft.passability,undefined);
};

test("valid ordered road quadrilaterals are copied and never marked as physical boundary truth",()=>{
  for(const input of [rectangle(),trapezoid()]){
    const result = validateRoadRoi(input,source);
    assert.equal(result.status,"ready");
    assert.deepEqual(result.points,input);
    assert.notEqual(result.points,input);
    result.points[0].x++;
    assert.notEqual(result.points[0].x,input[0].x);
    assert.match(result.reason,/원본 사진과 대조/);
  }
});

test("ROI validation rejects invalid source dimensions and malformed or nonfinite corners",()=>{
  for(const invalid of [null,{}, {width:0,height:600}, {width:1000,height:NaN},
    {width:"1000",height:600},{width:1e8,height:2},{width:1000.1,height:600}])
    assert.equal(validateRoadRoi(rectangle(),invalid).status,"invalid");
  for(const invalid of [null,[],rectangle().slice(0,3),[...rectangle(),{x:1,y:1}],
    [null,...rectangle().slice(1)],[{x:NaN,y:100},...rectangle().slice(1)],
    [{x:"200",y:100},...rectangle().slice(1)],
    [{x:Infinity,y:100},...rectangle().slice(1)]]){
    const result = validateRoadRoi(invalid,source);
    assert.equal(result.status,"invalid");
    assert.deepEqual(result.points,[]);
  }
});

test("ROI corners must stay inside the original photo without silent clamping",()=>{
  for(const point of [{x:-1,y:100},{x:1001,y:100},{x:200,y:-1},{x:200,y:601}]){
    const input=rectangle(); input[0]=point;
    assert.equal(validateRoadRoi(input,source).status,"invalid");
  }
  const edges=[{x:0,y:0},{x:1000,y:0},{x:1000,y:600},{x:0,y:600}];
  assert.equal(validateRoadRoi(edges,source).status,"ready");
});

test("crossed, reversed, concave, duplicate, collapsed and undersized regions are rejected",()=>{
  const valid=rectangle();
  const bad = [
    [valid[0],valid[2],valid[1],valid[3]],
    [...valid].reverse(),
    [valid[2],valid[3],valid[0],valid[1]],
    [{x:200,y:100},{x:800,y:100},{x:300,y:200},{x:200,y:500}],
    [valid[0],valid[0],valid[2],valid[3]],
    [{x:200,y:100},{x:201,y:100},{x:201,y:500},{x:200,y:500}],
    [{x:200,y:100},{x:800,y:100},{x:800,y:105},{x:200,y:105}],
    [{x:200,y:100},{x:800,y:100},{x:700,y:100},{x:300,y:100}],
    // Long slanted top/bottom edges can still collapse to a one-pixel middle line.
    [{x:200,y:100},{x:201,y:200},{x:201,y:300},{x:200,y:400}],
  ];
  for(const input of bad) assert.equal(validateRoadRoi(input,source).status,"invalid",JSON.stringify(input));
});

test("automatic lines use interior fractions, ordered left/right endpoints and deterministic IDs",()=>{
  const input=rectangle(), before=structuredClone(input);
  const result=makeRoiMeasurementLines(input,source);
  assert.equal(result.status,"ready"); assert.equal(result.lines.length,7);
  assert.match(result.reason,/직각 단면/);
  assert.deepEqual(input,before);
  result.lines.forEach((line,index)=>{
    assert.equal(line.id,`roi-line-${index+1}`);
    assert.equal(line.index,index);
    near(line.fraction,(index+1)/8);
    assert.deepEqual(line.start,{x:200,y:100+400*(index+1)/8});
    assert.deepEqual(line.end,{x:800,y:100+400*(index+1)/8});
    assert.deepEqual(line.points,[line.start,line.end]);
    assert.notEqual(line.points[0],line.start);
  });
  assert.deepEqual(result,makeRoiMeasurementLines(input,source));
});

test("a tilted valid ROI yields lines bounded by its own side segments",()=>{
  const input=trapezoid(), [tl,tr,br,bl]=input;
  for(const count of [2,25]){
    const result=makeRoiMeasurementLines(input,source,count);
    assert.equal(result.lines.length,count);
    for(const {start,end,fraction} of result.lines){
      near(start.x,tl.x+(bl.x-tl.x)*fraction); near(start.y,tl.y+(bl.y-tl.y)*fraction);
      near(end.x,tr.x+(br.x-tr.x)*fraction); near(end.y,tr.y+(br.y-tr.y)*fraction);
      assert.ok(start.x<end.x);
      assert.ok(start.y>tl.y && start.y<bl.y);
      assert.ok(end.y>tr.y && end.y<br.y);
    }
  }
});

test("automatic lines reject malformed ROI or unbounded/coerced counts",()=>{
  for(const count of [0,1,26,NaN,Infinity,2.5,"7",null,false]){
    const result=makeRoiMeasurementLines(rectangle(),source,count);
    assert.equal(result.status,"invalid"); assert.deepEqual(result.lines,[]);
  }
  assert.equal(makeRoiMeasurementLines([],source).status,"invalid");
  assert.equal(makeRoiMeasurementLines(rectangle(),{}).status,"invalid");
});

test("draft of a rectangular road uses original-photo coordinates and leaves its mask untouched",()=>{
  const decoded=paint(mask(),8,5,30,35), before=decoded.labels.slice();
  const result=proposeRoadRoi(decoded);
  validDraft(result);
  assert.equal(validateRoadRoi(result.points,decoded.source).status,"ready");
  near(result.points[0].x,80);near(result.points[1].x,300);
  near(result.points[2].x,300);near(result.points[3].x,80);
  assert.ok(result.points[0].y>50 && result.points[2].y<350);
  assert.equal(result.support.component_pixels,22*30);
  assert.deepEqual(decoded.labels,before);
  assert.deepEqual(result,proposeRoadRoi(decoded));
});

test("disconnected road islands do not get joined into one full-width draft",()=>{
  const decoded=paint(paint(mask(),4,5,15,35),25,10,32,30);
  const result=proposeRoadRoi(decoded);
  validDraft(result);
  assert.equal(result.support.component_pixels,330);
  assert.equal(result.support.total_road_pixels,470);
  for(const point of result.points) assert.ok(point.x<=150);
});

test("diagonally touching road regions remain separate under four-connectivity",()=>{
  const decoded=paint(paint(mask(),3,3,15,15),15,15,35,35);
  const result=proposeRoadRoi(decoded);
  validDraft(result);
  assert.equal(result.support.component_pixels,400);
  for(const point of result.points) assert.ok(point.x>=150);
});

test("an obstacle inside the same road component stays an obstacle in every measured line",()=>{
  const decoded=paint(paint(mask(),5,5,35,35),17,12,23,28,13);
  const before=decoded.labels.slice(), result=proposeRoadRoi(decoded);
  validDraft(result);
  const lines=makeRoiMeasurementLines(result.points,decoded.source);
  const central=lines.lines[3];
  const inspected=inspectMaskLine(decoded,central.points);
  assert.equal(inspected.status,"ready");
  assert.equal(inspected.candidates.length,2);
  near(inspected.candidates[0].ratio,0.4);near(inspected.candidates[1].ratio,0.4);
  assert.deepEqual(decoded.labels,before);
});

test("visible side boundaries that touch image edges are not accepted as true road boundaries",()=>{
  for(const decoded of [paint(mask(),0,0,40,40),paint(mask(),0,5,30,35),paint(mask(),8,5,40,35)]){
    const result=proposeRoadRoi(decoded);
    assert.equal(result.status,"insufficient");assert.deepEqual(result.points,[]);
    assert.match(result.reason,/가장자리/);
  }
});

test("no-road, small specks, shallow support and highly fragmented masks fail without invented ROI",()=>{
  const fragmented=mask();
  for(let y=0;y<40;y++) for(let x=0;x<40;x++) if((x+y)%2===0) fragmented.labels[y*40+x]=0;
  for(const decoded of [mask(),paint(mask(),15,15,17,17),paint(mask(),5,20,35,22),fragmented]){
    const result=proposeRoadRoi(decoded);
    assert.equal(result.status,"insufficient");assert.deepEqual(result.points,[]);
  }
});

test("damaged masks, unrelated source aspect and unknown labels are rejected even off-road",()=>{
  const valid=paint(mask(),8,5,30,35);
  const unknown=structuredClone(valid);unknown.labels[0]=19;
  for(const decoded of [null,{}, {...valid,labels:[...valid.labels]},
    {...valid,labels:new Uint8Array(4)}, {...valid,width:0}, {...valid,width:2048},
    {...valid,source:{width:800,height:400}},unknown]){
    const result=proposeRoadRoi(decoded);
    assert.equal(result.status,"invalid");assert.deepEqual(result.points,[]);
  }
});

test("band medians avoid an isolated side spike in a connected mask",()=>{
  const clean=paint(mask(80,80),20,10,60,70);
  const noisy=structuredClone(clean);paint(noisy,5,16,20,17);
  const baseline=proposeRoadRoi(clean), result=proposeRoadRoi(noisy);
  validDraft(baseline);validDraft(result);
  assert.deepEqual(result.points,baseline.points);
});

test("automatic draft proposes seven connected candidates but never human confirmation or passability",()=>{
  const decoded=paint(mask(),4,4,36,36),before=decoded.labels.slice();
  const result=proposeAutomaticRoadAnalysis(decoded,6);
  assert.equal(result.status,"ready");assert.equal(result.lines.length,7);
  assert.equal(result.selected_line_index,3);assert.equal(result.human_confirmed,false);
  assert.equal(result.passability,null);assert.equal(result.whole_road_minimum_width_m,null);
  for(const line of result.lines){
    assert.equal(line.status,"draft");assert.equal(line.candidate_index,0);
    near(line.ratio,1);near(line.width_m,6);assert.equal(line.review_required,true);
  }
  assert.deepEqual(decoded.labels,before);
});

test("automatic draft keeps pixels but no metres for missing, nonnumeric or invalid GIS widths",()=>{
  for(const width of [null,undefined,"",0,-1,"6",NaN,Infinity]){
    const result=proposeAutomaticRoadAnalysis(paint(mask(),4,4,36,36),width);
    assert.equal(result.status,"ready");
    for(const line of result.lines){assert.equal(line.width_m,null);near(line.ratio,1);}
  }
});

test("a fork is not reduced to the largest gap and separate branches are never summed",()=>{
  const decoded=paint(mask(),4,4,36,36);
  paint(decoded,17,13,25,25,13);
  const result=proposeAutomaticRoadAnalysis(decoded,6);
  const forked=result.lines.filter(line=>line.line.candidates.length>1);
  assert.ok(forked.length>0);
  for(const line of forked){
    assert.equal(line.status,"ambiguous");assert.equal(line.candidate_index,null);
    assert.equal(line.width_m,null);assert.equal(line.ratio,null);
  }
  assert.ok(result.lines.some(line=>line.status==="draft"));
});

test("a one-pixel non-road obstacle stays visible and can make a candidate ambiguous",()=>{
  const decoded=paint(mask(),4,4,36,36);paint(decoded,20,12,21,25,5);
  const before=decoded.labels.slice();const result=proposeAutomaticRoadAnalysis(decoded,6);
  assert.ok(result.lines.some(line=>line.status==="ambiguous"));
  assert.deepEqual(decoded.labels,before);
});

test("automatic draft uses original-photo coordinates and is invariant to source pixel scale",()=>{
  const decoded=paint(mask(),4,4,36,36);
  paint(decoded,20,12,25,25,13);
  const first=proposeAutomaticRoadAnalysis(decoded,4.29);
  const second=proposeAutomaticRoadAnalysis({...decoded,source:{width:800,height:800}},4.29);
  assert.equal(first.selected_line_index,second.selected_line_index);
  first.lines.forEach((line,index)=>{
    const other=second.lines[index];assert.equal(other.status,line.status);
    assert.equal(other.width_m,line.width_m);assert.equal(other.ratio,line.ratio);
    near(other.total_px,line.total_px*2);
  });
});

test("missing or damaged masks do not create an automatic road or zero-width result",()=>{
  for(const decoded of [null,{},mask(),{...mask(),labels:new Uint8Array(3)}]){
    const result=proposeAutomaticRoadAnalysis(decoded,6);
    assert.notEqual(result.status,"ready");assert.deepEqual(result.lines,[]);
    assert.equal(result.selected_line_index,null);assert.equal(result.human_confirmed,false);
    assert.equal(result.whole_road_minimum_width_m,null);
  }
});
