// WebGL 대신 수명주기 stub으로 실제 interim-view 함수의 확장 후크를 검사한다.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../view/interim-view.js", import.meta.url), "utf8")
  .replace(/^import .*;\r?\n/gm, "")
  .replace(/^export function /gm, "function ");

function harness({ failAt } = {}) {
  const events = [];
  const instances = {};
  const step = (name) => {
    events.push(name);
    if (failAt === name) throw new Error(`failure: ${name}`);
  };
  class Vector3 {
    constructor(x = 0, y = 0, z = 0) { this.set(x, y, z); }
    set(x, y, z) { Object.assign(this, { x, y, z }); return this; }
  }
  class Group {
    constructor() { this.children = []; }
    add(...objects) { this.children.push(...objects); }
    traverse(callback) { callback(this); for (const child of this.children) child.traverse(callback); }
    clear() { this.children = []; step("group.clear"); }
  }
  class Scene extends Group {}
  class Light { constructor() { this.position = new Vector3(); } }
  class Camera { updateProjectionMatrix() { step("camera.projection"); } }
  class Renderer {
    constructor() {
      step("renderer.create");
      instances.renderer = this;
      this.domElement = { remove() { step("dom.remove"); } };
    }
    setPixelRatio() { step("renderer.ratio"); }
    setSize() { step("renderer.size"); }
    render() { step("renderer.render"); }
    dispose() { step("renderer.dispose"); }
  }
  class Controls {
    constructor(camera, element) {
      instances.controls = this;
      this.camera = camera;
      this.element = element;
    }
    addEventListener(name, callback) { this.callback = callback; step("controls.listen"); }
    removeEventListener() { step("controls.unlisten"); }
    dispose() { step("controls.dispose"); }
  }
  class Observer {
    constructor(callback) { instances.observer = this; this.callback = callback; step("observer.create"); }
    observe() { step("observer.observe"); }
    disconnect() { step("observer.disconnect"); }
  }
  const THREE = {
    WebGLRenderer: Renderer, Scene, Color: class {}, HemisphereLight: Light,
    DirectionalLight: Light, PerspectiveCamera: Camera, Group,
    Raycaster: class {}, Plane: class {}, Vector3,
  };
  const createInterimView = vm.runInNewContext(`${source}\ncreateInterimView;`, {
    THREE, OrbitControls: Controls, ResizeObserver: Observer, window: { devicePixelRatio: 1 },
  }, { filename: "interim-view.js" });
  const container = { clientWidth: 640, clientHeight: 480, appendChild() { step("dom.append"); } };
  return { createInterimView, container, events, instances, THREE };
}

const count = (events, name) => events.filter((event) => event === name).length;
function assertCleaned(events) {
  for (const event of ["observer.disconnect", "controls.unlisten", "controls.dispose", "renderer.dispose", "dom.remove"]) {
    assert.equal(count(events, event), 1, event);
  }
  assert.equal(count(events, "group.clear"), 2);
}

test("without extension the existing renderer and onRender run once per requested frame", () => {
  const h = harness();
  const view = h.createInterimView(h.container, { onRender() { h.events.push("onRender"); } });
  assert.equal(count(h.events, "renderer.create"), 1);
  assert.equal(count(h.events, "renderer.render"), 1);
  assert.equal(count(h.events, "onRender"), 1);
  view.render();
  assert.equal(count(h.events, "renderer.render"), 2);
  assert.equal(count(h.events, "onRender"), 2);
  assert.equal(view.domElement, h.instances.renderer.domElement);
  view.dispose();
  assertCleaned(h.events);
});

