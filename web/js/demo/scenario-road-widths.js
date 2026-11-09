import {hasCorrectedWidth} from "../road-assessment/measured-width.js";

const identifier=value=>typeof value==="string" && value.trim().length>0;
const PAGE_LIMIT=100; // 09 §4.1: 한 페이지·도로 ID 요청 최대 100개

// 전체 도로 조회와 시나리오별 조회가 동일한 도로·차량·게시값 검사를 거친다.
export async function readRoadStatuses(read,options,query,isCurrent){
  const roads=new Map(), seen=new Set();
  let cursor=null;
  do {
    const page=await read("/roads/status",{...options,query:{...query,limit:PAGE_LIMIT,cursor}});
    if(!isCurrent())return null;
    options.signal.throwIfAborted();
    if(!Array.isArray(page?.items))throw new Error("도로 상태 응답 오류");
    for(const status of page.items){
      const id=status?.road_segment_id;
      if(!identifier(id) || roads.has(id) || status.vehicle_profile_id!==query.vehicle_profile_id
          || !Number.isSafeInteger(status.version) || status.version<0
          || !["missing","current"].includes(status.observation_state))throw new Error("도로 상태 연결 오류");
      if(status.observation_state==="current" && (!identifier(status.analysis_result_id)
          || !["red","yellow","green"].includes(status.ai_color)
          || !Number.isFinite(status.raw_free_width_m) || status.raw_free_width_m<0
          || !Number.isFinite(status.free_width_m)))throw new Error("게시 분석 근거 오류");
      if(status.observation_state==="missing" && (status.analysis_result_id!==null || status.ai_color!==null
          || status.raw_free_width_m!==null || status.free_width_m!==null))throw new Error("미관측 도로의 분석값 오류");
      roads.set(id,{road_id:id,road_status:status,observations:[]});
    }
    cursor=page.next_cursor ?? null;
    if(cursor!==null && (!identifier(cursor) || seen.has(cursor) || seen.size>=100))throw new Error("도로 상태 다음 페이지 오류");
    seen.add(cursor);
  }while(cursor!==null);
  return roads;
}

async function scenarioPhotoRoads(read,options,selected,isCurrent){
  const roads=new Set(),roadsWithPhotos=new Set(),photos=new Set(),cursors=new Set();
  let cursor=null;
  do{
    const page=await read("/photos",{...options,query:{scenario_id:selected.scenarioId,limit:PAGE_LIMIT,cursor}});
    if(!isCurrent())return null;
    options.signal.throwIfAborted();
    if(!Array.isArray(page?.items))throw new Error("시나리오 사진 목록을 확인할 수 없습니다.");
    for(const photo of page.items){
      if(photo?.source_kind!=="simulation" || photo.scenario_id!==selected.scenarioId)
        throw new Error("다른 시나리오의 사진이 반환되었습니다.");
      if(selected.roads.has(photo.road_segment_id))roadsWithPhotos.add(photo.road_segment_id);
      if(!selected.cameras.has(photo.camera_id))continue;
      if(!identifier(photo.photo_id) || photos.has(photo.photo_id) || !identifier(photo.road_segment_id)
          || !Number.isSafeInteger(photo.version) || photo.version<1)throw new Error("가상 CCTV 사진의 도로·버전을 확인할 수 없습니다.");
      photos.add(photo.photo_id);
      if(photo.storage_status==="available"){
        roads.add(photo.road_segment_id);roadsWithPhotos.add(photo.road_segment_id);
      }
    }
    cursor=page.next_cursor ?? null;
    if(cursor!==null && (!page.items.length || !identifier(cursor) || cursors.has(cursor)))
      throw new Error("시나리오 사진의 다음 페이지를 확인할 수 없습니다.");
    cursors.add(cursor);
  }while(cursor!==null);
  return {roads,roadsWithPhotos};
}

