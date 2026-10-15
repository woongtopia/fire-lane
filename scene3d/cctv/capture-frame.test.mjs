// 픽셀 방향·크기와 실패 복원을 검사한다. 실제 WebGL 색상·PNG는 브라우저에서 별도 확인한다.
import test from "node:test";
import assert from "node:assert/strict";
import { captureCctvFrame, CCTV_FRAME_SIZE, flipRgbaRows } from "./capture-frame.js";

function harness({ failAt = null, deferBlob = false, tagsOnly = false } = {}) {
  const calls = [], renderers = [], canvases = [];
  const selected = { visible: true, userData: { excludeFromCctvCapture: true } };
  const alreadyHidden = { visible: false, userData: { excludeFromCctvCapture: true } };
  const extra = { visible: true, userData: {} };
  const obstacle = { visible: true, userData: { role: "obstruction" } };
  const scene = { traverse(fn) { [selected, alreadyHidden, extra, obstacle].forEach(fn); } };
  let renderedImage, finishBlob;
  const originalCamera = { isPerspectiveCamera: true, aspect: 16 / 9, position: [1, 5, -8],
    clone() { return { isPerspectiveCamera: true, aspect: this.aspect, position: this.position.slice(),
      updateMatrixWorld() {} }; } };
  const failure = new Error(`failure:${failAt}`);
  const step = (name) => { calls.push(name); if (name === failAt) throw failure; };
  const document = { createElement(tag) {
    assert.equal(tag, "canvas");
    const canvas = { width: 0, height: 0, getContext(type) {
      assert.equal(type, "2d");
      return { createImageData(width, height) { return { width, height, data: new Uint8ClampedArray(width * height * 4) }; },
        putImageData(data, x, y) { assert.deepEqual([x, y], [0, 0]); renderedImage = data; step("putImageData"); } };
    }, toBlob(callback, type) {
      step("toBlob");
      assert.equal(type, "image/png");
      finishBlob = () => callback(failAt === "emptyBlob" ? null : new Blob(["png"], { type }));
      if (!deferBlob) finishBlob();
    } };
    canvases.push(canvas);
    return canvas;
  } };
  class Color { copy(other) { this.value = other.value; return this; } }
  const source = {
    domElement: { width: 1600, height: 900, ownerDocument: document },
    capabilities: { logarithmicDepthBuffer: false }, shadowMap: { enabled: false, type: "soft" },
    outputColorSpace: "srgb", toneMapping: "aces", toneMappingExposure: 1.05,
    localClippingEnabled: false, clippingPlanes: [], sortObjects: true,
    autoClear: false, target: { previous: true }, viewport: [2, 3, 400, 500],
    scissor: [3, 4, 50, 60], scissorTest: true,
    getContext() { return { isContextLost: () => failAt === "sourceLost" }; },
    getContextAttributes() { return { antialias: true }; },
    getClearColor(target) { return target.copy({ value: "sky" }); }, getClearAlpha() { return 1; },
    setSize() { assert.fail("main canvas resized"); }, setPixelRatio() { assert.fail("main DPR changed"); },
    setRenderTarget() { assert.fail("main target changed"); }, setViewport() { assert.fail("main viewport changed"); },
    setScissor() { assert.fail("main scissor changed"); }, setScissorTest() { assert.fail("main scissor test changed"); },
    dispose() { assert.fail("shared renderer disposed"); },
  };
  class Renderer {
    constructor(options) {
      step("createRenderer");
      this.options = options; this.domElement = options.canvas; this.shadowMap = {};
      renderers.push(this);
    }
    setPixelRatio(value) { this.pixelRatio = value; }
    setSize(width, height, style) { this.size = [width, height, style]; this.domElement.width = width; this.domElement.height = height; }
    setClearColor(color, alpha) { this.clear = [color.value, alpha]; }
    render(actualScene, camera) {
      assert.equal(actualScene, scene);
      assert.notEqual(camera, originalCamera);
      assert.deepEqual(camera.position, originalCamera.position);
      assert.equal(selected.visible, false);
      assert.equal(alreadyHidden.visible, false);
      assert.equal(extra.visible, tagsOnly);
      assert.equal(obstacle.visible, true);
      step("render");
    }
    getContext() {
      return { RGBA: "rgba", UNSIGNED_BYTE: "byte", NO_ERROR: 0,
        isContextLost: () => failAt === "captureLost",
        getError: () => failAt === "readError" ? 1 : 0,
        readPixels(x, y, width, height, format, type, data) {
          step("readPixels");
          assert.deepEqual([x, y, width, height, format, type], [0, 0, 1920, 1080, "rgba", "byte"]);
          // WebGL 바닥 왼쪽은 빨강, 위 왼쪽은 파랑. PNG에서는 파랑이 첫 행이다.
          data.set([255, 0, 0, 255], 0);
          data.set([0, 0, 255, 255], (height - 1) * width * 4);
        } };
    }
    dispose() { step("dispose"); }
    forceContextLoss() { step("forceContextLoss"); }
  }
  const input = { THREE: { WebGLRenderer: Renderer, Color }, renderer: source, scene, camera: originalCamera,
    ...(tagsOnly ? {} : { hiddenObjects: [extra, selected, selected] }) };
  const state = () => ({ selected: selected.visible, alreadyHidden: alreadyHidden.visible, extra: extra.visible,
    obstacle: obstacle.visible, width: source.domElement.width, height: source.domElement.height,
    autoClear: source.autoClear, target: source.target, viewport: source.viewport, scissor: source.scissor,
    scissorTest: source.scissorTest, camera: [...originalCamera.position] });
  return { input, calls, renderers, canvases, failure, state, before: state(), image: () => renderedImage,
    finishBlob: () => finishBlob() };
}

