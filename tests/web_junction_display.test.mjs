import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import vm from "node:vm";

globalThis.CONFIG = vm.runInNewContext(
  readFileSync(new URL("../web/config.js", import.meta.url), "utf8") + "\nCONFIG;");
const {S} = await import("../web/js/state.js");
const {vColor} = await import("../web/js/verdict.js");
const {addSegments, restyleSegments} = await import("../web/js/layers/segments.js");
const {junctionDisplayFeatures, JUNCTION_DISPLAY_LAYERS} = await import("../web/js/layers/junction-display.js");
const {JUNCTION_DISPLAY} = await import("../web/data/junction-display.generated.js");
const data = JSON.parse(readFileSync(new URL("../web/data/segments.geojson", import.meta.url), "utf8"));
// 검토 대상 집합을 생성물과 별도로 고정해 누락·임의 확장을 검출한다.
const ids = [
  "DM-193321-283644-JFYG", "DM-193233-283909-6Z8Q",
  "DM-194244-283493-1AOQ", "DM-194249-283477-6ZG7",
  "DM-192436-284285-D6CG", "DM-192912-283989-SZY4",
  "DM-192950-284234-52VO", "DM-193799-283424-S9D5",
  "DM-193687-283675-RXXI", "DM-193341-283261-VXVD",
  "DM-193810-283826-6Z8Q", "DM-192655-284231-PF48",
  "DM-193435-283271-VXVD", "DM-192009-284093-LMYC",
  "DM-194300-283713-1AOQ", "DM-193189-283705-JFYG",
];
const select = (features, uid) => features.find(f => f.properties.seg_uid === uid);

function mapFixture(t){
  const previous = {map:S.map, light:S.lightTheme, dispatch:S.dispatchMode, ortho:S.orthoValidation,
    off:S.off, od:S.od, popup:globalThis.maplibregl};
  const layers = [], sources = new Map(), handlers = new Map(), writes = [], popups = [];
  const layer = id => layers.find(value => value.id === id);
  const fire = (event, ...args) => { for(const handler of handlers.get(event) || []) handler(...args); };
  const write = action => { writes.push(action); fire("styledata"); };
  const map = {
    addSource:(id, source) => sources.set(id, source), getSource:id => sources.get(id),
    addLayer:(value, before) => layers.splice(before ? layers.findIndex(item => item.id === before) : layers.length, 0, value),
    getLayer:layer,
    getLayoutProperty:(id, key) => layer(id).layout?.[key],
    setLayoutProperty:(id, key, value) => { (layer(id).layout ||= {})[key] = value; write([id,key]); },
    getPaintProperty:(id, key) => layer(id).paint?.[key],
    setPaintProperty:(id, key, value) => { (layer(id).paint ||= {})[key] = value; write([id,key]); },
    getFilter:id => layer(id).filter,
    setFilter:(id, filter) => { layer(id).filter = filter; write([id,"filter"]); },
    on(event, target, handler){
      const key = handler ? `${event}:${target}` : event, fn = handler || target;
      if(!handlers.has(key)) handlers.set(key, []);
      handlers.get(key).push(fn);
    },
    hits:[], queryRenderedFeatures(){ return this.hits; },
  };
  globalThis.maplibregl = {Popup:class {
    constructor(){ popups.push(this); }
    setLngLat(value){ this.lngLat=value; return this; }
    setText(value){ this.text=value; return this; }
    addTo(value){ this.map=value; return this; }
    remove(){ this.removed=true; }
  }};
  Object.assign(S, {map, lightTheme:false, dispatchMode:false, orthoValidation:false, off:new Set(), od:null});
  t.after(() => {
    Object.assign(S, {map:previous.map, lightTheme:previous.light, dispatchMode:previous.dispatch,
      orthoValidation:previous.ortho, off:previous.off, od:previous.od});
    globalThis.maplibregl=previous.popup;
  });
  return {map, layers, layer, sources, writes, fire, popups};
}

