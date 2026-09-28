// 실제 renderCctvPreview 함수를 호출해 공유 렌더러의 상태와 CSS 픽셀 좌표를 검사한다.
import test from "node:test";
import assert from "node:assert/strict";
import { renderCctvPreview } from "./display.js";

class Vector4 {
  constructor(x = 0, y = 0, z = 0, w = 0) { this.set(x, y, z, w); }
  set(x, y, z, w) { Object.assign(this, { x, y, z, w }); return this; }
  copy(value) { return this.set(value.x, value.y, value.z, value.w); }
  array() { return [this.x, this.y, this.z, this.w]; }
}
const rectangle = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });

function harness({
  canvas = rectangle(100, 50, 800, 600), preview = rectangle(650, 400, 240, 135),
  hidden = false, scissorTest = false, visible = true, renderError = null, dpr = 1, clipElements = [],
} = {}) {
  const calls = [];
  const group = { visible };
  const scene = { name: "shared scene" };
  const camera = { aspect: 16 / 9 };
  const currentViewport = new Vector4(3, 4, 800, 600);
  const currentScissor = new Vector4(9, 8, 700, 550);
  const before = { viewport: currentViewport.array(), scissor: currentScissor.array(), scissorTest, visible };
  const snapshots = [];
  const state = { scissorTest };
  const renderer = {
    domElement: {
      // Buffer 크기와 DOM 크기를 달리 줘 고해상도 화면의 중복 배율 적용을 잡는다.
      width: canvas.width * dpr, height: canvas.height * dpr,
      getBoundingClientRect() { return canvas; },
    },
    getPixelRatio() { calls.push("getPixelRatio"); return dpr; },
    getViewport(target) { calls.push("getViewport"); return target.copy(currentViewport); },
    getScissor(target) { calls.push("getScissor"); return target.copy(currentScissor); },
    getScissorTest() { calls.push("getScissorTest"); return state.scissorTest; },
    setViewport(...args) {
      if (args.length === 1) currentViewport.copy(args[0]);
      else currentViewport.set(...args);
      calls.push(["setViewport", ...currentViewport.array()]);
    },
    setScissor(...args) {
      if (args.length === 1) currentScissor.copy(args[0]);
      else currentScissor.set(...args);
      calls.push(["setScissor", ...currentScissor.array()]);
    },
    setScissorTest(value) { state.scissorTest = value; calls.push(["setScissorTest", value]); },
    render(renderScene, renderCamera) {
      calls.push("render");
      snapshots.push({
        scene: renderScene, camera: renderCamera, viewport: currentViewport.array(),
        scissor: currentScissor.array(), scissorTest: state.scissorTest, visible: group.visible,
      });
      if (renderError) throw renderError;
    },
  };
  const previewElement = {
    closest(selector) { assert.equal(selector, "[hidden]"); return hidden ? {} : null; },
    getBoundingClientRect() { return preview; },
  };
  const input = { renderer, scene, camera, group, previewElement, viewport: new Vector4(), scissor: new Vector4(), clipElements };
  return {
    input, calls, snapshots, before,
    after: () => ({ viewport: currentViewport.array(), scissor: currentScissor.array(), scissorTest: state.scissorTest, visible: group.visible }),
  };
}

test("preview renders once in the CSS rectangle and restores the shared renderer state", () => {
  for (const scissorTest of [false, true]) for (const visible of [false, true]) {
    const h = harness({ scissorTest, visible });
    renderCctvPreview(h.input);
    assert.equal(h.snapshots.length, 1);
    assert.deepEqual(h.snapshots[0], {
      scene: h.input.scene, camera: h.input.camera, viewport: [550, 115, 240, 135],
      scissor: [550, 115, 240, 135], scissorTest: true, visible: false,
    });
    assert.deepEqual(h.after(), h.before);
    assert.deepEqual(h.calls.slice(-3), [
      ["setViewport", ...h.before.viewport], ["setScissor", ...h.before.scissor], ["setScissorTest", scissorTest],
    ]);
  }
});

