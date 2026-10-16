import assert from "node:assert/strict";
import test from "node:test";
import { createTrialState } from "./state.js";
import { EDIT_KIND, HISTORY_LIMIT, UNDO_ERROR } from "../../core/history.js";
import { syntheticTrialRoad } from "../../fixtures/trial-road.js";

// 모든 위치·건물은 상태/기하 검사 전용 합성 자료다. 실제 GIS·현장 정확도 검사가 아니다.
const box = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]];
const inputs = () => ({
  site: { kind: "SYNTHETIC_FIXTURE", bounds: [-40, -40, 40, 40], buildings: [],
    roads: syntheticTrialRoad([-40, -40, 40, 40]) },
  profile: { dimensions_m: { length: 4.485, body_width: 1.855, mirror_width: 2.1, height: 1.635 } },
});
function deepFreeze(value) {
  Object.freeze(value);
  Object.values(value).forEach((child) => { if (child && typeof child === "object") deepFreeze(child); });
  return value;
}

test("정육면체·차량·건물·범위를 함께 검사하며 실험 역할과 치수를 보존한다", () => {
  const data = inputs();
  data.site.buildings.push({ polygons: [[box(15, 15, 20, 20)]] });
  const state = createTrialState(data);
  const car = state.add([0, 0], 0).record;
  assert.equal(car.object_role, "obstruction");
  assert.equal(state.checkObstacle([0, 0], 2).code, "OVERLAP_TRIAL_VEHICLE");
  assert.equal(state.checkObstacle([16, 16], 2).code, "OVERLAP_BUILDING");
  assert.equal(state.checkObstacle([39, 0], 3).code, "OUT_OF_TRIAL_BOUNDS");
  const cube = state.addObstacle([8, 0], 3).record;
  assert.equal(cube.source_kind, "OBSTACLE_TRIAL");
  assert.equal(cube.object_role, "obstruction");
  assert.equal(cube.shape, "cube");
  assert.deepEqual(cube.dimensions_m, { length: 3, width: 3, height: 3 });
  assert.equal(state.addObstacle([11, 0], 3).code, "OVERLAP_TRIAL_OBSTACLE", "닿는 두 큐브를 거부한다");
  assert.equal(state.add([8, 0], 90).code, "OVERLAP_TRIAL_OBSTACLE");
  assert.equal(state.move(car.id, [8, 0]).code, "OVERLAP_TRIAL_OBSTACLE");
  assert.equal(state.move(cube.id, [0, 0]).code, "OVERLAP_TRIAL_VEHICLE");
  assert.equal(state.move(cube.id, [8, 8]).ok, true);
  assert.equal(state.rotate(cube.id, 45).ok, true);
  assert.deepEqual(state.get(cube.id).dimensions_m, cube.dimensions_m);
});

test("큐브 실패·무효 입력은 이력과 ID를 보존하고 이동·회전·삭제 Undo를 공유한다", () => {
  const state = createTrialState(inputs()), before = state.snapshot();
  for (const side of [null, undefined, 0, -1, NaN, Infinity, "2"]) {
    assert.equal(state.addObstacle([0, 0], side).code, "INVALID_OBSTACLE_SIZE");
  }
  assert.equal(state.addObstacle([NaN, 0], 2).code, "INVALID_POSITION");
  let failedId;
  assert.equal(state.addObstacle([0, 0], 2, (r) => { failedId = r.id; throw new Error("view failed"); }).code, "VIEW_UPDATE_FAILED");
  assert.deepEqual(state.snapshot(), before);
  assert.equal(state.undoInfo().count, 0);
  const added = state.addObstacle([0, 0], 2).record;
  assert.equal(added.id, failedId);
  state.move(added.id, [5, 5]); state.rotate(added.id, 45); state.remove(added.id);
  assert.equal(state.undo().operation, EDIT_KIND.DELETE);
  assert.equal(state.get(added.id).heading_deg, 45);
  assert.equal(state.undo().operation, EDIT_KIND.ROTATE);
  assert.equal(state.undo().operation, EDIT_KIND.MOVE);
  assert.deepEqual(state.get(added.id), added);
  assert.equal(state.undo().operation, EDIT_KIND.ADD);
  assert.deepEqual(state.snapshot(), before);
});

