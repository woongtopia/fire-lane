import {newBrowserId,newIdempotencyKey} from "./api-client.js";

const validId=value=>typeof value==="string" && value.length>0 && value.length<=200 && !/[\s\\/?#\u0000-\u001f]/u.test(value);
export const validIncidentId=value=>typeof value==="string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
export const coordinates=value=>Array.isArray(value) && value.length===2 && value.every(Number.isFinite)
  && Math.abs(value[0])<=180 && Math.abs(value[1])<=90;
const scopeFields=["origin","destination","origin_road","destination_road","origin_complex_id","origin_apartment_id",
  "destination_complex_id","destination_apartment_id","vehicle_profile_id","scenario_id"];
export const sameDispatch=(a,b)=>a && b && scopeFields.every(key=>JSON.stringify(a[key] ?? null)===JSON.stringify(b[key] ?? null));

// 서버가 확인한 방향별 분석값을 표시한다. 결과 ID·폭이 없는 필드는 미확인으로 남긴다.
export function reviewTrafficText(resultId,color,width){
  const known=validId(resultId);
  const label=known && ({red:"통행 불가",yellow:"애매",green:"통행 가능"})[color] || "미확인";
  const measured=known && Number.isFinite(width) ? `${width.toFixed(2)} m` : "미확인";
  return `새 AI 판정 · ${label} · 차감 후 통행폭 ${measured}`;
}

export function dispatchDefinition({from,to,vehicle,dataset,scenarioId,registered=vehicle?.widthSource==="catalog"}){
  if(!coordinates(from?.c) || !coordinates(to?.c))return {error:"출발지와 신고 지점을 선택하세요."};
  if(!registered || !validId(vehicle?.id))return {error:"공용 서버에 등록된 기준 차량을 선택하세요."};
  if(dataset==="simulation" && !validId(scenarioId))return {error:"도착지 촬영 설정에서 시나리오를 선택하세요."};
  return {origin:from.c,destination:to.c,origin_name:from.name || null,destination_name:to.name || null,
    origin_road:from.roadC ?? null,destination_road:to.roadC ?? null,
    origin_complex_id:from.complexId ?? null,origin_apartment_id:from.apartmentId==null ? null : String(from.apartmentId),
    destination_complex_id:to.complexId ?? null,destination_apartment_id:to.apartmentId==null ? null : String(to.apartmentId),
    vehicle_profile_id:vehicle.id,scenario_id:dataset==="simulation" ? scenarioId : null};
}

function validRow(row,profile){
  return validId(row?.judgment_id) && validId(row.road_segment_id) && row.vehicle_profile_id===profile
    && validId(row.photo_id) && Number.isSafeInteger(row.photo_version) && row.photo_version>0
    && Number.isSafeInteger(row.version) && row.version>0 && ["active","needs_review","revoked"].includes(row.status)
    && ["passable","impassable"].includes(row.decision) && typeof row.reason==="string";
}

function validateFrameEvidence(snapshot){
  const observations=snapshot.direction_observations,roads=snapshot.confirmed_roads;
  if(observations===undefined && roads===undefined)return;
  const colors=new Set(["green","yellow","red"]);
  const directions=new Set(),confirmed=new Set();
  if(!Array.isArray(observations) || !Array.isArray(roads))
    throw new Error("출동의 CCTV 관측과 도로 확정 목록을 함께 확인할 수 없습니다.");
  for(const road of roads){
    if(!validId(road?.road_segment_id) || !colors.has(road.color) || confirmed.has(road.road_segment_id))
      throw new Error("출동 도로의 확정 판정이 올바르지 않습니다.");
    confirmed.add(road.road_segment_id);
  }
  for(const row of observations){
    const key=JSON.stringify([row?.camera_id,row?.direction_id,row?.road_segment_id]);
    const measured=colors.has(row?.ai_color) && validId(row?.analysis_result_id)
      && confirmed.has(row.road_segment_id);
    const failed=row?.ai_color===null && row.analysis_result_id===null && row.free_width_m===null;
    if(!validId(row?.camera_id) || !validId(row.direction_id) || !validId(row.road_segment_id)
      || !(measured || failed) || !validId(row.photo_id) || !Number.isSafeInteger(row.photo_version)
      || row.photo_version<1 || directions.has(key))throw new Error("출동 CCTV의 방향·사진 근거가 올바르지 않습니다.");
    directions.add(key);
  }
}

export function blockedIncidentRoads(snapshot){
  const blocked=new Set();
  for(const [id,color] of incidentRoadColors(snapshot))if(color==="red")blocked.add(id);
  for(const row of snapshot.judgments){
    if(row.vehicle_profile_id!==snapshot.vehicle_profile_id || row.status==="revoked")continue;
    if(row.decision==="impassable")blocked.add(row.road_segment_id);
    else blocked.delete(row.road_segment_id);
  }
  return [...blocked];
}

export function incidentRoadColors(snapshot){
  const colors=new Map((snapshot.confirmed_roads ?? []).map(row=>[row.road_segment_id,row.color]));
  for(const row of snapshot.direction_observations ?? []){
    if(row.ai_color===null && !colors.has(row.road_segment_id))colors.set(row.road_segment_id,"unknown");
  }
  return colors;
}

export function createSharedIncident({request,makeId=newBrowserId,makeKey=newIdempotencyKey}){
  let binding=null,snapshot=null,error="",online=false,revision=0,read=null,readController=null;
  const listeners=new Set(),keys=new Map();
  const emit=()=>{for(const listener of listeners)listener();};
  const path=()=>`/incidents/${binding.id}`;
  function state(){return {binding:binding && {id:binding.id,dataset:binding.dataset},snapshot,observer:binding?.observer ?? false,online,error};}
  function reset(){
    revision++;binding?.abort.abort();binding=null;snapshot=null;read=null;online=false;error="";keys.clear();emit();
  }
  function begin(id,dataset,definition,observer){
    reset();
    if(!validIncidentId(id) || !["real","simulation"].includes(dataset))throw new Error("신고 링크와 데이터셋을 확인하세요.");
    binding={id,dataset,definition,observer,abort:new AbortController()};emit();
  }
  function accept(value){
    if(value?.incident_id!==binding.id || value.dataset!==binding.dataset || !coordinates(value.origin)
      || !coordinates(value.destination) || [value.origin_road,value.destination_road].some(c=>c!=null && !coordinates(c))
      || !validId(value.vehicle_profile_id) || (binding.dataset==="real" ? value.scenario_id!=null : !validId(value.scenario_id))
      || binding.definition && !sameDispatch(value,binding.definition) || !Array.isArray(value.judgments))
      throw new Error("서버의 신고 위치·차량·시나리오를 확인할 수 없습니다.");
    validateFrameEvidence(value);
    const slot=row=>JSON.stringify([row.road_segment_id,row.vehicle_profile_id]);
    const roads=new Set();
    for(const row of value.judgments){
      if(!validId(row?.vehicle_profile_id) || !validRow(row,row.vehicle_profile_id) || roads.has(slot(row)))
        throw new Error("신고 판단 목록이 도로·차량·버전과 일치하지 않습니다.");
      roads.add(slot(row));
    }
    // 앞선 조회가 뒤늦게 도착해도 더 최근에 저장하거나 취소한 슬롯을 되살리지 않는다.
    const latest=new Map((snapshot?.judgments || []).map(row=>[slot(row),row]));
    for(const row of value.judgments){
      if((latest.get(slot(row))?.version ?? 0)<=row.version)latest.set(slot(row),row);
    }
    const next={...value,judgments:[...latest.values()]};
    const changed=!online || error || JSON.stringify(snapshot)!==JSON.stringify(next);
    online=true;error="";
    if(changed){snapshot=next;emit();}
    return snapshot;
  }
  function call(url,options={}){
    const signals=[binding.abort.signal,AbortSignal.timeout(15000)];
    if(options.signal)signals.push(options.signal);
    const signal=AbortSignal.any(signals);
    return request(url,{...options,signal});
  }
  function writeKey(url,body){
    const signature=JSON.stringify([url,body]);
    if(!keys.has(signature))keys.set(signature,makeKey());
    return {signature,idempotencyKey:keys.get(signature)};
  }
  function refresh(){
    if(!binding)return Promise.resolve(null);
    if(read)return read;
    const epoch=revision,controller=new AbortController();
    readController=controller;
    const current=()=>epoch===revision && !controller.signal.aborted;
    const url=path(),creating=binding.definition && !snapshot;
    const key=creating ? writeKey(url,binding.definition) : null;
    read=call(url,{...(creating ? {method:"PUT",body:binding.definition,idempotencyKey:key.idempotencyKey} : {}),signal:controller.signal})
      .then(result=>{if(!current())return null;const value=accept(result);if(key)keys.delete(key.signature);return value;})
      .catch(cause=>{if(!current())return null;online=false;error=cause.message;emit();throw cause;})
      .finally(()=>{if(readController===controller){read=null;readController=null;}});
    return read;
  }
  async function refreshForRound(round,signal){
    // 서버는 latest_capture와 도로별 확정색을 같은 SQL 문으로 조회한다.
    const matches=value=>value?.latest_capture?.capture_request_id===round.capture_request_id
      && value.latest_capture.context_id===round.context_id && Number.isSafeInteger(value.latest_capture.version)
      && value.latest_capture.version>=round.version
      && Array.isArray(value.confirmed_roads);
    function checkScope(){
      signal.throwIfAborted();
      if(binding?.dataset!=="simulation" || binding.id!==round.incident_id)
        throw new Error("촬영 회차와 현재 공용 신고가 다릅니다.");
    }
    checkScope();
    if(online && matches(snapshot))return snapshot;
    // 주기 조회가 이미 도는 중이면 함께 쓴다. 종료 전 버전이 돌아온 경우에만 새로 읽는다.
    if(read){
      await read.catch(()=>null);
      checkScope();
      if(online && matches(snapshot))return snapshot;
    }
    const updated=await refresh();
    checkScope();
    if(!matches(updated))throw new Error("이번 촬영 회차가 반영된 도로 확정 판정을 확인하지 못했습니다.");
    return updated;
  }
  async function mutate(roadId,url,body,verify){
    if(!binding || !snapshot || !online)throw new Error("공용 신고 연결을 다시 확인하세요.");
    const epoch=revision,key=writeKey(url,body);
    try{
      const row=await call(url,{method:"POST",body,idempotencyKey:key.idempotencyKey});
      if(epoch!==revision)throw new Error("신고가 변경되었습니다. 현재 신고에서 다시 확인하세요.");
      if(!validRow(row,snapshot.vehicle_profile_id) || row.road_segment_id!==roadId ||
        row.version!==body.expected_version+1 || !verify(row))throw new Error("서버의 도로 판단 응답을 확인할 수 없습니다.");
      accept({...snapshot,judgments:[row]});keys.delete(key.signature);
      return row;
    }catch(cause){
      if(epoch===revision && cause.status===409){
        keys.delete(key.signature);
        try{await refresh();}catch{/* 조회 실패는 연결 상태에 표시한다. */}
      }
      throw cause;
    }
  }
  const current=(roadId,vehicleId=snapshot?.vehicle_profile_id)=>online &&
    snapshot?.judgments.find(row=>row.road_segment_id===roadId && row.vehicle_profile_id===vehicleId) || null;
  return {state,reset,refresh,refreshForRound,current,
    cancelRefresh(){readController?.abort();readController=null;read=null;},
    async create(dataset,definition){begin(makeId(),dataset,definition,false);return refresh();},
    async open(id,dataset,{observer=true}={}){begin(id,dataset,null,observer);return refresh();},
    save(body){return mutate(body.road_segment_id,`${path()}/judgments`,body,row=>row.status==="active" &&
      row.decision===body.decision && row.photo_id===body.photo_id && row.photo_version===body.photo_version);},
    revoke(row){return mutate(row.road_segment_id,`${path()}/judgments/${encodeURIComponent(row.judgment_id)}/revocation`,
      {expected_version:row.version,reason:"관제자 결정 초기화"},updated=>updated.judgment_id===row.judgment_id && updated.status==="revoked");},
    subscribe(listener){listeners.add(listener);return ()=>listeners.delete(listener);}
  };
}
