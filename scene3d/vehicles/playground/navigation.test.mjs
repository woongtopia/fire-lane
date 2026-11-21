import test from "node:test";
import assert from "node:assert/strict";
import { createViewNavigation } from "./navigation.js";
import { syncGroundPanSpeed } from "./pan-scale.js";

function fixture({ beforeMove } = {}) {
  class Events {
    listeners = new Map();
    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(listener);
    }
    removeEventListener(type, listener) {
      this.listeners.get(type)?.delete(listener);
      if (!this.listeners.get(type)?.size) this.listeners.delete(type);
    }
    emit(type, options = {}) {
      const event = { target: document.body, defaultPrevented: false, ...options,
        preventDefault() { this.defaultPrevented = true; } };
      for (const listener of this.listeners.get(type) || []) listener(event);
      return event;
    }
  }
  class Point {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
    distanceTo(other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z); }
    addScaledVector(other, scale) { this.x += other.x * scale; this.y += other.y * scale; this.z += other.z * scale; }
  }
  const window = new Events(), document = new Events(), pending = new Map();
  let now = 0, next = 0, permitted = true, focused = true;
  window.performance = { now: () => now };
  window.requestAnimationFrame = (callback) => { pending.set(++next, callback); return next; };
  window.cancelAnimationFrame = (id) => pending.delete(id);
  Object.assign(document, { defaultView: window, hidden: false, body: {}, hasFocus: () => focused });
  document.activeElement = document.body;
  const camera = { position: new Point(0, 10, 10), up: new Point(0, 1, 0), fov: 44,
    matrix: { elements: [1, 0, 0] }, updateMatrixWorld() {} };
  const controls = { target: new Point(0, 0, 0), enabled: true, enablePan: true, panSpeed: 1.5,
    updates: 0, update() { this.updates++; } };
  const element = { ownerDocument: document, isConnected: true }, failures = [];
  const navigation = createViewNavigation({ camera, controls, element, canNavigate: () => permitted,
    beforeMove: beforeMove && (() => beforeMove(camera, controls)),
    onFailure: (error) => failures.push(error) });
  return { window, document, camera, controls, element, pending, navigation, failures,
    setPermitted: (value) => { permitted = value; }, setFocused: (value) => { focused = value; },
    key: (code, options = {}) => window.emit("keydown", { code, ...options }),
    release: (code, options = {}) => window.emit("keyup", { code, ...options }),
    elapseWithoutFrame(ms) { now += ms; },
    advance(ms) { now += ms; const jobs = [...pending.values()]; pending.clear(); jobs.forEach((fn) => fn(now)); },
    position: () => [camera.position.x, camera.position.y, camera.position.z],
    distance: () => controls.target.distanceTo({ x: 0, y: 0, z: 0 }),
  };
}

test("WASD moves camera and target on the ground in the current screen direction without changing view angle", () => {
  for (const [code, sign, axis] of [["KeyW", -1, "z"], ["KeyA", -1, "x"], ["KeyS", 1, "z"], ["KeyD", 1, "x"]]) {
    const f = fixture();
    assert.equal(f.key(code).defaultPrevented, true);
    f.advance(100);
    assert.equal(Math.sign(f.controls.target[axis]), sign);
    assert.equal(f.camera.position.y, 10);
    assert.equal(f.controls.target.y, 0);
    assert.equal(f.camera.position.x - f.controls.target.x, 0);
    assert.equal(f.camera.position.z - f.controls.target.z, 10);
    f.release(code);
    assert.equal(f.pending.size, 0);
    f.navigation.dispose();
  }
  const rotated = fixture();
  rotated.camera.matrix.elements = [0, 0, -1];
  rotated.key("KeyW"); rotated.advance(100);
  assert.ok(rotated.controls.target.x < 0);
  assert.equal(rotated.controls.target.z, 0);
  rotated.navigation.dispose();
});

