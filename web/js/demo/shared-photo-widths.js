/* 인증한 공통 DB의 현재 사진 결과를 기존 지도 폭 정책에 전달한다. */
import {apiFetch,readSession,ANALYSIS_DEFAULTS} from "../api-client.js";

export function createSharedPhotoWidths({base,request=apiFetch,session=readSession,
  schedule=(fn,ms)=>{const id=setTimeout(fn,ms);id?.unref?.();return id;},cancel=clearTimeout,
  pollMs=15000,serverSession=true,vehicleProfileId=ANALYSIS_DEFAULTS.vehicleProfileId}={}){
  let stopped=false,started=false,baseStarted=false,timer=null,controller=null,generation=0;
  let identity=null,roads=new Map(),connection="idle",running=false,serverAvailable=null;
  let endpointMissing=false;
  let browserPhotos=false,replacedSources=new Set();
  let dataset=null,statusVehicle=null;
  const pendingAnalyses=new Map(),latestAnalysisSequences=new Map();
  const listeners=new Set(),notify=()=>{for(const listener of listeners) listener();};
  const unsubscribe=base.subscribe(notify);
  const startBase=async()=>{if(!baseStarted){baseStarted=true;await base.start();}};
  const currentIdentity=()=>{
    if(serverSession)return "server:configured";
    const value=session();
    return value && ["real","simulation"].includes(value.dataset) ? `${value.dataset}:${value.token}` : null;
  };
  function plan(){
    cancel(timer);
    if(started && !stopped && !endpointMissing) timer=schedule(()=>void refreshShared(),pollMs);
  }
  async function refreshShared({reset=false}={}){
    if(stopped) return;
    // 404 뒤에는 자동 예약만 중단한다. 명시 재조회·인증 변경은 다시 연결할 수 있다.
    cancel(timer);timer=null;endpointMissing=false;
    if(reset)identity=null;
    const nextIdentity=currentIdentity(),revision=++generation;
    controller?.abort();controller=null;
    if(nextIdentity !== identity){
      roads=new Map();pendingAnalyses.clear();latestAnalysisSequences.clear();dataset=null;statusVehicle=null;running=false;identity=nextIdentity;connection=identity ? "connecting" : "idle";
      if(serverAvailable!==true)serverAvailable=null;
      notify();
    }
    if(!identity){plan();return;}
    const requestController=new AbortController();controller=requestController;
    const timeout=schedule(()=>requestController.abort(),15000);
    let catalogReceived=false;
    try{
      const options={signal:requestController.signal,serverSession};
      const catalog=await request("/catalog",options);
      catalogReceived=true;
      let result=catalog;
      if(catalog?.photo_storage!=="browser"){
        if(!["real","simulation"].includes(catalog?.dataset_id)
          || (!serverSession && catalog.dataset_id!==session()?.dataset))throw new Error("사진 데이터셋 불일치");
        const vehicle=catalog.vehicle_profiles?.find(item=>item.id===vehicleProfileId);
        if(!vehicle || !Number.isFinite(vehicle.input_width_m) || vehicle.input_width_m<=0)throw new Error("서버 차량 제원 미확인");
        const items=[],seen=new Set();let cursor=null;
        do {
          const page=await request("/roads/status",{...options,query:{vehicle_profile_id:vehicleProfileId,limit:100,cursor}});
          if(!Array.isArray(page?.items))throw new Error("도로 상태 응답 오류");
          items.push(...page.items);cursor=page.next_cursor ?? null;
          if(cursor!==null && (typeof cursor!=="string" || seen.has(cursor) || seen.size>=100))throw new Error("도로 상태 다음 페이지 오류");
          seen.add(cursor);
        }while(cursor!==null);
        const nextRoads=new Map();
        for(const status of items){
          const id=status?.road_segment_id;
          if(typeof id!=="string" || !id || nextRoads.has(id) || status.vehicle_profile_id!==vehicleProfileId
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
        if(stopped || revision!==generation || nextIdentity!==currentIdentity())return;
        roads=nextRoads;dataset=catalog.dataset_id;statusVehicle=vehicle;browserPhotos=false;
        connection="online";running=false;serverAvailable=true;notify();return;
      }
      if(stopped || revision !== generation || nextIdentity !== currentIdentity()) return;
      if(result?.schema !== "firelane.road-widths.v2" || result.photo_storage!=="browser" || typeof result.running !== "boolean"
        || !Array.isArray(result.roads) || result.error) throw new Error("사진 폭 응답 오류");
      await startBase();
      if(stopped || revision!==generation || nextIdentity!==currentIdentity())return;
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
      if(!stopped && revision === generation && nextIdentity === currentIdentity()){
        endpointMissing=error?.status===404;
        // catalog가 확인된 공통 서버의 후속 오류는 로컬 사진 결과로 대체하지 않는다.
        if(catalogReceived)serverAvailable=true;
        if(serverSession && serverAvailable!==true && endpointMissing){serverAvailable=false;await startBase();}
        if(stopped || revision!==generation || nextIdentity!==currentIdentity())return;
        connection="unavailable";running=false;notify();
      }
    }finally{
      cancel(timeout);
      if(revision === generation){controller=null;plan();}
    }
  }
  return {
    get(roadId){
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
        const publishedNew=pending.resultId && published===pending.resultId;
        if(publishedNew)pendingAnalyses.delete(roadId);
        else road={...road,road_id:roadId,analysis_state:pending.status};
      }
      // 공통 서버의 미관측/누락 상태를 정적 현장 사진이나 도면 판정으로 대체하지 않는다.
      return {connection,running,pollExpired:false,source:"shared",snapshotCapturedAt:null,
        dataset,statusVehicle,road:road ?? null};
    },
    subscribe(listener){listeners.add(listener);return ()=>listeners.delete(listener);},
    noteAnalysis({photo,analysis,type,requestSequence}={}){
      if(!photo?.roadId || browserPhotos || (!analysis && type!=="saved"))return;
      const latest=latestAnalysisSequences.get(photo.roadId);
      if(Number.isSafeInteger(requestSequence)){
        if(latest!==undefined && requestSequence<latest)return;
        latestAnalysisSequences.set(photo.roadId,requestSequence);
      }else if(latest!==undefined)return; // 저장 알림은 먼저 통지한 분석 작업의 상태를 덮지 않는다.
      const previous=pendingAnalyses.get(photo.roadId);
      if(type==="saved" && previous?.photoId===photo.photoId && previous.version===photo.version)return;
      pendingAnalyses.set(photo.roadId,{photoId:photo.photoId,version:photo.version,status:analysis?.status || "queued",
        resultId:analysis?.result?.publication_status==="published" ? analysis.result.analysis_result_id : null});
      notify();
    },
    async start(){if(started || stopped) return;started=true;await refreshShared();},
    refreshShared,
    stop(){
      stopped=true;generation++;controller?.abort();cancel(timer);unsubscribe();base.stop();
      roads.clear();pendingAnalyses.clear();latestAnalysisSequences.clear();identity=null;listeners.clear();
    },
  };
}
