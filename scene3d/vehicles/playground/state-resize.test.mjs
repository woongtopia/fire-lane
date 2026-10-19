import assert from "node:assert/strict";
import test from "node:test";
import { createTrialState } from "./state.js";
import { EDIT_KIND, UNDO_ERROR } from "../../core/history.js";
import { syntheticTrialRoad } from "../../fixtures/trial-road.js";

// 치수 편집·배치 거부·Undo 검사 전용 합성 자료다. 현장 배치 검증이 아니다.
const box = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]];
const road = (halfWidth) => [{ width_display: { status: "GIS_DERIVED_MIN_WIDTH", width_m: halfWidth * 2,
  polygons: [[box(-halfWidth, -40, halfWidth, 40)]] } }];
const inputs = () => ({
  site: { bounds: [-40, -40, 40, 40], buildings: [], roads: syntheticTrialRoad([-40, -40, 40, 40]) },
  profiles: [
    { model_id: "synthetic-car", dimensions_m: { length: 4, body_width: 2, mirror_width: 2.1, height: 1.6 } },
    { model_id: "fire-engine-light-pump-v1", size_basis: "BODY_ONLY",
      dimensions_m: { length: 5.2, body_width: 1.9, height: 2.8 } },
  ],
});
const untouched = (state) => ({ snapshot: state.snapshot(), history: state.undoInfo() });
const assertUntouched = (state, expected) => {
  assert.deepEqual(state.snapshot(), expected.snapshot);
  assert.deepEqual(state.undoInfo(), expected.history);
};
const neverApply = () => assert.fail("거부·같은 크기·미리보기는 화면을 확정하지 않는다");

test("회전된 상자 크기를 세 축·기록·화면 콜백에 같이 적용하고 위치·방향·순서를 유지한다", () => {
  const state = createTrialState(inputs());
  state.add([-20, 0], 0);
  const cube = state.addObstacle([5, 8], 2).record;
  state.rotate(cube.id, 33);
  state.add([20, 0], 0);
  const before = untouched(state), original = state.get(cube.id);
  assert.deepEqual(state.checkObstacleResize(cube.id, 4), { ok: true });
  assertUntouched(state, before);
  let applied;
  const result = state.resizeObstacle(cube.id, 4, (record) => { applied = record; });
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.deepEqual(applied, { ...original, dimensions_m: { length: 4, width: 4, height: 4 } });
  assert.deepEqual(result.record, applied);
  assert.deepEqual(state.snapshot().placements[1], applied);
  assert.deepEqual(state.undoInfo(), { ...before.history, count: before.history.count + 1,
    next: { kind: EDIT_KIND.RESIZE, placementId: cube.id } });
  assert.equal(state.undo((request) => {
    assert.equal(request.kind, EDIT_KIND.RESIZE);
    assert.equal(request.index, 1);
    assert.deepEqual(request.record, original);
    assert.deepEqual(request.target, before.snapshot.placements);
  }).operation, EDIT_KIND.RESIZE);
  assertUntouched(state, before);
});

test("미리보기 취소와 같은 크기는 기존 치수·자세·Undo를 그대로 유지한다", () => {
  const state = createTrialState(inputs()), cube = state.addObstacle([3, 7], 2).record;
  state.rotate(cube.id, 47);
  const before = untouched(state), record = state.get(cube.id);
  for (const size of [3, 5, 1.25]) {
    assert.deepEqual(state.checkObstacleResize(cube.id, size), { ok: true });
    assertUntouched(state, before);
  }
  assert.deepEqual(state.resizeObstacle(cube.id, 2, neverApply), { ok: true, record, changed: false });
  assertUntouched(state, before);
  assert.equal(state.undo().operation, EDIT_KIND.ROTATE, "취소·동일 치수는 이전 조작을 가리지 않는다");
});

test("잘못된 치수·없는 객체·고정 차량 제원은 크기 편집을 거부한다", () => {
  const state = createTrialState(inputs()), cube = state.addObstacle([0, 0], 2).record;
  const car = state.add([10, 0], 0).record;
  const fire = state.add([-10, 0], 0, undefined, "fire-engine-light-pump-v1").record;
  const before = untouched(state);
  for (const size of [null, undefined, "3", true, {}, [], 0, -1, NaN, Infinity, -Infinity]) {
    assert.equal(state.checkObstacleResize(cube.id, size).code, "INVALID_OBSTACLE_SIZE");
    assert.equal(state.resizeObstacle(cube.id, size, neverApply).code, "INVALID_OBSTACLE_SIZE");
    assertUntouched(state, before);
  }
  for (const vehicle of [car, fire]) {
    assert.equal(state.checkObstacleResize(vehicle.id, 3).code, "OBSTACLE_RESIZE_ONLY");
    assert.equal(state.resizeObstacle(vehicle.id, 3, neverApply).code, "OBSTACLE_RESIZE_ONLY");
  }
  assert.equal(state.resizeObstacle("missing", 3, neverApply).code, "UNKNOWN_TRIAL_OBSTACLE");
  assertUntouched(state, before);
});

