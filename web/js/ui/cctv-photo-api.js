/* 공유 사진 API. 원본 사진·메타데이터 저장과 분석 요청을 분리해 실패를 숨기지 않는다. */
import {apiFetch,readSession,newIdempotencyKey,ANALYSIS_DEFAULTS} from "../api-client.js";

export function createCctvPhotoApi({request=apiFetch,storage=()=>globalThis.sessionStorage ?? globalThis.document?.defaultView?.sessionStorage,
  fetchImpl=(...args)=>fetch(...args),urlApi=()=>globalThis.URL,
  pageUrl=()=>globalThis.location?.href ?? globalThis.document?.defaultView?.location.href,
  schedule=setTimeout,cancel=clearTimeout,pollMs=2000,maxPolls=30,serverSession=true,dataset=null,
  vehicleProfileId=ANALYSIS_DEFAULTS.vehicleProfileId,configId=ANALYSIS_DEFAULTS.configId,
  now=()=>Date.now(),maxPollMs=60000,requestTimeoutMs=15000}={}){
  let controller=new AbortController(),destroyed=false,generation=0,requestSequence=0;
  const urls=new Set(),listeners=new Set(),runs=new Map(),saves=new Map();
  const saveKeys=new Map(),fileIds=new WeakMap();let fileNumber=0;
  const sessionStorage=()=>typeof storage === "function" ? storage() : storage;
  const identity=()=>serverSession ? `server:${dataset ?? "configured"}` : JSON.stringify(readSession(sessionStorage()));
  const call=async(path,options={})=>{
    if(destroyed)throw new DOMException("취소됨","AbortError");
    const epoch=generation,scope=identity();
    const signal=AbortSignal.any([controller.signal,...(options.signal ? [options.signal] : []),AbortSignal.timeout(requestTimeoutMs)]);
    signal.throwIfAborted();
    let result;
    try {result=await request(path,{storage:sessionStorage(),serverSession,...options,signal});}
    catch(error){signal.throwIfAborted();throw error;}
    signal.throwIfAborted();
    if(destroyed || epoch!==generation || scope!==identity())throw new DOMException("취소됨","AbortError");
    return result;
  };
  const currentRun=(photo,run)=>!destroyed && runs.get(photo.photoId)===run && !run.controller.signal.aborted;
  const notify=(photo,analysis,run)=>{for(const listener of [...listeners]){
    if(!currentRun(photo,run))break;
    listener({photo,analysis,requestSequence:run.sequence});
  }};
  function clearPolling(run){
    if(run.timer!=null){cancel(run.timer);run.timer=null;}
    run.externalSignal?.removeEventListener("abort",run.onAbort);
  }
  function cancelRun(photoId,run){
    if(!run)return;
    clearPolling(run);run.controller.abort();
    if(runs.get(photoId)===run)runs.delete(photoId);
  }
  function cancelAnalyses(){
    // 도착지 변경은 분석 반복만 끝낸다. 열려 있는 사진과 Blob 주소는 유지한다.
    for(const [photoId,run] of runs)cancelRun(photoId,run);
  }
  const terminal=value=>["complete","completed","succeeded","success","ready","estimated","failed","unavailable","cancelled","stale"].includes(value?.status);
  const boundAnalysis=(photo,analysis,profile)=>analysis?.is_current===false
    || (analysis?.version!==undefined && analysis.version!==photo.version)
    || (analysis?.photo_id!==undefined && analysis.photo_id!==photo.photoId)
    || (analysis?.result?.vehicle_profile_id && analysis.result.vehicle_profile_id!==profile)
    || (analysis?.result?.config_id && analysis.result.config_id!==configId)
    || (analysis?.result?.road_segment_id && photo.roadId && analysis.result.road_segment_id!==photo.roadId)
    ? {...analysis,status:"stale",is_current:false,result:null} : analysis;
  function normalize(item){
    const unlinked=item?.camera_id===null && ["field_photo","saved_video_frame"].includes(item.source_kind);
    if(!item || typeof item.photo_id !== "string" || !item.photo_id
      || (!unlinked && (typeof item.camera_id !== "string" || !item.camera_id))
      || typeof item.road_segment_id !== "string" || !item.road_segment_id || !Number.isSafeInteger(item.version) || item.version<1)
      throw new Error("공유 사진 응답 형식을 확인할 수 없습니다.");
    const scope=dataset ?? readSession(sessionStorage())?.dataset;
    if(scope && (item.source_kind==="simulation")!==(scope==="simulation"))
      throw new Error("다른 데이터셋의 사진은 표시하지 않습니다.");
    return {photoId:item.photo_id,siteId:item.camera_id,roadId:item.road_segment_id,version:item.version,
      label:item.label || "설명 없음",capturedAt:item.captured_date ?? item.captured_at ?? null,capturedTimestamp:item.captured_at ?? null,
      sourceKind:item.source_kind,scenarioId:item.scenario_id ?? null,sceneVersion:item.scene_version ?? null,
      maskingStatus:item.masking_status,privacyReviewRef:item.privacy_review_ref,
      sourcePhotoRef:item.source_photo_ref ?? null,sha256:item.sha256 ?? null,
      url:`/api/v1/photos/${encodeURIComponent(item.photo_id)}/content?version=${item.version}`,shared:true,
      imageWidth:item.image_width,imageHeight:item.image_height,analysis:item.analysis ?? null,
      dataset:dataset ?? readSession(sessionStorage())?.dataset ?? null};
  }
  async function list(siteId,{scenarioId=null,signal}={}){
    if(scenarioId!==null && (!siteId || typeof scenarioId!=="string" || !scenarioId.trim()))
      throw new Error("가상 CCTV와 시나리오를 선택해 주세요.");
    const epoch=generation,result=new Map(),seen=new Set();let cursor=null;
    do {
      const query={camera_id:siteId,cursor,...(scenarioId===null ? {} : {scenario_id:scenarioId})};
      const response=await call("/photos",{query,signal});
      if(destroyed || epoch!==generation) throw new DOMException("취소됨","AbortError");
      if(!Array.isArray(response?.items)) throw new Error("공유 사진 목록 형식을 확인할 수 없습니다.");
      for(const item of response.items){
        const photo=normalize(item);
        if(siteId && photo.siteId!==siteId) throw new Error("다른 CCTV의 사진이 응답에 포함되어 있습니다.");
        if(scenarioId!==null && (photo.sourceKind!=="simulation" || photo.scenarioId!==scenarioId))
          throw new Error("선택한 시나리오에 속하지 않는 사진이 응답에 포함되어 있습니다.");
        // 현장 사진의 CCTV 연결은 선택이다(09 §3.2). 정상 미연결 사진만 CCTV 카탈로그에서 제외한다.
        if(photo.siteId===null)continue;
        result.set(photo.photoId,photo);
      }
      cursor=response.next_cursor ?? null;
      if(cursor!==null && (typeof cursor!=="string" || seen.has(cursor) || seen.size>=100))
        throw new Error("공유 사진 목록의 다음 페이지를 확인할 수 없습니다.");
      seen.add(cursor);
    } while(cursor!==null);
    return [...result.values()];
  }
  async function loadSource(photo){
    const epoch=generation;
    if(!photo?.shared || !photo.photoId || !Number.isSafeInteger(photo.version) || photo.version<1)
      throw new Error("공유 사진 식별자와 버전이 필요합니다.");
    const blob=await call(`/photos/${encodeURIComponent(photo.photoId)}/content`,{responseType:"blob",query:{version:photo.version}});
    if(destroyed || epoch!==generation) throw new DOMException("취소됨","AbortError");
    if(!blob || !["image/jpeg","image/png","image/webp"].includes(blob.type))
      throw new Error("공유 사진 내용이 지원하는 이미지가 아닙니다.");
    const url=urlApi().createObjectURL(blob);urls.add(url);
    return {url,release(){if(urls.delete(url)) urlApi().revokeObjectURL(url);}};
  }
  // 결과 ID는 새 분석·촬영 회차·현재 도로 상태의 기존 계약에서 얻는다.
  async function resolveAnalysisResult(photo,publishedResultId=null){
    if(!photo?.shared || photo.dataset!=="simulation" || !photo.photoId
      || !Number.isSafeInteger(photo.version) || photo.version<1)
      throw new Error("simulation 공유 사진 식별자와 버전이 필요합니다.");
    const current=normalize(await call(`/photos/${encodeURIComponent(photo.photoId)}`));
    if(current.photoId!==photo.photoId || current.version!==photo.version || current.roadId!==photo.roadId)
      throw new Error("사진이 변경되었습니다. 최신 사진을 다시 열어 주세요.");
    const analysis=photo.analysis,item=photo.captureItem;
    if(analysis && (analysis.is_current===false || !["succeeded","failed"].includes(analysis.status)
      || (analysis.photo_id && analysis.photo_id!==photo.photoId)
      || (analysis.version!==undefined && analysis.version!==photo.version)
      || (analysis.result?.road_segment_id && analysis.result.road_segment_id!==photo.roadId)))
      throw new Error("현재 사진의 분석이 완료되지 않았거나 이전 입력의 결과입니다.");
    let resultId=analysis?.result?.analysis_result_id ?? item?.analysis_result_id;
    if(item && !resultId)throw new Error("이 촬영의 분석 결과가 아직 없습니다.");
    if(analysis && !resultId)throw new Error("이 분석의 저장된 결과가 없습니다.");
    if(!resultId)resultId=publishedResultId;
    if(!resultId){
      const status=await call("/roads/status",{query:{road_segment_id:photo.roadId,vehicle_profile_id:vehicleProfileId}});
      resultId=status?.items?.find(value=>value.road_segment_id===photo.roadId)?.analysis_result_id;
    }
    if(!resultId)throw new Error("저장된 분석 결과가 없습니다. AI 분석 후 다시 열어 주세요.");
    return resultId;
  }
  async function fetchSegmentation(photo){
    const resultId=await resolveAnalysisResult(photo);
    try{return await call(`/analysis-results/${encodeURIComponent(resultId)}/segmentation`);}
    catch(error){
      if(error?.status===404)throw new Error("이 결과에는 저장된 SegFormer 그림이 없습니다. 무변화 폭 재사용 또는 저장 기능 도입 전 결과에서는 표시할 수 없습니다.");
      throw error;
    }
  }
  async function fetchEvidence(source,options={}){
    const page=new URL(pageUrl()),url=new URL(source,page);
    const match=url.pathname.match(/^\/api\/v1\/photos\/([^/]+)\/content$/);
    if(url.origin!==page.origin || !match)return fetchImpl(source,options);
    const version=Number(url.searchParams.get("version"));
    if(!Number.isSafeInteger(version) || version<1)throw new Error("사진 근거의 버전이 없습니다.");
    const epoch=generation;
    const blob=await call(`/photos/${match[1]}/content`,{responseType:"blob",query:{version},signal:options.signal || controller.signal});
    if(destroyed || epoch!==generation)throw new DOMException("취소됨","AbortError");
    return new Response(blob);
  }
  // 저장된 분석 근거(segmentation·measurement)를 결과 ID로 읽기만 한다. AI를 다시 실행하지 않는다.
  async function fetchAnalysisRecord(resultId,kind){
    if(typeof resultId!=="string" || !resultId || !["segmentation","measurement","obstacles"].includes(kind))
      throw new Error("분석 결과 ID와 근거 종류가 필요합니다.");
    return call(`/analysis-results/${encodeURIComponent(resultId)}/${kind}`);
  }
  function poll(photo,run,count=0){
    if(!currentRun(photo,run)) return;
    if(count>=maxPolls || now()-run.startedAt>=maxPollMs){clearPolling(run);notify(photo,{status:"poll_timeout",message:"분석 결과 확인이 지연되고 있습니다. 다시 확인해 주세요."},run);return;}
    run.timer=schedule(async()=>{
      run.timer=null;
      if(!currentRun(photo,run)) return;
      try {
        const response=await call(`/analysis-jobs/${encodeURIComponent(run.jobId)}`,{signal:run.controller.signal});
        if(!currentRun(photo,run)) return;
        if(response?.job_id && response.job_id!==run.jobId)throw new Error("분석 작업 식별자가 요청과 다릅니다.");
        let analysis=boundAnalysis(photo,response,run.profile);
        if(analysis?.status==="succeeded"){
          const current=normalize(await call(`/photos/${encodeURIComponent(photo.photoId)}`,{signal:run.controller.signal}));
          if(!currentRun(photo,run))return;
          if(current.version!==photo.version)analysis={...analysis,status:"stale",is_current:false,result:null};
        }
        notify(photo,analysis,run);
        if(!terminal(analysis)) poll(photo,run,count+1);
        else clearPolling(run);
      } catch(error){
        clearPolling(run);
        if(currentRun(photo,run) && error.name!=="AbortError")
          notify(photo,{status:"poll_failed",message:error.message},run);
      }
    },pollMs);
  }
  async function analyze(photo,{signal,incidentId=null,directionId=null,vehicleProfileId:profile=vehicleProfileId}={}){
    signal?.throwIfAborted();
    if((incidentId!=null)!==(directionId!=null) || directionId!=null && (typeof directionId!=="string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(directionId)))
      throw new Error("출동 신고 ID와 CCTV 촬영 방향을 함께 확인해 주세요.");
    const key=JSON.stringify([photo.photoId,photo.version,incidentId,directionId,profile]);
    let run=runs.get(photo.photoId);
    if(run?.key===key && run.externalSignal===signal && run.pending) return run.pending;
    if(run?.key!==key || run.accepted || run.externalSignal!==signal){
      cancelRun(photo.photoId,run);
      run={key,profile,idempotencyKey:newIdempotencyKey(),clientRunId:newIdempotencyKey(),startedAt:now(),sequence:++requestSequence,
        controller:new AbortController(),timer:null,externalSignal:signal};
      run.onAbort=()=>cancelRun(photo.photoId,run);
      signal?.addEventListener("abort",run.onAbort,{once:true});
      runs.set(photo.photoId,run);
    }
    run.pending=(async()=>{
      const response=await call("/analysis-jobs",{method:"POST",
        signal:run.controller.signal,idempotencyKey:run.idempotencyKey,body:{photo_id:photo.photoId,config_id:configId,
          vehicle_profile_id:profile,client_run_id:run.clientRunId,...(incidentId==null ? {} : {incident_id:incidentId,direction_id:directionId})}});
      if(!currentRun(photo,run)) throw new DOMException("취소됨","AbortError");
      const analysis=boundAnalysis(photo,response,profile);
      if(!terminal(analysis) && (typeof analysis?.job_id!=="string" || !analysis.job_id))
        throw new Error("접수한 AI 분석 작업을 확인할 수 없습니다. 다시 요청해 주세요.");
      run.jobId=analysis?.job_id;
      run.accepted=true;
      notify(photo,analysis,run);
      if(!terminal(analysis)) poll(photo,run);
      else clearPolling(run);
      return analysis;
    })();
    try {return await run.pending;} catch(error){
      if(error.name!=="AbortError" && currentRun(photo,run))notify(photo,{status:"request_failed",message:error.message},run);
      throw error;
    } finally {run.pending=null;}
  }
  async function importedFile(source){
    const page=new URL(pageUrl());
    const url=new URL(source,page);
    if(url.origin!==page.origin || !["http:","https:"].includes(url.protocol))
      throw new Error("같은 사이트의 기존 사진만 수정할 수 있습니다.");
    // 위에서 같은 출처만 통과시켰다. 팀 사이트의 배포 사진은 로그인 쿠키가 있어야 읽힌다.
    const response=await fetchImpl(url.href,{credentials:"same-origin",cache:"no-store",signal:controller.signal});
    if(!response.ok) throw new Error("기존 배포 사진을 불러오지 못했습니다.");
    const blob=await response.blob();
    if(!["image/jpeg","image/png","image/webp"].includes(blob.type)) throw new Error("가져올 사진 형식이 올바르지 않습니다.");
    return new File([blob],url.pathname.split("/").at(-1) || "photo.jpg",{type:blob.type});
  }
  async function save(input){
    const {siteId,photoId,expectedVersion,label,capturedAt,roadId,sourcePhotoUrl}=input;
    if(input.file && !fileIds.has(input.file)) fileIds.set(input.file,++fileNumber);
    const fingerprint=JSON.stringify([siteId,photoId,expectedVersion,label,capturedAt,input.capturedTimestamp,roadId,sourcePhotoUrl,
      input.sourceKind,input.maskingStatus,input.privacyReviewRef,input.sourcePhotoRef,fileIds.get(input.file)]);
    if(saves.has(fingerprint)) return saves.get(fingerprint);
    if(!saveKeys.has(fingerprint)) saveKeys.set(fingerprint,newIdempotencyKey());
    const epoch=generation;
    const operation=(async()=>{
      const file=input.file || (!photoId && sourcePhotoUrl ? await importedFile(sourcePhotoUrl) : null);
      const body=new FormData();
      if(file) body.append("file",file);
      body.append("metadata",JSON.stringify({camera_id:siteId,road_segment_id:roadId,label,captured_at:input.capturedTimestamp || null,captured_date:capturedAt,
        source_kind:input.sourceKind || "field_photo",masking_status:input.maskingStatus,privacy_review_ref:input.privacyReviewRef,
        ...(input.sourcePhotoRef ? {source_photo_ref:input.sourcePhotoRef} : {}),
        ...(photoId ? {expected_version:expectedVersion} : {})}));
      const stored=await call(photoId ? `/photos/${encodeURIComponent(photoId)}` : "/photos",{
        method:photoId ? "PUT" : "POST",body,idempotencyKey:saveKeys.get(fingerprint)});
      if(destroyed || epoch!==generation) throw new DOMException("취소됨","AbortError");
      const photo=normalize(stored);
      if(photo.siteId!==siteId) throw new Error("저장된 사진의 CCTV가 요청과 다릅니다.");
      try {
        await analyze(photo);
        return {ok:true,photo,message:"사진을 저장하고 AI 분석을 요청했습니다."};
      } catch(error){
        if(error.name === "AbortError") throw error;
        return {ok:true,photo,message:`사진은 저장됐지만 AI 분석 요청에 실패했습니다. ${error.message}`,
          retryAnalysis:()=>analyze(photo)};
      }
    })();
    saves.set(fingerprint,operation);
    try {return await operation;} finally {if(saves.get(fingerprint)===operation) saves.delete(fingerprint);}
  }
  function reset(){
    generation++;controller.abort();controller=new AbortController();
    cancelAnalyses();saves.clear();saveKeys.clear();
    for(const url of urls) urlApi().revokeObjectURL(url);urls.clear();
  }
  return {list,listAll:()=>list(),save,analyze,cancelAnalyses,loadSource,fetchEvidence,fetchAnalysisRecord,fetchSegmentation,resolveAnalysisResult,reset,
    session:()=>readSession(sessionStorage()),storage:sessionStorage,
    subscribeAnalysis(listener){listeners.add(listener);return()=>listeners.delete(listener);},
    destroy(){if(destroyed)return;destroyed=true;reset();listeners.clear();},
  };
}
