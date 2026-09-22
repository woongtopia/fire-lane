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

async function setup(features, costs = null){
  let drawn = [];
  S.DATA = { segRaw:features };
  S.map = { addSource(){}, addLayer(){}, getLayer(){ return null; },
    getSource(){ return { setData(fc){ drawn = fc.features; } }; } };
  const module = await import(`../web/js/ui/route.js?case=${serial++}`);
  module.initRoute(costs);
  return { run:(a, b) => module.computeRoute({ c:a }, { c:b }), drawn:() => drawn,
    init:module.initRoute };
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

test("도로 밖의 지점에서 검증 없는 진입 연결을 만들지 않는다", async () => {
  const route = await setup([line("a", [point(0), point(100)], 100)],
    { a:{ passable:1, cost:100 } });
  const result = route.run(point(10, 10), point(90));
  assert.equal(result.ok, false);
  assert.match(result.reason, /도달.*미확인|도달.*확인/);
  assert.deepEqual(route.drawn(), []);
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
  assert.equal(route.run(point(10), point(180)).ok, false);
});
