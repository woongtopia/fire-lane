import assert from "node:assert/strict";
import test from "node:test";

const previousConfig = globalThis.CONFIG;
globalThis.CONFIG = {markers:[]};
const {applyBuildingInfo} = await import("../web/js/data.js");
if(previousConfig === undefined) delete globalThis.CONFIG;
else globalThis.CONFIG = previousConfig;

const collection = features => ({type:"FeatureCollection", features});
const building = (id = 12, address = "지산로57번길 5-4", extra = {}) => ({
  type:"Feature", properties:{BUL_MAN_NO:id, road_address:address, flo:4, h:13.2, ...extra},
  geometry:{type:"Polygon", coordinates:[[[126.93,35.15],[126.931,35.15],[126.93,35.151],[126.93,35.15]]]},
});
const row = (extra = {}) => ({building_id:"12", road_address:"지산로57번길 5-4",
  source_floors:4, source_date:"2026-07-11", ...extra});
const tenant = (extra = {}) => ({type:"Feature", properties:{
  name:"건축사사무소마당", cat:"과학·기술", sub:"건축 설계", addr:"광주광역시 동구 지산로57번길 5-4",
  store_id:"store-1", building_id:"2911011100104410006028025", floor:5, source_date:"2026-06-30", ...extra},
  geometry:{type:"Point", coordinates:[126.932124,35.148898]},
});
const supplement = (buildings = [row()], tenants = [tenant()]) => ({
  schema:"firelane.building-info.v1", buildings, tenants:collection(tenants),
});
const roomInfo = (extra = {}) => ({name:"미성빌라", households:4,
  lot_address:"전남광주통합특별시 동구 지산동 196-3", source_date:"2026-09-25", ...extra});
const nameInfo = (extra = {}) => ({name:"행복빌딩", lot_address:"동명동 239-3",
  road_address:"지산로57번길 5-4", source:"건축물대장 표제부",
  source_url:"https://www.data.go.kr/data/15044720/fileData.do", source_date:null,
  source_version:"2026-09-06 (파일명 · 실제 갱신일 미확인)", record_id:"10651130043492",
  representative_point:[126.932,35.149], ...extra});

test("건물명 보충은 확인 주소·원천 정보와 대표점을 복사하고 원본을 보존한다", () => {
  const original = collection([building(),building(13,"지산로57번길 5-40")]);
  const info = supplement([row({name_info:nameInfo()})]), before = structuredClone(original);
  const result = applyBuildingInfo(original,info);
  const value = result.buildings.features[0].properties.name_info;
  assert.deepEqual(value,info.buildings[0].name_info);
  assert.notEqual(value,info.buildings[0].name_info);
  assert.notEqual(value.representative_point,info.buildings[0].name_info.representative_point);
  assert.equal(value.source_date,null,"파일명 날짜를 실제 자료 기준일로 확정하지 않는다");
  assert.equal(Object.hasOwn(result.buildings.features[1].properties,"name_info"),false);
  assert.deepEqual(original,before);
  const ambiguous = applyBuildingInfo(original,supplement([row({name_info:nameInfo()}),row()]));
  assert.equal(Object.hasOwn(ambiguous.buildings.features[0].properties,"name_info"),false);
});

test("이름 보충의 근거 누락·다른 도로명주소·위험한 출처 URL은 적용하지 않는다", t => {
  t.mock.method(console,"warn",()=>{});
  const original = collection([building()]);
  for(const extra of [{name:""},{lot_address:""},{road_address:"지산로57번길 5-40"},
    {source:""},{source_version:""},{record_id:""},{source_date:"2026-02-30"},
    {representative_point:[181,35]},{representative_point:[126,35,1]},
    {source_url:"javascript:alert(1)"},{source_url:"http://www.data.go.kr/data/15044720/fileData.do"},
    {source_url:"https://user:pass@www.data.go.kr/"},{source_url:"//www.data.go.kr/"}]){
    const result = applyBuildingInfo(original,supplement([row({name_info:nameInfo(extra)})]));
    assert.equal(result.buildingInfo,null);
    assert.equal(result.buildings,original);
  }
  const info = supplement([row({name_info:nameInfo({
    road_address:"전남광주통합특별시 동구 지산로57번길 5-4",source_date:"2026-07-11"})})]);
  assert.equal(applyBuildingInfo(original,info).buildingInfo,info);
});

