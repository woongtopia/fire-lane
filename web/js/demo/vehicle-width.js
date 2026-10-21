/* 발표 전용 폭 비교. 사진 AI 모드는 사진별 추정값을 쓰며 ROI 실측 판정이 아니다.
   색 경계: docs/PRD.md FL 04 (0과 0.3m 모두 노랑).
   비교 폭에서 0.3m를 한 번 차감한다(outputs/04 §3.4, DECISIONS §295).
   주차 장애물 보정·실측 미러 폭·회전 조건은 여기서 만들어 넣지 않는다. */
import { S } from "../state.js";
import { CONFIG } from "../config-access.js";
import { onVehicleChange } from "../ui/vehicle.js";
import { vColor } from "../verdict.js";
import { photoWidthObservations } from "./road-widths.js";

// 노랑 상한 정본은 src/firelane/seg/vehicle.py. 이 사본은 tests/test_guards.py가 대조한다.
export const CAUTION_MARGIN_M = 0.3;
// 데모 비교 폭의 단회 차감 정본. 노랑 상한과 별개이며 원본 AI·GIS 폭은 보존한다.
export const WIDTH_DEDUCTION_M = 0.3;
/* 상태 가중치. 정본은 src/firelane/seg/vehicle.py 의 STATUS_WEIGHT 이며 여기 값은
   그 사본이다(tests/test_guards.py 가 대조). 경로 점수는 실제 거리 × 가중치의 합이고
   표시 거리는 실제 거리다(DECISIONS §263). 빨강(blocked)은 가중치가 아니라 제외다. */
