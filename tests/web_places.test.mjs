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

test("승인된 현황자료 명칭·지번으로 검색하고 기존 이름과 같은 건물로 연결한다", async t => {
  const room_info = {name:"미성빌라",households:0,
    lot_address:"전남광주통합특별시 동구 지산동 196-3",source_date:"2026-09-25",
    representative_point:[126.921,35.151]};
  const search = await loadSearch(t,{bldRaw:[
    building({BUL_MAN_NO:"1",BULD_NM:"기존빌라",road_address:"지산로 100",room_info}),
    building({BUL_MAN_NO:"2",BDTYP_CD:"01003",road_address:"동명로 1",
      room_info:{...room_info,name:"",households:29,lot_address:"동명동 1"}}),
  ]});
  const named = search("미성빌라");
  assert.equal(named.length,1);
  assert.equal(named[0].name,"기존빌라");
  assert.deepEqual(named[0].c,[126.921,35.151]);
  assert.deepEqual(search("기존빌라"),named);
  assert.deepEqual(search("지산동196-3"),named);
  assert.deepEqual(search("가동"),[]);
  assert.deepEqual(search("제1호"),[]);
  assert.equal(search("동명로1")[0].name,"동명로 1","제외된 명칭 대신 기존 주소를 유지한다");
});

test("확인된 건축물대장 이름·지번·도로명은 같은 건물 내부점으로 검색된다", async t => {
  const name_info = {name:"행복빌딩",lot_address:"동명동 239-3",road_address:"동계천로 77-3",
    source:"건축물대장 표제부",source_url:"https://www.data.go.kr/data/15044720/fileData.do",
    source_date:null,source_version:"2026-09-06 (파일명 · 실제 갱신일 미확인)",
    record_id:"10651130043492",representative_point:[126.9215,35.1515]};
  const search = await loadSearch(t,{bldRaw:[
    building({BUL_MAN_NO:"1",road_address:"동계천로 77-3",name_info}),
    building({BUL_MAN_NO:"2",road_address:"동계천로 77-30",
      name_info:{...name_info,name:"다른빌딩",lot_address:"동명동 239-30",road_address:"동계천로 77-30"}}),
  ]});
  const named = search("행복빌딩");
  assert.equal(named.length,1);
  assert.equal(named[0].kind,"건물");
  assert.deepEqual(named[0].c,[126.9215,35.1515]);
  assert.equal(search("동명동239-3")[0].name,"행복빌딩");
  assert.equal(search("동계천로77-3")[0].name,"행복빌딩");
  assert.deepEqual(search("원룸"),[],"보충된 이름만으로 원룸으로 분류하지 않는다");
});

