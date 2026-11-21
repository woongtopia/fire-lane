import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import vm from "node:vm";

// 합성 도로로 평가 입력·부분 간선·기존 경로의 격리를 확인한다. 현장 검증 자료가 아니다.
globalThis.CONFIG = vm.runInNewContext(
  readFileSync(new URL("../web/config.js", import.meta.url), "utf8") + "\nCONFIG;");
const {S} = await import("../web/js/state.js");
const {widthEdgePolicy} = await import("../web/js/road-assessment/width-policy.js");
const {collectRoutePhotos} = await import("../web/js/ui/route-photos.js");
const {collectYellowRoads} = await import("../web/js/ui/route-review.js");
const point = (x, y = 0) => [126.92+x/(111320*Math.cos(35.151*Math.PI/180)), 35.151+y/111320];
const line = (id, coordinates, meters, width = 5, verdict = "clear", extra = {}) => ({
  type:"Feature", geometry:{type:"LineString", coordinates},
  properties:{seg_uid:id, road_name:id, length_m:meters, width_min_m:width, verdict, ...extra},
});
const place = c => ({c, roadC:c});
const ids = route => route.features.map(feature => feature.properties.seg_uid);

const permission={roadId:"opened",judgmentId:"judgment-1"};
function reviewedPolicy(costs={},denied=[]){
  return (p,{meters,evidenceRoadId})=>({denied:denied.includes(p.seg_uid),cost:costs[p.seg_uid] ?? meters,
    properties:(evidenceRoadId ?? p.seg_uid)==="opened"
      ? {demo_manual_decision:"passable",demo_manual_id:permission.judgmentId} : {}});
}

test("전체 최적 경로가 계속 우회해도 허용한 중간 구간과 그 뒤 목적지까지 실제 통과하도록 교체한다",async()=>{
  const a=point(0), b=point(20,15), c=point(50,15), d=point(70);
  const router=await setup([line("detour",[a,d],10),line("access",[a,b],20),
    line("opened",[b,c],30),line("tail",[c,d],20)]);
  const normal=router.computeRouteChoices(place(a),place(d),{edgePolicy:reviewedPolicy()});
  assert.deepEqual(ids(normal.safe),["detour"]);
  const pending=router.computeRouteChoices(place(a),place(d),{edgePolicy:reviewedPolicy(),
    reviewedRoad:permission,previousRoute:normal.safe,deferReview:true});
  assert.equal(pending.reviewStatus,"pending");
  assert.deepEqual(ids(pending.safe),["detour"]);
  const changed=pending.finishReview();
  assert.equal(changed.reviewStatus,"applied");
  assert.deepEqual(ids(changed.safe),["access","opened","tail"]);
  close(changed.safe.cost,70);close(changed.safe.meters,70);
  assert.deepEqual(ids(router.computeRouteChoices(place(d),place(a),
    {edgePolicy:reviewedPolicy(),reviewedRoad:permission}).safe),["tail","opened","access"]);
});

test("기존 검토 후보의 유효한 앞부분은 살리고 승인 도로 이후 새로 차단된 길은 제외한다",async()=>{
  const a=point(0), b=point(20,15), c=point(40,15), d=point(80);
  const router=await setup([line("old-entry",[a,point(10,8),b],11),line("new-entry",[a,b],9),
    line("opened",[b,c],5),line("original-tail",[c,d],5),line("changed-tail",[c,point(48,30),d],12),
    line("detour",[a,d],8)]);
  const prior=router.computeRouteChoices(place(a),place(d),{edgePolicy:reviewedPolicy({"old-entry":1,"detour":100,"new-entry":8})}).safe;
  assert.deepEqual(ids(prior),["old-entry","opened","original-tail"]);
  const next=router.computeRouteChoices(place(a),place(d),{edgePolicy:reviewedPolicy({},["original-tail"]),
    reviewedRoad:permission,preferredRoute:prior,previousRoute:prior,deferReview:true});
  assert.deepEqual(ids(next.safe),["detour"],"새로 막힌 기존 경로는 대기 중에도 안내하지 않는다");
  assert.deepEqual(ids(next.finishReview().safe),["old-entry","opened","changed-tail"]);
});

