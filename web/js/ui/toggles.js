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
import { makePressable } from "../dom.js";
import { restyleSegments } from "../layers/segments.js";
import { setOrthoValidation } from "./ortho-validation.js";
import { setTheme, syncOrthoView } from "./theme.js";
import { initVehicleSelect } from "./vehicle.js";
import { apartmentImageryLayers } from "../layers/apartments.js";
import { applyMarkerFilter } from "../layers/dispatch-scope.js";

let orthoMaskAutoHidden = false;

function setMaskVisible(on){
  if(S.map.getLayer("mask-l"))
    S.map.setLayoutProperty("mask-l","visibility",on?"visible":"none");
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
  setLayersVisible([spec.id + "-cov-f", spec.id + "-cov-l"], requestedOn && parentOn && spec.cover?.display !== false);
}

/* CCTV 표지판은 두 모드에서 보여 주고 출동 모드에는 소화전도 추가한다.
   기존 표지판 토글 기여: @marscoolcat · 2026-09-01.
   시설 좌표·3D 지주·119 표지판은 유지하고 개별 마커의 숨김도 존중한다.
   초기 로드·마커 토글·출동 전환이 같은 표시 규칙을 사용한다. */
export function syncFacilitySigns(){
  if(!S.map) return;
  for(const [id,modeOn] of [["m-cctv",true],["m-hyd",S.dispatchMode]]){
    const on = modeOn && !S.markerOff.has(id) && !S.orthoValidation;
    setLayersVisible([id+"-sign"],on);
  }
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
    if (m.cover && m.cover.display !== false){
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

  /* 표지판 초기 상태(일반 = CCTV, 출동 = CCTV + 소화전).
     ★ app.js 의 style.load 초기화가 먼저 등록돼 있으므로 addSigns() 다음에
       실행된다. 등록 순서가 곧 실행 순서다. 이 줄을 위로 옮기면 아직 없는
       레이어를 건드려 아무 일도 안 일어난다. */
  map.once("style.load", syncFacilitySigns);
/* 토글. 줄마다 키보드 초점과 Enter·Space 를 붙인다(dom.js makePressable). */
document.querySelectorAll(".row").forEach(r => { makePressable(r); r.onclick = () => {
  const t = r.dataset.t, tg = r.querySelector(".tg");
  const on = !tg.classList.contains("on");
  tg.classList.toggle("on", on);
  if(t==="buildings")
    setLayersVisible(["bld-3d", "building-place-dot", "building-place-label"], on);
  /* 하위 원 토글(m-light-cov 등)은 m- 로 시작하지만 마커가 아니다.
     CONFIG 에 정확히 등록된 id 만 부모 마커로 처리해야 markerOff가 오염되지 않는다. */
  const spec = CONFIG.markers.find(m => m.id === t);
  if(spec){
    /* ★ buildMarkers() 가 properties.kind 에 넣는 값은 spec.id("m-sta" 등)다.
       예전 코드는 이걸 "center"/"station"/"hydrant"/"cctv" 로 바꿔서 필터에 넣었는데,
       그런 값은 데이터에 없으므로 필터가 아무것도 못 걸렀다. 그래서 토글을 꺼도
       3D 마커가 그대로 남고 간판만 사라졌다. t 를 그대로 쓰는 것이 맞다. */
    on ? S.markerOff.delete(t) : S.markerOff.add(t);
    /* 숨긴 마커 + 출동 범위(도착지 150m)를 한 필터로 만든다. layers/dispatch-scope.js 가 정본이다. */
    applyMarkerFilter();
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
    /* 위에서 켠 표지판에 현재 모드의 표시 조건을 마지막으로 적용한다. */
    syncFacilitySigns();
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
    setLayersVisible(apartmentImageryLayers(S.DATA.apartments), on);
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
         복원하거나 검증 중 사용자가 고른 외곽 표시 상태를 적용한다. */
      const maskOn = orthoMaskAutoHidden || Boolean(
        document.querySelector('.row[data-t="mask"] .tg')?.classList.contains("on"));
      setOrthoValidation(false);
      syncFacilitySigns();
      setMaskVisible(maskOn);
      orthoMaskAutoHidden = false;
    }
  }
  if(t==="mask"){
    setMaskVisible(on);
    /* 항공 모드 중 사용자가 직접 바꾼 상태는 종료 시 덮어쓰지 않는다. */
    if(document.querySelector('.row[data-t="ortho"] .tg')?.classList.contains("on"))
      orthoMaskAutoHidden = false;
  }
  if(t==="theme"){ setTheme(on?"light":"dark"); }
  if(t==="dispatch"){
    if(dispatchHandler){
      /* 상황 스위치 모드(2026-10-30). 켜고 끄는 결정은 main.js 의 상황 상태가 한다.
         여기서는 방금 바꾼 .tg 를 되돌리고 요청만 넘긴다. */
      tg.classList.toggle("on", !on);
      dispatchHandler();
      return;
    }
    setDispatchMode(on);
  }
}; });
}

