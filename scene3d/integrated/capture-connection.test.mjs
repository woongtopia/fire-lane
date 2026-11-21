import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { bindCaptureConnection } from './capture-connection.js';
import { createCaptureExecutor } from './capture-executor.js';
import { bindScenarioSession, scenarioDocument } from './scenario-session.js';

const { JSDOM } = createRequire(import.meta.url)('jsdom');
const HTML = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

test('주소 자동 연결은 복원 완료를 기다리고 기대 판정 없이 기존 시작 함수를 한 번 호출한다',async t=>{
  const f=fixture(t),pending=deferred();
  const context={scenarioId:'scenario-auto',executorTabId:'tab-auto'};
  const starting=f.ui.startAutomatic(context,()=>pending.promise);
  assert.equal(f.starts.length,0);assert.equal(f.get('start').disabled,true);assert.equal(f.get('stop').disabled,false);
  await f.ui.startAutomatic(context,async()=>assert.fail('중복 준비'));
  pending.resolve();await starting;
  assert.equal(f.starts.length,1);
  assert.equal(f.starts[0].expectationMode,'unassessed');assert.equal(f.starts[0].expectedOutcome,null);
  assert.equal(f.starts[0].expectedBasis,null);assert.equal(f.starts[0].expectedFreeWidthM,null);
  assert.equal(f.get('scenario').value,'scenario-auto');assert.equal(f.get('tab').value,'tab-auto');
  assert.equal(f.get('status').dataset.state,'connected');
});

test('자동 복원 실패·중지·종료·문맥 변경 뒤 늦은 응답으로 대기를 시작하지 않는다',async t=>{
  for(const mode of ['failure','stop','dispose','context']) {
    const f=fixture(t),pending=deferred();let signal;
    const starting=f.ui.startAutomatic({scenarioId:'scenario-auto',executorTabId:'tab-auto'},next=>{signal=next;return pending.promise;});
    if(mode==='stop')await f.ui.stop();
    if(mode==='dispose')f.ui.dispose();
    if(mode==='context')f.ui.setScenarioId('scenario-other');
    if(mode==='failure')pending.reject(new Error('시나리오 자료 버전 불일치'));
    else pending.resolve();
    await starting;assert.equal(f.starts.length,0,mode);
    if(['stop','dispose'].includes(mode))assert.equal(signal.aborted,true);
    if(mode==='failure')assert.match(f.get('status').textContent,/자료 버전/);
  }
});

test('자동 복원 실패·취소 뒤 수동 대기는 복원 전 장면의 ID만 사용한다', async t => {
  for (const mode of ['failure', 'stop']) {
    const f = fixture(t), pending = deferred(); f.valid();
    f.ui.setScenarioId('scene-before');
    const starting = f.ui.startAutomatic({ scenarioId: 'scene-failed', executorTabId: 'tab-auto' }, () => pending.promise);
    assert.equal(f.ui.getScenarioId(), 'scene-before', '복원이 끝나기 전에는 현재 장면 ID를 바꾸지 않는다');
    if (mode === 'failure') pending.reject(new Error('시나리오 자료 버전 불일치'));
    else { await f.ui.stop(); pending.resolve(); }
    await starting;
    assert.equal(f.ui.getScenarioId(), 'scene-before');
    f.submit(); await tick();
    assert.equal(f.starts.length, 1);
    assert.equal(f.starts[0].scenarioId, 'scene-before');
  }
});

