/* Fire-Lane · 발표 비교 미니맵
   지도 생성·배경·개요·테마는 공통 모듈을 쓰고 비교선·상세 조작만 덧붙인다. */
import { S } from "../state.js";
import { initMiniMap as initOverviewMiniMap, styleMiniTheme, styleMiniRoute } from "../ui/minimap.js";
import { demoVerdictColor, demoVerdictOpacity } from "./vehicle-width.js";

export { styleMiniTheme, styleMiniRoute };

const EMPTY = {type:"FeatureCollection",features:[]};
// 공유 구간에서는 파란 실선 위 흰 점선의 틈으로 두 경로가 함께 보인다.
const COMPARISON_KINDS = ["vehicle","baseline"];
// 주변 위치를 읽기 위한 화면 배율이며 통행 판정·차량 비용에는 쓰지 않는다.
const DETAIL_VIEW = {zoomOffset:2,minZoom:14,maxZoom:16};
let miniComparison = null;
let miniVerdictsVisible = true;
let miniRouteVerdicts = [];
let miniWidthOverview = null;
let miniReady = false;
let syncMiniVisibility = null;

/* 발표용 안내선만 별도 자료로 받는다. 원본 도로의 판정·폭·색은 유지한다.
   미니맵 타일이 늦게 로드돼도 마지막 요청(해제 포함)을 그대로 적용한다. */
