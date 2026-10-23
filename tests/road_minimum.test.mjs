import assert from "node:assert/strict";
import test from "node:test";
import {estimateRoadMinimum} from "../web/js/road-minimum.js";
import {proposeAutomaticRoadAnalysis} from "../web/js/road-roi.js";

// Synthetic semantic masks: these verify image topology, not field accuracy.
const mask=()=>({source:{width:800,height:800},width:80,height:80,
  labels:new Uint8Array(6400).fill(2)});
const paint=(decoded,x0,y0,x1,y1,label=0)=>{
  for(let y=y0;y<y1;y++) decoded.labels.fill(label,y*80+x0,y*80+x1);
  return decoded;
};
const road=()=>paint(mask(),10,5,70,75);
const near=(actual,expected)=>assert.ok(Math.abs(actual-expected)<1e-9,`${actual} != ${expected}`);
const middle=decoded=>{
  const scan=estimateRoadMinimum(decoded,6).scan;
  return Math.floor((scan.mask_y_start+scan.mask_y_end)/2);
};
const distance=line=>Math.hypot(line[1].x-line[0].x,line[1].y-line[0].y);
function estimated(result){
  assert.equal(result.status,"estimated");assert.ok(result.width_m>0);
  assert.equal(result.method,"connected-road-minimum-v1");
  assert.equal(result.measurement_kind,"image_roi_minimum");
  assert.equal(result.selection_policy,"widest_complete_corridor");
  assert.equal(result.human_confirmed,false);assert.equal(result.review_required,true);
  assert.equal(result.whole_road_minimum_width_m,null);assert.equal(result.passability,null);
  const scan=result.scan,b=result.bottleneck;
  assert.equal(scan.rows_checked,scan.mask_y_end-scan.mask_y_start+1);
  assert.ok(b.mask_y>=scan.mask_y_start&&b.mask_y<=scan.mask_y_end);
  if(b.kind==="row_overlap"){
    assert.equal(Math.abs(b.mask_y_other-b.mask_y),1);
    assert.ok(b.mask_y_other>=scan.mask_y_start&&b.mask_y_other<=scan.mask_y_end);
  } else assert.equal(b.mask_y_other,null);
  near(distance(b.reference_line),b.total_px);near(distance(b.free_line),b.free_px);
  near(b.ratio,b.free_px/b.total_px);near(result.ratio,b.ratio);
  assert.ok(b.free_line[0].x>=b.reference_line[0].x);
  assert.ok(b.free_line[1].x<=b.reference_line[1].x);
}

test("a full rectangular corridor scans every interior row without mutating the mask",()=>{
  const decoded=road(),before=decoded.labels.slice(),result=estimateRoadMinimum(decoded,6);
  estimated(result);near(result.width_m,6);near(result.ratio,1);
  assert.ok(result.scan.rows_checked>7);
  assert.deepEqual(result.diagnostics,{branch_rows:0,dead_end_runs:0,far_endpoint_count:1,
    multiple_complete_paths:false});
  assert.deepEqual(decoded.labels,before);
});

test("a one-row bottleneck between the seven old sampling lines cannot be skipped",()=>{
  const decoded=road(),old=proposeAutomaticRoadAnalysis(decoded,6);
  const oldRows=new Set(old.lines.map(line=>Math.floor(line.points[0].y/10)));
  let y=middle(decoded);while(oldRows.has(y)) y++;
  paint(decoded,10,y,40,y+1,13);
  const result=estimateRoadMinimum(decoded,6);
  estimated(result);near(result.width_m,3);
  assert.ok([result.bottleneck.mask_y,result.bottleneck.mask_y_other].includes(y));
  const sampled=proposeAutomaticRoadAnalysis(decoded,6);
  assert.ok(sampled.lines.every(line=>line.width_m===6));
});

test("wide adjacent rows connected by one pixel report the overlap bottleneck",()=>{
  const decoded=road(),y=middle(decoded);
  paint(decoded,41,y,70,y+1,13);
  paint(decoded,10,y-1,40,y,13);
  const result=estimateRoadMinimum(decoded,6);
  estimated(result);near(result.width_m,0.1);
  assert.equal(result.bottleneck.kind,"row_overlap");
  near(result.bottleneck.free_px,10);
  assert.deepEqual(new Set([result.bottleneck.mask_y,result.bottleneck.mask_y_other]),new Set([y,y-1]));
});

