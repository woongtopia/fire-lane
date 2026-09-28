import test from "node:test";
import assert from "node:assert/strict";
import { bindPreviewLayout } from "./preview-layout.js";

function eventTarget({ addError = null, removeError = null } = {}) {
  const listeners = new Map();
  return {
    added: [], removed: [],
    addEventListener(type, listener, options) {
      this.added.push({ type, listener, options });
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
      if (addError) throw addError;
    },
    removeEventListener(type, listener, options) {
      this.removed.push({ type, listener, options });
      if (removeError) throw removeError;
      listeners.get(type)?.delete(listener);
    },
    emit(type) { for (const listener of [...(listeners.get(type) ?? [])]) listener({ type }); },
    count(type) { return listeners.get(type)?.size ?? 0; },
  };
}

function observerType({ constructError = null, failOnObserve = null, observeError = null, disconnectError = null } = {}) {
  return class FakeResizeObserver {
    static instances = [];
    constructor(callback) {
      if (constructError) throw constructError;
      this.callback = callback;
      this.observed = [];
      this.disconnectCount = 0;
      this.constructor.instances.push(this);
    }
    observe(element) {
      this.observed.push(element);
      if (element === failOnObserve) throw observeError;
    }
    disconnect() {
      this.disconnectCount += 1;
      if (disconnectError) throw disconnectError;
    }
    fire() { this.callback(this.observed.map((target) => ({ target })), this); }
  };
}

function fixture(overrides = {}) {
  const scrollElement = eventTarget();
  const toggleElements = [eventTarget(), eventTarget()];
  const resizeElements = [{ name: "card" }, { name: "body" }, { name: "preview" }];
  const ResizeObserverClass = observerType();
  let renders = 0;
  return {
    options: { scrollElement, toggleElements, resizeElements, ResizeObserverClass,
      onRender: () => { renders += 1; }, ...overrides },
    renders: () => renders,
  };
}

test("passive card scroll, each details toggle and observed resize trigger the existing renderer", () => {
  const input = fixture();
  const { scrollElement, toggleElements, resizeElements, ResizeObserverClass } = input.options;
  const cleanup = bindPreviewLayout(input.options);
  assert.deepEqual(scrollElement.added[0].options, { passive: true });
  assert.equal(scrollElement.added[0].type, "scroll");
  const observer = ResizeObserverClass.instances[0];
  assert.deepEqual(observer.observed, resizeElements);
  assert.equal(input.renders(), 0);
  scrollElement.emit("scroll");
  toggleElements[0].emit("toggle");
  toggleElements[1].emit("toggle");
  observer.fire();
  assert.equal(input.renders(), 4);
  scrollElement.emit("mousemove");
  assert.equal(input.renders(), 4);
  cleanup();
});

test("idempotent cleanup removes only its listeners, disconnects once and guards late callbacks", () => {
  const input = fixture();
  const { scrollElement, toggleElements, ResizeObserverClass } = input.options;
  let unrelated = 0;
  scrollElement.addEventListener("scroll", () => { unrelated += 1; });
  const cleanup = bindPreviewLayout(input.options);
  const guarded = scrollElement.added[1].listener;
  const observer = ResizeObserverClass.instances[0];
  scrollElement.emit("scroll");
  assert.equal(input.renders(), 1);
  cleanup();
  cleanup();
  assert.equal(scrollElement.count("scroll"), 1);
  assert.equal(scrollElement.removed.length, 1);
  assert.ok(toggleElements.every((element) => element.count("toggle") === 0 && element.removed.length === 1));
  assert.equal(observer.disconnectCount, 1);
  scrollElement.emit("scroll");
  toggleElements[0].emit("toggle");
  observer.fire();
  guarded();
  assert.equal(input.renders(), 1);
  assert.equal(unrelated, 2);
});

test("a failed toggle registration removes earlier and partially registered listeners", () => {
  const error = new Error("toggle registration failed");
  const broken = eventTarget({ addError: error });
  const first = eventTarget();
  const input = fixture({ toggleElements: [first, broken] });
  assert.throws(() => bindPreviewLayout(input.options), (actual) => actual === error);
  assert.equal(input.options.scrollElement.count("scroll"), 0);
  assert.equal(first.count("toggle"), 0);
  assert.equal(broken.count("toggle"), 0);
  assert.equal(input.options.ResizeObserverClass.instances.length, 0);
  first.added[0].listener();
  broken.added[0].listener();
  assert.equal(input.renders(), 0);
});

test("observer construction failure rolls back all event registrations", () => {
  const error = new Error("observer unavailable");
  const input = fixture({ ResizeObserverClass: observerType({ constructError: error }) });
  assert.throws(() => bindPreviewLayout(input.options), (actual) => actual === error);
  assert.equal(input.options.scrollElement.count("scroll"), 0);
  assert.ok(input.options.toggleElements.every((element) => element.count("toggle") === 0));
  input.options.scrollElement.added[0].listener();
  assert.equal(input.renders(), 0);
});

test("failure while observing a later element disconnects and rolls back the whole binding", () => {
  const error = new Error("cannot observe body");
  const elements = [{ name: "card" }, { name: "body" }, { name: "preview" }];
  const ResizeObserverClass = observerType({ failOnObserve: elements[1], observeError: error });
  const input = fixture({ resizeElements: elements, ResizeObserverClass });
  assert.throws(() => bindPreviewLayout(input.options), (actual) => actual === error);
  const observer = ResizeObserverClass.instances[0];
  assert.deepEqual(observer.observed, elements.slice(0, 2));
  assert.equal(observer.disconnectCount, 1);
  assert.equal(input.options.scrollElement.count("scroll"), 0);
  assert.ok(input.options.toggleElements.every((element) => element.count("toggle") === 0));
  observer.fire();
  assert.equal(input.renders(), 0);
});

test("cleanup attempts every removal even if one fails, and disables callbacks before cleanup", () => {
  const error = new Error("cannot remove toggle");
  const first = eventTarget(), broken = eventTarget({ removeError: error });
  const input = fixture({ toggleElements: [first, broken] });
  const cleanup = bindPreviewLayout(input.options);
  assert.throws(cleanup, (actual) => actual instanceof AggregateError && actual.errors[0] === error);
  assert.equal(input.options.ResizeObserverClass.instances[0].disconnectCount, 1);
  assert.equal(input.options.scrollElement.count("scroll"), 0);
  assert.equal(first.count("toggle"), 0);
  broken.emit("toggle");
  assert.equal(input.renders(), 0);
  cleanup();
  assert.equal(broken.removed.length, 1);
});

test("registration errors remain available if rollback itself also fails", () => {
  const original = new Error("observe failed"), cleanupError = new Error("disconnect failed");
  const element = { name: "card" };
  const ResizeObserverClass = observerType({ failOnObserve: element, observeError: original, disconnectError: cleanupError });
  const input = fixture({ resizeElements: [element], ResizeObserverClass });
  assert.throws(() => bindPreviewLayout(input.options), (actual) => actual instanceof AggregateError
    && actual.errors[0] === original && actual.errors[1].errors[0] === cleanupError);
  assert.equal(input.options.scrollElement.count("scroll"), 0);
  assert.ok(input.options.toggleElements.every((item) => item.count("toggle") === 0));
  ResizeObserverClass.instances[0].fire();
  assert.equal(input.renders(), 0);
});