export const STATUS_WEIGHT = Object.freeze({clear:1, needs_cv:2, unknown:5});
const MIN_WIDTH = 0.5, MAX_WIDTH = 6; // 입력 가능한 시연 범위이며 차량 제원이 아니다.
const BUTTON_WIDTH_STEP = 0.5, SLIDER_WIDTH_STEP = 0.2;
// 0m 기준 0.2m 격자에서 입력 허용 범위 안의 첫 값은 0.6m다.
const SLIDER_MIN_WIDTH = Number((Math.ceil(MIN_WIDTH/SLIDER_WIDTH_STEP)*SLIDER_WIDTH_STEP).toFixed(9));
const labels = {blocked:"폭 부족 / 차단",needs_cv:"폭 여유 주의",clear:"폭 여유 있음",unknown:"미확인"};
const esc = s => String(s ?? "").replace(/[&<>\"]/g,
  c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const validWidth = w => Number.isFinite(w) && w >= MIN_WIDTH && w <= MAX_WIDTH;
// 차감 전 원본 폭에 필요한 통과선. 잔여 여유 계산에서 다시 빼지 않는다.
export const demoPassLine = width => validWidth(width)
  ? Math.round((width+WIDTH_DEDUCTION_M)*1e9)/1e9 : null;
const marginText = n => Number.isFinite(n) ? `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(2)} m` : "—";

export function widthEdgePolicy(width,{photoStore=null,manualReview=null}={}){
  const required = demoPassLine(width);
  return (p,{meters,blocked=false,opened=false}) => {
    const road = typeof p.width_min_m === "number" && Number.isFinite(p.width_min_m)
      && p.width_min_m > 0 ? p.width_min_m : null;
    const photo = photoStore ? photoWidthObservations(p.seg_uid,road,photoStore) : null;
    // 연결 사진은 각각 비교한다. 가장 좁은 사진은 설명용 근거이며 도로 전체 폭이 아니다.
    const limiting = photo?.observations.reduce((a,b) => !a || b.width_m < a.width_m ? b : a,null);
    const usingPhoto = photo && photo.kind !== "unregistered";
    const effective = usingPhoto ? limiting?.width_m ?? null : road;
    const corrected = effective != null ? Math.round((effective-WIDTH_DEDUCTION_M)*1e9)/1e9 : null;
    // 경계의 부동소수점 오차만 정리한다. 입력 폭의 정밀도를 바꾸지 않는다.
    const margin = corrected != null && required != null ? Math.round((corrected-width)*1e9)/1e9 : null;
    let verdict = "unknown", reason = "차량 폭 미확인", denied = false;
    let cost = required != null && road != null ? meters : null;
    if(required != null){
      if(usingPhoto){
        cost = null;
        reason = photo.reason + " · 미확인 구간은 예상 경로에서 제외";
        if(margin != null && margin < 0){
          verdict = "blocked"; denied = true; cost = meters;
          reason = "연결 사진 중 단회 차감 후 폭이 차량 전폭보다 좁음 · 예상 경로 제외";
        } else if(photo.kind === "complete"){
          verdict = margin <= CAUTION_MARGIN_M ? "needs_cv" : "clear"; cost = meters;
          reason = `연결 사진별 AI 추정 폭에서 ${WIDTH_DEDUCTION_M}m 단회 차감 · 현장 미검증`;
        }
      }
      else if(blocked){ verdict = "blocked"; reason = "서쪽 골목 차단 가정"; denied = true; }
      else if(road == null) reason = "도로 폭 미확인 · 계산 제외";
      else if(margin < 0){ verdict = "blocked"; reason = "도면 폭의 단회 차감 후 폭이 차량 전폭보다 좁음"; denied = true; }
      else if(p.verdict === "unknown" && !opened) reason = "CCTV 미확인 · 폭상 여유만 계산";
      else {
        verdict = margin <= CAUTION_MARGIN_M ? "needs_cv" : "clear";
        reason = opened ? "동쪽 관제 확인 가정 · 도면 폭 비교" : "도면 폭 비교 시연";
      }
    }
    // 통행 후보에만 상태 가중치를 곱한다. 제외(denied)와 미산출(null)은 그대로 둔다.
    const weight = denied || cost == null ? null : STATUS_WEIGHT[verdict];
    if(weight != null) cost = meters*weight;
    const judgment = required != null ? manualReview?.get(p.seg_uid) : null;
    // 사람의 가능 판단은 여유폭을 산출하지 않는다. 시연에서는 기존 회색 비용을
    // 사용해 후보로만 복귀시키고, AI 폭·원본 비교색·사유는 그대로 남긴다.
    const effectiveVerdict = judgment ? judgment.decision === "impassable" ? "blocked" : "unknown" : verdict;
    const effectiveWeight = judgment ? judgment.decision === "passable" ? STATUS_WEIGHT.unknown : null : weight;
    if(judgment){
      denied = judgment.decision === "impassable";
      cost = denied ? null : meters*effectiveWeight;
    }
    return {denied,cost,properties:{demo_verdict:verdict,demo_margin_m:margin,demo_weight:weight,
      demo_effective_verdict:effectiveVerdict,demo_effective_weight:effectiveWeight,
      demo_manual_decision:judgment?.decision ?? null,demo_manual_reason:judgment?.reason ?? null,
      demo_manual_id:judgment?.id ?? null,demo_manual_expires_at:judgment?.expiresAt ?? null,
      demo_required_width_m:required,demo_reason:reason,
      demo_vehicle_width_m:required != null ? width : null,
      demo_width_deduction_m:effective != null ? WIDTH_DEDUCTION_M : null,
      demo_corrected_width_m:corrected,
      demo_width_source:usingPhoto ? limiting ? "photo" : "photo_unavailable" : "gis",
      demo_effective_width_m:effective, demo_ai_enabled:Boolean(photoStore),
      demo_photo_id:limiting?.photo_id ?? null, demo_photo_label:limiting?.label ?? null,
      demo_photo_ids:JSON.stringify(photo?.observations.map(o => o.photo_id) || []),
      demo_photo_count:photo?.observations.length ?? 0, demo_photo_total:photo?.total ?? 0,
      demo_ai_complete:photo?.kind === "complete"}};
  };
}

// 원본 지도와 같은 전체 도로에 폭 조건을 적용한다. 행정동 밖 연결 도로도 포함하며
// 관제 차단 가정은 이 단계에 넣지 않는다.
export function evaluateWidthOverview(features,width,options){
  const evaluate = widthEdgePolicy(width,options);
  const evaluatedFeatures = features.map(f => ({
    ...f,properties:{...f.properties,...evaluate(f.properties,{meters:f.properties.length_m}).properties},
  }));
  const displayVerdicts = Object.fromEntries(Object.keys(labels).map(k => [k,0]));
  evaluatedFeatures.forEach(f => displayVerdicts[f.properties.demo_effective_verdict]++);
  return {evaluatedFeatures,displayVerdicts,scopeLabel:"전체 도로 · 주변 연결 도로 포함"};
}

export function demoVerdictColor(){
  return ["match",["coalesce",["get","demo_effective_verdict"],["get","demo_verdict"],["get","verdict"]],
    ...["blocked","needs_cv","clear"].flatMap(k => [k,`rgb(${vColor(k)})`]),`rgb(${vColor("unknown")})`];
}

// 출동 강조는 현재 차량의 파생 판정에 적용한다. 안내 경로선은 흐리지 않는다.
export function demoVerdictOpacity(){
  return S.dispatchMode ? ["match",["coalesce",["get","demo_effective_verdict"],["get","demo_verdict"],["get","verdict"]],
    "clear",1,"needs_cv",1,CONFIG.dispatch.dimAlpha/255] : 1;
}

export function widthTooltipHTML(p){
  const verdict = p.demo_verdict || "unknown";
  return `<div class="id">${esc(p.road_name || "도로명 없음")}</div>
    ${p.demo_manual_decision ? `<div class="basis-v"><b>사람 판단: ${p.demo_manual_decision === "passable" ? "통행 가능 · 후보 포함(회색 가중치)" : "통행 불가 · 경로 제외"}</b><br>${esc(p.demo_manual_reason)}<br>종료: ${esc(new Date(p.demo_manual_expires_at).toLocaleString("ko-KR"))} · 이 탭의 시연</div>` : ""}
    <div class="vd" style="color:rgb(${vColor(verdict)})">${p.demo_manual_decision ? "원본 폭 비교: " : ""}${labels[verdict]} · 시연</div>
    <dl><dt>도면 도로 폭</dt><dd>${Number.isFinite(p.width_min_m) ? p.width_min_m.toFixed(2)+" m" : "—"}</dd>
    ${p.demo_width_source === "photo" ? `<dt>비교 근거 사진 폭</dt><dd>${p.demo_effective_width_m.toFixed(2)} m</dd><dt>사진 방향</dt><dd>${esc(p.demo_photo_label || "연결 사진")}</dd>` : ""}
    <dt>단회 차감</dt><dd>${Number.isFinite(p.demo_width_deduction_m) ? p.demo_width_deduction_m.toFixed(2)+" m" : "—"}</dd>
    <dt>차감 후 비교 폭</dt><dd>${Number.isFinite(p.demo_corrected_width_m) ? p.demo_corrected_width_m.toFixed(2)+" m" : "—"}</dd>
    <dt>차량 전폭</dt><dd>${Number.isFinite(p.demo_vehicle_width_m) ? p.demo_vehicle_width_m.toFixed(3)+" m" : "—"}</dd>
    <dt title="단회 차감 전 원본 비교 폭에 필요한 폭">차량 통과선</dt><dd>${Number.isFinite(p.demo_required_width_m) ? p.demo_required_width_m.toFixed(3)+" m" : "—"}</dd>
    <dt>잔여 여유</dt><dd>${marginText(p.demo_margin_m)}</dd></dl>
    <div class="basis-v">${esc(p.demo_reason)}<br>${p.demo_ai_enabled ? "사진 없는 도로는 도면 폭 · 사진 밖·회전 조건 미검증" : "주차 장애물·회전 조건 미반영"}</div>`;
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
