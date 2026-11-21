/* 촬영 회차의 사진과 실제 분석 출처를 확인해 기존 사진창·도로 저장소에 전달한다. */
import {acceptsCaptureResult} from "../demo/capture-road-evidence.js";
import {hasCorrectedWidth} from "../road-assessment/measured-width.js";
const id=value=>typeof value==="string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const cancelled=()=>new DOMException("이전 촬영 요청입니다.","AbortError");
// 사진별 경과 시간은 분석 근거를 바꾸지 않는다. 나머지 항목 변화는 계속 재검증한다.
const itemEvidenceKey=item=>JSON.stringify(Object.fromEntries(Object.entries(item)
  .filter(([key])=>!["capture_ms","registration_ms","analysis_ms"].includes(key))));

export function capturePhoto(record,item,round){
  if(record?.photo_id!==item.photo_id || record.camera_id!==item.camera_id
    || record.road_segment_id!==item.road_segment_id || record.source_kind!=="simulation"
    || record.scenario_id!==round.scenario_id || record.scene_version!==item.scene_version
    || !Number.isSafeInteger(record.version) || record.version<1
    || !Number.isFinite(Date.parse(record.captured_at))
    || Date.parse(record.captured_at)!==Date.parse(item.captured_at))throw new Error("이번 촬영 사진의 지점·도로·장면·시각이 응답과 다릅니다.");
  return {photoId:record.photo_id,siteId:record.camera_id,roadId:record.road_segment_id,version:record.version,
    dataset:"simulation",shared:true,sourceKind:"simulation",label:record.label || item.direction_id,
    capturedAt:record.captured_at,capturedTimestamp:record.captured_at,
    imageWidth:record.image_width,imageHeight:record.image_height,maskingStatus:record.masking_status,
    url:`/api/v1/photos/${encodeURIComponent(record.photo_id)}/content?version=${record.version}`,
    captureItem:structuredClone(item),scenarioId:round.scenario_id,captureVehicleProfileId:round.vehicle_profile_id,
    captureContextId:round.context_id,captureRequestId:round.capture_request_id,
    sha256:record.sha256 ?? null,example:record.example===true};
}

// 격자와 재검토 대화상자가 같은 회차·방향·작업·차량의 분석 원본만 읽는다.
export function captureAnalysisMatches(analysis,source,item,round){
  const sourceId=item.analysis_status==="reused" ? item.analysis_photo_id : item.photo_id;
  const result=analysis?.result;
  return ["succeeded","reused"].includes(item.analysis_status) && id(sourceId) && (item.analysis_status!=="reused" || sourceId!==item.photo_id)
    && id(item.job_id) && id(item.analysis_result_id)
    && analysis?.job_id===item.job_id && analysis.photo_id===sourceId && analysis.status==="succeeded"
    && analysis.is_current!==false && source?.photo_id===sourceId && source.source_kind==="simulation" && source.scenario_id===round.scenario_id
    && source.camera_id===item.camera_id && source.road_segment_id===item.road_segment_id
    && Number.isSafeInteger(source.version) && source.version>=1
    && (analysis.version===undefined || analysis.version===source.version)
    && result?.analysis_result_id===item.analysis_result_id && result.road_segment_id===item.road_segment_id
    && result.vehicle_profile_id===round.vehicle_profile_id && result.config_id===round.config_id && acceptsCaptureResult(result)
    && (result.publication_status!=="history_only" || item.analysis_status==="reused" || round.items.some(other=>
      other.road_segment_id===item.road_segment_id && (other.camera_id!==item.camera_id || other.direction_id!==item.direction_id)))
    && (item.analysis_status!=="succeeded" || analysis.client_run_id===item.client_run_id);
}

export function captureTrafficValue(result){
  if(!acceptsCaptureResult(result) || result.vehicle_width_state!=="confirmed" || result.passage_deduction_state!=="applied"
    || !Number.isFinite(result.vehicle_width_m) || result.vehicle_width_m<=0 || !hasCorrectedWidth(result.raw_free_width_m,result.free_width_m)
    || !["red","yellow","green"].includes(result.color) || (result.color==="red")!==(result.free_width_m<result.vehicle_width_m))return null;
  return {resultId:result.analysis_result_id,color:result.color,width:result.free_width_m};
}

