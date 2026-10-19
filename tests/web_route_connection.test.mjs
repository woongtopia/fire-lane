import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { sharedVertexCuts } from "../web/js/route-junctions.js";

// 실제 발행 자료와 실제 경로 모듈을 사용한다. 지도 렌더러만 대체한다.
globalThis.CONFIG = vm.runInNewContext(
  readFileSync(new URL("../web/config.js", import.meta.url), "utf8") + "\nCONFIG;");
const { S } = await import("../web/js/state.js");
const read = name => JSON.parse(readFileSync(new URL(`../web/data/${name}`, import.meta.url), "utf8"));
const features = read("segments.geojson").features;
const costs = read("route_vehicle.json");
const schema = read("segments.schema.json");
const stations = read("stations.geojson").features.filter(f => f.properties.kind === "center");
let serial = 0;

// 검수한 연결길 내부의 서로 떨어진 세 점. 실행마다 달라질 수 있는 seg_id를 쓰지 않는다.
// 남·북 본선 위의 출발/도착점은 연결길 끝점 밖이므로 본선 접속도 함께 검증한다.
const PROBES = [
  [126.92256286529755, 35.15301712380731],
  [126.9225814897584, 35.153167482622216],
  [126.92260536615498, 35.1533347903601],
];
const SOUTH = [126.922505, 35.152872];
const NORTH = [126.9228, 35.1533356];
const MIDDLE = PROBES[1];
const MPD_LAT = 111320;
const MPD_LNG = MPD_LAT * Math.cos(35.153 * Math.PI / 180);
const GEOMETRY_TOL_M = 0.5; // 좌표 발행/접합 대조용이며 실제 통행 폭이나 현장 정확도가 아니다.
const distance = (a, b) => Math.hypot((a[0]-b[0])*MPD_LNG, (a[1]-b[1])*MPD_LAT);

function distanceToFeature(point, feature){
  const coordinates = feature.geometry.coordinates;
  let nearest = Infinity;
  for(let i = 1; i < coordinates.length; i++){
    const a = coordinates[i-1], b = coordinates[i];
    const dx = (b[0]-a[0])*MPD_LNG, dy = (b[1]-a[1])*MPD_LAT;
    const square = dx*dx+dy*dy;
    const t = square ? Math.max(0, Math.min(1,
      ((point[0]-a[0])*MPD_LNG*dx+(point[1]-a[1])*MPD_LAT*dy)/square)) : 0;
    nearest = Math.min(nearest, distance(point, [a[0]+t*(b[0]-a[0]), a[1]+t*(b[1]-a[1])]));
  }
  return nearest;
}

function connectionIds(probes = PROBES){
  const ids = new Set();
  for(const point of probes){
    const matches = features.filter(f => distanceToFeature(point, f) <= GEOMETRY_TOL_M);
    assert.equal(matches.length, 1, `연결길 내부 ${point}에 발행 도로가 정확히 하나 있어야 한다`);
    ids.add(matches[0].properties.seg_uid);
  }
  return ids;
}

const onRoad = c => ({ c, roadC:c });

async function setup(){
  S.DATA = { segRaw:features };
  S.map = { addSource(){}, addLayer(){}, getLayer(){ return null; },
    getSource(){ return { setData(){} }; } };
  const route = await import(`../web/js/ui/route.js?connection-case=${serial++}`);
  route.initRoute(costs);
  return route;
}

function assertConnected(result, label, ids, probes){
  assert.equal(result?.ok, true, `${label}: ${result?.reason || result?.code || "경로 없음"}`);
  assert.ok(result.features.some(f => ids.has(f.properties.seg_uid)), `${label}: 새 연결길을 실제 사용해야 한다`);
  for(const point of probes)
    assert.ok(result.features.some(f => distanceToFeature(point, f) <= GEOMETRY_TOL_M),
      `${label}: 연결길 내부 ${point}를 지나야 한다`);
  assert.ok(Number.isFinite(result.meters) && result.meters > 0, `${label}: 유효한 실제 거리`);
  assert.ok(Math.abs(result.features.reduce((sum, f) => sum+f.properties.length_m, 0)-result.meters) < 0.001,
    `${label}: 표시 거리는 경로 조각의 실제 길이 합이어야 한다`);
}

