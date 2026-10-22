/* 같은 도로망의 거리 경로와 차량 경로를 비교한다.
   발표 가정은 요청할 때만 계산기에 전달하며 원본 판정·폭은 바꾸지 않는다. */
import { S } from "../state.js";
import { roadWidths, roadWidthTooltipHTML } from "./road-widths.js";
import { PXM, syncRoadLabels } from "../layers/segments.js";
import { NEARBY_CCTV_ROAD_LAYERS } from "../layers/photo-road.js";
import { createRouteOverlay } from "./route-overlay.js";
import { STATUS_WEIGHT, WIDTH_DEDUCTION_M, demoVerdictColor, demoVerdictOpacity, widthTooltipHTML } from "./vehicle-width.js";

// 대인센터부터 실제 도로망으로 계산한다. 도착은 가게 남쪽의 공통 교차점이다.
export const DETOUR_DEMO = Object.freeze({
  from:{ name:"대인119안전센터", sub:"광주광역시 동구 제봉로 210(대인동)", c:[126.914765, 35.154579],
    src:"station" },
  to:{ name:"쭈꾸미잡스 남쪽 교차점", sub:"장동로 · 장동로43번길 만나는 곳", c:[126.926339, 35.147476],
    roadC:[126.926339, 35.147476], src:"presentation" },
  blockedUids:["DM-193292-283547-YR44"],
  openedUids:["DM-193315-283468-1GLE", "DM-193322-283550-1GLE", "DM-193325-283628-1GLE"],
});
const EMPTY = { type:"FeatureCollection", features:[] };
const COLORS = { baseline:"#dbe6f3", vehicle:"#439bff" };
let hiddenVerdictLayer = null;
let routeOverlay = null;
let themeMap = null;
let activeWidthTip = null, unsubscribeWidths = null;
function refreshWidthTip(){
  if(!activeWidthTip) return;
  const {tip, properties, point, map} = activeWidthTip;
  if(tip.style.display !== "block") return;
  const roadId = properties.seg_uid;
  tip.innerHTML = widthTooltipHTML(properties) + roadWidthTooltipHTML(roadId);
  // 방향별 결과가 늘어나도 팝업은 화면 오른쪽·아래 바깥으로 밀리지 않는다.
  const width = globalThis.innerWidth || document.documentElement.clientWidth || 1200;
  const height = globalThis.innerHeight || document.documentElement.clientHeight || 800;
  // 이벤트 좌표는 지도 안의 위치이고 #tip은 body 직속이다.
  // 좁은 화면에서 지도가 상단 패널 아래로 내려간 만큼 보정한다.
  const bounds = map.getContainer?.().getBoundingClientRect();
  const x = point.x + (bounds?.left || 0), y = point.y + (bounds?.top || 0);
  tip.style.maxWidth = Math.max(180, Math.min(340, width-24))+"px";
  tip.style.left = Math.max(8, Math.min(x+14, width-(tip.offsetWidth || 230)-8))+"px";
  tip.style.top = Math.max(8, Math.min(y+14, height-tip.offsetHeight-8))+"px";
}
function updateWidthTip(features){
  if(!activeWidthTip) return;
  const feature = features.find(f => f.properties?.seg_uid === activeWidthTip.properties.seg_uid);
  if(!feature){ clearWidthTip(); return; }
  activeWidthTip.properties = feature.properties;
  refreshWidthTip();
}
function clearWidthTip(){
  activeWidthTip = null;
  const tip = document.getElementById("tip");
  if(tip) tip.style.display = "none";
}
function releaseWidthTips(){
  unsubscribeWidths?.();
  unsubscribeWidths = null;
  clearWidthTip();
}
function syncTheme(){
  for(const id of ["compare-verdicts-line","demo-overview-line"])
    if(themeMap?.getLayer(id)) themeMap.setPaintProperty(id,"line-color",demoVerdictColor());
}
function syncDispatch(){
  for(const id of ["compare-verdicts-line","demo-overview-line"])
    if(themeMap?.getLayer(id)) themeMap.setPaintProperty(id,"line-opacity",demoVerdictOpacity());
}
const esc = s => String(s ?? "").replace(/[&<>\"]/g,
  c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;" }[c]));
const meters = m => Number.isFinite(m) ? (m < 1000 ? `${Math.round(m)} m` : `${(m/1000).toFixed(2)} km`) : "—";
const point = (c, label, color) => ({ type:"Feature", properties:{label,color},
  geometry:{type:"Point",coordinates:c} });
export function initComparison(){
  const map = S.map;
  releaseWidthTips();
  themeMap?.off?.("remove", releaseWidthTips);
  unsubscribeWidths = roadWidths.subscribe(refreshWidthTip);
  map.on("remove", releaseWidthTips);
  themeMap?.off?.("firelane:theme",syncTheme);
  themeMap?.off?.("firelane:dispatch",syncDispatch);
  themeMap = map;
  map.on("firelane:theme",syncTheme);
  map.on("firelane:dispatch",syncDispatch);
  routeOverlay?.destroy();
  routeOverlay = createRouteOverlay(map);
  map.addSource("demo-overview", {type:"geojson",data:EMPTY});
  map.addLayer({id:"demo-overview-line",type:"line",source:"demo-overview",
    layout:{"line-cap":"round","line-join":"round","visibility":"none"},
    paint:{"line-color":demoVerdictColor(),"line-opacity":demoVerdictOpacity(),
      "line-width":["interpolate",["linear"],["zoom"],12,2,16,4,20,8]}});
  // 전체 도로 대신 실제 경로의 부분 형상만 안내선 아래에 칠한다.
  // 최소 화면폭은 축소 상태의 가독성용이며 실제 통행 폭을 바꾸지 않는다.
  map.addSource("compare-verdicts", {type:"geojson",data:EMPTY});
  map.addLayer({id:"compare-verdicts-line",type:"line",source:"compare-verdicts",
    layout:{"line-cap":"round","line-join":"round"},
    paint:{"line-color":demoVerdictColor(),"line-opacity":demoVerdictOpacity(),
      "line-width":["interpolate",["exponential",2],["zoom"],
        ...[12,20].flatMap(z => [z,["max",17,["*",["coalesce",["get","width_min_m"],1],PXM(z)]]])]}});
  for(const layer of ["compare-verdicts-line","demo-overview-line"]){
  map.on("mousemove",layer,e => {
    const p = e.features?.[0]?.properties, tip = document.getElementById("tip");
    if(!tip || !p?.demo_verdict) return;
    activeWidthTip = {tip, properties:p, layer, point:e.point, map};
    tip.style.display = "block";
    refreshWidthTip();
  });
  map.on("mouseleave",layer,() => {
    if(activeWidthTip?.layer === layer) clearWidthTip();
  });
  }
  for(const kind of ["baseline", "vehicle"]){
    map.addSource(`compare-${kind}`, {type:"geojson",data:EMPTY});
    map.addLayer({ id:`compare-${kind}-halo`, type:"line", source:`compare-${kind}`,
      layout:{"line-cap":"round","line-join":"round","visibility":routeOverlay ? "none" : "visible"},
      paint:{"line-color":"#07111f","line-width":kind === "baseline" ? 9 : 11,"line-opacity":0.95,"line-offset":0} });
    map.addLayer({ id:`compare-${kind}-line`, type:"line", source:`compare-${kind}`,
      layout:{"line-cap":"round","line-join":"round","visibility":routeOverlay ? "none" : "visible"},
      paint:{"line-color":COLORS[kind],"line-width":kind === "baseline" ? 4 : 7,"line-offset":0,
        ...(kind === "baseline" ? {"line-dasharray":[3,2]} : {})} });
  }
  // 두 경로가 같은 도로를 써도 뒤에 추가한 테두리가 앞 안내선을 덮지 않는다.
  map.moveLayer?.("compare-baseline-line");
  map.addSource("compare-access", {type:"geojson",data:EMPTY});
  map.addLayer({id:"compare-access-line",type:"line",source:"compare-access",
    paint:{"line-color":["get","color"],"line-width":2,"line-dasharray":[1,2]}});
  map.addSource("compare-points", {type:"geojson",data:EMPTY});
  map.addLayer({id:"compare-points-dot",type:"circle",source:"compare-points",
    paint:{"circle-radius":7,"circle-color":["get","color"],"circle-stroke-color":"#ffffff","circle-stroke-width":2}});
  map.addLayer({id:"compare-points-label",type:"symbol",source:"compare-points",minzoom:18,
    layout:{"text-field":["get","label"],"text-size":15,"text-anchor":"top","text-offset":[0,0.8],"text-allow-overlap":true},
    paint:{"text-color":"#ffffff","text-halo-color":"#101623","text-halo-width":2.5}});
  // 뒤늦게 추가한 데모 판정선 위로 선택 CCTV의 도로를 올리고 CCTV·OD 표지는 그 위에 둔다.
  for(const id of ["cctv-photo-road-halo","cctv-photo-road-line",...NEARBY_CCTV_ROAD_LAYERS])
    if(map.getLayer?.(id)) map.moveLayer?.(id);
  // SVG 경로의 아이콘 마스크 안에서도 native 판정선이 마커를 덮지 않게 한다.
  for(const id of ["m-cctv-sign","od-dot","od-pin"])
    if(map.getLayer?.(id)) map.moveLayer?.(id);
}

function put(id, features){ S.map.getSource?.(id)?.setData({type:"FeatureCollection",features}); }

export function clearComparison({preserveView=false}={}){
  routeOverlay?.clear();
  put("demo-overview",[]);
  if(S.map.getLayer?.("demo-overview-line")) S.map.setLayoutProperty("demo-overview-line","visibility","none");
  if(hiddenVerdictLayer){
    const {map,visibility} = hiddenVerdictLayer;
    if(map.getLayer("seg-l")) map.setLayoutProperty("seg-l","visibility",visibility);
    syncRoadLabels();
    hiddenVerdictLayer = null;
  }
  if(!preserveView) clearWidthTip();
  document.body.classList.remove("route-comparing");
  const key = document.querySelector("#compare-map-key");
  if(key) key.hidden = true;
  for(const id of ["baseline","vehicle","access","points","verdicts"]) put(`compare-${id}`, []);
}

export function drawComparison(result, demo = false,{preserveView=false}={}){
  clearComparison({preserveView});
  if(!result){ clearWidthTip(); return; }
  // 전체 판정선은 숨기고 계산 결과에 포함된 도로만 별도 표시한다.
  hideSourceVerdicts();
  const verdictFeatures = [result.baseline,result.vehicle].flatMap(route => route?.ok ? route.features : []);
  put("compare-verdicts",verdictFeatures);
  updateWidthTip(verdictFeatures);
  document.body.classList.add("route-comparing");
  const accessLines = [], points = [];
  for(const kind of ["baseline", "vehicle"]){
    const route = result[kind];
    if(!route?.ok) continue;
    put(`compare-${kind}`, route.features);
    for(const a of route.access || []){
      for(const f of a.entrancePath || []) accessLines.push({...f,
        properties:{...f.properties,color:COLORS[kind]}});
      if((a.gapDistance ?? a.distance) > 0.5) accessLines.push({type:"Feature",
        properties:{color:COLORS[kind]},geometry:{type:"LineString",
          coordinates:[a.projectedCoordinate || a.roadCoordinate,a.placeCoordinate]}});
      if(a.selection === "entrance") points.push(point(a.roadCoordinate,
        `${kind === "vehicle" ? "소방차" : "비교"} ${a.role === "to" ? "도착" : "출발"} 입구`, COLORS[kind]));
    }
  }
  routeOverlay?.setRoutes({baseline:result.baseline?.ok ? result.baseline.features : [],
    vehicle:result.vehicle?.ok ? result.vehicle.features : []},COLORS);
  if(demo && result.baseline?.ok){
    points.push(
      point([126.92636,35.14842], "서쪽 골목 · 통행 불가 가정", COLORS.baseline),
      point([126.926737,35.14855], result.widthDemo ? "동쪽 골목 · 차량 폭 조건 확인" : "동쪽 골목 · 통행 가능 가정", COLORS.vehicle));
  }
  put("compare-access",accessLines);
  put("compare-points",points);
  const key = mapKey();
  key.innerHTML = `<b>${esc(S.od?.from?.name || "출발")} → ${esc(S.od?.to?.name || "도착")}</b>
    <div><span class="baseline">┄ 일반 내비 방식 <strong>${meters(result.baseline?.meters)}</strong></span>
    <span class="vehicle">━ ${result.widthDemo?.aiEnabled ? "AI 반영 예상 경로" : "소방차 경로"} <strong>${result.vehicle?.ok ? meters(result.vehicle.meters) : "경로 없음"}</strong></span></div>
    <small>${result.widthDemo ? widthBasisHTML(result.widthDemo) : demo ? "CCTV 판정 가정: 서쪽 불가 · 동쪽 가능 / 원래 두 도로는 노랑" : "일반 내비 방식은 거리 기준 시뮬레이션 · 차량 경로는 통행 불가 제외"}<br>경로 아래 = ${result.widthDemo ? widthSourceText(result.widthDemo) : "원자료 판정색"}</small>`;
}

function hideSourceVerdicts(){
  if(!S.map.getLayer?.("seg-l")) return;
  hiddenVerdictLayer = {map:S.map,visibility:S.map.getLayoutProperty("seg-l","visibility") || "visible"};
  S.map.setLayoutProperty("seg-l","visibility","none");
  syncRoadLabels();   // 원자료 판정을 숨길 때 그 위 도로명도 같이 숨긴다
}

function mapKey(){
  let key = document.querySelector("#compare-map-key");
  if(!key){ key = document.createElement("aside"); key.id = "compare-map-key"; document.body.appendChild(key); }
  key.hidden = false;
  return key;
}

export function drawWidthOverview(result,{preserveView=false}={}){
  clearComparison({preserveView});
  // 폭 비교만 적용한다. 관제실의 골목 차단 가정은 두 번째 단계에서 적용한다.
  hideSourceVerdicts();
  const features = result.evaluatedFeatures;
  put("demo-overview",features);
  updateWidthTip(features);
  S.map.setLayoutProperty("demo-overview-line","visibility","visible");
  mapKey().innerHTML = `<b>① 전체 도로 · 차량 폭 판정</b>
    <div>${features.length}개 구간 · 차량 폭을 바꾸면 색이 바뀝니다</div>
    <small>${widthBasisHTML(result.widthDemo)}<br>주변 연결 도로 포함 · 원본 지도와 같은 범위<br>${widthSourceText(result.widthDemo)}<br>확인 후 ② 선택 경로 비교</small>`;
}

function widthSourceText(v){
  return v?.aiEnabled ? `AI 사진 폭 반영 · 미등록 도로는 도면 폭 · 비교 폭 ${WIDTH_DEDUCTION_M}m 단회 차감 · 현장 미검증`
    : `도면 폭 ${WIDTH_DEDUCTION_M}m 단회 차감 시연 · 장애물·회전 조건 미반영`;
}

function widthBasisHTML(v){
  return `${esc(v.label)} · 전폭 ${v.width == null ? "미확인" : v.width.toFixed(3)+" m"} · 원본 폭 통과선 ${v.required == null ? "미확인" : v.required.toFixed(3)+" m"}`;
}

function accessText(route){
  const rows = (route.access || []).filter(a => a.unverified).map(a => {
    const role = a.role === "to" ? "도착" : "출발";
    return a.selection === "entrance"
      ? `${role}: 골목 입구 · 남은 골목 ${meters(a.remainingRoadMeters)} · 시설 위치 차이 ${meters(a.gapDistance)}`
      : `${role}: 시설과 도로 사이 ${meters(a.distance)} 접근 미확인`;
  });
  return rows.length ? `<p class="compare-access-note">${rows.map(esc).join("<br>")}</p>` : "";
}

export function comparisonHTML(result, demo = false){
  if(!result) return "";
  const {baseline,vehicle} = result;
  const manualCount = result.evaluatedFeatures?.filter(f=>f.properties.demo_manual_decision).length || 0;
  const card = (kind, route) => `<article class="compare-card ${kind}">
    <div class="compare-card-head"><b><i></i>${kind === "baseline" ? "일반 내비 방식" : result.widthDemo?.aiEnabled ? "AI 반영 예상 경로" : "소방차 경로"}</b>
      <strong>${route?.ok ? meters(route.meters) : "경로 없음"}</strong></div>
    <p>${kind === "baseline" ? "거리 우선 · 소방차 폭 제한 미적용" : result.widthDemo
      ? manualCount ? "사진·차량 조건과 사람 판단 반영 · 거리×상태 가중치 최소" : result.widthDemo.aiEnabled ? "AI 폭 부족·사진 미확인 제외 · 거리×상태 가중치 최소" : "선택 차량 폭 기준 · 빨강 제외 · 거리×상태 가중치 최소" : demo
      ? "CCTV 확인 결과 가정 · 통행 불가 골목 제외" : route?.costMode === "distance-fallback"
        ? "차량 비용 미적용 · 거리 기준 · 통행 불가 제외" : "현재 중형펌프차 비용 기준 · 통행 불가 제외"}</p>
    ${route?.ok ? `<div class="compare-result">${kind === "baseline"
      ? result.widthDemo && result.widthDemo.required == null ? "차량 폭 미입력 · 제외 구간 미산출"
        : `${result.widthDemo?.aiEnabled && !manualCount ? "폭 부족 구간" : "소방차 제외 구간"} <b>${meters(route.excludedMeters ?? 0)}</b> 포함`
      : `${route.segCount}개 도로 구간`}</div>${result.widthDemo ? routeWidthStats(route) : ""}${accessText(route)}`
      : `<p class="compare-error">${esc(route?.reason || "경로를 계산하지 못했습니다.")}</p>`}
  </article>`;
  const sameEnds = baseline?.ok && vehicle?.ok && baseline.access.every((a,i) =>
    a.roadCoordinate.every((v,j) => Math.abs(v-vehicle.access[i].roadCoordinate[j]) < 1e-9));
  const difference = vehicle?.meters - baseline?.meters;
  return `<div class="compare-cards">${card("baseline",baseline)}${card("vehicle",vehicle)}</div>
    ${manualCount ? `<p class="compare-basis">사람의 임시 판단 ${manualCount}구간 적용 · 가능은 폭 여유를 산출하지 않으므로 회색 ×${STATUS_WEIGHT.unknown} 후보에 포함 · 불가는 제외</p>` : ""}
    ${baseline?.ok && vehicle?.ok ? `<p class="compare-difference">${sameEnds
      ? `같은 도로 출발·도착점 · 거리 차이 <b>${meters(Math.abs(difference))}</b>${Math.abs(difference) < 0.5 ? "" : difference > 0 ? " 더 이동" : " 덜 이동"}`
      : "실제 도로 출발·도착점이 다릅니다. 각 경로의 남은 접근 구간을 확인하세요."}</p>` : ""}
    <p class="compare-basis">${demo ? result.widthDemo ? "관제 확인 상황을 가정한 발표 시나리오입니다.<br>" : "발표 시나리오 · 실제 CCTV 분석 결과가 아닙니다. <br>" : ""}${result.widthDemo ? widthSourceText(result.widthDemo)+`<br>초기 가중치 초록 ${STATUS_WEIGHT.clear}·노랑 ${STATUS_WEIGHT.needs_cv}·회색 ${STATUS_WEIGHT.unknown} 적용 · 표시 거리는 실제 거리<br>` : ""}일반 내비 방식은 거리 기준 시뮬레이션입니다. <br>일방통행·회전제한·실시간 교통 미반영</p>`;
}

function routeWidthStats(route){
  const features = route.features || [];
  const length = verdict => features.filter(f => (f.properties.demo_effective_verdict ?? f.properties.demo_verdict) === verdict)
    .reduce((sum,f) => sum + f.properties.length_m,0);
  const margins = features.map(f => f.properties.demo_margin_m).filter(Number.isFinite);
  return `<p class="compare-width-stats">노랑 ${meters(length("needs_cv"))} · 회색 ${meters(length("unknown"))}<br>${features.some(f=>f.properties.demo_manual_decision) ? "원본 폭 비교의 최소 잔여 여유" : "최소 잔여 여유"} ${margins.length ? Math.min(...margins).toFixed(2)+" m" : "미확인"}</p>`;
}

export function frameComparison(result, detail = false){
  const coordinates = detail ? (result?.focusFeatures || (result?.aiFeatures?.length ? result.aiFeatures : result?.assumedFeatures || [])).flatMap(f => f.geometry.coordinates)
    : [result?.baseline,result?.vehicle].flatMap(r => r?.ok
    ? [...r.features.flatMap(f => f.geometry.coordinates), ...(r.access || []).flatMap(a => [a.placeCoordinate,a.roadCoordinate])] : []);
  if(!coordinates.length) return;
  fitPresentationBounds([
    [Math.min(...coordinates.map(c => c[0])),Math.min(...coordinates.map(c => c[1]))],
    [Math.max(...coordinates.map(c => c[0])),Math.max(...coordinates.map(c => c[1]))],
  ], detail ? 18.8 : 17.6);
}

export function frameWidthOverview(){
  if(S.VIEW?.emdBounds) fitPresentationBounds(S.VIEW.emdBounds,17.6);
}

function fitPresentationBounds(bounds,maxZoom){
  const mapBox = S.map.getContainer?.().getBoundingClientRect();
  const panelBox = document.querySelector("#panel")?.getBoundingClientRect();
  const topPanel = mapBox?.width && panelBox?.width >= mapBox.width-1;
  const padding = {left:40 + (topPanel ? 0 : Math.max(0,(panelBox?.right || 280)-(mapBox?.left || 0))),
    right:40,top:60,bottom:60};
  if(topPanel) padding.top += Math.max(0,panelBox.bottom-mapBox.top);
  const key = document.querySelector("#compare-map-key")?.getBoundingClientRect();
  if(key?.height && mapBox?.height) padding.top = Math.max(padding.top,key.bottom-mapBox.top+24);
  S.map.fitBounds(bounds,{padding,maxZoom,pitch:0,bearing:0,duration:600});
}
