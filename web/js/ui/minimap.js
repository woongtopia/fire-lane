/* Fire-Lane · 미니맵
   ════════════════════════════════════════════════════════════
   확대(줌 16 이상)하면 우측에 현재 보는 영역을 표시한다.
   기여: @marscoolcat (faf9774)

   ★ 북쪽 고정. 큰 지도를 돌려도 미니맵은 따라 돌지 않는다.
     개요는 큰 지도의 시야 사각형을 갱신한다. 비교 상세에서는 큰 지도를
     직접 이동·확대하면 중심을 따라 주변 도로를 보여 주며 골목 버튼으로 복귀한다.

   ★ 판정 4색은 큰 지도와 같은 값을 써야 한다. 미니맵 도로가 큰 지도와
     다른 색이면 "같은 구간인데 왜 색이 다르지"가 된다. vColor() 로 맞춘다.
   ════════════════════════════════════════════════════════════ */
import { CONFIG } from "../config-access.js";
import { S } from "../state.js";
import { vw, CARTO, USE_VWORLD } from "../basemap.js";
import { vColor } from "../verdict.js";

const EMPTY = {type:"FeatureCollection",features:[]};
// 공유 구간에서는 파란 실선 위 흰 점선의 틈으로 두 경로가 함께 보인다.
const COMPARISON_KINDS = ["vehicle","baseline"];
// 주변 위치를 읽기 위한 화면 배율이며 통행 판정·차량 비용에는 쓰지 않는다.
const DETAIL_VIEW = {zoomOffset:2,minZoom:14,maxZoom:16};
let miniComparison = null;
let miniVerdictsVisible = true;
let miniRouteVerdicts = [];
let miniReady = false;
let syncMiniVisibility = null;

/* 발표용 안내선만 별도 자료로 받는다. 원본 도로의 판정·폭·색은 유지한다.
   미니맵 타일이 늦게 로드돼도 마지막 요청(해제 포함)을 그대로 적용한다. */
export function setMiniComparison(value){
  miniComparison = value;
  applyMiniComparison();
}

export function setMiniVerdictsVisible(visible){
  miniVerdictsVisible = Boolean(visible);
  styleMiniRoute();
  updateMiniDetailNote();
}

// 경로 계산 결과의 부분 형상을 그대로 받아 경로에 쓰인 도로에만 판정색을 깐다.
export function setMiniRouteVerdicts(features){
  miniRouteVerdicts = features || [];
  applyMiniRouteVerdicts();
  updateMiniDetailNote();
}

function applyMiniRouteVerdicts(){
  if(!miniReady || !S.miniMap) return;
  S.miniMap.getSource?.("mcompare-verdicts")?.setData({type:"FeatureCollection",features:miniRouteVerdicts});
  S.miniMap.setLayoutProperty("mcompare-verdicts-l","visibility",miniRouteVerdicts.length ? "visible" : "none");
}

function miniDetailNote(){
  const roads = miniRouteVerdicts.length ? "경로 아래 = 원자료 판정색"
    : miniVerdictsVisible ? "노란 도로 = 원자료 · 안내선은 경로" : "판정색 숨김 · 두 안내 경로만 표시";
  return `${roads}\n서쪽 통행 불가 · 동쪽 통행 가능 가정\n점 = 큰 지도 중심`;
}

function updateMiniDetailNote(){
  const note = document.querySelector("#minimap .mini-detail-note");
  if(note) note.textContent = miniDetailNote();
}

