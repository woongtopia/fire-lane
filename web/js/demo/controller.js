/* 발표 시나리오·비교 버튼은 이 페이지에서만 관리한다.
   공통 OD는 장소 선택을, 공통 계산기는 도로망 계산을 맡는다. */
import { computeRouteComparison, clearRoute } from "../ui/route.js";
import { DETOUR_DEMO, initComparison, drawComparison, clearComparison,
  comparisonHTML, frameComparison, drawWidthOverview, frameWidthOverview } from "./route-comparison.js";
import { S } from "../state.js";
import { createVehicleWidthDemo } from "./vehicle-width.js";

export function createDemoRouteView(context,{autoStart=true,widthDemo=false}={}){
  let active = false, assumed = false, result = null;
  let stage = widthDemo ? "overview" : "routes";
  let preserveView = false;
  initComparison();
  const vehicleWidth = widthDemo ? createVehicleWidthDemo(() => {
    preserveView = true;
    context.refresh({frame:false});
    preserveView = false;
  }) : null;
  const steps = widthDemo ? document.querySelector(".demo-stage-controls") : null;
  const selectStep = e => {
    const next = e.target.closest("[data-demo-stage]")?.dataset.demoStage;
    if(next === "overview" || next === "routes") changeStage(next);
  };
  steps?.addEventListener("click",selectStep);
  S.map.on("remove",() => {
    vehicleWidth?.destroy(); steps?.removeEventListener("click",selectStep);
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
    active = true; assumed = true;
    if(widthDemo) stage = overview ? "overview" : "routes";
    syncStage();
    context.setPoints(structuredClone(DETOUR_DEMO.from),structuredClone(DETOUR_DEMO.to));
  }
  function overview(){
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
        clearComparison(); vehicleWidth?.update(null); return null;
      }
      clearRoute();
      result = computeRouteComparison(from,to,assumed ? DETOUR_DEMO : null,vehicleWidth?.options());
      if(vehicleWidth){
        result.widthDemo = vehicleWidth.describe();
        if(result.widthDemo.required == null){
          result.vehicle = {...result.vehicle,ok:false,features:[],meters:null,
            reason:"차량 폭을 입력하거나 제원이 있는 차량을 선택하세요."};
        }
        vehicleWidth.update(result);
      }
      drawComparison(result,assumed,{preserveView});
      return result.vehicle;
    },
    summaryHTML(){
      return widthDemo && stage === "overview"
        ? '<p class="compare-basis">전체 도로의 폭 비교색을 확인한 뒤 <b>② 선택 경로 비교</b>를 누르세요. 선택한 출발·도착지는 그대로 사용합니다.</p>'
        : result ? comparisonHTML(result,assumed) : "";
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
        ? `<div class="compare-actions compare-view"><button type="button" data-act="compare-frame">전체 경로 보기</button>${assumed ? '<button type="button" data-act="compare-detail">목적지 골목 확대</button>' : ""}</div>` : "";
    },
    frame(){
      if(widthDemo && stage === "overview"){ frameWidthOverview(); return true; }
      if(!result) return false;
      frameComparison(result); return true;
    },
    reset(){
      assumed = false; result = null;
      if(widthDemo){ stage = "overview"; overview(); frameWidthOverview(); }
      else clearComparison();
    },
    handleAction(action){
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
