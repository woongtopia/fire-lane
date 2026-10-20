/* 검수한 공개 사진 연결을 기본 GIS와 데모에서 공유한다. 지도 부팅은 기다리지 않는다. */
import {S} from "../state.js";
import {createCctvPhotoViewer} from "./cctv-photos.js";
import {setCctvSignHighlight} from "../layers/signs.js";
import {setPhotoRoadHighlight} from "../layers/photo-road.js";

// 사진창을 열어 둔 채 사이드 패널과 겹치지 않는 지도 영역에 설치 지점을 놓는다.
function visibleMapOffset(map){
  const box = map.getContainer?.().getBoundingClientRect();
  if(!box?.width || !box?.height) return [0,0];
  let regions = [{left:box.left+24,right:box.right-24,top:box.top+24,bottom:box.bottom-24}];
  for(const element of document.querySelectorAll("#panel,.cctv-photo-dialog[open],#compare-map-key")){
    const obstacle = element.getBoundingClientRect();
    if(!obstacle.width || !obstacle.height) continue;
    const cut = {left:obstacle.left-24,right:obstacle.right+24,top:obstacle.top-24,bottom:obstacle.bottom+24};
    regions = regions.flatMap(region => {
      if(cut.right <= region.left || cut.left >= region.right || cut.bottom <= region.top || cut.top >= region.bottom)
        return [region];
      return [
        {...region,right:Math.min(region.right,cut.left)},
        {...region,left:Math.max(region.left,cut.right)},
        {...region,bottom:Math.min(region.bottom,cut.top)},
        {...region,top:Math.max(region.top,cut.bottom)},
      ].filter(rect => rect.right > rect.left && rect.bottom > rect.top);
    });
  }
  const area = rect => (rect.right-rect.left)*(rect.bottom-rect.top);
  const target = regions.sort((a,b) => area(b)-area(a))[0];
  return target ? [(target.left+target.right-box.left-box.right)/2,
    (target.top+target.bottom-box.top-box.bottom)/2] : [0,0];
}