test("CSV에서 확인한 건물의 가동·제1호·공사명은 검색 이름으로 재노출하지 않는다", async t => {
  const info = {name:"",households:2,lot_address:"동명동 115",source_date:"2026-09-25"};
  const search = await loadSearch(t,{bldRaw:[
    building({BUL_MAN_NO:"1",BULD_NM:"제1호",POS_BUL_NM:"동명교회다목적관",road_address:"동명로 1",
      room_info:{...info,registered_names:["동명교회다목적관"]}}),
    building({BUL_MAN_NO:"2",BULD_NM:"동명동 115 단독주택 신축공사",POS_BUL_NM:"정은빌",road_address:"동명로 2",
      room_info:{...info,registered_names:["정은빌"]}}),
    building({BUL_MAN_NO:"3",BULD_NM:"가동",BDTYP_CD:"01003",road_address:"동명로 3",
      room_info:{...info,registered_names:[]}}),
  ]});
  for(const invalid of ["가동","제1호","공사"]) assert.deepEqual(search(invalid),[]);
  assert.equal(search("동명교회다목적관")[0].name,"동명교회다목적관");
  assert.equal(search("정은빌")[0].name,"정은빌");
  assert.equal(search("동명로3")[0].name,"동명로 3");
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

test("위층 입주업체는 전체층 자료로 검색하고 유일한 정확 주소 건물의 대표점으로 안내한다", async t => {
  const tenant = {type:"Feature", properties:{name:"검수설계", addr:"광주광역시 동구 지산로57번길 5-4",
    store_id:"store-5", floor:5, sub:"건축 설계", source_date:"2026-06-30"},
    geometry:{type:"Point", coordinates:[126.931,35.149]}};
  const search = await loadSearch(t, {tenantRaw:[tenant], bldRaw:[building({
    BUL_MAN_NO:"1", road_address:"지산로57번길 5-4", BDTYP_CD:"01003",
    place_lng:126.932, place_lat:35.148, source_floors:4,
  })]});
  const hit = search("검수설계")[0];
  assert.deepEqual(hit.c, [126.932,35.148]);
  assert.equal(hit.floor, 5);
  assert.match(hit.detail, /5층/);
  assert.match(hit.detail, /건축 설계/);
  assert.equal(hit.locateOnSelect, true);
  assert.match(hit.locationBasis, /출입구 미확인/);
});

test("같은 주소 복수동과 다른 부번은 특정 건물로 추정 연결하지 않는다", async t => {
  const own = [126.931,35.149];
  const tenant = addr => ({type:"Feature", properties:{name:addr, addr, floor:2},
    geometry:{type:"Point", coordinates:own}});
  const search = await loadSearch(t, {tenantRaw:[tenant("지산로57번길 5-4"), tenant("지산로57번길 5-40")],
    bldRaw:[1,2].map(id => building({BUL_MAN_NO:String(id), road_address:"지산로57번길 5-4",
      place_lng:126.93+id/1000,place_lat:35.148}))});
  for(const hit of search("지산로57번길").filter(hit => hit.kind === "상가")){
    assert.deepEqual(hit.c, own);
    assert.match(hit.locationBasis, /건물동 미확인/);
  }
});

test("지하 업체도 층을 구분하고 검색 선택으로 위치를 안내한다", async t => {
  const search = await loadSearch(t, {tenantRaw:[{type:"Feature",
    properties:{name:"지하공방", addr:"동명로 1", floor:-1, store_id:"basement"},
    geometry:{type:"Point",coordinates:[126.931,35.149]}}],
    bldRaw:[building({BUL_MAN_NO:"1",road_address:"동명로 1",place_lng:126.932,place_lat:35.148})]});
  const hit = search("지하공방")[0];
  assert.match(hit.detail, /지하 1층/);
  assert.equal(hit.locateOnSelect, true);
  assert.deepEqual(hit.c, [126.932,35.148]);
});

test("상호와 주소가 같은 별도 업체는 ID로 보존하고 위치 결측 업체는 검색에서 제외한다", async t => {
  const tenant = (id, floor, c) => ({type:"Feature", properties:{name:"검수사무소", addr:"동명로 1", store_id:id, floor},
    geometry:{type:"Point", coordinates:c}});
  const search = await loadSearch(t,{tenantRaw:[tenant("one",2,[126.92,35.15]),
    tenant("two",3,[126.92,35.15]),tenant("two",3,[126.92,35.15]),tenant("bad",4,[null,null])]});
  assert.equal(search("검수사무소").length,2);
  assert.deepEqual(search("검수사무소").map(hit=>hit.floor),[2,3]);
});

test("위층 건물에 발행 대표점이 없거나 기존 1층 업체면 원래 업체 좌표를 보존한다", async t => {
  const own=[126.931,35.149];
  const tenant=(name,addr,floor)=>({type:"Feature",properties:{name,addr,floor},geometry:{type:"Point",coordinates:own}});
  const search=await loadSearch(t,{tenantRaw:[tenant("위층","동명로 1",2),tenant("1층","동명로 2",1)],
    bldRaw:[building({BUL_MAN_NO:"1",road_address:"동명로 1"}),
      building({BUL_MAN_NO:"2",road_address:"동명로 2",place_lng:126.934,place_lat:35.148})]});
  assert.deepEqual(search("위층")[0].c,own,"건물 외곽 꼭짓점으로 보내지 않는다");
  assert.deepEqual(search("1층")[0].c,own,"기존 1층 검색 위치를 바꾸지 않는다");
  assert.equal(search("1층")[0].locateOnSelect,false);
});
