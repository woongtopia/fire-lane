/* 합성 좌표는 연결·판정 보존 회귀용이며 실측 정확도를 검증하지 않는다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import vm from "node:vm";
import {apartmentPlaces, candidateSegments, composeApartmentGraph} from "../web/js/apartment-candidates.js";

globalThis.CONFIG = vm.runInNewContext(readFileSync(new URL("../web/config.js", import.meta.url), "utf8")+"\nCONFIG;");
const {S} = await import("../web/js/state.js");
const c = (x,y=0) => [126.92+x/(111320*Math.cos(35.151*Math.PI/180)),35.151+y/111320];
const fc = features => ({type:"FeatureCollection", features});
const line = (id, co, props={}) => ({type:"Feature", geometry:{type:"LineString",coordinates:co},
  properties:{seg_uid:id, length_m:50, verdict:"clear", ...props}});
function fixture(){
  const original = line("public", [c(0), c(100)], {length_m:100});
  const candidate = line("internal", [c(50), c(50,40)], {length_m:40, kind:"apartment_candidate",
    complex_id:"samsung", width_m:null, vehicle_access:"unknown", status:"candidate", routing_eligible:true,
    verdict:"unknown", route_cost:200});
  return {originals:[original], costs:{public:{cost:180,passable:1}}, bundle:{schema_version:1,
    segments:fc([candidate]), places:fc([{type:"Feature", geometry:{type:"Point", coordinates:c(52,44)},
      properties:{name:"삼성아파트 1동", dong:"1동", complex_id:"samsung", bul_man_no:"10097",
        status:"candidate", approach_coordinate:c(50,40), aliases:["삼성 1동"]}}]),
    public_splits:[{parent_seg_uid:"public", complex_ids:["samsung"], source_coordinates:original.geometry.coordinates,
      features:[line("split-1",[c(0),c(50)],{length_fraction:.5}),line("split-2",[c(50),c(100)],{length_fraction:.5})]}]}};
}
let serial=0;
async function router(f){
  S.DATA={segRaw:f.originals,apartments:f.bundle};
  S.map={addSource(){},addLayer(){},getSource(){return {setData(){}};}};
  const route=await import(`../web/js/ui/route.js?apartment-test=${serial++}`);
  route.initRoute(f.costs);
  return route;
}
const destination=f=>apartmentPlaces(f.bundle)[0];

test("기각·보류 선을 복원하거나 폭 미확인을 통행 가능 판정으로 바꾸지 않는다",()=>{
  const f=fixture(), accepted=f.bundle.segments.features[0];
  f.bundle.segments.features.push({...accepted,properties:{...accepted.properties,seg_uid:"rejected",status:"rejected"}});
  f.bundle.segments.features.push({...accepted,properties:{...accepted.properties,seg_uid:"held",status:"withheld"}});
  assert.equal(candidateSegments(f.bundle).length,1);
  const composed=composeApartmentGraph(f.originals,f.costs,f.bundle,["samsung"]);
  assert.equal(composed.features.length,3);
  assert.equal(composed.features.at(-1).properties.width_m,null);
  assert.equal(composed.features.at(-1).properties.vehicle_access,"unknown");
  assert.equal(composed.costs.internal.cost,200);
});

test("동 검색 대상은 건물 대표점과 접근점을 나누며 원룸 검색을 유지한다",async()=>{
  const f=fixture(); S.DATA={segRaw:f.originals,apartments:f.bundle,bldRaw:[],poiRaw:[]};
  const {searchPlaces}=await import(`../web/js/ui/places.js?apartment-search=${serial++}`);
  const target=searchPlaces("삼성1동")[0];
  assert.equal(target.name,"삼성아파트 1동");
  assert.deepEqual(target.c,c(52,44)); assert.deepEqual(target.roadC,c(50,40));
  assert.equal(target.roadSelection,"apartment"); assert.equal(target.complexId,"samsung");
});

test("공공도로 중간을 분할해 폭 미확인 내부 통로로 동 접근점까지 연결한다",async()=>{
  const f=fixture(), before=JSON.stringify(f), r=await router(f);
  const result=r.computeRouteChoices({c:c(0)},destination(f));
  for(const route of [result.fast,result.safe]){
    assert.equal(route.ok,true);
    assert.deepEqual(route.features.map(p=>p.properties.seg_uid),["split-1","internal"]);
    assert.ok(Math.abs(route.meters-90)<.01);
    assert.ok(Math.abs(route.apartmentMeters-40)<.01);
    assert.equal(route.apartmentSegCount,1);
    assert.equal(route.access[1].selection,"apartment");
    assert.deepEqual(route.access[1].roadCoordinate,c(50,40));
  }
  assert.equal(JSON.stringify(f),before,"정본 및 원천 후보를 수정하지 않는다");
});

test("아파트를 목적지로 선택하지 않으면 단지 후보가 일반 경로의 지름길이 되지 않는다",async()=>{
  const f=fixture(), r=await router(f);
  assert.equal(r.computeRouteChoices({c:c(0)},destination(f)).fast.apartmentSegCount,1);
  const general=r.computeRouteChoices({c:c(0)},{c:c(100)}).fast;
  assert.equal(general.ok,true); assert.equal(general.apartmentSegCount,0);
  assert.deepEqual(general.features.map(p=>p.properties.seg_uid),["public"]);
});

test("분할 접속은 부모 공공도로 passable=0을 열지 않는다",async()=>{
  const f=fixture(); f.costs.public.passable=0;
  const composed=composeApartmentGraph(f.originals,f.costs,f.bundle,["samsung"]);
  assert.equal(composed.costs["split-1"].passable,0);
  assert.equal(composed.costs["split-1"].cost,90);
  const r=await router(f);
  assert.equal(r.computeRouteChoices({c:c(0),roadC:c(0)},destination(f)).fast.ok,false);
});

test("정본 도로 변경·잘못된 분할 비율·ID 충돌은 후보 접속을 중단한다",async()=>{
  for(const mutate of [f=>f.originals[0].geometry.coordinates=[c(0),c(99)],
    f=>f.bundle.public_splits[0].features[0].properties.length_fraction=.4,
    f=>f.bundle.segments.features[0].properties.seg_uid="public"]){
    const f=fixture(); mutate(f); const r=await router(f);
    const result=r.computeRouteChoices({c:c(0)},destination(f)).fast;
    assert.equal(result.ok,false); assert.equal(result.code,"stale_apartment_connection");
  }
});

test("차량 비용 전체가 없는 기존 거리 모드에서도 후보 허용과 외부 빨강 제외를 유지한다",async()=>{
  const f=fixture(); f.costs=null; const r=await router(f);
  const result=r.computeRouteChoices({c:c(0)},destination(f)).fast;
  assert.equal(result.ok,true); assert.equal(result.eligibilityFromLedger,false);
});

test("실제 발행 자료의 삼성·그랜드센트럴 24동은 세 출발 시설에서 미확인 후보 경로로 연결된다",async()=>{
  const read=name=>JSON.parse(readFileSync(new URL(`../web/data/${name}`,import.meta.url),"utf8"));
  const originals=read("segments.geojson").features, costs=read("route_vehicle.json");
  const bundle=read("apartment_candidates.json"), stations=read("stations.geojson").features;
  const places=apartmentPlaces(bundle);
  assert.equal(places.length,24,"삼성 1~5동과 그랜드센트럴 101~119동을 발행한다");
  assert.equal(stations.length,3);
  const names=new Set(places.map(p=>p.name));
  for(let n=1;n<=5;n++) assert.ok([...names].some(name=>name.includes("삼성")&&name.endsWith(` ${n}동`)));
  for(let n=101;n<=119;n++) assert.ok([...names].some(name=>name.includes("그랜드센트럴")&&name.endsWith(` ${n}동`)));
  const before=JSON.stringify({originals,costs,bundle}), r=await router({originals,costs,bundle});
  const {searchPlaces}=await import(`../web/js/ui/places.js?published-apartment-search=${serial++}`);
  assert.equal(searchPlaces("삼성1동")[0]?.name,"삼성아파트 1동");
  assert.match(searchPlaces("그랜드센트럴110동")[0]?.name,/그랜드센트럴.*110동/);
  for(const station of stations) for(const place of places){
    const routes=r.computeRouteChoices({c:station.geometry.coordinates},place);
    for(const policy of ["fast","safe"]){
      const result=routes[policy], name=`${station.properties["소방서 및 안전센터명"]} → ${place.name} / ${policy}`;
      assert.equal(result.ok,true,`${name}: ${result.reason}`);
      assert.ok(result.apartmentSegCount>0,`${name}: 내부 후보선이 포함돼야 한다`);
      assert.deepEqual(result.access[1].roadCoordinate,place.roadC,`${name}: 발행 동 접근점에 도착한다`);
      assert.equal(result.access[1].selection,"apartment");
      for(const f of result.features){
        const p=f.properties;
        if(p.kind==="apartment_candidate"){
          assert.equal(p.complex_id,place.complexId);
          assert.equal(p.width_m,null); assert.equal(p.vehicle_access,"unknown");
          assert.equal(p.status,"candidate"); assert.equal(p.verdict,"unknown");
        } else {
          assert.notEqual(p.verdict,"blocked",`${name}: 외부 빨강을 통과하지 않는다`);
          assert.equal(costs[p.parent_seg_uid||p.seg_uid]?.passable,1,`${name}: 외부 정본 통행 조건을 지킨다`);
        }
      }
    }
  }
  assert.equal(JSON.stringify({originals,costs,bundle}),before,"실제 자료를 경로 계산이 변경하지 않는다");
});


test("추가한 114·115동 곡선 통로 위에서 113동까지 실제 경로가 이어진다", async () => {
  const read = name => JSON.parse(readFileSync(new URL(`../web/data/${name}`, import.meta.url), "utf8"));
  const bundle = read("apartment_candidates.json");
  const added = candidateSegments(bundle).find(f => f.properties.source_id === "GC-114-115-ARC-20261019");
  assert.ok(added, "추가 통로가 발행되어야 한다");
  const target = apartmentPlaces(bundle).find(p => p.complexId === "grandcentral" && p.dong === "113동");
  const coordinate = added.geometry.coordinates[8];
  const origin = {...target, name:"114·115동 사이 통로", c:coordinate, roadC:coordinate};
  const r = await router({originals:read("segments.geojson").features, costs:read("route_vehicle.json"), bundle});
  const choices = r.computeRouteChoices(origin, target);
  for(const result of [choices.fast, choices.safe]){
    assert.equal(result.ok, true, result.reason);
    assert.ok(result.features.some(f => f.properties.source_id === added.properties.source_id),
      "새 통로가 표시뿐 아니라 경로 탐색에도 포함돼야 한다");
    assert.deepEqual(result.access[1].roadCoordinate, target.roadC);
    for(const f of result.features.filter(f => f.properties.kind === "apartment_candidate")){
      assert.equal(f.properties.width_m, null);
      assert.equal(f.properties.vehicle_access, "unknown");
    }
  }
});

test("항공사진 해시 변경은 요청 URL을 바꾸고 새 크롭 좌표를 함께 사용한다", async t => {
  const {addApartmentCandidates} = await import("../web/js/layers/apartments.js");
  const previousMap = S.map;
  t.after(() => { S.map = previousMap; });
  const bundle = fixture().bundle;
  const image = {id:"samsung", url:"./data/apartment_ortho/samsung.jpg?source=ortho",
    image_sha256:"a".repeat(64), coordinates:[c(0),c(100),c(100,100),c(0,100)]};
  bundle.imagery = [image];
  const display = () => {
    const sources = new Map();
    S.map = {addSource(id, source){ sources.set(id, source); }, addLayer(){}, on(){}};
    addApartmentCandidates(bundle);
    return sources.get("apartment-ortho-samsung");
  };
  const before = JSON.stringify(bundle), first = display();
  assert.equal(JSON.stringify(bundle), before, "원본 발행 객체는 바꾸지 않는다");
  assert.equal(new URL(first.url, "https://example.invalid/").searchParams.get("v"), image.image_sha256);
  assert.equal(new URL(first.url, "https://example.invalid/").searchParams.get("source"), "ortho");
  image.image_sha256 = "b".repeat(64);
  image.coordinates = [c(10),c(90),c(90,90),c(10,90)];
  const second = display();
  assert.notEqual(second.url, first.url, "이전 JPEG 캐시와 다른 요청 주소여야 한다");
  assert.deepEqual(second.coordinates, image.coordinates);
  assert.equal(display().url, second.url, "같은 이미지는 동일 캐시 키를 사용한다");
  delete image.image_sha256;
  assert.equal(display().url, image.url, "해시가 없는 구형 자료의 주소를 유지한다");
});
