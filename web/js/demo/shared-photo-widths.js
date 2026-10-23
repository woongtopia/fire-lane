/* 인증한 공통 DB의 현재 사진 결과를 기존 지도 폭 정책에 전달한다. */
import {apiFetch,readSession} from "../api-client.js";

export function createSharedPhotoWidths({base,request=apiFetch,session=readSession,
  schedule=(fn,ms)=>{const id=setTimeout(fn,ms);id?.unref?.();return id;},cancel=clearTimeout,
  pollMs=15000,serverSession=true}={}){
  let stopped=false,started=false,timer=null,controller=null,generation=0;
  let identity=null,roads=new Map(),connection="idle",running=false,serverAvailable=null;
  let browserPhotos=false,replacedSources=new Set();
  const listeners=new Set(),notify=()=>{for(const listener of listeners) listener();};
  const unsubscribe=base.subscribe(notify);
  const currentIdentity=()=>{
    if(serverSession)return "server:real";
    const value=session();
    // 기본 GIS는 실제 자료다. 가상 실험의 결과를 실제 지도에 섞지 않는다.
    return value?.dataset === "real" ? `${value.dataset}:${value.token}` : null;
  };
  function plan(){
    cancel(timer);
    if(started && !stopped) timer=schedule(()=>void refreshShared(),pollMs);
  }
  async function refreshShared(){
    if(stopped) return;
    const nextIdentity=currentIdentity(),revision=++generation;
    controller?.abort();controller=null;
    if(nextIdentity !== identity){
      roads=new Map();running=false;identity=nextIdentity;connection=identity ? "connecting" : "idle";
      notify();
    }
    if(!identity){plan();return;}
    const requestController=new AbortController();controller=requestController;
    const timeout=schedule(()=>requestController.abort(),15000);
    try{
      const result=await request("/photo-road-widths",{signal:requestController.signal,serverSession});
      if(stopped || revision !== generation || nextIdentity !== currentIdentity()) return;
      if(result?.schema !== "firelane.road-widths.v2" || typeof result.running !== "boolean"
        || !Array.isArray(result.roads) || result.error) throw new Error("사진 폭 응답 오류");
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
        // API가 없는 정적 배포는 기존 기록을 유지한다. 연결된 서버의 후속 실패는 숨기지 않는다.
        if(serverSession && serverAvailable!==true && error?.status===404)serverAvailable=false;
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
      if(!roadId && roads.size) return {connection,running,pollExpired:false,source:"live",snapshotCapturedAt:null,road:null};
      const road=roads.get(roadId);
      if(browserPhotos){
        // 로컬에서 수정한 원본만 대체한다. 같은 도로의 다른 등록 사진 근거는 보존한다.
        const old=original.road?.observations || [];
        const ids=new Set(road?.observations.map(photo=>photo.photo_id) || []);
        const remaining=old.filter(photo=>!ids.has(photo.photo_id)
          && !replacedSources.has(photo.photo_url?.replace(/^\.\//,"")));
        if(!road && remaining.length===old.length)return original;
        const observations=[...remaining,...(road?.observations || [])];
        const ready=observations.every(photo=>photo.status==="estimated");
        return {...original,running:original.running || running,
          road:observations.length ? {...(original.road || road),road_id:roadId,
            status:ready ? "ready" : "unavailable",observations} : null};
      }
      if(!road) return original;
      // 등록된 현재 사진들의 근거 검증·미산출 처리는 기존 photoWidthObservations가 맡는다.
      return {connection,running,pollExpired:false,source:"live",snapshotCapturedAt:null,road};
    },
    subscribe(listener){listeners.add(listener);return ()=>listeners.delete(listener);},
    async start(){if(started || stopped) return;started=true;await Promise.all([base.start(),refreshShared()]);},
    refreshShared,
    stop(){
      stopped=true;generation++;controller?.abort();cancel(timer);unsubscribe();base.stop();
      roads.clear();identity=null;listeners.clear();
    },
  };
}
