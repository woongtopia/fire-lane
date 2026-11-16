/* 기본 GIS의 선택 차량·사진 근거를 공유 폭 정책에 연결한다.
   AI/사람 판단의 변경 구독과 지도·경로 갱신은 호출자가 담당한다. */
import { S } from "../state.js";
import { onVehicleChange,registeredVehicleId } from "./vehicle.js";
import { ANALYSIS_DEFAULTS } from "../api-client.js";
import { CAUTION_MARGIN_M, WIDTH_DEDUCTION_M, STATUS_WEIGHT,
  demoPassLine, widthEdgePolicy, evaluateWidthOverview } from "../road-assessment/width-policy.js";

export function createVehicleAssessment(onChange,{photoStore=null,manualReview=null,aiEnabled=true,getConfirmedRoadColors=()=>null,
  getIncidentScenarioId=()=>null}={}){
  const host = document.getElementById("veh");
  const controls = host ? document.createElement("section") : null;
  let vehicle = S.vehicle, destroyed = false;
  aiEnabled = Boolean(photoStore && aiEnabled);
  // 보유차량은 기존 중형 기준으로 분석한다. 서버 목록에서 명시적으로 선택한 시험차량만 그 ID로 요청한다.
  const analysisVehicleProfileId=()=>registeredVehicleId(vehicle) ?? ANALYSIS_DEFAULTS.vehicleProfileId;
  const width = () => demoPassLine(vehicle?.width) != null ? vehicle.width : null;
  const describe = () => ({width:width(),required:demoPassLine(width()),
    label:vehicle?.label || "차량 제원 미확인",widthBasis:vehicle?.widthBasis || null,
    widthSource:vehicle?.widthSource || null,aiEnabled});
  const syncReviewVehicle = () => manualReview?.setVehicle({id:vehicle?.id,...describe()});
  const policyOptions = () => ({photoStore:aiEnabled ? photoStore : null,manualReview,
    vehicleProfileId:analysisVehicleProfileId(),sharedWidthComparison:true,
    confirmedRoadColors:aiEnabled ? getConfirmedRoadColors() : null,
    // 신고와 같은 시나리오에 저장된 가상 CCTV 결과만 출동 중 판정에 쓴다(#481).
    incidentScenarioId:aiEnabled ? getIncidentScenarioId() : null});

  if(controls){
    controls.className = "vehicle-assessment";
    controls.setAttribute("aria-label","선택 차량의 도로 폭 비교");
    controls.innerHTML = `<b class="vehicle-assessment-title">선택 차량의 도로 폭 비교</b>
      ${photoStore ? `<label class="vehicle-assessment-ai"><input type="checkbox" ${aiEnabled ? "checked" : ""}>사진 AI 추정 폭 반영</label>` : ""}
      <div class="vehicle-assessment-basis" role="status"></div>
      <p class="vehicle-assessment-source" role="status"></p>
      <details class="vehicle-assessment-rule"><summary>비교 기준</summary>
        <p>잔여 여유 = 원본 비교 폭 − ${WIDTH_DEDUCTION_M}m − 차량 전폭<br>
        빨강 &lt; 0 · 노랑 0~${CAUTION_MARGIN_M} · 초록 &gt; ${CAUTION_MARGIN_M} m<br>
        <span class="vehicle-assessment-missing-rule">회색은 미확인 · 사진 근거가 부족한 도로는 경로에서 제외합니다.</span></p>
        <p>안전 경로 가중치: 초록 ×${STATUS_WEIGHT.clear} · 노랑 ×${STATUS_WEIGHT.needs_cv} · 회색 ×${STATUS_WEIGHT.unknown}<br>
        표시 거리는 실제 도로 길이입니다.</p></details>`;
    /* 판정별 구간 수(.vehicle-assessment-counts)와 사람 판단·미검증 안내 문단은
       2026-10-28 사용자 요청으로 뺐다(DECISIONS §365). 구간 수는 범례(#legend)가 센다. */
    // 차종 제원 로드가 #veh 내부를 다시 그려도 비교 패널을 보존한다.
    // 자리는 #veh-assessment(출발·도착 아래)가 있으면 거기, 없으면 종전처럼 #veh 바로 뒤다(DECISIONS §394).
    const slot = document.getElementById("veh-assessment");
    if(slot) slot.append(controls); else host.after(controls);
  }
  const toggle = controls?.querySelector('input[type="checkbox"]');
  function renderVehicle(){
    if(!controls || destroyed) return;
    const current = describe(),shared=photoStore?.get("")?.source==="shared";
    controls.querySelector(".vehicle-assessment-missing-rule").textContent=shared
      ? `서버 관측이 없는 도로는 도면 폭을 비교합니다. 정적 상태도 미확인이면 회색 ×${STATUS_WEIGHT.unknown}입니다.`
      : "회색은 미확인 · 사진 근거가 부족한 도로는 경로에서 제외합니다.";
    /* 기준을 한 줄에 하나씩 적는다(2026-11-16, DECISIONS §437). 가운뎃점으로 이은 한 문단에서는 숫자를 찾기 어려웠다.
       전폭을 모르면 표 없이 보류 문구만 적는다. 없는 값을 0으로 보이게 하지 않는다. */
    const basis = controls.querySelector(".vehicle-assessment-basis");
    if(current.width == null) basis.textContent = "선택 차량의 전폭 미확인 · 도로 색·경로 계산 보류";
    else {
      const doc = controls.ownerDocument,list = doc.createElement("ul");
      const row = (className,label,value) => {
        const li = doc.createElement("li");li.className = className;li.append(label);
        if(value){ const b = doc.createElement("b");b.textContent = value;li.append(" ",b); }
        list.append(li);
      };
      row("is-name",current.label);
      row("is-value","전폭",`${current.width.toFixed(3)} m`);
      row("is-value","원본 폭 통과선",`${current.required.toFixed(3)} m`);
      for(const note of (current.widthBasis || "").split(" · ").filter(Boolean)) row("is-note",note);
      basis.replaceChildren(list);
    }
  }
  function changeAi(event){
    if(destroyed) return;
    aiEnabled = Boolean(photoStore && event.target.checked);
    syncReviewVehicle();renderVehicle();
    onChange();
  }
  toggle?.addEventListener("change",changeAi);
  const unsubscribe = onVehicleChange(next => {
    if(destroyed) return;
    const usedServerVehicle=vehicle?.widthSource==="catalog" || registeredVehicleId(vehicle);
    vehicle = next;
    if(usedServerVehicle || registeredVehicleId(vehicle)){
      // real에서는 선택 차량의 도로 버전·판단을 조회하고 simulation에서는 다음 촬영에도 같은 ID를 사용한다.
      void photoStore?.setVehicleProfileId?.(analysisVehicleProfileId());
    }
    syncReviewVehicle();
    renderVehicle();
    onChange();
  });
  renderVehicle();
  syncReviewVehicle();

  return {
    captureVehicleProfileId:()=>aiEnabled ? analysisVehicleProfileId() : null,
    options(review=manualReview){ return {edgePolicy:widthEdgePolicy(width(),{...policyOptions(),manualReview:review,forRouting:true})}; },
    describe,
    overview(features){
      syncReviewVehicle();
      return {...evaluateWidthOverview(features,width(),policyOptions()),widthDemo:describe()};
    },
    update(result){
      if(!controls || destroyed) return;
      renderVehicle();
      const features = result?.evaluatedFeatures || [];
      const manualCount = features.filter(feature => feature.properties.demo_manual_decision).length;
      const current = photoStore?.get("");
      const photos = features.filter(feature => ["photo","shared"].includes(feature.properties.demo_width_source)).length;
      const unknown = features.filter(feature => feature.properties.demo_ai_enabled &&
        feature.properties.demo_width_source !== "gis" && feature.properties.demo_effective_verdict === "unknown" &&
        !feature.properties.demo_manual_decision).length;
      controls.querySelector(".vehicle-assessment-source").textContent = !aiEnabled
        ? `도면 폭 비교${manualCount ? " · 유효한 사람 판단 반영" : ""} · 사진 AI 반영 끔`
        : current?.apiAbsent === true && current.connection === "unavailable"
          ? `사진 AI 서버 연결 안 함 · 도면 폭 비교${manualCount ? " · 유효한 사람 판단 반영" : ""}`
        : current?.connection !== "online"
          ? `사진 AI 근거 ${current?.connection === "connecting" || current?.connection === "idle" ? "조회 중" : "연결 실패"} · ${manualCount ? "유효한 사람 판단이 없는 도로는 경로 제외" : "경로 계산 보류"}`
          : `${current.source === "snapshot"
            ? `저장된 AI 분석 결과 · ${new Date(current.snapshotCapturedAt).toLocaleString("ko-KR")} 저장 · 실시간 분석 아님. `
            : current.source==="shared" ? `공통 API ${current.dataset==="simulation" ? "가상" : "현장"} 측정 폭 · 분석 기준 ${current.statusVehicle?.name || "차량 미확인"}. 선택 차량 전폭으로 다시 비교합니다. `
            : current.running ? "사진 AI 분석 중. " : "로컬 AI 분석 결과. "}` +
            `AI 사진 결과 ${photos}구간 · 사진 미확인${current.source==="shared" ? "" : " 제외"} ${unknown}구간. `
            + (current.source==="shared" ? `${current.dataset==="simulation" ? "경로는 도면 폭으로 먼저 안내합니다. 분석이 끝나면 갱신하고, 통행 불가가 확인되면 바로 우회합니다. " : ""}`
              + "서버 관측이 없는 도로는 도면 폭을 사용합니다. 차량 제원이 없으면 비교를 보류합니다." : "사진 없는 도로는 도면 폭을 사용합니다.");
    },
    destroy(){
      if(destroyed) return;
      destroyed = true;
      unsubscribe();
      toggle?.removeEventListener("change",changeAi);
      controls?.remove();
    },
  };
}
