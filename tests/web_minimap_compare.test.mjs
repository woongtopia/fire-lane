/* 실제 미니맵 모듈의 발표 비교/해제 상태 회귀. 지도 렌더러만 대체한다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
import vm from "node:vm";
import {isMainThread,parentPort,workerData,Worker} from "node:worker_threads";

const {JSDOM} = createRequire(import.meta.url)("jsdom");
globalThis.CONFIG = vm.runInNewContext(
  readFileSync(new URL("../web/config.js",import.meta.url),"utf8") + "\nCONFIG;");
// URL 검사가 실패하더라도 실제 설정의 키는 로그에 나오지 않는다.
globalThis.CONFIG.vworld.key = "minimap-test-key";
globalThis.CONFIG.vworld.enabled = isMainThread ? true : workerData.useVworld;
globalThis.location = {origin:"http://localhost:8000"};
const {S} = await import("../web/js/state.js");
let serial = 0;
const line = (coordinates,verdict = "needs_cv") => ({type:"Feature",
  properties:{verdict,width_min_m:2.4},geometry:{type:"LineString",coordinates}});
const focus = line([[126.926,35.148],[126.927,35.149]]);
const comparison = () => ({baseline:[line([[126.92,35.15],[126.93,35.16]])],
  vehicle:[focus],focusFeatures:[focus],colors:{baseline:"#dbe6f3",vehicle:"#439bff"}});
const detailHandlers = ["dragPan","scrollZoom","doubleClickZoom","touchZoomRotate"];

async function setup(t, {demo = true} = {}){
  const dom = new JSDOM('<!doctype html><body><div id="minimap"></div></body>');
  globalThis.document = dom.window.document;
  S.lightTheme = false; S.dispatchMode = false; S.miniMap = null;
  S.VIEW = {emdBounds:[[126.92,35.14],[126.94,35.16]]};
  let zoom = 10;
  let scrollActive = false;
  let center = {lng:126.93,lat:35.15,distanceTo:() => 50};
  const events = new Map();
  S.map = {on:(name,cb) => events.set(name,cb),getZoom:() => zoom,
    scrollZoom:{isActive:() => scrollActive},
    getCanvas:() => ({clientWidth:800,clientHeight:600}),getBearing:() => 0,
    getCenter:() => center,unproject:() => ({})};
  class MiniMap {
    constructor(options){
      this.sources = new Map(); this.layers = new Map(); this.events = new Map(); this.frames = []; this.jumps = [];
      this.cameraBounds = structuredClone(options.bounds);
      for(const name of detailHandlers) this[name] = {enabled:Boolean(options.interactive),rotationEnabled:true,
        enable(){this.enabled=true;},disable(){this.enabled=false;},isEnabled(){return this.enabled;},
        disableRotation(){this.rotationEnabled=false;}};
      for(const [id,source] of Object.entries(options.style.sources)) this.addSource(id,source);
      for(const layer of options.style.layers) this.addLayer(layer);
      this.canvas = document.createElement("canvas");
      document.getElementById("minimap").appendChild(this.canvas);
    }
    addSource(id,source){ this.sources.set(id,{...source,tileChanges:0,setData(data){this.data=data;},
      setTiles(tiles){this.tiles=tiles;this.tileChanges++;}}); }
    getSource(id){ return this.sources.get(id); }
    addLayer(layer){ this.layers.set(layer.id,structuredClone(layer)); }
    getLayer(id){ return this.layers.get(id); }
    setPaintProperty(id,key,value){ this.layers.get(id).paint[key]=value; }
    setLayoutProperty(id,key,value){ const layer=this.layers.get(id); (layer.layout ||= {})[key]=value; }
    on(name,cb){ this.events.set(name,cb); }
    resize(){}
    fitBounds(bounds,options){ this.frames.push({bounds,options}); this.cameraBounds=structuredClone(bounds); }
    jumpTo(options){ this.jumps.push(options); this.cameraBounds=null; this.camera=options; }
  }
  globalThis.maplibregl = {Map:MiniMap};
  const module = demo ? await import(`../web/js/demo/minimap.js?mini-test=${serial++}`)
    : await import("../web/js/ui/minimap.js");
  t.after(() => dom.window.close());
  return {module,host:document.getElementById("minimap"),
    init:(features = [focus]) => module.initMiniMap({type:"FeatureCollection",features}, {type:"FeatureCollection",features:[]}),
    load:() => S.miniMap.events.get("load")(),
    setScrollActive(value){scrollActive=value;},
    moveMain(originalEvent,coordinates){
      if(coordinates) center = {...coordinates,distanceTo:() => 50};
      events.get("move")({type:"move",originalEvent});
    },
    setZoom(value,originalEvent){
      zoom=value;
      events.get("zoom")({type:"zoom",originalEvent});
      events.get("move")({type:"move",originalEvent});
    }};
}

if(!isMainThread){
  // USE_VWORLD는 모듈 로드 때 고정된다. 공급자마다 독립 모듈 컨텍스트로
  // 실제 구현을 실행하며 소스 코드를 복제하거나 바꾸지 않는다.
  const cleanup = [];
  try {
    const ui = await setup({after:fn => cleanup.push(fn)});
    ui.init();
    const base = S.miniMap.getSource("mbase");
    const checkTiles = light => {
      assert.ok(base.tiles.length > 0);
      if(workerData.useVworld){
        assert.equal(base.tiles.length,1);
        assert.equal(new URL(base.tiles[0]).hostname,"api.vworld.kr");
        assert.equal(base.tiles[0].includes("/Base/{z}/{y}/{x}.png"),true);
        assert.equal(base.attribution,"공간정보 오픈플랫폼(브이월드)");
        assert.equal(base.tileChanges,0,"테마나 비교 해제로 VWorld 타일을 CARTO로 교체하지 않는다");
      } else {
        assert.equal(base.tiles.every(url => new URL(url).hostname.endsWith(".basemaps.cartocdn.com")),true);
        assert.equal(base.tiles.every(url => url.includes(light ? "/light_all/" : "/dark_all/")),true);
        assert.equal(base.attribution,"© OpenStreetMap · CARTO");
      }
    };
    checkTiles(false);
    ui.load(); checkTiles(false);
    ui.module.setMiniComparison(comparison());
    for(const light of [true,false]){
      S.lightTheme = light; ui.module.styleMiniTheme(); checkTiles(light);
    }
    S.lightTheme = true; ui.module.styleMiniTheme();
    ui.module.setMiniComparison(null); checkTiles(true);
    assert.equal(ui.host.classList.contains("route-detail"),false);
    parentPort.postMessage("ok");
  } finally {
    for(const close of cleanup) close();
    parentPort.close();
  }
} else {

test("상세 미니맵은 실제 메인 이동·줌만 따라가고 골목으로 복귀하며 원자료와 직접 조작을 유지한다",async t => {
  const ui = await setup(t), value = comparison(), before = JSON.stringify(value);
  ui.module.setMiniVerdictsVisible(false);
  ui.module.setMiniRouteVerdicts([...value.baseline,...value.vehicle]);
  ui.module.setMiniComparison(value);
  ui.init();
  ui.moveMain(undefined,{lng:126.9288,lat:35.1498});
  ui.load();
  const mini = S.miniMap;
  assert.equal(ui.host.classList.contains("route-detail"),true);
  assert.equal(ui.host.classList.contains("show"),true,"낮은 메인 지도 줌에서도 상세 미니맵을 표시한다");
  assert.equal(ui.host.querySelector("canvas"),mini.canvas,"MapLibre 컨테이너를 교체하지 않는다");
  assert.equal(ui.host.querySelector(".mini-detail-title").textContent,"목적지 주변");
  assert.match(ui.host.querySelector(".mini-detail-note").textContent,/경로 아래 = 원자료 판정색/);
  assert.match(ui.host.querySelector(".mini-detail-note").textContent,/점 = 큰 지도 중심/);
  assert.doesNotMatch(ui.host.querySelector(".mini-detail-note").textContent,/노란 도로 = 원자료/);
  assert.equal(mini.getLayer("mroute-l").layout.visibility,"none","로드 전에 요청한 판정색 숨김도 적용한다");
  assert.deepEqual(mini.getSource("mcompare-verdicts").data.features,[...value.baseline,...value.vehicle],
    "로드 전에 요청한 두 경로의 원자료 형상·판정만 별도로 표시한다");
  assert.equal(mini.getLayer("mcompare-verdicts-l").layout.visibility,"visible");
  for(const name of detailHandlers) assert.equal(mini[name].isEnabled(),true,`${name} 상세 지도 조작 활성화`);
  assert.equal(mini.touchZoomRotate.rotationEnabled,false,"터치 확대는 허용하되 북쪽 방향은 유지한다");
  const reset = ui.host.querySelector(".mini-detail-reset");
  assert.ok(reset);
  assert.equal(reset.textContent,"골목으로");
  assert.equal(reset.getAttribute("aria-label"),"목적지 골목으로 돌아가기");
  assert.equal(reset.hidden,false);
  assert.deepEqual(mini.getSource("mroute").data.features,[focus]);
  assert.equal(mini.getLayer("mroute-l").paint["line-width"],2);
  assert.deepEqual(mini.frames.at(-1).bounds,[[126.926,35.148],[126.927,35.149]],"전체 출동 경로가 아닌 지정 골목 범위에 맞춘다");
  assert.equal(mini.frames.at(-1).options.maxZoom,16,"기본 골목 프레임도 주변 도로를 볼 수 있는 배율로 제한한다");
  const viewCenter = () => mini.getSource("mview-center").data.features[0];
  assert.deepEqual(viewCenter().geometry.coordinates,[126.9288,35.1498],"로드 전 이동도 현재 큰 지도 중심으로 반영한다");
  assert.equal(viewCenter().properties.label,"현재 지도 중심");
  for(const id of ["mview-center-ring","mview-center-dot"])
    assert.equal(mini.getLayer(id).layout.visibility,"visible");
  for(const kind of ["baseline","vehicle"]){
    assert.deepEqual(mini.getSource(`mcompare-${kind}`).data.features,value[kind]);
    const layer = mini.getLayer(`mcompare-${kind}-l`);
    assert.equal(layer.paint["line-offset"],0,"두 안내선 모두 원자료 도로 중심에 놓는다");
    assert.equal(layer.paint["line-width"],kind === "baseline" ? 2 : 3);
    assert.equal(layer.paint["line-color"],value.colors[kind]);
  }
  const layers = [...mini.layers.keys()];
  const baseline = mini.getLayer("mcompare-baseline-l"), vehicle = mini.getLayer("mcompare-vehicle-l");
  assert.ok(layers.indexOf(vehicle.id) < layers.indexOf(baseline.id),"공유 구간은 파란 실선 위에 흰 점선을 그린다");
  assert.ok(baseline.paint["line-dasharray"][1] > 0,"점선 사이로 아래쪽 파란 경로가 보인다");
  assert.equal(vehicle.paint["line-dasharray"],undefined);
  assert.ok(baseline.paint["line-width"] < vehicle.paint["line-width"],"공유 구간의 파란 경로가 흰 선 양옆에도 남는다");
  for(const id of ["mview-f","mview-halo","mview-l"])
    assert.equal(mini.getLayer(id).layout.visibility,"none");
  // 직접 조작한 카메라는 프로그램의 초기 프레임 설정·테마 변경으로 덮지 않는다.
  const exploredBounds = [[126.925,35.147],[126.9255,35.1475]];
  mini.fitBounds(exploredBounds,{duration:0});
  const exploredFrames = mini.frames.length;
  ui.moveMain(); ui.setZoom(9);
  S.lightTheme = true; ui.module.styleMiniTheme();
  S.lightTheme = false; ui.module.styleMiniTheme();
  assert.equal(mini.frames.length,exploredFrames,"프로그램 이동·줌·테마는 상세 지도를 다시 맞추지 않는다");
  assert.equal(mini.jumps.length,0);
  assert.deepEqual(mini.cameraBounds,exploredBounds);
  assert.equal(ui.host.classList.contains("show"),true);
  assert.equal(ui.host.querySelector(".mini-detail-title").textContent,"목적지 주변");
  ui.moveMain({type:"mousemove"},{lng:126.928,lat:35.15});
  assert.equal(mini.jumps.length,1);
  assert.deepEqual(mini.jumps.at(-1),{center:S.map.getCenter(),zoom:14,bearing:0,pitch:0,
    padding:{top:0,right:0,bottom:0,left:0}},
    "낮은 줌은14까지 유지하고 이전 fitBounds 여백을 지워 지도 중심에 맞춘다");
  assert.deepEqual(viewCenter().geometry.coordinates,[126.928,35.15]);
  assert.equal(ui.host.querySelector(".mini-detail-title").textContent,"현재 지도 주변");
  ui.setZoom(18,{type:"wheel"});
  assert.equal(mini.jumps.length,2,"사용자 줌의 zoom·move 이벤트에서 한 번만 따라간다");
  assert.deepEqual(mini.jumps.at(-1),{center:S.map.getCenter(),zoom:16,bearing:0,pitch:0,
    padding:{top:0,right:0,bottom:0,left:0}});
  ui.moveMain(undefined,{lng:126.929,lat:35.151});
  assert.equal(mini.jumps.length,2,"스크롤 비활성 상태의 프로그램 이동은 따라가지 않는다");
  assert.deepEqual(viewCenter().geometry.coordinates,[126.929,35.151],"카메라 추종 여부와 별개로 중심점은 실제 큰 지도 위치를 표시한다");
  // 실제 MapLibre 5.1.0 휠 프레임은 originalEvent 없이 scrollZoom 활성으로 이어진다.
  ui.setScrollActive(true); ui.setZoom(19);
  assert.equal(mini.jumps.length,3,"원본 이벤트가 없는 휠 프레임도 zoom·move 중 한 번 따라간다");
  assert.deepEqual(mini.jumps.at(-1),{center:S.map.getCenter(),zoom:16,bearing:0,pitch:0,
    padding:{top:0,right:0,bottom:0,left:0}},
    "메인이 더 확대돼도 미니맵은16을 넘지 않는다");
  ui.setZoom(17.5);
  assert.equal(mini.jumps.length,4);
  assert.deepEqual(mini.jumps.at(-1),{center:S.map.getCenter(),zoom:15.5,bearing:0,pitch:0,
    padding:{top:0,right:0,bottom:0,left:0}},
    "상·하한 사이에서는 큰 지도보다 두 단계 넓게 보여준다");
  ui.setScrollActive(false);
  ui.moveMain(undefined,{lng:126.9295,lat:35.1515}); ui.setZoom(17);
  ui.module.styleMiniTheme();
  assert.equal(mini.jumps.length,4,"휠 종료 후 프로그램 이동·줌·테마도 사용자 위치를 덮지 않는다");
  reset.click();
  assert.equal(mini.frames.length,exploredFrames+1,"복귀 버튼을 누를 때만 골목에 다시 맞춘다");
  assert.deepEqual(mini.cameraBounds,[[126.926,35.148],[126.927,35.149]]);
  assert.equal(mini.frames.at(-1).options.bearing,0);
  assert.equal(mini.frames.at(-1).options.pitch,0);
  assert.equal(mini.frames.at(-1).options.maxZoom,16);
  assert.equal(ui.host.querySelector(".mini-detail-title").textContent,"목적지 주변");
  assert.deepEqual(viewCenter().geometry.coordinates,[126.9295,35.1515],"골목 복귀는 실제 지도 중심점을 목적지로 바꾸지 않는다");
  assert.equal(mini.getLayer("mroute-l").layout.visibility,"none","직접 조작·추종·테마·골목 복귀 뒤에도 판정색을 숨긴다");
  assert.deepEqual(mini.getSource("mroute").data.features,[focus],"숨긴 도로의 원본 판정·폭·형상은 남겨 둔다");
  assert.equal(JSON.stringify(value),before,"표시가 입력 판정·폭·경로를 변경하지 않는다");
});

test("일반 비교에서도 계산된 부분 경로만 판정색으로 표시하며 테마·해제를 반영한다",async t => {
  const ui = await setup(t);
  const whole = line([[126.92,35.15],[126.93,35.16]],"blocked");
  const partial = line([[126.922,35.152],[126.93,35.16]],"blocked");
  const unrelated = line([[126.93,35.14],[126.94,35.14]],"clear");
  const originals = [whole,focus,unrelated], routes = [partial,focus];
  const before = JSON.stringify({originals,routes});
  ui.init(originals); ui.load();
  ui.module.setMiniVerdictsVisible(false);
  ui.module.setMiniRouteVerdicts(routes);
  const mini = S.miniMap, layer = mini.getLayer("mcompare-verdicts-l");
  assert.equal(ui.host.classList.contains("route-detail"),false,"골목 발표 프레임 없이도 경로 판정색을 표시한다");
  assert.equal(mini.getLayer("mroute-l").layout.visibility,"none","관계없는 전체 도로 판정색은 계속 숨긴다");
  assert.deepEqual(mini.getSource("mcompare-verdicts").data.features,routes,
    "구간 UID로 전체 형상을 다시 가져오지 않고 출발점 이후의 부분 경로만 표시한다");
  assert.deepEqual(mini.getSource("mroute").data.features,originals);
  assert.equal(layer.layout.visibility,"visible");
  assert.equal(layer.paint["line-width"],9);
  const ids = [...mini.layers.keys()];
  for(const kind of ["baseline","vehicle"]){
    assert.ok(ids.indexOf("mcompare-verdicts-l") < ids.indexOf(`mcompare-${kind}-l`),"판정색은 안내선 아래에 배치한다");
    assert.ok(layer.paint["line-width"] > mini.getLayer(`mcompare-${kind}-l`).paint["line-width"],
      "중앙 안내선 양옆으로 원자료 판정색이 남는다");
  }
  for(const light of [true,false]){
    S.lightTheme = light; ui.module.styleMiniTheme();
    assert.deepEqual(layer.paint["line-color"][1],["coalesce",["get","demo_verdict"],["get","verdict"]],
      "폭 시연 속성이 없으면 원자료 판정으로 색을 고른다");
    assert.deepEqual(layer.paint["line-color"].slice(2),mini.getLayer("mroute-l").paint["line-color"].slice(2),
      "각 판정의 색은 현재 테마의 원자료 색과 일치한다");
    assert.equal(layer.layout.visibility,"visible");
    assert.equal(mini.getLayer("mroute-l").layout.visibility,"none");
  }
  ui.module.setMiniRouteVerdicts([]);
  assert.deepEqual(mini.getSource("mcompare-verdicts").data.features,[]);
  assert.equal(layer.layout.visibility,"none");
  assert.equal(JSON.stringify({originals,routes}),before,"원자료 판정·폭·형상과 경로 입력은 변경하지 않는다");
});

test("차량 폭 변경은 미니맵 늦은 로드와 테마에 최신 색을 적용하고 사용자가 보던 위치를 유지한다",async t => {
  const ui = await setup(t);
  const original = JSON.stringify(focus);
  const value = comparison();
  value.assumed = true;
  value.vehicle = value.vehicle.map(f => ({...f,properties:{...f.properties,
    demo_verdict:"clear",demo_margin_m:1,demo_required_width_m:3}}));
  value.baseline = value.baseline.map(f => ({...f,properties:{...f.properties,
    demo_verdict:"blocked",demo_margin_m:-0.2,demo_required_width_m:3}}));
  ui.module.setMiniVerdictsVisible(false);
  ui.module.setMiniRouteVerdicts([...value.baseline,...value.vehicle]);
  ui.module.setMiniComparison(value);
  ui.init();
  const latest = structuredClone(value);
  latest.vehicle[0].properties.demo_verdict = "needs_cv";
  latest.vehicle[0].properties.demo_margin_m = 0.5;
  ui.module.setMiniRouteVerdicts([...latest.baseline,...latest.vehicle]);
  ui.module.setMiniComparison(latest,{preserveView:true});
  ui.load();
  const mini = S.miniMap, layer = mini.getLayer("mcompare-verdicts-l");
  assert.deepEqual(mini.getSource("mcompare-verdicts").data.features,[...latest.baseline,...latest.vehicle],
    "로드 전 변경 중 마지막 폭 판정만 반영한다");
  assert.match(ui.host.querySelector(".mini-detail-note").textContent,/차량 폭 비교색 · 시연/);
  assert.match(ui.host.querySelector(".mini-detail-note").textContent,/동쪽도 폭 조건 적용/);
  ui.moveMain({type:"mousemove"},{lng:126.928,lat:35.15});
  const frames = mini.frames.length, jumps = mini.jumps.length;
  const camera = mini.camera;
  const refreshed = structuredClone(latest);
  refreshed.vehicle[0].properties.demo_verdict = "clear";
  refreshed.vehicle[0].properties.demo_margin_m = 0.6;
  ui.module.setMiniRouteVerdicts([...refreshed.baseline,...refreshed.vehicle]);
  ui.module.setMiniComparison(refreshed,{preserveView:true});
  assert.equal(mini.frames.length,frames,"폭 재계산은 골목으로 강제 복귀하지 않는다");
  assert.equal(mini.jumps.length,jumps);
  assert.deepEqual(mini.camera,camera);
  assert.equal(ui.host.querySelector(".mini-detail-title").textContent,"현재 지도 주변");
  for(const light of [true,false]){
    S.lightTheme = light; ui.module.styleMiniTheme();
    assert.deepEqual(layer.paint["line-color"][1],["coalesce",["get","demo_verdict"],["get","verdict"]]);
    assert.deepEqual(layer.paint["line-color"].slice(2),mini.getLayer("mroute-l").paint["line-color"].slice(2));
    assert.equal(layer.layout.visibility,"visible");
    assert.equal(mini.getLayer("mroute-l").layout.visibility,"none");
    assert.equal(mini.getSource("mcompare-verdicts").data.features.at(-1).properties.demo_verdict,"clear");
  }
  assert.equal(JSON.stringify(focus),original,"기존 도로에 시연 판정 속성을 덧쓰지 않는다");
  assert.deepEqual(mini.getSource("mroute").data.features,[focus]);
});

test("전체 폭 시연은 주변 도로를 포함한 합성 구간의 최신 색을 늦은 로드와 테마 변경 후에도 보존한다",async t => {
  const ui = await setup(t);
  // 실제 판정 결과를 검증하는 자료가 아니라 전체 표시 상태를 검사하는 합성 도로다.
  const originals = Array.from({length:1281},(_,i) => ({...structuredClone(focus),
    properties:{...focus.properties,seg_uid:`synthetic-${i}`,in_emd:i % 2 === 0}}));
  const first = originals.map((f,i) => ({...f,properties:{...f.properties,
    demo_verdict:["blocked","needs_cv","clear","unknown"][i % 4]}}));
  const latest = first.map(f => ({...f,properties:{...f.properties,demo_verdict:"blocked"}}));
  const before = JSON.stringify({originals,first,latest});
  ui.module.setMiniWidthOverview(first);
  ui.init(originals);
  ui.module.setMiniWidthOverview(latest);
  ui.load();
  const mini = S.miniMap, layer = mini.getLayer("mwidth-overview-l");
  assert.equal(mini.getSource("mwidth-overview").data.features.length,originals.length);
  assert.deepEqual(mini.getSource("mwidth-overview").data.features,latest,"로드 직전 최신 폭 판정만 표시한다");
  assert.deepEqual(mini.getSource("mroute").data.features,originals,"원자료 source는 교체하지 않는다");
  assert.equal(layer.layout.visibility,"visible");
  assert.equal(layer.paint["line-width"],2);
  assert.equal(mini.getLayer("mroute-l").layout.visibility,"none","전체 시연 중에는 원자료 판정색이 겹치지 않는다");
  assert.equal(ui.host.classList.contains("route-detail"),false);
  const frames = mini.frames.length, jumps = mini.jumps.length;
  const previousView = mini.getSource("mview").data;
  ui.module.setMiniWidthOverview(first);
  for(const light of [true,false]){
    S.lightTheme = light; S.dispatchMode = light;
    ui.module.styleMiniTheme(); ui.module.styleMiniRoute();
    assert.deepEqual(layer.paint["line-color"][1],["coalesce",["get","demo_verdict"],["get","verdict"]]);
    assert.deepEqual(layer.paint["line-color"].slice(2),mini.getLayer("mroute-l").paint["line-color"].slice(2));
    assert.equal(layer.layout.visibility,"visible");
    assert.equal(layer.paint["line-width"],2);
    assert.equal(mini.getLayer("mroute-l").layout.visibility,"none");
    assert.deepEqual(mini.getSource("mwidth-overview").data.features,first);
  }
  ui.moveMain({type:"mousemove"},{lng:126.929,lat:35.151});
  assert.notEqual(mini.getSource("mview").data,previousView,"전체 시연에서도 큰 지도 시야 사각형은 갱신한다");
  assert.equal(mini.frames.length,frames,"폭 색상 갱신은 미니맵의 카메라를 재설정하지 않는다");
  assert.equal(mini.jumps.length,jumps);
  assert.equal(JSON.stringify({originals,first,latest}),before,"입력 원자료와 파생 판정은 변경하지 않는다");
});

test("출동 중 늦게 뜬 미니맵도 초록·노랑을 유지하고 빨강·회색을 흐린다",async t => {
  const ui=await setup(t);
  ui.init(); S.dispatchMode=true; ui.load();
  const mini=S.miniMap;
  const expected=["match",["coalesce",["get","demo_verdict"],["get","verdict"]],
    "clear",1,"needs_cv",1,CONFIG.dispatch.dimAlpha/255];
  for(const id of ["mwidth-overview-l","mcompare-verdicts-l"])
    assert.deepEqual(mini.getLayer(id).paint["line-opacity"],expected);
  ui.module.setMiniComparison(comparison());
  ui.module.setMiniRouteVerdicts([focus]);
  S.lightTheme=true; ui.module.styleMiniTheme();
  assert.deepEqual(mini.getLayer("mcompare-verdicts-l").paint["line-opacity"],expected);
  S.dispatchMode=false; ui.module.styleMiniRoute();
  for(const id of ["mwidth-overview-l","mcompare-verdicts-l"])
    assert.equal(mini.getLayer(id).paint["line-opacity"],1);
  assert.equal(mini.getLayer("mcompare-vehicle-l").paint["line-opacity"],undefined,"안내선의 기본 불투명도 유지");
});

test("전체 폭 시연과 경로 비교를 왕복하고 빈 자료와 해제를 구분한다",async t => {
  const ui = await setup(t);
  const overview = [{...focus,properties:{...focus.properties,demo_verdict:"clear"}}];
  ui.init(); ui.load();
  const mini = S.miniMap;
  ui.module.setMiniWidthOverview(overview);
  ui.module.setMiniVerdictsVisible(false);
  assert.equal(mini.getLayer("mwidth-overview-l").layout.visibility,"visible");
  // 호출자는 단계 전환 시 이전 단계 자료를 비우고 다음 단계 자료를 전달한다.
  ui.module.setMiniWidthOverview(null);
  const routes = comparison();
  ui.module.setMiniRouteVerdicts([...routes.baseline,...routes.vehicle]);
  ui.module.setMiniComparison(routes);
  assert.deepEqual(mini.getSource("mwidth-overview").data.features,[]);
  assert.equal(mini.getLayer("mwidth-overview-l").layout.visibility,"none");
  assert.equal(mini.getLayer("mroute-l").layout.visibility,"none");
  assert.equal(mini.getLayer("mcompare-vehicle-l").layout.visibility,"visible");
  assert.equal(mini.getLayer("mview-center-dot").layout.visibility,"visible");
  ui.module.setMiniComparison(null);
  ui.module.setMiniRouteVerdicts([]);
  ui.module.setMiniWidthOverview(overview);
  assert.equal(mini.getLayer("mcompare-vehicle-l").layout.visibility,"none");
  assert.equal(mini.getLayer("mcompare-verdicts-l").layout.visibility,"none");
  assert.equal(mini.getLayer("mwidth-overview-l").layout.visibility,"visible");
  assert.deepEqual(mini.getSource("mwidth-overview").data.features,overview);
  assert.equal(mini.getLayer("mview-l").layout.visibility,"visible");
  assert.equal(mini.getLayer("mview-center-dot").layout.visibility,"none");
  ui.module.setMiniVerdictsVisible(true);
  ui.module.setMiniWidthOverview([]);
  assert.equal(mini.getLayer("mwidth-overview-l").layout.visibility,"visible","빈 배열도 전체 시연이 활성화된 상태다");
  assert.equal(mini.getLayer("mroute-l").layout.visibility,"none","빈 시연 자료를 원자료 판정색으로 대신하지 않는다");
  ui.module.setMiniWidthOverview(null);
  assert.equal(mini.getLayer("mwidth-overview-l").layout.visibility,"none");
  assert.equal(mini.getLayer("mroute-l").layout.visibility,"visible");
  assert.deepEqual(mini.getSource("mwidth-overview").data.features,[]);
});

test("로드 전에 전체 폭 시연을 해제하면 이전 색이 되살아나지 않는다",async t => {
  const ui = await setup(t);
  ui.module.setMiniWidthOverview([focus]);
  ui.init();
  ui.module.setMiniWidthOverview(null);
  ui.load();
  const mini = S.miniMap;
  assert.deepEqual(mini.getSource("mwidth-overview").data.features,[]);
  assert.equal(mini.getLayer("mwidth-overview-l").layout.visibility,"none");
  assert.equal(mini.getLayer("mroute-l").layout.visibility,"visible");
});

test("전체 폭 시연의 반복 갱신은 개요 카메라를 유지하고 실제 단계 전환은 화면을 맞춘다",async t => {
  const ui = await setup(t);
  ui.init(); ui.load();
  const mini = S.miniMap;
  ui.module.setMiniWidthOverview([focus]);
  const initialFrames = mini.frames.length;
  const initialBounds = structuredClone(mini.cameraBounds);
  // 큰 지도 전체 폭 화면이 입력마다 보내는 null → null 갱신이다.
  for(const verdict of ["clear","blocked","needs_cv"]){
    ui.module.setMiniComparison(null,{preserveView:true});
    ui.module.setMiniWidthOverview([{...focus,properties:{...focus.properties,demo_verdict:verdict}}]);
    assert.equal(mini.frames.length,initialFrames,"같은 개요 단계의 폭 갱신은 fitBounds를 반복하지 않는다");
    assert.deepEqual(mini.cameraBounds,initialBounds);
  }
  ui.module.setMiniWidthOverview(null);
  ui.module.setMiniComparison(comparison(),{preserveView:true});
  assert.equal(mini.frames.length,initialFrames+1,"개요에서 경로 상세로 전환할 때는 목적지 주변을 맞춘다");
  ui.module.setMiniComparison(null,{preserveView:true});
  assert.equal(mini.frames.length,initialFrames+2,"경로 상세에서 개요로 전환할 때는 동명동 범위를 맞춘다");
  assert.deepEqual(mini.cameraBounds,S.VIEW.emdBounds);
  ui.module.setMiniComparison(null,{preserveView:true});
  assert.equal(mini.frames.length,initialFrames+2);
  ui.module.setMiniComparison(null);
  assert.equal(mini.frames.length,initialFrames+3,"명시적으로 카메라 보존을 요청하지 않은 해제는 기존 동작을 따른다");
});

test("비교 중 테마·출동 변경을 보존하고 해제하면 개요·시야 사각형·현재 스타일로 복귀한다",async t => {
  const ui = await setup(t);
  ui.init(); ui.load();
  assert.equal(S.miniMap.getLayer("mroute-l").layout.visibility,"visible");
  for(const name of detailHandlers) assert.equal(S.miniMap[name].isEnabled(),false,`${name} 일반 개요에서는 비활성화`);
  ui.module.setMiniVerdictsVisible(false);
  ui.module.setMiniComparison(comparison());
  const mini = S.miniMap;
  S.lightTheme = true; S.dispatchMode = true;
  ui.module.styleMiniTheme(); ui.module.styleMiniRoute();
  assert.equal(mini.getLayer("mroute-l").paint["line-width"],2);
  assert.equal(mini.getLayer("mroute-l").paint["line-opacity"],1);
  assert.equal(mini.getLayer("mroute-l").layout.visibility,"none","테마·출동 스타일 변경은 판정색을 되살리지 않는다");
  const colors = structuredClone(mini.getLayer("mroute-l").paint["line-color"]);
  ui.module.setMiniComparison(null);
  assert.deepEqual(mini.getSource("mview-center").data.features,[],"비교를 해제하면 중심점도 비운다");
  for(const id of ["mview-center-ring","mview-center-dot"])
    assert.equal(mini.getLayer(id).layout.visibility,"none");
  assert.equal(mini.getLayer("mroute-l").layout.visibility,"none","상세 프레임 해제와 판정색 복원은 별도로 처리한다");
  ui.module.setMiniVerdictsVisible(true);
  assert.equal(mini.getLayer("mroute-l").layout.visibility,"visible");
  assert.equal(ui.host.classList.contains("route-detail"),false);
  assert.equal(ui.host.classList.contains("show"),false);
  assert.equal(ui.host.querySelector(".mini-detail-title").hidden,true);
  assert.equal(ui.host.querySelector(".mini-detail-reset").hidden,true);
  for(const name of detailHandlers) assert.equal(mini[name].isEnabled(),false,`${name} 비교 해제 시 비활성화`);
  assert.deepEqual(mini.frames.at(-1).bounds,S.VIEW.emdBounds);
  assert.deepEqual(mini.getLayer("mroute-l").paint["line-color"],colors);
  assert.deepEqual(mini.getLayer("mroute-l").paint["line-width"],["match",["get","verdict"],"clear",2,1]);
  for(const kind of ["baseline","vehicle"]){
    assert.deepEqual(mini.getSource(`mcompare-${kind}`).data.features,[]);
    assert.equal(mini.getLayer(`mcompare-${kind}-l`).layout.visibility,"none");
  }
  for(const id of ["mview-f","mview-halo","mview-l"])
    assert.equal(mini.getLayer(id).layout.visibility,"visible");
  const overviewFrameCount = mini.frames.length, overviewJumpCount = mini.jumps.length;
  const previousView = mini.getSource("mview").data;
  ui.moveMain({type:"mousemove"},{lng:126.929,lat:35.151});
  assert.notEqual(mini.getSource("mview").data,previousView,"일반 개요에서는 메인 시야 사각형만 갱신한다");
  assert.equal(mini.frames.length,overviewFrameCount);
  assert.equal(mini.jumps.length,overviewJumpCount);
  assert.deepEqual(mini.getSource("mview-center").data.features,[],"개요의 메인 이동으로 중심점이 다시 나타나지 않는다");
  S.dispatchMode = false; ui.module.styleMiniRoute();
  assert.equal(mini.getLayer("mroute-l").paint["line-width"],1.3);
  ui.setZoom(18);
  assert.equal(ui.host.classList.contains("show"),true);
});

test("로드 대기 중 가정을 해제하면 지연된 비교선이나 상세 제목이 되살아나지 않는다",async t => {
  const ui = await setup(t);
  ui.module.setMiniVerdictsVisible(false);
  ui.module.setMiniRouteVerdicts([focus]);
  ui.module.setMiniComparison(comparison()); ui.init();
  ui.module.setMiniVerdictsVisible(true);
  ui.module.setMiniRouteVerdicts([]);
  ui.module.setMiniComparison(null); ui.load();
  assert.equal(ui.host.classList.contains("route-detail"),false);
  assert.equal(ui.host.classList.contains("show"),false);
  assert.equal(ui.host.querySelector(".mini-detail-title"),null);
  assert.equal(ui.host.querySelector(".mini-detail-reset")?.hidden ?? true,true);
  for(const name of detailHandlers) assert.equal(S.miniMap[name].isEnabled(),false,`${name} 해제된 로드 대기 요청은 활성화하지 않는다`);
  assert.deepEqual(S.miniMap.getSource("mcompare-vehicle").data.features,[]);
  assert.deepEqual(S.miniMap.getSource("mcompare-verdicts").data.features,[]);
  assert.equal(S.miniMap.getLayer("mcompare-verdicts-l").layout.visibility,"none","로드 전 해제한 경로 판정색은 되살아나지 않는다");
  assert.deepEqual(S.miniMap.getSource("mview-center").data.features,[]);
  for(const id of ["mview-center-ring","mview-center-dot"])
    assert.equal(S.miniMap.getLayer(id).layout.visibility,"none","로드 전 비교 해제도 중심점에 반영한다");
  assert.equal(S.miniMap.getLayer("mview-l").layout.visibility,"visible");
  assert.equal(S.miniMap.getLayer("mroute-l").layout.visibility,"visible","로드 전에 해제한 숨김 요청은 남지 않는다");
  assert.deepEqual(S.miniMap.frames.at(-1).bounds,S.VIEW.emdBounds);
});

test("기본 미니맵은 데모 모듈 없이 개요만 만들고 이전 확장 스타일을 이어받지 않는다",async t => {
  const demo = await setup(t);
  demo.init(); demo.load();
  demo.module.setMiniVerdictsVisible(false);
  demo.module.setMiniComparison(comparison());
  const ui = await setup(t,{demo:false});
  ui.init(); ui.load();
  const mini = S.miniMap;
  assert.equal(ui.module.setMiniComparison,undefined,"기본 모듈에는 데모 제어 API가 없다");
  assert.deepEqual([...mini.sources.keys()],["mbase","mbnd","mroute","mview"]);
  assert.equal([...mini.layers.keys()].some(id => id.startsWith("mcompare") || id.startsWith("mview-center")),false);
  assert.equal(ui.host.querySelector(".mini-detail-title"),null);
  assert.equal(ui.host.classList.contains("route-detail"),false);
  assert.equal(ui.host.classList.contains("show"),false);
  assert.equal(mini.getLayer("mroute-l").layout.visibility,"visible");
  for(const name of detailHandlers) assert.equal(mini[name].isEnabled(),false);
  S.lightTheme = true; S.dispatchMode = true;
  ui.module.styleMiniTheme(); ui.module.styleMiniRoute();
  assert.equal(mini.getLayer("mroute-l").layout.visibility,"visible");
  assert.deepEqual(mini.getLayer("mroute-l").paint["line-width"],["match",["get","verdict"],"clear",2,1]);
  const previousView = mini.getSource("mview").data;
  ui.setZoom(18,{type:"wheel"});
  assert.equal(ui.host.classList.contains("show"),true);
  assert.notEqual(mini.getSource("mview").data,previousView);
  assert.equal(mini.jumps.length,0,"개요는 큰 지도 이동 시 카메라를 따라가지 않는다");
  assert.equal(mini.frames.length,0,"공통 모듈은 새 상세 프레임을 만들지 않는다");
});

test("VWorld와 CARTO 대체 모드는 초기화·밝고 어두운 테마·비교 해제 후에도 각 공급자를 유지한다",async () => {
  for(const useVworld of [true,false]){
    await new Promise((resolve,reject) => {
      const worker = new Worker(new URL(import.meta.url),{workerData:{useVworld}});
      let verified = false;
      worker.on("message",message => { verified = message === "ok"; });
      worker.on("error",reject);
      worker.on("exit",code => code === 0 && verified ? resolve()
        : reject(new Error(`${useVworld ? "VWorld" : "CARTO"} 공급자 검사 미완료 (${code})`)));
    });
  }
});

}
