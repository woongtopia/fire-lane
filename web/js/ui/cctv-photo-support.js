/* 검수한 공개 사진 연결을 기본 GIS와 데모에서 공유한다. 지도 부팅은 기다리지 않는다. */
import {S} from "../state.js";
import {createCctvPhotoViewer} from "./cctv-photos.js";
import {renderSharedPhotoEvidence} from "./photo-evidence.js";
import {clipRoadsToCctvRadius,clipRoadToCctvBearing} from "./cctv-road-coverage.js";
import {setCctvSignHighlight} from "../layers/signs.js";
import {distanceMeters,getDispatchScope} from "../layers/dispatch-scope.js";
import {setPhotoRoadHighlight,setNearbyCctvRoadHighlight} from "../layers/photo-road.js";
import {LIVE_VIEW_WAIT_MS} from "./live-view.js";

const CCTV_FOCUS_ZOOM = 17;
const photoListPending = "저장된 사진을 확인하고 있습니다.";
const liveViewMissing = "3D 화면을 아직 받지 못했습니다. 3D 탭이 열려 있는지 확인해 주세요.";
const validCoordinates = coordinates => Array.isArray(coordinates) && coordinates.length === 2 &&
  coordinates.every(Number.isFinite) && Math.abs(coordinates[0]) <= 180 && Math.abs(coordinates[1]) <= 90;

/* 지도에 칠할 촬영 방위(북 0°, 시계 방향). 등록 사진은 기록한 방위, 가상 촬영 사진은 방향 ID 끝의
   북·동·남·서(3D road-directions.js), 가상 CCTV는 설치 방위를 쓴다. 모르면 null이다. */
const DIRECTION_BEARINGS = {north:0,east:90,south:180,west:270};
function photoBearing(photo,virtualCamera){
  // 원본 참조는 파일 교체 뒤에도 유지된다. 방향 기록은 현재 파일의 해시가 같을 때만 재사용한다.
  if(Number.isFinite(photo?.viewBearingDeg) && photo.viewBearingDeg>=0 && photo.viewBearingDeg<360 &&
    (!photo.shared || /^[a-f0-9]{64}$/.test(photo.sha256 ?? "") && photo.sha256===photo.viewBearingSha256)) return photo.viewBearingDeg;
  const parts = typeof photo?.captureItem?.direction_id === "string" ? photo.captureItem.direction_id.split(":") : [];
  // 중복 방위의 :branch-a/b는 방위명만으로 두 가지를 구별할 수 없다(route-cctv-directions.js와 같은 기준).
  if(parts.length === 3 && Object.hasOwn(DIRECTION_BEARINGS,parts[2])) return DIRECTION_BEARINGS[parts[2]];
  return !photo && Number.isFinite(virtualCamera?.heading_deg) ? virtualCamera.heading_deg : null;
}

