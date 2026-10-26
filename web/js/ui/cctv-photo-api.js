/* 공유 사진 API. 원본 사진·메타데이터 저장과 분석 요청을 분리해 실패를 숨기지 않는다. */
import {apiFetch,readSession,newIdempotencyKey,ANALYSIS_DEFAULTS} from "../api-client.js";

export function createCctvPhotoApi({request=apiFetch,storage=()=>globalThis.sessionStorage ?? globalThis.document?.defaultView?.sessionStorage,
  fetchImpl=(...args)=>fetch(...args),urlApi=()=>globalThis.URL,
  pageUrl=()=>globalThis.location?.href ?? globalThis.document?.defaultView?.location.href,
  schedule=setTimeout,cancel=clearTimeout,pollMs=2000,maxPolls=30,serverSession=true,dataset=null,
  vehicleProfileId=ANALYSIS_DEFAULTS.vehicleProfileId,configId=ANALYSIS_DEFAULTS.configId,
  now=()=>Date.now(),maxPollMs=60000,requestTimeoutMs=15000}={}){
  let controller=new AbortController(),destroyed=false,generation=0,requestSequence=0;
  const timers=new Set(),urls=new Set(),listeners=new Set(),runs=new Map(),saves=new Map();
  const saveKeys=new Map(),fileIds=new WeakMap();let fileNumber=0;
  const sessionStorage=()=>typeof storage === "function" ? storage() : storage;
  const identity=()=>serverSession ? `server:${dataset ?? "configured"}` : JSON.stringify(readSession(sessionStorage()));
  const call=async(path,options={})=>{
    if(destroyed)throw new DOMException("취소됨","AbortError");
    const epoch=generation,scope=identity();
    const signal=AbortSignal.any([options.signal || controller.signal,AbortSignal.timeout(requestTimeoutMs)]);
    const result=await request(path,{storage:sessionStorage(),serverSession,...options,signal});
    if(destroyed || epoch!==generation || scope!==identity())throw new DOMException("취소됨","AbortError");
    return result;
  };
  const notify=(photo,analysis,run)=>{if(!destroyed) for(const listener of [...listeners]) listener({photo,analysis,requestSequence:run?.sequence});};
  const terminal=value=>["complete","completed","succeeded","success","ready","estimated","failed","unavailable","cancelled","stale"].includes(value?.status);
  const boundAnalysis=(photo,analysis)=>analysis?.is_current===false
    || (analysis?.version!==undefined && analysis.version!==photo.version)
    || (analysis?.photo_id!==undefined && analysis.photo_id!==photo.photoId)
    || (analysis?.result?.vehicle_profile_id && analysis.result.vehicle_profile_id!==vehicleProfileId)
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
      sourceKind:item.source_kind,maskingStatus:item.masking_status,privacyReviewRef:item.privacy_review_ref,
      sourcePhotoRef:item.source_photo_ref ?? null,
      url:`/api/v1/photos/${encodeURIComponent(item.photo_id)}/content?version=${item.version}`,shared:true,
      imageWidth:item.image_width,imageHeight:item.image_height,analysis:item.analysis ?? null,
      dataset:dataset ?? readSession(sessionStorage())?.dataset ?? null};
  }
  async function list(siteId){
    const epoch=generation,result=new Map(),seen=new Set();let cursor=null;
    do {
      const response=await call("/photos",{query:{camera_id:siteId,cursor}});
      if(destroyed || epoch!==generation) throw new DOMException("취소됨","AbortError");
      if(!Array.isArray(response?.items)) throw new Error("공유 사진 목록 형식을 확인할 수 없습니다.");
      for(const item of response.items){
        const photo=normalize(item);
        if(siteId && photo.siteId!==siteId) throw new Error("다른 CCTV의 사진이 응답에 포함되어 있습니다.");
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
  function poll(photo,run,count=0){
    if(destroyed || runs.get(photo.photoId)!==run) return;
    if(count>=maxPolls || now()-run.startedAt>=maxPollMs){notify(photo,{status:"poll_timeout",message:"분석 결과 확인이 지연되고 있습니다. 다시 확인해 주세요."},run);return;}
    const timer=schedule(async()=>{
      timers.delete(timer);
      if(destroyed || runs.get(photo.photoId)!==run) return;
      try {
        const response=await call(`/analysis-jobs/${encodeURIComponent(run.jobId)}`);
        if(destroyed || runs.get(photo.photoId)!==run) return;
        if(response?.job_id && response.job_id!==run.jobId)throw new Error("분석 작업 식별자가 요청과 다릅니다.");
        let analysis=boundAnalysis(photo,response);
        if(analysis?.status==="succeeded"){
          const current=normalize(await call(`/photos/${encodeURIComponent(photo.photoId)}`));
          if(destroyed || runs.get(photo.photoId)!==run)return;
          if(current.version!==photo.version)analysis={...analysis,status:"stale",is_current:false,result:null};
        }
        notify(photo,analysis,run);
        if(!terminal(analysis)) poll(photo,run,count+1);
      } catch(error){
        if(!destroyed && runs.get(photo.photoId)===run && error.name!=="AbortError")
          notify(photo,{status:"poll_failed",message:error.message},run);
      }
    },pollMs);
    timers.add(timer);
  }
  async function analyze(photo){
    const key=`${photo.photoId}:${photo.version}`;
    let run=runs.get(photo.photoId);
    if(run?.key===key && run.pending) return run.pending;
    if(run?.key!==key || run.accepted)run={key,idempotencyKey:newIdempotencyKey(),clientRunId:newIdempotencyKey(),startedAt:now(),sequence:++requestSequence};
    runs.set(photo.photoId,run);
    run.pending=(async()=>{
      const response=await call("/analysis-jobs",{method:"POST",
        idempotencyKey:run.idempotencyKey,body:{photo_id:photo.photoId,config_id:configId,
          vehicle_profile_id:vehicleProfileId,client_run_id:run.clientRunId}});
      if(destroyed || runs.get(photo.photoId)!==run) throw new DOMException("취소됨","AbortError");
      const analysis=boundAnalysis(photo,response);
      if(!terminal(analysis) && (typeof analysis?.job_id!=="string" || !analysis.job_id))
        throw new Error("접수한 AI 분석 작업을 확인할 수 없습니다. 다시 요청해 주세요.");
      run.jobId=analysis?.job_id;
      run.accepted=true;
      notify(photo,analysis,run);
      if(!terminal(analysis)) poll(photo,run);
      return analysis;
    })();
    try {return await run.pending;} catch(error){
      if(error.name!=="AbortError" && runs.get(photo.photoId)===run)notify(photo,{status:"request_failed",message:error.message},run);
      throw error;
    } finally {run.pending=null;}
  }
  async function importedFile(source){
    const page=new URL(pageUrl());
    const url=new URL(source,page);
    if(url.origin!==page.origin || !["http:","https:"].includes(url.protocol))
      throw new Error("같은 사이트의 기존 사진만 수정할 수 있습니다.");
    const response=await fetchImpl(url.href,{credentials:"omit",cache:"no-store",signal:controller.signal});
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
    for(const timer of timers) cancel(timer);timers.clear();runs.clear();saves.clear();saveKeys.clear();
    for(const url of urls) urlApi().revokeObjectURL(url);urls.clear();
  }
  return {list,listAll:()=>list(),save,analyze,loadSource,fetchEvidence,reset,
    session:()=>readSession(sessionStorage()),storage:sessionStorage,
    subscribeAnalysis(listener){listeners.add(listener);return()=>listeners.delete(listener);},
    destroy(){if(destroyed)return;destroyed=true;reset();listeners.clear();},
  };
}
