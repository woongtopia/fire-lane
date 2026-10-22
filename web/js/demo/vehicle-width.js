/* 발표 전용 폭 비교. 사진 AI 모드는 사진별 추정값을 쓰며 ROI 실측 판정이 아니다.
   색 경계: docs/PRD.md FL 04 (0과 0.3m 모두 노랑).
   비교 폭에서 0.3m를 한 번 차감한다(outputs/04 §3.4, DECISIONS §295).
   주차 장애물 보정·실측 미러 폭·회전 조건은 여기서 만들어 넣지 않는다. */
import { S } from "../state.js";
import { CONFIG } from "../config-access.js";
import { onVehicleChange } from "../ui/vehicle.js";
import { vColor } from "../verdict.js";
import { CAUTION_MARGIN_M, WIDTH_DEDUCTION_M, STATUS_WEIGHT, MIN_WIDTH, MAX_WIDTH,
  WIDTH_VERDICT_LABELS as labels, demoPassLine, widthEdgePolicy, evaluateWidthOverview }
  from "../road-assessment/width-policy.js";
export { CAUTION_MARGIN_M, WIDTH_DEDUCTION_M, STATUS_WEIGHT, demoPassLine,
  widthEdgePolicy, evaluateWidthOverview, widthTooltipHTML } from "../road-assessment/width-policy.js";

const BUTTON_WIDTH_STEP = 0.5, SLIDER_WIDTH_STEP = 0.2;
// 0m 기준 0.2m 격자에서 입력 허용 범위 안의 첫 값은 0.6m다.
const SLIDER_MIN_WIDTH = Number((Math.ceil(MIN_WIDTH/SLIDER_WIDTH_STEP)*SLIDER_WIDTH_STEP).toFixed(9));
const validWidth = width => demoPassLine(width) != null;

export function demoVerdictColor(){
  return ["match",["coalesce",["get","demo_effective_verdict"],["get","demo_verdict"],["get","verdict"]],
    ...["blocked","needs_cv","clear"].flatMap(k => [k,`rgb(${vColor(k)})`]),`rgb(${vColor("unknown")})`];
}

// 출동 강조는 현재 차량의 파생 판정에 적용한다. 안내 경로선은 흐리지 않는다.
export function demoVerdictOpacity(){
  return S.dispatchMode ? ["match",["coalesce",["get","demo_effective_verdict"],["get","demo_verdict"],["get","verdict"]],
    "clear",1,"needs_cv",1,CONFIG.dispatch.dimAlpha/255] : 1;
}

