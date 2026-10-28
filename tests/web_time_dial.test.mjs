/* 시계 다이얼 시각 선택기 회귀. node --test tests/web_time_dial.test.mjs
   끌기(pointer 좌표)는 jsdom 에 레이아웃이 없어 각도 계산 함수만 검사하고,
   눈금 클릭·시→분 전환·확인/취소는 실제 DOM 으로 검사한다. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const { JSDOM } = createRequire(import.meta.url)("jsdom");
const dom = new JSDOM(`<!doctype html><body></body>`);
globalThis.document = dom.window.document;
globalThis.MouseEvent = dom.window.MouseEvent;
const { createTimeDial, angleToIndex, pointToPolar, hourFromPolar, minuteFromPolar } = await import("../web/js/ui/time-dial.js");
const click = el => el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles:true }));

test("각도·반지름 → 시/분: 바깥 고리 1~12, 안쪽 고리 13~23·00, 분은 1분 단위", () => {
  assert.equal(angleToIndex(0, 12), 0);
  assert.equal(angleToIndex(89, 12), 3);
  assert.equal(angleToIndex(359, 12), 0);
  const up = pointToPolar(0, -100);
  assert.equal(Math.round(up.deg), 0); assert.equal(Math.round(up.r), 100);
  assert.equal(Math.round(pointToPolar(100, 0).deg), 90, "오른쪽이 3시 방향");
  assert.equal(hourFromPolar(0, 100), 12);
  assert.equal(hourFromPolar(90, 100), 3);
  assert.equal(hourFromPolar(0, 64), 0);
  assert.equal(hourFromPolar(90, 64), 15);
  assert.equal(hourFromPolar(330, 64), 23);
  assert.equal(minuteFromPolar(0), 0);
  assert.equal(minuteFromPolar(6 * 27), 27);
  assert.equal(minuteFromPolar(357), 0);
});

test("시 눈금을 누르면 분 선택으로 넘어가고 확인은 고른 시·분을 돌려준다", () => {
  const got = [];
  const dial = createTimeDial({ hours:9, minutes:5, onConfirm:v => got.push(v), onCancel:() => got.push("cancel") });
  const el = dial.el;
  assert.equal(el.querySelector(".time-dial-h").textContent, "09");
  assert.equal(el.querySelector(".time-dial-m").textContent, "05");
  assert.equal(dial.state.mode, "hour");
  assert.equal(el.querySelectorAll("[data-value]").length, 24, "24시간 두 겹 눈금");
  assert.ok(el.querySelector('[data-value="9"]').classList.contains("on"));
  click(el.querySelector('[data-value="14"]'));
  assert.equal(dial.state.h, 14);
  assert.equal(dial.state.mode, "minute", "시를 고르면 분으로 넘어간다");
  assert.equal(el.querySelectorAll("[data-value]").length, 12, "분 눈금은 5분 간격 12개");
  assert.ok(el.querySelector('[data-value="5"]').classList.contains("on"));
  click(el.querySelector('[data-value="25"]'));
  assert.equal(dial.state.m, 25);
  assert.equal(dial.state.mode, "minute", "분은 골라도 머문다");
  assert.equal(el.querySelector(".time-dial-h").textContent, "14");
  assert.equal(el.querySelector(".time-dial-m").textContent, "25");
  click(el.querySelector('[data-mode="hour"]'));
  assert.equal(dial.state.mode, "hour", "머리의 시를 누르면 시 선택으로 돌아간다");
  assert.ok(el.querySelector('[data-value="14"]').classList.contains("on"));
  click(el.querySelector("[data-act=dial-ok]"));
  assert.deepEqual(got, [{ hours:14, minutes:25 }]);
  click(el.querySelector("[data-act=dial-cancel]"));
  assert.equal(got.at(-1), "cancel");
});

test("1분 단위 값은 눈금이 없으므로 손잡이에 숫자를 보인다", () => {
  const dial = createTimeDial({ hours:1, minutes:0 });
  dial.setMode("minute");
  dial.setValue(27);
  assert.equal(dial.el.querySelector(".dial-knob-text")?.textContent, "27");
  dial.setValue(30);
  assert.equal(dial.el.querySelector(".dial-knob-text"), null);
});

test("취소·확인은 시:분 표시와 다이얼보다 위에 둔다(2026-10-27 사용자 요청)", () => {
  const { el } = createTimeDial({ hours:14, minutes:50 });
  const order = [...el.children].map(c => c.className);
  assert.deepEqual(order, ["time-dial-actions", "time-dial-head", "time-dial-face"]);
  const actions = el.querySelector(".time-dial-actions");
  assert.deepEqual([...actions.querySelectorAll("button")].map(b => b.textContent), ["취소", "확인"]);
  assert.equal(el.querySelector(".time-dial-foot"), null, "옛 아래쪽 버튼 줄은 없다");
});
