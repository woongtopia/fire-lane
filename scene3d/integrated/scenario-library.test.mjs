import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { bindScenarioLibrary } from './scenario-library.js';
import { readScenario, scenarioDocument } from './scenario-session.js';

const { JSDOM } = createRequire(import.meta.url)('jsdom');
const fingerprint = 'a'.repeat(64);
const state = () => ({ placements: [{ id: 'object-1' }], virtual_cameras: [], faults: [],
  environment: { period: 'day' }, view: { position: [1, 2, 3] }, selection: {}, panels: {} });
const document = () => scenarioDocument(state(), fingerprint, new Date('2026-10-29T00:00:00Z'));
const item = (id = 'scenario-1', overrides = {}) => ({ scenario_id: id, name: '시나리오 1',
  created_at: '2026-10-29T00:00:00Z', scene_fingerprint: fingerprint,
  summary: { object_count: 1, virtual_camera_count: 0, period: 'day', weather: 'clear' },
  content_path: `/api/v1/scenarios/${id}/content`, thumbnail_path: `/api/v1/scenarios/${id}/thumbnail`, ...overrides });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, methods = {}) {
  const dom = new JSDOM('<body></body>', { url: 'https://firelane.example/scene3d/integrated/' });
  const win = dom.window, doc = win.document;
  win.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  win.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new win.Event('close')); };
  const urls = [], revoked = [], busy = [], statuses = [], calls = [], restored = [], registrations = [], storedRegistrations = [];
  let value = document(), allowed = true, captures = 0, stored = 0;
  const png = new Blob(['synthetic PNG'], { type: 'image/png' });
  win.URL.createObjectURL = blob => { assert.equal(blob, png); const url = `blob:preview-${urls.length}`; urls.push(url); return url; };
  win.URL.revokeObjectURL = url => revoked.push(url);
  const client = {
    async create(payload, options) { calls.push({ kind: 'create', payload, options }); return item(); },
    async list(options) { calls.push({ kind: 'list', options }); return { items: [item()], next_cursor: null }; },
    async document(id, options) { calls.push({ kind: 'document', id, options }); return document(); },
    async thumbnail(id, options) { calls.push({ kind: 'thumbnail', id, options }); return png; },
    ...methods,
  };
  const ui = bindScenarioLibrary({ root: doc.body, client, fingerprint,
    getDocument: () => value, getThumbnail: () => { captures++; return Promise.resolve(png); },
    restoreDocument(text, _item, registration) {
      assert.equal(busy.at(-1), false, '날씨·시간대·가상 CCTV 제어기는 동기 복원 전에 잠금을 풀어야 한다');
      restored.push(readScenario(text, fingerprint)); registrations.push(registration);
    }, canUse: () => allowed,
    onBusy: next => busy.push(next), onStatus: (message, kind) => statuses.push({ message, kind }), onStored: (_item, _document, registration) => { stored++; storedRegistrations.push(registration); },
  });
  const dialog = doc.querySelector('dialog');
  t.after(() => { ui.dispose(); dom.window.close(); });
  return { ui, client, win, doc, dialog, urls, revoked, busy, statuses, calls, restored, registrations, storedRegistrations, png,
    click(name) { dialog.querySelector(`[data-action="${name}"]`).click(); },
    button(name) { return dialog.querySelector(`[data-action="${name}"]`); },
    get message() { return dialog.querySelector('[role="status"]').textContent; },
    setDocument(next) { value = next; }, setAllowed(next) { allowed = next; },
    captures: () => captures, stored: () => stored,
  };
}

