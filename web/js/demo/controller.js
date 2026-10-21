/* 발표 시나리오·비교 버튼은 이 페이지에서만 관리한다.
   공통 OD는 장소 선택을, 공통 계산기는 도로망 계산을 맡는다. */
import { computeRouteComparison, clearRoute } from "../ui/route.js";
import { DETOUR_DEMO, initComparison, drawComparison, clearComparison,
  comparisonHTML, frameComparison, drawWidthOverview, frameWidthOverview } from "./route-comparison.js";
import { S } from "../state.js";
import { CONFIG } from "../config-access.js";
import { createVehicleWidthDemo } from "./vehicle-width.js";
import { roadWidths } from "./road-widths.js";
import { createRoutePhotos } from "../ui/route-photos.js";

export function createDemoRouteView(context,{autoStart=true,widthDemo=false,aiWidths=false,roadWidthStore=roadWidths,manualReview=null,photos=null,getCctvIconUrl=()=>""}={}){
  let active = false, assumed = false, result = null;
  let stage = widthDemo ? "overview" : "routes";
  let preserveView = false;
  initComparison();
  const refreshWidths = () => {
    preserveView = true;
    try { context.refresh({frame:false}); } finally { preserveView = false; }
  };
  const routePhotos = photos ? createRoutePhotos({photos,onChange:refreshWidths,getCctvIconUrl,
    onSelectionChange:() => routePhotos.updateSelection(document.querySelector("#od")),
    getNearbyCctvs:() => ({cctvFeatures:S.DATA.cctv?.features,
      radiusM:CONFIG.markers.find(spec => spec.data === "cctv")?.cover?.radius})}) : null;
  const vehicleWidth = widthDemo ? createVehicleWidthDemo(refreshWidths,
    {photoStore:aiWidths ? roadWidthStore : null,aiEnabled:aiWidths,manualReview}) : null;
  const unsubscribeAI = widthDemo && aiWidths ? roadWidthStore.subscribe(refreshWidths) : null;
  const unsubscribeReview = manualReview?.subscribe(refreshWidths);
  const steps = widthDemo ? document.querySelector(".demo-stage-controls") : null;
  const selectStep = e => {
    const next = e.target.closest("[data-demo-stage]")?.dataset.demoStage;
    if(next === "overview" || next === "routes") changeStage(next);
  };
  steps?.addEventListener("click",selectStep);
  S.map.on("remove",() => {
    unsubscribeAI?.(); unsubscribeReview?.(); vehicleWidth?.destroy(); steps?.removeEventListener("click",selectStep);
    routePhotos?.destroy();
  });

  function syncStage(){
    if(!widthDemo) return;
    document.body.classList.toggle("demo-width-overview",stage === "overview");
    for(const id of ["od-pin","od-dot"])
      if(S.map.getLayer?.(id)) S.map.setLayoutProperty(id,"visibility",stage === "overview" ? "none" : "visible");
    steps?.querySelectorAll("[data-demo-stage]").forEach(button =>
      button.setAttribute("aria-pressed",String(button.dataset.demoStage === stage)));
  }
  function changeStage(next){
    stage = next; active = true; syncStage();
    context.refresh({frame:next !== "overview"});
    // 전체 범위는 출발·도착을 비운 뒤에도 다시 볼 수 있다.
    if(next === "overview") frameWidthOverview();
  }
  function showDemo({overview=false}={}){
    // 폭 시연의 예시는 출발·도착만 준비한다. 고정 차단 가정은 폭 재판정을 막는다.
    active = true; assumed = !widthDemo;
    if(widthDemo) stage = overview ? "overview" : "routes";
    syncStage();
    context.setPoints(structuredClone(DETOUR_DEMO.from),structuredClone(DETOUR_DEMO.to));
  }
  function overview(){
    routePhotos?.setRoute(null);
    result = vehicleWidth.overview(S.DATA?.segRaw || []);
    clearRoute();
    drawWidthOverview(result,{preserveView}); vehicleWidth.update(result); syncStage();
    // 공통 OD의 기본 단일 경로로 넘어가지 않도록 이 단계가 처리했음을 돌려준다.
    return {ok:false,code:"overview",features:[],access:[]};
  }
  syncStage();

  return {
    start(){
      if(autoStart) showDemo({overview:widthDemo});
      else if(widthDemo) overview();
    },
    compute({from,to}){
      if(widthDemo && stage === "overview") return overview();
      result = null;
      if(!(active && from && to)){
        routePhotos?.setRoute(null);
        clearComparison(); vehicleWidth?.update(null); return null;
      }
      clearRoute();
      try {
        result = computeRouteComparison(from,to,assumed ? DETOUR_DEMO : null,vehicleWidth?.options());
      } catch(error){
        routePhotos?.setRoute(null);
        clearComparison();
        throw error;
      }
      if(vehicleWidth){
        result.widthDemo = vehicleWidth.describe();
        // 목적지 확대 범위는 통행 가정과 분리한다. 다른 목적지는 해당 경로를 사용한다.
        if(to.roadC?.every((v,i) => v === DETOUR_DEMO.to.roadC[i])){
          const focusUids = new Set([...DETOUR_DEMO.blockedUids,...DETOUR_DEMO.openedUids]);
          result.focusFeatures = result.evaluatedFeatures.filter(f => focusUids.has(f.properties.seg_uid));
        }
        if(result.widthDemo.required == null){
          result.vehicle = {...result.vehicle,ok:false,features:[],meters:null,
            reason:"차량 폭을 입력하거나 제원이 있는 차량을 선택하세요."};
        }
        if(result.widthDemo.aiEnabled && !result.vehicle.ok && result.widthDemo.required != null)
          result.vehicle.reason = "사진·차량 조건과 유효한 사람 판단을 반영한 예상 경로를 찾지 못했습니다. " + (result.vehicle.reason || "");
        result.aiFeatures = result.evaluatedFeatures.filter(f => f.properties.demo_width_source === "photo");
        vehicleWidth.update(result);
      }
      drawComparison(result,assumed,{preserveView});
      routePhotos?.setRoute(result.vehicle,JSON.stringify([from,to]));
      return result.vehicle;
    },
    summaryHTML(){
      return widthDemo && stage === "overview"
        ? '<p class="compare-basis">전체 도로의 폭 비교색을 확인한 뒤 <b>② 선택 경로 비교</b>를 누르세요. 선택한 출발·도착지는 그대로 사용합니다.</p>'
        : result ? comparisonHTML(result,assumed) + (routePhotos?.summaryHTML() || "") : "";
    },
    controlsHTML(){
      return `<div class="compare-actions">
        <button type="button" data-act="compare" aria-pressed="${widthDemo ? stage === "routes" : active}">${widthDemo ? stage === "routes" ? "전체 도로로 돌아가기" : "선택 경로 비교" : active ? "비교 끄기" : "두 경로 비교"}</button>
        <button type="button" data-act="demo">대인센터 → 골목 비교</button>
      </div>
      ${assumed && stage === "routes" ? `<p class="compare-demo-note">두 골목의 원자료는 노랑입니다.<br>${vehicleWidth
        ? "관제 확인 가정: 서쪽 차단 · 동쪽도 차량 폭 조건 적용" : "CCTV 판정 가정: 서쪽 통행 불가 · 동쪽 통행 가능"}<br><button type="button" data-act="demo-off">가정 해제 · ${vehicleWidth ? "도면 폭으로 비교" : "원자료로 비교"}</button></p>` : ""}`;
    },
    viewHTML(){
      return result?.baseline?.ok && result?.vehicle?.ok
        ? `<div class="compare-actions compare-view"><button type="button" data-act="compare-frame">전체 경로 보기</button>${assumed || result.focusFeatures?.length || result.aiFeatures?.length ? '<button type="button" data-act="compare-detail">목적지 골목 확대</button>' : ""}</div>` : "";
    },
    frame(){
      if(widthDemo && stage === "overview"){ frameWidthOverview(); return true; }
      if(!result) return false;
      frameComparison(result); return true;
    },
    reset(){
      assumed = false; result = null;
      routePhotos?.setRoute(null);
      if(widthDemo){ stage = "overview"; overview(); frameWidthOverview(); }
      else clearComparison();
    },
    handleAction(action){
      if(routePhotos?.handleAction(action)) return true;
      switch(action){
        case "overview": if(!widthDemo) return false; changeStage("overview"); break;
        case "routes": if(!widthDemo) return false; changeStage("routes"); break;
        case "compare":
          if(widthDemo) changeStage(stage === "overview" ? "routes" : "overview");
          else { active = !active; assumed = false; context.refresh(); }
          break;
        case "demo": showDemo(); break;
        case "demo-off": assumed = false; context.refresh(); break;
        case "compare-frame": frameComparison(result); break;
        case "compare-detail": frameComparison(result,true); break;
        default: return false;
      }
      return true;
    },
  };
}
