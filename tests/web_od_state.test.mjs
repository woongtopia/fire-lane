/* 실제 OD 패널 이벤트 회귀. WebGL/카메라 이동만 스텁이며 검색·선택은
   실제 od.js/places.js를 실행한다. node --test tests/web_od_state.test.mjs */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";

// 프로젝트에 설치한 jsdom을 우선하며, 개발 환경의 NODE_PATH도 지원한다.
const { JSDOM } = createRequire(import.meta.url)("jsdom");
globalThis.CONFIG = vm.runInNewContext(
  readFileSync(new URL("../web/config.js", import.meta.url), "utf8") + "\nCONFIG;");
const { S } = await import("../web/js/state.js");
let caseId = 0;

const point = (name, c) => ({ type:"Feature", properties:{ name, addr:"검수용 합성 주소" },
  geometry:{ type:"Point", coordinates:c } });

async function setup(t){
  const dom = new JSDOM('<!doctype html><body><div id="od"></div></body>');
  const w = dom.window;
  globalThis.document = w.document;
  globalThis.maplibregl = { LngLat:class { distanceTo(){ return 100; } } };
  const noop = () => {};
  w.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, {
    get:(_target, key) => key === "getImageData"
      ? () => ({ data:new Uint8ClampedArray(4), width:1, height:1 }) : noop,
  });
  const sources = new Map(), events = new Map();
  S.map = {
    addSource:id => sources.set(id, { setData:noop }),
    getSource:id => sources.get(id), addLayer:noop,
    hasImage:() => false, addImage:noop, getLayer:() => null,
    getZoom:() => 17, flyTo:noop, fitBounds:noop,
    on:(event, cb) => events.set(event, cb),
  };
  S.DATA = {
    poiRaw:[point("동명펍", [126.92, 35.15]), point("커피내음", [126.921, 35.151])],
    bldRaw:[], segRaw:[],
    sta:{ features:[{ type:"Feature",
      properties:{ "소방서 및 안전센터명":"동부소방서_지산119센터", "주소":"검수용 센터 주소" },
      geometry:{ type:"Point", coordinates:[126.923, 35.152] } }] },
  };
  // 모듈의 OD 상태만 테스트별로 분리한다. 소스 코드를 복제/변환하지 않는다.
  const { initOD } = await import(new URL(
    `../web/js/ui/od.js?od-state-test=${++caseId}`, import.meta.url));
  initOD();
  t.after(() => w.close());
  const find = selector => w.document.querySelector(selector);
  const input = (role, value) => {
    const el = find(`.od-in[data-role="${role}"]`);
    el.focus(); el.value = value;
    el.dispatchEvent(new w.Event("input", { bubbles:true }));
    return el;
  };
  const mapClick = () => events.get("click")({
    lngLat:{ lng:126.93, lat:35.16 }, point:{ x:100, y:100 },
  });
  return { w, find, input, mapClick };
}

test("다른 칸을 검색하면 이전 출발 목록이 닫히며 도착 결과만 선택된다", async t => {
  const { find, input } = await setup(t);
  input("from", "동명");
  const staleFromRow = find(".od-field.from .od-row");
  assert.equal(staleFromRow.querySelector(".nm").textContent, "동명펍");
  input("to", "커피");
  assert.equal(find(".od-field.from .od-drop").classList.contains("show"), false);
  // 이전 DOM 참조로 클릭이 들어와도 다른 칸/검색 결과로 해석하지 않는다.
  staleFromRow.click();
  assert.equal(S.od.from, null);
  assert.equal(S.od.to, null);
  find(".od-field.to .od-row").click();
  assert.equal(S.od.from, null);
  assert.equal(S.od.to.name, "커피내음");
  assert.deepEqual(S.od.to.c, [126.921, 35.151]);
});

test("다른 입력칸으로 포커스 이동 뒤 Enter가 이전 칸 결과를 선택하지 않는다", async t => {
  const { w, find, input } = await setup(t);
  input("from", "동명");
  const to = find('.od-in[data-role="to"]');
  to.focus();
  to.dispatchEvent(new w.KeyboardEvent("keydown", { key:"Enter", bubbles:true }));
  assert.equal(S.od.from, null);
  assert.equal(S.od.to, null);
});

test("자기 입력칸의 검색 결과는 키보드로 선택할 수 있다", async t => {
  const { w, input } = await setup(t);
  const from = input("from", "동명");
  from.dispatchEvent(new w.KeyboardEvent("keydown", { key:"ArrowDown", bubbles:true }));
  from.dispatchEvent(new w.KeyboardEvent("keydown", { key:"Enter", bubbles:true }));
  assert.equal(S.od.from.name, "동명펍");
  assert.equal(S.od.to, null);
});

for(const role of ["from", "to"]){
  for(const source of ["station", "search"]){
    test(`${role}: 지도 지정 대기 중 ${source} 선택이 완료되면 다음 지도 클릭을 무시한다`, async t => {
      const { find, input, mapClick } = await setup(t);
      find(`[data-act="pick"][data-role="${role}"]`).click();
      assert.equal(S.od.picking, role);
      if(source === "station") find(`[data-act="sta"][data-role="${role}"]`).click();
      else input(role, "동명");
      find(`.od-field.${role} .od-row`).click();
      const chosen = structuredClone(S.od[role]);
      assert.equal(chosen.src, source);
      assert.equal(S.od.picking, null);
      assert.equal(document.body.classList.contains("od-picking"), false);
      assert.equal(find(`.od-field.${role}`).classList.contains("picking"), false);
      mapClick();
      assert.deepEqual(S.od[role], chosen);
    });
  }
}

test("지도 클릭으로 지정한 경우도 대기를 종료하며 다음 클릭이 위치를 바꾸지 않는다", async t => {
  const { find, mapClick } = await setup(t);
  find('[data-act="pick"][data-role="from"]').click();
  mapClick();
  assert.equal(S.od.from.src, "map");
  assert.equal(S.od.picking, null);
  const chosen = structuredClone(S.od.from);
  mapClick();
  assert.deepEqual(S.od.from, chosen);
});

test("도로 밖의 119센터는 경로 성공 대신 도달 미확인으로 안내한다", async t => {
  const { find, input } = await setup(t);
  S.DATA.segRaw = [{ type:"Feature", properties:{ seg_uid:"a", verdict:"clear", length_m:100 },
    geometry:{ type:"LineString", coordinates:[[126.92, 35.15], [126.921, 35.15]] } }];
  const { initRoute } = await import("../web/js/ui/route.js");
  initRoute({ a:{ passable:1, cost:100 } });
  find('[data-act="sta"][data-role="from"]').click();
  find(".od-field.from .od-row").click();
  input("to", "동명");
  find(".od-field.to .od-row").click();
  assert.equal(find(".od-route b").textContent, "도달 미확인");
  assert.match(find(".od-route").textContent, /도로 중심선/);
  assert.equal(find(".od-rt-top"), null);
});
