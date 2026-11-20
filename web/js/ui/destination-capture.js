/* 도착지 한 곳의 촬영 요청을 관리한다. 촬영·AI 실행은 지정한 3D 탭과 공통 API가 맡는다. */
import {newBrowserId} from "../api-client.js";
import {evidenceRoadId} from "../apartment-candidates.js";
import {clipRoadsToCctvRadius} from "./cctv-road-coverage.js";
export const CAPTURE_RADIUS_M=150;
export const CAPTURE_INTERVAL_MS=15000;
export const DEFAULT_EXECUTOR_TAB_ID="tab-demo-1";
const HTTP_TIMEOUT_MS=15000;
// POST /capture-requests 도로 ID 목록의 상한. 한 번에 분석할 사진 장수와는 별개다.
const MAX_REQUEST_ROADS=200;
// #418의 기존 서버 BATCH_MAX_PHOTOS와 3D 자동 촬영 analysisConcurrency 기본값.
const CAPTURE_BATCH_PHOTOS=4;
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
const isSkippedItem=item=>item.analysis_status==="failed"
  && item.reason_code==="no_requested_road" && item.direction_id===null;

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

function roundRoads(session,selection){
  const {route,blockedRoadIds=[]}=selection ?? {};
  const {lon,lat}=session.config.destination;
  const nearby=route?.ok ? clipRoadsToCctvRadius(route.features,[lon,lat],CAPTURE_RADIUS_M).features : [];
  // 아파트 후보 내부 통로는 API 도로 대장에 없다. 정본 도로의 분할 조각은 부모 ID를 쓴다.
  const routeIds=new Set(nearby.filter(feature=>feature.properties.kind!=="apartment_candidate")
    .map(feature=>evidenceRoadId(route,feature.properties)).filter(identifier));
  const oldestFirst=(a,b)=>(session.roadRounds.get(a) ?? -1)-(session.roadRounds.get(b) ?? -1);
  const blocked=[...new Set(blockedRoadIds.filter(id=>identifier(id) && !routeIds.has(id)))].sort(oldestFirst);
  const overdue=blocked.length>0 && blocked[0]===session.deferredRoad;
  // 경로만으로 도로 ID 한도에 도달해도 다음 회차에는 미뤄 둔 차단 도로 한 곳을 넣을 수 있다.
  const routeLimit=MAX_REQUEST_ROADS-Number(overdue);
  let current=[...routeIds];
  if(current.length>routeLimit){
    const selected=new Set(current.slice().sort(oldestFirst).slice(0,routeLimit));
    current=current.filter(id=>selected.has(id));
  }
  session.deferredRoad=blocked[0] ?? null;
  if(!blocked.length || current.length===MAX_REQUEST_ROADS)return current;
  // 새 경로는 실제 방향 수를 알기 전 한 회차 먼저 찍는다.
  if(current.some(id=>!session.roadRounds.has(id)))return current;
  const known=current.every(id=>session.directionCounts.has(id));
  const photos=current.reduce((sum,id)=>sum+(session.directionCounts.get(id) ?? 0),0);
  let space=0;
  if(known)space=photos===0 ? CAPTURE_BATCH_PHOTOS : (CAPTURE_BATCH_PHOTOS-photos%CAPTURE_BATCH_PHOTOS)%CAPTURE_BATCH_PHOTOS;
  const cost=id=>session.directionCounts.get(id) ?? CAPTURE_BATCH_PHOTOS;
  const rechecks=[];
  if((overdue || !current.length) && cost(blocked[0])>space){
    // 같은 도로의 여러 방향은 한꺼번에 받아야 한다. 무기한 보류하지 않고 한 도로만 초과 허용한다.
    rechecks.push(blocked[0]);
  }else{
    for(const id of blocked){
      if(current.length+rechecks.length===MAX_REQUEST_ROADS)break;
      if(cost(id)>space)continue;
      rechecks.push(id);
      space-=cost(id);
    }
  }
  session.deferredRoad=blocked.find(id=>!rechecks.includes(id)) ?? null;
  return [...current,...rechecks];
}