test("주소로 확인한 현황자료를 유일 건물에만 복사하며 기존 원장과 원본 객체를 보존한다", () => {
  const original = collection([building(), building(13,"지산로57번길 5-40")]);
  const enriched = roomInfo({representative_point:[126.932,35.149],registered_names:["기존빌라"]});
  const before = structuredClone(original), info = supplement([row({room_info:enriched})]);
  const result = applyBuildingInfo(original, info);
  assert.deepEqual(result.buildings.features[0].properties.room_info, enriched);
  assert.notEqual(result.buildings.features[0].properties.room_info, info.buildings[0].room_info);
  assert.notEqual(result.buildings.features[0].properties.room_info.representative_point,
    info.buildings[0].room_info.representative_point);
  assert.notEqual(result.buildings.features[0].properties.room_info.registered_names,
    info.buildings[0].room_info.registered_names);
  assert.equal(Object.hasOwn(result.buildings.features[1].properties,"room_info"), false);
  assert.deepEqual(original,before);
  const ambiguous = applyBuildingInfo(original, supplement([row({room_info:roomInfo()}),row()]));
  assert.equal(Object.hasOwn(ambiguous.buildings.features[0].properties,"room_info"), false);
});

test("현황자료의 제외된 이름과 세대수 0·결측은 구분하고 잘못된 자료는 적용하지 않는다", t => {
  t.mock.method(console,"warn",()=>{});
  for(const households of [0,null]){
    const info = supplement([row({room_info:roomInfo({name:"",households,registered_names:[]})})]);
    assert.equal(applyBuildingInfo(collection([building()]),info).buildingInfo,info);
  }
  for(const change of [{households:-1},{households:1.5},{households:"4"},
    {source_date:"2026-02-30"},{name:null},{lot_address:""},
    {representative_point:[181,35]},{representative_point:[126,91]},
    {representative_point:[126,"35"]},{representative_point:[126]},
    {representative_point:[126,35,1]},{representative_point:null},
    {registered_names:"제1호"},{registered_names:[null]},{registered_names:[""]}]){
    const info = supplement([row({room_info:roomInfo(change)})]);
    assert.equal(applyBuildingInfo(collection([building()]),info).buildingInfo,null);
  }
});

test("건물 ID·주소가 모두 유일하게 일치할 때 원본 층수를 복사하고 형상·표시 높이를 보존한다", () => {
  const original = collection([building()]);
  const before = structuredClone(original);
  Object.freeze(original.features[0].properties);
  Object.freeze(original.features[0]);
  Object.freeze(original.features);
  Object.freeze(original);
  const info = supplement();
  const result = applyBuildingInfo(original, info);
  assert.notEqual(result.buildings, original);
  assert.notEqual(result.buildings.features[0].properties, original.features[0].properties);
  assert.deepEqual(result.buildings.features[0].properties, {
    ...before.features[0].properties, source_floors:4, source_date:"2026-07-11",
  });
  assert.equal(result.buildings.features[0].geometry, original.features[0].geometry);
  assert.deepEqual(original, before);
  assert.equal(result.buildingInfo, info);
  assert.equal(result.buildingInfo.tenants.features[0].properties.floor, 5);
});

test("다른 ID·부번·주소 또는 빈 ID·주소는 보충 자료를 잘못 연결하지 않는다", () => {
  for(const [id, address] of [[13,"지산로57번길 5-4"], [12,"지산로57번길 5-40"],
    [12,"지산로57번길 5"], ["", "지산로57번길 5-4"], [12,""], [null,"지산로57번길 5-4"]]){
    const original = collection([building(id,address)]);
    const result = applyBuildingInfo(original, supplement());
    assert.deepEqual(result.buildings, original);
    assert.equal(Object.hasOwn(result.buildings.features[0].properties,"source_floors"), false);
  }
});

test("동일 ID·주소가 원본 또는 보충 자료에 중복되면 어느 행도 임의 선택하지 않는다", () => {
  const original = collection([building(), building()]);
  assert.deepEqual(applyBuildingInfo(original, supplement()).buildings, original);
  const single = collection([building()]);
  assert.deepEqual(applyBuildingInfo(single, supplement([row(), row({source_floors:5})])).buildings, single);
});

test("원천 층수 결측은 null로 보존하여 기존 flo=1 보정값을 확정 층수로 삼지 않는다", () => {
  const original = collection([building(12,"지산로57번길 5-4",{flo:1,h:3.3})]);
  const result = applyBuildingInfo(original, supplement([row({source_floors:null})]));
  assert.equal(result.buildings.features[0].properties.source_floors, null);
  assert.equal(result.buildings.features[0].properties.flo, 1);
  assert.equal(result.buildings.features[0].properties.h, 3.3);
});

