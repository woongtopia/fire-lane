/* real 출동에서 도착지 주변 CCTV의 등록 사진을 그 신고의 관측으로 분석 요청한다(#448의 real 입력 연결, DECISIONS §441).
   촬영은 하지 않는다. 폭 산출·게시·프레임 확정은 공통 API가 맡고, 이 모듈은 어떤 사진을 어느 방향으로 보낼지만 정한다. */
import {selectDestinationCameras} from "./destination-capture.js";
import {validIncidentId} from "../shared-incident.js";

export const REAL_ANALYSIS_RETRY_MS=2000;
// 사진당 대기 한도 거절은 세 번, 연결 끊김 같은 일시 오류는 두 번까지 다시 보낸다.
const CAPACITY_RETRIES=3;
const TRANSIENT_RETRIES=2;
const REAL_KINDS=new Set(["field_photo","saved_video_frame"]);
// 09 §3.4의 direction_id 형식. real 사진에는 방향 필드가 없어 사진의 연결 도로 ID를 방향으로 쓴다.
const direction=value=>typeof value==="string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
const coordinate=value=>value && Number.isFinite(value.lon) && Number.isFinite(value.lat);
const aborted=error=>error?.name==="AbortError";

// 한 CCTV에서 같은 도로를 찍은 사진 중 가장 최근 한 장만 고른다. 촬영 시각이 없으면 목록의 앞 사진을 쓴다.
export function latestDirectionPhotos(photos,siteId){
  const latest=new Map();
  const time=photo=>{const value=Date.parse(photo.capturedTimestamp);return Number.isFinite(value) ? value : -Infinity;};
  for(const photo of Array.isArray(photos) ? photos : []){
    if(!photo?.shared || photo.dataset!=="real" || !REAL_KINDS.has(photo.sourceKind) || photo.siteId!==siteId
      || typeof photo.photoId!=="string" || !photo.photoId || !Number.isSafeInteger(photo.version) || photo.version<1
      || !direction(photo.roadId))continue;
    const previous=latest.get(photo.roadId);
    if(!previous || time(photo)>time(previous))latest.set(photo.roadId,photo);
  }
  return [...latest.values()];
}

