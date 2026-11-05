/* 인증한 공통 DB의 현재 사진 결과를 기존 지도 폭 정책에 전달한다. */
import {apiFetch,readSession,ANALYSIS_DEFAULTS} from "../api-client.js";

export const SIMULATION_IDLE_REASON="도착지 촬영 전 · 시나리오 구분이 없는 simulation 전체 결과는 쓰지 않습니다";

export function createSharedPhotoWidths({base,request=apiFetch,session=readSession,
  schedule=(fn,ms)=>{const id=setTimeout(fn,ms);id?.unref?.();return id;},cancel=clearTimeout,
  pollMs=15000,serverSession=true,vehicleProfileId=ANALYSIS_DEFAULTS.vehicleProfileId}={}){
  let stopped=false,paused=false,started=false,baseStarted=false,timer=null,timeoutTimer=null,controller=null,generation=0;
  let identity=null,roads=new Map(),connection="idle",running=false,serverAvailable=null;
  let endpointMissing=false;
  let browserPhotos=false,replacedSources=new Set();
  let dataset=null,statusVehicle=null,vehicleProfiles=[];
  let analysisPublisher=null;
  let captureScope=null,captureVersion=0,captureEntries=[];
  const pendingAnalyses=new Map(),latestAnalysisSequences=new Map();
  const listeners=new Set(),notify=()=>{for(const listener of listeners) listener();};
  const unsubscribe=base.subscribe(()=>{if(!stopped && !paused && !captureScope)notify();});
  const startBase=async()=>{
    if(stopped || paused || captureScope)return;
    if(!baseStarted){baseStarted=true;await (base.resume ? base.resume() : base.start());}
    else await base.resume?.();
  };
  const currentIdentity=()=>{
    if(serverSession)return "server:configured";
    const value=session();
    return value && ["real","simulation"].includes(value.dataset) ? `${value.dataset}:${value.token}` : null;
  };
  function plan(){
    cancel(timer);timer=null;
    if(started && !stopped && !paused && !endpointMissing) timer=schedule(()=>{timer=null;void refreshShared();},pollMs);
  }
  async function refreshShared({reset=false,once=false}={}){
    // 일시 중단은 조회만 막는다. 연결 초기화는 이전 판정·근거를 먼저 무효화한다.
    if(stopped || (paused && !once && !reset)) return;
    // 404 뒤에는 자동 예약만 중단한다. 명시 재조회·인증 변경은 다시 연결할 수 있다.
    cancel(timer);timer=null;endpointMissing=false;
    const nextIdentity=currentIdentity(),revision=++generation,requestedVehicleProfileId=vehicleProfileId;
    const requestController=new AbortController();
    const isCurrent=()=>!stopped && (!paused || once) && revision===generation && nextIdentity===currentIdentity()
      && requestedVehicleProfileId===vehicleProfileId;
    controller?.abort();controller=null;cancel(timer);timer=null;cancel(timeoutTimer);timeoutTimer=null;
    if(reset || nextIdentity !== identity){
      roads=new Map();pendingAnalyses.clear();latestAnalysisSequences.clear();dataset=null;statusVehicle=null;vehicleProfiles=[];running=false;identity=nextIdentity;connection=identity ? "connecting" : "idle";
      if(serverAvailable!==true)serverAvailable=null;
      notify();
    }
    if(!isCurrent())return;
    if(!identity){plan();return;}
    controller=requestController;
    const timeout=schedule(()=>requestController.abort(),15000);
    timeoutTimer=timeout;
    let catalogReceived=false;
    try{
      const options={signal:requestController.signal,serverSession};
      const read=captureScope?.request ?? request;
      const catalog=await read("/catalog",options);
      if(!isCurrent())return;
      requestController.signal.throwIfAborted();
      catalogReceived=true;
      let result=catalog;
      if(catalog?.photo_storage!=="browser"){
        // 공통/예시 응답으로 전환하면 로컬의 독립 반복 조회도 남기지 않는다.
        base.pause?.();
        if(!["real","simulation"].includes(catalog?.dataset_id)
          || (!serverSession && catalog.dataset_id!==session()?.dataset))throw new Error("사진 데이터셋 불일치");
        vehicleProfiles=(catalog.vehicle_profiles || []).filter(item=>typeof item?.id==="string" && item.id)
          .map(item=>({...item}));
        const vehicle=vehicleProfiles.find(item=>item.id===requestedVehicleProfileId);
        if(!vehicle || !Number.isFinite(vehicle.input_width_m) || vehicle.input_width_m<=0)throw new Error("서버 차량 제원 미확인");
        const items=[],seen=new Set();let cursor=null;
        do {
          const page=await read("/roads/status",{...options,query:{vehicle_profile_id:requestedVehicleProfileId,limit:100,cursor}});
          if(!isCurrent())return;
          requestController.signal.throwIfAborted();
          if(!Array.isArray(page?.items))throw new Error("도로 상태 응답 오류");
          items.push(...page.items);cursor=page.next_cursor ?? null;
          if(cursor!==null && (typeof cursor!=="string" || seen.has(cursor) || seen.size>=100))throw new Error("도로 상태 다음 페이지 오류");
          seen.add(cursor);
        }while(cursor!==null);
        const nextRoads=new Map();
        for(const status of items){
          const id=status?.road_segment_id;
          if(typeof id!=="string" || !id || nextRoads.has(id) || status.vehicle_profile_id!==requestedVehicleProfileId
            || !Number.isSafeInteger(status.version) || status.version<0
            || !["missing","current"].includes(status.observation_state))throw new Error("도로 상태 연결 오류");
          if(status.observation_state==="current" && (!status.analysis_result_id
            || !["red","yellow","green"].includes(status.ai_color)
            || !Number.isFinite(status.raw_free_width_m) || status.raw_free_width_m<0
            || !Number.isFinite(status.free_width_m)))throw new Error("게시 분석 근거 오류");
          if(status.observation_state==="missing" && (status.analysis_result_id!==null || status.ai_color!==null
            || status.raw_free_width_m!==null || status.free_width_m!==null))throw new Error("미관측 도로의 분석값 오류");
          nextRoads.set(id,{road_id:id,road_status:status,observations:[]});
        }
        if(!isCurrent())return;
        // 사진창의 같은 사진·버전 갱신을 먼저 마친 결과만 지도·경로에 공개한다.
        for(const [roadId,pending] of [...pendingAnalyses]){
          if(pendingAnalyses.get(roadId)!==pending || !pending.resultId
            || pending.resultId!==nextRoads.get(roadId)?.road_status?.analysis_result_id || pending.published)continue;
          let published=!analysisPublisher;
          if(analysisPublisher){
            try {published=analysisPublisher(pending.event)!==false;}
            catch {published=false;}
          }
          if(!isCurrent())return;
          if(pendingAnalyses.get(roadId)===pending)pending.published=published;
        }
        roads=nextRoads;dataset=catalog.dataset_id;statusVehicle=vehicle;browserPhotos=false;
        connection="online";running=false;serverAvailable=true;notify();return;
      }
      if(!isCurrent()) return;
      if(captureScope)throw new Error("촬영 요청은 같은 simulation 공통 API의 도로 상태가 필요합니다.");
      if(result?.schema !== "firelane.road-widths.v2" || result.photo_storage!=="browser" || typeof result.running !== "boolean"
        || !Array.isArray(result.roads) || result.error) throw new Error("사진 폭 응답 오류");
      await startBase();
      if(!isCurrent())return;
      requestController.signal.throwIfAborted();
      const nextRoads=new Map();
      for(const road of result.roads){
        if(typeof road?.road_id !== "string" || !road.road_id || nextRoads.has(road.road_id)
          || !Array.isArray(road.observations) || !road.observations.length
          || road.observations.some(photo=>photo?.road_id !== road.road_id))
          throw new Error("사진 도로 연결 오류");
        nextRoads.set(road.road_id,road);
      }
      browserPhotos=result.photo_storage==="browser";
      replacedSources=new Set(browserPhotos ? result.roads.flatMap(road=>road.observations)
        .map(photo=>photo.source_photo_ref?.replace(/^\.\//,"")).filter(Boolean) : []);
      roads=nextRoads;connection="online";running=result.running;serverAvailable=true;notify();
    }catch(error){
      if(isCurrent()){
        endpointMissing=error?.status===404;
        // catalog가 확인된 공통 서버의 후속 오류는 로컬 사진 결과로 대체하지 않는다.
        if(catalogReceived)serverAvailable=true;
        if(!captureScope && serverSession && serverAvailable!==true && endpointMissing){serverAvailable=false;await startBase();}
        if(!isCurrent())return;
        connection="unavailable";running=false;notify();
      }
    }finally{
      cancel(timeout);
      if(revision === generation){controller=null;timeoutTimer=null;plan();}
    }
  }
  function pauseShared({clearPending=false}={}){
    if(stopped)return;
    paused=true;generation++;controller?.abort();controller=null;
    cancel(timer);timer=null;cancel(timeoutTimer);timeoutTimer=null;
    base.pause?.();
    if(clearPending){pendingAnalyses.clear();latestAnalysisSequences.clear();}
  }
  const identifier=value=>typeof value==="string" && Boolean(value.trim());
  function captureRoad(roadId){
    const scope=captureScope,entries=captureEntries.filter(entry=>entry?.item?.road_segment_id===roadId);
    const entry=entries.length===1 ? entries[0] : null,item=entry?.item,photo=entry?.photo,analysis=entry?.analysis;
    const result=analysis?.result;
    const reused=item?.analysis_status==="reused";
    const analysisPhotoId=reused ? item.analysis_photo_id : item?.photo_id;
    let reason=!scope.requestId ? "이번 촬영 요청을 준비하는 중입니다"
      : !entries.length ? "현재 촬영 요청의 도로 근거가 없습니다"
      : entries.length>1 ? "같은 도로의 여러 촬영 결과 · 적용 기준 미확정"
      : item.analysis_status==="failed" ? item.reason_message || "이번 사진 분석 실패 · 미확인"
      : !["succeeded","reused"].includes(item.analysis_status) ? "이번 사진 분석을 기다리는 중입니다"
      : null;
    const verified=entry?.verified===true && ["succeeded","reused"].includes(item?.analysis_status)
      && identifier(item?.photo_id) && identifier(item?.job_id)
      && identifier(item?.analysis_result_id) && identifier(analysisPhotoId)
      && photo?.photoId===item.photo_id && photo?.dataset===scope.dataset
      && photo?.roadId===roadId && photo?.siteId===item.camera_id
      && Number.isSafeInteger(photo?.version) && photo.version>=1
      && analysis?.status==="succeeded" && analysis?.job_id===item.job_id
      && analysis?.photo_id===analysisPhotoId && analysis?.is_current!==false
      && result?.analysis_result_id===item.analysis_result_id
      && result?.road_segment_id===roadId && result?.vehicle_profile_id===scope.vehicleProfileId
      && result?.config_id===scope.configId && result?.publication_status==="published"
      && (reused || item.analysis_photo_id==null || item.analysis_photo_id===item.photo_id);
    if(!reason && !verified)reason="이번 사진과 분석 결과의 연결을 확인할 수 없습니다";
    const published=roads.get(roadId)?.road_status;
    if(!reason && (connection!=="online" || identity!==currentIdentity() || dataset!==scope.dataset
      || statusVehicle?.id!==scope.vehicleProfileId))reason="현재 촬영 요청의 도로 상태를 확인할 수 없습니다";
    if(!reason && (published?.observation_state!=="current" || published?.analysis_result_id!==item.analysis_result_id))
      reason="게시된 도로 상태가 이번 사진의 분석 결과와 다릅니다";
    // 이번 회차에 근거가 없는 도로는 정적 폭을 바탕으로 둔다. 이미 받은 실패·대기·불일치 결과를 덮지 않는다.
    const useGisWidth=!entries.length && connection==="online" && identity===currentIdentity()
      && dataset===scope.dataset && statusVehicle?.id===scope.vehicleProfileId;
    return {connection,running,pollExpired:false,source:"shared",snapshotCapturedAt:null,dataset:scope.dataset,
      statusVehicle:statusVehicle?.id===scope.vehicleProfileId ? statusVehicle : null,
      useGisWidth,
      captureContextId:scope.contextId,captureRequestId:scope.requestId,captureReason:reason,
      road:{road_id:roadId,road_status:reason ? null : published,observations:[],captureReason:reason,
        capturePhotoId:photo && photo.photoId===item?.photo_id ? photo.photoId : null,
        capturePhotoVersion:photo && photo.photoId===item?.photo_id ? photo.version : null,
        capturePhotoLabel:photo?.label ?? null,analysisPhotoId:verified ? analysisPhotoId : null,
        analysisReused:Boolean(verified && reused)}};
  }
  return {
    pauseShared,
    async resumeShared(){
      if(stopped || (!paused && started))return;
      paused=false;started=true;await refreshShared();
    },
    setAnalysisPublisher(publisher){
      if(publisher!==null && typeof publisher!=="function")throw new TypeError("사진 결과 반영 함수가 필요합니다.");
      analysisPublisher=publisher;
    },
    setCaptureScope(scope){
      if(stopped)return false;
      if(scope!==null && (!identifier(scope?.contextId) || !(scope.requestId===null || identifier(scope.requestId))
        || !identifier(scope.vehicleProfileId) || !identifier(scope.configId) || scope.dataset!=="simulation"
        || (scope.request!==undefined && typeof scope.request!=="function")))
        throw new TypeError("촬영 문맥·요청·차량·설정·simulation 데이터셋이 필요합니다.");
      const next=scope===null ? null : {contextId:scope.contextId,requestId:scope.requestId,
        vehicleProfileId:scope.vehicleProfileId,configId:scope.configId,dataset:scope.dataset,request:scope.request};
      if(JSON.stringify(next)===JSON.stringify(captureScope) && next?.request===captureScope?.request)return false;
      generation++;controller?.abort();controller=null;cancel(timer);timer=null;cancel(timeoutTimer);timeoutTimer=null;
      const leavingCapture=Boolean(captureScope && !next);
      captureScope=next;captureVersion=0;captureEntries=[];roads.clear();pendingAnalyses.clear();latestAnalysisSequences.clear();
      if(leavingCapture){dataset=null;statusVehicle=null;vehicleProfiles=[];serverAvailable=null;browserPhotos=false;replacedSources.clear();}
      if(scope && statusVehicle?.id!==scope.vehicleProfileId)statusVehicle=null;
      if(scope)vehicleProfileId=scope.vehicleProfileId;
      running=false;notify();plan();return true;
    },
    setCaptureEvidence({contextId,requestId,version,entries}={}){
      if(stopped || !captureScope || contextId!==captureScope.contextId || requestId!==captureScope.requestId
        || !identifier(requestId) || !Number.isSafeInteger(version) || version<1 || version<captureVersion
        || !Array.isArray(entries))return false;
      captureVersion=version;captureEntries=structuredClone(entries);notify();return true;
    },
    getVehicleSelection(){return {id:vehicleProfileId,profiles:vehicleProfiles.map(item=>({...item}))};},
    getPublishedResultId(roadId){
      // 사진 근거 조회는 색·경로용 get()과 분리한다. simulation의 회차 밖 전역 AI 결과는 계속 숨긴다.
      if(stopped || !identity || identity!==currentIdentity() || connection!=="online"
        || serverAvailable!==true || browserPhotos || statusVehicle?.id!==vehicleProfileId)return null;
      // 촬영 중에는 그 회차의 사진·작업·차량·설정 검증을 통과한 게시 결과만 허용한다.
      const published=captureScope ? captureRoad(roadId).road?.road_status : roads.get(roadId)?.road_status;
      return published?.observation_state==="current" && identifier(published.analysis_result_id)
        ? published.analysis_result_id : null;
    },
    async setVehicleProfileId(id){
      if(stopped || id===vehicleProfileId)return;
      if(typeof id!=="string" || !id.trim())throw new Error("조회할 차량 ID가 필요합니다.");
      vehicleProfileId=id;
      // 차량이 바뀌면 이전 게시색을 즉시 비운다. 새 조회의 모든 페이지는 같은 ID로 묶는다.
      roads.clear();pendingAnalyses.clear();latestAnalysisSequences.clear();statusVehicle=null;running=false;
      connection=identity ? "connecting" : "idle";
      notify();
      return refreshShared();
    },
    get(roadId){
      // 촬영 문맥에서는 전역 최신색·로컬 기록보다 이번 요청의 근거 일치를 먼저 검사한다.
      if(captureScope)return captureRoad(roadId);
      const original=base.get(roadId);
      if(!identity || identity !== currentIdentity() || serverAvailable===false) return original;
      if(connection !== "online") return {...original,connection,running,source:"live",snapshotCapturedAt:null};
      if(!roadId && roads.size && browserPhotos) return {connection,running,pollExpired:false,source:"live",snapshotCapturedAt:null,road:null};
      let road=roads.get(roadId);
      if(browserPhotos){
        // 로컬에서 수정한 원본만 대체한다. 같은 도로의 다른 등록 사진 근거는 보존한다.
        const old=original?.road?.observations || [];
        const ids=new Set(road?.observations.map(photo=>photo.photo_id) || []);
        const remaining=old.filter(photo=>!ids.has(photo.photo_id)
          && !replacedSources.has(photo.photo_url?.replace(/^\.\//,"")));
        if(!road && remaining.length===old.length)return original;
        const observations=[...remaining,...(road?.observations || [])];
        const ready=observations.every(photo=>photo.status==="estimated");
        return {...original,connection:"online",source:"live",running:original?.running || running,
          road:observations.length ? {...(original?.road || road),road_id:roadId,
            status:ready ? "ready" : "unavailable",observations} : null};
      }
      const pending=pendingAnalyses.get(roadId),published=road?.road_status?.analysis_result_id;
      if(pending){
        const publishedNew=pending.resultId && published===pending.resultId && (!analysisPublisher || pending.published);
        if(publishedNew)pendingAnalyses.delete(roadId);
        else road={...road,road_id:roadId,analysis_state:pending.status};
      }
      // simulation의 전체 최신값에는 시나리오 구분이 없어 촬영 회차 밖에서는 색·경로에 쓰지 않는다(09 §2.2).
      if(dataset==="simulation")return {connection,running,pollExpired:false,source:"shared",snapshotCapturedAt:null,
        dataset,statusVehicle,captureReason:SIMULATION_IDLE_REASON,useGisWidth:!pending,road:null};
      // 미관측 도로는 기존 도면 폭 비교로 연결한다. 과거 사진을 가져오거나 알려진 분석 실패·대기를 숨기지 않는다.
      const useGisWidth=!road?.analysis_state && (!road || road.road_status?.observation_state==="missing");
      return {connection,running,pollExpired:false,source:"shared",snapshotCapturedAt:null,
        dataset,statusVehicle,useGisWidth,road:road ?? null};
    },
    subscribe(listener){listeners.add(listener);return ()=>listeners.delete(listener);},
    noteAnalysis(event={}){
      const {photo,analysis,type,requestSequence}=event;
      if(!photo?.roadId || browserPhotos || (!analysis && type!=="saved"))return;
      const latest=latestAnalysisSequences.get(photo.roadId);
      if(Number.isSafeInteger(requestSequence)){
        if(latest!==undefined && requestSequence<latest)return;
        latestAnalysisSequences.set(photo.roadId,requestSequence);
      }else if(latest!==undefined)return; // 저장 알림은 먼저 통지한 분석 작업의 상태를 덮지 않는다.
      const previous=pendingAnalyses.get(photo.roadId);
      if(type==="saved" && previous?.photoId===photo.photoId && previous.version===photo.version)return;
      pendingAnalyses.set(photo.roadId,{photoId:photo.photoId,version:photo.version,status:analysis?.status || "queued",
        resultId:analysis?.result?.publication_status==="published" ? analysis.result.analysis_result_id : null,
        published:false,event});
      notify();
    },
    async start(){if(started || stopped) return;started=true;await refreshShared();},
    refreshShared,
    stop(){
      stopped=true;generation++;controller?.abort();cancel(timer);cancel(timeoutTimer);unsubscribe();base.stop();
      roads.clear();pendingAnalyses.clear();latestAnalysisSequences.clear();vehicleProfiles=[];identity=null;listeners.clear();
      captureScope=null;captureVersion=0;captureEntries=[];
    },
  };
}
