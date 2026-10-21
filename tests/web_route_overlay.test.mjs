/* WebGL 깊이와 별개인 실제 SVG 경로: 투영·겹침·정리 동작을 검증한다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
import {createRouteOverlay} from "../web/js/demo/route-overlay.js";
import {addPhotoRoadHighlight,PHOTO_ROAD_LAYERS,NEARBY_CCTV_ROAD_LAYERS}
  from "../web/js/layers/photo-road.js";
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
  let project = ([lng,lat]) => ({x:lng*10,y:lat*10}), zoom=17, markers=[];
  const layers=new Map(), images=new Map(),sources=new Map([["seg",{}]]);
  const map = {getCanvasContainer:() => host, project:c => project(c),
    getSource:id=>sources.get(id),addSource:(id,source)=>sources.set(id,source),
    getStyle:()=>({layers:[...layers.values()]}),addLayer:layer=>layers.set(layer.id,layer),
    getLayer:id=>layers.get(id), getLayoutProperty:(id,key)=>layers.get(id)?.layout?.[key],
    getPaintProperty:(id,key)=>layers.get(id)?.paint?.[key], getImage:id=>images.get(id),
    getZoom:()=>zoom,queryRenderedFeatures:({layers:ids})=>markers.filter(f=>ids.includes(f.layer.id)),
    on:(event,fn) => events.set(event,fn),
    off:(event,fn) => {if(events.get(event) === fn) events.delete(event);}};
  const overlay = createRouteOverlay(map), svg = host.querySelector("svg");
  t.after(() => {overlay.destroy(); dom.window.close();});
  return {overlay,svg,host,events,dom,layers,images,map,project:value => {project=value;},
    zoom:value=>{zoom=value;},markers:value=>{markers=value;}};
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


const marker=(layer,coordinates,properties={})=>({layer:{id:layer},properties,
  geometry:{type:"Point",coordinates}});
function addTestMarkers(ui){
  // 투명 여백과 들쭉날쭉한 가장자리가 있는 작은 합성 아이콘이다.
  const pixels=new Uint8Array(4*6*4);
  for(const [x,y] of [[1,1],[2,1],[2,2]]) pixels[(y*4+x)*4+3]=255;
  const image={data:{width:4,height:6,data:pixels},pixelRatio:2};
  for(const name of ["sign-cctv","od-pin-from","od-pin-to"])ui.images.set(name,image);
  ui.layers.set("m-cctv-sign",{layout:{"icon-image":"sign-cctv","icon-anchor":"bottom",
    "icon-size":["interpolate",["linear"],["zoom"],15,.5,17,1],"icon-offset":[2,0]},
    paint:{"icon-translate":[0,-5]}});
  ui.layers.set("od-pin",{layout:{"icon-image":["match",["get","role"],"from","od-pin-from","od-pin-to"],
    "icon-anchor":"bottom","icon-size":1,"icon-offset":[0,3]}});
  ui.layers.set("od-dot",{paint:{"circle-radius":3.5,"circle-stroke-width":1.6}});
}

test("CCTV와 출발·도착의 실제 아이콘/지점 영역만 선보다 앞에 남기고 투명 여백은 뚫지 않는다",t=>{
  const ui=setup(t);addTestMarkers(ui);
  const pins=[marker("m-cctv-sign",[1,2]),marker("od-pin",[3,4],{role:"from"}),
    marker("od-pin",[5,6],{role:"to"}),marker("od-dot",[3,4],{role:"from"})];
  ui.markers([...pins,pins[0]]); // 타일 경계의 중복 결과는 하나만 가린다.
  ui.overlay.setRoutes({vehicle:[feature([[1,2],[5,6]])]},COLORS);
  const mask=ui.svg.querySelector("mask"), group=mask.querySelector("g");
  assert.equal(ui.svg.querySelector('g[mask]').getAttribute("mask"),`url(#${mask.id})`);
  assert.equal(group.querySelectorAll("use").length,3);
  assert.equal(group.querySelectorAll("circle").length,1);
  assert.equal(group.querySelector('[data-marker-layer="m-cctv-sign"]').getAttribute("transform"),"translate(11 12) scale(0.5)");
  const pinUses=[...group.querySelectorAll('[data-marker-layer="od-pin"]')];
  assert.equal(pinUses[0].getAttribute("transform"),"translate(29 40) scale(0.5)");
  assert.notEqual(pinUses[0].getAttribute("href"),pinUses[1].getAttribute("href"),"출발/도착의 현재 이미지 선택을 따른다");
  assert.equal(group.querySelector("circle").getAttribute("r"),"5.1");
  const silhouette=ui.svg.querySelector(group.querySelector("use").getAttribute("href"));
  assert.equal(silhouette.querySelector("path").getAttribute("d"),"M1 1h2v1h-2ZM2 2h1v1h-1Z","큰 사각형 대신 실제 alpha 픽셀만 가린다");
  assert.equal(ui.svg.querySelectorAll('path[data-role]').length,2,"마커 자체를 복제해서 그리지 않는다");
});

test("마커 마스크는 이동·줌·표지판 높이·숨김·출발도착 변경을 현재 렌더에 맞춘다",t=>{
  const ui=setup(t);addTestMarkers(ui);
  ui.markers([marker("m-cctv-sign",[1,2]),marker("od-pin",[3,4],{role:"from"})]);
  ui.overlay.setRoutes({vehicle:[feature([[1,2],[3,4]])]},COLORS);
  const group=ui.svg.querySelector('[data-route-marker-mask]');
  const first=group.firstElementChild;
  ui.events.get("render")();
  assert.equal(group.firstElementChild,first,"변화 없는 프레임에서는 마스크 DOM을 다시 만들지 않는다");
  ui.project(([x,y])=>({x:x*20,y:y*20}));ui.zoom(16);
  ui.layers.get("m-cctv-sign").paint["icon-translate"]=[0,-8];
  ui.events.get("render")();
  assert.equal(group.querySelector('[data-marker-layer="m-cctv-sign"]').getAttribute("transform"),"translate(20.75 29.75) scale(0.375)");
  ui.layers.get("m-cctv-sign").layout.visibility="none";
  ui.markers([marker("m-cctv-sign",[1,2]),marker("od-pin",[7,8],{role:"to"})]);
  ui.events.get("render")();
  assert.equal(group.querySelectorAll("use").length,1);
  assert.equal(group.firstElementChild.getAttribute("transform"),"translate(139 160) scale(0.5)");
  ui.markers([]);ui.events.get("render")();
  assert.equal(group.children.length,0,"없어진 마커 자리에 오래된 구멍을 남기지 않는다");
  ui.overlay.clear();
  assert.equal(ui.svg.querySelector("mask"),null);
});

test("선택 CCTV 글로우의 여백 보정도 데모 안내선 마스크가 같은 위치로 따라간다",t=>{
  const ui=setup(t);addTestMarkers(ui);
  const base=ui.images.get("sign-cctv");
  // 좌우·위아래에 2px씩 늘어난 선택 sprite와 그에 따른 bottom-anchor 보정이다.
  const glowPixels=new Uint8Array(8*10*4).fill(255);
  glowPixels[3]=51;
  ui.images.set("sign-cctv-glow",{data:{width:8,height:10,data:glowPixels},pixelRatio:2});
  const sign=ui.layers.get("m-cctv-sign");
  sign.layout["icon-image"]=["match",["get","cctv_site_id"],"selected","sign-cctv-glow","sign-cctv"];
  sign.layout["icon-offset"]=["match",["get","cctv_site_id"],"selected",["literal",[2,1]],["literal",[2,0]]];
  ui.markers([marker("m-cctv-sign",[1,2],{cctv_site_id:"selected"}),
    marker("m-cctv-sign",[3,4],{cctv_site_id:"other"})]);
  ui.overlay.setRoutes({vehicle:[feature([[1,2],[3,4]])]},COLORS);
  const uses=[...ui.svg.querySelectorAll('[data-route-marker-mask] use')];
  assert.equal(uses[0].getAttribute("transform"),"translate(10 11) scale(0.5)");
  assert.equal(uses[1].getAttribute("transform"),"translate(31 32) scale(0.5)");
  assert.notEqual(uses[0].getAttribute("href"),uses[1].getAttribute("href"));
  const glowMask=ui.svg.querySelector(uses[0].getAttribute("href"));
  assert.equal(glowMask.querySelector('path[fill-opacity="0.2"]').getAttribute("d"),"M0 0h1v1h-1Z",
    "약한 글로우에서는 경로를 완전히 끊지 않고 같은 농도로만 가린다");
  assert.equal(ui.images.get("sign-cctv"),base,"선택하지 않은 CCTV 원본은 유지한다");
  assert.ok(!ui.svg.innerHTML.includes("NaN"),"literal 배열을 식으로 오인하지 않는다");
});

const highlightedRoad=(id,coordinates,type="LineString")=>({layer:{id},properties:{seg_uid:"road-a"},
  geometry:{type,coordinates}});
const roadPair=(ids,coordinates)=>ids.map(id=>highlightedRoad(id,coordinates));

test("선택 도로는 실제 강조색·줌 선폭으로 경로 SVG 위에 그리며 CCTV 마스크를 공유한다",t=>{
  const ui=setup(t);addTestMarkers(ui);addPhotoRoadHighlight(ui.map);ui.zoom(18);
  const line=[[1,2],[3,4]];
  const roads=NEARBY_CCTV_ROAD_LAYERS.flatMap(id=>[
    highlightedRoad(id,line),highlightedRoad(id,[...line].reverse()),
    highlightedRoad(id,[line,[[5,6],[7,8]],[[9,10],[11,12]]],"MultiLineString"),
  ]);
  ui.markers([...roads,marker("m-cctv-sign",[1,2])]);
  ui.overlay.setRoutes({vehicle:[feature(line)]},COLORS);
  const group=ui.svg.querySelector("[data-route-road-highlights]"),lines=group.parentElement;
  assert.equal(lines.lastElementChild,group,"선택 도로가 파란 안내선보다 나중에 그려진다");
  assert.equal(lines.getAttribute("mask"),`url(#${ui.svg.querySelector("mask").id})`);
  assert.equal(ui.svg.querySelectorAll('[data-route-marker-mask] use').length,1);
  assert.equal(group.children.length,2,"타일 중복과 역방향 중복은 같은 도로를 두 번 그리지 않는다");
  assert.deepEqual([...group.children].map(path=>path.getAttribute("data-road-layer")),NEARBY_CCTV_ROAD_LAYERS);
  for(const path of group.children){
    assert.equal(path.getAttribute("d"),"M10.00,20.00 L30.00,40.00 M50.00,60.00 L70.00,80.00 M90.00,100.00 L110.00,120.00");
    assert.equal(path.getAttribute("stroke-linecap"),"round");
    assert.equal(path.getAttribute("stroke-linejoin"),"round");
    assert.equal(path.getAttribute("stroke-opacity"),"1");
  }
  assert.deepEqual([...group.children].map(path=>[path.getAttribute("stroke"),path.getAttribute("stroke-width")]),
    [["#ffffff","14"],["#b45bff","10"]]);
  const nativeLine=ui.layers.get(NEARBY_CCTV_ROAD_LAYERS[1]);
  nativeLine.paint["line-color"]="#a76dff";nativeLine.paint["line-opacity"]=.65;
  ui.zoom(20);ui.events.get("render")();
  assert.equal(group.lastElementChild.getAttribute("stroke"),"#a76dff","색을 별도 정본으로 복제하지 않는다");
  assert.equal(group.lastElementChild.getAttribute("stroke-width"),"12");
  assert.equal(group.lastElementChild.getAttribute("stroke-opacity"),"0.65");
});

test("선택 도로는 현재 투영·사진 선택 교체를 반영하고 같은 프레임에서는 DOM을 유지한다",t=>{
  const ui=setup(t);addPhotoRoadHighlight(ui.map);
  ui.markers(roadPair(NEARBY_CCTV_ROAD_LAYERS,[[1,2],[3,4]]));
  ui.overlay.setRoutes({vehicle:[feature([[1,2],[3,4]])]},COLORS);
  const group=ui.svg.querySelector("[data-route-road-highlights]"),first=group.firstElementChild;
  ui.map.getSource=()=>assert.fail("렌더는 내부 source나 별도 선택 데이터에 접근하지 않는다");
  ui.events.get("render")();
  assert.equal(group.firstElementChild,first);
  ui.project(([x,y])=>({x:x*20+1,y:y*-10+100}));
  ui.markers(roadPair(PHOTO_ROAD_LAYERS,[[5,6],[7,8]]));
  ui.events.get("render")();
  assert.deepEqual([...group.children].map(path=>path.getAttribute("data-road-layer")),PHOTO_ROAD_LAYERS);
  for(const path of group.children)
    assert.equal(path.getAttribute("d"),"M101.00,40.00 L141.00,20.00","이전 CCTV 도로를 남기지 않는다");
  ui.markers(roadPair(PHOTO_ROAD_LAYERS,[[NaN,6],[7,8]]));
  ui.events.get("render")();
  assert.equal(group.children.length,0,"투영 불가능한 형상을 화면에 남기지 않는다");
});

test("지도 강조 숨김·제거·조회 결과 해제는 SVG의 오래된 도로도 지운다",t=>{
  const ui=setup(t);addPhotoRoadHighlight(ui.map);
  const roads=roadPair(NEARBY_CCTV_ROAD_LAYERS,[[1,2],[3,4]]);
  ui.markers(roads);ui.overlay.setRoutes({vehicle:[feature([[1,2],[3,4]])]},COLORS);
  const group=ui.svg.querySelector("[data-route-road-highlights]");
  for(const id of NEARBY_CCTV_ROAD_LAYERS) ui.layers.get(id).layout.visibility="none";
  ui.events.get("render")();
  assert.equal(group.children.length,0,"항공 정합 검증에서 숨긴 강조를 SVG가 되살리지 않는다");
  for(const id of NEARBY_CCTV_ROAD_LAYERS) ui.layers.get(id).layout.visibility="visible";
  ui.events.get("render")();assert.equal(group.children.length,2);
  ui.layers.delete(NEARBY_CCTV_ROAD_LAYERS[0]);ui.events.get("render")();
  assert.equal(group.children.length,1);
  assert.equal(group.firstElementChild.getAttribute("data-road-layer"),NEARBY_CCTV_ROAD_LAYERS[1]);
  ui.markers([]);ui.events.get("render")();assert.equal(group.children.length,0);
});

test("재탐색·초기화·지도 제거는 선택 도로 SVG와 렌더 작업도 함께 정리한다",t=>{
  const ui=setup(t);addPhotoRoadHighlight(ui.map);
  ui.markers(roadPair(NEARBY_CCTV_ROAD_LAYERS,[[1,2],[3,4]]));
  ui.overlay.setRoutes({vehicle:[feature([[1,2],[3,4]])]},COLORS);
  const previous=ui.svg.querySelector("[data-route-road-highlights]");
  ui.markers(roadPair(PHOTO_ROAD_LAYERS,[[5,6],[7,8]]));
  ui.overlay.setRoutes({baseline:[feature([[5,6],[7,8]])]},COLORS);
  assert.equal(previous.isConnected,false);
  assert.equal(ui.svg.querySelectorAll(`[data-road-layer="${NEARBY_CCTV_ROAD_LAYERS[1]}"]`).length,0);
  assert.equal(ui.svg.querySelectorAll(`[data-road-layer="${PHOTO_ROAD_LAYERS[1]}"]`).length,1);
  ui.overlay.clear();ui.events.get("render")();
  assert.equal(ui.svg.querySelector("[data-route-road-highlights]"),null);
  assert.equal(ui.svg.style.display,"none");
  ui.overlay.setRoutes({vehicle:[feature([[5,6],[7,8]])]},COLORS);
  ui.overlay.destroy();
  assert.equal(ui.host.querySelector("[data-route-road-highlights]"),null);
  assert.equal(ui.events.size,0);
});