export function createVehicleWidthDemo(onChange,{photoStore=null,aiEnabled=false,manualReview=null}={}){
  const host = document.getElementById("veh");
  let width = S.vehicle?.width ?? null, custom = false;
  let profileId = S.vehicle?.id;
  const controls = host ? document.createElement("section") : null;
  if(controls){
    controls.className = "demo-vehicle-width";
    controls.innerHTML = `<div class="demo-width-title"><b>차량 폭 비교 시연</b><span>${photoStore ? "사진 AI + 도면" : "도면 기준"}</span></div>
      ${photoStore ? `<label class="demo-ai-toggle"><input id="demo-ai-widths" type="checkbox" ${aiEnabled ? "checked" : ""}>사진 AI 추정 폭을 경로에 반영</label><p class="demo-ai-status" role="status"></p>` : ""}
      <div class="demo-width-input"><label for="demo-width-value">전폭</label>
        <div class="demo-width-number"><input id="demo-width-value" type="number" min="${MIN_WIDTH}" max="${MAX_WIDTH}" step="${BUTTON_WIDTH_STEP}" aria-label="시연 차량 전폭(m)">
          <div class="demo-width-steppers">
            <button type="button" data-width-step="up" aria-label="전폭 ${BUTTON_WIDTH_STEP}m 눈금으로 늘리기">▲</button>
            <button type="button" data-width-step="down" aria-label="전폭 ${BUTTON_WIDTH_STEP}m 눈금으로 줄이기">▼</button>
          </div>
        </div><span>m</span>
      </div>
      <input class="demo-width-slider" type="range" min="${SLIDER_MIN_WIDTH}" max="${MAX_WIDTH}" step="${SLIDER_WIDTH_STEP}" aria-label="차량 전폭 조절">
      <div class="demo-width-basis" role="status"></div>
      <button class="demo-width-reset" type="button">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
          <path d="M3 3v5h5M21 12A9 9 0 0 0 5.6 5.6L3 8m18 13v-5h-5M3 12a9 9 0 0 0 15.4 6.4L21 16"/>
        </svg><span>선택 차량 폭으로 복원</span>
      </button>
      <p class="demo-width-rule">잔여 여유 = 원본 비교 폭 − ${WIDTH_DEDUCTION_M}m − 차량 전폭<br>비교 폭에서 ${WIDTH_DEDUCTION_M}m 단회 차감<br>빨강 &lt; 0 · 노랑 0~${CAUTION_MARGIN_M} · 초록 &gt; ${CAUTION_MARGIN_M} m<br>${photoStore ? "회색은 미확인 · AI 사진 미확인은 경로 제외" : "회색은 미확인 후보입니다."}<br>경로 가중치 초록 ×${STATUS_WEIGHT.clear} · 노랑 ×${STATUS_WEIGHT.needs_cv} · 회색 ×${STATUS_WEIGHT.unknown} · 표시 거리는 실제 거리</p>
      <div class="demo-width-counts" aria-live="polite"></div>
      <p class="demo-width-note">① 전체 도로의 폭 비교색 확인<br>② 선택 경로와 소방차 우회 비교<br>${photoStore ? "AI 원본 추정 폭 보존 · 차감 후 비교도 현장 미검증" : "도면 폭의 단회 차감 비교 · 주차 장애물·회전 조건 미반영"}</p>`;
    host.querySelector(".veh-pick")?.after(controls);
  }
  controls?.querySelector("#demo-ai-widths")?.addEventListener("change",event => {
    aiEnabled = event.target.checked; onChange();
  });
  const syncReviewVehicle = () => manualReview?.setVehicle({id:S.vehicle?.id,width,
    required:demoPassLine(width),label:custom ? "직접 입력 차량" : S.vehicle?.label || "차량"});
  const policyOptions = () => {
    syncReviewVehicle();
    return {photoStore:aiEnabled ? photoStore : null,manualReview};
  };
  const input = controls?.querySelector('input[type="number"]');
  const slider = controls?.querySelector('input[type="range"]');
  function render({keepInput=false}={}){
    if(!controls) return;
    if(!keepInput) input.value = validWidth(width) ? String(width) : "";
    slider.disabled = !validWidth(width);
    if(validWidth(width)) slider.value = String(width);
    input.setAttribute("aria-invalid",String(!validWidth(width)));
    controls.querySelector(".demo-width-basis").textContent = validWidth(width)
      ? `${custom ? "직접 입력" : "차종 대표 전폭"} ${width.toFixed(3)} m · 비교 폭 ${WIDTH_DEDUCTION_M.toFixed(2)} m 단회 차감 · 원본 폭 통과선 ${demoPassLine(width).toFixed(3)} m`
      : `전폭 ${MIN_WIDTH}~${MAX_WIDTH} m를 입력하세요. 확인되지 않은 제원은 채우지 않습니다.`;
    controls.querySelector(".demo-width-reset").disabled = !validWidth(S.vehicle?.width);
  }
  function apply(value,{keepInput=false}={}){
    width = validWidth(value) ? value : null;
    syncReviewVehicle();
    render({keepInput});
    onChange();
  }
  input?.addEventListener("input",() => { custom = true; apply(input.valueAsNumber,{keepInput:true}); });
  controls?.querySelectorAll("[data-width-step]").forEach(button => {
    button.addEventListener("click",() => {
      const position = input.valueAsNumber/BUTTON_WIDTH_STEP;
      // 직접 입력·슬라이더 값에서도 누른 방향의 다음 0.5m 눈금으로 이동한다.
      const next = Number.isFinite(position)
        ? (button.dataset.widthStep === "up" ? Math.floor(position)+1 : Math.ceil(position)-1)*BUTTON_WIDTH_STEP
        : MIN_WIDTH;
      custom = true;
      apply(Math.min(MAX_WIDTH,Math.max(MIN_WIDTH,Math.round(next*1e9)/1e9)));
    });
  });
  slider?.addEventListener("input",() => { custom = true; apply(slider.valueAsNumber); });
  slider?.addEventListener("keydown",event => {
    const direction = ["ArrowRight","ArrowUp"].includes(event.key) ? 1
      : ["ArrowLeft","ArrowDown"].includes(event.key) ? -1 : 0;
    if(!direction || event.altKey || event.ctrlKey || event.metaKey || !validWidth(width)) return;
    event.preventDefault();
    if(direction < 0 && width <= SLIDER_MIN_WIDTH || direction > 0 && width >= MAX_WIDTH) return;
    // 브라우저가 range의 3.5를 3.6으로 표시해도 현재 입력 폭에서 다음 격자로 이동한다.
    const position = Math.round(width/SLIDER_WIDTH_STEP*1e9)/1e9;
    const nextIndex = direction > 0 ? Math.floor(position)+1 : Math.ceil(position)-1;
    const next = Math.round(nextIndex*SLIDER_WIDTH_STEP*1e9)/1e9;
    custom = true; apply(Math.min(MAX_WIDTH,Math.max(SLIDER_MIN_WIDTH,next)));
  });
  controls?.querySelector(".demo-width-reset").addEventListener("click",() => {
    custom = false; apply(S.vehicle?.width);
  });
  const unsubscribe = onVehicleChange(v => {
    // 느린 제원 로드가 같은 차종의 직접 입력을 덮지 않게 한다.
    if(custom && profileId === v.id){ render({keepInput:true}); return; }
    profileId = v.id; custom = false; apply(v.width);
  });
  render();
  syncReviewVehicle();
  return {
    options(){ return {edgePolicy:widthEdgePolicy(width,policyOptions())}; },
    describe(){ return {width,aiEnabled:Boolean(photoStore && aiEnabled),required:demoPassLine(width),
      label:custom ? "직접 입력 차량" : S.vehicle?.label || "차량 제원 미확인"}; },
    overview(features){ return {...evaluateWidthOverview(features,width,policyOptions()),widthDemo:this.describe()}; },
    update(result){
      if(!controls) return;
      const manualCount = result?.evaluatedFeatures?.filter(f=>f.properties.demo_manual_decision).length || 0;
      const aiStatus = controls.querySelector(".demo-ai-status");
      if(aiStatus){
        const current = photoStore.get("");
        const features = result?.evaluatedFeatures || [];
        const photos = features.filter(f => f.properties.demo_width_source === "photo").length;
        const unknown = features.filter(f => f.properties.demo_ai_enabled && f.properties.demo_width_source !== "gis"
          && f.properties.demo_effective_verdict === "unknown" && !f.properties.demo_manual_decision).length;
        aiStatus.textContent = !aiEnabled ? manualCount ? "AI 반영 끔 · 도면 폭과 유효한 사람 판단 반영" : "AI 반영 끔 · 도면 폭만 비교 · 고정 차단 가정 없음"
          : current.connection !== "online" ? manualCount ? "AI 서버 미연결 · 유효한 사람 판단이 없는 구간은 계산 제외" : "AI 서버 연결 대기/미연결 · 예상 경로 계산 보류"
          : (current.source === "snapshot"
            ? `저장된 AI 분석 결과 · ${new Date(current.snapshotCapturedAt).toLocaleString("ko-KR")} 저장 · 실시간 분석 아님. `
            : "") + `AI 사진 결과 ${photos}구간 · 사진 미확인 제외 ${unknown}구간. 사진 없는 도로는 도면 폭을 사용합니다.`;
      }
      const counts = result?.displayVerdicts || Object.fromEntries(Object.keys(labels).map(k => [k,0]));
      const total = Object.values(counts).reduce((sum,n) => sum+n,0);
      controls.querySelector(".demo-width-counts").innerHTML = result
        ? `<b>${result.scopeLabel || "표시 경로"} ${total}구간</b><div>${Object.entries(counts).map(([k,n]) =>
          `<span data-verdict="${k}"><i style="background:rgb(${vColor(k)})"></i>${labels[k]} ${n}</span>`).join("")}</div>`
        : "출발·도착을 선택하면 폭 조건을 비교합니다.";
      if(manualCount) controls.querySelector(".demo-width-counts").innerHTML +=
        `<p>사람의 임시 판단 ${manualCount}구간 적용 · 가능 판단은 폭 여유 미확인으로 회색 ×${STATUS_WEIGHT.unknown} 후보에 포함</p>`;
    },
    destroy(){ unsubscribe(); controls?.remove(); },
  };
}
