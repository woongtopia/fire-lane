import assert from "node:assert/strict";
import test from "node:test";
import { bindSceneLabelZoom } from "./label-zoom.js";

class WheelEvent extends Event {
  constructor(type, options = {}) {
    super(type, options);
    for (const key of ["deltaX", "deltaY", "deltaZ", "deltaMode", "clientX", "clientY",
      "screenX", "screenY", "ctrlKey", "altKey", "shiftKey", "metaKey", "button", "buttons"]) {
      this[key] = options[key] ?? (key.endsWith("Key") ? false : 0);
    }
  }
}

function fixture() {
  const canvas = new EventTarget(), container = new EventTarget();
  canvas.ownerDocument = { defaultView: { WheelEvent } };
  const labels = new Set();
  container.contains = (element) => labels.has(element);
  const controls = { enabled: true, enableZoom: true };
  const forwarded = [];
  let consume = true;
  canvas.addEventListener("wheel", (event) => {
    forwarded.push(event);
    if (consume) event.preventDefault();
  });
  const bound = bindSceneLabelZoom({ container, canvas, controls });
  function label(className, nested = false) {
    const element = {
      closest(selector) { return selector.split(", ").includes(`.${className}`) ? element : null; },
    };
    labels.add(element);
    return nested ? { closest: (selector) => element.closest(selector) } : element;
  }
  function wheel(target, overrides = {}) {
    const event = new WheelEvent("wheel", {
      cancelable: true, bubbles: true, deltaX: 1, deltaY: -120, deltaZ: 3, deltaMode: 1,
      clientX: 142, clientY: 268, screenX: 1200, screenY: 400,
      ctrlKey: true, altKey: true, shiftKey: true, metaKey: true, button: 0, buttons: 0,
      ...overrides,
    });
    Object.defineProperty(event, "target", { value: target });
    container.dispatchEvent(event);
    return event;
  }
  return { canvas, container, controls, forwarded, bound, label, wheel, labels,
    setConsume(value) { consume = value; } };
}

test("CCTV·차량 표식과 그 자식의 휠은 원래 델타·단위·수식키로 캔버스에 한 번 전달한다", () => {
  const f = fixture();
  for (const kind of ["camera-label", "vehicle-label"]) for (const nested of [false, true]) {
    const before = f.forwarded.length;
    const original = f.wheel(f.label(kind, nested));
    assert.equal(f.forwarded.length, before + 1);
    const actual = f.forwarded.at(-1);
    assert.equal(actual.target, f.canvas);
    assert.equal(actual.bubbles, false, "합성 휠은 container로 다시 올라가지 않는다");
    assert.equal(actual.cancelable, original.cancelable);
    assert.ok(original.defaultPrevented, "OrbitControls가 사용한 휠만 브라우저 기본 처리를 막는다");
    for (const key of ["deltaX", "deltaY", "deltaZ", "deltaMode", "clientX", "clientY",
      "screenX", "screenY", "ctrlKey", "altKey", "shiftKey", "metaKey", "button", "buttons"]) {
      assert.equal(actual[key], original[key], key);
    }
  }
  f.bound.dispose();
});

test("일반 캔버스·툴바·미리보기·다른 뷰의 표식은 전달하거나 스크롤을 취소하지 않는다", () => {
  const f = fixture(), outside = f.label("camera-label");
  f.labels.delete(outside);
  for (const target of [f.canvas, f.label("toolbar"), f.label("cctv-preview"), outside]) {
    assert.equal(f.wheel(target).defaultPrevented, false);
  }
  assert.equal(f.forwarded.length, 0);
  f.bound.dispose();
});

test("편집 중 꺼진 controls·줌 비활성·이미 처리된 휠은 다시 처리하지 않는다", () => {
  const f = fixture(), target = f.label("camera-label");
  f.controls.enabled = false;
  assert.equal(f.wheel(target).defaultPrevented, false);
  f.controls.enabled = true; f.controls.enableZoom = false;
  assert.equal(f.wheel(target).defaultPrevented, false);
  f.controls.enableZoom = true;
  const handled = new WheelEvent("wheel", { cancelable: true });
  Object.defineProperty(handled, "target", { value: target });
  handled.preventDefault();
  f.container.dispatchEvent(handled);
  assert.equal(f.forwarded.length, 0);
  f.bound.dispose();
});

test("원래 취소 불가능한 휠·캔버스가 사용하지 않은 휠은 취소하지 않는다", () => {
  const f = fixture(), target = f.label("vehicle-label");
  const noncancelable = f.wheel(target, { cancelable: false, deltaMode: 2 });
  assert.equal(noncancelable.defaultPrevented, false);
  assert.equal(f.forwarded.at(-1).cancelable, false);
  f.setConsume(false);
  assert.equal(f.wheel(target, { deltaMode: 0 }).defaultPrevented, false);
  assert.equal(f.forwarded.length, 2);
  f.bound.dispose();
});

test("표식 클릭은 기존 선택으로 남고 해제 뒤에는 휠 전달이 남지 않는다", () => {
  const f = fixture(), target = f.label("camera-label");
  let clicks = 0;
  f.container.addEventListener("click", () => clicks++);
  f.container.dispatchEvent(new Event("click"));
  assert.equal(clicks, 1);
  assert.equal(f.forwarded.length, 0);
  f.bound.dispose(); f.bound.dispose();
  assert.equal(f.wheel(target).defaultPrevented, false);
  assert.equal(f.forwarded.length, 0);
});