function applyMiniComparison(){
  if(!miniReady || !S.miniMap) return;
  const mini = S.miniMap, host = document.getElementById("minimap");
  const active = Boolean(miniComparison);
  host.classList.toggle("route-detail",active);
  // 골목 확대창은 직접 조작하거나 큰 지도의 사용자 이동을 따라갈 수 있다.
  for(const name of ["dragPan","scrollZoom","doubleClickZoom","touchZoomRotate"])
    mini[name]?.[active ? "enable" : "disable"]();
  mini.touchZoomRotate?.disableRotation();
  for(const [className,text] of [["mini-detail-title","목적지 주변"],
    ["mini-detail-note",miniDetailNote()]]){
    let label = host.querySelector(`.${className}`);
    if(!label && active){
      label = document.createElement("div"); label.className = className;
      host.appendChild(label);
    }
    if(label) label.textContent = text;
    if(label) label.hidden = !active;
  }
  let reset = host.querySelector(".mini-detail-reset");
  if(!reset && active){
    reset = document.createElement("button"); reset.type = "button";
    reset.className = "mini-detail-reset"; reset.textContent = "골목으로";
    reset.setAttribute("aria-label","목적지 골목으로 돌아가기");
    reset.title = "드래그로 이동 · 휠로 확대/축소 · 클릭하면 골목으로 복귀";
    reset.addEventListener("click",frameMiniComparison);
    host.appendChild(reset);
  }
  if(reset) reset.hidden = !active;
  for(const id of ["mview-f","mview-halo","mview-l"])
    mini.setLayoutProperty(id,"visibility",active ? "none" : "visible");
  for(const id of ["mview-center-ring","mview-center-dot"])
    mini.setLayoutProperty(id,"visibility",active ? "visible" : "none");
  for(const kind of COMPARISON_KINDS){
    mini.getSource?.(`mcompare-${kind}`)?.setData(active
      ? {type:"FeatureCollection",features:miniComparison[kind] || []} : EMPTY);
    mini.setLayoutProperty(`mcompare-${kind}-l`,"visibility",active ? "visible" : "none");
    if(active && miniComparison.colors?.[kind])
      mini.setPaintProperty(`mcompare-${kind}-l`,"line-color",miniComparison.colors[kind]);
  }
  styleMiniTheme();
  styleMiniRoute();
  mini.resize?.();
  if(active) frameMiniComparison();
  else mini.fitBounds?.(S.VIEW.emdBounds,{padding:4,bearing:0,pitch:0,duration:0});
  syncMiniVisibility?.();
}

function frameMiniComparison(){
  if(!miniReady || !S.miniMap || !miniComparison) return;
  const coordinates = (miniComparison.focusFeatures || [])
    .flatMap(f => f.geometry?.type === "LineString" ? f.geometry.coordinates : [])
    .filter(c => Array.isArray(c) && c.length >= 2 && c.slice(0,2).every(Number.isFinite));
  if(coordinates.length){
    const title = document.querySelector("#minimap .mini-detail-title");
    if(title) title.textContent = "목적지 주변";
    S.miniMap.fitBounds?.([
      [Math.min(...coordinates.map(c => c[0])),Math.min(...coordinates.map(c => c[1]))],
      [Math.max(...coordinates.map(c => c[0])),Math.max(...coordinates.map(c => c[1]))],
    ], {padding:{left:25,right:25,top:56,bottom:64},maxZoom:DETAIL_VIEW.maxZoom,bearing:0,pitch:0,duration:0});
  }
}