export function createRealDispatchAnalysis({access,getCctvs,distance,onState=()=>{},
  schedule=setTimeout,cancel=clearTimeout,retryMs=REAL_ANALYSIS_RETRY_MS}){
  let active=null,destroyed=false;
  // 같은 신고에서 이미 접수한 사진 버전. 중단 뒤 다시 시작해도 같은 사진을 두 번 보내지 않는다.
  let submittedIncident=null;const submitted=new Set();
  let state={status:"idle",message:"",total:0,requested:0,skipped:0,failed:0};
  function publish(next){state={...state,...next};onState({...state});}
  const current=session=>!destroyed && active===session && !session.controller.signal.aborted;
  function wait(session){
    return new Promise((resolve,reject)=>{
      const signal=session.controller.signal;
      const stop=()=>{cancel(timer);reject(new DOMException("취소됨","AbortError"));};
      const timer=schedule(()=>{signal.removeEventListener("abort",stop);resolve();},retryMs);
      signal.addEventListener("abort",stop,{once:true});
    });
  }
  const photoKey=photo=>`${photo.photoId}:${photo.version}`;
  // 서버가 이 신고에서 이미 관측한 사진 버전(새로고침·다른 화면에서 먼저 보낸 경우)은 다시 보내지 않는다.
  const observed=(session,photo)=>submitted.has(photoKey(photo)) || session.observations.some(row=>
    row?.camera_id===photo.siteId && row.direction_id===photo.roadId && row.road_segment_id===photo.roadId
    && row.photo_id===photo.photoId && row.photo_version===photo.version);
  async function submit(session,photo){
    const signal=session.controller.signal;
    let capacityRetries=0;
    for(let attempt=0;;){
      try{
        await access.analyze(photo,{signal,incidentId:session.incidentId,directionId:photo.roadId,
          vehicleProfileId:session.vehicleProfileId});
        submitted.add(photoKey(photo));return "requested";
      }catch(error){
        if(aborted(error))throw error;
        const queued=error?.code==="capacity_exceeded";
        const transient=error?.code==="network_error" || error?.status>=500;
        if(queued){
          if(capacityRetries>=CAPACITY_RETRIES)return "capacity_exceeded";
          capacityRetries++;
          publish({message:`분석 대기 한도 · 순서를 기다립니다 (재시도 ${capacityRetries}/${CAPACITY_RETRIES}회 · ${state.requested}/${state.total}장 접수)`});
        }else if(!(transient && attempt++<TRANSIENT_RETRIES))return "failed";
        await wait(session);
      }
    }
  }
  async function run(session){
    const counts={total:0,requested:0,skipped:0,failed:0};
    publish({status:"running",message:"도착지 150m 안 CCTV의 등록 사진을 확인합니다.",...counts});
    try{
      const cameras=selectDestinationCameras(getCctvs(),session.destination,distance);
      if(!cameras.length){publish({status:"empty",message:"도착지 150m 안에 등록된 CCTV가 없습니다."});return;}
      const targets=[];let listFailed=0;
      for(const siteId of cameras){
        let photos;
        try{photos=await access.list(siteId,{signal:session.controller.signal});}
        catch(error){if(aborted(error))throw error;listFailed++;continue;}
        if(!current(session))return;
        targets.push(...latestDirectionPhotos(photos,siteId));
      }
      if(!targets.length){
        publish({status:listFailed ? "error" : "empty",message:listFailed
          ? `CCTV ${listFailed}곳의 등록 사진 목록을 읽지 못했습니다.` : "도착지 150m 안 CCTV에 등록된 현장 사진이 없습니다."});
        return;
      }
      counts.total=targets.length;publish({total:counts.total});
      let capacityExhausted=false;
      for(const photo of targets){
        if(!current(session))return;
        if(observed(session,photo))counts.skipped++;
        else if(capacityExhausted)counts.failed++;
        else{
          const result=await submit(session,photo);
          if(result==="requested")counts.requested++;
          else{counts.failed++;capacityExhausted=result==="capacity_exceeded";}
        }
        if(!current(session))return;
        publish({...counts,message:`등록 사진 ${counts.total}장 중 ${counts.requested+counts.skipped}장 분석 접수`});
      }
      const parts=[`등록 사진 ${counts.total}장`,`분석 요청 ${counts.requested}장`];
      if(counts.skipped)parts.push(`이미 접수 ${counts.skipped}장`);
      if(counts.failed)parts.push(`요청 실패 ${counts.failed}장`);
      if(listFailed)parts.push(`목록 조회 실패 CCTV ${listFailed}곳`);
      if(capacityExhausted)parts.push(`분석 대기 한도로 재시도 ${CAPACITY_RETRIES}회 후에도 접수하지 못해 남은 요청을 중단했습니다`);
      publish({status:counts.failed || listFailed ? "partial" : "done",message:`${parts.join(" · ")} · 결과는 도로와 사진창에 표시됩니다.`});
    }catch(error){
      if(!aborted(error))publish({status:"error",message:`등록 사진 자동 분석 실패 · ${error.message}`});
      // 다른 곳의 분석 취소로 끊긴 경우 같은 신고의 다음 호출에서 남은 사진을 이어 보낸다.
      else if(current(session)){active=null;publish({status:"idle",message:"등록 사진 분석 요청이 중단됐습니다."});}
    }
  }
  function stop(){
    const previous=active;active=null;previous?.controller.abort();
    if(previous)publish({status:"idle",message:""});
  }
  /* input: null(대상 아님) 또는 {incidentId,destination:{lon,lat},vehicleProfileId,observations}.
     같은 신고·차량·도착지로 다시 부르면 서버 관측 목록만 갱신하고 새 요청을 만들지 않는다. */
  function update(input){
    if(destroyed)return Promise.resolve();
    if(!input || !validIncidentId(input.incidentId) || !coordinate(input.destination)
      || typeof input.vehicleProfileId!=="string" || !input.vehicleProfileId){stop();return Promise.resolve();}
    const observations=Array.isArray(input.observations) ? input.observations : [];
    const key=JSON.stringify([input.incidentId,input.vehicleProfileId,input.destination.lon,input.destination.lat]);
    if(active?.key===key){active.observations=observations;return active.job;}
    stop();
    if(submittedIncident!==input.incidentId){submittedIncident=input.incidentId;submitted.clear();}
    const session={key,incidentId:input.incidentId,vehicleProfileId:input.vehicleProfileId,
      destination:{lon:input.destination.lon,lat:input.destination.lat},observations,controller:new AbortController(),job:null};
    active=session;session.job=run(session);
    return session.job;
  }
  return {update,stop,getState:()=>({...state}),destroy(){stop();destroyed=true;}};
}
