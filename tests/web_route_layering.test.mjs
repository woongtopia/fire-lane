import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import vm from "node:vm";

globalThis.CONFIG = vm.runInNewContext(
  readFileSync(new URL("../web/config.js", import.meta.url), "utf8") + "\nCONFIG;");
const {S} = await import("../web/js/state.js");
const {initRoute} = await import("../web/js/ui/route.js");
const {segColor, ROAD_LABEL_LAYER, roadLabelPaint} = await import("../web/js/layers/segments.js");
const {addPhotoRoadHighlight} = await import("../web/js/layers/photo-road.js");

test("공통 지도는 판정색 위·시설과 출발도착 핀 아래에 파란 채움·흰 외곽·흰 진행 화살표를 그린다", async () => {
  const layers = [], callbacks = new Map(), images = new Map();
  const map = {
    on(event, callback){ callbacks.set(event, callback); },
    once(event, callback){ callbacks.set(event, callback); },
    addSource(){},
    getSource:id => id === "seg" ? {} : undefined,
    getStyle:() => ({layers}),
    hasImage(id){ return images.has(id); },
    addImage(id, data, options){ images.set(id, { data, options }); },
    getLayer(id){ return layers.find(layer => layer.id === id); },
    addLayer(layer, before){
      const index = before ? layers.findIndex(item => item.id === before) : layers.length;
      assert.ok(index >= 0, `기준 레이어 ${before}가 먼저 존재해야 한다`);
      layers.splice(index, 0, layer);
    },
    moveLayer(id, before){
      const index = layers.findIndex(layer => layer.id === id);
      assert.ok(index >= 0);
      const [layer] = layers.splice(index, 1);
      this.addLayer(layer, before);
    },
  };
  const empty = {type:"FeatureCollection", features:[]};
  const add = id => () => map.addLayer({id});
  const noop = () => {};
  const context = {
    S, CONFIG:{markers:[]},
    loadInitial:async () => ({poi:empty, buildings:empty, segments:empty}),
    createMap:() => (S.map = map), apartmentView:view => view, addApartmentCandidates:noop,
    addMask:add("mask"), addBoundary:add("boundary"), addBuildings:add("bld-3d"),
    addHydrantPulse:() => { add("hyd-pulse2")(); add("hyd-pulse")(); },
    addSegments:add("seg-l"), addPhotoRoadHighlight,
    addCoverage:() => map.addLayer({id:"coverage"}, "seg-l"),
    addMarkers:add("mk-3d"), addSigns:add("m-cctv-sign"),
    addPoles:add("poles"), addPoi:add("poi"), initDefaultOD:add("od-pin"),
    initRoute,
    bindMarkerPopups:noop, placeSigns:noop, syncCctv:noop, bindTooltip:noop,
    bindPolePopups:noop, buildVerdictLegend:noop,
    renderStats:noop, buildToggleRows:noop,
    bindToggles:noop, initClock:() => null,
  };
  // 부트스트랩 호출 순서는 실제 코드를 실행하고, 데이터 로딩·지도 주변 기능만 대체한다.
  const source = readFileSync(new URL("../web/js/app.js", import.meta.url), "utf8")
    .replace(/^import .+;\r?$/gm, "")
    .replace("export async function startMap", "async function startMap");
  const startMap = vm.runInNewContext(source + "\nstartMap;", context);
  await startMap();
  callbacks.get("style.load")();

  const index = id => layers.findIndex(layer => layer.id === id);
  assert.ok(index("seg-l") < index("od-route-verdict"), "선택 경로의 판정색 띠가 원래 도로 판정 위에 표시된다");
  assert.ok(index("od-route-verdict") < index("od-route-casing"), "강조한 판정색은 흰 외곽 아래에 둔다");
  assert.ok(index("od-route-casing") < index("od-route-l"), "흰 외곽 위에 파란 채움을 표시한다");
  assert.ok(index("seg-l") < index("od-route-l"), "판정색이 안내선을 덮지 않는다");
  assert.ok(index("od-route-l") < index("od-route-arrows-l"), "진행방향은 안내선 위에 표시한다");
  for(const id of ["mk-3d", "m-cctv-sign", "poi", "od-pin"])
    assert.ok(index("od-route-arrows-l") < index(id), `${id}가 안내선과 화살표에 가리지 않는다`);
  assert.ok(index("od-route-arrows-l") < index("od-access-l"), "접근 미확인 보조선도 읽을 수 있다");
  for(const id of ["cctv-photo-road-halo","cctv-photo-road-line"]){
    assert.ok(index("seg-l") < index(id), "사진 연결 도로는 판정선 위에 표시한다");
    assert.ok(index(id) < index("m-cctv-sign"), "사진 도로가 CCTV 아이콘을 가리지 않는다");
    assert.ok(index(id) < index("od-pin"), "사진 도로가 출발·도착 핀을 가리지 않는다");
  }
  const paint = map.getLayer("od-route-l").paint;
  assert.equal(paint["line-opacity"], 1);
  assert.equal(paint["line-color"], "#0788f5", "중심 채움은 파란색이다");
  const width = paint["line-width"];
  const casing = map.getLayer("od-route-casing");
  const verdict = map.getLayer("od-route-verdict");
  assert.equal(verdict.source, "od-route", "도로별 판정 속성과 부분 간선 형상을 유지한다");
  assert.deepEqual(verdict.paint["line-color"], segColor(), "원래 지도·범례와 같은 판정색을 사용한다");
  assert.equal(verdict.paint["line-opacity"], 1, "선택 경로 아래 판정색은 배경과 섞이지 않는다");
  assert.equal(verdict.layout["line-cap"], "butt", "구간 끝 너머로 판정색을 늘리지 않는다");
  assert.equal(verdict.layout["line-join"], "round");
  assert.equal(casing.source, "od-route-arrows", "연결된 표시 형상으로 조각 사이 둥근 테두리 중복을 막는다");
  assert.equal(casing.paint["line-color"], "#ffffff");
  assert.equal(casing.paint["line-opacity"], 1);
  assert.equal(casing.paint["line-gap-width"], undefined, "흰 외곽은 빈 중앙 없이 채움 아래에 그린다");
  assert.doesNotMatch(JSON.stringify(width), /width_min_m/, "도로폭의 배수로 판정색을 덮지 않는다");
  for(let i = 4; i < width.length; i += 2){
    assert.ok(width[i] >= 6 && width[i] <= 10, "각 줌의 안내선은 6~10px 범위다");
    assert.equal(casing.paint["line-width"][i]-width[i], 4, "흰 외곽은 파란 채움 양옆 각 2px다");
    assert.equal(verdict.paint["line-width"][i]-casing.paint["line-width"][i], 8,
      "판정색 띠는 흰 외곽 양옆으로 각 4px씩 보인다");
  }
  for(const id of ["od-route-casing", "od-route-l"]){
    assert.equal(map.getLayer(id).layout["line-cap"], "round");
    assert.equal(map.getLayer(id).layout["line-join"], "round");
  }
  const arrows = map.getLayer("od-route-arrows-l").layout;
  assert.equal(arrows["symbol-placement"], "line");
  assert.equal(arrows["icon-rotation-alignment"], "map");
  assert.equal(arrows["icon-keep-upright"], false, "역방향 경로 화살표를 강제로 뒤집지 않는다");
  assert.ok(arrows["symbol-spacing"] >= 60, "짧은 간선마다 화살표를 겹치지 않는다");
  const { data:image, options } = images.get(arrows["icon-image"]);
  assert.equal(options.pixelRatio, 2);
  const opaqueAt = (x, y) => image.data[(y*image.width+x)*4+3] > 128;
  assert.equal(opaqueAt(24, 16), true, "삼각형 꼭짓점은 진행 +x를 향한다");
  assert.equal(opaqueAt(24, 12), false);
  assert.equal(opaqueAt(8, 12), true, "삼각형의 넓은 밑변은 뒤에 남는다");
  for(let i = 0; i < image.data.length; i += 4) if(image.data[i+3])
    assert.deepEqual([...image.data.slice(i, i+3)], [255, 255, 255]);
});

