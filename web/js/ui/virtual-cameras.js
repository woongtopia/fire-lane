import {getDispatchScope,scopedIds} from "../layers/dispatch-scope.js";

const SOURCE="firelane-virtual-cameras",LAYER="firelane-virtual-camera-signs",STATIC_LAYER="m-cctv-sign";
const CAMERA_ID=/^virtual-cctv-[A-Za-z0-9_.-]{1,128}-[1-9][0-9]{0,5}$/;
const validScenario=id=>typeof id==="string" && id.length>0 && id.length<=255 && !/[\s\\/?#]/u.test(id) && id!=="." && id!=="..";
const inRange=(n,low,high)=>Number.isFinite(n) && n>=low && n<=high;

function parseCamera(row,scenarioId){
  if(!row || row.scenario_id!==scenarioId || typeof row.camera_id!=="string" || !CAMERA_ID.test(row.camera_id)
    || !Number.isSafeInteger(row.display_number) || !inRange(row.display_number,1,999999)
    || typeof row.display_name!=="string" || !row.display_name.trim()
    || !inRange(row.longitude,-180,180) || !inRange(row.latitude,-90,90)
    || !Number.isFinite(row.heading_deg) || row.heading_deg<0 || row.heading_deg>=360
    || !(row.road_segment_id===null || typeof row.road_segment_id==="string" && row.road_segment_id.trim() && row.road_segment_id.length<=255)
    || typeof row.created_at!=="string" || !Number.isFinite(Date.parse(row.created_at)))
    throw new Error("가상 CCTV의 시나리오·식별자·설치 정보가 서버 계약과 다릅니다.");
  const {camera_id,scenario_id,display_number,display_name,longitude,latitude,heading_deg,road_segment_id,created_at}=row;
  return Object.freeze({camera_id,scenario_id,display_number,display_name,longitude,latitude,heading_deg,road_segment_id,created_at});
}

function featuresOf(items){
  return items.map(camera=>({type:"Feature",id:camera.camera_id,geometry:{type:"Point",coordinates:[camera.longitude,camera.latitude]},
    properties:{camera_id:camera.camera_id,scenario_id:camera.scenario_id,display_name:camera.display_name,
      heading_deg:camera.heading_deg,road_segment_id:camera.road_segment_id}}));
}

export function createVirtualCameras({request,onChange=()=>{},onPick=()=>{},getStaticSiteIds=()=>[]}){
  let dataset=null,scenarioId=null,status="idle",error=null,items=[],features=[],byId=new Map();
  let map=null,source=null,ownsLayer=false,paintedFeatures=null,filterKey=null,syncing=false;
  let generation=0,controller=null,pending=null,destroyed=false;

  const getState=()=>({dataset,scenarioId,status,error,items:[...items]});
  function pick(event){
    const properties=event.features?.[0]?.properties;
    if(status!=="ready" || properties?.scenario_id!==scenarioId)return;
    const camera=byId.get(properties.camera_id);
    if(camera)onPick(camera);
  }
  function dropLayers(){
    if(ownsLayer)map?.off("click",LAYER,pick);
    if(ownsLayer && map?.getLayer(LAYER))map.removeLayer(LAYER);
    if(source && map?.getSource(SOURCE)===source)map.removeSource(SOURCE);
    source=null;ownsLayer=false;paintedFeatures=null;filterKey=null;
  }
  function syncMap(){
    if(!map || syncing)return;
    syncing=true;
    try{
      if(!features.length){dropLayers();return;}
      // GIS의 style.load 순서에서 기존 CCTV sprite를 등록한 뒤 같은 그림으로 설치점에 표시한다.
      if(!map.getLayer(STATIC_LAYER))return;
      if(!map.getSource(SOURCE)){
        map.addSource(SOURCE,{type:"geojson",data:{type:"FeatureCollection",features}});
        source=map.getSource(SOURCE);paintedFeatures=features;
      }
      if(map.getSource(SOURCE)!==source)return;
      if(paintedFeatures!==features){
        source.setData({type:"FeatureCollection",features});paintedFeatures=features;filterKey=null;
      }
      const icon=map.getLayoutProperty(STATIC_LAYER,"icon-image") || "sign-cctv";
      if(!map.getLayer(LAYER)){
        if(ownsLayer)map.off("click",LAYER,pick);
        map.addLayer({id:LAYER,source:SOURCE,type:"symbol",layout:{
          "icon-image":icon,"icon-size":map.getLayoutProperty(STATIC_LAYER,"icon-size") ?? 1,
          "icon-anchor":"bottom","icon-allow-overlap":true,"icon-ignore-placement":true,
          "text-field":["get","display_name"],"text-size":12,"text-anchor":"top","text-offset":[0,0.2],"text-optional":true},
          paint:{"text-color":"#fff","text-halo-color":"#26313d","text-halo-width":1.5}});
        ownsLayer=true;filterKey=null;map.on("click",LAYER,pick);
      }
      if(!ownsLayer)return;
      if(JSON.stringify(map.getLayoutProperty(LAYER,"icon-image"))!==JSON.stringify(icon))
        map.setLayoutProperty(LAYER,"icon-image",icon);
      const visibility=map.getLayoutProperty(STATIC_LAYER,"visibility") || "visible";
      if((map.getLayoutProperty(LAYER,"visibility") || "visible")!==visibility)map.setLayoutProperty(LAYER,"visibility",visibility);
      const scope=getDispatchScope();
      const key=scope ? JSON.stringify([scope.center,scope.radiusM]) : "all";
      if(key!==filterKey){
        const ids=scope ? scopedIds(features,scope.center,scope.radiusM,"camera_id") : null;
        filterKey=key;map.setFilter(LAYER,ids ? ["in",["get","camera_id"],["literal",ids]] : null);
      }
    }finally{syncing=false;}
  }
  function detach(removed=false){
    if(!map)return;
    map.off("styledata",syncMap);map.off("style.load",syncMap);map.off("remove",onRemove);
    if(removed && ownsLayer)map.off("click",LAYER,pick);
    if(!removed)dropLayers();
    map=null;source=null;ownsLayer=false;paintedFeatures=null;filterKey=null;
  }
  const onRemove=()=>{detach(true);destroy();};
  function attachToMap(next){
    if(destroyed || map===next)return;
    detach();map=next;
    if(!map)return;
    map.on("styledata",syncMap);map.on("style.load",syncMap);map.on("remove",onRemove);syncMap();
  }
  function cancel(){
    generation++;controller?.abort();controller=null;pending=null;
  }
  function publish(nextStatus,next=[],message=null){
    status=nextStatus;error=message;items=next;features=featuresOf(items);byId=new Map(items.map(camera=>[camera.camera_id,camera]));
    syncMap();onChange(getState());
  }
  async function readPages(id,signal){
    const found=new Map(),numbers=new Set(),cursors=new Set();
    let cursor=null;
    do{
      const options=cursor===null ? {signal} : {signal,query:{cursor}};
      const reply=await request(`/scenarios/${encodeURIComponent(id)}/virtual-cameras`,options);
      signal.throwIfAborted();
      if(!Array.isArray(reply?.items))throw new Error("가상 CCTV 목록 응답을 확인할 수 없습니다.");
      for(const row of reply.items){
        const camera=parseCamera(row,id);
        if(found.has(camera.camera_id) || numbers.has(camera.display_number))
          throw new Error("가상 CCTV의 식별자 또는 표시 번호가 다른 지점과 겹칩니다.");
        found.set(camera.camera_id,camera);numbers.add(camera.display_number);
      }
      cursor=reply.next_cursor;
      if(cursor!==null){
        if(typeof cursor!=="string" || !cursor.trim() || cursors.has(cursor) || !reply.items.length)
          throw new Error("가상 CCTV 목록의 다음 페이지를 확인할 수 없습니다.");
        cursors.add(cursor);
      }
    }while(cursor!==null);
    for(const id of getStaticSiteIds()){
      if(found.has(id))throw new Error("가상 CCTV 식별자가 기존 GIS 지점과 겹칩니다.");
    }
    return [...found.values()].sort((a,b)=>a.display_number-b.display_number);
  }
  function refresh(){
    if(destroyed || dataset!=="simulation" || !scenarioId)return Promise.resolve(getState());
    if(pending)return pending;
    if(!validScenario(scenarioId)){publish("error",[],"올바른 시나리오 ID를 입력하세요.");return Promise.resolve(getState());}
    const revision=generation,id=scenarioId;
    controller=new AbortController();
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(15000)]);
    const task=readPages(id,signal).then(next=>{
      if(!destroyed && generation===revision){
        if(status==="ready" && JSON.stringify(next)===JSON.stringify(items))onChange(getState());
        else publish("ready",next);
      }
      return getState();
    }).catch(cause=>{
      if(!destroyed && revision===generation)publish("error",[],cause.message || "가상 CCTV 목록을 불러오지 못했습니다.");
      return getState();
    }).finally(()=>{if(revision===generation){pending=null;controller=null;}});
    pending=task;
    if(status!=="ready" && status!=="loading")publish("loading");
    return task;
  }
  function setScope(value){
    if(destroyed)return Promise.resolve(getState());
    const nextDataset=value?.dataset ?? null;
    const nextId=nextDataset==="simulation" && typeof value.scenarioId==="string" ? value.scenarioId.trim() || null : null;
    if(dataset===nextDataset && scenarioId===nextId)return pending ?? Promise.resolve(getState());
    cancel();dataset=nextDataset;scenarioId=nextId;
    publish(nextId ? "loading" : "idle");
    return refresh();
  }
  function destroy(){
    if(destroyed)return;
    destroyed=true;cancel();detach();items=[];features=[];byId.clear();status="idle";dataset=null;scenarioId=null;error=null;
  }
  return {attachToMap,setScope,refresh,getState,syncDisplay:syncMap,destroy};
}
