/* 현재 선택 경로의 노랑(폭 여유 주의) 구간에 연결된 CCTV 사진을 한 창에 모아 보여 주고,
   관제 사용자의 통행 가능/불가 선택을 기존 임시 판단 저장소(photo-review)에 넘긴다.
   경로 비용·판정은 여기서 만들지 않는다. 저장·철회 뒤의 재계산은 map-assessment가 구독하는
   manualReview 통지로 이어지며, 이 창은 od.js가 넘기는 재계산 결과를 받아 상태만 갱신한다. */
import {displayRoadName} from "./route-photos.js";
import {WIDTH_VERDICT_LABELS} from "../road-assessment/width-policy.js";
import {DEFAULT_MANUAL_REASON} from "../demo/manual-judgments.js";
import {REVIEW_REASON_HTML} from "./review-reason.js";

let reviewNumber = 0;
// 한 화면에 보여 줄 구간(CCTV 화면) 수. 더 많으면 이전·다음으로 넘긴다.
export const ROADS_PER_PAGE = 4;
const esc = value => String(value ?? "").replace(/[&<>"']/g,
  c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
// 차량 폭 평가가 붙은 최종 판정만 본다. 원자료 색(verdict)만 있는 구간은 차량 조건이 없어 대상이 아니다.
const effectiveVerdict = p => p?.demo_effective_verdict ?? p?.demo_verdict ?? null;
const marginText = n => Number.isFinite(n) ? `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(2)} m` : "미산출";
const decisionLabel = decision => decision === "impassable" ? "통행 불가" : "통행 가능";
const roadOf = entry => ({status:"ready",roadId:entry.id,label:entry.label});

/* 현재 선택 경로(route: {ok, features})의 노랑 구간과 각 구간에 연결된 사진을 모은다.
   카탈로그의 roadLinks(사진 URL → 도로 ID)만 사용하며 거리로 사진을 추정하지 않는다. */
export function collectYellowRoads(route, catalog){
  const status = catalog?.status === "ready" ? "ready" : catalog?.status === "error" ? "error" : "loading";
  if(!route?.ok) return {status,roads:[]};
  const roads = new Map();
  for(const feature of route.features || []){
    const p = feature?.properties, id = p?.seg_uid;
    if(typeof id !== "string" || !id || roads.has(id) || effectiveVerdict(p) !== "needs_cv") continue;
    roads.set(id,{id,label:p.road_name || "도로명 미제공",marginM:p.demo_margin_m ?? null,
      widthSource:p.demo_width_source ?? null,verdict:"needs_cv",manualDecision:p.demo_manual_decision ?? null,
      inRoute:true,photos:[]});
  }
  attachPhotos(roads,catalog);
  return {status,roads:[...roads.values()]};
}

function attachPhotos(roads,catalog){
  for(const road of roads.values()) road.photos = [];
  if(catalog?.status !== "ready") return;
  for(const group of catalog.groups || []){
    for(const photo of group.photos || []){
      const road = roads.get(catalog.roadLinks.get(photo.url));
      if(road && !road.photos.some(entry => entry.photo.url === photo.url)) road.photos.push({group,photo});
    }
  }
}

export function createRouteReview({photos,review,resolvePhotoSource=null,onChange=()=>{}}={}){
  let dialog = null, refs = null, destroyed = false, fallback = false;
  let routeKey = "", dismissedKey = "", structureKey = "", catalogStatus = "loading";
  let page = 0;
  const entries = new Map();   // 도로 ID → 항목. 같은 출발·도착 안에서는 판단 뒤에도 항목을 유지한다.
  const sources = new Map();   // 공유 사진 URL → {status,url,release}
  const number = ++reviewNumber;

  function releaseSources(){
    for(const source of sources.values()) source.release?.();
    sources.clear();
  }

  function entryList(){ return [...entries.values()]; }

  function notify(){ if(!destroyed) onChange(); }

  // ── 자료 갱신 ───────────────────────────────────────────────

  function setRoute(route,key=""){
    if(destroyed) return;
    if(!route?.ok){
      entries.clear(); routeKey = ""; page = 0; releaseSources();
      close(); render(); notify();
      return;
    }
    if(key !== routeKey){
      entries.clear(); releaseSources();
      routeKey = key; page = 0;
    }
    const collected = collectYellowRoads(route,photos.getCatalog());
    catalogStatus = collected.status;
    const current = new Map((route.features || [])
      .filter(f => typeof f?.properties?.seg_uid === "string").map(f => [f.properties.seg_uid,f.properties]));
    for(const entry of entries.values()){
      const p = current.get(entry.id);
      entry.inRoute = Boolean(p);
      if(p){
        entry.verdict = effectiveVerdict(p); entry.marginM = p.demo_margin_m ?? entry.marginM;
        entry.widthSource = p.demo_width_source ?? entry.widthSource;
        entry.manualDecision = p.demo_manual_decision ?? null;
      }
    }
    for(const road of collected.roads){
      if(entries.has(road.id)) continue;
      entries.set(road.id,{...road,selectedUrl:null,pending:null});
    }
    attachPhotos(entries,photos.getCatalog());
    render();
    // 노랑 구간이 있으면(연결 사진이 없어도) 연다. 노랑 구간이 없으면 창을 두지 않는다.
    // 사용자가 닫은 출발·도착은 다시 자동으로 열지 않는다.
    if(!entries.size) close();
    else if(dismissedKey !== routeKey && !dialog?.open) open({focus:false});
    notify();
  }

  function refreshCatalog(){
    if(destroyed) return;
    const catalog = photos.getCatalog();
    catalogStatus = catalog?.status === "ready" ? "ready" : catalog?.status === "error" ? "error" : "loading";
    attachPhotos(entries,catalog);
    render();
  }

  const unsubscribeCatalog = photos.subscribeCatalog(refreshCatalog);
  const unsubscribeReview = review.subscribe?.(() => { if(!destroyed && dialog?.open) syncStates(); });

  // ── 창 구성 ─────────────────────────────────────────────────

  function init(){
    if(dialog || destroyed) return;
    const titleId = `route-review-title-${number}`;
    dialog = document.createElement("dialog");
    dialog.className = "route-review-dialog";
    dialog.setAttribute("aria-labelledby",titleId);
    dialog.setAttribute("aria-modal","false");
    dialog.tabIndex = -1;
    dialog.innerHTML = `
      <header class="route-review-header">
        <div class="route-review-toolbar">
          <h2 id="${titleId}">노랑 구간 CCTV 판단</h2>
          <button type="button" class="route-review-close" aria-label="창 닫기" title="창 닫기 (Esc)">✕</button>
        </div>
        <p class="route-review-lead" role="status" aria-live="polite"></p>
      </header>
      <div class="route-review-body"><ul class="route-review-roads"></ul></div>
      <footer class="route-review-footer">
        <nav class="route-review-pager" aria-label="확인 구간 쪽 넘기기" hidden>
          <button type="button" class="route-review-page" data-review-page="-1">← 이전 ${ROADS_PER_PAGE}개</button>
          <span class="route-review-page-status" role="status" aria-live="polite"></span>
          <button type="button" class="route-review-page" data-review-page="1">다음 ${ROADS_PER_PAGE}개 →</button>
        </nav>
        <p>현장 촬영 사진이며 실시간 CCTV 영상이 아닙니다. 가능/불가를 고르면 이 탭의 임시 판단으로 저장되고 예상 경로를 바로 다시 계산합니다. 불가는 경로에서 제외하고, 가능은 초록·가중치 1로 반영합니다. AI 원본 폭·색은 보존합니다.</p></footer>`;
    refs = {lead:dialog.querySelector(".route-review-lead"),roads:dialog.querySelector(".route-review-roads"),
      pager:dialog.querySelector(".route-review-pager"),
      pageStatus:dialog.querySelector(".route-review-page-status")};
    dialog.querySelector(".route-review-close").addEventListener("click",() => close({byUser:true}));
    dialog.addEventListener("click",onClick);
    dialog.addEventListener("change",onChangeDecision);
    dialog.addEventListener("input",event=>{
      if(event.target.classList.contains("cctv-photo-reason-text"))changeReason(event.target,{save:false});
    });
    dialog.addEventListener("cancel",event => { event.preventDefault(); close({byUser:true}); });
    document.addEventListener("keydown",onKeyDown);
    document.body.append(dialog);
  }

  function onKeyDown(event){
    // 사진창과 같은 Esc를 쓰되 이 창 안에 초점이 있을 때만 닫는다.
    if(event.key === "Escape" && dialog?.open && dialog.contains(document.activeElement)){
      event.preventDefault(); event.stopPropagation(); close({byUser:true});
    }
  }

  function open({focus=true}={}){
    if(destroyed || !entries.size) return false;
    init();
    if(!dialog.open){
      fallback = typeof dialog.show !== "function";
      if(!fallback){ try {dialog.show();} catch {fallback = true;} }
      if(fallback) dialog.setAttribute("open","");
    }
    render();
    if(focus) dialog.querySelector(".route-review-close")?.focus({preventScroll:true});
    notify();
    return true;
  }

  function close({byUser=false}={}){
    if(byUser) dismissedKey = routeKey;
    if(!dialog?.open) return;
    if(!fallback && typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
    notify();
  }

  // ── 표시 ────────────────────────────────────────────────────

  function photoSource(photo){
    if(!photo?.shared || !resolvePhotoSource){
      try {
        const page = document.defaultView.location, url = new URL(photo?.url,page.href);
        return url.origin === page.origin && ["http:","https:"].includes(url.protocol) ? url.href : null;
      } catch { return null; }
    }
    const cached = sources.get(photo.url);
    if(cached) return cached.status === "ready" ? cached.url : null;
    const entry = {status:"loading",url:null,release:null};
    sources.set(photo.url,entry);
    Promise.resolve().then(() => resolvePhotoSource(photo)).then(source => {
      if(destroyed || sources.get(photo.url) !== entry){ source?.release?.(); return; }
      if(!source?.url){ entry.status = "error"; return; }
      entry.status = "ready"; entry.url = source.url; entry.release = source.release ?? null;
      const figure = dialog && [...dialog.querySelectorAll(".route-review-photo")].find(f => f.dataset.photoUrl === photo.url);
      const image = figure?.querySelector("img");
      if(image){ image.src = entry.url; image.hidden = false; }
    }).catch(() => { if(sources.get(photo.url) === entry) entry.status = "error"; });
    return null;
  }

  function photoHTML(entry,{group,photo}){
    const source = photoSource(photo);
    const label = `${group.label || "CCTV 지점"} · ${photo.label || "방향 미제공"}`;
    return `<figure class="route-review-photo" data-photo-url="${esc(photo.url)}">
      <button type="button" class="route-review-pick" data-review-pick="${esc(photo.url)}" data-review-road="${esc(entry.id)}" aria-pressed="false" title="이 사진을 판단 근거로 선택">
        <img alt="${esc(label)} 현장 촬영 사진" decoding="async"${source ? ` src="${esc(source)}"` : " hidden"}>
        <span class="route-review-evidence" hidden>판단 근거</span>
      </button>
      <figcaption><span>${esc(label)}</span>
        <button type="button" class="route-review-open" data-review-open="${esc(photo.url)}" data-review-road="${esc(entry.id)}">크게 보기</button></figcaption>
    </figure>`;
  }

  function roadHTML(entry,index){
    const source = entry.widthSource === "photo" ? "사진 AI 폭 비교" : entry.widthSource === "gis" ? "도면 폭 비교" : "비교 폭 미확인";
    const photoBlock = entry.photos.length
      ? `<div class="route-review-photos">${entry.photos.map(item => photoHTML(entry,item)).join("")}</div>`
      : `<p class="route-review-empty">${catalogStatus === "error" ? "사진 연결 자료를 불러오지 못했습니다."
        : catalogStatus !== "ready" ? "사진 연결을 확인하고 있습니다." : "연결된 CCTV 사진이 없어 이 창에서는 판단할 수 없습니다. 지도 CCTV에서 사진을 등록한 뒤 다시 확인하세요."}</p>`;
    return `<li class="route-review-road" data-road-id="${esc(entry.id)}">
      <div class="route-review-road-head">
        <span class="route-review-order" aria-label="${index+1}번째 노랑 구간">${index+1}</span>
        <strong>${esc(displayRoadName(entry.label))}</strong>
        <span class="route-review-margin">잔여 여유 ${esc(marginText(entry.marginM))} · ${source}</span>
      </div>
      <p class="route-review-road-state" role="status"></p>
      ${photoBlock}
      <div class="cctv-photo-review-controls route-review-controls">
        <fieldset class="cctv-photo-review-decisions" data-review-road="${esc(entry.id)}" disabled>
          <legend class="cctv-photo-sr-only">${esc(displayRoadName(entry.label))} 통행 가능 여부 판단</legend>
          <label class="cctv-photo-decision-passable"><input type="radio" name="route-decision-${number}-${index}" value="passable">
            <svg class="cctv-photo-decision-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="3.2"/></svg>
            통행 가능</label>
          <label class="cctv-photo-decision-impassable"><input type="radio" name="route-decision-${number}-${index}" value="impassable">
            <svg class="cctv-photo-decision-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M5 5l14 14M19 5L5 19" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/></svg>
            통행 불가</label>
        </fieldset>
        <button type="button" class="cctv-photo-review-reset route-review-reset" data-review-reset="${esc(entry.id)}" aria-label="결정 초기화" title="결정 초기화 (이 도로·현재 차량)" disabled>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M4 10a8 8 0 1 1 1.7 7M4 4v6h6"/></svg>
        </button>
      </div>
      ${REVIEW_REASON_HTML}
      <p class="cctv-photo-review-original"></p>
      <p class="route-review-summary" role="status" aria-live="polite"></p>
    </li>`;
  }

  function pageCount(){ return Math.max(1,Math.ceil(entries.size/ROADS_PER_PAGE)); }

  function render(){
    if(!dialog) return;
    const all = entryList();
    page = Math.min(page,pageCount()-1);
    const start = page*ROADS_PER_PAGE, list = all.slice(start,start+ROADS_PER_PAGE);
    const key = JSON.stringify([page,list.map(e => [e.id,e.inRoute,e.photos.map(p => p.photo.url)]),catalogStatus]);
    if(key !== structureKey){
      structureKey = key;
      refs.roads.innerHTML = list.map((entry,index) => roadHTML(entry,start+index)).join("");
    }
    const linked = all.filter(e => e.photos.length).length;
    refs.lead.textContent = all.length
      ? `선택 경로의 폭 여유 주의 구간 ${all.length}개 · 사진 연결 ${linked}개 · 출발 → 목적지 순서`
      : "현재 선택 경로에 폭 여유 주의(노랑) 구간이 없습니다.";
    const pages = pageCount();
    refs.pager.hidden = pages < 2;
    refs.pageStatus.textContent = pages < 2 ? "" : `${page+1} / ${pages} 쪽 · ${start+1}~${start+list.length}번째 구간`;
    for(const button of refs.pager.querySelectorAll("[data-review-page]")){
      const step = Number(button.dataset.reviewPage);
      button.disabled = step < 0 ? page <= 0 : page >= pages-1;
    }
    syncStates();
  }

  function turnPage(step){
    const next = Math.min(pageCount()-1,Math.max(0,page+step));
    if(next === page) return;
    page = next;
    render();
    refs?.pager.querySelector(`[data-review-page="${step}"]`)?.focus({preventScroll:true});
  }

  function roadItem(id){
    return refs ? [...refs.roads.children].find(li => li.dataset.roadId === id) ?? null : null;
  }

  function stateOf(entry){
    const road = roadOf(entry);
    const states = new Map();
    let record = null;
    // 모든 연결 사진의 상태를 물어 근거 준비(해시 확인)를 함께 시작한다. 기록은 도로·차량당 하나다.
    for(const item of entry.photos){
      let s;
      try { s = review.getState(item.photo,road); } catch { s = {enabled:false,message:"판단 저장 상태를 확인하지 못했습니다."}; }
      states.set(item,s || {enabled:false});
      record ||= s?.record ?? null;
    }
    const selected = entry.photos.find(p => p.photo.url === entry.selectedUrl)
      ?? entry.photos.find(p => record && p.photo.url === record.photoUrl) ?? entry.photos[0] ?? null;
    if(selected && entry.selectedUrl !== selected.photo.url) entry.selectedUrl = selected.photo.url;
    return {road,selected,state:selected ? states.get(selected) : {enabled:false},record};
  }

  function syncStates(){
    if(!dialog?.open || destroyed) return;
    for(const entry of entryList()){
      const item = roadItem(entry.id);
      if(!item) continue;
      const {selected,state,record} = stateOf(entry);
      const pending = entry.pending;
      const canSave = Boolean(selected && state.enabled && !pending);
      const reasonContext=JSON.stringify([selected?.photo.url,state.contextKey ?? state.vehicleLabel]);
      if(entry.reasonContext !== reasonContext){
        entry.reasonContext=reasonContext;
        entry.reason=record && selected && record.photoUrl === selected.photo.url && record.reason !== DEFAULT_MANUAL_REASON ? record.reason || "" : "";
      }
      item.querySelector(".cctv-photo-review-reason").disabled=!canSave;
      item.querySelector(".cctv-photo-reason-text").value=entry.reason;
      item.querySelector(".cctv-photo-review-original").textContent=state.originalText || "AI 원본: 확인할 결과 없음";
      const fieldset = item.querySelector(".cctv-photo-review-decisions");
      const checked = pending?.decision ?? (record?.photoUrl === selected?.photo.url ? record?.decision : "") ?? "";
      for(const radio of fieldset.querySelectorAll("input")) radio.checked = radio.value === checked;
      fieldset.disabled = !canSave;
      item.querySelector(".route-review-reset").disabled = Boolean(pending) || !record || !state.enabled;
      for(const figure of item.querySelectorAll(".route-review-photo")){
        const url = figure.dataset.photoUrl;
        figure.querySelector(".route-review-pick").setAttribute("aria-pressed",String(url === selected?.photo.url));
        figure.querySelector(".route-review-evidence").hidden = !(record && record.photoUrl === url);
        figure.classList.toggle("is-evidence",Boolean(record && record.photoUrl === url));
      }
      const verdictLabel = WIDTH_VERDICT_LABELS[entry.verdict] || entry.verdict;
      item.querySelector(".route-review-road-state").textContent = !entry.inRoute
        ? "현재 추천 경로에서 제외됨" + (record?.decision === "impassable" ? " · 통행 불가 판단 적용" : "")
        : record?.decision === "passable" ? "현재 추천 경로에 포함 · 통행 가능 · 관제자 확인 · 초록"
        : `현재 추천 경로에 포함 · ${verdictLabel}`;
      item.querySelector(".route-review-summary").textContent = pending
        ? pending.kind === "reset" ? "결정 초기화 중…" : "판단 저장 중…"
        : !entry.photos.length ? "연결된 사진이 없어 판단할 수 없습니다."
        : record ? `저장됨 · ${decisionLabel(record.decision)} · 근거 ${labelOf(entry,record.photoUrl)} · 관제자 확인 · 사유: ${record.reason || DEFAULT_MANUAL_REASON} · 이 탭`
        : !state.enabled ? state.message || "판단 저장을 준비하는 중입니다."
        : "선택하면 바로 저장되고 예상 경로를 다시 계산합니다.";
    }
  }

  function labelOf(entry,url){
    const item = entry.photos.find(p => p.photo.url === url);
    return item ? `${item.group.label || "CCTV 지점"} · ${item.photo.label || "방향 미제공"}` : "다른 사진";
  }

  // ── 조작 ────────────────────────────────────────────────────

  function onClick(event){
    const radio=event.target.closest('.cctv-photo-review-decisions input[type="radio"]');
    if(radio && !radio.closest("fieldset").disabled){
      const entry=entries.get(radio.closest("[data-review-road]")?.dataset.reviewRoad);
      if(entry){
        const {selected,record}=stateOf(entry);
        if(record?.photoUrl === selected?.photo.url && record?.decision === radio.value &&
          record.reason !== (entry.reason?.trim() || DEFAULT_MANUAL_REASON))void saveDecision(entry,radio.value);
      }
      return;
    }
    const reason=event.target.closest("[data-review-reason]");
    if(reason){
      const item=reason.closest(".route-review-road"),input=item.querySelector(".cctv-photo-reason-text");
      if(reason.closest("fieldset").disabled)return;
      input.value=reason.dataset.reviewReason;
      changeReason(input);return;
    }
    const pick = event.target.closest("[data-review-pick]");
    if(pick){
      const entry = entries.get(pick.dataset.reviewRoad);
      if(entry){ entry.selectedUrl = pick.dataset.reviewPick; syncStates(); }
      return;
    }
    const big = event.target.closest("[data-review-open]");
    if(big){
      const entry = entries.get(big.dataset.reviewRoad);
      const item = entry?.photos.find(p => p.photo.url === big.dataset.reviewOpen);
      if(item) photos.openSite(item.group.siteId,{photoUrls:entry.photos.map(p => p.photo.url),
        preferredPhotoUrl:item.photo.url,
        scopeLabel:`추천 경로 노랑 구간 · ${displayRoadName(entry.label)} 연결 사진`});
      return;
    }
    const reset = event.target.closest("[data-review-reset]");
    if(reset){ void resetDecision(entries.get(reset.dataset.reviewReset)); return; }
    const pager = event.target.closest("[data-review-page]");
    if(pager && !pager.disabled) turnPage(Number(pager.dataset.reviewPage));
  }

  function onChangeDecision(event){
    const radio = event.target;
    if(radio?.classList.contains("cctv-photo-reason-text")){changeReason(radio,{save:false});return;}
    if(radio?.type !== "radio" || !["passable","impassable"].includes(radio.value)) return;
    const entry = entries.get(radio.closest("[data-review-road]")?.dataset.reviewRoad);
    if(entry) void saveDecision(entry,radio.value);
  }

  function changeReason(input,{save=true}={}){
    const entry=entries.get(input.closest(".route-review-road")?.dataset.roadId);
    if(!entry || input.closest("fieldset").disabled)return;
    entry.reason=input.value;
    const {selected,record}=stateOf(entry);
    if(save && record?.photoUrl === selected?.photo.url)void saveDecision(entry,record.decision);
  }

  async function saveDecision(entry,decision){
    if(destroyed || entry.pending) return;
    const {road,selected,state} = stateOf(entry);
    if(!selected || !state.enabled){ syncStates(); return; }
    const request = {kind:"save",decision};
    entry.pending = request;
    syncStates();
    let result;
    try { result = await review.saveDecision(selected.photo,road,decision,entry.reason); }
    catch { result = {ok:false,error:"판단을 저장하지 못했습니다. 다시 선택해 주세요."}; }
    finish(entry,request,result,"판단을 저장하지 못했습니다. 다시 선택해 주세요.");
  }

  async function resetDecision(entry){
    if(!entry || destroyed || entry.pending) return;
    const {road,selected,record} = stateOf(entry);
    if(!record || !selected) return;
    const request = {kind:"reset"};
    entry.pending = request;
    syncStates();
    let result;
    try { result = await review.revoke(selected.photo,road); }
    catch { result = {ok:false,error:"결정을 초기화하지 못했습니다. 다시 시도해 주세요."}; }
    finish(entry,request,result,"결정을 초기화하지 못했습니다.");
  }

  function finish(entry,request,result,failure){
    if(destroyed || entry.pending !== request) return;
    entry.pending = null;
    syncStates();
    if(!result?.ok){
      const item = roadItem(entry.id);
      if(item) item.querySelector(".route-review-summary").textContent = result?.error || failure;
    }
  }

  function destroy(){
    if(destroyed) return;
    destroyed = true;
    unsubscribeCatalog?.(); unsubscribeReview?.();
    document.removeEventListener("keydown",onKeyDown);
    releaseSources();
    entries.clear();
    dialog?.remove();
    dialog = null; refs = null;
  }

  function buttonHTML(){
    const list = entryList(), linked = list.filter(e => e.photos.length).length;
    if(!list.length) return "";
    return `<button type="button" class="route-review-button" data-act="route-review" aria-pressed="${Boolean(dialog?.open)}">`
      + `<span>노랑 구간 CCTV 판단</span><small>폭 여유 주의 ${list.length}구간 · 사진 연결 ${linked}구간</small></button>`;
  }

  return {
    setRoute,
    buttonHTML,
    open:() => open({focus:true}),
    close:() => close({byUser:true}),
    isOpen:() => Boolean(dialog?.open),
    count:() => entries.size,
    page:() => ({index:page,pages:pageCount(),perPage:ROADS_PER_PAGE}),
    roads:() => entryList().map(e => ({id:e.id,label:e.label,inRoute:e.inRoute,photoCount:e.photos.length})),
    handleAction(action){
      if(destroyed || action !== "route-review") return false;
      open({focus:true});
      return true;
    },
    destroy,
  };
}