export function initMiniMap(seg, bnd){
  const map = S.map, VIEW = S.VIEW;
  miniReady = false;
  S.miniMap = new maplibregl.Map({
    container:"minimap", interactive:false, attributionControl:false,
    /* 큰 지도를 따라갈 때도 회전·기울기는 복사하지 않고 북쪽을 유지한다. */
    bearing:0, pitch:0,
    bounds:VIEW.emdBounds, fitBoundsOptions:{padding:4},
    style:{version:8, sources:{ mbase:{type:"raster",tiles:USE_VWORLD?[vw("Base")]:CARTO("dark"),tileSize:256,maxzoom:19,
      attribution:USE_VWORLD?"공간정보 오픈플랫폼(브이월드)":"© OpenStreetMap · CARTO"} },
      layers:[ {id:"mbg",type:"background",paint:{"background-color":"#0a0d13"}},
        {id:"mbase",type:"raster",source:"mbase",paint:{"raster-opacity":.8,"raster-saturation":-.4}} ]}
  });
  /* 지금 보는 영역을 미니맵에 그릴 사각형.
     ─────────────────────────────────────────────────────────────
     ★ 예전에는 map.getBounds() 를 썼다. 그건 화면을 감싸는 '북향 최소 사각형'이라,
       지도를 돌리면 실제로 보는 영역보다 커지고 방향도 사라진다(초기 bearing 이
       -18 도라 항상 어긋나 있었다). 화면 좌표를 직접 지리 좌표로 바꿔서
       bearing 만큼 기울어진 진짜 사각형을 그린다.
     ★ 세로 크기는 화면 '아래쪽' 절반으로 잰다. 기울인 상태에서 위쪽 끝은
       지평선에 가까워 좌표가 발산할 수 있기 때문이다.
     ★ k 는 사각형 크기 배수다. 1 이면 화면 그대로, 작을수록 사각형이 작아진다. */
  const viewRect = () => {
    const cv = map.getCanvas(), W = cv.clientWidth, H = cv.clientHeight, k = 0.9;
    const c = map.getCenter();
    const halfW = c.distanceTo(map.unproject([W/2 + W*k/2, H/2]));   // m
    const halfH = c.distanceTo(map.unproject([W/2, H/2 + H*k/2]));   // m
    const b = map.getBearing() * Math.PI/180;
    const mLat = 111320, mLng = 111320 * Math.cos(c.lat * Math.PI/180);
    const ring = [[-halfW,-halfH],[halfW,-halfH],[halfW,halfH],[-halfW,halfH]]
      .map(([x,y]) => {           // x=화면 오른쪽, y=화면 아래
        const e =  x*Math.cos(b) - y*Math.sin(b);
        const n = -x*Math.sin(b) - y*Math.cos(b);
        return [c.lng + e/mLng, c.lat + n/mLat];
      });
    ring.push(ring[0]);
    return {type:"Feature",geometry:{type:"Polygon",coordinates:[ring]}};
  };

  function syncMini(event){
    const rv = S.miniMap.getSource("mview"); if(rv && !miniComparison) rv.setData(viewRect());
    const c = map.getCenter();
    const coordinate = Array.isArray(c) ? c.slice(0,2) : [c.lng,c.lat];
    // GPS나 차량 위치가 아니라 실제 큰 지도 카메라의 중심을 표시한다.
    S.miniMap.getSource?.("mview-center")?.setData(miniComparison
      ? {type:"FeatureCollection",features:[{type:"Feature",properties:{label:"현재 지도 중심"},
        geometry:{type:"Point",coordinates:coordinate}}]} : EMPTY);
    // 휠 move는 originalEvent가 빠질 수 있어 스크롤 핸들러도 확인한다.
    // 초기 경로 fitBounds와 구분하고 zoom/move 중 move에서만 동기화한다.
    if(miniReady && miniComparison && event?.type === "move" &&
      (event.originalEvent || map.scrollZoom?.isActive())){
      const zoom = Math.max(DETAIL_VIEW.minZoom,
        Math.min(DETAIL_VIEW.maxZoom,map.getZoom()-DETAIL_VIEW.zoomOffset));
      S.miniMap.jumpTo({center:c,zoom,bearing:0,pitch:0,
        padding:{top:0,right:0,bottom:0,left:0}});
      const title = document.querySelector("#minimap .mini-detail-title");
      if(title) title.textContent = "현재 지도 주변";
    }
    document.getElementById("minimap").classList.toggle("show",
      Boolean(miniComparison) || map.getZoom() >= CONFIG.minimap.showFromZoom);
  }
  syncMiniVisibility = syncMini;
  S.miniMap.on("load", () => {
    S.miniMap.addSource("mbnd",{type:"geojson",data:bnd});
    S.miniMap.addLayer({id:"mbnd-l",type:"line",source:"mbnd",
      paint:{"line-color":"#5c6b82","line-width":1,"line-dasharray":[2,1.5]}});
    /* 루트 — 일반: 판정 4색 / 출동: 초록 강조·나머지 흐림 (styleMiniRoute가 조정) */
    S.miniMap.addSource("mroute",{type:"geojson",data:seg});
    S.miniMap.addLayer({id:"mroute-l",type:"line",source:"mroute",
      paint:{"line-color":["match",["get","verdict"],
        "blocked","#ff4d3d","needs_cv","#ffab2e","clear","#4ad18f","#5a6272"],
        "line-width":1.3,"line-opacity":.9}});
    styleMiniRoute();
    /* 현재 보는 영역 */
    S.miniMap.addSource("mview",{type:"geojson",data:viewRect()});
    S.miniMap.addLayer({id:"mview-f",type:"fill",source:"mview",
      paint:{"fill-color":"#ff4d3d","fill-opacity":.20}});
    /* 어두운 배경 위 얇은 빨강은 도로망에 묻힌다. 검은 테두리를 먼저 깔아
       주변과 떼어놓고 그 위에 굵은 빨강을 얹는다. */
    S.miniMap.addLayer({id:"mview-halo",type:"line",source:"mview",
      paint:{"line-color":"#000000","line-width":5,"line-opacity":.55,"line-blur":1}});
    S.miniMap.addLayer({id:"mview-l",type:"line",source:"mview",
      paint:{"line-color":"#ff4d3d","line-width":2.6}});
    // 전체 도로망은 숨겨도 두 경로의 원자료 판정색은 안내선 아래에서만 보인다.
    S.miniMap.addSource("mcompare-verdicts",{type:"geojson",data:EMPTY});
    S.miniMap.addLayer({id:"mcompare-verdicts-l",type:"line",source:"mcompare-verdicts",
      layout:{"line-cap":"round","line-join":"round","visibility":"none"},
      paint:{"line-color":"#5a6272","line-width":9,"line-opacity":1}});
    for(const kind of COMPARISON_KINDS){
      S.miniMap.addSource(`mcompare-${kind}`,{type:"geojson",data:EMPTY});
      S.miniMap.addLayer({id:`mcompare-${kind}-l`,type:"line",source:`mcompare-${kind}`,
        layout:{"line-cap":"round","line-join":"round","visibility":"none"},
        paint:{"line-color":"#ffffff","line-width":kind === "baseline" ? 2 : 3,"line-offset":0,
          ...(kind === "baseline" ? {"line-dasharray":[2,1.2]} : {})}});
    }
    // 비교 중 사각형 대신 지도 중심을 표시하며 하단에서 점의 의미를 설명한다.
    S.miniMap.addSource("mview-center",{type:"geojson",data:EMPTY});
    S.miniMap.addLayer({id:"mview-center-ring",type:"circle",source:"mview-center",
      layout:{visibility:"none"},paint:{"circle-radius":11,"circle-opacity":0,
        "circle-stroke-color":"#ffffff","circle-stroke-width":2}});
    S.miniMap.addLayer({id:"mview-center-dot",type:"circle",source:"mview-center",
      layout:{visibility:"none"},paint:{"circle-radius":4,"circle-color":"#ffffff",
        "circle-stroke-color":"#152336","circle-stroke-width":2}});
    miniReady = true;
    applyMiniRouteVerdicts();
    applyMiniComparison();
  });
  S.miniMap.on("error", e => console.error("미니맵 오류", e && e.error));
  map.on("move", syncMini);
  map.on("zoom", syncMini);
  syncMini();
}

