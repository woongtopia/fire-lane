/* 현재 선택 경로의 노랑(폭 여유 주의) 구간에 연결된 CCTV 사진을 한 창에 모아 보여 주고,
   관제 사용자의 통행 가능/불가 선택을 기존 임시 판단 저장소(photo-review)에 넘긴다.
   경로 비용·판정은 여기서 만들지 않는다. 저장·철회 뒤의 재계산은 map-assessment가 구독하는
   manualReview 통지로 이어지며, 이 창은 od.js가 넘기는 재계산 결과를 받아 상태만 갱신한다. */
import {displayRoadName,matchesDestinationPhoto} from "./route-photos.js";
import {createRouteDirectionMatcher} from "../route-cctv-directions.js";
import {evidenceRoadId} from "../apartment-candidates.js";
import {WIDTH_VERDICT_LABELS} from "../road-assessment/width-policy.js";
import {createPhotoThumbnails} from "./photo-thumbnails.js";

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
// facesRoute(group,photo,roadId)를 주면 그 도로의 경로 구간을 비추는 방향의 사진만 붙인다.
export function collectYellowRoads(route, catalog, facesRoute=null){
  const status = catalog?.status === "ready" ? "ready" : catalog?.status === "error" ? "error" : "loading";
  if(!route?.ok) return {status,roads:[]};
  const roads = new Map();
  for(const feature of route.features || []){
    const p = feature?.properties, id = evidenceRoadId(route,p);
    if(typeof id !== "string" || !id || roads.has(id) || effectiveVerdict(p) !== "needs_cv") continue;
    roads.set(id,{id,label:p.road_name || "도로명 미제공",marginM:p.demo_margin_m ?? null,
      widthSource:p.demo_width_source ?? null,verdict:"needs_cv",manualDecision:p.demo_manual_decision ?? null,
      inRoute:true,photos:[]});
  }
  attachPhotos(roads,catalog,facesRoute);
  return {status,roads:[...roads.values()]};
}

/* 경로에서 빠진 구간(inRoute=false)은 대조할 경로 선분이 없으므로 앞서 붙인 사진을 그대로 둔다.
   그래야 이미 내린 판단의 근거 사진이 재계산 뒤에도 카드에 남는다. */
function attachPhotos(roads,catalog,facesRoute=null){
  const keep = road => Boolean(facesRoute) && road.inRoute === false;
  for(const road of roads.values()) if(!keep(road)) road.photos = [];
  if(catalog?.status !== "ready") return;
  for(const group of catalog.groups || []){
    for(const photo of group.photos || []){
      const roadId = catalog.roadLinks.get(photo.url), road = roads.get(roadId);
      if(!road || keep(road) || road.photos.some(entry => entry.photo.url === photo.url)) continue;
      if(facesRoute && !facesRoute(group,photo,roadId,catalog)) continue;
      road.photos.push({group,photo});
    }
  }
}