export function setMiniComparison(value,{preserveView=false}={}){
  const wasActive = Boolean(miniComparison);
  miniComparison = value;
  applyMiniComparison({preserveView:preserveView && wasActive === Boolean(value)});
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

// null은 전체 폭 시연 해제, 빈 배열은 표시할 자료가 없는 전체 폭 시연이다.
export function setMiniWidthOverview(features){
  miniWidthOverview = features ?? null;
  applyMiniWidthOverview();
  styleMiniRoute();
}

function applyMiniWidthOverview(){
  if(!miniReady || !S.miniMap) return;
  S.miniMap.getSource?.("mwidth-overview")?.setData({type:"FeatureCollection",features:miniWidthOverview || []});
  S.miniMap.setLayoutProperty("mwidth-overview-l","visibility",miniWidthOverview !== null ? "visible" : "none");
}

function applyMiniRouteVerdicts(){
  if(!miniReady || !S.miniMap) return;
  S.miniMap.getSource?.("mcompare-verdicts")?.setData({type:"FeatureCollection",features:miniRouteVerdicts});
  S.miniMap.setLayoutProperty("mcompare-verdicts-l","visibility",miniRouteVerdicts.length ? "visible" : "none");
}

function miniDetailNote(){
  const widthMode = miniRouteVerdicts.some(f => f.properties?.demo_verdict);
  const roads = miniRouteVerdicts.length ? `경로 아래 = ${widthMode ? "차량 폭 비교색 · 시연" : "원자료 판정색"}`
    : miniVerdictsVisible ? "노란 도로 = 원자료 · 안내선은 경로" : "판정색 숨김 · 두 안내 경로만 표시";
  const scenario = miniComparison?.widthDemo?.aiEnabled ? "AI 추정 폭 반영 · 보정 전·현장 미검증" : widthMode ? (miniComparison?.assumed ? "서쪽 차단 가정 · 동쪽도 폭 조건 적용" : "도면 폭 기준 · 관제 사진 연동 전")
    : "서쪽 통행 불가 · 동쪽 통행 가능 가정";
  return `${roads}\n${scenario}\n점 = 큰 지도 중심`;
}

function updateMiniDetailNote(){
  const note = document.querySelector("#minimap .mini-detail-note");
  if(note) note.textContent = miniDetailNote();
}

function applyMiniComparison({preserveView=false}={}){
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
    if(label && !(preserveView && className === "mini-detail-title")) label.textContent = text;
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
  if(active){ if(!preserveView) frameMiniComparison(); }
  else if(!preserveView) mini.fitBounds?.(S.VIEW.emdBounds,{padding:4,bearing:0,pitch:0,duration:0});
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
  miniReady = false;
  initOverviewMiniMap(seg,bnd,{
    onLoad({mini,sync}){
      syncMiniVisibility = sync;
      mini.addSource("mwidth-overview",{type:"geojson",data:EMPTY});
      mini.addLayer({id:"mwidth-overview-l",type:"line",source:"mwidth-overview",
        layout:{"line-cap":"round","line-join":"round","visibility":"none"},
        paint:{"line-color":demoVerdictColor(),"line-width":2,"line-opacity":demoVerdictOpacity()}});
      // 전체 도로망은 숨겨도 두 경로의 원자료 판정색은 안내선 아래에서만 보인다.
      mini.addSource("mcompare-verdicts",{type:"geojson",data:EMPTY});
      mini.addLayer({id:"mcompare-verdicts-l",type:"line",source:"mcompare-verdicts",
        layout:{"line-cap":"round","line-join":"round","visibility":"none"},
        paint:{"line-color":"#5a6272","line-width":9,"line-opacity":demoVerdictOpacity()}});
      for(const kind of COMPARISON_KINDS){
        mini.addSource(`mcompare-${kind}`,{type:"geojson",data:EMPTY});
        mini.addLayer({id:`mcompare-${kind}-l`,type:"line",source:`mcompare-${kind}`,
          layout:{"line-cap":"round","line-join":"round","visibility":"none"},
          paint:{"line-color":"#ffffff","line-width":kind === "baseline" ? 2 : 3,"line-offset":0,
            ...(kind === "baseline" ? {"line-dasharray":[2,1.2]} : {})}});
      }
      // 비교 중 사각형 대신 지도 중심을 표시하며 하단에서 점의 의미를 설명한다.
      mini.addSource("mview-center",{type:"geojson",data:EMPTY});
      mini.addLayer({id:"mview-center-ring",type:"circle",source:"mview-center",
        layout:{visibility:"none"},paint:{"circle-radius":11,"circle-opacity":0,
          "circle-stroke-color":"#ffffff","circle-stroke-width":2}});
      mini.addLayer({id:"mview-center-dot",type:"circle",source:"mview-center",
        layout:{visibility:"none"},paint:{"circle-radius":4,"circle-color":"#ffffff",
          "circle-stroke-color":"#152336","circle-stroke-width":2}});
      miniReady = true;
      applyMiniWidthOverview();
      applyMiniRouteVerdicts();
      applyMiniComparison();
    },
    onMove({mini,map,host,event}){
      const c = map.getCenter();
      const coordinate = Array.isArray(c) ? c.slice(0,2) : [c.lng,c.lat];
      // GPS나 차량 위치가 아니라 실제 큰 지도 카메라의 중심을 표시한다.
      mini.getSource?.("mview-center")?.setData(miniComparison
        ? {type:"FeatureCollection",features:[{type:"Feature",properties:{label:"현재 지도 중심"},
          geometry:{type:"Point",coordinates:coordinate}}]} : EMPTY);
      // 휠 move는 originalEvent가 빠질 수 있어 스크롤 핸들러도 확인한다.
      // 초기 경로 fitBounds와 구분하고 zoom/move 중 move에서만 동기화한다.
      if(miniReady && miniComparison && event?.type === "move" &&
        (event.originalEvent || map.scrollZoom?.isActive())){
        const zoom = Math.max(DETAIL_VIEW.minZoom,
          Math.min(DETAIL_VIEW.maxZoom,map.getZoom()-DETAIL_VIEW.zoomOffset));
        mini.jumpTo({center:c,zoom,bearing:0,pitch:0,
          padding:{top:0,right:0,bottom:0,left:0}});
        const title = document.querySelector("#minimap .mini-detail-title");
        if(title) title.textContent = "현재 지도 주변";
      }
      if(!miniComparison) return false;
      host.classList.add("show");
      return true;
    },
    onTheme({mini}){
      if(mini.getLayer("mwidth-overview-l"))
        mini.setPaintProperty("mwidth-overview-l","line-color",demoVerdictColor());
      if(mini.getLayer("mcompare-verdicts-l"))
        mini.setPaintProperty("mcompare-verdicts-l","line-color",demoVerdictColor());
    },
    onRoute({mini}){
      for(const id of ["mwidth-overview-l","mcompare-verdicts-l"])
        if(mini.getLayer(id)) mini.setPaintProperty(id,"line-opacity",demoVerdictOpacity());
      mini.setLayoutProperty("mroute-l","visibility",miniVerdictsVisible && miniWidthOverview === null ? "visible" : "none");
      if(miniComparison){
        mini.setPaintProperty("mroute-l","line-opacity",1);
        mini.setPaintProperty("mroute-l","line-width",2);
      }
    },
  });
}