test("render failure restores viewport, scissor, scissor test and original marker visibility", () => {
  const failure = new Error("WebGL draw failure");
  for (const visible of [false, true]) {
    const h = harness({ visible, scissorTest: true, renderError: failure });
    assert.throws(() => renderCctvPreview(h.input), (error) => error === failure);
    assert.equal(h.snapshots.length, 1);
    assert.equal(h.snapshots[0].visible, false);
    assert.deepEqual(h.after(), h.before);
  }
});

test("hidden preview skips renderer operations", () => {
  const h = harness({ hidden: true });
  renderCctvPreview(h.input);
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.after(), h.before);
});

test("zero-size canvas or preview skips renderer operations", () => {
  for (const change of [
    { canvas: rectangle(100, 50, 0, 600) }, { canvas: rectangle(100, 50, 800, 0) },
    { preview: rectangle(650, 400, 0, 135) }, { preview: rectangle(650, 400, 240, 0) },
  ]) {
    const h = harness(change);
    renderCctvPreview(h.input);
    assert.deepEqual(h.calls, []);
    assert.deepEqual(h.after(), h.before);
  }
});

test("preview entirely outside or just touching the canvas has no drawable area", () => {
  for (const preview of [
    rectangle(900, 400, 240, 135), rectangle(-140, 400, 240, 135),
    rectangle(650, 650, 240, 135), rectangle(650, -85, 240, 135),
    rectangle(1000, 700, 240, 135),
  ]) {
    const h = harness({ preview });
    renderCctvPreview(h.input);
    assert.deepEqual(h.calls, []);
    assert.deepEqual(h.after(), h.before);
  }
});

test("partial clipping changes scissor only and keeps the complete aspect viewport", () => {
  for (const [preview, viewport, scissor] of [
    [rectangle(50, 575, 240, 135), [-50, -60, 240, 135], [0, 0, 190, 75]],
    [rectangle(850, 0, 240, 135), [750, 515, 240, 135], [750, 515, 50, 85]],
  ]) {
    const h = harness({ preview });
    renderCctvPreview(h.input);
    assert.equal(h.snapshots.length, 1);
    assert.deepEqual(h.snapshots[0].viewport, viewport);
    assert.deepEqual(h.snapshots[0].scissor, scissor);
    assert.equal(h.snapshots[0].viewport[2] / h.snapshots[0].viewport[3], 16 / 9);
    assert.equal(h.input.camera.aspect, 16 / 9);
    assert.deepEqual(h.after(), h.before);
  }
});

test("DPR and physical drawing-buffer dimensions do not scale CSS coordinates a second time", () => {
  for (const dpr of [1, 1.5, 2, 3]) {
    const h = harness({ dpr });
    renderCctvPreview(h.input);
    assert.deepEqual(h.snapshots[0].viewport, [550, 115, 240, 135]);
    assert.deepEqual(h.snapshots[0].scissor, [550, 115, 240, 135]);
    assert.deepEqual(h.after(), h.before);
  }
});

const clipElement = (rect, properties = {}) => ({ getBoundingClientRect: () => rect, ...properties });

test("scrolling above or below the card body crops scissor without resizing the full preview", () => {
  for (const [body, scissor] of [
    [rectangle(630, 450, 280, 200), [550, 115, 240, 85]],
    [rectangle(630, 300, 280, 180), [550, 170, 240, 80]],
  ]) {
    const h = harness({ clipElements: [clipElement(body)] });
    renderCctvPreview(h.input);
    assert.equal(h.snapshots.length, 1);
    assert.deepEqual(h.snapshots[0].viewport, [550, 115, 240, 135]);
    assert.deepEqual(h.snapshots[0].scissor, scissor);
    assert.equal(h.input.camera.aspect, 16 / 9);
    assert.deepEqual(h.after(), h.before);
  }
});

