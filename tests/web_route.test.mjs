import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

// 지도 렌더러만 대체한다. 경로 계산은 실제 배포 모듈을 실행한다.
globalThis.CONFIG = vm.runInNewContext(
  readFileSync(new URL("../web/config.js", import.meta.url), "utf8") + "\nCONFIG;");
const { S } = await import("../web/js/state.js");
let serial = 0;
const lat = 35.151, lng = 126.92;
const mx = 111320 * Math.cos(lat * Math.PI / 180);
const point = (x, y = 0) => [lng + x / mx, lat + y / 111320];
const line = (id, coords, length, verdict = "clear") => ({
  type:"Feature", geometry:{ type:"LineString", coordinates:coords },
  properties:{ seg_uid:id, seg_label:id, length_m:length, verdict, width_min_m:5 },
});

function assertRouteGeometry(result){
  assert.ok(Number.isFinite(result.meters) && result.meters > 0);
  assert.ok(Math.abs(result.features.reduce((sum, f) => sum+f.properties.length_m, 0)-result.meters) < 0.001);
  for(let i = 1; i < result.features.length; i++){
    const a = result.features[i-1].geometry.coordinates.at(-1), b = result.features[i].geometry.coordinates[0];
    assert.ok(Math.hypot((a[0]-b[0])*mx, (a[1]-b[1])*111320) <= 0.500001,
      "경로 조각은 기존 끝점 접합 허용거리 안에서 이어져야 한다");
  }
}

async function setup(features, costs = null){
  const sources = new Map();
  S.DATA = { segRaw:features };
  S.map = { addSource(){}, addLayer(){}, getLayer(){ return null; },
    getSource(id){ return { setData(fc){ sources.set(id, fc.features); } }; } };
  const module = await import(`../web/js/ui/route.js?case=${serial++}`);
  module.initRoute(costs);
  return { run:(a, b) => module.computeRoute({ c:a }, { c:b }),
    compute:module.computeRoute, compare:module.computeRouteComparison,
    project:module.projectRoadPoint, clear:module.clearRoute,
    drawn:(id = "od-route") => sources.get(id) || [], init:module.initRoute };
}

test("같은 도로 중간의 30m는 100m 전체나 경로 없음으로 바뀌지 않는다", async () => {
  const route = await setup([line("a", [point(0), point(100)], 100)],
    { a:{ passable:1, cost:250 } });
  const result = route.run(point(10), point(40));
  assert.equal(result.ok, true);
  assert.ok(Math.abs(result.meters - 30) < 0.01);
  assert.equal(result.segCount, 1);
  assert.deepEqual(route.drawn()[0].geometry.coordinates, [point(10), point(40)]);
});

test("꺾인 도로의 부분 거리와 형상을 보존하고 역방향도 처리한다", async () => {
  const original = line("a", [point(0), point(50), point(50, 50)], 100);
  const before = JSON.stringify(original);
  const route = await setup([original], { a:{ passable:1, cost:180 } });
  const result = route.run(point(50, 20), point(30));
  assert.equal(result.ok, true);
  assert.ok(Math.abs(result.meters - 40) < 0.01);
  assert.deepEqual(route.drawn()[0].geometry.coordinates, [point(50, 20), point(50), point(30)]);
  assert.equal(JSON.stringify(original), before, "지도 원본은 수정하지 않는다");
  assert.ok(Math.abs(route.run(point(5), point(15)).meters - 10) < 0.01);
});

test("유일한 연결이 차단된 평행 도로를 옮겨 붙이지 않는다", async () => {
  const route = await setup([
    line("a", [point(0), point(100)], 100),
    line("b", [point(0, 10), point(100, 10)], 100),
    line("blocked", [point(100), point(100, 10)], 10, "blocked"),
  ], { a:{ passable:1, cost:100 }, b:{ passable:1, cost:100 },
    blocked:{ passable:0, cost:10 } });
  assert.equal(route.run(point(0), point(100, 10)).ok, false);
  assert.deepEqual(route.drawn(), []);
});

test("도로 밖 시설은 도로상 경로와 접근 미확인 보조선으로 분리한다", async () => {
  const route = await setup([line("a", [point(0), point(100)], 100)],
    { a:{ passable:1, cost:100 } });
  const result = route.run(point(10, 10), point(90));
  assert.equal(result.ok, true);
  assert.equal(result.accessUnverified, true);
  assert.ok(Math.abs(result.meters - 80) < 0.01, "시설 접근 거리는 경로에 더하지 않는다");
  assert.ok(Math.abs(result.access[0].distance - 10) < 0.01);
  assert.equal(result.access[0].selection, "nearest");
  assert.equal(result.access[1].unverified, false);
  assert.deepEqual(route.drawn()[0].geometry.coordinates, [point(10), point(90)]);
  assert.deepEqual(route.drawn("od-access")[0].geometry.coordinates, [point(10, 10), point(10)]);
  assert.equal(route.drawn("od-road-points").length, 2);
  assert.match(route.drawn("od-road-points")[0].properties.label, /후보/);
  route.clear();
  for(const id of ["od-route", "od-access", "od-road-points"]) assert.deepEqual(route.drawn(id), []);
});

