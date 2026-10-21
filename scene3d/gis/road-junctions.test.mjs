import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { buildRoadJunctionDisplay } from "./road-junctions.js";
import { mergeGisExpansion } from "./expansion.js";

// 최적화된 후보 색인만 전체 prepared 순회로 대체한다. 거리·각도·모호성·면 생성
// 판정은 같은 소스를 사용하므로 예전 전수 탐색과 반환 좌표·순서까지 직접 비교한다.
const moduleURL = new URL("./road-junctions.js", import.meta.url);
const indexedSource = readFileSync(moduleURL, "utf8").replaceAll("\r\n", "\n");
const searchDefinition = /function createEndpointCandidates\(prepared\) \{[\s\S]*?\n\}/g;
assert.equal([...indexedSource.matchAll(searchDefinition)].length, 1, "전수 탐색 reference의 후보 색인 치환 위치");
const fullScanSource = indexedSource.replace(searchDefinition,
  "function createEndpointCandidates(prepared) { return () => prepared; }")
  .replace('from "./road-width-review.js"', `from "${new URL("./road-width-review.js", import.meta.url).href}"`);
const { buildRoadJunctionDisplay: buildFullScanReference } = await import(
  `data:text/javascript;base64,${Buffer.from(fullScanSource).toString("base64")}`,
);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

const rectangle = (left, bottom, right, top) => [[left, bottom], [right, bottom], [right, top], [left, top], [left, bottom]];
const road = (id, from, to, width) => ({ id, source_id: `source-${id}`, points: [[from, 0], [to, 0]],
  source_properties: { width_min_m: width, width_verified: false },
  width_display: { status: "GIS_DERIVED_MIN_WIDTH", width_m: width, source: "ngii1k",
    polygons: [[rectangle(from, -width / 2, to, width / 2)]] } });
const fixture = () => [road("left", -30, 0, 12), road("connector", 0, 8, 40), road("right", 8, 38, 14)];
const ringOf = (result, id = "connector") => result.roads.find((r) => r.id === id).width_display.polygons[0][0];
const area = (ring) => Math.abs(ring.slice(1).reduce((sum, p, i) => sum + ring[i][0] * p[1] - p[0] * ring[i][1], 0)) / 2;

test("짧은 과대 연결 띠는 양쪽 이웃 폭으로 연결하고 원본 폭과 모든 입력을 보존한다", () => {
  const roads = fixture(), original = structuredClone(roads), result = buildRoadJunctionDisplay(roads);
  assert.equal(result.adjustments.length, 1);
  assert.equal(result.adjustments[0].kind, "SHORT_WIDE_CONNECTOR_TRIM");
  assert.equal(result.adjustments[0].sourceWidthM, 40);
  assert.deepEqual(result.adjustments[0].neighbourWidthsM, [12, 14]);
  assert.equal(area(ringOf(result)), 104);
  assert.ok(ringOf(result).every(([x, y]) => x >= 0 && x <= 8 && Math.abs(y) <= 6 + x / 8));
  assert.deepEqual(roads, original);
  assert.equal(result.roads[1].width_display.width_m, 40);
  assert.deepEqual(result.roads[1].source_properties, original[1].source_properties);
  assert.equal(result.roads[0], roads[0]);
  assert.equal(result.roads[2], roads[2]);
  assert.notEqual(result.roads[1], roads[1]);
  assert.notEqual(result.roads[1].width_display.polygons, roads[1].width_display.polygons);
});

test("일반적인 넓은 도로는 전체를 잘라내지 않고 연결 끝부분만 완만하게 줄인다", () => {
  const long = fixture(); long[1] = road("connector", 0, 80, 40); long[2] = road("right", 80, 110, 14);
  const longResult = buildRoadJunctionDisplay(long);
  assert.equal(longResult.adjustments.length, 1);
  assert.equal(longResult.adjustments[0].kind, "CONTINUOUS_WIDTH_TRANSITION");
  assert.equal(longResult.adjustments[0].joins.length, 2);
  assert.ok(ringOf(longResult).some(([x, y]) => x === 32 && Math.abs(y) === 20), "중간의 원래 40m 폭 유지");
  const modest = fixture(); modest[1] = road("connector", 0, 8, 18);
  assert.equal(buildRoadJunctionDisplay(modest).adjustments[0].kind, "CONTINUOUS_WIDTH_TRANSITION");
  const deadEnd = buildRoadJunctionDisplay(fixture().slice(0, 2));
  assert.deepEqual(deadEnd.adjustments[0].joins.map((join) => join.endpointIndex), [0]);
  assert.ok(ringOf(deadEnd).some(([x, y]) => x === 8 && Math.abs(y) === 20), "막다른 끝단 유지");
});

