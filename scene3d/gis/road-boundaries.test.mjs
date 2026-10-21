import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { buildRoadBoundarySegments } from "./road-boundaries.js";
import { mergeGisExpansion } from "./expansion.js";
import { buildRoadJunctionDisplay } from "./road-junctions.js";

const rectangle = (left, bottom, right, top) => [[left, bottom], [right, bottom], [right, top], [left, top], [left, bottom]];
const road = (id, box = [0, -3, 20, 3], points = [[0, 0], [20, 0]], width = 6) => ({
  id, source_id: `source-${id}`, points, source_properties: { fixture: true },
  width_display: { status: "GIS_DERIVED_MIN_WIDTH", width_m: width, polygons: [[rectangle(...box)]] },
});
const segmentsOf = (roads) => buildRoadBoundarySegments(roads).flatMap((item) => item.segments);
const lengthOf = (segment) => Math.hypot(segment[1][0] - segment[0][0], segment[1][1] - segment[0][1]);
const totalLength = (segments) => segments.reduce((sum, segment) => sum + lengthOf(segment), 0);
const midpoint = ([a, b]) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];

test("중앙선 조건과 관계없이 도로면 양측을 유지하고 횡단 끝선은 제외하여 정확한 6m 간격을 제공한다", () => {
  const result = buildRoadBoundarySegments([road("straight")]);
  assert.equal(result.length, 1);
  assert.deepEqual(Object.keys(result[0]), ["id", "sourceId", "widthM", "widthStatus", "segments", "paintSegments"]);
  assert.equal(result[0].widthM, 6);
  assert.equal(result[0].segments.length, 2);
  assert.deepEqual(result[0].segments.map((segment) => segment[0][1]).sort((a, b) => a - b), [-3, 3]);
  assert.ok(result[0].segments.every(([a, b]) => a[1] === b[1] && Math.abs(a[0] - b[0]) === 20));
});

test("흰 페인트만 양쪽 도로 안으로 20cm 옮기고 폭 경계는 보존하며 역방향 고리도 처리한다", () => {
  for (const reverse of [false, true]) {
    const input = road("paint");
    if (reverse) input.width_display.polygons[0][0].reverse();
    const result = buildRoadBoundarySegments([input])[0];
    assert.deepEqual(result.segments.map(([a]) => a[1]).sort((a,b) => a-b), [-3,3]);
    assert.deepEqual(result.paintSegments.map(([a]) => a[1]).sort((a,b) => a-b), [-2.8,2.8]);
    result.paintSegments[0][0][0] = 123;
    assert.notEqual(result.segments[0][0][0], 123);
  }
  const hole = road("hole", [0,0,20,10], [[0,5],[20,5]], 10);
  hole.width_display.polygons[0].push(rectangle(5,3,8,7));
  const result = buildRoadBoundarySegments([hole])[0];
  for (let i=0; i<result.segments.length; i++) {
    const [x,y] = midpoint(result.segments[i]);
    const [px,py] = midpoint(result.paintSegments[i]);
    if (x === 5) assert.ok(px < 5);
    if (x === 8) assert.ok(px > 8);
    if (y === 3) assert.ok(py < 3);
    if (y === 7) assert.ok(py > 7);
  }
});

test("십자 교차로 내부를 지나가는 경계를 교차점에서 잘라 바깥의 여덟 구간만 남긴다", () => {
  const segments = segmentsOf([road("east", [-10, -3, 10, 3], [[-10, 0], [10, 0]]),
    road("north", [-2, -10, 2, 10], [[0, -10], [0, 10]], 4)]);
  assert.equal(segments.length, 8);
  assert.equal(totalLength(segments), 60);
  for (const segment of segments) {
    const [x, y] = midpoint(segment);
    assert.ok(Math.abs(x) >= 2 && Math.abs(y) >= 3);
  }
});

