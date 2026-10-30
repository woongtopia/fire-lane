/* 촬영 회차의 사진과 실제 분석 출처를 확인해 기존 사진창·도로 저장소에 전달한다. */
const id=value=>typeof value==="string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const cancelled=()=>new DOMException("이전 촬영 요청입니다.","AbortError");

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
    captureItem:structuredClone(item),captureContextId:round.context_id,captureRequestId:round.capture_request_id,
    example:record.example===true};
}

export function createCaptureResults({photos,roadWidths,request,onItems=()=>{}}){
  let context=null,requestId=null,generation=0,version=0;
  const scope=()=>context && {contextId:context.contextId,requestId,
    vehicleProfileId:context.config.vehicleProfileId,configId:context.config.configId,dataset:"simulation",request};
  function beginRound(nextId){
    if(!context || nextId===requestId)return;
    generation++;requestId=nextId;version=0;
    photos.setCaptureScope({contextId:context.contextId,requestId});
    roadWidths.setCaptureScope(scope());
    onItems([]);
  }
  function begin(next){
    generation++;context=next;requestId=null;version=0;
    photos.setCaptureScope(next ? {contextId:next.contextId,requestId:null} : null);
    roadWidths.setCaptureScope(scope());
    onItems([]);
  }
  async function apply(round,{contextId,signal}){
    if(!context || contextId!==context.contextId || round.context_id!==contextId)throw cancelled();
    signal?.throwIfAborted();
    if(!id(round.capture_request_id) || !Number.isSafeInteger(round.version) || round.version<1)throw new Error("촬영 회차의 ID·버전을 확인할 수 없습니다.");
    if(requestId===null)beginRound(round.capture_request_id);
    if(requestId!==round.capture_request_id)throw cancelled();
    if(round.version<version)throw cancelled();
    version=round.version;
    const epoch=generation,check=()=>{
      signal?.throwIfAborted();
      if(epoch!==generation || contextId!==context?.contextId || round.capture_request_id!==requestId || round.version<version)throw cancelled();
    };
    const entries=round.items.map(item=>({item:structuredClone(item),photo:null,analysis:null,verified:false,error:null}));
    const photoReads=new Map(),jobReads=new Map();
    const read=path=>request(path,{signal:signal ? AbortSignal.any([signal,AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000)});
    const readPhoto=photoId=>{
      if(!photoReads.has(photoId))photoReads.set(photoId,read(`/photos/${encodeURIComponent(photoId)}`));
      return photoReads.get(photoId);
    };
    // 먼저 등록 사진부터 공개한다. 분석 실패·대기 역시 받은 원본을 볼 수 있다.
    await Promise.all(entries.map(async entry=>{
      if(!entry.item.photo_id)return;
      try {entry.photo=capturePhoto(await readPhoto(entry.item.photo_id),entry.item,round);check();}
      catch(error){check();entry.error=error.message;}
    }));
    check();
    const packet={contextId,requestId,version:round.version};
    if(!photos.replaceCapturePhotos({...packet,photos:entries.flatMap(entry=>entry.photo ? [entry.photo] : [])}))throw cancelled();
    roadWidths.setCaptureEvidence({...packet,entries});onItems(entries);
    await Promise.all(entries.map(async entry=>{
      const item=entry.item;
      if(!entry.photo || !["succeeded","reused"].includes(item.analysis_status))return;
      try {
        if(!id(item.job_id) || !id(item.analysis_result_id))throw new Error("분석 작업·결과 연결이 아직 없습니다.");
        if(!jobReads.has(item.job_id))jobReads.set(item.job_id,read(`/analysis-jobs/${encodeURIComponent(item.job_id)}`));
        const analysis=await jobReads.get(item.job_id);check();
        const sourceId=item.analysis_status==="reused" ? item.analysis_photo_id : item.photo_id;
        if(!id(sourceId))throw new Error("실제 분석 원본 사진 ID가 없습니다.");
        const source=await readPhoto(sourceId);check();
        if(analysis?.job_id!==item.job_id || analysis.photo_id!==sourceId || analysis.status!=="succeeded"
          || analysis.is_current===false || source.photo_id!==sourceId || source.source_kind!=="simulation" || source.scenario_id!==round.scenario_id
          || source.camera_id!==item.camera_id || source.road_segment_id!==item.road_segment_id
          || !Number.isSafeInteger(source.version) || source.version<1
          || (analysis.version!==undefined && analysis.version!==source.version)
          || analysis.result?.analysis_result_id!==item.analysis_result_id
          || analysis.result.road_segment_id!==item.road_segment_id
          || analysis.result.vehicle_profile_id!==round.vehicle_profile_id
          || analysis.result.config_id!==round.config_id || analysis.result.publication_status!=="published"
          || (item.analysis_status==="succeeded" && analysis.client_run_id!==item.client_run_id))
          throw new Error("이번 사진과 실제 분석 원본의 연결을 확인할 수 없습니다.");
        entry.analysis=analysis;entry.verified=true;
      } catch(error){check();entry.error=error.message;}
    }));
    check();roadWidths.setCaptureEvidence({...packet,entries});onItems(entries);
    await roadWidths.refreshShared({once:true});check();
  }
  return {begin,beginRound,apply,clear:()=>begin(null)};
}
