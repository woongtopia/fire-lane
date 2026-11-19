/* 도착지 주변 CCTV를 한 화면 격자로 보여 주는 별도 브라우저 창(#398).
   출발지·도착지가 정해지면 window.open 으로 화면 절반 크기의 창을 띄운다. 관제실은 모니터가 여럿이라
   이 창을 다른 모니터로 옮겨 두고 본다. 칸 하나를 누르면 본 화면의 기존 사진창(openSite/locateSite)으로 이어지며
   목록 창은 그대로 남는다. 같은 날 후속 요청으로 페이지 안 dialog 에서 별도 창으로 바꿨다.
   CCTV 목록·도착지 거리 순서·사진은 route-photos.js의 collectDestinationPhotos 결과를 그대로 받으며
   여기서 거리·통행 판정을 다시 계산하지 않는다. 경로 비용·판정도 만들지 않는다.
   - 사용자가 창을 닫은 출발·도착에서는 다시 자동으로 열지 않는다(빠른·안전 전환은 같은 출발·도착).
   - 추천 경로나 방향 근거가 없으면 열린 창에 빈 상태를 보인다. 본 화면이 닫히면 함께 닫는다.
   - 팝업 차단 등으로 열지 못하면 패널의 `한 화면` 버튼(사용자 조작)으로 다시 연다. */
import {createPhotoThumbnails} from "./photo-thumbnails.js";
import {registerAuxiliaryWindow,unregisterAuxiliaryWindow} from "./photo-window.js";