// #421: 등록된 가상 카메라의 설치 도로나 사진 도로만 조회한다. /roads/status의 게시값은 같은
// 시나리오·차량·도로의 최신 결과이며, 어느 카메라 한 장의 분석인지 특정하지 않는다.
export function createScenarioRoadWidths({request,serverSession,getIdentity,getVehicleId,notify}){
  let scope=null,loading=null,snapshot=null,photoRoads=new Set(),photoIdentity=null;
  function cancel(){
    loading?.controller.abort();loading=null;snapshot=null;photoRoads.clear();photoIdentity=null;
  }
  async function refresh(){
    if(!scope)return;
    const identity=getIdentity(),vehicleId=getVehicleId();
    if(loading?.identity===identity && loading.vehicleId===vehicleId)return loading.promise;
    loading?.controller.abort();
    if(photoIdentity!==identity){photoRoads.clear();photoIdentity=identity;}
    if(snapshot?.identity!==identity || snapshot?.vehicleId!==vehicleId)snapshot=null;
    const controller=new AbortController(), run={controller,identity,vehicleId};
    const selected=scope, current=()=>loading===run && scope===selected
      && identity===getIdentity() && vehicleId===getVehicleId();
    loading=run;
    run.promise=(async()=>{
      try{
        if(!identity)throw new Error("시나리오의 공용 API 연결을 확인할 수 없습니다.");
        const options={serverSession,signal:AbortSignal.any([controller.signal,AbortSignal.timeout(15000)])};
        const catalog=await request("/catalog",options);
        if(!current())return;
        const vehicle=catalog?.vehicle_profiles?.find(v=>v.id===vehicleId);
        if(catalog?.dataset_id!=="simulation" || !Number.isFinite(vehicle?.input_width_m) || vehicle.input_width_m<=0)
          throw new Error("선택한 시나리오의 데이터셋·분석 차량을 확인할 수 없습니다.");
        const observed=await scenarioPhotoRoads(request,options,selected,current);
        if(!current())return;
        photoRoads=observed.roads;
        const roadIds=[...new Set([...selected.roads,...photoRoads])],roads=new Map();
        for(let i=0;i<roadIds.length;i+=PAGE_LIMIT){
          const ids=roadIds.slice(i,i+PAGE_LIMIT);
          const page=await readRoadStatuses(request,options,{scenario_id:selected.scenarioId,
            vehicle_profile_id:vehicleId,road_segment_id:ids},current);
          if(!current())return;
          for(const [id,road] of page){
            if(!ids.includes(id))throw new Error("선택한 가상 CCTV 도로와 다른 응답입니다.");
            roads.set(id,road);
          }
        }
        if(current())snapshot={identity,vehicleId,vehicle,roads,roadsWithPhotos:observed.roadsWithPhotos};
      }catch(error){
        if(current())snapshot={identity,vehicleId,error:error?.message || "시나리오 도로 상태 조회 실패"};
      }finally{
        if(loading===run){loading=null;notify();}
      }
    })();
    if(!snapshot)notify();
    return run.promise;
  }
  function setScope(value){
    if(value!==null && (!identifier(value?.scenarioId) || !Array.isArray(value.cameras)
        || value.cameras.some(c=>!c || c.scenario_id!==value.scenarioId || !identifier(c.camera_id)
          || (c.road_segment_id!==null && !identifier(c.road_segment_id))))){
      setScope(null);
      throw new TypeError("선택한 시나리오의 등록 카메라·도로가 필요합니다.");
    }
    const cameras=value?.cameras ?? [];
    const key=cameras.length ? JSON.stringify([value.scenarioId,cameras.map(c=>[c.camera_id,c.road_segment_id])
      .sort(([a],[b])=>a.localeCompare(b))]) : null;
    if(key!==(scope?.key ?? null)){
      cancel();
      scope=key ? {key,scenarioId:value.scenarioId,cameras:new Set(cameras.map(c=>c.camera_id)),
        roads:new Set(cameras.map(c=>c.road_segment_id).filter(Boolean))} : null;
      notify();
    }
    return refresh();
  }
  function get(roadId){
    if(!scope || !(scope.roads.has(roadId) || photoIdentity===getIdentity() && photoRoads.has(roadId)))return null;
    const data=snapshot?.identity===getIdentity() && snapshot?.vehicleId===getVehicleId() ? snapshot : null;
    const road=data?.roads?.get(roadId),status=road?.road_status,vehicle=data?.vehicle;
    let reason=data?.error ?? null;
    const installOnly=Boolean(data?.roadsWithPhotos && !data.roadsWithPhotos.has(roadId) && (!status || status.observation_state==="missing"));
    if(!reason && !data)reason="선택한 시나리오의 도로 상태를 확인하고 있습니다";
    else if(!reason && (!status || status.observation_state==="missing"))reason="선택한 시나리오에 확인된 게시 분석이 없습니다";
    else if(!reason && (!hasCorrectedWidth(status.raw_free_width_m,status.free_width_m)
        || (status.ai_color==="red")!==(status.free_width_m<vehicle.input_width_m)))
      reason="선택한 차량의 게시 측정 폭과 색이 일치하지 않습니다";
    return {source:"shared",dataset:"simulation",scenarioId:scope.scenarioId,statusVehicle:vehicle ?? null,
      connection:!data ? "connecting" : data.error ? "unavailable" : "online",
      running:false,pollExpired:false,snapshotCapturedAt:null,useGisWidth:installOnly,captureReason:reason,scenarioStatusVersion:status?.version ?? null,
      road:reason ? {road_id:roadId,observations:[],road_status:null,analysis_state:installOnly ? null : "unverified"} : road};
  }
  return {setScope,refresh,get,get scenarioId(){return scope?.scenarioId ?? null;},stop(){cancel();scope=null;}};
}