test("소방차는 통행 대상 역할을 보존하고 큐브와 충돌한다", () => {
  const data = inputs();
  data.profile.model_id = "fire-engine-medium-pump-v1";
  const state = createTrialState(data);
  state.addObstacle([0, 0], 3);
  assert.equal(state.add([0, 0], 0).code, "OVERLAP_TRIAL_OBSTACLE");
  assert.equal(state.add([10, 0], 0).record.object_role, "fire_engine");
});

// 모델 식별·규격 치수 전달을 검증하는 합성 프로필이다. 문서 원본의 검증은 생성기 검사에서 다룬다.
function threeFireEngines() {
  return [
    ["fire-engine-medium-pump-v1", "중형", 7.54, 2.31, 2.97, "DOCUMENT_REPRESENTATIVE_VALUES"],
    ["fire-engine-light-pump-v1", "경형", 5.2, 1.9, 2.8, "SPECIFICATION_UPPER_LIMITS"],
    ["fire-engine-articulated-50-v1", "굴절차", 13, 2.5, 4, "SPECIFICATION_UPPER_LIMITS"],
  ].map(([model_id, short_name, length, body_width, height, dimension_status]) => ({
    model_id, short_name, size_basis: "BODY_ONLY", dimensions_m: {length, body_width, height},
    source: {kind: "SYNTHETIC_SPECIFICATION", dimension_status, document_title: `${short_name} 합성 근거`,
      evidence: {fields: ["length", "body_width", "height"]}},
  }));
}

test("소방차 3종의 역할·차종별 치수·충돌과 범위를 구분한다", () => {
  const profiles = threeFireEngines(), state = createTrialState({...inputs(), profile: profiles[0], profiles});
  const [medium, light, articulated] = profiles;
  const small = state.add([0, 0], 0, undefined, light.model_id).record;
  assert.equal(small.object_role, "fire_engine");
  assert.deepEqual(small.dimensions_m, {length: 5.2, width: 1.9, height: 2.8});
  assert.equal(state.check([0, 8], 0, null, medium.model_id).ok, true);
  assert.equal(state.check([0, 8], 0, null, articulated.model_id).code, "OVERLAP_TRIAL_VEHICLE",
    "경형 뒤의 같은 공간을 13m 굴절차가 중형 크기로 통과하지 않는다");
  assert.equal(state.check([0, 36], 0, null, light.model_id).ok, true);
  assert.equal(state.check([0, 36], 0, null, articulated.model_id).code, "OUT_OF_TRIAL_BOUNDS");
  const normal = state.add([-20, 0], 0).record;
  assert.equal(normal.model_id, medium.model_id, "기본 중형 소방차는 유지한다");
  assert.equal(normal.object_role, "fire_engine");
  assert.deepEqual(normal.dimensions_m, {length: 7.54, width: 2.31, height: 2.97});
  const large = state.add([20, 0], 0, undefined, articulated.model_id).record;
  assert.equal(large.object_role, "fire_engine");
  assert.deepEqual(large.dimensions_m, {length: 13, width: 2.5, height: 4});
  const before = state.snapshot();
  assert.equal(state.rotate(large.id, 90).ok, true);
  assert.equal(state.move(large.id, [20, 15]).ok, true);
  assert.equal(state.remove(large.id).ok, true);
  for (let i = 0; i < 3; i++) assert.equal(state.undo().ok, true);
  assert.deepEqual(state.snapshot(), before, "회전·이동·삭제 Undo는 모델과 규격 근거까지 복원한다");
});

