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

async function setup(t,{demo=false,url="http://localhost/"}={}){
  const dom = new JSDOM('<!doctype html><body><div id="map"><div id="canvas"><canvas></canvas></div></div><div id="od"></div></body>', {url});
  const w = dom.window;
  globalThis.document = w.document;
  globalThis.location = w.location;
  globalThis.maplibregl = { LngLat:class { distanceTo(){ return 100; } } };
  const noop = () => {};
  w.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, {
    get:(_target, key) => key === "getImageData"
      ? () => ({ data:new Uint8ClampedArray(4), width:1, height:1 }) : noop,
  });
  const sources = new Map(), events = new Map(), frames = [], layers = new Map(), jumps = [];
  S.map = {
    getCanvasContainer:() => w.document.getElementById("canvas"),
    project:([lng,lat]) => ({x:(lng-126.91)*10000,y:(35.16-lat)*10000}),
    addSource:(id, source) => sources.set(id, {
      data:source.data, setData(fc){ this.data = fc; },
    }),
    getSource:id => sources.get(id), addLayer:layer => layers.set(layer.id, structuredClone(layer)),
    hasImage:() => false, addImage:noop, getLayer:id => layers.get(id),
    getPaintProperty:(id, key) => layers.get(id)?.paint?.[key],
    setPaintProperty:(id, key, value) => { (layers.get(id).paint ||= {})[key] = value; },
    getLayoutProperty:(id, key) => layers.get(id)?.layout?.[key],
    getStyle:() => ({ layers:[...layers.values()] }),
    setLayoutProperty:(id, key, value) => {
      const layer = layers.get(id);
      layer.layout = { ...layer.layout, [key]:value };
    },
    getCenter:() => [126.92, 35.15], getPitch:() => 12, getBearing:() => 8,
    jumpTo:camera => jumps.push(camera), resize:noop,
    getZoom:() => 17, flyTo:noop, fitBounds:(bounds, options) => frames.push({ bounds, options }),
    on:(event, cb) => events.set(event, cb),
    fire:(event) => events.get(event)?.(),
    off:(event, cb) => {if(events.get(event) === cb) events.delete(event);},
  };
  S.DATA = {
    poiRaw:[point("동명펍", [126.92, 35.15]), point("커피내음", [126.921, 35.151])],
    bldRaw:[], segRaw:[],
    sta:{ features:[{ type:"Feature",
      properties:{ "소방서 및 안전센터명":"동부소방서_지산119센터", "주소":"검수용 센터 주소" },
      geometry:{ type:"Point", coordinates:[126.9208, 35.1501] } }] },
  };
  // 모듈의 OD 상태만 테스트별로 분리한다. 소스 코드를 복제/변환하지 않는다.
  const { initOD } = await import(new URL(
    `../web/js/ui/od.js?od-state-test=${++caseId}`, import.meta.url));
  const {createDemoRouteView} = demo ? await import("../web/js/demo/controller.js") : {};
  initOD(demo ? {routeView:ctx => createDemoRouteView(ctx,{autoStart:false})} : {});
  t.after(() => w.close());
  const find = selector => w.document.querySelector(selector);
  const input = (role, value) => {
    const el = find(`.od-in[data-role="${role}"]`);
    el.focus(); el.value = value;
    el.dispatchEvent(new w.Event("input", { bubbles:true }));
    return el;
  };
  const mapClick = (c = [126.93, 35.16]) => events.get("click")({
    lngLat:{ lng:c[0], lat:c[1] }, point:{ x:100, y:100 },
  });
  return { w, find, input, mapClick, sources, frames, layers, jumps };
}

async function roadFixture({ verdict = "clear" } = {}){
  S.DATA.segRaw = [{ type:"Feature",
    properties:{ seg_uid:"a", verdict, road_name:"검수도로", length_m:100 },
    geometry:{ type:"LineString", coordinates:[[126.92, 35.15], [126.921, 35.15]] } }];
  const { initRoute } = await import("../web/js/ui/route.js");
  initRoute({ a:{ passable:verdict === "blocked" ? 0 : 1, cost:100 } });
}