test('서버 저장은 고정 장면·PNG·키를 보내고 실패 재시도는 같은 요청을 유지한다', async t => {
  const f = fixture(t); let attempts = 0;
  f.client.create = async (payload, options) => {
    f.calls.push({ kind: 'create', payload, options });
    if (++attempts === 1) throw new Error('응답 연결 끊김');
    return item();
  };
  const initial = document(); f.setDocument(initial);
  await f.ui.save();
  assert.equal(f.captures(), 1); assert.match(f.message, /확인하지 못했습니다/);
  const original = f.calls[0].payload;
  assert.notEqual(original.document, initial); assert.equal(original.thumbnail, f.png);
  assert.match(original.idempotencyKey, /^[\da-f-]{36}$/);
  initial.placements = [];
  f.click('close'); await f.ui.save();
  assert.equal(f.calls.length, 1, '미확정 저장이 있으면 다시 촬영하거나 자동으로 새 저장하지 않는다');
  f.click('retry'); await tick();
  assert.equal(f.calls[1].payload, original);
  assert.equal(f.calls[1].payload.document.placements.length, 1);
  assert.equal(f.captures(), 1); assert.equal(f.stored(), 1);
  assert.match(f.message, /시나리오 1.*서버에 저장했습니다/);
  f.click('close'); await f.ui.save();
  assert.equal(f.captures(), 2); assert.notEqual(f.calls[2].payload.idempotencyKey, original.idempotencyKey);
  assert.equal(f.calls[2].payload.document.placements.length, 0);
});

test('실패 후 현재 장면 새로 저장을 고르면 새 문서·PNG 촬영·키로 신규 저장한다', async t => {
  const f = fixture(t); const sent = [];
  f.client.create = async payload => { sent.push(payload); throw new Error('오프라인'); };
  await f.ui.save();
  const next = document(); next.environment.period = 'night'; f.setDocument(next);
  f.click('fresh'); await tick();
  assert.equal(sent.length, 2); assert.equal(f.captures(), 2);
  assert.notEqual(sent[0].idempotencyKey, sent[1].idempotencyKey);
  assert.equal(sent[1].document.environment.period, 'night');
  assert.equal(f.stored(), 0);
});

test('장면 저장 뒤 CCTV 부분 등록 실패는 완료 처리하지 않고 같은 저장을 재시도한다', async t => {
  const sent = []; let completed = false;
  const f = fixture(t, { async create(payload) {
    sent.push(payload);
    if (!completed) { const error = new Error('가상 CCTV 등록 1/2개를 확인했습니다.'); error.scenario_saved = true; throw error; }
    return item();
  } });
  await f.ui.save();
  assert.match(f.message, /장면 저장 후 CCTV 연결을 마치지 못했습니다.*1\/2/);
  assert.equal(f.stored(), 0);
  completed = true; f.click('retry'); await tick();
  assert.equal(sent[1], sent[0]); assert.equal(f.captures(), 1); assert.equal(f.stored(), 1);
});

test('불러올 CCTV 등록이 실패하면 현재 장면은 복원하지 않는다', async t => {
  const f = fixture(t, { async document() { throw new Error('가상 CCTV 등록을 확인하지 못했습니다.'); } });
  await f.ui.open(); f.dialog.querySelector('article button').click(); await tick();
  assert.equal(f.restored.length, 0); assert.equal(f.stored(), 0);
  assert.match(f.message, /불러오기 실패.*가상 CCTV.*현재 장면은 유지/);
  assert.equal(f.dialog.querySelector('article button').disabled, false);
});

test('불러오기 등록 근거는 문서와 분리해 전달하고 누락 카메라는 안내한다', async t => {
  const loaded = { ...document(), virtual_cameras: [
    { id: 'virtual-cctv-test-105', display_number: 1 },
    { id: 'virtual-cctv-test-106', display_number: 2 },
  ] };
  for (const camera_ids of [[], ['virtual-cctv-test-105'], ['virtual-cctv-test-105', 'virtual-cctv-test-106']]) {
    const proof = { scenario_id: 'scenario-1', api_base: 'https://firelane.example/api/v1', camera_ids };
    const f = fixture(t, { async document() { return loaded; }, cameraRegistration(result) {
      assert.equal(result, loaded, 'API가 반환한 객체를 직렬화 전에 조회한다');
      return structuredClone(proof);
    } });
    await f.ui.open(); f.dialog.querySelector('article button').click(); await tick();
    assert.deepEqual(f.restored, [loaded]); assert.deepEqual(f.registrations, [proof]);
    assert.equal(f.dialog.open, false);
    const message = f.statuses.at(-1).message;
    assert.match(message, /불러왔습니다/);
    if (camera_ids.length < 2) assert.match(message, new RegExp(`CCTV ${2 - camera_ids.length}대.*서버에 새로 저장`));
    else assert.doesNotMatch(message, /서버에 새로 저장/);
    assert.equal(Object.hasOwn(f.restored[0], 'camera_ids'), false);
  }
});

