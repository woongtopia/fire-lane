/* 좌측 패널 접기. 패널 오른쪽 가장자리의 둥근 탭을 누르면 패널이 왼쪽으로 밀려 들어가고
   다시 누르면 돌아온다(2026-10-28 사용자 요청, DECISIONS §364).

   - 상태는 <html> 의 class `panel-collapsed` 한 곳에 둔다. 패널을 가리는 transform·숨김,
     탭 위치, 오른쪽 사진창·경로 검토 창의 폭은 모두 CSS(style.css)가 이 class 와
     `--panel-space`(접히면 0, 아니면 --panel-w)로 처리하므로 여기서는 class 만 바꾼다.
   - 너비 조절(panel-resize.js)의 `--panel-w` 는 건드리지 않는다. 접힌 상태에서도 저장된
     너비는 그대로라 펼치면 같은 너비로 돌아온다.
   - 지도는 패널 아래 전체 화면이라 크기를 바꾸지 않는다. 경로 맞춤 여백·CCTV 위치 보정은
     #panel 의 실제 사각형을 매번 읽으므로 접힌 뒤에는 자연히 화면 가장자리만 피한다.
   - 마지막 상태는 localStorage 에 남긴다(비밀 값 아님). 저장소가 막혀 있어도 접기는 된다.
   - 820px 이하 좁은 화면은 패널이 위쪽 전체 폭이라 탭을 CSS 로 숨긴다(style.css). */

export const PANEL_COLLAPSED_STORAGE_KEY = "firelane.panelCollapsed";
export const PANEL_COLLAPSED_CLASS = "panel-collapsed";

const LABELS = { collapse: "패널 접기", expand: "패널 펼치기" };

export function initPanelCollapse({
  panel = document.getElementById("panel"),
  root = document.documentElement,
  storage = () => globalThis.localStorage,
  onChange = null,
} = {}) {
  if (!panel || !root) return null;
  if (panel.parentElement?.querySelector?.(".panel-collapse-toggle")) return null;

  const read = () => { try { return storage()?.getItem(PANEL_COLLAPSED_STORAGE_KEY) ?? null; } catch { return null; } };
  const write = value => { try { storage()?.setItem(PANEL_COLLAPSED_STORAGE_KEY, value ? "1" : "0"); } catch { /* 저장 실패는 접기를 막지 않는다 */ } };

  const button = document.createElement("button");
  button.type = "button";
  button.className = "panel-collapse-toggle";
  if (panel.id) button.setAttribute("aria-controls", panel.id);
  button.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M14.5 6l-6 6 6 6"/></svg>';
  // 너비 손잡이(panel-resizer)가 있으면 그 뒤에, 없으면 패널 바로 뒤에 둔다.
  const resizer = panel.parentElement?.querySelector?.(".panel-resizer");
  (resizer ?? panel).insertAdjacentElement("afterend", button);

  let collapsed = false;
  function apply(next, { persist = false } = {}) {
    collapsed = Boolean(next);
    root.classList.toggle(PANEL_COLLAPSED_CLASS, collapsed);
    const label = collapsed ? LABELS.expand : LABELS.collapse;
    button.setAttribute("aria-expanded", String(!collapsed));
    button.setAttribute("aria-label", label);
    button.title = label;
    if (persist) write(collapsed);
    onChange?.(collapsed);
    return collapsed;
  }

  const onClick = () => { apply(!collapsed, { persist: true }); };
  button.addEventListener("click", onClick);

  apply(read() === "1");

  return {
    button,
    get collapsed() { return collapsed; },
    set(value) { return apply(value, { persist: true }); },
    toggle() { return apply(!collapsed, { persist: true }); },
    destroy() {
      button.removeEventListener("click", onClick);
      button.remove();
      root.classList.remove(PANEL_COLLAPSED_CLASS);
    },
  };
}
