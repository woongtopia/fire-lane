import assert from 'node:assert/strict';
import test from 'node:test';
import { bindWeatherControls, validateWeatherSessionState } from './weather-controls.js';

function events(target = {}) {
  const handlers = new Map();
  return Object.assign(target, {
    addEventListener(type, callback) { handlers.set(type, callback); },
    removeEventListener(type, callback) { if (handlers.get(type) === callback) handlers.delete(type); },
    dispatch(type) { handlers.get(type)?.(); },
  });
}

function fixture() {
  let nextFrame = 1, observer, rejectMode = null, rejectPhase = false;
  const pending = new Map(), failures = [], applied = [], phases = [], layoutEvents = [];
  const win = events({
    requestAnimationFrame(callback) { const id = nextFrame++; pending.set(id, callback); return id; },
    cancelAnimationFrame(id) { pending.delete(id); },
    ResizeObserver: class {
      observed = []; disconnected = false;
      constructor(callback) { this.callback = callback; observer = this; }
      observe(element) { this.observed.push(element); }
      disconnect() { this.disconnected = true; }
    },
  });
  const doc = events({ hidden: false, defaultView: win });
  const nodes = new Map(['weather-mode', 'weather-strength', 'weather-strength-value', 'weather-animate']
    .map(id => [id, events({ value: '', textContent: '', checked: false, disabled: true })]));
  const cardBox = { left: 800, top: 300, width: 500, height: 360 };
  nodes.set('preview-card', { hidden: false, getBoundingClientRect() {
    layoutEvents.push({ type: 'measure', id: 'preview-card' }); return cardBox;
  } });
  nodes.set('preview-body', events());
  const canvases = ['weather-scene-overlay', 'weather-preview-overlay'].map((id, index) => {
    const context = { clears: 0, strokes: 0, fills: 0, clearRegions: [],
      clearRect(...rect) { this.clears++; this.clearRegions.push(rect); layoutEvents.push({ type: 'clear', id }); }, stroke() { this.strokes++; }, fill() { this.fills++; },
      save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {}, arc() {},
    };
    const box = { left: index ? 810 : 10, top: index ? 310 : 20, width: index ? 480 : 1200, height: index ? 270 : 800 };
    const parentElement = { getBoundingClientRect() { layoutEvents.push({ type: 'measure', id }); return box; } };
    const canvas = { hidden: true, width: 0, height: 0, parentElement, getContext: () => context };
    nodes.set(id, canvas);
    return { canvas, context, box };
  });
  const ui = bindWeatherControls({ root: { ownerDocument: doc, querySelector: selector => nodes.get(selector.slice(1)) },
    applyWeather(state) { if (state.mode === rejectMode) throw new Error('장면 적용 실패'); applied.push(state); },
    applyPhase(phase) { if (rejectPhase) throw new Error('잔물결 위상 실패'); phases.push(phase); },
    onFailure: error => failures.push(error),
  });
  return { ui, doc, nodes, applied, phases, failures, canvases, pending, cardBox, layoutEvents,
    get observer() { return observer; },
    reject(mode) { rejectMode = mode; },
    rejectPhase(value = true) { rejectPhase = value; },
    tick(timestamp) { const callbacks = [...pending.values()]; pending.clear(); for (const callback of callbacks) callback(timestamp); },
    change(mode) { nodes.get('weather-mode').value = mode; nodes.get('weather-mode').dispatch('change'); },
    strength(amount) { nodes.get('weather-strength').value = String(amount); nodes.get('weather-strength').dispatch('input'); nodes.get('weather-strength').dispatch('change'); },
    animate(value) { nodes.get('weather-animate').checked = value; nodes.get('weather-animate').dispatch('change'); },
  };
}

