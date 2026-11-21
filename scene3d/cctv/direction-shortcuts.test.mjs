// Browser-independent keyboard fixtures; no HTMLElement or document globals.
import test from "node:test";
import assert from "node:assert/strict";
import { bindDirectionShortcuts, directionShortcutIndex, handleDirectionShortcut } from "./direction-shortcuts.js";

function node(tagName = "DIV", attributes = {}, extra = {}) {
  return {
    tagName,
    getAttribute(name) { return attributes[name] ?? null; },
    ...extra,
  };
}

function keyEvent(overrides = {}) {
  return {
    code: "Digit1", key: "!", shiftKey: true,
    ctrlKey: false, altKey: false, metaKey: false,
    repeat: false, isComposing: false, defaultPrevented: false,
    target: node(), prevented: 0,
    preventDefault() { this.prevented += 1; this.defaultPrevented = true; },
    ...overrides,
  };
}

test("Shift+physical Digit1..9 selects existing directions without reading localized key", () => {
  for (let index = 0; index < 9; index += 1) {
    const event = keyEvent({ code: `Digit${index + 1}` });
    Object.defineProperty(event, "key", { get() { throw new Error("key must not be read"); } });
    assert.equal(directionShortcutIndex(event, 12), index);
    assert.equal(event.prevented, 0);
  }
  assert.equal(directionShortcutIndex(keyEvent({ code: "Digit2", key: "ㅂ" }), 4), 1);
  assert.equal(directionShortcutIndex(keyEvent({ code: "KeyQ", key: "1" }), 4), null);
});

test("number shortcuts do not treat direction counts above nine as invalid", () => {
  for (const code of ["Digit0", "Numpad1", "KeyA", "digit1", "Digit11", "", null]) {
    assert.equal(directionShortcutIndex(keyEvent({ code }), 10), null, String(code));
  }
  assert.equal(directionShortcutIndex(keyEvent({ code: "Digit4" }), 10), 3);
  assert.equal(directionShortcutIndex(keyEvent({ code: "Digit5" }), 10), 4);
  assert.equal(directionShortcutIndex(keyEvent({ code: "Digit9" }), 12), 8);
  assert.equal(directionShortcutIndex(keyEvent({ code: "Digit6" }), 5), null);
});

test("Shift is required and modifier combinations, repeats, IME or consumed events are ignored", () => {
  assert.equal(directionShortcutIndex(keyEvent({ shiftKey: false }), 4), null);
  for (const flag of ["ctrlKey", "altKey", "metaKey", "repeat", "isComposing", "defaultPrevented"]) {
    assert.equal(directionShortcutIndex(keyEvent({ [flag]: true }), 4), null, flag);
  }
  assert.equal(directionShortcutIndex(keyEvent({ code: "Digit1", key: "Process", isComposing: true }), 4), null);
});

test("an unavailable direction or invalid count never becomes a selection", () => {
  for (const count of [0, -1, 1.5, "4", null, undefined, NaN, Infinity]) {
    assert.equal(directionShortcutIndex(keyEvent(), count), null, String(count));
  }
  assert.equal(directionShortcutIndex(keyEvent({ code: "Digit2" }), 1), null);
  assert.equal(directionShortcutIndex(keyEvent({ code: "Digit4" }), 3), null);
  assert.equal(directionShortcutIndex(keyEvent({ code: "Digit3" }), 3), 2);
  assert.equal(directionShortcutIndex(null, 4), null);
});

test("native form fields are excluded, including descendants and mixed-case tag names", () => {
  for (const tag of ["INPUT", "textarea", "Select"]) {
    assert.equal(directionShortcutIndex(keyEvent({ target: node(tag) }), 4), null, tag);
    const parent = node(tag);
    assert.equal(directionShortcutIndex(keyEvent({ target: node("SPAN", {}, { parentElement: parent }) }), 4), null);
  }
});

test("contenteditable targets and parents, inherited editability and textbox roles are excluded", () => {
  const inputs = [
    node("DIV", { contenteditable: "" }),
    node("DIV", { contenteditable: "true" }),
    node("DIV", { contenteditable: "plaintext-only" }),
    node("DIV", {}, { isContentEditable: true }),
    node("DIV", {}, { contentEditable: "true" }),
    node("DIV", { role: "textbox" }),
    node("DIV", { role: " custom textbox " }),
    node("DIV", {}, { role: "textbox" }),
  ];
  for (const input of inputs) {
    assert.equal(directionShortcutIndex(keyEvent({ target: input }), 4), null);
    const text = { nodeName: "#text", parentNode: node("SPAN", {}, { parentElement: input }) };
    assert.equal(directionShortcutIndex(keyEvent({ target: text }), 4), null);
  }
  assert.equal(directionShortcutIndex(keyEvent({ target: node("DIV", { contenteditable: "false", role: "button" }) }), 4), 0);
});

test("composedPath protects editable shadow descendants even when target is a noneditable host", () => {
  const host = node("CUSTOM-EDITOR");
  const input = node("TEXTAREA");
  const event = keyEvent({ target: host, composedPath() { return [input, host, {}, null]; } });
  assert.equal(directionShortcutIndex(event, 4), null);
  const shadowRoot = { host: node("DIV", { contenteditable: "true" }) };
  const target = node("SPAN", {}, { parentNode: shadowRoot });
  assert.equal(directionShortcutIndex(keyEvent({ target }), 4), null);
});

