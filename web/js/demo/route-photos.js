/* 추천 경로의 도로 ID → 검수한 사진 URL → CCTV 지점 ID.
   근거 조회만 담당하며 경로 비용·통행 판정을 만들거나 변경하지 않는다. */
const esc = value => String(value ?? "").replace(/[&<>"']/g,
  c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

export function collectRoutePhotos(route, catalog){
  if(!route?.ok) return {status:"empty",roads:[],sites:[]};
  if(catalog?.status !== "ready")
    return {status:catalog?.status === "error" ? "error" : "loading",roads:[],sites:[]};
  const roads = new Map(), sites = new Map();
  for(const feature of route.features || []){
    const id = feature.properties?.seg_uid;
    if(typeof id === "string" && id && !roads.has(id))
      roads.set(id,{id,label:feature.properties.road_name || "도로명 미제공",order:roads.size+1,photos:[]});
  }
  // CCTV부터 사진 전체를 가져오지 않는다. 먼저 경로의 도로에 속하는 사진만 남긴다.
  for(const group of catalog.groups){
    for(const photo of group.photos || []){
      const road = roads.get(catalog.roadLinks.get(photo.url));
      if(!road || road.photos.some(entry => entry.photo.url === photo.url)) continue;
      road.photos.push({group,photo});
    }
  }
  for(const road of roads.values()){
    for(const {group,photo} of road.photos){
      if(!sites.has(group.siteId)) sites.set(group.siteId,{siteId:group.siteId,label:group.label,
        roads:[],photoUrls:[]});
      const site = sites.get(group.siteId);
      let entry = site.roads.find(entry => entry.id === road.id);
      if(!entry){ entry = {id:road.id,label:road.label,order:road.order,photos:[]}; site.roads.push(entry); }
      entry.photos.push(photo);
      if(!site.photoUrls.includes(photo.url)) site.photoUrls.push(photo.url);
    }
  }
  return {status:"ready",roads:[...roads.values()],sites:[...sites.values()]};
}

export function routePhotosHTML(evidence){
  if(evidence.status === "empty") return "";
  const heading = '<h3>추천 경로의 CCTV·현장 사진</h3>';
  if(evidence.status !== "ready") return `<section class="route-photos">${heading}<p role="status">${
    evidence.status === "error" ? "사진 연결 자료를 불러오지 못했습니다. 새로고침해 다시 확인해 주세요."
      : "경로의 사진 연결을 확인하고 있습니다."}</p></section>`;
  const missing = evidence.roads.filter(road => !road.photos.length);
  const roadLabel = road => `${road.order}번째 도로 · ${esc(road.label)}`;
  return `<section class="route-photos" aria-label="추천 경로의 CCTV와 현장 사진">${heading}
    <p>${evidence.sites.length}개 CCTV 지점 · ${evidence.roads.reduce((n,road)=>n+road.photos.length,0)}장 연결</p>
    <ul class="route-photo-sites">${evidence.sites.map(site => `<li>
      <button type="button" data-act="route-photo:${esc(site.siteId)}">
        <strong>${esc(site.label || "CCTV 지점")}</strong><span>위치·근거 사진 ${site.photoUrls.length}장 보기</span>
      </button>
      <ul>${site.roads.map(road => `<li>${roadLabel(road)} · 사진 ${road.photos.length}장</li>`).join("")}</ul>
    </li>`).join("")}</ul>
    ${missing.length ? `<details class="route-photo-missing"><summary>${missing.length}개 도로 · 연결된 사진 없음</summary>
      <ul>${missing.map(road => `<li>${roadLabel(road)}<br><span>연결된 사진 없음</span></li>`).join("")}</ul></details>` : ""}
    <p class="route-photo-note">선택한 소방차 경로의 도로에 연결된 현장 사진만 표시합니다. 실시간 CCTV 영상이 아닙니다. 사진 연결이 없다는 사실은 CCTV 부재나 통행 가능을 뜻하지 않습니다.</p>
  </section>`;
}

export function createRoutePhotos({photos,onChange=()=>{}}){
  let route = null, routeKey = "", destroyed = false;
  const evidence = () => collectRoutePhotos(route,photos.getCatalog());
  const unsubscribe = photos.subscribeCatalog(() => { if(!destroyed) onChange(); });
  return {
    setRoute(next,selectionKey=""){
      if(destroyed) return;
      const key = next?.ok ? JSON.stringify([selectionKey,(next.features || []).map(feature =>
        [feature.properties?.seg_uid,feature.geometry])]) : "";
      if(key !== routeKey) photos.closeScopedPhotos();
      routeKey = key;
      route = next?.ok ? next : null;
    },
    summaryHTML:() => destroyed ? "" : routePhotosHTML(evidence()),
    handleAction(action){
      if(destroyed || !action.startsWith("route-photo:")) return false;
      const site = evidence().sites.find(site => site.siteId === action.slice("route-photo:".length));
      if(site) photos.openSite(site.siteId,{photoUrls:site.photoUrls,scopeLabel:"추천 경로 · 이 CCTV의 연결 사진만"});
      return true;
    },
    destroy(){ destroyed = true; route = null; unsubscribe(); photos.closeScopedPhotos(); },
  };
}