test("동명파크맨션 연결길의 승인 계보·실제 선형·차량 비용이 함께 발행된다", () => {
  assert.ok(schema.centerline_additions?.some(
    record => record.addition_id === "dongmyeong-park-northwest-connection"), "신규 연결길 발행 계보가 없다");
  for(const id of connectionIds()){
    assert.equal(costs[id]?.passable, 1, `${id}: 발행 차량 경로에서 사용할 수 있어야 한다`);
    assert.ok(Number.isFinite(costs[id].cost) && costs[id].cost > 0, `${id}: 비용이 있어야 한다`);
  }
});

test("새 연결길의 남·중간·북 세 공유 정점이 복원되고 중간 차단길은 차량에 열리지 않는다", async () => {
  const ids = connectionIds(), cuts = sharedVertexCuts(features);
  for(const coordinate of [[126.922557,35.152937], [126.922558,35.152957], [126.922611,35.153376]]){
    const junctions = features.flatMap((f, fi) => f.geometry.coordinates.flatMap((c, ci) =>
      c[0] === coordinate[0] && c[1] === coordinate[1] ? [{ fi, ci, uid:f.properties.seg_uid }] : []));
    assert.ok(junctions.some(j => ids.has(j.uid)));
    assert.ok(junctions.some(j => !ids.has(j.uid)), "기존 도로의 정확히 같은 원본 정점이어야 한다");
    assert.ok(junctions.every(j => cuts[j.fi].includes(j.ci)), "공유 정점을 경로 간선 끝점으로 보존해야 한다");
  }
  const route = await setup(), from = onRoad([126.922395,35.152925]), to = onRoad(MIDDLE);
  const comparison = route.computeRouteComparison(from, to);
  assertConnected(comparison.baseline, "중간 접속 거리 비교", ids, [MIDDLE]);
  assert.equal(comparison.vehicle.ok, false);
  assert.equal(comparison.vehicle.code, "blocked_endpoint", "중간 접속 복원이 원래 차량 차단을 해제하지 않는다");
});

test("기존 남·북 본선 사이의 양방향 경로가 새 연결길 전체를 통과한다", async () => {
  const ids = connectionIds(), route = await setup();
  for(const [start, end] of [[SOUTH, NORTH], [NORTH, SOUTH]]){
    const from = onRoad(start), to = onRoad(end);
    const choices = route.computeRouteChoices(from, to);
    const comparison = route.computeRouteComparison(from, to);
    for(const [label, result] of Object.entries({fast:choices.fast, baseline:comparison.baseline, vehicle:comparison.vehicle})){
      assertConnected(result, label, ids, PROBES);
      assert.ok(result.features.some(f => !ids.has(f.properties.seg_uid)), `${label}: 기존 본선도 지나야 한다`);
      assert.ok(distance(result.access[0].roadCoordinate, start) <= GEOMETRY_TOL_M);
      assert.ok(distance(result.access[1].roadCoordinate, end) <= GEOMETRY_TOL_M);
      assert.ok(result.access.every(a => a.selection === "manual"), `${label}: 다른 입구로 이동하지 않는다`);
    }
  }
});

test("발행된 두 119안전센터에서 새 연결길 중간 도로점까지 접근한다", async () => {
  const ids = connectionIds(), route = await setup();
  assert.equal(stations.length, 2, "실제 발행된 지산·대인119안전센터를 모두 검사한다");
  for(const station of stations){
    const from = { c:station.geometry.coordinates }, to = onRoad(MIDDLE);
    const choices = route.computeRouteChoices(from, to);
    const comparison = route.computeRouteComparison(from, to);
    for(const [policy, result] of Object.entries({fast:choices.fast, safe:choices.safe,
      baseline:comparison.baseline, vehicle:comparison.vehicle})){
      const label = `${station.properties["소방서 및 안전센터명"]} ${policy}`;
      assertConnected(result, label, ids, [MIDDLE]);
      assert.ok(distance(result.access[1].roadCoordinate, MIDDLE) <= GEOMETRY_TOL_M, `${label}: 연결길 중간에 도착`);
      assert.equal(result.access[1].selection, "manual");
      assert.ok(ids.has(result.features.at(-1).properties.seg_uid), `${label}: 마지막 조각은 새 연결길`);
    }
  }
});

