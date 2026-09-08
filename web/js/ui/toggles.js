/* Fire-Lane · 좌측 패널 토글
   ════════════════════════════════════════════════════════════
   ★ 마커 토글 행은 CONFIG.markers 가 정본이다. .row 바인딩보다 먼저
     돌아야 한다 — 나중에 넣으면 onclick 이 안 붙는다.
     순서는 config 선언 순서를 뒤집는다(높은 시설이 위로 오게).

   ★ 손딕셔너리를 두지 않는다. 마커를 끌 때 무엇이 딸려 있는지는
     선언(spec.sign / spec.pulse / spec.cover)에서 읽는다.
   ════════════════════════════════════════════════════════════ */
import { CONFIG } from "../config-access.js";
import { S } from "../state.js";
import { restyleSegments } from "../layers/segments.js";
import { setOrthoValidation } from "./ortho-validation.js";
import { setTheme, syncOrthoView } from "./theme.js";
import { styleMiniRoute } from "./minimap.js";
import { initVehicleSelect } from "./vehicle.js";

let orthoMaskAutoHidden = false;

function setMaskVisible(on){
  ["mask-l","mask-soft-l"].forEach(l=>{
    if(S.map.getLayer(l)) S.map.setLayoutProperty(l,"visibility",on?"visible":"none");
  });
  document.querySelector('.row[data-t="mask"] .tg')?.classList.toggle("on", on);
}

function setLayersVisible(ids, on){
  ids.forEach(id=>{
    if(S.map.getLayer(id))
      S.map.setLayoutProperty(id, "visibility", on ? "visible" : "none");
  });
}

/* 반경·오차 원은 하위 토글이 켜져 있어도 부모 마커가 꺼져 있으면 보이면 안 된다. */
function setCoverVisible(spec, requestedOn){
  const parentOn = !S.markerOff.has(spec.id);
  setLayersVisible([spec.id + "-cov-f", spec.id + "-cov-l"], requestedOn && parentOn);
}

/* ── CCTV 표지판은 평시에 끈다 ────────────────────────────────
   기여: @marscoolcat · 2026-09-01

   ★ 왜 끄나. CCTV 지점이 104곳이라 표지판이 상시로 켜져 있으면 노랑 아이콘
     104개가 판정 4색 위를 덮는다. 평시 화면의 주인공은 구간 판정이다.
     반면 출동 모드에서는 CCTV 가 "이 구간 판정을 무엇으로 했는가"의 근거라
     그때는 보이는 편이 낫다.
   ★ 3D 지주는 그대로 둔다. 끄는 것은 꼭대기 표지판뿐이다. 시설이 거기
     있다는 사실 자체는 평시에도 알아야 한다.
   ★ 마커 토글과 출동 모드가 둘 다 이 레이어를 건드리므로 한 함수로 모은다.
     양쪽에서 setLayoutProperty 를 따로 부르면 "출동 모드인데 표지판이 없는"
     상태가 생긴다 — 실제로 그렇게 짰다가 되돌렸다.
   ★ 다른 마커의 표지판(소화전·119)은 평시에도 켜 둔다. 개수가 적고
     인터뷰에서 직접 요청받은 시설이다.
   ──────────────────────────────────────────────────────────── */
export function syncCctvSign(){
  const l = "m-cctv-sign";
  if (!S.map || !S.map.getLayer(l)) return;
  const on = S.dispatchMode && !S.markerOff.has("m-cctv");
  S.map.setLayoutProperty(l, "visibility", on ? "visible" : "none");
}

