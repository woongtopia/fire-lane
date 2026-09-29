/* 발표 전용 폭 비교. 도면 폭을 빈 통로로 가정하며 ROI 실측 판정이 아니다.
   색 경계: outputs/04_데이터분석설계서.md §5 (0과 0.5m 모두 노랑).
   차량 가산 폭은 기존 CONFIG.vehicleClearance를 passLine()으로 재사용한다.
   주차 장애물 보정·실측 미러 폭·회전 조건은 여기서 만들어 넣지 않는다. */
import { S } from "../state.js";
import { CONFIG } from "../config-access.js";
import { onVehicleChange, passLine } from "../ui/vehicle.js";
import { vColor } from "../verdict.js";

export const CAUTION_MARGIN_M = 0.5;
const MIN_WIDTH = 0.5, MAX_WIDTH = 6; // 입력 가능한 시연 범위이며 차량 제원이 아니다.
const labels = {blocked:"폭 부족 / 차단",needs_cv:"폭 여유 주의",clear:"폭 여유 있음",unknown:"미확인"};
const esc = s => String(s ?? "").replace(/[&<>\"]/g,
  c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const validWidth = w => Number.isFinite(w) && w >= MIN_WIDTH && w <= MAX_WIDTH;
const marginText = n => Number.isFinite(n) ? `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(2)} m` : "—";

export function widthEdgePolicy(width){
  const required = validWidth(width) ? passLine(width) : null;
  return (p,{meters,blocked=false,opened=false}) => {
    const road = typeof p.width_min_m === "number" && Number.isFinite(p.width_min_m)
      && p.width_min_m > 0 ? p.width_min_m : null;
    // 경계의 부동소수점 오차만 정리한다. 입력 폭의 정밀도를 바꾸지 않는다.
    const margin = road != null && required != null ? Math.round((road-required)*1e9)/1e9 : null;
    let verdict = "unknown", reason = "차량 폭 미확인", denied = false;
    let cost = required != null && road != null ? meters : null;
    if(required != null){
      if(blocked){ verdict = "blocked"; reason = "서쪽 골목 차단 가정"; denied = true; }
      else if(road == null) reason = "도로 폭 미확인 · 계산 제외";
      else if(margin < 0){ verdict = "blocked"; reason = "도면 폭이 차량 통과선보다 좁음"; denied = true; }
      else if(p.verdict === "unknown" && !opened) reason = "CCTV 미확인 · 폭상 여유만 계산";
      else {
        verdict = margin <= CAUTION_MARGIN_M ? "needs_cv" : "clear";
        reason = opened ? "동쪽 관제 확인 가정 · 도면 폭 비교" : "도면 폭 비교 시연";
      }
    }
    return {denied,cost,properties:{demo_verdict:verdict,demo_margin_m:margin,
      demo_required_width_m:required,demo_reason:reason}};
  };
}

// 원본 지도와 같은 전체 도로에 폭 조건을 적용한다. 행정동 밖 연결 도로도 포함하며
// 관제 차단 가정은 이 단계에 넣지 않는다.
export function evaluateWidthOverview(features,width){
  const evaluate = widthEdgePolicy(width);
  const evaluatedFeatures = features.map(f => ({
    ...f,properties:{...f.properties,...evaluate(f.properties,{meters:f.properties.length_m}).properties},
  }));
  const displayVerdicts = Object.fromEntries(Object.keys(labels).map(k => [k,0]));
  evaluatedFeatures.forEach(f => displayVerdicts[f.properties.demo_verdict]++);
  return {evaluatedFeatures,displayVerdicts,scopeLabel:"전체 도로 · 주변 연결 도로 포함"};
}

export function demoVerdictColor(){
  return ["match",["coalesce",["get","demo_verdict"],["get","verdict"]],
    ...["blocked","needs_cv","clear"].flatMap(k => [k,`rgb(${vColor(k)})`]),`rgb(${vColor("unknown")})`];
}

// 출동 강조는 현재 차량의 파생 판정에 적용한다. 안내 경로선은 흐리지 않는다.
export function demoVerdictOpacity(){
  return S.dispatchMode ? ["match",["coalesce",["get","demo_verdict"],["get","verdict"]],
    "clear",1,"needs_cv",1,CONFIG.dispatch.dimAlpha/255] : 1;
}

export function widthTooltipHTML(p){
  const verdict = p.demo_verdict || "unknown";
  return `<div class="id">${esc(p.road_name || "도로명 없음")}</div>
    <div class="vd" style="color:rgb(${vColor(verdict)})">${labels[verdict]} · 시연</div>
    <dl><dt>도면 도로 폭</dt><dd>${Number.isFinite(p.width_min_m) ? p.width_min_m.toFixed(2)+" m" : "—"}</dd>
    <dt>차량 통과선</dt><dd>${Number.isFinite(p.demo_required_width_m) ? p.demo_required_width_m.toFixed(3)+" m" : "—"}</dd>
    <dt>잔여 여유</dt><dd>${marginText(p.demo_margin_m)}</dd></dl>
    <div class="basis-v">${esc(p.demo_reason)}<br>주차 장애물·회전 조건 미반영</div>`;
}

export function createVehicleWidthDemo(onChange){
  const host = document.getElementById("veh");
  let width = S.vehicle?.width ?? null, custom = false;
  let profileId = S.vehicle?.id;
  const controls = host ? document.createElement("section") : null;
  if(controls){
    controls.className = "demo-vehicle-width";
    controls.innerHTML = `<div class="demo-width-title"><b>차량 폭 비교 시연</b><span>도면 기준</span></div>
      <div class="demo-width-input"><label for="demo-width-value">전폭</label>
        <div class="demo-width-number"><input id="demo-width-value" type="number" min="${MIN_WIDTH}" max="${MAX_WIDTH}" step="0.5" aria-label="시연 차량 전폭(m)">
          <div class="demo-width-steppers">
            <button type="button" data-width-step="up" aria-label="전폭 0.5m 늘리기">▲</button>
            <button type="button" data-width-step="down" aria-label="전폭 0.5m 줄이기">▼</button>
          </div>
        </div><span>m</span>
      </div>
      <input class="demo-width-slider" type="range" min="${MIN_WIDTH}" max="${MAX_WIDTH}" step="0.005" aria-label="차량 전폭 조절">
      <div class="demo-width-basis" role="status"></div>
      <button class="demo-width-reset" type="button">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
          <path d="M3 3v5h5M21 12A9 9 0 0 0 5.6 5.6L3 8m18 13v-5h-5M3 12a9 9 0 0 0 15.4 6.4L21 16"/>
        </svg><span>선택 차량 폭으로 복원</span>
      </button>
      <p class="demo-width-rule">잔여 여유 = 도면 폭 − 통과선<br>빨강 &lt; 0 · 노랑 0~${CAUTION_MARGIN_M} · 초록 &gt; ${CAUTION_MARGIN_M} m<br>회색은 미확인 후보입니다.</p>
      <div class="demo-width-counts" aria-live="polite"></div>
      <p class="demo-width-note">① 전체 도로의 폭 비교색 확인<br>② 선택 경로와 소방차 우회 비교<br>주차 장애물·회전 조건·노랑/회색 회피 미반영</p>`;
    host.querySelector(".veh-pick")?.after(controls);
  }
  const input = controls?.querySelector('input[type="number"]');
  const slider = controls?.querySelector('input[type="range"]');
  function render({keepInput=false}={}){
    if(!controls) return;
    if(!keepInput) input.value = validWidth(width) ? String(width) : "";
    slider.disabled = !validWidth(width);
    if(validWidth(width)) slider.value = String(width);
    input.setAttribute("aria-invalid",String(!validWidth(width)));
    controls.querySelector(".demo-width-basis").textContent = validWidth(width)
      ? `${custom ? "직접 입력" : "차종 대표 전폭"} ${width.toFixed(3)} m + 가산 ${ (passLine(width)-width).toFixed(2)} m = 통과선 ${passLine(width).toFixed(3)} m`
      : `전폭 ${MIN_WIDTH}~${MAX_WIDTH} m를 입력하세요. 확인되지 않은 제원은 채우지 않습니다.`;
    controls.querySelector(".demo-width-reset").disabled = !validWidth(S.vehicle?.width);
  }
  function apply(value,{keepInput=false}={}){
    width = validWidth(value) ? value : null;
    render({keepInput});
    onChange();
  }
  input?.addEventListener("input",() => { custom = true; apply(input.valueAsNumber,{keepInput:true}); });
  controls?.querySelectorAll("[data-width-step]").forEach(button => {
    button.addEventListener("click",() => {
      if(button.dataset.widthStep === "up") input.stepUp();
      else input.stepDown();
      custom = true; apply(input.valueAsNumber,{keepInput:true});
    });
  });
  slider?.addEventListener("input",() => { custom = true; apply(slider.valueAsNumber); });
  controls?.querySelector(".demo-width-reset").addEventListener("click",() => {
    custom = false; apply(S.vehicle?.width);
  });
  const unsubscribe = onVehicleChange(v => {
    // 느린 제원 로드가 같은 차종의 직접 입력을 덮지 않게 한다.
    if(custom && profileId === v.id){ render({keepInput:true}); return; }
    profileId = v.id; custom = false; apply(v.width);
  });
  render();
  return {
    options(){ return {edgePolicy:widthEdgePolicy(width)}; },
    describe(){ return {width,required:validWidth(width) ? passLine(width) : null,
      label:custom ? "직접 입력 차량" : S.vehicle?.label || "차량 제원 미확인"}; },
    overview(features){ return {...evaluateWidthOverview(features,width),widthDemo:this.describe()}; },
    update(result){
      if(!controls) return;
      const counts = result?.displayVerdicts || Object.fromEntries(Object.keys(labels).map(k => [k,0]));
      const total = Object.values(counts).reduce((sum,n) => sum+n,0);
      controls.querySelector(".demo-width-counts").innerHTML = result
        ? `<b>${result.scopeLabel || "표시 경로"} ${total}구간</b><div>${Object.entries(counts).map(([k,n]) =>
          `<span data-verdict="${k}"><i style="background:rgb(${vColor(k)})"></i>${labels[k]} ${n}</span>`).join("")}</div>`
        : "출발·도착을 선택하면 폭 조건을 비교합니다.";
    },
    destroy(){ unsubscribe(); controls?.remove(); },
  };
}
