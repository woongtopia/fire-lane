/* 도착지 한 곳의 촬영 요청을 관리한다. 촬영·AI 실행은 지정한 3D 탭과 공통 API가 맡는다. */
import {newBrowserId} from "../api-client.js";
export const CAPTURE_RADIUS_M=150;
export const CAPTURE_INTERVAL_MS=15000;
export const DEFAULT_EXECUTOR_TAB_ID="tab-demo-1";
const HTTP_TIMEOUT_MS=15000;
const STATUSES=new Set(["pending","running","completed","partial","failed","cancelled","expired"]);
const TERMINAL=new Set(["completed","partial","failed","cancelled","expired"]);
const ANALYSES=new Set(["pending","succeeded","reused","failed"]);
const identifier=value=>typeof value==="string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
// 3D road-directions.js의 site:road:cardinal[:branch-a|b]를 그대로 받는다.
const directionIdentifier=value=>typeof value==="string" && value.length<=128 && value.split(":").every(identifier);
const uuid=value=>typeof value==="string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const coordinate=value=>value && Number.isFinite(value.lon) && Number.isFinite(value.lat)
  && Math.abs(value.lon)<=180 && Math.abs(value.lat)<=90;
const instant=value=>typeof value==="string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  && Number.isFinite(Date.parse(value));
const optional=(value,valid)=>value===null || valid(value);
const invalid=()=>new Error("촬영 요청 응답의 식별자·입력·진행 상태를 확인할 수 없습니다.");
const clone=value=>structuredClone(value);

export function selectDestinationCameras(features,destination,distance){
  if(!coordinate(destination) || !Array.isArray(features))return [];
  if(typeof distance!=="function")throw new TypeError("CCTV 직선거리 계산이 필요합니다.");
  const ids=new Set();
  for(const feature of features){
    const id=feature?.properties?.cctv_site_id,c=feature?.geometry?.coordinates;
    if(!identifier(id) || feature?.geometry?.type!=="Point" || !Array.isArray(c) || c.length!==2
      || !coordinate({lon:c[0],lat:c[1]}))continue;
    const meters=distance([destination.lon,destination.lat],c);
    if(Number.isFinite(meters) && meters>=0 && meters<=CAPTURE_RADIUS_M)ids.add(id);
  }
  return [...ids].sort();
}

function configOf(value={}){
  return {enabled:value.enabled===true,mode:value.mode ?? null,dataset:value.dataset ?? null,
    scenarioId:value.scenarioId ?? null,executorTabId:value.executorTabId ?? DEFAULT_EXECUTOR_TAB_ID,
    // 출발 소방서·도로 접점만 바뀐 새 신고도 이전 도로 판정을 물려받지 않는다.
    situationKey:value.situationKey ?? null,incidentId:value.incidentId ?? null,
    destination:value.destination ? {lon:value.destination.lon,lat:value.destination.lat} : null,
    vehicleProfileId:value.vehicleProfileId ?? null,configId:value.configId ?? null};
}