test("차량 규격 출처는 입력·화면 콜백·조회·촬영용 snapshot의 변형으로 내부 이력에 전파되지 않는다", () => {
  const profiles = threeFireEngines(), original = structuredClone(profiles);
  const state = createTrialState({...inputs(), profile: profiles[0], profiles});
  profiles[2].source.evidence.fields.push("입력 변형");
  const result = state.add([0, 0], 0, (record) => {
    record.model_source.evidence.fields.push("화면 변형");
  }, profiles[2].model_id);
  assert.equal(result.ok, true);
  assert.deepEqual(result.record.model_source, original[2].source);
  result.record.model_source.document_title = "결과 변형";
  const fetched = state.get(result.record.id);
  fetched.model_source.evidence.fields.push("조회 변형");
  const snapshot = state.snapshot();
  snapshot.placements[0].model_source.evidence.fields.push("촬영 snapshot 변형");
  assert.deepEqual(state.get(result.record.id).model_source, original[2].source);
  assert.equal(state.rotate(result.record.id, 90, (record) => {
    record.model_source.evidence.fields.push("회전 화면 변형");
  }).ok, true);
  assert.equal(state.undo((request) => {
    request.record.model_source.evidence.fields.push("복원 화면 변형");
  }).ok, true);
  assert.deepEqual(state.get(result.record.id).model_source, original[2].source);
  const withoutSource = createTrialState(inputs()).add([0, 0], 0).record;
  assert.equal(Object.hasOwn(withoutSource, "model_source"), false, "없는 출처를 임의로 채우지 않는다");
});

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
  assert.equal(fresh.snapshot().area_basis, "DISPLAY_ROAD_SURFACE");
  assert.equal(fresh.snapshot().road_check, "DISPLAY_ROAD_UNION_CONTAINMENT");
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