export function createRouteReview({photos,review,resolvePhotoSource=null,getCctvFeatures=()=>null,onChange=()=>{}}={}){
  let dialog = null, refs = null, destroyed = false, fallback = false;
  let routeKey = "", dismissedKey = "", structureKey = "", catalogStatus = "loading";
  let page = 0, toastTimer = null;
  const entries = new Map();   // 도로 ID → 항목. 같은 출발·도착 안에서는 판단 뒤에도 항목을 유지한다.
  const number = ++reviewNumber;
  // 공유 사진의 blob 원본은 경로 CCTV 격자 창과 같은 규칙으로 받고, 늦게 준비되면 해당 그림만 채운다.
  const thumbnails = createPhotoThumbnails({resolvePhotoSource,onReady(photo,url){
    const figure = dialog && [...dialog.querySelectorAll(".route-review-photo")].find(f => f.dataset.photoUrl === photo.url);
    const image = figure?.querySelector("img");
    if(image){ image.src = url; image.hidden = false; }
  }});
  const releaseSources = () => thumbnails.release();

  function entryList(){ return [...entries.values()]; }

  /* 도착지 주변 CCTV 목록(§407-2)과 같은 대조로, 그 도로의 경로 구간을 비추는 방향의 사진만 고른다(§433).
     CCTV 설치 좌표를 모르거나 사진의 촬영 방향이 기록되지 않았으면 그 사진은 붙이지 않는다. */
  let matchesDirection = createRouteDirectionMatcher(null,null,{wholeRoute:true});
  function facesRoute(group,photo,roadId,catalog){
    const features = getCctvFeatures() || [];
    const sourceFeatureIndex = features.findIndex(feature => feature?.properties?.cctv_site_id === group.siteId
      && feature.geometry?.type === "Point");
    if(sourceFeatureIndex < 0) return false;
    const site = {siteId:group.siteId,coordinates:features[sourceFeatureIndex].geometry.coordinates,sourceFeatureIndex};
    return matchesDestinationPhoto(site,photo,catalog,matchesDirection);
  }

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
    matchesDirection = createRouteDirectionMatcher(route,null,{wholeRoute:true});
    const collected = collectYellowRoads(route,photos.getCatalog(),facesRoute);
    catalogStatus = collected.status;
    const current = new Map((route.features || []).map(f => [evidenceRoadId(route,f?.properties),f?.properties]));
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
    attachPhotos(entries,photos.getCatalog(),facesRoute);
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
    attachPhotos(entries,catalog,facesRoute);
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
      <p class="cctv-photo-review-toast route-review-toast" role="status" aria-live="polite" aria-atomic="true" hidden></p>
      <footer class="route-review-footer">
        <nav class="route-review-pager" aria-label="확인 구간 쪽 넘기기" hidden>
          <button type="button" class="route-review-page" data-review-page="-1">← 이전 ${ROADS_PER_PAGE}개</button>
          <span class="route-review-page-status" role="status" aria-live="polite"></span>
          <button type="button" class="route-review-page" data-review-page="1">다음 ${ROADS_PER_PAGE}개 →</button>
        </nav>
        <p>가능/불가를 고르면 해당 차량의 예상 경로를 다시 계산합니다. 불가는 경로에서 제외하고, 가능은 초록·가중치 1로 반영합니다. AI 원본 폭·색은 보존합니다.</p></footer>`;
    refs = {lead:dialog.querySelector(".route-review-lead"),roads:dialog.querySelector(".route-review-roads"),
      toast:dialog.querySelector(".route-review-toast"),
      pager:dialog.querySelector(".route-review-pager"),
      pageStatus:dialog.querySelector(".route-review-page-status")};
    dialog.querySelector(".route-review-close").addEventListener("click",() => close({byUser:true}));
    dialog.addEventListener("click",onClick);
    dialog.addEventListener("change",onChangeDecision);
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
    clearToast();
    if(!dialog?.open) return;
    if(!fallback && typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
    notify();
  }

  // ── 표시 ────────────────────────────────────────────────────

  const photoSource = photo => thumbnails.sourceOf(photo);

  // 사진을 누르면 크게 본다(돋보기 커서). 판단 근거로 삼을 사진은 사진 아래 이름을 눌러 고른다(2026-11-15 사용자 요청, DECISIONS §436).
  function photoHTML(entry,{group,photo}){
    const source = photoSource(photo);
    const label = `${group.label || "CCTV 지점"} · ${photo.label || "방향 미제공"}`;
    return `<figure class="route-review-photo" data-photo-url="${esc(photo.url)}">
      <button type="button" class="route-review-zoom" data-review-open="${esc(photo.url)}" data-review-road="${esc(entry.id)}" aria-label="${esc(label)} 크게 보기" title="크게 보기">
        <img alt="${esc(label)} 현장 촬영 사진" decoding="async"${source ? ` src="${esc(source)}"` : " hidden"}>
        <span class="route-review-evidence" hidden>판단 근거</span>
      </button>
      <figcaption><button type="button" class="route-review-pick" data-review-pick="${esc(photo.url)}" data-review-road="${esc(entry.id)}" aria-pressed="false" title="이 사진을 판단 근거로 선택">${esc(label)}</button></figcaption>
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
      </div>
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
      const fieldset = item.querySelector(".cctv-photo-review-decisions");
      const checked = pending?.decision ?? (record?.photoUrl === selected?.photo.url ? record?.decision : "") ?? "";
      // 별도 초기화 버튼은 두지 않는다. 색이 들어온 같은 판단을 한 번 더 누르면 철회한다(사진창과 같은 동작, DECISIONS §436).
      // 새 판단은 저장할 수 없지만 철회는 할 수 있는 상태에서는 선택된 버튼만 열어 둔다.
      const canReset = !pending && Boolean(checked) && (state.revocable ?? Boolean(record && state.enabled));
      for(const radio of fieldset.querySelectorAll("input")){
        radio.checked = radio.value === checked;
        radio.disabled = !canSave && !(canReset && radio.value === checked);
      }
      fieldset.disabled = !canSave && !canReset;
      for(const figure of item.querySelectorAll(".route-review-photo")){
        const url = figure.dataset.photoUrl;
        figure.querySelector(".route-review-pick").setAttribute("aria-pressed",String(url === selected?.photo.url));
        figure.classList.toggle("is-selected",url === selected?.photo.url);
        figure.querySelector(".route-review-evidence").hidden = !(record && record.photoUrl === url);
        figure.classList.toggle("is-evidence",Boolean(record && record.photoUrl === url));
      }
      const verdictLabel = WIDTH_VERDICT_LABELS[entry.verdict] || entry.verdict;
      item.querySelector(".route-review-road-state").textContent = !entry.inRoute
        ? "현재 추천 경로에서 제외됨" + (record?.decision === "impassable" ? " · 통행 불가 판단 적용" : "")
        : record?.decision === "passable" ? "현재 추천 경로에 포함 · 통행 가능 · 관제자 확인 · 초록"
        : `현재 추천 경로에 포함 · ${verdictLabel}`;
      const summary = pending
        ? pending.kind === "reset" ? "결정 초기화 중…" : "판단 저장 중…"
        : !entry.photos.length ? "경로 방향을 찍은 연결 사진이 없어 판단할 수 없습니다."
        : record ? `저장됨 · ${decisionLabel(record.decision)} · 근거 ${labelOf(entry,record.photoUrl)} · 관제자 확인 · ${state.authoritative ? "공용 신고 경로 적용" : state.shared ? "공용 서버 이력 · 이번 신고·탭 경로 적용" : "이 탭"}`
        : !state.enabled ? state.message || "판단 저장을 준비하는 중입니다."
        : "";   // 판단할 수 있는 상태의 "선택하면 …" 안내와 AI 원본 줄은 두지 않는다(2026-11-15 사용자 요청, DECISIONS §436).
      item.querySelector(".route-review-summary").textContent=[summary,state.history].filter(Boolean).join(" · ");
    }
  }

  function labelOf(entry,url){
    const item = entry.photos.find(p => p.photo.url === url);
    return item ? `${item.group.label || "CCTV 지점"} · ${item.photo.label || "방향 미제공"}` : "다른 사진";
  }

  // ── 조작 ────────────────────────────────────────────────────

  function onClick(event){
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
    // 같은 라디오는 change를 내지 않으므로 다시 누른 판단의 철회는 여기서 처리한다.
    const radio = event.target.closest('.cctv-photo-review-decisions input[type="radio"]');
    if(radio){
      const entry = entries.get(radio.closest("[data-review-road]")?.dataset.reviewRoad);
      if(!entry || radio.disabled || radio.closest("fieldset").disabled) return;
      const {selected,record} = stateOf(entry);
      if(record && record.photoUrl === selected?.photo.url && record.decision === radio.value) void resetDecision(entry);
      return;
    }
    const pager = event.target.closest("[data-review-page]");
    if(pager && !pager.disabled) turnPage(Number(pager.dataset.reviewPage));
  }

  function onChangeDecision(event){
    const radio = event.target;
    if(radio?.type !== "radio" || !["passable","impassable"].includes(radio.value)) return;
    const entry = entries.get(radio.closest("[data-review-road]")?.dataset.reviewRoad);
    if(entry) void saveDecision(entry,radio.value);
  }

  async function saveDecision(entry,decision){
    if(destroyed || entry.pending) return;
    const {road,selected,state} = stateOf(entry);
    if(!selected || !state.enabled){ syncStates(); return; }
    const request = {kind:"save",decision};
    entry.pending = request;
    syncStates();
    let result;
    try { result = await review.saveDecision(selected.photo,road,decision); }
    catch { result = {ok:false,error:"판단을 저장하지 못했습니다. 다시 선택해 주세요."}; }
    finish(entry,request,result,"판단을 저장하지 못했습니다. 다시 선택해 주세요.");
  }

  async function resetDecision(entry){
    if(!entry || destroyed || entry.pending) return;
    const {road,selected,record,state} = stateOf(entry);
    if((!record && !state?.cancelId) || !selected) return;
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
      return;
    }
    showToast(request.kind === "reset" ? "선택이 초기화 되었습니다" : result.message || "선택이 경로에 반영되었습니다");
  }

  // 사진창과 같은 성공 알림을 1초 보인다. 창의 조작과 초점을 가로채지 않는다.
  function clearToast(){
    clearTimeout(toastTimer); toastTimer = null;
    if(!refs?.toast) return;
    refs.toast.hidden = true; refs.toast.textContent = "";
  }
  function showToast(message){
    clearToast();
    if(!refs?.toast || !dialog?.open) return;
    refs.toast.textContent = message; refs.toast.hidden = false;
    toastTimer = setTimeout(clearToast,1000);
  }

  function destroy(){
    if(destroyed) return;
    destroyed = true;
    clearToast();
    unsubscribeCatalog?.(); unsubscribeReview?.();
    document.removeEventListener("keydown",onKeyDown);
    thumbnails.destroy();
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