test("수직 좁은 T 가지는 넓은 동서 연결 폭을 결정하지 않는다", () => {
  const roads = fixture();
  roads.push({ ...road("branch", 0, 30, 2), points: [[0, 0], [0, -30]],
    width_display: { status: "GIS_DERIVED_MIN_WIDTH", width_m: 2, polygons: [[rectangle(-1, -30, 1, 0)]] } });
  const result = buildRoadJunctionDisplay(roads);
  assert.deepEqual(result.adjustments[0].neighbourWidthsM, [12, 14]);
  assert.equal(result.roads[3], roads[3]);
  const onlyBranch = [roads[1], roads[2], roads[3]];
  const oneSided = buildRoadJunctionDisplay(onlyBranch);
  assert.deepEqual(oneSided.adjustments[0].neighbourIds, ["right"]);
  assert.ok(ringOf(oneSided).some(([x, y]) => x === 0 && Math.abs(y) === 20));
});

test("근처에만 있는 도로와 모호한 갈림길은 연결 근거로 쓰지 않는다", () => {
  const detached = fixture(); detached[0].points[1][0] = -0.1;
  assert.deepEqual(buildRoadJunctionDisplay(detached).adjustments[0].joins.map((join) => join.endpointIndex), [1]);
  const ambiguous = fixture(); ambiguous.push(road("also-left", -15, 0, 10));
  const result = buildRoadJunctionDisplay(ambiguous);
  assert.deepEqual(result.adjustments[0].joins.map((join) => join.endpointIndex), [1]);
  assert.ok(ringOf(result).some(([x, y]) => x === 0 && Math.abs(y) === 20), "모호한 끝단은 그대로");
});

test("검토 보정면·구멍·분리된 면·폭 미확인은 원래대로 보존한다", () => {
  for (const modify of [
    (r) => { r.width_review = { ...structuredClone(r.width_display), status: "USER_MAP_WIDTH_ESTIMATE", display_points: r.points }; },
    (r) => { r.width_display.polygons[0].push(rectangle(1, 1, 2, 2)); },
    (r) => { r.width_display.polygons.push([rectangle(2, 2, 3, 3)]); },
    (r) => { r.width_display.status = "MISSING_WIDTH"; },
  ]) {
    const roads = fixture(); modify(roads[1]);
    assert.equal(buildRoadJunctionDisplay(roads).adjustments.length, 0);
  }
});

test("기존 면이 좁거나 오목한 부분은 연결 통로로 덧칠하지 않는다", () => {
  const roads = fixture();
  roads[1].width_display.polygons = [[[[0, -20], [8, -20], [8, 20], [6, 20], [6, 2], [2, 2], [2, 20], [0, 20], [0, -20]]]];
  const result = buildRoadJunctionDisplay(roads), ring = ringOf(result);
  assert.equal(result.adjustments.length, 1);
  assert.ok(ring.some(([x, y]) => x === 2 && y === 2));
  assert.ok(ring.some(([x, y]) => x === 6 && y === 2));
  assert.ok(area(ring) < 104);
});

test("클리핑 결과가 분리되는 복잡한 오목면에는 가짜 연결 면을 만들지 않는다", () => {
  const roads = fixture();
  // 상단 y=20에서만 이어진 U 형상은 corridor와 교차하면 두 개 면으로 분리된다.
  roads[1].width_display.polygons = [[[[0, -20], [2, -20], [2, 10], [6, 10], [6, -20], [8, -20], [8, 20], [0, 20], [0, -20]]]];
  const before = structuredClone(roads), result = buildRoadJunctionDisplay(roads);
  assert.equal(result.adjustments.length, 0);
  assert.deepEqual(result.roads, before);
});

test("반대 고리 방향에서도 같은 면적만 남기고 유한한 닫힌 면을 반환한다", () => {
  const roads = fixture(); roads[1].width_display.polygons[0][0].reverse();
  const result = buildRoadJunctionDisplay(roads), ring = ringOf(result);
  assert.equal(result.adjustments.length, 1);
  assert.equal(area(ring), 104);
  assert.deepEqual(ring[0], ring.at(-1));
  assert.ok(ring.flat().every(Number.isFinite));
});