export function createCctvPhotoSupport({review=null}={}){
  const controller = new AbortController();
  let viewer = null, map = null, destroyed = false;
  let highlightedSiteId = null, currentPhoto = null;
  let roadLinks = null, roadLoadFailed = false;
  let photoGroups = null, photoLoadFailed = false, scopedPhotos = false;
  const catalogListeners = new Set();
  const notifyCatalog = () => { if(!destroyed) for(const listener of [...catalogListeners]) listener(); };
  function getCatalog(){
    return {status:photoLoadFailed || roadLoadFailed ? "error" : photoGroups && roadLinks ? "ready" : "loading",
      groups:photoGroups || [],roadLinks:roadLinks || new Map()};
  }

  function getPhotoRoad(photo){
    if(!photo) return null;
    if(roadLoadFailed) return {status:"error"};
    if(!roadLinks) return {status:"loading"};
    const roadId = roadLinks.get(photo.url);
    const road = roadId && S.DATA.segRaw?.find(feature => feature.properties?.seg_uid === roadId);
    if(!road || road.geometry?.type !== "LineString") return {status:"unavailable"};
    return {status:"ready",roadId,label:road.properties.road_name || "도로명 미제공",lengthM:road.properties.length_m};
  }

  function syncPhotoRoad(){
    const road = getPhotoRoad(currentPhoto);
    setPhotoRoadHighlight(map,road?.status === "ready" ? road.roadId : null);
    viewer?.refreshRoadInfo();
  }

  function clearHighlight(){
    if(highlightedSiteId){
      // 정합 검증 중 진행하는 이동은 사진 전환이나 닫기로 중단하지 않는다.
      if(!S.orthoValidation) map?.stop?.();
      setCctvSignHighlight(map);
    }
    highlightedSiteId = null;
    currentPhoto = null;
    setPhotoRoadHighlight(map);
  }

  function focusSite(group,photo){
    const coordinates = group?.coordinates;
    if(destroyed || !map || !Array.isArray(coordinates) || coordinates.length !== 2 ||
      !coordinates.every(Number.isFinite) || Math.abs(coordinates[0]) > 180 || Math.abs(coordinates[1]) > 90){
      clearHighlight();
      return;
    }
    setCctvSignHighlight(map,group.siteId);
    highlightedSiteId = group.siteId;
    currentPhoto = photo;
    syncPhotoRoad();
    // 사진·연결 도로는 갱신하되 정합 검증의 카메라와 숨김 상태를 유지한다.
    if(S.orthoValidation) return;
    // 사진의 설명과 도로 방향을 기준으로 정한 지도 관찰 방위(북 0°, 시계 방향).
    const bearing = photo?.viewBearingDeg;
    const orientation = Number.isFinite(bearing) && bearing >= 0 && bearing < 360 ? {bearing} : {};
    // 짧은 진입 골목도 CCTV 아이콘 아래에서 구별되도록 가까이 보여 준다.
    const road = getPhotoRoad(photo);
    const minimumZoom = Number.isFinite(road?.lengthM) && road.lengthM > 0 && road.lengthM < 40 ? 20 : 18;
    map.flyTo({...orientation,center:coordinates,zoom:Math.min(map.getMaxZoom(),Math.max(map.getZoom(),minimumZoom)),
      offset:visibleMapOffset(map),padding:0,duration:650});
  }

  const ready = (async () => {
    try {
      const response = await fetch("./demo-photo-sites.json",{signal:controller.signal});
      if(!response.ok) throw new Error(`사진 목록 HTTP ${response.status}`);
      const manifest = await response.json();
      const groups = manifest?.groups;
      if(!Array.isArray(groups) || groups.some(group =>
        !group || typeof group.siteId !== "string" || !group.siteId || !Array.isArray(group.photos) ||
        group.photos.some(photo => !photo || typeof photo !== "object" || Array.isArray(photo))))
        throw new Error("사진 목록 형식이 올바르지 않습니다.");
      if(destroyed) return;
      review?.setPhotos?.(groups);
      viewer = createCctvPhotoViewer({groups,getPhotoRoad,review,onPhotoChange:focusSite,onClose:clearHighlight});
      viewer.init();
      photoGroups = groups;
    } catch(error) {
      // 사진만 이용할 수 없는 상태다. 지도와 기존 시설 정보 팝업은 계속 제공한다.
      if(!destroyed){ photoLoadFailed = true; console.warn("CCTV 사진 목록을 읽지 못했습니다.",error); }
    }
    notifyCatalog();
  })();

  // 도로 연결 로딩은 사진 열기나 지도 부팅을 막지 않는다.
  const roadReady = (async () => {
    try {
      const response = await fetch("./demo-road-photos.json",{signal:controller.signal});
      if(!response.ok) throw new Error(`사진 도로 목록 HTTP ${response.status}`);
      const data = await response.json();
      if(data?.schema !== "firelane.demo-road-photos.v1" || !Array.isArray(data.associations) ||
        data.associations.some(link => !link || typeof link.photo_url !== "string" || !link.photo_url ||
          typeof link.road_id !== "string" || !link.road_id || link.mapping_status !== "candidate"))
        throw new Error("사진 도로 목록 형식이 올바르지 않습니다.");
      if(destroyed) return;
      roadLinks = new Map();
      for(const link of data.associations){
        // 한 사진에 서로 다른 도로 후보가 중복되면 임의로 하나를 선택하지 않는다.
        const previous = roadLinks.get(link.photo_url);
        roadLinks.set(link.photo_url,roadLinks.has(link.photo_url) && previous !== link.road_id
          ? null : link.road_id);
      }
      review?.setRoadLinks?.(data.associations);
    } catch(error) {
      if(destroyed) return;
      roadLoadFailed = true;
      console.warn("사진에 연결된 도로 정보를 읽지 못했습니다.",error);
    }
    // 늦은 응답은 현재 사진만 갱신한다. 카메라를 다시 이동시키지 않는다.
    syncPhotoRoad();
    notifyCatalog();
  })();

  function onMarkerClick(context){
    if(destroyed) return false;
    // 지도에서 출발·도착을 고르는 클릭은 시설·사진 팝업으로 가로채지 않는다.
    if(S.od?.picking) return true;
    if(context.spec?.id === "m-cctv" && highlightedSiteId &&
      context.properties?.cctv_site_id !== highlightedSiteId) clearHighlight();
    const opened = viewer?.open(context) ?? false;
    if(opened) scopedPhotos = false;
    return opened;
  }

  function openSite(siteId,options){
    if(destroyed) return false;
    const opened = viewer?.open({spec:{id:"m-cctv"},properties:{cctv_site_id:siteId}},options) ?? false;
    if(opened) scopedPhotos = Array.isArray(options?.photoUrls);
    return opened;
  }

  function closeScopedPhotos(){
    if(!scopedPhotos) return;
    scopedPhotos = false;
    viewer?.close();
  }

  function attachToMap(nextMap){
    if(destroyed || map === nextMap) return;
    clearHighlight();
    map?.off("remove",onMapRemove);
    map?.off("load",syncPhotoRoad);
    map = nextMap;
    map?.on("remove",onMapRemove);
    map?.on("load",syncPhotoRoad);
    syncPhotoRoad();
  }

  function onMapRemove(){
    // remove 사건에서는 이미 사라진 스타일에 원본 아이콘을 복원하지 않는다.
    highlightedSiteId = null;
    currentPhoto = null;
    map?.off("load",syncPhotoRoad);
    map?.off("remove",onMapRemove);
    map = null;
    destroy();
  }

  function destroy(){
    if(destroyed) return;
    destroyed = true;
    controller.abort();
    catalogListeners.clear();
    clearHighlight();
    viewer?.destroy();
    viewer = null;
    map?.off("remove",onMapRemove);
    map?.off("load",syncPhotoRoad);
    map = null;
  }

  return {onMarkerClick,attachToMap,destroy,ready,roadReady,getCatalog,openSite,closeScopedPhotos,
    subscribeCatalog(listener){
      if(destroyed) return () => {};
      catalogListeners.add(listener);
      return () => catalogListeners.delete(listener);
    }};
}
