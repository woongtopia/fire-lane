import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

// 합성 도로의 선택 정책을 실제 모듈로 확인한다. 마지막 사례만 발행 자료 재현이다.
globalThis.CONFIG = vm.runInNewContext(
  readFileSync(new URL("../web/config.js", import.meta.url), "utf8") + "\nCONFIG;");
const { S } = await import("../web/js/state.js");
let serial = 0;
const lat = 35.151, lng = 126.92;
const mx = 111320 * Math.cos(lat * Math.PI / 180);
const point = (x, y = 0) => [lng + x / mx, lat + y / 111320];
const line = (id, coords, length, verdict = "clear") => ({
  type:"Feature", geometry:{ type:"LineString", coordinates:coords },
  properties:{ seg_uid:id, road_name:id, length_m:length, verdict, width_min_m:5 },
});
const ids = result => result.features.map(f => f.properties.seg_uid);
const close = (actual, expected) => assert.ok(Math.abs(actual-expected) < 0.001, `${actual} ~= ${expected}`);

async function setup(features, costs = null){
  const sources = new Map(), paint = new Map(), layers = new Map();
  S.DATA = { segRaw:features };
  S.map = { addSource(){}, getLayer(){ return null; },
    addLayer(layer){
      layers.set(layer.id, layer);
      for(const [key, value] of Object.entries(layer.paint || {})) paint.set(`${layer.id}:${key}`, value);
    },
    setPaintProperty(id, key, value){ paint.set(`${id}:${key}`, value); },
    getSource(id){ return { setData(fc){ sources.set(id, fc.features); } }; } };
  const module = await import(`../web/js/ui/route.js?choices-case=${serial++}`);
  module.initRoute(costs);
  return { ...module, choices:(a, b) => module.computeRouteChoices({ c:a }, { c:b }),
    drawn:(id = "od-route") => sources.get(id) || [],
    layerFeatures:id => sources.get(layers.get(id)?.source) || [],
    paint:(id, key) => paint.get(`${id}:${key}`) };
}

test("빠른 후보는 허용 도로의 거리 최단이고 안전 후보는 초록 우회로다", async () => {
  const features = [line("yellow", [point(0), point(100)], 100, "needs_cv"),
    line("green", [point(0), point(50, 50), point(100)], 150)];
  const costs = { yellow:{ passable:1, cost:1000 }, green:{ passable:1, cost:1 } };
  const before = JSON.stringify({ features, costs });
  const route = await setup(features, costs);
  const legacy = route.computeRoute({ c:point(0) }, { c:point(100) });
  const { fast, safe, sameRoute } = route.choices(point(0), point(100));
  assert.deepEqual(ids(legacy), ["green"], "기존 발행비용 경로는 유지한다");
  assert.deepEqual(ids(fast), ["yellow"]);
  assert.deepEqual(ids(safe), ["green"]);
  assert.equal(sameRoute, false);
  assert.equal(fast.policy, "fast");
  assert.equal(safe.policy, "safe");
  assert.equal(fast.costMode, "distance-fast");
  assert.equal(safe.costMode, "green-first");
  assert.equal(fast.costFromLedger, false);
  assert.equal(fast.eligibilityFromLedger, true);
  close(fast.cost, 100);
  close(safe.cost, 0);
  assert.deepEqual(fast.verdictMeters, { clear:0, needs_cv:100, unknown:0, blocked:0 });
  close(safe.verdictMeters.clear, 150);
  assert.equal(JSON.stringify({ features, costs }), before);
  assert.deepEqual(route.drawn(), legacy.features, "후보 계산 자체는 지도를 바꾸지 않는다");
  assert.deepEqual(route.computeRoute({ c:point(0) }, { c:point(100) }), legacy);
});

test("두 후보 모두 원자료 빨강과 발행 passable=0을 제외한다", async () => {
  const route = await setup([
    line("red", [point(0), point(100)], 1, "blocked"),
    line("denied", [point(0), point(50, 10), point(100)], 2),
    line("allowed", [point(0), point(50, 30), point(100)], 120, "needs_cv"),
  ], { red:{ passable:1, cost:1 }, denied:{ passable:0, cost:1 }, allowed:{ passable:1, cost:120 } });
  const choices = route.choices(point(0), point(100));
  for(const result of [choices.fast, choices.safe]){
    assert.equal(result.ok, true);
    assert.deepEqual(ids(result), ["allowed"]);
    assert.equal(result.verdictMeters.blocked, 0);
  }
  assert.equal(choices.sameRoute, true);
});