export const GRID_WINDOW_NAME = "firelane-route-cctv";
const esc = value => String(value ?? "").replace(/[&<>"']/g,
  c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const EMPTY = {status:"empty",cctvStatus:"unavailable",nearbyRadiusM:null,roads:[],sites:[]};

// 전달된 CCTV 사진의 첫 장을 쓴다. 빈 photos는 이번 회차 사진이 없다는 뜻이다.
export function tilePhoto(site){
  if(Array.isArray(site?.photos)){
    return site.photos.find(photo => photo?.url) || null;
  }

  for(const road of site?.roads || []){
    for(const photo of road.photos || []){
      if(photo?.url) return photo;
    }
  }

  return null;
}

/* 새 창 크기·위치: 화면(availWidth·availHeight)의 가로 절반, 오른쪽 절반 자리. 화면 크기를 모르면 열지 않는다. */
export function gridWindowFeatures(screen){
  const width = Math.round(screen?.availWidth || 0), height = Math.round(screen?.availHeight || 0);
  if(!(width > 0 && height > 0)) return null;
  const w = Math.max(480,Math.round(width/2)), h = Math.max(480,Math.round(height*0.9));
  const left = Math.round((screen.availLeft || 0)+width-w), top = Math.round((screen.availTop || 0)+(height-h)/2);
  return `popup=yes,width=${w},height=${h},left=${left},top=${top},resizable=yes,scrollbars=yes`;
}

function defaultOpenWindow(){
  const features = gridWindowFeatures(globalThis.screen);
  if(!features || typeof globalThis.open !== "function") return null;
  try { return globalThis.open("",GRID_WINDOW_NAME,features) || null; } catch { return null; }
}

/* 본 화면의 스타일시트·테마를 그대로 가져온다(캐시 스탬프 ?v=BUILD 포함). */
function skeletonHTML(baseDocument){
  const links = [...baseDocument.querySelectorAll('link[rel="stylesheet"]')].map(link => link.href).filter(Boolean);
  const theme = baseDocument.documentElement?.dataset?.theme || "";
  return `<!doctype html><html lang="ko"${theme ? ` data-theme="${esc(theme)}"` : ""}><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>도착지 주변 CCTV · Fire-Lane</title>
${links.map(href => `<link rel="stylesheet" href="${esc(href)}">`).join("\n")}</head>
<body class="route-cctv-grid-page" data-route-cctv-grid="">
<header class="route-cctv-grid-header">
  <div class="route-cctv-grid-toolbar">
    <h1>도착지 주변 CCTV</h1>
    <button type="button" class="route-cctv-grid-close" aria-label="창 닫기" title="창 닫기 (Esc)">✕</button>
  </div>
  <p class="route-cctv-grid-lead" role="status" aria-live="polite"></p>
</header>
<main class="route-cctv-grid-body"><ul class="route-cctv-grid" aria-label="도착지 주변 CCTV 칸"></ul></main>
<p class="route-cctv-grid-footer">칸을 누르면 본 화면에 그 CCTV의 사진창이 열리고 이 목록 창은 그대로 남습니다. 이 창은 다른 모니터로 옮겨 둘 수 있습니다. 사진 출처·촬영 시각은 사진창에서 확인하세요. 실시간 CCTV 영상이 아닙니다. 실제 촬영 범위는 미확인입니다.</p>
</body></html>`;
}

// 도로명 표시 함수는 목록 소유자가 전달한다. 격자에서 소유 모듈을 다시 import하지 않는다.
export function createRouteCctvGrid({getCctvIconUrl=()=>"",formatRoadName=String,resolvePhotoSource=null,onPick=()=>{},onChange=()=>{},
  openWindow=defaultOpenWindow,baseDocument=()=>globalThis.document}={}){
  let win = null, doc = null, refs = null, destroyed = false;
  let evidence = EMPTY, endpointsKey = "", dismissedKey = null, structureKey = "", selectedSiteId = null;
  const thumbnails = createPhotoThumbnails({resolvePhotoSource,onReady(photo,url){
    const image = doc && [...doc.querySelectorAll(".route-cctv-tile img[data-photo-url]")]
      .find(img => img.dataset.photoUrl === photo.url);
    if(image){ image.src = url; image.hidden = false; }
  }});
  const notify = () => { if(!destroyed) onChange(); };
  const windowOpen = () => Boolean(win) && win.closed !== true;

  // 본 화면을 닫거나 떠나면 목록 창도 닫는다(본 화면 없이 남은 창은 사진창으로 이어질 수 없다).
  const onOpenerHide = () => close();
  if(typeof globalThis.addEventListener === "function") globalThis.addEventListener("pagehide",onOpenerHide);

  function onWindowHide(event){
    // 사용자가 창을 닫은 것(또는 다른 주소로 떠난 것)이다. 이 출발·도착에서는 다시 자동으로 열지 않는다.
    if(event?.currentTarget !== win && event?.target?.defaultView !== win) return;
    dismissedKey = endpointsKey;
    forget();
    notify();
  }

  function forget(){
    if(win){
      unregisterAuxiliaryWindow(win);
      try { win.removeEventListener("pagehide",onWindowHide); } catch { /* 이미 닫힌 창 */ }
    }
    win = null; doc = null; refs = null; structureKey = "";
  }

  function onClick(event){
    const close = event.target.closest(".route-cctv-grid-close");
    if(close){ win?.close(); return; }
    const tile = event.target.closest("[data-grid-site]");
    if(!tile || destroyed) return;
    onPick(tile.dataset.gridSite);
    // 사진창은 본 화면에 열리므로 본 화면을 앞으로 가져온다(모니터가 하나일 때). 허용하지 않는 브라우저도 있다.
    try { globalThis.focus?.(); } catch { /* 브라우저가 막으면 그대로 둔다 */ }
  }

  function onKeyDown(event){
    if(event.key === "Escape"){ event.preventDefault(); win?.close(); }
  }

  function mount(){
    const base = baseDocument();
    if(!base) return false;
    const next = openWindow();
    if(!next || next.closed === true) return false;
    if(next !== win) forget();
    win = next;
    doc = win.document;
    if(!doc?.body?.dataset || !("routeCctvGrid" in doc.body.dataset)){
      // 본 화면의 링크·테마는 open() 전에 읽는다(같은 문서를 쓰는 검증에서는 open() 이 먼저 비워 버린다).
      const html = skeletonHTML(base);
      doc.open(); doc.write(html); doc.close();
      doc = win.document;
      doc.addEventListener("click",onClick);
      doc.addEventListener("keydown",onKeyDown);
      win.addEventListener("pagehide",onWindowHide);
    }
    // 이 창에서 칸을 누르면 사진창 팝업은 이 창의 사용자 조작으로 연다.
    registerAuxiliaryWindow(win);
    refs = {lead:doc.querySelector(".route-cctv-grid-lead"),tiles:doc.querySelector(".route-cctv-grid")};
    structureKey = "";
    return true;
  }

  /* force 는 패널 버튼처럼 사용자가 직접 연 경우다(팝업 차단에도 사용자 조작은 허용된다).
     그 외(자동)는 사용자가 닫은 출발·도착을 존중한다. */
  function open({force=false}={}){
    if(destroyed) return false;
    if(force) dismissedKey = null;
    else if(dismissedKey === endpointsKey) return false;
    if(!windowOpen() && !mount()) return false;
    render();
    if(force){ try { win.focus(); } catch { /* 허용하지 않는 브라우저 */ } }
    notify();
    return true;
  }

  function close(){
    if(!windowOpen()) return false;
    const target = win;
    forget();
    try { target.close(); } catch { /* 이미 닫힌 창 */ }
    notify();
    return true;
  }

  /* endpointsKey 는 출발·도착만의 키다(빠른·안전 전환은 같은 키). 키가 바뀌면 새 신고로 보고 자동으로 연다.
     출발·도착을 비우면 창을 닫지 않고 빈 상태를 보인다. */
  function setEvidence(next,{endpointsKey:key=""}={}){
    if(destroyed) return;
    const changed = key !== endpointsKey;
    if(changed){ endpointsKey = key; thumbnails.release(); structureKey = ""; }
    evidence = next?.status && next.status !== "empty" ? next : EMPTY;
    if(selectedSiteId && !evidence.sites.some(site=>site.siteId===selectedSiteId))selectedSiteId=null;
    if(evidence.status === "empty"){ render(); return; }
    if(changed) open();
    else render();
  }

  function photoStatus(site){
    if(site.virtualCamera)return "저장된 시나리오 사진 보기";
    if(site.waiting)return "이번 회차 사진 미수신";
    return evidence.status === "error" ? "사진 연결 확인 실패"
      : evidence.status !== "ready" ? "사진 연결 확인 중"
      : site.photoUrls.length ? `사진 ${site.photoUrls.length}장` : "사진 없음";
  }

  function tileHTML(site){
    const photo = tilePhoto(site), source = photo ? thumbnails.sourceOf(photo) : null;
    const siteLabel = formatRoadName(
      site.label || site.address || site.primaryRoad?.label || "CCTV 지점"
    );
    const iconUrl = getCctvIconUrl();
    const selectedIconUrl = getCctvIconUrl({selected:true});
    // 선택 시 아이콘을 보라색(지도·사진창과 같은 선택 아이콘)으로 바꾸므로 두 주소를 칸에 둔다.
    const media = photo
      ? `<img data-photo-url="${esc(photo.url)}" alt="${esc(`${site.label || "CCTV 지점"} · ${photo.label || "방향 미제공"} 촬영 사진`)}" decoding="async"${source ? ` src="${esc(source)}"` : " hidden"}>`
      : `<span class="route-cctv-tile-empty"><img class="route-cctv-tile-icon"${iconUrl ? ` src="${esc(iconUrl)}"` : ""} data-icon="${esc(iconUrl)}" data-icon-selected="${esc(selectedIconUrl || iconUrl)}" alt="" aria-hidden="true"><span>${esc(photoStatus(site))}</span></span>`;
    const title = `${site.address || site.label || "CCTV 지점"} · ${site.virtualCamera || photo ? "연결 사진 보기" : "본 화면에서 CCTV 위치와 도로 영역 표시"}`;
    return `<li class="route-cctv-tile">
      <button type="button" data-grid-site="${esc(site.siteId)}" aria-pressed="false" title="${esc(title)}" data-title="${esc(title)}">
        <span class="route-cctv-tile-media">${media}<span class="route-cctv-tile-markers"><span class="route-cctv-tile-identity"><span class="route-photo-order" aria-label="${site.order}번째 CCTV">${site.order}</span></span><span class="route-cctv-tile-selected" role="img" aria-label="사진창에 열림" title="사진창에 열림" hidden></span></span></span>
        <span class="route-cctv-tile-caption"><span class="route-cctv-tile-text"><strong>${esc(site.address || siteLabel)}</strong><span>${esc(photoStatus(site))}</span></span><span class="route-photo-verdict route-cctv-tile-verdict" hidden></span></span>
      </button>
    </li>`;
  }

  function render(){
    if(!windowOpen() || !refs) return;
    const base = baseDocument();
    if(base && doc.documentElement) doc.documentElement.dataset.theme = base.documentElement?.dataset?.theme || "";
    const sites = evidence.sites || [];
    const key = JSON.stringify([evidence.status,evidence.cctvStatus,evidence.hasRoute,sites.map(site =>
      [site.siteId,site.order,site.label,site.primaryRoad?.label,site.address,site.waiting,site.photoUrls,tilePhoto(site)?.url ?? null])]);
    if(key !== structureKey){
      structureKey = key;
      refs.tiles.innerHTML = sites.length ? sites.map(tileHTML).join("")
        : `<li class="route-cctv-grid-empty">${evidence.status === "empty" ? "본 화면에서 출발지와 도착지를 정하면 도착지 주변 CCTV를 보입니다."
          : evidence.hasRoute===false ? "추천 경로가 없어 CCTV가 비추는 구간을 확인할 수 없습니다."
          : evidence.cctvStatus !== "ready" ? "CCTV 설치 위치 자료를 확인할 수 없습니다."
          : evidence.status==="error" ? "사진과 도로 연결 자료를 불러오지 못했습니다."
          : evidence.status!=="ready" ? "현재 사진과 촬영 방향을 확인하고 있습니다."
          : `도착지 ${evidence.nearbyRadiusM}m 이내에서 추천 경로 구간을 비추는 것으로 확인된 CCTV가 없습니다.`}</li>`;
    }
    const radius = evidence.nearbyRadiusM ? ` · 도착지에서 ${evidence.nearbyRadiusM}m 이내` : "";
    refs.lead.textContent = evidence.status === "empty" ? "출발지·도착지 미지정" : `추천 경로 구간을 비추는 CCTV · 도착지에서 가까운 순서 · ${sites.length}개 CCTV${radius}`;
    applyJudgments(sites);
    applySelection();
  }

  /* 목록 소유자가 보낸 최종 판단만 반영한다. 사진·순서가 같으면 카드와 포커스를 유지한 채 표시만 갱신한다.
     순번 옆 가능·불가·보류 배지는 2026-11-19 사용자 요청으로 화면에서 뺐다(DECISIONS §447). 요약은 칸의
     data-judgment 와 제목(title)에 남겨 마우스 안내로 확인할 수 있다. */
  function applyJudgments(sites){
    const judgments = new Map(sites.map(site => [site.siteId,site.judgment]));
    const byId = new Map(sites.map(site => [site.siteId,site]));
    for(const button of refs.tiles.querySelectorAll("[data-grid-site]")){
      /* 통행 판단(도로의 현재 판정)은 통행 검토 요약과 따로 보인다(2026-11-10 사용자 요청).
         2026-11-16 사용자 요청으로 배지를 주소 줄 오른쪽에 두고 칸 상자의 테두리도 판단색으로 둔다(data-verdict).
         신고 중 사진 없는 칸의 CCTV 아이콘은 지도와 같은 방향별 관측·재확인 표시를 사용한다. */
      const site = byId.get(button.dataset.gridSite);
      const verdict = site?.verdict && site.verdictLabel ? site.verdict : "";
      if(verdict) button.dataset.verdict = verdict; else delete button.dataset.verdict;
      const pill = button.querySelector(".route-cctv-tile-verdict");
      if(pill){
        pill.hidden = !verdict;
        if(verdict) pill.dataset.verdict = verdict; else delete pill.dataset.verdict;
        const text = verdict ? site.verdictLabel : "";
        if(pill.textContent !== text) pill.textContent = text;
      }
      const icon = button.querySelector(".route-cctv-tile-icon");
      if(icon){
        const iconVerdict=site?.iconVerdict === undefined ? verdict || null : site.iconVerdict;
        icon.classList.toggle("cctv-icon-recheck",Boolean(site?.recheck));
        icon.alt=site?.recheck ? "관제 재확인 필요" : "";
        icon.setAttribute("aria-hidden",String(!site?.recheck));
        icon.dataset.icon = getCctvIconUrl({verdict:iconVerdict}) || "";
        icon.dataset.iconSelected = getCctvIconUrl({selected:true,verdict:iconVerdict}) || icon.dataset.icon;
      }
      const judgment = judgments.get(button.dataset.gridSite);
      const decision = ["passable","impassable"].includes(judgment?.decision) ? judgment.decision : "pending";
      const label = {passable:"가능",impassable:"불가",pending:"보류"}[decision];
      const reason = typeof judgment?.reason === "string" ? judgment.reason.trim() : "";
      const description = reason ? `${label} · ${reason}` : label;
      button.dataset.judgment = decision;
      const title = `${button.dataset.title || ""} · 통행 검토 ${description}`;
      if(button.title !== title) button.title = title;
    }
  }

  function applySelection(){
    if(!refs) return;
    for(const button of refs.tiles.querySelectorAll("[data-grid-site]")){
      const selected = button.dataset.gridSite === selectedSiteId;
      button.setAttribute("aria-pressed",String(selected));
      button.classList.toggle("is-selected",selected);
      const badge = button.querySelector(".route-cctv-tile-selected");
      if(badge) badge.hidden = !selected;
      const icon = button.querySelector(".route-cctv-tile-icon");
      if(icon){
        const url = selected ? icon.dataset.iconSelected : icon.dataset.icon;
        if(url && icon.getAttribute("src") !== url) icon.setAttribute("src",url);
      }
    }
  }

  function destroy(){
    if(destroyed) return;
    destroyed = true;
    if(typeof globalThis.removeEventListener === "function") globalThis.removeEventListener("pagehide",onOpenerHide);
    thumbnails.destroy();
    const target = windowOpen() ? win : null;
    forget();
    try { target?.close(); } catch { /* 이미 닫힌 창 */ }
    evidence = EMPTY;
  }

  return {
    setEvidence,
    open:() => open({force:true}),
    close,
    isOpen:() => windowOpen(),
    // 본 화면에서 사진창·위치 표시로 연 CCTV를 목록 창에서 표시한다.
    setSelected(siteId){ selectedSiteId = typeof siteId === "string" && siteId ? siteId : null; applySelection(); },
    sites:() => (evidence.sites || []).map(site => ({siteId:site.siteId,order:site.order,photoCount:site.photoUrls.length})),
    destroy,
  };
}
