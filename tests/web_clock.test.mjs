/* 지도 우상단 시계(현재 시간·발생 시간) 회귀. node --test tests/web_clock.test.mjs */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const { JSDOM } = createRequire(import.meta.url)("jsdom");
const { S } = await import("../web/js/state.js");
const { clockHTML, hhmm, initClock, refreshClock, incidentFromTime } = await import("../web/js/ui/clock.js");

const at = (h, m) => new Date(2026, 9, 27, h, m, 5);

test("현재 시간은 HH:MM 이고 발생 시간은 도착지 입력 시각, 없으면 미입력이다", () => {
  assert.equal(hhmm(at(9, 7)), "09:07");
  const empty = clockHTML(at(15, 36), null);
  assert.match(empty, /현재 시간/);
  assert.match(empty, /15:36/);
  assert.match(empty, /발생 시간/);
  assert.ok(!empty.includes("사건 입력"));
  assert.ok(/<span>발생 시간<\/span><svg class="hud-pencil"/.test(empty), "연필 아이콘은 글자 오른쪽이다");
  assert.match(empty, /미입력/);
  const filled = clockHTML(at(15, 36), at(14, 27).getTime());
  assert.match(filled, /14:27/);
  assert.ok(!filled.includes("미입력"));
  // 주행속도 자료가 없어 소요시간을 계산하지 않는다(DECISIONS). 도착 시각을 만들어 넣지 않는다.
  assert.ok(!filled.includes("예상 도착"));
});

test("시계는 #hud-clock 한 곳에 그리고 도착지 변경을 refreshClock 으로 바로 반영한다", async t => {
  const dom = new JSDOM(`<!doctype html><body><div id="hud-clock"></div></body>`);
  t.after(() => dom.window.close());
  const host = dom.window.document.getElementById("hud-clock");
  let now = at(15, 36);
  S.od = { incidentAt:null };
  const clock = initClock({ host, now:() => now });
  t.after(() => clock.stop());
  assert.match(host.textContent, /15:36/);
  assert.match(host.textContent, /미입력/);
  S.od.incidentAt = at(14, 27).getTime();
  refreshClock();
  assert.match(host.textContent, /14:27/);
  assert.ok(!host.textContent.includes("미입력"));
  now = at(15, 37);
  clock.render();
  assert.match(host.textContent, /15:37/);
  S.od.incidentAt = null;
  refreshClock();
  assert.match(host.textContent, /미입력/);
});

test("시계가 없는 화면에서는 refreshClock 과 initClock 이 조용히 넘어간다", () => {
  assert.equal(initClock({ host:null }), null);
  assert.doesNotThrow(() => refreshClock());
});

test("시:분 입력은 오늘 그 시각이고 지금보다 뒤면 어제로 본다", () => {
  const now = at(15, 36);
  assert.equal(incidentFromTime("14:27", now), new Date(2026, 9, 27, 14, 27).getTime());
  assert.equal(incidentFromTime("23:50", now), new Date(2026, 9, 26, 23, 50).getTime());
  assert.equal(incidentFromTime("1427", now), new Date(2026, 9, 27, 14, 27).getTime(), "콜론 없이 네 자리도 받는다");
  assert.equal(incidentFromTime("", now), null);
  assert.equal(incidentFromTime("25:00", now), null);
});

test("발생 시간을 누르면 시계 다이얼이 열리고 확인하면 직접 입력 시각으로 저장한다", async t => {
  const dom = new JSDOM(`<!doctype html><body><div id="hud-clock"></div></body>`);
  t.after(() => dom.window.close());
  const w = dom.window, host = w.document.getElementById("hud-clock");
  const prevDoc = globalThis.document, prevMouse = globalThis.MouseEvent;
  globalThis.document = w.document; globalThis.MouseEvent = w.MouseEvent;   // 다이얼이 SVG 를 만들 document
  t.after(() => { globalThis.document = prevDoc; globalThis.MouseEvent = prevMouse; });
  const click = el => el.dispatchEvent(new w.MouseEvent("click", { bubbles:true }));
  let now = at(15, 36);
  S.od = { incidentAt:null, incidentManual:false };
  const clock = initClock({ host, now:() => now });
  t.after(() => clock.stop());
  click(host.querySelector('[data-act="incident-edit"]'));
  const dial = host.querySelector(".time-dial");
  assert.ok(dial, "시계 다이얼이 열린다");
  assert.equal(dial.querySelector(".time-dial-h").textContent, "15", "비어 있으면 현재 시각으로 시작한다");
  assert.equal(dial.querySelector(".time-dial-m").textContent, "36");
  now = at(15, 37);
  clock.render();
  assert.ok(host.querySelector(".time-dial") === dial, "편집 중 1초 갱신이 다이얼을 지우지 않는다");
  assert.match(host.querySelector(".hud-now b").textContent, /15:37/);
  click(dial.querySelector('[data-value="14"]'));
  click(dial.querySelector('[data-value="25"]'));
  click(dial.querySelector("[data-act=dial-ok]"));
  assert.equal(S.od.incidentAt, new Date(2026, 9, 27, 14, 25).getTime());
  assert.equal(S.od.incidentManual, true);
  assert.equal(host.querySelector(".time-dial"), null, "저장하면 표시로 돌아간다");
  assert.match(host.textContent, /14:25/);
  assert.ok(!host.textContent.includes("직접"), "직접 입력 꼬리표는 표시하지 않는다");
  click(host.querySelector('[data-act="incident-edit"]'));
  assert.equal(host.querySelector(".time-dial-h").textContent, "15", "다시 열어도 기존 시각이 아니라 현재 시각으로 시작한다");
  assert.equal(host.querySelector(".time-dial-m").textContent, "37");
  click(host.querySelector("[data-act=dial-cancel]"));
  assert.equal(host.querySelector(".time-dial"), null);
  assert.equal(S.od.incidentAt, new Date(2026, 9, 27, 14, 25).getTime(), "취소는 바꾸지 않는다");
  click(host.querySelector('[data-act="incident-edit"]'));
  host.dispatchEvent(new w.KeyboardEvent("keydown", { key:"Escape", bubbles:true }));
  assert.equal(host.querySelector(".time-dial"), null, "Esc 로 닫는다");
});