test('실제 시나리오 복원·연결 폼·탭 실행기는 성공한 장면만 확정하고 실패·중지를 보존한다', async t => {
  for (const mode of ['success', 'fingerprint', 'stop', 'applied-error']) {
    const pending = deferred(), timers = new Map(), messages = []; let executor, serial = 0;
    const f = fixture(t, { onContextChange: () => executor?.contextChanged() });
    f.valid(); f.ui.setScenarioId('scene-before');
    const fingerprint = 'a'.repeat(64);
    let state = { placements: [], virtual_cameras: [], environment: { period: 'day' }, view: {},
      faults: [], selection: {}, panels: {} };
    const next = scenarioDocument({ ...state, environment: { period: 'night' } },
      mode === 'fingerprint' ? 'b'.repeat(64) : fingerprint);
    const session = bindScenarioSession({ root: f.doc.body, fingerprint, getState: () => structuredClone(state),
      restoreState(value) {
        state = structuredClone(value);
        if (mode === 'applied-error') { const error = new Error('장면 적용 뒤 화면 오류'); error.sceneApplied = true; throw error; }
      },
      libraryClient: { document: () => pending.promise }, onSceneIdentity: id => f.ui.setScenarioId(id),
    });
    class Channel {
      addEventListener() {} removeEventListener() {} close() {}
      postMessage(value) { messages.push(value); }
    }
    executor = createCaptureExecutor({ connection: f.ui, loadScenario: (id, options) => session.loadServerScenario(id, options),
      Channel, uuid: () => 'instance-test', schedule: (fn, delay) => { const id = ++serial; timers.set(id, { fn, delay }); return id; },
      cancel: id => timers.delete(id),
    });
    t.after(() => { executor.dispose(); session.dispose(); });
    const starting = executor.startFromUrl('https://firelane.example/scene3d/integrated/?scenario_id=scene-next&executor_tab_id=tab-auto');
    assert.equal(f.ui.getScenarioId(), 'scene-before');
    for (const [id, timer] of [...timers]) if (timer.delay === 300) { timers.delete(id); timer.fn(); }
    await tick();
    if (mode === 'stop') await f.ui.stop();
    pending.resolve(next); await starting;
    if (mode === 'success') {
      assert.equal(state.environment.period, 'night');
      assert.equal(f.starts.length, 1); assert.equal(f.starts[0].scenarioId, 'scene-next');
      assert.equal(f.ui.getScenarioId(), 'scene-next');
      assert.ok(messages.some(value => value.state === 'waiting' && value.scenario_id === 'scene-next'));
    } else {
      assert.equal(f.starts.length, 0, mode);
      assert.equal(f.ui.getScenarioId(), mode === 'applied-error' ? '' : 'scene-before', mode);
      f.submit(); await tick();
      assert.equal(f.starts.length, mode === 'applied-error' ? 0 : 1, mode);
      if (mode !== 'applied-error') {
        assert.equal(state.environment.period, 'day'); assert.equal(f.starts[0].scenarioId, 'scene-before');
      }
    }
  }
});

function fixture(t, { shared = {}, onStart, onStop, onContextChange } = {}) {
  const dom = new JSDOM(HTML, { url: 'https://firelane.example/scene3d/integrated/' });
  const win = dom.window, doc = win.document;
  const get = name => doc.querySelector(`#capture-connection-${name}`);
  const starts = [], contexts = [];
  let stops = 0;
  const ui = bindCaptureConnection({ root: doc.body,
    getSettings: () => ({ apiBase: '/api/v1', token: 'synthetic-ui-token', ...shared }),
    onStart(settings) {
      starts.push(settings);
      return onStart ? onStart(settings) : { active: true, status: 'waiting', message: 'GIS 촬영 요청 대기 중' };
    },
    onStop() {
      stops++;
      return onStop ? onStop() : { active: false, status: 'stopped', message: '연결 중지됨' };
    },
    onContextChange(value) { contexts.push(value); onContextChange?.(value); },
  });
  t.after(() => { ui.dispose(); win.close(); });
  return { ui, get, doc, starts, contexts, get stops() { return stops; },
    valid() { get('scenario').value = 'scenario-test-1'; get('expected').value = 'normal'; get('basis').value = '배치 없는 도로 기능 시험'; },
    submit() { get('form').dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true })); },
    change(name) { get(name).dispatchEvent(new win.Event('change', { bubbles: true })); },
  };
}

test('실제 HTML의 시나리오 도구 안에서만 설정을 펼치고 자동으로 대기를 시작하지 않는다', t => {
  const f = fixture(t), disclosure = f.doc.getElementById('capture-connection');
  assert.equal(disclosure.closest('#tool-scenario-panel').hidden, true);
  assert.equal(disclosure.open, false);
  assert.equal(f.get('tab').value, 'tab-demo-1');
  assert.equal(f.get('start').disabled, false);
  assert.equal(f.get('stop').disabled, true);
  assert.equal(f.starts.length, 0);
  assert.equal(disclosure.querySelector('input[type=password]'), null, '로그인 세션을 사용하며 토큰 입력을 추가하지 않는다');
  for (const name of ['scenario', 'tab', 'expected', 'basis', 'width']) {
    assert.equal(f.get(name).disabled, false);
    assert.equal(f.doc.querySelectorAll(`#capture-connection-${name}`).length, 1);
  }
  for (const name of ['scenario', 'tab']) {
    assert.ok(new RegExp(`^(?:${f.get(name).pattern})$`, 'v').test('scenario-test-1'), '브라우저의 HTML pattern 문법도 유효하다');
  }
});