test('맑음은 애니메이션 없이 시작하고 비·눈은 선택한 기본 강도 50%로 적용한다', () => {
  const f = fixture();
  assert.equal(f.ui.getSnapshot().mode, 'clear');
  assert.equal(f.ui.getSnapshot().strength, 0);
  assert.equal(f.nodes.get('weather-strength').value, '50');
  assert.equal(f.nodes.get('weather-strength-value').textContent, '50%');
  assert.equal(f.nodes.get('weather-strength').disabled, true);
  assert.equal(f.pending.size, 0);
  assert.equal(f.applied.length, 0);
  f.change('rain');
  assert.equal(f.applied.length, 1);
  assert.equal(f.applied[0].strength, 0.5);
  assert.equal(f.pending.size, 1);
  assert.equal(f.nodes.get('weather-animate').disabled, false);
  for (const { canvas, context } of f.canvases) {
    assert.equal(canvas.hidden, false);
    assert.ok(context.strokes > 0);
  }
  f.change('rain');
  assert.equal(f.applied.length, 1, '같은 설정은 WebGL 장면을 다시 적용하지 않는다');
});

test('시나리오 날씨 복원은 강수 위상·선택 강도·정지 상태를 화면과 촬영에 함께 적용한다', () => {
  const source = fixture();
  source.change('rain'); source.strength(80); source.tick(0); source.tick(350); source.animate(false);
  const saved = JSON.parse(JSON.stringify(source.ui.getSessionState()));
  const restored = fixture();
  restored.ui.restoreSessionState(saved);
  assert.deepEqual(restored.ui.getSessionState(), saved);
  assert.deepEqual(restored.applied.at(-1), saved.weather);
  assert.equal(restored.nodes.get('weather-mode').value, 'rain');
  assert.equal(restored.nodes.get('weather-strength-value').textContent, '80%');
  assert.equal(restored.nodes.get('weather-animate').checked, false);
  assert.equal(restored.pending.size, 0);
  restored.tick(1000);
  assert.equal(restored.ui.getSnapshot().phase_s, saved.weather.phase_s);
  restored.change('clear');
  const clear = restored.ui.getSessionState();
  assert.equal(clear.weather.strength, 0);
  assert.equal(clear.preferredStrength, 0.8);
  const clearRestored = fixture();
  clearRestored.ui.restoreSessionState(clear);
  clearRestored.change('snow');
  assert.equal(clearRestored.ui.getSnapshot().strength, 0.8, '맑음에서도 다음 날씨용 강도를 보존한다');
  source.ui.dispose(); restored.ui.dispose(); clearRestored.ui.dispose();
});

test('시나리오 날씨의 잘못된 값·적용 실패는 이전 촬영 조건과 조작 상태를 보존한다', () => {
  const f = fixture(); f.change('snow'); f.strength(30);
  const before = f.ui.getSessionState(), calls = f.applied.length;
  for (const invalid of [null, {}, { ...before, animated: 'false' }, { ...before, preferredStrength: 0 },
    { ...before, weather: { ...before.weather, phase_s: -1 } },
    { ...before, weather: { ...before.weather, mode: 'clear' } },
    { ...before, preferredStrength: 0.7 }]) {
    assert.throws(() => validateWeatherSessionState(invalid));
    assert.throws(() => f.ui.restoreSessionState(invalid));
    assert.deepEqual(f.ui.getSessionState(), before);
    assert.equal(f.applied.length, calls);
  }
  const next = fixture(); next.change('rain'); next.animate(false);
  f.reject('rain');
  assert.throws(() => f.ui.restoreSessionState(next.ui.getSessionState()), /장면 적용 실패/);
  assert.deepEqual(f.ui.getSessionState(), before);
  assert.equal(f.nodes.get('weather-mode').value, 'snow');
  assert.equal(f.nodes.get('weather-strength-value').textContent, '30%');
  assert.equal(f.pending.size, 1);
  f.ui.setBusy(true);
  assert.throws(() => f.ui.restoreSessionState(before), /마친 뒤/);
  f.ui.dispose(); next.ui.dispose();
  assert.throws(() => f.ui.restoreSessionState(before), /마친 뒤/);
});