// 사진창을 열어 둔 채 사이드 패널과 겹치지 않는 지도 영역에 설치 지점을 놓는다.
function visibleMapOffset(map){
  const box = map.getContainer?.().getBoundingClientRect();
  if(!box?.width || !box?.height) return [0,0];
  let regions = [{left:box.left+24,right:box.right-24,top:box.top+24,bottom:box.bottom-24}];
  for(const element of document.querySelectorAll("#panel,.cctv-photo-dialog[open],.route-review-dialog[open],#compare-map-key")){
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

export function createCctvPhotoSupport({review=null,autoFocus=true,focusMode="photo",getNearbyRoads=null,getCctvIconUrl=()=>"",sharedApi=null,onAnalysisChange=()=>{},analysis=false,photoWindow=null,getPublishedResultId=()=>null,getCaptureCameraRoads=()=>[],getIncidentEvidence=()=>null,liveView=null,liveWaitMs=LIVE_VIEW_WAIT_MS}={}){
  const controller = new AbortController();
  let viewer = null, map = null, destroyed = false;
  let highlightedSiteId = null, currentPhoto = null, nearbyRoadCoverage = null;
  let roadLinks = null, roadLoadFailed = false;
  let photoGroups = null, photoLoadFailed = false, scopedPhotos = false;
  let basePhotoGroups=[],baseRoadLinks=null,basePhotosLoaded=false,sharedGeneration=0;
  let sharedDataset=sharedApi?.connection ? null : "real",sharedCatalogReady=false;
  let sharedCatalogStatus=sharedApi?.connection ? "loading" : null,refreshingShared=false;
  let reviewPhotosKey=null,reviewLinksKey=null;
  let captureScope=null,captureVersion=0,captureSnapshotKey=null,captureSelection=null,captureSitePhotos=false;
  let captureDirections=[],scopedPhotoFilter=null,lastCaptureDisplay=null;
  let missingCameraIds=new Set(),captureStatus=null;
  // 사진 목록에는 방향 ID가 없다. 같은 신고에서 실제 확인한 사진·버전의 방향만 기억한다.
  const directionPhotos=new Map();
  let virtualScenario=null,virtualGroup=null,virtualRequest=null;
  // 현재 사진과 별도로 팝업에서만 보여 주는 저장 사진(#345·#347).
  // live는 옆 3D 탭이 보내 준 그 CCTV의 지금 화면이다(#459). 받으면 저장 사진 대신 보이고, 저장·분석하지 않는다.
  let preview=null;
  const sharedPhotos=new Map(),extraSites=new Map(),sharedLoads=new Map(),loadedSites=new Set();
  const failedPhotoLists=new Map();
  // 전체 목록과 개별 지점 목록은 동시에 조회할 수 있다. 같은 지점은 더 나중에 시작한 성공 조회를 쓴다.
  let listRequestNumber=0,confirmedCatalogRequest=0;
  const confirmedSiteRequests=new Map();
  const sharedRevisions=new Map(),analysisSequences=new Map();
  const catalogListeners = new Set(), selectionListeners = new Set(), judgmentListeners = new Set();
  const reducedMotion = document.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)");
  /* reviewSites: 빨강으로 깜빡이는 지점 — 관제자 판단 뒤 사진 변화가 두 회차 이어지고 AI 판정이 불가·주의라 재확인을 요청한 곳.
     blockedSites: 그 밖에 불가·주의이거나 관제자가 불가로 판단한 지점 — 깜빡임 없이 빨강으로 둔다(#445, DECISIONS §407-5·§415). */
  let reviewSites=[],blockedSites=[];
  function paintCctv(siteId=highlightedSiteId){
    setCctvSignHighlight(map,siteId,reviewSites,{reducedMotion:reducedMotion?.matches===true,blockedSiteIds:blockedSites});
  }
  function roadNeedsReview(roadId){
    if(!roadId)return false;
    const state=review?.getRoadState?.(roadId);
    if(state?.record)return state.record.decision==="impassable";
    return ["shared","photo"].includes(state?.originalSource) && ["blocked","needs_cv"].includes(state.originalVerdict);
  }
  function getIncidentCctvStates(){
    const evidence=getIncidentEvidence();
    if(!evidence)return null;
    const states=new Map(),decided=new Set();
    for(const row of evidence.judgments){
      if(row.vehicle_profile_id!==evidence.vehicle_profile_id || row.status==="revoked")continue;
      decided.add(row.road_segment_id);
      if(row.status==="needs_review")states.set(row.camera_id,"recheck");
      else if(row.decision==="impassable" && !states.has(row.camera_id))states.set(row.camera_id,"blocked");
    }
    for(const row of evidence.direction_observations){
      if(!decided.has(row.road_segment_id) && !states.has(row.camera_id) && ["red","yellow"].includes(row.ai_color))
        states.set(row.camera_id,"blocked");
    }
    return states;
  }
  function alertPhotoRefs(snapshot,siteId){
    const judgments=snapshot.judgments.filter(row=>row.vehicle_profile_id===snapshot.vehicle_profile_id && row.status!=="revoked");
    const observations=snapshot.direction_observations.filter(row=>row.camera_id===siteId);
    const refs=[];
    for(const row of judgments.filter(row=>row.camera_id===siteId)){
      if(row.status==="needs_review"){
        const latest=observations.find(o=>o.direction_id===row.direction_id && o.road_segment_id===row.road_segment_id);
        refs.push(latest ?? {photo_id:row.review_photo_id,photo_version:row.review_photo_version,road_segment_id:row.road_segment_id});
      }else if(row.decision==="impassable")refs.push(row);
    }
    return refs.concat(observations.filter(row=>["red","yellow"].includes(row.ai_color)
      && !judgments.some(j=>j.road_segment_id===row.road_segment_id)));
  }
  function findAlertPhoto(refs,pictures){
    for(const ref of refs){
      const photo=pictures.find(p=>!p.example && p.roadId===ref.road_segment_id
        && p.photoId===ref.photo_id && p.version===ref.photo_version);
      if(photo)return photo;
    }
    return null;
  }
  function reviewSiteIds(scope){
    if(!scope || !review)return {changed:[],blocked:[]};
    const nearby=new Set(scope.ids["m-cctv"]),changed=new Set(),blocked=new Set(),checkedRoads=new Map();
    const states=getIncidentCctvStates();
    for(const camera of virtualScenario?.cameras ?? []){
      if(distanceMeters(scope.center,[camera.longitude,camera.latitude])<=scope.radiusM)nearby.add(camera.camera_id);
    }
    if(states){
      for(const [cameraId,state] of states){
        if(nearby.has(cameraId))(state==="recheck" ? changed : blocked).add(cameraId);
      }
      return {changed:[...changed].sort(),blocked:[...blocked].sort()};
    }
    const changedRoads=new Set(review.changedRoads?.() ?? []);
    function inspect(siteId,roadId){
      if(!nearby.has(siteId) || !roadId)return;
      if(changedRoads.has(roadId)){changed.add(siteId);return;}
      if(blocked.has(siteId))return;
      if(!checkedRoads.has(roadId))checkedRoads.set(roadId,roadNeedsReview(roadId));
      if(checkedRoads.get(roadId))blocked.add(siteId);
    }
    for(const camera of virtualScenario?.cameras ?? []){
      inspect(camera.camera_id,camera.road_segment_id);
    }
    for(const row of review.pendingRechecks?.() ?? []){
      // 재확인 조건(두 회차 연속 변화 + 불가·주의)은 서버와 judgment-frame-policy 가 정한다. 사진창 깜빡임과 같은 행을 쓴다.
      if(row.status==="needs_review" && row.direction_id && nearby.has(row.camera_id))changed.add(row.camera_id);
    }
    if(captureScope){
      for(const {siteId,roadId} of getCaptureCameraRoads(captureScope.contextId))inspect(siteId,roadId);
    } else if(sharedDataset==="real" && getCatalog().status==="ready"){
      for(const group of photoGroups ?? []){
        if(!nearby.has(group.siteId))continue;
        for(const photo of group.photos){
          if(!photo.example)inspect(group.siteId,getPhotoRoad(photo)?.roadId);
        }
      }
    }
    return {changed:[...changed].sort(),blocked:[...blocked].filter(id=>!changed.has(id)).sort()};
  }
  function syncReviewSigns(){
    if(!map || destroyed)return;
    const {changed,blocked}=reviewSiteIds(getDispatchScope());
    const same=(next,current)=>next.length===current.length && next.every((id,index)=>id===current[index]);
    if(same(changed,reviewSites) && same(blocked,blockedSites))return;
    reviewSites=changed;blockedSites=blocked;
    paintCctv();
  }
  const onMotionChange=()=>{if(reviewSites.length)paintCctv();};
  const unsubscribeJudgments = review?.subscribe?.(() => {
    if(destroyed)return;
    syncReviewSigns();
    for(const listener of [...judgmentListeners]) listener();
  });
  reducedMotion?.addEventListener("change",onMotionChange);
  let backAction=null; // 사진창 ← 버튼. 사진창이 아직 없으면 만들 때 넣는다.
  let cameraNavigation=null; // 사진창 ←/→ 키의 경로 CCTV 이동. 같은 방식으로 보관한다.
  function selectSite(siteId){
    if(highlightedSiteId === siteId) return;
    highlightedSiteId = siteId;
    for(const listener of [...selectionListeners]) listener(siteId);
  }
  const notifyCatalog = () => {
    if(destroyed)return;
    syncReviewSigns();
    for(const listener of [...catalogListeners])listener();
  };
  function previousCaptureDisplay(){
    return captureScope && lastCaptureDisplay && captureScope.contextId===lastCaptureDisplay.scope.contextId
      && captureScope.scenarioId===lastCaptureDisplay.scope.scenarioId
      && captureScope.requestId!==lastCaptureDisplay.scope.requestId
      && ![...sharedPhotos.values()].some(photos=>photos.length) ? lastCaptureDisplay : null;
  }
  function getCatalog(){
    const previous=previousCaptureDisplay();
    return {
      status:previous ? "ready" : sharedCatalogStatus || (
        sharedCatalogReady ? "ready"
          : photoLoadFailed || roadLoadFailed ? "error"
          : basePhotosLoaded && baseRoadLinks ? "ready"
          : "loading"
      ),
      groups:previous?.groups ?? photoGroups ?? [],
      roadLinks:previous?.roadLinks ?? roadLinks ?? new Map(),
      dataset:sharedDataset,
      captureScope:previous ? {...previous.scope} : captureScope ? {...captureScope} : null,
      captureDirections:(previous?.directions ?? captureDirections).map(direction=>({...direction})),
    };
  }

  function getPhotoRoad(photo){
    if(!photo) return null;
    if(photo.shared){
      const feature=S.DATA.segRaw?.find(item=>item.properties?.seg_uid===photo.roadId);
      return feature?.geometry?.type === "LineString" ? {status:"ready",roadId:photo.roadId,
        label:feature.properties.road_name || "도로명 미제공",lengthM:feature.properties.length_m} : {status:"unavailable"};
    }
    if(roadLoadFailed) return {status:"error"};
    if(!baseRoadLinks) return {status:"loading"};
    const roadId = roadLinks.get(photo.url);
    const road = roadId && S.DATA.segRaw?.find(feature => feature.properties?.seg_uid === roadId);
    if(!road || road.geometry?.type !== "LineString") return {status:"unavailable"};
    return {status:"ready",roadId,label:road.properties.road_name || "도로명 미제공",lengthM:road.properties.length_m};
  }

  // 배지는 현재 CCTV 사진에 연결된 도로의 요약이다. 경로 비용·원본 AI 판정은 변경하지 않는다.
  function getSiteJudgment(site){
    if(site?.virtualCamera)return {decision:null,reason:"가상 CCTV를 열어 이 시나리오에 저장된 사진을 확인하세요."};
    if(destroyed || !site?.photos?.length)
      return {decision:null,reason:"현재 CCTV 사진이 없어 판단을 보류합니다."};
    const roads = new Map(), pending = [];
    for(const photo of site.photos){
      if(photo.example){pending.push("예시 사진은 실제 통행 판단에 사용하지 않습니다.");continue;}
      const road = getPhotoRoad(photo);
      if(road?.status !== "ready"){
        pending.push("사진과 도로의 연결을 확인할 수 없습니다.");
        continue;
      }
      if(roads.has(road.roadId)) continue;
      const state = review?.getRoadState?.(road.roadId);
      const manual = state?.record?.decision;
      const ai = ["shared","photo"].includes(state?.originalSource);
      const decision = ["passable","impassable"].includes(manual) ? manual
        : ai && state.originalVerdict === "clear" ? "passable"
        : ai && state.originalVerdict === "blocked" ? "impassable" : null;
      const basis = manual ? "관제자 확인" : ai ? "AI 판단" : "유효한 AI 판단 없음";
      const detail = decision === "passable" ? "가능" : decision === "impassable" ? "불가"
        : ai && state.originalVerdict === "needs_cv" ? "통과 여유 주의 · 사람 확인 필요" : "판단 보류";
      roads.set(road.roadId,{decision,reason:`${road.label} · ${basis} · ${detail}`});
    }
    const judgments = [...roads.values()];
    // 일부 사진의 근거가 없어도 다른 연결 도로의 유효한 불가 판단을 숨기지 않는다.
    const blocked = judgments.find(item => item.decision === "impassable");
    if(blocked) return {decision:"impassable",reason:`현재 연결 도로에 통행 불가가 있습니다. ${blocked.reason}`};
    const held = judgments.find(item => item.decision === null);
    if(pending.length || held || !judgments.length)
      return {decision:null,reason:pending[0] || held?.reason || "유효한 통행 판단이 없습니다."};
    return {decision:"passable",reason:`현재 사진에 연결된 도로 ${judgments.length}곳이 모두 가능입니다. ${judgments.map(item=>item.reason).join(" / ")}`};
  }

  function syncPhotoRoad(){
    const road = getPhotoRoad(currentPhoto);
    const virtualCamera=viewer?.getSelection().group?.virtualCamera;
    const cameraRoad=!currentPhoto && virtualCamera ? S.DATA.segRaw?.find(feature=>
      feature.properties?.seg_uid===virtualCamera.road_segment_id && feature.geometry?.type==="LineString") : null;
    const linkedRoad=road?.status==="ready" ? road.roadId : cameraRoad?.properties.seg_uid;
    let nearby = null;
    if(!linkedRoad && !virtualCamera){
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
    /* 같은 도로를 양쪽으로 찍는 CCTV는 고른 사진의 촬영 방향 쪽만 칠한다(2026-11-23 사용자 요청).
       방향이나 설치 좌표를 모르거나 그 방향에 도로가 없으면 종전처럼 연결 도로 전체를 칠한다. */
    let directed = null;
    if(linkedRoad){
      const siteId = currentPhoto?.siteId ?? highlightedSiteId;
      const origin = virtualCamera ? [virtualCamera.longitude,virtualCamera.latitude]
        : S.DATA.cctv?.features?.find(feature => feature.properties?.cctv_site_id === siteId &&
          feature.geometry?.type === "Point")?.geometry.coordinates;
      const part = clipRoadToCctvBearing(S.DATA.segRaw?.find(feature => feature.properties?.seg_uid === linkedRoad),
        origin,photoBearing(currentPhoto,virtualCamera));
      if(part.features.length) directed = part;
    }
    setPhotoRoadHighlight(map,directed ? null : linkedRoad ?? null);
    setNearbyCctvRoadHighlight(map,directed ?? nearby);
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

  function clearHighlight(closedGroup){
    if(closedGroup?.virtualCamera && closedGroup.virtualCamera.camera_id===virtualGroup?.siteId){
      virtualRequest?.abort();virtualRequest=null;virtualGroup=null;
    }
    if(highlightedSiteId){
      // 자동 이동을 끈 화면과 정합 검증의 사용자 이동은 중단하지 않는다.
      if(autoFocus && !S.orthoValidation) map?.stop?.();
      paintCctv(null);
    }
    currentPhoto = null;
    clearPreview();
    captureSelection = null;
    captureSitePhotos = false;
    scopedPhotoFilter = null;
    nearbyRoadCoverage = null;
    setPhotoRoadHighlight(map);
    setNearbyCctvRoadHighlight(map);
    selectSite(null);
  }

  function focusSite(group,photo){
    if(captureScope && !group?.virtualCamera){
      if(photo?.captureItem)captureSelection={siteId:group.siteId,roadId:photo.roadId,directionId:photo.captureItem.direction_id};
      else if(captureSelection?.siteId!==group?.siteId)captureSelection={siteId:group?.siteId,roadId:null,directionId:null};
    }
    // 지도에 읽은 실제 설치 좌표를 사진 목록보다 우선하고 사진 전환에도 같은 기준을 쓴다.
    const source = group?.virtualCamera ? null : S.DATA.cctv?.features?.find(feature =>
      feature.properties?.cctv_site_id === group?.siteId && feature.geometry?.type === "Point" &&
      validCoordinates(feature.geometry.coordinates));
    const coordinates = source?.geometry.coordinates ?? group?.coordinates;
    if(destroyed || !map || !validCoordinates(coordinates)){
      clearHighlight();
      return;
    }
    paintCctv(group.siteId);
    if(group.siteId !== highlightedSiteId) nearbyRoadCoverage = null;
    currentPhoto = photo;
    selectSite(group.siteId);
    syncPhotoRoad();
    if(sharedApi && !group.virtualCamera){
      if(captureScope){
        managementMessage(waitingMessage(group.siteId),group.siteId);
        void loadPreview(group.siteId);
      }else void loadSharedSite(group.siteId);
    }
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

  function siteGroup(siteId){
    // 3D가 만든 가상 카메라는 선택 시나리오의 등록 목록을 통해서만 연다.
    if(typeof siteId==="string" && siteId.startsWith("virtual-cctv-"))return null;
    const known=basePhotoGroups.find(group=>group.siteId===siteId);
    if(known)return known;
    const feature=S.DATA.cctv?.features?.find(item=>item.properties?.cctv_site_id===siteId);
    if(feature?.geometry?.type!=="Point" || !validCoordinates(feature.geometry.coordinates))return null;
    return {siteId,label:feature.properties.소재지도로명주소 || "CCTV 설치 지점",
      address:feature.properties.소재지도로명주소 || "",coordinates:feature.geometry.coordinates,photos:[]};
  }

  /* 경로 밖 CCTV: 이번 회차의 촬영 방향이 정해졌는데 그 안에 없는 CCTV다(#345).
     방향을 아직 모르는 회차 시작 직후에는 경로 위 CCTV일 수 있으므로 경로 밖으로 보지 않는다. */
  function isOffRoute(siteId){
    return Boolean(captureScope && siteId && captureDirections.length
      && !captureDirections.some(direction=>direction.camera_id===siteId));
  }
  function previewKind(siteId){
    if(!captureScope || reviewSites.includes(siteId) || blockedSites.includes(siteId))return null;
    if(isOffRoute(siteId))return "offRoute";
    return captureScope.scenarioId && missingCameraIds.has(siteId) ? "missedCapture" : null;
  }
  function waitingMessage(siteId){
    if(previousCaptureDisplay()?.groups.some(group=>group.siteId===siteId && group.photos.length))
      return captureStatus==="expired" ? "촬영 요청이 만료되어 새 사진을 받지 못했습니다. 이전 회차의 마지막 사진을 표시합니다."
        : "이번 회차의 새 사진을 아직 받지 못해 이전 회차의 마지막 사진을 표시합니다.";
    if(missingCameraIds.has(siteId) && !isOffRoute(siteId))return captureStatus==="expired"
      ? "촬영 요청이 만료되어 새 사진을 받지 못했습니다."
      : "이번 촬영의 새 사진을 아직 받지 못했습니다.";
    if(isOffRoute(siteId))return preview?.siteId===siteId && preview.live?.message || "";
    return viewer?.getSelection().photo ? "" : "이번 촬영의 사진을 기다리고 있습니다.";
  }
  function clearPreview(){
    if(!preview)return;
    preview.request?.abort();clearTimeout(preview.live?.timer);
    for(const photo of preview.live?.photos ?? [])URL.revokeObjectURL(photo.url);
    preview=null;
  }
  function matchesSavedDirection(photo){
    const directionId=captureSelection?.siteId===photo.siteId ? captureSelection.directionId : null;
    const filter=scopedPhotoFilter?.siteId===photo.siteId ? scopedPhotoFilter : null;
    if(!directionId && !filter)return true;
    const verified=directionId ? directionPhotos.get(JSON.stringify([photo.siteId,directionId]))
      : [...directionPhotos.values()].find(record=>record.photoId===photo.photoId);
    const snapshot=getIncidentEvidence();
    const observed=snapshot?.scenario_id===photo.scenarioId && snapshot.direction_observations?.find(row=>
      row.camera_id===photo.siteId && row.road_segment_id===photo.roadId && row.photo_id===photo.photoId && row.photo_version===photo.version);
    const item=verified?.photoId===photo.photoId && verified.version===photo.version && verified.siteId===photo.siteId && verified.roadId===photo.roadId
      ? verified.captureItem : observed;
    return Boolean(item && (!directionId || item.direction_id===directionId) &&
      (!filter || filter.matchesSaved?.(photo,item)));
  }
  function previewGroup(){
    if(!preview)return null;
    if(previewKind(preview.siteId)!==preview.kind){clearPreview();return null;}
    const group=siteGroup(preview.siteId);
    const live=preview.live?.photos.length ? preview.live.photos : null;
    const latest=preview.photos.find(photo=>preview.kind==="offRoute" || matchesSavedDirection(photo));
    return group && {...group,[preview.kind]:true,photos:live ?? (latest ? [latest] : []),
      emptyMessage:preview.live?.message || preview.message};
  }
  /* 3D 탭에 이 CCTV의 지금 화면을 요청한다(#459, CONNECT §5.4). 서버를 거치지 않고 저장·분석도 하지 않는다.
     화면을 이미 받았거나 응답을 기다리는 중이면 다시 보내지 않는다. 받지 못한 채 다시 열면 한 번 더 보낸다. */
  function requestLive(entry){
    const live=entry.live;
    if(!live || live.photos.length || live.timer)return;
    if(!liveView.watch({scenarioId:live.scenarioId,cameraId:entry.siteId}))return;
    live.timer=setTimeout(()=>{
      live.timer=null;
      if(destroyed || preview!==entry || live.photos.length || live.message===liveViewMissing)return;
      live.message=liveViewMissing;rebuildShared();managementMessage(live.message,entry.siteId);
    },liveWaitMs);
  }
  /* 3D가 보낸 화면은 지금 열어 둔 경로 밖 CCTV·회차의 시나리오와 같을 때만 쓴다.
     창을 닫았거나 시나리오·데이터셋을 바꾼 뒤의 늦은 응답은 preview가 비어 있어 버린다. */
  const unsubscribeLive=liveView?.subscribe?.(frame=>{
    const entry=preview,live=entry?.live;
    if(destroyed || !live || frame.cameraId!==entry.siteId || frame.scenarioId!==live.scenarioId
      || captureScope?.scenarioId!==live.scenarioId || !isOffRoute(entry.siteId))return;
    clearTimeout(live.timer);live.timer=null;
    const previous=live.photos;
    // 방향마다 같은 photoId를 써서 화면이 바뀌어도 보던 방향을 유지한다.
    live.photos=frame.frames.map(item=>({live:true,siteId:entry.siteId,photoId:`live:${item.directionId}`,
      url:URL.createObjectURL(item.image),label:`방향 ${item.directionId}`,capturedTimestamp:item.capturedAt,capturedAt:item.capturedAt}));
    live.message=frame.message ?? "";
    rebuildShared();managementMessage(live.message,entry.siteId);
    for(const photo of previous)URL.revokeObjectURL(photo.url);
  });
  /* 같은 CCTV ID(와 회차의 시나리오)로만 조회해 촬영 시각이 가장 늦은 한 장을 고른다.
     다른 CCTV·다른 시나리오 사진이 섞인 응답은 sharedApi.list가 거절한다. 분석은 요청하지 않는다. */
  async function loadPreview(siteId){
    // 재확인·불가로 표시한 CCTV는 신고의 근거 사진과 판단을 보여야 하므로 최신 사진으로 바꾸지 않는다.
    const kind=previewKind(siteId);
    if(destroyed || !sharedApi?.list || !kind
      || previousCaptureDisplay()?.groups.some(group=>group.siteId===siteId && group.photos.length))return;
    const previous=preview?.siteId===siteId && preview.kind===kind ? preview : null;
    if(previous && (kind==="offRoute" || previous.requestId===captureScope.requestId && previous.expired===(captureStatus==="expired"))){
      requestLive(previous);return;
    }
    clearPreview();
    const scenarioId=captureScope.scenarioId,request=new AbortController();
    const entry={siteId,kind,request,requestId:captureScope.requestId,expired:captureStatus==="expired",
      photos:previous?.photos ?? [],message:"이 CCTV의 저장 사진을 확인하고 있습니다.",
      // 3D 지금 화면은 simulation 회차에 시나리오가 있고 탭 사이 통로를 쓸 수 있을 때만 요청한다.
      live:kind==="offRoute" && liveView?.available && scenarioId ? {scenarioId,photos:[],message:"",timer:null} : null};
    preview=entry;requestLive(entry);rebuildShared();
    // 경로 위 CCTV에 쓰던 '이번 촬영의 사진 대기' 문구를 경로 밖 CCTV에 남기지 않는다.
    managementMessage(waitingMessage(siteId),siteId);
    try{
      const photos=await sharedApi.list(siteId,{scenarioId,signal:request.signal});
      if(destroyed || preview!==entry)return;
      const time=photo=>Date.parse(photo.capturedTimestamp) || 0;
      entry.photos=photos.filter(photo=>photo?.shared && !photo.example && photo.siteId===siteId && photo.dataset==="simulation"
        && (!scenarioId || photo.scenarioId===scenarioId && photo.sourceKind==="simulation"))
        .sort((a,b)=>time(b)-time(a));
      entry.message=kind==="offRoute" ? "가상 사진 없음" : "이 CCTV에서 표시할 수 있는 저장 사진이 없습니다.";
    }catch(error){
      if(destroyed || preview!==entry || error?.name==="AbortError")return;
      entry.photos=[];
      entry.message=`이 CCTV의 최신 사진을 불러오지 못했습니다. ${sharedError(error)}`;
    }
    entry.request=null;rebuildShared();
  }

  function rebuildShared({recheckEvidence=false,...options}={}){
    if(destroyed)return;
    const groups=new Map(basePhotoGroups.map(group=>[group.siteId,{...group,photos:sharedDataset==="real" ? [...group.photos] : []}]));
    for(const [siteId,group] of extraSites)if(!groups.has(siteId))groups.set(siteId,{...group,photos:[]});
    // 회차가 바뀌어도 열린 CCTV는 유지하고, 회차 목록에는 이번 사진만 넣는다.
    if(captureScope && captureSelection?.siteId && !groups.has(captureSelection.siteId)){
      const group=siteGroup(captureSelection.siteId);
      if(group)groups.set(group.siteId,{...group,photos:[]});
    }
    for(const [siteId,photos] of sharedPhotos){
      const group=groups.get(siteId) || siteGroup(siteId);
      if(group){
        const remaining=new Map(photos.map(photo=>[photo.photoId,photo]));
        const replacements=new Map(photos.filter(photo=>photo.sourcePhotoRef).map(photo=>[photo.sourcePhotoRef,photo]));
        const merged=(groups.get(siteId)?.photos || []).map(photo=>{
          const replacement=replacements.get(photo.url.replace(/^\.\//,""));
          if(!replacement)return photo;
          remaining.delete(replacement.photoId);
          const mergedPhoto={...photo,...replacement};
          if(photo.demoRecordedOn && (!photo.viewBearingSha256 || replacement.sha256 !== photo.viewBearingSha256))
            delete mergedPhoto.demoRecordedOn;
          return mergedPhoto;
        });
        groups.set(siteId,{...group,photos:[...merged,...remaining.values()]});
      }
    }
    photoGroups=[...groups.values()];
    roadLinks=new Map(sharedDataset==="real" ? baseRoadLinks || [] : []);
    for(const photos of sharedPhotos.values())for(const photo of photos)roadLinks.set(photo.url,photo.roadId);
    // 같은 목록의 주기 조회로 SHA 검증을 비우면 저장된 불가 판단이 잠시
    // 빠지고 경로가 왕복한다. 실제 내용 변경과 명시적인 초기화만 다시 검증한다.
    const photosKey=JSON.stringify(photoGroups.flatMap(group=>group.photos));
    const linksKey=JSON.stringify([...roadLinks]);
    if(recheckEvidence || photosKey!==reviewPhotosKey){
      reviewPhotosKey=photosKey;review?.setPhotos?.(photoGroups);
    }
    if(recheckEvidence || linksKey!==reviewLinksKey){
      reviewLinksKey=linksKey;
      review?.setRoadLinks?.([...roadLinks].filter(([,id])=>id).map(([photo_url,road_id])=>({photo_url,road_id,mapping_status:"candidate"})));
    }
    // 새 회차의 근거는 위의 현재 목록으로만 갱신한다. 마지막 수신 사진은 별도 표시본이다.
    if(captureScope?.requestId && [...sharedPhotos.values()].some(photos=>photos.length)){
      lastCaptureDisplay={scope:{...captureScope},directions:captureDirections.map(direction=>({...direction})),
        roadLinks:new Map(roadLinks),groups:photoGroups.map(group=>({...group,missedCapture:true,
          photos:group.photos.map(photo=>({...photo,captureItem:{...photo.captureItem}}))}))};
    }
    const previous=previousCaptureDisplay(),displayGroups=previous?.groups ?? photoGroups;
    // 회차를 비우라는 수신 상태로 표시본의 URL 범위까지 비우지 않는다.
    if(previous && options.photoUrls?.length===0)delete options.photoUrls;
    if(scopedPhotoFilter && viewer?.getSelection().group?.siteId===scopedPhotoFilter.siteId){
      const allowed=(displayGroups.find(group=>group.siteId===scopedPhotoFilter.siteId)?.photos || []).filter(scopedPhotoFilter.matches);
      // 사진 URL이 바뀐 다음 회차와 서버 재조회에도 현재 경로를 보는 사진만 그린다.
      options.photoUrls=allowed.map(photo=>photo.url);
      if(options.preferredPhotoId && !allowed.some(photo=>photo.photoId===options.preferredPhotoId))
        delete options.preferredPhotoId;
    }
    const viewingVirtual=viewer?.getSelection().group?.virtualCamera;
    // 저장 사진은 팝업에만 전달한다. 현재 회차의 목록과 판단 근거는 photoGroups를 사용한다.
    const display=previous?.groups.some(group=>group.siteId===preview?.siteId && group.photos.length) ? null : previewGroup();
    const viewerGroups=display ? [...displayGroups.filter(group=>group.siteId!==display.siteId),display] : displayGroups;
    if(display && viewer?.getSelection().group?.siteId===display.siteId)
      options={photoUrls:display.photos.map(photo=>photo.url),
        ...(display.photos[0] && !display.photos[0].live ? {siteId:display.siteId,preferredPhotoId:display.photos[0].photoId} : {})};
    viewer?.updateGroups(virtualGroup ? [...viewerGroups,virtualGroup] : viewerGroups,viewingVirtual ? {} : options);
    currentPhoto=viewer?.getSelection().photo ?? null;
    syncPhotoRoad();notifyCatalog();
  }

  function managementMessage(message,siteId){
    const selected=viewer?.getSelection().group;
    if(!selected?.virtualCamera && (!siteId || selected?.siteId===siteId))viewer?.setManagementStatus(message);
  }

  function failPhotoList(siteId,previousPhotos,message){
    // 요청하는 동안 저장·지점 조회·전체 조회로 교체된 목록에 이전 오류를 적용하지 않는다.
    if(sharedPhotos.get(siteId)!==previousPhotos)return;
    loadedSites.delete(siteId);
    failedPhotoLists.set(siteId,{photos:previousPhotos ?? [],message});
    if(viewer?.getSelection().group?.siteId===siteId){
      viewer.setManagementStatus(message);
      viewer.refreshTimestamp();
    }
  }

  function clearPhotoListError(siteId){
    const failure=failedPhotoLists.get(siteId);
    if(!failure)return;
    failedPhotoLists.delete(siteId);
    if(viewer?.getSelection().group?.siteId===siteId)viewer.setManagementStatus("",failure.message);
  }

  function sharedError(error){
    if(error?.status===409)return "다른 사용자가 사진을 수정했습니다. 사진 목록을 새로고침한 뒤 다시 수정해 주세요.";
    if(error?.status===401 || error?.code==="authentication_required")return "사진 저장 권한을 확인하지 못했습니다. 서버의 접속 설정을 확인해 주세요.";
    if(error?.status===404 || error?.status===503)return `사진 저장 API를 사용할 수 없습니다(HTTP ${error.status}). 서버 연결 상태를 확인해 주세요.`;
    return error?.message || "사진 요청에 실패했습니다.";
  }

  function setVirtualCameraScenario(state){
    if(destroyed)return;
    const ready=state?.dataset==="simulation" && state.status==="ready" && state.scenarioId && Array.isArray(state.items);
    const next=ready ? {id:state.scenarioId,cameras:state.items.filter(camera=>
      camera?.scenario_id===state.scenarioId && typeof camera.camera_id==="string" && camera.camera_id.startsWith("virtual-cctv-")
      && validCoordinates([camera.longitude,camera.latitude]))} : null;
    const changed=JSON.stringify(next)!==JSON.stringify(virtualScenario);
    virtualScenario=next;
    const selected=virtualGroup?.virtualCamera;
    if(selected && !next?.cameras.some(camera=>camera.camera_id===selected.camera_id
      && JSON.stringify(camera)===JSON.stringify(selected))){
      virtualRequest?.abort();virtualRequest=null;virtualGroup=null;
      viewer?.close();
      viewer?.updateGroups(photoGroups || []);
    }else if(virtualGroup)void refreshVirtualAlbum(virtualGroup);
    if(changed)notifyCatalog();
  }

  async function refreshVirtualAlbum(group){
    if(virtualRequest || viewer.getSelection().group!==group)return;
    const request=new AbortController(),siteId=group.siteId,scenarioId=group.virtualCamera.scenario_id;
    virtualRequest=request;
    try {
      const photos=await sharedApi.list(siteId,{scenarioId,signal:request.signal});
      if(request.signal.aborted || virtualGroup!==group || destroyed)return;
      if(!Array.isArray(photos) || photos.some(photo=>!photo?.shared || photo.dataset!=="simulation"
        || photo.sourceKind!=="simulation" || photo.siteId!==siteId || photo.scenarioId!==scenarioId))
        throw new Error("선택한 시나리오와 CCTV에 속한 사진을 확인할 수 없습니다.");
      viewer.setManagementStatus("");
      if(group.listStatus==="ready" && JSON.stringify(photos)===JSON.stringify(group.photos)){
        viewer.retryFailedSource();return;
      }
      group.photos=photos;group.listStatus="ready";group.listError=null;
    }catch(error){
      if(request.signal.aborted || virtualGroup!==group || destroyed)return;
      const forbidden=error?.status===401 || error?.status===403 || error?.code==="authentication_required";
      group.listStatus="error";
      group.listError=forbidden ? "이 시나리오의 사진을 조회할 권한이 없습니다. 공용 서버 로그인과 데이터셋을 확인해 주세요."
        : `가상 CCTV 사진을 불러오지 못했습니다. ${error?.message || "서버 연결을 확인해 주세요."}`;
      if(forbidden || error?.status===404)group.photos=[];
      viewer.setManagementStatus(group.photos.length ? `${group.listError} 마지막으로 확인한 사진을 표시합니다.` : "");
    }finally{
      if(virtualRequest===request)virtualRequest=null;
    }
    if(viewer.getSelection().group!==group)return;
    const evidence=getIncidentEvidence();
    const preferred=evidence && !viewer.getSelection().photo && findAlertPhoto(alertPhotoRefs(evidence,siteId),group.photos);
    viewer.updateGroups([...(photoGroups || []),group],{siteId,preferredPhotoId:preferred?.photoId});
    currentPhoto=viewer.getSelection().photo;syncPhotoRoad();
  }

  function openVirtualCamera(camera){
    if(destroyed || !sharedApi || S.od?.picking || camera?.scenario_id!==virtualScenario?.id)return false;
    const selected=virtualScenario?.cameras.find(item=>item.camera_id===camera?.camera_id);
    if(!selected)return false;
    if(virtualGroup?.siteId===selected.camera_id && viewer.getSelection().group===virtualGroup){
      void refreshVirtualAlbum(virtualGroup);return true;
    }
    virtualRequest?.abort();virtualRequest=null;
    const siteId=selected.camera_id,group={siteId,label:selected.display_name,coordinates:[selected.longitude,selected.latitude],
      virtualCamera:selected,photos:[],listStatus:"loading"};
    // 이전 사진과 도로를 먼저 지운 뒤 새 목록을 기다린다.
    virtualGroup=group;
    viewer.updateGroups([...(photoGroups || []),group]);
    scopedPhotos=false;scopedPhotoFilter=null;captureSitePhotos=false;
    const opened=viewer.open({spec:{id:"m-cctv"},properties:{cctv_site_id:siteId}},{scopeLabel:`가상 CCTV · 시나리오 ${selected.scenario_id}`});
    if(!opened){virtualGroup=null;return false;}
    viewer.setManagementStatus("");
    void refreshVirtualAlbum(group);
    return true;
  }

  // /photos 목록에는 분석 결과가 없을 수 있다. 같은 사진 버전에 한해 직접
  // 받은 작업 결과를 보존하며 새 버전이나 다른 도로의 사진에는 옮기지 않는다.
  function retainAnalysis(photo){
    const current=(sharedPhotos.get(photo.siteId) || []).find(item=>item.photoId===photo.photoId);
    return current?.version===photo.version && current.dataset===photo.dataset && current.roadId===photo.roadId
      && current.analysis ? {...photo,analysis:current.analysis} : photo;
  }

  function applyAnalysis({photo,analysis:result,requestSequence}={}){
    if(destroyed || captureScope || !photo?.shared || !photo.photoId || !photo.siteId || !photo.roadId
      || !Number.isSafeInteger(photo.version) || photo.version<1 || !result
      || !["real","simulation"].includes(photo.dataset) || photo.dataset!==sharedDataset
      || result.is_current===false || result.status==="stale"
      || (result.photo_id!==undefined && result.photo_id!==photo.photoId)
      || (result.version!==undefined && result.version!==photo.version)
      || (result.result?.road_segment_id && result.result.road_segment_id!==photo.roadId)
      || result.result?.publication_status==="history_only" || !siteGroup(photo.siteId))return false;
    const items=sharedPhotos.get(photo.siteId) || [],previous=items.find(item=>item.photoId===photo.photoId);
    if(previous && (previous.version>photo.version || previous.dataset!==photo.dataset
      || (previous.version===photo.version && previous.roadId!==photo.roadId)))return false;
    const latest=analysisSequences.get(photo.roadId);
    if(Number.isSafeInteger(requestSequence)){
      if(latest!==undefined && requestSequence<latest)return false;
      analysisSequences.set(photo.roadId,requestSequence);
    }else if(latest!==undefined)return false;
    const updated={...previous,...photo,analysis:result};
    const selection=viewer?.getSelection(),selected=selection?.photo;
    const prefer=result.status==="succeeded" && selection?.group?.siteId===photo.siteId && selected
      && (selected.photoId===photo.photoId || getPhotoRoad(selected)?.roadId===photo.roadId);
    sharedPhotos.set(photo.siteId,previous ? items.map(item=>item.photoId===photo.photoId ? updated : item) : [...items,updated]);
    sharedRevisions.set(photo.siteId,(sharedRevisions.get(photo.siteId) || 0)+1);
    rebuildShared(prefer ? {siteId:photo.siteId,preferredPhotoId:photo.photoId} : {});
    return true;
  }

  function setCaptureScope(next,{reset=false}={}){
    if(destroyed)return false;
    if(next!==null && (!next || typeof next.contextId!=="string" || !next.contextId
      || (next.requestId!==null && (typeof next.requestId!=="string" || !next.requestId))))return false;
    const scenarioId=next?.scenarioId || null;
    const sameContext=!reset && next && captureScope?.contextId===next.contextId && captureScope.scenarioId===scenarioId;
    if(!reset && ((!next && !captureScope) || (sameContext && captureScope.requestId===next.requestId)))return true;
    const selection=viewer?.getSelection();
    if(sameContext && selection?.photo?.captureItem)captureSelection={siteId:selection.group.siteId,roadId:selection.photo.roadId,
      directionId:selection.photo.captureItem.direction_id};
    captureScope=next ? {contextId:next.contextId,requestId:next.requestId,scenarioId:typeof next.scenarioId==="string" && next.scenarioId ? next.scenarioId : null} : null;
    captureVersion=0;captureSnapshotKey=null;sharedGeneration++;refreshingShared=false;
    sharedPhotos.clear();loadedSites.clear();sharedLoads.clear();sharedRevisions.clear();analysisSequences.clear();failedPhotoLists.clear();
    sharedDataset=next ? "simulation" : null;sharedCatalogReady=false;sharedCatalogStatus="loading";
    if(!sameContext){
      lastCaptureDisplay=null;
      captureDirections=[];captureSelection=null;
      missingCameraIds.clear();directionPhotos.clear();clearPreview();
      if(!selection?.group?.virtualCamera){viewer?.close();clearHighlight();scopedPhotos=false;}
    }
    captureStatus=null;
    rebuildShared({recheckEvidence:true,...(sameContext ? {photoUrls:[]} : {})});
    if(sameContext)managementMessage(waitingMessage(captureSelection?.siteId),captureSelection?.siteId);
    return true;
  }

  function replaceCapturePhotos({contextId,requestId,version,photos,directions,missingCameras=[],status=null}={}){
    if(destroyed || !captureScope?.requestId || contextId!==captureScope.contextId || requestId!==captureScope.requestId
      || !Number.isSafeInteger(version) || version<1 || version<captureVersion || !Array.isArray(photos))return false;
    const ids=new Set(),photoDirections=new Set(),nextPhotos=new Map();
    for(const photo of photos){
      const item=photo?.captureItem,key=item && JSON.stringify([item.camera_id,item.direction_id]);
      if(!photo?.shared || photo.dataset!=="simulation" || typeof photo.photoId!=="string" || !photo.photoId
        || typeof photo.roadId!=="string" || !photo.roadId || typeof photo.url!=="string" || !photo.url
        || !Number.isSafeInteger(photo.version) || photo.version<1
        || photo.captureContextId!==contextId || photo.captureRequestId!==requestId || !siteGroup(photo.siteId)
        || !item || item.photo_id!==photo.photoId || item.camera_id!==photo.siteId || item.road_segment_id!==photo.roadId
        || typeof item.direction_id!=="string" || !item.direction_id || !["pending","succeeded","reused","failed"].includes(item.analysis_status)
        || (item.analysis_status==="reused" && (typeof item.analysis_photo_id!=="string" || !item.analysis_photo_id))
        || ids.has(photo.photoId) || photoDirections.has(key))return false;
      ids.add(photo.photoId);photoDirections.add(key);
      if(!nextPhotos.has(photo.siteId))nextPhotos.set(photo.siteId,[]);
      nextPhotos.get(photo.siteId).push({...photo,captureItem:{...item}});
    }
    if(directions!==undefined && (!Array.isArray(directions) || directions.some(item=>
      ![item?.camera_id,item?.direction_id,item?.road_segment_id].every(id=>typeof id==="string" && id.trim()))))
      return false;
    const nextDirections=directions?.map(({camera_id,direction_id,road_segment_id})=>
      ({camera_id,direction_id,road_segment_id})) ?? captureDirections;
    const snapshotKey=JSON.stringify([photos,nextDirections,missingCameras,status]);
    // 요청 버전이 같아도 /photos의 일시 실패 뒤 새로 확인한 사진이 늘 수 있다.
    if(version===captureVersion && snapshotKey===captureSnapshotKey)return true;
    const selection=viewer?.getSelection();
    if(selection?.photo?.captureItem)captureSelection={siteId:selection.group.siteId,roadId:selection.photo.roadId,
      directionId:selection.photo.captureItem.direction_id};
    let options={};
    if(selection?.group && captureSelection?.siteId===selection.group.siteId){
      const sitePhotos=nextPhotos.get(captureSelection.siteId) || [];
      const candidates=sitePhotos.filter(photo=>
        !captureSelection.roadId || photo.roadId===captureSelection.roadId);
      const preferred=candidates.find(photo=>photo.photoId===selection.photo?.photoId)
        || candidates.find(photo=>photo.captureItem.direction_id===captureSelection.directionId)
        || (!captureSelection.directionId ? candidates[0] : null);
      // 현재 방향이 아직 오지 않았으면 다른 도로/방향을 대신 선택하지 않는다.
      // 도착지 목록에서 연 창은 후속 수신에도 같은 CCTV의 모든 도로 사진을 유지한다.
      options={photoUrls:preferred ? (captureSitePhotos ? sitePhotos : candidates).map(photo=>photo.url) : [],
        ...(preferred ? {siteId:preferred.siteId,preferredPhotoId:preferred.photoId} : {})};
    }
    captureVersion=version;captureSnapshotKey=snapshotKey;captureDirections=nextDirections;
    missingCameraIds=new Set(missingCameras);captureStatus=status;
    sharedPhotos.clear();for(const [site,records] of nextPhotos)sharedPhotos.set(site,records);
    for(const photo of photos)directionPhotos.set(JSON.stringify([photo.siteId,photo.captureItem.direction_id]),photo);
    sharedCatalogReady=true;sharedCatalogStatus="ready";
    rebuildShared(options);
    managementMessage(waitingMessage(captureSelection?.siteId),captureSelection?.siteId);
    // CCTV를 먼저 열었다면 회차의 수신 상태와 방향이 도착한 지금 저장 사진을 확인한다.
    const openSite=viewer?.getSelection().group;
    if(openSite && !openSite.virtualCamera)void loadPreview(openSite.siteId);
    return true;
  }

  async function loadSharedSite(siteId,{force=false}={}){
    if(!sharedApi || destroyed || captureScope || !siteId || siteId.startsWith("virtual-cctv-"))return;
    if(sharedLoads.has(siteId)){managementMessage(photoListPending,siteId);return sharedLoads.get(siteId);}
    if(loadedSites.has(siteId) && !force){managementMessage("",siteId);return;}
    const epoch=sharedGeneration,revision=sharedRevisions.get(siteId);
    const previousPhotos=sharedPhotos.get(siteId),requestNumber=++listRequestNumber;
    managementMessage(photoListPending,siteId);
    const request=(async()=>{
      try {
        let photos=await sharedApi.list(siteId);
        if(destroyed || epoch!==sharedGeneration || requestNumber<confirmedCatalogRequest)return;
        photos=photos.map(retainAnalysis);
        if(sharedRevisions.get(siteId)!==revision){
          const merged=new Map(photos.map(photo=>[photo.photoId,photo]));
          for(const photo of sharedPhotos.get(siteId) || [])if((merged.get(photo.photoId)?.version || 0)<=photo.version)merged.set(photo.photoId,photo);
          sharedPhotos.set(siteId,[...merged.values()]);
        } else sharedPhotos.set(siteId,photos);
        confirmedSiteRequests.set(siteId,requestNumber);
        clearPhotoListError(siteId);
        loadedSites.add(siteId);rebuildShared();
        managementMessage("",siteId);
      } catch(error){
        if(!destroyed && epoch===sharedGeneration && requestNumber>confirmedCatalogRequest && error.name!=="AbortError")
          failPhotoList(siteId,previousPhotos,sharedError(error));
      } finally {if(epoch===sharedGeneration){
        sharedLoads.delete(siteId);
        if(requestNumber<confirmedCatalogRequest && viewer?.getSelection().group?.siteId===siteId)
          viewer.setManagementStatus("",photoListPending);
      }}
    })();
    sharedLoads.set(siteId,request);return request;
  }

  /* 상황 종료. 진행 중이던 사진 목록·지점 조회의 늦은 응답을 버리되 현재 목록·사진창은 그대로 둔다.
     reset 조회처럼 목록을 비우지 않는다. 사용자가 직접 여는 지점 조회(loadSharedSite)는 막지 않는다. */
  function holdShared({message="상황 종료 당시의 사진입니다. 자동 갱신을 멈췄습니다."}={}){
    if(destroyed)return false;
    sharedGeneration++;refreshingShared=false;sharedLoads.clear();
    virtualRequest?.abort();virtualRequest=null;
    if(virtualGroup?.listStatus==="loading"){
      virtualGroup.listStatus="error";virtualGroup.listError="상황 종료로 가상 CCTV 사진 조회를 멈췄습니다.";
      viewer?.updateGroups([...(photoGroups || []),virtualGroup]);
    }
    managementMessage(message);
    return true;
  }
  function releaseShared(){
    if(destroyed)return false;
    managementMessage("");
    return true;
  }
  async function refreshSharedPhotos({reset=true}={}){
    if(!sharedApi?.connection || destroyed || captureScope)return;
    if(refreshingShared && !reset)return;
    const epoch=reset ? ++sharedGeneration : sharedGeneration;
    if(reset){
      sharedPhotos.clear();loadedSites.clear();sharedLoads.clear();sharedRevisions.clear();analysisSequences.clear();failedPhotoLists.clear();
      sharedCatalogReady=false;sharedCatalogStatus="loading";sharedDataset=null;viewer?.close();rebuildShared({recheckEvidence:true});
    }
    refreshingShared=true;
    const previousLists=new Map(sharedPhotos),requestNumber=++listRequestNumber;
    try {
      const settings=await sharedApi.connection();
      if(destroyed || epoch!==sharedGeneration)return;
      sharedDataset=settings.dataset;
      const revisions=new Map(sharedRevisions);
      const photos=await sharedApi.listAll();
      if(destroyed || epoch!==sharedGeneration)return;
      if(!Array.isArray(photos))throw new Error("사진 목록 형식을 확인할 수 없습니다.");
      const nextPhotos=new Map();
      for(const photo of photos){
        const group=siteGroup(photo.siteId);
        if(!group)continue;
        if(!nextPhotos.has(photo.siteId))nextPhotos.set(photo.siteId,[]);
        nextPhotos.get(photo.siteId).push(retainAnalysis(photo));loadedSites.add(photo.siteId);
      }
      for(const [site,revision] of sharedRevisions)if(revisions.get(site)!==revision){
        const merged=new Map((nextPhotos.get(site) || []).map(photo=>[photo.photoId,photo]));
        for(const photo of sharedPhotos.get(site) || [])if((merged.get(photo.photoId)?.version || 0)<=photo.version)merged.set(photo.photoId,photo);
        nextPhotos.set(site,[...merged.values()]);
      }
      for(const [site,confirmed] of confirmedSiteRequests){
        if(confirmed>requestNumber)nextPhotos.set(site,sharedPhotos.get(site));
        else confirmedSiteRequests.delete(site);
      }
      sharedPhotos.clear();for(const [site,photos] of nextPhotos)sharedPhotos.set(site,photos);
      confirmedCatalogRequest=requestNumber;
      for(const site of failedPhotoLists.keys())if(!confirmedSiteRequests.has(site))clearPhotoListError(site);
      // 로컬 사진은 공개 사진·도로 연결과 합치므로 그 자료의 로딩/실패 상태도 유지한다.
      sharedCatalogReady=settings.mode==="shared";
      sharedCatalogStatus=sharedCatalogReady ? "ready" : null;
      rebuildShared();
    } catch(error){
      if(!destroyed && epoch===sharedGeneration && error.name!=="AbortError"){
        sharedCatalogStatus="error";
        const message=sharedError(error),selectedSite=viewer?.getSelection().group?.siteId;
        for(const [site,photos] of previousLists)failPhotoList(site,photos,message);
        if(selectedSite && !previousLists.has(selectedSite) && !sharedPhotos.has(selectedSite))failPhotoList(selectedSite,undefined,message);
        notifyCatalog();
      }
    } finally {if(epoch===sharedGeneration)refreshingShared=false;}
  }

  const management=sharedApi ? {
    getRoads:()=>S.DATA.segRaw || [],resolvePhotoSource:photo=>sharedApi.loadSource(photo),
    hasPhotoListError:photo=>failedPhotoLists.get(photo.siteId)?.photos.some(item=>
      item.photoId===photo.photoId && item.version===photo.version),
    loadSegmentation:photo=>sharedApi.fetchSegmentation(photo),
    getStorageNotice:sharedApi.storageNotice,
    // 촬영 방향은 브라우저 로컬 저장에만 기록한다. 공통 서버 사진 API에는 그 항목이 없다.
    supportsViewBearing:async()=>(await sharedApi.connection()).mode==="local",
    reload:siteId=>loadSharedSite(siteId,{force:true}),
    // 사진창의 AI 다시 분석 버튼은 2026-10-29 사용자 요청으로 뺐다. 사진창은 직접 분석을 접수하지 않는다.
    async onSave(input){
      const epoch=sharedGeneration;
      if(captureScope || input.siteId?.startsWith("virtual-cctv-"))return {ok:false,error:"가상 촬영 사진은 3D 화면에서 등록해 주세요."};
      if(sharedDataset==="simulation")return {ok:false,error:"가상 사진은 장면 정보를 포함해 3D 화면에서 등록해 주세요."};
      try {
        const result=await sharedApi.save(input);
        if(destroyed || epoch!==sharedGeneration)return {ok:false,error:"사진 연결이 바뀌었습니다. 현재 사진을 다시 확인해 주세요."};
        const photos=sharedPhotos.get(input.siteId) || [];
        sharedRevisions.set(input.siteId,(sharedRevisions.get(input.siteId) || 0)+1);
        sharedPhotos.set(input.siteId,[...photos.filter(photo=>photo.photoId!==result.photo.photoId),result.photo]);
        // 저장 중 시작했던 목록 응답이 새 사진을 덮지 않게 후속 조회로 확인한다.
        loadedSites.delete(input.siteId);
        rebuildShared({siteId:input.siteId,preferredPhotoId:result.photo.photoId});
        managementMessage(result.message,input.siteId);
        onAnalysisChange({type:"saved",photo:result.photo});
        return result;
      } catch(error){
        const fields=Object.fromEntries(Object.entries(error?.fields || {}).map(([key,value])=>[key.replace(/^(body\.)?metadata\./,""),value]));
        return {ok:false,error:sharedError(error),fieldErrors:{...fields,roadId:fields.road_segment_id,
          capturedAt:fields.captured_date || fields.captured_at,maskingStatus:fields.masking_status,privacyReviewRef:fields.privacy_review_ref}};
      }
    },
  } : null;

  // 모든 공유 분석 보기는 현재 사진 버전을 확인한 뒤 저장된 근거만 조회한다(DECISIONS §395).
  const sharedEvidence=analysis && sharedApi?.fetchAnalysisRecord ? async(photo,sourceUrl,mode)=>{
    const resultId=await sharedApi.resolveAnalysisResult(photo,getPublishedResultId(photo.roadId) ?? null);
    return renderSharedPhotoEvidence({photo,sourceUrl,mode,publishedResultId:resultId,
      fetchRecord:(id,kind)=>sharedApi.fetchAnalysisRecord(id,kind)});
  } : null;

  function ensureViewer(){
    if(viewer || destroyed)return;
    viewer=createCctvPhotoViewer({groups:photoGroups || [],selectedIconUrl:getCctvIconUrl({selected:true}),
      getPhotoRoad,review,management,analysis,sharedEvidence,photoWindow,onPhotoChange:focusSite,onClose:clearHighlight});
    viewer.init();
    viewer.setBackAction(backAction);
    viewer.setCameraNavigation(cameraNavigation);
  }
  const unsubscribeAnalysis=sharedApi?.subscribeAnalysis(({photo,analysis,requestSequence})=>{
    if(destroyed || captureScope)return;
    const labels={queued:"AI 분석 대기",running:"AI 분석 중",succeeded:analysis.result?.publication_reason_code==="same_frame"
      ? "직전과 같은 사진이라 AI를 다시 실행하지 않고 이전 측정값을 사용했습니다"
      : analysis.result?.publication_reason_code==="frame_unchanged"
      ? "도로 화면에 변화가 없어 AI를 다시 실행하지 않고 기준 사진의 결과를 사용했습니다"
      : analysis.result?.publication_status==="history_only"
      ? "분석 완료 · 이전 입력의 결과로 현재 도로에는 게시되지 않았습니다"
      : ["estimated","succeeded"].includes(analysis.result?.status) ? "AI 분석 완료" : "AI 폭 산출 불가",
      failed:"AI 분석 실패 · 사진은 저장되어 있습니다",poll_failed:"분석 결과 확인 실패",poll_timeout:"분석 결과 확인 지연",not_requested:"AI 분석 미요청"};
    const reason=analysis.reason_message || analysis.result?.reason_message;
    const detail=analysis.status==="failed" && typeof reason==="string" && reason.trim() ? ` · ${reason.trim()}` : "";
    managementMessage(analysis.is_current===false ? "사진이 변경되어 이전 분석은 적용하지 않습니다. 최신 사진을 새로고침해 주세요."
      : (labels[analysis.status] || analysis.message || "AI 분석 상태 확인 중")+detail,photo.siteId);
    onAnalysisChange({photo,analysis,requestSequence});
  });
  if(sharedApi)ensureViewer();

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
      basePhotoGroups=groups;basePhotosLoaded=true;
      photoGroups = groups;
      ensureViewer();
      if(sharedApi || captureScope)rebuildShared();
      else review?.setPhotos?.(groups);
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
      baseRoadLinks=new Map(roadLinks);
      if(sharedApi || captureScope)rebuildShared();
      else review?.setRoadLinks?.(data.associations);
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
    const markerSite=context.properties?.cctv_site_id;
    if(context.spec?.id==="m-cctv" && typeof markerSite==="string" && markerSite.startsWith("virtual-cctv-"))return false;
    if(sharedApi && context.spec?.id === "m-cctv"){
      const group=siteGroup(context.properties?.cctv_site_id);
      if(group && !photoGroups?.some(item=>item.siteId===group.siteId)){
        extraSites.set(group.siteId,group);rebuildShared();
      }
    }
    if(context.spec?.id === "m-cctv" && highlightedSiteId &&
      context.properties?.cctv_site_id !== highlightedSiteId) clearHighlight();
    let photoOptions,missingEvidence;
    if(context.spec?.id==="m-cctv" && (reviewSites.includes(markerSite) || blockedSites.includes(markerSite))){
      const pictures=photoGroups?.find(group=>group.siteId===markerSite)?.photos ?? [];
      const rechecks=(review.pendingRechecks?.() ?? []).filter(row=>row.camera_id===markerSite && row.status==="needs_review");
      const requested=pictures.find(photo=>!photo.example && rechecks.some(row=>
        (row.review_photo_id && row.review_photo_id===photo.photoId && row.review_photo_version===photo.version) ||
        (row.direction_id && row.direction_id===photo.captureItem?.direction_id && row.road_segment_id===photo.roadId)));
      const evidence=getIncidentEvidence();
      const picture=evidence ? findAlertPhoto(alertPhotoRefs(evidence,markerSite),pictures)
        : requested ?? pictures.find(photo=>!photo.example && roadNeedsReview(getPhotoRoad(photo)?.roadId));
      if(!picture && evidence && sharedApi?.list)missingEvidence=evidence;
      photoOptions=picture ? {preferredPhotoUrl:picture.url}
        : {photoUrls:[],scopeLabel:"확인할 방향의 현재 사진이 없습니다."};
    }
    const opened = viewer?.open(context,photoOptions) ?? false;
    if(opened && missingEvidence)void loadAlertPhoto(viewer.getSelection().group,missingEvidence);
    if(opened){
      scopedPhotos=false;captureSitePhotos=false;scopedPhotoFilter=null;
      if(preview?.siteId===markerSite){
        // 지도에서 지점을 다시 선택하면 앞서 격자에서 보던 방향 제한을 해제한다.
        captureSelection={siteId:markerSite,roadId:null,directionId:null};
        rebuildShared();
      }
    }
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
          paintCctv(siteId);
          selectSite(siteId);
          syncPhotoRoad();
        }
        scopedPhotos = false;
      } else clearHighlight();
    }
    return opened;
  }

  // 재촬영 대기 중에도 해당 신고가 가리키는 사진을 열 수 있다. 현재 회차의 촬영 근거나 판정에는 더하지 않는다.
  async function loadAlertPhoto(group,snapshot){
    const epoch=sharedGeneration,siteId=group.siteId;
    const inScope=()=>!destroyed && epoch===sharedGeneration && viewer.getSelection().group===group
      && getIncidentEvidence()?.incident_id===snapshot.incident_id;
    try{
      const pictures=await sharedApi.list(siteId,{scenarioId:snapshot.scenario_id});
      if(!inScope())return;
      const photo=findAlertPhoto(alertPhotoRefs(getIncidentEvidence(),siteId),pictures.filter(p=>
        p.shared && p.siteId===siteId && p.dataset===snapshot.dataset && p.scenarioId===snapshot.scenario_id));
      if(!photo)return;
      const display={...group,photos:[photo]};
      viewer.updateGroups([...(photoGroups ?? []).filter(item=>item.siteId!==siteId),display],{
        siteId,photoUrls:[photo.url],preferredPhotoId:photo.photoId});
    }catch(error){if(inScope())viewer.setManagementStatus(sharedError(error));}
  }

  function openSite(siteId,options){
    if(destroyed) return false;
    if(typeof siteId==="string" && siteId.startsWith("virtual-cctv-")){
      if(Array.isArray(options?.photoUrls))return false;
      const camera=virtualScenario?.cameras.find(item=>item.camera_id===siteId);
      return camera ? openVirtualCamera(camera) : false;
    }
    const opened = viewer?.open({spec:{id:"m-cctv"},properties:{cctv_site_id:siteId}},options) ?? false;
    if(opened){
      scopedPhotos = Array.isArray(options?.photoUrls);
      captureSitePhotos = options?.captureSitePhotos === true;
      scopedPhotoFilter = typeof options?.filterPhoto==="function" ? {siteId,matches:options.filterPhoto,matchesSaved:options.filterSavedPhoto} : null;
      if(preview?.siteId===siteId)rebuildShared();
    }
    return opened;
  }

  function locateSite(
    siteId,
    {scopeLabel=captureScope ? "추천 경로의 CCTV" : "추천 경로 · 연결 사진 없음",captureSitePhotos:allCaptureSitePhotos=false,filterPhoto=null,filterSavedPhoto=null}={}
  ){
    if(destroyed || !map || typeof siteId !== "string" || !siteId){
      return false;
    }

    const feature = S.DATA.cctv?.features?.find(
      feature => feature.properties?.cctv_site_id === siteId
    );

    if(feature?.geometry?.type !== "Point"
      || !validCoordinates(feature.geometry.coordinates)){
      clearHighlight();
      return false;
    }

    if(sharedApi){
      const group = siteGroup(siteId);

      if(!photoGroups?.some(item => item.siteId === siteId)){
        extraSites.set(siteId,group);
        rebuildShared();
      }

      // 사진 없는 CCTV도 창을 열고, 다른 사진으로 대신하지 않는다.
      const opened = viewer.open(
        {
          spec:{id:"m-cctv"},
          properties:{cctv_site_id:siteId},
        },
        {
          photoUrls:[],
          scopeLabel,
        }
      );

      scopedPhotos = true;
      if(opened){
        captureSitePhotos = allCaptureSitePhotos;
        scopedPhotoFilter = typeof filterPhoto==="function" ? {siteId,matches:filterPhoto,matchesSaved:filterSavedPhoto} : null;
        if(preview?.siteId===siteId)rebuildShared();
      }
      return opened;
    }

    // 이전 사진을 닫고 실제 CCTV 설치 위치를 선택한다.
    viewer?.close();
    focusSite(
      {siteId,coordinates:feature.geometry.coordinates},
      null
    );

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
    if(reviewSites.length || blockedSites.length){reviewSites=[];blockedSites=[];paintCctv(null);}
    clearHighlight();
    map?.off("remove",onMapRemove);
    map?.off("load",syncPhotoRoad);
    map?.off("load",onSignsLoaded);
    map = nextMap;
    map?.on("remove",onMapRemove);
    map?.on("load",syncPhotoRoad);
    map?.on("load",onSignsLoaded);
    syncReviewSigns();
    syncPhotoRoad();
  }

  function onSignsLoaded(){
    if(reviewSites.length || blockedSites.length)paintCctv();
  }

  function onMapRemove(){
    // remove 사건에서는 이미 사라진 스타일에 원본 아이콘을 복원하지 않는다.
    currentPhoto = null;
    nearbyRoadCoverage = null;
    map?.off("load",syncPhotoRoad);
    map?.off("load",onSignsLoaded);
    map?.off("remove",onMapRemove);
    map = null;
    // 선택 해제 구독자가 범위를 비워도 제거된 지도 스타일에 다시 접근하지 않는다.
    selectSite(null);
    destroy();
  }

  function destroy(){
    if(destroyed) return;
    destroyed = true;virtualRequest?.abort();
    reducedMotion?.removeEventListener("change",onMotionChange);
    if(reviewSites.length || blockedSites.length){reviewSites=[];blockedSites=[];paintCctv(null);}
    unsubscribeJudgments?.();
    judgmentListeners.clear();
    sharedGeneration++;unsubscribeAnalysis?.();sharedApi?.destroy();unsubscribeLive?.();liveView?.destroy?.();
    controller.abort();
    catalogListeners.clear();
    clearHighlight();
    selectionListeners.clear();
    viewer?.destroy();
    viewer = null;
    map?.off("remove",onMapRemove);
    map?.off("load",syncPhotoRoad);
    map?.off("load",onSignsLoaded);
    map = null;
  }

  return {onMarkerClick,attachToMap,destroy,ready,roadReady,getCatalog,getSiteJudgment,syncReviewSigns,openSite,locateSite,closeScopedPhotos,closePhotosForOverview,setNearbyRoadCoverage,refreshSharedPhotos,holdShared,releaseShared,applyAnalysis,setCaptureScope,replaceCapturePhotos,setVirtualCameraScenario,openVirtualCamera,
    movesMapOnSelection:autoFocus,getIncidentCctvStates,
    // 사진창 왼쪽 위 ← 버튼의 동작(null 이면 숨김). 추천 경로 CCTV 목록 창이 넣는다.
    setBackAction(action){ backAction = typeof action === "function" ? action : null; viewer?.setBackAction(backAction); },
    // 사진창 ←/→ 키의 동작(delta ±1, null 이면 사진 넘기기로 복귀). 추천 경로 CCTV 목록이 넣는다.
    setCameraNavigation(action){ cameraNavigation = typeof action === "function" ? action : null; viewer?.setCameraNavigation(cameraNavigation); },
    // 공유 사진의 표시용 원본 조회. 경로 노랑 구간 창이 같은 blob 규칙으로 미리보기를 연다.
    resolvePhotoSource:management?.resolvePhotoSource ?? null,
    getSelectedSiteId:() => highlightedSiteId,
    subscribeJudgments(listener){
      if(destroyed) return () => {};
      judgmentListeners.add(listener);
      return () => judgmentListeners.delete(listener);
    },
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
