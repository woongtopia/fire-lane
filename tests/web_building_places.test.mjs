import assert from "node:assert/strict";
import test from "node:test";
import { buildingPlace, buildingPlaces } from "../web/js/building-places.js";
import { addBuildings } from "../web/js/layers/mask.js";
import { S } from "../web/js/state.js";

const building = (properties = {}, coordinates = [[[126.92, 35.15], [126.921, 35.15],
  [126.921, 35.151], [126.92, 35.15]]]) => ({type:"Feature", properties,
  geometry:{type:"Polygon", coordinates}});

test("건물명·시군구용 이름을 보존하고 명시 원룸명과 발행 대표점을 지도·검색에 공유한다", () => {
  const feature = building({BUL_MAN_NO:"7", BULD_NM:"한빛빌라", POS_BUL_NM:" 한빛 원 룸 ",
    place_lng:126.9205, place_lat:35.1504});
  const before = structuredClone(feature), place = buildingPlace(feature);
  assert.equal(place.name, "한빛 원 룸");
  assert.equal(place.kind, "원룸");
  assert.deepEqual(place.names, ["한빛빌라", "한빛 원 룸"]);
  assert.deepEqual(place.c, [126.9205, 35.1504]);
  assert.deepEqual(feature, before, "입력 원본을 변경하지 않는다");
});

test("중복 이름은 한 번만 유지하며 가구수나 자유기술 용도로 원룸을 확정하지 않는다", () => {
  assert.deepEqual(buildingPlace(building({BULD_NM:" 한빛 빌라 ", POS_BUL_NM:"한빛빌라"})).names,
    ["한빛 빌라"]);
  assert.equal(buildingPlace(building({BULD_NM:"다가구주택", fml_cnt:20, use_main:"단독주택"})).kind, "건물");
  assert.equal(buildingPlace(building({fml_cnt:20, use_main:"단독주택"})), null);
  assert.equal(buildingPlace(building({BULD_NM:123, POS_BUL_NM:""})), null);
});

test("다중·다가구주택 후보는 등록 이름을 우선하고 이름이 없으면 등록 주소를 표시한다", () => {
  const named = buildingPlace(building({BDTYP_CD:"01003", BULD_NM:"한빛빌라",
    POS_BUL_NM:"한빛주택", road_address:"동명로 12"}));
  assert.equal(named.kind, "원룸 후보");
  assert.equal(named.name, "한빛빌라");
  assert.equal(named.addr, "동명로 12");
  assert.match(named.evidence, /다가구주택.*미확인/);
  const municipal = buildingPlace(building({BDTYP_CD:"01002", POS_BUL_NM:"서석하우스",
    road_address:"동명로 14"}));
  assert.equal(municipal.name, "서석하우스");
  for(const code of ["01002", "01003"]){
    const unnamed = buildingPlace(building({BDTYP_CD:code, road_address:"  동명로  12-1 "}));
    assert.equal(unnamed.name, "동명로 12-1");
    assert.equal(unnamed.kind, "원룸 후보");
    assert.deepEqual(unnamed.names, [], "주소를 등록 이름인 것처럼 저장하지 않는다");
    assert.match(unnamed.evidence, /실제 원룸 여부 미확인/);
  }
  assert.equal(buildingPlace(building({BDTYP_CD:"01003"})), null,
    "등록 이름과 주소가 모두 없으면 표시명을 만들어 내지 않는다");
  assert.equal(buildingPlace(building({BDTYP_CD:"02003", road_address:"동명로 12"})), null,
    "용도 대상이 아닌 무명 건물은 주소만으로 추가하지 않는다");
});

test("다세대주택으로 등록된 명시 원룸도 용도 후보와 함께 유지한다", () => {
  const place = buildingPlace(building({BDTYP_CD:"02003", BULD_NM:"현희원룸",
    road_address:"동계로 20"}));
  assert.equal(place.kind, "원룸");
  assert.equal(place.name, "현희원룸");
  assert.match(place.evidence, /등록 이름/);
});

test("이름이 같은 다른 건물은 남기고 같은 건물의 중복 피처만 제거한다", () => {
  const a = building({BUL_MAN_NO:"1", POS_BUL_NM:"한빛원룸", place_lng:126.92, place_lat:35.15});
  const b = building({BUL_MAN_NO:"2", POS_BUL_NM:"한빛원룸", place_lng:126.93, place_lat:35.16});
  const c = building({BUL_MAN_NO:"3", POS_BUL_NM:"한빛원룸", place_lng:126.92, place_lat:35.15});
  const places = buildingPlaces([a, b, structuredClone(a), c]);
  assert.equal(places.length, 3);
  assert.equal(new Set(places.map(place => place.id)).size, 3);
});