/* 미니맵 루트 스타일을 메인 지도 모드와 맞춘다. 기여: @marscoolcat */
/* 미니맵 테마. 큰 지도만 밝아지고 미니맵이 검게 남으면 그 자체가 튄다.
   ★ 판정 4색은 큰 지도와 같은 값을 써야 한다. 미니맵 도로가 큰 지도와
     다른 색이면 "같은 구간인데 왜 색이 다르지"가 된다. vColor() 로 맞춘다. */
export function styleMiniTheme(){
  if(!S.miniMap || !S.miniMap.getLayer || !S.miniMap.getLayer("mbase")) return;
  const light = S.lightTheme, rgb = k => `rgb(${vColor(k)})`;
  // 큰 지도와 같은 공급자를 유지하고 브이월드는 테마별 타일 교체를 하지 않는다.
  if(!USE_VWORLD) S.miniMap.getSource("mbase").setTiles(CARTO(light ? "light" : "dark"));
  S.miniMap.setPaintProperty("mbg","background-color", light ? "#e8ebef" : "#0a0d13");
  S.miniMap.setPaintProperty("mbase","raster-opacity",   light ? .9  : .8);
  S.miniMap.setPaintProperty("mbase","raster-saturation",light ? -.15 : -.4);
  for(const id of ["mroute-l","mcompare-verdicts-l"])
    if(S.miniMap.getLayer(id))
      S.miniMap.setPaintProperty(id,"line-color",["match",["get","verdict"],
        "blocked",rgb("blocked"),"needs_cv",rgb("needs_cv"),"clear",rgb("clear"),rgb("unknown")]);
  if(S.miniMap.getLayer("mbnd-l"))
    S.miniMap.setPaintProperty("mbnd-l","line-color", light ? "#4a5568" : "#5c6b82");
  /* 사각형 밑선: 어두운 배경에선 검정, 밝은 배경에선 흰색이라야 떼어 놓인다 */
  if(S.miniMap.getLayer("mview-halo"))
    S.miniMap.setPaintProperty("mview-halo","line-color", light ? "#ffffff" : "#000000");
}

export function styleMiniRoute(){
  if(!S.miniMap || !S.miniMap.getLayer || !S.miniMap.getLayer("mroute-l")) return;
  S.miniMap.setLayoutProperty("mroute-l","visibility",miniVerdictsVisible ? "visible" : "none");
  if(miniComparison){
    S.miniMap.setPaintProperty("mroute-l","line-opacity",1);
    S.miniMap.setPaintProperty("mroute-l","line-width",2);
  } else if(S.dispatchMode){
    S.miniMap.setPaintProperty("mroute-l","line-opacity",["match",["get","verdict"],"clear",1,0.4]);
    S.miniMap.setPaintProperty("mroute-l","line-width",["match",["get","verdict"],"clear",2,1]);
  } else {
    S.miniMap.setPaintProperty("mroute-l","line-opacity",0.9);
    S.miniMap.setPaintProperty("mroute-l","line-width",1.3);
  }
}