test("화면 범위 안이어도 도로 자료가 없으면 차량·장애물 배치를 거부한다", () => {
  for (const roads of [undefined, []]) {
    const data = inputs();
    data.site.roads = roads;
    data.site.bounds = [-1.05, -2.2425, 1.05, 2.2425];
    let state;
    assert.doesNotThrow(() => { state = createTrialState(data); }, "도로 누락 때문에 화면 준비 자체를 중단하지 않는다");
    const before = state.snapshot();
    assert.equal(state.add([0, 0], 0, () => assert.fail("도로가 없으면 차량 표시를 적용하지 않는다")).ok, false);
    assert.equal(state.addObstacle([0, 0], 1, () => assert.fail("도로가 없으면 장애물 표시를 적용하지 않는다")).ok, false);
    assert.deepEqual(state.snapshot(), before);
    assert.equal(state.undoInfo().count, 0);
    assert.equal(state.snapshot().road_check, "DISPLAY_ROAD_UNION_CONTAINMENT");
  }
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

test("기존 공용 이력으로 추가·이동·삭제를 역순으로 연속 되돌린다", () => {
  const state = createTrialState(inputs());
  const empty = state.snapshot();
  const first = state.add([0, 0], 90).record;
  const added = state.snapshot();
  state.move(first.id, [5, 0]);
  const moved = state.snapshot();
  state.remove(first.id);
  assert.deepEqual(state.undoInfo(), { count: 3, limit: HISTORY_LIMIT,
    next: { kind: EDIT_KIND.DELETE, placementId: first.id } });
  const restoredDelete = state.undo((request) => {
    assert.equal(request.kind, EDIT_KIND.DELETE);
    assert.equal(request.index, 0);
    assert.deepEqual(request.record.center_m, [5, 0]);
    assert.deepEqual(request.before, []);
    assert.deepEqual(request.target, moved.placements);
    assert.equal(state.get(first.id), null);
  });
  assert.deepEqual(restoredDelete, { ok: true, operation: EDIT_KIND.DELETE, record: moved.placements[0] });
  assert.deepEqual(state.snapshot(), moved);
  assert.equal(state.undo((request) => {
    assert.equal(request.kind, EDIT_KIND.MOVE);
    assert.deepEqual(request.record, first);
    assert.deepEqual(request.before, moved.placements);
    assert.deepEqual(request.target, added.placements);
  }).operation, EDIT_KIND.MOVE);
  assert.deepEqual(state.snapshot(), added);
  assert.equal(state.undo((request) => {
    assert.equal(request.kind, EDIT_KIND.ADD);
    assert.deepEqual(request.record, first);
    assert.deepEqual(request.before, added.placements);
    assert.deepEqual(request.target, []);
  }).operation, EDIT_KIND.ADD);
  assert.deepEqual(state.snapshot(), empty);
  assert.deepEqual(state.undoInfo(), { count: 0, limit: HISTORY_LIMIT, next: null });
});

test("거부·화면 실패·같은 좌표 이동은 되돌리기 이력에 추가하지 않는다", () => {
  const state = createTrialState(inputs());
  const failView = () => { throw new Error("synthetic view failure"); };
  state.add([NaN, 0], 0);
  state.add([0, 0], 0, failView);
  assert.equal(state.undoInfo().count, 0);
  const first = state.add([0, 0], 0).record;
  const initial = state.undoInfo();
  const before = state.snapshot();
  assert.equal(state.add([0, 0], 0).ok, false);
  assert.equal(state.move(first.id, [100, 0]).ok, false);
  assert.equal(state.move(first.id, [5, 0], failView).ok, false);
  assert.equal(state.remove(first.id, failView).ok, false);
  assert.equal(state.remove("gis-original").ok, false);
  assert.equal(state.move(first.id, [0, 0], () => assert.fail("같은 좌표는 화면을 다시 적용하지 않는다")).changed, false);
  assert.deepEqual(state.undoInfo(), initial);
  assert.deepEqual(state.snapshot(), before);
  assert.equal(state.undo().operation, EDIT_KIND.ADD);
});

test("되돌리기 화면 실패는 모든 작업 종류에서 배치·순서·이력을 보존한다", () => {
  const state = createTrialState(inputs());
  const first = state.add([0, 0], 0).record;
  state.move(first.id, [5, 0]);
  state.remove(first.id);
  for (const kind of [EDIT_KIND.DELETE, EDIT_KIND.MOVE, EDIT_KIND.ADD]) {
    const before = state.snapshot();
    const info = state.undoInfo();
    const result = state.undo((request) => {
      assert.equal(request.kind, kind);
      request.record.center_m[0] = 123;
      request.target.length = 0;
      throw new Error("synthetic undo failure");
    });
    assert.equal(result.code, UNDO_ERROR.VIEW_UNDO_FAILED);
    assert.deepEqual(state.snapshot(), before);
    assert.deepEqual(state.undoInfo(), info);
    assert.equal(state.undo().operation, kind);
  }
  assert.equal(state.add([0, 0], 0).record.id, "trial-vehicle-2");
});

test("삭제 되돌리기는 원래 ID·순서를 복원하고 발급한 ID를 되돌리지 않는다", () => {
  const state = createTrialState(inputs());
  const first = state.add([0, 0], 0).record;
  const middle = state.add([10, 0], 0).record;
  const last = state.add([20, 0], 0).record;
  const before = state.snapshot();
  state.remove(middle.id);
  assert.deepEqual(state.snapshot().placements.map((p) => p.id), [first.id, last.id]);
  state.undo((request) => assert.equal(request.index, 1));
  assert.deepEqual(state.snapshot(), before);
  assert.equal(state.undo().record.id, last.id);
  const next = state.add([20, 0], 0).record;
  assert.equal(next.id, "trial-vehicle-4");
  assert.deepEqual(state.snapshot().placements.map((p) => p.id), [first.id, middle.id, next.id]);
});

test("기존 공용 이력의 최근 100건 제한을 지키며 오래된 변경은 유지한다", () => {
  const state = createTrialState(inputs());
  const first = state.add([0, 0], 0).record;
  for (let i = 1; i <= 102; i++) assert.equal(state.move(first.id, [i / 10, 0]).ok, true);
  assert.equal(state.undoInfo().count, 100);
  assert.equal(state.undoInfo().limit, 100);
  for (let i = 0; i < 100; i++) assert.equal(state.undo().operation, EDIT_KIND.MOVE);
  assert.deepEqual(state.get(first.id).center_m, [0.2, 0]);
  assert.equal(state.undo().code, UNDO_ERROR.EMPTY);
});

test("빈 이력은 화면 콜백을 부르지 않고 실패하며 새 시험에 이전 이력이 남지 않는다", () => {
  const state = createTrialState(inputs());
  const before = state.snapshot();
  assert.equal(state.undo(() => assert.fail("빈 이력은 화면을 변경하지 않는다")).code, UNDO_ERROR.EMPTY);
  assert.deepEqual(state.snapshot(), before);
  state.add([0, 0], 0);
  assert.equal(createTrialState(inputs()).undoInfo().count, 0);
});

test("공개 이력 요약·Undo payload·반환값 변경이 내부 레코드와 다음 Undo를 훼손하지 않는다", () => {
  const data = deepFreeze(inputs());
  const state = createTrialState(data);
  const first = state.add([0, 0], 0).record;
  const original = state.snapshot();
  state.move(first.id, [5, 0]);
  state.remove(first.id);
  const info = state.undoInfo();
  info.next.kind = "wrong";
  info.next.placementId = "wrong";
  const result = state.undo((request) => {
    assert.equal(request.record.placement_id, undefined);
    assert.equal(request.target[0].placement_id, undefined);
    request.record.center_m[0] = 200;
    request.target[0].center_m[0] = 100;
    request.target[0].dimensions_m.width = 300;
    request.target.push({ id: "external-injected" });
    request.before.push({ id: "external-injected" });
  });
  result.record.center_m[0] = 77;
  assert.deepEqual(state.get(first.id).center_m, [5, 0]);
  assert.equal(state.get("external-injected"), null);
  const movedSnapshot = state.snapshot();
  movedSnapshot.placements[0].center_m[0] = 123;
  assert.equal(state.undo().operation, EDIT_KIND.MOVE);
  assert.deepEqual(state.snapshot(), original);
  assert.equal(state.undo().operation, EDIT_KIND.ADD);
  assert.equal(state.snapshot().placements.length, 0);
});

test("화면 콜백 안의 중첩 편집은 거부해 공용 이력의 identity와 ID 순서를 보호한다", () => {
  const state = createTrialState(inputs());
  const first = state.add([0, 0], 0, () => {
    assert.equal(state.add([10, 0], 0).code, "VIEW_UPDATE_IN_PROGRESS");
  }).record;
  assert.equal(first.id, "trial-vehicle-1");
  assert.equal(state.undo((request) => {
    assert.equal(state.undo().code, "VIEW_UPDATE_IN_PROGRESS");
    assert.equal(state.remove(first.id).code, "VIEW_UPDATE_IN_PROGRESS");
    assert.equal(state.move(first.id, [5, 0]).code, "VIEW_UPDATE_IN_PROGRESS");
    assert.equal(request.target.length, 0);
  }).ok, true);
  assert.equal(state.undoInfo().count, 0);
  assert.equal(state.add([0, 0], 0).record.id, "trial-vehicle-2");
});

// 다중 차종 계산 전용 합성 치수이며 실제 소방차 제원의 증거로 사용하지 않는다.
function mixedInputs() {
  const { site, profile } = inputs();
  return { site, profiles: [
    { ...profile, model_id: "synthetic-suv", short_name: "시험 SUV" },
    { model_id: "synthetic-fire-engine", short_name: "시험 소방차", size_basis: "BODY_ONLY",
      mirror_width_status: "NOT_MODELED", dimensions_m: { length: 8, body_width: 2.5, height: 3.5 } },
  ] };
}

test("혼합 차종의 양쪽 실제 치수로 겹침·범위를 검사하고 차량별 크기 기준을 기록한다", () => {
  const data = mixedInputs(), state = createTrialState(data);
  const truck = state.add([0, 0], 0, undefined, "synthetic-fire-engine").record;
  assert.equal(truck.model_id, "synthetic-fire-engine");
  assert.equal(truck.label, "시험 소방차 1");
  assert.equal(truck.size_basis, "BODY_ONLY");
  assert.deepEqual(truck.dimensions_m, { length: 8, width: 2.5, height: 3.5 });
  assert.equal(state.add([0, 5.5], 0).code, "OVERLAP_TRIAL_VEHICLE", "기존 큰 차를 SUV 크기로 축소하여 검사하지 않는다");
  assert.equal(state.check([0, 6.3], 0).ok, true);
  assert.equal(state.check([0, 37], 0).ok, true);
  assert.equal(state.check([0, 37], 0, null, "synthetic-fire-engine").code, "OUT_OF_TRIAL_BOUNDS");
  assert.equal(state.check([0, 37], 0, truck.id, "synthetic-suv").code, "OUT_OF_TRIAL_BOUNDS");
  assert.equal(state.move(truck.id, [0, 37]).code, "OUT_OF_TRIAL_BOUNDS");
  const reverse = createTrialState(mixedInputs());
  const suv = reverse.add([0, 0], 0).record;
  assert.equal(suv.size_basis, "WITH_MIRRORS");
  assert.equal(suv.dimensions_m.width, 2.1);
  assert.equal(reverse.add([0, 5.5], 0, undefined, "synthetic-fire-engine").code, "OVERLAP_TRIAL_VEHICLE");
});

test("차체 전용 모델은 미러 폭 없이 차체 폭으로 배치하며 등록되지 않은 모델은 거부한다", () => {
  const data = mixedInputs();
  data.site.bounds = [-1.25, -4, 1.25, 4];
  data.profile = data.profiles[1];
  const state = createTrialState(data);
  assert.equal(state.check([0, 0], 0).ok, true);
  assert.equal(state.check([0.01, 0], 0).code, "OUT_OF_TRIAL_BOUNDS");
  assert.equal(state.check([0, 0], 0, null, "missing").code, "UNKNOWN_VEHICLE_MODEL");
  assert.equal(state.add([0, 0], 0, () => assert.fail("미등록 차종은 화면을 변경하지 않는다"), "missing").code, "UNKNOWN_VEHICLE_MODEL");
  assert.equal(state.snapshot().placements.length, 0);
  assert.equal(state.undoInfo().count, 0);
  const truck = state.add([0, 0], 0).record;
  assert.equal(truck.model_id, "synthetic-fire-engine");
  assert.equal(truck.id, "trial-vehicle-1");
  assert.throws(() => createTrialState({ ...mixedInputs(), profiles: [] }), /profiles/);
  const duplicate = mixedInputs();
  duplicate.profiles[1].model_id = duplicate.profiles[0].model_id;
  assert.throws(() => createTrialState(duplicate), /중복/);
});

test("혼합 차량의 삭제·이동 되돌리기가 원래 모델·치수·순서를 복원한다", () => {
  const data = mixedInputs(), state = createTrialState(data);
  const first = state.add([-10, 0], 0).record;
  const truck = state.add([0, 0], 90, undefined, "synthetic-fire-engine").record;
  const last = state.add([10, 0], 0).record;
  const original = state.snapshot();
  data.profiles[1].dimensions_m.length = 100; // 생성 후 원본 수정이 기존 차량에 전파되지 않는다.
  assert.equal(state.move(truck.id, [0, 10]).ok, true);
  assert.equal(state.remove(truck.id).ok, true);
  assert.deepEqual(state.snapshot().placements.map((p) => p.id), [first.id, last.id]);
  assert.equal(state.undo(({ record, index }) => {
    assert.equal(index, 1);
    assert.equal(record.model_id, truck.model_id);
    assert.deepEqual(record.dimensions_m, truck.dimensions_m);
  }).ok, true);
  assert.equal(state.undo().ok, true);
  assert.deepEqual(state.snapshot(), original);
  assert.equal(state.add([0, 15], 0, undefined, "synthetic-fire-engine").record.dimensions_m.length, 8);
});

test("회전은 자기 자신을 제외하고 선택 차량의 방향만 바꾸며 모델·중심·순서를 보존한다", () => {
  const data = mixedInputs(), beforeInputs = structuredClone(data);
  const state = createTrialState(deepFreeze(data));
  state.add([-15, 0], 0);
  const truck = state.add([0, 0], 0, undefined, "synthetic-fire-engine").record;
  state.add([15, 0], 0);
  const before = state.snapshot();
  for (const [input, expected] of [[45.3, 45.3], [450, 90], [-90, 270], [360, 0], [1e18, 280]]) {
    const previous = state.get(truck.id);
    const result = state.rotate(truck.id, input, (record) => {
      assert.deepEqual(record, { ...previous, heading_deg: expected });
      assert.deepEqual(state.get(truck.id), previous, "화면 적용 전에 상태를 확정하지 않는다");
    });
    assert.equal(result.ok, true);
    assert.equal(result.changed, true);
    assert.deepEqual(state.snapshot().placements, before.placements.map((record) =>
      record.id === truck.id ? { ...record, heading_deg: expected } : record));
    assert.deepEqual(state.undoInfo().next, { kind: EDIT_KIND.ROTATE, placementId: truck.id });
  }
  assert.deepEqual(data, beforeInputs, "원본 GIS와 차종 입력은 수정하지 않는다");
});

test("회전의 잘못된 각도·없는 차량·같은 방향은 화면과 이력을 바꾸지 않는다", () => {
  const state = createTrialState(inputs());
  const first = state.add([0, 0], 0).record;
  const before = state.snapshot(), history = state.undoInfo();
  const never = () => assert.fail("거부하거나 같은 방향이면 화면을 변경하지 않는다");
  for (const angle of [undefined, null, NaN, Infinity, -Infinity, "90", {}, []]) {
    assert.equal(state.rotate(first.id, angle, never).code, "INVALID_POSITION");
  }
  assert.equal(state.rotate("gis-original", 90, never).code, "UNKNOWN_TRIAL_VEHICLE");
  for (const angle of [0, -0, 360, -720]) {
    assert.deepEqual(state.rotate(first.id, angle, never), { ok: true, record: first, changed: false });
  }
  assert.deepEqual(state.snapshot(), before);
  assert.deepEqual(state.undoInfo(), history);
  const decimal = state.add([10, 0], 45.3).record;
  assert.equal(decimal.heading_deg, 45.3, "추가와 회전은 같은 공용 각도 정규화를 쓴다");
  assert.equal(state.rotate(decimal.id, 45.3, never).changed, false);
});

test("회전도 건물·다른 차 접촉과 범위 이탈을 거부하고 현재 차종 전체 외곽을 검사한다", () => {
  const smallInputs = () => {
    const data = inputs();
    Object.assign(data.profile.dimensions_m, { length: 4, mirror_width: 2 });
    return data;
  };
  for (const [code, prepare, other] of [
    ["OVERLAP_BUILDING", (data) => { data.site.buildings = [{ polygons: [[box(2, -1, 3, 1)]] }]; }],
    ["OVERLAP_TRIAL_VEHICLE", () => {}, [3, 0]],
    ["OUT_OF_TRIAL_BOUNDS", (data) => { data.site.bounds = [-1.5, -3, 1.5, 3]; }],
  ]) {
    const data = smallInputs();
    prepare(data);
    const state = createTrialState(data), first = state.add([0, 0], 0).record;
    if (other) assert.equal(state.add(other, 0).ok, true);
    const before = state.snapshot(), history = state.undoInfo();
    assert.equal(state.rotate(first.id, 90, () => assert.fail("검사 실패 시 화면을 바꾸지 않는다")).code, code);
    assert.deepEqual(state.snapshot(), before);
    assert.deepEqual(state.undoInfo(), history);
  }
  const boundary = smallInputs();
  boundary.site.bounds = [-2, -3, 2, 3];
  const exact = createTrialState(boundary), first = exact.add([0, 0], 0).record;
  assert.equal(exact.rotate(first.id, 90).ok, true, "화면 범위 경계 포함은 기존 check와 같다");
  const mixed = mixedInputs();
  mixed.site.bounds = [-3, -5, 3, 5];
  const state = createTrialState(mixed);
  const truck = state.add([0, 0], 0, undefined, "synthetic-fire-engine").record;
  assert.equal(state.rotate(truck.id, 90).code, "OUT_OF_TRIAL_BOUNDS", "기본 SUV가 아닌 선택 소방차 치수로 검사한다");
});

test("회전 화면 실패는 배치·이력을 보존하고 콜백 복사본과 중첩 편집으로 기록을 바꿀 수 없다", () => {
  const state = createTrialState(inputs()), first = state.add([0, 0], 0).record;
  const before = state.snapshot(), history = state.undoInfo();
  assert.equal(state.rotate(first.id, 90, (record) => {
    record.heading_deg = 180;
    record.center_m[0] = 100;
    throw new Error("synthetic rotation failure");
  }).code, "VIEW_UPDATE_FAILED");
  assert.deepEqual(state.snapshot(), before);
  assert.deepEqual(state.undoInfo(), history);
  const result = state.rotate(first.id, 90, (record) => {
    for (const nested of [
      () => state.add([10, 0], 0), () => state.move(first.id, [5, 0]),
      () => state.rotate(first.id, 180), () => state.remove(first.id), () => state.undo(),
    ]) assert.equal(nested().code, "VIEW_UPDATE_IN_PROGRESS");
    record.heading_deg = 180;
    record.center_m[0] = 100;
    record.dimensions_m.width = 200;
  });
  assert.equal(result.ok, true);
  result.record.heading_deg = 270;
  result.record.center_m[0] = 300;
  assert.deepEqual(state.get(first.id), { ...first, heading_deg: 90 });
  assert.equal(state.undoInfo().count, history.count + 1);
});

test("회전·이동·삭제를 역순으로 되돌리고 회전 Undo 실패는 방향·모델·순서·이력을 보존한다", () => {
  const state = createTrialState(mixedInputs());
  state.add([-15, 0], 0);
  const truck = state.add([0, 0], 0, undefined, "synthetic-fire-engine").record;
  state.add([15, 0], 0);
  const original = state.snapshot();
  assert.equal(state.rotate(truck.id, 90).ok, true);
  const rotated = state.snapshot();
  assert.equal(state.move(truck.id, [0, 10]).ok, true);
  assert.equal(state.get(truck.id).heading_deg, 90, "회전 뒤 이동은 방향을 유지한다");
  assert.equal(state.remove(truck.id).ok, true);
  assert.equal(state.undo().operation, EDIT_KIND.DELETE);
  assert.equal(state.undo().operation, EDIT_KIND.MOVE);
  assert.deepEqual(state.snapshot(), rotated);
  const history = state.undoInfo();
  assert.equal(state.undo((request) => {
    assert.equal(request.kind, EDIT_KIND.ROTATE);
    assert.equal(request.index, 1);
    assert.deepEqual(request.record, truck);
    assert.deepEqual(request.target, original.placements);
    assert.equal(state.rotate(truck.id, 180).code, "VIEW_UPDATE_IN_PROGRESS");
    request.record.heading_deg = 180;
    request.target.length = 0;
    throw new Error("synthetic rotation undo failure");
  }).code, UNDO_ERROR.VIEW_UNDO_FAILED);
  assert.deepEqual(state.snapshot(), rotated);
  assert.deepEqual(state.undoInfo(), history);
  assert.equal(state.undo().operation, EDIT_KIND.ROTATE);
  assert.deepEqual(state.snapshot(), original);
});
