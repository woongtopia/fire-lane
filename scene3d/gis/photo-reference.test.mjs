// 실제 로컬 GIS와 사진 참고 보완의 경계 검사다. 현장 측량·동별 대장 조인 검증은 아니다.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { getPhotoReference } from "./photo-reference.js";
import { PHOTO_REFERENCE } from "./photo-reference-data.js";

const sitePath = new URL("./generated/site.json", import.meta.url);
const loadSite = () => JSON.parse(readFileSync(sitePath, "utf8"));
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const church = (site) => site.buildings.find((building) => building.source_id === 34488);
const freezeDeep = (value) => {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freezeDeep);
    Object.freeze(value);
  }
  return value;
};

function ringArea(ring) {
  const [east, north] = ring[0];
  return Math.abs(ring.reduce((sum, point, index) => {
    const next = ring[(index + 1) % ring.length];
    return sum + (point[0] - east) * (next[1] - north)
      - (next[0] - east) * (point[1] - north);
  }, 0)) / 2;
}

function area(polygons) {
  return polygons.reduce((sum, polygon) => sum + ringArea(polygon[0])
    - polygon.slice(1).reduce((holes, ring) => holes + ringArea(ring), 0), 0);
}

function edgeCounts(polygons) {
  const counts = new Map();
  for (const polygon of polygons) for (const ring of polygon) {
    for (let index = 0; index < ring.length - 1; index++) {
      const ends = [JSON.stringify(ring[index]), JSON.stringify(ring[index + 1])].sort();
      if (ends[0] === ends[1]) continue;
      const key = JSON.stringify(ends);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

function inspectPolygons(polygons) {
  assert.ok(Array.isArray(polygons) && polygons.length > 0);
  for (const polygon of polygons) {
    assert.ok(Array.isArray(polygon) && polygon.length > 0);
    for (const ring of polygon) {
      assert.ok(Array.isArray(ring) && ring.length >= 4);
      assert.deepEqual(ring[0], ring.at(-1), "보완 외곽은 닫혀 있어야 한다");
      for (const point of ring) {
        assert.ok(Array.isArray(point) && point.length === 2 && point.every(Number.isFinite));
      }
      assert.ok(ringArea(ring) > 0);
    }
  }
}

test("사진 보완 조회는 동결된 원본 GIS·대장 높이·파일 바이트를 변경하지 않는다", () => {
  const bytes = readFileSync(sitePath);
  const input = JSON.parse(bytes);
  const before = structuredClone(input);
  const objectHash = sha256(JSON.stringify(input));
  freezeDeep(input);
  const result = getPhotoReference(input);
  assert.ok(result && result.buildings.length > 2);
  assert.deepEqual(result.replacementSourceIds, [34488]);
  assert.equal(typeof result.summary, "string");
  assert.ok(result.summary.trim().length > 0);
  assert.deepEqual(input, before);
  assert.equal(sha256(JSON.stringify(input)), objectHash);
  assert.equal(sha256(readFileSync(sitePath)), sha256(bytes));
});

test("교회 두 부분은 원래 외곽 경계와 총면적을 보존하고 공유선만 추가한다", () => {
  const input = loadSite();
  const parts = getPhotoReference(input).buildings.filter((item) => item.photoReference.kind === "photo_partition");
  assert.equal(parts.length, 2);
  assert.ok(parts.every((part) => part.source_id === 34488));
  parts.forEach((part) => inspectPolygons(part.polygons));
  const source = church(input).polygons;
  assert.ok(Math.abs(parts.reduce((sum, part) => sum + area(part.polygons), 0) - area(source)) < 1e-8);

  // 면적 합만 같고 외곽이 달라지는 회귀도 검출한다. 내부 공유선은 두 번, 외곽은 한 번 나온다.
  const combined = edgeCounts(parts.flatMap((part) => part.polygons));
  assert.ok([...combined.values()].every((count) => count === 1 || count === 2));
  assert.equal([...combined.values()].filter((count) => count === 2).length, 1);
  const boundary = [...combined].filter(([, count]) => count === 1).map(([key]) => key).sort();
  assert.deepEqual(boundary, [...edgeCounts(source).keys()].sort());
});

test("교회는 대장 높이 참고와 층수 추정을 사진 분할 상태로 구분한다", () => {
  const parts = getPhotoReference(loadSite()).buildings.filter((item) => item.photoReference.kind === "photo_partition");
  assert.deepEqual(parts.map((part) => part.height_m).sort((a, b) => a - b), [6.6, 14.93]);
  assert.ok(parts.every((part) => part.height_status === "PHOTO_LEDGER_REFERENCE"));
  const a = parts.find((part) => part.height_m === 14.93);
  const b = parts.find((part) => part.height_m === 6.6);
  assert.ok(area(a.polygons) > area(b.polygons), "높은 A동은 남쪽의 큰 외곽 부분이어야 한다");
  const meanNorth = (part) => {
    const ring = part.polygons[0][0].slice(0, -1);
    return ring.reduce((sum, point) => sum + point[1], 0) / ring.length;
  };
  assert.ok(meanNorth(a) < meanNorth(b), "A/B 높이가 북쪽과 남쪽에 뒤바뀌면 안 된다");
  for (const [part, fields] of [
    [a, { source_field: "높이(m)", source_value: "14.93", floors: 4, height_per_floor_m: null,
      record_pk: "106513401", row_number_including_header: 321 }],
    [b, { source_field: "지상층수", source_value: "2", floors: 2, height_per_floor_m: 3.3,
      record_pk: "10651100182026", row_number_including_header: 325 }],
  ]) {
    assert.equal(part.height_source.kind, "photo_inferred_ledger_reference");
    for (const [key, value] of Object.entries(fields)) assert.equal(part.height_source[key], value, key);
    assert.equal(part.height_source.road_address, "전남광주통합특별시 동구 백서로 232 (동명동)");
    assert.equal(part.photoReference.partition_status, "PHOTO_INFERRED_NOT_CONFIRMED_BUILDING_LEDGER_JOIN");
    assert.equal(part.photoReference.replacesSourceId, 34488);
  }
  const ledgerSource = PHOTO_REFERENCE.sources.find((source) => source.path === "scene3d/data/building_ledger.csv");
  assert.ok(ledgerSource, "동명동 건축물대장의 파일 근거가 있어야 한다");
  assert.equal(ledgerSource.sha256, sha256(readFileSync(new URL("../data/building_ledger.csv", import.meta.url))));
});

test("추가 GIS 건물과 교회 부분의 ID는 고유하며 기존 건물을 중복 추가하지 않는다", () => {
  const input = loadSite();
  const result = getPhotoReference(input);
  const ids = new Set(input.buildings.map((item) => item.id));
  const sourceIds = new Set(input.buildings.map((item) => item.source_id));
  const additions = result.buildings.filter((item) => item.photoReference.kind === "gis_context");
  assert.ok(additions.length > 0, "사진에서 보이는 기존 GIS 외곽을 보완해야 한다");
  assert.equal(new Set(additions.map((item) => item.source_id)).size, additions.length);
  for (const item of result.buildings) {
    assert.equal(typeof item.id, "string");
    assert.ok(item.id && !ids.has(item.id), "기존 또는 보완 건물과 ID 중복");
    ids.add(item.id);
    assert.equal(typeof item.name, "string");
    assert.ok(Number.isFinite(item.height_m) && item.height_m > 0);
    assert.ok(item.height_source && typeof item.height_source === "object");
    inspectPolygons(item.polygons);
    if (item.photoReference.kind === "gis_context") {
      assert.ok(!sourceIds.has(item.source_id), "기존 GIS 건물과 원본 ID 중복");
    } else assert.equal(item.photoReference.kind, "photo_partition");
  }
});

test("보완 대상 GIS 건물이 이미 들어 있으면 해당 source_id만 제외하고 교회 두 부분은 유지한다", () => {
  const input = loadSite();
  const original = getPhotoReference(input);
  const extras = original.buildings.filter((item) => item.photoReference.kind === "gis_context");
  for (const extra of extras) {
    const extended = structuredClone(input);
    extended.buildings.push({ ...structuredClone(extra), id: `already-present:${extra.source_id}` });
    const before = structuredClone(extended);
    const result = getPhotoReference(extended);
    assert.ok(result);
    assert.equal(result.buildings.length, original.buildings.length - 1);
    assert.ok(!result.buildings.some((item) => item.source_id === extra.source_id));
    assert.equal(result.buildings.filter((item) => item.source_id === 34488).length, 2);
    assert.deepEqual(extended, before);
  }
  const allPresent = structuredClone(input);
  allPresent.buildings.push(...structuredClone(extras));
  const remaining = getPhotoReference(allPresent);
  assert.equal(remaining.buildings.length, 2);
  assert.deepEqual(remaining.replacementSourceIds, [34488]);
});

test("반환한 보완의 좌표·높이 근거·분류를 바꿔도 다음 조회와 원본이 오염되지 않는다", () => {
  const input = loadSite();
  const before = structuredClone(input);
  const first = getPhotoReference(input);
  const expected = structuredClone(first);
  first.buildings[0].polygons[0][0][0][0] += 100;
  first.buildings[0].height_m = 999;
  first.buildings[0].height_source.source_value = "변경 시험";
  first.buildings[0].photoReference.kind = "변경 시험";
  first.buildings.pop();
  first.replacementSourceIds.length = 0;
  first.summary = "변경 시험";
  assert.deepEqual(getPhotoReference(input), expected);
  assert.deepEqual(input, before);
});

test("좌표 기준·원점·원래 교회 외곽·높이·상태가 달라지면 오래된 사진 보완을 적용하지 않는다", () => {
  const changes = [
    ["metric CRS", (site) => { site.frame.metric_crs = "EPSG:5179"; }],
    ["source CRS", (site) => { site.frame.source_crs = "EPSG:5186"; }],
    ["units", (site) => { site.frame.units = "cm"; }],
    ["ground axes", (site) => { site.frame.ground_axes.reverse(); }],
    ["height axis", (site) => { site.frame.height_axis = "down"; }],
    ["origin east", (site) => { site.frame.origin[0] += 1; }],
    ["origin north", (site) => { site.frame.origin[1] += 1; }],
    ["origin nonfinite", (site) => { site.frame.origin[0] = NaN; }],
    ["church outline", (site) => { church(site).polygons[0][0][1][0] += 0.001; }],
    ["church height", (site) => { church(site).height_m += 0.1; }],
    ["church status", (site) => { church(site).height_status = "REGISTERED_HEIGHT"; }],
    ["church absent", (site) => { site.buildings = site.buildings.filter((item) => item.source_id !== 34488); }],
  ];
  for (const [label, change] of changes) {
    const input = loadSite();
    change(input);
    const before = structuredClone(input);
    assert.ok(getPhotoReference(input) === null, label);
    assert.deepEqual(input, before, `${label}: 실패 시에도 원본을 보존해야 한다`);
  }
});

test("GIS 자료형이나 필요한 원본이 없으면 사진 보완을 생략한다", () => {
  for (const input of [null, undefined, {}, { kind: "SYNTHETIC_SCENE" }]) {
    assert.ok(getPhotoReference(input) === null);
  }
  const input = loadSite();
  input.kind = "SYNTHETIC_SCENE";
  assert.ok(getPhotoReference(input) === null);
});