test('강수 표시를 최대 20fps로 갱신하고 촬영 스냅샷을 이후 프레임과 독립적으로 보존한다', () => {
  const f = fixture(); f.change('rain');
  const saved = f.ui.getSnapshot();
  const initialDraws = f.canvases.map(({ context }) => context.clears);
  f.tick(0); f.tick(20); f.tick(49);
  assert.deepEqual(f.canvases.map(({ context }) => context.clears), initialDraws);
  assert.equal(f.ui.getSnapshot().phase_s, 0);
  f.tick(50);
  assert.equal(f.ui.getSnapshot().phase_s, 0.05);
  assert.equal(saved.phase_s, 0);
  assert.throws(() => { saved.mode = 'snow'; }, TypeError);
  assert.deepEqual(f.canvases.map(({ context }) => context.clears), initialDraws.map((count, index) => count + (index ? 1 : 2)));
  assert.equal(f.applied.length, 1, '강수 애니메이션은 날씨 설정·조명을 매번 다시 적용하지 않는다');
  assert.equal(f.phases.length, 0, '첫 50ms에는 5fps 잔물결 갱신을 하지 않는다');
  assert.equal(f.pending.size, 1);
});

test('비 잔물결만 최대 5fps로 적용하고 정지·저장·숨김·종료 뒤에는 재생하지 않는다', () => {
  const f = fixture();f.change('rain');
  for (const time of [0, 50, 100, 150, 199]) f.tick(time);
  assert.equal(f.phases.length, 0);
  f.tick(200);assert.equal(f.phases.length, 1);assert.equal(f.phases[0], f.ui.getSnapshot().phase_s);
  for (const time of [250, 300, 350]) f.tick(time);
  assert.equal(f.phases.length, 1);
  f.tick(400);assert.equal(f.phases.length, 2);
  f.tick(1000);assert.equal(f.phases.length, 3, '느린 프레임 뒤에 밀린 렌더를 몰아서 실행하지 않는다');
  const pause = () => { const count=f.phases.length; f.tick(5000);assert.equal(f.phases.length,count); };
  f.animate(false);pause();assert.equal(f.phases.length,4,'수동 정지는 마지막 촬영 위상을 한 번 맞춘다');
  f.animate(true);f.ui.setBusy(true);pause();
  f.ui.setBusy(false);f.doc.hidden=true;f.doc.dispatch('visibilitychange');pause();
  f.doc.hidden=false;f.doc.dispatch('visibilitychange');f.tick(6000);f.tick(6200);
  assert.equal(f.phases.length, 5);
  f.change('snow');f.tick(6400);f.tick(6600);assert.equal(f.phases.length, 5, '눈 입자는 WebGL 잔물결을 갱신하지 않는다');
  f.change('rain');f.ui.dispose();pause();
});

test('잔물결 적용 실패는 촬영 위상을 확정하지 않고 재생을 멈춰 사유를 남긴다', () => {
  const f=fixture();f.change('rain');f.tick(0);f.tick(150);
  const previous=f.ui.getSnapshot();f.rejectPhase();f.tick(200);
  assert.deepEqual(f.ui.getSnapshot(),previous);
  assert.equal(f.phases.length,0);assert.equal(f.pending.size,0);
  assert.equal(f.nodes.get('weather-animate').checked,false);
  assert.match(f.failures[0].message,/잔물결 위상/);
  f.rejectPhase(false);f.animate(true);f.tick(1000);f.tick(1200);
  assert.equal(f.phases.length,1);
});

test('수동 정지는 마지막 잔물결과 강수·촬영 위상을 맞추고 동기화 실패도 재생을 멈춘다', () => {
  const f=fixture();f.change('rain');
  for(const time of [0,50,100,150,200,250,300,350])f.tick(time);
  const snapshot=f.ui.getSnapshot();
  assert.equal(f.phases.length,1);assert.equal(f.phases[0],0.2);
  assert.ok(snapshot.phase_s>f.phases[0]);
  f.animate(false);
  assert.equal(f.phases.at(-1),snapshot.phase_s);
  assert.deepEqual(f.ui.getSnapshot(),snapshot);assert.equal(f.pending.size,0);
  f.animate(false);assert.equal(f.phases.length,2,'이미 멈춘 상태에서는 중복 적용하지 않는다');
  f.animate(true);f.tick(1000);f.tick(1050);const beforeFailure=f.ui.getSnapshot();
  f.rejectPhase();f.animate(false);
  assert.deepEqual(f.ui.getSnapshot(),beforeFailure);
  assert.equal(f.pending.size,0);assert.equal(f.nodes.get('weather-animate').checked,false);
  assert.equal(f.phases.length,2);assert.match(f.failures.at(-1).message,/잔물결 위상/);
});

