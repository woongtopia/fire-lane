import test from "node:test";
import assert from "node:assert/strict";
import { bindPreviewResize } from "./preview-resize.js";

// Small DOM fixtures with pointer capture routing; no browser globals or timers.
function eventTarget() {
  const listeners = new Map();
  return {
    added: [], removed: [],
    addEventListener(type, listener, options) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
      this.added.push({ type, listener, options });
    },
    removeEventListener(type, listener, options) {
      listeners.get(type)?.delete(listener);
      this.removed.push({ type, listener, options });
    },
    emit(type, overrides = {}) {
      const event = {
        type, target: this, currentTarget: this,
        pointerId: 7, pointerType: "mouse", isPrimary: true,
        button: 0, buttons: 1, clientX: 200, clientY: 100,
        key: "", code: "", shiftKey: false, altKey: false,
        ctrlKey: false, metaKey: false, isComposing: false,
        repeat: false, defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; },
        ...overrides,
      };
      for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
      return event;
    },
    count(type) { return listeners.get(type)?.size ?? 0; },
    total() { return [...listeners.values()].reduce((sum, entries) => sum + entries.size, 0); },
  };
}

function fixture({ width = 480, visibleMax = Infinity, bounds = { min: 320, max: 1000 },
  aspectRatio, defaultWidth, captureFails = false } = {}) {
  const ownerDocument = eventTarget();
  const classes = new Set(), styles = new Map([["--preview-width", `${width}px`]]);
  const captures = new Map();
  let currentBounds = { ...bounds }, availableWidth = visibleMax, renderCount = 0;
  const card = {
    ownerDocument,
    style: {
      setProperty(name, value) { styles.set(name, value); },
      getPropertyValue(name) { return styles.get(name) ?? ""; },
    },
    classList: {
      add(name) { classes.add(name); }, remove(name) { classes.delete(name); },
      contains(name) { return classes.has(name); },
      toggle(name, force) {
        const present = force ?? !classes.has(name);
        if (present) classes.add(name); else classes.delete(name);
        return present;
      },
    },
    getBoundingClientRect() {
      const actual = Math.min(Number.parseFloat(styles.get("--preview-width")), availableWidth);
      return { width: actual, height: actual / (aspectRatio ?? (16 / 9)),
        left: 1000 - actual, right: 1000, top: 50, bottom: 500 };
    },
  };
  const handles = ["x", "y", "both"].map((axis) => {
    const element = eventTarget();
    const attributes = new Map();
    Object.assign(element, {
      ownerDocument, tagName: axis === "both" ? "BUTTON" : "DIV",
      captured: [], released: [],
      setAttribute(name, value) { attributes.set(name, String(value)); },
      getAttribute(name) { return attributes.get(name) ?? null; },
      focus() { ownerDocument.activeElement = this; },
      setPointerCapture(pointerId) {
        if (captureFails) throw new Error("pointer is no longer active");
        captures.set(pointerId, this);
        this.captured.push(pointerId);
      },
      hasPointerCapture(pointerId) { return captures.get(pointerId) === this; },
      releasePointerCapture(pointerId) {
        if (!this.hasPointerCapture(pointerId)) return;
        captures.delete(pointerId);
        this.released.push(pointerId);
        this.emit("lostpointercapture", { pointerId });
      },
    });
    return { axis, element };
  });
  const options = {
    card, handles, getBounds: () => ({ ...currentBounds }),
    onRender: () => { renderCount += 1; },
    ...(aspectRatio === undefined ? {} : { aspectRatio }),
    ...(defaultWidth === undefined ? {} : { defaultWidth }),
  };
  const byAxis = Object.fromEntries(handles.map(({ axis, element }) => [axis, element]));
  return {
    options, card, ownerDocument, handles, ...byAxis,
    width: () => Number.parseFloat(styles.get("--preview-width")),
    renders: () => renderCount,
    resizing: () => classes.has("is-resizing"),
    setBounds(value) { currentBounds = { ...value }; },
    setVisibleMax(value) { availableWidth = value; },
    outside(type, overrides = {}) {
      const pointerId = overrides.pointerId ?? 7;
      const handle = captures.get(pointerId);
      return handle?.emit(type, { target: { tagName: "CANVAS" }, ...overrides });
    },
    loseCapture(handle, pointerId = 7) {
      captures.delete(pointerId);
      return handle.emit("lostpointercapture", { pointerId });
    },
  };
}

const closeTo = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6,
  `expected ${actual} to be close to ${expected}`);

test("left edge expands leftward and shrinks rightward, ignoring vertical movement", () => {
  const f = fixture(), cleanup = bindPreviewResize(f.options);
  f.x.emit("pointerdown");
  assert.equal(f.resizing(), true);
  assert.deepEqual(f.x.captured, [7]);
  f.x.emit("pointermove", { clientX: 120, clientY: 250 });
  assert.equal(f.width(), 560);
  f.x.emit("pointermove", { clientX: 240, clientY: -100 });
  assert.equal(f.width(), 440);
  assert.ok(f.renders() >= 2);
  cleanup();
});

