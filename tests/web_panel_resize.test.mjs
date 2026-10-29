/* 좌측 패널 너비 조절 회귀. node --test tests/web_panel_resize.test.mjs
   jsdom 에는 레이아웃·포인터 캡처가 없어 --panel-w 변수·저장·범위·키보드만 검사한다.
   실제 끌기 화면 확인은 로컬 서버의 브라우저에서 한다(DECISIONS §362). */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const { JSDOM } = createRequire(import.meta.url)("jsdom");
const dom = new JSDOM(`<!doctype html><body><aside id="panel"></aside><div id="map"></div></body>`);
globalThis.document = dom.window.document;
const { initPanelResize, clampPanelWidth, PANEL_WIDTH_DEFAULT, PANEL_WIDTH_MIN, PANEL_WIDTH_MAX, PANEL_WIDTH_STEP, PANEL_WIDTH_STORAGE_KEY } =
  await import("../web/js/ui/panel-resize.js");

const fakeStorage = (initial = {}) => {
  const data = { ...initial };
  return { getItem: key => (key in data ? data[key] : null), setItem: (key, value) => { data[key] = value; }, data };
};
const mouse = (type, init) => new dom.window.MouseEvent(type, { bubbles: true, ...init });
const key = name => new dom.window.KeyboardEvent("keydown", { key: name, bubbles: true });

test("범위: 숫자가 아니면 기본값, MIN~MAX 와 화면 60% 안으로 자른다", () => {
  assert.equal(clampPanelWidth("abc", 1600), PANEL_WIDTH_DEFAULT);
  assert.equal(clampPanelWidth(10, 1600), PANEL_WIDTH_MIN);
  assert.equal(clampPanelWidth(5000, 1600), PANEL_WIDTH_MAX);
  assert.equal(clampPanelWidth(5000, 800), 480, "화면 800px 이면 60% 인 480px 까지만");
  assert.equal(clampPanelWidth(300.4, 1600), 300);
});

test("초기화: 손잡이를 패널 뒤에 붙이고 저장된 너비를 --panel-w 로 적용한다", t => {
  const storage = fakeStorage({ [PANEL_WIDTH_STORAGE_KEY]: "400" });
  const resize = initPanelResize({ storage: () => storage, viewportWidth: () => 1600, view: null });
  t.after(() => resize.destroy());
  const panel = document.getElementById("panel"), handle = panel.nextElementSibling;
  assert.equal(handle.className, "panel-resizer");
  assert.equal(handle.getAttribute("role"), "separator");
  assert.equal(handle.getAttribute("aria-valuenow"), "400");
  assert.equal(document.documentElement.style.getPropertyValue("--panel-w"), "400px");
  assert.equal(resize.width, 400);
  assert.equal(initPanelResize({ storage: () => storage, viewportWidth: () => 1600, view: null }), null, "두 번 붙이지 않는다");
});

test("끌기: 눌러서 옮긴 만큼 넓어지고 놓으면 저장한다. 더블클릭은 기본값", t => {
  const storage = fakeStorage();
  const resize = initPanelResize({ storage: () => storage, viewportWidth: () => 1600, view: null });
  t.after(() => resize.destroy());
  const handle = resize.handle;
  handle.dispatchEvent(mouse("pointerdown", { clientX: 288, button: 0 }));
  assert.ok(document.body.classList.contains("panel-resizing"));
  handle.dispatchEvent(mouse("pointermove", { clientX: 388 }));
  assert.equal(resize.width, 388);
  assert.equal(storage.getItem(PANEL_WIDTH_STORAGE_KEY), null, "끄는 중에는 저장하지 않는다");
  handle.dispatchEvent(mouse("pointerup", { clientX: 388 }));
  assert.equal(storage.getItem(PANEL_WIDTH_STORAGE_KEY), "388");
  assert.ok(!document.body.classList.contains("panel-resizing"));
  handle.dispatchEvent(mouse("pointermove", { clientX: 900 }));
  assert.equal(resize.width, 388, "놓은 뒤의 이동은 무시한다");
  handle.dispatchEvent(mouse("pointerdown", { clientX: 388, button: 0 }));
  handle.dispatchEvent(mouse("pointermove", { clientX: 2000 }));
  handle.dispatchEvent(mouse("pointerup", { clientX: 2000 }));
  assert.equal(resize.width, PANEL_WIDTH_MAX, "최대 너비를 넘지 않는다");
  handle.dispatchEvent(mouse("dblclick", {}));
  assert.equal(resize.width, PANEL_WIDTH_DEFAULT);
  assert.equal(storage.getItem(PANEL_WIDTH_STORAGE_KEY), String(PANEL_WIDTH_DEFAULT));
});

test("키보드: ←/→ 는 16px, Home/End 는 양 끝. 저장소가 막혀도 조절은 된다", t => {
  const broken = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } };
  const resize = initPanelResize({ storage: () => broken, viewportWidth: () => 1600, view: null });
  t.after(() => resize.destroy());
  assert.equal(resize.width, PANEL_WIDTH_DEFAULT);
  resize.handle.dispatchEvent(key("ArrowRight"));
  assert.equal(resize.width, PANEL_WIDTH_DEFAULT + PANEL_WIDTH_STEP);
  resize.handle.dispatchEvent(key("ArrowLeft"));
  resize.handle.dispatchEvent(key("ArrowLeft"));
  assert.equal(resize.width, PANEL_WIDTH_DEFAULT - PANEL_WIDTH_STEP);
  resize.handle.dispatchEvent(key("End"));
  assert.equal(resize.width, PANEL_WIDTH_MAX);
  resize.handle.dispatchEvent(key("Home"));
  assert.equal(resize.width, PANEL_WIDTH_MIN);
  resize.handle.dispatchEvent(key("Tab"));
  assert.equal(resize.width, PANEL_WIDTH_MIN, "다른 키는 무시한다");
});

test("화면이 줄면 저장된 큰 너비도 60% 안으로 다시 자르고, 해제하면 변수와 손잡이를 지운다", () => {
  const storage = fakeStorage({ [PANEL_WIDTH_STORAGE_KEY]: "600" });
  let viewport = 1600;
  const listeners = new Map();
  const view = { addEventListener: (type, fn) => listeners.set(type, fn), removeEventListener: type => listeners.delete(type) };
  const resize = initPanelResize({ storage: () => storage, viewportWidth: () => viewport, view });
  assert.equal(resize.width, 600);
  viewport = 700;
  listeners.get("resize")();
  assert.equal(resize.width, 420);
  resize.destroy();
  assert.equal(document.querySelector(".panel-resizer"), null);
  assert.equal(document.documentElement.style.getPropertyValue("--panel-w"), "");
  assert.equal(listeners.size, 0);
});