test("안전 후보는 초록 비율이나 임의 배율 대신 비초록 총거리를 먼저 줄인다", async () => {
  const route = await setup([
    line("short-yellow", [point(0), point(100)], 2, "needs_cv"),
    line("long-green", [point(0), point(50, 20)], 1e9),
    line("one-yellow", [point(50, 20), point(100)], 1, "needs_cv"),
  ]);
  const { fast, safe } = route.choices(point(0), point(100));
  assert.deepEqual(ids(fast), ["short-yellow"]);
  assert.deepEqual(ids(safe), ["long-green", "one-yellow"]);
  close(safe.nonClearMeters, 1);
  close(safe.meters, 1e9+1);
});

test("안전 후보의 비초록 거리가 같으면 전체 거리가 짧은 길을 고른다", async () => {
  const route = await setup([
    line("long-green", [point(0), point(50, 20)], 300),
    line("same-yellow", [point(50, 20), point(100)], 10, "needs_cv"),
    line("short-yellow", [point(0), point(100)], 10, "needs_cv"),
  ]);
  assert.deepEqual(ids(route.choices(point(0), point(100)).safe), ["short-yellow"]);
});

test("부분 거리 계산의 미세 오차는 비초록 동률의 전체 거리 비교를 깨지 않는다", async () => {
  const route = await setup([
    line("yellow-a", [point(0), point(25, 20)], 5, "needs_cv"),
    line("green-a", [point(25, 20), point(100)], 100),
    line("yellow-b", [point(0), point(25, -20)], 5+1e-12, "needs_cv"),
    line("green-b", [point(25, -20), point(100)], 10),
  ]);
  assert.deepEqual(ids(route.choices(point(0), point(100)).safe), ["yellow-b", "green-b"]);
});

test("초록 순환을 추가해 비율을 부풀리거나 같은 노드를 반복하지 않는다", async () => {
  const route = await setup([
    line("green-loop", [point(0), point(0, 30), point(-30, 30), point(0)], 100),
    line("yellow", [point(0), point(100)], 100, "needs_cv"),
  ]);
  const { safe } = route.choices(point(0), point(100));
  assert.deepEqual(ids(safe), ["yellow"]);
  close(safe.meters, 100);
});

test("회색·누락·알 수 없는 판정은 초록으로 처리하지 않는다", async () => {
  for(const verdict of ["unknown", null, "other", "__proto__"]){
    const route = await setup([
      line("unverified", [point(0), point(100)], 100, verdict),
      line("green", [point(0), point(50, 50), point(100)], 150),
    ]);
    const { fast, safe } = route.choices(point(0), point(100));
    assert.deepEqual(ids(fast), ["unverified"]);
    close(fast.verdictMeters.unknown, 100);
    close(fast.nonClearMeters, 100);
    assert.deepEqual(ids(safe), ["green"]);
  }
});

test("노랑·회색밖에 없는 연결도 허용 자료가 있으면 후보로 남긴다", async () => {
  const route = await setup([
    line("yellow", [point(0), point(50)], 50, "needs_cv"),
    line("gray", [point(50), point(100)], 50, "unknown"),
  ], { yellow:{ passable:1, cost:150 }, gray:{ passable:1, cost:150 } });
  const { fast, safe, sameRoute } = route.choices(point(10), point(90));
  assert.equal(sameRoute, true);
  for(const result of [fast, safe]){
    assert.equal(result.ok, true);
    close(result.verdictMeters.needs_cv, 40);
    close(result.verdictMeters.unknown, 40);
    close(result.nonClearMeters, 80);
  }
});