test('실제 진입점의 GIS 대기 시작은 토큰 입력칸 없이 로그인용 API 설정을 전달한다', async t => {
  const dom = new JSDOM(HTML, { url: 'https://firelane.example/scene3d/integrated/' });
  const doc = dom.window.document, starts = [];
  const source = readFileSync(new URL('../vehicles/playground/main.js', import.meta.url), 'utf8');
  const start = source.indexOf('captureConnection=bindCaptureConnection(');
  const end = source.indexOf('captureConnection.update(', start);
  assert.ok(start >= 0 && end > start, '실제 GIS 연결 초기화 구간을 실행한다');
  // 실제 진입점과 DOM·연결 폼을 실행한다. 서버 요청 처리기는 호출 설정을 받는 대역이다.
  const ui = runInNewContext(`let captureConnection; ${source.slice(start, end)} captureConnection;`, {
    document: doc, $: id => doc.getElementById(id), bindCaptureConnection,
    captureExecutor: null,
    captureWorker: {
      start(settings) { starts.push(settings); return { active: true, status: 'waiting' }; },
      stop() { return { active: false, status: 'stopped' }; },
    },
  });
  t.after(() => { ui.dispose(); dom.window.close(); });
  assert.equal(doc.getElementById('scenario-api-token'), null);
  assert.equal(doc.getElementById('analysis-api-token'), null);
  doc.getElementById('capture-connection-scenario').value = 'scenario-login-test';
  doc.getElementById('capture-connection-expected').value = 'normal';
  doc.getElementById('capture-connection-basis').value = '장애물이 없는 합성 장면';
  doc.getElementById('capture-connection-start').click();
  await tick();
  assert.equal(starts.length, 1, doc.getElementById('capture-connection-status').textContent);
  assert.equal(starts[0].apiBase, '/api/v1');
  assert.equal(starts[0].scenarioId, 'scenario-login-test');
  assert.equal(starts[0].executorTabId, 'tab-demo-1');
  assert.equal(Object.hasOwn(starts[0], 'token'), false);
  assert.equal(doc.getElementById('capture-connection-status').dataset.state, 'connected');
});

test('입력한 시나리오·기대 조건과 기존 접속 설정을 함께 전달하고 대기 중 수정·중복 시작을 막는다', async t => {
  const f = fixture(t, { shared: { scenarioId: 'old-scene', expectedOutcome: 'blocked', privacyReviewRef: 'trial-context' } });
  f.valid(); f.submit(); await tick();
  assert.deepEqual(f.starts[0], { apiBase: '/api/v1', token: 'synthetic-ui-token', scenarioId: 'scenario-test-1',
    executorTabId: 'tab-demo-1', expectedOutcome: 'normal', expectedBasis: '배치 없는 도로 기능 시험',
    expectedFreeWidthM: null, privacyReviewRef: 'trial-context' });
  assert.equal(f.get('start').disabled, true); assert.equal(f.get('stop').disabled, false);
  for (const name of ['scenario', 'tab', 'expected', 'basis', 'width']) assert.equal(f.get(name).disabled, true);
  f.submit(); await tick();
  assert.equal(f.starts.length, 1);
  assert.equal(f.get('status').textContent, 'GIS 촬영 요청 대기 중');
  assert.deepEqual(f.contexts.at(-1), { scenarioId: 'scenario-test-1', executorTabId: 'tab-demo-1' });
});

test('기대 결과·근거와 잘못된 식별자가 빠지면 실행기를 호출하지 않는다', async t => {
  const f = fixture(t);
  for (const invalid of [() => { f.get('scenario').value = ''; }, () => { f.get('tab').value = '../tab'; },
    () => { f.get('scenario').value = 'x'.repeat(129); }, () => { f.get('expected').value = ''; },
    () => { f.get('basis').value = '   '; }, () => { f.get('basis').value = 'x'.repeat(2001); }]) {
    f.valid(); f.get('tab').value = 'tab-demo-1'; invalid(); f.submit(); await tick();
    assert.equal(f.starts.length, 0);
    assert.equal(f.get('status').dataset.state, 'error');
    assert.equal(f.get('start').disabled, false);
  }
});