async function entranceFixture(){
  // 도착 상호의 최근접 골목은 차단됐지만 골목 끝이 넓은 도로와 연결된다.
  S.DATA.segRaw = [
    { type:"Feature", properties:{ seg_uid:"alley", verdict:"blocked", road_name:"검수골목", length_m:30 },
      geometry:{ type:"LineString", coordinates:[[126.92, 35.14996], [126.9203, 35.14996]] } },
    { type:"Feature", properties:{ seg_uid:"main", verdict:"clear", road_name:"검수대로", length_m:70 },
      geometry:{ type:"LineString", coordinates:[[126.9203, 35.14996], [126.921, 35.14996]] } },
  ];
  const { initRoute } = await import("../web/js/ui/route.js");
  initRoute({ alley:{ passable:0, cost:null }, main:{ passable:1, cost:70 } });
}

async function comparisonFixture(){
  // 발표 화면도 실제 도로 자료와 배포 비용표로 계산한다. CCTV 결과는 명시적 가정이다.
  S.DATA.segRaw = JSON.parse(readFileSync(new URL("../web/data/segments.geojson", import.meta.url))).features;
  const costs = JSON.parse(readFileSync(new URL("../web/data/route_vehicle.json", import.meta.url)));
  const { initRoute } = await import("../web/js/ui/route.js");
  initRoute(costs);
  S.map.addSource("seg", {type:"geojson",data:{type:"FeatureCollection",features:S.DATA.segRaw}});
  S.map.addLayer({id:"seg-l",type:"line",source:"seg",layout:{visibility:"visible"},
    paint:{"line-width":2,"line-color":["match",["get","verdict"],
      "clear","#4ad18f","needs_cv","#ffab2e","blocked","#ff4d3d","#5a6272"]}});
  return costs;
}

function chooseStation(find, role = "from"){
  find(`[data-act="sta"][data-role="${role}"]`).click();
  find(`.od-field.${role} .od-row`).click();
}

