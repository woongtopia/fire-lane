/* 기본 GIS의 선택 차량·사진 근거를 공유 폭 정책에 연결한다.
   AI/사람 판단의 변경 구독과 지도·경로 갱신은 호출자가 담당한다. */
import { S } from "../state.js";
import { onVehicleChange } from "./vehicle.js";
import { vColor } from "../verdict.js";
import { CAUTION_MARGIN_M, WIDTH_DEDUCTION_M, STATUS_WEIGHT, WIDTH_VERDICT_LABELS,
  demoPassLine, widthEdgePolicy, evaluateWidthOverview } from "../road-assessment/width-policy.js";

const esc = value => String(value ?? "").replace(/[&<>\"]/g,
  character => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[character]));

export function createVehicleAssessment(onChange,{photoStore=null,manualReview=null,aiEnabled=true}={}){
  const host = document.getElementById("veh");
  const controls = host ? document.createElement("section") : null;
  let vehicle = S.vehicle, destroyed = false,serverVehicleSelected=true;
  aiEnabled = Boolean(photoStore && aiEnabled);
  const serverVehicle=()=>aiEnabled && photoStore?.get("")?.source==="shared" ? photoStore.get("").statusVehicle : null;
  const selectedVehicle=()=>{
    const profile=serverVehicleSelected && serverVehicle();
    return profile ? {id:profile.id,label:profile.name,width:profile.input_width_m,
      widthBasis:"공통 API 등록 제원 · 팀 시연 기준",widthSource:"catalog"} : vehicle;
  };
  const width = () => demoPassLine(selectedVehicle()?.width) != null ? selectedVehicle().width : null;
  const describe = () => ({width:width(),required:demoPassLine(width()),
    label:selectedVehicle()?.label || "차량 제원 미확인",widthBasis:selectedVehicle()?.widthBasis || null,
    widthSource:selectedVehicle()?.widthSource || null,aiEnabled});
  const syncReviewVehicle = () => manualReview?.setVehicle({id:selectedVehicle()?.id,...describe()});
  const policyOptions = () => ({photoStore:aiEnabled ? photoStore : null,manualReview,
    vehicleProfileId:serverVehicleSelected ? serverVehicle()?.id : null});

  if(controls){
    controls.className = "vehicle-assessment";
    controls.setAttribute("aria-label","선택 차량의 도로 폭 비교");
    controls.innerHTML = `<b class="vehicle-assessment-title">선택 차량의 도로 폭 비교</b>
      ${photoStore ? `<label class="vehicle-assessment-ai"><input type="checkbox" ${aiEnabled ? "checked" : ""}>사진 AI 추정 폭 반영</label>` : ""}
      <label class="vehicle-assessment-server" hidden><input type="checkbox" checked>공통 API의 시연 기준 차량 사용</label>
      <p class="vehicle-assessment-basis" role="status"></p>
      <p class="vehicle-assessment-source" role="status"></p>
      <details class="vehicle-assessment-rule"><summary>비교 기준</summary>
        <p>잔여 여유 = 원본 비교 폭 − ${WIDTH_DEDUCTION_M}m − 차량 전폭<br>
        빨강 &lt; 0 · 노랑 0~${CAUTION_MARGIN_M} · 초록 &gt; ${CAUTION_MARGIN_M} m<br>
        <span class="vehicle-assessment-missing-rule">회색은 미확인 · 사진 근거가 부족한 도로는 경로에서 제외합니다.</span></p>
        <p>안전 경로 가중치: 초록 ×${STATUS_WEIGHT.clear} · 노랑 ×${STATUS_WEIGHT.needs_cv} · 회색 ×${STATUS_WEIGHT.unknown}<br>
        표시 거리는 실제 도로 길이입니다.</p></details>
      <div class="vehicle-assessment-counts" aria-live="polite"></div>
      <p class="vehicle-assessment-review">CCTV 사진에서 통행 가능/불가를 선택하면 이 탭에 바로 저장하고 경로에 반영합니다. 초기화하거나 사진 근거·차량 조건이 바뀌면 적용을 해제합니다.</p>
      <p class="vehicle-assessment-note">사진 AI 원본 추정 폭은 보존합니다. 사진 밖의 도로·회전 조건·현장 통행은 미검증입니다.</p>`;
    // 차종 제원 로드가 #veh 내부를 다시 그려도 비교 패널을 보존한다.
    host.after(controls);
  }
  const toggle = controls?.querySelector('input[type="checkbox"]');
  const serverToggle=controls?.querySelector(".vehicle-assessment-server input");
  function changeServerVehicle(event){serverVehicleSelected=event.target.checked;syncReviewVehicle();renderVehicle();onChange();}
  serverToggle?.addEventListener("change",changeServerVehicle);
  function renderVehicle(){
    if(!controls || destroyed) return;
    const current = describe();
    controls.querySelector(".vehicle-assessment-server").hidden=!serverVehicle();
    serverToggle.checked=serverVehicleSelected;
    controls.querySelector(".vehicle-assessment-missing-rule").textContent=serverVehicle()
      ? `공통 API의 미관측 도로는 회색 ×${STATUS_WEIGHT.unknown} 후보입니다. 차량 불일치·연결 실패는 계산을 보류합니다.`
      : "회색은 미확인 · 사진 근거가 부족한 도로는 경로에서 제외합니다.";
    controls.querySelector(".vehicle-assessment-basis").textContent = current.width == null
      ? "선택 차량의 전폭 미확인 · 도로 색·경로 계산 보류"
      : `${current.label} · 전폭 ${current.width.toFixed(3)} m · 원본 폭 통과선 ${current.required.toFixed(3)} m`
        + (current.widthBasis ? ` · ${current.widthBasis}` : "");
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
    vehicle = next;
    if(serverVehicle())serverVehicleSelected=false;
    syncReviewVehicle();
    renderVehicle();
    onChange();
  });
  renderVehicle();
  syncReviewVehicle();

  return {
    options(){ return {edgePolicy:widthEdgePolicy(width(),policyOptions())}; },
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
        : current?.connection !== "online"
          ? `사진 AI 근거 ${current?.connection === "connecting" || current?.connection === "idle" ? "조회 중" : "연결 실패"} · ${manualCount ? "유효한 사람 판단이 없는 도로는 경로 제외" : "경로 계산 보류"}`
          : `${current.source === "snapshot"
            ? `저장된 AI 분석 결과 · ${new Date(current.snapshotCapturedAt).toLocaleString("ko-KR")} 저장 · 실시간 분석 아님. `
            : current.source==="shared" ? `공통 API ${current.dataset==="simulation" ? "가상" : "현장"} 분석 · ${current.statusVehicle?.name || "차량 미확인"}. `
            : current.running ? "사진 AI 분석 중. " : "로컬 AI 분석 결과. "}` +
            `AI 사진 결과 ${photos}구간 · 사진 미확인${current.source==="shared" ? "" : " 제외"} ${unknown}구간. `
            + (current.source==="shared" ? "서버 미관측·차량 전폭 불일치는 미확인입니다." : "사진 없는 도로는 도면 폭을 사용합니다.");
      const counts = result?.displayVerdicts || {};
      const total = Object.values(counts).reduce((sum,count) => sum+count,0);
      controls.querySelector(".vehicle-assessment-counts").innerHTML = result
        ? `<b>${esc(result.scopeLabel || "전체 도로")} ${total}구간</b><div>${Object.entries(WIDTH_VERDICT_LABELS).map(([key,label]) =>
          `<span data-verdict="${key}"><i style="background:rgb(${vColor(key)})"></i>${label} ${counts[key] || 0}</span>`).join("")}</div>` +
          (manualCount ? `<p>사람의 임시 판단 ${manualCount}구간 적용 · 통행 가능은 관제자 확인으로 초록 ×${STATUS_WEIGHT.clear} · AI 원본 폭은 보존</p>` : "")
        : "도로 자료를 불러오면 선택 차량의 폭 조건을 비교합니다.";
    },
    destroy(){
      if(destroyed) return;
      destroyed = true;
      unsubscribe();
      toggle?.removeEventListener("change",changeAi);
      serverToggle?.removeEventListener("change",changeServerVehicle);
      controls?.remove();
    },
  };
}