test("a zero-overlap transition or empty row rejects the whole scan instead of choosing surviving rows",()=>{
  for(const kind of ["touching-corners","empty-row"]){
    const decoded=road(),y=middle(decoded);
    // An external bypass keeps a single original mask component, but is
    // outside the bounded ROI and must not silently enlarge the scan.
    paint(decoded,5,y-2,10,y+2);
    paint(decoded,5,y-2,70,y-1);paint(decoded,5,y+1,70,y+2);
    if(kind==="touching-corners"){
      paint(decoded,40,y,70,y+1,13);
      paint(decoded,10,y-1,40,y,13);
    } else paint(decoded,10,y,70,y+1,13);
    const result=estimateRoadMinimum(decoded,6);
    assert.equal(result.status,"unavailable");assert.equal(result.width_m,null);
    assert.equal(result.bottleneck,null);assert.equal(result.ratio,null);
    assert.equal(result.scan.rows_checked,result.scan.mask_y_end-result.scan.mask_y_start+1);
    assert.equal(result.diagnostics.far_endpoint_count,0);
    assert.match(result.reason,/가까운 끝부터 먼 끝/);
  }
});

test("a fork selects one complete corridor by bottleneck without summing its gaps",()=>{
  const decoded=road(),y=middle(decoded);
  paint(decoded,30,y-3,40,y+3,13);
  const result=estimateRoadMinimum(decoded,6);
  estimated(result);near(result.width_m,3);
  assert.ok(result.diagnostics.branch_rows>0);
  assert.equal(result.diagnostics.multiple_complete_paths,true);
  assert.match(result.reason,/분기/);
});

test("a tiny dead-end branch cannot become the minimum of a different complete corridor",()=>{
  const decoded=road(),y=middle(decoded);
  paint(decoded,12,y-3,30,y+3,13);
  paint(decoded,10,y-4,30,y-3,13);
  const result=estimateRoadMinimum(decoded,6);
  estimated(result);near(result.width_m,4);
  assert.ok(result.diagnostics.dead_end_runs>0);
  assert.ok(result.diagnostics.branch_rows>0);
  assert.equal(result.diagnostics.multiple_complete_paths,false);
});

test("a wide enclosed road island cannot substitute for the connected narrow corridor",()=>{
  const decoded=road(),y=middle(decoded);
  paint(decoded,20,y-8,69,y+8,13);
  paint(decoded,25,y-5,65,y+5);
  const result=estimateRoadMinimum(decoded,6);
  estimated(result);near(result.width_m,1);
  assert.ok(result.bottleneck.free_line[1].x<=200);
});

test("an ambiguous near entrance remains unavailable instead of choosing the widest seed",()=>{
  const decoded=road(),y=middle(decoded);
  paint(decoded,30,y,50,74,13);
  const result=estimateRoadMinimum(decoded,6);
  assert.equal(result.status,"unavailable");assert.equal(result.width_m,null);
  assert.equal(result.bottleneck,null);assert.match(result.reason,/출발 통로가 불명확/);
});

test("equal bottleneck paths are deterministic and disclose multiple complete paths",()=>{
  const decoded=road(),y=middle(decoded);
  paint(decoded,38,y-3,42,y+3,13);
  const result=estimateRoadMinimum(decoded,6);
  estimated(result);near(result.width_m,2.8);
  assert.equal(result.diagnostics.multiple_complete_paths,true);
  assert.deepEqual(estimateRoadMinimum(decoded,6),result);
});

test("missing scale keeps bottleneck geometry but produces no metric or passability result",()=>{
  const decoded=road(),result=estimateRoadMinimum(decoded,null);
  assert.equal(result.status,"unavailable");assert.equal(result.width_m,null);
  assert.ok(result.scan&&result.bottleneck);near(result.ratio,1);
  assert.equal(result.passability,null);assert.match(result.reason,/기준 도로 폭/);
});