test("top edge converts vertical movement to width at the 16:9 aspect ratio", () => {
  const f = fixture(), cleanup = bindPreviewResize(f.options);
  f.y.emit("pointerdown");
  f.y.emit("pointermove", { clientX: -500, clientY: 55 });
  closeTo(f.width(), 560);
  f.y.emit("pointermove", { clientX: 900, clientY: 145 });
  closeTo(f.width(), 400);
  cleanup();
});

test("corner projects onto a proportional resize and ignores perpendicular movement", () => {
  const f = fixture({ width: 400, aspectRatio: 2 }), cleanup = bindPreviewResize(f.options);
  f.both.emit("pointerdown");
  f.both.emit("pointermove", { clientX: 120, clientY: 60 });
  closeTo(f.width(), 480);
  // (+20, -40) is perpendicular to the 2:1 resize direction.
  f.both.emit("pointermove", { clientX: 220, clientY: 60 });
  closeTo(f.width(), 400);
  cleanup();
});

test("secondary buttons and non-primary pointers never begin a resize", () => {
  const f = fixture(), cleanup = bindPreviewResize(f.options);
  for (const overrides of [{ button: 1 }, { button: 2 }, { isPrimary: false }]) {
    f.x.emit("pointerdown", overrides);
    f.x.emit("pointermove", { clientX: 100 });
    assert.equal(f.width(), 480);
    assert.equal(f.resizing(), false);
  }
  assert.deepEqual(f.x.captured, []);
  cleanup();
});

test("another pointer cannot move or finish the captured pointer's drag", () => {
  const f = fixture(), cleanup = bindPreviewResize(f.options);
  f.x.emit("pointerdown");
  f.y.emit("pointerdown", { pointerId: 8 });
  f.x.emit("pointermove", { pointerId: 8, clientX: 50 });
  f.x.emit("pointerup", { pointerId: 8 });
  f.x.emit("pointercancel", { pointerId: 8 });
  f.x.emit("lostpointercapture", { pointerId: 8 });
  assert.equal(f.width(), 480);
  assert.equal(f.resizing(), true);
  assert.equal(f.x.hasPointerCapture(7), true);
  f.x.emit("pointermove", { clientX: 160 });
  assert.equal(f.width(), 520);
  cleanup();
});

test("capture delivers outside movement and pointerup releases without reverting width", () => {
  const f = fixture(), cleanup = bindPreviewResize(f.options);
  f.x.emit("pointerdown");
  f.outside("pointermove", { clientX: 80, clientY: -400 });
  assert.equal(f.width(), 600);
  f.outside("pointerup", { clientX: 80 });
  assert.equal(f.resizing(), false);
  assert.deepEqual(f.x.released, [7]);
  f.x.emit("pointermove", { clientX: 0 });
  assert.equal(f.width(), 600);
  cleanup();
  assert.deepEqual(f.x.released, [7]);
});

test("pointercancel ends the drag and keeps the last applied width", () => {
  const f = fixture(), cleanup = bindPreviewResize(f.options);
  f.x.emit("pointerdown");
  f.x.emit("pointermove", { clientX: 140 });
  f.x.emit("pointercancel");
  assert.equal(f.width(), 540);
  assert.equal(f.resizing(), false);
  assert.equal(f.x.hasPointerCapture(7), false);
  f.x.emit("pointermove", { clientX: 0 });
  assert.equal(f.width(), 540);
  cleanup();
});

test("lost capture ends the drag without releasing a capture it no longer owns", () => {
  const f = fixture(), cleanup = bindPreviewResize(f.options);
  f.x.emit("pointerdown");
  f.x.emit("pointermove", { clientX: 140 });
  f.loseCapture(f.x);
  assert.equal(f.width(), 540);
  assert.equal(f.resizing(), false);
  assert.deepEqual(f.x.released, []);
  f.x.emit("pointermove", { clientX: 0 });
  assert.equal(f.width(), 540);
  cleanup();
});

test("Escape on the owning document restores the drag's starting visible width", () => {
  const f = fixture({ width: 700, visibleMax: 450 }), cleanup = bindPreviewResize(f.options);
  f.x.emit("pointerdown");
  f.x.emit("pointermove", { clientX: 160 });
  assert.equal(f.width(), 490);
  f.ownerDocument.emit("keydown", { key: "Escape", target: { tagName: "DIV" } });
  assert.equal(f.width(), 450);
  assert.equal(f.resizing(), false);
  assert.equal(f.x.hasPointerCapture(7), false);
  f.x.emit("pointermove", { clientX: 0 });
  assert.equal(f.width(), 450);
  cleanup();
});