test("검토한 16개 교차부만 표시하며 원본 폭·사유·판정·중심선을 바꾸지 않는다", () => {
  const original = structuredClone(data), bundle = structuredClone(JUNCTION_DISPLAY);
  const result = junctionDisplayFeatures(data);
  assert.deepEqual(JUNCTION_DISPLAY.patches.map(p => p.seg_uid).sort(), [...ids].sort());
  assert.deepEqual(result.features.map(f => f.properties.seg_uid).sort(), [...ids].sort());
  assert.deepEqual(data, original);
  assert.deepEqual(JUNCTION_DISPLAY, bundle);
  for(const uid of ids){
    const feature = select(result.features, uid), source = select(data.features, uid);
    assert.equal(feature.properties.width_min_m, null);
    assert.equal(feature.properties.verdict, "unknown");
    assert.equal(feature.properties.unknown_reason, "width");
    assert.equal(source.geometry.type, "LineString");
    assert.ok(["Polygon", "MultiPolygon"].includes(feature.geometry.type));
    for(const [key, value] of Object.entries(source.properties)) assert.deepEqual(feature.properties[key], value);
  }
});

test("원본 폭·판정·형상이 변경되거나 대응이 모호하면 오래된 표시 면을 사용하지 않는다", () => {
  const cases = [
    f => { f.properties.width_min_m=5; },
    f => { f.properties.width_min_m=0; },
    f => { delete f.properties.width_min_m; },
    f => { f.properties.verdict="clear"; },
    f => { f.properties.unknown_reason="no_cctv"; },
    f => { f.geometry.coordinates[0][0]+=0.00001; },
    f => { f.geometry.type="MultiLineString"; },
  ];
  // 실제 16곳 각각의 폭 확정·사유 변경·형상 갱신은 그 면만 비활성화한다.
  const reviewed = {type:"FeatureCollection", features:ids.map(uid => select(data.features, uid))};
  for(const uid of ids){
    const remaining = ids.filter(id => id !== uid).sort();
    for(const mutate of cases){
      const input = structuredClone(reviewed);
      mutate(select(input.features, uid));
      assert.deepEqual(junctionDisplayFeatures(input).features.map(f => f.properties.seg_uid).sort(), remaining,
        `${uid}: 변경된 원본의 표시 면만 제외한다`);
    }
    const duplicate = structuredClone(reviewed);
    duplicate.features.push(structuredClone(select(duplicate.features, uid)));
    assert.deepEqual(junctionDisplayFeatures(duplicate).features.map(f => f.properties.seg_uid).sort(), remaining);
  }
  assert.equal(junctionDisplayFeatures({features:[]}).features.length, 0);
});

test("표시 계약·기하가 잘못되거나 중복이면 적용하지 않는다", () => {
  for(const mutate of [
    b => { b.kind="WIDTH_RESULT"; }, b => { b.version=2; },
    b => { b.patches.forEach(p => { p.display_only=false; }); },
    b => { b.patches.forEach(p => { p.width_status="KNOWN"; }); },
    b => { b.patches.forEach(p => { p.geometry={type:"Polygon",coordinates:[[[NaN,0],[1,0],[1,1],[NaN,0]]]}; }); },
    b => { b.patches.push(...structuredClone(b.patches)); },
  ]){
    const bundle = structuredClone(JUNCTION_DISPLAY); mutate(bundle);
    assert.equal(junctionDisplayFeatures(data,bundle).features.length,0);
  }
  assert.equal(junctionDisplayFeatures(data,{kind:"JUNCTION_DISPLAY_ONLY",version:1,patches:[null]}).features.length,0);
});