test("original-photo rescaling preserves topology and metres while coordinates scale",()=>{
  const decoded=road(),y=middle(decoded);paint(decoded,10,y,40,y+1,13);
  const first=estimateRoadMinimum(decoded,6);
  const second=estimateRoadMinimum({...decoded,source:{width:1600,height:1600}},6);
  near(first.width_m,second.width_m);near(first.ratio,second.ratio);
  assert.deepEqual(first.diagnostics,second.diagnostics);
  near(second.bottleneck.free_px,first.bottleneck.free_px*2);
  first.bottleneck.free_line.forEach((point,index)=>{
    near(second.bottleneck.free_line[index].x,point.x*2);
    near(second.bottleneck.free_line[index].y,point.y*2);
  });
});

test("no-road, clipped evidence and damaged masks cannot manufacture a minimum",()=>{
  for(const decoded of [mask(),paint(mask(),0,0,80,80),null,{},
    {...road(),labels:new Uint8Array(5)}]){
    const result=estimateRoadMinimum(decoded,6);
    assert.equal(result.status,"unavailable");assert.equal(result.width_m,null);
    assert.equal(result.scan,null);assert.equal(result.bottleneck,null);
  }
});

test("DaCUP blocks false-road pixels without shrinking reference ROI or changing labels",()=>{
  const decoded=road(),before=decoded.labels.slice(),initial=estimateRoadMinimum(decoded,6);
  decoded.obstacles=new Uint8Array(decoded.labels.length);
  const y=middle(decoded); decoded.obstacles.fill(1,y*80+10,y*80+40);
  const result=estimateRoadMinimum(decoded,6);
  estimated(result);near(result.width_m,3);
  assert.deepEqual(result.scan,initial.scan);
  assert.deepEqual(decoded.labels,before);
  decoded.obstacles.fill(1,y*80+10,y*80+70);
  const blocked=estimateRoadMinimum(decoded,6);
  assert.equal(blocked.status,"unavailable");assert.equal(blocked.width_m,null);
});

const fixedRoi=()=>[{x:100,y:100},{x:700,y:100},{x:700,y:700},{x:100,y:700}];
test("a user-selected fixed ROI preserves the measurement section when visible road boundaries move",()=>{
  const roi=fixedRoi(),narrowed=paint(mask(),20,5,70,75),before=structuredClone(roi);
  const clear=estimateRoadMinimum(road(),6,{roiPoints:roi});
  const narrow=estimateRoadMinimum(narrowed,6,{roiPoints:roi});
  estimated(clear);estimated(narrow);near(clear.width_m,6);near(narrow.width_m,5);
  assert.deepEqual(clear.scan,narrow.scan);assert.deepEqual(narrow.scan.roi_points,roi);
  assert.deepEqual(roi,before);
  assert.deepEqual(estimateRoadMinimum(road(),6),estimateRoadMinimum(road(),6,{roiPoints:null}));
});

test("invalid user ROI and an obstructed central entrance remain unavailable",()=>{
  const invalid=[[],[null,...fixedRoi().slice(1)],
    [{x:NaN,y:100},...fixedRoi().slice(1)],
    [{x:-1,y:100},...fixedRoi().slice(1)],
    [{x:100,y:100},{x:700,y:101},...fixedRoi().slice(2)],
    [{x:100,y:700},{x:700,y:700},{x:700,y:100},{x:100,y:100}],
    [...fixedRoi().slice(0,2),{x:100,y:700},{x:700,y:700}]];
  for(const roiPoints of invalid){
    const result=estimateRoadMinimum(road(),6,{roiPoints});
    assert.equal(result.status,"unavailable");assert.equal(result.width_m,null);
    assert.equal(result.scan,null);assert.match(result.reason,/고정 ROI/);
  }
  const blocked=estimateRoadMinimum(paint(road(),30,65,50,75,13),6,{roiPoints:fixedRoi()});
  assert.equal(blocked.status,"unavailable");assert.match(blocked.reason,/출발 통로가 불명확/);
});