test("노랑 도로의 부분 구간을 왕복 끝점 우회와 비교하고 중복 조각 길이를 합산한다", async () => {
  const route = await setup([
    line("yellow", [point(0), point(100)], 100, "needs_cv"),
    line("green", [point(0), point(50, 50), point(100)], 150),
  ]);
  const { fast, safe, sameRoute } = route.choices(point(20), point(80));
  assert.deepEqual(ids(fast), ["yellow"]);
  assert.deepEqual(ids(safe), ["yellow", "green", "yellow"]);
  assert.equal(sameRoute, false);
  close(fast.meters, 60);
  close(safe.meters, 190);
  close(safe.nonClearMeters, 40);
  close(safe.verdictMeters.clear, 150);
  assert.equal(safe.segCount, 2);
  assert.deepEqual(safe.features[0].geometry.coordinates, [point(20), point(0)]);
  assert.deepEqual(safe.features.at(-1).geometry.coordinates, [point(100), point(80)]);
  const before = JSON.stringify(safe);
  route.showRoute(safe);
  const verdictFeatures = route.layerFeatures("od-route-verdict");
  assert.deepEqual(verdictFeatures.map(f => f.properties.verdict), ["needs_cv", "clear", "needs_cv"],
    "판정색을 합치거나 경로 정책색으로 덮지 않는다");
  close(verdictFeatures[0].properties.length_m, 20);
  close(verdictFeatures.at(-1).properties.length_m, 20);
  assert.deepEqual(verdictFeatures[0].geometry.coordinates, [point(20), point(0)]);
  assert.deepEqual(verdictFeatures.at(-1).geometry.coordinates, [point(100), point(80)]);
  assert.equal(JSON.stringify(safe), before, "판정 강조 표시가 계산 결과를 바꾸지 않는다");
});

test("같은 부분 경로와 같은 좌표의 0m 경로는 두 정책에 동일함을 알린다", async () => {
  const route = await setup([line("bent", [point(0), point(50), point(50, 50)], 100)]);
  const same = route.choices(point(50, 20), point(30));
  assert.equal(same.sameRoute, true);
  close(same.fast.meters, 40);
  assert.deepEqual(same.fast.features, same.safe.features);
  const zero = route.choices(point(30), point(30));
  assert.equal(zero.sameRoute, true);
  assert.equal(zero.fast.meters, 0);
  assert.equal(zero.safe.nonClearMeters, 0);
  assert.deepEqual(zero.fast.features, []);
});

test("두 후보는 빠른 경로로 고른 같은 골목 입구를 공유한다", async () => {
  const start = point(50, -100), left = point(0), right = point(100);
  const route = await setup([
    line("yellow-left", [start, left], 100, "needs_cv"),
    line("green-right", [start, right], 200),
    line("connector", [left, point(50, 30), right], 300),
    line("blocked-alley", [left, right], 100, "blocked"),
  ]);
  const { fast, safe } = route.choices(start, point(50));
  assert.deepEqual(ids(fast), ["yellow-left"]);
  assert.deepEqual(ids(safe), ["green-right", "connector"]);
  assert.deepEqual(fast.access, safe.access);
  assert.deepEqual(fast.access[1].roadCoordinate, left);
  assert.equal(safe.access[1].selection, "entrance");
  assert.equal(fast.endpointPolicy, "shared-fast");
  close(safe.access[1].remainingRoadMeters, 50);
  close(fast.meters, 100);
  close(safe.meters, 500);
});

test("일부 발행 비용이나 통행 허용이 누락되면 두 후보에 거리 비용으로 섞지 않는다", async () => {
  for(const missing of [undefined, { passable:1 }, { cost:100 }, { passable:1, cost:0 }, { passable:1, cost:NaN }]){
    const route = await setup([
      line("a", [point(0), point(50)], 50),
      line("missing", [point(50), point(100)], 50),
    ], { a:{ passable:1, cost:50 }, ...(missing === undefined ? {} : { missing }) });
    const { fast, safe } = route.choices(point(10), point(90));
    for(const result of [fast, safe]){
      assert.equal(result.ok, false);
      assert.equal(result.code, "missing_cost");
      assert.equal(result.nonClearMeters, null);
    }
  }
});