test("held movement is frame-rate independent, normalized diagonally and scaled with orbit distance and mouse panSpeed", () => {
  const run = (fps, keys = ["KeyW"], scale = 1, speed = 1.5) => {
    const f = fixture();
    f.camera.position.y *= scale; f.camera.position.z *= scale; f.controls.panSpeed = speed;
    keys.forEach((key) => f.key(key));
    for (let i = 0; i < fps; i++) f.advance(1000 / fps);
    const distance = f.distance(); f.navigation.dispose(); return distance;
  };
  const single = run(60), expected = 2 * Math.hypot(10, 10) * Math.tan(44 * Math.PI / 360) * 1.5;
  assert.ok(Math.abs(single - expected) < 1e-10);
  assert.ok(Math.abs(run(30) - single) < 1e-10);
  assert.ok(Math.abs(run(60, ["KeyW", "KeyD"]) - single) < 1e-10);
  assert.ok(Math.abs(run(60, ["KeyW"], 2) - single * 2) < 1e-10);
  assert.ok(Math.abs(run(60, ["KeyW"], 1, 1) * 1.5 - single) < 1e-10);
  assert.ok(Math.abs(run(60, ["KeyW"], 1, 3) - single * 2) < 1e-10);
});

test("an elevated orbit target keeps WASD movement scaled to the ground instead of the nearby target", () => {
  const f = fixture({ beforeMove: syncGroundPanSpeed });
  f.camera.position.y = 61.1; f.camera.position.z = 10; f.controls.target.y = 56.1;
  const orbitDistance = f.camera.position.distanceTo(f.controls.target);
  f.key("KeyW"); f.advance(100);
  // 카메라에서 target을 향한 선은 지면에서 북쪽으로 122.2m 떨어진 곳에 닿는다.
  const groundDistance = Math.hypot(61.1, 122.2);
  const expected = 2 * groundDistance * Math.tan(44 * Math.PI / 360) * 3 * 0.1;
  assert.ok(Math.abs(-f.controls.target.z - expected) < 1e-10);
  assert.ok(-f.controls.target.z > 2 * orbitDistance * Math.tan(44 * Math.PI / 360) * 3 * 0.1);
  assert.equal(f.camera.position.y, 61.1);
  assert.equal(f.controls.target.y, 56.1);
  assert.ok(Math.abs(f.camera.position.distanceTo(f.controls.target) - orbitDistance) < 1e-12);
  f.navigation.dispose();
});

test("ground-scaled WASD has a 30m minimum range while preserving direction, diagonal speed and frame independence", () => {
  const run = (orbitDistance, fps = 60, keys = ["KeyW"], rotated = false) => {
    const f = fixture({ beforeMove: syncGroundPanSpeed });
    f.camera.position.y = orbitDistance; f.camera.position.z = 0;
    f.controls.panSpeed = 99; // 이전 거리의 배율이 남아 있어도 이동 직전에 갱신해야 한다.
    if (rotated) f.camera.matrix.elements = [0, 0, -1];
    keys.forEach((code) => f.key(code));
    for (let i = 0; i < fps; i++) f.advance(1000 / fps);
    const result = [f.controls.target.x, f.controls.target.z];
    assert.equal(f.camera.position.y, orbitDistance);
    assert.equal(f.controls.target.y, 0);
    assert.equal(f.camera.position.x, f.controls.target.x);
    assert.equal(f.camera.position.z, f.controls.target.z);
    f.navigation.dispose();
    return result;
  };
  const expected = 2 * 30 * Math.tan(44 * Math.PI / 360) * 3;
  for (const orbitDistance of [5, 15, 29, 30]) {
    const [east, south] = run(orbitDistance);
    assert.equal(east, 0);
    assert.ok(Math.abs(south + expected) < 1e-9);
  }
  assert.ok(Math.abs(Math.hypot(...run(5, 30)) - expected) < 1e-9);
  const diagonal = run(5, 60, ["KeyW", "KeyD"]);
  assert.ok(diagonal[0] > 0 && diagonal[1] < 0);
  assert.ok(Math.abs(Math.hypot(...diagonal) - expected) < 1e-9);
  const rotated = run(5, 60, ["KeyW"], true);
  assert.ok(Math.abs(rotated[0] + expected) < 1e-9);
  assert.equal(rotated[1], 0);
  assert.ok(Math.abs(Math.hypot(...run(60)) - expected * 2) < 1e-9);
});