export function createCaptureResults({photos,roadWidths,request,catalog,onItems=()=>{},onJudgmentRound,allowSavedPhotos=true}){
  let context=null,requestId=null,generation=0,version=0,roundIndex=0,lastEntries=[],displayedEntries=[],displayedRequestId=null;
  const scope=()=>context && {contextId:context.contextId,requestId,...(context.config.scenarioId ? {scenarioId:context.config.scenarioId} : {}),
    vehicleProfileId:context.config.vehicleProfileId,configId:context.config.configId,dataset:"simulation",request,catalog};
  function beginRound(nextId){
    if(!context || nextId===requestId)return;
    generation++;requestId=nextId;version=0;lastEntries=[];
    if(nextId!==null)roundIndex++;
    photos.setCaptureScope({contextId:context.contextId,requestId,scenarioId:context.config.scenarioId ?? null});
    roadWidths.setCaptureScope(scope());
    onItems(displayedEntries.map(entry=>({...entry,previousRound:true})));
  }
  function begin(next){
    generation++;context=next;requestId=null;version=0;roundIndex=0;lastEntries=[];displayedEntries=[];displayedRequestId=null;
    // scenarioId는 경로 밖 CCTV의 최신 사진을 같은 시나리오 안에서만 찾는 데 쓴다(#345).
    photos.setCaptureScope(next ? {contextId:next.contextId,requestId:null,scenarioId:next.config.scenarioId ?? null} : null,{reset:true});
    roadWidths.setCaptureScope(scope());
    onItems([]);
  }
  async function apply(round,{contextId,signal}){
    if(!context || contextId!==context.contextId || round.context_id!==contextId)throw cancelled();
    if(round.vehicle_profile_id!==context.config.vehicleProfileId || round.config_id!==context.config.configId
      || (context.config.scenarioId && context.config.scenarioId!==round.scenario_id))
      throw new Error("이번 촬영 문맥의 차량·설정·시나리오와 다릅니다.");
    signal?.throwIfAborted();
    if(!id(round.capture_request_id) || !Number.isSafeInteger(round.version) || round.version<1)throw new Error("촬영 회차의 ID·버전을 확인할 수 없습니다.");
    if(requestId===null)beginRound(round.capture_request_id);
    if(requestId!==round.capture_request_id)throw cancelled();
    if(round.version<version)throw cancelled();
    version=round.version;
    const epoch=++generation,check=()=>{
      signal?.throwIfAborted();
      if(epoch!==generation || contextId!==context?.contextId || round.capture_request_id!==requestId || round.version<version)throw cancelled();
    };
    const previous=new Map(lastEntries.map(entry=>[entry.item.client_run_id,entry]));
    const entries=round.items.map(item=>{
      const known=previous.get(item.client_run_id);
      if(known?.verified && itemEvidenceKey(known.item)===itemEvidenceKey(item))
        return {...known,item:structuredClone(item),checking:true};
      return {item:structuredClone(item),photo:null,analysis:null,verified:false,error:null,checking:true};
    });
    lastEntries=entries;
    const photoReads=new Map(),jobReads=new Map();
    const read=path=>request(path,{signal:signal ? AbortSignal.any([signal,AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000)});
    const readPhoto=photoId=>{
      if(!photoReads.has(photoId))photoReads.set(photoId,read(`/photos/${encodeURIComponent(photoId)}`));
      return photoReads.get(photoId);
    };
    const packet={contextId,requestId,version:round.version};
    // 수령 전(pending)에는 3D의 방향 계획이 없다. 수령 뒤에는 사진보다 먼저 방향을 확인할 수 있다.
    const directions=round.status==="pending" ? undefined : round.items
      .filter(item=>item.direction_id && item.road_segment_id)
      .map(({camera_id,direction_id,road_segment_id})=>({camera_id,direction_id,road_segment_id}));
    // 원본이 이미 등록됐거나 요청한 도로를 비추지 않아 건너뛴 CCTV는 미수신 대상에서 제외한다.
    const receivedOrSkipped=new Set(round.items.filter(item=>item.photo_id || item.reason_code==="no_requested_road")
      .map(item=>item.camera_id));
    const missingCameras=allowSavedPhotos && ["pending","running","expired","partial","failed"].includes(round.status)
      ? (round.camera_ids ?? []).filter(id=>!receivedOrSkipped.has(id)) : [];
    let photosSent=false;
    function showPhotos(){
      const records=[];
      for(const {photo,item,verified,error,analysis,needsReuseProof} of entries){
        if(!photo)continue;
        if(needsReuseProof){
          records.push({...photo,captureNeedsReuseProof:true,captureVerificationMessage:"이력 결과의 원본 방향과 사진 재사용 근거는 서버가 판단 저장 시 확인합니다."});
          continue;
        }
        if(verified){records.push({...photo,captureTrafficValue:item.analysis_status==="reused" ? null : captureTrafficValue(analysis?.result)});continue;}
        if(!item.analysis_result_id){records.push(photo);continue;}
        // 원본은 즉시 보이되 검증 전의 작업·원본 ID로 다른 사진의 분석 탭을 열지 않는다.
        records.push({...photo,captureVerificationMessage:error || "이번 사진의 분석 근거를 확인하고 있습니다.",
          captureItem:{...photo.captureItem,analysis_result_id:null,analysis_photo_id:null,
            analysis_status:error ? "failed" : "pending"}});
      }
      if(!photos.replaceCapturePhotos({...packet,photos:records,directions,missingCameras,status:round.status}))throw cancelled();
      photosSent=true;
    }
    function showEvidence(){
      // 대기 중 남겨 둔 사진은 표시 전용이다. 새 회차의 도로 근거에는 넣지 않는다.
      roadWidths.setCaptureEvidence({...packet,status:round.status,entries});
      if(entries.some(entry=>entry.photo)){displayedEntries=entries;displayedRequestId=requestId;}
      onItems(displayedRequestId===requestId || !displayedEntries.length ? entries
        : displayedEntries.map(entry=>({...entry,previousRound:true})));
    }
    const checks=entries.map(async entry=>{
      const item=entry.item;
      if(!item.photo_id){entry.checking=false;return;}
      try {
        const photo=capturePhoto(await readPhoto(item.photo_id),item,round);check();
        if(entry.photo?.version!==photo.version){entry.verified=false;entry.analysis=null;}
        entry.photo=photo;
      } catch(error){
        check();entry.photo=null;entry.analysis=null;entry.verified=false;entry.checking=false;entry.error=error.message;
        if(entries.length>1)showEvidence();
        return;
      }
      // 각 방향을 독립적으로 처리해 다른 사진의 느린 메타데이터 조회에 차단 판정이 묶이지 않게 한다.
      showPhotos();showEvidence();
      if(!["succeeded","reused"].includes(item.analysis_status)){entry.checking=false;return;}
      try {
        if(!id(item.job_id) || !id(item.analysis_result_id))throw new Error("분석 작업·결과 연결이 아직 없습니다.");
        if(!jobReads.has(item.job_id))jobReads.set(item.job_id,read(`/analysis-jobs/${encodeURIComponent(item.job_id)}`));
        const analysis=await jobReads.get(item.job_id);check();
        const sourceId=item.analysis_status==="reused" ? item.analysis_photo_id : item.photo_id;
        if(!id(sourceId))throw new Error("실제 분석 원본 사진 ID가 없습니다.");
        const source=await readPhoto(sourceId);check();
        if(!captureAnalysisMatches(analysis,source,item,round))
          throw new Error("이번 사진과 실제 분석 원본의 연결을 확인할 수 없습니다.");
        entry.analysis=analysis;
        // 이전 회차의 history_only 재사용은 서버가 원본 방향과 두 사진을 대조한다.
        // 판단 입력용 사진·ID는 보존하고, 확인 전에는 이 값으로 도로색·경로를 변경하지 않는다.
        entry.needsReuseProof=item.analysis_status==="reused" && analysis.result.publication_status==="history_only";
        entry.verified=!entry.needsReuseProof;
      } catch(error){check();entry.analysis=null;entry.verified=false;entry.error=error.message;}
      entry.checking=false;
      showPhotos();
      if(entries.length>1)showEvidence();
    });
    const refresh=()=>roadWidths.refreshShared({once:true,captureEvidenceVersion:round.version});
    if(entries.length>1)checks.push(refresh());
    await Promise.all(checks);
    check();if(!photosSent || entries.some(entry=>entry.error && !entry.photo))showPhotos();
    showEvidence();
    if(entries.length<=1){await refresh();check();}
    if(!["pending","running"].includes(round.status)){
      // 중간 폴링과 중복 응답은 별도 프레임이 아니다. 종료된 촬영 회차만 넘긴다.
      const completedEntries=["completed","partial"].includes(round.status) ? entries : [];
      await onJudgmentRound?.({contextId,requestId,roundIndex,signal,entries:completedEntries,dataset:"simulation",
        vehicleProfileId:round.vehicle_profile_id,configId:round.config_id,scenarioId:round.scenario_id,
        compareFrames:async(reference,current)=>{
          const query=new URLSearchParams({reference_photo_id:reference.photoId,
            reference_version:String(reference.photoVersion),current_version:String(current.photoVersion)});
          const result=await read(`/photos/${encodeURIComponent(current.photoId)}/frame-comparison?${query}`);
          check();
          return result?.photo_id===current.photoId && result.version===current.photoVersion
            && result.reference_photo_id===reference.photoId && result.reference_version===reference.photoVersion
            && ["changed","unchanged"].includes(result.comparison) ? result.comparison : "unavailable";
        },
        vehicleWidth:catalog?.vehicle_profiles?.find(profile=>profile.id===round.vehicle_profile_id)?.input_width_m});
    }
  }
  return {begin,beginRound,apply,clear:()=>begin(null)};
}
