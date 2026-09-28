/* One original-photo measurement line through a decoded Cityscapes mask.
   Pixel cells are sampled without interpolation, cleanup or obstacle-size filtering.
   Candidates are separate road runs, never an automatic choice or a traffic verdict. */
import {CITYSCAPES_CLASSES} from "./segmentation-preview.js";

const ROAD_LABEL = 0;
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const finitePoint = point => record(point) && Number.isFinite(point.x) && Number.isFinite(point.y);
const positiveNumber = value => typeof value === "number" && Number.isFinite(value) && value > 0;

function validDecoded(decoded){
  if(!record(decoded) || !record(decoded.source)) return false;
  const {width,height,labels,source} = decoded;
  // Match the existing preview decoder's size and aspect-rounding boundaries.
  if(!positiveInteger(width) || !positiveInteger(height) || width > 1024 || height > 1024 ||
     !positiveInteger(source.width) || !positiveInteger(source.height) ||
     source.width > 100_000_000/source.height || !(labels instanceof Uint8Array) ||
     labels.length !== width*height) return false;
  const aspectError = source.width >= source.height
    ? Math.abs(height-width*source.height/source.width)
    : Math.abs(width-height*source.width/source.height);
  if(aspectError > 1) return false;
  // Reject a damaged class array even if the bad pixel is away from this line.
  for(const label of labels) if(label >= CITYSCAPES_CLASSES.length) return false;
  return true;
}

export function inspectMaskLine(decoded,points){
  const empty = {status:"incomplete",reason:"전체 차도의 왼끝과 오른끝 두 점을 선택해 주세요.",
    total_px:null,candidates:[],color:null};
  const invalid = reason => ({...empty,status:"invalid",reason});
  if(!validDecoded(decoded))
    return invalid("원본 크기와 도로 분할 마스크를 확인할 수 없습니다.");
  if(!Array.isArray(points) || points.length > 2)
    return invalid("측정선에는 원본 사진 좌표의 두 점만 사용할 수 있습니다.");
  for(const point of points){
    if(!finitePoint(point) || point.x < 0 || point.y < 0 ||
       point.x > decoded.source.width || point.y > decoded.source.height)
      return invalid("측정점은 원본 사진의 범위 안에 있어야 합니다.");
  }
  if(points.length < 2) return empty;
  const [a,b] = points, dx = b.x-a.x, dy = b.y-a.y;
  const total = Math.hypot(dx,dy);
  if(dx <= 0 || total < 10)
    return invalid("전체 차도의 왼끝부터 오른끝까지 충분히 떨어진 두 점을 선택해 주세요.");

  const ax = a.x/decoded.source.width*decoded.width;
  const ay = a.y/decoded.source.height*decoded.height;
  const mx = b.x/decoded.source.width*decoded.width-ax;
  const my = b.y/decoded.source.height*decoded.height-ay;
  const cuts = new Set([0,1]);
  const addCrossings = (origin,delta,limit) => {
    if(delta === 0) return;
    for(let boundary=1;boundary<limit;boundary++){
      const t = (boundary-origin)/delta;
      if(t > 0 && t < 1) cuts.add(t);
    }
  };
  addCrossings(ax,mx,decoded.width);
  addCrossings(ay,my,decoded.height);
  // Only identical crossings are deduplicated; no positive-length run is removed.
  const ts = [...cuts].sort((left,right)=>left-right);
  const candidates = [];
  const originalPoint = t => t === 0 ? {...a} : t === 1 ? {...b} : {x:a.x+dx*t,y:a.y+dy*t};
  const addCandidate = (start_t,end_t) => {
    const ratio = end_t-start_t;
    candidates.push({start_t,end_t,start:originalPoint(start_t),end:originalPoint(end_t),
      length_px:total*ratio,ratio});
  };
  let runStart = null;
  for(let index=0;index<ts.length-1;index++){
    const left = ts[index], right = ts[index+1], middle = left+(right-left)/2;
    // At an outer image edge, use the last pixel rather than an out-of-range cell.
    const x = Math.max(0,Math.min(decoded.width-1,Math.floor(ax+mx*middle)));
    const y = Math.max(0,Math.min(decoded.height-1,Math.floor(ay+my*middle)));
    if(decoded.labels[y*decoded.width+x] === ROAD_LABEL){
      if(runStart === null) runStart = left;
    } else if(runStart !== null){
      addCandidate(runStart,left); runStart = null;
    }
  }
  if(runStart !== null) addCandidate(runStart,1);
  return {status:candidates.length ? "ready" : "no_road",
    reason:candidates.length ? "분리된 도로 후보 중 사진과 대조할 한 통로를 직접 선택해 주세요." :
      "이 측정선에 도로로 분류된 구간이 없습니다. 사진과 분할 결과를 확인해 주세요.",
    total_px:total,candidates,color:null};
}