test("사용자가 출입구 쪽 도로를 지정해도 원래 시설 접근을 검증했다고 처리하지 않는다", async () => {
  const route = await setup([
    line("near", [point(0), point(100)], 100, "blocked"),
    line("entrance", [point(0, 30), point(100, 30)], 100),
  ]);
  const place = { c:point(10, 10), name:"검수용 시설" }, destination = { c:point(90, 30) };
  assert.equal(route.compute(place, destination).code, "no_entrance");
  const original = structuredClone(place);
  const selected = { ...place, roadC:route.project(point(10, 29)) };
  const result = route.compute(selected, destination);
  assert.equal(result.ok, true);
  assert.deepEqual(place, original);
  assert.deepEqual(selected.c, original.c);
  assert.deepEqual(result.access[0].roadCoordinate, point(10, 30));
  assert.equal(result.access[0].selection, "manual");
  assert.equal(result.access[0].unverified, true);
  assert.ok(Math.abs(result.meters - 80) < 0.01);
  assert.equal(route.drawn()[0].properties.seg_uid, "entrance");
});

test("새 입력이 실패하거나 지워지면 옛 경로와 접근 보조선이 남지 않는다", async () => {
  const route = await setup([line("a", [point(0), point(100)], 100)]);
  route.run(point(10, 10), point(90, 10));
  assert.equal(route.drawn("od-access").length, 2);
  assert.equal(route.compute({ c:point(10), roadC:[NaN, lat] }, { c:point(90) }).code, "invalid_point");
  for(const id of ["od-route", "od-access", "od-road-points"]) assert.deepEqual(route.drawn(id), []);
  assert.equal(route.compute({ c:point(10), roadC:point(10, 5) }, { c:point(90) }).code, "invalid_road_point");
  route.run(point(10, 10), point(90, 10));
  assert.equal(route.compute(null, { c:point(90) }), null);
  for(const id of ["od-route", "od-access", "od-road-points"]) assert.deepEqual(route.drawn(id), []);
});

test("미확인 시설의 최근접 도로가 차단되면 접근 정보만 남고 우회 연결하지 않는다", async () => {
  const route = await setup([
    line("blocked", [point(0), point(100)], 100, "blocked"),
    line("a", [point(0, 30), point(100, 30)], 100),
  ]);
  const result = route.run(point(10, 5), point(90, 30));
  assert.equal(result.ok, false);
  assert.equal(result.code, "no_entrance");
  assert.equal(result.accessUnverified, true);
  assert.deepEqual(result.access[0].roadCoordinate, point(10));
  assert.deepEqual(route.drawn(), []);
  assert.equal(route.drawn("od-access").length, 1);
});

test("가장 가까운 도로가 차량 통행 불가면 옆의 통행 가능 도로를 고르지 않는다", async () => {
  const route = await setup([
    line("blocked", [point(0), point(100)], 100, "clear"),
    line("a", [point(0, 10), point(100, 10)], 100),
  ], { blocked:{ passable:0, cost:100 }, a:{ passable:1, cost:100 } });
  assert.equal(route.run(point(10), point(90, 10)).ok, false);
  assert.deepEqual(route.drawn(), []);
});

test("서로 다른 도로의 부분 구간과 전체 구간 비용을 함께 탐색한다", async () => {
  const route = await setup([
    line("a", [point(0), point(100)], 100),
    line("b", [point(100), point(100, 100)], 100),
  ], { a:{ passable:1, cost:250 }, b:{ passable:1, cost:100 } });
  const result = route.run(point(90), point(100, 10));
  assert.equal(result.ok, true);
  assert.ok(Math.abs(result.meters - 20) < 0.01);
  assert.equal(result.segCount, 2);
});

test("같은 좌표는 정상적인 0m 경로다", async () => {
  const route = await setup([line("a", [point(0), point(100)], 100)],
    { a:{ passable:1, cost:100 } });
  const result = route.run(point(30), point(30));
  assert.equal(result.ok, true);
  assert.equal(result.meters, 0);
  assert.deepEqual(route.drawn(), []);
});

test("실제 제봉로 1-125 위 가까운 두 점은 해당 도로의 부분 경로다", async () => {
  const features = JSON.parse(readFileSync(new URL("../web/data/segments.geojson", import.meta.url))).features;
  const costs = JSON.parse(readFileSync(new URL("../web/data/route_vehicle.json", import.meta.url)));
  const feature = features.find(f => f.properties.seg_label === "제봉로 1-125");
  assert.ok(feature, "리뷰 재현용 실제 도로가 존재한다");
  const route = await setup(features, costs);
  // 팀원 사례를 재현한 선 누적거리 30%→67%의 실제 좌표. 현장 실측이 아니다.
  const result = route.run([126.92214346502567, 35.149411599179636],
    [126.92210705015714, 35.14923364075423]);
  assert.equal(result.ok, true);
  assert.equal(result.segCount, 1);
  assert.equal(route.drawn()[0].properties.seg_uid, feature.properties.seg_uid);
  assert.ok(Math.abs(result.meters - 20.017) < 0.01);
});

test("실제 고립된 동계로 7-33 출발은 옆 경양로로 이동하지 않는다", async () => {
  const features = JSON.parse(readFileSync(new URL("../web/data/segments.geojson", import.meta.url))).features;
  const costs = JSON.parse(readFileSync(new URL("../web/data/route_vehicle.json", import.meta.url)));
  const source = features.find(f => f.properties.seg_label === "동계로 7-33");
  assert.ok(source);
  assert.equal(costs[source.properties.seg_uid].passable, 1);
  const route = await setup(features, costs);
  const result = route.run([126.924093, 35.15468], [126.9221238005682, 35.14931540277955]);
  assert.equal(result.ok, false);
  assert.equal(result.code, "disconnected");
  assert.ok(result.snap[0] < 0.01);
  assert.deepEqual(route.drawn(), []);
});