test('등록 조회 기능이 없는 저장본도 열되 이전 등록을 추정하지 않고 null로 전달한다', async t => {
  const loaded = { ...document(), virtual_cameras: [{ id: 'virtual-cctv-test-105', display_number: 1 }] };
  const f = fixture(t, { async document() { return loaded; } });
  await f.ui.open(); f.dialog.querySelector('article button').click(); await tick();
  assert.deepEqual(f.registrations, [null]); assert.deepEqual(f.restored, [loaded]);
  assert.match(f.statuses.at(-1).message, /CCTV 1대.*서버에 새로 저장/);
});

test('저장 성공 등록 근거는 정확한 응답 객체에서 읽어 별도 인자로 전달한다', async t => {
  const saved = item(), proof = { scenario_id: saved.scenario_id,
    api_base: 'https://firelane.example/api/v1', camera_ids: [] };
  const f = fixture(t, { async create() { return saved; }, cameraRegistration(result) {
    assert.equal(result, saved); return structuredClone(proof);
  } });
  await f.ui.save();
  assert.deepEqual(f.storedRegistrations, [proof]);
});

test('목록은 썸네일·요약을 보여주고 조회·취소는 복원하지 않으며 선택한 항목만 복원한다', async t => {
  const f = fixture(t);
  await f.ui.open(); await tick();
  assert.equal(f.ui.isBusy(), true); assert.equal(f.restored.length, 0);
  const card = f.dialog.querySelector('article');
  assert.match(card.textContent, /낮 · 맑음 · 객체 1개/);
  assert.equal(card.querySelector('img').src, f.urls[0]);
  assert.equal(f.calls.find(call => call.kind === 'thumbnail').id, 'scenario-1');
  f.click('close'); assert.equal(f.restored.length, 0); assert.deepEqual(f.revoked, [f.urls[0]]);
  await f.ui.open(); await tick();
  f.dialog.querySelector('article button').click(); await tick();
  assert.deepEqual(f.restored, [document()]); assert.equal(f.ui.isBusy(), false);
  assert.equal(f.calls.find(call => call.kind === 'document').id, 'scenario-1');
  assert.deepEqual(f.busy, [true, false, true, false]);
});

test('다른 자료 지문은 불러오기 차단하고 이름은 HTML로 해석하지 않는다', async t => {
  const f = fixture(t, { async list() { return { items: [item('different', {
    name: '<img src=x onerror=alert(1)>', scene_fingerprint: 'b'.repeat(64),
  })], next_cursor: null }; } });
  await f.ui.open(); await tick();
  const card = f.dialog.querySelector('article');
  assert.equal(card.querySelector('button').disabled, true);
  assert.match(card.textContent, /자료 버전이 달라/);
  assert.equal(card.querySelector('h3').textContent, '<img src=x onerror=alert(1)>');
  assert.equal(card.querySelector('h3 img'), null);
  card.querySelector('button').click(); await tick(); assert.equal(f.restored.length, 0);
});

test('서버 본문이 손상되거나 지문이 다르면 현재 장면을 바꾸지 않고 사유를 알린다', async t => {
  for (const content of ['broken JSON', { ...document(), scene_fingerprint: 'wrong' }]) {
    const f = fixture(t, { async document() { return content; } });
    await f.ui.open(); f.dialog.querySelector('article button').click(); await tick();
    assert.equal(f.restored.length, 0); assert.equal(f.ui.isBusy(), true);
    assert.match(f.message, /불러오기 실패.*현재 장면은 유지/);
    assert.equal(f.dialog.querySelector('article button').disabled, false);
    assert.deepEqual(f.busy, [true, false, true], '복원 거부 후 목록을 닫기 전까지 장면을 다시 잠근다');
  }
});

test('편집·촬영 중 열기는 거부하고 다운로드 후에도 조작 가능 여부를 재검사한다', async t => {
  const f = fixture(t), content = deferred();
  f.setAllowed(false); await f.ui.open(); await f.ui.save();
  assert.equal(f.dialog.open, false); assert.equal(f.calls.length, 0);
  f.setAllowed(true); f.client.document = () => content.promise;
  await f.ui.open(); f.dialog.querySelector('article button').click();
  f.setAllowed(false); content.resolve(document()); await tick();
  assert.equal(f.restored.length, 0); assert.match(f.message, /편집·촬영/);
});