test("each drag starts at displayed width, including a card visually constrained below 320px", () => {
  const f = fixture({ width: 700, visibleMax: 280, bounds: { min: 180, max: 600 } });
  const cleanup = bindPreviewResize(f.options);
  f.x.emit("pointerdown");
  f.x.emit("pointermove", { clientX: 180 });
  assert.equal(f.width(), 300);
  f.x.emit("pointerup");
  f.setVisibleMax(250);
  f.x.emit("pointerdown");
  f.x.emit("pointermove", { clientX: 190 });
  assert.equal(f.width(), 260);
  cleanup();
});

test("bounds are read during drag and support narrow windows with a maximum below 320px", () => {
  const f = fixture(), cleanup = bindPreviewResize(f.options);
  f.x.emit("pointerdown");
  f.x.emit("pointermove", { clientX: -600 });
  assert.equal(f.width(), 1000);
  f.setBounds({ min: 320, max: 560 });
  f.x.emit("pointermove", { clientX: -600 });
  assert.equal(f.width(), 560);
  f.setBounds({ min: 180, max: 280 });
  f.x.emit("pointermove", { clientX: -600 });
  assert.equal(f.width(), 280);
  f.x.emit("pointermove", { clientX: 2000 });
  assert.equal(f.width(), 180);
  cleanup();
});

test("arrow keys change width by 16px or Shift+64px and respect current bounds", () => {
  const f = fixture(), cleanup = bindPreviewResize(f.options);
  f.both.emit("keydown", { key: "ArrowLeft" });
  assert.equal(f.width(), 496);
  f.both.emit("keydown", { key: "ArrowUp" });
  assert.equal(f.width(), 512);
  f.both.emit("keydown", { key: "ArrowRight" });
  assert.equal(f.width(), 496);
  f.both.emit("keydown", { key: "ArrowDown", shiftKey: true });
  assert.equal(f.width(), 432);
  f.both.emit("keydown", { key: "ArrowLeft", shiftKey: true });
  assert.equal(f.width(), 496);
  f.setBounds({ min: 320, max: 500 });
  f.both.emit("keydown", { key: "ArrowUp", shiftKey: true });
  assert.equal(f.width(), 500);
  f.both.emit("keydown", { key: "A" });
  assert.equal(f.width(), 500);
  assert.equal(f.resizing(), false);
  cleanup();
});

test("double click, Enter and Home restore default width, clamped to the available space", () => {
  const f = fixture({ width: 640 }), cleanup = bindPreviewResize(f.options);
  f.both.emit("dblclick");
  assert.equal(f.width(), 480);
  f.both.emit("keydown", { key: "ArrowLeft" });
  f.both.emit("keydown", { key: "Enter" });
  assert.equal(f.width(), 480);
  f.both.emit("keydown", { key: "ArrowRight" });
  f.both.emit("keydown", { key: "Home" });
  assert.equal(f.width(), 480);
  f.setBounds({ min: 180, max: 280 });
  f.both.emit("dblclick");
  assert.equal(f.width(), 280);
  cleanup();
  const custom = fixture({ width: 480, defaultWidth: 600 });
  const customCleanup = bindPreviewResize(custom.options);
  custom.both.emit("keydown", { key: "Home" });
  assert.equal(custom.width(), 600);
  customCleanup();
});

test("a capture failure cannot leave the card stuck in resizing mode", () => {
  const f = fixture({ captureFails: true }), cleanup = bindPreviewResize(f.options);
  f.x.emit("pointerdown");
  f.x.emit("pointermove", { clientX: 0 });
  assert.equal(f.resizing(), false);
  assert.equal(f.width(), 480);
  assert.deepEqual(f.x.captured, []);
  cleanup();
});

test("cleanup during a drag is idempotent, keeps applied width, and preserves other listeners", () => {
  const f = fixture();
  let otherMoves = 0, otherKeys = 0;
  f.x.addEventListener("pointermove", () => { otherMoves += 1; });
  f.ownerDocument.addEventListener("keydown", () => { otherKeys += 1; });
  const cleanup = bindPreviewResize(f.options);
  f.x.emit("pointerdown");
  f.x.emit("pointermove", { clientX: 140 });
  cleanup();
  cleanup();
  assert.equal(f.resizing(), false);
  assert.equal(f.width(), 540);
  assert.deepEqual(f.x.released, [7]);
  assert.equal(f.x.total(), 1);
  assert.equal(f.y.total(), 0);
  assert.equal(f.both.total(), 0);
  assert.equal(f.ownerDocument.total(), 1);
  const renders = f.renders();
  f.x.emit("pointerdown");
  f.x.emit("pointermove", { clientX: 0 });
  f.both.emit("keydown", { key: "Home" });
  f.both.emit("dblclick");
  f.ownerDocument.emit("keydown", { key: "Escape" });
  assert.equal(f.width(), 540);
  assert.equal(f.renders(), renders);
  assert.equal(otherMoves, 2);
  assert.equal(otherKeys, 1);
});