test("T 접합의 열린 입구를 가로막지 않고 맞닿은 도로의 내부 이음선도 제거한다", () => {
  const tSegments = segmentsOf([road("east", [-10, -3, 10, 3], [[-10, 0], [10, 0]]),
    road("north", [-2, 0, 2, 10], [[0, 0], [0, 10]], 4)]);
  assert.equal(tSegments.length, 5);
  assert.equal(totalLength(tSegments), 50);
  assert.ok(!tSegments.some((segment) => { const [x, y] = midpoint(segment); return y === 3 && Math.abs(x) < 2; }));
  const shared = segmentsOf([road("a", [0, 0, 10, 4], [[0, 2], [10, 2]], 4),
    road("b", [0, 4, 10, 8], [[0, 6], [10, 6]], 4)]);
  assert.equal(shared.length, 2);
  assert.ok(shared.every((segment) => midpoint(segment)[1] !== 4));
});

test("비스듬한 접속부에서 안쪽으로 옮긴 백색선만 다시 잘라 차도 입구를 침범하지 않는다", () => {
  const main = road("main", [-10,-3,10,3], [[-10,0],[10,0]]);
  const branch = road("diagonal", undefined, [[1,0],[7,6]], Math.SQRT2);
  branch.width_display.polygons = [[[[0,0],[2,0],[8,6],[6,6],[0,0]]]];
  const before = structuredClone([main,branch]);
  const entry = buildRoadBoundarySegments([main,branch])[0];
  const sourceLeft = entry.segments.find(([a,b]) => a[1] === 3 && b[1] === 3 && Math.min(a[0],b[0]) === -10);
  const paintLeft = entry.paintSegments.find(([a,b]) => a[1] === 2.8 && b[1] === 2.8 && Math.min(a[0],b[0]) === -10);
  assert.equal(Math.max(...sourceLeft.map(([x]) => x)), 3, "폭 경계는 원래 교점에 유지");
  assert.ok(Math.abs(Math.max(...paintLeft.map(([x]) => x)) - 2.8) < 1e-9, "페인트는 옮겨진 높이에서 새 교점까지만 표시");
  assert.deepEqual([main,branch], before);
});

test("이웃 면의 구멍 안에 놓인 페인트와 서로 공유하는 외곽선은 잘라내지 않는다", () => {
  const main = road("main", [-10,-3,10,3], [[-10,0],[10,0]]);
  const neighbour = road("with-hole", [-4,2.7,4,2.9], [[-4,2.8],[4,2.8]], 0.2);
  neighbour.width_display.polygons[0].push(rectangle(-1,2.75,1,2.85));
  const entry = buildRoadBoundarySegments([main,neighbour])[0];
  const top = entry.paintSegments.filter(([a,b]) => a[1] === 2.8 && b[1] === 2.8);
  assert.equal(top.length, 3);
  assert.ok(Math.abs(totalLength(top) - 14) < 1e-9);
  assert.ok(top.some(([a,b]) => Math.abs(a[0]+b[0]) < 1e-9 && Math.abs(lengthOf([a,b])-2) < 1e-9));
  assert.equal(totalLength(entry.segments), 40, "페인트 클리핑으로 실제 폭 경계가 바뀌면 안 됨");
});

test("동일 면과 부분 중복 외곽선을 한 번만 남기며 도로 ID별 독립 결과를 제공한다", () => {
  const same = buildRoadBoundarySegments([road("a"), road("b")]);
  assert.equal(same.length, 2);
  assert.equal(same.flatMap((item) => item.segments).length, 2);
  assert.equal(totalLength(same.flatMap((item) => item.paintSegments)), 40);
  const overlap = segmentsOf([road("a", [0, -3, 10, 3], [[0, 0], [10, 0]]),
    road("b", [5, -3, 15, 3], [[5, 0], [15, 0]])]);
  assert.equal(totalLength(overlap), 30);
  assert.equal(overlap.length, 6);
});