test("허용한 도로가 막다른 가지이면 왕복을 만들지 않고 현재 유효한 기존 경로를 유지한다",async()=>{
  const a=point(0), b=point(30), c=point(30,25), d=point(60);
  const router=await setup([line("first",[a,b],10),line("second",[b,d],10),
    line("opened",[b,c],5),line("alternative",[a,point(25,-10),d],40)]);
  const previous=router.computeRouteChoices(place(a),place(d),{edgePolicy:reviewedPolicy({alternative:1})}).safe;
  const next=router.computeRouteChoices(place(a),place(d),{edgePolicy:reviewedPolicy(),
    reviewedRoad:permission,previousRoute:previous});
  assert.equal(next.reviewStatus,"unreachable");
  assert.deepEqual(ids(next.safe),["alternative"]);
  assert.deepEqual(ids(router.computeRouteChoices(place(a),place(d),{edgePolicy:reviewedPolicy({},["alternative"]),
    reviewedRoad:permission,previousRoute:previous}).safe),["first","second"]);
});

test("처음 찾은 짧은 진입로가 출구를 선점해도 승인 구간을 지나는 연결된 두 갈래를 찾는다",async()=>{
  const a=point(0), x=point(15,10), left=point(30,25), right=point(20,40), d=point(70);
  const router=await setup([line("detour",[a,d],1),line("approach",[a,x],2),
    line("tempting",[x,left],1),line("only-exit",[x,right],5),line("opened",[left,right],1),line("to-fire",[left,d],9)]);
  const result=router.computeRouteChoices(place(a),place(d),{edgePolicy:reviewedPolicy(),reviewedRoad:permission});
  assert.deepEqual(ids(result.safe),["approach","only-exit","opened","to-fire"]);
  close(result.safe.cost,17);
});
const close = (actual, expected) => assert.ok(Math.abs(actual-expected) < 0.001, `${actual} ~= ${expected}`);
let serial = 0;
async function setup(features, costs = null, apartments = null){
  const drawn = new Map(), layers = new Map();
  S.DATA = {segRaw:features, apartments};
  S.map = {addSource(){}, addLayer(layer){layers.set(layer.id, layer);}, getLayer:id=>layers.get(id),
    setPaintProperty(){}, getSource:id=>({setData:fc=>drawn.set(id,fc.features)})};
  const router = await import(`../web/js/ui/route.js?assessment=${serial++}`);
  router.initRoute(costs);
  return {...router, drawn:id=>drawn.get(id), layer:id=>layers.get(id)};
}

function apartmentFixture(){
  const original = line("public",[point(0),point(100)],100);
  const candidate = line("internal",[point(50),point(50,40)],40,null,"unknown",{
    kind:"apartment_candidate",complex_id:"complex",width_m:null,vehicle_access:"unknown",
    status:"candidate",routing_eligible:true,route_cost:200});
  const bundle = {segments:{type:"FeatureCollection",features:[candidate]},public_splits:[{
    parent_seg_uid:"public",complex_ids:["complex"],source_coordinates:original.geometry.coordinates,
    features:[line("split-1",[point(0),point(50)],50,5,"clear",{length_fraction:.5}),
      line("split-2",[point(50),point(100)],50,5,"clear",{length_fraction:.5})]}]};
  const target = {...place(point(50,40)),complexId:"complex",roadSelection:"apartment"};
  return {original,candidate,bundle,target};
}

const withInternalCandidate = policy => (properties,context) => properties.kind === "apartment_candidate"
  ? {denied:false,cost:context.meters*5,properties:{demo_verdict:"unknown",demo_effective_verdict:"unknown"}}
  : policy(properties,context);

