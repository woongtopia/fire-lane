import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveViewSender, LIVE_VIEW_CHANNEL } from './live-view.js';

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const flush = async () => { for (let n = 0; n < 8; n++) await Promise.resolve(); };
const frames = camera => ['north', 'south'].map(direction => ({ direction_id: `${camera}:${direction}`,
  captured_at: '2026-11-18T03:04:05.000Z', image: new Blob([`${camera}-${direction}`], { type: 'image/png' }) }));
function fixture(t, options = {}) {
  let time = 0, timerId = 0;
  const timers = new Map(), listeners = new Set(), sent = [], calls = [];
  const state = { scenarioId: 'scenario-a', version: 'scene-1', available: true, closeCount: 0 };
  const channel = {
    addEventListener(type, fn) { assert.equal(type, 'message'); listeners.add(fn); },
    removeEventListener(type, fn) { assert.equal(type, 'message'); listeners.delete(fn); },
    postMessage(value) { sent.push(value); },
    close() { state.closeCount++; },
  };
  const sender = createLiveViewSender({
    getContext: () => ({ scenarioId: state.scenarioId, version: state.version }),
    canCapture: () => state.available,
    capture: async (camera, settings) => { calls.push(camera); return options.capture ? options.capture(camera, calls.length, settings) : frames(camera); },
    createChannel(name) { assert.equal(name, 'firelane-live-view'); return channel; },
    setTimer(fn, delay) { const id = ++timerId; timers.set(id, { fn, at: time + delay }); return id; },
    clearTimer(id) { timers.delete(id); },
    ...options.sender,
  });
  const emit = data => { for (const fn of [...listeners]) fn({ data }); };
  t.after(() => sender.dispose());
  return { sender, state, channel, timers, sent, calls, listeners, emit,
    watch(camera = 'camera-a', scenario = 'scenario-a') { emit({ type: 'watch', scenario_id: scenario, camera_id: camera }); },
    async advance(ms) {
      const end = time + ms;
      for (;;) {
        const next = [...timers].filter(([, value]) => value.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        const [id, value] = next; timers.delete(id); time = value.at; value.fn(); await flush();
      }
      time = end; await flush();
    },
  };
}

test('watch를 받으면 선택한 CCTV의 모든 방향 Blob과 촬영 시각을 즉시 한 번 보낸다', async t => {
  assert.equal(LIVE_VIEW_CHANNEL, 'firelane-live-view');
  const f = fixture(t);
  f.watch(); await flush();
  assert.deepEqual(f.calls, ['camera-a']);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(Object.keys(f.sent[0]), ['type', 'scenario_id', 'camera_id', 'frames']);
  assert.deepEqual(f.sent[0].frames.map(frame => frame.direction_id), ['camera-a:north', 'camera-a:south']);
  assert.equal(await f.sent[0].frames[1].image.text(), 'camera-a-south');
  assert.ok(f.sent[0].frames.every(frame => frame.captured_at === '2026-11-18T03:04:05.000Z'));
  assert.equal(f.timers.size, 0, '완료 후 주기 촬영을 만들지 않는다');
});

test('모르는 메시지·빈 ID·256자를 넘는 ID를 무시하고 watch 전 변경도 촬영하지 않는다', async t => {
  const f = fixture(t);
  for (const value of [null, {}, { type: 'frame' }, ...['', '   ', null, 4, 'x'.repeat(257)].flatMap(id => [
    { type: 'watch', scenario_id: id, camera_id: 'camera-a' },
    { type: 'watch', scenario_id: 'scenario-a', camera_id: id },
  ])]) f.emit(value);
  f.sender.sceneChanged(); f.sender.contextChanged(); f.sender.availabilityChanged();
  await f.advance(1000);
  assert.deepEqual(f.calls, []); assert.deepEqual(f.sent, []); assert.equal(f.timers.size, 0);
  f.watch('x'.repeat(256)); await flush();
  assert.equal(f.calls[0].length, 256);
});

test('방향별 촬영 콜백은 버전·시나리오·안전 상태·새 watch·종료를 즉시 확인할 수 있다', async t => {
  for (const change of [
    f => { f.state.version = 'changed'; },
    f => { f.state.scenarioId = 'scenario-b'; },
    f => { f.state.available = false; },
    f => { f.watch('next'); },
    f => { f.sender.dispose(); },
  ]) {
    const gate = deferred(); let stillCurrent;
    const f = fixture(t, { capture: (_camera, _count, { isCurrent }) => { stillCurrent = isCurrent; return gate.promise; } });
    f.watch(); assert.equal(stillCurrent(), true);
    change(f); assert.equal(stillCurrent(), false);
    f.sender.dispose(); gate.resolve(frames('old')); await flush();
    assert.deepEqual(f.sent, []);
  }
});

test('다른 시나리오는 그림 대신 안내하고 같은 시나리오가 로드되면 기억한 요청을 다시 보낸다', async t => {
  const f = fixture(t);
  f.watch('camera-a', 'scenario-b'); await flush();
  assert.deepEqual(f.calls, []);
  assert.equal(f.sent[0].scenario_id, 'scenario-b');
  assert.equal(f.sent[0].frames, undefined); assert.match(f.sent[0].message, /같은 시나리오/);
  f.state.scenarioId = 'scenario-b'; f.sender.contextChanged(); await flush();
  assert.deepEqual(f.calls, ['camera-a']); assert.equal(f.sent[1].frames.length, 2);
});

test('연속 편집은 마지막 편집 뒤 500ms에 한 번만 현재 장면을 보낸다', async t => {
  const f = fixture(t);
  f.watch(); await flush();
  f.state.version = 'scene-2'; f.sender.sceneChanged(); await f.advance(300);
  f.state.version = 'scene-3'; f.sender.sceneChanged(); await f.advance(499);
  assert.equal(f.calls.length, 1);
  await f.advance(1);
  assert.equal(f.calls.length, 2); assert.equal(f.sent.length, 2); assert.equal(f.timers.size, 0);
});

test('인코딩 중 새 CCTV 요청은 이전 그림을 버리고 마지막 CCTV만 직렬로 촬영한다', async t => {
  const gate = deferred();
  const f = fixture(t, { capture: (camera, count) => count === 1 ? gate.promise : frames(camera) });
  f.watch('first'); f.watch('middle'); f.watch('last');
  assert.deepEqual(f.calls, ['first']);
  gate.resolve(frames('first')); await flush();
  assert.deepEqual(f.calls, ['first', 'last']);
  assert.deepEqual(f.sent.map(message => message.camera_id), ['last']);
});

test('인코딩 도중의 편집은 진행 중 그림을 폐기하고 debounce가 끝나야 다시 촬영한다', async t => {
  const gate = deferred();
  const f = fixture(t, { capture: (camera, count) => count === 1 ? gate.promise : frames(camera) });
  f.watch(); f.state.version = 'scene-2'; f.sender.sceneChanged();
  gate.resolve(frames('old')); await flush();
  assert.deepEqual(f.sent, []); assert.equal(f.calls.length, 1);
  await f.advance(500);
  assert.equal(f.calls.length, 2); assert.equal(f.sent.length, 1);
});

test('시나리오 전환 중 늦게 끝난 그림은 새 시나리오의 그림으로 보내지 않는다', async t => {
  const gate = deferred();
  const f = fixture(t, { capture: (camera, count) => count === 1 ? gate.promise : frames(camera) });
  f.watch(); f.state.scenarioId = 'scenario-b'; f.sender.contextChanged();
  gate.resolve(frames('old')); await flush();
  assert.equal(f.sent.length, 1); assert.equal(f.sent[0].frames, undefined);
  f.watch('camera-b', 'scenario-b'); await flush();
  assert.deepEqual(f.sent[1].frames.map(frame => frame.direction_id), ['camera-b:north', 'camera-b:south']);
});

test('변경 알림을 놓쳐도 촬영 전후 장면 버전 대조로 오래된 결과를 폐기한다', async t => {
  const gate = deferred();
  const f = fixture(t, { capture: (camera, count) => count === 1 ? gate.promise : frames(camera) });
  f.watch(); f.state.version = 'scene-2'; gate.resolve(frames('old')); await flush();
  assert.deepEqual(f.sent, []);
  await f.advance(500);
  assert.equal(f.calls.length, 2); assert.equal(f.sent.length, 1);
});

test('자동 회차 실행·일시중단 동안 watch와 편집을 보류하고 종료 후 한 번만 보낸다', async t => {
  const f = fixture(t);
  f.state.available = false; f.watch();
  await f.advance(500); // 실행 중
  f.state.version = 'edited'; f.sender.sceneChanged();
  await f.advance(1000); // paused도 canCapture=false
  assert.deepEqual(f.calls, []); assert.deepEqual(f.sent, []); assert.equal(f.timers.size, 1);
  f.state.available = true; f.sender.availabilityChanged(); await flush();
  assert.equal(f.calls.length, 1); assert.equal(f.sent.length, 1); assert.equal(f.timers.size, 0);
});

test('인코딩 중 자동 촬영이 시작되면 그 그림을 버리고 안전 상태가 돌아온 뒤 재촬영한다', async t => {
  const gate = deferred();
  const f = fixture(t, { capture: (camera, count) => count === 1 ? gate.promise : frames(camera) });
  f.watch(); f.state.available = false; f.sender.availabilityChanged();
  gate.resolve(frames('old')); await flush(); await f.advance(500);
  assert.equal(f.calls.length, 1); assert.deepEqual(f.sent, []);
  f.state.available = true; f.sender.availabilityChanged(); await flush();
  assert.equal(f.calls.length, 2); assert.equal(f.sent.length, 1);
});

test('안전 상태 알림이 없어도 최대 500ms 뒤 재확인하고 인코딩 중 busy도 감지한다', async t => {
  const gate = deferred();
  const f = fixture(t, { capture: (camera, count) => count === 1 ? gate.promise : frames(camera) });
  f.watch(); f.state.available = false; gate.resolve(frames('old')); await flush();
  assert.deepEqual(f.sent, []);
  f.state.available = true; await f.advance(499); assert.equal(f.calls.length, 1);
  await f.advance(1); assert.equal(f.calls.length, 2); assert.equal(f.sent.length, 1);
});

test('촬영 실패는 안내로 보내고 다음 편집에서는 새 촬영을 허용한다', async t => {
  const f = fixture(t, { capture: (camera, count) => {
    if (count === 1) throw new Error('현재 CCTV의 영상 입력이 꺼져 있습니다.');
    return frames(camera);
  } });
  f.watch(); await flush();
  assert.equal(f.sent[0].frames, undefined); assert.match(f.sent[0].message, /영상 입력/);
  f.sender.sceneChanged(); await f.advance(500);
  assert.equal(f.sent[1].frames.length, 2);
});

test('빈 방향·중복 방향·잘못된 그림·시간이 있으면 일부 프레임을 성공으로 보내지 않는다', async t => {
  const valid = frames('camera-a');
  for (const bad of [[], [valid[0], valid[0]], [{ ...valid[0], image: new Blob(['text']) }],
    [{ ...valid[0], image: new Blob([], { type: 'image/png' }) }], [{ ...valid[0], captured_at: '2026-11-18T03:04:05' }]]) {
    const f = fixture(t, { capture: () => bad });
    f.watch(); await flush();
    assert.equal(f.sent.length, 1); assert.equal(f.sent[0].frames, undefined); assert.ok(f.sent[0].message);
  }
});

test('폐기된 촬영의 실패는 새 CCTV 안내를 덮지 않는다', async t => {
  const gate = deferred();
  const f = fixture(t, { capture: (camera, count) => count === 1 ? gate.promise : frames(camera) });
  f.watch('old'); f.watch('new'); gate.reject(new Error('old failure')); await flush();
  assert.deepEqual(f.sent.map(message => message.camera_id), ['new']); assert.ok(f.sent[0].frames);
});

test('dispose는 타이머·수신을 닫고 늦은 그림을 버리며 정리 오류도 전파하지 않는다', async t => {
  const gate = deferred();
  const f = fixture(t, { capture: () => gate.promise });
  f.watch(); f.sender.sceneChanged();
  f.channel.removeEventListener = () => { throw new Error('already removed'); };
  f.channel.close = () => { f.state.closeCount++; throw new Error('already closed'); };
  assert.doesNotThrow(() => { f.sender.dispose(); f.sender.dispose(); });
  gate.resolve(frames('old')); await flush(); await f.advance(1000);
  f.watch('ignored'); f.sender.contextChanged(); f.sender.availabilityChanged();
  assert.equal(f.state.closeCount, 1); assert.equal(f.timers.size, 0);
  assert.deepEqual(f.sent, []); assert.equal(f.calls.length, 1);
});

test('Blob 전송 실패 뒤에도 다음 요청을 처리하고 채널 미지원은 초기화 때 알려 준다', async t => {
  const f = fixture(t), original = f.channel.postMessage;
  f.channel.postMessage = () => { throw new Error('clone failed'); };
  f.watch(); await flush(); assert.deepEqual(f.sent, []);
  f.channel.postMessage = original; f.watch('next'); await flush(); assert.equal(f.sent[0].camera_id, 'next');
  const options = { getContext: () => ({}), canCapture: () => true, capture: async () => [] };
  assert.throws(() => createLiveViewSender({ ...options, createChannel: () => { throw new Error('unsupported'); } }), /unsupported/);
  assert.throws(() => createLiveViewSender({ ...options, createChannel: () => null }), /사용할 수 없습니다/);
});
