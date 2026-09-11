/* Fire-Lane · 가로등 폴
   ════════════════════════════════════════════════════════════
   수치지형도 1:1,000 의 가로등 폴(C0220000) 1,143점. 실제 위치다.

   ★ 왜 가로등이 두 개인가.

       streetlights    46지점 · 573등    공공데이터포털(광주 동구).
                                         **지번 대표점이라 ±50m 오차.**
                                         등 수 · 관리번호는 이쪽이 정본이다
       lightpoles   1,143점              수치지형도. **실제 폴 위치.**
                                         구분만 있고 등 수는 없다

     둘은 같은 것의 다른 판이 아니라 **다른 데이터**다. 위치를 보려면
     이쪽, 등 수를 보려면 저쪽이다. 그래서 46지점 마커를 지우지 않는다.
     대신 그쪽에는 `cover`(위치 오차 원)가 달려 있어 ±50m 를 화면에서
     말해준다.

   ★ 왜 3D 마커가 아닌가.
     `markers.js` 는 시설을 fill-extrusion 으로 세운다. 1,143개를 그렇게
     하면 무겁고, 무엇보다 소화전 11개 · CCTV 104지점과 **위계가 같아진다.**
     가로등은 배경 정보다. `poi.js` 처럼 점으로 깐다.

   ★ 줌 16 아래에서는 그리지 않는다.
     1,143개가 한 화면에 깔리면 그 자체가 소음이 되어 판정선을 가린다.
     이 지도의 결론은 판정이고 가로등은 맥락이다.

   기여 요청: @marscoolcat — 야간 연출의 재료가 여기 있다.
   ════════════════════════════════════════════════════════════ */
import { CONFIG } from "../config-access.js";
import { S } from "../state.js";

/* 폴 색. 정본은 CONFIG.poles.color 다.
   ★ 손딕셔너리를 두지 않는다(결정 83과 같은 이유).
   ★ 2026-09-08 구분별 색을 접었다. 값 하나를 그대로 돌려주므로 함수로 둘
     이유가 옅어 보이지만 남긴다 — 두 레이어(glow · dot)가 같은 출처를
     보게 하는 것이 이 함수의 일이고, 그건 색이 하나여도 마찬가지다.
     구분을 되살릴 때도 여기만 고치면 된다. */
export const poleColorExpr = () => CONFIG.poles.color;

/* [줌, 값, 줌, 값, …] 을 MapLibre interpolate 로 편다.
   ★ config 에 표현식을 직접 쓰지 않는 이유 — config.js 는 UI 담당의 파일이고
     클래식 스크립트다(config-access.js 머리말). 거기에 MapLibre 문법이
     들어가면 라이브러리를 바꿀 때 남의 파일을 고쳐야 한다. 숫자만 둔다. */
const zLerp = (pairs) => ["interpolate", ["linear"], ["zoom"], ...pairs];

/* 밝기 면의 색표. 테마마다 다르다 — 밝은 지면 위에서 옅은 노랑은 묻힌다. */
export const poleHeatRamp = (light) => {
  const h = CONFIG.poles.heat;
  return ["interpolate", ["linear"], ["heatmap-density"],
          ...(light ? h.rampLight : h.ramp)];
};

/* 테마 전환 때 색표만 갈아끼운다. theme.js 가 부른다. */
export function syncPoleHeat(light) {
  const map = S.map;
  if (map && map.getLayer("pole-heat"))
    map.setPaintProperty("pole-heat", "heatmap-color", poleHeatRamp(light));
}

export function addPoles(poles) {
  const map = S.map;
  if (!poles || !poles.features || !poles.features.length) return;

  map.addSource("poles", { type: "geojson", data: poles });

  /* 밝기 면 — "이 동네가 어둡다" 를 줌 아웃에서 보여준다.
     ★ 마스크보다 아래에 넣는다. 위에 넣으면 스코프 밖까지 빛나서
       "관심 밖" 이라는 뜻이 깨지고, 건물 아래라야 빛이 지면에 깔린 것으로
       읽힌다. 기준 레이어가 하나도 없으면 맨 위로 간다 — 그래도 동작은
       하지만 판정선을 덮으므로 순서를 바꿨다면 여기를 확인할 것. */
  const H = CONFIG.poles.heat;
  const under = ["mask-l", "mask-soft-l", "bld-3d", "seg-l"]
    .find(l => map.getLayer(l));
  map.addLayer({
    id: "pole-heat", type: "heatmap", source: "poles",
    maxzoom: H.toZoom,
    paint: {
      /* weight 를 안 준다 = 전부 1. 폴 개수만 세는 것이 지금 규칙이다. */
      "heatmap-radius": zLerp(H.radius),
      "heatmap-intensity": zLerp(H.intensity),
      "heatmap-opacity": zLerp(H.opacity),
      "heatmap-color": poleHeatRamp(S.lightTheme),
    },
  }, under);

  /* 발광 — 야간 테마에서 가로등처럼 보이게. 반투명 큰 원을 아래 깔고
     그 위에 작은 실점을 얹는다. blur 를 쓰지 않는 이유는 MapLibre 의
     circle-blur 가 줌에 따라 크기가 흔들리기 때문이다. */
  map.addLayer({
    id: "pole-glow", type: "circle", source: "poles",
    minzoom: CONFIG.poles.fromZoom,
    paint: {
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 16, 3, 20, 11],
      "circle-color": poleColorExpr(),
      "circle-opacity": 0.18,
      "circle-blur": 0.6,
    },
  });

  map.addLayer({
    id: "pole-dot", type: "circle", source: "poles",
    minzoom: CONFIG.poles.fromZoom,
    paint: {
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 16, 1.2, 20, 2.8],
      "circle-color": poleColorExpr(),
      "circle-stroke-color": CONFIG.poles.haloColor,
      "circle-stroke-width": 0.5,
      "circle-opacity": 0.95,
    },
  });
}

/* 팝업. 속성이 `pole_kind` 하나뿐이라 짧다 —
   ★ 없는 값을 지어내지 않는다. 등 수는 이 데이터에 없다. */
export function bindPolePopups() {
  const map = S.map;
  map.on("click", "pole-dot", e => {
    const p = e.features[0].properties;
    new maplibregl.Popup({ closeButton: false, maxWidth: "220px" })
      .setLngLat(e.lngLat)
      .setHTML(`<div class="pop"><b>${p.pole_kind || "가로등 폴"}</b><br>` +
               `<span class="a">수치지형도 1:1,000 · 실제 폴 위치</span></div>`)
      .addTo(map);
  });
  map.on("mouseenter", "pole-dot", () => map.getCanvas().style.cursor = "pointer");
  map.on("mouseleave", "pole-dot", () => map.getCanvas().style.cursor = "");
}