test("상자 확대는 건물·일반차량·소방차·다른 상자 접촉과 화면 이탈을 거부한다", () => {
  for (const [kind, expectedCode] of [
    ["building", "OVERLAP_BUILDING"], ["car", "OVERLAP_TRIAL_VEHICLE"],
    ["fire", "OVERLAP_TRIAL_VEHICLE"], ["cube", "OVERLAP_TRIAL_OBSTACLE"],
    ["bounds", "OUT_OF_TRIAL_BOUNDS"],
  ]) {
    const data = inputs();
    if (kind === "building") data.site.buildings = [{ polygons: [[box(2, -1, 4, 1)]] }];
    if (kind === "bounds") data.site.bounds = [-1.5, -5, 1.5, 5];
    const state = createTrialState(data), cube = state.addObstacle([0, 0], 2).record;
    if (kind === "car") assert.equal(state.add([3, 0], 0).ok, true);
    if (kind === "fire") assert.equal(state.add([2.9, 0], 0, undefined, "fire-engine-light-pump-v1").ok, true);
    if (kind === "cube") assert.equal(state.addObstacle([3, 0], 2).ok, true);
    const before = untouched(state);
    assert.equal(state.checkObstacleResize(cube.id, 4).code, expectedCode, kind);
    assert.equal(state.resizeObstacle(cube.id, 4, neverApply).code, expectedCode, kind);
    assertUntouched(state, before);
    assert.equal(state.undo().operation, EDIT_KIND.ADD, "거부는 기존 Undo를 유지한다");
  }
});

test("회전된 상자의 확대한 외곽 전체로 도로 이탈을 검사하고 자기 자신과는 충돌하지 않는다", () => {
  const data = inputs();
  data.site.roads = road(2);
  const state = createTrialState(data), cube = state.addObstacle([0, 0], 2).record;
  assert.equal(state.rotate(cube.id, 45).ok, true);
  const before = untouched(state);
  assert.equal(state.checkObstacle([0, 0], 3).ok, false, "새 객체 검사는 기존 객체와 겹친다");
  assert.equal(state.checkObstacleResize(cube.id, 3).code, "OUTSIDE_ROAD",
    "북 0도면 4m 도로에 들어가지만 현재 45도 외곽은 벗어난다");
  assert.equal(state.resizeObstacle(cube.id, 3, neverApply).code, "OUTSIDE_ROAD");
  assertUntouched(state, before);
  assert.equal(state.resizeObstacle(cube.id, 2.5).ok, true);
  assert.equal(state.get(cube.id).heading_deg, 45);
  assert.equal(state.resizeObstacle(cube.id, 1.5).ok, true);
  assert.deepEqual(state.get(cube.id).dimensions_m, { length: 1.5, width: 1.5, height: 1.5 });
});

test("크기 변경 뒤 새 치수로 다른 객체 충돌·이동·회전을 검사한다", () => {
  const state = createTrialState(inputs()), cube = state.addObstacle([0, 0], 2).record;
  assert.equal(state.checkObstacle([3, 0], 2).ok, true);
  assert.equal(state.resizeObstacle(cube.id, 4).ok, true);
  assert.equal(state.checkObstacle([3, 0], 2).code, "OVERLAP_TRIAL_OBSTACLE");
  state.addObstacle([8, 0], 2);
  const before = untouched(state);
  assert.equal(state.move(cube.id, [5, 0], neverApply).code, "OVERLAP_TRIAL_OBSTACLE");
  assertUntouched(state, before);
  assert.equal(state.resizeObstacle(cube.id, 2).ok, true);
  assert.equal(state.move(cube.id, [5, 0]).ok, true);
  assert.equal(state.rotate(cube.id, 45).ok, true);
});