test("beforeMove refreshes a changed view even for a short keyup before the first animation frame", () => {
  let calls = 0;
  const f = fixture({ beforeMove(camera, controls) { calls++; syncGroundPanSpeed(camera, controls); } });
  f.key("KeyW"); f.elapseWithoutFrame(80);
  assert.equal(calls, 0);
  // 키를 누른 뒤 시점 맞춤으로 관찰 중심이 바뀐 상황에서도 최신 지면 거리를 쓴다.
  f.camera.position.y = 61.1; f.camera.position.z = 10; f.controls.target.y = 56.1;
  f.release("KeyW");
  const expected = 2 * Math.hypot(61.1, 122.2) * Math.tan(44 * Math.PI / 360) * 3 * 0.08;
  assert.ok(Math.abs(-f.controls.target.z - expected) < 1e-10);
  assert.equal(calls, 1);
  assert.equal(f.controls.updates, 1);
  assert.equal(f.pending.size, 0);
  const stopped = f.position(); f.advance(500);
  assert.deepEqual(f.position(), stopped);
  assert.equal(calls, 1);
  f.navigation.dispose();
});

test("a beforeMove failure stops both frame and short-keyup movement before changing camera or target", () => {
  for (const finish of [(f) => f.advance(80), (f) => { f.elapseWithoutFrame(80); f.release("KeyW"); }]) {
    const error = new Error("pan scale failed");
    let calls = 0;
    const f = fixture({ beforeMove() { calls++; throw error; } });
    const before = f.position();
    f.key("KeyW"); finish(f);
    assert.deepEqual(f.position(), before);
    assert.equal(f.distance(), 0);
    assert.equal(f.controls.updates, 0);
    assert.deepEqual(f.failures, [error]);
    assert.equal(f.pending.size, 0);
    f.key("KeyW", { repeat: true }); f.advance(500);
    assert.equal(calls, 1);
    assert.equal(f.pending.size, 0);
    assert.deepEqual(f.position(), before);
    f.navigation.dispose();
  }
});

test("blocked or cancelled movement never invokes beforeMove", () => {
  for (const block of [(f) => f.setPermitted(false), (f) => { f.controls.enabled = false; },
    (f) => { f.controls.enablePan = false; }, (f) => { f.document.hidden = true; },
    (f) => f.setFocused(false), (f) => { f.element.isConnected = false; },
    (f) => { f.document.activeElement = { isContentEditable: true }; }]) {
    for (const held of [false, true]) {
      let calls = 0;
      const f = fixture({ beforeMove(camera, controls) { calls++; syncGroundPanSpeed(camera, controls); } });
      if (held) f.key("KeyW");
      block(f);
      if (!held) f.key("KeyW");
      f.advance(80); f.release("KeyW");
      assert.equal(calls, 0);
      assert.equal(f.distance(), 0);
      assert.equal(f.pending.size, 0);
      f.navigation.dispose();
    }
  }
  let calls = 0;
  const f = fixture({ beforeMove() { calls++; } });
  f.key("KeyW"); f.key("KeyS"); f.advance(80);
  assert.equal(calls, 0, "서로 반대인 방향키로 실제 이동이 없으면 배율도 갱신하지 않는다");
  f.navigation.dispose(); f.advance(80);
  assert.equal(calls, 0);
});

test("opposite keys cancel, repeat does not create multiple loops and one released diagonal key leaves the other active", () => {
  const f = fixture();
  f.key("KeyW"); f.key("KeyW", { repeat: true }); f.key("KeyS");
  assert.equal(f.pending.size, 1);
  f.advance(100); assert.equal(f.distance(), 0);
  f.release("KeyS"); f.key("KeyD"); f.advance(100);
  const x = f.controls.target.x;
  f.release("KeyD"); f.advance(100);
  assert.equal(f.controls.target.x, x);
  assert.ok(f.controls.target.z < -x);
  f.navigation.dispose();
});

test("a short press before the first animation frame still moves once on keyup without leaving a queued movement", () => {
  const f = fixture();
  f.key("KeyW"); f.elapseWithoutFrame(80);
  assert.equal(f.distance(), 0, "아직 RAF를 실행하지 않은 느린 렌더 상황이다");
  f.release("KeyW");
  const expected = 2 * Math.hypot(10, 10) * Math.tan(44 * Math.PI / 360) * 1.5 * 0.08;
  assert.ok(Math.abs(f.distance() - expected) < 1e-10);
  assert.equal(f.controls.updates, 1);
  assert.equal(f.pending.size, 0);
  const stopped = f.position(); f.advance(500);
  assert.deepEqual(f.position(), stopped);
  f.navigation.dispose();
});

