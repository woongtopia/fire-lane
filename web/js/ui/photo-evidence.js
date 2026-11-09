/* Display only the masks and coordinates from the registered width calculation. */
import {decodeSegmentationPreview,CITYSCAPES_CLASSES} from "../segmentation-preview.js";
import {minimumEvidence} from "../demo/road-widths.js";

export function decodeEvidence(payload,photoUrl,hash){
  const o=payload?.observation;
  if(payload?.schema!=="firelane.photo-evidence.v1" || o?.photo_url!==photoUrl)
    throw new Error("사진과 분석 결과가 일치하지 않습니다.");
  if(!payload.preview || !payload.obstacles) throw new Error(o.reason || "분석 대기 중입니다.");
  const d=decodeSegmentationPreview(payload.preview);
  if(d.source.sha256!==hash || o.source_sha256!==hash)
    throw new Error("사진 해시 또는 마스크 좌표가 달라 표시를 중단했습니다.");
  const blocked=decodeObstacleMask(payload.obstacles,d,hash);
  if(o.status==="estimated" && !minimumEvidence(o)) throw new Error("측정선 근거가 유효하지 않습니다.");
  return {decoded:d,blocked,observation:o};
}

// DaCUP 마스크가 같은 원본·같은 분할 격자일 때만 0/1 배열로 푼다(로컬 근거·공통 API 공용).
export function decodeObstacleMask(a,d,hash){
  if(a?.source?.sha256!==hash || d.source.sha256!==hash
    || a.source.width!==d.source.width || a.source.height!==d.source.height
    || a.model!=="DaCUP-woinpaint" || a.threshold!==.5
    || a.schema!=="firelane.obstacle-mask.v1"
    || a.mask?.width!==d.width || a.mask.height!==d.height)
    throw new Error("사진 해시 또는 마스크 좌표가 달라 표시를 중단했습니다.");
  const blocked=new Uint8Array(d.width*d.height);
  if(!Array.isArray(a.mask.runs) || !a.mask.runs.length || a.mask.runs.length>blocked.length)
    throw new Error("장애물 마스크가 잘못되었습니다.");
  let offset=0;
  for(const run of a.mask.runs){
    if(!Array.isArray(run) || run.length!==2 || ![0,1].includes(run[0])
      || !Number.isSafeInteger(run[1]) || run[1]<=0 || offset+run[1]>blocked.length)
      throw new Error("장애물 마스크가 잘못되었습니다.");
    blocked.fill(run[0],offset,offset+run[1]); offset+=run[1];
  }
  if(offset!==blocked.length) throw new Error("장애물 마스크가 불완전합니다.");
  return blocked;
}

const sha256Hex=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),
  n=>n.toString(16).padStart(2,"0")).join("");

/** 공유 서버가 저장한 SegFormer 분할 결과를 같은 사진 위에만 그린다(해시·크기 불일치는 중단). */
export async function renderSegmentationOverlay(sourceUrl,preview){
  const original=await fetch(sourceUrl,{cache:"no-store",signal:AbortSignal.timeout(20000)});
  if(!original.ok) throw new Error("원본 사진을 불러오지 못했습니다.");
  const bytes=await original.arrayBuffer();
  const d=decodeSegmentationPreview(preview);
  if(d.source.sha256!==await sha256Hex(bytes)) throw new Error("분할 결과가 이 사진의 것이 아닙니다(사진 해시 불일치).");
  const result=await drawEvidence(bytes,d,null,null,"segformer");
  return {...result,caption:`서버 분석 저장본 · ${result.caption}`};
}

export async function renderPhotoEvidence(photoUrl,sourceUrl,mode){
  const options={cache:"no-store",credentials:"same-origin",signal:AbortSignal.timeout(20000)};
  const list=await fetch("/api/road-widths",options);
  if(!list.ok) throw new Error("로컬 분석 서버에 연결할 수 없습니다.");
  const state=await list.json();
  const item=state.roads?.flatMap(r=>r.observations || []).find(o=>o.photo_url===photoUrl);
  if(!item) throw new Error("등록된 분석 사진이 아닙니다.");
  const [response,original]=await Promise.all([
    fetch(`/api/road-widths/evidence/${encodeURIComponent(item.photo_id)}`,options),fetch(sourceUrl,options)]);
  if(!response.ok || !original.ok) throw new Error("사진 분석 근거를 불러오지 못했습니다.");
  const bytes=await original.arrayBuffer();
  const {decoded:d,blocked,observation:o}=decodeEvidence(await response.json(),photoUrl,await sha256Hex(bytes));
  return drawEvidence(bytes,d,blocked,o,mode);
}