const expansionURL = new URL("./generated/expansion.json", import.meta.url);
test("같은 원천 도로의 결측 폭은 보존하고 5.08/6.77m 단차를 끝단에서 연결한다", {
  skip: existsSync(expansionURL) ? false : "로컬 GIS 확장 자료 없음",
}, () => {
  const { roads } = JSON.parse(readFileSync(expansionURL, "utf8")), original = structuredClone(roads);
  const result = buildRoadJunctionDisplay(roads), source = roads.find((r) => r.source_id === "DM-193321-283644-JFYG");
  const missing = result.roads.find((r) => r.source_id === source.source_id);
  assert.equal(missing, source);
  assert.equal(missing.width_display.status, "MISSING_WIDTH");
  assert.equal(missing.width_display.width_m, null);
  assert.deepEqual(missing.width_display.polygons, []);
  assert.equal(missing.junction_display, undefined);
  const narrow = roads.find((r) => r.source_id === "DM-193325-283628-1GLE");
  const joined = result.roads.find((r) => r.source_id === narrow.source_id);
  assert.equal(joined.width_display.width_m, narrow.width_display.width_m);
  assert.deepEqual(joined.points, narrow.points);
  assert.equal(joined.junction_display.kind, "CONTINUOUS_WIDTH_TRANSITION");
  assert.ok(Math.abs(joined.junction_display.joins[0].joinWidthM - 5.08) < 0.002);
  const northEnd = narrow.points.at(-1);
  const northCap = narrow.width_display.polygons[0][0].filter((p) =>
    Math.hypot(p[0] - northEnd[0], p[1] - northEnd[1]) <= narrow.width_display.width_m / 2 + 0.002);
  assert.ok(new Set(northCap.map(JSON.stringify)).size >= 2, "원천 폭면의 북쪽 양 끝점이 필요하다");
  for (const point of northCap) {
    assert.ok(joined.width_display.polygons[0][0].some((p) => p[0] === point[0] && p[1] === point[1]),
      "GIS 재생성의 밀리미터 반올림과 관계없이 원천 북쪽 GCTV4 끝단 보존");
  }
  assert.deepEqual(roads, original);
});

test("겹치지 않고 맞닿은 4m/8m 도로를 잇되 좁은 도로와 먼 쪽 면은 보존한다", () => {
  const roads = [road("narrow", -30, 0, 4), road("wide", 0, 60, 8)], before = structuredClone(roads);
  const result = buildRoadJunctionDisplay(roads), ring = ringOf(result, "wide");
  assert.equal(result.roads[0], roads[0]);
  assert.deepEqual(ring.slice(0, -1).filter(([x]) => Math.abs(x) < 1e-7).map((p) => p[1]).sort((a, b) => a - b), [-2, 2]);
  assert.ok(ring.some(([x, y]) => x === 8 && Math.abs(y) === 4));
  assert.ok(ring.some(([x, y]) => x === 60 && Math.abs(y) === 4));
  assert.ok(ring.every(([x, y]) => x >= 0 && x <= 60 && Math.abs(y) <= 4));
  assert.deepEqual(roads, before);
});

test("같은 폭 및 mm 반올림 차이는 새 표시 보정을 만들지 않는다", () => {
  for (const width of [4, 4.002]) {
    const roads = [road("left", -30, 0, 4), road("right", 0, 30, width)];
    const result = buildRoadJunctionDisplay(roads);
    assert.equal(result.adjustments.length, 0);
    assert.equal(result.roads[0], roads[0]);
    assert.equal(result.roads[1], roads[1]);
  }
});

test("수직 T 접속과 근처의 분리 도로는 새 연속 통로를 만들지 않는다", () => {
  const main = road("main", -30, 0, 8), branch = road("branch", 0, 30, 4);
  branch.points = [[0, 0], [0, 30]];
  branch.width_display.polygons = [[rectangle(-2, 0, 2, 30)]];
  assert.equal(buildRoadJunctionDisplay([main, branch]).adjustments.length, 0);
  assert.equal(buildRoadJunctionDisplay([road("left", -30, -0.1, 4), road("right", 0, 30, 8)]).adjustments.length, 0);
});