test("press/release transitions apply only their elapsed directions and an interrupted unpainted press stays cancelled", () => {
  const f = fixture();
  f.key("KeyW"); f.elapseWithoutFrame(40); f.key("KeyD");
  assert.equal(f.controls.target.x, 0, "D를 누르기 전 시간을 대각선 이동으로 바꾸지 않는다");
  const firstLeg = -f.controls.target.z;
  f.elapseWithoutFrame(40); f.release("KeyW");
  assert.ok(Math.abs(f.controls.target.x - firstLeg / Math.SQRT2) < 1e-10);
  const north = f.controls.target.z;
  f.elapseWithoutFrame(40); f.release("KeyD");
  assert.equal(f.controls.target.z, north);
  assert.ok(Math.abs(f.controls.target.x - firstLeg * (1 + 1 / Math.SQRT2)) < 1e-10);
  f.navigation.dispose();
  for (const interrupt of [(g) => g.window.emit("blur"), (g) => g.setPermitted(false),
    (g) => g.document.emit("focusin", { target: { isContentEditable: true } })]) {
    const g = fixture(); g.key("KeyW"); g.elapseWithoutFrame(80); interrupt(g); g.release("KeyW");
    assert.equal(g.distance(), 0); assert.equal(g.pending.size, 0); g.navigation.dispose();
  }
});

test("text/selection/editable/resize focus, modifiers, composition and other editing keys are never consumed", () => {
  for (const options of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true },
    { isComposing: true }, { defaultPrevented: true }, { target: { isContentEditable: true } },
    ...["INPUT", "TEXTAREA", "SELECT", "resize"].map((tag) => ({ target: { closest: () => tag } }))]) {
    const f = fixture(), event = f.key("KeyW", options);
    f.advance(100);
    assert.equal(f.distance(), 0);
    assert.equal(event.defaultPrevented, Boolean(options.defaultPrevented));
    f.navigation.dispose();
  }
  for (const code of ["ArrowUp", "KeyQ", "KeyE", "Delete"]) {
    const f = fixture(); assert.equal(f.key(code).defaultPrevented, false);
    assert.equal(f.pending.size, 0); f.navigation.dispose();
  }
});

test("focus loss, input focus, visibility, pointer interaction and Escape stop immediately and require a fresh press", () => {
  for (const cancel of [
    (f) => f.window.emit("blur"), (f) => f.window.emit("pointerdown"),
    (f) => f.document.emit("visibilitychange"), (f) => f.document.emit("compositionstart"),
    (f) => f.document.emit("focusin", { target: { isContentEditable: true } }),
    (f) => f.window.emit("keydown", { key: "Escape" }),
    (f) => f.window.emit("keydown", { key: "Control", ctrlKey: true }),
  ]) {
    const f = fixture(); f.key("KeyW"); f.advance(16);
    const before = f.position(); cancel(f);
    assert.equal(f.pending.size, 0);
    f.key("KeyW", { repeat: true }); f.advance(1000);
    assert.deepEqual(f.position(), before);
    f.release("KeyW"); f.key("KeyW"); f.advance(16);
    assert.notDeepEqual(f.position(), before);
    f.navigation.dispose();
  }
});

test("editing state, disabled controls, hidden document and external focus prevent or stop held navigation", () => {
  for (const block of [(f) => f.setPermitted(false), (f) => { f.controls.enabled = false; },
    (f) => { f.controls.enablePan = false; }, (f) => { f.document.hidden = true; },
    (f) => f.setFocused(false), (f) => { f.element.isConnected = false; },
    (f) => { f.document.activeElement = { isContentEditable: true }; }]) {
    for (const held of [false, true]) {
      const f = fixture(); if (held) f.key("KeyW"); block(f);
      if (!held) assert.equal(f.key("KeyW").defaultPrevented, false);
      f.advance(100); assert.equal(f.distance(), 0); assert.equal(f.pending.size, 0);
      f.navigation.dispose();
    }
  }
});

test("long stalls are capped and disposal/render failures leave no animation running", () => {
  const f = fixture(); f.key("KeyW"); f.advance(10000);
  assert.ok(f.distance() < 2);
  const before = f.position();
  f.navigation.dispose(); f.navigation.dispose(); f.advance(1000);
  assert.deepEqual(f.position(), before);
  assert.equal(f.window.listeners.size, 0); assert.equal(f.document.listeners.size, 0);
  const failing = fixture();
  const error = new Error("render failed"); failing.controls.update = () => { throw error; };
  failing.key("KeyW"); failing.advance(16);
  assert.deepEqual(failing.failures, [error]); assert.equal(failing.pending.size, 0);
  failing.navigation.dispose();
});
