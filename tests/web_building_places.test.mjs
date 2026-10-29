import assert from "node:assert/strict";
import test from "node:test";
import { buildingPlace, buildingPlaces, buildingDetails, buildingAddressKey,
  buildingsByAddress, tenantFloorLabel } from "../web/js/building-places.js";
import { addBuildings } from "../web/js/layers/mask.js";
import { buildingDetailContent } from "../web/js/layers/building-places.js";
import { S } from "../web/js/state.js";

const building = (properties = {}, coordinates = [[[126.92, 35.15], [126.921, 35.15],
  [126.921, 35.151], [126.92, 35.15]]]) => ({type:"Feature", properties,
  geometry:{type:"Polygon", coordinates}});
const nameInfo = (extra = {}) => ({name:"행복빌딩",lot_address:"동명동 239-3",
  road_address:"동계천로 77-3",source:"건축물대장 표제부",
  source_url:"https://www.data.go.kr/data/15044720/fileData.do",source_date:null,
  source_version:"2026-09-06 (파일명 · 실제 갱신일 미확인)",record_id:"10651130043492",
  representative_point:[126.9215,35.1515],...extra});

function useDocument(t){
  const previous = globalThis.document;
  globalThis.document = {createElement:tag => ({tag, style:{}, children:[], value:"",
    append(...nodes){ this.children.push(...nodes); },
    set textContent(value){ this.value = value; this.children = []; },
    get textContent(){ return this.value + this.children.map(node => node.textContent).join("\n"); },
    set innerHTML(_value){ assert.fail("외부 건물/업체 자료는 HTML로 해석하지 않는다"); },
  })};
  t.after(() => { globalThis.document = previous; });
}

test("건물명·시군구용 이름을 보존하고 명시 원룸명과 발행 대표점을 지도·검색에 공유한다", () => {
  const feature = building({BUL_MAN_NO:"7", BULD_NM:"한빛빌라", POS_BUL_NM:" 한빛 원 룸 ",
    place_lng:126.9205, place_lat:35.1504});
  const before = structuredClone(feature), place = buildingPlace(feature);
  assert.equal(place.name, "한빛 원 룸");
  assert.equal(place.kind, "원룸");
  assert.deepEqual(place.names, ["한빛빌라", "한빛 원 룸"]);
  assert.deepEqual(place.c, [126.9205, 35.1504]);
  assert.equal(place.hasRepresentativePoint, true);
  assert.deepEqual(feature, before, "입력 원본을 변경하지 않는다");
});

test("중복 이름은 한 번만 유지하며 가구수나 자유기술 용도로 원룸을 확정하지 않는다", () => {
  assert.deepEqual(buildingPlace(building({BULD_NM:" 한빛 빌라 ", POS_BUL_NM:"한빛빌라"})).names,
    ["한빛 빌라"]);
  assert.equal(buildingPlace(building({BULD_NM:"다가구주택", fml_cnt:20, use_main:"단독주택"})).kind, "건물");
  assert.equal(buildingPlace(building({fml_cnt:20, use_main:"단독주택"})), null);
  assert.equal(buildingPlace(building({BULD_NM:123, POS_BUL_NM:""})), null);
});

test("확인된 보충명과 내부점은 무명 건물에 쓰고 기존 등록명·현황명·위치는 우선한다", () => {
  const feature = building({BUL_MAN_NO:"7",road_address:"동계천로 77-3",name_info:nameInfo()});
  const before = structuredClone(feature), detail = buildingDetails(feature);
  assert.equal(detail.name,"행복빌딩");
  assert.equal(detail.kind,"건물");
  assert.deepEqual(detail.registeredNames,[],"전자지도의 등록명으로 출처를 섞지 않는다");
  assert.deepEqual(detail.names,["행복빌딩"]);
  assert.deepEqual(detail.c,[126.9215,35.1515]);
  assert.notEqual(detail.c,feature.properties.name_info.representative_point);
  assert.equal(detail.hasRepresentativePoint,true);
  assert.deepEqual(feature,before);
  const existing = buildingDetails(building({...feature.properties,BULD_NM:"기존빌딩",
    place_lng:126.923,place_lat:35.152}));
  assert.equal(existing.name,"기존빌딩");
  assert.deepEqual(existing.names,["기존빌딩","행복빌딩"]);
  assert.deepEqual(existing.c,[126.923,35.152]);
  const room = buildingDetails(building({...feature.properties,room_info:{name:"현황빌딩",
    representative_point:[126.924,35.153]}}));
  assert.equal(room.name,"현황빌딩");
  assert.deepEqual(room.c,[126.924,35.153]);
  const duplicate = buildingDetails(building({...feature.properties,BULD_NM:"행복 빌딩"}));
  assert.deepEqual(duplicate.names,["행복 빌딩"]);
});