function validateResource(value,session,round,{ack=false}={}){
  if(!value || !identifier(value.capture_request_id) || value.context_id!==session.contextId
    || !STATUSES.has(value.status) || !Number.isSafeInteger(value.version) || value.version<1
    || (round.id && value.capture_request_id!==round.id) || value.version<(round.version || 1))throw invalid();
  if(ack){
    if(value.status!=="pending" || value.version!==1)throw invalid();
    return;
  }
  const expected=round.body;
  if((value.incident_id ?? null)!==(expected.incident_id ?? null)
    || value.executor_tab_id!==expected.executor_tab_id || value.scenario_id!==expected.scenario_id
    || value.vehicle_profile_id!==expected.vehicle_profile_id || value.config_id!==expected.config_id
    || value.radius_m!==CAPTURE_RADIUS_M || !coordinate(value.destination)
    || value.destination.lon!==expected.destination.lon || value.destination.lat!==expected.destination.lat
    || !Array.isArray(value.camera_ids) || new Set(value.camera_ids).size!==value.camera_ids.length
    || JSON.stringify([...value.camera_ids].sort())!==JSON.stringify(session.cameraIds)
    || !instant(value.created_at) || !instant(value.updated_at) || !Array.isArray(value.items)
    || (round.resource?.status==="running" && value.status==="pending")
    || (TERMINAL.has(round.resource?.status) && value.status!==round.resource.status))throw invalid();
  const directions=new Set(),runs=new Set();
  for(const item of value.items){
    if(!item || !session.cameraIds.includes(item.camera_id) || !optional(item.direction_id,directionIdentifier)
      || !uuid(item.client_run_id) || runs.has(item.client_run_id) || !ANALYSES.has(item.analysis_status)
      || !optional(item.photo_id,identifier) || !optional(item.analysis_photo_id,identifier)
      || !optional(item.job_id,identifier) || !optional(item.analysis_result_id,identifier)
      || !optional(item.captured_at,instant) || !optional(item.scene_version,identifier)
      || !optional(item.reason_code,value=>typeof value==="string")
      || !optional(item.reason_message,value=>typeof value==="string")
      || !(identifier(item.road_segment_id) || item.analysis_status==="failed" && item.road_segment_id===null))throw invalid();
    // 방향을 찾지 못한 CCTV는 도로도 null인 실패 항목 하나로 보고한다(09 §2.2).
    if(item.direction_id===null && item.road_segment_id!==null)throw invalid();
    if(item.analysis_status==="failed" && !item.reason_code)throw invalid();
    const key=JSON.stringify([item.camera_id,item.direction_id]);
    if(directions.has(key))throw invalid();
    directions.add(key);runs.add(item.client_run_id);
    if(item.photo_id && (!instant(item.captured_at) || !identifier(item.scene_version)))throw invalid();
    if(["succeeded","reused"].includes(item.analysis_status)
      && (!item.photo_id || !item.analysis_result_id || !identifier(item.road_segment_id)))throw invalid();
    if(item.analysis_status==="reused" && !item.analysis_photo_id)throw invalid();
    if(item.analysis_status==="succeeded" && item.analysis_photo_id!==null && item.analysis_photo_id!==item.photo_id)throw invalid();
  }
  const allCameras=session.cameraIds.every(id=>value.items.some(item=>item.camera_id===id));
  if(value.status==="completed" && (!allCameras || value.items.some(item=>!["succeeded","reused"].includes(item.analysis_status))))throw invalid();
  if(value.status==="partial" && (!value.items.some(item=>item.analysis_status==="failed")
    || !allCameras || value.items.some(item=>item.analysis_status==="pending")
    || !value.items.some(item=>["succeeded","reused"].includes(item.analysis_status))))throw invalid();
  // 전체 실패에는 성공·재사용·진행 중 결과를 섞지 않는다. 사진 등록 전 실패의 빈 목록은 허용한다.
  if(value.status==="failed" && value.items.some(item=>item.analysis_status!=="failed"))throw invalid();
}

export function validateObservedRound(resource,incident,reference){
  if(!resource || resource.capture_request_id!==reference.capture_request_id
    || resource.incident_id!==incident.incident_id || resource.context_id!==reference.context_id
    || resource.version<reference.version || !identifier(resource.config_id) || !identifier(resource.executor_tab_id)
    || !Array.isArray(resource.camera_ids) || !resource.camera_ids.every(identifier))throw invalid();
  const session={contextId:reference.context_id,cameraIds:resource.camera_ids};
  const round={id:reference.capture_request_id,version:reference.version,body:{
    incident_id:incident.incident_id,executor_tab_id:resource.executor_tab_id,scenario_id:incident.scenario_id,
    vehicle_profile_id:incident.vehicle_profile_id,config_id:resource.config_id,
    destination:{lon:incident.destination[0],lat:incident.destination[1]}}};
  validateResource(resource,session,round);
}

