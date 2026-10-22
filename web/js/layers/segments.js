/* Fire-Lane · 세그먼트 레이어 (판정 색·실폭 굵기)
   ────────────────────────────────────────────────────────────
   ★ deck.gl interleaved 레이어는 map.setTerrain() 을 켜면 지형 아래로 묻힌다.
     피킹은 살아 있어 툴팁은 뜨지만 선이 안 보인다. 네이티브 line 은 지형을 따라간다.
   ──────────────────────────────────────────────────────────── */
import { CONFIG } from "../config-access.js";
import { S } from "../state.js";
import { vColor } from "../verdict.js";
import { addJunctionDisplay, syncJunctionDisplay } from "./junction-display.js";

/* 세그먼트 색상 표현식. MapLibre 네이티브 line 으로 그린다.
   ★ deck.gl interleaved 레이어는 map.setTerrain() 을 켜면 지형 아래로 묻힌다.
     피킹은 살아 있어 툴팁은 뜨지만 선이 안 보인다. 네이티브 line 은 지형을 따라간다. */
export const segmentVerdict = () => ["coalesce",["get","demo_effective_verdict"],["get","demo_verdict"],["get","verdict"]];
export const segColor = () => {
  const rgb = c => `rgb(${c[0]},${c[1]},${c[2]})`;
  /* no_cctv 갈색 분기는 제거했다(2025-08 팀 결정).
     CCTV 거리 후보 밖과 관측 연결 미확인은 같은 회색(unknown)을 사용한다.
     범례에 없는 색이 지도에만 남는 상태가 제일 나쁘다는 판단.
     사유 구분은 구간 툴팁(.rsn)과 범례 아래 `.basis-line` 문장이 담당한다. */
  return ["match",segmentVerdict(),
    "blocked", rgb(vColor("blocked")), "needs_cv", rgb(vColor("needs_cv")),
    "clear",   rgb(vColor("clear")),   rgb(vColor("unknown"))];
};
export const segOpacity = () => S.dispatchMode
  ? (S.orthoValidation ? 0.70
      : ["case",["==",segmentVerdict(),"clear"], 1, CONFIG.dispatch.dimAlpha/255])
  : (S.orthoValidation ? 0.70 : 0.92);

/* 선 굵기 = 실제 도로 폭(m).
   MapLibre line-width 는 픽셀이므로 줌별 미터당 픽셀로 환산한다.
   위도 35도 기준 px/m = 256 * 2^z / (40075016 * cos35°) */
export const PXM = z => 256 * Math.pow(2, z) / (40075016 * Math.cos(35.15 * Math.PI/180));
/* 접속부는 좁은 골목부터 그리고 넓은 본선을 위에 둔다.
   도로대장 폭은 그리는 순서에만 사용한다. 판정·실폭·형상은 그대로라
   본선 폭 밖의 골목은 원래 색을 유지한다. 측정 이상치가 순서를 뒤집지 않게
   명목 폭을 우선하고, 없으면 측정 폭을 쓴다. GeoJSON 폭 필드는 유한한 숫자다. */
export const segSortKey = () => ["case",
  [">",["coalesce",["get","road_bt_m"],0],0], ["get","road_bt_m"],
  [">",["coalesce",["get","width_min_m"],0],0], ["get","width_min_m"], 1];
export const segWidth = () => {
  /* 정합 검증에서는 실제 폭을 면처럼 채우지 않고 중심 위치만 확인한다.
     줌을 올려도 영상의 도로 가장자리를 가리지 않도록 고정 화면폭을 쓴다. */
  if(S.orthoValidation)
    return ["interpolate",["linear"],["zoom"],12,1.2,20,2.2];

  const sc = S.dispatchMode ? CONFIG.dispatch.clearWidthScale : 1;
  const f = ["case",["==",segmentVerdict(),"clear"], sc, 1];
  return ["interpolate",["exponential",2],["zoom"],
    12, ["max", 0.8, ["*",["coalesce",["get","width_min_m"],1], f, PXM(12)]],
    20, ["max", 1.2, ["*",["coalesce",["get","width_min_m"],1], f, PXM(20)]]];
};
export function restyleSegments(){
  if(!S.map.getLayer("seg-l")) return;
  S.map.setPaintProperty("seg-l","line-opacity", segOpacity());
  S.map.setPaintProperty("seg-l","line-width",   segWidth());
  syncJunctionDisplay();
}

