import assert from "node:assert/strict";
import test from "node:test";
import { createTrialState } from "./state.js";

// 모든 위치·건물은 상태/기하 검사 전용 합성 자료다. 실제 GIS·현장 정확도 검사가 아니다.
const box = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]];
const inputs = () => ({
  site: { kind: "SYNTHETIC_FIXTURE", bounds: [-40, -40, 40, 40], buildings: [] },
  profile: { dimensions_m: { length: 4.485, body_width: 1.855, mirror_width: 2.1, height: 1.635 } },
});
function deepFreeze(value) {
  Object.freeze(value);
  Object.values(value).forEach((child) => { if (child && typeof child === "object") deepFreeze(child); });
  return value;
}

test("고정 입력과 원본 GIS ID를 보존하고 시험 차량만 추가·이동·삭제한다", () => {
  const data = inputs();
  data.site.buildings.push({ id: "gis-building-original", polygons: [[box(15, 15, 25, 25)]] });
  const before = structuredClone(data);
  const state = createTrialState(deepFreeze(data));
  const result = state.add([0, 0], 90);
  assert.equal(result.ok, true);
  assert.deepEqual(result.record.dimensions_m, { length: 4.485, width: 2.1, height: 1.635 });
  assert.equal(result.record.source_kind, "VEHICLE_TRIAL");
  assert.equal(result.record.value_status, "TEST");
  assert.equal(result.record.size_basis, "WITH_MIRRORS");
  const snapshot = state.snapshot();
  assert.equal(state.move("gis-building-original", [1, 1]).ok, false);
  assert.equal(state.remove("gis-building-original").ok, false);
  assert.deepEqual(state.snapshot(), snapshot);
  assert.equal(state.move(result.record.id, [5, 0]).ok, true);
  assert.deepEqual(state.get(result.record.id).center_m, [5, 0]);
  assert.equal(state.remove(result.record.id).ok, true);
  assert.equal(state.get(result.record.id), null);
  assert.equal(state.snapshot().placements.length, 0);
  assert.deepEqual(data, before);
});

test("실패한 추가·이동·삭제는 기존 배치를 보존하며 자기 자신은 겹침 검사에서 제외한다", () => {
  const state = createTrialState(inputs());
  const first = state.add([0, 0], 0).record;
  const second = state.add([10, 0], 0).record;
  const before = state.snapshot();
  assert.equal(state.add([0, 0], 180).code, "OVERLAP_TRIAL_VEHICLE");
  assert.equal(state.move(second.id, [0, 0]).code, "OVERLAP_TRIAL_VEHICLE");
  assert.equal(state.remove("trial-vehicle-999").code, "UNKNOWN_TRIAL_VEHICLE");
  assert.deepEqual(state.snapshot(), before);
  assert.deepEqual(state.check([0, 0], 0, first.id), { ok: true });
  assert.equal(state.move(first.id, [0, 0]).ok, true);
  assert.equal(state.check([0, 0], 0, "gis-building-original").ok, false);
});

test("반환값과 호출자 배열을 바꿔도 내부 배치·범위·치수가 바뀌지 않는다", () => {
  const data = inputs();
  const state = createTrialState(data);
  const point = [0, 0];
  const first = state.add(point, 0);
  const before = state.snapshot();
  point[0] = 30;
  first.record.center_m[0] = 30;
  first.record.dimensions_m.width = 100;
  const lookup = state.get(first.record.id);
  lookup.dimensions_m.length = 100;
  lookup.center_m[1] = 30;
  const snapshot = state.snapshot();
  snapshot.placements[0].center_m[0] = 30;
  snapshot.placements.length = 0;
  snapshot.bounds[2] = 1;
  data.site.bounds[2] = 1;
  data.profile.dimensions_m.mirror_width = 100;
  data.site.buildings.push({ polygons: [[box(-10, -10, 10, 10)]] });
  assert.deepEqual(state.snapshot(), before);
  assert.equal(state.add([10, 0], 0).ok, true);
});

test("삭제 후 ID를 재사용하지 않고 서로 다른 시험 상태는 독립적이다", () => {
  const state = createTrialState(inputs());
  const first = state.add([0, 0], 0).record;
  state.remove(first.id);
  const second = state.add([0, 0], 0).record;
  assert.notEqual(first.id, second.id);
  const fresh = createTrialState(inputs());
  assert.equal(fresh.snapshot().placements.length, 0);
  assert.equal(fresh.snapshot().storage, "MEMORY_ONLY");
  assert.equal(fresh.snapshot().area_basis, "SITE_DISPLAY_BOUNDS");
  assert.equal(fresh.snapshot().road_check, "NOT_CHECKED");
});

test("건물 외곽·내부 구멍을 피하되 떨어진 다중면 사이를 잘못 이어 막지 않는다", () => {
  const data = inputs();
  data.site.buildings = [{ id: "synthetic-multipolygon", polygons: [
    [box(-20, -10, -10, 10), box(-19, -9, -11, 9)],
    [box(10, -10, 20, 10)],
  ] }];
  const state = createTrialState(data);
  assert.equal(state.check([-15, 0], 0).code, "OVERLAP_BUILDING");
  assert.match(state.check([-15, 0], 0).reason, /구멍·안뜰/);
  assert.equal(state.check([15, 0], 0).code, "OVERLAP_BUILDING");
  assert.equal(state.check([0, 0], 0).ok, true);
  assert.equal(state.check([8.95, 0], 0).code, "OVERLAP_BUILDING");
  assert.equal(state.check([8.94, 0], 0).ok, true);
});