test('강도 드래그 중에는 숫자만 표시하고 놓을 때 장면을 한 번 적용한다', () => {
  const f = fixture(); f.change('rain');
  const slider = f.nodes.get('weather-strength');
  for (const value of ['60', '70', '80']) { slider.value = value; slider.dispatch('input'); }
  assert.equal(f.nodes.get('weather-strength-value').textContent, '80%');
  assert.equal(f.ui.getSnapshot().strength, 0.5);
  assert.equal(f.applied.length, 1);
  slider.dispatch('change');
  assert.equal(f.ui.getSnapshot().strength, 0.8);
  assert.equal(f.applied.length, 2);
});

test('움직임 정지·탭 숨김·저장 중에는 프레임이 멈추고 숨겨진 시간을 더하지 않는다', () => {
  const f = fixture(); f.change('snow'); f.tick(0); f.tick(100);
  const atPause = f.ui.getSnapshot();
  f.animate(false);
  assert.equal(f.pending.size, 0);
  assert.equal(f.canvases[0].canvas.hidden, false);
  f.tick(9000);
  assert.deepEqual(f.ui.getSnapshot(), atPause);
  f.animate(true); f.tick(10000); f.tick(10050);
  assert.equal(f.ui.getSnapshot().phase_s, 0.15000000000000002);
  f.doc.hidden = true; f.doc.dispatch('visibilitychange');
  assert.equal(f.pending.size, 0);
  const atHide = f.ui.getSnapshot();
  f.doc.hidden = false; f.doc.dispatch('visibilitychange'); f.tick(20000);
  assert.deepEqual(f.ui.getSnapshot(), atHide);
  f.ui.setBusy(true);
  assert.equal(f.pending.size, 0);
  for (const id of ['weather-mode', 'weather-strength', 'weather-animate']) assert.equal(f.nodes.get(id).disabled, true);
  f.change('fog'); f.strength(100); f.animate(false);
  assert.deepEqual(f.ui.getSnapshot(), atHide);
  assert.equal(f.nodes.get('weather-mode').value, 'snow');
  assert.equal(f.nodes.get('weather-strength').value, '50');
  assert.equal(f.nodes.get('weather-animate').checked, true);
  f.ui.setBusy(false);
  assert.equal(f.pending.size, 1);
  assert.equal(f.applied.length, 1);
});

test('정적 날씨·맑음은 강수 레이어와 프레임을 제거하며 선택 강도는 유지한다', () => {
  const f = fixture(); f.change('snow'); f.strength(80);
  f.change('overcast');
  assert.equal(f.pending.size, 0);
  assert.equal(f.ui.getSnapshot().strength, 0.8);
  assert.equal(f.nodes.get('weather-animate').disabled, true);
  assert.equal(f.nodes.get('weather-strength').disabled, false);
  assert.ok(f.canvases.every(({ canvas }) => canvas.hidden));
  f.change('clear');
  assert.equal(f.ui.getSnapshot().strength, 0);
  assert.equal(f.nodes.get('weather-strength').value, '80');
  f.change('rain');
  assert.equal(f.ui.getSnapshot().strength, 0.8);
  assert.equal(f.pending.size, 1);
});

test('잘못된 설정과 장면 적용 실패는 기존 설정·조작 화면·애니메이션을 보존한다', () => {
  const f = fixture(); f.change('rain'); f.tick(0); f.tick(50);
  const previous = f.ui.getSnapshot();
  f.reject('fog'); f.change('fog');
  assert.deepEqual(f.ui.getSnapshot(), previous);
  assert.equal(f.nodes.get('weather-mode').value, 'rain');
  assert.equal(f.pending.size, 1);
  f.strength('bad'); f.change('missing');
  assert.deepEqual(f.ui.getSnapshot(), previous);
  assert.equal(f.nodes.get('weather-strength').value, '50');
  assert.equal(f.failures.length, 3);
  assert.equal(f.applied.length, 1);
});