// 계산에 쓴 마스크·좌표만 그린다. blocked(DaCUP)가 없으면 DaCUP 보기는 그리지 않는다.
async function drawEvidence(bytes,d,blocked,o,mode){
  const bitmap=await createImageBitmap(new Blob([bytes]));
  try {
    if(bitmap.width!==d.source.width || bitmap.height!==d.source.height) throw new Error("원본 사진 방향·크기가 다릅니다.");
    const canvas=document.createElement("canvas");
    canvas.width=d.width; canvas.height=d.height;
    const ctx=canvas.getContext("2d"); ctx.drawImage(bitmap,0,0,d.width,d.height);
    let caption;
    if(mode==="segformer" || mode==="dacup"){
      const overlay=document.createElement("canvas"); overlay.width=d.width; overlay.height=d.height;
      const oc=overlay.getContext("2d"), pixels=oc.createImageData(d.width,d.height);
      if(mode==="dacup" && !blocked) throw new Error("이 분석에는 DaCUP 마스크가 없습니다.");
      for(let i=0;i<d.labels.length;i++){
        const color=mode==="segformer" ? CITYSCAPES_CLASSES[d.labels[i]].color : [255,50,100];
        pixels.data.set([...color,mode==="segformer" ? 130 : blocked[i] ? 180 : 0],i*4);
      }
      oc.putImageData(pixels,0,0); ctx.drawImage(overlay,0,0);
      const present=CITYSCAPES_CLASSES.filter(c=>d.counts[c.id]>0);
      caption=mode==="segformer" ? `SegFormer ${d.model.id.includes("-b2-") ? "B2" : "B0"} 의미분류 · 원본 위 51% 색상 표시. 범례: 보라=차도, 분홍=보도, 파랑=차량, 회색=건물·벽. 분류: `+present.map(c=>c.label).join("·")
        : "DaCUP · 빨강=장애물 의심 영역(score > 0.5). 해당 픽셀은 통로에서 제외합니다. 타이어·차종 분류가 아닙니다.";
    } else if(mode==="measurement"){
      if(o.status!=="estimated") caption=`미산출: ${o.reason} · 측정선을 만들지 않았습니다.`;
      else {
        const sx=d.width/d.source.width, sy=d.height/d.source.height;
        const point=p=>[p.x*sx,p.y*sy];
        const line=(points,color,width,dash=[])=>{
          ctx.beginPath(); ctx.strokeStyle=color; ctx.lineWidth=width; ctx.setLineDash(dash);
          points.forEach((p,i)=>ctx[i ? "lineTo":"moveTo"](...point(p))); ctx.stroke(); ctx.setLineDash([]);
        };
        const roi=o.scan.roi_points; line([...roi,roi[0]],"#ffd43b",2,[7,5]);
        const b=o.bottleneck;
        line(b.reference_line,"#00ddff",7); line(b.free_line,"#63ff69",4);
        ctx.font="bold 18px sans-serif"; ctx.lineWidth=4;
        b.free_line.forEach((p,i)=>{
          const [x,y]=point(p); ctx.fillStyle="#63ff69"; ctx.beginPath(); ctx.arc(x,y,6,0,Math.PI*2);ctx.fill();
          const label=i ? "B":"A", tx=Math.min(canvas.width-20,Math.max(4,x+8)),ty=Math.max(22,y-12);
          ctx.strokeStyle="#102030";ctx.strokeText(label,tx,ty);ctx.fillStyle="#fff";ctx.fillText(label,tx,ty);
        });
        if(b.kind==="row_overlap"){
          const y=(b.mask_y_other+.5)*d.source.height/d.height;
          line(b.reference_line.map(p=>({x:p.x,y})),"#ffb74d",2,[3,4]);
        }
        const pos=p=>`(${p.x.toFixed(1)}, ${p.y.toFixed(1)})`;
        caption=`노랑 점선=분석 범위 · 하늘색=기준 전체 폭 · 초록 A–B=남은 통로\nGIS ${o.reference_width_m.toFixed(2)}m × (${b.free_px.toFixed(1)} / ${b.total_px.toFixed(1)}px) = ${o.width_m.toFixed(3)}m\nA ${pos(b.free_line[0])} → B ${pos(b.free_line[1])} · 원본 좌표\n${b.kind==="row_overlap" ? "인접 두 행의 겹치는 통로가 병목입니다(주황 점선=인접 행). " : ""}이미지 ROI 비율 추정이며 실제 타이어 접지·지면 원근 보정선은 아닙니다.`;
      }
    } else throw new Error("지원하지 않는 보기입니다.");
    return {url:canvas.toDataURL("image/png"),caption};
  } finally {bitmap.close();}
}

/* 공통 API(simulation) 사진. 버튼은 저장된 결과를 조회만 하고 AI를 다시 실행하지 않는다(DECISIONS §395).
   결과 ID는 현재 사진의 완료된 분석 → 촬영 회차 항목 → 도로의 현재 게시 결과 순서로 찾고,
   저장된 기록의 원본 해시·크기가 이 사진과 같을 때만 그린다. */
