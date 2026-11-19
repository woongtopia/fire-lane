/* 추천 경로의 검수 사진 연결과 실제 설치 지점의 주변 CCTV 조회.
   근거 조회만 담당하며 경로 비용·통행 판정을 만들거나 변경하지 않는다. */
import {PHOTO_ROAD_COLOR} from "../layers/photo-road.js";
import {evidenceRoadId} from "../apartment-candidates.js";
import {clipRoadsToCctvRadius} from "./cctv-road-coverage.js";
import {createRouteCctvGrid} from "./route-cctv-grid.js";
import {createRouteDirectionMatcher} from "../route-cctv-directions.js";
// 통행 문구는 width-policy.js 의 PASSABILITY_LABELS 와 같다. 그 모듈은 CONFIG 전역이 필요해 여기서 직접 들여오지 않는다.
const PASSABILITY_LABELS = {blocked:"통행 불가",needs_cv:"통행 가능 · 주의",clear:"통행 가능",unknown:"미상"};

/* 경로 조각의 현재 판정(표시용). 판정 자체는 route.js·width-policy 가 정하며 여기서는 읽기만 한다.
   같은 도로가 여러 조각이면 가장 나쁜 판정을 대표로 둔다(2026-11-10 사용자 요청, CCTV별 통행 판단). */
const VERDICT_SEVERITY = {blocked:3,needs_cv:2,unknown:1,clear:0};
const featureVerdict = properties => {
  const verdict = properties?.demo_effective_verdict ?? properties?.demo_verdict ?? properties?.verdict;
  return Object.hasOwn(VERDICT_SEVERITY,verdict) ? verdict : null;
};
const worseVerdict = (a,b) => (VERDICT_SEVERITY[b] ?? -1) > (VERDICT_SEVERITY[a] ?? -1) ? b : a;
import {
  CAPTURE_RADIUS_M,
  selectDestinationCameras,
} from "./destination-capture.js";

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

/* 도착지가 있으면 한 화면 창과 같은 collectDestinationPhotos의 대상·방향·사진·순서를 사용한다.
   도착지가 없는 기존 호출은 경로 radiusM 안의 지점을 출발→목적지 순서로 모은다. */
export function collectRoutePhotos(route, catalog,{cctvFeatures=null,radiusM=0,destination=null,distance=null,
  virtualCameraState=null,matchesDirection=createRouteDirectionMatcher(route,destination)}={}){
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
    const id = evidenceRoadId(route,feature.properties);
    if(typeof id === "string" && id && !roads.has(id)){
      roads.set(id,{id,label:feature.properties.road_name || "도로명 미제공",order:roads.size+1,photos:[],verdict:null});
    }
    if(roads.has(id)) roads.get(id).verdict = worseVerdict(roads.get(id).verdict,featureVerdict(feature.properties));
    // 같은 도로 ID가 다시 나와도 분할·왕복 구간의 진행 거리를 보존한다.
    const measured = projectToRoad(origin,feature.geometry,lngScale);
    if(measured){
      if(roads.has(id)) sections.push({id,geometry:feature.geometry,startM:routeLengthM});
      routeLengthM += measured.lengthM;
    }
  }
  if(validCoordinate(destination) && typeof distance === "function"){
    const selected=collectDestinationPhotos(destination,catalog,{cctvFeatures,distance,route,virtualCameraState,matchesDirection});
    const groups=new Map((catalog?.groups ?? []).map(group=>[group.siteId,group]));
    for(const site of selected.sites){
      // 목록 선정은 위 공통 함수가 맡고, 여기서는 실제로 비추는 도로의 이름·기존 판정만 붙인다.
      const siteRoads=site.roadIds.filter(id=>roads.has(id)).map(id=>{
        const road=roads.get(id),photos=site.photos.filter(photo=>(catalog.roadLinks?.get(photo.url) ?? photo.roadId)===id);
        for(const photo of photos)if(!road.photos.some(entry=>entry.photo.url===photo.url))
          road.photos.push({group:groups.get(site.siteId),photo});
        return {...road,photos};
      });
      siteRoads.sort((a,b)=>a.order-b.order);
      let closest=null;
      for(const section of sections){
        const road=siteRoads.find(road=>road.id===section.id);
        if(!road)continue;
        const projection=projectToRoad(site.coordinates,section.geometry,lngScale);
        if(projection && (!closest || projection.distanceM<closest.distanceM-1e-7))
          closest={...projection,road,positionM:section.startM+projection.offsetM};
      }
      site.roads=siteRoads;
      site.primaryRoad=closest?.road ?? siteRoads[0] ?? null;
      site.routePositionM=closest?.positionM ?? null;
    }
    return {...selected,nearbyRadiusM,scopeRadiusM:CAPTURE_RADIUS_M,roads:[...roads.values()]};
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
        nearbyRoads.set(road.id,{id:road.id,label:road.label,order:road.order,photos:[],verdict:road.verdict});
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
      if(!entry){ entry = {id:road.id,label:road.label,order:road.order,photos:[],verdict:road.verdict}; site.roads.push(entry); }
      entry.photos.push(photo);
      if(!site.photoUrls.includes(photo.url)) site.photoUrls.push(photo.url);
    }
  }
  for(const site of sites.values()){
    site.roads.sort((a,b) => a.order-b.order);
  }
  const orderedSites = [...sites.values()].sort((a,b) => a.routePositionM-b.routePositionM ||
      a.primaryRoad.order-b.primaryRoad.order || a.siteId.localeCompare(b.siteId));
  orderedSites.forEach((site,index) => { site.order = index+1; });
  return {status,cctvStatus,nearbyRadiusM,scopeRadiusM:null,
    roads:[...roads.values()],sites:orderedSites};
}