test("실제 지산센터에서 소뇨 골목 입구까지만 자동 경로를 제안한다", async () => {
  const features = JSON.parse(readFileSync(new URL("../web/data/segments.geojson", import.meta.url))).features;
  const costs = JSON.parse(readFileSync(new URL("../web/data/route_vehicle.json", import.meta.url)));
  const route = await setup(features, costs);
  const station = [126.938531, 35.149963];
  // 저장소의 실제 좌표·발행 비용을 사용한 재현이며 차량 출입구 현장 검증은 아니다.
  const roadRoute = route.run(station, [126.92210705015714, 35.14923364075423]);
  assert.equal(roadRoute.ok, true);
  assert.equal(roadRoute.accessUnverified, true);
  assert.ok(Math.abs(roadRoute.access[0].distance - 12.618) < 0.01);
  assert.equal(roadRoute.access[0].roadName, "밤실로30번길");
  // 내부 공유 정점의 접속을 복원하면 예전의 2km 우회는 줄어든다.
  // 시설 접근·실제 경로 조각과 차량 제약이 보존되는지 검사한다.
  assertRouteGeometry(roadRoute);
  assert.ok(roadRoute.features.every(f => costs[f.properties.seg_uid].passable === 1 && f.properties.verdict !== "blocked"));
  const shopRoute = route.run(station, [126.924136, 35.148388]);
  assert.equal(shopRoute.ok, true);
  assert.equal(shopRoute.access[0].selection, "nearest");
  assert.equal(shopRoute.access[1].selection, "entrance");
  assert.equal(shopRoute.access[1].roadName, "장동로");
  assert.ok(Math.abs(shopRoute.access[1].gapDistance - 5.413) < 0.01);
  assert.ok(Math.abs(shopRoute.access[1].distance - 12.433) < 0.1);
  assert.ok(shopRoute.access[1].remainingRoadMeters > 10 && shopRoute.access[1].remainingRoadMeters < 13);
  assertRouteGeometry(shopRoute);
  assert.deepEqual(shopRoute.access[1].roadCoordinate, [126.924008,35.148349]);
  assert.ok(route.drawn().every(f => costs[f.properties.seg_uid].passable === 1));
  assert.ok(!route.drawn().some(f => f.properties.seg_uid === "DM-193082-283562-GO22"));
  assert.ok(route.drawn("od-access").some(f => f.properties.status === "vehicle_excluded"));
});

test("부분 구간에도 원본 비용 비율을 적용해 비용 최단 경로를 고른다", async () => {
  const route = await setup([
    line("a", [point(0), point(100)], 100),
    line("b", [point(0), point(50, 50), point(100)], Math.sqrt(20000)),
  ], { a:{ passable:1, cost:1000 }, b:{ passable:1, cost:100 } });
  const result = route.run(point(20), point(80));
  assert.equal(result.ok, true);
  // 직접 60%×1000=600보다 양끝 40%×1000+우회100=500이 작다.
  assert.deepEqual(route.drawn().map(f => f.properties.seg_uid), ["a", "b", "a"]);
  assert.ok(Math.abs(result.meters - (40 + Math.sqrt(20000))) < 0.01);
  assert.equal(result.segCount, 2);
});

test("데이터와 비용을 초기화하면 이전 그래프가 남지 않는다", async () => {
  const route = await setup([line("a", [point(0), point(100)], 100)],
    { a:{ passable:1, cost:100 } });
  assert.equal(route.run(point(20), point(80)).ok, true);
  route.init({ a:{ passable:0, cost:100 } });
  assert.equal(route.run(point(20), point(80)).ok, false);
  S.DATA = { segRaw:[line("b", [point(0, 20), point(100, 20)], 100)] };
  route.init({ b:{ passable:1, cost:100 } });
  assert.equal(route.run(point(20, 20), point(80, 20)).ok, true);
  S.DATA = { segRaw:[line("c", [point(0, 40), point(100, 40)], 100)] };
  const result = route.run(point(20, 40), point(80, 40));
  assert.equal(result.ok, false);
  assert.equal(result.code, "missing_cost");
});

test("기존 0.5m 끝점 접합을 유지하고 그보다 큰 단절을 연결하지 않는다", async () => {
  for(const gap of [0.4, 0.6]){
    const route = await setup([
      line("a", [point(0), point(100)], 100),
      line("b", [point(100 + gap), point(200)], 100 - gap),
    ], { a:{ passable:1, cost:100 }, b:{ passable:1, cost:100-gap } });
    assert.equal(route.run(point(20), point(180)).ok, gap < 0.5);
  }
});

test("차량 비용 파일이 없으면 명시적 거리 모드지만 blocked는 제외한다", async () => {
  const route = await setup([
    line("a", [point(0), point(100)], 100),
    line("blocked", [point(100), point(200)], 100, "blocked"),
  ]);
  const result = route.run(point(10), point(90));
  assert.equal(result.ok, true);
  assert.equal(result.costFromLedger, false);
  const entrance = route.run(point(10), point(180));
  assert.equal(entrance.ok, true);
  assert.ok(Math.abs(entrance.meters - 90) < 0.01);
  assert.equal(entrance.access[1].selection, "entrance");
  assert.deepEqual(route.drawn().map(f => f.properties.seg_uid), ["a"]);
});