test("크기 적용 화면 실패는 기록·이력을 보존하고 재시도할 수 있다", () => {
  const state = createTrialState(inputs()), cube = state.addObstacle([3, 4], 2).record;
  state.rotate(cube.id, 29);
  const before = untouched(state);
  assert.equal(state.resizeObstacle(cube.id, 3, (record) => {
    record.dimensions_m.length = 100;
    record.center_m[0] = 100;
    record.heading_deg = 180;
    throw new Error("synthetic resize view failure");
  }).code, "VIEW_UPDATE_FAILED");
  assertUntouched(state, before);
  assert.equal(state.resizeObstacle(cube.id, 3).ok, true);
  assert.equal(state.undo().operation, EDIT_KIND.RESIZE);
  assertUntouched(state, before);
});

test("크기 변경 콜백의 중첩 편집과 복사본 변형은 확정 기록·이력을 오염시키지 않는다", () => {
  const state = createTrialState(inputs()), cube = state.addObstacle([3, 4], 2).record;
  const history = state.undoInfo();
  const result = state.resizeObstacle(cube.id, 3, (record) => {
    for (const nested of [
      () => state.resizeObstacle(cube.id, 4), () => state.move(cube.id, [8, 8]),
      () => state.rotate(cube.id, 45), () => state.remove(cube.id), () => state.undo(),
      () => state.addObstacle([-10, 0], 1), () => state.add([10, 0], 0),
      () => state.setRoads(road(1)),
    ]) assert.equal(nested().code, "VIEW_UPDATE_IN_PROGRESS");
    record.dimensions_m.width = 100;
    record.center_m[0] = 100;
    record.heading_deg = 180;
  });
  assert.equal(result.ok, true);
  result.record.dimensions_m.height = 100;
  const snapshot = state.snapshot();
  snapshot.placements[0].dimensions_m.length = 100;
  assert.deepEqual(state.get(cube.id), { ...cube, dimensions_m: { length: 3, width: 3, height: 3 } });
  assert.equal(state.undoInfo().count, history.count + 1);
  assert.equal(state.move(cube.id, [6, 6], () => {
    assert.equal(state.resizeObstacle(cube.id, 4).code, "VIEW_UPDATE_IN_PROGRESS");
  }).ok, true);
});

test("크기·이동·회전·삭제를 역순으로 Undo하며 실패한 크기 Undo도 순서와 이력을 보존한다", () => {
  const state = createTrialState(inputs());
  state.add([-20, 0], 0);
  const cube = state.addObstacle([0, 0], 2).record;
  state.add([20, 0], 0);
  const checkpoints = [];
  for (const [kind, action] of [
    [EDIT_KIND.MOVE, () => state.move(cube.id, [2, 3])],
    [EDIT_KIND.ROTATE, () => state.rotate(cube.id, 31)],
    [EDIT_KIND.RESIZE, () => state.resizeObstacle(cube.id, 4)],
    [EDIT_KIND.MOVE, () => state.move(cube.id, [2, 10])],
    [EDIT_KIND.ROTATE, () => state.rotate(cube.id, 65)],
    [EDIT_KIND.DELETE, () => state.remove(cube.id)],
  ]) {
    checkpoints.push({ kind, before: untouched(state) });
    assert.equal(action().ok, true, kind);
  }
  for (const { kind, before } of checkpoints.reverse()) {
    if (kind === EDIT_KIND.RESIZE) {
      const resized = untouched(state);
      assert.equal(state.undo((request) => {
        assert.equal(request.kind, EDIT_KIND.RESIZE);
        assert.equal(request.index, 1);
        assert.deepEqual(request.target, before.snapshot.placements);
        assert.equal(state.resizeObstacle(cube.id, 1).code, "VIEW_UPDATE_IN_PROGRESS");
        request.record.dimensions_m.length = 300;
        request.target.length = 0;
        throw new Error("synthetic resize undo failure");
      }).code, UNDO_ERROR.VIEW_UNDO_FAILED);
      assertUntouched(state, resized);
    }
    assert.equal(state.undo().operation, kind);
    assertUntouched(state, before);
  }
  assert.deepEqual(state.get(cube.id), cube);
});

test("축소 후 도로 표시를 바꿔도 Undo가 도로 밖으로 나가는 이전 크기를 복원하지 않는다", () => {
  const data = inputs();
  data.site.roads = road(5);
  const state = createTrialState(data), cube = state.addObstacle([0, 0], 4).record;
  assert.equal(state.resizeObstacle(cube.id, 2).ok, true);
  assert.equal(state.setRoads(road(1.5)).ok, true);
  const before = untouched(state);
  assert.equal(state.undo(neverApply).code, "OUTSIDE_ROAD");
  assertUntouched(state, before);
  assert.equal(state.setRoads(road(5)).ok, true);
  assert.equal(state.undo().operation, EDIT_KIND.RESIZE);
  assert.deepEqual(state.get(cube.id), cube);
});