export function routePhotosHTML(evidence,{iconUrl="",selectedIconUrl=iconUrl,getIconUrl=null,selectedSiteId=null,moveOnSelect=true,grid=null}={}){
  // grid 는 격자 창이 있는 화면에서만 {open} 으로 온다. 한 화면 버튼은 그 창을 다시 여는 유일한 패널 조작이다.
  const gridButton = grid ? `<button type="button" class="route-photos-grid" data-act="route-grid" aria-pressed="${Boolean(grid.open)}" aria-label="도착지 150m 이내 경로 구간을 비추는 CCTV 목록 창 열기" title="도착지 주변에서 추천 경로 구간을 비추는 CCTV 목록 열기">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="8" height="8" rx="1.5"/><rect x="13" y="3" width="8" height="8" rx="1.5"/><rect x="3" y="13" width="8" height="8" rx="1.5"/><rect x="13" y="13" width="8" height="8" rx="1.5"/></svg>
      <span>한 화면</span>
    </button>` : "";
  // 경로를 찾지 못한 경우에도 목록 창의 빈 상태를 확인할 수 있다.
  if(evidence.status === "empty") return grid ? `<section class="route-photos" aria-label="도착지 주변 CCTV">
    <div class="route-photos-heading"><h3>도착지 주변 CCTV</h3>${gridButton}</div>
  </section>` : "";
  // scopeRadiusM 이 있으면 도착지 반경 목록이다(collectRoutePhotos 참고). 없으면 종전의 경로 기준 목록이다.
  const scopeM = evidence.scopeRadiusM || null, listName = scopeM ? "도착지 주변 CCTV" : "추천 경로의 CCTV";
  const heading = `<div class="route-photos-heading"><h3>${listName}</h3>${gridButton}
    <button type="button" class="route-photos-overview" data-act="route-frame" aria-label="전체 경로 보기" title="전체 경로 보기">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="5" cy="19" r="3"/><path d="M8 19h9a3.5 3.5 0 0 0 0-7H7a3.5 3.5 0 0 1 0-7h13"/><path d="m17 2 3 3-3 3"/></svg>
      <span>전체 경로</span>
    </button></div>`;
  const notice = evidence.status !== "ready" ? `<p role="status">${
    evidence.status === "error" ? "사진 연결 자료를 불러오지 못했습니다. 새로고침해 다시 확인해 주세요."
      : "경로의 사진 연결을 확인하고 있습니다."}</p>` : "";
  const locationNotice = evidence.cctvStatus !== "ready"
    ? '<p role="status">CCTV 설치 위치 자료를 확인할 수 없습니다.</p>'
    : !evidence.sites.length ? `<p role="status">${scopeM ? `도착지에서 ${scopeM}m 이내에 추천 경로 구간을 비추는 CCTV가 없습니다.`
      : `경로에서 ${evidence.nearbyRadiusM}m 이내에 등록된 CCTV가 없습니다.`}</p>` : "";
  const photoStatus = site => site.virtualCamera ? "저장된 시나리오 사진 보기"
    : site.waiting ? "이번 회차 사진 미수신"
    : evidence.status === "error" ? "사진 연결 확인 실패"
    : evidence.status !== "ready" ? "사진 연결 확인 중"
    : site.photoUrls.length ? `사진 ${site.photoUrls.length}장` : "사진 없음";
  const selectionNote = moveOnSelect ? "항목을 누르면 실제 CCTV 설치 위치로 이동합니다."
    : "항목을 누르면 CCTV와 해당 도로 영역을 표시합니다.";
  /* CCTV별 통행 판단: 대표 도로의 현재 판정. 2026-11-16 사용자 요청으로 글자 배지를 빼고 CCTV 아이콘 색으로만 보인다.
     색만으로는 읽을 수 없는 경우를 위해 판단 문구는 아이콘의 대체 글(alt)에, 다른 연결 도로의 판정은 제목(title)에 둔다. */
  const verdictText = site => {
    const verdict = site.primaryRoad?.verdict;
    if(!verdict) return {label:"",title:site.primaryRoad ? "" : "추천 경로에서 떨어진 CCTV · 통행 판단 없음"};
    const others = site.roads.filter(road => road.id !== site.primaryRoad.id && road.verdict)
      .map(road => `${displayRoadName(road.label)}: ${PASSABILITY_LABELS[road.verdict]}`);
    return {label:PASSABILITY_LABELS[verdict],
      title:[`${displayRoadName(site.primaryRoad.label)}: ${PASSABILITY_LABELS[verdict]}`,...others].join(" · ")};
  };
  return `<section class="route-photos" aria-label="${listName}" style="--route-cctv-selected:${PHOTO_ROAD_COLOR}">${heading}
    <p>${scopeM ? `도착지에서 ${scopeM}m 이내 · 가까운 순서` : "출발 → 목적지 순서"} · ${evidence.sites.length}개 CCTV</p>${locationNotice}${notice}
    <ul class="route-photo-sites">${evidence.sites.map(site => {
      const selected = site.siteId === selectedSiteId, verdict = site.primaryRoad?.verdict ?? null;
      // getIconUrl 을 받으면 CCTV 아이콘 원판을 통행 판단색으로 칠한다(2026-11-10 사용자 요청). 선택하면 테두리만 보라다.
      const iconVerdict = site.iconVerdict === undefined ? verdict : site.iconVerdict;
      const passability = verdictText(site);
      const imageUrl = (getIconUrl ? getIconUrl({selected,verdict:iconVerdict}) : "") || (selected ? selectedIconUrl : iconUrl);
      const title = moveOnSelect ? `${site.address || site.label || "CCTV 지점"} 위치로 이동${site.photoUrls.length ? " · 연결 사진 보기" : ""}`
        : "도로 영역 표시";
      return `<li>
      <button type="button" data-act="route-photo:${esc(site.siteId)}" data-cctv-site-id="${esc(site.siteId)}"${verdict ? ` data-verdict="${verdict}"` : ""} aria-pressed="${selected}"${selected ? ' class="is-selected"' : ""} title="${esc(title)}">
        <span class="route-photo-main"><span class="route-photo-order" aria-label="${site.order}번째 CCTV">${site.order}</span><strong class="route-photo-road-name">${esc(site.primaryRoad ? displayRoadName(site.primaryRoad.label) : "경로 밖 CCTV")}</strong><img class="route-photo-camera${site.recheck ? " cctv-icon-recheck" : ""}" data-icon-verdict="${iconVerdict || ""}"${imageUrl ? ` src="${esc(imageUrl)}"` : ""} alt="${site.recheck ? "관제 재확인 필요" : esc(passability.label)}"${passability.title ? ` title="${esc(passability.title)}"` : ""}></span>
        <span class="route-photo-address">설치 주소 · ${esc(site.address || "주소 미제공")}</span>
        <span class="route-photo-detail"><span class="route-photo-selection"${selected ? "" : " hidden"}>선택됨 · </span>${photoStatus(site)}</span>
      </button>
    </li>`; }).join("")}</ul>
    <p class="route-photo-note">${scopeM ? `도착지에서 직선 ${scopeM}m 이내에서 추천 경로 구간을 비추는 CCTV를 한 화면 창과 같은 대상으로 표시합니다. `
      : evidence.nearbyRadiusM ? `경로에서 ${evidence.nearbyRadiusM}m 이내인 CCTV를 사진 유무와 관계없이 표시합니다. ` : ""}${selectionNote} 보라색은 사진에 연결된 도로 또는 CCTV 주변 ${evidence.nearbyRadiusM ? `${evidence.nearbyRadiusM}m` : "지정 반경"} 이내의 경로 구간입니다. 실제 촬영 범위는 미확인이며 현장 사진은 실시간 영상이 아닙니다.</p>
  </section>`;
}

