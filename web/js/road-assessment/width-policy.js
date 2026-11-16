/* 기본 GIS와 데모가 공유하는 차량 폭 비교. 원본 도로·AI 값을 보존하고
   파생 비교값에만 단회 차감과 사람 판단을 적용한다. 정식 현장 통행 판정은 아니다. */
import { vColor } from "../verdict.js";
import { photoWidthObservations } from "../demo/road-widths.js";
import { WIDTH_DEDUCTION_M,hasCorrectedWidth } from "./measured-width.js";
export { WIDTH_DEDUCTION_M };

// 노랑 상한 정본은 src/firelane/seg/vehicle.py. 이 사본은 tests/test_guards.py가 대조한다.
export const CAUTION_MARGIN_M = 0.3;
/* 상태 가중치. 정본은 src/firelane/seg/vehicle.py 의 STATUS_WEIGHT 이며 여기 값은
   그 사본이다(tests/test_guards.py 가 대조). 경로 점수는 실제 거리 × 가중치의 합이고
   표시 거리는 실제 거리다(DECISIONS §263). 빨강(blocked)은 가중치가 아니라 제외다. */
export const STATUS_WEIGHT = Object.freeze({clear:1, needs_cv:2, unknown:5});
export const MIN_WIDTH = 0.5, MAX_WIDTH = 6; // 입력 가능한 시연 범위이며 차량 제원이 아니다.
export const WIDTH_VERDICT_LABELS = {blocked:"폭 부족 / 차단",needs_cv:"폭 여유 주의",clear:"폭 여유 있음",unknown:"미확인"};
const labels = WIDTH_VERDICT_LABELS;
const verdictColors = {blocked:"빨강",needs_cv:"노랑",clear:"초록",unknown:"회색"};
const aiVerdict = {red:"blocked",yellow:"needs_cv",green:"clear"};
// 사진창 상단에 보이는 AI 폭 판정의 통행 표현(2026-10-30 사용자 요청). 노랑은 주의가 붙는 통행 가능이며 색·폭 숫자는 바꾸지 않는다.
export const WIDTH_PASSABILITY_LABELS = {blocked:"통행 불가",needs_cv:"통행 가능 · 주의",clear:"통행 가능",unknown:"미상"};
export const widthPassabilityText = verdict => WIDTH_PASSABILITY_LABELS[verdict] || WIDTH_PASSABILITY_LABELS.unknown;
export function widthOriginalText(p){
  const verdict = p?.demo_verdict || "unknown";
  const source = p?.demo_shared_width_comparison ? "선택 차량 비교"
    : p?.demo_ai_enabled && p.demo_width_source !== "gis" ? "AI 원본" : "도면 원본";
  return `${source}: ${verdictColors[verdict]} · ${labels[verdict]}`;
}
const esc = s => String(s ?? "").replace(/[&<>\"]/g,
  c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const validWidth = w => Number.isFinite(w) && w >= MIN_WIDTH && w <= MAX_WIDTH;
// 차감 전 원본 폭에 필요한 통과선. 잔여 여유 계산에서 다시 빼지 않는다.
export const demoPassLine = width => validWidth(width)
  ? Math.round((width+WIDTH_DEDUCTION_M)*1e9)/1e9 : null;
const marginText = n => Number.isFinite(n) ? `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(2)} m` : "—";

// 경로 계산기가 검증한 분할 구간만 부모 도로의 사진과 관제 판단을 쓴다.
export function assessmentRoadId(properties, {evidenceRoadId = properties.seg_uid}) {
  return evidenceRoadId;
}

export function widthEdgePolicy(width,{photoStore=null,manualReview=null,vehicleProfileId=null,sharedWidthComparison=false,forRouting=false,confirmedRoadColors=null,incidentScenarioId=null}={}){
  const required = demoPassLine(width);
  return (p,context) => {
    const {meters,blocked=false,opened=false} = context;
    const evidenceRoadId = assessmentRoadId(p,context);
    const incidentColor = confirmedRoadColors?.get(evidenceRoadId);
    const failedObservation = incidentColor === "unknown";
    const confirmedVerdict = failedObservation ? "unknown" : aiVerdict[incidentColor];
    const road = typeof p.width_min_m === "number" && Number.isFinite(p.width_min_m)
      && p.width_min_m > 0 ? p.width_min_m : null;
    const photo = photoStore ? photoWidthObservations(evidenceRoadId,road,photoStore) : null;
    const shared=photoStore?.get(evidenceRoadId,sharedWidthComparison ? width : undefined,{forRouting});
    const published=shared?.source==="shared" ? shared.road?.road_status : null;
    const common=shared?.source==="shared";
    const sameVehicle=common && vehicleProfileId===shared.statusVehicle?.id && Number.isFinite(shared.statusVehicle?.input_width_m)
      && Math.abs(shared.statusVehicle.input_width_m-width)<1e-9;
    const pendingAnalysis=shared?.road?.analysis_state;
    // 화면의 차종 비교는 같은 서버 측정 폭만 재사용한다. 서버 차량의 게시색을 다른 차량에 복사하지 않는다.
    const sourceMatches=common && vehicleProfileId===shared.statusVehicle?.id
      && Number.isFinite(shared.statusVehicle?.input_width_m) && shared.statusVehicle.input_width_m>0
      && (!published || published.vehicle_profile_id===vehicleProfileId && published.road_segment_id===evidenceRoadId);
    const comparisonReady=sourceMatches && shared.connection==="online" && !pendingAnalysis;
    const measured=published?.observation_state==="current" && typeof published.analysis_result_id==="string"
      && Boolean(published.analysis_result_id) && ["red","yellow","green"].includes(published.ai_color)
      && hasCorrectedWidth(published.raw_free_width_m,published.free_width_m);
    const current=!failedObservation && published?.observation_state==="current" && !pendingAnalysis
      && (sharedWidthComparison ? comparisonReady && measured && !shared.captureReason : sameVehicle);
    // 연결 사진은 각각 비교한다. 가장 좁은 사진은 설명용 근거이며 도로 전체 폭이 아니다.
    const limiting = photo?.observations.reduce((a,b) => !a || b.width_m < a.width_m ? b : a,null);
    const missing = !published || published.observation_state==="missing"
      && published.analysis_result_id===null && published.ai_color===null
      && published.raw_free_width_m===null && published.free_width_m===null;
    // 어댑터가 미관측으로 확인한 경우만 정적 폭을 쓴다. 정상 AI 게시값이나 잘못된 근거를 덮지 않는다.
    // 이번 신고에서 아직 확정하지 않은 도로는 다른 신고·촬영 회차의 게시색으로 막지 않는다.
    // 예외(#481): 이 신고와 같은 시나리오에 저장된 가상 CCTV 결과는 회차가 그 도로를 확정하기 전에도 쓴다.
    // 촬영 회차의 결과(captureContextId)나 다른 시나리오의 결과는 여기에 해당하지 않는다.
    const savedScenarioResult = common && confirmedRoadColors != null && typeof incidentScenarioId === "string"
      && Boolean(incidentScenarioId) && shared.scenarioId === incidentScenarioId && !shared.captureContextId;
    const awaitingIncidentEvidence = confirmedRoadColors != null && !confirmedVerdict && !savedScenarioResult;
    const observed = common ? current : photo?.kind === "complete";
    const useGis = !failedObservation && (awaitingIncidentEvidence && observed
      || shared?.useGisWidth === true && missing && comparisonReady && (sharedWidthComparison || sameVehicle));
    const usingShared = common && !useGis;
    const usingPhoto = !useGis && (common || photo && photo.kind !== "unregistered");
    const effective = usingShared ? current ? published.raw_free_width_m : null : usingPhoto ? limiting?.width_m ?? null : road;
    const corrected = usingShared ? current ? published.free_width_m : null
      : effective != null ? Math.round((effective-WIDTH_DEDUCTION_M)*1e9)/1e9 : null;
    // 경계의 부동소수점 오차만 정리한다. 입력 폭의 정밀도를 바꾸지 않는다.
    const margin = corrected != null && required != null ? Math.round((corrected-width)*1e9)/1e9 : null;
    let verdict = "unknown", reason = "차량 폭 미확인", denied = false;
    let cost = required != null && road != null ? meters : null;
    if(required != null){
      if(usingShared){
        const matches=sharedWidthComparison ? comparisonReady : sameVehicle && !pendingAnalysis;
        cost=matches ? meters : null;
        // 형식이 잘못된 게시값을 '미관측' 회색 후보로 간주하지 않는다.
        const invalidPublished=sharedWidthComparison && !current && !missing;
        if(invalidPublished)cost=null;
        reason=shared.captureReason || (pendingAnalysis ? "현재 사진의 분석이 게시되지 않았습니다 · 이전 결과 적용 보류"
          : !matches ? sharedWidthComparison ? "서버 측정 근거 불일치 또는 연결 실패 · 비교 보류"
            : "서버 판정 차량과 선택 차량의 전폭 불일치 · 미확인"
          : invalidPublished ? "서버 측정 폭 근거 미확인 · 비교 보류"
          : "서버의 현재 관측 없음 · 회색 가중치 후보");
        if(current){
          verdict=sharedWidthComparison
            ? margin<0 ? "blocked" : margin<=CAUTION_MARGIN_M ? "needs_cv" : "clear"
            : aiVerdict[published.ai_color] || "unknown";
          denied=verdict==="blocked";
          cost=verdict==="unknown" ? null : meters;
          reason=(sharedWidthComparison
            ? `공통 API 측정 폭 · ${shared.statusVehicle.name} 분석 · 선택 차량 전폭 ${width.toFixed(3)} m로 비교`
            : `${shared.captureContextId ? "촬영 회차 판정" : "공통 API 게시 상태"} · ${shared.dataset==="simulation" ? "가상 사진" : "현장 사진"} · ${shared.statusVehicle.name}`)
            +(shared.road?.analysisReused ? " · 이전 분석 재사용" : "");
          if(shared.road?.capturePhotoTotal>1)reason+=` · 같은 도로 ${shared.road.capturePhotoTotal}방향에서 확인한 최소폭`;
          if(savedScenarioResult && !confirmedVerdict)reason+=" · 이번 신고의 촬영 전 · 선택한 시나리오에 저장된 가상 CCTV 결과";
        }
        if(shared.road?.previousCapture)reason+=" · 같은 신고의 앞 회차 근거";
        if(shared.captureRoutingPending)reason+=" · 새 촬영 결과 확인 중";
      } else if(usingPhoto){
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
      else if(useGis && (road == null || !["clear","needs_cv","blocked"].includes(p.verdict))){
        cost = meters;
        reason = awaitingIncidentEvidence ? "이번 신고의 확정 판정 대기 · 정적 도로 상태 미확인" : "서버 관측 없음 · 정적 도로 상태 미확인";
      }
      else if(road == null) reason = "도로 폭 미확인 · 계산 제외";
      else if(margin < 0){ verdict = "blocked"; reason = "도면 폭의 단회 차감 후 폭이 차량 전폭보다 좁음"; denied = true; }
      else if(p.verdict === "unknown" && !opened) reason = "CCTV 미확인 · 폭상 여유만 계산";
      else {
        verdict = margin <= CAUTION_MARGIN_M ? "needs_cv" : "clear";
        reason = opened ? "동쪽 관제 확인 가정 · 도면 폭 비교" : "도면 폭 비교 시연";
      }
      if(useGis && road != null && ["clear","needs_cv","blocked"].includes(p.verdict))
        reason = `${awaitingIncidentEvidence ? "이번 신고의 확정 판정 대기" : shared.captureRoutingPending ? "사진 분석 대기 · GIS 초기 안내" : "서버 관측 없음"} · ${reason}`;
    }
    // 통행 후보에만 상태 가중치를 곱한다. 제외(denied)와 미산출(null)은 그대로 둔다.
    const weight = denied || cost == null ? null : STATUS_WEIGHT[verdict];
    if(weight != null) cost = meters*weight;
    const judgment = required != null ? manualReview?.get(evidenceRoadId) : null;
    // #344: 관제자가 사진으로 확인한 가능 판단은 초록의 기존 비용을 사용한다.
    // 사람이 여유폭을 산출한 것은 아니므로 AI 폭·원본 비교색·사유는 그대로 남긴다.
    let effectiveVerdict = verdict, effectiveWeight = weight;
    if(required != null && (judgment || confirmedVerdict)){
      effectiveVerdict = judgment ? judgment.decision === "impassable" ? "blocked" : "clear" : confirmedVerdict;
      denied = effectiveVerdict === "blocked";
      effectiveWeight = denied ? null : STATUS_WEIGHT[effectiveVerdict];
      cost = denied ? null : meters*effectiveWeight;
      if(failedObservation)reason="이번 신고의 사진 분석 실패 · 통행폭과 통행 가능 여부 미확인";
      else if(confirmedVerdict)reason += ` · 이번 신고의 경로 판정: ${widthPassabilityText(confirmedVerdict)}`;
    }
    return {denied,cost,properties:{demo_verdict:verdict,demo_margin_m:margin,demo_weight:weight,
      demo_effective_verdict:effectiveVerdict,demo_effective_weight:effectiveWeight,
      demo_manual_decision:judgment?.decision ?? null,demo_manual_reason:judgment?.reason ?? null,
      demo_manual_id:judgment?.id ?? null,demo_manual_expires_at:judgment?.expiresAt ?? null,
      demo_manual_validity:judgment?.validity ?? "deadline",
      demo_manual_frame_policy:judgment?.framePolicy===true,
      demo_required_width_m:required,demo_reason:reason,
      demo_vehicle_width_m:required != null ? width : null,
      demo_width_deduction_m:effective != null ? common ? Math.round((effective-corrected)*1e9)/1e9 : WIDTH_DEDUCTION_M : null,
      demo_corrected_width_m:corrected,
      demo_width_source:usingShared ? current ? "shared" : "photo_unavailable" : usingPhoto ? limiting ? "photo" : "photo_unavailable" : "gis",
      demo_effective_width_m:effective, demo_ai_enabled:Boolean(photoStore),
      demo_shared_width_comparison:Boolean(usingShared && sharedWidthComparison),
      demo_source_vehicle_profile_id:common ? shared.statusVehicle?.id ?? null : null,
      demo_source_vehicle_label:common ? shared.statusVehicle?.name ?? null : null,
      demo_source_ai_color:common && current ? published.ai_color : null,
      demo_photo_id:shared?.road?.capturePhotoId ?? limiting?.photo_id ?? null,
      demo_photo_label:shared?.road?.capturePhotoLabel ?? limiting?.label ?? null,
      demo_analysis_photo_id:shared?.road?.analysisPhotoId ?? null,
      demo_analysis_reused:shared?.road?.analysisReused ?? false,
      demo_capture_context_id:shared?.captureContextId ?? null,
      demo_capture_request_id:shared?.captureRequestId ?? null,
      demo_photo_ids:JSON.stringify(shared?.road?.capturePhotoIds ?? photo?.observations.map(o => o.photo_id) ?? []),
      demo_photo_count:shared?.road?.capturePhotoIds?.length ?? photo?.observations.length ?? 0,
      demo_photo_total:shared?.road?.capturePhotoTotal ?? photo?.total ?? 0,
      demo_analysis_result_id:published?.analysis_result_id ?? null,
      demo_status_version:published?.version ?? null,
      demo_ai_complete:common ? Boolean(current) : photo?.kind === "complete"}};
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

export function widthTooltipHTML(p){
  const verdict = p.demo_verdict || "unknown";
  return `<div class="id">${esc(p.road_name || "도로명 없음")}</div>
    ${p.demo_manual_decision ? `<div class="basis-v"><b>사람 판단: ${p.demo_manual_decision === "passable" ? "통행 가능 · 관제자 확인" : "통행 불가 · 경로 제외"}</b><br>${esc(p.demo_manual_reason)}<br>${p.demo_manual_validity==="incident" ? "공용 신고에 적용 중" : p.demo_manual_frame_policy ? "이번 신고·탭에 적용 · 다음 두 촬영에서 변화가 이어지고 두 번째가 불가·애매하면 재검토" : p.demo_manual_validity === "session" ? "이 탭에서 유지 · 초기화 또는 근거 변경 시 해제" : `종료: ${esc(new Date(p.demo_manual_expires_at).toLocaleString("ko-KR"))} · 이 탭의 시연`}</div>` : ""}
    <div class="vd" style="color:rgb(${vColor(verdict)})">${esc(widthOriginalText(p))} · 시연</div>
    ${p.demo_shared_width_comparison && p.demo_source_ai_color ? `<div class="basis-v">${esc(p.demo_source_vehicle_label || "분석 기준 차량")} 서버 판정: ${esc(verdictColors[aiVerdict[p.demo_source_ai_color]] || "미확인")} · 원본 보존</div>` : ""}
    <dl><dt>${p.width_src === "field" ? "실측 도로 폭" : "도면 도로 폭"}</dt><dd>${Number.isFinite(p.width_min_m) ? p.width_min_m.toFixed(2)+" m" : "—"}</dd>
    ${["photo","shared"].includes(p.demo_width_source) ? `<dt>비교 근거 사진 폭</dt><dd>${p.demo_effective_width_m.toFixed(2)} m</dd><dt>사진 방향</dt><dd>${esc(p.demo_photo_label || "연결 사진")}</dd>` : ""}
    <dt>단회 차감</dt><dd>${Number.isFinite(p.demo_width_deduction_m) ? p.demo_width_deduction_m.toFixed(2)+" m" : "—"}</dd>
    <dt>차감 후 비교 폭</dt><dd>${Number.isFinite(p.demo_corrected_width_m) ? p.demo_corrected_width_m.toFixed(2)+" m" : "—"}</dd>
    <dt>차량 전폭</dt><dd>${Number.isFinite(p.demo_vehicle_width_m) ? p.demo_vehicle_width_m.toFixed(3)+" m" : "—"}</dd>
    <dt title="단회 차감 전 원본 비교 폭에 필요한 폭">차량 통과선</dt><dd>${Number.isFinite(p.demo_required_width_m) ? p.demo_required_width_m.toFixed(3)+" m" : "—"}</dd>
    <dt>잔여 여유</dt><dd>${marginText(p.demo_margin_m)}</dd></dl>
    <div class="basis-v">${esc(p.demo_reason)}<br>${p.demo_width_source==="shared" || p.demo_status_version!=null
      ? p.demo_capture_request_id ? "해당 촬영 회차의 사진·분석 근거 · 현장 통행 미검증"
        : "공통 API의 현재 도로 상태 · 사진 미관측 도로는 GIS 폭 비교 · 현장 통행 미검증"
      : p.demo_ai_enabled ? "사진 없는 도로는 도면 폭 · 사진 밖·회전 조건 미검증" : "주차 장애물·회전 조건 미반영"}</div>`;
}
