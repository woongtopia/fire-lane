import assert from "node:assert/strict";
import test from "node:test";
import { bindAppearanceControls } from "./appearance-controls.js";

function controlsFixture() {
  const attributes = new Map(), listeners = new Map();
  const button = {
    textContent: "",
    setAttribute(name, value) { attributes.set(name, value); },
    addEventListener(name, callback) { listeners.set(name, callback); },
    removeEventListener(name, callback) {
      if (listeners.get(name) === callback) listeners.delete(name);
    },
  };
  return { button, note: { textContent: "" }, legend: { hidden: false }, attributes,
    click() { listeners.get("click")?.(); } };
}

test("시나리오에서 표시 모드를 복원한 뒤에도 다음 버튼은 현재 모드의 반대로 전환한다", () => {
  const controls = controlsFixture();
  let mode = "realistic";
  const unbind = bindAppearanceControls({ ...controls, getView: () => ({
    getGisAppearance: () => mode, setGisAppearance: next => { mode = next; },
  }) });
  mode = "data";
  controls.click();
  assert.equal(mode, "realistic");
  assert.equal(controls.attributes.get("aria-pressed"), "true");
  unbind();
});

test("표시 버튼은 자료/현실감 전환과 범례를 동기화하고 해제 뒤 요청하지 않는다", () => {
  const controls = controlsFixture();
  let mode = "realistic", view = null;
  const requested = [];
  const unbind = bindAppearanceControls({ ...controls, getView: () => view });
  assert.equal(controls.attributes.get("aria-pressed"), "true");
  assert.equal(controls.button.textContent, "자료 색상 보기");
  assert.equal(controls.legend.hidden, true);
  controls.click();
  assert.deepEqual(requested, []);
  view = {
    setGisAppearance(next) { requested.push(next); mode = next; },
    getGisAppearance() { return mode; },
  };
  controls.click();
  assert.deepEqual(requested, ["data"]);
  assert.equal(controls.attributes.get("aria-pressed"), "false");
  assert.equal(controls.button.textContent, "현실감 보기");
  assert.match(controls.note.textContent, /대장 높이.*추정 높이/);
  assert.equal(controls.legend.hidden, false);
  controls.click();
  assert.deepEqual(requested, ["data", "realistic"]);
  assert.equal(controls.attributes.get("aria-pressed"), "true");
  assert.match(controls.note.textContent, /현장 미확인/);
  assert.equal(controls.legend.hidden, true);
  unbind();
  controls.click();
  assert.deepEqual(requested, ["data", "realistic"]);
});

test("재질 적용 후 렌더 오류가 나도 버튼은 실제 모드와 일치하고 오류를 보존한다", () => {
  const controls = controlsFixture();
  const failure = new Error("synthetic render failure");
  let mode = "realistic", failRender = true;
  const requested = [];
  const view = {
    setGisAppearance(next) {
      requested.push(next);
      mode = next;
      if (failRender) throw failure;
    },
    getGisAppearance() { return mode; },
  };
  const unbind = bindAppearanceControls({ ...controls, getView: () => view });
  assert.throws(() => controls.click(), (error) => error === failure);
  assert.equal(mode, "data");
  assert.equal(controls.attributes.get("aria-pressed"), "false");
  assert.equal(controls.button.textContent, "현실감 보기");
  assert.equal(controls.legend.hidden, false);
  failRender = false;
  controls.click();
  assert.deepEqual(requested, ["data", "realistic"]);
  assert.equal(controls.attributes.get("aria-pressed"), "true");
  assert.equal(controls.legend.hidden, true);
  unbind();
});
