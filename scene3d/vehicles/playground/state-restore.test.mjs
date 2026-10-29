import assert from 'node:assert/strict';
import test from 'node:test';
import { createTrialState } from './state.js';
import { syntheticTrialRoad } from '../../fixtures/trial-road.js';

const inputs = () => ({
  site: { bounds: [-40, -40, 40, 40], buildings: [], roads: syntheticTrialRoad([-30, -30, 30, 30]) },
  profiles: [{ model_id: 'car', short_name: '차량', dimensions_m: { length: 4, mirror_width: 2, height: 2 },
    source: { kind: 'SYNTHETIC', note: 'current catalog' } }],
});
const read = state => ({ snapshot: state.snapshot(), undo: state.undoInfo() });

test('복원 준비는 기존 상태와 Undo를 보존하며 확정 후 ID·크기·위치·방향을 그대로 편집한다', () => {
  const source = createTrialState(inputs());
  const a = source.add([0, 0], 35).record;
  const b = source.addObstacle([10, 0], 2).record;
  source.rotate(b.id, 65);
  source.resizeObstacle(b.id, 3);
  const saved = source.snapshot().placements;
  const state = createTrialState(inputs());
  state.addObstacle([-10, 0], 1);
  const before = read(state), prepared = state.prepareRestore(saved);
  assert.equal(prepared.ok, true);
  assert.deepEqual(read(state), before, '준비·취소 단계에서는 기존 기록이 바뀌지 않는다');
  prepared.records[0].center_m[0] = 300;
  saved[0].center_m[0] = 500;
  prepared.commit();
  assert.deepEqual(state.snapshot().placements, source.snapshot().placements, '입력·화면 후보와 내부 기록을 공유하지 않는다');
  assert.equal(state.undoInfo().count, 0);
  const restored = state.snapshot();
  assert.equal(state.move(a.id, [0, 10]).ok, true);
  assert.equal(state.rotate(a.id, 120).ok, true);
  assert.equal(state.remove(b.id).ok, true);
  assert.equal(state.undo().ok, true);
  assert.equal(state.undo().ok, true);
  assert.equal(state.undo().ok, true);
  assert.deepEqual(state.snapshot(), restored);
  assert.equal(state.addObstacle([-10, 0], 1).record.id, 'trial-obstacle-3');
  prepared.commit();
  assert.equal(state.snapshot().placements.length, 3, '동일 commit은 다시 장면을 덮어쓰지 않는다');
});

test('변조된 차량 고정 치수·역할·모델, 상자 치수와 중복 ID는 기존 상태를 바꾸지 않는다', () => {
  const state = createTrialState(inputs());
  const car = state.add([0, 0], 0).record, cube = state.addObstacle([10, 0], 2).record;
  const before = read(state);
  const invalid = [
    null, [null], [{ ...car, model_id: 'unknown' }],
    [{ ...car, dimensions_m: { ...car.dimensions_m, width: 1 } }],
    [{ ...car, object_role: 'fire_engine' }], [{ ...car, size_basis: 'BODY_ONLY' }],
    [{ ...car, id: 'trial-vehicle-01' }], [{ ...car, heading_deg: 360 }],
    [{ ...cube, dimensions_m: { length: 2, width: 1, height: 2 } }],
    [{ ...cube, dimensions_m: { length: 0, width: 0, height: 0 } }],
    [{ ...cube, dimensions_m: { length: Infinity, width: Infinity, height: Infinity } }],
    [car, { ...car, center_m: [20, 0] }],
  ];
  for (const values of invalid) {
    assert.equal(state.prepareRestore(values).ok, false);
    assert.deepEqual(read(state), before);
  }
  assert.equal(state.addObstacle([-10, 0], 1).record.id, 'trial-obstacle-3');
});

test('도로·건물·장면 범위·복원 객체끼리의 충돌을 현재 배치와 별도로 검사한다', () => {
  const data = inputs();
  data.site.buildings = [{ polygons: [[[[14, 14], [18, 14], [18, 18], [14, 18], [14, 14]]]] }];
  const state = createTrialState(data), record = state.addObstacle([0, 0], 2).record;
  const before = read(state);
  for (const [center, code] of [[[35, 0], 'OUTSIDE_ROAD'], [[40, 0], 'OUT_OF_TRIAL_BOUNDS'], [[16, 16], 'OVERLAP_BUILDING']]) {
    assert.equal(state.prepareRestore([{ ...record, center_m: center }]).code, code);
    assert.deepEqual(read(state), before);
  }
  assert.equal(state.prepareRestore([record, { ...record, id: 'trial-obstacle-2', center_m: [2, 0] }]).code,
    'OVERLAP_TRIAL_OBSTACLE');
  assert.equal(state.prepareRestore([record]).ok, true, '현재 배치 자신과 겹친다고 거부하지 않는다');
});

test('복원용 도로는 준비 중 현재 검사에 영향을 주지 않고 commit에서 함께 바뀐다', () => {
  const state = createTrialState(inputs());
  const record = state.addObstacle([0, 0], 2).record;
  const before = read(state), narrow = syntheticTrialRoad([-5, -5, 5, 5]);
  const prepared = state.prepareRestore([record], { roads: narrow });
  assert.equal(prepared.ok, true);
  assert.equal(state.checkObstacle([20, 0], 1).ok, true);
  assert.deepEqual(read(state), before);
  prepared.commit();
  assert.equal(state.checkObstacle([20, 0], 1).code, 'OUTSIDE_ROAD');
  assert.equal(state.prepareRestore([record], { roads: null }).ok, false);
});

test('불러올 파일의 모델 출처·임의 필드는 신뢰하지 않고 현재 카탈로그 출처로 재구성한다', () => {
  const state = createTrialState(inputs()), car = state.add([0, 0], 0).record;
  const prepared = state.prepareRestore([{ ...car, model_source: { note: 'forged' }, token: 'not a scene field' }]);
  assert.equal(prepared.ok, true);
  prepared.commit();
  assert.deepEqual(state.get(car.id).model_source, inputs().profiles[0].source);
  assert.equal(Object.hasOwn(state.get(car.id), 'token'), false);
});

test('복원된 큰 ID는 정밀도를 잃은 중복 번호를 발급하지 않는다', () => {
  const state = createTrialState(inputs()), cube = state.addObstacle([0, 0], 1).record;
  const prepared = state.prepareRestore([{ ...cube, id: `trial-obstacle-${Number.MAX_SAFE_INTEGER - 1}` }]);
  assert.equal(prepared.ok, true);
  prepared.commit();
  const before = read(state);
  assert.equal(state.addObstacle([5, 0], 1).code, 'OBJECT_ID_EXHAUSTED');
  assert.equal(state.add([5, 0], 0).code, 'OBJECT_ID_EXHAUSTED');
  assert.deepEqual(read(state), before);
});