test("평가 후보는 이전 빨강·발행 차단을 다시 평가하고 같은 허용 그래프에서 거리와 가중 비용을 비교한다", async () => {
  const features = [line("yellow", [point(0),point(100)],100,3,"blocked"),
    line("green",[point(0),point(50,50),point(100)],150,5,"blocked")];
  const costs = {yellow:{passable:0,cost:null},green:{passable:0,cost:null}};
  const before = JSON.stringify({features,costs}), router = await setup(features,costs);
  const from = place(point(0)), to = place(point(100));
  const legacy = router.computeRouteChoices(from,to);
  assert.equal(legacy.fast.ok,false);
  const options = {edgePolicy:widthEdgePolicy(2.5)};
  const result = router.computeRouteChoices(from,to,options);
  assert.equal(result.assessmentActive,true);
  assert.equal(result.evaluatedFeatures.length,2);
  assert.deepEqual(ids(result.fast),["yellow"]);
  assert.deepEqual(ids(result.safe),["green"]);
  assert.equal(result.sameRoute,false);
  close(result.fast.cost,100); close(result.safe.cost,150);
  assert.equal(result.fast.costMode,"distance-fast");
  assert.equal(result.safe.costMode,"assessment-weighted");
  for(const route of [result.fast,result.safe]){
    assert.equal(route.assessmentActive,true);
    assert.equal(route.eligibilityFromLedger,false);
    assert.equal(route.costFromLedger,false);
    assert.ok(route.features.every(feature=>feature.properties.verdict === "blocked"),"원본 판정을 덮지 않는다");
  }
  assert.deepEqual(result.fast.verdicts,{clear:0,needs_cv:1,unknown:0,blocked:0});
  close(result.fast.verdictMeters.needs_cv,100);
  close(result.safe.verdictMeters.clear,150);
  const comparison = router.computeRouteComparison(from,to,null,options);
  assert.deepEqual(ids(result.safe),ids(comparison.vehicle));
  close(result.safe.cost,comparison.vehicle.cost);
  assert.deepEqual(router.computeRouteChoices(from,to),legacy,"기존 대장 그래프는 평가 결과를 상속하지 않는다");
  assert.equal(JSON.stringify({features,costs}),before);
});

test("평가 안전 후보는 초록만을 위한 과도한 우회보다 거리×상태 가중치가 작은 경로를 고른다", async () => {
  const router = await setup([line("yellow",[point(0),point(100)],100,3,"needs_cv"),
    line("green",[point(0),point(50,50),point(100)],1000)]);
  const from = place(point(0)), to = place(point(100));
  assert.deepEqual(ids(router.computeRouteChoices(from,to).safe),["green"]);
  const {fast,safe,sameRoute} = router.computeRouteChoices(from,to,{edgePolicy:widthEdgePolicy(2.5)});
  assert.deepEqual(ids(safe),["yellow"]); assert.equal(sameRoute,true);
  close(fast.cost,100); close(safe.cost,200);
});

test("실제 부분 간선의 길이 비율로 평가 비용을 나누고 표시·집계를 같은 조각에 맞춘다", async () => {
  const features = [line("yellow",[point(0),point(50),point(100)],200,3,"blocked")];
  const router = await setup(features);
  const {fast,safe} = router.computeRouteChoices(place(point(20)),place(point(80)),{edgePolicy:widthEdgePolicy(2.5)});
  close(fast.meters,120); close(fast.cost,120); close(safe.cost,240);
  close(safe.verdictMeters.needs_cv,120); close(safe.nonClearMeters,120);
  assert.deepEqual(safe.features[0].geometry.coordinates,[point(20),point(50),point(80)]);
  assert.equal(features[0].properties.length_m,200);
  router.showRoute(safe);
  assert.deepEqual(router.drawn("od-route"),safe.features);
  assert.equal(router.drawn("od-route")[0].properties.demo_effective_verdict,"needs_cv");
});

test("전폭·AI 입력 변경은 새 그래프에 반영하고 이전 성공 경로를 남기지 않는다", async () => {
  const router = await setup([line("road",[point(0),point(100)],100,3)],{road:{passable:1,cost:1}});
  const from = place(point(10)), to = place(point(90));
  const options = {edgePolicy:widthEdgePolicy(2.5)};
  assert.equal(router.computeRouteChoices(from,to,options).safe.ok,true);
  options.edgePolicy = widthEdgePolicy(3);
  let result = router.computeRouteChoices(from,to,options);
  assert.equal(result.fast.code,"blocked_endpoint"); assert.equal(result.safe.ok,false);
  assert.deepEqual(result.fast.features,[]);
  options.edgePolicy = widthEdgePolicy(null);
  result = router.computeRouteChoices(from,to,options);
  assert.equal(result.fast.code,"missing_cost"); assert.equal(result.safe.ok,false);
  options.edgePolicy = widthEdgePolicy(2.5);
  assert.equal(router.computeRouteChoices(from,to,options).safe.ok,true);
});

test("AI 서버·연결 사진 미완료는 이전 발행 비용이나 도면 폭으로 통과시키지 않는다", async () => {
  const router = await setup([line("road",[point(0),point(100)],100)],{road:{passable:1,cost:1}});
  for(const state of [{connection:"unavailable",road:null},
    {connection:"online",road:{road_id:"road",observations:[{status:"pending"}]}}]){
    const photoStore = {get:()=>state};
    const result = router.computeRouteChoices(place(point(10)),place(point(90)),
      {edgePolicy:widthEdgePolicy(2.5,{photoStore})});
    for(const route of [result.fast,result.safe]){
      assert.equal(route.ok,false); assert.equal(route.code,"missing_cost");
      assert.equal(route.assessmentActive,true); assert.equal(route.verdictMeters,null);
    }
    assert.equal(result.evaluatedFeatures[0].properties.demo_effective_verdict,"unknown");
  }
});