test('목록·본문·썸네일의 늦은 응답은 닫힌 화면이나 현재 장면을 변경하지 않는다', async t => {
  const listing = deferred(), f = fixture(t, { list: () => listing.promise });
  const loading = f.ui.open(); f.click('close'); listing.resolve({ items: [item()], next_cursor: null });
  await loading; assert.equal(f.dialog.querySelectorAll('article').length, 0); assert.equal(f.urls.length, 0);
  const content = deferred(), thumbnail = deferred(); let signal;
  f.client.list = async () => ({ items: [item()], next_cursor: null });
  f.client.thumbnail = () => thumbnail.promise;
  f.client.document = (_id, options) => { signal = options.signal; return content.promise; };
  await f.ui.open(); f.dialog.querySelector('article button').click(); f.click('close');
  assert.equal(signal.aborted, true);
  content.resolve(document()); thumbnail.resolve(f.png); await tick();
  assert.equal(f.restored.length, 0); assert.equal(f.urls.length, 0);
  assert.equal(f.registrations.length, 0, '닫힌 조회의 늦은 응답은 등록 근거도 적용하지 않는다');
});

test('빈 목록·조회 실패·더 보기와 재시도는 장면 복원 없이 목록만 변경한다', async t => {
  const f = fixture(t); let call = 0;
  f.client.list = async ({ cursor }) => {
    if (++call === 1) throw new Error('인증 필요');
    if (call === 2) return { items: [], next_cursor: null };
    return { items: [item(`scenario-${call}`)], next_cursor: cursor ? null : 'next' };
  };
  await f.ui.open(); assert.match(f.message, /목록 조회 실패.*인증 필요/);
  f.click('retry'); await tick(); assert.match(f.message, /저장된 시나리오가 없습니다/);
  f.click('close'); await f.ui.open(); assert.equal(f.button('more').hidden, false);
  f.click('more'); await tick();
  assert.equal(f.dialog.querySelectorAll('article').length, 2); assert.equal(f.button('more').hidden, true);
  assert.equal(f.restored.length, 0);
});

test('더 보기는 이전 페이지의 느린 썸네일을 살리고 닫기는 남은 썸네일을 모두 취소한다', async t => {
  const first = deferred(), remaining = deferred(), second = deferred(), signals = new Map();
  const f = fixture(t, {
    async list({ cursor }) {
      return { items: cursor ? [item('second')] : [item('first'), item('remaining')], next_cursor: cursor ? null : 'page-2' };
    },
    thumbnail(id, { signal }) {
      signals.set(id, signal); return { first, remaining, second }[id].promise;
    },
  });
  await f.ui.open();
  f.click('more'); await tick();
  assert.equal(f.dialog.querySelectorAll('article').length, 3);
  assert.equal(signals.get('first').aborted, false, '다음 목록 요청은 앞 페이지 썸네일 요청을 취소하지 않는다');
  first.resolve(f.png); await tick();
  assert.equal(f.dialog.querySelector('article img').src, f.urls[0]);
  assert.equal(f.urls.length, 1, '앞 페이지가 늦게 도착해도 해당 카드에 미리보기를 표시한다');
  f.click('close');
  assert.equal(signals.get('remaining').aborted, true);
  assert.equal(signals.get('second').aborted, true);
  assert.deepEqual(f.revoked, [f.urls[0]]);
  remaining.resolve(f.png); second.resolve(f.png); await tick();
  assert.equal(f.urls.length, 1, '닫힌 뒤 도착한 다른 페이지의 썸네일은 URL을 만들지 않는다');
});

test('modal 안 단축키는 장면으로 전파하지 않고 dispose는 요청과 이미지 자원을 정리한다', async t => {
  const f = fixture(t); let keys = 0;
  f.win.addEventListener('keydown', () => keys++);
  await f.ui.open(); await tick();
  f.dialog.querySelector('button').dispatchEvent(new f.win.KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
  assert.equal(keys, 0);
  f.ui.dispose();
  assert.equal(f.doc.querySelector('dialog'), null); assert.equal(f.ui.isBusy(), false);
  assert.deepEqual(f.revoked, f.urls); assert.deepEqual(f.busy, [true, false]);
});
