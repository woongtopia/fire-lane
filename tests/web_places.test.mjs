import assert from "node:assert/strict";
import test from "node:test";
import { S } from "../web/js/state.js";

let caseId = 0;
const building = (properties, c = [126.92, 35.15]) => ({type:"Feature", properties,
  geometry:{type:"Polygon", coordinates:[[c, [c[0]+0.001, c[1]], [c[0], c[1]+0.001], c]]}});
const loadSearch = async (t, data) => {
  const previousData = S.DATA;
  S.DATA = {poiRaw:[], bldRaw:[], segRaw:[], ...data};
  t.after(() => { S.DATA = previousData; });
  return (await import(`../web/js/ui/places.js?places-test=${++caseId}`)).searchPlaces;
};

test("시군구용 원룸명과 기존 건물명 모두 같은 검색 결과·발행 대표점을 가리킨다", async t => {
  const search = await loadSearch(t, {bldRaw:[building({BUL_MAN_NO:"1", BULD_NM:"한빛빌라",
    POS_BUL_NM:"한빛 원 룸", place_lng:126.9205, place_lat:35.1504})]});
  const named = search("한빛빌라"), alias = search("한빛원룸");
  assert.equal(named.length, 1);
  assert.deepEqual(named, alias);
  assert.equal(named[0].kind, "원룸");
  assert.equal(named[0].name, "한빛 원 룸");
  assert.deepEqual(named[0].c, [126.9205, 35.1504]);
  assert.deepEqual(search("원 룸"), alias);
});

test("같은 이름의 서로 다른 건물은 각각 검색되고 중복 피처는 한 번만 나온다", async t => {
  const a = building({BUL_MAN_NO:"1", POS_BUL_NM:"동명원룸"});
  const b = building({BUL_MAN_NO:"2", POS_BUL_NM:"동명원룸"}, [126.93, 35.16]);
  const search = await loadSearch(t, {bldRaw:[a, b, structuredClone(a)]});
  const hits = search("동명원룸");
  assert.equal(hits.length, 2);
  assert.deepEqual(hits.map(hit => hit.c), [[126.92, 35.15], [126.93, 35.16]]);
});

test("가구수나 자유기술 용도만 있는 건물은 원룸 검색에 추가하지 않는다", async t => {
  const search = await loadSearch(t, {bldRaw:[
    building({BUL_MAN_NO:"1", BULD_NM:"한빛빌라", fml_cnt:30}),
    building({BUL_MAN_NO:"2", use_main:"다가구주택", fml_cnt:40}),
    building({BUL_MAN_NO:"3", BULD_NM:"", POS_BUL_NM:"시군구별칭"}),
  ]});
  assert.deepEqual(search("원룸"), []);
  assert.equal(search("한빛빌라")[0].kind, "건물");
  assert.equal(search("시군구별칭")[0].kind, "건물");
  assert.deepEqual(search("다가구"), []);
});

test("용도 후보는 등록 이름 우선·무명이면 주소로 검색되고 원룸 검색에도 포함된다", async t => {
  const search = await loadSearch(t, {bldRaw:[
    building({BUL_MAN_NO:"1", BDTYP_CD:"01003", BULD_NM:"한빛빌라",
      POS_BUL_NM:"한빛주택", road_address:"동명로 12"}),
    building({BUL_MAN_NO:"2", BDTYP_CD:"01002", road_address:"동명로 14-1"}),
    building({BUL_MAN_NO:"3", BDTYP_CD:"02003", BULD_NM:"현희원룸", road_address:"동계로 20"}),
    building({BUL_MAN_NO:"4", BDTYP_CD:"01003"}),
    building({BUL_MAN_NO:"5", BDTYP_CD:"02003", road_address:"동명로 16"}),
  ]});
  const named = search("한빛빌라");
  assert.equal(named[0].name, "한빛빌라");
  assert.equal(named[0].kind, "원룸 후보");
  assert.equal(named[0].addr, "동명로 12");
  assert.deepEqual(search("한빛주택"), named);
  assert.deepEqual(search("동명로12"), named);
  assert.equal(search("동명로14-1")[0].name, "동명로 14-1");
  assert.equal(search("동명로14-1")[0].kind, "원룸 후보");
  const rooms = search("원룸");
  assert.equal(rooms.length, 3);
  assert.equal(rooms.filter(place => place.kind === "원룸 후보").length, 2);
  assert.equal(rooms.find(place => place.name === "현희원룸").kind, "원룸");
  assert.deepEqual(search("동명로16"), []);
});

test("기존 상호·주소·도로명·구형 건물 검색과 빈 검색·개수 제한을 유지한다", async t => {
  const search = await loadSearch(t, {
    poiRaw:[{type:"Feature", properties:{name:"동명커피", addr:"동명로 12"},
      geometry:{type:"Point", coordinates:[126.91, 35.14]}}],
    bldRaw:[building({BUL_MAN_NO:"1", BULD_NM:"동명빌딩"})],
    segRaw:[{type:"Feature", properties:{road_name:"동명로", length_m:10},
      geometry:{type:"LineString", coordinates:[[126.9, 35.1], [126.92, 35.12]]}}],
  });
  assert.equal(search("동명 커피")[0].kind, "상가");
  assert.equal(search("동명로12")[0].name, "동명커피");
  assert.equal(search("동명로")[0].kind, "도로");
  assert.deepEqual(search("동명빌딩")[0].c, [126.92, 35.15]);
  assert.equal(search("동명", 1).length, 1);
  assert.deepEqual(search(" "), []);
  assert.deepEqual(search("없는장소"), []);
});