/* 출동 모드 표시를 켜고 끈다. 통행 불가 도로 흐리기·소화전 표지판·반경 원을 한 규칙으로 맞춘다.
   패널 출동 버튼은 .tg 를 감추므로 행 자체에 .on 을 붙여 켜짐을 그린다. */
export function setDispatchMode(on){
  S.dispatchMode = Boolean(on);
  const r = document.querySelector('.row[data-t="dispatch"]');
  r?.classList.toggle("on", S.dispatchMode);
  r?.querySelector(".tg")?.classList.toggle("on", S.dispatchMode);
  CONFIG.markers.filter(m=>m.cover).forEach(m=>{
    const coverOn = S.dispatchMode && !S.markerOff.has(m.id) && m.cover.display !== false;
    setCoverVisible(m, coverOn);
    /* 패널의 하위 토글 표시도 같이 맞춘다. 화면과 스위치가 어긋나면 안 된다. */
    document.querySelector(`.row[data-t="${m.id}-cov"] .tg`)?.classList.toggle("on", coverOn);
  });
  syncFacilitySigns();
  restyleSegments();
  S.map.fire?.("firelane:dispatch",{on:S.dispatchMode});
}

/* 출동 버튼 클릭을 가로챌 처리기. main.js 가 상황 상태(대기·출동 중·종료)로 켜고 끔을 정할 때 등록한다.
   등록하지 않으면 종전처럼 화면 표시 모드 토글로 동작한다. */
let dispatchHandler = null;
export function setDispatchHandler(handler){ dispatchHandler = typeof handler === "function" ? handler : null; }

/* 출동 버튼의 상황 표시. 화면에 글자를 더 적지 않고(2026-10-30 사용자 요청으로 아래 설명 문구를 뺐다)
   버튼 모양(data-situation)과 도움말·접근성 라벨로만 알린다. 라벨은 눌렀을 때의 결과를 적는다. */
export function setDispatchSituation(state){
  const r = document.querySelector('.row[data-t="dispatch"]');
  if(!r) return;
  const text = {
    idle:["출동 대기","출발지와 도착지를 정하면 자동으로 출동이 시작됩니다"],
    active:["출동 중 · 누르면 상황 종료","상황 종료: 사진·도로 상태의 자동 갱신을 멈추고 마지막 사진·경로·판단을 남깁니다"],
    ended:["상황 종료 · 누르면 관제 재개","관제 재개: 같은 출발지·도착지로 사진·도로 상태 갱신을 다시 시작합니다"],
  }[state] || ["출동 모드 켜기/끄기","출동 모드 켜기/끄기"];
  r.dataset.situation = state;
  r.title = text[1]; r.setAttribute("aria-label", text[0]);
  r.setAttribute("aria-disabled", state === "idle" ? "true" : "false");
}