test("비용 파일 전체가 없을 때의 기존 거리 모드는 제약 자료 미확인으로 구분한다", async () => {
  const route = await setup([line("a", [point(0), point(100)], 100)]);
  const choices = route.choices(point(10), point(90));
  assert.equal(choices.fast.ok, true);
  assert.equal(choices.fast.eligibilityFromLedger, false);
  assert.equal(choices.safe.eligibilityFromLedger, false);
});

test("단절·형상 오류·차단 도로 직접 지정은 두 후보에서 같은 실패 사유다", async () => {
  const route = await setup([
    line("a", [point(0), point(100)], 100),
    line("b", [point(0, 10), point(100, 10)], 100),
    line("blocked", [point(100), point(100, 10)], 10, "blocked"),
  ]);
  for(const result of Object.values(route.choices(point(10), point(90, 10))).filter(r => typeof r === "object"))
    assert.equal(result.code, "disconnected");
  const manual = route.computeRouteChoices({ c:point(10) }, { c:point(100, 5), roadC:point(100, 5) });
  assert.equal(manual.fast.code, "blocked_endpoint");
  assert.equal(manual.safe.code, "blocked_endpoint");
  const malformed = await setup([{ ...line("invalid", [point(0), point(100)], 100),
    geometry:{ type:"MultiLineString", coordinates:[[point(0), point(100)]] } }]);
  assert.equal(malformed.choices(point(10), point(90)).fast.code, "invalid_graph");
  assert.equal(malformed.choices(point(10), point(90)).safe.code, "invalid_graph");
});

test("선택한 후보만 표시하고 실패 또는 입력 해제 시 이전 안내선을 모두 정리한다", async () => {
  const route = await setup([
    line("yellow", [point(0), point(100)], 100, "needs_cv"),
    line("green", [point(0), point(50, 50), point(100)], 150),
  ]);
  const choices = route.choices(point(0, -5), point(100, -5));
  assert.deepEqual(route.drawn(), []);
  route.showRoute(choices.fast);
  assert.deepEqual(route.drawn(), choices.fast.features);
  assert.deepEqual(route.layerFeatures("od-route-verdict"), choices.fast.features);
  assert.deepEqual(route.layerFeatures("od-route-verdict").map(f => f.properties.verdict), ["needs_cv"]);
  assert.equal(route.paint("od-route-l", "line-color"), "#0788f5", "빠른 후보의 경로는 파란색으로 채운다");
  assert.deepEqual(route.drawn("od-route-arrows")[0].geometry.coordinates, [point(0), point(100)]);
  assert.equal(route.drawn("od-access").length, 2);
  route.showRoute(choices.safe);
  assert.deepEqual(route.drawn(), choices.safe.features);
  assert.deepEqual(route.layerFeatures("od-route-verdict"), choices.safe.features);
  assert.deepEqual(route.layerFeatures("od-route-verdict").map(f => f.properties.verdict), ["clear"]);
  assert.deepEqual(route.drawn("od-route-arrows")[0].geometry.coordinates, [point(0), point(50, 50), point(100)]);
  assert.equal(route.paint("od-route-l", "line-color"), "#0788f5", "안전 후보도 같은 파란 채움을 유지한다");
  assert.equal(route.paint("od-route-casing", "line-color"), "#ffffff");
  route.computeRoute({ c:point(0, -5) }, { c:point(100, -5) });
  assert.equal(route.paint("od-route-l", "line-color"), "#0788f5", "기존 단일 경로도 같은 파란 채움을 유지한다");
  assert.equal(route.paint("od-route-casing", "line-opacity"), 1);
  route.showRoute(choices.safe);
  const invalid = route.computeRouteChoices({ c:[NaN, lat] }, { c:point(90) });
  assert.equal(invalid.fast.code, "invalid_point");
  assert.deepEqual(route.drawn(), choices.safe.features, "실패 후보 계산도 직접 지도 변경은 하지 않는다");
  for(const empty of [invalid.fast, null]){
    route.showRoute(choices.fast);
    route.showRoute(empty);
    for(const id of ["od-route", "od-route-arrows", "od-access", "od-road-points"]) assert.deepEqual(route.drawn(id), []);
    assert.deepEqual(route.layerFeatures("od-route-verdict"), [], "입력 해제·실패 후 이전 경로의 판정색을 남기지 않는다");
  }
  assert.deepEqual(route.computeRouteChoices(null, { c:point(90) }), { fast:null, safe:null, sameRoute:false });
});