// DaCUP 마스크는 SegFormer + DaCUP 설정(cfg-segformer-dacup-corridor-v1) 결과에만 있다(DECISIONS §396).
export const SHARED_DACUP_MISSING="DaCUP 미사용 · 이 분석은 SegFormer만 쓴 설정이라 장애물 마스크가 없습니다. 폭 계산에 쓰지 않은 마스크는 그리지 않습니다.";

export function sharedResultTarget(photo,publishedResultId=null){
  const analysis=photo?.analysis;
  if(analysis){
    if(analysis.is_current===false || (analysis.photo_id && analysis.photo_id!==photo.photoId)
      || (analysis.version!==undefined && analysis.version!==photo.version)
      || (analysis.result?.road_segment_id && analysis.result.road_segment_id!==photo.roadId))
      return {reason:"현재 사진과 다른 입력의 분석 결과입니다. 최신 사진을 다시 열어 주세요."};
    if(["queued","running"].includes(analysis.status)) return {reason:"AI 분석 중입니다. 끝난 뒤 보기를 다시 선택하세요."};
    if(!["succeeded","failed"].includes(analysis.status)) return {reason:"현재 사진의 분석이 완료되지 않았습니다."};
    if(analysis.result?.analysis_result_id) return {resultId:analysis.result.analysis_result_id};
  }
  const item=photo?.captureItem;
  if(item){
    if(photo.captureVerificationMessage)return {reason:photo.captureVerificationMessage};
    if(item.analysis_result_id) return {resultId:item.analysis_result_id};
    return {reason:item.analysis_status==="pending" ? "AI 분석 대기 중입니다. 결과가 저장된 뒤 보기를 다시 선택하세요."
      : `AI 분석 실패${item.reason_code ? `(${item.reason_code})` : ""} · 저장된 분석 결과가 없습니다.`};
  }
  if(analysis) return {reason:"이 분석의 저장된 결과가 없습니다."};
  if(publishedResultId) return {resultId:publishedResultId};
  return {reason:"재분석 필요 · 이 사진에 연결된 저장 분석 결과가 없습니다."};
}

export async function renderSharedPhotoEvidence({photo,sourceUrl,mode,publishedResultId=null,fetchRecord}){
  if(!photo?.shared || photo.dataset!=="simulation") throw new Error("분석 그림은 simulation 공유 사진에서만 표시합니다.");
  if(!["segformer","dacup","measurement"].includes(mode)) throw new Error("지원하지 않는 보기입니다.");
  const target=sharedResultTarget(photo,publishedResultId);
  if(!target.resultId) return {url:null,caption:target.reason};
  const read=kind=>Promise.resolve().then(()=>fetchRecord(target.resultId,kind)).then(record=>({record}),error=>{
    // 기록이 없는 과거 결과·실행 오류 결과는 404다. 임의 그림으로 채우지 않는다.
    if(error?.status===404) return {missing:`재분석 필요 · ${error.message}`};
    throw error;
  });
  const [bytes,preview,measurement,obstacles]=await Promise.all([
    fetch(sourceUrl,{cache:"no-store",signal:AbortSignal.timeout(20000)}).then(response=>{
      if(!response.ok) throw new Error("원본 사진을 불러오지 못했습니다.");
      return response.arrayBuffer();
    }),
    read("segmentation"),mode==="measurement" ? read("measurement") : null,
    mode==="dacup" ? read("obstacles") : null]);
  const missing=preview.missing || measurement?.missing;
  if(missing) return {url:null,caption:missing};
  const d=decodeSegmentationPreview(preview.record), hash=await sha256Hex(bytes);
  if(d.source.sha256!==hash){
    const item=photo.captureItem;
    return {url:null,caption:item?.analysis_status==="reused"
      ? `이전 분석 재사용 · 분석 원본 사진 ${item.analysis_photo_id}의 결과라 이 사진 위에는 그리지 않습니다.`
      : `재분석 필요 · 결과 ${target.resultId}는 다른 사진(원본 해시 불일치)의 분석이라 겹쳐 그리지 않습니다.`};
  }
  // 이 사진의 SegFormer 기록은 있는데 DaCUP 마스크만 없으면 SegFormer만 쓴 설정의 결과다.
  if(obstacles?.missing) return {url:null,caption:SHARED_DACUP_MISSING};
  let o=null;
  if(measurement){
    o=measurement.record;
    if(o?.schema!=="firelane.photo-width.v2" || o.source?.sha256!==hash
      || o.source.width!==d.source.width || o.source.height!==d.source.height
      || !["estimated","unavailable"].includes(o.status))
      throw new Error("측정 근거가 이 사진·분할 결과와 맞지 않습니다.");
    if(o.status==="estimated" && (!minimumEvidence(o) || o.scan.mask_y_end>=d.height))
      throw new Error("측정선 근거가 유효하지 않습니다.");
  }
  const blocked=obstacles ? decodeObstacleMask(obstacles.record,d,hash) : null;
  const result=await drawEvidence(bytes,d,blocked,o,mode);
  return {...result,caption:`${result.caption}\n결과 ${target.resultId}`};
}