function rememberDirectionCounts(session,resource){
  if(!["completed","partial","failed"].includes(resource.status) || !resource.road_segment_ids)return;
  const counts=new Map();
  const mappedCameras=new Set();
  let missingDirection=false;
  for(const item of resource.items){
    if(item.direction_id && item.road_segment_id){
      counts.set(item.road_segment_id,(counts.get(item.road_segment_id) ?? 0)+1);
      mappedCameras.add(item.camera_id);
    }else if(item.reason_code==="no_requested_road")mappedCameras.add(item.camera_id);
    else missingDirection=true;
  }
  // 매핑 오류나 수령 전 실패로 빠진 방향을 0장으로 추정하지 않는다.
  const complete=!missingDirection && session.cameraIds.every(id=>mappedCameras.has(id));
  for(const id of resource.road_segment_ids){
    if(complete)session.directionCounts.set(id,counts.get(id) ?? 0);
    else session.directionCounts.delete(id);
  }
}

/* 회차 항목을 CCTV 단위로 묶는다. 경로 도로를 찍는 방향이 없어 3D가 건너뛴 CCTV(`no_requested_road`)는
   실패와 따로 센다(#416 G8). #477 회차 응답 검사와 같은 세 조건으로 구분한다(09 §2.2). */
export function summarizeCameras(resource,cameraIds=resource?.camera_ids ?? []){
  const items=Array.isArray(resource?.items) ? resource.items : [];
  if(!items.length)return null;
  const rank={pending:0,skipped:1,checked:2,failed:3};
  const states=new Map(cameraIds.map(id=>[id,"pending"]));
  for(const item of items){
    const kind=["succeeded","reused"].includes(item.analysis_status) ? "checked"
      : item.analysis_status!=="failed" ? "pending"
      : isSkippedItem(item) ? "skipped" : "failed";
    if(rank[kind]>rank[states.get(item.camera_id) ?? "pending"])states.set(item.camera_id,kind);
  }
  const summary={total:states.size,checked:0,failed:0,skipped:0,pending:0};
  for(const kind of states.values())summary[kind]++;
  return summary;
}

const STATUS_MESSAGES={pending:"촬영 대기",running:"촬영·분석 진행 중",completed:"이번 촬영 결과 확인 완료",partial:"일부 촬영·분석 실패",
  failed:"이번 촬영 실패",cancelled:"촬영 요청 취소됨",expired:"촬영 요청 만료됨"};
/* 패널 상태 문구. 건너뛴 CCTV를 실패로 보이지 않게 하고 실제로 분석이 안 된 CCTV만 실패로 센다(#416 G8).
   항목이 아직 없는 회차(수령 전·사진 등록 전 실패)는 서버 상태 문구를 그대로 쓴다. */
