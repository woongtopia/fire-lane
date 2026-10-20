import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { sharedVertexCuts } from "../web/js/route-junctions.js";

globalThis.CONFIG = vm.runInNewContext(
  readFileSync(new URL("../web/config.js", import.meta.url), "utf8") + "\nCONFIG;");
const { S } = await import("../web/js/state.js");
let serial = 0;
const lat = 35.151, lng = 126.92, mx = 111320 * Math.cos(lat * Math.PI/180);
const point = (x, y = 0) => [lng+x/mx, lat+y/111320];
const line = (id, co, length, verdict = "clear") => ({
  type:"Feature", geometry:{ type:"LineString", coordinates:co },
  properties:{ seg_uid:id, length_m:length, verdict, width_min_m:5 },
});
const place = c => ({ c, roadC:c });
const near = (actual, expected) => assert.ok(Math.abs(actual-expected) < 0.0001, `${actual} != ${expected}`);

async function setup(features, costs){
  S.DATA = { segRaw:features };
  S.map = { addSource(){}, addLayer(){}, getLayer(){ return null; },
    getSource(){ return { setData(){} }; } };
  const route = await import(`../web/js/ui/route.js?junction-case=${serial++}`);
  route.initRoute(costs);
  return route;
}

test("다른 feature의 내부 정점·끝점만 공유로 세며 같은 feature 반복은 세지 않는다", () => {
  const features = [
    line("main", [point(0), point(25), point(50), point(75), point(100)], 100),
    line("south", [point(25), point(25, 50)], 50),
    line("middle", [point(50, -50), point(50), point(50, 50)], 100),
    line("north", [point(75, -50), point(75)], 50),
    line("self", [point(200), point(200, 50), point(200), point(250)], 150),
  ];
  const before = structuredClone(features);
  assert.deepEqual(sharedVertexCuts(features), [[0, 1, 2, 3, 4], [0, 1], [0, 1, 2], [0, 1], [0, 3]]);
  assert.deepEqual(features, before);
});

test("공유 정점 분할 뒤에도 전체·부분 경로의 정본 거리/비용/UID/판정을 보존한다", async () => {
  const features = [
    line("main", [point(0), point(40), point(40, 60)], 200, "needs_cv"),
    line("branch", [point(40), point(90)], 50),
  ];
  const before = structuredClone(features);
  const route = await setup(features, { main:{ passable:1, cost:500 }, branch:{ passable:1, cost:150 } });
  for(const [start, end] of [[point(0), point(40, 60)], [point(40, 60), point(0)]]){
    const result = route.computeRoute(place(start), place(end));
    assert.equal(result.ok, true);
    near(result.meters, 200); near(result.cost, 500);
    assert.equal(result.segCount, 1);
    assert.ok(result.features.every(f => f.properties.seg_uid === "main" && f.properties.verdict === "needs_cv"));
  }
  const partial = route.computeRoute(place(point(10)), place(point(40, 20)));
  near(partial.meters, 100); near(partial.cost, 250);
  const turn = route.computeRoute(place(point(70)), place(point(40, 30)));
  near(turn.meters, 90); near(turn.cost, 240);
  assert.equal(turn.segCount, 2);
  assert.deepEqual(features, before);
});

test("양쪽 내부 정점이 정확히 같은 교차점은 모든 방향으로 접속한다", async () => {
  const route = await setup([
    line("horizontal", [point(0), point(50), point(100)], 100),
    line("vertical", [point(50, -50), point(50), point(50, 50)], 100),
  ], { horizontal:{ passable:1, cost:200 }, vertical:{ passable:1, cost:300 } });
  for(const [a, b] of [[point(25), point(50, 25)], [point(50, 25), point(25)],
    [point(75), point(50, -25)], [point(50, -25), point(75)]]){
    const result = route.computeRoute(place(a), place(b));
    assert.equal(result.ok, true); near(result.meters, 50); near(result.cost, 125);
  }
});

test("정점 없는 XY 교차와 근접한 내부 정점은 새 접속으로 만들지 않는다", async () => {
  for(const vertical of [
    [point(50, -50), point(50, 50)],
    [point(50, -50), point(50, 0.1), point(50, 50)],
  ]){
    const features = [
      line("horizontal", [point(0), point(50), point(100)], 100),
      line("vertical", vertical, 100),
    ];
    assert.deepEqual(sharedVertexCuts(features), [[0, 2], [0, vertical.length-1]]);
    const route = await setup(features, { horizontal:{ passable:1, cost:100 }, vertical:{ passable:1, cost:100 } });
    const result = route.computeRoute(place(point(25)), place(point(50, 25)));
    assert.equal(result.ok, false); assert.equal(result.code, "disconnected");
  }
});

test("공유 정점의 중복 좌표는 0 길이 간선이나 비용 손실을 만들지 않는다", async () => {
  const route = await setup([
    line("main", [point(0), point(50), point(50), point(100)], 100),
    line("branch", [point(50), point(50, 50)], 50),
  ], { main:{ passable:1, cost:200 }, branch:{ passable:1, cost:150 } });
  const result = route.computeRoute(place(point(0)), place(point(100)));
  assert.equal(result.ok, true); near(result.meters, 100); near(result.cost, 200);
  assert.ok(result.features.every(f => f.properties.length_m > 0));
  assert.equal(result.segCount, 1);
});

test("분할된 차단 도로의 수동 지정과 자동 입구 탐색은 원래 통행 제약을 유지한다", async () => {
  const route = await setup([
    line("main", [point(0), point(50), point(100)], 100, "blocked"),
    line("branch", [point(50), point(50, 50)], 50),
  ], { main:{ passable:0, cost:100 }, branch:{ passable:1, cost:50 } });
  const manual = route.computeRoute(place(point(20)), place(point(50, 20)));
  assert.equal(manual.code, "blocked_endpoint");
  const comparison = route.computeRouteComparison(place(point(20)), place(point(50, 20)));
  assert.equal(comparison.vehicle.code, "blocked_endpoint");
  near(comparison.baseline.meters, 50);
  const automatic = route.computeRoute({ c:point(20) }, place(point(50, 20)));
  assert.equal(automatic.ok, true); near(automatic.meters, 20);
  assert.ok(automatic.features.every(f => f.properties.seg_uid === "branch"));
  assert.deepEqual(automatic.access[0].roadCoordinate, point(50));
});

test("차량 시험 정책은 분할 전 feature당 한 번 평가하고 정본 전체 거리를 받는다", async () => {
  const features = [
    line("main", [point(0), point(50), point(100)], 200),
    line("branch", [point(50), point(50, 50)], 50),
  ];
  const before = structuredClone(features), calls = [];
  const route = await setup(features, { main:{ passable:1, cost:200 }, branch:{ passable:1, cost:50 } });
  const result = route.computeRouteComparison(place(point(0)), place(point(100)), null, {
    edgePolicy(properties, context){
      calls.push([properties.seg_uid, context.meters]);
      return { denied:false, cost:context.meters*3, properties:{ demo_check:true, length_m:999 } };
    },
  });
  assert.deepEqual(calls, [["main", 200], ["branch", 50]]);
  near(result.vehicle.meters, 200); near(result.vehicle.cost, 600);
  near(result.baseline.meters, 200);
  assert.equal(result.evaluatedFeatures[0].properties.length_m, 200);
  assert.ok(result.vehicle.features.every(f => f.properties.demo_check));
  assert.deepEqual(features, before);
});
