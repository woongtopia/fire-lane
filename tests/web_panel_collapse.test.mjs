/* 좌측 패널 접기 회귀. node --test tests/web_panel_collapse.test.mjs
   jsdom 에는 레이아웃·전환 효과가 없어 <html> class·버튼 속성·저장·해제만 검사한다.
   실제 밀려 들어가는 화면과 창 폭 연동은 로컬 서버의 브라우저에서 확인한다(DECISIONS §364). */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const { JSDOM } = createRequire(import.meta.url)("jsdom");
const dom = new JSDOM(`<!doctype html><body><aside id="panel"></aside><div class="panel-resizer"></div><div id="map"></div></body>`);
globalThis.document = dom.window.document;
const { initPanelCollapse, PANEL_COLLAPSED_STORAGE_KEY, PANEL_COLLAPSED_CLASS } = await import("../web/js/ui/panel-collapse.js");

const fakeStorage = (initial = {}) => {
  const data = { ...initial };
  return { getItem: key => (key in data ? data[key] : null), setItem: (key, value) => { data[key] = value; }, data };
};
const html = () => document.documentElement;
const click = el => el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));

test("초기화: 너비 손잡이 뒤에 접기 탭을 붙이고 기본은 펼친 상태다", t => {
  const storage = fakeStorage();
  const collapse = initPanelCollapse({ storage: () => storage });
  t.after(() => collapse.destroy());
  const button = document.querySelector(".panel-resizer").nextElementSibling;
  assert.equal(button, collapse.button);
  assert.equal(button.tagName, "BUTTON");
  assert.equal(button.type, "button");
  assert.equal(button.getAttribute("aria-controls"), "panel");
  assert.equal(button.getAttribute("aria-expanded"), "true");
  assert.equal(button.getAttribute("aria-label"), "패널 접기");
  assert.ok(button.querySelector('svg[aria-hidden="true"]'), "글자 없는 화살표 아이콘 탭이다");
  assert.equal(html().classList.contains(PANEL_COLLAPSED_CLASS), false);
  assert.equal(collapse.collapsed, false);
  assert.equal(initPanelCollapse({ storage: () => storage }), null, "두 번 붙이지 않는다");
});

test("클릭: <html> class 를 토글하고 이름·상태를 바꾸며 localStorage 에 남긴다", t => {
  const storage = fakeStorage(), changes = [];
  const collapse = initPanelCollapse({ storage: () => storage, onChange: value => changes.push(value) });
  t.after(() => collapse.destroy());
  click(collapse.button);
  assert.equal(html().classList.contains(PANEL_COLLAPSED_CLASS), true);
  assert.equal(collapse.button.getAttribute("aria-expanded"), "false");
  assert.equal(collapse.button.getAttribute("aria-label"), "패널 펼치기");
  assert.equal(collapse.button.title, "패널 펼치기");
  assert.equal(storage.data[PANEL_COLLAPSED_STORAGE_KEY], "1");
  click(collapse.button);
  assert.equal(html().classList.contains(PANEL_COLLAPSED_CLASS), false);
  assert.equal(collapse.button.getAttribute("aria-expanded"), "true");
  assert.equal(storage.data[PANEL_COLLAPSED_STORAGE_KEY], "0");
  assert.deepEqual(changes, [false, true, false], "초기 적용과 두 번의 클릭을 통지한다");
  assert.equal(collapse.toggle(), true);
  assert.equal(collapse.set(false), false);
  assert.equal(html().classList.contains(PANEL_COLLAPSED_CLASS), false);
});

test("복원: 저장된 접힘 상태로 시작하고 저장소 오류는 접기를 막지 않는다", t => {
  const stored = fakeStorage({ [PANEL_COLLAPSED_STORAGE_KEY]: "1" });
  const collapse = initPanelCollapse({ storage: () => stored });
  assert.equal(collapse.collapsed, true);
  assert.equal(html().classList.contains(PANEL_COLLAPSED_CLASS), true);
  collapse.destroy();
  assert.equal(html().classList.contains(PANEL_COLLAPSED_CLASS), false, "해제하면 class 도 지운다");
  assert.equal(document.querySelector(".panel-collapse-toggle"), null);

  const broken = initPanelCollapse({ storage: () => { throw new Error("storage blocked"); } });
  t.after(() => broken.destroy());
  click(broken.button);
  assert.equal(html().classList.contains(PANEL_COLLAPSED_CLASS), true, "저장이 막혀도 접힌다");
});

test("손잡이가 없으면 패널 바로 뒤에 붙고, 패널이 없으면 아무것도 하지 않는다", t => {
  const other = new JSDOM(`<!doctype html><body><aside id="panel"></aside></body>`);
  const panel = other.window.document.getElementById("panel");
  const collapse = initPanelCollapse({ panel, root: other.window.document.documentElement, storage: () => fakeStorage() });
  t.after(() => collapse.destroy());
  assert.equal(panel.nextElementSibling, collapse.button);
  assert.equal(initPanelCollapse({ panel: null }), null);
});
