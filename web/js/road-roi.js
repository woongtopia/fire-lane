/* A SegFormer-based ROI draft, not a prediction of the hidden road boundary.
   Only the largest four-connected road component supplies visible boundary evidence.
   The user must correct/confirm the full road, including areas behind obstacles.
   All thresholds below are image-space draft heuristics, not accuracy guarantees. */
import {inspectMaskLine, estimateMaskCandidate} from "./segmentation-line.js";

export const ROAD_ROI_METHOD = "dominant-road-row-envelope-v1";
export const DEFAULT_ROI_LINE_COUNT = 7;
const MIN_ORIGINAL_SPAN = 10;
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const validSource = source => record(source) && Number.isSafeInteger(source.width) &&
  Number.isSafeInteger(source.height) && source.width > 0 && source.height > 0 &&
  source.width <= 100_000_000/source.height;
const cross = (a,b,c) => (b.x-a.x)*(c.y-b.y)-(b.y-a.y)*(c.x-b.x);
const interpolate = (a,b,t) => ({x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t});
const median = values => {
  const sorted = [...values].sort((a,b)=>a-b), middle = Math.floor(sorted.length/2);
  return sorted.length%2 ? sorted[middle] : (sorted[middle-1]+sorted[middle])/2;
};

export function validateRoadRoi(points,source){
  const invalid = reason => ({status:"invalid",reason,points:[]});
  if(!validSource(source)) return invalid("원본 사진의 크기를 확인할 수 없습니다.");
  if(!Array.isArray(points) || points.length !== 4)
    return invalid("영역의 네 꼭짓점을 먼 왼쪽 → 먼 오른쪽 → 가까운 오른쪽 → 가까운 왼쪽 순서로 지정해 주세요.");
  if(points.some(point => !record(point) || !Number.isFinite(point.x) || !Number.isFinite(point.y) ||
    point.x < 0 || point.y < 0 || point.x > source.width || point.y > source.height))
    return invalid("영역의 꼭짓점은 원본 사진 안의 유한한 좌표여야 합니다.");
  const [tl,tr,br,bl] = points;
  if(tr.x-tl.x < MIN_ORIGINAL_SPAN || br.x-bl.x < MIN_ORIGINAL_SPAN ||
    bl.y-tl.y < MIN_ORIGINAL_SPAN || br.y-tr.y < MIN_ORIGINAL_SPAN)
    return invalid("먼 쪽과 가까운 쪽의 좌우 경계를 구분하고, 원본 사진에서 충분한 폭과 길이를 확보해 주세요.");
  // A consistently positive turn is a strict clockwise convex polygon in image coordinates.
  // It also excludes crossed sides, duplicate corners and collinear collapses.
  if(points.some((point,index) => cross(point,points[(index+1)%4],points[(index+2)%4]) <= 0))
    return invalid("경계선이 교차하거나 안으로 꺾이지 않도록 네 꼭짓점을 수정해 주세요.");
  const twiceArea = points.reduce((sum,point,index) => {
    const next = points[(index+1)%4];
    return sum+point.x*next.y-next.x*point.y;
  },0);
  if(twiceArea < 2*MIN_ORIGINAL_SPAN*MIN_ORIGINAL_SPAN)
    return invalid("자동 측정선을 배치하기에는 도로 영역이 너무 작습니다.");
  return {status:"ready",reason:"영역의 형태를 확인했습니다. 실제 도로 경계인지는 원본 사진과 대조해 주세요.",
    points:points.map(({x,y})=>({x,y}))};
}

function floodRoad({width,height,labels},seeds,seen,queue,obstacles){
  let head=0,tail=0;
  const visit=index=>{
    if(seen[index] || labels[index]!==0 || obstacles?.[index]) return;
    seen[index]=1;
    queue[tail++]=index;
  };
  for(const seed of seeds) visit(seed);
  while(head<tail){
    const pixel=queue[head++],x=pixel%width,y=Math.floor(pixel/width);
    if(x>0) visit(pixel-1);
    if(x+1<width) visit(pixel+1);
    if(y>0) visit(pixel-width);
    if(y+1<height) visit(pixel+width);
  }
  return tail;
}

