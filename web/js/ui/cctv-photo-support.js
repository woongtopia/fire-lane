/* 검수한 공개 사진 연결을 기본 GIS와 데모에서 공유한다. 지도 부팅은 기다리지 않는다. */
import {S} from "../state.js";
import {createCctvPhotoViewer} from "./cctv-photos.js";
import {clipRoadsToCctvRadius} from "./cctv-road-coverage.js";
import {setCctvSignHighlight} from "../layers/signs.js";
import {setPhotoRoadHighlight,setNearbyCctvRoadHighlight} from "../layers/photo-road.js";

const CCTV_FOCUS_ZOOM = 17;
const validCoordinates = coordinates => Array.isArray(coordinates) && coordinates.length === 2 &&
  coordinates.every(Number.isFinite) && Math.abs(coordinates[0]) <= 180 && Math.abs(coordinates[1]) <= 90;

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

export function createCctvPhotoSupport({review=null,autoFocus=true,focusMode="photo",getNearbyRoads=null,analysis=false}={}){
  const controller = new AbortController();
  let viewer = null, map = null, destroyed = false;
  let highlightedSiteId = null, currentPhoto = null, nearbyRoadCoverage = null;
  let roadLinks = null, roadLoadFailed = false;
  let photoGroups = null, photoLoadFailed = false, scopedPhotos = false;
  const catalogListeners = new Set(), selectionListeners = new Set();
  function selectSite(siteId){
    if(highlightedSiteId === siteId) return;
    highlightedSiteId = siteId;
    for(const listener of [...selectionListeners]) listener(siteId);
  }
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
    const linked = road?.status === "ready";
    let nearby = null;
    if(!linked){
      if(nearbyRoadCoverage?.siteId === highlightedSiteId) nearby = nearbyRoadCoverage.collection;
      else if(highlightedSiteId && typeof getNearbyRoads === "function"){
        const source = S.DATA.cctv?.features?.find(feature =>
          feature.properties?.cctv_site_id === highlightedSiteId && feature.geometry?.type === "Point" &&
          validCoordinates(feature.geometry.coordinates));
        if(source){
          const roads = getNearbyRoads();
          nearby = clipRoadsToCctvRadius(roads?.features,source.geometry.coordinates,roads?.radiusM);
        }
      }
    }
    setPhotoRoadHighlight(map,linked ? road.roadId : null);
    setNearbyCctvRoadHighlight(map,nearby);
    viewer?.refreshRoadInfo();
  }

  function setNearbyRoadCoverage(coverage=null){
    if(destroyed) return;
    nearbyRoadCoverage = typeof coverage?.siteId === "string" && coverage.siteId &&
      coverage.collection?.type === "FeatureCollection" && Array.isArray(coverage.collection.features)
      ? coverage : null;
    // 경로에서 계산한 부분선만 전달받는다. 선택을 다시 통지하거나 위치를 재계산하지 않는다.
    syncPhotoRoad();
  }

  function clearHighlight(){
    if(highlightedSiteId){
      // 자동 이동을 끈 화면과 정합 검증의 사용자 이동은 중단하지 않는다.
      if(autoFocus && !S.orthoValidation) map?.stop?.();
      setCctvSignHighlight(map);
    }
    currentPhoto = null;
    nearbyRoadCoverage = null;
    setPhotoRoadHighlight(map);
    setNearbyCctvRoadHighlight(map);
    selectSite(null);
  }

  function focusSite(group,photo){
    // 지도에 읽은 실제 설치 좌표를 사진 목록보다 우선하고 사진 전환에도 같은 기준을 쓴다.
    const source = S.DATA.cctv?.features?.find(feature =>
      feature.properties?.cctv_site_id === group?.siteId && feature.geometry?.type === "Point" &&
      validCoordinates(feature.geometry.coordinates));
    const coordinates = source?.geometry.coordinates ?? group?.coordinates;
    if(destroyed || !map || !validCoordinates(coordinates)){
      clearHighlight();
      return;
    }
    setCctvSignHighlight(map,group.siteId);
    if(group.siteId !== highlightedSiteId) nearbyRoadCoverage = null;
    currentPhoto = photo;
    selectSite(group.siteId);
    syncPhotoRoad();
    // 자동 이동 해제·정합 검증 중에는 사진과 연결 도로만 갱신한다.
    if(!autoFocus || S.orthoValidation) return;
    // 사진의 설명과 도로 방향을 기준으로 정한 지도 관찰 방위(북 0°, 시계 방향).
    const bearing = photo?.viewBearingDeg;
    // 원본의 location 모드는 현재 방향·기울기를 유지한 채 설치 위치로만 이동한다.
    const orientation = focusMode === "photo" && Number.isFinite(bearing) && bearing >= 0 && bearing < 360 ? {bearing} : {};
    // 주변 블록과 경로를 함께 보여 주며, 이미 과확대한 상태에서도 같은 배율로 돌아간다.
    const zoom = Math.min(map.getMaxZoom(),Math.max(map.getMinZoom?.() ?? 0,CCTV_FOCUS_ZOOM));
    map.flyTo({...orientation,center:coordinates,zoom,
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
      viewer = createCctvPhotoViewer({groups,getPhotoRoad,review,analysis,onPhotoChange:focusSite,onClose:clearHighlight});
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
    else if(context.spec?.id === "m-cctv"){
      const siteId = context.properties?.cctv_site_id;
      const source = S.DATA.cctv?.features?.find(feature =>
        feature.properties?.cctv_site_id === siteId && feature.geometry?.type === "Point" &&
        validCoordinates(feature.geometry.coordinates));
      if(map && source){
        // 사진 없는 지도 선택도 같은 위치 이동·강조를 사용하고 시설 팝업은 유지한다.
        viewer?.close();
        if(focusMode === "location") focusSite({siteId,coordinates:source.geometry.coordinates},null);
        else {
          currentPhoto = null;
          setCctvSignHighlight(map,siteId);
          selectSite(siteId);
          syncPhotoRoad();
        }
        scopedPhotos = false;
      } else clearHighlight();
    }
    return opened;
  }

  function openSite(siteId,options){
    if(destroyed) return false;
    const opened = viewer?.open({spec:{id:"m-cctv"},properties:{cctv_site_id:siteId}},options) ?? false;
    if(opened) scopedPhotos = Array.isArray(options?.photoUrls);
    return opened;
  }

  function locateSite(siteId){
    if(destroyed || !map || typeof siteId !== "string" || !siteId) return false;
    const feature = S.DATA.cctv?.features?.find(feature => feature.properties?.cctv_site_id === siteId);
    if(feature?.geometry?.type !== "Point" || !validCoordinates(feature.geometry.coordinates)){
      clearHighlight();
      return false;
    }
    // 근접 시설 조회는 사진 연결을 뜻하지 않는다. 이전 사진은 닫고 실제 설치 위치를 선택한다.
    viewer?.close();
    focusSite({siteId,coordinates:feature.geometry.coordinates},null);
    scopedPhotos = true;
    return true;
  }

  function closeScopedPhotos(){
    if(!scopedPhotos){
      nearbyRoadCoverage = null;
      syncPhotoRoad();
      return;
    }
    scopedPhotos = false;
    viewer?.close();
    // 사진 없이 CCTV를 선택한 경우에도 경로 해제 시 강조와 자동 이동을 정리한다.
    if(highlightedSiteId) clearHighlight();
  }

  function closePhotosForOverview(){
    if(destroyed) return;
    // 열린 사진만 닫는다. 사진 없이 고른 CCTV의 선택·도로 강조는 유지한다.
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
    currentPhoto = null;
    nearbyRoadCoverage = null;
    map?.off("load",syncPhotoRoad);
    map?.off("remove",onMapRemove);
    map = null;
    // 선택 해제 구독자가 범위를 비워도 제거된 지도 스타일에 다시 접근하지 않는다.
    selectSite(null);
    destroy();
  }

  function destroy(){
    if(destroyed) return;
    destroyed = true;
    controller.abort();
    catalogListeners.clear();
    clearHighlight();
    selectionListeners.clear();
    viewer?.destroy();
    viewer = null;
    map?.off("remove",onMapRemove);
    map?.off("load",syncPhotoRoad);
    map = null;
  }

  return {onMarkerClick,attachToMap,destroy,ready,roadReady,getCatalog,openSite,locateSite,closeScopedPhotos,closePhotosForOverview,setNearbyRoadCoverage,
    movesMapOnSelection:autoFocus,
    getSelectedSiteId:() => highlightedSiteId,
    subscribeSelection(listener){
      if(destroyed) return () => {};
      selectionListeners.add(listener);
      return () => selectionListeners.delete(listener);
    },
    subscribeCatalog(listener){
      if(destroyed) return () => {};
      catalogListeners.add(listener);
      return () => catalogListeners.delete(listener);
    }};
}