export function describeRound(resource,cameraIds){
  const summary=summarizeCameras(resource,cameraIds);
  if(!summary || !["running","completed","partial","failed"].includes(resource.status))return STATUS_MESSAGES[resource.status];
  const scope=resource.road_segment_ids ? "경로 위 " : "CCTV ";
  const skipped=summary.skipped ? `경로 밖 ${summary.skipped}곳은 찍지 않음` : null;
  const parts=[];
  if(resource.status==="running")parts.push(`촬영·분석 진행 중 · ${resource.road_segment_ids ? "경로 위 " : ""}CCTV ${summary.total-summary.skipped}곳`);
  else{
    if(summary.failed)parts.push(summary.checked ? "일부 촬영·분석 실패" : "이번 촬영 실패");
    if(summary.checked)parts.push(`${scope}${summary.checked}곳 확인 완료`);
    if(summary.failed)parts.push(`${summary.failed}곳 촬영·분석 실패`);
    if(!summary.checked && !summary.failed && summary.skipped)parts.push("경로 위 도로를 찍는 CCTV 없음");
  }
  if(skipped)parts.push(skipped);
  return parts.join(" · ");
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
  const roads=value.road_segment_ids ?? null;
  if(roads!==null && (!Array.isArray(roads) || !roads.length || roads.length>MAX_REQUEST_ROADS
    || !roads.every(identifier) || new Set(roads).size!==roads.length))throw invalid();
  if((value.incident_id ?? null)!==(expected.incident_id ?? null)
    || value.executor_tab_id!==expected.executor_tab_id || value.scenario_id!==expected.scenario_id
    || value.vehicle_profile_id!==expected.vehicle_profile_id || value.config_id!==expected.config_id
    || value.radius_m!==CAPTURE_RADIUS_M || !coordinate(value.destination)
    || value.destination.lon!==expected.destination.lon || value.destination.lat!==expected.destination.lat
    || !Array.isArray(value.camera_ids) || new Set(value.camera_ids).size!==value.camera_ids.length
    || JSON.stringify([...value.camera_ids].sort())!==JSON.stringify(session.cameraIds)
    || JSON.stringify(roads)!==JSON.stringify(expected.road_segment_ids ?? null)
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
    if(roads && item.road_segment_id!==null && !roads.includes(item.road_segment_id))throw invalid();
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
  // 서버는 건너뜀을 뺀 대상으로 회차 상태를 정한다(09 §2.2, DECISIONS §446).
  const targets=value.items.filter(item=>!isSkippedItem(item));
  if(value.status==="completed" && (!allCameras || !targets.length
    || targets.some(item=>!["succeeded","reused"].includes(item.analysis_status))))throw invalid();
  // 배포 전에 성공+건너뜀을 partial로 저장한 회차도 계속 읽는다.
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
    vehicle_profile_id:incident.vehicle_profile_id,config_id:resource.config_id,road_segment_ids:resource.road_segment_ids,
    destination:{lon:incident.destination[0],lat:incident.destination[1]}}};
  validateResource(resource,session,round);
}