// An obstacle can split the semantic road. Trace only free pixels reachable
// from the near end of the same full-image component that supplied the ROI.
export function roadReachableFromEntrance(decoded,entrance){
  const seen=new Uint8Array(decoded.labels.length);
  floodRoad(decoded,entrance,seen,new Int32Array(seen.length),decoded.obstacles);
  return seen;
}

function dominantRoadRows(decoded,includeEntrance){
  const {width,height,labels} = decoded;
  const seen = new Uint8Array(labels.length), queue = new Int32Array(labels.length);
  let best = null, totalRoadPixels = 0;
  for(let seed=0;seed<labels.length;seed++){
    if(labels[seed] !== 0 || seen[seed]) continue;
    const tail = floodRoad(decoded,[seed],seen,queue);
    totalRoadPixels += tail;
    // A tie keeps the first component in row-major order; distinct components are not joined.
    if(!best || tail > best.pixels){
      const left = new Int32Array(height).fill(width), right = new Int32Array(height).fill(-1);
      const counts = new Uint32Array(height);
      for(let index=0;index<tail;index++){
        const pixel = queue[index], x = pixel%width, y = Math.floor(pixel/width);
        left[y] = Math.min(left[y],x); right[y] = Math.max(right[y],x); counts[y]++;
      }
      best = {pixels:tail,left,right,counts};
      if(includeEntrance){
        const nearStart = counts.findLastIndex(count=>count>0)*width;
        best.entrance = queue.subarray(0,tail).filter(pixel=>pixel>=nearStart);
      }
    }
  }
  return {best,totalRoadPixels};
}

export function proposeRoadRoi(decoded,{includeEntrance=false}={}){
  const failure = (status,reason) => ({status,reason,points:[],method:ROAD_ROI_METHOD});
  // Reuse the measurement module's strict mask/source/label contract without sampling a line.
  if(inspectMaskLine(decoded,[]).status !== "incomplete")
    return failure("invalid","원본 크기와 도로 분할 마스크를 확인할 수 없습니다.");
  const {width,height,source} = decoded;
  const {best,totalRoadPixels} = dominantRoadRows(decoded,includeEntrance);
  if(!best || best.pixels < Math.max(8,Math.ceil(width*height*0.02)))
    return failure("insufficient","연결된 도로 픽셀이 부족합니다. 원본 사진에서 전체 도로 영역을 직접 지정해 주세요.");
  const rows = [];
  for(let y=0;y<height;y++){
    const left = best.left[y], right = best.right[y]+1;
    // Image edges are clipping boundaries, not evidence of the true road edge.
    if(best.counts[y] >= 2 && right-left >= 3 && left > 0 && right < width)
      rows.push({y:y+0.5,left,right});
  }
  const minRows = Math.max(4,Math.ceil(height*0.1));
  if(rows.length < minRows)
    return failure("insufficient","사진 가장자리에서 잘리지 않은 도로 경계 단서가 부족합니다. 전체 도로 영역을 직접 지정해 주세요.");
  // Trim the first/last 10% of supporting rows (vanishing tip and near-camera clutter).
  const trim = Math.floor(rows.length*0.1), central = rows.slice(trim,rows.length-trim);
  const top = central[0].y, bottom = central.at(-1).y;
  if(bottom-top < Math.max(3,height*0.1))
    return failure("insufficient","멀고 가까운 위치를 비교할 도로 영역의 길이가 부족합니다.");
  // Use the median visible endpoints in the far/near 20% row bands.
  // This deliberately avoids extrapolating a global line beyond the observed evidence.
  // Connecting these bands is only an editable straight-alley draft; it does not restore
  // hidden curbs or model a bend. Obstacles inside the polygon remain in the original mask.
  const bandSize = Math.max(2,Math.ceil(central.length*0.2));
  const summarize = samples => ({y:median(samples.map(row=>row.y)),
    left:median(samples.map(row=>row.left)),right:median(samples.map(row=>row.right))});
  const far = summarize(central.slice(0,bandSize)), near = summarize(central.slice(-bandSize));
  const original = (x,y) => ({x:x/width*source.width,y:y/height*source.height});
  const points = [original(far.left,far.y),original(far.right,far.y),
    original(near.right,near.y),original(near.left,near.y)];
  const checked = validateRoadRoi(points,source);
  if(checked.status !== "ready")
    return failure("insufficient","보이는 도로 경계를 안정적인 사각형으로 제안하지 못했습니다. 원본에서 영역을 직접 지정해 주세요.");
  return {status:"ready",reason:"가장 큰 연결 도로 영역의 보이는 경계로 만든 초안입니다. 차량에 가려진 전체 경계를 복원한 결과가 아니므로 네 꼭짓점을 확인·수정해 주세요.",
    points:checked.points,method:ROAD_ROI_METHOD,
    ...(includeEntrance ? {entrance:best.entrance} : {}),
    support:{component_pixels:best.pixels,total_road_pixels:totalRoadPixels,rows:central.length,
      mask_y_range:[far.y,near.y],band_count:2,band_rows:bandSize}};
}