test("도로면의 구멍과 떨어진 여러 폴리곤을 보존한다", () => {
  const withHole = road("hole", [0, 0, 20, 10], [[0, 5], [20, 5]], 10);
  withHole.width_display.polygons[0].push(rectangle(5, 3, 8, 7));
  const holeSegments = segmentsOf([withHole]);
  assert.equal(holeSegments.length, 6);
  assert.equal(totalLength(holeSegments), 54);
  const multipart = road("parts", [0, 0, 5, 4], [[0, 2], [15, 2]], 4);
  multipart.width_display.polygons.push([rectangle(10, 0, 15, 4)]);
  const partSegments = segmentsOf([multipart]);
  assert.equal(partSegments.length, 6);
  assert.equal(totalLength(partSegments), 28);
  assert.ok(partSegments.every((segment) => midpoint(segment)[0] <= 5 || midpoint(segment)[0] >= 10));
});

test("구멍을 지나는 다른 도로면은 실제 면과 만나는 부분만 지운다", () => {
  const withHole = road("hole", [0, 0, 20, 10], [[0, 5], [20, 5]], 10);
  withHole.width_display.polygons[0].push(rectangle(5, 3, 15, 7));
  const insideHole = road("inside", [7, 4, 13, 6], [[7, 5], [13, 5]], 2);
  const result = buildRoadBoundarySegments([withHole, insideHole]);
  assert.equal(result[1].segments.length, 2);
  assert.equal(result[0].segments.length, 6);
});

test("표시 보정 면과 중심선을 사용하며 원본 및 반환 좌표의 참조를 공유하지 않는다", () => {
  const original = road("review");
  original.width_review = { status: "USER_MAP_WIDTH_ESTIMATE", width_m: 10,
    polygons: [[rectangle(0, 2, 20, 12)]], display_points: [[0, 7], [20, 7]] };
  const before = structuredClone(original), result = buildRoadBoundarySegments([original]);
  assert.equal(result[0].widthM, 10);
  assert.equal(result[0].widthStatus, "USER_MAP_WIDTH_ESTIMATE");
  assert.deepEqual(result[0].segments.map((segment) => segment[0][1]).sort((a, b) => a - b), [2, 12]);
  result[0].segments[0][0][0] = 999;
  assert.deepEqual(original, before);
});

test("끝단 cap 허용치는 2mm이며 멀리 떨어진 공선 경계를 지우지 않는다", () => {
  const rounded = road("rounded", [0.0015, -3, 19.9985, 3]);
  assert.equal(segmentsOf([rounded]).length, 2);
  const local = road("local");
  local.width_display.polygons.push([rectangle(0, 100, 20, 106)]);
  assert.equal(segmentsOf([local]).length, 6);
  const beyondTolerance = road("beyond", [0.003, -3, 19.997, 3]);
  assert.equal(segmentsOf([beyondTolerance]).length, 4);
});

test("짧은 첫 중심선의 반올림으로 방향이 흔들려도 면의 끝단 가로선을 차선으로 그리지 않는다", () => {
  const input = road("rounded-tangent", [0,-4,20,4], [[0,0],[0.019,0.001],[20,0]], 8);
  const result = buildRoadBoundarySegments([input])[0];
  assert.equal(result.segments.length, 2);
  assert.ok(result.segments.every(([a,b]) => a[1] === b[1]));
  assert.ok(result.paintSegments.every(([a,b]) => a[1] === b[1]));
});

test("미확인 폭은 생략하고 비유한 도형은 거부하며 2mm 미만 파편은 만들지 않는다", () => {
  const unknown = { id: "unknown", width_display: { status: "UNKNOWN", width_m: null, polygons: [] } };
  assert.deepEqual(buildRoadBoundarySegments([unknown]), []);
  const invalid = road("invalid");
  invalid.width_display.polygons[0][0][0][0] = NaN;
  assert.throws(() => buildRoadBoundarySegments([invalid]), /유한/);
  const tiny = road("tiny", [0, -3, 0.001, 3], [[0, 0], [0.001, 0]]);
  assert.deepEqual(segmentsOf([tiny]), []);
});