/* 도로명 라벨. 판정색 선(seg-l) 바로 위에 같은 소스로 띄운다.
   ★ 래스터 타일의 도로명은 seg-l 아래라 판정색에 가려진다. 글자를 판정색
     위에 두되 CONFIG.roadLabel.opacity(0.65)로 눌러 아래 색이 비치게 한다.
   ★ 판정·호버·필터의 단일 판정 레이어는 seg-l 그대로다. 이 레이어는 글자만
     그리고 피킹에 쓰지 않는다. 범례가 seg-l 에 거는 필터는
     syncRoadLabels() 로 따라간다 — 끈 판정의 도로에 이름만 남으면 안 된다. */
export const ROAD_LABEL_LAYER = "seg-label";
export const roadLabelPaint = () => {
  const c = CONFIG.roadLabel, light = S.lightTheme;
  return {"text-color": light ? c.colorLight : c.colorDark,
          "text-halo-color": light ? c.haloLight : c.haloDark,
          "text-halo-width": c.haloWidth,
          "text-opacity": c.opacity};
};
export function addRoadLabels(){
  const c = CONFIG.roadLabel;
  if(!c || S.map.getLayer(ROAD_LABEL_LAYER)) return;
  S.map.addLayer({id:ROAD_LABEL_LAYER,type:"symbol",source:"seg",minzoom:c.fromZoom,
    /* road_name 이 null 인 구간은 글자를 안 만든다. 빈 문자열은 아무것도 안 그린다. */
    layout:{"symbol-placement":"line","symbol-spacing":c.spacing,
      "text-field":["coalesce",["get","road_name"],""],"text-size":c.size,
      "text-max-angle":30,"text-padding":2,"text-letter-spacing":0.02,
      /* viewport — 자리는 선 위에 잡되 글줄 전체를 화면 가로축에 맞춘다.
         상가명(poi-label)과 같은 정렬이라 지도를 돌려도 같이 따라온다.
         map 은 글줄이 도로 방향으로 눕고, viewport-glyph 는 세로 도로에서
         한글이 세로쓰기로 들어가 글자가 90도 누웠다(2026-10-22 사용자 확인). */
      "text-rotation-alignment":"viewport","text-pitch-alignment":"viewport",
      "text-writing-mode":["horizontal"],
      "text-allow-overlap":false,"text-optional":false},
    paint:roadLabelPaint()});
}
/* seg-l 의 필터·표시 여부를 라벨에 복사한다. 범례 토글과 데모의 판정 숨김이 부른다. */
export function syncRoadLabels(){
  const map = S.map;
  if(!map?.getLayer?.(ROAD_LABEL_LAYER) || !map.getLayer("seg-l")) return;
  map.setFilter(ROAD_LABEL_LAYER, map.getFilter("seg-l") || null);
  map.setLayoutProperty(ROAD_LABEL_LAYER,"visibility", map.getLayoutProperty("seg-l","visibility") || "visible");
}

/* ★ 여기 있던 `width(f)` 는 삭제했다. 원본 app.js 에 정의만 있고 호출부가
   0곳이었다 — deck.gl 로 선을 그리던 시절의 잔해다. 지금은 MapLibre
   네이티브 line 이라 굵기를 segWidth() 표현식이 정한다.
   같은 이유로 `zOf()` 와 `POPUP` 도 옮기지 않았다(둘 다 호출부 0곳).
   죽은 코드를 모듈로 옮기면 "쓰이나 보다" 하고 다음 사람이 유지한다. */

/* 세그먼트 — 판정 색상. 지형을 따라간다. */
export function addSegments(seg){
  S.map.addSource("seg",{type:"geojson",data:seg});
  S.map.addLayer({id:"seg-l",type:"line",source:"seg",
    layout:{"line-cap":"round","line-join":"round","line-sort-key":segSortKey()},
    paint:{"line-color":segColor(),"line-opacity":segOpacity(),"line-width":segWidth()}});
  addJunctionDisplay(seg);
  addRoadLabels();
}