test("여러 차단 조각으로 나뉜 골목의 연결 입구를 찾고 남은 거리와 형상을 분리한다", async () => {
  const features = [
    line("main", [point(0), point(100)], 100),
    line("alley1", [point(100), point(100, 40)], 40, "blocked"),
    line("alley2", [point(100, 40), point(100, 100)], 60, "blocked"),
  ];
  const before = JSON.stringify(features);
  const route = await setup(features);
  const from = { c:point(20, -10) }, to = { c:point(105, 80), name:"합성 목적지" };
  const original = structuredClone(to);
  const result = route.compute(from, to);
  assert.equal(result.ok, true);
  assert.deepEqual(to, original);
  assert.equal(JSON.stringify(features), before);
  assert.ok(Math.abs(result.meters - 80) < 0.01);
  assert.ok(Math.abs(result.access[1].remainingRoadMeters - 80) < 0.01);
  assert.ok(Math.abs(result.access[1].gapDistance - 5) < 0.01);
  assert.deepEqual(result.access[1].roadCoordinate, point(100));
  assert.deepEqual(result.access[1].projectedCoordinate, point(100, 80));
  assert.deepEqual(route.drawn().map(f => f.properties.seg_uid), ["main"]);
  const excluded = route.drawn("od-access").filter(f => f.properties.status === "vehicle_excluded");
  assert.deepEqual(excluded.map(f => f.geometry.coordinates), [
    [point(100), point(100, 40)], [point(100, 40), point(100, 80)],
  ]);
  const reverse = route.compute(to, from);
  assert.equal(reverse.ok, true);
  assert.equal(reverse.access[0].selection, "entrance");
  assert.ok(Math.abs(reverse.meters - 80) < 0.01);
});

test("가까운 입구에 도달할 수 없으면 같은 골목의 도달 가능한 입구를 선택한다", async () => {
  const route = await setup([
    line("start", [point(0), point(100)], 100),
    line("alley", [point(100), point(100, 100)], 100, "blocked"),
    line("other", [point(100, 100), point(200, 100)], 100),
  ]);
  const result = route.run(point(20), point(100, 80));
  assert.equal(result.ok, true);
  assert.deepEqual(result.access[1].roadCoordinate, point(100));
  assert.ok(Math.abs(result.access[1].remainingRoadMeters - 80) < 0.01);
  assert.deepEqual(route.drawn().map(f => f.properties.seg_uid), ["start"]);
});

test("남은 골목 거리가 같은 입구는 기존 차량 경로 비용으로 고른다", async () => {
  const route = await setup([
    line("main", [point(0), point(100)], 100),
    line("alley", [point(0), point(0, 50), point(100, 50), point(100)], 200, "blocked"),
  ]);
  const result = route.run(point(20), point(50, 50));
  assert.equal(result.ok, true);
  assert.deepEqual(result.access[1].roadCoordinate, point(0));
  assert.ok(Math.abs(result.meters - 20) < 0.01);
  assert.ok(Math.abs(result.access[1].remainingRoadMeters - 100) < 0.01);
});

test("입구가 있어도 출발 도로망에서 단절되면 차량 경로를 만들지 않는다", async () => {
  const route = await setup([
    line("start", [point(0), point(100)], 100),
    line("far", [point(200), point(300)], 100),
    line("alley", [point(300), point(300, 100)], 100, "blocked"),
  ]);
  const result = route.run(point(20), point(300, 60));
  assert.equal(result.ok, false);
  assert.equal(result.code, "entrance_unreachable");
  assert.deepEqual(route.drawn(), []);
});

test("차량 비용이 누락된 도로를 통해 입구를 연결하지 않는다", async () => {
  const route = await setup([
    line("main", [point(0), point(100)], 100),
    line("missing", [point(100), point(100, 40)], 40),
    line("alley", [point(100, 40), point(100, 100)], 60, "blocked"),
  ], { main:{ passable:1, cost:100 }, alley:{ passable:0, cost:60 } });
  assert.equal(route.run(point(20), point(100, 80)).code, "no_entrance");
  assert.deepEqual(route.drawn(), []);
  assert.equal(route.run(point(20), point(100, 20)).code, "missing_cost");
});

test("직접 지정한 차단 도로는 입구 후보로 자동 교체하지 않는다", async () => {
  const route = await setup([
    line("main", [point(0), point(100)], 100),
    line("alley", [point(100), point(100, 100)], 100, "blocked"),
  ]);
  const place = { c:point(105, 80), roadC:point(100, 80) };
  const result = route.compute({ c:point(20) }, place);
  assert.equal(result.code, "blocked_endpoint");
  assert.equal(result.access[1].selection, "manual");
  assert.deepEqual(result.access[1].roadCoordinate, place.roadC);
  assert.deepEqual(route.drawn(), []);
});

test("차단 끝점을 추가해도 기존에 떨어진 통행 가능 도로끼리 합쳐지지 않는다", async () => {
  const route = await setup([
    line("a", [point(0), point(100)], 100),
    line("b", [point(100.6), point(200)], 99.4),
    line("alley", [point(100.3), point(100.3, 30)], 30, "blocked"),
  ]);
  assert.equal(route.run(point(20), point(180)).code, "disconnected");
  assert.deepEqual(route.drawn(), []);
});