test("화살표는 맞닿는 부분 간선의 출발→도착 순서를 보존하고 역방향도 따라간다", async () => {
  const route = await setup([
    line("a", [point(0), point(50)], 50),
    line("b", [point(50), point(50, 50)], 50),
  ]);
  for(const [from, to, expected] of [
    [point(10), point(50, 30), [point(10), point(50), point(50, 30)]],
    [point(50, 30), point(10), [point(50, 30), point(50), point(10)]],
  ]){
    const result = route.choices(from, to).safe;
    const before = JSON.stringify(result);
    route.showRoute(result);
    assert.equal(route.drawn("od-route-arrows").length, 1, "간선별 화살표용 선을 하나로 연결한다");
    assert.deepEqual(route.drawn("od-route-arrows")[0].geometry.coordinates, expected);
    assert.equal(JSON.stringify(result), before, "안내선 병합이 경로 조각 원본을 바꾸지 않는다");
  }
});

test("도로 끝점이 접합 허용거리 안이어도 형상 틈을 화살표용 선으로 잇지 않는다", async () => {
  const route = await setup([
    line("a", [point(0), point(50)], 50),
    line("b", [point(50.4), point(100)], 49.6),
  ]);
  const result = route.choices(point(10), point(90)).fast;
  assert.equal(result.ok, true, "기존 0.5m 그래프 접합은 유지한다");
  route.showRoute(result);
  const arrows = route.drawn("od-route-arrows");
  assert.equal(arrows.length, 2);
  assert.deepEqual(arrows[0].geometry.coordinates, [point(10), point(50)]);
  assert.deepEqual(arrows[1].geometry.coordinates, [point(50.4), point(90)]);
  route.clearRoute();
  assert.deepEqual(route.drawn("od-route-arrows"), []);
});

test("발행 제약과 원자료 교체 뒤 두 후보도 새 그래프를 사용한다", async () => {
  const route = await setup([line("a", [point(0), point(100)], 100)], { a:{ passable:1, cost:100 } });
  assert.equal(route.choices(point(10), point(90)).fast.ok, true);
  route.initRoute({ a:{ passable:0, cost:100 } });
  assert.equal(route.choices(point(10), point(90)).safe.ok, false);
  S.DATA = { segRaw:[line("b", [point(0, 20), point(100, 20)], 100)] };
  route.initRoute({ b:{ passable:1, cost:100 } });
  assert.deepEqual(ids(route.choices(point(10, 20), point(90, 20)).safe), ["b"]);
  S.DATA = { segRaw:[line("c", [point(0, 40), point(100, 40)], 100)] };
  assert.equal(route.choices(point(10, 40), point(90, 40)).fast.code, "missing_cost");
});

test("실제 지산119→소뇨는 같은 입구까지 빨강 제외·거리 및 비초록 기준을 지킨다", async () => {
  const features = JSON.parse(readFileSync(new URL("../web/data/segments.geojson", import.meta.url))).features;
  const costs = JSON.parse(readFileSync(new URL("../web/data/route_vehicle.json", import.meta.url)));
  const route = await setup(features, costs);
  const from = { c:[126.938531, 35.149963] }, to = { c:[126.924136, 35.148388] };
  const legacy = route.computeRoute(from, to);
  const comparison = route.computeRouteComparison(from, to);
  const { fast, safe } = route.computeRouteChoices(from, to);
  assert.equal(fast.ok, true);
  assert.equal(safe.ok, true);
  assert.deepEqual(fast.access, safe.access);
  assert.equal(safe.access[1].selection, "entrance");
  assert.ok(fast.meters <= safe.meters+0.001);
  assert.ok(safe.nonClearMeters <= fast.nonClearMeters+0.001);
  for(const result of [fast, safe]) assert.ok(result.features.every(f =>
    f.properties.verdict !== "blocked" && costs[f.properties.seg_uid].passable === 1));
  assert.deepEqual(route.computeRoute(from, to), legacy);
  assert.deepEqual(route.computeRouteComparison(from, to), comparison);
});
