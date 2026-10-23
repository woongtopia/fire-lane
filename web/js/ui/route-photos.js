/* 추천 경로의 검수 사진 연결과 실제 설치 지점의 주변 CCTV 조회.
   근거 조회만 담당하며 경로 비용·통행 판정을 만들거나 변경하지 않는다. */
import {PHOTO_ROAD_COLOR} from "../layers/photo-road.js";
import {clipRoadsToCctvRadius} from "./cctv-road-coverage.js";

const esc = value => String(value ?? "").replace(/[&<>"']/g,
  c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

// 원자료 이름은 보존하고 화면에서만 '제봉로 222번길'처럼 읽기 쉽게 띄운다.
export const displayRoadName = name => String(name || "도로명 미제공").replace(/([로길])(?=\d+번길)/g,"$1 ");
const validCoordinate = c => Array.isArray(c) && c.length === 2 && c.every(Number.isFinite)
  && Math.abs(c[0]) <= 180 && Math.abs(c[1]) <= 90;

// ui/route.js와 같은 지역 평면 근사로 각 선분에 투영한다. 거리와 도로 위
// 진행 위치를 함께 구하며 같은 경로의 모든 CCTV에 같은 축척을 사용한다.
function projectToRoad(point,geometry,lngScale){
  const line = geometry?.coordinates;
  if(geometry?.type !== "LineString" || !Array.isArray(line) || line.length < 2 ||
    !validCoordinate(point) || !line.every(validCoordinate)) return null;
  const latScale = 111320;
  let best = null, lengthM = 0;
  for(let i=1;i<line.length;i++){
    const a = [(line[i-1][0]-point[0])*lngScale,(line[i-1][1]-point[1])*latScale];
    const b = [(line[i][0]-point[0])*lngScale,(line[i][1]-point[1])*latScale];
    const dx = b[0]-a[0], dy = b[1]-a[1], square = dx*dx+dy*dy;
    const t = square ? Math.max(0,Math.min(1,-(a[0]*dx+a[1]*dy)/square)) : 0;
    const distanceM = Math.hypot(a[0]+t*dx,a[1]+t*dy), segmentLength = Math.sqrt(square);
    if(!best || distanceM < best.distanceM-1e-7)
      best = {distanceM,offsetM:lengthM+t*segmentLength};
    lengthM += segmentLength;
  }
  return {...best,lengthM};
}

export function collectRoutePhotos(route, catalog,{cctvFeatures=null,radiusM=0}={}){
  if(!route?.ok) return {status:"empty",roads:[],sites:[]};
  const status = catalog?.status === "ready" ? "ready" : catalog?.status === "error" ? "error" : "loading";
  const nearbyRadiusM = Number.isFinite(radiusM) && radiusM > 0 && Array.isArray(cctvFeatures) ? radiusM : null;
  const cctvStatus = nearbyRadiusM === null ? "unavailable" : "ready";
  const roads = new Map(), sites = new Map(), sections = [];
  const origin = route.features?.find(feature => feature.geometry?.type === "LineString" &&
    validCoordinate(feature.geometry.coordinates?.[0]))?.geometry.coordinates[0];
  const lngScale = 111320*Math.cos((origin?.[1] ?? 0)*Math.PI/180);
  let routeLengthM = 0;
  for(const feature of route.features || []){
    const id = feature.properties?.seg_uid;
    if(typeof id === "string" && id && !roads.has(id)){
      roads.set(id,{id,label:feature.properties.road_name || "도로명 미제공",order:roads.size+1,photos:[]});
    }
    // 같은 도로 ID가 다시 나와도 분할·왕복 구간의 진행 거리를 보존한다.
    const measured = projectToRoad(origin,feature.geometry,lngScale);
    if(measured){
      if(roads.has(id)) sections.push({id,geometry:feature.geometry,startM:routeLengthM});
      routeLengthM += measured.lengthM;
    }
  }
  // 사진 유무와 무관하게 실제 설치 좌표와 경로의 거리로 후보·대표 도로·순서를 먼저 확정한다.
  for(const feature of cctvStatus === "ready" ? cctvFeatures : []){
    const siteId = feature?.properties?.cctv_site_id, coordinates = feature?.geometry?.coordinates;
    if(typeof siteId !== "string" || !siteId || sites.has(siteId) ||
      feature.geometry?.type !== "Point" || !validCoordinate(coordinates)) continue;
    const nearbyRoads = new Map();
    let closest = null;
    for(const section of sections){
      const projection = projectToRoad(coordinates,section.geometry,lngScale);
      if(!projection || projection.distanceM > nearbyRadiusM+1e-7) continue;
      const road = roads.get(section.id);
      if(!nearbyRoads.has(road.id))
        nearbyRoads.set(road.id,{id:road.id,label:road.label,order:road.order,photos:[]});
      if(!closest || projection.distanceM < closest.distanceM-1e-7)
        closest = {...projection,road:nearbyRoads.get(road.id),positionM:section.startM+projection.offsetM};
    }
    if(!closest) continue;
    sites.set(siteId,{siteId,label:"CCTV 지점",coordinates,
      address:feature.properties.소재지도로명주소 || "",roads:[...nearbyRoads.values()],photoUrls:[],
      primaryRoad:closest.road,routePositionM:closest.positionM});
  }
  // 사진은 반경 안의 실제 CCTV에만 붙이고 현재 경로에 속한 검수 연결만 보존한다.
  for(const group of status === "ready" ? catalog.groups : []){
    const site = sites.get(group.siteId);
    if(!site) continue;
    site.label = group.label || site.label;
    for(const photo of group.photos || []){
      const road = roads.get(catalog.roadLinks.get(photo.url));
      if(!road || road.photos.some(entry => entry.photo.url === photo.url)) continue;
      road.photos.push({group,photo});
      let entry = site.roads.find(entry => entry.id === road.id);
      if(!entry){ entry = {id:road.id,label:road.label,order:road.order,photos:[]}; site.roads.push(entry); }
      entry.photos.push(photo);
      if(!site.photoUrls.includes(photo.url)) site.photoUrls.push(photo.url);
    }
  }
  for(const site of sites.values()) site.roads.sort((a,b) => a.order-b.order);
  const orderedSites = [...sites.values()].sort((a,b) =>
    (a.routePositionM ?? Infinity)-(b.routePositionM ?? Infinity) ||
    a.primaryRoad.order-b.primaryRoad.order || a.siteId.localeCompare(b.siteId));
  orderedSites.forEach((site,index) => { site.order = index+1; });
  return {status,cctvStatus,nearbyRadiusM,roads:[...roads.values()],sites:orderedSites};
}

export function routePhotosHTML(evidence,{iconUrl="",selectedIconUrl=iconUrl,selectedSiteId=null,moveOnSelect=true}={}){
  if(evidence.status === "empty") return "";
  const heading = `<div class="route-photos-heading"><h3>추천 경로의 CCTV</h3>
    <button type="button" class="route-photos-overview" data-act="route-frame" aria-label="전체 경로 보기" title="전체 경로 보기">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="5" cy="19" r="3"/><path d="M8 19h9a3.5 3.5 0 0 0 0-7H7a3.5 3.5 0 0 1 0-7h13"/><path d="m17 2 3 3-3 3"/></svg>
      <span>전체 경로</span>
    </button></div>`;
  const notice = evidence.status !== "ready" ? `<p role="status">${
    evidence.status === "error" ? "사진 연결 자료를 불러오지 못했습니다. 새로고침해 다시 확인해 주세요."
      : "경로의 사진 연결을 확인하고 있습니다."}</p>` : "";
  const locationNotice = evidence.cctvStatus !== "ready"
    ? '<p role="status">CCTV 설치 위치 자료를 확인할 수 없습니다.</p>'
    : !evidence.sites.length ? `<p role="status">경로에서 ${evidence.nearbyRadiusM}m 이내에 등록된 CCTV가 없습니다.</p>` : "";
  const photoStatus = site => evidence.status === "error" ? "사진 연결 확인 실패"
    : evidence.status !== "ready" ? "사진 연결 확인 중"
    : site.photoUrls.length ? `사진 ${site.photoUrls.length}장` : "사진 없음";
  const selectionNote = moveOnSelect ? "항목을 누르면 실제 CCTV 설치 위치로 이동합니다."
    : "항목을 누르면 CCTV와 해당 도로 영역을 표시합니다.";
  return `<section class="route-photos" aria-label="추천 경로의 CCTV" style="--route-cctv-selected:${PHOTO_ROAD_COLOR}">${heading}
    <p>출발 → 목적지 순서 · ${evidence.sites.length}개 CCTV</p>${locationNotice}${notice}
    <ul class="route-photo-sites">${evidence.sites.map(site => {
      const selected = site.siteId === selectedSiteId, imageUrl = selected ? selectedIconUrl : iconUrl;
      const title = moveOnSelect ? `${site.address || site.label || "CCTV 지점"} 위치로 이동${site.photoUrls.length ? " · 연결 사진 보기" : ""}`
        : "도로 영역 표시";
      return `<li>
      <button type="button" data-act="route-photo:${esc(site.siteId)}" data-cctv-site-id="${esc(site.siteId)}" aria-pressed="${selected}"${selected ? ' class="is-selected"' : ""} title="${esc(title)}">
        <span class="route-photo-main"><span class="route-photo-order" aria-label="${site.order}번째 CCTV">${site.order}</span><strong class="route-photo-road-name">${esc(displayRoadName(site.primaryRoad.label))}</strong><img class="route-photo-camera"${imageUrl ? ` src="${esc(imageUrl)}"` : ""} alt="" aria-hidden="true"></span>
        <span class="route-photo-address">설치 주소 · ${esc(site.address || "주소 미제공")}</span>
        <span class="route-photo-detail"><span class="route-photo-selection"${selected ? "" : " hidden"}>선택됨 · </span>${photoStatus(site)}</span>
      </button>
    </li>`; }).join("")}</ul>
    <p class="route-photo-note">${evidence.nearbyRadiusM ? `경로에서 ${evidence.nearbyRadiusM}m 이내인 CCTV를 사진 유무와 관계없이 표시합니다. ` : ""}${selectionNote} 보라색은 사진에 연결된 도로 또는 CCTV 주변 ${evidence.nearbyRadiusM ? `${evidence.nearbyRadiusM}m` : "지정 반경"} 이내의 경로 구간입니다. 실제 촬영 범위는 미확인이며 현장 사진은 실시간 영상이 아닙니다.</p>
  </section>`;
}

export function createRoutePhotos({photos,onChange=()=>{},onSelectionChange=()=>{},getNearbyCctvs=()=>({}),getCctvIconUrl=()=>""}){
  let route = null, routeKey = "", destroyed = false;
  const evidence = () => collectRoutePhotos(route,photos.getCatalog(),getNearbyCctvs());
  const syncCoverage = () => {
    const current = evidence(), site = current.sites.find(site => site.siteId === photos.getSelectedSiteId?.());
    photos.setNearbyRoadCoverage?.(site ? {siteId:site.siteId,
      collection:clipRoadsToCctvRadius(route.features,site.coordinates,current.nearbyRadiusM)} : null);
  };
  const unsubscribe = photos.subscribeCatalog(() => { if(!destroyed) onChange(); });
  const unsubscribeSelection = photos.subscribeSelection?.(() => {
    if(!destroyed){ syncCoverage(); onSelectionChange(); }
  });
  return {
    setRoute(next,selectionKey=""){
      if(destroyed) return;
      const key = next?.ok ? JSON.stringify([selectionKey,(next.features || []).map(feature =>
        [feature.properties?.seg_uid,feature.geometry])]) : "";
      if(key !== routeKey) photos.closeScopedPhotos();
      routeKey = key;
      route = next?.ok ? next : null;
      syncCoverage();
    },
    summaryHTML:() => destroyed ? "" : routePhotosHTML(evidence(),{iconUrl:getCctvIconUrl(),
      selectedIconUrl:getCctvIconUrl({selected:true}),selectedSiteId:photos.getSelectedSiteId?.(),
      moveOnSelect:photos.movesMapOnSelection !== false}),
    updateSelection(root){
      if(destroyed || !root) return;
      const selectedSiteId = photos.getSelectedSiteId?.();
      for(const button of root.querySelectorAll(".route-photo-sites [data-cctv-site-id]")){
        const selected = button.dataset.cctvSiteId === selectedSiteId;
        button.classList.toggle("is-selected",selected);
        button.setAttribute("aria-pressed",String(selected));
        const icon = button.querySelector(".route-photo-camera"), iconUrl = getCctvIconUrl({selected});
        if(iconUrl) icon.setAttribute("src",iconUrl);
        button.querySelector(".route-photo-selection").hidden = !selected;
      }
    },
    handleAction(action){
      if(destroyed) return false;
      if(action === "route-frame"){
        photos.closePhotosForOverview?.();
        // 사진창을 닫은 뒤 기존 OD 또는 데모의 전체 경로 맞춤으로 이어 간다.
        return false;
      }
      if(!action.startsWith("route-photo:")) return false;
      const site = evidence().sites.find(site => site.siteId === action.slice("route-photo:".length));
      if(site?.photoUrls.length) photos.openSite(site.siteId,{photoUrls:site.photoUrls,scopeLabel:"추천 경로 · 이 CCTV의 연결 사진만"});
      else if(site) photos.locateSite(site.siteId);
      return true;
    },
    destroy(){
      destroyed = true; route = null; unsubscribe(); unsubscribeSelection?.();
      photos.setNearbyRoadCoverage?.(null);
      photos.closeScopedPhotos();
    },
  };
}