function chooseShop({ find, input }, role = "to", query = "동명"){
  input(role, query);
  find(`.od-field.${role} .od-row`).click();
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

test("도로 밖 119센터의 도로상 경로와 시설 접근 미확인을 분리해 표시한다", async t => {
  const ui = await setup(t);
  await roadFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  assert.match(ui.find(".od-rt-top b").textContent, /^도로상 경로 80 m$/);
  assert.match(ui.find(".od-rt-eta").textContent, /^도로 구간/);
  assert.equal(ui.find(".od-access-warning b").textContent, "시설 접근 미확인");
  assert.match(ui.find(".od-access-warning").textContent, /출발 11 m/);
  assert.match(ui.find(".od-access-warning").textContent, /주행 경로가 아닙니다/);
  assert.match(ui.find(".od-access-warning").textContent, /거리·시간에서 제외/);
  assert.match(ui.find(".od-field.from .od-road-note").textContent, /도로 연결 후보 · 자동 · 검수도로/);
  assert.equal(S.od.from.roadC, undefined);
});

test("진입 제한 골목의 연결 입구까지 자동 경로를 표시하며 제외 거리와 시설 위치 차이를 구분한다", async t => {
  const ui = await setup(t);
  await entranceFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  assert.equal(ui.find(".od-rt-top b").textContent, "골목 입구까지 경로 50 m");
  assert.match(ui.find(".od-field.to .od-road-note").textContent, /연결된 골목 입구 · 자동 · 검수대로/);
  assert.equal(ui.find('[data-act="pick-road"][data-role="to"]').textContent, "도착 도로 수정");
  assert.match(ui.find(".od-access-entry").textContent, /도착 검수골목 진입 제한/);
  assert.match(ui.find(".od-access-entry").textContent, /입구까지만 차량 경로/);
  assert.match(ui.find(".od-access-entry").textContent, /대상 도로 지점까지 30 m는 차량 경로·시간에서 제외/);
  assert.match(ui.find(".od-access-entry").textContent, /도로와 시설 위치 차이 4 m는 접근 미확인/);
  assert.match(ui.find(".od-access-warning").textContent, /출발 16 m/);
  assert.equal(S.od.to.name, "동명펍");
  assert.deepEqual(S.od.to.c, [126.92, 35.15]);
  assert.equal(S.od.to.roadC, undefined);
  assert.deepEqual(ui.sources.get("od").data.features[1].geometry.coordinates, S.od.to.c);
  // 자동 입구는 원래 시설 두 점보다 남쪽이다. 시설과 도로 지점을 모두 화면에 넣는다.
  assert.deepEqual(ui.frames.at(-1).bounds, [[126.92, 35.14996], [126.9208, 35.1501]]);
});

test("직접 고른 차단 도로는 자동 입구로 바꾸지 않으며 자동 후보 복귀 때만 입구를 제안한다", async t => {
  const ui = await setup(t);
  await entranceFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  ui.mapClick([126.9201, 35.14996]);
  assert.equal(ui.find(".od-rt-top"), null);
  assert.match(ui.find(".od-route.bad").textContent, /통행 불가/);
  assert.match(ui.find(".od-field.to .od-road-note").textContent, /직접 지정한 도로 · 검수골목/);
  assert.deepEqual(S.od.to.roadC, [126.9201, 35.14996]);
  assert.deepEqual(S.od.to.c, [126.92, 35.15]);
  ui.find('[data-act="reset-road"][data-role="to"]').click();
  assert.equal(S.od.to.roadC, undefined);
  assert.equal(ui.find(".od-rt-top b").textContent, "골목 입구까지 경로 50 m");
  assert.match(ui.find(".od-field.to .od-road-note").textContent, /연결된 골목 입구 · 자동/);
});

test("입구 후보를 자동 선택한 장소를 맞바꿔도 원래 시설과 출발 접근 설명을 보존한다", async t => {
  const ui = await setup(t);
  await entranceFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  const origin = structuredClone(S.od.from), destination = structuredClone(S.od.to);
  ui.find('[data-act="swap"]').click();
  assert.deepEqual(S.od.from, destination);
  assert.deepEqual(S.od.to, origin);
  assert.equal(ui.find(".od-rt-top b").textContent, "골목 입구부터 경로 50 m");
  assert.match(ui.find(".od-field.from .od-road-note").textContent, /연결된 골목 입구 · 자동/);
  assert.match(ui.find(".od-access-entry").textContent, /출발 검수골목 진입 제한/);
  assert.match(ui.find(".od-access-entry").textContent, /입구에서 차량 경로가 시작/);
});

test("자동 입구 경로를 비우면 입구와 미확인 접근 표시도 남기지 않는다", async t => {
  const ui = await setup(t);
  await entranceFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  assert.ok(ui.find(".od-access-entry"));
  ui.find('[data-act="reset"]').click();
  assert.equal(S.od.from, null);
  assert.equal(S.od.to, null);
  assert.equal(ui.find(".od-route"), null);
  assert.equal(ui.find(".od-access-entry"), null);
  for(const source of ["od-route", "od-access", "od-road-points"])
    assert.deepEqual(ui.sources.get(source).data.features, []);
});

test("도로 지점을 직접 지정해도 시설 좌표와 이름을 보존하고 접근 검증으로 표시하지 않는다", async t => {
  const ui = await setup(t);
  await roadFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  const original = structuredClone(S.od.from);
  ui.find('[data-act="pick-road"][data-role="from"]').click();
  assert.equal(S.od.picking, "from");
  assert.equal(S.od.pickMode, "road");
  assert.match(ui.find(".od-field.from .od-road-note").textContent, /차량 출입구와 연결되는 도로/);
  ui.mapClick([126.9205, 35.15005]);
  assert.deepEqual(S.od.from.c, original.c);
  assert.equal(S.od.from.name, original.name);
  assert.equal(S.od.from.src, original.src);
  assert.ok(Math.abs(S.od.from.roadC[0] - 126.9205) < 1e-9);
  assert.equal(S.od.from.roadC[1], 35.15);
  assert.equal(S.od.picking, null);
  assert.equal(S.od.pickMode, null);
  assert.deepEqual(ui.sources.get("od").data.features[0].geometry.coordinates, original.c);
  assert.match(ui.find(".od-field.from .od-road-note").textContent, /직접 지정한 도로/);
  assert.equal(ui.find(".od-access-warning b").textContent, "시설 접근 미확인");
  assert.match(ui.find(".od-rt-top b").textContent, /50 m/);
  const chosen = structuredClone(S.od.from);
  ui.mapClick([126.9202, 35.15]);
  assert.deepEqual(S.od.from, chosen);
});

test("직접 지정한 도로를 자동 후보로 되돌리면 옛 도로 좌표와 지도 대기를 지운다", async t => {
  const ui = await setup(t);
  await roadFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  ui.find('[data-act="pick-road"][data-role="from"]').click();
  ui.mapClick([126.9205, 35.15]);
  ui.find('[data-act="pick-road"][data-role="from"]').click();
  ui.find('[data-act="reset-road"][data-role="from"]').click();
  assert.equal(S.od.from.roadC, undefined);
  assert.equal(S.od.picking, null);
  assert.equal(ui.find('[data-act="reset-road"][data-role="from"]'), null);
  assert.match(ui.find(".od-rt-top b").textContent, /80 m/);
  assert.match(ui.find(".od-field.from .od-road-note").textContent, /자동/);
});

test("맞바꾸기는 장소에 연결된 도로 지점도 옮기며 이전 지도 지정 대기를 종료한다", async t => {
  const ui = await setup(t);
  await roadFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  ui.find('[data-act="pick-road"][data-role="from"]').click();
  ui.mapClick([126.9205, 35.15]);
  const origin = structuredClone(S.od.from), destination = structuredClone(S.od.to);
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  ui.find('[data-act="swap"]').click();
  assert.deepEqual(S.od.from, destination);
  assert.deepEqual(S.od.to, origin);
  assert.equal(S.od.picking, null);
  assert.equal(document.body.classList.contains("od-picking"), false);
  assert.match(ui.find(".od-field.to .od-road-note").textContent, /직접 지정/);
  ui.mapClick();
  assert.deepEqual(S.od.to, origin);
});

test("새 장소 검색 선택은 이전 도로 지정을 제거하고 다른 칸의 지도 대기도 취소한다", async t => {
  const ui = await setup(t);
  await roadFixture();
  chooseStation(ui.find);
  chooseShop(ui);
  ui.find('[data-act="pick-road"][data-role="from"]').click();
  ui.mapClick([126.9205, 35.15]);
  ui.find('[data-act="pick-road"][data-role="to"]').click();
  chooseShop(ui, "from", "커피");
  assert.equal(S.od.from.name, "커피내음");
  assert.equal(S.od.from.roadC, undefined);
  assert.equal(S.od.picking, null);
  ui.mapClick();
  assert.equal(S.od.to.name, "동명펍");
});

test("Esc는 도로 지정 모드만 취소하고 기존 장소와 도로를 보존한다", async t => {
  const ui = await setup(t);
  await roadFixture();
  chooseStation(ui.find);
  ui.find('[data-act="pick-road"][data-role="from"]').click();
  ui.mapClick([126.9205, 35.15]);
  const previous = structuredClone(S.od.from);
  ui.find('[data-act="pick-road"][data-role="from"]').click();
  document.dispatchEvent(new ui.w.KeyboardEvent("keydown", { key:"Escape", bubbles:true }));
  assert.equal(S.od.picking, null);
  assert.equal(S.od.pickMode, null);
  assert.deepEqual(S.od.from, previous);
  ui.mapClick();
  assert.deepEqual(S.od.from, previous);
});

test("도로 자료가 없으면 지정 실패를 알리고 기존 시설 지점을 보존한다", async t => {
  const ui = await setup(t);
  const { initRoute } = await import("../web/js/ui/route.js");
  initRoute(null);
  chooseStation(ui.find);
  const original = structuredClone(S.od.from);
  ui.find('[data-act="pick-road"][data-role="from"]').click();
  ui.mapClick();
  assert.deepEqual(S.od.from, original);
  assert.match(ui.find(".od-field.from .od-road-note").textContent, /선택할 도로 자료가 없습니다/);
  ui.find('[data-act="pick-road"][data-role="from"]').click();
  assert.equal(S.od.picking, null);
});

test("최근접 도로가 차단된 경우 도로 경로 실패와 시설 접근 미확인을 각각 표시한다", async t => {
  const ui = await setup(t);
  await roadFixture({ verdict:"blocked" });
  chooseStation(ui.find);
  chooseShop(ui);
  assert.equal(ui.find(".od-route.bad b").textContent, "도로상 경로 없음");
  assert.equal(ui.find(".od-rt-top"), null);
  assert.equal(ui.find(".od-access-warning b").textContent, "시설 접근 미확인");
});

for(const action of ["clear", "reset"]){
  test(`${action}: 장소를 지우면 도로 지정과 경로·접근 선도 지운다`, async t => {
    const ui = await setup(t);
    await roadFixture();
    chooseStation(ui.find);
    chooseShop(ui);
    ui.find('[data-act="pick-road"][data-role="from"]').click();
    ui.mapClick([126.9205, 35.15]);
    ui.find('[data-act="pick-road"][data-role="from"]').click();
    ui.find(`[data-act="${action}"]${action === "clear" ? '[data-role="from"]' : ""}`).click();
    assert.equal(S.od.from, null);
    assert.equal(S.od.picking, null);
    assert.equal(ui.find(".od-route"), null);
    assert.equal(ui.find(".od-access-warning"), null);
    for(const source of ["od-route", "od-access", "od-road-points"])
      assert.deepEqual(ui.sources.get(source).data.features, []);
  });
}

test("좁은 창은 위쪽 패널을 제외한 지도 영역에 시설과 도로 지점을 맞춘다", async t => {
  const ui = await setup(t);
  await roadFixture();
  const panel = document.createElement("aside");
  panel.id = "panel";
  panel.getBoundingClientRect = () => ({ width:500, height:400, top:0, bottom:400, left:0, right:500 });
  document.body.appendChild(panel);
  S.map.getContainer = () => ({ getBoundingClientRect:() => ({ width:500, height:900, top:0, bottom:900, left:0, right:500 }) });
  chooseStation(ui.find);
  chooseShop(ui);
  assert.deepEqual(ui.frames.at(-1).options.padding, {top:424, bottom:24, left:24, right:24});
  assert.equal(ui.frames.at(-1).options.pitch, 0, "좁은 지도 영역은 기울기 없이 양끝을 보여준다");
  S.map.getContainer = () => ({ getBoundingClientRect:() => ({ width:500, height:500, top:400, bottom:900, left:0, right:500 }) });
  chooseShop(ui);
  assert.deepEqual(ui.frames.at(-1).options.padding, {top:24, bottom:24, left:24, right:24},
    "지도가 패널 아래로 분리되면 패널 높이를 두 번 더하지 않는다");
});

test("기본 OD는 이전 데모 URL에서도 비교 버튼·가정·전용 레이어를 만들지 않는다", async t => {
  const ui = await setup(t,{url:"http://localhost/?demo=station-detour&present=1"});
  await roadFixture();
  assert.equal(ui.find('[data-act="demo"]'),null);
  assert.equal(ui.find('[data-act="compare"]'),null);
  assert.equal(ui.find(".route-overlay"),null);
  assert.equal([...ui.sources.keys()].filter(id => id.startsWith("compare-")).length,0);
  assert.equal(S.od.from,null);
  assert.equal(S.od.to,null);
  chooseStation(ui.find);
  chooseShop(ui);
  assert.ok(ui.sources.get("od-route").data.features.length,"기본 단일 경로는 계속 동작한다");
});

test("발표 예시는 대인센터부터 같은 남쪽 교차점까지 1.54km와 1.60km를 비교하고 센터 접근을 분리한다", async t => {
  const ui = await setup(t,{demo:true});
  await comparisonFixture();
  const originalRoad = structuredClone({data:ui.sources.get("seg").data,paint:ui.layers.get("seg-l").paint});
  ui.find('[data-act="demo"]').click();
  assert.equal(ui.layers.get("seg-l").layout.visibility, "none", "비교 중 도로 판정색만 숨긴다");
  assert.deepEqual({data:ui.sources.get("seg").data,paint:ui.layers.get("seg-l").paint}, originalRoad,
    "판정색 숨김은 원본 도로 형상·판정·폭·색상식을 수정하지 않는다");
  assert.equal(ui.find(".compare-card.baseline strong").textContent, "1.54 km");
  assert.equal(ui.find(".compare-card.vehicle strong").textContent, "1.60 km");
  assert.match(ui.find(".compare-difference").textContent, /같은 도로 출발·도착점.*58 m.*더 이동/);
  assert.match(ui.find(".compare-demo-note").textContent, /원자료는 노랑.*서쪽 통행 불가.*동쪽 통행 가능/);
  assert.match(ui.find(".compare-basis").textContent, /발표 시나리오.*실제 CCTV 분석 결과가 아닙니다/);
  assert.match(ui.find(".compare-basis").textContent, /거리 기준 시뮬레이션/);
  const baseline = ui.sources.get("compare-baseline").data.features;
  const vehicle = ui.sources.get("compare-vehicle").data.features;
  const verdicts = ui.sources.get("compare-verdicts").data.features;
  assert.deepEqual(verdicts,[...baseline,...vehicle],"판정 밴드는 두 경로의 실제 부분 형상만 포함한다");
  for(const f of verdicts)
    assert.equal(f.properties.verdict,S.DATA.segRaw.find(raw => raw.properties.seg_uid === f.properties.seg_uid).properties.verdict,
      "발표 가정으로 원자료 판정색을 바꾸지 않는다");
  const order = [...ui.layers.keys()];
  assert.ok(order.indexOf("compare-verdicts-line") < order.indexOf("compare-baseline-halo"),"판정색은 안내선·테두리 아래에 그린다");
  const overlay = ui.find(".route-overlay");
  assert.equal(overlay.style.display,"block","건물 깊이와 별개인 화면 경로를 표시한다");
  assert.equal(overlay.querySelectorAll('[data-role="line"]').length,2);
  for(const kind of ["baseline","vehicle"]){
    assert.equal(ui.layers.get(`compare-${kind}-line`).layout.visibility,"none","지면 안내선을 중복 표시하지 않는다");
    assert.equal(ui.layers.get(`compare-${kind}-line`).paint["line-offset"],0);
  }
  assert.ok(baseline.some(f => f.properties.seg_uid === "DM-193292-283547-YR44"));
  assert.ok(vehicle.every(f => f.properties.seg_uid !== "DM-193292-283547-YR44"));
  for(const uid of ["DM-193315-283468-1GLE", "DM-193322-283550-1GLE", "DM-193325-283628-1GLE"])
    assert.ok(vehicle.some(f => f.properties.seg_uid === uid));
  assert.equal(S.od.from.name, "대인119안전센터");
  assert.deepEqual(S.od.from.c, [126.914765,35.154579]);
  assert.equal(S.od.from.roadC, undefined, "실제 센터 좌표를 임의의 도로 출발점으로 바꾸지 않는다");
  assert.equal(S.od.to.name, "쭈꾸미잡스 남쪽 교차점");
  assert.deepEqual(S.od.to.c, [126.926339,35.147476]);
  assert.deepEqual(S.od.to.roadC, S.od.to.c, "도착은 실제 가게 대표점이 아닌 공통 교차점이다");
  assert.match(S.od.to.sub, /장동로 · 장동로43번길 만나는 곳/);
  const notes = ui.w.document.querySelectorAll(".compare-access-note");
  assert.equal(notes.length, 2);
  for(const note of notes){
    assert.match(note.textContent, /출발: 시설과 도로 사이 24 m 접근 미확인/);
    assert.doesNotMatch(note.textContent, /도착:/);
  }
  const access = ui.sources.get("compare-access").data.features;
  assert.equal(access.length, 2, "센터 접근선만 두 경로에 각각 표시한다");
  for(const f of access) assert.deepEqual(f.geometry.coordinates.at(-1), S.od.from.c);
  const { computeRouteComparison } = await import("../web/js/ui/route.js");
  const actual = computeRouteComparison(S.od.from, S.od.to);
  assert.ok(Math.abs(actual.baseline.access[0].distance - 24.11) < 0.02);
  assert.equal(actual.baseline.access[1].distance, 0);
  assert.deepEqual(baseline[0].geometry.coordinates[0], vehicle[0].geometry.coordinates[0]);
  assert.deepEqual(baseline.at(-1).geometry.coordinates.at(-1), S.od.to.c);
  assert.deepEqual(vehicle.at(-1).geometry.coordinates.at(-1), S.od.to.c);
  const labels = ui.sources.get("compare-points").data.features;
  assert.equal(labels.length, 2);
  assert.deepEqual(labels.map(f => f.properties.label), ["서쪽 골목 · 통행 불가 가정", "동쪽 골목 · 통행 가능 가정"]);
  assert.deepEqual(labels.map(f => f.properties.color), ["#dbe6f3", "#439bff"],
    "발표 표식도 두 안내선 색을 사용하며 빨강·초록 판정색을 다시 만들지 않는다");
  assert.deepEqual(ui.sources.get("od-route").data.features, [], "비교 시 기존 단일 경로는 겹쳐 남기지 않는다");
});

test("발표 가정 해제는 같은 지점의 원자료 1.54km 경로로 돌아가며 도로·비용을 수정하지 않는다", async t => {
  const ui = await setup(t,{demo:true});
  const costs = await comparisonFixture();
  const before = JSON.stringify({ features:S.DATA.segRaw, costs });
  ui.find('[data-act="demo"]').click();
  const places = structuredClone({ from:S.od.from, to:S.od.to });
  ui.find('[data-act="demo-off"]').click();
  assert.equal(ui.layers.get("seg-l").layout.visibility, "none", "가정만 해제하고 두 경로 비교 중이면 판정색을 계속 숨긴다");
  assert.equal(ui.find(".compare-card.baseline strong").textContent, "1.54 km");
  assert.equal(ui.find(".compare-card.vehicle strong").textContent, "1.54 km");
  assert.match(ui.find(".compare-card.vehicle").textContent, /현재 중형펌프차 비용 기준/);
  assert.equal(ui.find(".compare-demo-note"), null);
  assert.doesNotMatch(ui.find(".compare-basis").textContent, /발표 시나리오/);
  assert.deepEqual({ from:S.od.from, to:S.od.to }, places);
  assert.equal(JSON.stringify({ features:S.DATA.segRaw, costs }), before);
  assert.deepEqual(ui.sources.get("compare-baseline").data.features,
    ui.sources.get("compare-vehicle").data.features);
  assert.deepEqual(ui.sources.get("compare-points").data.features, [], "가정 표식도 해제한다");
  assert.equal(ui.find('[data-act="compare-detail"]'), null);
});

test("경로 판정색은 끝점 밖 도로·실패한 경로를 포함하지 않고 다음 비교에서 교체된다", async t => {
  const ui = await setup(t,{demo:true});
  await roadFixture();
  const {drawComparison,clearComparison} = await import("../web/js/demo/route-comparison.js");
  const raw = structuredClone(S.DATA.segRaw);
  const partial = {...raw[0],geometry:{type:"LineString",coordinates:[[126.9202,35.15],[126.9207,35.15]]}};
  drawComparison({baseline:{ok:true,features:[partial]},vehicle:{ok:false,features:raw}});
  assert.deepEqual(ui.sources.get("compare-verdicts").data.features,[partial]);
  assert.deepEqual(S.DATA.segRaw,raw,"배경 도로의 전체 형상은 수정하지 않는다");
  drawComparison({baseline:{ok:false,features:[]},vehicle:{ok:false,features:[]}});
  assert.deepEqual(ui.sources.get("compare-verdicts").data.features,[],"실패 시 이전 경로의 판정색을 남기지 않는다");
  clearComparison();
});

test("비교 끄기와 초기화는 비교선을 지우고 원본 판정색 표시 상태를 복구한다", async t => {
  const ui = await setup(t,{demo:true});
  await comparisonFixture();
  const originalRoad = structuredClone({data:ui.sources.get("seg").data,paint:ui.layers.get("seg-l").paint});
  for(const action of ["compare", "reset"]){
    ui.find('[data-act="demo"]').click();
    assert.equal(ui.layers.get("seg-l").layout.visibility, "none");
    assert.ok(ui.sources.get("compare-vehicle").data.features.length);
    ui.find(`[data-act="${action}"]`).click();
    assert.equal(ui.layers.get("seg-l").layout.visibility, "visible");
    assert.deepEqual({data:ui.sources.get("seg").data,paint:ui.layers.get("seg-l").paint}, originalRoad);
    for(const suffix of ["baseline", "vehicle", "access", "points", "verdicts"])
      assert.deepEqual(ui.sources.get(`compare-${suffix}`).data.features, []);
    assert.equal(ui.find(".route-overlay").style.display,"none");
    assert.equal(ui.find(".route-overlay").children.length,0,"비교 종료 시 화면 위 경로도 지운다");
    assert.equal(ui.find(".compare-cards"), null);
    assert.equal(ui.find(".compare-demo-note"), null);
    if(action === "compare") assert.ok(ui.sources.get("od-route").data.features.length);
    else {
      assert.equal(S.od.from, null);
      assert.equal(S.od.to, null);
      assert.deepEqual(ui.sources.get("od-route").data.features, []);
    }
  }
});

test("GIS 화면에서 발표 예시와 전체·골목 확대를 사용해도 시설 표시와 두 경로를 보존한다", async t => {
  const ui = await setup(t,{demo:true});
  await comparisonFixture();
  S.map.addLayer({ id:"m-test-visible", type:"symbol", layout:{ visibility:"visible" } });
  S.map.addLayer({ id:"m-hyd-sign", type:"symbol", layout:{ visibility:"visible" },paint:{"icon-opacity":0.8} });
  S.map.addLayer({ id:"hyd-test-hidden", type:"symbol", layout:{ visibility:"none" } });
  S.map.addLayer({ id:"roads-keep", type:"line", layout:{ visibility:"visible" } });
  S.map.setLayoutProperty("seg-l", "visibility", "none");
  chooseStation(ui.find);
  ui.find('[data-act="pick-road"][data-role="from"]').click();
  assert.equal(S.od.picking, "from");
  ui.find('[data-act="demo"]').click();
  assert.equal(ui.layers.get("m-hyd-sign").paint["icon-opacity"],0.8,"비교 중에도 소화전 아이콘의 원래 농도를 유지한다");
  const before = structuredClone({ from:S.od.from, to:S.od.to,
    baseline:ui.sources.get("compare-baseline").data, vehicle:ui.sources.get("compare-vehicle").data });
  assert.equal(S.od.picking, null);
  assert.equal(S.od.pickMode, null);
  assert.equal(document.body.classList.contains("od-picking"), false);
  assert.equal(document.body.classList.contains("route-presentation"), false);
  assert.equal(ui.find("#route-presentation"), null);
  assert.equal(ui.find('[data-act="present"]'), null);
  const overview = structuredClone(ui.frames.at(-1));
  assert.ok(overview.bounds[0][0] <= S.od.from.c[0] && overview.bounds[1][0] >= S.od.from.c[0]);
  ui.find('[data-act="compare-detail"]').click();
  const detail = ui.frames.at(-1);
  assert.ok(detail.bounds[0][0] > S.od.from.c[0], "골목 확대는 센터를 포함한 전체 경로와 다르다");
  assert.ok(detail.bounds[1][0] - detail.bounds[0][0] < overview.bounds[1][0] - overview.bounds[0][0]);
  assert.equal(detail.options.pitch, 0);
  assert.equal(detail.options.maxZoom, 18.8);
  ui.find('[data-act="compare-frame"]').click();
  assert.deepEqual(ui.frames.at(-1).bounds, overview.bounds);
  assert.equal(ui.frames.at(-1).options.maxZoom, 17.6);
  ui.mapClick([126.927, 35.148]);
  assert.deepEqual({ from:S.od.from, to:S.od.to,
    baseline:ui.sources.get("compare-baseline").data, vehicle:ui.sources.get("compare-vehicle").data }, before);
  assert.equal(ui.layers.get("m-test-visible").layout.visibility, "visible");
  assert.equal(ui.layers.get("hyd-test-hidden").layout.visibility, "none");
  assert.equal(ui.layers.get("roads-keep").layout.visibility, "visible");
  assert.equal(ui.layers.get("seg-l").layout.visibility, "none");
  ui.find('[data-act="compare"]').click();
  assert.equal(ui.layers.get("m-hyd-sign").paint["icon-opacity"],0.8,"비교 종료 시 원래 아이콘 농도를 복원한다");
  assert.equal(ui.layers.get("m-hyd-sign").layout.visibility,"visible");
  assert.equal(ui.layers.get("seg-l").layout.visibility, "none", "비교 전에 숨긴 판정색은 종료해도 숨김을 유지한다");
});

test("장소 변경과 맞바꾸기 이후에도 차단·허용 가정은 명시적으로 해제할 때까지 유지한다", async t => {
  const ui = await setup(t,{demo:true});
  await comparisonFixture();
  const { setMiniComparison } = await import("../web/js/demo/minimap.js");
  assert.doesNotThrow(() => setMiniComparison(null), "미니맵을 초기화하지 않은 하네스도 해제를 처리한다");
  ui.find('[data-act="demo"]').click();
  const roadStart = ui.sources.get("compare-baseline").data.features[0].geometry.coordinates[0];
  ui.find('[data-act="pick"][data-role="from"]').click();
  ui.mapClick(roadStart);
  assert.deepEqual(S.od.from.c, roadStart);
  const assertAssumption = () => {
    assert.ok(ui.find(".compare-demo-note"));
    assert.ok(ui.find('[data-act="compare-detail"]'));
    assert.match(ui.find(".compare-card.vehicle").textContent, /CCTV 확인 결과 가정/);
    const vehicle = ui.sources.get("compare-vehicle").data.features;
    assert.ok(vehicle.length);
    assert.ok(vehicle.every(f => f.properties.seg_uid !== "DM-193292-283547-YR44"));
    for(const uid of ["DM-193315-283468-1GLE", "DM-193322-283550-1GLE", "DM-193325-283628-1GLE"])
      assert.ok(vehicle.some(f => f.properties.seg_uid === uid));
  };
  assertAssumption();
  const beforeSwap = structuredClone({ from:S.od.from, to:S.od.to });
  ui.find('[data-act="swap"]').click();
  assert.deepEqual(S.od.from, beforeSwap.to);
  assert.deepEqual(S.od.to, beforeSwap.from);
  assertAssumption();
  ui.find('[data-act="demo-off"]').click();
  assert.equal(ui.find(".compare-demo-note"), null);
  assert.equal(ui.find('[data-act="compare-detail"]'), null);
  assert.ok(ui.sources.get("compare-vehicle").data.features.some(f => f.properties.seg_uid === "DM-193292-283547-YR44"));
  assert.doesNotThrow(() => setMiniComparison(null));
});
