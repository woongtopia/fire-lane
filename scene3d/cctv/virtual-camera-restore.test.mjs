import assert from 'node:assert/strict';
import test from 'node:test';
import { createVirtualCameraState } from './virtual-camera-state.js';
import { syntheticTrialRoad } from '../fixtures/trial-road.js';

const make = overrides => createVirtualCameraState({ roads: syntheticTrialRoad([-10, -10, 10, 10]),
  firstNumber: 105, sessionId: 'current-session', bounds: [-20, -20, 20, 20], ...overrides });
const read = state => ({ records: state.list(), undo: state.historyInfo() });

test('가상 CCTV 복원은 저장 ID·번호·설치 세션을 보존하고 새 설치 번호와 Undo를 이어간다', () => {
  const source = make({ sessionId: 'saved-session' });
  const a = source.add([0, 0], 90).record;
  source.add([5, 0], 180);
  const saved = source.list(), state = make();
  state.add([-5, 0], 0);
  const before = read(state), prepared = state.prepareRestore(saved);
  assert.equal(prepared.ok, true);
  assert.deepEqual(read(state), before);
  prepared.records[0].position[0] = 100;
  saved[0].position[0] = 200;
  prepared.commit();
  assert.deepEqual(state.list(), source.list());
  assert.equal(state.historyInfo().count, 0);
  assert.equal(state.move(a.id, [1, 1]).ok, true);
  assert.equal(state.rotate(a.id, 45).ok, true);
  assert.equal(state.remove(a.id).ok, true);
  for (let i = 0; i < 3; i++) assert.equal(state.undo().ok, true);
  assert.deepEqual(state.list(), source.list());
  const next = state.add([-5, 0], 0).record;
  assert.equal(next.number, 107);
  assert.equal(next.display_number, 3);
  assert.equal(next.id, 'virtual-cctv-current-session-107');
  prepared.commit();
  assert.equal(state.list().length, 3);
});

test('가상 CCTV의 중복 ID·저장 번호·표시 번호·잘못된 세션 및 위치는 복원을 거부한다', () => {
  const state = make(), a = state.add([0, 0], 0).record, before = read(state);
  const second = { ...a, number: 106, display_number: 2, id: 'virtual-cctv-current-session-106', position: [2, 0] };
  for (const values of [null, [null], [a, a], [a, { ...second, display_number: 1 }],
    [a, { ...second, id: 'virtual-cctv-other-105', session_id: 'other', number: 105 }],
    [{ ...a, number: 1 }], [{ ...a, id: 'unrelated' }], [{ ...a, session_id: '' }],
    [{ ...a, heading_deg: NaN }], [{ ...a, position: [11, 0] }], [{ ...a, position: [20, 0] }]]) {
    assert.equal(state.prepareRestore(values).ok, false);
    assert.deepEqual(read(state), before);
  }
  assert.equal(state.add([2, 0], 0).record.number, 106);
});

test('가상 CCTV 건물 검사를 유지하고 저장 도로 교체는 commit에서만 적용한다', () => {
  const state = make({ buildings: [{ polygons: [[[[3, 3], [5, 3], [5, 5], [3, 5], [3, 3]]]] }] });
  const a = state.add([0, 0], 0).record, before = read(state);
  assert.equal(state.prepareRestore([{ ...a, position: [4, 4] }]).code, 'OVERLAP_BUILDING');
  assert.deepEqual(read(state), before);
  const prepared = state.prepareRestore([a], { roads: syntheticTrialRoad([-2, -2, 2, 2]) });
  assert.equal(prepared.ok, true);
  assert.equal(state.check([8, 0]).ok, true);
  prepared.commit();
  assert.equal(state.check([8, 0]).code, 'OUTSIDE_ROAD');
});

test('복원된 표시 번호의 최대치를 넘는 새 설치는 기록을 변경하지 않고 거부한다', () => {
  const state = make(), a = state.add([0, 0], 0).record;
  const prepared = state.prepareRestore([{ ...a, display_number: 999999 }]);
  assert.equal(prepared.ok, true);
  prepared.commit();
  const before = read(state);
  assert.equal(state.add([2, 0], 0).code, 'CAMERA_NUMBER_EXHAUSTED');
  assert.deepEqual(read(state), before);
});