test("비교 경로는 빨간 직선도 포함하고 차량 경로는 기존 비용의 우회로를 사용한다", async () => {
  const route = await setup([
    line("red", [point(0), point(100)], 100, "blocked"),
    line("detour", [point(0), point(50, 50), point(100)], Math.sqrt(20000)),
  ], { red:{ passable:0, cost:null }, detour:{ passable:1, cost:200 } });
  const result = route.compare({ c:point(0) }, { c:point(100) });
  assert.equal(result.baseline.ok, true);
  assert.equal(result.vehicle.ok, true);
  assert.deepEqual(result.baseline.features.map(f => f.properties.seg_uid), ["red"]);
  assert.deepEqual(result.vehicle.features.map(f => f.properties.seg_uid), ["detour"]);
  assert.ok(Math.abs(result.baseline.meters - 100) < 0.01);
  assert.ok(Math.abs(result.baseline.excludedMeters - 100) < 0.01);
  assert.ok(Math.abs(result.vehicle.meters - Math.sqrt(20000)) < 0.01);
  assert.ok(Math.abs(result.vehicle.cost - 200) < 0.01);
  assert.equal(result.baseline.costMode, "distance");
  assert.equal(result.vehicle.costMode, "vehicle-ledger");
  assert.equal(result.baseline.costFromLedger, false);
  assert.equal(result.vehicle.costFromLedger, true);
  assert.equal(result.baseline.verdicts.blocked, 1, "비교 경로의 원본 판정도 보존한다");
  assert.deepEqual(route.drawn(), [], "비교 API는 지도를 그리지 않는다");
});

test("발표 가정은 지정한 구간만 차단·허용하며 원본 폭·판정과 일반 경로에 남지 않는다", async () => {
  const features = [
    line("direct", [point(0), point(100)], 100, "needs_cv"),
    line("alternative", [point(0), point(50, 50), point(100)], Math.sqrt(20000), "needs_cv"),
    line("red", [point(0), point(50, -70), point(100)], 172, "blocked"),
  ];
  features[1].properties.width_min_m = 2.4;
  const costs = { direct:{ passable:1, cost:100 }, alternative:{ passable:0, cost:null },
    red:{ passable:0, cost:null } };
  const before = JSON.stringify({ features, costs });
  const route = await setup(features, costs);
  const from = { c:point(0) }, to = { c:point(100) };
  route.compute(from, to);
  const priorDraw = structuredClone(route.drawn());
  const scenario = { blockedUids:["direct"], openedUids:["alternative"] };
  const result = route.compare(from, to, scenario);
  assert.equal(result.vehicle.ok, true);
  assert.deepEqual(result.baseline.features.map(f => f.properties.seg_uid), ["direct"]);
  assert.deepEqual(result.vehicle.features.map(f => f.properties.seg_uid), ["alternative"]);
  assert.ok(Math.abs(result.vehicle.cost - Math.sqrt(20000)) < 0.01);
  assert.equal(result.vehicle.features[0].properties.width_min_m, 2.4);
  assert.equal(result.vehicle.features[0].properties.verdict, "needs_cv");
  assert.equal(result.vehicle.costMode, "presentation-scenario");
  assert.ok(Math.abs(result.baseline.excludedMeters - 100) < 0.01);
  assert.equal(result.vehicle.costFromLedger, false);
  assert.deepEqual(route.drawn(), priorDraw, "기존 지도도 변경하지 않는다");
  assert.equal(JSON.stringify({ features, costs }), before);
  assert.deepEqual(scenario, { blockedUids:["direct"], openedUids:["alternative"] });
  assert.deepEqual(route.compare(from, to).vehicle.features.map(f => f.properties.seg_uid), ["direct"]);
  assert.deepEqual(route.compute(from, to).features.map(f => f.properties.seg_uid), ["direct"]);
});

test("명시한 빨간 구간만 발표용 통행 허용으로 열 수 있다", async () => {
  const route = await setup([
    line("red", [point(0), point(100)], 100, "blocked"),
  ], { red:{ passable:0, cost:null } });
  const from = { c:point(10), roadC:point(10) }, to = { c:point(80), roadC:point(80) };
  const closed = route.compare(from, to);
  assert.equal(closed.vehicle.code, "blocked_endpoint");
  assert.ok(Math.abs(closed.baseline.excludedMeters - 70) < 0.01, "제외 거리도 부분 간선만 더한다");
  const result = route.compare(from, to, { openedUids:["red"] });
  assert.equal(result.vehicle.ok, true);
  assert.ok(Math.abs(result.vehicle.meters - 70) < 0.01);
  assert.ok(Math.abs(result.vehicle.cost - 70) < 0.01);
  assert.deepEqual(result.vehicle.features[0].geometry.coordinates, [point(10), point(80)]);
  assert.equal(result.vehicle.verdicts.blocked, 1, "발표 가정은 원래 판정을 덮어쓰지 않는다");
  assert.equal(route.compare(from, to).vehicle.code, "blocked_endpoint");
});