test("a preview fully scrolled out of a clipping body does not touch renderer state", () => {
  for (const rect of [
    rectangle(630, 535, 280, 200), rectangle(630, 200, 280, 200),
    rectangle(900, 300, 280, 300), rectangle(300, 300, 350, 300),
  ]) {
    const h = harness({ clipElements: [clipElement(rect)] });
    renderCctvPreview(h.input);
    assert.deepEqual(h.calls, []);
    assert.deepEqual(h.after(), h.before);
  }
});

test("nested clipping bodies intersect in either order while the viewport keeps its original extent", () => {
  const body = clipElement(rectangle(640, 410, 230, 110));
  const card = clipElement(rectangle(660, 420, 200, 90));
  for (const clipElements of [[body, card], [card, body]]) {
    const h = harness({ clipElements });
    renderCctvPreview(h.input);
    assert.deepEqual(h.snapshots[0].viewport, [550, 115, 240, 135]);
    assert.deepEqual(h.snapshots[0].scissor, [560, 140, 200, 90]);
    assert.deepEqual(h.after(), h.before);
  }
});

test("clipping uses client bounds so card borders and scrollbar gutters remain covered", () => {
  const h = harness({ clipElements: [clipElement(rectangle(640, 390, 280, 180), {
    clientLeft: 2, clientTop: 3, clientWidth: 220, clientHeight: 100,
  })] });
  renderCctvPreview(h.input);
  assert.deepEqual(h.snapshots[0].viewport, [550, 115, 240, 135]);
  assert.deepEqual(h.snapshots[0].scissor, [550, 157, 212, 93]);
  assert.deepEqual(h.after(), h.before);
});

test("an empty client area does not fall back to a nonempty bounding rectangle", () => {
  for (const dimensions of [{ clientWidth: 0 }, { clientHeight: 0 }]) {
    const h = harness({ clipElements: [clipElement(rectangle(640, 390, 280, 180), dimensions)] });
    renderCctvPreview(h.input);
    assert.deepEqual(h.calls, []);
    assert.deepEqual(h.after(), h.before);
  }
});

test("a hidden clipping element or its hidden ancestor skips the preview", () => {
  for (const properties of [{ hidden: true }, { closest(selector) { assert.equal(selector, "[hidden]"); return {}; } }]) {
    const h = harness({ clipElements: [clipElement(rectangle(640, 390, 280, 180), properties)] });
    renderCctvPreview(h.input);
    assert.deepEqual(h.calls, []);
    assert.deepEqual(h.after(), h.before);
  }
});

test("render errors under nested clipping still restore the original renderer state and visibility", () => {
  const failure = new Error("clipped WebGL draw failure");
  for (const visible of [false, true]) for (const scissorTest of [false, true]) {
    const h = harness({ visible, scissorTest, renderError: failure, clipElements: [
      clipElement(rectangle(640, 410, 230, 110)), clipElement(rectangle(660, 420, 200, 90)),
    ] });
    assert.throws(() => renderCctvPreview(h.input), (error) => error === failure);
    assert.deepEqual(h.snapshots[0].scissor, [560, 140, 200, 90]);
    assert.equal(h.snapshots[0].visible, false);
    assert.deepEqual(h.after(), h.before);
  }
});

test("scroll clipping stays in CSS pixels at fractional and high device pixel ratios", () => {
  for (const dpr of [1, 1.5, 2, 3]) {
    const h = harness({ dpr, clipElements: [clipElement(rectangle(640, 390, 280, 180), {
      clientLeft: 2, clientTop: 3, clientWidth: 220, clientHeight: 100,
    })] });
    renderCctvPreview(h.input);
    assert.deepEqual(h.snapshots[0].viewport, [550, 115, 240, 135]);
    assert.deepEqual(h.snapshots[0].scissor, [550, 157, 212, 93]);
    assert.deepEqual(h.after(), h.before);
  }
});
