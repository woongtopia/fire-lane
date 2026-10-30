/* 기본 GIS·데모의 현장 사진. 공개용 가림 처리 사본을 같은 origin에서 표시한다. */
import {renderPhotoEvidence,renderSegmentationOverlay} from "./photo-evidence.js";
import {createPhotoZoom} from "./photo-zoom.js";
import {createCctvPhotoEditor} from "./cctv-photo-editor.js";
import {reviewReasonHTML} from "./review-reason.js";
import {DEFAULT_MANUAL_REASON} from "../demo/manual-judgments.js";

let viewerNumber = 0;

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

function inPhotoScope(photo,allowed){
  return !allowed || [...allowed].some(url=>matchesPhotoUrl(photo,url));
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

export function createCctvPhotoViewer({groups=[],selectedIconUrl="",getPhotoRoad=()=>null,review=null,management=null,analysis=false,sharedEvidence=null,onPhotoChange=()=>{},onClose=()=>{}}={}){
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
  let editor=null,allowedUrls=null,sourceRequest=null,releaseSource=null;
  // 상세 사유 입력을 뺀 뒤(2026-10-28) 선택 사유 버튼의 초안은 사진·도로·차량 문맥마다 여기에 둔다.
  let reasonDraft="";
  let renderedPhotoKey=null;

  function clearImageSource(){
    sourceRequest=null;releaseSource?.();releaseSource=null;renderedPhotoKey=null;
  }
  let reviewPending = null;

  function finishClose(){
    if(!dialog || dialog.open) return;
    const closedGroup = currentGroup;
    currentGroup = null;
    reviewPending = null;
    editor?.hide();clearImageSource();
    renderRoadInfo(null);
    refs.scope.textContent = "";
    refs.scope.hidden = true;
    dismissPointer = null;
    zoom?.reset();
    const target = previousFocus;
    previousFocus = null;
    // 사용자가 지도에 옮긴 포커스는 닫을 때 다시 빼앗지 않는다.
    if(target?.isConnected && (dialog.contains(document.activeElement) || document.activeElement === document.body))
      target.focus?.({preventScroll:true});
    if(closedGroup) onClose(closedGroup);
  }

  function close(){
    if(!dialog?.open) return;
    if(!fallback && typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
    finishClose();
  }

  function isBlank(event){
    if(event.target === refs?.stage){
      const rect = refs.stage.getBoundingClientRect();
      if(event.clientX < rect.left || event.clientX > rect.right
        || event.clientY < rect.top || event.clientY > rect.bottom) return false;
      const hit = document.elementFromPoint?.(event.clientX,event.clientY);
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
    } else if(dialog.contains(event.target) && (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
              !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
              !event.isComposing && !event.target?.closest?.("input,textarea,[contenteditable=true],.cctv-photo-review-controls,.cctv-photo-review,.cctv-photo-editor,.cctv-photo-connection")){
      // select에도 같은 규칙을 적용해 기본 키 조작으로 두 번 넘어가지 않게 한다.
      event.preventDefault(); event.stopPropagation();
      stepPhoto(event.key === "ArrowRight" ? 1 : -1);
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
          <div class="cctv-photo-title-row"><h2 id="${titleId}"${selectedIconUrl ? ' class="cctv-photo-sr-only"' : ""}>현장 촬영 사진</h2>
            <img class="cctv-photo-camera" alt="선택된 CCTV" width="36" height="36" hidden>
            <button type="button" class="cctv-photo-info-toggle" aria-label="정보 보기" title="정보 보기" aria-expanded="false" aria-controls="${infoId}">
              <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" stroke-width="2"/>
                <circle cx="12" cy="7.5" r="1.3" fill="currentColor"/>
                <path d="M12 11.5v5" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>
              </svg>
            </button>
          </div>
        </div>
        <button type="button" class="cctv-photo-close" aria-label="사진 닫기" title="사진 닫기 (Esc)">✕</button>
        </div>
        <p class="cctv-photo-site"></p>
        <p class="cctv-photo-scope" hidden></p>
        ${management ? '<p class="cctv-photo-management-status" role="status" aria-live="polite"></p>' : ""}
      </header>
      ${analysis || management ? `<div class="photo-evidence-controls" role="group" aria-label="사진 분석 보기">
        ${analysis ? `<button type="button" data-evidence="original" aria-pressed="true">원본</button>
        <button type="button" data-evidence="segformer" aria-pressed="false">SegFormer</button>
        <button type="button" data-evidence="dacup" aria-pressed="false">DaCUP</button>
        <button type="button" data-evidence="measurement" aria-pressed="false">측정선</button>` : ""}
        ${management ? `<button type="button" class="cctv-photo-analyze-button" data-photo-manage="analyze" aria-label="AI 다시 분석" title="AI 다시 분석" hidden>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12.5 4.5a8 8 0 1 1-5.66 2.34"/><path d="M2.9 6.84h3.94v3.94"/></svg>
          <span class="cctv-photo-sr-only">AI 다시 분석</span>
        </button>` : ""}
        ${analysis ? '<p class="photo-evidence-caption" role="status" aria-live="polite"></p>' : ""}
      </div>` : ""}
      <div class="cctv-photo-body">
        <div class="cctv-photo-stage">
          <button type="button" class="cctv-photo-arrow cctv-photo-arrow-previous" data-photo-step="-1" aria-label="이전 사진" title="이전 사진 (←)">
            <svg viewBox="0 0 96 96" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="48" cy="48" r="43" stroke-width="3.5"/><path d="M57 25L34 48l23 23" stroke-width="6"/></svg>
          </button>
          <button type="button" class="cctv-photo-arrow cctv-photo-arrow-next" data-photo-step="1" aria-label="다음 사진" title="다음 사진 (→)">
            <svg viewBox="0 0 96 96" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="48" cy="48" r="43" stroke-width="3.5"/><path d="M39 25l23 23-23 23" stroke-width="6"/></svg>
          </button>
          <p class="cctv-photo-message" role="status" aria-live="polite"></p>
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
          <p class="cctv-photo-note">휠로 확대·축소 · 확대 후 드래그로 이동 · ← / → 키로 사진 넘기기</p>
        </aside>
      </div>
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
          <button type="button" class="cctv-photo-review-reset" aria-label="결정 초기화" title="결정 초기화 (현재 도로·차량)" disabled>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M4 10a8 8 0 1 1 1.7 7M4 4v6h6"/></svg>
          </button>
        </div>
        ${reviewReasonHTML({detail:false})}
        <p class="cctv-photo-review-original"></p>
        <p class="cctv-photo-review-summary" role="status" aria-live="polite"></p>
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
    refs = {site:find(".cctv-photo-site"), road:find(".cctv-photo-road"), scope:find(".cctv-photo-scope"),
      info:find(".cctv-photo-info"), infoToggle:find(".cctv-photo-info-toggle"),
      stage:find(".cctv-photo-stage"), message:find(".cctv-photo-message"),
      navigation:find(".cctv-photo-navigation"), select:find(".cctv-photo-navigation select"),
      arrows:[...dialog.querySelectorAll("[data-photo-step]")],
      count:find(".cctv-photo-count"), direction:find(".cctv-photo-direction"),
      captured:find(".cctv-photo-captured"), siteAddress:find(".cctv-photo-site-address"),
      siteLocation:find(".cctv-photo-site-location"), captureLocation:find(".cctv-photo-capture-location"),
      captureBasis:find(".cctv-photo-capture-basis"),
      reviewPanel:find(".cctv-photo-review-panel"),reviewReset:find(".cctv-photo-review-reset"),
      reviewDecisions:find(".cctv-photo-review-decisions"), reviewSummary:find(".cctv-photo-review-summary"),
      reviewOriginal:find(".cctv-photo-review-original"),
      reviewReason:find(".cctv-photo-review-reason"),
      managementStatus:find(".cctv-photo-management-status"),
      analyze:find('[data-photo-manage="analyze"]')};
    if(management){
      dialog.classList.add("has-management");
      const editorHost=document.createElement("div");editorHost.className="cctv-photo-editor-host";
      find(".cctv-photo-body").append(editorHost);
      editor=createCctvPhotoEditor({host:editorHost,onSave:management.onSave,
        getRoads:management.getRoads,resolvePhotoSource:management.resolvePhotoSource,
        getStorageNotice:management.getStorageNotice});
      // 사진 수정 버튼은 2026-10-23, 사진 등록 버튼은 2026-10-28 사용자 요청으로 뺐다. 편집창은 화면에서 열지 않는다.
      refs.analyze.addEventListener("click",async()=>{
        const photo=gallery[photoIndex]?.photo;if(!photo?.shared || photo.example || photo.captureItem || refs.analyze.hidden || refs.analyze.disabled)return;
        refs.analyze.disabled=true;
        try {await management.analyze?.(photo);} catch(error){
          if(gallery[photoIndex]?.photo===photo)setManagementStatus(error.message);
        } finally {if(refs?.analyze)refs.analyze.disabled=false;}
      });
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
      refs.reviewDecisions.addEventListener("change",event=>saveDecision(event.target.value));
      refs.reviewDecisions.addEventListener("click",event=>{
        const radio=event.target.closest('input[type="radio"]');
        if(!radio || refs.reviewDecisions.disabled)return;
        const photo=currentGroup && gallery[photoIndex]?.photo;
        if(!photo || photo.example)return;
        let state;
        try {state=review.getState(photo,currentRoad);} catch {return;}
        if(state?.record?.photoUrl === photo?.url && state.record?.decision === radio.value &&
          state.record.reason !== (reasonDraft || DEFAULT_MANUAL_REASON))void saveDecision(radio.value);
      });
      refs.reviewReason.addEventListener("click",event=>{
        const button=event.target.closest("[data-review-reason]");
        if(!button || refs.reviewReason.disabled || gallery[photoIndex]?.photo?.example)return;
        reasonDraft=button.dataset.reviewReason;
        saveChangedReason();
      });
      refs.reviewReset.addEventListener("click",resetReview);
      unsubscribeReview = review.subscribe?.(() => {
        if(!destroyed && dialog?.open) renderReview();
      });
    }
    find(".cctv-photo-close").addEventListener("click", close);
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

  function renderReview(){
    if(!refs?.reviewSummary) return null;
    const photo = currentGroup && gallery[photoIndex]?.photo;
    refs.reviewPanel.hidden = Boolean(photo?.example);
    let state;
    // 예시 사진은 서버의 판단 근거가 아니므로 getState 안의 원본 검증 요청도 시작하지 않는다.
    if(!photo || photo.example) state = {enabled:false};
    else try {state = review.getState(photo,currentRoad);} catch {
      state = {enabled:false,message:"판단 저장 상태를 확인하지 못했습니다."};
    }
    state ||= {enabled:false};
    const context = JSON.stringify([photo?.url,Boolean(photo?.example),currentRoad?.roadId,state.contextKey ?? state.vehicleLabel]);
    if(reviewContext !== context){
      reviewPending = null;
      reviewContext = context;
      reasonDraft = state.record && photo && state.record.photoUrl === photo.url && state.record.reason !== DEFAULT_MANUAL_REASON
        ? state.record.reason || "" : "";
    }
    for(const button of refs.reviewReason.querySelectorAll("[data-review-reason]"))
      button.setAttribute("aria-pressed",String(button.dataset.reviewReason === reasonDraft));
    const canSave = Boolean(photo && imageReady && currentRoad?.status === "ready" && state.enabled);
    const pending = reviewPending?.context === context ? reviewPending : null;
    const record = state.record;
    const savedDecision = record && photo && record.photoUrl === photo.url ? record.decision : "";
    for(const radio of refs.reviewDecisions.querySelectorAll("input"))
      radio.checked = radio.value === (pending?.decision ?? savedDecision);
    refs.reviewDecisions.disabled = !canSave || Boolean(pending);
    refs.reviewReason.disabled = !canSave || Boolean(pending);
    refs.reviewOriginal.textContent = photo ? state.originalText || "AI 원본: 확인할 결과 없음" : "";
    refs.reviewReset.disabled = Boolean(pending) || !record || currentRoad?.status !== "ready" || !state.enabled;
    refs.reviewSummary.textContent = pending ? pending.kind === "reset" ? "결정 초기화 중…" : "판단 저장 중…"
      : !photo ? "판단할 사진이 없습니다."
      : !imageReady ? "사진을 불러온 뒤 판단할 수 있습니다."
      : currentRoad?.status !== "ready" ? "연결 도로가 확인된 사진만 판단할 수 있습니다."
      : !canSave ? state.message || "판단 저장을 준비하는 중입니다."
      : savedDecision ? `저장됨 · ${savedDecision === "impassable" ? "통행 불가 · 경로 제외" : "통행 가능 · 관제자 확인"} · 사유: ${record.reason || DEFAULT_MANUAL_REASON} · 이 탭`
      : record ? "이 도로·차량에 다른 사진을 근거로 저장된 판단이 있습니다."
      : "";
    return {...state,canSave};
  }

  function finishReview(request,result,success,failure){
    if(destroyed || !dialog?.open || reviewPending !== request) return;
    renderReview();
    if(reviewPending !== request || reviewContext !== request.context) return;
    reviewPending = null;
    renderReview();
    refs.reviewSummary.textContent = result?.ok ? success : result?.error || failure;
  }

  function saveChangedReason(){
    if(refs.reviewReason.disabled)return;
    const state=renderReview(),photo=gallery[photoIndex]?.photo;
    if(state?.record?.photoUrl === photo?.url)void saveDecision(state.record.decision);
  }

  async function saveDecision(decision){
    const draftContext = reviewContext;
    if(!["passable","impassable"].includes(decision) || reviewPending) return;
    const state = renderReview();
    if(draftContext !== reviewContext){
      refs.reviewSummary.textContent = "판단 대상이 바뀌었습니다. 사진과 차량을 다시 확인해 주세요.";
      return;
    }
    if(!state?.canSave) return;
    const reason=reasonDraft;
    const request = {context:reviewContext,kind:"save",decision};
    reviewPending = request;
    const photo = gallery[photoIndex].photo, road = currentRoad;
    renderReview();
    let result;
    try {result = await review.saveDecision(photo,road,decision,reason);} catch {
      result = {ok:false,error:"판단을 저장하지 못했습니다. 다시 선택해 주세요."};
    }
    finishReview(request,result,`저장됨 · ${decision === "impassable" ? "통행 불가 · 경로 제외" : "통행 가능 · 관제자 확인"} · 사유: ${result?.record?.reason || reason.trim() || DEFAULT_MANUAL_REASON} · 이 탭`,
      "판단을 저장하지 못했습니다. 다시 선택해 주세요.");
  }

  async function resetReview(){
    const draftContext = reviewContext;
    if(reviewPending) return;
    const state = renderReview();
    // 상태 통지를 놓쳐도 다른 사진·도로·차량의 저장 기록을 지우지 않는다.
    if(draftContext !== reviewContext || !state?.record || refs.reviewReset.disabled) return;
    const request = {context:reviewContext,kind:"reset"};
    reviewPending = request;
    const photo = gallery[photoIndex].photo, road = currentRoad;
    renderReview();
    let result;
    try {result = await review.revoke(photo,road);} catch {
      result = {ok:false,error:"결정을 초기화하지 못했습니다. 다시 시도해 주세요."};
    }
    finishReview(request,result,"현재 도로·차량의 결정을 초기화했습니다.","결정을 초기화하지 못했습니다.");
  }

  function showMessage(message){
    refs.message.textContent = message;
    refs.message.hidden = false;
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
    return `${currentGroup.label || "CCTV 지점"} · ${photo.label || `사진 ${photoIndex + 1}`} 현장 촬영 사진`;
  }

  function renderPhoto({preserveImage=false}={}){
    const photo = gallery[photoIndex]?.photo;
    // 분석 그림은 simulation 검증용이다. 데이터셋 없는 기존 현장 사진도 원본만 표시한다.
    const showAnalysis = Boolean(analysis && photo?.dataset === "simulation" && !photo.example);
    // 촬영 회차 사진의 결과는 회차 응답으로 받는다. 별도 분석 요청은 연결하지 않는다.
    const canAnalyze = Boolean(management && photo?.shared && !photo.example && !photo.captureItem);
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
    if(refs.evidenceControls) refs.evidenceControls.hidden = !showAnalysis && !canAnalyze;
    const key=photo ? JSON.stringify([currentGroup.siteId,photo.dataset,Boolean(photo.shared),Boolean(photo.local),
      photo.photoId,photo.version,photo.url,analysisMode,
      analysis && analysisMode!=="original" ? [photo.analysis,photo.captureItem] : null]) : null;
    // 주기 조회는 같은 원본·버전의 이미지와 진행 중 요청, 확대 위치를 유지한다.
    // 설명·도로 정보는 아래에서 갱신하고 직접 사진/분석 보기를 선택하면 다시 그린다.
    const keepImage=preserveImage && key!==null && key===renderedPhotoKey;
    if(!keepImage){
      dismissPointer = null;
      imageReady = false;
      zoom.setImage(null);
      currentImage?.remove();
      currentImage = null;
      clearImageSource();
      renderedPhotoKey=key;
    }
    if(management)refs.analyze.hidden=!canAnalyze;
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
    refs.captureBasis.textContent = captureItem
      ? `가상 촬영 · 방향 ${captureItem.direction_id} · 장면 ${captureItem.scene_version ?? "미제공"}`
        + (captureItem.analysis_status==="reused" ? ` · 이전 분석 재사용 · 분석 원본 사진 ${captureItem.analysis_photo_id}` : "")
      : captureBasis;
    if(keepImage){
      if(currentImage)currentImage.alt=photoAlt(photo);
      return;
    }
    if(!photo){
      showMessage("이 지점에 연결된 현장 사진이 없습니다.");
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
      if(currentImage !== image) return;
      image.hidden = false;
      imageReady = true;
      refs.message.hidden = true;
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
    if(!analysis || analysisMode === "original") {
      if(refs.evidenceCaption && !refs.evidenceCaption.hidden) refs.evidenceCaption.textContent = "공개용 가림 처리 원본 · 분석 보기를 선택하면 실제 계산 근거를 표시합니다.";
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
    const allowed = photoUrls === null ? null : new Set(photoUrls);
    const nextGallery = allowed ? allPhotos.filter(entry => inPhotoScope(entry.photo,allowed)) : allPhotos;
    let nextIndex = typeof preferredPhotoUrl !== "string" ? -1 : nextGallery.findIndex(entry =>
      entry.group === group && matchesPhotoUrl(entry.photo,preferredPhotoUrl));
    if(nextIndex < 0) nextIndex = nextGallery.findIndex(entry => entry.group === group);
    // 경로에 사진이 없으면 같은 CCTV의 다른 도로 사진으로 대신하지 않는다.
    if(allowed && nextIndex < 0 && !management) return false;
    init();
    editor?.hide();
    allowedUrls=allowed;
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
      // 비모달 창으로 열어 지도 클릭·이동과 키보드 접근을 유지한다.
      fallback = typeof dialog.show !== "function";
      if(!fallback){
        try {dialog.show();} catch {fallback = true;}
      }
      if(fallback){
        dialog.setAttribute("open", "");
      }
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

  function setManagementStatus(message){
    if(refs?.managementStatus)refs.managementStatus.textContent=message || "";
  }

  function updateGroups(next,{preferredPhotoId=null,siteId=null,photoUrls=undefined}={}){
    const current=gallery[photoIndex]?.photo, currentSite=currentGroup?.siteId;
    bySite=new Map(next.filter(group=>group?.siteId).map(group=>[group.siteId,group]));
    allPhotos=[...bySite.values()].flatMap(group=>(group.photos || []).map(photo=>({group,photo})));
    if(!dialog?.open || !currentSite)return;
    if(photoUrls!==undefined)allowedUrls=photoUrls===null ? null : new Set(photoUrls);
    const group=bySite.get(currentSite);
    if(!group){close();return;}
    // 저장을 마친 현재 지점의 사진만 기존 범위에 추가한다. 다른 지점의 갱신은 범위를 넓히지 않는다.
    if(management && allowedUrls && preferredPhotoId && siteId===currentSite){
      const saved=group.photos?.find(photo=>photo.photoId===preferredPhotoId);
      if(saved?.url)allowedUrls.add(saved.url);
    }
    gallery=allowedUrls ? allPhotos.filter(entry=>inPhotoScope(entry.photo,allowedUrls)) : allPhotos;
    photoIndex=gallery.findIndex(entry=>entry.group.siteId===currentSite &&
      (preferredPhotoId && siteId===currentSite ? entry.photo.photoId===preferredPhotoId
        : current?.photoId ? entry.photo.photoId===current.photoId : current && matchesPhotoUrl(entry.photo,current.url)));
    if(photoIndex<0)photoIndex=gallery.findIndex(entry=>entry.group.siteId===currentSite);
    if(allowedUrls && photoIndex<0 && !management){close();return;}
    setCurrentGroup(group);renderNavigation();renderPhoto({preserveImage:true});
  }

  return {init, open, close, refreshRoadInfo, destroy,updateGroups,setManagementStatus,
    getSelection:()=>({group:currentGroup,photo:currentGroup ? gallery[photoIndex]?.photo ?? null : null})};
}