test("사람 판단의 최종 초록·가중치 1 비용을 집계하고 철회 뒤 원본 폭 부족을 다시 적용한다", async () => {
  const router = await setup([line("road",[point(0),point(100)],100,2,"blocked")],
    {road:{passable:0,cost:null}});
  let judgment = {decision:"passable",reason:"사진 확인",id:"review-1"};
  const options = {edgePolicy:widthEdgePolicy(2.5,{manualReview:{get:()=>judgment}})};
  const from = place(point(10)), to = place(point(90));
  const result = router.computeRouteChoices(from,to,options);
  assert.equal(result.fast.ok,true); close(result.fast.cost,80); close(result.safe.cost,80);
  for(const route of [result.fast,result.safe]){
    assert.deepEqual(route.verdicts,{clear:1,needs_cv:0,unknown:0,blocked:0});
    close(route.verdictMeters.clear,80);
    assert.equal(route.features[0].properties.verdict,"blocked");
    assert.equal(route.features[0].properties.demo_verdict,"blocked");
    assert.equal(route.features[0].properties.demo_effective_verdict,"clear");
  }
  judgment = {decision:"impassable",reason:"장애물 확인",id:"review-2"};
  assert.equal(router.computeRouteChoices(from,to,options).safe.code,"blocked_endpoint");
  judgment = null;
  assert.equal(router.computeRouteChoices(from,to,options).fast.code,"blocked_endpoint");
});

test("평가 그래프도 선택한 아파트의 공공도로 분할·후보 통로 연결과 미확인 속성을 보존한다", async () => {
  const {original,bundle,target} = apartmentFixture();
  const router = await setup([original],{public:{passable:0,cost:null}},bundle);
  const policy = widthEdgePolicy(2.5);
  // 내부 후보 허용 여부도 호출자가 명시한다. 계산기는 폭이나 통행 가능 값을 만들지 않는다.
  const edgePolicy = withInternalCandidate(policy);
  const result = router.computeRouteChoices(place(point(0)),target,{edgePolicy});
  for(const route of [result.fast,result.safe]){
    assert.equal(route.ok,true,route.reason); assert.deepEqual(ids(route),["split-1","internal"]);
    close(route.meters,90); close(route.apartmentMeters,40); close(route.verdictMeters.unknown,40);
    assert.equal(route.features.at(-1).properties.width_m,null);
    assert.equal(route.features.at(-1).properties.vehicle_access,"unknown");
    assert.equal(route.access[1].selection,"apartment");
  }
  close(result.safe.cost,250);
  assert.equal(original.properties.verdict,"clear");
  const general = router.computeRouteChoices(place(point(0)),place(point(100)),{edgePolicy});
  assert.deepEqual(ids(general.fast),["public"]);
  assert.equal(general.fast.apartmentSegCount,0);
});