test("같은 원본 노드의 보정 도로까지 짧은 표시 틈만 연결하고 검토 자료는 보존한다", () => {
  const fixed = road("review", 0, 30, 4);
  fixed.width_review = { ...structuredClone(fixed.width_display), status: "USER_MAP_WIDTH_ESTIMATE",
    display_points: [[0.4, 0], [30, 0]], polygons: [[rectangle(0.4, -2, 30, 2)]] };
  const roads = [road("wide", -30, 0, 8), fixed], before = structuredClone(roads);
  const result = buildRoadJunctionDisplay(roads), ring = ringOf(result, "wide");
  assert.equal(result.roads[1], fixed);
  assert.ok(ring.some(([x, y]) => Math.abs(x - 0.4) < 1e-7 && Math.abs(y) === 2));
  assert.equal(result.adjustments[0].joins[0].displayGapM, 0.4);
  assert.deepEqual(roads, before);
  fixed.width_review.display_points[0][0] = 2;
  fixed.width_review.polygons = [[rectangle(2, -2, 30, 2)]];
  assert.equal(buildRoadJunctionDisplay(roads).adjustments.length, 0, "큰 간격을 임의 연결하지 않는다");
});

test("완만한 각도의 맞닿은 끝단도 같은 좁은 단면으로 연결한다", () => {
  const angle = 5 * Math.PI / 180, cs = Math.cos(angle), sn = Math.sin(angle);
  const turn = (p) => [p[0] * cs - p[1] * sn, p[0] * sn + p[1] * cs];
  const narrow = road("narrow", 0, 30, 4);
  narrow.points = narrow.points.map(turn); narrow.width_display.polygons[0][0] = narrow.width_display.polygons[0][0].map(turn);
  const result = buildRoadJunctionDisplay([road("wide", -30, 0, 8), narrow]), ring = ringOf(result, "wide");
  assert.equal(result.adjustments.length, 1);
  for (const target of [[0, -2], [0, 2]].map(turn)) {
    assert.ok(ring.some((p) => Math.hypot(p[0] - target[0], p[1] - target[1]) < 1e-7));
  }
});

test("멀리 굽은 구간은 끝단 연결 때문에 잘리지 않는다", () => {
  const wide = road("wide", 0, 60, 8);
  wide.points = [[0, 0], [20, 0], [20, 20], [-10, 20]];
  wide.width_display.polygons = [[[[0, -4], [24, -4], [24, 24], [-10, 24], [-10, 16], [16, 16], [16, 4], [0, 4], [0, -4]]]];
  const result = buildRoadJunctionDisplay([road("narrow", -30, 0, 4), wide]), ring = ringOf(result, "wide");
  assert.equal(result.adjustments.length, 1);
  for (const p of [[24, -4], [24, 24], [-10, 24], [-10, 16], [16, 16], [16, 4]]) {
    assert.ok(ring.some((q) => q[0] === p[0] && q[1] === p[1]), `${p}은 원래대로 남는다`);
  }
});

test("mm 길이 첫 중심선의 반올림 오차는 실제 끝단 변으로 확인하고 이어 준다", () => {
  const wide = road("wide", 0, 30, 8);
  wide.points = [[0, 0], [0.007, 0.0004], [30, 0]];
  const before = structuredClone(wide), result = buildRoadJunctionDisplay([road("narrow", -30, 0, 4), wide]);
  assert.equal(result.adjustments.length, 1);
  const ring = ringOf(result, "wide");
  assert.ok(ring.some(([x, y]) => x === 0 && y === -2));
  assert.ok(ring.some(([x, y]) => x === 0 && y === 2));
  assert.deepEqual(wide, before);
});

test("후보 색인은 2mm 경계·음수/이동 좌표·동점 순서에서 전수 탐색과 완전히 같다", () => {
  const move = (roads, dx, dy) => roads.map((item) => ({ ...structuredClone(item),
    points: item.points.map(([x, y]) => [x + dx, y + dy]),
    width_display: { ...structuredClone(item.width_display),
      polygons: item.width_display.polygons.map((polygon) => polygon.map((ring) => ring.map(([x, y]) => [x + dx, y + dy]))) },
  }));
  for (const gap of [0, 0.002 - 1e-10, 0.002, 0.002 + 1e-10, 0.002 + 5e-9, 0.003]) {
    for (const [dx, dy] of [[0, 0], [-1000, -2000], [1234.567, -987.654]]) {
      for (const reverse of [false, true]) {
        const inputs = move([road("wide", -30, 0, 8), road("narrow", gap, 30, 4)], dx, dy);
        if (reverse) inputs.reverse();
        const before = structuredClone(inputs);
        assert.deepEqual(buildRoadJunctionDisplay(inputs), buildFullScanReference(inputs), `gap=${gap}; offset=${dx},${dy}; reverse=${reverse}`);
        assert.deepEqual(inputs, before);
      }
    }
  }
  const ambiguous = fixture();
  ambiguous.push(road("also-left", -15, 0, 10), road("far-left", -300, -200, 8));
  const short = road("same-entry-two-ends", 0, 1, 4);
  short.points = [[0, 0], [1, 0], [0.001, 0]];
  for (const inputs of [ambiguous, [...ambiguous].reverse(), [road("wide", -30, 0, 8), short]]) {
    assert.deepEqual(buildRoadJunctionDisplay(inputs), buildFullScanReference(inputs));
  }
});

