import assert from 'node:assert/strict';
import test from 'node:test';
import { bindTimeOfDayControls, validateTimePeriod } from './time-controls.js';

function fixture() {
  const applied = [], failures = [], duringApply = [];
  let rejected = null, onApply = null;
  const nodes = new Map(['morning', 'day', 'evening', 'night'].map(period => {
    const handlers = new Map(), attributes = new Map();
    return [`time-${period}`, {
      value: period, disabled: true,
      setAttribute(name, value) { attributes.set(name, value); },
      getAttribute(name) { return attributes.get(name); },
      addEventListener(type, callback) { handlers.set(type, callback); },
      removeEventListener(type, callback) { if (handlers.get(type) === callback) handlers.delete(type); },
      dispatch(type) { handlers.get(type)?.(); },
      get listeners() { return handlers.size; },
    }];
  }));
  const ui = bindTimeOfDayControls({
    root: { querySelector: selector => nodes.get(selector.slice(1)) },
    applyTimeOfDay(period) {
      duringApply.push(ui.getPeriod());
      assert.ok([...nodes.values()].every(button => button.disabled), '적용 도중 재입력 방지');
      if (period === rejected) throw new Error('장면 적용 실패');
      onApply?.();
      applied.push(period);
    },
    onFailure: error => failures.push(error),
  });
  return { ui, nodes, applied, failures, duringApply,
    click(period) { nodes.get(`time-${period}`).dispatch('click'); },
    reject(period) { rejected = period; },
    onApply(callback) { onApply = callback; },
  };
}

function assertSelection(f, expected) {
  assert.equal(f.ui.getPeriod(), expected);
  for (const [id, button] of f.nodes) {
    assert.equal(button.value, id.slice(5));
    assert.equal(button.getAttribute('aria-pressed'), String(id === `time-${expected}`));
  }
}

test('낮으로 시작하며 적용 성공 뒤에만 선택을 확정하고 같은 시간대는 다시 적용하지 않는다', () => {
  const f = fixture();
  assertSelection(f, 'day');
  assert.ok([...f.nodes.values()].every(button => !button.disabled));
  assert.deepEqual(f.applied, []);
  f.click('morning');
  assertSelection(f, 'morning');
  assert.deepEqual(f.duringApply, ['day']);
  f.click('morning');
  assert.deepEqual(f.applied, ['morning']);
  f.click('evening'); f.click('night'); f.click('day');
  assert.deepEqual(f.applied, ['morning', 'evening', 'night', 'day']);
  assertSelection(f, 'day');
});

test('적용 실패와 잘못된 값은 기존 선택·버튼 값·접근성 상태를 복원한다', () => {
  const f = fixture(); f.click('evening');
  f.reject('night'); f.click('night');
  assertSelection(f, 'evening');
  const morning = f.nodes.get('time-morning');
  morning.value = 'invalid'; morning.setAttribute('aria-pressed', 'true');
  f.click('morning');
  assertSelection(f, 'evening');
  assert.deepEqual(f.applied, ['evening']);
  assert.equal(f.failures.length, 2);
  assert.ok(f.failures[1] instanceof RangeError);
  assert.ok([...f.nodes.values()].every(button => !button.disabled));
});

test('저장 중·비활성 버튼·적용 도중 재입력은 장면과 선택을 변경하지 않는다', () => {
  const f = fixture(); f.ui.setBusy(true);
  assert.ok([...f.nodes.values()].every(button => button.disabled));
  f.nodes.get('time-night').setAttribute('aria-pressed', 'true');
  f.click('night');
  assertSelection(f, 'day');
  assert.deepEqual(f.applied, []);
  f.ui.setBusy(false);
  f.nodes.get('time-morning').disabled = true;
  f.click('morning');
  assertSelection(f, 'day');
  f.onApply(() => f.click('night'));
  f.click('evening');
  assertSelection(f, 'evening');
  assert.deepEqual(f.applied, ['evening']);
  assert.throws(() => f.ui.setBusy('false'), TypeError);
});

test('종료 시 이벤트를 해제하고 이후 대기 해제·클릭으로 다시 활성화하지 않는다', () => {
  const f = fixture(); f.click('night');
  f.ui.dispose(); f.ui.dispose(); f.ui.setBusy(false); f.click('day');
  assertSelection(f, 'night');
  assert.deepEqual(f.applied, ['night']);
  assert.ok([...f.nodes.values()].every(button => button.disabled && button.listeners === 0));
});

test('필수 적용 함수나 버튼이 없으면 바인딩을 거부한다', () => {
  assert.throws(() => bindTimeOfDayControls({ root: {} }), TypeError);
  assert.throws(() => bindTimeOfDayControls({ root: { querySelector: () => null }, applyTimeOfDay() {} }), /time-morning/);
});

test('시나리오 시간대는 적용 성공 뒤 버튼·촬영 조건을 함께 복원하고 실패하면 기존 선택을 보존한다', () => {
  const f = fixture();
  f.ui.restorePeriod('night');
  assertSelection(f, 'night');
  assert.deepEqual(f.applied, ['night']);
  f.ui.restorePeriod('night');
  assert.deepEqual(f.applied, ['night']);
  assert.throws(() => validateTimePeriod('sunset'), RangeError);
  assert.throws(() => f.ui.restorePeriod(null), RangeError);
  assertSelection(f, 'night');
  f.reject('morning');
  assert.throws(() => f.ui.restorePeriod('morning'), /장면 적용 실패/);
  assertSelection(f, 'night');
  assert.ok([...f.nodes.values()].every(button => !button.disabled));
  f.ui.setBusy(true);
  assert.throws(() => f.ui.restorePeriod('day'), /마친 뒤/);
  f.ui.dispose();
  assert.throws(() => f.ui.restorePeriod('day'), /마친 뒤/);
  assertSelection(f, 'night');
});
