// 픽셀 방향·크기와 실패 복원을 검사한다. 실제 WebGL 색상·PNG는 브라우저에서 별도 확인한다.
import test from "node:test";
import assert from "node:assert/strict";
import { captureCctvFrame, createCctvFrameSession, CCTV_FRAME_SIZE, flipRgbaRows } from "./capture-frame.js";
import { describeCctvFault, LENS_OBSCURATION_REGIONS } from "./fault-simulation.js";
import { describeWeather } from "../weather/weather.js";

function harness({ failAt = null, deferBlob = false, tagsOnly = false, includeRoadMask = false, maskAllRoad = false, junctionDisplayVisible = true, manholesVisible = true } = {}) {
  const calls = [], renderers = [], canvases = [], maskMaterials = [], targets = [], images = [], finishBlobs = [];
  const rainLines = [], snowDots = [];
  const selected = { visible: true, userData: { excludeFromCctvCapture: true } };
  const alreadyHidden = { visible: false, userData: { excludeFromCctvCapture: true } };
  const extra = { visible: true, userData: {} };
  const obstacle = { visible: true, userData: { role: "obstruction" } };
  const originalMaterial = { side: 2, visible: true, transparent: true, opacity: 0.7,
    map: { texture: true, dispose() { assert.fail("shared texture disposed"); } },
    dispose() { assert.fail("shared material disposed"); } };
  const mesh = (role, visible = true) => ({ isMesh: true, visible, userData: { role }, material: originalMaterial,
    geometry: { dispose() { assert.fail("shared geometry disposed"); } } });
  const road = mesh("gis_min_width_band"), hiddenRoad = mesh("gis_min_width_band", false);
  const paint = mesh("gis_road_marking"), building = mesh("gis_building"), car = mesh("vehicle");
  const ground = mesh("gis_presentation_ground");
  const unknownJunction = mesh("gis_junction_display_only", junctionDisplayVisible);
  const manholes = mesh("gis_road_manhole", manholesVisible);
  const snow = mesh("weather_road_snow"), water = mesh("weather_road_puddles", false);
  snow.userData.weatherSurface = water.userData.weatherSurface = true;
  const line = { isLine: true, visible: true, userData: { role: "gis_road_centerline" } };
  const physical = [road, hiddenRoad, paint, building, car, line, ground, snow, water, unknownJunction, manholes];
  const scene = { background: "sky", fog: "fog", overrideMaterial: null,
    traverse(fn) { [selected, alreadyHidden, extra, obstacle, ...physical].forEach(fn); } };
  let renderedImage, finishBlob;
  const originalCamera = { isPerspectiveCamera: true, aspect: 16 / 9, position: [1, 5, -8],
    clone() { return { isPerspectiveCamera: true, aspect: this.aspect, position: this.position.slice(),
      updateMatrixWorld() {} }; } };
  const failure = new Error(`failure:${failAt}`);
  const step = (name) => { calls.push(name); if (name === failAt || (Array.isArray(failAt) && failAt.includes(name))) throw failure; };
  const document = { createElement(tag) {
    assert.equal(tag, "canvas");
    const canvas = { width: 0, height: 0, getContext(type) {
      assert.equal(type, "2d");
      let canvasImage, lineStart, lineEnd, circle;
      return { createImageData(width, height) { return { width, height, data: new Uint8ClampedArray(width * height * 4) }; },
        putImageData(data, x, y) {
          assert.deepEqual([x, y], [0, 0]); canvasImage = data; renderedImage = data; images.push(data); step("putImageData");
        },
        getImageData(x, y, width, height) {
          assert.deepEqual([x, y, width, height], [0, 0, canvas.width, canvas.height]);
          step("getImageData");
          return { width, height, data: canvasImage.data.slice() };
        },
        save() {}, restore() {}, setTransform() {}, translate() {}, scale() {}, beginPath() {},
        arc(...args) { circle = args; },
        moveTo(...args) { lineStart = args; }, lineTo(...args) { lineEnd = args; },
        stroke() { step("rainStroke"); rainLines.push({ points: [...lineStart, ...lineEnd], canvas }); },
        createRadialGradient() { step("lensGradient"); return { addColorStop() {} }; },
        fill() {
          if (typeof this.fillStyle === "string") { step("snowFill"); snowDots.push({ circle, canvas }); }
          else step("lensFill");
        },
      };
    }, toBlob(callback, type) {
      step("toBlob");
      assert.equal(type, "image/png");
      finishBlob = () => callback(failAt === "emptyBlob" || (failAt === "emptyMaskBlob" && canvas === canvases[1])
        ? null : new Blob(["png"], { type }));
      finishBlobs.push(finishBlob);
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
      this.options = options; this.domElement = options.canvas; this.shadowMap = {}; this.rgbStates = [];
      renderers.push(this);
    }
    setPixelRatio(value) { this.pixelRatio = value; }
    setSize(width, height, style) { this.size = [width, height, style]; this.domElement.width = width; this.domElement.height = height; }
    setClearColor(color, alpha) { this.clear = [color?.value ?? color, alpha]; }
    setRenderTarget(target) { this.target = target; }
    render(actualScene, camera) {
      assert.equal(actualScene, scene);
      assert.notEqual(camera, originalCamera);
      assert.deepEqual(camera.position, originalCamera.position);
      assert.equal(selected.visible, false);
      assert.equal(alreadyHidden.visible, false);
      assert.equal(extra.visible, tagsOnly);
      assert.equal(obstacle.visible, true);
      if (this.target) {
        assert.equal(road.material.color, 0xffffff);
        assert.equal(hiddenRoad.visible, false, "hidden GIS road surfaces must stay hidden in the mask");
        assert.equal(paint.material.color, 0xffffff);
        assert.equal(building.material.color, 0x000000);
        assert.equal(unknownJunction.visible, false, "display-only junctions must not occlude confirmed road pixels");
        assert.equal(unknownJunction.material, originalMaterial, "hidden presentation geometry needs no label material");
        this.maskJunctionVisible = unknownJunction.visible;
        this.maskManholesVisible = manholes.visible;
        assert.equal(manholes.visible, false, "맨홀 표시는 원래 포장면 정답·물리 가림을 바꾸지 않는다");
        assert.equal(manholes.material, originalMaterial);
        assert.equal(car.material.color, 0x000000);
        assert.equal(car.material.depthWrite, true);
        assert.equal(car.material.transparent, false);
        assert.equal(line.visible, false);
        assert.equal(ground.visible, false, "presentation ground cannot write depth over far road pixels");
        assert.equal(snow.visible, false, "snow appearance must not replace underlying road labels");
        assert.equal(water.visible, false, "water appearance must not replace underlying road labels");
        assert.equal(scene.background, null);
        assert.equal(scene.fog, null);
        assert.equal(this.shadowMap.enabled, false);
        assert.equal(this.toneMapping, "none");
        assert.equal(this.target.options.samples, 0);
        this.maskCamera = camera;
        step("maskRender");
      } else {
        this.rgbStates.push({ colorSpace: this.outputColorSpace, toneMapping: this.toneMapping,
          exposure: this.toneMappingExposure, shadows: this.shadowMap.enabled, shadowType: this.shadowMap.type,
          localClipping: this.localClippingEnabled, planes: this.clippingPlanes.slice(),
          sortObjects: this.sortObjects, clear: [...this.clear] });
        assert.equal(road.material, originalMaterial);
        assert.equal(unknownJunction.material, originalMaterial, "RGB에는 원래 표시 보완면을 보존한다");
        assert.equal(unknownJunction.visible, junctionDisplayVisible);
        this.rgbJunctionVisible = unknownJunction.visible;
        this.rgbManholesVisible = manholes.visible;
        assert.equal(manholes.visible, manholesVisible);
        assert.equal(snow.visible, true, "road snow must be included in RGB capture");
        assert.equal(water.visible, false, "inactive weather surfaces remain hidden");
        this.rgbCamera = camera;
        step("render");
      }
    }
    readRenderTargetPixels(target, x, y, width, height, pixels) {
      assert.equal(target, this.target);
      assert.deepEqual([x, y, width, height], [0, 0, 1920, 1080]);
      step("maskRead");
      if (maskAllRoad) pixels.fill(255);
      for (let offset = 3; offset < pixels.length; offset += 4) pixels[offset] = 255;
      pixels.set([255, 255, 255, 255], (height - 1) * width * 4);
      if (failAt === "maskMixedColor") pixels[0] = 128;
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
  class Material {
    constructor(options) { Object.assign(this, options); maskMaterials.push(this); }
    dispose() { this.disposed = true; step("maskMaterialDispose"); }
  }
  class Target {
    constructor(width, height, options) { Object.assign(this, { width, height, options, texture: {} }); targets.push(this); }
    dispose() { this.disposed = true; step("maskTargetDispose"); }
  }
  const input = { THREE: { WebGLRenderer: Renderer, Color, MeshBasicMaterial: Material, WebGLRenderTarget: Target,
    NoToneMapping: "none", NoColorSpace: "none", NoBlending: "none", NearestFilter: "nearest" },
    renderer: source, scene, camera: originalCamera, includeRoadMask,
    ...(tagsOnly ? {} : { hiddenObjects: [extra, selected, selected] }) };
  const state = () => ({ selected: selected.visible, alreadyHidden: alreadyHidden.visible, extra: extra.visible,
    obstacle: obstacle.visible, width: source.domElement.width, height: source.domElement.height,
    autoClear: source.autoClear, target: source.target, viewport: source.viewport, scissor: source.scissor,
    scissorTest: source.scissorTest, camera: [...originalCamera.position],
    background: scene.background, fog: scene.fog, overrideMaterial: scene.overrideMaterial,
    physical: physical.map((object) => ({ material: object.material, visible: object.visible })) });
  return { input, calls, renderers, canvases, failure, state, before: state(), image: () => renderedImage,
    images, maskMaterials, targets, rainLines, snowDots, setFailure: value => { failAt = value; },
    finishBlob: () => finishBlob(), finishAllBlobs: () => finishBlobs.forEach((fn) => fn()) };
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

test("one capture session reuses only its GPU renderer and refreshes RGB settings after a mask", async () => {
  const h = harness({ includeRoadMask: true }), captureSession = createCctvFrameSession();
  const first = await captureCctvFrame({ ...h.input, captureSession });
  const firstPixels = h.images[0].data.slice();
  assert.equal(h.renderers.length, 1);
  assert.equal(h.calls.includes("dispose"), false);
  assert.deepEqual(h.state(), h.before);
  Object.assign(h.input.renderer, { outputColorSpace: "new-space", toneMapping: "new-tone", toneMappingExposure: 0.7,
    localClippingEnabled: true, clippingPlanes: ["clip"], sortObjects: false });
  Object.assign(h.input.renderer.shadowMap, { enabled: true, type: "hard" });
  const second = await captureCctvFrame({ ...h.input, includeRoadMask: false, captureSession });
  assert.notEqual(second.blob, first.blob, "each direction owns its PNG");
  assert.equal(h.renderers.length, 1);
  assert.deepEqual(h.image().data, firstPixels, "mock GPU pixel transport is unchanged");
  assert.deepEqual(h.renderers[0].rgbStates[1], { colorSpace: "new-space", toneMapping: "new-tone", exposure: 0.7,
    shadows: true, shadowType: "hard", localClipping: true, planes: ["clip"], sortObjects: false, clear: ["sky", 1] });
  assert.notEqual(h.renderers[0].clippingPlanes, h.input.renderer.clippingPlanes);
  assert.ok(h.canvases.filter(canvas => canvas !== h.renderers[0].domElement)
    .every(canvas => canvas.width === 0 && canvas.height === 0));
  assert.ok(h.targets.every(target => target.disposed));
  assert.ok(h.maskMaterials.every(material => material.disposed));
  captureSession.dispose(); captureSession.dispose();
  assert.equal(h.calls.filter(call => call === "dispose").length, 1);
  assert.equal(h.calls.filter(call => call === "forceContextLoss").length, 1);
  assert.ok(h.canvases.every(canvas => canvas.width === 0 && canvas.height === 0));
  await assert.rejects(captureCctvFrame({ ...h.input, captureSession }), /종료된/);
  assert.equal(h.renderers.length, 1);
});

test("disposing a session during PNG encoding leaves its copied pixels intact and cannot dispose the next session", async () => {
  const h = harness({ deferBlob: true }), firstSession = createCctvFrameSession();
  const first = captureCctvFrame({ ...h.input, captureSession: firstSession });
  const firstPixels = h.image().data.slice();
  firstSession.dispose();
  assert.deepEqual(h.state(), h.before);
  assert.equal(h.canvases[0].width, 1920, "the pending PNG owns its independent output canvas");
  const secondSession = createCctvFrameSession();
  const second = captureCctvFrame({ ...h.input, captureSession: secondSession });
  h.finishAllBlobs();
  const frames = await Promise.all([first, second]);
  assert.ok(frames.every(frame => frame.blob.type === "image/png"));
  assert.notEqual(frames[0].blob, frames[1].blob);
  assert.deepEqual(h.images[0].data, firstPixels);
  assert.equal(h.calls.filter(call => call === "dispose").length, 1);
  assert.equal(h.renderers[1].domElement.width, 1920);
  secondSession.dispose();
  assert.equal(h.calls.filter(call => call === "dispose").length, 2);
  assert.ok(h.canvases.every(canvas => canvas.width === 0 && canvas.height === 0));
});

test("session capture failures release the renderer, preserve scene state and allow a fresh renderer for the next direction", async () => {
  for (const failAt of ["render", "readPixels", "readError", "captureLost", "putImageData", "toBlob", "emptyBlob", "maskRender"]) {
    const h = harness({ failAt, includeRoadMask: true }), captureSession = createCctvFrameSession();
    await assert.rejects(captureCctvFrame({ ...h.input, captureSession }));
    assert.deepEqual(h.state(), h.before, failAt);
    assert.equal(h.calls.filter(call => call === "dispose").length, 1, failAt);
    assert.equal(h.calls.filter(call => call === "forceContextLoss").length, 1, failAt);
    assert.ok(h.canvases.every(canvas => canvas.width === 0 && canvas.height === 0), failAt);
    h.setFailure(null);
    await captureCctvFrame({ ...h.input, captureSession });
    assert.equal(h.renderers.length, 2, failAt);
    captureSession.dispose();
    assert.equal(h.calls.filter(call => call === "dispose").length, 2, failAt);
    assert.deepEqual(h.state(), h.before, failAt);
  }
});

test("session cleanup tries every owned resource once even when dispose and context loss fail", async () => {
  const h = harness(), captureSession = createCctvFrameSession();
  await captureCctvFrame({ ...h.input, captureSession });
  h.setFailure(["dispose", "forceContextLoss"]);
  assert.throws(() => captureSession.dispose(), AggregateError);
  captureSession.dispose();
  assert.equal(h.calls.filter(call => call === "dispose").length, 1);
  assert.equal(h.calls.filter(call => call === "forceContextLoss").length, 1);
  assert.ok(h.canvases.every(canvas => canvas.width === 0 && canvas.height === 0));
  assert.deepEqual(h.state(), h.before);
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

test("simulated offline cameras reject before accessing graphics or allocating any canvas", async () => {
  const h = harness({ includeRoadMask: true });
  h.input.faultSimulation = describeCctvFault("gis-1", "camera_offline", "gis-1:north");
  h.input.renderer.getContext = () => assert.fail("offline must not access graphics");
  await assert.rejects(captureCctvFrame(h.input), (error) => {
    assert.equal(error.code, "SIMULATED_CAMERA_OFFLINE");
    assert.match(error.message, /입력 영상이 없어/);
    return true;
  });
  assert.equal(h.canvases.length, 0);
  assert.equal(h.renderers.length, 0);
  assert.deepEqual(h.state(), h.before);
});

test("normal simulation leaves the image unchanged and unknown fault modes cannot silently capture", async () => {
  const h = harness();
  h.input.faultSimulation = describeCctvFault("gis-1", "normal", "gis-1:south");
  await captureCctvFrame(h.input);
  assert.equal(h.calls.includes("lensGradient"), false);
  assert.equal(h.calls.includes("getImageData"), false);
  const invalid = harness();
  invalid.input.faultSimulation = { site_id: "gis-1", mode: "unrecognized" };
  await assert.rejects(captureCctvFrame(invalid.input), /지원하지 않는/);
  assert.equal(invalid.canvases.length, 0);
});

test("lens simulation composites RGB and removes only opaque mask regions before encoding without changing the display", async () => {
  const h = harness({ includeRoadMask: true, deferBlob: true, maskAllRoad: true });
  h.input.faultSimulation = describeCctvFault("gis-1", "lens_obscured", "gis-1:north");
  const pending = captureCctvFrame(h.input);
  assert.deepEqual(h.state(), h.before);
  assert.equal(h.calls.filter((step) => step === "lensFill").length, LENS_OBSCURATION_REGIONS.length);
  assert.ok(h.calls.lastIndexOf("lensFill") < h.calls.indexOf("getImageData"));
  assert.ok(h.calls.indexOf("getImageData") < h.calls.indexOf("dispose"));
  assert.ok(h.calls.indexOf("dispose") < h.calls.indexOf("toBlob"));
  const mask = h.images.at(-1);
  const first = LENS_OBSCURATION_REGIONS[0];
  const center = (Math.floor(first.y * mask.height) * mask.width + Math.floor(first.x * mask.width)) * 4;
  assert.deepEqual([...mask.data.subarray(center, center + 4)], [0, 0, 0, 255]);
  assert.deepEqual([...mask.data.subarray(0, 4)], [255, 255, 255, 255], "visible road outside opaque regions remains road");
  for (let offset = 0; offset < mask.data.length; offset += 4) {
    assert.ok(mask.data[offset] === 0 || mask.data[offset] === 255);
    assert.equal(mask.data[offset + 1], mask.data[offset]);
    assert.equal(mask.data[offset + 2], mask.data[offset]);
    assert.equal(mask.data[offset + 3], 255);
  }
  h.finishAllBlobs();
  const result = await pending;
  assert.equal(result.roadMaskBlob.type, "image/png");
  assert.ok(h.canvases.every((canvas) => canvas.width === 0 && canvas.height === 0));
});

test("failed lens compositing restores the scene and releases both RGB and mask resources", async () => {
  for (const failAt of ["lensFill", "getImageData"]) {
    const h = harness({ includeRoadMask: true, failAt });
    h.input.faultSimulation = describeCctvFault("gis-1", "lens_obscured", "gis-1:north");
    await assert.rejects(captureCctvFrame(h.input), (error) => error === h.failure);
    assert.deepEqual(h.state(), h.before);
    assert.ok(h.targets.every((target) => target.disposed));
    assert.ok(h.maskMaterials.every((material) => material.disposed));
    assert.ok(h.calls.includes("dispose"));
    assert.ok(h.calls.includes("forceContextLoss"));
    assert.ok(h.canvases.every((canvas) => canvas.width === 0 && canvas.height === 0));
    assert.equal(h.calls.includes("toBlob"), false);
  }
});

test("rain and snow use a frozen reproducible phase on RGB only and preserve the geometric road mask", async () => {
  for (const mode of ["rain", "snow"]) {
    const weather = { mode, strength: 0.6, phase_s: 2 };
    const h = harness({ includeRoadMask: true, maskAllRoad: true, deferBlob: true });
    h.input.weather = weather;
    const pending = captureCctvFrame(h.input);
    weather.phase_s = 99;
    weather.mode = "clear";
    const particles = mode === "rain" ? h.rainLines : h.snowDots;
    assert.equal(particles.length, describeWeather({ mode, strength: 0.6 }).preset.precipitation_count);
    assert.ok(particles.every((particle) => particle.canvas === h.canvases[0]), "particles must never label the mask canvas");
    assert.equal(h.images.length, 2);
    assert.equal(h.calls.includes("getImageData"), false);
    assert.ok(h.images[1].data.every((value) => value === 255), "rain and snow cannot erase geometric road labels");
    assert.deepEqual(h.state(), h.before);
    assert.ok(h.calls.indexOf(mode === "rain" ? "rainStroke" : "snowFill") < h.calls.indexOf("toBlob"));
    const other = harness();
    other.input.weather = { mode, strength: 0.6, phase_s: 2 };
    await captureCctvFrame(other.input);
    const expected = mode === "rain" ? other.rainLines[0].points : other.snowDots[0].circle;
    assert.deepEqual(mode === "rain" ? particles[0].points : particles[0].circle, expected);
    h.finishAllBlobs();
    await pending;
  }
});

test("rain is composited before lens dirt and drawing failures restore all scene and GPU resources", async () => {
  const h = harness({ includeRoadMask: true });
  h.input.weather = { mode: "rain", strength: 0.6, phase_s: 2 };
  h.input.faultSimulation = describeCctvFault("gis-1", "lens_obscured", "gis-1:north");
  await captureCctvFrame(h.input);
  assert.ok(h.calls.lastIndexOf("rainStroke") < h.calls.indexOf("lensFill"));
  assert.ok(h.calls.lastIndexOf("lensFill") < h.calls.indexOf("getImageData"));
  assert.deepEqual(h.state(), h.before);
  for (const [mode, failAt] of [["rain", "rainStroke"], ["snow", "snowFill"]]) {
    const failed = harness({ includeRoadMask: true, failAt });
    failed.input.weather = { mode, strength: 0.6, phase_s: 2 };
    await assert.rejects(captureCctvFrame(failed.input), (error) => error === failed.failure);
    assert.deepEqual(failed.state(), failed.before);
    assert.ok(failed.targets.every((target) => target.disposed));
    assert.ok(failed.maskMaterials.every((material) => material.disposed));
    assert.ok(failed.calls.includes("dispose"));
    assert.ok(failed.calls.includes("forceContextLoss"));
    assert.equal(failed.calls.includes("toBlob"), false);
  }
});

test("nonprecipitating weather adds no particles and invalid weather rejects before graphics allocation", async () => {
  for (const mode of ["clear", "overcast", "fog"]) {
    const h = harness();
    h.input.weather = { mode, strength: 0.5, phase_s: 3 };
    await captureCctvFrame(h.input);
    assert.equal(h.rainLines.length + h.snowDots.length, 0);
  }
  const invalid = harness();
  invalid.input.weather = { mode: "rain", strength: -1 };
  await assert.rejects(captureCctvFrame(invalid.input), /날씨 강도/);
  assert.equal(invalid.canvases.length, 0);
  assert.equal(invalid.renderers.length, 0);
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

test("RGB and visible-road mask use one synchronous camera snapshot, keep occlusion and restore materials before encoding", async () => {
  const h = harness({ includeRoadMask: true, deferBlob: true });
  const pending = captureCctvFrame(h.input);
  assert.deepEqual(h.state(), h.before);
  assert.deepEqual(h.calls.filter((step) => ["render", "maskRender", "toBlob"].includes(step)),
    ["render", "maskRender", "toBlob", "toBlob"]);
  assert.equal(h.renderers[0].rgbCamera, h.renderers[0].maskCamera);
  assert.ok(h.maskMaterials.every((material) => material.disposed));
  assert.ok(h.targets.every((target) => target.disposed));
  assert.deepEqual([...h.images[1].data.subarray(0, 4)], [255, 255, 255, 255]);
  assert.deepEqual([...h.images[1].data.subarray(4, 8)], [0, 0, 0, 255]);
  h.finishAllBlobs();
  const result = await pending;
  assert.equal(result.blob.type, "image/png");
  assert.equal(result.roadMaskBlob.type, "image/png");
  assert.ok(h.canvases.every((canvas) => canvas.width === 0 && canvas.height === 0));
});

test("display-only junctions keep their RGB visibility without labeling or occluding the road mask", async () => {
  for (const junctionDisplayVisible of [true, false]) {
    const h = harness({ includeRoadMask: true, deferBlob: true, junctionDisplayVisible });
    const pending = captureCctvFrame(h.input);
    const beforeEncoding = h.state();
    h.finishAllBlobs();
    await pending;
    assert.equal(h.renderers[0].rgbJunctionVisible, junctionDisplayVisible);
    assert.equal(h.renderers[0].maskJunctionVisible, false);
    assert.deepEqual(beforeEncoding, h.before, "restore the exact display before asynchronous encoding");
  }
});

test("맨홀 표시 유무는 RGB에만 반영하고 동일 도로 마스크와 이전 표시 상태를 보존한다", async () => {
  const masks = [];
  for (const manholesVisible of [true, false]) {
    const h = harness({ includeRoadMask: true, manholesVisible });
    await captureCctvFrame(h.input);
    assert.equal(h.renderers[0].rgbManholesVisible, manholesVisible);
    assert.equal(h.renderers[0].maskManholesVisible, false);
    masks.push(h.images[1].data);
    assert.deepEqual(h.state(), h.before);
  }
  assert.deepEqual(masks[0], masks[1]);
});

test("failed mask render, readback, invalid color and encoding cannot return a partial capture or change the display", async () => {
  for (const failAt of ["maskRender", "maskRead", "maskMixedColor", "emptyMaskBlob"]) {
    const h = harness({ includeRoadMask: true, failAt });
    await assert.rejects(captureCctvFrame(h.input));
    assert.deepEqual(h.state(), h.before, failAt);
    assert.ok(h.maskMaterials.every((material) => material.disposed), failAt);
    assert.ok(h.targets.every((target) => target.disposed), failAt);
    assert.ok(h.canvases.every((canvas) => canvas.width === 0 && canvas.height === 0), failAt);
    assert.equal(h.calls.filter((call) => call === "dispose").length, 1, failAt);
  }
});

test("cleanup failures preserve the original capture failure and still dispose every owned resource", async () => {
  const h = harness({ includeRoadMask: true, failAt: ["maskRender", "maskTargetDispose", "maskMaterialDispose", "dispose"] });
  await assert.rejects(captureCctvFrame(h.input), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.message, /maskRender/);
    assert.equal(error.cause.cause, h.failure);
    return true;
  });
  assert.deepEqual(h.state(), h.before);
  assert.ok(h.maskMaterials.every((material) => material.disposed));
  assert.ok(h.targets.every((target) => target.disposed));
  assert.ok(h.calls.includes("forceContextLoss"));
  assert.ok(h.canvases.every((canvas) => canvas.width === 0 && canvas.height === 0));
});