test("clean 1920×1080 capture copies display colors, omits aids, preserves image orientation and leaves the main renderer intact", async () => {
  const h = harness();
  const result = await captureCctvFrame(h.input);
  assert.equal(result.blob.type, "image/png");
  assert.deepEqual({ width: result.width, height: result.height }, CCTV_FRAME_SIZE);
  assert.deepEqual([h.image().width, h.image().height], [1920, 1080]);
  assert.deepEqual([...h.image().data.subarray(0, 4)], [0, 0, 255, 255]);
  assert.deepEqual([...h.image().data.subarray(1079 * 1920 * 4, 1079 * 1920 * 4 + 4)], [255, 0, 0, 255]);
  const capture = h.renderers[0];
  assert.deepEqual(capture.size, [1920, 1080, false]);
  assert.equal(capture.pixelRatio, 1);
  assert.equal(capture.outputColorSpace, h.input.renderer.outputColorSpace);
  assert.equal(capture.toneMapping, h.input.renderer.toneMapping);
  assert.equal(capture.toneMappingExposure, h.input.renderer.toneMappingExposure);
  assert.deepEqual(capture.clear, ["sky", 1]);
  assert.deepEqual(h.state(), h.before);
  assert.deepEqual(h.calls.slice(-3), ["dispose", "forceContextLoss", "toBlob"]);
  assert.ok(h.canvases.every((canvas) => canvas.width === 0 && canvas.height === 0));
});

test("scene visibility and GPU resources are restored before asynchronous PNG encoding completes", async () => {
  const h = harness({ deferBlob: true });
  const pending = captureCctvFrame(h.input);
  assert.deepEqual(h.state(), h.before);
  assert.ok(h.calls.includes("dispose"));
  assert.ok(h.calls.includes("forceContextLoss"));
  h.finishBlob();
  await pending;
});

test("the main caller can omit hiddenObjects because tagged CCTV and editing groups are excluded automatically", async () => {
  const h = harness({ tagsOnly: true });
  assert.equal(h.input.hiddenObjects, undefined);
  await captureCctvFrame(h.input);
  assert.deepEqual(h.state(), h.before);
});

test("render, readback, context loss, canvas and PNG failures restore the scene and release the owned renderer", async () => {
  for (const failAt of ["render", "readPixels", "readError", "captureLost", "putImageData", "toBlob", "emptyBlob", "dispose", "forceContextLoss"]) {
    const h = harness({ failAt });
    await assert.rejects(captureCctvFrame(h.input));
    assert.deepEqual(h.state(), h.before, failAt);
    assert.equal(h.calls.filter((call) => call === "dispose").length, 1, failAt);
    assert.equal(h.calls.filter((call) => call === "forceContextLoss").length, 1, failAt);
    assert.ok(h.canvases.every((canvas) => canvas.width === 0 && canvas.height === 0), failAt);
  }
});

test("invalid aspect and a lost main context reject before starting another WebGL context", async () => {
  const h = harness();
  h.input.camera.aspect = 1;
  await assert.rejects(captureCctvFrame(h.input), /16:9/);
  assert.equal(h.renderers.length, 0);
  const lost = harness({ failAt: "sourceLost" });
  await assert.rejects(captureCctvFrame(lost.input), /그래픽 연결/);
  assert.equal(lost.renderers.length, 0);
  assert.deepEqual(lost.state(), lost.before);
});

test("RGBA row conversion keeps channels and horizontal order for odd and even heights", () => {
  for (const height of [1, 2, 3]) {
    const pixels = new Uint8Array(2 * height * 4).map((_, index) => index);
    const before = pixels.slice();
    const result = flipRgbaRows(pixels, 2, height);
    for (let row = 0; row < height; row++) {
      assert.deepEqual([...result.subarray(row * 8, (row + 1) * 8)],
        [...pixels.subarray((height - row - 1) * 8, (height - row) * 8)]);
    }
    assert.deepEqual(pixels, before);
  }
  assert.throws(() => flipRgbaRows(new Uint8Array(3), 1, 1), /RGBA/);
});
