/* 오른쪽 아래에 고정된 미리보기 카드의 크기 조절. 화면 비율·실제 카메라 값은 바꾸지 않는다. */

export function bindPreviewResize({ card, handles, getBounds, onRender, defaultWidth = 480, aspectRatio = 16 / 9 }) {
  if (typeof getBounds !== "function" || typeof onRender !== "function"
      || !Number.isFinite(defaultWidth) || defaultWidth <= 0
      || !Number.isFinite(aspectRatio) || aspectRatio <= 0
      || !Array.isArray(handles) || handles.some(({ element, axis }) => !element
        || !["x", "y", "both"].includes(axis))) {
    throw new TypeError("미리보기 크기 조절 설정이 잘못됐습니다.");
  }
  let active = true, drag = null;
  const undo = [];
  const consume = (event) => { event.preventDefault(); event.stopPropagation(); };
  const displayedWidth = () => card.getBoundingClientRect().width;

  function setWidth(width) {
    const { min, max } = getBounds();
    if (!Number.isFinite(width) || !Number.isFinite(min) || !Number.isFinite(max)
        || min < 0 || max <= 0 || min > max) throw new TypeError("미리보기 너비 범위가 잘못됐습니다.");
    const next = Math.min(max, Math.max(min, width));
    card.style.setProperty("--preview-width", `${next}px`);
    onRender();
  }

  function release(element, pointerId) {
    try {
      if (element.hasPointerCapture?.(pointerId)) element.releasePointerCapture(pointerId);
    } catch { /* 취소·문서 이동으로 이미 사라진 캡처 때문에 정리가 중단되지 않게 한다. */ }
  }

  function finish(restore = false) {
    if (!drag) return;
    const previous = drag;
    drag = null; // release가 lostpointercapture를 발생시켜도 한 번만 종료한다.
    card.classList.remove("is-resizing");
    try {
      if (restore) setWidth(previous.width);
    } finally {
      release(previous.element, previous.pointerId);
    }
  }

  function keydown(event) {
    if (!active || event.defaultPrevented || event.isComposing) return;
    if (event.key === "Escape" && drag) {
      consume(event);
      finish(true);
      return;
    }
    if (drag || event.ctrlKey || event.altKey || event.metaKey) return;
    const reset = event.key === "Enter" || event.key === "Home";
    const increase = event.key === "ArrowLeft" || event.key === "ArrowUp";
    const decrease = event.key === "ArrowRight" || event.key === "ArrowDown";
    if (!reset && !increase && !decrease) return;
    consume(event);
    setWidth(reset ? defaultWidth : displayedWidth() + (increase ? 1 : -1) * (event.shiftKey ? 64 : 16));
  }

  function listen(element, name, handler) {
    undo.push(() => element.removeEventListener(name, handler));
    element.addEventListener(name, handler);
  }

  function cleanup() {
    if (!active) return;
    active = false;
    const errors = [];
    try { finish(); } catch (error) { errors.push(error); }
    for (const remove of undo.splice(0).reverse()) {
      try { remove(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "미리보기 크기 조절 연결 정리에 실패했습니다.");
  }

  try {
    for (const { element, axis } of handles) {
      listen(element, "pointerdown", (event) => {
        if (!active || drag || event.isPrimary === false || event.button !== 0
            || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;
        consume(event);
        const width = displayedWidth();
        if (!Number.isFinite(width) || width <= 0) return;
        try {
          element.setPointerCapture(event.pointerId);
          if (!element.hasPointerCapture(event.pointerId)) return;
        } catch { return; }
        drag = { element, axis, pointerId: event.pointerId, x: event.clientX, y: event.clientY, width };
        card.classList.add("is-resizing");
        element.focus?.({ preventScroll: true });
      });
      listen(element, "pointermove", (event) => {
        if (!active || drag?.element !== element || drag.pointerId !== event.pointerId) return;
        consume(event);
        if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;
        const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
        const change = drag.axis === "x" ? -dx : drag.axis === "y" ? -dy * aspectRatio
          : (-dx - dy / aspectRatio) / (1 + 1 / aspectRatio ** 2);
        try {
          setWidth(drag.width + change);
        } catch (error) {
          finish();
          throw error;
        }
      });
      const end = (event) => {
        if (!active || drag?.element !== element || drag.pointerId !== event.pointerId) return;
        consume(event);
        finish();
      };
      for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) listen(element, name, end);
      listen(element, "keydown", keydown);
      listen(element, "dblclick", (event) => {
        if (!active || event.button !== 0) return;
        consume(event);
        finish();
        setWidth(defaultWidth);
      });
    }
    // 캡처 중에도 다른 요소에 포커스가 있을 수 있다. 문서에는 Escape만 연결한다.
    const owner = card.ownerDocument;
    const escapeTarget = typeof owner?.addEventListener === "function" ? owner : owner?.defaultView;
    if (escapeTarget) listen(escapeTarget, "keydown", (event) => {
      if (event.key === "Escape" && drag) keydown(event);
    });
  } catch (error) {
    try { cleanup(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "미리보기 크기 조절 연결과 정리에 실패했습니다.");
    }
    throw error;
  }
  return cleanup;
}