export function buildToggleRows(){
  const host = document.getElementById("mk-toggles");
  if (!host) return;
  [...CONFIG.markers].reverse().forEach(m => {
    const d = document.createElement("div");
    d.className = "row"; d.dataset.t = m.id;
    d.innerHTML = `<span>${m.label}</span><i class="tg on"></i>`;
    host.appendChild(d);
    /* cover 선언이 있으면 반경 원 하위 토글을 같이 만든다.
       ★ 원의 뜻이 마커마다 달라서(CCTV "이 범위를 본다" / 가로등 "이 안에 있다")
         마커와 따로 켜고 끌 수 있어야 한다. */
    if (m.cover){
      const c = document.createElement("div");
      c.className = "row sub"; c.dataset.t = m.id + "-cov";
      const what = m.cover.radius ? `유효범위 ${m.cover.radius}m` : "위치 오차";
      c.innerHTML = `<span>└ ${what} 원</span><i class="tg"></i>`;
      host.appendChild(c);
    }
  });
}

export function bindToggles(){
  const map = S.map;

  /* 기준 차량 선택. 패널 DOM 만 쓰므로 지도 로드를 기다리지 않는다.
     ★ 원래 자리는 main.js 다 — 그 파일 머리말이 "새 기능은 layers/ 나 ui/ 에
       모듈을 만들고 여기에는 호출 한 줄만 추가한다"고 스스로 규정하고 있다.
       main.js 는 GIS 담당 파일이라 여기서 부르고 있다. 한 줄 옮길 수 있게
       되면 옮길 것. */
  initVehicleSelect();

  /* CCTV 표지판 초기 상태(평시 = 꺼짐).
     ★ main.js 의 map.on("load") 가 먼저 등록돼 있으므로 addSigns() 다음에
       실행된다. 등록 순서가 곧 실행 순서다. 이 줄을 위로 옮기면 아직 없는
       레이어를 건드려 아무 일도 안 일어난다. */
  map.on("load", syncCctvSign);
/* 토글 */
document.querySelectorAll(".row").forEach(r => r.onclick = () => {
  const t = r.dataset.t, tg = r.querySelector(".tg");
  const on = !tg.classList.contains("on");
  tg.classList.toggle("on", on);
  if(t==="buildings") S.map.setLayoutProperty("bld-3d","visibility",on?"visible":"none");
  /* 하위 원 토글(m-light-cov 등)은 m- 로 시작하지만 마커가 아니다.
     CONFIG 에 정확히 등록된 id 만 부모 마커로 처리해야 markerOff가 오염되지 않는다. */
  const spec = CONFIG.markers.find(m => m.id === t);
  if(spec){
    /* ★ buildMarkers() 가 properties.kind 에 넣는 값은 spec.id("m-sta" 등)다.
       예전 코드는 이걸 "center"/"station"/"hydrant"/"cctv" 로 바꿔서 필터에 넣었는데,
       그런 값은 데이터에 없으므로 필터가 아무것도 못 걸렀다. 그래서 토글을 꺼도
       3D 마커가 그대로 남고 간판만 사라졌다. t 를 그대로 쓰는 것이 맞다. */
    on ? S.markerOff.delete(t) : S.markerOff.add(t);
    S.map.setFilter("mk-3d", S.markerOff.size
      ? ["!",["in",["get","kind"],["literal",[...S.markerOff]]]] : null);
    /* 마커를 끄면 딸린 것들도 같이 숨긴다. 안 그러면 간판만 공중에 남는다.
       ★ 손딕셔너리를 두지 않는다. 무엇이 딸려 있는지는 선언에서 읽는다. */
    [ ...(spec.sign  ? [t + "-sign"] : []),
      ...(spec.pulse ? ["hyd-pulse","hyd-pulse2"] : []),
      ...(spec.linkedLayers || []) ]
      .forEach(l=>{ if(S.map.getLayer(l)) S.map.setLayoutProperty(l,"visibility",on?"visible":"none"); });
    if(spec.cover){
      const coverToggle = document.querySelector(`.row[data-t="${t}-cov"] .tg`);
      if(!on) coverToggle?.classList.remove("on");
      /* 부모를 다시 켜도 하위 토글이 꺼져 있으면 원은 되살리지 않는다. */
      setCoverVisible(spec, Boolean(on && coverToggle?.classList.contains("on")));
    }
    /* ★ 위 forEach 가 표지판을 마커와 같이 켜 버린다. CCTV 만 평시 규칙으로
       다시 덮는다. 순서가 중요하다 — 앞에 두면 forEach 가 도로 켠다. */
    syncCctvSign();
  }
  /* 반경 원 하위 토글. m-cctv-cov / m-light-cov 처럼 마커 id + "-cov" 다. */
  if(t.endsWith("-cov")){
    const parentId = t.slice(0, -4);
    const parentSpec = CONFIG.markers.find(m => m.id === parentId && m.cover);
    if(parentSpec){
      /* 부모가 꺼져 있을 때는 하위 토글만 단독으로 켤 수 없다. */
      if(S.markerOff.has(parentId)) tg.classList.remove("on");
      setCoverVisible(parentSpec, on);
    }
  }
  if(t==="ortho"){
    S.map.setLayoutProperty("ortho","visibility",on?"visible":"none");
    /* 스코프 마스크가 영상을 검게 덮지 않게 하고, 빈 타일에는
       기존 배경이 남도록 한다. */
    syncOrthoView(on);
    /* 정사영상을 확인할 때는 스코프 가리개를 자동으로 내린다.
       항공 모드를 끌 때는 원래 켜져 있었던 경우에만 복원한다. */
    if(on){
      const maskOn = document.querySelector('.row[data-t="mask"] .tg')?.classList.contains("on");
      orthoMaskAutoHidden = Boolean(maskOn);
      if(maskOn) setMaskVisible(false);
      setOrthoValidation(true);
    } else {
      /* 검증 모드가 저장한 레이어를 먼저 복원한 뒤, 자동으로 내린 마스크를
         마지막에 올린다. 순서를 바꾸면 저장된 "숨김"이 마스크를 다시 끈다. */
      setOrthoValidation(false);
      if(orthoMaskAutoHidden){
        setMaskVisible(true);
        orthoMaskAutoHidden = false;
      }
    }
  }
  if(t==="poi"){ ["poi-dot","poi-label"].forEach(l=>S.map.setLayoutProperty(l,"visibility",on?"visible":"none")); }
  if(t==="mask"){
    setMaskVisible(on);
    /* 항공 모드 중 사용자가 직접 바꾼 상태는 종료 시 덮어쓰지 않는다. */
    if(document.querySelector('.row[data-t="ortho"] .tg')?.classList.contains("on"))
      orthoMaskAutoHidden = false;
  }
  if(t==="theme"){ setTheme(on?"light":"dark"); }
  if(t==="terrain"){
    try {
      S.map.setTerrain(on ? {source:"dem", exaggeration:CONFIG.terrain.exaggeration} : null);
      /* 지형을 켜고 끄면 MapLibre 가 레이어를 다시 올린다.
         그 과정에서 페인트 표현식이 초기화될 수 있어 다시 칠한다. */
      restyleSegments();
    } catch(e){ console.warn("지형 전환 실패", e); }
  }
  if(t==="dispatch"){
    S.dispatchMode = on;
    document.getElementById("dispatch-fab")?.classList.toggle("on", on);
    CONFIG.markers.filter(m=>m.cover).forEach(m=>{
      const coverOn = on && !S.markerOff.has(m.id);
      setCoverVisible(m, coverOn);
      /* 패널의 하위 토글 표시도 같이 맞춘다. 화면과 스위치가 어긋나면 안 된다. */
      document.querySelector(`.row[data-t="${m.id}-cov"] .tg`)?.classList.toggle("on", coverOn);
    });
    /* CCTV 표지판을 함께 켠다. 출동 모드에서는 판정 근거가 보여야 한다. */
    syncCctvSign();
    restyleSegments();
    styleMiniRoute();
  }
});
}

/* 우하단 플로팅 버튼 — 좌측 출동 모드 토글과 연동. 기여: @marscoolcat */
export function bindDispatchFab(){
  document.getElementById("dispatch-fab")?.addEventListener("click",
    () => document.querySelector(".row.dispatch")?.click());
}
