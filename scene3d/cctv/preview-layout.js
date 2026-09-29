/* 카드 내부 스크롤·접힘·크기 변화를 같은 Three.js 화면의 다시 그리기에 연결한다. */

export function bindPreviewLayout({
  scrollElement,
  resizeElements = [],
  toggleElements = [],
  onRender,
  ResizeObserverClass = globalThis.ResizeObserver,
}) {
  if (typeof onRender !== "function") throw new TypeError("미리보기 다시 그리기 함수가 필요합니다.");
  let active = true;
  const undo = [];
  const render = () => { if (active) onRender(); };

  function cleanup() {
    if (!active) return;
    active = false;
    const errors = [];
    for (const remove of undo.splice(0).reverse()) {
      try { remove(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "미리보기 레이아웃 연결 정리에 실패했습니다.");
  }

  function listen(element, type, options) {
    // Record removal first so a partially successful registration can be cleaned.
    undo.push(() => element.removeEventListener(type, render, options));
    element.addEventListener(type, render, options);
  }

  try {
    listen(scrollElement, "scroll", { passive: true });
    for (const element of toggleElements) listen(element, "toggle");
    const observer = new ResizeObserverClass(render);
    undo.push(() => observer.disconnect());
    for (const element of resizeElements) observer.observe(element);
  } catch (error) {
    try { cleanup(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "미리보기 레이아웃 연결과 정리에 실패했습니다.");
    }
    throw error;
  }
  return cleanup;
}