test("아파트 접속용 공공도로 분할은 부모의 AI 미완료와 사람 판단을 상속해 차단을 우회하지 않는다", async () => {
  const {original,bundle,target} = apartmentFixture(), before = JSON.stringify({original,bundle});
  const router = await setup([original],{public:{passable:1,cost:100}},bundle);
  const requested = [];
  const photoStore = {get:id=>{requested.push(id);return {connection:"online",road:id === "public"
    ? {road_id:id,observations:[{status:"pending"}]} : null};}};
  let options = {edgePolicy:withInternalCandidate(widthEdgePolicy(2.5,{photoStore}))};
  let result = router.computeRouteChoices(place(point(0)),target,options);
  assert.equal(result.fast.ok,false);assert.equal(result.safe.ok,false);
  assert.equal(result.fast.code,"missing_cost");
  assert.deepEqual([...new Set(requested)],["public"],"조회 횟수와 무관하게 분할 ID 대신 부모의 사진 근거만 조회한다");
  const split = result.evaluatedFeatures.find(f=>f.properties.seg_uid === "split-1");
  assert.equal(split.properties.demo_width_source,"photo_unavailable");
  assert.equal(split.properties.demo_effective_verdict,"unknown");
  assert.deepEqual(split.geometry.coordinates,[point(0),point(50)]);
  let judgment = {decision:"impassable",reason:"공공도로 장애물",id:"review"};
  const manualReview = {get:id=>id === "public" ? judgment : null};
  options = {edgePolicy:withInternalCandidate(widthEdgePolicy(2.5,{manualReview}))};
  result = router.computeRouteChoices(place(point(0)),target,options);
  assert.equal(result.fast.code,"blocked_endpoint");assert.equal(result.safe.ok,false);
  judgment = {decision:"passable",reason:"공공도로 사진 확인",id:"review-2"};
  result = router.computeRouteChoices(place(point(0)),target,options);
  assert.deepEqual(ids(result.safe),["split-1","internal"]);
  close(result.safe.cost,250);close(result.safe.verdictMeters.unknown,40);close(result.safe.verdictMeters.clear,50);
  assert.equal(result.safe.features[0].properties.parent_seg_uid,"public");
  assert.equal(result.safe.features[0].properties.demo_manual_decision,"passable");
  judgment = null;
  result = router.computeRouteChoices(place(point(0)),target,options);
  close(result.safe.cost,250);close(result.safe.verdictMeters.clear,50);
  assert.equal(JSON.stringify({original,bundle}),before);
});

test("분할 경로는 원래 도로의 사진을 한 번 연결하고 CCTV 위치는 실제로 달린 조각에서 계산한다", async () => {
  const {original,bundle} = apartmentFixture();
  original.properties.width_min_m = 3;
  const router = await setup([original],null,bundle);
  const options = {edgePolicy:widthEdgePolicy(2.5)};
  const start = {...place(point(20)),complexId:"complex"}, end = place(point(80));
  const catalog = {status:"ready",groups:[{siteId:"east",photos:[{url:"east.jpg"}]}],
    roadLinks:new Map([["east.jpg","public"]])};
  const cctvFeatures = [["west",25],["east",75],["outside",95]].map(([id,x]) => ({
    type:"Feature",properties:{cctv_site_id:id},geometry:{type:"Point",coordinates:point(x)}}));
  for(const [from,to,expectedIds,sites] of [
    [start,end,["split-1","split-2"],["west","east"]],
    [end,start,["split-2","split-1"],["east","west"]],
  ]){
    const route = router.computeRouteChoices(from,to,options).safe;
    assert.deepEqual(ids(route),expectedIds);
    close(route.meters,60);
    const photos = collectRoutePhotos(route,catalog,{cctvFeatures,radiusM:5});
    assert.deepEqual(photos.sites.map(site=>site.siteId),sites);
    close(photos.sites[0].routePositionM,5); close(photos.sites[1].routePositionM,55);
    assert.deepEqual(photos.sites.flatMap(site=>site.photoUrls),["east.jpg"]);
    const yellow = collectYellowRoads(route,catalog);
    assert.deepEqual(yellow.roads.map(road=>road.id),["public"]);
    assert.deepEqual(yellow.roads[0].photos.map(item=>item.photo.url),["east.jpg"]);
  }
});

test("검증된 공공도로 분할이 아닌 원자료 parent_seg_uid는 다른 도로의 판단을 빌리지 않는다", async () => {
  const router = await setup([
    {...line("road",[point(0),point(100)],100,2,"blocked",{parent_seg_uid:"other",evidenceRoadId:"other"}),
      evidenceRoadId:"other"},
    line("other",[point(0,20),point(100,20)],100),
  ]);
  const requested = [],manualReview = {get:id=>{requested.push(id);return id === "other" ? {decision:"passable"} : null;}};
  const result = router.computeRouteChoices(place(point(10)),place(point(90)),{edgePolicy:widthEdgePolicy(2.5,{manualReview})});
  assert.equal(result.fast.ok,false);assert.equal(result.safe.ok,false);
  assert.equal(result.evaluatedFeatures[0].properties.demo_manual_decision,null);
  assert.deepEqual(requested,["road","other"]);
  const route = router.computeRouteChoices(place(point(10)),place(point(90)),{edgePolicy:widthEdgePolicy(1.5)}).fast;
  const yellow = collectYellowRoads(route,{status:"ready",groups:[{photos:[{url:"other.jpg"}]}],
    roadLinks:new Map([["other.jpg","other"]])});
  assert.deepEqual(yellow.roads.map(road=>[road.id,road.photos.length]),[["road",0]]);
});
