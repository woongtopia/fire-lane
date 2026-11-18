/* Fire-Lane · 범례
   ────────────────────────────────────────────────────────────
   ★ 색표와 건수를 데이터에서 직접 센다 — 패널에 손으로 적어두면
     데이터가 바뀔 때 조용히 어긋난다.
   ★ 지도와 범례가 다른 색이면 범례가 거짓말이 된다. vColor() 하나를 본다.
   ──────────────────────────────────────────────────────────── */
import { S } from "../state.js";
import { $, makePressable } from "../dom.js";
import { VERDICT, vColor } from "../verdict.js";
import { segmentVerdict, syncRoadLabels } from "../layers/segments.js";
import { WIDTH_VERDICT_LABELS } from "../road-assessment/width-policy.js";

export function buildVerdictLegend(seg){
  const assessed = seg.features.some(f => f.properties.demo_verdict != null);
  const cnt = {};
  seg.features.forEach(f=>{ const p=f.properties, v=p.demo_effective_verdict ?? p.demo_verdict ?? p.verdict; cnt[v]=(cnt[v]||0)+1; });
  $("#legend").innerHTML = Object.entries(VERDICT).map(([k,v])=>
    `<div class="lg${S.off.has(k) ? " off" : ""}" data-v="${k}" aria-pressed="${!S.off.has(k)}" title="${assessed ? WIDTH_VERDICT_LABELS[k] : v.d}">
       <i class="sw" style="background:rgb(${vColor(k)})"></i>
       <span class="nm">${assessed ? WIDTH_VERDICT_LABELS[k] : v.nm}</span><span class="ct">${cnt[k]||0}</span></div>`).join("");
  /* #crit-msg(판정 보류 폭 차이 문구)는 패널에서 내렸고 계산도 함께
     걷어냈다(2026-08-18).
     ★ 되살리려면 index.html 에 자리를 만들고 이 블록을 복구할 것. git 이력에 있다. */

  document.querySelectorAll(".lg").forEach(el=>{ makePressable(el); el.onclick=()=>{
    const k=el.dataset.v;
    S.off.has(k) ? S.off.delete(k) : S.off.add(k);
    el.classList.toggle("off", S.off.has(k));
    el.setAttribute("aria-pressed", String(!S.off.has(k)));
    S.map.setFilter("seg-l", S.off.size
      ? ["!",["in",segmentVerdict(),["literal",[...S.off]]]] : null);
    syncRoadLabels();   // 끈 판정의 도로는 이름도 같이 빠진다
  }; });
}