test("중심이 안쪽이어도 전체 미러 폭·차량 길이가 범위를 벗어나면 거부한다", () => {
  const data = inputs();
  data.site.bounds = [-1.5, -3, 1.5, 3];
  const state = createTrialState(data);
  assert.equal(state.check([0, 0], 0).ok, true);
  assert.equal(state.check([0.5, 0], 0).code, "OUT_OF_TRIAL_BOUNDS");
  assert.equal(state.check([0, 1], 0).code, "OUT_OF_TRIAL_BOUNDS");
  assert.equal(state.check([0, 0], 90).code, "OUT_OF_TRIAL_BOUNDS");
  assert.equal(state.check([0, 0], 45).code, "OUT_OF_TRIAL_BOUNDS");
  assert.equal(state.check([0, 0], 180).ok, true);
  assert.equal(state.check([0, 0], 360).ok, true);
});

test("도로 허용 판정은 하지 않고 화면 범위의 경계 접촉은 허용한다", () => {
  const data = inputs();
  data.site.roads = [];
  data.site.bounds = [-1.05, -2.2425, 1.05, 2.2425];
  const state = createTrialState(data);
  assert.equal(state.add([0, 0], 0).ok, true);
  assert.equal(state.snapshot().road_check, "NOT_CHECKED");
});

test("비유한 좌표·방향·누락값·잘못된 배열을 거부하고 입력 기본값을 추측하지 않는다", () => {
  const state = createTrialState(inputs());
  const before = state.snapshot();
  for (const point of [null, undefined, [], [0], [0, 0, 0], [NaN, 0], [0, Infinity], ["0", 0]]) {
    assert.equal(state.add(point, 0).code, "INVALID_POSITION");
  }
  for (const angle of [undefined, null, NaN, Infinity, "0"]) {
    assert.equal(state.add([0, 0], angle).code, "INVALID_POSITION");
  }
  assert.deepEqual(state.snapshot(), before);
  assert.equal(state.add([0, 0], -90).record.heading_deg, 270);
  assert.throws(() => createTrialState(), /site.bounds/);
  const data = inputs();
  delete data.profile.dimensions_m.mirror_width;
  assert.throws(() => createTrialState(data), /mirror_width/);
});

test("초기 범위·치수·잘못된 건물 링은 검사를 건너뛰지 않고 명시적으로 거부한다", () => {
  for (const corrupt of [
    (d) => { d.site.bounds = [0, 0, 0, 10]; },
    (d) => { d.site.bounds[0] = NaN; },
    (d) => { d.profile.dimensions_m.height = 0; },
    (d) => { delete d.site.buildings; },
    (d) => { d.site.buildings = [{ polygons: [] }]; },
    (d) => { d.site.buildings = [{ polygons: [[box(0, 0, 10, 10), [[0, 0], [1, NaN], [2, 0]]]] }]; },
    (d) => { d.site.buildings = [{ polygons: [[[[0, 0], [3, 0], [1, 2], [2, -1]]]] }]; },
  ]) {
    const data = inputs();
    corrupt(data);
    assert.throws(() => createTrialState(data), /차량 시험 입력 오류/);
  }
});

test("원본 건물 좌표를 나중에 바꾸더라도 초기 고정 외곽을 계속 검사한다", () => {
  const data = inputs();
  data.site.buildings = [{ polygons: [[box(10, 10, 20, 20)]] }];
  const state = createTrialState(data);
  data.site.buildings[0].polygons[0][0].forEach((point) => { point[0] += 50; });
  assert.equal(state.check([15, 15], 0).code, "OVERLAP_BUILDING");
});

test("화면 갱신 실패 시 상태·ID를 보존하며 정상 재시도에서만 적용한다", () => {
  const state = createTrialState(inputs());
  const failView = () => { throw new Error("synthetic-view-failure"); };
  const empty = state.snapshot();
  let expectedId;
  assert.equal(state.add([0, 0], 0, (record) => {
    expectedId = record.id;
    assert.deepEqual(state.snapshot(), empty);
    failView();
  }).code, "VIEW_UPDATE_FAILED");
  assert.deepEqual(state.snapshot(), empty);
  const first = state.add([0, 0], 0, (record) => {
    assert.equal(record.id, expectedId);
    record.center_m[0] = 200; // 표시 쪽에서 복사본을 바꿔도 저장 데이터는 보호한다.
  }).record;
  assert.equal(first.id, expectedId);
  assert.deepEqual(first.center_m, [0, 0]);
  const before = state.snapshot();
  assert.equal(state.move(first.id, [5, 0], failView).code, "VIEW_UPDATE_FAILED");
  assert.deepEqual(state.snapshot(), before);
  assert.equal(state.remove(first.id, failView).code, "VIEW_UPDATE_FAILED");
  assert.deepEqual(state.snapshot(), before);
  assert.equal(state.move(first.id, [5, 0], (record) => {
    assert.deepEqual(record.center_m, [5, 0]);
    assert.deepEqual(state.get(first.id).center_m, [0, 0]);
  }).ok, true);
  assert.equal(state.remove(first.id, (record) => {
    assert.equal(record.id, first.id);
    assert.notEqual(state.get(first.id), null);
  }).ok, true);
  assert.equal(state.get(first.id), null);
});
