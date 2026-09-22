/* WebGL 깊이와 별개인 실제 SVG 경로: 투영·겹침·정리 동작을 검증한다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
import {createRouteOverlay} from "../web/js/demo/route-overlay.js";
const {JSDOM} = createRequire(import.meta.url)("jsdom");
const COLORS = {baseline:"#dbe6f3",vehicle:"#439bff"};
const feature = coordinates => ({type:"Feature",properties:{verdict:"needs_cv"},
  geometry:{type:"LineString",coordinates}});

function setup(t){
  const dom = new JSDOM('<!doctype html><div id="map"><div id="canvas"><canvas></canvas></div></div>');
  globalThis.document = dom.window.document;
  const style = document.createElement("style");
  style.textContent = readFileSync(new URL("../web/demo.css",import.meta.url),"utf8");
  document.head.appendChild(style);
  const host = document.getElementById("canvas"), events = new Map();
  let project = ([lng,lat]) => ({x:lng*10,y:lat*10});
  const map = {getCanvasContainer:() => host, project:c => project(c),
    on:(event,fn) => events.set(event,fn),
    off:(event,fn) => {if(events.get(event) === fn) events.delete(event);}};
  const overlay = createRouteOverlay(map), svg = host.querySelector("svg");
  t.after(() => {overlay.destroy(); dom.window.close();});
  return {overlay,svg,host,events,dom,project:value => {project=value;}};
}

test("두 경로는 같은 지상 중심을 쓰며 건물 캔버스 위에서 파랑과 흰 점선을 함께 표시한다",t => {
  const ui = setup(t), road = feature([[1,2],[2,3]]);
  const routes = {baseline:[road],vehicle:[road]}, before = structuredClone(routes);
  ui.overlay.setRoutes(routes,COLORS);
  assert.equal(ui.svg.previousElementSibling.tagName,"CANVAS");
  const css = ui.dom.window.getComputedStyle(ui.svg);
  assert.equal(css.position,"absolute");
  assert.equal(css.zIndex,"1");
  assert.equal(css.pointerEvents,"none","지도 드래그·클릭을 가로막지 않는다");
  const paths = [...ui.svg.querySelectorAll("path")];
  for(const path of paths) assert.equal(path.getAttribute("d"),"M10.00,20.00 L20.00,30.00","좌우 편차 없이 같은 중심을 따른다");
  assert.deepEqual(paths.map(p => [p.dataset.route,p.dataset.role]),[
    ["baseline","halo"],["vehicle","halo"],["vehicle","line"],["baseline","line"]]);
  assert.equal(paths[2].getAttribute("stroke"),COLORS.vehicle);
  assert.equal(paths[3].getAttribute("stroke"),COLORS.baseline);
  assert.ok(Number(paths[2].getAttribute("stroke-width")) > Number(paths[3].getAttribute("stroke-width")));
  assert.equal(paths[3].getAttribute("stroke-dasharray"),"12 8","공통 구간도 점선 사이에 파랑이 보인다");
  assert.deepEqual(routes,before);
});

test("지도 렌더마다 최신 투영을 사용하고 끊긴 부분 경로를 직선으로 잇지 않는다",t => {
  const ui = setup(t);
  ui.overlay.setRoutes({vehicle:[feature([[1,2],[2,3]]),feature([[4,5],[6,7]])]},COLORS);
  const path = ui.svg.querySelector('[data-role="line"]');
  assert.equal(path.getAttribute("d"),"M10.00,20.00 L20.00,30.00 M40.00,50.00 L60.00,70.00");
  // 이동·기울기·회전·크기·지형 변경의 결과는 MapLibre project()가 제공한다.
  ui.project(([lng,lat]) => ({x:lat*20+5,y:lng*-5+70}));
  ui.events.get("render")();
  assert.equal(path.getAttribute("d"),"M45.00,65.00 L65.00,60.00 M105.00,50.00 L145.00,40.00");
  ui.overlay.setRoutes({baseline:[feature([[8,9],[9,10]])]},COLORS);
  assert.equal(ui.svg.querySelectorAll('[data-route="vehicle"]').length,0,"재탐색에서 옛 경로를 남기지 않는다");
  ui.overlay.clear();
  ui.events.get("render")();
  assert.equal(ui.svg.children.length,0);
  assert.equal(ui.svg.style.display,"none");
});

test("지도 제거 시 화면 경로와 렌더 리스너를 함께 정리한다",t => {
  const ui = setup(t);
  ui.overlay.setRoutes({vehicle:[feature([[1,2],[2,3]])]},COLORS);
  ui.events.get("remove")();
  assert.equal(ui.host.querySelector("svg"),null);
  assert.equal(ui.events.size,0);
});