// This tolerance checks an already calculated record; it never merges mask runs.
const closeNumber = (a,b) => Math.abs(a-b) <= Number.EPSILON*8*Math.max(1,Math.abs(a),Math.abs(b));
function validCandidates(line){
  let previousEnd = 0;
  for(const candidate of line.candidates){
    if(!record(candidate) || !Number.isFinite(candidate.start_t) || !Number.isFinite(candidate.end_t) ||
       candidate.start_t < previousEnd || candidate.end_t > 1 || candidate.start_t >= candidate.end_t ||
       !finitePoint(candidate.start) || !finitePoint(candidate.end) || candidate.start.x >= candidate.end.x ||
       !positiveNumber(candidate.length_px) || !positiveNumber(candidate.ratio) || candidate.ratio > 1 ||
       !closeNumber(candidate.ratio,candidate.end_t-candidate.start_t) ||
       !closeNumber(candidate.length_px,line.total_px*candidate.ratio)) return false;
    previousEnd = candidate.end_t;
  }
  return true;
}

export function estimateMaskCandidate(line,index,referenceWidth = null,confirmed = false){
  const empty = {status:"invalid",reason:"측정선과 도로 후보를 다시 확인해 주세요.",
    total_px:null,free_px:null,ratio:null,width_m:null,color:null,
    start_t:null,end_t:null,start:null,end:null};
  if(!record(line)) return empty;
  if(line.status === "invalid" || line.status === "incomplete")
    return {...empty,status:line.status,reason:line.reason || empty.reason};
  if(!positiveNumber(line.total_px) || line.total_px < 10 || !Array.isArray(line.candidates) ||
     line.color !== null) return empty;
  const base = {...empty,total_px:line.total_px};
  if(line.status === "no_road" && line.candidates.length === 0)
    return {...base,status:"no_road",reason:line.reason || "선택할 도로 후보가 없습니다."};
  if(line.status !== "ready" || !line.candidates.length || !validCandidates(line)) return empty;
  if(index === null || index === undefined)
    return {...base,status:"selection_required",reason:"도로 후보 중 한 통로를 직접 선택해 주세요."};
  if(!Number.isSafeInteger(index) || index < 0 || index >= line.candidates.length)
    return {...base,reason:"선택한 도로 후보 번호가 유효하지 않습니다."};
  const candidate = line.candidates[index];
  const selected = {...base,free_px:candidate.length_px,ratio:candidate.ratio,
    start_t:candidate.start_t,end_t:candidate.end_t,start:{...candidate.start},end:{...candidate.end}};
  if(confirmed !== true)
    return {...selected,status:"confirm_continuity",reason:"선택한 두 끝 사이가 원본 사진에서도 이어진 한 통로인지 확인해 주세요."};
  if(referenceWidth === null || referenceWidth === undefined || referenceWidth === "")
    return {...selected,status:"scale_required",reason:"선택한 출처의 차도 기준 폭이 없어 픽셀 비율만 표시합니다."};
  if(!positiveNumber(referenceWidth))
    return {...selected,reason:"선택한 출처의 차도 기준 폭은 양수의 유한한 m 숫자여야 합니다."};
  const width = candidate.ratio*referenceWidth;
  if(!positiveNumber(width))
    return {...selected,reason:"입력한 기준 폭으로 유효한 미터 폭을 계산할 수 없습니다."};
  return {...selected,status:"estimated",width_m:width,
    reason:"선택한 마스크 구간의 보정 전 추정 폭입니다. 분할 오류·주차 및 소방차 보정·통행 판정은 별도입니다."};
}