const siteUrl = new URL("./generated/site.json", import.meta.url);
const expansionUrl = new URL("./generated/expansion.json", import.meta.url);
test("실제 전체 GIS 도로에서 결측 폭을 채우지 않고 유한·중복 없는 표시 경계를 생성한다", {
  skip: existsSync(siteUrl) && existsSync(expansionUrl) ? false : "로컬 장면 생성 자료 없음",
}, (t) => {
  const bytes = readFileSync(siteUrl), expansion = JSON.parse(readFileSync(expansionUrl, "utf8"));
  const scene = mergeGisExpansion(JSON.parse(bytes.toString("utf8")), expansion, createHash("sha256").update(bytes).digest("hex"));
  const before = JSON.stringify(scene.roads), started = performance.now();
  const result = buildRoadBoundarySegments(scene.roads), elapsed = performance.now() - started;
  const segments = result.flatMap((item) => item.segments);
  const sourceRoads = JSON.parse(readFileSync(new URL("../../data/processed/segments.geojson", import.meta.url)));
  assert.deepEqual(new Set(scene.roads.map((item) => item.source_id)),
    new Set(sourceRoads.features.map((feature) => feature.properties.seg_uid)));
  assert.equal(scene.roads.length, sourceRoads.features.length);
  assert.equal(result.length, scene.roads.filter((item) => Number.isFinite((item.width_review ?? item.width_display)?.width_m)).length);
  const missingWidths = scene.roads.filter((item) => item.width_display.status === "MISSING_WIDTH");
  assert.equal(missingWidths.length, 22);
  assert.ok(missingWidths.some((item) => item.source_id === "DM-193321-283644-JFYG"));
  for (const item of missingWidths) assert.ok(!result.some((boundary) => boundary.id === item.id));
  assert.ok(segments.length > 0);
  assert.ok(segments.flat(2).every(Number.isFinite));
  assert.ok(segments.every((segment) => lengthOf(segment) >= 0.002));
  assert.equal(new Set(segments.map((segment) => segment.map((point) => point.map((n) => Math.round(n / 1e-7)).join(",")).sort().join(";"))).size, segments.length);
  const reviewRoad = scene.roads.find((item) => item.source_id === "DM-193450-283667-JFYG");
  assert.equal(result.find((item) => item.id === reviewRoad.id).widthM, 9.75);
  assert.equal(JSON.stringify(scene.roads), before);
  t.diagnostic(`${scene.roads.length} roads; ${result.length} width-backed boundaries; ${segments.length} segments; ${(elapsed / 1000).toFixed(3)} s`);
});

test("실제 짧은 중심선 조각의 방향 오차로 생긴 가로선을 원천 ID로 찾아 제거하고 양측선을 유지한다", {
  skip: existsSync(siteUrl) && existsSync(expansionUrl) ? false : "로컬 장면 생성 자료 없음",
}, () => {
  const bytes = readFileSync(siteUrl), expansion = JSON.parse(readFileSync(expansionUrl, "utf8"));
  const scene = mergeGisExpansion(JSON.parse(bytes.toString("utf8")), expansion, createHash("sha256").update(bytes).digest("hex"));
  const before = structuredClone(scene.roads), display = buildRoadJunctionDisplay(scene.roads);
  const result = buildRoadBoundarySegments(display.roads);
  // 실제 GIS 면의 끝단이다. 마지막 원천 도로는 끝 중심선 조각이 6.7mm라 반올림된 방향과 맞지 않는다.
  const caps = [
    ["DM-193007-283833-6Z8Q", [-328.306,345.793], [-326.223,352.497]],
    ["DM-193032-283892-YM7N", [-308.425,407.964], [-306.71,413.169]],
    ["DM-193633-283803-LRZT", [310.5,271.248], [276.176,290.714]],
    ["DM-193633-283803-LRZT", [322.72,352.676], [350.664,343.333]],
  ];
  for (const [sourceId, a, b] of caps) {
    const source = scene.roads.find((item) => item.source_id === sourceId);
    assert.ok(source, `${sourceId} 원천 도로 보존`);
    const segId = source.seg_id;
    const entry = result.find((item) => item.id === source.id);
    const dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx,dy);
    const along = (p) => ((p[0]-a[0])*dx + (p[1]-a[1])*dy) / length;
    const lineDistance = (p) => Math.abs((p[0]-a[0])*dy - (p[1]-a[1])*dx) / length;
    const capFragments = entry.segments.filter(([p,q]) => {
      if (lineDistance(p) > 1e-6 || lineDistance(q) > 1e-6) return false;
      return Math.min(length, Math.max(along(p),along(q))) - Math.max(0,Math.min(along(p),along(q))) > 0.002;
    });
    assert.deepEqual(capFragments, [], `${segId} 끝단을 따라 차도 안으로 뻗는 가로선이 없어야 한다`);
    assert.ok(totalLength(entry.segments) > 10, `${segId}의 정상적인 양측 경계는 남아야 한다`);
    assert.ok(totalLength(entry.paintSegments) > 10, `${segId}의 흰 양측 차선은 남아야 한다`);
    assert.equal(entry.widthM, source.width_display.width_m);
  }
  assert.deepEqual(scene.roads, before);
});