test("ordinary elements, document stubs and cyclic stub parent links do not block or loop", () => {
  const target = node("BUTTON");
  target.parentNode = target;
  assert.equal(directionShortcutIndex(keyEvent({ target, composedPath() { return [target, {}, null]; } }), 4), 0);
  assert.equal(directionShortcutIndex(keyEvent({ target: null }), 4), 0);
});

test("successful selection receives the index before the key default is prevented", () => {
  const event = keyEvent({ code: "Digit3" });
  const selected = [];
  assert.equal(handleDirectionShortcut(event, 3, (index) => {
    assert.equal(event.defaultPrevented, false);
    selected.push(index);
  }), true);
  assert.deepEqual(selected, [2]);
  assert.equal(event.prevented, 1);
  assert.equal(event.defaultPrevented, true);
});

test("explicit failed selection, thrown errors or absent callbacks do not consume the key", () => {
  const declined = keyEvent();
  let calls = 0;
  assert.equal(handleDirectionShortcut(declined, 1, () => { calls += 1; return false; }), false);
  assert.equal(calls, 1);
  assert.equal(declined.prevented, 0);
  const thrown = keyEvent();
  assert.throws(() => handleDirectionShortcut(thrown, 1, () => { throw new Error("selection failed"); }), /selection failed/);
  assert.equal(thrown.prevented, 0);
  assert.equal(handleDirectionShortcut(keyEvent(), 1, null), false);
});

test("ignored events never invoke selection or call preventDefault", () => {
  const events = [
    keyEvent({ target: node("INPUT") }),
    keyEvent({ isComposing: true }),
    keyEvent({ repeat: true }),
    keyEvent({ ctrlKey: true }),
    keyEvent({ code: "Digit4" }),
    keyEvent({ defaultPrevented: true }),
  ];
  for (const event of events) {
    assert.equal(handleDirectionShortcut(event, 3, () => assert.fail("selection must not run")), false);
    assert.equal(event.prevented, 0);
  }
});

function fakeEventTarget() {
  const listeners = new Map();
  const removals = [];
  return {
    removals,
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
    },
    removeEventListener(type, listener) {
      removals.push({ type, listener });
      listeners.get(type)?.delete(listener);
    },
    dispatch(type, event) {
      for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
    },
    listenerCount(type) { return listeners.get(type)?.size ?? 0; },
  };
}

test("bound keydown reads the current site's count after switches and leaves invalid events alone", () => {
  const target = fakeEventTarget();
  const counts = { "site-a": 6, "site-b": 1 };
  let siteId = "site-a";
  const selections = [];
  const cleanup = bindDirectionShortcuts(target, () => counts[siteId], (index) => selections.push([siteId, index]));
  const first = keyEvent({ code: "Digit6" });
  target.dispatch("keydown", first);
  assert.equal(first.prevented, 1);
  siteId = "site-b";
  const unavailable = keyEvent({ code: "Digit6" });
  target.dispatch("keydown", unavailable);
  assert.equal(unavailable.prevented, 0);
  const second = keyEvent();
  target.dispatch("keydown", second);
  assert.equal(second.prevented, 1);
  assert.deepEqual(selections, [["site-a", 5], ["site-b", 0]]);
  for (const event of [keyEvent({ code: "KeyQ" }), keyEvent({ isComposing: true }), keyEvent({ target: node("INPUT") })]) {
    target.dispatch("keydown", event);
    assert.equal(event.prevented, 0);
  }
  siteId = "missing";
  const invalidCount = keyEvent();
  target.dispatch("keydown", invalidCount);
  assert.equal(invalidCount.prevented, 0);
  target.dispatch("keyup", keyEvent());
  assert.equal(selections.length, 2);
  cleanup();
});

test("cleanup is idempotent, stops callbacks and count reads, and preserves unrelated listeners", () => {
  const target = fakeEventTarget();
  let unrelatedCalls = 0, countReads = 0, selected = 0;
  target.addEventListener("keydown", () => { unrelatedCalls += 1; });
  const cleanup = bindDirectionShortcuts(target,
    () => { countReads += 1; return 2; },
    () => { selected += 1; });
  assert.equal(target.listenerCount("keydown"), 2);
  target.dispatch("keydown", keyEvent());
  assert.equal(selected, 1);
  assert.equal(countReads, 1);
  cleanup();
  cleanup();
  assert.equal(target.removals.length, 1);
  assert.equal(target.removals[0].type, "keydown");
  assert.equal(target.listenerCount("keydown"), 1);
  const event = keyEvent();
  target.dispatch("keydown", event);
  assert.equal(event.prevented, 0);
  assert.equal(selected, 1);
  assert.equal(countReads, 1);
  assert.equal(unrelatedCalls, 2);
  // A previously captured listener reference also cannot revive disposed state.
  target.removals[0].listener(keyEvent());
  assert.equal(selected, 1);
  assert.equal(countReads, 1);
});
