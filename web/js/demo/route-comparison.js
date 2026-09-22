/* 같은 도로망의 거리 경로와 차량 경로를 비교한다.
   발표 가정은 요청할 때만 계산기에 전달하며 원본 판정·폭은 바꾸지 않는다. */
import { S } from "../state.js";
import { PXM, segColor } from "../layers/segments.js";
import { setMiniComparison, setMiniVerdictsVisible, setMiniRouteVerdicts } from "./minimap.js";
import { createRouteOverlay } from "./route-overlay.js";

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
function syncTheme(){
  if(themeMap?.getLayer("compare-verdicts-line"))
    themeMap.setPaintProperty("compare-verdicts-line","line-color",segColor());
}
const esc = s => String(s ?? "").replace(/[&<>\"]/g,
  c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;" }[c]));
const meters = m => Number.isFinite(m) ? (m < 1000 ? `${Math.round(m)} m` : `${(m/1000).toFixed(2)} km`) : "—";
const point = (c, label, color) => ({ type:"Feature", properties:{label,color},
  geometry:{type:"Point",coordinates:c} });
export function initComparison(){
  const map = S.map;
  themeMap?.off?.("firelane:theme",syncTheme);
  themeMap = map;
  map.on("firelane:theme",syncTheme);
  routeOverlay?.destroy();
  routeOverlay = createRouteOverlay(map);
  // 전체 도로 대신 실제 경로의 부분 형상만 안내선 아래에 칠한다.
  // 최소 화면폭은 축소 상태의 가독성용이며 실제 통행 폭을 바꾸지 않는다.
  map.addSource("compare-verdicts", {type:"geojson",data:EMPTY});
  map.addLayer({id:"compare-verdicts-line",type:"line",source:"compare-verdicts",
    layout:{"line-cap":"round","line-join":"round"},
    paint:{"line-color":segColor(),"line-opacity":1,
      "line-width":["interpolate",["exponential",2],["zoom"],
        ...[12,20].flatMap(z => [z,["max",17,["*",["coalesce",["get","width_min_m"],1],PXM(z)]]])]}});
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
}

function put(id, features){ S.map.getSource?.(id)?.setData({type:"FeatureCollection",features}); }

export function clearComparison(){
  routeOverlay?.clear();
  if(hiddenVerdictLayer){
    const {map,visibility} = hiddenVerdictLayer;
    if(map.getLayer("seg-l")) map.setLayoutProperty("seg-l","visibility",visibility);
    hiddenVerdictLayer = null;
  }
  setMiniVerdictsVisible(true);
  setMiniRouteVerdicts([]);
  setMiniComparison(null);
  document.body.classList.remove("route-comparing");
  const key = document.querySelector("#compare-map-key");
  if(key) key.hidden = true;
  for(const id of ["baseline","vehicle","access","points","verdicts"]) put(`compare-${id}`, []);
}

export function drawComparison(result, demo = false){
  clearComparison();
  if(!result) return;
  // 전체 판정선은 숨기고 계산 결과에 포함된 도로만 별도 표시한다.
  if(S.map.getLayer?.("seg-l")){
    hiddenVerdictLayer = {map:S.map,visibility:S.map.getLayoutProperty("seg-l","visibility") || "visible"};
    S.map.setLayoutProperty("seg-l","visibility","none");
  }
  setMiniVerdictsVisible(false);
  const verdictFeatures = [result.baseline,result.vehicle].flatMap(route => route?.ok ? route.features : []);
  put("compare-verdicts",verdictFeatures);
  setMiniRouteVerdicts(verdictFeatures);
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
  if(demo && result.baseline?.ok && result.vehicle?.ok){
    points.push(
      point([126.92636,35.14842], "서쪽 골목 · 통행 불가 가정", COLORS.baseline),
      point([126.926737,35.14855], "동쪽 골목 · 통행 가능 가정", COLORS.vehicle));
    setMiniComparison({baseline:result.baseline.features,vehicle:result.vehicle.features,
      focusFeatures:result.assumedFeatures,colors:COLORS});
  }
  put("compare-access",accessLines);
  put("compare-points",points);
  let key = document.querySelector("#compare-map-key");
  if(!key){ key = document.createElement("aside"); key.id = "compare-map-key"; document.body.appendChild(key); }
  key.hidden = false;
  key.innerHTML = `<b>${esc(S.od?.from?.name || "출발")} → ${esc(S.od?.to?.name || "도착")}</b>
    <div><span class="baseline">┄ 일반 내비 방식 <strong>${meters(result.baseline?.meters)}</strong></span>
    <span class="vehicle">━ 소방차 경로 <strong>${meters(result.vehicle?.meters)}</strong></span></div>
    <small>${demo ? "CCTV 판정 가정: 서쪽 불가 · 동쪽 가능 / 원래 두 도로는 노랑" : "일반 내비 방식은 거리 기준 시뮬레이션 · 차량 경로는 통행 불가 제외"}<br>경로 아래 = 원자료 판정색</small>`;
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
  const card = (kind, route) => `<article class="compare-card ${kind}">
    <div class="compare-card-head"><b><i></i>${kind === "baseline" ? "일반 내비 방식" : "소방차 경로"}</b>
      <strong>${route?.ok ? meters(route.meters) : "경로 없음"}</strong></div>
    <p>${kind === "baseline" ? "거리 우선 · 소방차 폭 제한 미적용" : demo
      ? "CCTV 확인 결과 가정 · 통행 불가 골목 제외" : route?.costMode === "distance-fallback"
        ? "차량 비용 미적용 · 거리 기준 · 통행 불가 제외" : "현재 중형펌프차 비용 기준 · 통행 불가 제외"}</p>
    ${route?.ok ? `<div class="compare-result">${kind === "baseline"
      ? `소방차 제외 구간 <b>${meters(route.excludedMeters ?? 0)}</b> 포함`
      : `${route.segCount}개 도로 구간`}</div>${accessText(route)}`
      : `<p class="compare-error">${esc(route?.reason || "경로를 계산하지 못했습니다.")}</p>`}
  </article>`;
  const sameEnds = baseline?.ok && vehicle?.ok && baseline.access.every((a,i) =>
    a.roadCoordinate.every((v,j) => Math.abs(v-vehicle.access[i].roadCoordinate[j]) < 1e-9));
  return `<div class="compare-cards">${card("baseline",baseline)}${card("vehicle",vehicle)}</div>
    ${baseline?.ok && vehicle?.ok ? `<p class="compare-difference">${sameEnds
      ? `같은 도로 출발·도착점 · 거리 차이 <b>${meters(Math.abs(vehicle.meters-baseline.meters))}</b>${vehicle.meters >= baseline.meters ? " 더 이동" : " 덜 이동"}`
      : "실제 도로 출발·도착점이 다릅니다. 각 경로의 남은 접근 구간을 확인하세요."}</p>` : ""}
    <p class="compare-basis">${demo ? "발표 시나리오 · 실제 CCTV 분석 결과가 아닙니다. <br>" : ""}일반 내비 방식은 거리 기준 시뮬레이션입니다. <br>일방통행·회전제한·실시간 교통 미반영</p>`;
}

export function frameComparison(result, detail = false){
  const coordinates = detail ? (result?.assumedFeatures || []).flatMap(f => f.geometry.coordinates)
    : [result?.baseline,result?.vehicle].flatMap(r => r?.ok
    ? [...r.features.flatMap(f => f.geometry.coordinates), ...(r.access || []).flatMap(a => [a.placeCoordinate,a.roadCoordinate])] : []);
  if(!coordinates.length) return;
  const mapBox = S.map.getContainer?.().getBoundingClientRect();
  const panelBox = document.querySelector("#panel")?.getBoundingClientRect();
  const topPanel = mapBox?.width && panelBox?.width >= mapBox.width-1;
  const padding = {left:40 + (topPanel ? 0 : Math.max(0,(panelBox?.right || 280)-(mapBox?.left || 0))),
    right:40,top:60,bottom:60};
  if(topPanel) padding.top += Math.max(0,panelBox.bottom-mapBox.top);
  const key = document.querySelector("#compare-map-key")?.getBoundingClientRect();
  if(key?.height && mapBox?.height) padding.top = Math.max(padding.top,key.bottom-mapBox.top+24);
  S.map.fitBounds([
    [Math.min(...coordinates.map(c => c[0])),Math.min(...coordinates.map(c => c[1]))],
    [Math.max(...coordinates.map(c => c[0])),Math.max(...coordinates.map(c => c[1]))],
  ], {padding,maxZoom:detail ? 18.8 : 17.6,pitch:0,bearing:0,duration:600});
}
