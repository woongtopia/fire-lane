/* 기본 GIS·데모의 현장 사진. 공개용 가림 처리 사본을 같은 origin에서 표시한다. */
import {renderPhotoEvidence} from "./photo-evidence.js";
import {createPhotoZoom} from "./photo-zoom.js";

let viewerNumber = 0;

function coordinateText(coordinates){
  if(!Array.isArray(coordinates) || coordinates.length !== 2) return "좌표 미제공";
  const [lon,lat] = coordinates;
  if(!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180 || Math.abs(lat) > 90)
    return "좌표 미제공";
  return `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
}

export function createCctvPhotoViewer({groups=[],getPhotoRoad=()=>null,review=null,analysis=false,onPhotoChange=()=>{},onClose=()=>{}}={}){
  const bySite = new Map(groups.filter(group => group?.siteId)
    .map(group => [group.siteId, group]));
  const allPhotos = [...bySite.values()].flatMap(group =>
    (group.photos || []).map(photo => ({group,photo})));
  let gallery = allPhotos;
  let dialog = null, refs = null, currentGroup = null;
  let photoIndex = -1, currentImage = null, previousFocus = null;
  let fallback = false, destroyed = false;
  let zoom = null, dismissPointer = null;
  let analysisMode = "original";
  let currentRoad = null, imageReady = false, reviewContext = null, unsubscribeReview = null;

  function finishClose(){
    if(!dialog || dialog.open) return;
    const closedGroup = currentGroup;
    currentGroup = null;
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
              !event.isComposing && !event.target?.closest?.("input,textarea,[contenteditable=true],.cctv-photo-review")){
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
    const reviewId = `cctv-photo-review-${viewerNumber}`;
    dialog = document.createElement("dialog");
    dialog.className = "cctv-photo-dialog" + (analysis ? " has-analysis" : "");
    dialog.setAttribute("aria-labelledby", titleId);
    dialog.setAttribute("aria-modal", "false");
    dialog.tabIndex = -1;
    // 속성·사진 설명은 아래에서 textContent로만 넣는다.
    dialog.innerHTML = `
      <header class="cctv-photo-header">
        <div class="cctv-photo-heading">
          <div class="cctv-photo-title-row"><h2 id="${titleId}">현장 촬영 사진</h2>
            <button type="button" class="cctv-photo-info-toggle" aria-label="정보 보기" title="정보 보기" aria-expanded="false" aria-controls="${infoId}">
              <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" stroke-width="2"/>
                <circle cx="12" cy="7.5" r="1.3" fill="currentColor"/>
                <path d="M12 11.5v5" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>
              </svg>
            </button>
            ${review ? `<button type="button" class="cctv-photo-review-toggle" aria-expanded="false" aria-controls="${reviewId}">통행 판단</button>` : ""}
          </div>
          <p class="cctv-photo-site"></p>
          <p class="cctv-photo-road" role="status" aria-live="polite" hidden></p>
          <p class="cctv-photo-scope" hidden></p></div>
        <button type="button" class="cctv-photo-close" aria-label="사진 닫기" title="사진 닫기 (Esc)">✕</button>
      </header>
      ${analysis ? `<div class="photo-evidence-controls" role="group" aria-label="사진 분석 보기">
        <button type="button" data-evidence="original" aria-pressed="true">원본</button>
        <button type="button" data-evidence="segformer" aria-pressed="false">SegFormer</button>
        <button type="button" data-evidence="dacup" aria-pressed="false">DaCUP</button>
        <button type="button" data-evidence="measurement" aria-pressed="false">측정선</button>
        <p class="photo-evidence-caption" role="status" aria-live="polite"></p>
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
        ${review ? `<aside class="cctv-photo-review" id="${reviewId}" aria-label="사진 통행 판단" hidden>
          <h3>사진 통행 판단</h3>
          <p class="cctv-photo-review-vehicle"></p>
          <p class="cctv-photo-review-help">이 탭에서만 저장 · 새로고침 유지 · 탭을 닫으면 삭제</p>
          <p class="cctv-photo-review-help">연결 도로에 적용하는 경로 시연입니다. 사진 밖의 통행을 보장하지 않습니다.</p>
          <p class="cctv-photo-review-state" role="status" aria-live="polite"></p>
          <p class="cctv-photo-review-record"></p>
          <form class="cctv-photo-review-form">
            <fieldset>
              <legend>사진을 보고 직접 판단</legend>
              <div class="cctv-photo-review-decisions">
                <label><input type="radio" name="decision" value="passable" required> 통행 가능</label>
                <label><input type="radio" name="decision" value="impassable" required> 통행 불가</label>
              </div>
              <label>판단 사유<textarea name="reason" rows="2" maxlength="500" required></textarea></label>
              <label>확인한 범위<input name="scope" maxlength="300" placeholder="예: 입구부터 사진 속 전봇대까지" required></label>
              <p class="cctv-photo-review-help">사진에서 확인한 범위만 적어 주세요. 골목 전체를 확인한 것으로 취급하지 않습니다.</p>
              <label>적용 종료 시각<input type="datetime-local" name="expiresAt" required></label>
              <button type="submit">임시 저장·경로 반영</button>
            </fieldset>
          </form>
          <button type="button" class="cctv-photo-review-revoke">현재 도로·차량 판단 철회</button>
          <p class="cctv-photo-review-feedback" role="status" aria-live="polite"></p>
        </aside>` : ""}
      </div>
      <footer class="cctv-photo-footer">
        <div class="cctv-photo-navigation" aria-label="현장 사진 선택">
          <label><span class="cctv-photo-sr-only">사진 선택</span><select aria-label="사진 선택"></select></label>
        </div>
        <span class="cctv-photo-count"></span>
      </footer>`;
    const find = selector => dialog.querySelector(selector);
    refs = {site:find(".cctv-photo-site"), road:find(".cctv-photo-road"), scope:find(".cctv-photo-scope"),
      info:find(".cctv-photo-info"), infoToggle:find(".cctv-photo-info-toggle"),
      stage:find(".cctv-photo-stage"), message:find(".cctv-photo-message"),
      navigation:find(".cctv-photo-navigation"), select:find("select"),
      arrows:[...dialog.querySelectorAll("[data-photo-step]")],
      count:find(".cctv-photo-count"), direction:find(".cctv-photo-direction"),
      captured:find(".cctv-photo-captured"), siteAddress:find(".cctv-photo-site-address"),
      siteLocation:find(".cctv-photo-site-location"), captureLocation:find(".cctv-photo-capture-location"),
      captureBasis:find(".cctv-photo-capture-basis"),
      review:find(".cctv-photo-review"), reviewToggle:find(".cctv-photo-review-toggle"),
      reviewVehicle:find(".cctv-photo-review-vehicle"), reviewState:find(".cctv-photo-review-state"),
      reviewRecord:find(".cctv-photo-review-record"), reviewForm:find(".cctv-photo-review-form"),
      reviewRevoke:find(".cctv-photo-review-revoke"), reviewFeedback:find(".cctv-photo-review-feedback")};
    refs.evidenceCaption = find(".photo-evidence-caption");
    for(const button of dialog.querySelectorAll("[data-evidence]")) button.addEventListener("click", () => {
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
      refs.reviewToggle.addEventListener("click", () => showReview(refs.review.hidden));
      refs.reviewForm.addEventListener("submit",saveReview);
      refs.reviewRevoke.addEventListener("click",revokeReview);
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
      option.textContent = `사진 ${index + 1} · ${group.label || "CCTV 촬영 지점"} · ${photo.label || "방향 미제공"}`;
      refs.select.append(option);
    });
  }

  function showInfo(visible){
    if(visible) showReview(false);
    refs.info.hidden = !visible;
    dialog.classList.toggle("has-info",visible);
    refs.infoToggle.setAttribute("aria-expanded",String(visible));
    const label = visible ? "정보 닫기" : "정보 보기";
    refs.infoToggle.setAttribute("aria-label",label);
    refs.infoToggle.title = label;
  }

  function showReview(visible){
    if(!refs.review) return;
    if(visible) showInfo(false);
    refs.review.hidden = !visible;
    refs.reviewToggle.setAttribute("aria-expanded",String(visible));
  }

  function renderReview(){
    if(!refs?.review) return null;
    const photo = currentGroup && gallery[photoIndex]?.photo;
    let state;
    try {state = review.getState(photo,currentRoad);} catch {
      state = {enabled:false,message:"임시 저장 상태를 확인하지 못했습니다."};
    }
    state ||= {enabled:false};
    const context = JSON.stringify([photo?.url,currentRoad?.roadId,state.contextKey ?? state.vehicleLabel]);
    if(reviewContext !== context){
      refs.reviewForm.reset();
      refs.reviewFeedback.textContent = "";
      reviewContext = context;
    }
    const canSave = Boolean(photo && imageReady && currentRoad?.status === "ready" && state.enabled);
    refs.reviewForm.querySelector("fieldset").disabled = !canSave;
    refs.reviewVehicle.textContent = `대상 차량 · ${state.vehicleLabel || "차량 미선택"}`;
    refs.reviewState.textContent = !photo ? "판단할 사진이 없습니다." : !imageReady
      ? "사진을 불러온 뒤 판단할 수 있습니다." : currentRoad?.status !== "ready"
      ? "연결 도로가 확인된 사진만 판단할 수 있습니다." : state.message || "";
    const record = state.record;
    refs.reviewRecord.textContent = record
      ? `현재 판단 · ${record.decision === "impassable" ? "통행 불가" : "통행 가능"}\n사유: ${record.reason}\n확인 범위: ${record.scope}\n적용 종료: ${new Date(record.expiresAt).toLocaleString("ko-KR")}`
      : "현재 도로·차량에 저장된 판단이 없습니다.";
    refs.reviewRevoke.disabled = !record || currentRoad?.status !== "ready" || !state.enabled;
    return {...state,canSave};
  }

  function saveReview(event){
    event.preventDefault();
    const draftContext = reviewContext, state = renderReview();
    if(draftContext !== reviewContext){
      refs.reviewFeedback.textContent = "판단 대상이 바뀌어 입력을 비웠습니다. 사진과 차량을 다시 확인해 주세요.";
      return;
    }
    if(!state?.canSave) return;
    const form = refs.reviewForm;
    if(!form.reportValidity()) return;
    const fields = form.elements;
    const values = {decision:fields.namedItem("decision").value,
      reason:fields.namedItem("reason").value.trim(),scope:fields.namedItem("scope").value.trim(),
      expiresAt:new Date(fields.namedItem("expiresAt").value).getTime()};
    if(!values.reason || !values.scope || !Number.isFinite(values.expiresAt) || values.expiresAt <= Date.now()){
      refs.reviewFeedback.textContent = "판단 사유·확인한 범위와 미래의 적용 종료 시각을 입력해 주세요.";
      return;
    }
    let result;
    try {result = review.save(gallery[photoIndex].photo,currentRoad,values);} catch {
      result = {ok:false,error:"판단을 임시 저장하지 못했습니다."};
    }
    renderReview();
    refs.reviewFeedback.textContent = result?.ok ? "판단을 임시 저장하고 경로에 반영했습니다." : result?.error || "판단을 임시 저장하지 못했습니다.";
  }

  function revokeReview(){
    const draftContext = reviewContext, state = renderReview();
    if(draftContext !== reviewContext || !state?.record || refs.reviewRevoke.disabled) return;
    let result;
    try {result = review.revoke(gallery[photoIndex].photo,currentRoad);} catch {
      result = {ok:false,error:"판단을 철회하지 못했습니다."};
    }
    renderReview();
    refs.reviewFeedback.textContent = result?.ok ? "현재 도로·차량의 판단을 철회했습니다." : result?.error || "판단을 철회하지 못했습니다.";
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
    if(!destroyed && dialog?.open && currentGroup && gallery[photoIndex])
      onPhotoChange(currentGroup,gallery[photoIndex].photo);
  }

  function renderPhoto(){
    dismissPointer = null;
    imageReady = false;
    zoom.setImage(null);
    currentImage?.remove();
    currentImage = null;
    const photo = gallery[photoIndex]?.photo;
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
    refs.captured.textContent = photo?.capturedAt || "미제공";
    const capturePosition = coordinateText(photo?.captureCoordinates);
    const accuracy = photo?.captureAccuracyM;
    const accuracyText = Number.isFinite(accuracy) && accuracy >= 0
      ? ` · 오차 약 ${Math.round(accuracy * 10) / 10} m` : "";
    const captureBasis = capturePosition === "좌표 미제공" ? "현장 촬영" : `현장 촬영 · GPS 추정${accuracyText}`;
    refs.captureLocation.textContent = capturePosition;
    refs.captureBasis.textContent = captureBasis;
    if(!photo){
      showMessage("이 지점에 연결된 현장 사진이 없습니다.");
      return;
    }
    const page = document.defaultView.location;
    let source;
    try { source = new URL(photo.url, page.href); } catch { /* 아래에서 연결 누락을 안내한다. */ }
    if(!photo.url || !source || source.origin !== page.origin || !["http:","https:"].includes(source.protocol)){
      showMessage("사진을 불러오지 못했습니다.");
      return;
    }
    showMessage("사진을 불러오는 중입니다.");
    const image = document.createElement("img");
    currentImage = image;
    image.className = "cctv-photo-image";
    image.draggable = false;
    image.alt = `${currentGroup.label || "CCTV 지점"} · ${photo.label || `사진 ${photoIndex + 1}`} 현장 촬영 사진`;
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
      image.removeAttribute("src");
      showMessage("사진을 불러오지 못했습니다.");
      renderReview();
    });
    refs.stage.prepend(image);
    zoom.setImage(image);
    if(!analysis || analysisMode === "original") {
      if(refs.evidenceCaption) refs.evidenceCaption.textContent = "공개용 가림 처리 원본 · 분석 보기를 선택하면 실제 계산 근거를 표시합니다.";
      image.src = source.href;
    } else {
      refs.evidenceCaption.textContent = "사진 분석 근거를 확인하는 중입니다…";
      renderPhotoEvidence(photo.url,source.href,analysisMode).then(result => {
        if(destroyed || currentImage !== image) return;
        refs.evidenceCaption.textContent = result.caption;
        image.src = result.url;
      }).catch(error => {
        if(destroyed || currentImage !== image) return;
        refs.evidenceCaption.textContent = `분석 표시 불가: ${error.message} · 원본을 표시합니다. 분석 완료 후 보기를 다시 선택하세요.`;
        image.src = source.href;
      });
    }
  }

  function open({spec,properties}={},{photoUrls=null,scopeLabel=""}={}){
    const group = spec?.id === "m-cctv" && bySite.get(properties?.cctv_site_id);
    if(!group || destroyed) return false;
    if(photoUrls !== null && !Array.isArray(photoUrls)) return false;
    const allowed = photoUrls === null ? null : new Set(photoUrls);
    const nextGallery = allowed ? allPhotos.filter(entry => allowed.has(entry.photo.url)) : allPhotos;
    const nextIndex = nextGallery.findIndex(entry => entry.group === group);
    // 경로에 사진이 없으면 같은 CCTV의 다른 도로 사진으로 대신하지 않는다.
    if(allowed && nextIndex < 0) return false;
    init();
    gallery = nextGallery;
    photoIndex = nextIndex;
    renderNavigation();
    refs.scope.textContent = typeof scopeLabel === "string" ? scopeLabel : "";
    refs.scope.hidden = !refs.scope.textContent;
    setCurrentGroup(group);
    showInfo(false);
    showReview(false);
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
    unsubscribeReview?.();
    unsubscribeReview = null;
    document.removeEventListener("keydown", onKeyDown);
    currentImage = null;
    dialog?.remove();
    dialog = null; refs = null; currentGroup = null;
    destroyed = true;
  }

  return {init, open, close, refreshRoadInfo, destroy};
}
