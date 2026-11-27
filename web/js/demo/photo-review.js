/* 임시 시연 판단을 사진 근거·차량 조건·현재 도로 상태에 묶는다.
   원본 AI 결과와 발행 GIS 데이터는 수정하지 않으며 DB/인증 기록을 대신하지 않는다. */
import {createManualJudgments,DEFAULT_MANUAL_REASON} from "./manual-judgments.js";
import {createIncidentPhotoReview} from "./incident-photo-review.js";

export function reviewVehicleKey(vehicle){
  return vehicle?.id && Number.isFinite(vehicle.width) && vehicle.width > 0
    && Number.isFinite(vehicle.required) && vehicle.required >= vehicle.width
    ? JSON.stringify([vehicle.id,vehicle.width,vehicle.required]) : null;
}

export function createPhotoReview({store=createManualJudgments(),photoStore,getFeatures,frames=null,sharedApi=null,dispatch=null,
  describeOriginal=()=>"AI 원본: 확인할 결과 없음",
  fetchImpl=(...args)=>fetch(...args),digest=async bytes=>{
    const hash = await crypto.subtle.digest("SHA-256",bytes);
    return [...new Uint8Array(hash)].map(byte=>byte.toString(16).padStart(2,"0")).join("");
  },pageUrl=()=>document.defaultView.location.href}={}){
  let vehicle = null, photos = new Map(), links = new Map(), destroyed = false;
  let records = store.list(), pending = false, photosReady = false, linksReady = false;
  const evidence = new Map(), listeners = new Set(), controller = new AbortController();
  const notify = () => {
    if(pending || destroyed) return;
    pending = true;
    queueMicrotask(()=>{
      pending = false;
      if(!destroyed) for(const listener of [...listeners]) listener();
    });
  };
  const incident=frames && createIncidentPhotoReview({frames,api:sharedApi,photoStore,notify,dispatch});
  const approvedRoads=new Set(),unsubscribeDispatch=dispatch?.subscribe(notify);
  const unsubscribeFrames=frames?.subscribe(notify);
  const unsubscribeStore = store.subscribe(()=>{records=store.list();notify();});
  const unsubscribePhotos = photoStore?.subscribe(()=>{incident?.retryReads();invalidateChanged();notify();});

  function prepare(photoUrl){
    // 예시 사진은 경로 판단·저장 기록 복원에서도 실제 원본 검증 API로 보내지 않는다.
    if(destroyed || evidence.has(photoUrl) || !photos.has(photoUrl) || photos.get(photoUrl)?.example || !links.get(photoUrl)) return;
    const entry = {status:"loading",hash:null};
    evidence.set(photoUrl,entry);
    void (async()=>{
      try {
        const page = new URL(pageUrl()), url = new URL(photoUrl,page);
        if(url.origin !== page.origin || !["http:","https:"].includes(url.protocol)) throw new Error();
        const response = await fetchImpl(url.href,{cache:"no-store",credentials:"same-origin",signal:controller.signal});
        if(!response.ok) throw new Error();
        const hash = await digest(await response.arrayBuffer());
        if(destroyed || evidence.get(photoUrl) !== entry) return;
        entry.hash = hash;
        if(!/^[a-f0-9]{64}$/.test(entry.hash)) throw new Error();
        entry.status = "ready";
      } catch { if(evidence.get(photoUrl) === entry) entry.status = "error"; }
      invalidateChanged(); notify();
    })();
  }

  function context(photoUrl,roadId,{key=reviewVehicleKey(vehicle),fallbackHash=null}={}){
    const photo = photos.get(photoUrl);
    if(!key || !photo || photo.example || links.get(photoUrl) !== roadId) return null;
    prepare(photoUrl);
    const source = evidence.get(photoUrl);
    const hash = source?.status === "ready" ? source.hash : fallbackHash;
    const feature = getFeatures()?.find(item=>item.properties?.seg_uid === roadId);
    if(!hash || feature?.geometry?.type !== "LineString") return null;
    // 도로에 연결된 모든 분석 결과를 포함한다. 다른 방향 사진의 갱신도 재검토 대상이다.
    const current = photoStore?.get(roadId);
    if(current && ["idle","connecting"].includes(current.connection)) return null;
    const version = JSON.stringify({photo,hash,road:feature,
      links:[...links].filter(([,id])=>id === roadId).sort(([a],[b])=>a.localeCompare(b)),
      analysis:current ? {connection:current.connection,source:current.source,
        snapshotCapturedAt:current.snapshotCapturedAt,road:current.road} : null});
    return {roadId,vehicleKey:key,evidenceVersion:version};
  }

  function removed(record){
    return photosReady && linksReady && (!photos.has(record.photoUrl) || links.get(record.photoUrl) !== record.roadId
      || (getFeatures()?.length && !getFeatures().some(item=>item.properties?.seg_uid === record.roadId)));
  }

  function invalidateChanged(){
    // 선택하지 않은 차량의 기록도 새 관측을 놓치지 않는다. 사진 SHA가 재검증 중이면
    // 적용은 보류하되 저장된 SHA로 나머지 근거의 변경 여부는 먼저 비교한다.
    if(!photosReady || !linksReady) return;
    for(const record of records.filter(item=>item.status === "active")){
      let bound;
      if(removed(record)) bound = {roadId:record.roadId,vehicleKey:record.vehicleKey,evidenceVersion:"evidence_removed"};
      else {
        let fallbackHash;
        try {fallbackHash=JSON.parse(record.evidenceVersion).hash;} catch {fallbackHash=null;}
        bound = context(record.photoUrl,record.roadId,{key:record.vehicleKey,fallbackHash});
      }
      if(bound) store.get(bound);
    }
  }

  function currentRecord(roadId){
    const key = reviewVehicleKey(vehicle);
    if(incident?.authoritative)return incident.current(roadId,vehicle);
    if(incident?.inIncident)return frames.get(roadId,key);
    if(incident?.usesServer)return null;
    const record = records.find(item=>item.roadId === roadId && item.vehicleKey === key && item.status === "active");
    if(!record) return null;
    // 로딩 대기와 확인된 근거 제거를 구별한다. 제거된 연결이 나중에 되돌아와도
    // 이전 판단을 자동으로 살리지 않는다.
    if(removed(record))
      return store.get({roadId,vehicleKey:key,evidenceVersion:"evidence_removed"});
    const bound = context(record.photoUrl,roadId);
    return bound ? store.get(bound) : null;
  }

  function warmSaved(){
    for(const record of records) if(record.status === "active") prepare(record.photoUrl);
    invalidateChanged();
    notify();
  }

  function save(photo,road,input){
    if(photo?.example) return {ok:false,error:"예시 사진은 판단을 저장할 수 없습니다."};
    const bound = road?.status === "ready" && context(photo?.url,road.roadId);
    if(!bound) return {ok:false,error:"사진·도로·차량 근거를 먼저 확인하세요."};
    return store.save({...input,...bound,photoUrl:photo.url});
  }

  // 목록의 상태 조회는 모든 사진의 원본 다운로드를 시작하지 않는다.
  // 유효한 사람 판단은 기존 currentRecord의 차량·사진·도로 근거 검증을 그대로 거친다.
  function getRoadState(roadId,photo=null,proof=null){
    const record = roadId ? currentRecord(roadId) : null;
    const feature = roadId && getFeatures()?.find(item=>item.properties?.seg_uid === roadId);
    const described = describeOriginal(roadId,vehicle,feature,photo,proof);
    return {
      originalText:typeof described === "string" ? described : described?.text || "AI 원본: 확인할 결과 없음",
      originalPassability:typeof described === "object" && described?.passability || "미상",
      originalVerdict:typeof described === "object" && described?.verdict || "unknown",
      originalSource:typeof described === "object" && described?.source || null,
      // 사진창 다섯 줄(#345)의 AI 추정 폭과 미확인 사유. 값이 없으면 null로 두고 화면이 미산출로 적는다.
      originalWidthM:typeof described === "object" && Number.isFinite(described?.widthM) ? described.widthM : null,
      originalReason:typeof described === "object" && typeof described?.reason === "string" ? described.reason : null,
      record,
    };
  }

  return {
    setIncident:id=>incident?.setIncident(id),
    routeJudgmentIds:()=>incident?.guidanceIds(vehicle) || [],
    approvedRouteRoad(pending=[]){
      const candidates=incident?.authoritative ? incident.recent(vehicle) : [...approvedRoads].reverse().map(currentRecord);
      if(pending.length){
        for(const row of pending){
          candidates.push({id:row.judgment_id,roadId:row.road_segment_id,decision:row.decision,
            wasBlocked:row.was_blocked,createdAt:Date.parse(row.created_at)});
        }
        candidates.sort((a,b)=>(b?.createdAt ?? 0)-(a?.createdAt ?? 0));
      }
      for(const record of candidates){
        if(record?.decision!=="passable")continue;
        const state=getRoadState(record.roadId);
        if(record.wasBlocked===true || (record.wasBlocked==null && state.originalVerdict==="blocked"))
          return {roadId:record.roadId,judgmentId:record.id};
      }
      return null;
    },
    pendingRechecks:()=>incident?.pendingRechecks(vehicle) || [],
    // 공용 서버 판단을 쓰지 않는 신고(이 탭의 프레임 정책)에서 변화가 이어져 다시 판단할 도로.
    changedRoads:()=>incident?.inIncident && !incident.authoritative
      ? frames.changedRoads?.(reviewVehicleKey(vehicle)) ?? [] : [],
    setConnection:settings=>incident?.setConnection(settings),
    setPhotos(groups){
      photosReady = true;
      evidence.clear();
      photos = new Map(groups.flatMap(group=>(group.photos || []).map(photo=>[photo.url,photo])));
      warmSaved();
    },
    setRoadLinks(associations){
      linksReady = true;
      evidence.clear();
      links = new Map();
      for(const link of associations){
        const previous = links.get(link.photo_url);
        links.set(link.photo_url,links.has(link.photo_url) && previous !== link.road_id ? null : link.road_id);
      }
      warmSaved();
    },
    setVehicle(next){
      const changed = reviewVehicleKey(vehicle) !== reviewVehicleKey(next) || vehicle?.label !== next?.label;
      vehicle = next;
      if(changed) notify();
    },
    getState(photo,road){
      if(photo?.example) return {enabled:false,record:null,message:"예시 사진은 판단을 저장할 수 없습니다."};
      const roadId = road?.status === "ready" ? road.roadId : null;
      const bound = roadId && photo ? context(photo.url,roadId) : null;
      const record = roadId ? currentRecord(roadId) : null;
      const shared = incident?.usesServer ? incident.state(photo,roadId,vehicle,record) : null;
      // 사진창에는 선택 사진의 검증 근거를 전달한다. 목록·경로의 도로별 요약은 그대로 둔다.
      const original = getRoadState(roadId,photo,shared?.photoEvidence);
      if(incident?.usesServer){
        const reassess=!incident.authoritative && roadId && frames.inspect(roadId,reviewVehicleKey(vehicle))?.reviewReason==="persistent_frame_change";
        const message=shared.enabled && !bound ? (evidence.get(photo?.url)?.status==="error"
          ? "근거 사진을 불러오지 못했습니다." : "사진 근거를 확인하는 중입니다.") : shared.message;
        const applied=record && record.photoUrl!==photo?.url
          ? `앞선 근거 사진의 ${record.decision==="passable" ? "통행 가능" : "통행 불가"} 판단이 이 신고에 적용 중입니다. ` : "";
        return {...original,...shared,enabled:Boolean(bound && shared.enabled),
          vehicleLabel:vehicle?.label,message:reassess ? `변화가 이어지고 통행 불가·애매가 확인되어 다시 판단해야 합니다. ${message}` : applied+message};
      }
      const previous = records.find(item=>item.roadId === roadId && item.vehicleKey === reviewVehicleKey(vehicle));
      const message = (!incident?.inIncident && store.error) || (!reviewVehicleKey(vehicle) ? "차량과 전폭을 먼저 확인하세요."
        : !roadId ? "사진과 도로 연결을 확인해야 판단할 수 있습니다."
        : evidence.get(photo?.url)?.status === "error" ? "사진 근거를 확인하지 못했습니다. 새로고침 후 다시 시도하세요."
        : !bound ? "사진 근거를 확인하는 중입니다."
        : (incident?.inIncident ? frames.inspect(roadId,reviewVehicleKey(vehicle)) : previous)?.status === "needs_review" && !record ? "이전 판단의 기한 또는 근거가 바뀌었습니다. 다시 확인해 주세요."
        : record ? "이 도로·차량의 임시 판단이 경로에 적용 중입니다." : "저장하면 연결 도로의 예상 경로를 다시 계산합니다.");
      return {enabled:Boolean(bound) && (incident?.inIncident || !["unavailable","corrupt","destroyed"].includes(store.status)),
        contextKey:JSON.stringify([photo?.url,bound?.roadId,reviewVehicleKey(vehicle),bound?.evidenceVersion]),
        vehicleLabel:vehicle ? `${vehicle.label} · 전폭 ${vehicle.width ?? "미확인"} m · 원본 폭 통과선 ${vehicle.required ?? "미확인"} m` : "차량 준비 중",
        ...original,
        message,record};
    },
    getRoadState,
    save,
    saveDecision(photo,road,decision,reason=""){
      if(!["passable","impassable"].includes(decision))
        return {ok:false,error:"통행 가능 또는 통행 불가를 선택하세요."};
      if(incident?.inIncident || incident?.usesServer){
        const bound=road?.status==="ready" && context(photo?.url,road.roadId);
        if(!bound || typeof reason!=="string")return {ok:false,error:"사진·도로·차량 근거와 사유를 확인하세요."};
        reason=reason.trim() || DEFAULT_MANUAL_REASON;
        const current=photos.get(photo.url);
        if(current?.captureRequestId!==photo.captureRequestId || current?.photoId!==photo.photoId || current?.version!==photo.version)
          return {ok:false,error:"현재 등록된 사진을 다시 확인해 주세요."};
        if(incident.usesServer)return incident.save(current,road.roadId,vehicle,bound.vehicleKey,decision,reason,
          ()=>reviewVehicleKey(vehicle)===bound.vehicleKey && photos.get(photo.url)?.version===current.version
            && photos.get(photo.url)?.captureRequestId===current.captureRequestId && links.get(photo.url)===road.roadId);
        const result=frames.save({photo,roadId:road.roadId,vehicleKey:bound.vehicleKey,decision,reason});
        if(result.ok && decision==="passable"){approvedRoads.delete(road.roadId);approvedRoads.add(road.roadId);}
        return result;
      }
      return save(photo,road,{decision,validity:"session",expiresAt:null,
        reason,
        scope:"별도 관측 범위 입력 없음. 선택 사진의 연결 도로·차량에 대한 탭 세션 판단이며 사진 밖의 현장 확인을 뜻하지 않음."});
    },
    revoke(photo,road){
      if(photo?.example || photos.get(photo?.url)?.example) return {ok:false,error:"예시 사진은 판단을 초기화할 수 없습니다."};
      if(incident?.inIncident || incident?.usesServer){
        if(!road?.roadId || links.get(photo?.url)!==road.roadId)return {ok:false,error:"사진과 도로를 확인해 주세요."};
        const key=reviewVehicleKey(vehicle);
        if(!incident.usesServer)return frames.revoke(road.roadId,key);
        const {cancelId}=incident.state(photo,road.roadId,vehicle,frames.get(road.roadId,key));
        return incident.revoke(road.roadId,key,cancelId);
      }
      return store.revoke({roadId:road?.roadId,vehicleKey:reviewVehicleKey(vehicle)});
    },
    get(roadId){return currentRecord(roadId);},
    subscribe(listener){listeners.add(listener);return ()=>listeners.delete(listener);},
    destroy(){
      destroyed = true; controller.abort(); unsubscribeStore(); unsubscribePhotos?.();unsubscribeFrames?.();unsubscribeDispatch?.();incident?.clear();
      listeners.clear(); store.destroy();
    },
  };
}
