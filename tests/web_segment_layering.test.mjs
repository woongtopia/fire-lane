import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import vm from "node:vm";

globalThis.CONFIG = vm.runInNewContext(
  readFileSync(new URL("../web/config.js", import.meta.url), "utf8") + "\nCONFIG;");
const {S} = await import("../web/js/state.js");
const {addSegments, segSortKey, segColor} = await import("../web/js/layers/segments.js");
const {vColor} = await import("../web/js/verdict.js");
const data = JSON.parse(readFileSync(new URL("../web/data/segments.geojson", import.meta.url), "utf8"));
// 도로 추가 뒤 바뀌는 행 번호 대신, 기하·판정이 보존된 동명로의 안정 키를 쓴다.
const MAIN = "DM-193792-283827-6Z8Q", CORNER = "DM-193810-283826-6Z8Q";
const SIDES = ["DM-193774-283791-6Z8Q", "DM-193804-283789-6Z8Q"];
const road = uid => {
  const matches = data.features.filter(f => f.properties.seg_uid === uid);
  assert.equal(matches.length, 1, `${uid}: 검수한 동명로 구간이 하나 있어야 한다`);
  return matches[0];
};

// 지도 엔진에 전달하는 표현식의 속성 선택만 평가한다. WebGL 렌더 검사는 별도다.
function evaluate(expression, properties){
  if(!Array.isArray(expression)) return expression;
  const [op, ...args] = expression;
  const value = expr => evaluate(expr, properties);
  if(op === "get") return properties[args[0]];
  if(op === "coalesce") return args.map(value).find(v => v != null);
  if(op === ">") return value(args[0]) > value(args[1]);
  if(op === "case"){
    for(let i = 0; i < args.length - 1; i += 2) if(value(args[i])) return value(args[i+1]);
    return value(args.at(-1));
  }
  if(op === "match"){
    for(let i = 1; i < args.length - 1; i += 2) if(value(args[0]) === args[i]) return value(args[i+1]);
    return value(args.at(-1));
  }
  throw new Error(`Unexpected expression ${op}`);
}

test("동명로 두 골목은 본선 아래에서 그리되 골목 형상·빨강 판정을 보존한다", () => {
  const original = structuredClone(data), sources = new Map(), layers = [];
  const previousMap = S.map;
  const layerOf = id => layers.find(layer => layer.id === id);
  S.map = {addSource:(id, source) => sources.set(id, source),
    addLayer:(layer, before) => layers.splice(before ? layers.findIndex(item => item.id === before) : layers.length, 0, layer),
    getLayer:layerOf, on:() => {},
    getLayoutProperty:(id, key) => layerOf(id).layout?.[key],
    setLayoutProperty:(id, key, value) => { (layerOf(id).layout ||= {})[key] = value; },
    getPaintProperty:(id, key) => layerOf(id).paint?.[key],
    setPaintProperty:(id, key, value) => { (layerOf(id).paint ||= {})[key] = value; },
    getFilter:id => layerOf(id).filter,
    setFilter:(id, filter) => { layerOf(id).filter = filter; }};
  try { addSegments(data); } finally { S.map = previousMap; }
  assert.equal(sources.get("seg").data, data, "표시용으로 골목 형상이나 속성을 바꾸지 않는다");
  assert.deepEqual(data, original);
  assert.equal(layers.filter(layer => layer.source === "seg" && layer.type === "line").length, 1,
    "기존 판정·필터·호버가 사용하는 단일 판정 레이어를 유지한다");
  const layer = layerOf("seg-l"), sort = layer.layout["line-sort-key"];
  assert.equal(layer.id, "seg-l");
  // 도로명 라벨은 판정색 위에 글자만 띄운다. 판정 레이어·피킹·필터 대상은 늘지 않는다.
  const label = layerOf("seg-label");
  assert.equal(label.type, "symbol");
  assert.equal(label.source, "seg");
  assert.ok(layers.indexOf(layer) < layers.indexOf(label), "도로명은 판정색 위에 그린다");
  assert.equal(label.layout["symbol-placement"], "line");
  assert.equal(label.layout["text-rotation-alignment"], "viewport", "상가명(poi-label)처럼 글줄이 화면 가로축을 따른다");
  assert.deepEqual(label.layout["text-writing-mode"], ["horizontal"], "세로 도로에서도 세로쓰기로 눕지 않는다");
  assert.equal(label.layout["text-pitch-alignment"], "viewport");
  assert.equal(label.layout["text-size"], CONFIG.roadLabel.size);
  assert.ok(CONFIG.roadLabel.size >= 14, "기울인 화면에서 읽히는 크기");
  assert.deepEqual(label.layout["text-field"], ["coalesce", ["get", "road_name"], ""]);
  assert.equal(label.paint["text-opacity"], 0.65, "판정색이 글자 뒤로 비치는 불투명도");
  assert.equal(label.minzoom, CONFIG.roadLabel.fromZoom);
  for(const id of SIDES){
    const side = road(id), main = road(MAIN);
    assert.equal(side.properties.verdict, "blocked");
    assert.equal(main.properties.verdict, "clear");
    assert.ok(main.geometry.coordinates.some(c => c.every((v, i) => v === side.geometry.coordinates[0][i])),
      `${id}의 끝은 동명로 중심선 접속점이다`);
    assert.ok(evaluate(sort, main.properties) > evaluate(sort, side.properties),
      "본선이 골목 끝과 겹치는 부분을 위에서 그린다");
    assert.ok(side.properties.length_m > main.properties.width_min_m,
      "본선 폭 밖에도 골목이 이어져 빨강으로 남는다");
    assert.equal(evaluate(layer.paint["line-color"], side.properties), `rgb(${vColor("blocked")})`);
    assert.equal(evaluate(layer.paint["line-color"], main.properties), `rgb(${vColor("clear")})`);
  }
});

test("판정색 우선순위를 만들지 않고 도로대장 폭으로 겹침 순서만 정한다", () => {
  const main = {...road(MAIN).properties, verdict:"blocked"};
  const side = {...road(SIDES[0]).properties, verdict:"clear"};
  assert.ok(evaluate(segSortKey(), main) > evaluate(segSortKey(), side),
    "빨강 본선과 초록 골목이어도 넓은 본선이 위에 남는다");
  assert.equal(evaluate(segColor(), main), `rgb(${vColor("blocked")})`);
  assert.equal(evaluate(segColor(), side), `rgb(${vColor("clear")})`);
  // 실제 교차부 폭은 현재 미확정이다. 과대 단일 표본이 들어오는 경우의
  // 표시 우선순위만 합성하며 발행 폭·판정을 바꾸거나 실측값으로 주장하지 않는다.
  const singleSample = {...road(CORNER).properties, width_min_m:44.35};
  assert.equal(evaluate(segSortKey(), singleSample), singleSample.road_bt_m,
    "한 표본 폭 44.35m가 표시 순서에서 본선 20m보다 높은 우선권을 얻지 않는다");
  assert.equal(evaluate(segSortKey(), {road_bt_m:null,width_min_m:7}), 7);
  assert.equal(evaluate(segSortKey(), {road_bt_m:0,width_min_m:7}), 7);
  assert.equal(evaluate(segSortKey(), {road_bt_m:-1,width_min_m:7}), 7);
  assert.equal(evaluate(segSortKey(), {road_bt_m:null,width_min_m:0}), 1);
  assert.equal(evaluate(segSortKey(), {}), 1);
});
