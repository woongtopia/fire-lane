/* 기본 GIS의 선택 차량·사진 근거를 공유 폭 정책에 연결한다.
   AI/사람 판단의 변경 구독과 지도·경로 갱신은 호출자가 담당한다. */
import { S } from "../state.js";
import { onVehicleChange } from "./vehicle.js";
import { CAUTION_MARGIN_M, WIDTH_DEDUCTION_M, STATUS_WEIGHT,
  demoPassLine, widthEdgePolicy, evaluateWidthOverview } from "../road-assessment/width-policy.js";

export function createVehicleAssessment(onChange,{photoStore=null,manualReview=null,aiEnabled=true}={}){
  const host = document.getElementById("veh");
  const controls = host ? document.createElement("section") : null;
  let vehicle = S.vehicle, destroyed = false,serverVehicleSelected=true;
  let profileOptionsKey=null;
  aiEnabled = Boolean(photoStore && aiEnabled);
  const serverSelection=()=>{
    if(!aiEnabled)return null;
    if(photoStore?.getVehicleSelection){
      const selection=photoStore.getVehicleSelection();
      return selection?.profiles?.length ? selection : null;
    }
    const current=photoStore?.get("");
    return current?.source==="shared" && current.statusVehicle
      ? {id:current.statusVehicle.id,profiles:[current.statusVehicle]} : null;
  };
  const serverVehicle=()=>{
    const selection=serverSelection();
    return selection?.profiles.find(profile=>profile.id===selection.id) ?? null;
  };
  const selectedVehicle=()=>{
    const selection=serverVehicleSelected && serverSelection();
    if(!selection)return vehicle;
    const profile=serverVehicle();
    return {id:selection.id,label:profile?.name || "분석 기준 차량 미확인",width:profile?.input_width_m ?? null,
      widthBasis:profile?.width_basis || "공통 API 등록 제원 · 팀 시연 기준",widthSource:"catalog"};
  };
  const width = () => demoPassLine(selectedVehicle()?.width) != null ? selectedVehicle().width : null;
  const describe = () => ({width:width(),required:demoPassLine(width()),
    label:selectedVehicle()?.label || "차량 제원 미확인",widthBasis:selectedVehicle()?.widthBasis || null,
    widthSource:selectedVehicle()?.widthSource || null,aiEnabled});
  const syncReviewVehicle = () => manualReview?.setVehicle({id:selectedVehicle()?.id,...describe()});
  const policyOptions = () => ({photoStore:aiEnabled ? photoStore : null,manualReview,
    vehicleProfileId:serverVehicleSelected ? serverSelection()?.id : null});

  if(controls){
    controls.className = "vehicle-assessment";
    controls.setAttribute("aria-label","선택 차량의 도로 폭 비교");
    controls.innerHTML = `<b class="vehicle-assessment-title">선택 차량의 도로 폭 비교</b>
      ${photoStore ? `<label class="vehicle-assessment-ai"><input type="checkbox" ${aiEnabled ? "checked" : ""}>사진 AI 추정 폭 반영</label>` : ""}
      <label class="vehicle-assessment-server" hidden><input type="checkbox" checked>공통 API의 시연 기준 차량 사용</label>
      <label class="vehicle-assessment-profile" hidden>분석 기준 차량<select aria-label="분석 기준 차량"></select></label>
      <p class="vehicle-assessment-basis" role="status"></p>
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
    host.after(controls);
  }
  const toggle = controls?.querySelector('input[type="checkbox"]');
  const serverToggle=controls?.querySelector(".vehicle-assessment-server input");
  const profileSelect=controls?.querySelector(".vehicle-assessment-profile select");
  function changeServerVehicle(event){if(destroyed)return;serverVehicleSelected=event.target.checked;syncReviewVehicle();renderVehicle();onChange();}
  serverToggle?.addEventListener("change",changeServerVehicle);
  async function changeServerProfile(event){
    const id=event.target.value;
    if(destroyed || !photoStore?.setVehicleProfileId || !serverSelection()?.profiles.some(profile=>profile.id===id))return;
    // store가 이전 상태를 비우며 즉시 통지해도 새 선택 모드로 평가한다.
    serverVehicleSelected=true;
    try {
      const loading=photoStore.setVehicleProfileId(id);
      syncReviewVehicle();renderVehicle();onChange();
      await loading;
    } catch {
      // 조회 실패 상태와 사유는 store가 유지하며 이전 차량으로 되돌리지 않는다.
      if(!destroyed){syncReviewVehicle();renderVehicle();onChange();}
    }
  }
  profileSelect?.addEventListener("change",changeServerProfile);
  function renderVehicle(){
    if(!controls || destroyed) return;
    const current = describe(),selection=serverSelection();
    controls.querySelector(".vehicle-assessment-server").hidden=!selection;
    serverToggle.checked=serverVehicleSelected;
    controls.querySelector(".vehicle-assessment-profile").hidden=!selection || !photoStore?.setVehicleProfileId;
    const profiles=selection?.profiles || [],key=JSON.stringify(profiles.map(profile=>[profile.id,profile.name,profile.input_width_m]));
    if(profileOptionsKey!==key){
      profileOptionsKey=key;
      const placeholder=document.createElement("option");placeholder.value="";placeholder.textContent="등록된 분석 기준 차량 선택";placeholder.disabled=true;
      profileSelect.replaceChildren(placeholder,...profiles.map(profile=>{
        const option=document.createElement("option");option.value=profile.id;
        option.textContent=`${profile.name} · ${demoPassLine(profile.input_width_m) != null ? `${profile.input_width_m.toFixed(3)} m` : "전폭 미확인"}`;
        return option;
      }));
    }
    profileSelect.value=profiles.some(profile=>profile.id===selection?.id) ? selection.id : "";
    profileSelect.disabled=!serverVehicleSelected;
    controls.querySelector(".vehicle-assessment-missing-rule").textContent=selection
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
    // 최초 제원 로드의 같은 ID 재통지는 선택 변경이 아니다. catalog보다 먼저 고른 보유 차량도 유지한다.
    if(vehicle && next?.id!==vehicle.id)serverVehicleSelected=false;
    vehicle = next;
    syncReviewVehicle();
    renderVehicle();
    onChange();
  });
  renderVehicle();
  syncReviewVehicle();

  return {
    captureVehicleProfileId:()=>aiEnabled && serverVehicleSelected
      ? photoStore?.getVehicleSelection?.().id ?? serverSelection()?.id ?? null : null,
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
            + (current.source==="shared" ? `${current.dataset==="simulation" ? "가상 사진은 이번 도착지 촬영 결과만 색으로 표시합니다. " : ""}`
              + "서버 미관측·차량 전폭 불일치는 미확인입니다." : "사진 없는 도로는 도면 폭을 사용합니다.");
    },
    destroy(){
      if(destroyed) return;
      destroyed = true;
      unsubscribe();
      toggle?.removeEventListener("change",changeAi);
      serverToggle?.removeEventListener("change",changeServerVehicle);
      profileSelect?.removeEventListener("change",changeServerProfile);
      controls?.remove();
    },
  };
}
