/* CCTV 방향 선택 단축키. 물리 숫자 키(code)를 쓰며 텍스트 입력에는 개입하지 않는다. */

// 숫자 단축키 개수일 뿐 촬영 방향 개수의 상한이 아니다. 모든 방향은 버튼으로 선택한다.
export const DIRECTION_SHORTCUT_LIMIT = 9;

function attribute(node, name) {
  return typeof node?.getAttribute === "function" ? node.getAttribute(name) : null;
}

function isTextInput(node) {
  const tag = String(node?.tagName ?? node?.nodeName ?? "").toLowerCase();
  if (["input", "textarea", "select"].includes(tag)) return true;
  if (node?.isContentEditable === true) return true;

  const editable = attribute(node, "contenteditable") ?? node?.contentEditable;
  if (typeof editable === "string"
      && ["", "true", "plaintext-only"].includes(editable.toLowerCase())) return true;

  const role = attribute(node, "role") ?? node?.role;
  return typeof role === "string" && role.toLowerCase().split(/\s+/).includes("textbox");
}

function hasTextInput(event) {
  const pending = [event.target];
  if (typeof event.composedPath === "function") {
    const path = event.composedPath();
    if (Array.isArray(path)) pending.push(...path);
  }
  const seen = new Set();
  while (pending.length) {
    const node = pending.pop();
    if (node == null || seen.has(node)) continue;
    seen.add(node);
    if (isTextInput(node)) return true;
    // Text nodes and older/stub events may not expose a complete composedPath.
    // Follow parents and shadow hosts without relying on browser globals.
    pending.push(node.parentElement, node.parentNode, node.host);
  }
  return false;
}

/** Return an existing 0-based direction for Shift+Digit1..9, otherwise null. */
export function directionShortcutIndex(event, directionCount) {
  if (!event || !Number.isInteger(directionCount) || directionCount < 0
      || event.shiftKey !== true || event.ctrlKey || event.altKey || event.metaKey
      || event.repeat || event.isComposing || event.defaultPrevented
      || typeof event.code !== "string" || !/^Digit[1-9]$/.test(event.code)) return null;
  const index = Number(event.code.slice(-1)) - 1;
  if (index >= DIRECTION_SHORTCUT_LIMIT || index >= directionCount || hasTextInput(event)) return null;
  return index;
}

/** onSelect is synchronous. Explicit false or a thrown error leaves the key unconsumed. */
export function handleDirectionShortcut(event, directionCount, onSelect) {
  const index = directionShortcutIndex(event, directionCount);
  if (index === null || typeof onSelect !== "function") return false;
  if (onSelect(index) === false) return false;
  event.preventDefault();
  return true;
}

/** Read the active site's count on each keydown; cleanup removes only this binding. */
export function bindDirectionShortcuts(target, getDirectionCount, onSelect) {
  let active = true;
  const listener = (event) => active
    ? handleDirectionShortcut(event, getDirectionCount(), onSelect) : false;
  target.addEventListener("keydown", listener);
  return () => {
    if (!active) return;
    active = false;
    target.removeEventListener("keydown", listener);
  };
}