test("명칭의 대조 주소와 출처·판을 구분해 보여주며 출처 링크와 외부 텍스트를 안전하게 처리한다", t => {
  useDocument(t);
  const name = '<img src=x onerror="alert(1)">빌딩';
  const detail = buildingDetails(building({road_address:"동계천로 77-3",source_date:"2026-07-11",
    name_info:nameInfo({name})}));
  const content = buildingDetailContent(detail,[]);
  assert.ok(content.textContent.includes(name));
  assert.match(content.textContent,/보충 건물명/);
  assert.match(content.textContent,/대조 지번주소\n동명동 239-3/);
  assert.match(content.textContent,/대조 도로명주소\n동계천로 77-3/);
  assert.match(content.textContent,/도로명주소 전자지도 · 2026-07-11/);
  assert.match(content.textContent,/파일명 · 실제 갱신일 미확인/);
  assert.doesNotMatch(content.textContent,/명칭 자료 기준일/);
  const nodes = node => [node,...node.children.flatMap(nodes)];
  const links = nodes(content).filter(node => node.tag === "a");
  assert.equal(links.length,1);
  assert.equal(links[0].textContent,"건축물대장 표제부");
  assert.equal(links[0].href,detail.nameInfo.source_url);
  assert.equal(links[0].rel,"noopener noreferrer");
  for(const source_url of ["javascript:alert(1)","http://example.com/","https://user:pass@example.com/"]){
    const unsafe = buildingDetailContent({...detail,nameInfo:{...detail.nameInfo,source_url}},[]);
    assert.equal(nodes(unsafe).filter(node => node.tag === "a").length,0);
    assert.match(unsafe.textContent,/건축물대장 표제부/);
  }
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

test("현황자료의 승인명은 주소 표시를 보완하고 기존 등록명·분류를 보존한다", () => {
  const room_info = {name:"미성빌라",households:0,lot_address:"지산동 196-3",source_date:"2026-09-25"};
  const properties = {BUL_MAN_NO:"1",road_address:"지산로 100",BDTYP_CD:"02003",room_info};
  const place = buildingPlace(building(properties));
  assert.equal(place.name,"미성빌라");
  assert.equal(place.kind,"건물","명칭 자료에 실렸다는 이유로 원룸을 확정하지 않는다");
  assert.deepEqual(place.registeredNames,[]);
  assert.deepEqual(place.names,["미성빌라"]);
  const existing = buildingPlace(building({...properties,BULD_NM:"기존빌라"}));
  assert.equal(existing.name,"기존빌라");
  assert.deepEqual(existing.registeredNames,["기존빌라"]);
  assert.deepEqual(existing.names,["기존빌라","미성빌라"]);
  const noName = buildingDetails(building({...properties,room_info:{...room_info,name:""}}));
  assert.equal(noName.name,"지산로 100");
  assert.deepEqual(noName.names,[]);
});

test("현황자료 상세는 세대수 0·결측·양수와 별도 출처를 안전한 텍스트로 표시한다", t => {
  useDocument(t);
  for(const [households,expected] of [[0,/0세대 \(원자료 값 · 확인 필요\)/],
    [null,/세대수\n미제공/],[4,/세대수\n4세대/]]){
    const room_info = {name:'<img src=x onerror="bad()">빌라',households,
      lot_address:"지산동 196-3",source_date:"2026-09-25"};
    const detail = buildingDetails(building({road_address:"지산로 100",room_info}));
    const text = buildingDetailContent(detail,[]).textContent;
    assert.match(text,expected);
    assert.match(text,/등록 건물명\n미제공/);
    assert.ok(text.includes(room_info.name));
    assert.match(text,/지번주소\n지산동 196-3/);
    assert.match(text,/동구 원룸및오피스텔현황 · 2026-09-25/);
  }
});

test("새 명칭 건물은 현황자료의 GIS 내부점을 사용하며 기존 발행 대표점이 있으면 우선한다", () => {
  const room_info = {name:"광주서석교회",households:0,lot_address:"동명동 80-1",
    source_date:"2026-09-25",representative_point:[126.932,35.149]};
  const feature = building({BUL_MAN_NO:"7",road_address:"백서로 232",room_info});
  const before = structuredClone(feature), place = buildingPlace(feature);
  assert.deepEqual(place.c,[126.932,35.149]);
  assert.notDeepEqual(place.c,feature.geometry.coordinates[0][0],"외곽 첫 꼭짓점을 사용하지 않는다");
  assert.notEqual(place.c,room_info.representative_point);
  assert.equal(place.hasRepresentativePoint,true);
  assert.deepEqual(feature,before);
  const existing = buildingDetails({...feature,properties:{...feature.properties,
    place_lng:126.931,place_lat:35.148}});
  assert.deepEqual(existing.c,[126.931,35.148],"기존 위치를 CSV 보충점으로 바꾸지 않는다");
});

test("CSV 매칭 건물은 발행 단계에서 선별한 기존 명칭만 주명·별칭·상세로 표시한다", t => {
  useDocument(t);
  const info = {name:"",households:2,lot_address:"동명동 115",source_date:"2026-09-25"};
  for(const [excluded, accepted] of [["제1호","동명교회다목적관"],
    ["동명동 115 단독주택 신축공사","정은빌"]]){
    const detail = buildingDetails(building({BULD_NM:excluded,POS_BUL_NM:accepted,
      road_address:"동명로 1",room_info:{...info,registered_names:[accepted]}}));
    assert.equal(detail.name,accepted);
    assert.deepEqual(detail.names,[accepted]);
    assert.deepEqual(detail.registeredNames,[accepted]);
    assert.ok(!buildingDetailContent(detail,[]).textContent.includes(excluded));
  }
  const excluded = buildingDetails(building({BULD_NM:"가동",road_address:"동명로 1",
    room_info:{...info,registered_names:[]}}));
  assert.equal(excluded.name,"동명로 1");
  assert.match(buildingDetailContent(excluded,[]).textContent,/등록 건물명\n표시할 명칭 없음/);
  assert.equal(buildingDetails(building({BULD_NM:"제1호",road_address:"동명로 1"})).name,"제1호",
    "CSV로 확인하지 않은 기존 건물은 이 작업에서 변경하지 않는다");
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
  assert.equal(buildingPlace(old).hasRepresentativePoint, false);
  old.geometry = {type:"MultiPolygon", coordinates:[old.geometry.coordinates]};
  assert.deepEqual(buildingPlace(old).c, [126.92, 35.15]);
  old.geometry.coordinates = [];
  assert.equal(buildingPlace(old), null);
  old.properties.place_lng = 999; old.properties.place_lat = 35;
  assert.equal(buildingPlace(old), null);
  old.properties.place_lng = 126.92; old.properties.place_lat = 35.15;
  assert.deepEqual(buildingPlace(old).c, [126.92, 35.15]);
  assert.equal(buildingPlace(old).hasRepresentativePoint, true);
});

test("지도는 원룸·후보의 이름 또는 주소를 표시하고 팝업 근거를 HTML로 해석하지 않는다", t => {
  useDocument(t);
  const sources = new Map(), layers = new Map(), events = new Map(), popups = [];
  const previousMap = S.map, previousPopup = globalThis.maplibregl, previousData = S.DATA;
  S.DATA = {tenantRaw:[]};
  const canvas = {style:{}};
  S.map = {addSource:(id, source) => sources.set(id, source),
    addLayer:layer => layers.set(layer.id, layer), getCanvas:() => canvas,
    on:(event, id, callback) => events.set(`${event}:${id}`, callback)};
  globalThis.maplibregl = {Popup:class {
    constructor(){ this.removed = false; popups.push(this); }
    setLngLat(c){ this.c = c; return this; }
    setDOMContent(node){ this.node = node; this.text = node.textContent; return this; }
    setHTML(){ assert.fail("건물 이름을 HTML로 넣지 않는다"); }
    addTo(map){ this.map = map; return this; }
    remove(){ this.removed = true; }
  }};
  t.after(() => { S.map = previousMap; S.DATA = previousData; globalThis.maplibregl = previousPopup; });
  const malicious = '<img src=x onerror="alert(1)">원룸';
  const input = {type:"FeatureCollection", features:[
    building({BUL_MAN_NO:"1", BULD_NM:"보통빌라"}),
    building({BUL_MAN_NO:"2", POS_BUL_NM:malicious, place_lng:126.9204, place_lat:35.1504}),
    building({BUL_MAN_NO:"3", fml_cnt:40}),
    building({BUL_MAN_NO:"4", BDTYP_CD:"01003", road_address:"동명로 12-1", source_floors:3}),
    building({BUL_MAN_NO:"5", BDTYP_CD:"02003", road_address:"지산로 100", source_floors:4,
      place_lng:126.9208, place_lat:35.1505,
      room_info:{name:"미성빌라",households:4,lot_address:"지산동 196-3",source_date:"2026-09-25"}}),
    building({BUL_MAN_NO:"6",road_address:"동계천로 77-3",source_floors:3,name_info:nameInfo()}),
  ]};
  const before = structuredClone(input);
  addBuildings(input);
  assert.ok(layers.has("bld-3d"), "기존 건물 외형을 유지한다");
  const points = sources.get("building-places").data.features;
  assert.equal(points.length, 4);
  assert.equal(points[0].properties.name, malicious);
  assert.equal(points[1].properties.name, "동명로 12-1");
  assert.equal(points[1].properties.kind, "원룸 후보");
  assert.equal(points[1].properties.label, "동명로 12-1 · 다가구주택 · 3층");
  assert.equal(points[2].properties.name,"미성빌라","현황자료의 승인명은 기존 용도 후보 밖에도 표시한다");
  assert.equal(points[2].properties.kind,"건물");
  assert.equal(points[3].properties.name,"행복빌딩","원룸 용도가 아닌 보충명도 지도에 표시한다");
  assert.deepEqual(points[3].geometry.coordinates,[126.9215,35.1515]);
  assert.deepEqual(points[0].geometry.coordinates, buildingPlace(input.features[1]).c);
  assert.equal(layers.get("building-place-dot").minzoom, 16);
  assert.equal(layers.get("building-place-label").minzoom, 17);
  assert.equal(layers.get("building-place-label").layout["text-allow-overlap"], false);
  assert.deepEqual(layers.get("building-place-label").layout["text-field"], ["get", "label"]);
  events.get("click:building-place-dot")({features:points});
  assert.ok(popups[0].text.includes(malicious), "이름은 DOM textContent로만 전달된다");
  assert.match(popups[0].text, /등록 이름[\s\S]*출입구 미확인/);
  events.get("click:building-place-label")({features:[points[1]]});
  assert.equal(popups[0].removed, true);
  assert.equal(popups.length, 2);
  assert.match(popups[1].text, /동명로 12-1[\s\S]*다가구주택[\s\S]*실제 원룸 여부 미확인/);
  events.get("mouseenter:building-place-label")();
  assert.equal(canvas.style.cursor, "pointer");
  events.get("mouseleave:building-place-label")();
  assert.equal(canvas.style.cursor, "");
  const rendered = structuredClone(input.features[4]);
  rendered.properties.room_info = JSON.stringify(rendered.properties.room_info);
  events.get("click:bld-3d")({features:[rendered],lngLat:{lng:126.92,lat:35.15}});
  assert.match(popups[2].text,/현황자료 명칭\n미성빌라/);
  assert.match(popups[2].text,/세대수\n4세대/,"지도 타일의 문자열 속성 대신 원본 상세를 연결한다");
  const namedTile = structuredClone(input.features[5]);
  namedTile.properties.name_info = JSON.stringify(namedTile.properties.name_info);
  events.get("click:bld-3d")({features:[namedTile],lngLat:{lng:126.92,lat:35.15}});
  assert.match(popups[3].text,/보충 건물명\n행복빌딩/);
  assert.match(popups[3].text,/건축물대장 표제부/);
  assert.deepEqual(input, before);
});

test("명시 원룸·후보가 없어도 건물 자체를 클릭할 수 있고 빈 라벨 레이어는 만들지 않는다", t => {
  const layers = [], sources = [], events = [], previousMap = S.map;
  S.map = {addSource:id => sources.push(id), addLayer:layer => layers.push(layer.id),
    on:(event, id) => { if(typeof id === "string") events.push(`${event}:${id}`); }};
  t.after(() => { S.map = previousMap; });
  addBuildings({type:"FeatureCollection", features:[building({BULD_NM:"한빛빌라"})]});
  assert.deepEqual(sources, ["bld"]);
  assert.deepEqual(layers, ["bld-3d"]);
  assert.deepEqual(events, ["click:bld-3d", "mouseenter:bld-3d", "mouseleave:bld-3d"]);
});

test("용도·층수는 확인된 값을 표시하며 기존 1층 보정값과 3D 추정 높이를 사실로 만들지 않는다", () => {
  const detail = p => buildingDetails(building({road_address:"지호로 19-6", BDTYP_CD:"01003", ...p}));
  assert.equal(detail({source_floors:4, flo:4, h:13.2}).label, "지호로 19-6 · 다가구주택 · 4층");
  assert.equal(detail({source_floors:1, flo:1}).floorLabel, "1층");
  assert.equal(detail({source_floors:null, flo:4}).floorLabel, "층수 미확인");
  assert.equal(detail({flo:1}).floorLabel, "층수 미확인");
  assert.match(detail({flo:1}).floorNote, /보정값/);
  assert.equal(detail({flo:4}).floors, 4);
  assert.equal(detail({source_floors:2.5}).floors, null);
  assert.equal(detail({BDTYP_CD:"unknown"}).use, "용도 미확인");
  assert.equal(detail({BDTYP_CD:"02003"}).use, "다세대주택");
});

test("주소 연결은 동구 접두와 끝 괄호만 정리하고 다른 지역·번지·여러 건물을 구분한다", () => {
  const key = buildingAddressKey("지산로57번길 5-4");
  assert.equal(buildingAddressKey("광주광역시 동구 지산로57번길 5-4 (지산동)"), key);
  assert.equal(buildingAddressKey("전남광주통합특별시 동구 지산로57번길 5-4"), key);
  assert.notEqual(buildingAddressKey("광주광역시 북구 지산로57번길 5-4"), key);
  assert.notEqual(buildingAddressKey("지산로57번길 54"), key);
  const first = building({BUL_MAN_NO:"1", road_address:"지산로57번길 5-4"});
  const index = buildingsByAddress([first, structuredClone(first),
    building({BUL_MAN_NO:"2", road_address:"지산로57번길 5-4"})]);
  assert.equal(index.get(key).length, 2, "동일주소의 다른 동은 임의 합치지 않는다");
});

test("입주업체의 층·업종·자료 시점과 층수 충돌을 표시하며 내용은 안전한 텍스트다", t => {
  useDocument(t);
  const detail = buildingDetails(building({road_address:"지산로57번길 5-4", BDTYP_CD:"01003",
    source_floors:4, source_date:"2026-07-11"}));
  const name = '<img src=x onerror="alert(1)">건축사사무소마당';
  const tenants = [{name, floor:5, sub:"건축 설계", source_date:"2026-06-30"}];
  const content = buildingDetailContent(detail, tenants);
  assert.match(content.textContent, /2026-07-11/);
  assert.ok(content.textContent.includes(name));
  assert.match(content.textContent, /5층 · 건축 설계/);
  assert.match(content.textContent, /자료 기준 2026-06-30/);
  assert.match(content.textContent, /층수 자료 불일치: 건물 4층 · 업체 5층/);
  assert.match(content.textContent, /현재 입주·영업 여부는 미확인/);
  assert.match(content.textContent, /건물 대표점 미제공 · 출입구 미확인/);
  assert.match(buildingDetailContent({...detail, hasRepresentativePoint:true}, []).textContent,
    /건물 대표점 · 출입구 미확인/);
  assert.equal(content.style.overflowY, "auto");
  const ambiguous = buildingDetailContent(detail, tenants, {ambiguous:true}).textContent;
  assert.match(ambiguous, /입주한 건물동은 미확인/);
  assert.doesNotMatch(ambiguous, /층수 자료 불일치/, "여러 동 중 어느 동인지 모르므로 충돌을 확정하지 않는다");
  assert.match(buildingDetailContent(detail, []).textContent, /기록이 없습니다.*공실이라는 뜻은 아닙니다/);
  assert.match(buildingDetailContent(detail, [], {available:false}).textContent, /자료를 불러오지 못했습니다/);
  assert.match(buildingDetailContent({...detail, addr:""}, []).textContent, /주소가 없어 입주업체 기록을 연결할 수 없습니다/);
  assert.equal(tenantFloorLabel(null), "층 미제공");
  assert.equal(tenantFloorLabel(0), "층 미제공");
  assert.equal(tenantFloorLabel(-1), "지하 1층");
});

test("건물 클릭은 정확 주소 업체만 연결하고 지도 지정·앞쪽 표지 클릭을 방해하지 않는다", t => {
  useDocument(t);
  const previous = {map:S.map, data:S.DATA, od:S.od, popup:globalThis.maplibregl};
  const events = new Map(), popups = [];
  let foreground = [];
  S.map = {addSource(){}, addLayer(){}, getCanvas:() => ({style:{}}),
    queryRenderedFeatures:() => foreground,
    on:(event, id, callback) => events.set(`${event}:${id}`, callback)};
  S.od = {picking:null};
  const tenant = {type:"Feature", properties:{store_id:"same", name:"건축사사무소마당", floor:5,
    addr:"광주광역시 동구 지산로57번길 5-4", source_date:"2026-06-30"}};
  S.DATA = {tenantRaw:[tenant, structuredClone(tenant), {type:"Feature", properties:{
    name:"다른 주소 업체", addr:"광주광역시 동구 지산로57번길 5-10"}}]};
  globalThis.maplibregl = {Popup:class {
    setLngLat(c){ this.c = c; return this; }
    setDOMContent(node){ this.text = node.textContent; return this; }
    addTo(){ popups.push(this); return this; }
    remove(){}
  }};
  t.after(() => { S.map = previous.map; S.DATA = previous.data; S.od = previous.od;
    globalThis.maplibregl = previous.popup; });
  const feature = building({BUL_MAN_NO:"12", road_address:"지산로57번길 5-4", BDTYP_CD:"01003", source_floors:4});
  addBuildings({type:"FeatureCollection", features:[feature]});
  const click = events.get("click:bld-3d"), event = {features:[feature], point:{x:0,y:0},
    lngLat:{lng:126.9208,lat:35.1507}};
  S.od.picking = "to"; click(event);
  assert.equal(popups.length, 0);
  S.od.picking = null; foreground = [{layer:{id:"m-cctv-sign",type:"symbol"}}]; click(event);
  assert.equal(popups.length, 0);
  foreground = []; click(event);
  assert.equal(popups.length, 1);
  assert.equal(popups[0].text.match(/건축사사무소마당/g).length, 1);
  assert.doesNotMatch(popups[0].text, /다른 주소 업체/);
  assert.match(popups[0].text, /층수 자료 불일치/);
  assert.deepEqual(popups[0].c, event.lngLat, "대표점 없는 건물은 실제 클릭 위치에 팝업을 연다");
  assert.match(popups[0].text, /대표점 미제공/);
  feature.properties.place_lng = 126.9205; feature.properties.place_lat = 35.1504;
  click(event);
  assert.deepEqual(popups[1].c, [126.9205,35.1504], "등록 대표점이 있으면 그대로 쓴다");
});
