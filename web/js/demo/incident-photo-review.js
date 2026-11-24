import {realDirectionObservation} from "../shared-manual-judgments.js";

// 신고 중의 화면 적용은 프레임 정책으로 관리한다. 서버 이력은 저장 성공 뒤에만 연결한다.
export function createIncidentPhotoReview({frames,api,photoStore,notify,dispatch=null}){
  let incidentId=null,mode=null,dataset=null;
  const reads=new Map(),writes=new Map(),savedTargets=new Map(),attempts=new Map(),writeErrors=new Map();
  const changed=()=>({ok:false,error:"판단 대상이 바뀌었습니다. 현재 사진과 차량을 확인해 주세요."});
  function clear(){
    reads.clear();writes.clear();savedTargets.clear();attempts.clear();writeErrors.clear();api?.reset();
  }
  function target(photo,roadId,vehicle){
    const status=photoStore?.get(roadId);
    if(mode!=="shared" || !dataset || status?.dataset!==dataset || status.connection!=="online")
      return {error:"공용 서버와 데이터셋 연결을 확인해 주세요."};
    if(!photo?.shared || photo.local || photo.dataset!==dataset || !photo.photoId || photo.roadId!==roadId)
      return {error:"공용 서버에 등록된 사진과 연결 도로를 확인해 주세요."};
    const profiles=photoStore.getVehicleSelection?.().profiles || [];
    if(!profiles.some(row=>row.id===vehicle?.id && row.input_width_m===vehicle.width))
      return {error:"공용 서버에 등록된 기준 차량을 선택하세요."};
    if(dispatch && !scopeMatches(vehicle.id))return {error:"현재 위치와 차량으로 공용 신고를 먼저 연결하세요."};
    let readOnly=incidentId ? null : "출발지와 신고 지점을 선택하면 새 판단을 저장할 수 있습니다.";
    if(dataset==="simulation" && (!status.captureContextId || photo.captureContextId!==status.captureContextId
      || photo.captureRequestId!==status.captureRequestId || photo.captureVehicleProfileId!==vehicle.id || !photo.scenarioId
      || !status.road?.capturePhotoIds?.includes(photo.photoId)))
      readOnly="이번 신고의 현재 촬영 회차와 근거 사진을 확인해 주세요.";
    const snapshot=dispatch?.state().snapshot;
    const directionObservation=realDirectionObservation(snapshot,roadId,photo.siteId,
      {photoId:photo.photoId,version:photo.version,allowMissingAnalysis:true});
    // 관측이 없는 CCTV는 기존 게시 근거로 판단한다. 관측 불일치는 그 경로로 우회하지 않는다.
    const hasDirectionObservation=snapshot?.direction_observations?.some(row=>row.road_segment_id===roadId && row.camera_id===photo.siteId);
    if(dispatch && dataset==="real" && hasDirectionObservation && !directionObservation)
      readOnly="이번 신고의 CCTV 방향에 연결된 최신 사진을 선택하세요.";
    const pending=serverRow(roadId,vehicle);
    if(dataset==="real" && pending?.status==="needs_review" && pending.direction_id && directionObservation?.direction_id!==pending.direction_id)
      readOnly="재확인을 요청한 CCTV 방향의 최신 사진을 선택하세요.";
    return {dataset,incidentId,scenarioId:photo.scenarioId ?? null,contextId:photo.captureContextId ?? null,
      roadId,vehicleProfileId:vehicle.id,photo,readOnly,directionObservation};
  }
  function scopeMatches(profile){
    const state=dispatch?.state(),s=state?.snapshot;
    return Boolean(state?.online && s && s.incident_id===incidentId && s.dataset===dataset && s.vehicle_profile_id===profile);
  }
  function serverRow(roadId,vehicle){return scopeMatches(vehicle?.id) ? dispatch.current(roadId,vehicle.id) : null;}
  function recordOf(row){
    return row?.status==="active" ? {id:row.judgment_id,roadId:row.road_segment_id,decision:row.decision,reason:row.reason,
      photoUrl:`/api/v1/photos/${encodeURIComponent(row.photo_id)}/content?version=${row.photo_version}`,
      createdAt:Date.parse(row.updated_at || row.created_at),status:"active",framePolicy:true,sharedIncident:true,
      wasBlocked:row.was_blocked ?? null,validity:"incident"} : null;
  }
  function keyOf(t){return JSON.stringify([t.dataset,t.incidentId,t.scenarioId,t.contextId,t.roadId,t.vehicleProfileId,
    t.photo.photoId,t.photo.version,t.directionObservation?.direction_id ?? null,
    t.photo.captureItem?.analysis_result_id ?? t.directionObservation?.analysis_result_id ?? null,
    t.photo.analysis?.status,t.photo.analysis?.photo_id,t.photo.analysis?.version,t.photo.analysis?.is_current,
    t.photo.analysis?.result?.analysis_result_id,t.photo.analysis?.result?.road_segment_id,t.photo.analysis?.result?.vehicle_profile_id]);}
  function publishedVersion(t){
    return photoStore.getPublishedRoadVersion(t.roadId,t.dataset,t.vehicleProfileId);
  }
  function load(t){
    const key=keyOf(t);
    if(reads.has(key))return reads.get(key);
    const entry={target:t,version:publishedVersion(t)};
    reads.set(key,entry);
    (dispatch ? api.inspect(t,{incident:true}) : api.read(t)).then(result=>{entry.result=result;},error=>{entry.error=error.message;})
      .finally(()=>{if(reads.get(key)===entry)notify();});
    return entry;
  }
  function historyText(entry){
    const row=entry.result?.evidenceHistory?.[0] ?? entry.result?.history?.[0];
    if(!row)return "";
    const state=({active:"유효",revoked:"취소",needs_review:"재검토",superseded:"대체됨"})[row.status] || "상태 미확인";
    const scope=entry.result.history?.some(item=>item.judgment_id===row.judgment_id) ? "이번 신고" : "다른 신고 · 참고";
    return `공용 서버 이력 · ${scope} · ${row.decision==="passable" ? "가능" : "불가"} · ${state} · ${row.created_at}`;
  }
  function checkRevocations(){
    for(const [id,tracked] of savedTargets){
      const {target:t,vehicleKey}=tracked;
      const applied=frames.inspect(t.roadId,vehicleKey);
      if(!applied || applied.id!==id)continue;
      const version=publishedVersion(t);
      if(!Number.isSafeInteger(version) || tracked.version===version || tracked.pending)continue;
      tracked.pending=true;
      void api.read(t).then(result=>{
        if(savedTargets.get(id)!==tracked)return;
        tracked.version=version;
        const row=result.history.find(item=>item.judgment_id===id);
        if(["revoked","superseded"].includes(row?.status) && frames.inspect(t.roadId,vehicleKey)?.id===id){
          savedTargets.delete(id);frames.revoke(t.roadId,vehicleKey);
        }
      }).catch(()=>{}).finally(()=>{tracked.pending=false;});
    }
  }
  return {
    get authoritative(){return Boolean(dispatch && mode==="shared");},
    current(roadId,vehicle){return recordOf(serverRow(roadId,vehicle));},
    recent(vehicle){return scopeMatches(vehicle?.id) ? dispatch.state().snapshot.judgments
      .filter(r=>r.vehicle_profile_id===vehicle.id && r.status==="active" && r.decision==="passable")
      .sort((a,b)=>Date.parse(b.updated_at)-Date.parse(a.updated_at)).map(recordOf) : [];},
    guidanceIds(vehicle){return scopeMatches(vehicle?.id) ? dispatch.state().snapshot.judgments
      .filter(r=>r.vehicle_profile_id===vehicle.id && r.status!=="revoked").map(r=>r.judgment_id).sort() : [];},
    get inIncident(){return Boolean(incidentId);},
    pendingRechecks(vehicle){
      if(mode!=="shared" || !dispatch || !scopeMatches(vehicle?.id))return [];
      return dispatch.state().snapshot.judgments.filter(row=>row.status==="needs_review" && row.vehicle_profile_id===vehicle.id);
    },
    get usesServer(){return mode!=="local";},
    setIncident(next){
      if(incidentId===next)return;
      incidentId=next;clear();frames.setIncident(next);notify();
    },
    setConnection(settings){
      if(mode===settings?.mode && dataset===settings?.dataset)return;
      mode=settings?.mode ?? null;dataset=settings?.dataset ?? null;
      clear();frames.setIncident(null);frames.setIncident(incidentId);notify();
    },
    state(photo,roadId,vehicle,record){
      const t=target(photo,roadId,vehicle);
      if(t.error)return {enabled:false,message:t.error};
      const entry=load(t);
      if(dispatch){
        const row=serverRow(roadId,vehicle),canCancel=row && row.status!=="revoked";
        const message=photo.captureNeedsReuseProof ? "새 통행값 미확인 · 공용 서버가 원본 방향과 사진 재사용 근거를 확인한 뒤 판단을 저장합니다."
          : row?.status==="needs_review" ? "사진 변화가 이어져 다시 판단해야 합니다."
          : record ? "이 판단이 공용 신고 경로에 적용 중입니다." : "선택하면 이 신고를 연 다른 화면에도 반영됩니다.";
        return {shared:true,authoritative:true,directionObservation:t.directionObservation,photoEvidence:entry.result,
          enabled:Boolean(entry.result) && !t.readOnly && !entry.result.writeError,
          revocable:Boolean(canCancel),cancelId:canCancel ? row.judgment_id : null,
          contextKey:JSON.stringify([keyOf(t),row?.judgment_id,row?.version]),history:row ? `이 신고 · ${row.updated_at}` : "",
          message:writeErrors.get(keyOf(t)) || entry.error || t.readOnly || entry.result?.writeError ||
            (!entry.result ? "사진과 도로의 서버 버전을 확인하고 있습니다." : message)};
      }
      const history=historyText(entry);
      const own=(entry.result?.evidenceHistory || []).find(row=>{
        const saved=savedTargets.get(row.judgment_id)?.target;
        return saved?.incidentId===incidentId && saved?.photo.photoId===photo.photoId && saved.photo.version===photo.version
          && saved.roadId===roadId && saved.dataset===dataset && saved.vehicleProfileId===vehicle.id
          && ["active","needs_review"].includes(row.status);
      });
      const cancelId=record && savedTargets.has(record.id) ? record.id : own?.judgment_id;
      return {photoEvidence:entry.result,enabled:Boolean(entry.result) && !t.readOnly && !entry.result.writeError,
        revocable:Boolean(cancelId),cancelId,contextKey:keyOf(t),shared:true,history,
        message:writeErrors.get(keyOf(t)) || entry.error || t.readOnly || entry.result?.writeError || (!entry.result ? "서버 판단 이력을 확인하는 중입니다."
          : record ? "이번 신고·탭 경로에 적용 중입니다. 공용 서버에는 판단 이력이 저장됩니다."
          : "선택하면 공용 서버에 이력을 기록하고 이번 신고·탭의 경로에 적용합니다.")};
    },
    async save(photo,roadId,vehicle,vehicleKey,decision,reason,isCurrent){
      const t=target(photo,roadId,vehicle);
      if(t.error || t.readOnly)return {ok:false,error:t.error || t.readOnly};
      const key=JSON.stringify([roadId,vehicleKey]);
      if(writes.has(key))return {ok:false,error:"이 도로의 판단을 저장하는 중입니다."};
      const revision={};writes.set(key,revision);writeErrors.delete(keyOf(t));
      try{
        const fingerprint=JSON.stringify([keyOf(t),decision,reason]);
        if(attempts.get(key)?.fingerprint!==fingerprint)attempts.set(key,{fingerprint,observedAt:new Date().toISOString()});
        if(dispatch){
          const viewed=load(t).result;
          if(!viewed || viewed.writeError)return {ok:false,error:viewed?.writeError || "판단 근거를 확인한 뒤 다시 선택하세요."};
          const previous=serverRow(roadId,vehicle);
          const resultId=t.directionObservation ? t.directionObservation.analysis_result_id
            : photo.captureItem?.analysis_result_id ?? viewed.status.analysis_result_id;
          const savedReason=dataset==="real" && t.directionObservation && resultId===null
            ? `${reason} · AI 결과 없이 사람이 사진만 보고 판단함` : reason;
          const row=await dispatch.save({road_segment_id:roadId,vehicle_profile_id:vehicle.id,
            photo_id:photo.photoId,photo_version:photo.version,expected_status_version:viewed.status.version,
            based_on_analysis_result_id:resultId,decision,reason:savedReason,
            observation_scope:"선택한 CCTV 사진에서 보이는 연결 도로 구간",observed_at:attempts.get(key).observedAt,
            expected_judgment_id:previous?.judgment_id ?? null,expected_version:previous?.version ?? 0,
            capture_request_id:photo.captureRequestId ?? null,direction_id:photo.captureItem?.direction_id ?? t.directionObservation?.direction_id ?? null});
          reads.delete(keyOf(t));attempts.delete(key);
          return {ok:true,record:recordOf(row),message:"공용 신고에 저장했습니다."};
        }
        const row=await api.save(t,{decision,reason,observationScope:"선택한 CCTV 사진에서 보이는 연결 도로 구간",
          observedAt:attempts.get(key).observedAt,expiresAt:null});
        if(writes.get(key)!==revision || !isCurrent())return {ok:false,error:"공용 서버에 이력을 기록했습니다. 현재 판단 대상이 바뀌어 경로 적용을 보류했습니다."};
        attempts.delete(key);reads.delete(keyOf(t));
        const result=frames.save({photo,roadId,vehicleKey,decision,reason,recordId:row.judgment_id});
        if(!result.ok)return {ok:false,error:"공용 서버에는 기록했으나 신고·탭의 경로에는 적용하지 못했습니다."};
        savedTargets.set(row.judgment_id,{target:t,vehicleKey,version:publishedVersion(t)});
        return {...result,message:"공용 서버 이력 저장 · 이번 신고·탭의 경로에 적용"};
      }catch(error){
        if(writes.get(key)===revision){reads.delete(keyOf(t));writeErrors.set(keyOf(t),error.message);}
        return {ok:false,error:error.message};
      }
      finally{if(writes.get(key)===revision)writes.delete(key);notify();}
    },
    async revoke(roadId,vehicleKey,recordId){
      if(dispatch){
        const profile=dispatch.state().snapshot?.vehicle_profile_id;
        const row=scopeMatches(profile) && dispatch.current(roadId,profile);
        if(!row || row.judgment_id!==recordId)return changed();
        try{await dispatch.revoke(row);return {ok:true,message:"공용 신고의 판단을 취소했습니다."};}
        catch(error){return {ok:false,error:error.message};}
      }
      const t=savedTargets.get(recordId)?.target,key=JSON.stringify([roadId,vehicleKey]);
      if(!t || writes.has(key))return {ok:false,error:"현재 신고에서 저장한 판단을 먼저 확인해 주세요."};
      const revision={};writes.set(key,revision);writeErrors.delete(keyOf(t));
      try{
        await api.revoke(t,recordId,"관제자 결정 초기화");
        if(writes.get(key)!==revision)return changed();
        savedTargets.delete(recordId);reads.clear();
        return frames.inspect(roadId,vehicleKey)?.id===recordId ? frames.revoke(roadId,vehicleKey) : {ok:true};
      }catch(error){if(writes.get(key)===revision)writeErrors.set(keyOf(t),error.message);return {ok:false,error:error.message};}
      finally{if(writes.get(key)===revision)writes.delete(key);notify();}
    },
    // 이력 저장·취소는 서버 도로 버전을 올린다. 다음 상태 조회에서 바뀐 대상만 다시 읽는다.
    retryReads(){
      for(const [key,entry] of reads){
        const version=publishedVersion(entry.target);
        if(entry.error || version!==entry.version)reads.delete(key);
      }
      checkRevocations();
    },
    clear
  };
}