export function matchesDestinationPhoto(site,photo,catalog,matches){
  if(!photo?.url || !catalog || (photo.siteId && photo.siteId!==site.siteId))return false;
  if(catalog.dataset==="simulation"){
    const scope=catalog.captureScope;
    if(!scope?.contextId || !scope.requestId || photo.captureContextId!==scope.contextId
      || photo.captureRequestId!==scope.requestId)return false;
  } else if(catalog.dataset!=="real")return false;
  const roadId=catalog.roadLinks?.get(photo.url) ?? photo.roadId;
  if(catalog.dataset==="real" && photo.shared && photo.sourcePhotoRef){
    if(typeof photo.sourcePhotoRef!=="string")return false;
    const original="./"+photo.sourcePhotoRef.replace(/^\.\//,"");
    if(catalog.roadLinks?.get(original)!==roadId)return false;
  }
  return matches({siteId:site.siteId,siteCoordinates:site.coordinates,
    sourceFeatureIndex:site.sourceFeatureIndex,roadId,photo});
}

export function collectDestinationPhotos(
  destination,
  catalog,
  {cctvFeatures=null,distance,route=null,virtualCameraState=null,matchesDirection=createRouteDirectionMatcher(route,destination)}={}
){
  const result = {
    status:"empty",
    cctvStatus:"unavailable",
    hasRoute:Boolean(route?.ok),
    nearbyRadiusM:CAPTURE_RADIUS_M,
    roads:[],
    sites:[],
  };

  if(!validCoordinate(destination)) return result;

  result.status = catalog?.status === "ready" ? "ready"
    : catalog?.status === "error" ? "error"
    : "loading";

  const hasVirtual=catalog?.dataset==="simulation" && virtualCameraState?.status==="ready";
  if(!route?.ok || (!Array.isArray(cctvFeatures) && !hasVirtual) || typeof distance !== "function"){
    return result;
  }

  result.cctvStatus = "ready";

  // 촬영 대상 반경을 먼저 재사용하고 목록에서만 연결 도로와 카메라가 비추는 방향을 대조한다.
  const selectedIds = new Set(selectDestinationCameras(
    cctvFeatures,
    {lon:destination[0],lat:destination[1]},
    distance
  ));

  const groups = new Map(
    (catalog?.groups || []).map(group => [group.siteId,group])
  );
  const seen = new Set();
  const directions=catalog?.dataset==="simulation" && catalog.captureScope?.contextId && Array.isArray(catalog.captureDirections)
    ? catalog.captureDirections : [];
  for(const [sourceFeatureIndex,feature] of (cctvFeatures ?? []).entries()){
    const siteId = feature?.properties?.cctv_site_id;
    const coordinates = feature?.geometry?.coordinates;

    if(!selectedIds.has(siteId) || seen.has(siteId)
      || feature?.geometry?.type !== "Point"
      || !validCoordinate(coordinates)){
      continue;
    }

    const distanceM = distance(destination,coordinates);

    if(!Number.isFinite(distanceM)
      || distanceM < 0
      || distanceM > CAPTURE_RADIUS_M){
      continue;
    }

    seen.add(siteId);

    const group = groups.get(siteId);
    const address = feature.properties.소재지도로명주소 || "";
    const photosByUrl = new Map();
    const site={siteId,coordinates,sourceFeatureIndex};

    for(const photo of result.status === "ready"
      ? group?.photos || []
      : []){
      if(matchesDestinationPhoto(site,photo,catalog,matchesDirection) && !photosByUrl.has(photo.url)){
        photosByUrl.set(photo.url,photo);
      }
    }

    const photos = [...photosByUrl.values()];
    const matchingDirections=directions.filter(item=>item?.camera_id===siteId && matchesDirection({
      siteId,siteCoordinates:coordinates,sourceFeatureIndex,roadId:item.road_segment_id,
      captureItem:item
    }));
    const waiting=!photos.length && matchingDirections.length>0;
    if(!photos.length && !waiting)continue;

    result.sites.push({
      ...site,
      label:group?.label || address || "CCTV 지점",
      address,
      distanceM,
      waiting,
      photos,
      photoUrls:photos.map(photo => photo.url),
      roadIds:[...new Set([...photos.map(photo=>catalog.roadLinks?.get(photo.url) ?? photo.roadId),
        ...matchingDirections.map(item=>item.road_segment_id)])],
    });
  }

  if(hasVirtual){
    for(const camera of virtualCameraState.items){
      const siteId=camera.camera_id,coordinates=[camera.longitude,camera.latitude];
      if(camera.scenario_id!==virtualCameraState.scenarioId || seen.has(siteId) || !validCoordinate(coordinates))continue;
      const distanceM=distance(destination,coordinates);
      if(!Number.isFinite(distanceM) || distanceM<0 || distanceM>CAPTURE_RADIUS_M || !matchesDirection({
        siteId,siteCoordinates:coordinates,roadId:camera.road_segment_id,virtualCamera:camera}))continue;
      result.sites.push({siteId,coordinates,label:camera.display_name,address:"",distanceM,virtualCamera:camera,
        photos:[],photoUrls:[],roadIds:[camera.road_segment_id]});
      seen.add(siteId);
    }
  }
  result.sites.sort((a,b) =>
    a.distanceM-b.distanceM || a.siteId.localeCompare(b.siteId)
  );

  result.sites.forEach((site,index) => {
    site.order = index+1;
  });

  return result;
}

export function createRoutePhotos({
  photos,
  onChange=()=>{},
  onSelectionChange=()=>{},
  getNearbyCctvs=()=>({}),
  getCctvIconUrl=()=>"",
  openGridWindow=undefined,
  distance,
}){
  let route = null, destination = null,matchesDirection=createRouteDirectionMatcher(null,null);
  let routeKey = "", endpointsKey = "", destroyed = false;

  // 왼쪽 패널과 한 화면 창은 도착지가 있으면 같은 경로·방향 기준의 목록을 사용한다.
  const withCameraStates=evidence=>{
    const states=photos.getIncidentCctvStates?.();
    if(states)for(const site of evidence.sites){
      site.recheck=states.get(site.siteId)==="recheck";
      site.iconVerdict=states.has(site.siteId) ? "blocked" : null;
    }
    return evidence;
  };
  const evidence = () => withCameraStates(collectRoutePhotos(route,photos.getCatalog(),{...getNearbyCctvs(),destination,distance,matchesDirection}));

  // 별도 목록 창은 도착지 기준 목록을 사용한다.
  const destinationEvidence = () => {
    const current = collectDestinationPhotos(
      destination,
      photos.getCatalog(),
      {...getNearbyCctvs(),distance,route,matchesDirection}
    );
    // 한 화면 창에도 왼쪽 목록과 같은 통행 판단(대표 도로의 현재 판정)을 넘긴다(2026-11-10 사용자 요청). 여기서 다시 판정하지 않는다.
    const verdicts = new Map(evidence().sites.map(site => [site.siteId,site.primaryRoad?.verdict ?? null]));
    for(const site of current.sites){
      site.judgment = photos.getSiteJudgment?.(site) || null;
      site.verdict = verdicts.get(site.siteId) ?? null;
      site.verdictLabel = site.verdict ? PASSABILITY_LABELS[site.verdict] : "";
    }
    return withCameraStates(current);
  };
  const syncCoverage = () => {
    const current = evidence(), site = current.sites.find(site => site.siteId === photos.getSelectedSiteId?.());
    photos.setNearbyRoadCoverage?.(site ? {siteId:site.siteId,
      collection:clipRoadsToCctvRadius(route.features,site.coordinates,current.nearbyRadiusM)} : null);
  };
  // 왼쪽 목록은 기존 경로에 연결된 사진만 연다.
  const openSite = site => {
    if(site?.photoUrls.length){
      photos.openSite(site.siteId,{
        photoUrls:site.photoUrls,
        scopeLabel:"추천 경로 · 이 CCTV의 연결 사진만",
      });
    } else if(site){
      photos.locateSite(site.siteId);
    }
    return Boolean(site);
  };

  const openDestinationSite = site => {
    if(!site) return false;
    if(site.virtualCamera)return photos.openVirtualCamera(site.virtualCamera);
    const options={
      scopeLabel:"도착지 주변 · 추천 경로 구간을 비추는 사진",
      filterPhoto:photo=>matchesDestinationPhoto(site,photo,photos.getCatalog(),matchesDirection),
    };
    if(photos.getCatalog().dataset==="simulation")options.filterSavedPhoto=(photo,captureItem)=>
      matchesDirection({siteId:site.siteId,siteCoordinates:site.coordinates,
        sourceFeatureIndex:site.sourceFeatureIndex,roadId:photo.roadId,photo,captureItem});
    return site.photoUrls.length ? photos.openSite(site.siteId,{...options,photoUrls:site.photoUrls})
      : photos.locateSite(site.siteId,options);
  };
  // 별도 창과 키보드는 도착지 주변에서 경로 구간을 비추는 CCTV 목록을 함께 사용한다.
  // 목록 창은 사진창이 열려도 그대로 남는다.
  // 창 열림·닫힘은 패널의 한 화면 버튼 표시만 바꾸므로 목록 DOM을 다시 만들지 않고 선택 갱신 경로로 알린다.
  const grid = createRouteCctvGrid({
    getCctvIconUrl,
    formatRoadName:displayRoadName,
    resolvePhotoSource:photos.resolvePhotoSource ?? null,
    ...(openGridWindow ? {openWindow:openGridWindow} : {}),
    onChange(){
      if(!destroyed) onSelectionChange();
    },
    onPick(siteId){
      if(!destroyed){
        openDestinationSite(
          destinationEvidence().sites.find(
            site => site.siteId === siteId
          )
        );
      }
    },
  });

  const syncGrid = () =>
    grid.setEvidence(destinationEvidence(),{endpointsKey});
  // 출발·도착이 있으면 경로 계산 실패 때도 CCTV 목록으로 돌아갈 수 있다.
  const syncBackAction = () => photos.setBackAction?.(
    destination
      ? () => {
          photos.closePhotosForOverview?.();
          grid.open();
        }
      : null
  );
  // 키보드 ←/→는 도착지 주변 CCTV를 가까운 순서로 이동하며 양끝에서 순환한다.
  const stepCamera = delta => {
    const sites = destinationEvidence().sites;
    if(!sites.length) return false;

    const index = sites.findIndex(
      site => site.siteId === photos.getSelectedSiteId?.()
    );

    const next = index < 0
      ? (delta > 0 ? 0 : sites.length-1)
      : (index+delta+sites.length*Math.abs(delta))%sites.length;

    return openDestinationSite(sites[next]);
  };

  const syncCameraNavigation = () =>
    photos.setCameraNavigation?.(destination ? stepCamera : null);
  const unsubscribe = photos.subscribeCatalog(() => { if(!destroyed){ syncGrid(); onChange(); } });
  const unsubscribeJudgments = photos.subscribeJudgments?.(() => { if(!destroyed){syncGrid();onChange();} });
  const unsubscribeSelection = photos.subscribeSelection?.(() => {
    if(destroyed) return;
    syncCoverage(); onSelectionChange();
    // 본 화면에서 연 CCTV를 목록 창에서도 표시한다. 창은 닫지 않는다.
    grid.setSelected(photos.getSelectedSiteId?.() ?? null);
  });
  return {
    /* endpointsKey 는 출발·도착만의 키다. 빠른·안전 전환은 selectionKey 만 바뀌므로 격자 창을 다시 열지 않는다.
       넘기지 않으면 selectionKey 를 그대로 써 종전과 같이 동작한다. */
    setRoute(
      next,
      selectionKey="",
      {
        endpointsKey:nextEndpointsKey=selectionKey,
        destination:nextDestination=null,
      }={}
    ){
      if(destroyed) return;

      const point = validCoordinate(nextDestination)
        ? [...nextDestination]
        : null;

      const nextScopeKey = point ? String(nextEndpointsKey) : "";

      const key = next?.ok
        ? JSON.stringify([
            selectionKey,
            (next.features || []).map(feature => [
              feature.properties?.seg_uid,
              feature.geometry,
            ]),
          ])
        : "";

      if(key !== routeKey
        || nextScopeKey !== endpointsKey
        || JSON.stringify(point) !== JSON.stringify(destination)){
        photos.closeScopedPhotos();
      }

      routeKey = key;
      route = next?.ok ? next : null;
      destination = point;
      matchesDirection=createRouteDirectionMatcher(route,destination);
      endpointsKey = nextScopeKey;

      syncCoverage();
      syncGrid();
      syncBackAction();
      syncCameraNavigation();
    },
    summaryHTML:() => destroyed ? "" : routePhotosHTML(evidence(),{iconUrl:getCctvIconUrl(),
      selectedIconUrl:getCctvIconUrl({selected:true}),getIconUrl:getCctvIconUrl,selectedSiteId:photos.getSelectedSiteId?.(),
      moveOnSelect:photos.movesMapOnSelection !== false,grid:destination ? {open:grid.isOpen()} : null}),
    gridOpen:() => grid.isOpen(),
    gridSites:() => grid.sites(),
    updateSelection(root){
      if(destroyed || !root) return;
      root.querySelector('[data-act="route-grid"]')?.setAttribute("aria-pressed",String(grid.isOpen()));
      const selectedSiteId = photos.getSelectedSiteId?.();
      for(const button of root.querySelectorAll(".route-photo-sites [data-cctv-site-id]")){
        const selected = button.dataset.cctvSiteId === selectedSiteId;
        button.classList.toggle("is-selected",selected);
        button.setAttribute("aria-pressed",String(selected));
        const icon = button.querySelector(".route-photo-camera"), iconUrl = getCctvIconUrl({selected,verdict:icon?.dataset.iconVerdict || null});
        if(icon && iconUrl)icon.setAttribute("src",iconUrl);
        button.querySelector(".route-photo-selection").hidden = !selected;
      }
    },
    handleAction(action){
      if(destroyed) return false;
      if(action === "route-grid"){
        grid.open();
        return true;
      }
      if(action === "route-frame"){
        photos.closePhotosForOverview?.();
        // 사진창을 닫은 뒤 기존 OD 또는 데모의 전체 경로 맞춤으로 이어 간다.
        return false;
      }
      if(!action.startsWith("route-photo:")) return false;
      const site=evidence().sites.find(site => site.siteId === action.slice("route-photo:".length));
      if(destination)openDestinationSite(site);
      else openSite(site);
      return true;
    },
    destroy(){
      destroyed = true;
      route = null;
      destination = null;
      unsubscribe();
      unsubscribeJudgments?.();
      unsubscribeSelection?.();
      photos.setBackAction?.(null);
      photos.setCameraNavigation?.(null);
      grid.destroy();
      photos.setNearbyRoadCoverage?.(null);
      photos.closeScopedPhotos();
    },
  };
}