test("비교에서도 원래 시설은 같고 막힌 골목의 차량 종점과 남은 구간은 구별한다", async () => {
  const route = await setup([
    line("main", [point(0), point(100)], 100),
    line("alley", [point(100), point(100, 100)], 100, "blocked"),
  ]);
  const from = { c:point(20, -5) }, to = { c:point(105, 80), name:"합성 시설" };
  const result = route.compare(from, to);
  assert.equal(result.baseline.ok, true);
  assert.equal(result.vehicle.ok, true);
  assert.ok(Math.abs(result.baseline.meters - 160) < 0.01);
  assert.ok(Math.abs(result.vehicle.meters - 80) < 0.01);
  assert.deepEqual(result.baseline.access[1].placeCoordinate, to.c);
  assert.deepEqual(result.vehicle.access[1].placeCoordinate, to.c);
  assert.deepEqual(result.baseline.access[1].roadCoordinate, point(100, 80));
  assert.deepEqual(result.vehicle.access[1].roadCoordinate, point(100));
  assert.equal(result.vehicle.access[1].selection, "entrance");
  assert.ok(Math.abs(result.vehicle.access[1].remainingRoadMeters - 80) < 0.01);
  assert.ok(Math.abs(result.vehicle.access[1].gapDistance - 5) < 0.01);
});

test("잘못된 발표 가정과 좌표는 빈 실패 결과로 반환하고 이전 비교 경로를 재사용하지 않는다", async () => {
  const route = await setup([line("a", [point(0), point(100)], 100)]);
  const from = { c:point(10) }, to = { c:point(90) };
  assert.equal(route.compare(from, to).vehicle.ok, true);
  for(const scenario of [
    { blockedUids:["missing"] }, { openedUids:["missing"] },
    { blockedUids:["a"], openedUids:["a"] }, { openedUids:"a" },
    { blockedUids:[null] }, "a",
  ]){
    const result = route.compare(from, to, scenario);
    for(const item of [result.baseline, result.vehicle]){
      assert.equal(item.ok, false);
      assert.equal(item.code, "invalid_scenario");
      assert.deepEqual(item.features, []);
      assert.equal(item.cost, null);
    }
  }
  const invalid = route.compare(null, to);
  assert.equal(invalid.baseline.code, "invalid_point");
  assert.equal(invalid.vehicle.code, "invalid_point");
  assert.equal(route.compare(from, to).vehicle.ok, true);
});

test("비교는 비용 미확인 도로도 거리로 계산하지만 차량 경로의 누락 비용을 채우지 않는다", async () => {
  const route = await setup([line("a", [point(0), point(100)], 100)], {});
  const result = route.compare({ c:point(10) }, { c:point(90) });
  assert.equal(result.baseline.ok, true);
  assert.ok(Math.abs(result.baseline.meters - 80) < 0.01);
  assert.equal(result.baseline.excludedMeters, 0);
  assert.equal(result.vehicle.code, "missing_cost");
});

test("폭 시험 정책은 차량 경로만 다시 계산하고 거리 비교 경로와 정본은 유지한다", async () => {
  const features = [
    line("direct", [point(0), point(100)], 100),
    line("detour", [point(0), point(50, 50), point(100)], Math.sqrt(20000)),
  ];
  features[0].properties.width_min_m = 3;
  features[1].properties.width_min_m = 4.5;
  const costs = { direct:{ passable:1, cost:100 }, detour:{ passable:1, cost:200 } };
  const before = JSON.stringify({ features, costs });
  const route = await setup(features, costs);
  const from = { c:point(0) }, to = { c:point(100) };
  const widthPolicy = width => (p, { meters }) => {
    const margin = p.width_min_m - width;
    return { denied:margin < 0, cost:meters,
      properties:{ demo_verdict:margin < 0 ? "blocked" : margin <= 0.3 ? "needs_cv" : "clear",
        demo_margin_m:margin, demo_required_width_m:width } };
  };
  const small = route.compare(from, to, null, { edgePolicy:widthPolicy(2.5) });
  const large = route.compare(from, to, null, { edgePolicy:widthPolicy(3.5) });
  assert.deepEqual(small.vehicle.features.map(f => f.properties.seg_uid), ["direct"]);
  assert.deepEqual(large.vehicle.features.map(f => f.properties.seg_uid), ["detour"]);
  assert.equal(small.vehicle.costMode, "vehicle-width-demo");
  assert.equal(large.vehicle.costFromLedger, false);
  assert.ok(Math.abs(large.vehicle.cost - Math.sqrt(20000)) < 0.01,
    "시험 비용은 기존 중형펌프차 비용을 상속하지 않는다");
  assert.deepEqual(small.baseline.features.map(f => f.geometry), large.baseline.features.map(f => f.geometry));
  assert.equal(small.baseline.meters, large.baseline.meters);
  assert.equal(small.baseline.costMode, "distance");
  assert.equal(small.baseline.excludedMeters, 0);
  assert.ok(Math.abs(large.baseline.excludedMeters - 100) < 0.01);
  assert.equal(large.baseline.features[0].properties.demo_verdict, "blocked");
  assert.equal(large.baseline.features[0].properties.verdict, "clear");
  assert.equal(JSON.stringify({ features, costs }), before);
  assert.deepEqual(route.compare(from, to).vehicle.features.map(f => f.properties.seg_uid), ["direct"]);
  assert.deepEqual(route.compute(from, to).features.map(f => f.properties.seg_uid), ["direct"]);
});