test("발행 좌표의 작은 반올림 차이는 허용하고 위치가 달라지면 거부한다", () => {
  const input = structuredClone(data), feature = select(input.features,ids[0]);
  feature.geometry.coordinates[0][0]+=5e-8;
  assert.equal(junctionDisplayFeatures(input).features.length,ids.length);
  feature.geometry.coordinates[0][0]+=2e-7;
  assert.equal(junctionDisplayFeatures(input).features.length,ids.length-1);
});

test("표시 면은 판정선 아래에 두고 범례·테마·정합 모드·데모 숨김에 맞춘다", t => {
  const ui = mapFixture(t), original = structuredClone(data);
  addSegments(data);
  assert.equal(ui.sources.get("seg").data,data);
  assert.deepEqual(ui.sources.get("junction-display").data.features.map(f => f.properties.seg_uid).sort(), [...ids].sort());
  assert.deepEqual(data,original);
  for(const id of JUNCTION_DISPLAY_LAYERS)
    assert.ok(ui.layers.indexOf(ui.layer(id)) < ui.layers.indexOf(ui.layer("seg-l")));
  const filter = ["!",["in",["get","verdict"],["literal",["unknown"]]]];
  S.off.add("unknown");ui.map.setFilter("seg-l",filter);
  for(const id of JUNCTION_DISPLAY_LAYERS) assert.deepEqual(ui.map.getFilter(id),filter);
  S.off.clear();ui.map.setFilter("seg-l",null);
  S.lightTheme=true;ui.fire("styledata");
  assert.equal(ui.map.getPaintProperty(JUNCTION_DISPLAY_LAYERS[0],"fill-color"),`rgb(${vColor("unknown")})`);
  S.dispatchMode=true;restyleSegments();
  assert.equal(ui.map.getPaintProperty(JUNCTION_DISPLAY_LAYERS[0],"fill-opacity"),CONFIG.dispatch.dimAlpha/255);
  ui.map.setLayoutProperty("seg-l","visibility","none");
  for(const id of JUNCTION_DISPLAY_LAYERS) assert.equal(ui.map.getLayoutProperty(id,"visibility"),"none");
  ui.map.setLayoutProperty("seg-l","visibility","visible");
  S.orthoValidation=true;restyleSegments();
  for(const id of JUNCTION_DISPLAY_LAYERS) assert.equal(ui.map.getLayoutProperty(id,"visibility"),"none");
  S.orthoValidation=false;restyleSegments();
  for(const id of JUNCTION_DISPLAY_LAYERS) assert.equal(ui.map.getLayoutProperty(id,"visibility"),"visible");
  const writes=ui.writes.length;ui.fire("styledata");
  assert.equal(ui.writes.length,writes,"변경 없는 styledata가 다시 변경을 일으키지 않는다");
});

test("교차부 면은 미확정 안내만 열고 기존 도로 클릭·출발도착 선택을 가로채지 않는다", t => {
  const ui=mapFixture(t);addSegments(data);
  const event={point:{x:1,y:1},lngLat:{lng:126.9267,lat:35.1491},
    features:[ui.sources.get("junction-display").data.features[0]]};
  const click=()=>ui.fire(`click:${JUNCTION_DISPLAY_LAYERS[0]}`,event);
  ui.map.hits=[{layer:{id:"seg-l",type:"line"}}];click();assert.equal(ui.popups.length,0);
  ui.map.hits=[{layer:{id:"m-cctv-sign",type:"symbol"}}];click();assert.equal(ui.popups.length,0);
  ui.map.hits=[];S.od={picking:"from"};click();assert.equal(ui.popups.length,0);
  S.od=null;click();assert.equal(ui.popups.length,1);
  assert.match(ui.popups[0].text,/폭 미확정.*통행 미확인/);
  assert.match(ui.popups[0].text,/연결 표시용/);
  assert.doesNotMatch(ui.popups[0].text,/\d+(\.\d+)?\s*m/);
  ui.map.setLayoutProperty("seg-l","visibility","none");
  assert.equal(ui.popups[0].removed,true);
});
