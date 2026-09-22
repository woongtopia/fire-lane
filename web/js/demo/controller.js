/* 발표 시나리오·비교 버튼은 이 페이지에서만 관리한다.
   공통 OD는 장소 선택을, 공통 계산기는 도로망 계산을 맡는다. */
import { computeRouteComparison, clearRoute } from "../ui/route.js";
import { DETOUR_DEMO, initComparison, drawComparison, clearComparison,
  comparisonHTML, frameComparison } from "./route-comparison.js";

export function createDemoRouteView(context,{autoStart=true}={}){
  let active = false, assumed = false, result = null;
  initComparison();

  function showDemo(){
    active = true; assumed = true;
    context.setPoints(structuredClone(DETOUR_DEMO.from),structuredClone(DETOUR_DEMO.to));
  }

  return {
    start(){ if(autoStart) showDemo(); },
    compute({from,to}){
      clearComparison(); result = null;
      if(!(active && from && to)) return null;
      clearRoute();
      result = computeRouteComparison(from,to,assumed ? DETOUR_DEMO : null);
      drawComparison(result,assumed);
      return result.vehicle;
    },
    summaryHTML(){ return result ? comparisonHTML(result,assumed) : ""; },
    controlsHTML(){
      return `<div class="compare-actions">
        <button type="button" data-act="compare" aria-pressed="${active}">${active ? "비교 끄기" : "두 경로 비교"}</button>
        <button type="button" data-act="demo">대인센터 → 골목 비교</button>
      </div>
      ${assumed ? '<p class="compare-demo-note">두 골목의 원자료는 노랑입니다.<br>CCTV 판정 가정: 서쪽 통행 불가 · 동쪽 통행 가능<br><button type="button" data-act="demo-off">가정 해제 · 원자료로 비교</button></p>' : ""}`;
    },
    viewHTML(){
      return result?.baseline?.ok && result?.vehicle?.ok
        ? `<div class="compare-actions compare-view"><button type="button" data-act="compare-frame">전체 경로 보기</button>${assumed ? '<button type="button" data-act="compare-detail">목적지 골목 확대</button>' : ""}</div>` : "";
    },
    frame(){
      if(!result) return false;
      frameComparison(result); return true;
    },
    reset(){ assumed = false; result = null; clearComparison(); },
    handleAction(action){
      switch(action){
        case "compare": active = !active; assumed = false; context.refresh(); break;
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