// 검수한 NGII 원천 체인의 본선 교점 사이 20%·50%·80% 지점이다.
// main은 각 본선 교점에서 12m 떨어진 기존 도로점으로, 새 선 내부끼리만
// 이어지는 가짜 성공이나 인접한 다른 도로로 입구를 옮기는 성공을 막는다.
const ADDITIONAL_CONNECTIONS = [
  {
    id:"pilmun205-bamsil43-missing-connection", label:"필문대로205번길–밤실로43번길",
    probes:[
      [126.93576065004677,35.15166846315821],
      [126.93573420513297,35.15175915715222],
      [126.9357075357282,35.15184980603766],
    ],
    anchors:[
      {name:"밤실로43번길", main:[126.93590993269382,35.151605767854],
        junction:[126.93577831540081,35.151608007491305]},
      {name:"필문대로205번길", main:[126.9355610937758,35.151913739502376],
        junction:[126.93569273098483,35.15191051714895]},
    ],
  },
  {
    id:"donggye-traffic-island-connection", label:"동계로 교통섬",
    probes:[
      [126.92444460831429,35.15291711588749],
      [126.92449877350552,35.15282471317962],
      [126.92454310758309,35.15272829069752],
    ],
    anchors:[
      {name:"동계로", main:[126.92440521304763,35.15305685477292],
        junction:[126.92437427192021,35.15295171908376]},
      {name:"동계로12번길", main:[126.92469857714009,35.15269570391591],
        junction:[126.92457266149582,35.15266400838756]},
    ],
  },
  {
    id:"dongmyeong-traffic-island-connection", label:"동명로 교통섬",
    probes:[
      [126.92757370153822,35.15115616556973],
      [126.92766072588331,35.15120092888848],
      [126.92774774793786,35.151245695273715],
    ],
    anchors:[
      {name:"동명로", main:[126.92738930304381,35.151156749157145],
        junction:[126.92751568156613,35.15112632829956]},
      {name:"동명로67번길", main:[126.92775243334792,35.15137393856107],
        junction:[126.927805789709,35.15127550402833]},
    ],
  },
];

function assertContinuous(result, label){
  const pieces = result.features;
  for(const [i, feature] of pieces.entries()){
    assert.equal(feature.geometry.type, "LineString", `${label}: 경로 조각 형식`);
    assert.ok(feature.properties.length_m > 0, `${label}: 양수인 부분 거리`);
    if(i) assert.ok(distance(pieces[i-1].geometry.coordinates.at(-1), feature.geometry.coordinates[0]) <= GEOMETRY_TOL_M,
      `${label}: ${i}번째 접속에서 도로 형상이 끊기지 않아야 한다`);
  }
  assert.ok(distance(pieces[0].geometry.coordinates[0], result.access[0].roadCoordinate) <= GEOMETRY_TOL_M,
    `${label}: 선택한 출발 도로점에서 시작`);
  assert.ok(distance(pieces.at(-1).geometry.coordinates.at(-1), result.access[1].roadCoordinate) <= GEOMETRY_TOL_M,
    `${label}: 선택한 도착 도로점에서 종료`);
}

function assertVehicleEligible(result, label){
  for(const feature of result.features){
    const p = feature.properties, ledger = costs[p.seg_uid];
    assert.notEqual(p.verdict, "blocked", `${label}: 원래 차단 판정 도로 제외`);
    assert.equal(ledger?.passable, 1, `${label}: 발행 비용에서 차단된 도로 제외`);
    assert.ok(Number.isFinite(ledger.cost) && ledger.cost > 0, `${label}: 실제 발행 비용 필요`);
  }
}

