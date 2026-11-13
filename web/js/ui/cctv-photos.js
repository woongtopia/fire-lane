/* 기본 GIS·데모의 현장 사진. 공개용 가림 처리 사본을 같은 origin에서 표시한다. */
import {renderPhotoEvidence,renderSegmentationOverlay} from "./photo-evidence.js";
import {createPhotoZoom} from "./photo-zoom.js";
import {createCctvPhotoEditor,validDate} from "./cctv-photo-editor.js";
import {reviewReasonHTML} from "./review-reason.js";
import {DEFAULT_MANUAL_REASON} from "../demo/manual-judgments.js";
import {reviewTrafficText} from "../shared-incident.js";

let viewerNumber = 0;

const captureClock = new Intl.DateTimeFormat("sv-SE", {
  timeZone:"Asia/Seoul", year:"numeric", month:"2-digit", day:"2-digit",
  hour:"2-digit", minute:"2-digit", second:"2-digit", hourCycle:"h23",
});
const unknownCaptureTime = "촬영 시각 미확인";
// 사진창 다섯 줄(#345, DECISIONS §415)의 상태 줄에 쓰는 색 이름. 색 값은 CSS의 판정 4색 변수를 쓴다.
const factColors = {clear:"초록",needs_cv:"노랑",blocked:"빨강",unknown:"회색"};

function captureTimeText(timestamp){
  // 날짜만 있거나 시간대가 빠진 값을 브라우저의 현지 시각으로 해석하지 않는다.
  if(typeof timestamp !== "string" || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(timestamp)
    || !validDate(timestamp.slice(0,10))) return unknownCaptureTime;
  const instant = Date.parse(timestamp);
  return Number.isFinite(instant) ? `촬영 시각 ${captureClock.format(instant)} (KST)` : unknownCaptureTime;
}