test("폭 시험 정책에 차단·허용 가정을 전달하며 허용 가정도 폭 부족을 덮지 않는다", async () => {
  const feature = line("alley", [point(0), point(100)], 100, "needs_cv");
  feature.properties.width_min_m = 2.4;
  const route = await setup([feature], { alley:{ passable:0, cost:null } });
  const from = { c:point(10), roadC:point(10) }, to = { c:point(80), roadC:point(80) };
  const scenario = { openedUids:["alley"] };
  const calls = [];
  const edgePolicy = (p, context) => {
    calls.push(context);
    return { denied:context.blocked || p.width_min_m < 3, cost:context.meters,
      properties:{ demo_verdict:"blocked", demo_reason:"width" } };
  };
  const result = route.compare(from, to, scenario, { edgePolicy });
  assert.deepEqual(calls, [{ meters:100, blocked:false, opened:true }]);
  assert.equal(result.vehicle.code, "blocked_endpoint");
  assert.equal(result.baseline.ok, true);
  assert.ok(Math.abs(result.baseline.excludedMeters - 70) < 0.01);
  assert.equal(result.evaluatedFeatures[0].properties.demo_reason, "width");
  assert.equal(route.compare(from, to, scenario).vehicle.ok, true,
    "기존 3인자의 명시적 발표 허용 동작은 보존한다");
  calls.length = 0;
  route.compare(from, to, { blockedUids:["alley"] }, { edgePolicy });
  assert.deepEqual(calls, [{ meters:100, blocked:true, opened:false }]);
});

test("두 비교 경로의 시험 속성은 같고 부분 길이와 원본 판정은 콜백이 덮지 못한다", async () => {
  const original = line("a", [point(0), point(100)], 100, "needs_cv");
  const before = JSON.stringify(original);
  const route = await setup([original]);
  const edgePolicy = (p, { meters }) => {
    p.width_min_m = 999;
    return { denied:false, cost:meters * 2,
      properties:{ demo_verdict:"clear", demo_margin_m:2,
        verdict:"clear", width_min_m:999, length_m:999, seg_uid:"wrong" } };
  };
  const result = route.compare({ c:point(10) }, { c:point(80) }, null, { edgePolicy });
  for(const item of [result.baseline, result.vehicle]){
    assert.equal(item.ok, true);
    const p = item.features[0].properties;
    assert.equal(p.seg_uid, "a");
    assert.equal(p.verdict, "needs_cv");
    assert.equal(p.width_min_m, 5);
    assert.ok(Math.abs(p.length_m - 70) < 0.01);
    assert.equal(p.demo_verdict, "clear");
    assert.equal(p.demo_margin_m, 2);
    assert.deepEqual(item.features[0].geometry.coordinates, [point(10), point(80)]);
  }
  assert.ok(Math.abs(result.vehicle.cost - 140) < 0.01);
  assert.ok(Math.abs(result.baseline.cost - 70) < 0.01);
  assert.equal(result.evaluatedFeatures[0].properties.length_m, 100);
  assert.equal(result.evaluatedFeatures[0].properties.demo_verdict, "clear");
  assert.equal(JSON.stringify(original), before);
  assert.deepEqual(route.compare({ c:point(10) }, { c:point(80) }).evaluatedFeatures, []);
});

test("폭 시험 정책의 누락·유효하지 않은 비용을 거리나 기존 비용으로 채우지 않는다", async () => {
  const route = await setup([line("a", [point(0), point(100)], 100)],
    { a:{ passable:1, cost:100 } });
  const from = { c:point(10) }, to = { c:point(80) };
  for(const cost of [null, undefined, 0, -1, Infinity, NaN, "100"]){
    const result = route.compare(from, to, null, {
      edgePolicy:() => ({ denied:false, cost, properties:{ demo_verdict:"unknown" } }),
    });
    assert.equal(result.baseline.ok, true);
    assert.equal(result.vehicle.code, "missing_cost");
    assert.match(result.vehicle.reason, /도로 폭 자료 미확인/);
    assert.deepEqual(result.vehicle.features, []);
    assert.equal(result.baseline.excludedMeters, 0,
      "비용 미확인을 통행 불가 거리로 집계하지 않는다");
  }
});

test("북쪽·남쪽 교차점 사이 부분 경로는 직선 176m와 연결된 가정 우회 252.1m다", async () => {
  // 실제 도로의 부분 경로 계산 검사용이다. 센터에서 출발하는 발표 프리셋과 구분한다.
  const features = JSON.parse(readFileSync(new URL("../web/data/segments.geojson", import.meta.url))).features;
  const costs = JSON.parse(readFileSync(new URL("../web/data/route_vehicle.json", import.meta.url)));
  const route = await setup(features, costs);
  const from = { c:[126.92638, 35.149056], roadC:[126.92638, 35.149056] };
  const to = { c:[126.926339, 35.147476], roadC:[126.926339, 35.147476] };
  const scenario = { blockedUids:["DM-193292-283547-YR44"],
    openedUids:["DM-193315-283468-1GLE", "DM-193322-283550-1GLE", "DM-193325-283628-1GLE"] };
  const before = route.compare(from, to);
  const result = route.compare(from, to, scenario);
  assert.equal(result.baseline.ok, true);
  assert.equal(result.vehicle.ok, true);
  assert.ok(Math.abs(before.vehicle.meters - 176) < 0.1);
  assert.ok(Math.abs(result.baseline.meters - 176) < 0.1);
  assert.ok(Math.abs(result.vehicle.meters - 252.1) < 0.1);
  assert.ok(result.baseline.features.some(f => scenario.blockedUids.includes(f.properties.seg_uid)));
  assert.ok(result.vehicle.features.every(f => !scenario.blockedUids.includes(f.properties.seg_uid)));
  for(const uid of scenario.openedUids)
    assert.ok(result.vehicle.features.some(f => f.properties.seg_uid === uid));
  assert.deepEqual(result.baseline.access.map(a => a.roadCoordinate),
    result.vehicle.access.map(a => a.roadCoordinate), "거리 비교의 도로 출발·도착이 같다");
  assert.equal(result.vehicle.accessUnverified, false, "동일한 도로 지점을 지정한 합성 시나리오다");
});

