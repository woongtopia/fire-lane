/* 회차에서 검증한 사진만 방향별로 비교한다. 서버의 전역 게시 상태에는 쓰지 않는다. */
import {WIDTH_DEDUCTION_M,hasCorrectedWidth} from "../road-assessment/measured-width.js";
const identifier=value=>typeof value==="string" && Boolean(value.trim());

export function acceptsCaptureResult(result){
  return Boolean(result) && (result.status===undefined || result.status==="succeeded")
    && (result.publication_status==="published"
      || result.publication_status==="history_only" && result.publication_reason_code==="superseded_input");
}

function directionEvidence(entry,scope,roadId,published,multiple){
  const {item,photo,analysis}=entry,result=analysis?.result;
  if(item.analysis_status==="failed")return {reason:item.reason_message || "이번 사진 분석 실패 · 미확인"};
  if(entry.error)return {reason:entry.error};
  if(item.analysis_status==="pending" && ["failed","cancelled","expired"].includes(scope.status))
    return {reason:"촬영이 종료되어 이 방향의 분석 결과를 확인할 수 없습니다"};
  if(item.analysis_status==="pending" || entry.checking && !entry.verified)
    return {pending:true,reason:"이번 사진 분석을 기다리는 중입니다"};
  const reused=item.analysis_status==="reused",sourceId=reused ? item.analysis_photo_id : item.photo_id;
  const verified=entry.verified===true && ["succeeded","reused"].includes(item.analysis_status)
    && identifier(item.photo_id) && identifier(item.job_id)
    && identifier(item.analysis_result_id) && identifier(sourceId)
    && photo?.photoId===item.photo_id && photo.dataset===scope.dataset && photo.roadId===roadId
    && photo.siteId===item.camera_id && Number.isSafeInteger(photo.version) && photo.version>=1
    && analysis?.status==="succeeded" && analysis.job_id===item.job_id && analysis.photo_id===sourceId
    && analysis.is_current!==false && result?.analysis_result_id===item.analysis_result_id
    && result.road_segment_id===roadId && result.vehicle_profile_id===scope.vehicleProfileId
    && result.config_id===scope.configId && acceptsCaptureResult(result)
    && (reused || item.analysis_photo_id==null || item.analysis_photo_id===item.photo_id);
  if(!verified)return {reason:"이번 사진과 분석 결과의 연결을 확인할 수 없습니다"};
  if(result.publication_status==="published" && published?.observation_state==="current"
    && published.analysis_result_id===result.analysis_result_id){
    if(!hasCorrectedWidth(published.raw_free_width_m,published.free_width_m)
      || (published.ai_color==="red")!==(published.free_width_m<scope.vehicleWidth)
      || (result.raw_free_width_m!==undefined && result.raw_free_width_m!==published.raw_free_width_m)
      || (result.free_width_m!==undefined && result.free_width_m!==published.free_width_m)
      || (result.color!==undefined && result.color!==published.ai_color))
      return {reason:"게시된 도로 상태의 측정 폭을 확인할 수 없습니다"};
    return {entry,status:published};
  }

  // 한 방향만 찍었을 때는 기존 게시 ID 대조를 유지한다. 여러 방향 중 먼저 완료됐던
  // 게시 결과와 최신 접수에 밀린 같은 회차 작업은 각 작업 자체의 측정·차량 근거로 비교한다.
  if(!multiple && result.publication_status==="published" && !scope.publicationChecked)
    return {pending:true,reason:"이번 사진의 게시된 도로 상태를 확인하고 있습니다"};
  if(!multiple && result.publication_status==="published" && Number.isSafeInteger(result.road_status_version)
    && result.road_status_version>=0)
    return {reason:"게시된 도로 상태가 이번 사진의 분석 결과와 다릅니다",supersededVersion:result.road_status_version};
  if(!multiple || reused && result.publication_status==="history_only"
    || result.status!=="succeeded" || result.vehicle_width_state!=="confirmed"
    || result.passage_deduction_state!=="applied" || !Number.isFinite(result.vehicle_width_m)
    || result.vehicle_width_m!==scope.vehicleWidth || result.passage_deduction_m!==WIDTH_DEDUCTION_M
    || !hasCorrectedWidth(result.raw_free_width_m,result.free_width_m)
    || !["red","yellow","green"].includes(result.color)
    || (result.color==="red")!==(result.free_width_m<result.vehicle_width_m)
    || (result.publication_status==="history_only" ? result.road_status_version!==null
      : !Number.isSafeInteger(result.road_status_version) || result.road_status_version<0))
    return {reason:"게시된 도로 상태가 이번 사진의 분석 결과와 다릅니다"};
  return {entry,status:{road_segment_id:roadId,vehicle_profile_id:result.vehicle_profile_id,
    observation_state:"current",analysis_result_id:result.analysis_result_id,ai_color:result.color,
    raw_free_width_m:result.raw_free_width_m,free_width_m:result.free_width_m,version:result.road_status_version}};
}

export function aggregateCaptureRoad(entries,scope,roadId,published,comparisonWidth){
  const multiple=entries.length>1;
  const keys=item=>[
    JSON.stringify(["direction",item.camera_id,item.direction_id]),
    "run:"+item.client_run_id,
    ...(item.analysis_result_id ? ["result:"+item.analysis_result_id] : []),
    ...(item.photo_id ? ["photo:"+item.photo_id] : []),
  ];
  const counts=new Map();
  for(const {item} of entries){
    for(const key of keys(item))counts.set(key,(counts.get(key) ?? 0)+1);
  }
  let narrowest=null,unknown=null;
  for(const entry of entries){
    const evidence=keys(entry.item).some(key=>counts.get(key)>1)
      ? {reason:"같은 도로의 여러 촬영 결과 · 방향별 근거 중복"}
      : directionEvidence(entry,scope,roadId,published,multiple);
    if(evidence.reason){
      if(!unknown || unknown.pending && !evidence.pending)unknown=evidence;
      continue;
    }
    if(!narrowest || evidence.status.free_width_m<narrowest.status.free_width_m)narrowest=evidence;
  }
  // 화면의 선택 차량은 분석 기준 차량과 다를 수 있다. 그 차량도 통과할 수 없는 경우만
  // 다른 방향의 대기·실패보다 우선하며, 동점이면 처음 수령한 방향을 유지한다.
  const blocks=narrowest && (Number.isFinite(comparisonWidth)
    ? narrowest.status.free_width_m<comparisonWidth : narrowest.status.ai_color==="red");
  return blocks || !unknown ? {...narrowest,blocks} : unknown;
}
