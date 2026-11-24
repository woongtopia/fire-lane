/* Scan every mask row in the bounded ROI. Choose a complete near-to-far
   road-run path by its widest bottleneck, then report that path's minimum.
   Adjacent rows must overlap; their intersection is another bottleneck.
   These are image-space draft constraints, never vehicle clearance proof. */
import {proposeRoadRoi,roadReachableFromEntrance} from "./road-roi.js";

export const ROAD_MINIMUM_METHOD = "connected-road-minimum-v1";
export const ROAD_MINIMUM_POLICY = "widest_complete_corridor";
const positive = value => typeof value === "number" && Number.isFinite(value) && value > 0;
const emptyDiagnostics = () => ({branch_rows:0,dead_end_runs:0,far_endpoint_count:0,
  multiple_complete_paths:false});

export function estimateRoadMinimum(decoded,referenceWidth=null){
  const roi=proposeRoadRoi(decoded,{includeEntrance:true});
  const result={status:"unavailable",width_m:null,ratio:null,reason:roi.reason,
    method:ROAD_MINIMUM_METHOD,measurement_kind:"image_roi_minimum",
    selection_policy:ROAD_MINIMUM_POLICY,scan:null,bottleneck:null,
    diagnostics:emptyDiagnostics(),human_confirmed:false,review_required:true,
    whole_road_minimum_width_m:null,passability:null};
  if(roi.status!=="ready") return result;
  const {width,height,source,labels}=decoded;
  const [tl,tr,br,bl]=roi.points.map(p=>({x:p.x/source.width*width,y:p.y/source.height*height}));
  if(Math.abs(tl.y-tr.y)>1e-8 || Math.abs(bl.y-br.y)>1e-8)
    return {...result,reason:"수평 단면으로 전체 영상 영역을 검사할 수 없습니다."};
  const first=Math.max(0,Math.ceil(tl.y-.5));
  const last=Math.min(height-1,Math.floor(bl.y-.5));
  const rows=[];
  // A row centre must lie inside the ROI. Boundary cells are intersected
  // geometrically; no positive fragment, thin obstacle or road run is removed.
  for(let y=last;y>=first;y--){
    const fraction=(y+.5-tl.y)/(bl.y-tl.y);
    const left=tl.x+(bl.x-tl.x)*fraction,right=tr.x+(br.x-tr.x)*fraction;
    const row={y,left,right,runs:[]};
    let start=null;
    const add=end=>{
      if(end>start) row.runs.push({start,end,row,ratio:(end-start)/(right-left),
        parents:[],paths:0,cost:0,bottleneck:null,previous:null,viable:false});
    };
    for(let x=Math.floor(left);x<Math.ceil(right);x++){
      if(labels[y*width+x]===0 && !decoded.obstacles?.[y*width+x]){if(start===null) start=Math.max(left,x);}
      else if(start!==null){add(Math.min(x,right));start=null;}
    }
    if(start!==null) add(right);
    rows.push(row);
  }
  result.scan={mask_y_start:first,mask_y_end:last,rows_checked:rows.length,
    roi_points:roi.points.map(p=>({...p}))};
  if(!rows.length) return {...result,reason:"영역 안에 검사할 분할 행이 없습니다."};
  const at=(x,y)=>({x:x/width*source.width,y:(y+.5)/height*source.height});
  const bottleneck=(row,start,end,other=null)=>{
    const reference_line=[at(row.left,row.y),at(row.right,row.y)];
    const free_line=[at(start,row.y),at(end,row.y)];
    const total_px=reference_line[1].x-reference_line[0].x;
    const free_px=free_line[1].x-free_line[0].x;
    return {kind:other===null?"row":"row_overlap",mask_y:row.y,mask_y_other:other,
      reference_line,free_line,total_px,free_px,ratio:free_px/total_px};
  };
  const near=rows[0],centre=(near.left+near.right)/2;
  const central=near.runs.find(run=>run.start<=centre&&centre<run.end);
  // dev also accepted a sole off-centre entrance.
  const seed=central ?? (near.runs.length===1 ? near.runs[0] : null);
  const sow=seeds=>{
    for(const row of rows) for(const run of row.runs){
      run.parents=[];run.paths=0;run.cost=0;run.bottleneck=null;run.previous=null;run.viable=false;
    }
    for(const seed of seeds){
      seed.paths=1;seed.cost=seed.ratio;seed.bottleneck=bottleneck(near,seed.start,seed.end);
    }
  };
  const spread=()=>{
    for(let index=1;index<rows.length;index++){
      const previous=rows[index-1].runs,current=rows[index].runs;
      let p=0;
      for(const run of current){
        while(p<previous.length&&previous[p].end<=run.start) p++;
        for(let q=p;q<previous.length&&previous[q].start<run.end;q++){
          const parent=previous[q];
          if(!parent.paths) continue;
          const start=Math.max(run.start,parent.start),end=Math.min(run.end,parent.end);
          if(end<=start) continue;
          run.parents.push(parent);
          run.paths=Math.min(2,run.paths+parent.paths);
          // Use the wider of the two ROI sections as denominator. The overlap
          // is projected onto that section, a conservative image-space bound.
          const wide=parent.row.right-parent.row.left>=run.row.right-run.row.left
            ?parent.row:run.row;
          const other=wide===parent.row?run.row.y:parent.row.y;
          const edge=bottleneck(wide,start,end,other);
          let cost=parent.cost,limit=parent.bottleneck;
          if(edge.ratio<cost){cost=edge.ratio;limit=edge;}
          if(run.ratio<cost){cost=run.ratio;limit=bottleneck(run.row,run.start,run.end);}
          // Stable left-to-right parent order breaks equal-cost ties. No row
          // may be skipped, and a larger disconnected gap is never substituted.
          if(run.previous===null||cost>run.cost){
            run.previous=parent;run.cost=cost;run.bottleneck=limit;
          }
        }
      }
    }
  };
  const complete=()=>rows.at(-1).runs.some(run=>run.paths);
  if(!near.runs.length) return {...result,reason:"가까운 쪽 끝에 도로 구간이 없어 전체 영역의 최소 폭을 산출하지 않았습니다."};
  const canEnter=(reachable,run)=>reachable[near.y*width+Math.floor(run.start)];
  if(seed){
    if(!central && !canEnter(roadReachableFromEntrance(decoded,roi.entrance),seed))
      return {...result,reason:"가까운 쪽의 유일한 옆 통로가 주도로와 연결되지 않아 폭을 산출하지 않았습니다."};
    sow([seed]);spread();
  }
  const fallback=near.runs.length>1 && (!seed || !complete());
  if(fallback){
    const reachable=roadReachableFromEntrance(decoded,roi.entrance);
    // Each run is horizontally connected; membership is the same for every cell.
    const sideSeeds=near.runs.filter(run=>run!==seed && canEnter(reachable,run));
    if(!sideSeeds.length) return {...result,reason:"주도로에서 진입할 수 있는 옆 통로를 확인하지 못했습니다."};
    sow(sideSeeds);spread();
  }
  const endpoints=rows.at(-1).runs.filter(run=>run.paths);
  for(const endpoint of endpoints) endpoint.viable=true;
  for(let index=rows.length-1;index>0;index--)
    for(const run of rows[index].runs)
      if(run.viable) for(const parent of run.parents) parent.viable=true;
  result.diagnostics={
    branch_rows:rows.filter(row=>row.runs.filter(run=>run.paths).length>1).length,
    dead_end_runs:rows.reduce((sum,row)=>sum+row.runs.filter(run=>run.paths&&!run.viable).length,0),
    far_endpoint_count:endpoints.length,
    multiple_complete_paths:endpoints.reduce((sum,run)=>sum+run.paths,0)>1,
  };
  if(!endpoints.length) return {...result,
    reason:"영역의 가까운 끝부터 먼 끝까지 이어진 통로가 없어 최소 폭을 산출하지 않았습니다."};
  let best=endpoints[0];
  for(const endpoint of endpoints) if(endpoint.cost>best.cost) best=endpoint;
  // Assert complete coverage on the selected path, not just on surviving rows.
  let steps=0;
  for(let node=best;node;node=node.previous) steps++;
  if(steps!==rows.length) return {...result,reason:"전체 영역을 빠짐없이 잇는 통로를 확인하지 못했습니다."};
  result.bottleneck=best.bottleneck;
  result.ratio=best.cost;
  if(fallback){
    const cause=central ? "중앙 통로가 도중에 끊겨" : "가까운 줄 가운데에 도로가 없어";
    return {...result,reason:`${cause} 옆 통로의 픽셀 병목을 구했습니다. GIS 기준 폭과 같은 단면인지 확인되지 않아 미터 폭은 보류합니다.`};
  }
  if(!positive(referenceWidth)) return {...result,
    reason:"유효한 기준 도로 폭이 없어 픽셀 병목만 구하고 미터 폭은 산출하지 않았습니다."};
  const metric=referenceWidth*best.cost;
  if(!positive(metric)) return {...result,reason:"유효한 미터 폭을 계산하지 못했습니다."};
  const branched=result.diagnostics.branch_rows>0;
  return {...result,status:"estimated",width_m:metric,
    reason:branched
      ?"분기 중 병목이 가장 넓은 완주 통로 후보의 최소 폭입니다. 인접 행 겹침을 포함하며 분기·경계·GIS 단면과 실차 통행은 확인 전입니다."
      :"사진 분석 영역의 연속 통로에서 모든 행과 인접 행 겹침을 검사한 최소 추정 폭입니다. 경계·GIS 단면과 실차 통행은 확인 전입니다."};
}