test("보충 파일이 없으면 기존 지도 객체를 그대로 돌려준다", () => {
  const original = collection([building()]);
  assert.deepEqual(applyBuildingInfo(original, null), {buildings:original,buildingInfo:null});
  assert.equal(applyBuildingInfo(original, undefined).buildings, original);
});

test("미지원 schema·잘못된 층수·날짜·업체 필드·좌표는 경고하고 보충 전체를 적용하지 않는다", t => {
  const warning = t.mock.method(console,"warn",()=>{});
  const malformed = [
    {...supplement(),schema:"firelane.building-info.v2"},
    {...supplement(),buildings:null},
    supplement([row({source_floors:0})]),
    supplement([row({source_floors:"4"})]),
    supplement([row({source_floors:4.5})]),
    supplement([row({source_date:"2026-02-30"})]),
    supplement([row({building_id:12})]),
    supplement([row()], [tenant({floor:"5"})]),
    supplement([row()], [tenant({name:{text:"업체"}})]),
    supplement([row()], [{...tenant(),geometry:{type:"Point",coordinates:[181,35]}}]),
    supplement([row()], [{...tenant(),geometry:{type:"Point",coordinates:[126,NaN]}}]),
    supplement([row()], [{...tenant(),geometry:{type:"Polygon",coordinates:[126,35]}}]),
    {...supplement(),tenants:{type:"FeatureCollection",features:{}}},
  ];
  const original = collection([building()]);
  for(const value of malformed){
    const result = applyBuildingInfo(original,value);
    assert.equal(result.buildingInfo,null);
    assert.equal(result.buildings,original);
  }
  assert.equal(warning.mock.callCount(),malformed.length);
});

test("업체 지하층·층 미상·빈 문자열을 원천 상태대로 유지한다", () => {
  const info = supplement([], [tenant({floor:-1}), tenant({floor:null,name:"",store_id:"",building_id:""})]);
  assert.equal(applyBuildingInfo(collection([]),info).buildingInfo,info);
});

let moduleId = 0;
async function initialData(t, buildingInfoResponse){
  const original = collection([building()]), requests = [];
  t.mock.method(globalThis,"fetch",async url => {
    requests.push(url);
    if(url.includes("building_info.json")) return buildingInfoResponse;
    const payload = url.includes("view.json") ? {build:"test-content-stamp"}
      : url.includes("buildings.geojson") ? original
      : collection([]);
    return {ok:true,json:async()=>payload};
  });
  const {loadInitial} = await import(`../web/js/data.js?building-info-test=${++moduleId}`);
  return {loaded:await loadInitial(), original, requests};
}

test("초기 로더는 기존 지도와 같은 캐시 버전으로 보충 파일을 읽고 모든 층 업체를 반환한다", async t => {
  const info = supplement();
  const {loaded,original,requests} = await initialData(t,{ok:true,json:async()=>info});
  assert.match(requests[0],/view\.json\?t=/);
  assert.ok(requests.includes("./data/building_info.json?v=test-content-stamp"));
  assert.equal(loaded.buildingInfo,info);
  assert.equal(loaded.buildings.features[0].properties.source_floors,4);
  assert.equal(loaded.poi.type,"FeatureCollection");
  assert.equal(Object.hasOwn(original.features[0].properties,"source_floors"),false);
});

test("보충 파일 HTTP 실패에도 필수 지도와 기존 건물을 그대로 반환한다", async t => {
  const warning = t.mock.method(console,"warn",()=>{});
  const {loaded,original} = await initialData(t,{ok:false,status:404});
  assert.equal(loaded.buildingInfo,null);
  assert.equal(loaded.buildings,original);
  assert.equal(loaded.segments.type,"FeatureCollection");
  assert.equal(warning.mock.callCount(),1);
});

test("보충 파일 JSON 파싱 실패도 기존 지도 초기화를 막지 않는다", async t => {
  const warning = t.mock.method(console,"warn",()=>{});
  const {loaded,original} = await initialData(t,{ok:true,json:async()=>{throw new SyntaxError("bad JSON");}});
  assert.equal(loaded.buildingInfo,null);
  assert.equal(loaded.buildings,original);
  assert.equal(warning.mock.callCount(),1);
});
