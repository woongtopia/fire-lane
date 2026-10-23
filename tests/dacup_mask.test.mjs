import test from "node:test";
import assert from "node:assert/strict";
import {decodeObstacles} from "../tools/estimate_photo_width.mjs";
const decoded={source:{sha256:"a".repeat(64),width:2,height:2},width:2,height:2};
const mask=()=>({schema:"firelane.obstacle-mask.v1",model:"DaCUP-woinpaint",threshold:.5,source:{...decoded.source},mask:{width:2,height:2,runs:[[0,2],[1,2]]}});
test("obstacle source, dimensions and binary runs are bound to segmentation",()=>{
 assert.deepEqual([...decodeObstacles(mask(),decoded)],[0,0,1,1]);
 for(const alter of [r=>r.source.sha256="b".repeat(64),r=>r.mask.width=3,r=>r.mask.runs=[[2,4]],r=>r.mask.runs=[[0,3]],r=>r.threshold=.9]){
  const r=mask();alter(r);assert.throws(()=>decodeObstacles(r,decoded));
 }
});