function assertManualPoint(result, index, point, label){
  assert.equal(result.access[index].selection, "manual", `${label}: 지정 입구 유지`);
  assert.ok(distance(result.access[index].roadCoordinate, point) <= GEOMETRY_TOL_M,
    `${label}: 다른 도로점으로 이동하지 않아야 한다`);
}

for(const connection of ADDITIONAL_CONNECTIONS){
  test(`${connection.label}: 승인 계보와 실제 도로점·차량 비용이 함께 발행된다`, () => {
    const records = schema.centerline_additions?.filter(record => record.addition_id === connection.id) || [];
    assert.equal(records.length, 1, "검수한 추가 도로의 발행 계보가 하나 있어야 한다");
    assert.equal(records[0].source_traffic, "양방통행", "원천 방향 속성 확인이며 현장 방향 검증은 아니다");
    assert.ok(records[0].connected_length_m > 0);
    // 실제 재산정 자료에서 확인한 세 도로는 차량 통행 허용이다. 판정색을
    // clear로 강제하지 않는다(동계 교통섬은 unknown). 비용 누락/차단은 실패로 드러낸다.
    const ids = connectionIds(connection.probes);
    for(const id of ids){
      assert.equal(costs[id]?.passable, 1, `${connection.label} ${id}: 재산정 차량 통행 허용`);
      assert.ok(Number.isFinite(costs[id].cost) && costs[id].cost > 0);
    }
    for(const anchor of connection.anchors){
      const mains = features.filter(f => distanceToFeature(anchor.main, f) <= GEOMETRY_TOL_M);
      assert.equal(mains.length, 1, "본선 밖 지정점은 실제 도로 한 곳 위에 있어야 한다");
      assert.equal(mains[0].properties.road_name, anchor.name);
      assert.ok(!ids.has(mains[0].properties.seg_uid), "본선 점은 추가 도로 내부점과 달라야 한다");
    }
  });

  test(`${connection.label}: 내부 세 점과 양쪽 본선의 양방향 실제 경로가 연결된다`, async () => {
    const ids = connectionIds(connection.probes), route = await setup();
    for(const point of connection.probes) for(const anchor of connection.anchors){
      for(const [start, end] of [[point, anchor.main], [anchor.main, point]]){
        const from = onRoad(start), to = onRoad(end);
        const choices = route.computeRouteChoices(from, to), comparison = route.computeRouteComparison(from, to);
        for(const [policy, result] of Object.entries({fast:choices.fast, baseline:comparison.baseline, vehicle:comparison.vehicle})){
          const label = `${connection.label} ${anchor.name} ${start === point ? "진출" : "진입"} ${policy}`;
          assertConnected(result, label, ids, [point, anchor.junction]);
          assert.ok(result.features.some(f => !ids.has(f.properties.seg_uid)), `${label}: 기존 본선도 사용`);
          assertManualPoint(result, 0, start, label);
          assertManualPoint(result, 1, end, label);
          assertContinuous(result, label);
          if(policy !== "baseline") assertVehicleEligible(result, label);
        }
      }
    }
  });

  test(`${connection.label}: 두 119안전센터에서 추가 도로 중간점까지 실제 접근한다`, async () => {
    const ids = connectionIds(connection.probes), route = await setup(), middle = connection.probes[1];
    assert.equal(stations.length, 2, "실제 발행된 두 119안전센터를 모두 검사한다");
    for(const station of stations){
      const from = {c:station.geometry.coordinates}, to = onRoad(middle);
      const choices = route.computeRouteChoices(from, to), comparison = route.computeRouteComparison(from, to);
      for(const [policy, result] of Object.entries({fast:choices.fast, baseline:comparison.baseline, vehicle:comparison.vehicle})){
        const label = `${connection.label} ${station.properties["소방서 및 안전센터명"]} ${policy}`;
        assertConnected(result, label, ids, [middle]);
        assertManualPoint(result, 1, middle, label);
        assert.ok(ids.has(result.features.at(-1).properties.seg_uid), `${label}: 새 연결길에서 종료`);
        assertContinuous(result, label);
        if(policy !== "baseline") assertVehicleEligible(result, label);
      }
    }
  });
}