test('크기 변경은 두 레이어만 다시 그리고 종료하면 구독·프레임을 정리한다', () => {
  const f = fixture(); f.change('rain'); f.animate(false);
  assert.deepEqual(f.observer.observed, f.canvases.map(({ canvas }) => canvas.parentElement));
  const before = f.ui.getSnapshot();
  f.canvases[1].box.width = 640; f.canvases[1].box.height = 360;
  f.observer.callback();
  assert.equal(f.canvases[1].canvas.width, 640);
  assert.equal(f.canvases[1].canvas.height, 360);
  assert.deepEqual(f.ui.getSnapshot(), before);
  assert.equal(f.pending.size, 0);
  assert.equal(f.applied.length, 1);
  f.animate(true); f.ui.dispose(); f.ui.dispose();
  assert.equal(f.pending.size, 0);
  assert.equal(f.observer.disconnected, true);
  assert.ok(f.canvases.every(({ canvas }) => canvas.hidden));
  f.change('fog'); f.animate(true); f.doc.dispatch('visibilitychange'); f.observer.callback();
  assert.deepEqual(f.ui.getSnapshot(), before);
  assert.equal(f.pending.size, 0);
  assert.equal(f.applied.length, 1);
});

test('투명 CCTV 카드 뒤의 장면 강수를 지우고 정지 상태의 카드 이동·스크롤에도 갱신한다', () => {
  const f = fixture(); f.change('rain'); f.animate(false);
  const main = f.canvases[0].context, preview = f.canvases[1].context;
  assert.deepEqual(main.clearRegions.at(-1), [790, 280, 500, 360]);
  assert.deepEqual(preview.clearRegions.at(-1), [0, 0, 480, 270]);
  const before = f.ui.getSnapshot();
  f.cardBox.left = 600; f.ui.redraw();
  assert.deepEqual(main.clearRegions.at(-1), [590, 280, 500, 360]);
  const draws = preview.clears;
  f.nodes.get('preview-body').dispatch('scroll');
  assert.equal(preview.clears, draws + 1);
  f.nodes.get('preview-card').hidden = true; f.ui.redraw();
  assert.deepEqual(main.clearRegions.at(-1), [0, 0, 1200, 800]);
  assert.deepEqual(f.ui.getSnapshot(), before);
  assert.equal(f.pending.size, 0);
  assert.equal(f.applied.length, 1);
});

test('강수가 없으면 빈 레이어를 반복 측정·초기화하지 않고 다시 강수 표시할 때 현재 크기를 적용한다', () => {
  const f = fixture();
  const redraw = () => { f.ui.redraw(); f.nodes.get('preview-body').dispatch('scroll'); f.observer.callback(); };
  const initial = f.layoutEvents.length;
  for (let index = 0; index < 10; index++) redraw();
  assert.equal(f.layoutEvents.length, initial);
  assert.equal(f.layoutEvents.filter(event => event.type === 'measure').length, 0);
  f.change('rain'); f.tick(0); f.tick(50);
  const clears = f.canvases.map(({ context }) => context.clears);
  f.change('clear');
  assert.deepEqual(f.canvases.map(({ context }) => context.clears), clears.map(count => count + 1),
    '비가 끝날 때 두 레이어를 한 번씩 지운다');
  const cleared = f.layoutEvents.length;
  f.canvases[0].box.width = 900; f.canvases[1].box.height = 360;
  redraw(); f.change('fog'); redraw(); f.change('overcast'); redraw();
  assert.equal(f.layoutEvents.length, cleared);
  assert.ok(f.canvases.every(({ canvas }) => canvas.hidden));
  f.change('snow');
  assert.equal(f.canvases[0].canvas.width, 900);
  assert.equal(f.canvases[1].canvas.height, 360);
  assert.ok(f.canvases.every(({ canvas, context }) => !canvas.hidden && context.fills > 0));
});

test('강수 표시 때 두 레이어와 카드 크기를 먼저 읽고 장면 크기를 재사용한다', () => {
  const f = fixture();
  f.layoutEvents.length = 0;
  f.change('rain');
  assert.deepEqual(f.layoutEvents.slice(0, 3), [
    { type: 'measure', id: 'weather-scene-overlay' },
    { type: 'measure', id: 'weather-preview-overlay' },
    { type: 'measure', id: 'preview-card' },
  ]);
  assert.equal(f.layoutEvents.filter(event => event.type === 'measure').length, 3);
  assert.equal(f.layoutEvents.findIndex(event => event.type === 'clear'), 3);
  assert.deepEqual(f.canvases[0].context.clearRegions.at(-1), [790, 280, 500, 360]);
});