test("extension receives the same renderer and renders after the scene before onRender", () => {
  const h = harness();
  let context;
  const view = h.createInterimView(h.container, {
    onRender() { h.events.push("onRender"); },
    viewExtension(value) {
      context = value;
      return { render() { h.events.push("extension.render"); }, dispose() { h.events.push("extension.dispose"); } };
    },
  });
  assert.equal(context.THREE, h.THREE);
  assert.equal(context.renderer, h.instances.renderer);
  assert.equal(context.camera, h.instances.controls.camera);
  assert.equal(context.render, view.render);
  h.events.length = 0;
  h.instances.controls.callback();
  assert.deepEqual(h.events, ["renderer.render", "extension.render", "onRender"]);
  view.dispose();
  view.dispose();
  view.render();
  h.instances.observer.callback();
  assert.equal(count(h.events, "extension.dispose"), 1);
  assertCleaned(h.events);
  assert.equal(count(h.events, "renderer.render"), 1);
  assert.equal(count(h.events, "renderer.size"), 0);
});

test("factory can request an initial frame and extension render cannot recurse", () => {
  const h = harness();
  let extensions = 0;
  const view = h.createInterimView(h.container, {
    viewExtension({ render }) {
      render();
      return { render() { extensions++; render(); } };
    },
  });
  assert.equal(extensions, 1);
  assert.equal(count(h.events, "renderer.render"), 2);
  view.render();
  assert.equal(extensions, 2);
  assert.equal(count(h.events, "renderer.render"), 3);
  view.dispose();
});

test("factory failure cleans the common resources before constructor throws", () => {
  const h = harness();
  const failure = new Error("factory failure");
  assert.throws(() => h.createInterimView(h.container, { viewExtension() { throw failure; } }),
    (error) => error === failure);
  assertCleaned(h.events);
});

test("initial resize failure disposes the returned extension and common resources", () => {
  const h = harness({ failAt: "renderer.size" });
  assert.throws(() => h.createInterimView(h.container, {
    viewExtension() { return { dispose() { h.events.push("extension.dispose"); } }; },
  }), /failure: renderer.size/);
  assert.equal(count(h.events, "extension.dispose"), 1);
  assertCleaned(h.events);
});

test("initial extension render failure disposes resources before constructor throws", () => {
  const h = harness();
  assert.throws(() => h.createInterimView(h.container, {
    viewExtension() { return {
      render() { throw new Error("extension render failure"); },
      dispose() { h.events.push("extension.dispose"); },
    }; },
  }), /extension render failure/);
  assert.equal(count(h.events, "extension.dispose"), 1);
  assertCleaned(h.events);
});

test("extension disposal error cannot stop common cleanup and disposal remains idempotent", () => {
  const h = harness();
  const view = h.createInterimView(h.container, {
    viewExtension() { return { dispose() { h.events.push("extension.dispose"); throw new Error("extension disposal failure"); } }; },
  });
  assert.throws(() => view.dispose(), (error) => error.errors[0].message === "extension disposal failure");
  view.dispose();
  assert.equal(count(h.events, "extension.dispose"), 1);
  assertCleaned(h.events);
});

test("constructor preserves both initialization and disposal errors after cleaning resources", () => {
  const h = harness({ failAt: "renderer.size" });
  assert.throws(() => h.createInterimView(h.container, {
    viewExtension() { return { dispose() { throw new Error("extension disposal failure"); } }; },
  }), (error) => error.errors[0].message === "failure: renderer.size"
    && error.errors[1].errors[0].message === "extension disposal failure");
  assertCleaned(h.events);
});

test("observer registration failure cleans the observer and renderer", () => {
  const h = harness({ failAt: "observer.observe" });
  assert.throws(() => h.createInterimView(h.container), /failure: observer.observe/);
  assertCleaned(h.events);
});

test("render failure releases reentrancy guard for a later requested frame", () => {
  const h = harness();
  let fail = false;
  const view = h.createInterimView(h.container, {
    viewExtension() { return { render() { if (fail) throw new Error("render failure"); } }; },
  });
  fail = true;
  assert.throws(() => view.render(), /render failure/);
  fail = false;
  view.render();
  assert.equal(count(h.events, "renderer.render"), 3);
  view.dispose();
});