export function makeRoiMeasurementLines(points,source,count=DEFAULT_ROI_LINE_COUNT){
  const checked = validateRoadRoi(points,source);
  if(checked.status !== "ready") return {status:"invalid",reason:checked.reason,lines:[]};
  if(!Number.isSafeInteger(count) || count < 2 || count > 25)
    return {status:"invalid",reason:"자동 측정선 개수는 2~25 사이의 정수여야 합니다.",lines:[]};
  const [tl,tr,br,bl] = checked.points;
  const lines = Array.from({length:count},(_,index)=>{
    const fraction = (index+1)/(count+1);
    const start = interpolate(tl,bl,fraction), end = interpolate(tr,br,fraction);
    return {id:`roi-line-${index+1}`,index,fraction,start,end,points:[{...start},{...end}]};
  });
  return {status:"ready",reason:"확인한 영역의 양옆 경계를 같은 비율로 나눠 측정선을 배치했습니다. 지면의 직각 단면이나 같은 실제 간격을 보장하지 않습니다.",lines};
}

/* An unconfirmed draft, separate from the manually confirmed measurement path.
   Start at the near line's centre (or its sole road run), then follow actual
   overlapping road cells row by row towards the far line. A fork keeps all
   reachable branches but produces no selected width until they rejoin.
   This never invents an occluded full-road boundary or a whole-road minimum. */
export const AUTOMATIC_ROAD_METHOD = "connected-road-draft-v1";