function coordinateText(coordinates){
  if(!Array.isArray(coordinates) || coordinates.length !== 2) return "좌표 미제공";
  const [lon,lat] = coordinates;
  if(!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180 || Math.abs(lat) > 90)
    return "좌표 미제공";
  return `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
}

function matchesPhotoUrl(photo,url){
  return photo.url === url || Boolean(photo.sourcePhotoRef &&
    photo.sourcePhotoRef === url.replace(/^\.\//,""));
}

function scopedPhotoId(group,photo){
  if(!photo.shared || !photo.photoId)return null;
  return JSON.stringify([group.siteId,photo.dataset,Boolean(photo.local),photo.roadId,photo.photoId,
    photo.captureContextId,photo.captureRequestId]);
}

// API 원본 주소의 version은 파일 조회용이다. 허용한 사진의 지점·도로·촬영 회차는 유지한다.
function createPhotoScope(urls,entries,ids=new Set()){
  if(urls===null)return null;
  const scope={ids,urls:new Set(urls)};
  for(const {group,photo} of entries){
    const id=scopedPhotoId(group,photo);
    if(!id)continue;
    for(const url of urls){
      if(matchesPhotoUrl(photo,url)){
        scope.ids.add(id);
        scope.urls.delete(url);
      }
    }
  }
  return scope;
}

function inPhotoScope({group,photo},scope){
  return scope.ids.has(scopedPhotoId(group,photo)) || [...scope.urls].some(url=>matchesPhotoUrl(photo,url));
}

function selectionPhotoLabel(label){
  const text=typeof label==="string" ? label.trim() : "";
  if(!text)return "방향 미제공";
  const directions={north:"북쪽",south:"남쪽",east:"동쪽",west:"서쪽",
    northeast:"북동쪽",northwest:"북서쪽",southeast:"남동쪽",southwest:"남서쪽"};
  // 목록에서는 등록된 GCTV 번호와 끝의 방향만 쓴다. 원본 설명은 사진 정보에 보존한다.
  const end=text.match(/(?:^|[·|,]\s*)((?:north|south)(?:[- ]?(?:east|west))?|east|west|(?:북|남)(?:동|서)?쪽|동쪽|서쪽)\s*$/i);
  const direction=end ? directions[end[1].toLowerCase().replace(/[- ]/g,"")] || end[1] : null;
  const camera=text.match(/\bGCTV\s*(\d+)\s*-\s*(\d+)\b/i);
  if(camera)return [`GCTV ${camera[1]}-${camera[2]}`,direction].filter(Boolean).join(" · ");
  return direction ? text.slice(0,text.length-end[1].length)+direction : text;
}

export function createCctvPhotoViewer({groups=[],selectedIconUrl="",getPhotoRoad=()=>null,review=null,management=null,analysis=false,photoWindow=null,sharedEvidence=null,onPhotoChange=()=>{},onClose=()=>{}}={}){
  let bySite = new Map(groups.filter(group => group?.siteId)
    .map(group => [group.siteId, group]));
  let allPhotos = [...bySite.values()].flatMap(group =>
    (group.photos || []).map(photo => ({group,photo})));
  let gallery = allPhotos;
  let dialog = null, refs = null, currentGroup = null;
  let photoIndex = -1, currentImage = null, previousFocus = null;
  let fallback = false, destroyed = false;
  let zoom = null, dismissPointer = null;
  let analysisMode = "original";
  let currentRoad = null, imageReady = false, reviewContext = null, unsubscribeReview = null;
  let editor=null,allowedScope=null,sourceRequest=null,releaseSource=null;
  // 상세 사유 입력을 뺀 뒤(2026-10-28) 선택 사유 버튼의 초안은 사진·도로·차량 문맥마다 여기에 둔다.
  let reasonDraft="";
  let renderedPhotoKey=null;
  // 왼쪽 위 ← 버튼의 동작. 추천 경로 CCTV 목록 창이 있는 화면이 setBackAction 으로 넣는다(2026-10-30 사용자 요청).
  let backAction=null;
  // ←/→ 키의 CCTV 이동 동작(delta: -1·+1). 추천 경로 목록이 있는 화면이 setCameraNavigation 으로 넣는다(2026-10-30 사용자 요청).
  // 넣으면 키는 경로의 이전·다음 CCTV로 순환 이동하고, 같은 CCTV 안의 사진 넘기기는 화면의 ‹ › 버튼·선택 목록이 맡는다.
  let cameraNavigation=null;
  // 사진창을 띄운 별도 브라우저 창(photo-window.js). 열지 못하면 null 이고 본 화면 안에 띄운다(같은 날 후속 요청).
  let hostedWindow=null;

  function clearImageSource(){
    sourceRequest=null;releaseSource?.();releaseSource=null;renderedPhotoKey=null;
  }
  function clearImage(){
    imageReady=false;zoom.setImage(null);
    currentImage?.remove();currentImage=null;
    clearImageSource();
  }
  let reviewPending = null;
  let reviewToastTimer = null;

  function clearReviewToast(){
    clearTimeout(reviewToastTimer);
    reviewToastTimer = null;
    if(!refs?.reviewToast) return;
    refs.reviewToast.hidden = true;
    refs.reviewToast.textContent = "";
  }

  function showReviewToast(kind,message){
    clearReviewToast();
    refs.reviewToast.textContent = message || (kind === "reset"
      ? "선택이 초기화 되었습니다" : "선택이 경로에 반영되었습니다");
    refs.reviewToast.hidden = false;
    reviewToastTimer = setTimeout(clearReviewToast,1000);
  }

  function finishClose(){
    if(!dialog || dialog.open) return;
    const closedGroup = currentGroup;
    currentGroup = null;
    reviewPending = null;
    clearReviewToast();
    // 별도 사진창의 DOM을 지도 창으로 되돌리기 전에 원본을 떼어 만료된 blob 주소의 재조회를 막는다.
    editor?.hide();clearImage();
    renderRoadInfo(null);
    refs.scope.textContent = "";
    refs.scope.hidden = true;
    dismissPointer = null;
    zoom?.reset();
    const target = previousFocus;
    previousFocus = null;
    // 사용자가 지도에 옮긴 포커스는 닫을 때 다시 빼앗지 않는다. 별도 창에 있던 사진창은 본 화면의 포커스가 비어 있을 때만 되돌린다.
    const ownerDocument = dialog.ownerDocument;
    if(target?.isConnected && (dialog.contains(ownerDocument.activeElement) || document.activeElement === document.body))
      target.focus?.({preventScroll:true});
    if(closedGroup) onClose(closedGroup);
  }

  function close(){
    if(!dialog?.open) return;
    if(!fallback && typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
    finishClose();
    unhost();
  }

  /* 사진창을 별도 창으로 옮긴다. 창을 열지 못하면(팝업 차단·문서 없음) 본 화면 안에 그대로 띄운다. */
  function hostInWindow(){
    if(!photoWindow || !dialog) return;
    if(photoWindow.hosts?.(dialog)){ photoWindow.focus?.(); return; }
    unhost();
    const mounted = photoWindow.mount(dialog,{onClosed(){
      // 브라우저가 창을 닫을 때 이미지부터 정리하면 호스트가 빈 사진창을 본 화면으로 되돌린다.
      if(dialog?.open) close();
    }});
    if(!mounted) return;
    hostedWindow = dialog.ownerDocument.defaultView;
    hostedWindow.document.addEventListener("keydown",onKeyDown);
    hostedWindow.addEventListener("resize",zoom.refresh);
  }

  function unhost(){
    if(!hostedWindow) return;
    const target = hostedWindow;
    hostedWindow = null;
    try {
      target.document.removeEventListener("keydown",onKeyDown);
      target.removeEventListener("resize",zoom.refresh);
    } catch { /* 이미 닫힌 창 */ }
    photoWindow?.close();
  }

  function isBlank(event){
    if(event.target === refs?.stage){
      const rect = refs.stage.getBoundingClientRect();
      if(event.clientX < rect.left || event.clientX > rect.right
        || event.clientY < rect.top || event.clientY > rect.bottom) return false;
      const hit = dialog.ownerDocument.elementFromPoint?.(event.clientX,event.clientY);
      if(hit && hit !== refs.stage) return false;
      return !zoom.containsImagePoint(event.clientX,event.clientY);
    }
    return false;
  }

  function onDismissStart(event){
    dismissPointer = event.button === 0 && event.isPrimary !== false
      ? {id:event.pointerId,x:event.clientX,y:event.clientY,blank:isBlank(event),moved:false} : null;
  }
  function onDismissMove(event){
    if(!dismissPointer || dismissPointer.id !== event.pointerId) return;
    // 터치/마우스의 작은 떨림은 허용하되 여백에서 시작한 드래그도 닫지 않는다.
    if(Math.hypot(event.clientX-dismissPointer.x,event.clientY-dismissPointer.y) > 6)
      dismissPointer.moved = true;
  }
  function cancelDismiss(){ dismissPointer = null; }
  function onBlankClick(event){
    const pointer = dismissPointer;
    dismissPointer = null;
    if(event.button === 0 && pointer?.blank && !pointer.moved && isBlank(event)){
      event.preventDefault(); event.stopPropagation(); close();
    }
  }

  function onKeyDown(event){
    if(!dialog?.open) return;
    if(event.key === "Escape"){
      event.preventDefault(); event.stopPropagation(); close();
    } else if((dialog.contains(event.target) || (hostedWindow && event.target === dialog.ownerDocument.body)) &&
              (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
              !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
              !event.isComposing && !event.target?.closest?.("input,textarea,[contenteditable=true],.cctv-photo-review-controls,.cctv-photo-review,.cctv-photo-editor,.cctv-photo-connection")){
      // select에도 같은 규칙을 적용해 기본 키 조작으로 두 번 넘어가지 않게 한다.
      // 별도 창에서는 빈 곳을 눌러 초점이 body 에 있어도 키가 통한다.
      event.preventDefault(); event.stopPropagation();
      const delta = event.key === "ArrowRight" ? 1 : -1;
      if(typeof cameraNavigation === "function") cameraNavigation(delta);
      else stepPhoto(delta);
    }
  }

  function init(){
    if(dialog || destroyed) return;
    const titleId = `cctv-photo-title-${++viewerNumber}`;
    const noteId = `cctv-photo-note-${viewerNumber}`;
    const infoId = `cctv-photo-info-${viewerNumber}`;
    dialog = document.createElement("dialog");
    // real 사진에서 분석 탭을 숨겨도 관제 사진창의 크기는 유지한다.
    dialog.className = "cctv-photo-dialog" + (analysis ? " has-photo-tools" : "");
    dialog.setAttribute("aria-labelledby", titleId);
    dialog.setAttribute("aria-modal", "false");
    dialog.tabIndex = -1;
    // 속성·사진 설명은 아래에서 textContent로만 넣는다.
    dialog.innerHTML = `
      <header class="cctv-photo-header">
        <div class="cctv-photo-toolbar">
        <div class="cctv-photo-heading">
          <div class="cctv-photo-title-row">
            <button type="button" class="cctv-photo-back" aria-label="목록으로 돌아가기" title="도착지 주변 CCTV 목록 창으로 돌아가기" hidden>←</button>
            <h2 id="${titleId}"${selectedIconUrl ? ' class="cctv-photo-sr-only"' : ""}>현장 촬영 사진</h2>
          </div>
        </div>
        <div class="cctv-photo-site-controls">
            <img class="cctv-photo-camera" alt="선택된 CCTV" width="36" height="36" hidden>
            <p class="cctv-photo-site"></p>
            <button type="button" class="cctv-photo-info-toggle" aria-label="정보 보기" title="정보 보기" aria-expanded="false" aria-controls="${infoId}">
              <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" stroke-width="2"/>
                <circle cx="12" cy="7.5" r="1.3" fill="currentColor"/>
                <path d="M12 11.5v5" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>
              </svg>
            </button>
        </div>
        <button type="button" class="cctv-photo-close" aria-label="사진 닫기" title="사진 닫기 (Esc)">✕</button>
        </div>
        <p class="cctv-photo-scope" hidden></p>
        ${management ? '<p class="cctv-photo-management-status" role="status" aria-live="polite"></p>' : ""}
      </header>
      ${analysis ? `<div class="photo-evidence-controls" role="group" aria-label="사진 분석 보기">
        <button type="button" data-evidence="original" aria-pressed="true">원본</button>
        <button type="button" data-evidence="segformer" aria-pressed="false">SegFormer</button>
        <button type="button" data-evidence="measurement" aria-pressed="false">측정선</button>
        <p class="photo-evidence-caption" role="status" aria-live="polite"></p>
      </div>` : ""}
      <div class="cctv-photo-body">
        <div class="cctv-photo-stage">
          <p class="cctv-photo-timestamp" aria-live="polite" aria-atomic="true"></p>
          <button type="button" class="cctv-photo-arrow cctv-photo-arrow-previous" data-photo-step="-1" aria-label="이전 사진" title="이전 사진 (←)">
            <svg viewBox="0 0 96 96" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="48" cy="48" r="43" stroke-width="3.5"/><path d="M57 25L34 48l23 23" stroke-width="6"/></svg>
          </button>
          <button type="button" class="cctv-photo-arrow cctv-photo-arrow-next" data-photo-step="1" aria-label="다음 사진" title="다음 사진 (→)">
            <svg viewBox="0 0 96 96" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="48" cy="48" r="43" stroke-width="3.5"/><path d="M39 25l23 23-23 23" stroke-width="6"/></svg>
          </button>
          <p class="cctv-photo-message" role="status" aria-live="polite"></p>
          ${review ? '<p class="cctv-photo-review-toast" role="status" aria-live="polite" aria-atomic="true" hidden></p>' : ""}
          <div class="cctv-photo-zoom" role="group" aria-label="사진 확대·축소">
            <button type="button" data-photo-zoom="out" aria-label="사진 축소" title="사진 축소">−</button>
            <output class="cctv-photo-zoom-value" aria-label="사진 확대 비율" aria-live="polite">100%</output>
            <button type="button" data-photo-zoom="in" aria-label="사진 확대" title="사진 확대">+</button>
            <button type="button" data-photo-zoom="reset" aria-label="사진 화면에 맞춤" title="확대와 이동 초기화">맞춤</button>
          </div>
        </div>
        <aside class="cctv-photo-info" id="${infoId}" aria-label="사진 정보" hidden>
          <h3>사진 정보</h3>
          <p class="cctv-photo-eyebrow">공개용 가림 처리 사진</p>
          <p class="cctv-photo-road" role="status" aria-live="polite" hidden></p>
          <dl class="cctv-photo-details">
            <div><dt>촬영 방향</dt><dd class="cctv-photo-direction"></dd></div>
            <div><dt>촬영 시각</dt><dd class="cctv-photo-captured"></dd></div>
          </dl>
          <h4>위치 정보</h4>
          <dl class="cctv-photo-location">
            <div><dt>CCTV 주소</dt><dd class="cctv-photo-site-address"></dd></div>
            <div><dt>CCTV 설치 좌표</dt><dd class="cctv-photo-site-location"></dd></div>
            <div><dt>사진 촬영 좌표</dt><dd class="cctv-photo-capture-location"></dd></div>
            <div><dt>촬영 위치 근거</dt><dd class="cctv-photo-capture-basis"></dd></div>
          </dl>
          <p class="cctv-photo-note" id="${noteId}">현장 촬영 사진 · 실시간 CCTV 영상이 아닙니다.</p>
          <p class="cctv-photo-note">지도 강조는 사진에 연결된 도로 구간이며 실제 CCTV 시야 범위가 아닙니다.</p>
          <p class="cctv-photo-note cctv-photo-keys-note">휠로 확대·축소 · 확대 후 드래그로 이동 · ← / → 키로 사진 넘기기</p>
        </aside>
      </div>
      <dl class="cctv-photo-facts" aria-label="사진 판정 요약">
        <div><dt>촬영 시각</dt><dd class="cctv-photo-fact-time"></dd></div>
        <div><dt>AI 추정 폭</dt><dd class="cctv-photo-fact-width"></dd></div>
        <div><dt>상태</dt><dd class="cctv-photo-fact-status" data-verdict="unknown"></dd></div>
        <div><dt>관제자 판단</dt><dd class="cctv-photo-fact-judgment"></dd></div>
      </dl>
      ${review ? `<section class="cctv-photo-review-panel" aria-label="통행 판단">
        <div class="cctv-photo-review-controls">
          <fieldset class="cctv-photo-review-decisions" disabled>
            <legend class="cctv-photo-sr-only">사진을 보고 통행 가능 여부 판단</legend>
            <label class="cctv-photo-decision-passable"><input type="radio" name="decision-${viewerNumber}" value="passable">
              <svg class="cctv-photo-decision-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="3.2"/></svg>
              통행 가능</label>
            <label class="cctv-photo-decision-impassable"><input type="radio" name="decision-${viewerNumber}" value="impassable">
              <svg class="cctv-photo-decision-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M5 5l14 14M19 5L5 19" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/></svg>
              통행 불가</label>
          </fieldset>
        </div>
        ${reviewReasonHTML({detail:false})}
        <p class="cctv-photo-review-summary" role="status" aria-live="polite" hidden></p>
        <button type="button" data-revoke-history hidden>이 신고에서 저장한 판단 이력 취소</button>
      </section>` : ""}
      <footer class="cctv-photo-footer">
        <div class="cctv-photo-navigation" aria-label="현장 사진 선택">
          <label><span class="cctv-photo-sr-only">사진 선택</span><select aria-label="사진 선택"></select></label>
        </div>
        <span class="cctv-photo-count"></span>
      </footer>`;
    const find = selector => dialog.querySelector(selector);
    if(selectedIconUrl){
      dialog.classList.add("has-camera");
      const camera = find(".cctv-photo-camera");
      camera.src = selectedIconUrl;
      camera.hidden = false;
    }
    refs = {title:find("h2"),sourceLabel:find(".cctv-photo-eyebrow"),sourceNote:find(`#${noteId}`),
      back:find(".cctv-photo-back"), keysNote:find(".cctv-photo-keys-note"), site:find(".cctv-photo-site"), road:find(".cctv-photo-road"), scope:find(".cctv-photo-scope"),
      info:find(".cctv-photo-info"), infoToggle:find(".cctv-photo-info-toggle"),
      stage:find(".cctv-photo-stage"), message:find(".cctv-photo-message"),
      timestamp:find(".cctv-photo-timestamp"),
      factTime:find(".cctv-photo-fact-time"), factWidth:find(".cctv-photo-fact-width"),
      factStatus:find(".cctv-photo-fact-status"), factJudgment:find(".cctv-photo-fact-judgment"),
      navigation:find(".cctv-photo-navigation"), select:find(".cctv-photo-navigation select"),
      arrows:[...dialog.querySelectorAll("[data-photo-step]")],
      count:find(".cctv-photo-count"), direction:find(".cctv-photo-direction"),
      captured:find(".cctv-photo-captured"), siteAddress:find(".cctv-photo-site-address"),
      siteLocation:find(".cctv-photo-site-location"), captureLocation:find(".cctv-photo-capture-location"),
      captureBasis:find(".cctv-photo-capture-basis"),
      reviewPanel:find(".cctv-photo-review-panel"),
      reviewDecisions:find(".cctv-photo-review-decisions"), reviewSummary:find(".cctv-photo-review-summary"),
      reviewToast:find(".cctv-photo-review-toast"),
      revokeHistory:find("[data-revoke-history]"),
      reviewReason:find(".cctv-photo-review-reason"),
      managementStatus:find(".cctv-photo-management-status")};
    if(management){
      dialog.classList.add("has-management");
      const editorHost=document.createElement("div");editorHost.className="cctv-photo-editor-host";
      find(".cctv-photo-body").append(editorHost);
      editor=createCctvPhotoEditor({host:editorHost,onSave:management.onSave,
        getRoads:management.getRoads,resolvePhotoSource:management.resolvePhotoSource,
        getStorageNotice:management.getStorageNotice});
      // 사진 수정 버튼은 2026-10-23, 사진 등록 버튼은 2026-10-28, AI 다시 분석 버튼은 2026-10-29 사용자 요청으로 뺐다.
      // 편집창은 화면에서 열지 않으며 사진창은 직접 분석을 요청하지 않는다.
    }
    refs.evidenceControls = find(".photo-evidence-controls");
    refs.evidenceCaption = find(".photo-evidence-caption");
    for(const button of dialog.querySelectorAll("[data-evidence]")) button.addEventListener("click", () => {
      if(button.hidden || gallery[photoIndex]?.photo?.example) return;
      analysisMode = button.dataset.evidence;
      for(const choice of dialog.querySelectorAll("[data-evidence]"))
        choice.setAttribute("aria-pressed",String(choice === button));
      renderPhoto();
    });
    renderNavigation();
    zoom = createPhotoZoom({stage:refs.stage,
      zoomIn:find('[data-photo-zoom="in"]'), zoomOut:find('[data-photo-zoom="out"]'),
      reset:find('[data-photo-zoom="reset"]'), status:find(".cctv-photo-zoom-value")});
    refs.infoToggle.addEventListener("click", () => showInfo(refs.info.hidden));
    if(review){
      refs.revokeHistory.addEventListener("click",()=>void resetReview());
      refs.reviewDecisions.addEventListener("change",event=>saveDecision(event.target.value));
      refs.reviewDecisions.addEventListener("click",event=>{
        const radio=event.target.closest('input[type="radio"]');
        if(!radio || refs.reviewDecisions.disabled)return;
        const photo=currentGroup && gallery[photoIndex]?.photo;
        if(!photo || photo.example)return;
        let state;
        try {state=review.getState(photo,currentRoad);} catch {return;}
        // 색이 들어온 같은 판단을 한 번 더 누르면 철회한다(2026-10-29 사용자 요청). 별도 결정 초기화 아이콘은 같은 날 뺐다.
        // 같은 라디오는 change를 내지 않으므로 여기서만 처리하며, 사유만 바뀐 경우의 재저장은 사유 버튼이 맡는다.
        if((state?.record?.photoUrl === photo.url || state?.record?.framePolicy) && state.record?.decision === radio.value)void resetReview();
      });
      refs.reviewReason.addEventListener("click",event=>{
        const button=event.target.closest("[data-review-reason]");
        if(!button || refs.reviewReason.disabled || gallery[photoIndex]?.photo?.example)return;
        reasonDraft=button.dataset.reviewReason;
        saveChangedReason();
      });
      unsubscribeReview = review.subscribe?.(() => {
        if(!destroyed && dialog?.open) renderReview();
      });
    }
    find(".cctv-photo-close").addEventListener("click", close);
    refs.back.addEventListener("click", () => { if(typeof backAction === "function") backAction(); });
    refs.back.hidden = typeof backAction !== "function";
    renderKeysNote();
    refs.arrows.forEach(button => button.addEventListener("click", () =>
      stepPhoto(Number(button.dataset.photoStep))));
    refs.select.addEventListener("change", () => selectPhoto(Number(refs.select.value)));
    // 확대 드래그가 버블링을 멈춰도 시작 위치와 이동을 먼저 기록한다.
    dialog.addEventListener("pointerdown",onDismissStart,true);
    dialog.addEventListener("pointermove",onDismissMove,true);
    dialog.addEventListener("pointerup",onDismissMove,true);
    dialog.addEventListener("pointercancel",cancelDismiss,true);
    dialog.addEventListener("wheel",cancelDismiss,true);
    dialog.addEventListener("click",onBlankClick);
    dialog.addEventListener("cancel", event => {event.preventDefault(); close();});
    dialog.addEventListener("close", finishClose);
    document.addEventListener("keydown", onKeyDown);
    document.body.append(dialog);
  }

  function renderNavigation(){
    refs.select.replaceChildren();
    gallery.forEach(({group,photo},index) => {
      const option = document.createElement("option");
      option.value = String(index);
      option.textContent = `사진 ${index + 1} · ${group.label || "CCTV 촬영 지점"} · ${selectionPhotoLabel(photo.label)}`;
      refs.select.append(option);
    });
  }

  function showInfo(visible){
    if(visible) editor?.hide();
    refs.info.hidden = !visible;
    dialog.classList.toggle("has-info",visible);
    refs.infoToggle.setAttribute("aria-expanded",String(visible));
    const label = visible ? "정보 닫기" : "정보 보기";
    refs.infoToggle.setAttribute("aria-label",label);
    refs.infoToggle.title = label;
  }

  function setReviewSummary(message){
    refs.reviewSummary.textContent = message;
    refs.reviewSummary.hidden = !message;
  }

  /* 다섯 줄 가운데 AI 추정 폭·상태·관제자 판단을 적는다(#345). 사진과 촬영 시각은 사진 영역과 renderTimestamp 가 맡는다.
     어느 CCTV를 열어도 같은 자리에 같은 줄이 있고, 분석하지 않는 사진은 값 대신 그 이유를 적는다.
     색·폭은 판단 adapter 가 넘긴 도로 상태를 그대로 쓰며 여기서 다시 계산하지 않는다. */
  function renderFacts(state,savedDecision=""){
    if(!refs?.factWidth) return;
    const photo = currentGroup && gallery[photoIndex]?.photo;
    const item = photo?.captureItem;
    const skipped = currentGroup?.missedCapture ? (photo ? "새 사진 미수신 · 마지막 저장 사진" : "새 사진 미수신")
      : !photo ? "사진 없음"
      : photo.live ? "3D 지금 화면 · 분석하지 않음"
      : currentGroup.offRoute ? "경로 밖 CCTV · 분석하지 않음"
      : photo.example ? "예시 사진 · 분석하지 않음"
      : currentGroup.virtualCamera ? "시나리오 사진 · 분석하지 않음" : "";
    let width = "미산출", verdict = "unknown", status;
    if(skipped) status = skipped;
    else if(item?.analysis_status === "pending") status = "회색 · 분석 대기";
    else if(item?.analysis_status === "failed")
      status = `회색 · 분석 실패 · ${item.reason_message || photo.captureVerificationMessage || "사유 미제공"}`;
    else {
      if(Object.hasOwn(factColors,state?.originalVerdict)) verdict = state.originalVerdict;
      if(Number.isFinite(state?.originalWidthM)) width = `${state.originalWidthM.toFixed(2)} m`;
      status = verdict === "unknown" ? `회색 · 미확인 · ${state?.originalReason || "분석 결과 없음"}`
        : `${factColors[verdict]} · ${state.originalPassability}${state.originalSource === "gis" ? " · 도면 폭 비교" : ""}`;
    }
    refs.factWidth.textContent = width;
    refs.factStatus.textContent = status;
    refs.factStatus.dataset.verdict = verdict;
    const record = skipped ? null : state?.record;
    const decided = savedDecision || record?.decision;
    refs.factJudgment.textContent = skipped ? photo ? "판단 대상 아님" : "판단할 사진 없음"
      : !decided ? "판단 없음"
      : `${decided === "passable" ? "통행 가능" : "통행 불가"} · ${savedDecision ? record?.reason || DEFAULT_MANUAL_REASON : "다른 사진을 근거로 한 판단"}`;
    if(decided) refs.factJudgment.dataset.decision = decided;
    else delete refs.factJudgment.dataset.decision;
  }

  function renderReview(){
    if(!refs?.reviewSummary){ renderFacts(null); return null; }
    const photo = currentGroup && gallery[photoIndex]?.photo;
    // 가상 CCTV 앨범과 경로 밖 CCTV 사진은 보기만 하고 판단·분석을 붙이지 않는다.
    const scenarioAlbum=Boolean(currentGroup?.virtualCamera || currentGroup?.offRoute || currentGroup?.missedCapture);
    refs.reviewPanel.hidden = Boolean(photo?.example) || scenarioAlbum;
    let state;
    // 예시 사진은 서버의 판단 근거가 아니므로 getState 안의 원본 검증 요청도 시작하지 않는다.
    if(!photo || photo.example || scenarioAlbum) state = {enabled:false};
    else try {state = review.getState(photo,currentRoad);} catch {
      state = {enabled:false,message:"판단 저장 상태를 확인하지 못했습니다."};
    }
    state ||= {enabled:false};
    const recheck=photo && !photo.example && !scenarioAlbum && review.pendingRechecks?.().find(row=>
      row.camera_id===currentGroup?.siteId && row.road_segment_id===currentRoad?.roadId &&
      (photo.captureItem ? row.direction_id && photo.captureItem.direction_id===row.direction_id && photo.captureItem.camera_id===row.camera_id
        : photo.dataset==="real" && row.direction_id ? state.directionObservation?.direction_id===row.direction_id
        : photo.photoId===row.review_photo_id && photo.version===row.review_photo_version));
    dialog.classList.toggle("is-shared-recheck",Boolean(recheck));
    const context = JSON.stringify([photo?.url,Boolean(photo?.example),currentRoad?.roadId,state.contextKey ?? state.vehicleLabel]);
    if(reviewContext !== context){
      reviewPending = null;
      clearReviewToast();
      reviewContext = context;
      reasonDraft = state.record && photo && state.record.photoUrl === photo.url && state.record.reason !== DEFAULT_MANUAL_REASON
        ? state.record.reason || "" : "";
    }
    for(const button of refs.reviewReason.querySelectorAll("[data-review-reason]"))
      button.setAttribute("aria-pressed",String(button.dataset.reviewReason === reasonDraft));
    const canSave = Boolean(photo && imageReady && currentRoad?.status === "ready" && state.enabled);
    const pending = reviewPending?.context === context ? reviewPending : null;
    const record = state.record;
    const savedDecision = record && photo && (record.photoUrl === photo.url || record.framePolicy) ? record.decision : "";
    const canReset = !pending && currentRoad?.status === "ready" && (state.revocable ?? Boolean(record && state.enabled));
    refs.revokeHistory.hidden=Boolean(record) || !state.cancelId;
    refs.revokeHistory.disabled=!canReset;
    for(const radio of refs.reviewDecisions.querySelectorAll("input")){
      radio.checked = radio.value === (pending?.decision ?? savedDecision);
      radio.disabled=!canSave && !(canReset && savedDecision===radio.value);
    }
    refs.reviewDecisions.disabled = (!canSave && !canReset) || Boolean(pending);
    refs.reviewReason.disabled = !canSave || Boolean(pending);
    const summary=pending ? pending.kind === "reset" ? "결정 초기화 중…" : "판단 저장 중…"
      : !photo ? "판단할 사진이 없습니다."
      : !imageReady ? "사진을 불러온 뒤 판단할 수 있습니다."
      : currentRoad?.status !== "ready" ? "연결 도로가 확인된 사진만 판단할 수 있습니다."
      : !canSave ? state.message || "판단 저장을 준비하는 중입니다."
      : state.shared || record?.framePolicy && record.photoUrl!==photo.url ? state.message
      : savedDecision ? ""
      : record ? "이 도로·차량에 다른 사진을 근거로 저장된 판단이 있습니다."
      : "";
    let newValue="";
    if(recheck){
      if(state.directionObservation){
        const observed=state.directionObservation;
        newValue=reviewTrafficText(observed.analysis_result_id,observed.ai_color,observed.free_width_m);
      }else if(photo.photoId===recheck.review_photo_id && photo.version===recheck.review_photo_version)
        newValue=reviewTrafficText(recheck.review_analysis_result_id,recheck.review_ai_color,recheck.review_free_width_m);
      else{
        const value=photo.captureTrafficValue;
        newValue=reviewTrafficText(value?.resultId===photo.captureItem?.analysis_result_id ? value?.resultId : null,value?.color,value?.width);
      }
    }
    setReviewSummary([summary,state.history,newValue].filter(Boolean).join(" · "));
    renderFacts(state,savedDecision);
    renderVerdictCaption(state);
    return {...state,canSave,canReset};
  }

  /* 원본 보기의 설명 줄에는 이 사진에 연결된 도로의 폭 판정 출처와 통행 가능/불가/미상을 가운데 정렬로 적는다
     (2026-10-30 사용자 요청으로 가림 처리·분석 보기 안내와 아래 'AI 원본: 색 · 폭' 줄을 뺐다).
     판정 표현은 width-policy의 WIDTH_PASSABILITY_LABELS에서 오며 여기서 색·폭을 다시 계산하지 않는다. */
  function renderVerdictCaption(state){
    if(!refs?.evidenceCaption || refs.evidenceCaption.hidden || analysisMode !== "original") return;
    const photo = currentGroup && gallery[photoIndex]?.photo;
    const passability = photo && !photo.example && state?.originalPassability || "미상";
    const sourceLabel = photo && !photo.example && state?.originalSource === "gis" ? "도면 폭 비교" : "AI 폭 판정";
    refs.evidenceCaption.classList.add("is-verdict");
    // 색은 CSS가 data-verdict(clear·needs_cv·blocked·unknown)로 고른다(2026-10-30 사용자 요청: 가능 초록·불가 빨강·미상 회색).
    refs.evidenceCaption.dataset.verdict = photo && !photo.example && state?.originalVerdict || "unknown";
    refs.evidenceCaption.textContent = `${sourceLabel} · ${passability}`;
  }

  function finishReview(request,result,failure){
    if(destroyed || !dialog?.open || reviewPending !== request) return;
    renderReview();
    if(reviewPending !== request || reviewContext !== request.context) return;
    reviewPending = null;
    renderReview();
    if(!result?.ok)setReviewSummary(result?.error || failure);
    if(result?.ok && request.notify) showReviewToast(request.kind,result.message);
  }

  function saveChangedReason(){
    if(refs.reviewReason.disabled)return;
    const state=renderReview(),photo=gallery[photoIndex]?.photo;
    if(state?.record?.photoUrl === photo?.url)void saveDecision(state.record.decision,{notify:false});
  }

  async function saveDecision(decision,{notify=true}={}){
    const draftContext = reviewContext;
    if(!["passable","impassable"].includes(decision) || reviewPending) return;
    const state = renderReview();
    if(draftContext !== reviewContext){
      setReviewSummary("판단 대상이 바뀌었습니다. 사진과 차량을 다시 확인해 주세요.");
      return;
    }
    if(!state?.canSave) return;
    const reason=reasonDraft;
    const request = {context:reviewContext,kind:"save",decision,notify};
    clearReviewToast();
    reviewPending = request;
    const photo = gallery[photoIndex].photo, road = currentRoad;
    renderReview();
    let result;
    try {result = await review.saveDecision(photo,road,decision,reason);} catch {
      result = {ok:false,error:"판단을 저장하지 못했습니다. 다시 선택해 주세요."};
    }
    finishReview(request,result,"판단을 저장하지 못했습니다. 다시 선택해 주세요.");
  }

  async function resetReview(){
    const draftContext = reviewContext;
    if(reviewPending) return;
    const state = renderReview();
    // 상태 통지를 놓쳐도 다른 사진·도로·차량의 저장 기록을 지우지 않는다.
    if(draftContext !== reviewContext || !state?.canReset) return;
    const request = {context:reviewContext,kind:"reset",notify:true};
    clearReviewToast();
    reviewPending = request;
    const photo = gallery[photoIndex].photo, road = currentRoad;
    renderReview();
    let result;
    try {result = await review.revoke(photo,road);} catch {
      result = {ok:false,error:"결정을 초기화하지 못했습니다. 다시 시도해 주세요."};
    }
    finishReview(request,result,"결정을 초기화하지 못했습니다.");
  }

  function showMessage(message){
    refs.message.textContent = message;
    refs.message.hidden = false;
    renderTimestamp();
  }

  function renderTimestamp(){
    // 같은 원본을 읽는 동안 메타데이터가 갱신될 수 있어 매번 현재 선택을 확인한다.
    const photo = gallery[photoIndex]?.photo;
    // 예시 JSON은 요청 시각을 합성하므로 실제 촬영 시각으로 표시하지 않는다.
    const verified = imageReady && photo && !photo.example && !management?.hasPhotoListError?.(photo);
    const text = verified ? captureTimeText(photo.capturedTimestamp) : unknownCaptureTime;
    if(refs.timestamp.textContent !== text) refs.timestamp.textContent = text;
    // 다섯 줄의 촬영 시각은 사진 위 표시와 같은 값을 쓴다(#345·#417).
    refs.factTime.textContent = verified && text !== unknownCaptureTime ? text.replace(/^촬영 시각 /,"") : "미확인";
  }

  function renderRoadInfo(photo){
    let road = null;
    if(photo){
      try {road = getPhotoRoad(photo);} catch {road = {status:"error"};}
    }
    const text = road?.status === "ready"
      ? `사진 도로 · ${road.label || "도로명 미제공"}`
      : ({loading:"도로 연결 확인 중",unavailable:"연결 도로 정보 없음",
        error:"도로 연결 정보를 불러오지 못했습니다"})[road?.status] || "";
    refs.road.textContent = text;
    refs.road.hidden = !text;
    if(text) refs.road.dataset.roadStatus = road.status;
    else delete refs.road.dataset.roadStatus;
    currentRoad = road;
    renderReview();
  }

  function refreshRoadInfo(){
    if(destroyed || !dialog?.open || !currentGroup) return;
    renderRoadInfo(gallery[photoIndex]?.photo);
  }

  function stepPhoto(step){
    const nextIndex = photoIndex + step;
    selectPhoto(step > 0 && nextIndex === gallery.length ? 0 : nextIndex);
  }

  function selectPhoto(index){
    // 빈 지점을 열었을 때 다른 CCTV의 사진으로 조용히 대체하지 않는다.
    if(!dialog?.open || !currentGroup || photoIndex < 0 || !Number.isInteger(index) ||
      index < 0 || index >= gallery.length || index === photoIndex) return;
    photoIndex = index;
    editor?.hide();
    setCurrentGroup(gallery[index].group);
    renderPhoto();
    notifyPhotoChange();
  }

  function setCurrentGroup(group){
    if(currentGroup && currentGroup.siteId !== group.siteId) onClose(currentGroup);
    currentGroup = group;
    refs.title.textContent = group.missedCapture ? "CCTV 저장 사진" : "현장 촬영 사진";
    refs.sourceLabel.textContent = group.missedCapture ? "3D 가상 촬영" : "공개용 가림 처리 사진";
    refs.sourceNote.textContent = group.missedCapture ? "선택한 시나리오에 저장된 사진입니다." : "현장 촬영 사진 · 실시간 CCTV 영상이 아닙니다.";
    refs.site.textContent = group.label || "CCTV 촬영 지점";
    refs.siteAddress.textContent = group.address || "주소 미제공";
    refs.siteLocation.textContent = coordinateText(group.coordinates);
  }

  function notifyPhotoChange(){
    // 열린 사진창의 실제 크기를 기준으로 지도에서 가리지 않는 위치를 계산한다.
    if(!destroyed && dialog?.open && currentGroup && (gallery[photoIndex] || management))
      onPhotoChange(currentGroup,gallery[photoIndex]?.photo ?? null);
  }

  function photoAlt(photo){
    const type=photo.live ? "3D 지금 화면" : currentGroup.missedCapture ? "마지막 저장 사진"
      : currentGroup.virtualCamera ? "가상 촬영 사진" : "현장 촬영 사진";
    return `${currentGroup.label || "CCTV 지점"} · ${photo.label || `사진 ${photoIndex + 1}`} ${type}`;
  }

  function renderPhoto({preserveImage=false}={}){
    const photo = gallery[photoIndex]?.photo;
    // 분석 그림은 simulation 검증용이다. 데이터셋 없는 기존 현장 사진도 원본만 표시한다.
    const showAnalysis = Boolean(analysis && photo?.dataset === "simulation" && !photo.example && !currentGroup?.virtualCamera
      && !currentGroup?.offRoute && !currentGroup?.missedCapture);
    if(!showAnalysis) analysisMode = "original";
    dialog.classList.toggle("has-analysis",showAnalysis);
    for(const button of dialog.querySelectorAll("[data-evidence]")){
      button.hidden = !showAnalysis;
      button.setAttribute("aria-pressed",String(button.dataset.evidence === analysisMode));
    }
    if(refs.evidenceCaption){
      refs.evidenceCaption.hidden = !showAnalysis;
      if(!showAnalysis) refs.evidenceCaption.textContent = "";
    }
    if(refs.evidenceControls) refs.evidenceControls.hidden = !showAnalysis;
    const key=photo ? JSON.stringify([currentGroup.siteId,photo.dataset,Boolean(photo.shared),Boolean(photo.local),
      Boolean(photo.example),photo.photoId,photo.version,photo.url,analysisMode,
      analysis && analysisMode!=="original" ? [photo.analysis,photo.captureItem] : null]) : null;
    // 주기 조회는 같은 원본·버전의 이미지와 진행 중 요청, 확대 위치를 유지한다.
    // 설명·도로 정보는 아래에서 갱신하고 직접 사진/분석 보기를 선택하면 다시 그린다.
    const keepImage=preserveImage && key!==null && key===renderedPhotoKey;
    if(!keepImage){
      dismissPointer = null;
      clearImage();
      renderedPhotoKey=key;
    }
    renderRoadInfo(photo);
    refs.select.value = String(photoIndex);
    refs.navigation.hidden = !photo || gallery.length < 2;
    refs.arrows.forEach(button => {
      button.hidden = !photo || gallery.length < 2;
      button.disabled = !photo || (Number(button.dataset.photoStep) < 0
        ? photoIndex <= 0 : gallery.length < 2);
    });
    refs.count.textContent = photo ? `사진 ${photoIndex + 1} / ${gallery.length}` : "사진 0장";
    refs.direction.textContent = photo?.label || "미제공";
    refs.captured.textContent = photo?.captureItem ? photo.captureItem.captured_at || "미제공" : photo?.capturedAt || "미제공";
    const capturePosition = coordinateText(photo?.captureCoordinates);
    const accuracy = photo?.captureAccuracyM;
    const accuracyText = Number.isFinite(accuracy) && accuracy >= 0
      ? ` · 오차 약 ${Math.round(accuracy * 10) / 10} m` : "";
    const captureBasis = capturePosition === "좌표 미제공" ? "현장 촬영" : `현장 촬영 · GPS 추정${accuracyText}`;
    refs.captureLocation.textContent = capturePosition;
    const captureItem=photo?.captureItem;
    refs.captureBasis.textContent = currentGroup?.missedCapture ? (photo ? "3D 가상 촬영 · 마지막 저장 사진" : "새 사진 미수신")
      : photo?.live ? "3D 지금 화면 · 저장·분석하지 않음" : currentGroup?.virtualCamera
      ? `가상 CCTV · 시나리오 ${currentGroup.virtualCamera.scenario_id}${photo?.sceneVersion ? ` · 장면 ${photo.sceneVersion}` : ""}`
      : captureItem
      ? `가상 촬영 · 방향 ${captureItem.direction_id} · 장면 ${captureItem.scene_version ?? "미제공"}`
        + (captureItem.analysis_status==="reused" ? ` · 이전 분석 재사용 · 분석 원본 사진 ${captureItem.analysis_photo_id}` : "")
      : captureBasis;
    if(keepImage){
      if(currentImage)currentImage.alt=photoAlt(photo);
      renderTimestamp();
      return;
    }
    if(!photo){
      if(currentGroup?.virtualCamera){
        showMessage(currentGroup.listError || (currentGroup.listStatus==="loading"
          ? "선택한 시나리오의 가상 CCTV 사진을 확인하고 있습니다." : "이 시나리오의 가상 CCTV에 등록된 사진이 없습니다."));
      }else showMessage(currentGroup?.emptyMessage || "이 지점에 연결된 현장 사진이 없습니다.");
      return;
    }
    if(photo.live){
      // 3D 탭이 보낸 그림 파일(#459). 이 탭이 만든 blob 주소만 받고 서버에서 읽지 않는다.
      if(!photo.url?.startsWith("blob:")){renderedPhotoKey=null;showMessage("3D 화면을 표시하지 못했습니다.");return;}
      showMessage("3D 화면을 불러오는 중입니다.");
      displayImage(photo,photo.url);
      return;
    }
    if(photo.shared && management?.resolvePhotoSource){
      showMessage("공유 사진을 불러오는 중입니다.");
      const request={};sourceRequest=request;
      Promise.resolve().then(()=>management.resolvePhotoSource(photo)).then(source=>{
        if(destroyed || sourceRequest!==request || !dialog?.open){source?.release?.();return;}
        if(!source?.url?.startsWith("blob:")){source?.release?.();throw new Error("공유 사진 주소를 확인할 수 없습니다.");}
        releaseSource=source.release;displayImage(photo,source.url);
      }).catch(error=>{if(!destroyed && sourceRequest===request){
        renderedPhotoKey=null;showMessage(error.message || "공유 사진을 불러오지 못했습니다.");
      }});
      return;
    }
    const page = document.defaultView.location;
    let source;
    try { source = new URL(photo.url, page.href); } catch { /* 아래에서 연결 누락을 안내한다. */ }
    if(!photo.url || !source || source.origin !== page.origin || !["http:","https:"].includes(source.protocol)){
      renderedPhotoKey=null;
      showMessage("사진을 불러오지 못했습니다.");
      return;
    }
    showMessage("사진을 불러오는 중입니다.");
    displayImage(photo,source.href);
  }

  function displayImage(photo,source){
    const image = document.createElement("img");
    currentImage = image;
    image.className = "cctv-photo-image";
    image.draggable = false;
    image.alt = photoAlt(gallery[photoIndex]?.photo || photo);
    image.decoding = "async";
    image.hidden = true;
    image.addEventListener("load", () => {
      if(currentImage !== image || !image.hasAttribute("src")) return;
      image.hidden = false;
      imageReady = true;
      refs.message.hidden = true;
      renderTimestamp();
      renderReview();
    });
    image.addEventListener("error", () => {
      if(currentImage !== image) return;
      image.hidden = true;
      imageReady = false;
      renderedPhotoKey=null;
      image.removeAttribute("src");
      showMessage("사진을 불러오지 못했습니다.");
      renderReview();
    });
    refs.stage.prepend(image);
    zoom.setImage(image);
    if(analysis && analysisMode !== "original"){
      refs.evidenceCaption.classList.remove("is-verdict");
      delete refs.evidenceCaption.dataset.verdict;
    }
    if(!analysis || analysisMode === "original") {
      // 판단 adapter가 없으면 상태가 없으므로 미상으로 표시한다.
      renderVerdictCaption(review ? renderReview() : null);
      image.src = source;
    } else if(photo?.shared && analysisMode === "segformer" && !sharedEvidence){
      // 단독 사진 뷰어도 기존 SegFormer 조회 콜백으로 사용할 수 있다.
      refs.evidenceCaption.textContent = "저장된 SegFormer 그림을 확인하는 중입니다…";
      Promise.resolve().then(()=>{
        if(!management?.loadSegmentation)throw new Error("분석 그림 조회 연결이 준비되지 않았습니다.");
        return management.loadSegmentation(photo);
      }).then(preview=>renderSegmentationOverlay(source,preview)).then(result=>{
        if(destroyed || currentImage!==image)return;
        refs.evidenceCaption.textContent=result.caption;image.src=result.url;
      }).catch(error=>{
        if(destroyed || currentImage!==image || error?.name==="AbortError")return;
        refs.evidenceCaption.textContent=`분석 표시 불가: ${error.message} · 원본을 표시합니다.`;
        image.src=source;
      });
    } else {
      refs.evidenceCaption.textContent = "사진 분석 근거를 확인하는 중입니다…";
      // 공유(공통 API) 사진은 서버에 저장된 결과만 조회한다. 로컬 등록 사진은 기존 근거 API를 쓴다.
      const shared = Boolean(photo.shared && sharedEvidence);
      (shared ? sharedEvidence(photo,source,analysisMode) : renderPhotoEvidence(photo.url,source,analysisMode)).then(result => {
        if(destroyed || currentImage !== image) return;
        refs.evidenceCaption.textContent = result.caption;
        // 그릴 근거가 없으면(재분석 필요·DaCUP 미사용 등) 원본과 사유만 표시한다.
        image.src = result.url || source;
      }).catch(error => {
        if(destroyed || currentImage !== image) return;
        refs.evidenceCaption.textContent = shared ? `분석 표시 불가: ${error.message} · 원본을 표시합니다.`
          : `분석 표시 불가: ${error.message} · 원본을 표시합니다. 분석 완료 후 보기를 다시 선택하세요.`;
        image.src = source;
      });
    }
  }

  function open({spec,properties}={},{photoUrls=null,preferredPhotoUrl=null,scopeLabel=""}={}){
    const group = spec?.id === "m-cctv" && bySite.get(properties?.cctv_site_id);
    if(!group || destroyed) return false;
    if(photoUrls !== null && !Array.isArray(photoUrls)) return false;
    const allowed = createPhotoScope(photoUrls,allPhotos);
    // 범위를 따로 주지 않은 지도 클릭·마커 열기는 선택한 CCTV의 사진만 넘긴다(#409).
    const nextGallery = allowed ? allPhotos.filter(entry => inPhotoScope(entry,allowed))
      : allPhotos.filter(entry => entry.group === group);
    let nextIndex = typeof preferredPhotoUrl !== "string" ? -1 : nextGallery.findIndex(entry =>
      entry.group === group && matchesPhotoUrl(entry.photo,preferredPhotoUrl));
    if(nextIndex < 0) nextIndex = nextGallery.findIndex(entry => entry.group === group);
    // 경로에 사진이 없으면 같은 CCTV의 다른 도로 사진으로 대신하지 않는다.
    if(allowed && nextIndex < 0 && !management) return false;
    init();
    editor?.hide();
    allowedScope=allowed;
    gallery = nextGallery;
    photoIndex = nextIndex;
    renderNavigation();
    refs.scope.textContent = typeof scopeLabel === "string" ? scopeLabel : "";
    refs.scope.hidden = !refs.scope.textContent;
    setCurrentGroup(group);
    showInfo(false);
    renderPhoto();
    if(!dialog.open){
      previousFocus = document.activeElement;
      // 별도 브라우저 창에 띄운다(열지 못하면 본 화면 안). 비모달 창으로 열어 지도 클릭·이동과 키보드 접근을 유지한다.
      hostInWindow();
      fallback = typeof dialog.show !== "function";
      if(!fallback){
        try {dialog.show();} catch {fallback = true;}
      }
      if(fallback){
        dialog.setAttribute("open", "");
      }
    } else if(photoWindow?.hosts?.(dialog)){
      // 이미 별도 창에 열려 있을 때 다른 CCTV를 누르면 사진만 바뀌고 창은 본 화면 뒤에 남았다(2026-11-10 사용자 요청).
      photoWindow.focus?.();
    }
    refs.infoToggle.focus({preventScroll:true});
    notifyPhotoChange();
    return true;
  }

  function destroy(){
    close();
    zoom?.destroy();
    editor?.destroy();clearImageSource();
    unsubscribeReview?.();
    unsubscribeReview = null;
    document.removeEventListener("keydown", onKeyDown);
    currentImage = null;
    dialog?.remove();
    dialog = null; refs = null; currentGroup = null;
    destroyed = true;
  }

  function setManagementStatus(message,previous){
    const status=refs?.managementStatus;
    if(status && (previous===undefined || status.textContent===previous))status.textContent=message || "";
  }

  function updateGroups(next,{preferredPhotoId=null,siteId=null,photoUrls=undefined}={}){
    const current=gallery[photoIndex]?.photo, currentSite=currentGroup?.siteId;
    bySite=new Map(next.filter(group=>group?.siteId).map(group=>[group.siteId,group]));
    allPhotos=[...bySite.values()].flatMap(group=>(group.photos || []).map(photo=>({group,photo})));
    if(!dialog?.open || !currentSite)return;
    if(photoUrls!==undefined)allowedScope=createPhotoScope(photoUrls,allPhotos);
    else if(allowedScope?.urls.size){
      // 공개 원본을 연 뒤 DB 목록이 도착한 경우에도 그때 확인한 사진·도로에 범위를 묶는다.
      allowedScope=createPhotoScope(allowedScope.urls,allPhotos,allowedScope.ids);
    }
    const group=bySite.get(currentSite);
    if(!group){close();return;}
    // 저장을 마친 현재 지점의 사진만 기존 범위에 추가한다. 다른 지점의 갱신은 범위를 넓히지 않는다.
    if(management && allowedScope && preferredPhotoId && siteId===currentSite){
      const saved=group.photos?.find(photo=>photo.photoId===preferredPhotoId);
      if(saved?.url){
        const id=scopedPhotoId(group,saved);
        if(id)allowedScope.ids.add(id);
        else allowedScope.urls.add(saved.url);
      }
    }
    gallery=allowedScope ? allPhotos.filter(entry=>inPhotoScope(entry,allowedScope))
      : allPhotos.filter(entry=>entry.group.siteId===currentSite);
    photoIndex=gallery.findIndex(entry=>entry.group.siteId===currentSite &&
      (preferredPhotoId && siteId===currentSite ? entry.photo.photoId===preferredPhotoId
        : current?.photoId ? entry.photo.photoId===current.photoId : current && matchesPhotoUrl(entry.photo,current.url)));
    if(photoIndex<0)photoIndex=gallery.findIndex(entry=>entry.group.siteId===currentSite);
    if(allowedScope && photoIndex<0 && !management){close();return;}
    setCurrentGroup(group);renderNavigation();renderPhoto({preserveImage:true});
  }

  function setBackAction(action){
    backAction = typeof action === "function" ? action : null;
    if(refs?.back) refs.back.hidden = !backAction;
  }

  function renderKeysNote(){
    if(!refs?.keysNote) return;
    refs.keysNote.textContent = cameraNavigation
      ? "휠로 확대·축소 · 확대 후 드래그로 이동 · ← / → 키로 도착지 주변의 이전·다음 CCTV(끝에서 처음으로 이어짐) · 같은 CCTV의 사진 넘기기는 ‹ › 버튼"
      : "휠로 확대·축소 · 확대 후 드래그로 이동 · ← / → 키로 사진 넘기기";
  }

  function setCameraNavigation(action){
    cameraNavigation = typeof action === "function" ? action : null;
    renderKeysNote();
  }

  return {init, open, close, refreshRoadInfo, destroy,updateGroups,setManagementStatus,setBackAction,setCameraNavigation,
    refreshTimestamp:renderTimestamp,
    retryFailedSource(){
      if(dialog?.open && renderedPhotoKey===null && gallery[photoIndex]?.photo.shared)renderPhoto();
    },
    isHostedInWindow:()=>Boolean(hostedWindow),
    getSelection:()=>({group:currentGroup,photo:currentGroup ? gallery[photoIndex]?.photo ?? null : null})};
}