test("원본 노드와 표시 끝점 색인은 1m 틈 한계·2차원 경계·각도 한계의 기존 판정을 보존한다", () => {
  for (const sourceGap of [0, 0.002 - 1e-10, 0.002, 0.002 + 1e-10]) {
    for (const displayGap of [0.4, 1 - 1e-10, 1, 1 + 1e-10, 2]) {
      const fixed = road("review", sourceGap, 30, 4);
      fixed.width_review = { ...structuredClone(fixed.width_display), status: "USER_MAP_WIDTH_ESTIMATE",
        display_points: [[displayGap, 0], [30, 0]], polygons: [[rectangle(displayGap, -2, 30, 2)]] };
      const inputs = [road("wide", -30, 0, 8), fixed], before = structuredClone(inputs);
      assert.deepEqual(buildRoadJunctionDisplay(inputs), buildFullScanReference(inputs), `source gap=${sourceGap}; display gap=${displayGap}`);
      assert.deepEqual(inputs, before);
    }
  }
  for (const gapY of [0.002 - 1e-10, 0.002, 0.002 + 1e-10]) {
    const narrow = road("narrow", 0, 30, 4);
    narrow.points = narrow.points.map(([x, y]) => [x, y + gapY]);
    narrow.width_display.polygons = narrow.width_display.polygons.map((polygon) => polygon.map((ring) => ring.map(([x, y]) => [x, y + gapY])));
    const inputs = [road("wide", -30, 0, 8), narrow];
    assert.deepEqual(buildRoadJunctionDisplay(inputs), buildFullScanReference(inputs));
  }
  for (const degrees of [9.999999, 10, 10.000001]) {
    const angle = degrees * Math.PI / 180, turn = ([x, y]) => [x * Math.cos(angle) - y * Math.sin(angle), x * Math.sin(angle) + y * Math.cos(angle)];
    const narrow = road("narrow", 0, 30, 4);
    narrow.points = narrow.points.map(turn);
    narrow.width_display.polygons = narrow.width_display.polygons.map((polygon) => polygon.map((ring) => ring.map(turn)));
    const inputs = [road("wide", -30, 0, 8), narrow];
    assert.deepEqual(buildRoadJunctionDisplay(inputs), buildFullScanReference(inputs));
  }
});

const siteURL = new URL("./generated/site.json", import.meta.url);
test("실제 전체 도로의 표시 보정은 전수 탐색과 좌표·근거·순서까지 완전히 같다", {
  skip: existsSync(siteURL) && existsSync(expansionURL) ? false : "로컬 GIS 전체 장면 자료 없음",
}, (t) => {
  const siteBytes = readFileSync(siteURL), expansionBytes = readFileSync(expansionURL);
  const scene = mergeGisExpansion(JSON.parse(siteBytes), JSON.parse(expansionBytes), digest(siteBytes));
  const before = structuredClone(scene.roads);
  const sourceRoads = JSON.parse(readFileSync(new URL("../../data/processed/segments.geojson", import.meta.url)));
  assert.equal(scene.roads.length, sourceRoads.features.length);
  assert.deepEqual(new Set(scene.roads.map((road) => road.source_id)),
    new Set(sourceRoads.features.map((feature) => feature.properties.seg_uid)));
  const indexedStart = performance.now(), actual = buildRoadJunctionDisplay(scene.roads);
  const indexedSeconds = (performance.now() - indexedStart) / 1000;
  const referenceStart = performance.now(), reference = buildFullScanReference(scene.roads);
  const referenceSeconds = (performance.now() - referenceStart) / 1000;
  // 최신 원천의 끝점 연결·추가 도로를 반영한 전체 표시 접속부. 아래 전수 탐색과도 대조한다.
  assert.equal(actual.adjustments.length, 439);
  assert.deepEqual(actual, reference);
  assert.deepEqual(scene.roads, before);
  assert.equal(digest(readFileSync(siteURL)), digest(siteBytes));
  assert.equal(digest(readFileSync(expansionURL)), digest(expansionBytes));
  t.diagnostic(`전체 도로 ${scene.roads.length}; 후보 색인 ${indexedSeconds.toFixed(3)} s; 전수 탐색 ${referenceSeconds.toFixed(3)} s; 반환 결과 완전 동일`);
});