export function proposeAutomaticRoadAnalysis(decoded, referenceWidth = null){
  const roi = proposeRoadRoi(decoded);
  const base = {status:roi.status,method:AUTOMATIC_ROAD_METHOD,reason:roi.reason,roi,
    lines:[],selected_line_index:null,human_confirmed:false,
    whole_road_minimum_width_m:null,passability:null};
  if(roi.status !== "ready") return base;
  const placement = makeRoiMeasurementLines(roi.points,decoded.source);
  if(placement.status !== "ready") return {...base,status:placement.status,reason:placement.reason};
  const {width,height,source,labels} = decoded;
  const [tl,tr,br,bl] = roi.points.map(p=>({x:p.x/source.width*width,y:p.y/source.height*height}));
  // proposeRoadRoi produces horizontal far/near edges. Do not silently apply
  // this row traversal to a differently tilted quadrilateral in the future.
  if(Math.abs(tl.y-tr.y)>1e-8 || Math.abs(bl.y-br.y)>1e-8)
    return {...base,status:"invalid",reason:"자동 통로 추적에 필요한 수평 단면을 만들 수 없습니다."};
  const boundedRuns = y => {
    const centreY = Math.max(tl.y,Math.min(bl.y,y+0.5));
    const t = (centreY-tl.y)/(bl.y-tl.y);
    const left = Math.max(0,Math.floor(tl.x+(bl.x-tl.x)*t));
    const right = Math.min(width,Math.ceil(tr.x+(br.x-tr.x)*t));
    const runs=[];let start=null;
    for(let x=left;x<right;x++){
      if(labels[y*width+x]===0){if(start===null) start=x;}
      else if(start!==null){runs.push({start,end:x});start=null;}
    }
    if(start!==null) runs.push({start,end:right});
    return runs;
  };
  const overlaps=(a,b)=>Math.max(a.start,b.start)<Math.min(a.end,b.end);
  const definitions=placement.lines;
  const last=definitions.at(-1);
  const firstY=Math.max(0,Math.min(height-1,Math.floor(last.start.y/source.height*height)));
  const endY=Math.max(0,Math.floor(definitions[0].start.y/source.height*height));
  const seedRuns=boundedRuns(firstY);
  const centre=(last.start.x+last.end.x)/2/source.width*width;
  const central=seedRuns.filter(run=>run.start<=centre&&centre<run.end);
  const seed=central.length===1 ? central : seedRuns.length===1 ? seedRuns : [];
  const rows=new Map();let reachable=seed;
  for(let y=firstY;y>=endY;y--){
    if(y!==firstY) reachable=boundedRuns(y).filter(run=>reachable.some(previous=>overlaps(run,previous)));
    rows.set(y,reachable);
  }
  const lines=definitions.map(definition=>{
    const line=inspectMaskLine(decoded,definition.points);
    const y=Math.max(0,Math.min(height-1,Math.floor(definition.start.y/source.height*height)));
    const reached=rows.get(y)||[];
    const indices=line.candidates.flatMap((candidate,index)=>{
      const run={start:candidate.start.x/source.width*width,end:candidate.end.x/source.width*width};
      return reached.some(other=>overlaps(run,other)) ? [index] : [];
    });
    const item={id:definition.id,index:definition.index,points:definition.points,
      line,candidate_index:null,status:"disconnected",reason:"가까운 측정선에서 이어진 도로 후보를 찾지 못했습니다.",
      total_px:line.total_px,free_px:null,ratio:null,width_m:null,review_required:true};
    if(!line.candidates.length) return {...item,status:"no_road",reason:"이 선에 도로로 분류된 통로가 없습니다."};
    if(!seed.length) return {...item,status:"ambiguous",reason:"가까운 선의 출발 통로가 불명확합니다. 원본에서 후보를 선택해 주세요."};
    if(indices.length>1) return {...item,status:"ambiguous",reason:"이어진 통로가 여러 갈래입니다. 원본에서 후보를 선택해 주세요."};
    if(indices.length!==1) return item;
    // 'true' here confirms mask-cell connectivity only; human confirmation
    // stays false on the draft and no UI review checkbox is changed.
    const measurement=estimateMaskCandidate(line,indices[0],referenceWidth,true);
    return {...item,candidate_index:indices[0],status:"draft",
      reason:measurement.width_m===null ? "연속 마스크 후보 · 유효한 기준 폭이 없어 픽셀 비율만 표시합니다." :
        "AI 경계와 연속 마스크를 가정한 조건부 초안입니다. 원본 경계·GIS 단면은 확인 전입니다.",
      free_px:measurement.free_px,ratio:measurement.ratio,width_m:measurement.width_m};
  });
  const middle=Math.floor(lines.length/2);
  const usable=lines.filter(line=>line.status==="draft");
  usable.sort((a,b)=>Math.abs(a.index-middle)-Math.abs(b.index-middle)||a.index-b.index);
  return {...base,status:"ready",reason:"가까운 통로와 픽셀로 이어진 후보를 자동 제안했습니다. 초안의 경계·단면은 확인 전이며 최소 폭이나 통행 판정이 아닙니다.",
    lines,selected_line_index:usable[0]?.index??null};
}