export function createDestinationCapture({request,getCctvs=()=>[],distance,createId=newBrowserId,
  schedule=setTimeout,cancel=clearTimeout,now=()=>Date.now(),onContext=()=>{},onRound=()=>{},onState=()=>{},pollMs=2000}={}){
  if(typeof request!=="function")throw new TypeError("촬영 요청 API가 필요합니다.");
  let active=null,destroyed=false,configKey=null;
  let state={status:"idle",contextId:null,cameraIds:[],requestId:null,version:null,resource:null,message:"도착지 촬영 대기"};
  const current=session=>!destroyed && active===session && !session.controller.signal.aborted;
  function publish(patch){state={...state,...patch};try {onState(clone(state));} catch { /* 표시 오류는 요청을 재전송하지 않는다. */ }}
  function clearTimers(session){
    if(session.tickTimer!==null)cancel(session.tickTimer);
    if(session.pollTimer!==null)cancel(session.pollTimer);
    session.tickTimer=session.pollTimer=null;
  }
  function fail(session,error){
    if(!current(session))return;
    session.blocked=true;clearTimers(session);
    publish({status:"error",message:error?.message || "촬영 요청을 확인하지 못했습니다. 다시 시도해 주세요.",
      error:{status:error?.status ?? null,code:error?.code ?? null}});
  }
  async function cancelRemote(session,round){
    if(!round.id || ["cancelled","expired"].includes(round.resource?.status))return;
    if(round.cancelling)return round.cancelling;
    round.cancelling=(async()=>{
      let version=round.version;
      for(let attempt=0;attempt<2;attempt++){
        const body={expected_version:version,status:"cancelled"};
        try {
          const signal=AbortSignal.timeout(HTTP_TIMEOUT_MS);
          const response=await request(`/capture-requests/${encodeURIComponent(round.id)}`,{
            method:"PUT",body,idempotencyKey:createId(),signal});
          signal.throwIfAborted();
          if(!response || response.capture_request_id!==round.id || response.context_id!==session.contextId
            || response.status!=="cancelled" || !Number.isSafeInteger(response.version) || response.version<version)throw invalid();
          return;
        } catch(error){
          if(error?.status!==409 || attempt===1)throw error;
          const signal=AbortSignal.timeout(HTTP_TIMEOUT_MS);
          const resource=await request(`/capture-requests/${encodeURIComponent(round.id)}`,{signal});
          signal.throwIfAborted();validateResource(resource,session,round);
          if(TERMINAL.has(resource.status))return;
          version=resource.version;
        }
      }
    })().catch(error=>{
      if(!destroyed)publish({cancellationError:error?.message || "이전 촬영 요청의 취소 접수를 확인하지 못했습니다."});
    });
    return round.cancelling;
  }
  function detach(){
    const previous=active;active=null;
    if(!previous)return Promise.resolve();
    clearTimers(previous);previous.controller.abort();onContext(null);
    return previous.round?.id ? cancelRemote(previous,previous.round) : Promise.resolve();
  }
  function tickPlan(session){
    if(!current(session) || session.blocked)return;
    session.tickTimer=schedule(()=>{
      session.tickTimer=null;
      if(!current(session) || session.blocked)return;
      do {session.nextTick+=CAPTURE_INTERVAL_MS;} while(session.nextTick<=now());
      if(!session.busy && (!session.round || TERMINAL.has(session.round.resource?.status)))void startRound(session);
      tickPlan(session);
    },Math.max(0,session.nextTick-now()));
  }
  function pollPlan(session,round){
    if(!current(session) || session.blocked || session.round!==round || TERMINAL.has(round.resource?.status))return;
    session.pollTimer=schedule(()=>{session.pollTimer=null;void operate(session,round);},pollMs);
  }
  async function submitRound(session,round){
    const signal=AbortSignal.any([session.controller.signal,AbortSignal.timeout(HTTP_TIMEOUT_MS)]);
    let response;
    try {
      response=await request("/capture-requests",{method:"POST",body:clone(round.body),idempotencyKey:round.key,signal});
    } catch(error){
      // 담당 PC를 새로고침한 동안 3D가 처리 중이면 그 신고의 회차만 이어 읽는다.
      const existing=error?.fields?.capture_request_id;
      if(!round.body.incident_id || error?.status!==409 || !identifier(existing))throw error;
      response=await request(`/capture-requests/${encodeURIComponent(existing)}`,{signal});
      if(!current(session))return;
      if(response?.incident_id!==round.body.incident_id || response.capture_request_id!==existing)throw error;
      validateResource(response,session,round);
      round.id=existing;round.version=response.version;round.resource=clone(response);
      publish({status:response.status,requestId:round.id,version:round.version,message:"이 신고의 촬영 회차에 다시 연결했습니다."});
      return;
    }
    if(!current(session)){
      if(identifier(response?.capture_request_id) && response.context_id===session.contextId
        && Number.isSafeInteger(response.version) && response.version>0){
        round.id=response.capture_request_id;round.version=response.version;void cancelRemote(session,round);
      }
      return;
    }
    signal.throwIfAborted();validateResource(response,session,round,{ack:true});
    round.id=response.capture_request_id;round.version=response.version;round.resource=clone(response);
    publish({status:response.status,requestId:round.id,version:round.version,message:"촬영 요청 접수됨"});
  }
  async function operate(session,round){
    if(!current(session) || session.busy)return;
    session.busy=true;
    try {
      if(!round.id)await submitRound(session,round);
      if(!current(session))return;
      const signal=AbortSignal.any([session.controller.signal,AbortSignal.timeout(HTTP_TIMEOUT_MS)]);
      const resource=await request(`/capture-requests/${encodeURIComponent(round.id)}`,{signal});
      if(!current(session))return;
      signal.throwIfAborted();validateResource(resource,session,round);
      round.version=resource.version;round.resource=clone(resource);
      await onRound(clone(resource),{contextId:session.contextId,signal:session.controller.signal});
      if(!current(session))return;
      publish({status:resource.status,requestId:round.id,version:round.version,resource:clone(resource),message:{pending:"촬영 대기",running:"촬영·분석 진행 중",
        completed:"이번 촬영 결과 확인 완료",partial:"일부 촬영·분석 실패",failed:"이번 촬영 실패",
        cancelled:"촬영 요청 취소됨",expired:"촬영 요청 만료됨"}[resource.status],error:null});
    } catch(error){fail(session,error);}
    finally {
      session.busy=false;
      if(current(session) && !session.blocked)pollPlan(session,round);
    }
  }
  function startRound(session){
    if(!current(session) || session.busy)return Promise.resolve();
    const config=session.config;
    const round={id:null,version:null,resource:null,key:createId(),cancelling:null,body:{context_id:session.contextId,
      ...(config.incidentId ? {incident_id:config.incidentId} : {}),
      executor_tab_id:config.executorTabId,scenario_id:config.scenarioId,destination:clone(config.destination),
      radius_m:CAPTURE_RADIUS_M,camera_ids:[...session.cameraIds],vehicle_profile_id:config.vehicleProfileId,config_id:config.configId}};
    session.round=round;
    publish({status:"submitting",requestId:null,version:null,resource:null,message:"촬영 대상을 보내는 중입니다.",error:null});
    return operate(session,round);
  }
  /* 상황 종료. 반복 타이머와 진행 중 조회를 멈추고 접수한 회차의 취소를 보내되,
     촬영 문맥(contextId)과 지금까지 받은 사진·도로 근거는 비우지 않는다(onContext(null)을 부르지 않는다).
     중단 뒤 도착하는 늦은 응답은 끊긴 controller 때문에 current()에서 걸러진다. */
  function hold(){
    const session=active;
    if(destroyed || !session || session.held)return Promise.resolve();
    session.held=true;clearTimers(session);session.controller.abort();
    const cancelling=session.round?.id ? cancelRemote(session,session.round) : Promise.resolve();
    publish({status:"held",message:"상황 종료 · 촬영 반복을 멈췄습니다. 마지막 사진을 유지합니다.",error:null});
    return cancelling;
  }
  /* 관제 재개. 같은 문맥·CCTV 목록으로 새 세션 객체를 만들어 이전 세션의 늦은 응답과 구분하고 한 회차를 새로 접수한다. */
  function release(previous){
    const session={config:previous.config,contextId:previous.contextId,cameraIds:[...previous.cameraIds],
      controller:new AbortController(),tickTimer:null,pollTimer:null,nextTick:now()+CAPTURE_INTERVAL_MS,
      busy:false,blocked:false,round:null,held:false};
    active=session;
    publish({status:"submitting",requestId:null,version:null,resource:null,message:"관제 재개 · 같은 도착지의 촬영을 다시 요청합니다.",error:null,cancellationError:null});
    tickPlan(session);return startRound(session);
  }
  function update(input){
    if(destroyed)return Promise.resolve();
    const config=configOf(input),key=JSON.stringify(config);
    if(configKey===key)return active?.held ? release(active) : Promise.resolve();
    configKey=key;void detach();
    let status="disabled",message="도착지 촬영이 꺼져 있습니다.",cameraIds=[];
    if(config.enabled && (config.mode!=="shared" || config.dataset!=="simulation"))message="가상 사진의 공통 API 모드에서만 촬영을 요청합니다.";
    else if(config.enabled){
      if(!coordinate(config.destination) || ![config.scenarioId,config.executorTabId,config.vehicleProfileId,config.configId].every(identifier)){
        status="unconfigured";message="도착지·시나리오·촬영 탭·분석 차량·설정을 확인해 주세요.";
      } else {
        try {cameraIds=selectDestinationCameras(getCctvs(),config.destination,distance);}
        catch(error){publish({status:"error",contextId:null,cameraIds:[],requestId:null,version:null,resource:null,message:error.message});return Promise.resolve();}
        status="empty";message="도착지 150m 안에 등록된 CCTV가 없습니다.";
      }
    }
    publish({status,contextId:null,cameraIds:[],requestId:null,version:null,resource:null,message,error:null,cancellationError:null});
    if(!cameraIds.length)return Promise.resolve();
    const contextId=config.incidentId ?? createId();
    if(!uuid(contextId)){publish({status:"error",message:"촬영 실행 ID를 만들지 못했습니다."});return Promise.resolve();}
    const session={config,contextId,cameraIds,controller:new AbortController(),tickTimer:null,pollTimer:null,
      nextTick:now()+CAPTURE_INTERVAL_MS,busy:false,blocked:false,round:null,held:false};
    active=session;
    publish({contextId,cameraIds:[...cameraIds]});
    onContext({contextId,config:clone(config),cameraIds:[...cameraIds]});
    tickPlan(session);return startRound(session);
  }
  function retry(){
    const session=active;
    if(!session || session.busy || !session.blocked || session.held)return Promise.resolve();
    session.blocked=false;session.nextTick=now()+CAPTURE_INTERVAL_MS;tickPlan(session);
    publish({status:"submitting",message:"같은 촬영 요청을 다시 확인합니다.",error:null});
    return session.round ? operate(session,session.round) : startRound(session);
  }
  function stop(){
    configKey=null;const cancelling=detach();
    publish({status:"idle",contextId:null,cameraIds:[],requestId:null,version:null,resource:null,message:"촬영 반복을 끝냈습니다.",error:null});
    return cancelling;
  }
  return {update,retry,stop,hold,getState:()=>clone(state),destroy(){if(destroyed)return;const cancelling=stop();destroyed=true;return cancelling;}};
}