test("구형 Polygon·MultiPolygon은 기존 첫 좌표를 사용하고 잘못된 좌표는 제외한다", () => {
  const old = building({BULD_NM:"구형원룸", place_lng:null, place_lat:null});
  assert.deepEqual(buildingPlace(old).c, [126.92, 35.15]);
  old.geometry = {type:"MultiPolygon", coordinates:[old.geometry.coordinates]};
  assert.deepEqual(buildingPlace(old).c, [126.92, 35.15]);
  old.geometry.coordinates = [];
  assert.equal(buildingPlace(old), null);
  old.properties.place_lng = 999; old.properties.place_lat = 35;
  assert.equal(buildingPlace(old), null);
  old.properties.place_lng = 126.92; old.properties.place_lat = 35.15;
  assert.deepEqual(buildingPlace(old).c, [126.92, 35.15]);
});

test("지도는 원룸·후보의 이름 또는 주소를 표시하고 팝업 근거를 HTML로 해석하지 않는다", t => {
  const sources = new Map(), layers = new Map(), events = new Map(), popups = [];
  const previousMap = S.map, previousPopup = globalThis.maplibregl;
  const canvas = {style:{}};
  S.map = {addSource:(id, source) => sources.set(id, source),
    addLayer:layer => layers.set(layer.id, layer), getCanvas:() => canvas,
    on:(event, id, callback) => events.set(`${event}:${id}`, callback)};
  globalThis.maplibregl = {Popup:class {
    constructor(){ this.removed = false; popups.push(this); }
    setLngLat(c){ this.c = c; return this; }
    setText(text){ this.text = text; return this; }
    setHTML(){ assert.fail("건물 이름을 HTML로 넣지 않는다"); }
    addTo(map){ this.map = map; return this; }
    remove(){ this.removed = true; }
  }};
  t.after(() => { S.map = previousMap; globalThis.maplibregl = previousPopup; });
  const malicious = '<img src=x onerror="alert(1)">원룸';
  const input = {type:"FeatureCollection", features:[
    building({BUL_MAN_NO:"1", BULD_NM:"보통빌라"}),
    building({BUL_MAN_NO:"2", POS_BUL_NM:malicious, place_lng:126.9204, place_lat:35.1504}),
    building({BUL_MAN_NO:"3", fml_cnt:40}),
    building({BUL_MAN_NO:"4", BDTYP_CD:"01003", road_address:"동명로 12-1"}),
  ]};
  const before = structuredClone(input);
  addBuildings(input);
  assert.ok(layers.has("bld-3d"), "기존 건물 외형을 유지한다");
  const points = sources.get("building-places").data.features;
  assert.equal(points.length, 2);
  assert.equal(points[0].properties.name, malicious);
  assert.equal(points[1].properties.name, "동명로 12-1");
  assert.equal(points[1].properties.kind, "원룸 후보");
  assert.deepEqual(points[0].geometry.coordinates, buildingPlace(input.features[1]).c);
  assert.equal(layers.get("building-place-dot").minzoom, 16);
  assert.equal(layers.get("building-place-label").minzoom, 17);
  assert.equal(layers.get("building-place-label").layout["text-allow-overlap"], false);
  events.get("click:building-place-dot")({features:points});
  assert.ok(popups[0].text.includes(malicious), "이름은 setText로만 전달된다");
  assert.match(popups[0].text, /등록 이름.*출입구 미확인/);
  events.get("click:building-place-label")({features:[points[1]]});
  assert.equal(popups[0].removed, true);
  assert.equal(popups.length, 2);
  assert.match(popups[1].text, /동명로 12-1.*원룸 후보.*다가구주택.*실제 원룸 여부 미확인/);
  events.get("mouseenter:building-place-label")();
  assert.equal(canvas.style.cursor, "pointer");
  events.get("mouseleave:building-place-label")();
  assert.equal(canvas.style.cursor, "");
  assert.deepEqual(input, before);
});

test("명시 원룸과 용도 후보가 없는 발행물에는 빈 레이어와 클릭 이벤트를 만들지 않는다", t => {
  const layers = [], sources = [], previousMap = S.map;
  S.map = {addSource:id => sources.push(id), addLayer:layer => layers.push(layer.id),
    on:() => assert.fail("표시할 원룸과 후보가 없으면 이벤트가 없다")};
  t.after(() => { S.map = previousMap; });
  addBuildings({type:"FeatureCollection", features:[building({BULD_NM:"한빛빌라"})]});
  assert.deepEqual(sources, ["bld"]);
  assert.deepEqual(layers, ["bld-3d"]);
});