test("대인센터부터 쭈꾸미잡스 접근 도로까지 비교하며 실제 시설 위치와 접근 미확인 거리를 보존한다", async () => {
  const features = JSON.parse(readFileSync(new URL("../web/data/segments.geojson", import.meta.url))).features;
  const costs = JSON.parse(readFileSync(new URL("../web/data/route_vehicle.json", import.meta.url)));
  const route = await setup(features, costs);
  const from = { name:"대인119안전센터", c:[126.914765,35.154579] };
  const to = { name:"쭈꾸미잡스", c:[126.926254,35.147614], roadC:[126.926339,35.147476] };
  const places = structuredClone({ from, to });
  const sourceRoad = features.find(f => f.properties.seg_uid === "DM-192213-284293-5ICV");
  assert.ok(sourceRoad, "기존 제봉로222번길에서 센터 접근점을 찾는다");
  const co = sourceRoad.geometry.coordinates;
  const expectedAccess = co.slice(1).map((b, i) => {
    const a = co[i], dx = (b[0]-a[0])*mx, dy = (b[1]-a[1])*111320;
    const square = dx*dx+dy*dy;
    const t = square ? Math.max(0, Math.min(1,
      ((from.c[0]-a[0])*mx*dx+(from.c[1]-a[1])*111320*dy)/square)) : 0;
    const coordinate = [a[0]+t*(b[0]-a[0]), a[1]+t*(b[1]-a[1])];
    return { coordinate, distance:Math.hypot(
      (from.c[0]-coordinate[0])*mx, (from.c[1]-coordinate[1])*111320) };
  }).sort((a, b) => a.distance-b.distance)[0];
  // 기존 0.5m 끝점 정합 범위는 허용하되 먼 도로로 접근점을 옮기지 않는다.
  assert.ok(Math.abs(expectedAccess.distance-24.11) <= 0.5);
  const scenario = { blockedUids:["DM-193292-283547-YR44"],
    openedUids:["DM-193315-283468-1GLE", "DM-193322-283550-1GLE", "DM-193325-283628-1GLE"] };
  const result = route.compare(from, to, scenario);
  const { baseline, vehicle } = result;
  assert.equal(baseline.ok, true);
  assert.equal(vehicle.ok, true);
  // 전체 도로망의 접속이 복원되면 이 시설 경로는 시험 블록을 지나지
  // 않을 수 있다. 해당 블록 자체의 우회는 위의 국소 시나리오가 검증한다.
  assertRouteGeometry(baseline);
  assertRouteGeometry(vehicle);
  assert.ok(baseline.meters <= vehicle.meters+0.001, "제약 없는 거리 최단보다 차량 경로가 짧을 수 없다");
  assert.deepEqual({ from, to }, places, "시설 좌표나 직접 지정 도로를 계산기가 변경하지 않는다");
  assert.deepEqual(baseline.access.map(a => a.roadCoordinate), vehicle.access.map(a => a.roadCoordinate));
  for(const r of [baseline, vehicle]){
    assert.equal(r.accessUnverified, true);
    assert.deepEqual(r.access[0].placeCoordinate, from.c);
    assert.deepEqual(r.access[1].placeCoordinate, to.c);
    assert.deepEqual(r.access[1].roadCoordinate, to.roadC);
    assert.equal(r.access[0].selection, "nearest");
    assert.equal(r.access[1].selection, "manual");
    assert.equal(r.access[0].unverified, true);
    assert.equal(r.access[1].unverified, true);
    assert.equal(r.features[0].properties.seg_uid, sourceRoad.properties.seg_uid);
    assert.equal(r.access[0].roadName, "제봉로222번길");
    assert.deepEqual(r.access[0].roadCoordinate, expectedAccess.coordinate);
    assert.ok(Math.abs(r.access[0].distance-expectedAccess.distance) < 0.000001);
    assert.ok(Math.abs(r.access[1].distance - 17.2) < 0.1);
    assert.ok(Math.abs(r.features.reduce((sum, f) => sum + f.properties.length_m, 0) - r.meters) < 0.001,
      "센터·시설과 도로 사이 접근 거리는 차량 경로 길이에 합산하지 않는다");
    assert.deepEqual(r.features[0].geometry.coordinates[0], r.access[0].roadCoordinate);
    assert.deepEqual(r.features.at(-1).geometry.coordinates.at(-1), to.roadC);
  }
  const excluded = f => scenario.blockedUids.includes(f.properties.seg_uid) ||
    (!scenario.openedUids.includes(f.properties.seg_uid) &&
      (f.properties.verdict === "blocked" || costs[f.properties.seg_uid].passable === 0));
  assert.ok(Math.abs(baseline.excludedMeters - baseline.features.filter(excluded)
    .reduce((sum, f) => sum+f.properties.length_m, 0)) < 0.001);
  assert.ok(vehicle.features.every(f => !excluded(f)));
});