test('기대 폭은 0도 보존하며 음수는 거부하고 GIS 폭으로 채우지 않는다', async t => {
  const f = fixture(t); f.valid();
  f.get('width').value = '-1'; f.submit(); await tick();
  assert.equal(f.starts.length, 0); assert.match(f.get('status').textContent, /0 이상/);
  f.get('width').value = '0'; f.submit(); await tick();
  assert.equal(f.starts[0].expectedFreeWidthM, 0);
  assert.equal(f.starts[0].privacyReviewRef, 'simulation-test');
});

test('실행기 상태를 표시하고 정상 회차 종료 뒤 다음 요청 대기 중에도 연결을 유지한다', async t => {
  const f = fixture(t); f.valid(); f.submit(); await tick();
  f.ui.update({ active: true, status: 'running', message: '사진 등록 1/2 · 분석 중' });
  assert.equal(f.get('status').textContent, '사진 등록 1/2 · 분석 중');
  f.ui.update({ active: true, status: 'waiting', message: '직전 회차 완료 · 다음 요청 대기', last_result: { status: 'completed' } });
  assert.equal(f.get('start').disabled, true); assert.equal(f.get('stop').disabled, false);
  f.get('stop').click(); await tick();
  assert.equal(f.stops, 1); assert.equal(f.get('start').disabled, false); assert.equal(f.get('stop').disabled, true);
});

test('첫 조회를 기다리는 중에도 중지하고 늦은 시작 응답으로 연결을 되살리지 않는다', async t => {
  const pending = deferred(), f = fixture(t, { onStart: () => pending.promise });
  f.valid(); f.submit();
  assert.equal(f.get('stop').disabled, false);
  f.get('stop').click(); await tick();
  assert.equal(f.stops, 1); assert.equal(f.get('start').disabled, false);
  pending.resolve({ active: true, status: 'waiting', message: '늦은 대기 응답' }); await tick();
  assert.equal(f.get('status').textContent, '연결 중지됨');
  assert.equal(f.get('stop').disabled, true);
});

test('시작 실패·서버 메시지를 글자로 표시하고 접속 토큰은 제거한다', async t => {
  const f = fixture(t, { onStart: () => { throw new Error('synthetic-ui-token Bearer other-secret'); } });
  f.valid(); f.submit(); await tick();
  assert.equal(f.get('status').dataset.state, 'error');
  assert.doesNotMatch(f.get('status').textContent, /synthetic-ui-token|other-secret/);
  assert.equal(f.get('start').disabled, false);
  f.ui.update({ active: false, status: 'error', message: '<img src=x onerror=alert(1)> synthetic-ui-token' });
  assert.equal(f.get('status').children.length, 0);
  assert.doesNotMatch(f.get('status').textContent, /synthetic-ui-token/);
});

test('서버 시나리오 변경·초기화를 연결 중에도 실행기 문맥에 전달한다', async t => {
  const f = fixture(t); f.valid(); f.submit(); await tick();
  f.ui.setScenarioId('scenario-server-2');
  assert.equal(f.ui.getScenarioId(), 'scenario-server-2');
  assert.equal(f.ui.getExecutorTabId(), 'tab-demo-1');
  assert.equal(f.get('scenario').disabled, true);
  assert.deepEqual(f.contexts.at(-1), { scenarioId: 'scenario-server-2', executorTabId: 'tab-demo-1' });
  f.ui.setScenarioId(null);
  assert.equal(f.ui.getScenarioId(), ''); assert.equal(f.contexts.at(-1).scenarioId, '');
  f.ui.update({ active: false, status: 'stopped', message: '시나리오 변경으로 연결 중지' });
  assert.equal(f.get('scenario').disabled, false);
  f.get('tab').value = 'tab-next'; f.change('tab');
  assert.equal(f.contexts.at(-1).executorTabId, 'tab-next');
});

test('종료 후 늦은 응답과 버튼·문맥 이벤트는 새 실행을 만들지 않는다', async t => {
  const pending = deferred(), f = fixture(t, { onStart: () => pending.promise });
  f.valid(); f.submit(); const status = f.get('status').textContent, contexts = f.contexts.length;
  f.ui.dispose(); f.ui.dispose();
  pending.resolve({ active: true, status: 'waiting', message: '늦은 응답' }); await tick();
  f.submit(); f.change('scenario'); f.ui.setScenarioId('ignored');
  f.ui.update({ active: true, status: 'running', message: '무시할 상태' });
  assert.equal(f.starts.length, 1); assert.equal(f.contexts.length, contexts);
  assert.equal(f.get('status').textContent, status);
  assert.equal(f.get('start').disabled, true); assert.equal(f.get('stop').disabled, true);
});
