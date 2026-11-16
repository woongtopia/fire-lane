/* 인증한 공통 DB의 현재 사진 결과를 기존 지도 폭 정책에 전달한다. */
import {apiFetch,readSession,ANALYSIS_DEFAULTS} from "../api-client.js";

import {aggregateCaptureRoad} from "./capture-road-evidence.js";
import {createScenarioRoadWidths,readRoadStatuses} from "./scenario-road-widths.js";

export const SIMULATION_IDLE_REASON="도착지 촬영 전 · 시나리오 구분이 없는 simulation 전체 결과는 쓰지 않습니다";

export function createSharedPhotoWidths({base,request=apiFetch,session=readSession,
  schedule=(fn,ms)=>{const id=setTimeout(fn,ms);id?.unref?.();return id;},cancel=clearTimeout,
  pollMs=15000,serverSession=true,vehicleProfileId=ANALYSIS_DEFAULTS.vehicleProfileId}={}){
  let stopped=false,paused=false,started=false,baseStarted=false,timer=null,timeoutTimer=null,controller=null,generation=0;
  let identity=null,roads=new Map(),connection="idle",running=false,serverAvailable=null;
  let endpointMissing=false;
  // 토큰·로그인 없이 아직 서버에 연결하지 않았다. 요청을 보내지 않은 상태라 서버 장애와 구분한다(DECISIONS §439).
  let unconnected=false;
  let browserPhotos=false,replacedSources=new Set();
  let dataset=null,statusVehicle=null,vehicleProfiles=[];
  let analysisPublisher=null;
  let captureScope=null,captureVersion=0,captureCatalog=null,publicationVersion=-1;
  let roundStatus=null,roundComplete=false;
  const captureRoads=new Map(),priorRoads=new Map();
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
  const scenarioRoads=createScenarioRoadWidths({request,serverSession,getIdentity:currentIdentity,
    getVehicleId:()=>vehicleProfileId,notify});
  function plan(){
    cancel(timer);timer=null;
    if(started && !stopped && !paused && !endpointMissing) timer=schedule(()=>{timer=null;void refreshShared();},pollMs);
  }
  async function refreshShared({reset=false,once=false,captureEvidenceVersion=captureVersion}={}){
    // 일시 중단은 조회만 막는다. 연결 초기화는 이전 판정·근거를 먼저 무효화한다.
    if(stopped || (paused && !once && !reset)) return;
    // 404 뒤에는 자동 예약만 중단한다. 명시 재조회·인증 변경은 다시 연결할 수 있다.
    cancel(timer);timer=null;endpointMissing=false;unconnected=false;
    const nextIdentity=currentIdentity(),revision=++generation,requestedVehicleProfileId=vehicleProfileId;
    const requestController=new AbortController();
    const isCurrent=()=>!stopped && (!paused || once) && revision===generation && nextIdentity===currentIdentity()
      && requestedVehicleProfileId===vehicleProfileId;
    controller?.abort();controller=null;cancel(timer);timer=null;cancel(timeoutTimer);timeoutTimer=null;
    if(reset || nextIdentity !== identity){
      if(reset || identity!==null){
        captureRoads.clear();priorRoads.clear();captureCatalog=null;publicationVersion=-1;
      }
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
        if(!["real","simulation"].includes(catalog?.dataset_id) || (captureScope && catalog.dataset_id!==captureScope.dataset)
          || (!serverSession && catalog.dataset_id!==session()?.dataset))throw new Error("사진 데이터셋 불일치");
        vehicleProfiles=(catalog.vehicle_profiles || []).filter(item=>typeof item?.id==="string" && item.id)
          .map(item=>({...item}));
        const vehicle=vehicleProfiles.find(item=>item.id===requestedVehicleProfileId);
        if(!vehicle || !Number.isFinite(vehicle.input_width_m) || vehicle.input_width_m<=0)throw new Error("서버 차량 제원 미확인");
        const nextRoads=await readRoadStatuses(read,options,{vehicle_profile_id:requestedVehicleProfileId},isCurrent);
        if(!nextRoads || !isCurrent())return;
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
        if(captureScope)publicationVersion=captureEvidenceVersion;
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
        unconnected=error?.status===0 && error?.code==="authentication_required";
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
  function publishedRoad(roadId,expectedDataset,expectedVehicle){
    if(stopped || !identity || identity!==currentIdentity() || connection!=="online"
      || serverAvailable!==true || browserPhotos || dataset!==expectedDataset || expectedVehicle!==vehicleProfileId
      || statusVehicle?.id!==expectedVehicle)return null;
    return roads.get(roadId)?.road_status ?? null;
  }
  // 지도에서는 같은 도로의 새 회차가 도착한 시점부터 앞 회차의 사진을 대신 쓰지 않는다.
  function latestRoadCapture(roadId){
    const entries=captureRoads.get(roadId);
    if(!entries)return priorRoads.get(roadId);
    const publicationChecked=publicationVersion>=captureVersion;
    return {requestId:captureScope.requestId,entries,published:roads.get(roadId)?.road_status,status:roundStatus,
      publicationChecked,complete:roundComplete && publicationChecked,prior:priorRoads.get(roadId)};
  }
  function captureRoad(roadId,comparisonWidth,{forRouting=false}={}){
    const scope=captureScope;
    const sessionIdentity=currentIdentity();
    const live=connection==="online" && identity===sessionIdentity && dataset===scope.dataset
      && statusVehicle?.id===scope.vehicleProfileId;
    // 패널은 회차를 만들기 전에 같은 연결에서 simulation 차량 목록을 먼저 확인한다.
    // 최초 도로 조회가 진행 중일 때만 이 제원으로 경로용 도면 비교를 시작한다.
    const initialRoute=forRouting && publicationVersion<0 && sessionIdentity && vehicleProfileId===scope.vehicleProfileId
      && captureCatalog?.identity===sessionIdentity && connection!=="unavailable"
      && (!dataset || dataset===scope.dataset) && (serverSession || session()?.dataset===scope.dataset);
    const vehicle=live ? statusVehicle : initialRoute ? captureCatalog.vehicle : null;
    let basis=latestRoadCapture(roadId);
    let previous=captureRoads.has(roadId) ? null : basis;
    let entries=basis?.entries ?? [];
    const evaluate=record=>aggregateCaptureRoad(record.entries,
      {...scope,vehicleWidth:vehicle.input_width_m,status:record.status,publicationChecked:record.publicationChecked},
      roadId,record.published,comparisonWidth);
    let evidence,waitingForRoute=false;
    if(!entries.length)evidence={reason:scope.requestId ? "현재 촬영 요청의 도로 근거가 없습니다" : "이번 촬영 요청을 준비하는 중입니다"};
    else if(!vehicle)evidence={reason:"현재 촬영 요청의 도로 상태를 확인할 수 없습니다"};
    else {
      evidence=evaluate(basis);
      while(forRouting && (evidence.pending || evidence.status && !evidence.blocks && !basis.complete)){
        waitingForRoute=true;previous=basis.prior;
        if(!previous){
          // 대기 중인 사진을 GIS 도면 경로의 근거처럼 전달하지 않는다.
          entries=[];evidence={reason:"사진 분석이 끝날 때까지 GIS 도면 경로를 안내합니다"};break;
        }
        basis=previous;entries=basis.entries;evidence=evaluate(basis);
      }
    }
    const selected=evidence.entry ?? (entries.length===1 ? entries[0] : null);
    const photo=selected?.photo,item=selected?.item,reason=evidence.reason ?? null;
    const photoIds=entries.filter(e=>e.photo && e.photo.photoId===e.item.photo_id && e.photo.roadId===roadId)
      .map(e=>e.photo.photoId);
    return {connection:initialRoute && !live ? "online" : connection,running,pollExpired:false,source:"shared",snapshotCapturedAt:null,dataset:scope.dataset,
      statusVehicle:vehicle ?? (statusVehicle?.id===scope.vehicleProfileId ? statusVehicle : null),
      useGisWidth:!entries.length && Boolean(vehicle),captureContextId:scope.contextId,captureRoutingPending:Boolean(waitingForRoute),
      captureRequestId:previous?.requestId ?? scope.requestId,captureReason:reason,
      captureStatusVersion:evidence.status?.version ?? evidence.supersededVersion ?? null,
      road:{road_id:roadId,road_status:evidence.status ?? null,observations:[],captureReason:reason,
        capturePhotoIds:photoIds,capturePhotoTotal:entries.length,previousCapture:Boolean(previous),
        capturePhotoId:photo && photo.photoId===item?.photo_id ? photo.photoId : null,
        capturePhotoVersion:photo && photo.photoId===item?.photo_id ? photo.version : null,
        capturePhotoLabel:photo?.label ?? null,analysisPhotoId:evidence.entry?.analysis.photo_id ?? null,
        analysisReused:Boolean(evidence.entry && item.analysis_status==="reused")}};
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
    setVirtualCameraScope(scope){if(!stopped)return scenarioRoads.setScope(scope);},
    setCaptureScope(scope){
      if(stopped)return false;
      if(scope!==null && (!identifier(scope?.contextId) || !(scope.requestId===null || identifier(scope.requestId))
        || !identifier(scope.vehicleProfileId) || !identifier(scope.configId) || scope.dataset!=="simulation"
        || (scope.request!==undefined && typeof scope.request!=="function")))
        throw new TypeError("촬영 문맥·요청·차량·설정·simulation 데이터셋이 필요합니다.");
      const next=scope===null ? null : {contextId:scope.contextId,requestId:scope.requestId,
      vehicleProfileId:scope.vehicleProfileId,configId:scope.configId,scenarioId:scope.scenarioId ?? null,dataset:scope.dataset,request:scope.request};
      if(JSON.stringify(next)===JSON.stringify(captureScope) && next?.request===captureScope?.request)return false;
      generation++;controller?.abort();controller=null;cancel(timer);timer=null;cancel(timeoutTimer);timeoutTimer=null;
      const leavingCapture=Boolean(captureScope && !next);
      const sameContext=next && captureScope && next.contextId===captureScope.contextId
        && next.vehicleProfileId===captureScope.vehicleProfileId && next.configId===captureScope.configId && next.scenarioId===captureScope.scenarioId
        && next.request===captureScope.request && identity===currentIdentity();
      if(sameContext){
        for(const [roadId,entries] of captureRoads){
          const checked=publicationVersion>=captureVersion,complete=roundComplete && checked;
          const prior=priorRoads.get(roadId);
          // 종료·재개로 중단된 회차도 처리한다. 사진을 기다리기만 한 회차가 반복되어도
          // 마지막 판정을 잃거나 같은 대기 이력이 쌓이지 않게 한다.
          const hasResult=entries.some(entry=>entry.verified || entry.error || entry.item.analysis_status==="failed")
            || ["cancelled","expired","failed"].includes(roundStatus);
          priorRoads.set(roadId,{requestId:captureScope.requestId,entries,published:roads.get(roadId)?.road_status,
            status:roundStatus,publicationChecked:checked,complete,hasResult,
            prior:complete ? null : prior?.hasResult ? prior : prior?.prior});
        }
      } else priorRoads.clear();
      const vehicle=scope?.catalog?.dataset_id==="simulation" && Array.isArray(scope.catalog.vehicle_profiles)
        ? scope.catalog.vehicle_profiles.find(item=>item?.id===scope.vehicleProfileId) : null;
      captureCatalog=vehicle && Number.isFinite(vehicle.input_width_m) && vehicle.input_width_m>0
        ? {vehicle:{...vehicle},identity:currentIdentity()} : null;
      publicationVersion=-1;roundStatus=null;roundComplete=false;
      captureScope=next;captureVersion=0;captureRoads.clear();roads.clear();pendingAnalyses.clear();latestAnalysisSequences.clear();
      if(leavingCapture){dataset=null;statusVehicle=null;vehicleProfiles=[];serverAvailable=null;browserPhotos=false;replacedSources.clear();}
      if(scope && statusVehicle?.id!==scope.vehicleProfileId)statusVehicle=null;
      if(scope && scope.vehicleProfileId!==vehicleProfileId){
        vehicleProfileId=scope.vehicleProfileId;
        void scenarioRoads.refresh();
      }
      running=false;notify();plan();return true;
    },
    setCaptureEvidence({contextId,requestId,version,entries,status=null}={}){
      if(stopped || !captureScope || contextId!==captureScope.contextId || requestId!==captureScope.requestId
        || !identifier(requestId) || !Number.isSafeInteger(version) || version<1 || version<captureVersion
        || !Array.isArray(entries))return false;
      captureVersion=version;captureRoads.clear();
      roundStatus=status;
      roundComplete=!["pending","running"].includes(status) && entries.every(entry=>
        !entry?.checking && (entry?.item?.analysis_status!=="pending" || ["failed","cancelled","expired"].includes(status)));
      for(const entry of structuredClone(entries)){
        const roadId=entry?.item?.road_segment_id;
        if(!identifier(roadId))continue;
        if(!captureRoads.has(roadId))captureRoads.set(roadId,[]);
        captureRoads.get(roadId).push(entry);
      }
      notify();return true;
    },
    getVehicleSelection(){return {id:vehicleProfileId,profiles:vehicleProfiles.map(item=>({...item}))};},
    getCaptureCameraRoads(contextId){
      const scope=captureScope;
      if(stopped || !scope || scope.contextId!==contextId || connection!=="online" || !identity || identity!==currentIdentity()
        || dataset!==scope.dataset || statusVehicle?.id!==scope.vehicleProfileId || vehicleProfileId!==scope.vehicleProfileId
        || (scenarioRoads.scenarioId && scenarioRoads.scenarioId!==scope.scenarioId))return [];
      const links=[];
      for(const roadId of new Set([...captureRoads.keys(),...priorRoads.keys()])){
        const round=latestRoadCapture(roadId),sites=new Set();
        for(const {item,photo,verified,error} of round.entries){
          if(verified!==true || error || !["succeeded","reused"].includes(item.analysis_status)
            || !photo || photo.example || !identifier(item.camera_id)
            || !identifier(item.direction_id) || !identifier(item.photo_id) || photo.photoId!==item.photo_id
            || photo.siteId!==item.camera_id || photo.roadId!==roadId || photo.dataset!==scope.dataset
            || photo.captureContextId!==contextId || photo.captureRequestId!==round.requestId
            || (scope.scenarioId && photo.scenarioId!==scope.scenarioId))continue;
          sites.add(photo.siteId);
        }
        for(const siteId of sites)links.push({siteId,roadId});
      }
      return links;
    },
    // 이력 재조회 신호로만 쓴다. 다중 방향에서 선택된 표시 색이나 분석 근거를 바꾸지 않는다.
    getPublishedRoadVersion(roadId,expectedDataset,expectedVehicle){
      return publishedRoad(roadId,expectedDataset,expectedVehicle)?.version ?? null;
    },
    getPublishedResultId(roadId){
      // 사진 근거 조회는 색·경로용 get()과 분리한다. simulation의 회차 밖 전역 AI 결과는 계속 숨긴다.
      const published=publishedRoad(roadId,dataset,vehicleProfileId);
      if(!published)return null;
      // 촬영 중에는 그 회차의 사진·작업·차량·설정 검증을 통과한 게시 결과만 허용한다.
      if(captureScope){
        const current=captureRoad(roadId);
        if(current.road.previousCapture || current.road.road_status!==published)return null;
      }
      return published?.observation_state==="current" && identifier(published.analysis_result_id)
        ? published.analysis_result_id : null;
    },
    async setVehicleProfileId(id){
      if(stopped || id===vehicleProfileId)return;
      if(typeof id!=="string" || !id.trim())throw new Error("조회할 차량 ID가 필요합니다.");
      vehicleProfileId=id;
      // 차량이 바뀌면 이전 게시색을 즉시 비운다. 새 조회의 모든 페이지는 같은 ID로 묶는다.
      roads.clear();captureRoads.clear();priorRoads.clear();pendingAnalyses.clear();latestAnalysisSequences.clear();statusVehicle=null;running=false;
      connection=identity ? "connecting" : "idle";
      notify();
      await Promise.all([refreshShared(),scenarioRoads.refresh()]);
    },
    get(roadId,comparisonWidth,options){
      // 촬영 문맥에서는 전역 최신색·로컬 기록보다 이번 요청의 근거 일치를 먼저 검사한다.
      const virtual=dataset==="real" || (!serverSession && session()?.dataset!=="simulation") ? null : scenarioRoads.get(roadId);
      if(captureScope && (!scenarioRoads.scenarioId || scenarioRoads.scenarioId===captureScope.scenarioId)){
        const captured=captureRoad(roadId,comparisonWidth,options);
        if(!virtual)return captured;
        if(captured.road.capturePhotoTotal){
          // 같은 도로에 회차 근거가 있으면 더 나중의 게시·미관측만 교체한다. 같은 분석은
          // 방향·사진 연결을 보존하고, 버전 없는 회차 실패/복수 방향 차단은 그대로 표시한다.
          const latest=virtual.road.road_status?.analysis_result_id;
          if(latest && latest===captured.road.road_status?.analysis_result_id)return captured;
          if(virtual.useGisWidth || !Number.isSafeInteger(captured.captureStatusVersion) || !Number.isSafeInteger(virtual.scenarioStatusVersion)
            || virtual.scenarioStatusVersion<=captured.captureStatusVersion)return captured;
        }
      }
      if(virtual)return virtual;
      const original=base.get(roadId);
      // 로컬 조회 결과는 현재 공통 API가 404일 때만 대신 쓴다. 지난 404로 새 401을 덮지 않는다.
      if(!identity || identity !== currentIdentity() || (serverAvailable===false && endpointMissing)) return original;
      if(connection !== "online") return {...original,connection,running,source:"live",snapshotCapturedAt:null,
        apiAbsent:connection==="unavailable" && unconnected};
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
      stopped=true;scenarioRoads.stop();generation++;controller?.abort();cancel(timer);cancel(timeoutTimer);unsubscribe();base.stop();
      roads.clear();pendingAnalyses.clear();latestAnalysisSequences.clear();vehicleProfiles=[];identity=null;listeners.clear();
      captureScope=null;captureVersion=0;captureRoads.clear();priorRoads.clear();
    },
  };
}
