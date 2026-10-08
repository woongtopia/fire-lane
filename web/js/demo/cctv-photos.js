/* 데모 전용 현장 사진. 공개용 가림 처리 사본을 같은 origin에서 표시한다. */
import {createPhotoZoom} from "./photo-zoom.js";

let viewerNumber = 0;

function coordinateText(coordinates){
  if(!Array.isArray(coordinates) || coordinates.length !== 2) return "좌표 미제공";
  const [lon,lat] = coordinates;
  if(!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180 || Math.abs(lat) > 90)
    return "좌표 미제공";
  return `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
}

export function createCctvPhotoViewer({groups=[]}={}){
  const bySite = new Map(groups.filter(group => group?.siteId)
    .map(group => [group.siteId, group]));
  let dialog = null, backdrop = null, refs = null, currentGroup = null;
  let photoIndex = 0, currentImage = null, previousFocus = null;
  let fallback = false, destroyed = false;
  let zoom = null, dismissPointer = null;

  function finishClose(){
    if(!dialog) return;
    dismissPointer = null;
    zoom?.reset();
    backdrop.hidden = true;
    dialog.classList.remove("is-fallback");
    const target = previousFocus;
    previousFocus = null;
    if(target?.isConnected) target.focus?.({preventScroll:true});
  }

  function close(){
    if(!dialog?.open) return;
    if(!fallback && typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
    finishClose();
  }

  function isBlank(event){
    if(event.target === backdrop) return true;
    if(event.target === refs?.stage){
      const rect = refs.stage.getBoundingClientRect();
      if(event.clientX < rect.left || event.clientX > rect.right
        || event.clientY < rect.top || event.clientY > rect.bottom) return false;
      const hit = document.elementFromPoint?.(event.clientX,event.clientY);
      if(hit && hit !== refs.stage) return false;
      return !zoom.containsImagePoint(event.clientX,event.clientY);
    }
    if(event.target !== dialog) return false;
    // 네이티브 ::backdrop의 포인터 사건은 dialog를 대상으로 전달된다.
    const rect = dialog.getBoundingClientRect();
    return event.clientX < rect.left || event.clientX > rect.right
      || event.clientY < rect.top || event.clientY > rect.bottom;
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
    } else if((event.key === "ArrowLeft" || event.key === "ArrowRight") &&
              !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
              !event.isComposing && !event.target?.closest?.("input,textarea,[contenteditable=true]")){
      // select에도 같은 규칙을 적용해 기본 키 조작으로 두 번 넘어가지 않게 한다.
      event.preventDefault(); event.stopPropagation();
      selectPhoto(photoIndex + (event.key === "ArrowRight" ? 1 : -1));
    } else if(fallback && event.key === "Tab"){
      const controls = [...dialog.querySelectorAll("button:not([disabled]),select:not([disabled])")]
        .filter(control => !control.closest("[hidden]"));
      const first = controls[0], last = controls.at(-1);
      if(event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))){
        event.preventDefault(); last?.focus();
      } else if(!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))){
        event.preventDefault(); first?.focus();
      }
    }
  }

  function init(){
    if(dialog || destroyed) return;
    const titleId = `cctv-photo-title-${++viewerNumber}`;
    const noteId = `cctv-photo-note-${viewerNumber}`;
    const infoId = `cctv-photo-info-${viewerNumber}`;
    backdrop = document.createElement("div");
    backdrop.className = "cctv-photo-backdrop";
    backdrop.hidden = true;

    dialog = document.createElement("dialog");
    dialog.className = "cctv-photo-dialog";
    dialog.setAttribute("aria-labelledby", titleId);
    dialog.setAttribute("aria-modal", "true");
    dialog.tabIndex = -1;
    // 속성·사진 설명은 아래에서 textContent로만 넣는다.
    dialog.innerHTML = `
      <header class="cctv-photo-header">
        <div class="cctv-photo-heading"><h2 id="${titleId}">현장 촬영 사진</h2>
          <p class="cctv-photo-site"></p></div>
      </header>
      <div class="cctv-photo-body">
        <div class="cctv-photo-stage">
          <button type="button" class="cctv-photo-info-toggle" aria-label="정보 보기" title="정보 보기" aria-expanded="false" aria-controls="${infoId}">
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" stroke-width="2.5"/>
              <circle cx="12" cy="7.5" r="1.5" fill="currentColor"/>
              <path d="M12 11.5v5" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>
            </svg>
          </button>
          <button type="button" class="cctv-photo-arrow cctv-photo-arrow-previous" data-photo-step="-1" aria-label="이전 사진" title="이전 사진 (←)">
            <svg viewBox="0 0 64 48" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M56 24H8m18-16L8 24l18 16"/></svg>
          </button>
          <button type="button" class="cctv-photo-arrow cctv-photo-arrow-next" data-photo-step="1" aria-label="다음 사진" title="다음 사진 (→)">
            <svg viewBox="0 0 64 48" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M8 24h48M38 8l18 16-18 16"/></svg>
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
          <div class="cctv-photo-details">
            <p class="cctv-photo-direction"></p>
            <p class="cctv-photo-captured"></p>
          </div>
          <div class="cctv-photo-location">
            <p class="cctv-photo-site-location"></p>
            <p class="cctv-photo-capture-location"></p>
          </div>
          <p class="cctv-photo-note" id="${noteId}">현장 촬영 사진 · 실시간 CCTV 영상이 아닙니다.</p>
          <p class="cctv-photo-note">휠로 확대·축소 · 확대 후 드래그로 이동 · ← / → 키로 사진 넘기기</p>
        </aside>
      </div>
      <footer class="cctv-photo-footer">
        <div class="cctv-photo-navigation" aria-label="현장 사진 선택">
          <button type="button" data-photo-action="previous" aria-label="이전 사진">← 이전</button>
          <label><span class="cctv-photo-sr-only">촬영 방향 선택</span><select aria-label="촬영 방향 선택"></select></label>
          <button type="button" data-photo-action="next" aria-label="다음 사진">다음 →</button>
        </div>
        <span class="cctv-photo-count"></span>
      </footer>`;
    const find = selector => dialog.querySelector(selector);
    refs = {site:find(".cctv-photo-site"),
      info:find(".cctv-photo-info"), infoToggle:find(".cctv-photo-info-toggle"),
      stage:find(".cctv-photo-stage"), message:find(".cctv-photo-message"),
      navigation:find(".cctv-photo-navigation"), select:find("select"),
      previous:find('[data-photo-action="previous"]'), next:find('[data-photo-action="next"]'),
      arrows:[...dialog.querySelectorAll("[data-photo-step]")],
      count:find(".cctv-photo-count"), direction:find(".cctv-photo-direction"),
      captured:find(".cctv-photo-captured"), siteLocation:find(".cctv-photo-site-location"),
      captureLocation:find(".cctv-photo-capture-location")};
    zoom = createPhotoZoom({stage:refs.stage,
      zoomIn:find('[data-photo-zoom="in"]'), zoomOut:find('[data-photo-zoom="out"]'),
      reset:find('[data-photo-zoom="reset"]'), status:find(".cctv-photo-zoom-value")});
    refs.infoToggle.addEventListener("click", () => showInfo(refs.info.hidden));
    refs.previous.addEventListener("click", () => selectPhoto(photoIndex - 1));
    refs.next.addEventListener("click", () => selectPhoto(photoIndex + 1));
    refs.arrows.forEach(button => button.addEventListener("click", () =>
      selectPhoto(photoIndex + Number(button.dataset.photoStep))));
    refs.select.addEventListener("change", () => selectPhoto(Number(refs.select.value)));
    for(const surface of [dialog,backdrop]){
      // 확대 드래그가 버블링을 멈춰도 시작 위치와 이동을 먼저 기록한다.
      surface.addEventListener("pointerdown",onDismissStart,true);
      surface.addEventListener("pointermove",onDismissMove,true);
      surface.addEventListener("pointerup",onDismissMove,true);
      surface.addEventListener("pointercancel",cancelDismiss,true);
      surface.addEventListener("wheel",cancelDismiss,true);
      surface.addEventListener("click",onBlankClick);
    }
    dialog.addEventListener("cancel", event => {event.preventDefault(); close();});
    dialog.addEventListener("close", finishClose);
    document.addEventListener("keydown", onKeyDown);
    document.body.append(backdrop, dialog);
  }

  function showInfo(visible){
    refs.info.hidden = !visible;
    dialog.classList.toggle("has-info",visible);
    refs.infoToggle.setAttribute("aria-expanded",String(visible));
    const label = visible ? "정보 닫기" : "정보 보기";
    refs.infoToggle.setAttribute("aria-label",label);
    refs.infoToggle.title = label;
  }

  function showMessage(message){
    refs.message.textContent = message;
    refs.message.hidden = false;
  }

  function selectPhoto(index){
    const photos = currentGroup?.photos || [];
    if(!Number.isInteger(index) || index < 0 || index >= photos.length || index === photoIndex) return;
    photoIndex = index;
    renderPhoto();
  }

  function renderPhoto(){
    dismissPointer = null;
    zoom.setImage(null);
    currentImage?.remove();
    currentImage = null;
    const photos = currentGroup.photos || [], photo = photos[photoIndex];
    refs.select.value = String(photoIndex);
    refs.previous.disabled = photoIndex <= 0;
    refs.next.disabled = photoIndex >= photos.length - 1;
    refs.arrows.forEach(button => {
      button.hidden = photos.length < 2;
      button.disabled = Number(button.dataset.photoStep) < 0 ? refs.previous.disabled : refs.next.disabled;
    });
    refs.count.textContent = photos.length ? `사진 ${photoIndex + 1} / ${photos.length}` : "사진 0장";
    refs.direction.textContent = `촬영 방향: ${photo?.label || "미제공"}`;
    refs.captured.textContent = `촬영 시각: ${photo?.capturedAt || "미제공"}`;
    const capturePosition = coordinateText(photo?.captureCoordinates);
    const accuracy = photo?.captureAccuracyM;
    const accuracyText = Number.isFinite(accuracy) && accuracy >= 0
      ? ` · 오차 약 ${Math.round(accuracy * 10) / 10} m` : "";
    const captureBasis = capturePosition === "좌표 미제공" ? "현장 촬영" : `현장 촬영 · GPS 추정${accuracyText}`;
    refs.captureLocation.textContent = `사진 촬영 위치: ${capturePosition} (${captureBasis})`;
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
      refs.message.hidden = true;
    });
    image.addEventListener("error", () => {
      if(currentImage !== image) return;
      image.hidden = true;
      image.removeAttribute("src");
      showMessage("사진을 불러오지 못했습니다.");
    });
    refs.stage.prepend(image);
    zoom.setImage(image);
    image.src = source.href;
  }

  function open({spec,properties}={}){
    const group = spec?.id === "m-cctv" && bySite.get(properties?.cctv_site_id);
    if(!group || destroyed) return false;
    init();
    currentGroup = group;
    photoIndex = 0;
    showInfo(false);
    refs.site.textContent = group.label || "CCTV 촬영 지점";
    refs.siteLocation.textContent = `CCTV 위치: ${group.address || "주소 미제공"} · ${coordinateText(group.coordinates)}`;
    refs.select.replaceChildren();
    (group.photos || []).forEach((photo, index) => {
      const option = document.createElement("option");
      option.value = String(index);
      option.textContent = `사진 ${index + 1} · ${photo.label || "방향 미제공"}`;
      refs.select.append(option);
    });
    refs.navigation.hidden = (group.photos || []).length < 2;
    renderPhoto();
    if(!dialog.open){
      previousFocus = document.activeElement;
      fallback = typeof dialog.showModal !== "function";
      if(!fallback){
        try {dialog.showModal();} catch {fallback = true;}
      }
      if(fallback){
        dialog.setAttribute("open", "");
        dialog.classList.add("is-fallback");
        backdrop.hidden = false;
      }
    }
    refs.infoToggle.focus({preventScroll:true});
    return true;
  }

  function destroy(){
    close();
    zoom?.destroy();
    document.removeEventListener("keydown", onKeyDown);
    currentImage = null;
    dialog?.remove(); backdrop?.remove();
    dialog = null; backdrop = null; refs = null; currentGroup = null;
    destroyed = true;
  }

  return {init, open, destroy};
}