export function createDestinationCapture({request,getCctvs=()=>[],getCaptureRoads,refreshRoundRoute,distance,createId=newBrowserId,
  schedule=setTimeout,cancel=clearTimeout,now=()=>Date.now(),onContext=()=>{},onRound=()=>{},onState=()=>{},timing=null,pollMs=2000}={}){
  if(typeof request!=="function")throw new TypeError("촬영 요청 API가 필요합니다.");
  let active=null,destroyed=false,configKey=null;
  let state={status:"idle",contextId:null,cameraIds:[],requestId:null,version:null,resource:null,cameras:null,message:"도착지 촬영 대기"};
  const current=session=>!destroyed && active===session && !session.controller.signal.aborted;
  // 응답시간 계측(#462 G1)은 선택 사항이며 계측 오류가 촬영 반복을 멈추지 않는다.
  const mark=(name,...args)=>{try {timing?.[name]?.(...args);} catch { /* 계측만 건너뛴다. */ }};
  function publish(patch){
    state={...state,...patch};
    // 패널은 회차 항목이 있으면 CCTV별 집계를, 없으면 요청한 CCTV 수를 보인다.
    if("resource" in patch)state.cameras=state.resource ? summarizeCameras(state.resource,state.cameraIds) : null;
    try {onState(clone(state));return true;} catch {return false;} // 패널 오류로 촬영을 재전송하지 않는다.
  }
  // 화면에 표시하기 전에 그만둔 회차의 사유(#462 G2). 오류로 멈춘 채 버리면 GIS 표시 실패다.
  function leaveRound(session,outcome=session.blocked ? "failed" : "cancelled"){
    const round=session.round;
    if(!round)return;
    mark("abandoned",round.key,outcome);
    round.routeController?.abort();
    if(!round.id && !session.busy)mark("drop",round.key);
  }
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
    leaveRound(previous);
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
    mark("start",round.key);
    try {
      response=await request("/capture-requests",{method:"POST",body:clone(round.body),idempotencyKey:round.key,signal});
    } catch(error){
      // 담당 PC를 새로고침한 동안 3D가 처리 중이면 그 신고의 회차만 이어 읽는다.
      const existing=error?.fields?.capture_request_id;
      if(!round.body.incident_id || error?.status!==409 || !identifier(existing))throw error;
      response=await request(`/capture-requests/${encodeURIComponent(existing)}`,{signal});
      if(!current(session)){mark("drop",round.key);return;}
      if(response?.incident_id!==round.body.incident_id || response.capture_request_id!==existing)throw error;
      // 새로고침 직후의 경로가 달라도 이미 접수된 회차는 그때 확정한 촬영 목록으로 복원한다.
      const originalBody={...round.body,road_segment_ids:response.road_segment_ids ?? null};
      validateResource(response,session,{...round,body:originalBody});
      round.body=originalBody;
      round.id=existing;round.version=response.version;round.resource=clone(response);
      mark("accepted",round.key,existing,{restored:true});
      publish({status:response.status,requestId:round.id,version:round.version,message:"이 신고의 촬영 회차에 다시 연결했습니다."});
      return response; // 이 조회에서 이미 확인한 만료·취소도 그대로 반영한다.
    }
    if(!current(session)){
      if(identifier(response?.capture_request_id) && response.context_id===session.contextId
        && Number.isSafeInteger(response.version) && response.version>0){
        round.id=response.capture_request_id;round.version=response.version;
        mark("accepted",round.key,round.id);void cancelRemote(session,round);
      } else mark("drop",round.key);
      return;
    }
    signal.throwIfAborted();validateResource(response,session,round,{ack:true});
    round.id=response.capture_request_id;round.version=response.version;round.resource=clone(response);
    mark("accepted",round.key,round.id);
    publish({status:response.status,requestId:round.id,version:round.version,message:"촬영 요청 접수됨"});
  }
  // 신고의 확정 도로가 실제 경로에 표시되기까지는 다음 촬영과 독립적으로 기다린다.
  async function finishRoundRoute(round,resource){
    const controller=new AbortController();
    round.routeController=controller;
    try {
      await refreshRoundRoute(resource,{signal:controller.signal});
      if(!controller.signal.aborted)mark("roundRouteShown",round.key);
    } catch {
      if(!controller.signal.aborted)mark("abandoned",round.key,"failed");
    } finally {
      round.routeController=null;
    }
  }
  async function operate(session,round){
    if(!current(session) || session.busy)return;
    session.busy=true;
    try {
      const restored=round.id ? null : await submitRound(session,round);
      if(!current(session))return;
      const signal=AbortSignal.any([session.controller.signal,AbortSignal.timeout(HTTP_TIMEOUT_MS)]);
      const resource=restored ?? await request(`/capture-requests/${encodeURIComponent(round.id)}`,{signal});
      if(!current(session))return;
      signal.throwIfAborted();validateResource(resource,session,round);
      if(!round.counted && resource.road_segment_ids){
        session.roadRound++;
        for(const road of resource.road_segment_ids)session.roadRounds.set(road,session.roadRound);
        round.counted=true;
      }
      rememberDirectionCounts(session,resource);
      round.version=resource.version;round.resource=clone(resource);
      const missed=resource.status==="expired" || resource.status==="cancelled";
      // 서버가 확인한 미표시 사유는 이후 저장 사진·패널 갱신의 실패로 잃지 않는다.
      if(missed)mark("abandoned",round.key,resource.status);
      try {
        await onRound(clone(resource),{contextId:session.contextId,signal:session.controller.signal});
      } catch(error){
        // 종료 결과 목록의 반영 실패는 즉시 기록한다. 미종료 회차의 조회·반영은 재시도할 수 있다.
        if(TERMINAL.has(resource.status) && current(session))mark("abandoned",round.key,"failed");
        throw error;
      }
      if(!current(session))return;
      const rendered=publish({status:resource.status,requestId:round.id,version:round.version,resource:clone(resource),
        message:describeRound(resource,session.cameraIds),error:null});
      if(!missed && TERMINAL.has(resource.status) && current(session) && session.round===round){
        if(!rendered){mark("abandoned",round.key,"failed");return;}
        const awaitRoundRoute=Boolean(resource.incident_id && refreshRoundRoute);
        mark("resultsShown",round.key,{requestId:round.id,status:resource.status,...(awaitRoundRoute ? {awaitRoundRoute} : {})});
        if(awaitRoundRoute)void finishRoundRoute(round,resource);
      }
    } catch(error){
      // 그만둔 뒤 접수 여부를 알 수 없게 된 요청은 보고할 회차 번호가 없다.
      if(!current(session) && !round.id)mark("drop",round.key);
      fail(session,error);
    }
    finally {
      session.busy=false;
      if(current(session) && !session.blocked)pollPlan(session,round);
    }
  }
  function startRound(session){
    if(!current(session) || session.busy)return Promise.resolve();
    const config=session.config;
    let roads;
    if(getCaptureRoads){
      try{roads=roundRoads(session,getCaptureRoads({contextId:session.contextId,config}));}
      catch(error){fail(session,error);return Promise.resolve();}
      if(!roads.length){
        publish({status:"waiting_roads",message:"안내 경로 또는 다시 확인할 차단 도로를 기다립니다.",error:null});
        return Promise.resolve();
      }
    }
    const round={id:null,version:null,resource:null,key:createId(),cancelling:null,body:{context_id:session.contextId,
      ...(config.incidentId ? {incident_id:config.incidentId} : {}),
      ...(roads ? {road_segment_ids:roads} : {}),
      executor_tab_id:config.executorTabId,scenario_id:config.scenarioId,destination:clone(config.destination),
      radius_m:CAPTURE_RADIUS_M,camera_ids:[...session.cameraIds],vehicle_profile_id:config.vehicleProfileId,config_id:config.configId}};
    // 앞 회차의 경로 대기를 끝낸 뒤 새 회차의 패널 초기화 알림을 보낸다.
    leaveRound(session,"superseded");
    session.round=round;
    publish({status:"submitting",requestId:null,version:null,resource:null,message:"촬영 대상을 보내는 중입니다.",error:null});
    return operate(session,round);
  }
  /* 상황 종료. 반복 타이머와 진행 중 조회를 멈추고 접수한 회차의 취소를 보내되,
     촬영 문맥(contextId)과 지금까지 받은 사진·도로 근거는 비우지 않는다(onContext(null)을 부르지 않는다).
     중단 뒤 도착하는 늦은 응답은 끊긴 controller 때문에 current()에서 걸러진다. */
  function hold(input){
    if(destroyed)return Promise.resolve();
    // 호환성 확인 동안 같은 입력의 사진만 유지한다. 신고·설정이 바뀌면 새 촬영 없이 문맥을 해제한다.
    if(input!==undefined && configKey!==JSON.stringify(configOf(input)))return stop();
    const session=active;
    if(!session || session.held)return Promise.resolve();
    session.held=true;
    leaveRound(session);
    clearTimers(session);session.controller.abort();
    const cancelling=session.round?.id ? cancelRemote(session,session.round) : Promise.resolve();
    publish({status:"held",message:"상황 종료 · 촬영 반복을 멈췄습니다. 마지막 사진을 유지합니다.",error:null});
    return cancelling;
  }
  /* 관제 재개. 같은 문맥·CCTV 목록으로 새 세션 객체를 만들어 이전 세션의 늦은 응답과 구분하고 한 회차를 새로 접수한다. */
  function release(previous){
    const session={config:previous.config,contextId:previous.contextId,cameraIds:[...previous.cameraIds],
      roadRounds:previous.roadRounds,roadRound:previous.roadRound,directionCounts:previous.directionCounts,deferredRoad:previous.deferredRoad,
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
    const session={config,contextId,cameraIds,roadRounds:new Map(),roadRound:0,directionCounts:new Map(),deferredRoad:null,
      controller:new AbortController(),tickTimer:null,pollTimer:null,
      nextTick:now()+CAPTURE_INTERVAL_MS,busy:false,blocked:false,round:null,held:false};
    active=session;
    publish({contextId,cameraIds:[...cameraIds]});
    onContext({contextId,config:clone(config),cameraIds:[...cameraIds]});
    tickPlan(session);
    // 출발·도착 변경은 이전 근거를 해제한 직후 같은 호출 안에서 새 안내 경로를 계산한다.
    // 첫 요청도 그 계산이 끝난 경로를 읽어야 앞 신고의 도로를 보내지 않는다.
    return getCaptureRoads ? Promise.resolve().then(()=>startRound(session)) : startRound(session);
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