test("라이트·다크 전환은 선택 경로의 판정색 띠도 원래 도로·범례와 같은 색으로 바꾼다", () => {
  const previousMap = S.map, previousTheme = S.lightTheme;
  const paint = new Map();
  S.map = {
    getLayer:id => ["seg-l", "od-route-verdict", "seg-label"].includes(id),
    setPaintProperty:(id, key, value) => paint.set(`${id}:${key}`, value),
  };
  const document = { documentElement:{ dataset:{} }, getElementById:() => null,
    querySelectorAll:() => [], querySelector:() => null };
  const source = readFileSync(new URL("../web/js/ui/theme.js", import.meta.url), "utf8")
    .replace(/^import .+;\r?$/gm, "").replace(/export function /g, "function ");
  const setTheme = vm.runInNewContext(source + "\nsetTheme;", {
    S, CONFIG, document, segColor, ROAD_LABEL_LAYER, roadLabelPaint, USE_VWORLD:true,
  });
  try {
    let lightColor;
    for(const mode of ["light", "dark"]){
      setTheme(mode);
      assert.equal(paint.get("base:raster-brightness-max"), mode === "light" ? .55 : 1,
        "배경 밝기 조절과 선택 경로의 판정색 갱신을 함께 유지한다");
      assert.deepEqual(paint.get("od-route-verdict:line-color"), segColor());
      assert.deepEqual(paint.get("od-route-verdict:line-color"), paint.get("seg-l:line-color"));
      // 도로명 라벨은 지면 밝기에 맞춰 글자색만 바꾸고 판정색이 비치는 불투명도는 유지한다.
      assert.equal(paint.get("seg-label:text-color"), mode === "light" ? CONFIG.roadLabel.colorLight : CONFIG.roadLabel.colorDark);
      assert.equal(paint.get("seg-label:text-opacity"), CONFIG.roadLabel.opacity);
      if(mode === "light") lightColor = paint.get("od-route-verdict:line-color");
      else assert.notDeepEqual(paint.get("od-route-verdict:line-color"), lightColor);
    }
  } finally {
    S.map = previousMap;
    S.lightTheme = previousTheme;
  }
});