test("실제 다섯 접속부에서 안쪽 이동 후 이웃 차도에 들어오던 짧은 페인트 조각을 제거한다", {
  skip: existsSync(siteUrl) && existsSync(expansionUrl) ? false : "로컬 장면 생성 자료 없음",
}, () => {
  const bytes = readFileSync(siteUrl), expansion = JSON.parse(readFileSync(expansionUrl, "utf8"));
  const scene = mergeGisExpansion(JSON.parse(bytes.toString("utf8")), expansion, createHash("sha256").update(bytes).digest("hex"));
  const insideRing = ([x,y], ring) => {
    let inside = false;
    for (let i=0,j=ring.length-1; i<ring.length; j=i++) {
      const a=ring[i], b=ring[j];
      if ((a[1]>y)!==(b[1]>y) && x < (b[0]-a[0])*(y-a[1])/(b[1]-a[1])+a[0]) inside=!inside;
    }
    return inside;
  };
  const insidePolygons = (point, polygons) => polygons.some(([outer,...holes]) => insideRing(point,outer)
    && !holes.some((hole) => insideRing(point,hole)));
  // 이전 출력에서 합계 1.63m의 파편이 발생한 도로 쌍과 파편 중점.
  // 재생성으로 바뀌는 seg_id 표시 번호 대신 같은 원천 도로의 source_id를 사용한다.
  const cases = [
    ["DM-193348-283646-JFYG", "DM-193365-283644-JFYG", [34.617505347,151.728263249]],
    ["DM-193345-283801-N84A", "DM-193395-283814-OKXU", [32.088745295,343.583621673]],
    ["DM-193475-283791-O8MY", "DM-193495-283760-WQ35", [167.716844317,271.003125423]],
    ["DM-193597-283676-RXXI", "DM-193577-283706-LRZT", [262.002757073,189.375291032]],
    ["DM-193092-283542-GO22", "DM-193120-283544-GO22", [-212.715940192,47.581181676]],
  ];
  for (const [sourceId,neighbourId,oldMidpoint] of cases) {
    const pair = [sourceId,neighbourId].map((id) => scene.roads.find((item) => item.source_id === id));
    const before = structuredClone(pair), polygons = pair[1].width_display.polygons;
    assert.ok(insidePolygons(oldMidpoint,polygons), `${sourceId} 재현점은 이웃 차도 내부여야 한다`);
    const entry = buildRoadBoundarySegments(pair)[0];
    assert.ok(totalLength(entry.paintSegments)>1, `${sourceId}의 정상적인 페인트는 유지`);
    for (const [a,b] of entry.paintSegments) for (const t of [0.1,0.25,0.5,0.75,0.9]) {
      const sample = a.map((value,axis) => value+(b[axis]-value)*t);
      assert.ok(!insidePolygons(sample,polygons), `${sourceId} 페인트가 ${neighbourId} 안쪽으로 들어가면 안 된다`);
    }
    assert.deepEqual(pair,before);
  }
});
