/* Fire-Lane · 구간 툴팁
   ════════════════════════════════════════════════════════════
   사용자는 119 상황실 관제사다. 신고를 받고 지도를 보는 몇 초 안에
   무전으로 뭐라고 부를지와 들어갈 수 있는지를 알아야 한다.
   그 둘에 기여하지 않는 값은 띄우지 않는다.

   ★ 2026-08-22. 8줄에서 3줄로 줄였다. 뺀 것과 이유:

     건물 사이 폭    판정 근거이지 관제사의 판단 재료가 아니다.
                    "7.65m" 를 보고 관제사가 할 수 있는 일이 없다.
     이 구간 길이    같은 이유.
     가장 가까운 CCTV  판정 사유에 이미 "CCTV 25m 밖" 이 들어간다. 중복.
     판정 설명문      unknown_reason 을 넷으로 쪼갠 뒤로 사유 줄이 더
                    구체적이다. 두 줄이 같은 말을 한다.
     측정 플래그      중점 폴백 · 인접 상속. 값의 신뢰도 경고인데
                    관제사가 그것으로 취할 조치가 없다.
     seg_uid        ★ 현장 대조 · 향후 DB 기본키용이다. 데이터에는
                    그대로 두고 화면에만 안 띄운다. 관제사에게는
                    의미 없는 문자열이고, 화면에서 제일 눈에 띄는
                    자리를 차지하고 있었다.

   ★ 남긴 것 넷.
     road_name      "동명로25번길". 도로명 자체의 숫자는 유지한다.
                    GIS가 덧붙인 기초번호 범위는 주소로 오인할 수 있고
                    교차로에서 다른 도로 번호도 섞여 호버에 표시하지 않는다.
     판정            색과 같은 정보지만 색맹 대비 · 확인용.
     사유            회색일 때만. 왜 판정이 안 되는지가 곧 다음 행동이다.
     도로 폭         화면의 선 굵기가 이 값이다. 유일한 수치.
     소방청 지정      외부 기관이 지정한 사실. 값이 아니라 근거라 남긴다.
   ════════════════════════════════════════════════════════════ */
import { S } from "../state.js";
import { $ } from "../dom.js";

import { roadWidthStatusText } from "../demo/road-widths.js";

let activeAssessmentTip = null;
const esc = value => String(value ?? "").replace(/[&<>"']/g,
  c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const meters = value => value == null || value === "" || !Number.isFinite(Number(value))
  ? null : Number(value).toFixed(2)+" m";
/* 도로에 올리면 뜨는 창은 폭 두 가지만 적는다(2026-11-17 사용자 요청).
   최소 통행 폭은 사진에서 잰 차감 전 값이다. 숫자가 없으면 0 대신 그 이유를 적는다.
   차감·통과선·잔여 여유와 판정 사유는 패널의 폭 비교 카드와 사진창에 남아 있다. */
export function assessmentHTML(p,store){
  const measured = ["photo","shared"].includes(p.demo_width_source) ? meters(p.demo_effective_width_m) : null;
  const status = !p.demo_verdict ? "미확인" : !p.demo_ai_enabled ? "사진 AI 미반영"
    : roadWidthStatusText(p.seg_uid,store);
  return `<div class="id">${esc(p.road_name || "도로명 없음")}</div>
    <dl><dt>최소 통행 폭</dt><dd>${measured ?? esc(status)}</dd>
    <dt>${p.width_src === "field" ? "실측 도로 폭" : "도면 도로 폭"}</dt><dd>${meters(p.width_min_m) ?? "—"}</dd></dl>`;
}

export function refreshAssessmentTooltip(features,store){
  if(!activeAssessmentTip) return;
  const {tip,roadId,map} = activeAssessmentTip;
  const feature = features.find(item => item.properties?.seg_uid === roadId);
  if(map !== S.map || !feature){
    tip.style.display = "none";
    activeAssessmentTip = null;
    return;
  }
  tip.innerHTML = assessmentHTML(feature.properties,store);
}

export function bindTooltip(){
  const tip = $("#tip");
  activeAssessmentTip = null;
  const hide = () => { tip.style.display="none"; activeAssessmentTip = null; };
  S.map.on("mousemove","seg-l", e => {
    // 팝업 위를 이동할 때 그 아래 도로 설명으로 상세 정보를 덮지 않는다.
    if(e.originalEvent?.target?.closest?.(".maplibregl-popup")){ hide(); return; }
    const p = e.features[0].properties;
    activeAssessmentTip = p.demo_verdict ? {tip,roadId:p.seg_uid,map:S.map} : null;
    tip.innerHTML = assessmentHTML(p);
    tip.style.display="block";
    tip.style.left = Math.min(e.point.x+14, innerWidth-210)+"px";
    tip.style.top  = (e.point.y+14)+"px";
  });
  S.map.on("mouseleave","seg-l", hide);
  // 클릭으로 상세 팝업이 열릴 때 마지막 호버를 정리한다. 레이어 등록 순서와 무관하다.
  S.map.on("click", hide);
  S.map.on("remove", hide);
}
