/* 좌측 패널 너비 조절. 패널 오른쪽 가장자리를 잡아 옆으로 끌면 넓어진다(2026-10-28 사용자 요청, DECISIONS §363).

   - 너비는 :root 의 CSS 변수 --panel-w 한 곳에 둔다. #panel 과 오른쪽의 사진창·경로 검토 창 폭
     (`calc(100vw - var(--panel-w) - 40px)`)이 같은 변수를 읽으므로 패널을 넓히면 창도 그만큼 줄어든다.
   - 지도는 패널 아래 전체 화면이라 따로 크기를 바꾸지 않는다. CCTV 위치 보정(visibleMapOffset)은
     #panel 의 실제 사각형을 매번 읽으므로 별도 통지가 필요 없다.
   - 범위는 MIN~MAX 이되 화면 폭의 60% 를 넘지 않는다. 더블클릭은 기본값, ←/→ 는 16px, Home/End 는 양 끝.
   - 마지막 너비는 localStorage 에 남긴다(비밀 값 아님). 저장소가 막혀 있어도 조절은 된다.
   - 820px 이하 좁은 화면은 패널이 위쪽 전체 폭이라 손잡이를 CSS 로 숨긴다(style.css). */

export const PANEL_WIDTH_DEFAULT = 288;
export const PANEL_WIDTH_MIN = 240;
export const PANEL_WIDTH_MAX = 640;
export const PANEL_WIDTH_STEP = 16;
export const PANEL_WIDTH_STORAGE_KEY = "firelane.panelWidth";

/* 숫자가 아니면 기본값, 아니면 MIN~MAX·화면 60% 안으로 자른다. */
export function clampPanelWidth(value, viewportWidth = globalThis.innerWidth) {
  const number = Number(value);
  if (!Number.isFinite(number)) return PANEL_WIDTH_DEFAULT;
  const viewport = Number.isFinite(viewportWidth) && viewportWidth > 0 ? Math.floor(viewportWidth * 0.6) : PANEL_WIDTH_MAX;
  const max = Math.max(PANEL_WIDTH_MIN, Math.min(PANEL_WIDTH_MAX, viewport));
  return Math.min(max, Math.max(PANEL_WIDTH_MIN, Math.round(number)));
}

export function initPanelResize({
  panel = document.getElementById("panel"),
  root = document.documentElement,
  storage = () => globalThis.localStorage,
  viewportWidth = () => globalThis.innerWidth,
  view = globalThis.window ?? globalThis,
} = {}) {
  if (!panel || !root) return null;
  const existing = panel.parentElement?.querySelector?.(".panel-resizer");
  if (existing) return null;

  const read = () => { try { return storage()?.getItem(PANEL_WIDTH_STORAGE_KEY) ?? null; } catch { return null; } };
  const write = value => { try { storage()?.setItem(PANEL_WIDTH_STORAGE_KEY, String(value)); } catch { /* 저장 실패는 조절을 막지 않는다 */ } };

  const handle = document.createElement("div");
  handle.className = "panel-resizer";
  handle.setAttribute("role", "separator");
  handle.setAttribute("aria-orientation", "vertical");
  handle.setAttribute("aria-label", "패널 너비 조절");
  handle.setAttribute("aria-valuemin", String(PANEL_WIDTH_MIN));
  handle.setAttribute("aria-valuemax", String(PANEL_WIDTH_MAX));
  handle.title = "끌어서 패널 너비 조절 · 더블클릭으로 기본값";
  handle.tabIndex = 0;
  panel.insertAdjacentElement("afterend", handle);

  let width = PANEL_WIDTH_DEFAULT;
  function apply(next, { persist = false } = {}) {
    width = clampPanelWidth(next, viewportWidth());
    root.style.setProperty("--panel-w", `${width}px`);
    handle.setAttribute("aria-valuenow", String(width));
    if (persist) write(width);
    return width;
  }

  let drag = null;
  const stopDrag = () => {
    if (!drag) return;
    drag = null;
    handle.classList.remove("dragging");
    document.body?.classList.remove("panel-resizing");
    apply(width, { persist: true });
  };
  const onPointerDown = event => {
    if (event.button !== undefined && event.button !== 0) return;
    drag = { startX: event.clientX, startWidth: width };
    handle.classList.add("dragging");
    document.body?.classList.add("panel-resizing");
    if (event.pointerId !== undefined) handle.setPointerCapture?.(event.pointerId);
    event.preventDefault?.();
  };
  const onPointerMove = event => {
    if (!drag) return;
    apply(drag.startWidth + (event.clientX - drag.startX));
  };
  const onDblClick = () => { apply(PANEL_WIDTH_DEFAULT, { persist: true }); };
  const onKeyDown = event => {
    const steps = { ArrowRight: width + PANEL_WIDTH_STEP, ArrowLeft: width - PANEL_WIDTH_STEP, Home: PANEL_WIDTH_MIN, End: PANEL_WIDTH_MAX };
    if (!(event.key in steps)) return;
    event.preventDefault?.();
    apply(steps[event.key], { persist: true });
  };
  const onViewportResize = () => { apply(width); };

  handle.addEventListener("pointerdown", onPointerDown);
  handle.addEventListener("pointermove", onPointerMove);
  handle.addEventListener("pointerup", stopDrag);
  handle.addEventListener("pointercancel", stopDrag);
  handle.addEventListener("lostpointercapture", stopDrag);
  handle.addEventListener("dblclick", onDblClick);
  handle.addEventListener("keydown", onKeyDown);
  view?.addEventListener?.("resize", onViewportResize);

  apply(read() ?? PANEL_WIDTH_DEFAULT);

  return {
    handle,
    get width() { return width; },
    set(value) { return apply(value, { persist: true }); },
    reset() { return apply(PANEL_WIDTH_DEFAULT, { persist: true }); },
    destroy() {
      stopDrag();
      view?.removeEventListener?.("resize", onViewportResize);
      handle.remove();
      root.style.removeProperty("--panel-w");
    },
  };
}
