// DOM/storage and file transport regression checks. Real WebGL reconstruction is checked separately.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createLiveViewSender } from './live-view.js';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { bindScenarioSession, readScenario, scenarioDocument, scenarioSceneContent, SCENARIO_FORMAT,
  SCENARIO_STORAGE_KEY, MAX_SCENARIO_BYTES } from './scenario-session.js';

const { JSDOM } = createRequire(import.meta.url)('jsdom');
const HTML = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
const FINGERPRINT = 'a'.repeat(64);
const SAVED_AT = new Date('2026-10-27T01:02:03.000Z');
const makeState = () => ({
  placements: [{ id: 'trial-obstacle-1', center_m: [4, 5], heading_deg: 20,
    dimensions_m: { length: 2, width: 2, height: 2 } }],
  virtual_cameras: [{ id: 'virtual-cctv-test-105', number: 105, display_number: 1,
    position: [8, 9], heading_deg: 60, session_id: 'test' }],
  environment: { appearance: 'realistic', period: 'evening',
    weather: { weather: { mode: 'snow', strength: 0.5, phase_s: 1.25 }, preferredStrength: 0.5, animated: false } },
  view: { mode: 'perspective', position: [12, 20, 15], target: [4, 0, 5], up: [0, 1, 0] },
  faults: [{ site_id: 'gis-cctv-site-3', direction_id: 'direction-3-1', mode: 'lens_obscured' }],
  selection: { direction_id: 'direction-3-1', object_id: 'trial-obstacle-1' },
  panels: { sidebar_collapsed: true, top_collapsed: false, preview_collapsed: false, objects_open: true },
});
const encoded = (state = makeState(), fingerprint = FINGERPRINT) =>
  JSON.stringify(scenarioDocument(state, fingerprint, SAVED_AT));

test('서버 JSONB의 중첩 객체 키 순서만 달라지면 같은 촬영 조건으로 비교한다', () => {
  const jsonbOrder = value => Array.isArray(value) ? value.map(jsonbOrder)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value)
      .sort((a, b) => a.length - b.length || a.localeCompare(b)).map(key => [key, jsonbOrder(value[key])])) : value;
  const original = makeState(), restored = jsonbOrder(original), before = JSON.stringify(restored);
  assert.notEqual(JSON.stringify(restored), JSON.stringify(original));
  assert.equal(scenarioSceneContent(restored), scenarioSceneContent(original));
  assert.equal(JSON.stringify(restored), before, '비교 과정은 저장된 객체·배열 순서를 수정하지 않는다');
  for (const edit of [
    state => { state.virtual_cameras[0].position.reverse(); },
    state => { state.virtual_cameras[0].heading_deg += 1; },
    state => { state.placements[0].dimensions_m.width += 1; },
    state => { state.environment.weather.weather.strength = 0.8; },
    state => { state.faults[0].mode = 'camera_offline'; },
  ]) {
    const changed = structuredClone(restored); edit(changed);
    assert.notEqual(scenarioSceneContent(changed), scenarioSceneContent(original));
  }
});

function fixture(t, { initial = null, storageGetError = false, storageSetError = false,
  restoreError = false, baseState = makeState(), confirmReset = true, libraryClient = null,
  url = 'https://firelane.example/scene3d/integrated/', browserStorage = false, sharedStorage = new Map(),
  onSceneChange = () => {} } = {}) {
  const dom = new JSDOM(HTML, { url });
  const win = dom.window, doc = win.document;
  let state = structuredClone(baseState), allowed = true, readError = storageGetError, writeError = storageSetError;
  let rejectRestore = restoreError, hidden = false, timerId = 0, time = 0, inputClicks = 0;
  let confirmation = confirmReset;
  const timers = new Map(), storage = sharedStorage, writes = [], restores = [], messages = [], downloads = [], blobs = new Map(), revoked = [], confirmations = [], busy = [], identities = [], identityDocuments = [], identityRegistrations = [], sceneChanges = [];
  if (initial !== null) storage.set(SCENARIO_STORAGE_KEY, initial);
  const getStorage = () => {
    if (readError) throw new Error('저장소 접근 차단');
    return { getItem: key => storage.get(key) ?? null, setItem(key, value) {
      if (writeError) throw new Error('저장 공간 부족');
      writes.push({ key, value }); storage.set(key, value);
    } };
  };
  if (browserStorage) Object.defineProperty(win, 'localStorage', { get: getStorage });
  Object.defineProperty(doc, 'hidden', { configurable: true, get: () => hidden });
  win.setTimeout = (fn, delay) => { const id = ++timerId; timers.set(id, { fn, at: time + delay }); return id; };
  win.clearTimeout = id => timers.delete(id);
  win.confirm = message => { confirmations.push(message); return confirmation; };
  win.Blob = Blob;
  win.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  win.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new win.Event('close')); };
  win.URL.createObjectURL = blob => { const url = `blob:scenario-${blobs.size + 1}`; blobs.set(url, blob); return url; };
  win.URL.revokeObjectURL = url => revoked.push(url);
  win.HTMLAnchorElement.prototype.click = function () { downloads.push({ href: this.href, download: this.download }); };
  const input = doc.querySelector('#scenario-file');
  input.click = () => { inputClicks++; };
  const ui = bindScenarioSession({ root: doc.body, fingerprint: FINGERPRINT,
    getState: () => structuredClone(state),
    restoreState(value) {
      assert.notEqual(busy.at(-1), true, '복원 구간에는 기존 장면 제어기의 잠금을 풀어야 한다');
      restores.push(structuredClone(value));
      if (rejectRestore === 'after-apply') {
        state=structuredClone(value);const error=new Error('배치 후 화면 갱신 실패');error.sceneApplied=true;throw error;
      }
      if (rejectRestore) throw new Error('배치 도로 검사 실패'); state = structuredClone(value);
    },
    canUse: () => allowed, libraryClient,
    getThumbnail: () => Promise.resolve(new Blob(['synthetic PNG'], { type: 'image/png' })),
    onBusy: value => busy.push(value),
    onSceneChange: () => { sceneChanges.push(structuredClone(state)); onSceneChange(); },
    onSceneIdentity(value, document, registration) { identities.push(value); identityDocuments.push(document); identityRegistrations.push(registration); },
    getStorage: browserStorage ? undefined : getStorage,
    onStatus(message, kind) { messages.push({ message, kind }); },
  });
  t.after(() => { ui.dispose(); dom.window.close(); });
  const click = id => doc.querySelector(`#${id}`).click();
  const emit = type => doc.body.dispatchEvent(new win.Event(type, { bubbles: true }));
  const advance = milliseconds => {
    time += milliseconds;
    for (const [id, timer] of [...timers]) if (timer.at <= time) { timers.delete(id); timer.fn(); }
  };
  const chooseFile = async (file = null) => {
    Object.defineProperty(input, 'files', { configurable: true, value: file ? [file] : [] });
    input.dispatchEvent(new win.Event('change', { bubbles: true }));
    await new Promise(resolve => setImmediate(resolve));
  };
  return { ui, win, doc, input, storage, writes, restores, messages, downloads, blobs, revoked, timers, confirmations, busy, identities, identityDocuments, identityRegistrations, sceneChanges,
    click, emit, advance, chooseFile,
    textFile: (text, size = new TextEncoder().encode(text).length) => ({ size, text: async () => text }),
    get state() { return structuredClone(state); }, setState(value) { state = structuredClone(value); },
    get inputClicks() { return inputClicks; },
    get status() { return doc.querySelector('#scenario-status'); },
    setAllowed(value) { allowed = value; }, setReadError(value) { readError = value; }, setWriteError(value) { writeError = value; },
    setRestoreError(value) { rejectRestore = value; },
    setConfirmation(value) { confirmation = value; },
    hide() { hidden = true; doc.dispatchEvent(new win.Event('visibilitychange')); },
  };
}

test('시나리오 문서는 장면 조건만 내보내고 인증·API·분석 값을 제외한다', () => {
  const state = { ...makeState(), token: 'synthetic-private-token', apiToken: 'synthetic-private-token',
    apiBase: 'https://private-api.example', analysis: { job_id: 'private-job' }, photo: { bytes: 'private-png' } };
  const document = scenarioDocument(state, FINGERPRINT, SAVED_AT);
  assert.equal(document.format, SCENARIO_FORMAT);
  assert.equal(document.saved_at, SAVED_AT.toISOString());
  assert.deepEqual(document.placements, state.placements);
  assert.doesNotMatch(JSON.stringify(document), /synthetic-private|private-api|private-job|private-png/);
  const imported = readScenario(JSON.stringify({ ...document, token: 'do-not-reexport', apiBase: 'do-not-reexport' }), FINGERPRINT);
  assert.doesNotMatch(JSON.stringify(imported), /do-not-reexport/);
});

test('JSON·형식·버전·자료 지문·크기·필수 목록/설정이 잘못된 파일을 거부한다', () => {
  const valid = JSON.parse(encoded());
  assert.deepEqual(readScenario(encoded(), FINGERPRINT), valid);
  const cases = [
    ['{ broken', /JSON/],
    ['null', /지원/],
    [JSON.stringify({ ...valid, format: 'other' }), /지원/],
    [JSON.stringify({ ...valid, version: 2 }), /지원/],
    [JSON.stringify({ ...valid, scene_fingerprint: 'b'.repeat(64) }), /자료가 다릅니다/],
    [JSON.stringify({ ...valid, placements: {} }), /목록/],
    [JSON.stringify({ ...valid, faults: new Array(1001).fill({}) }), /목록/],
    [JSON.stringify({ ...valid, environment: [] }), /설정/],
    [JSON.stringify({ ...valid, selection: null }), /설정/],
    [JSON.stringify({ ...valid, panels: null }), /설정/],
    [JSON.stringify({ ...valid, saved_at: 'invalid-date' }), /Invalid time/],
    ['가'.repeat(Math.floor(MAX_SCENARIO_BYTES / 3) + 1), /2MB/],
  ];
  for (const [text, reason] of cases) assert.throws(() => readScenario(text, FINGERPRINT), reason);
  assert.throws(() => readScenario({}, FINGERPRINT), /2MB/);
});

test('토큰 입력칸 없이 파일 저장·자동 저장을 실행하고 인증 정보를 제외한다', async t => {
  const f = fixture(t, { baseState: { ...makeState(), token: 'synthetic-do-not-save-token' } });
  const group = f.doc.querySelector('.scenario-controls');
  assert.equal(group.closest('section.build-panel')?.id, 'tool-scenario-panel');
  assert.equal(f.doc.querySelector('#tool-scenario').previousElementSibling?.id, 'tool-environment');
  assert.equal(f.doc.querySelector('#analysis-api-token'), null);
  f.click('scenario-export');
  assert.equal(f.downloads.length, 1);
  assert.match(f.downloads[0].download, /^FireLane_시나리오_.*\.json$/);
  const blob = f.blobs.get(f.downloads[0].href);
  assert.equal(blob.type, 'application/json');
  const text = await blob.text(), saved = readScenario(text, FINGERPRINT);
  assert.deepEqual(saved.placements, f.state.placements);
  assert.deepEqual(saved.environment, f.state.environment);
  assert.deepEqual(saved.view, f.state.view);
  assert.doesNotMatch(text, /synthetic-do-not-save-token|analysis-api-token/);
  assert.equal(f.writes.length, 1);
  assert.match(f.status.textContent, /자동 저장됨/);
  f.advance(1000);
  assert.deepEqual(f.revoked, [f.downloads[0].href]);
  assert.equal(f.doc.querySelectorAll('a[download]').length, 0);
});

test('서버 저장 버튼은 파일 다운로드 없이 장면 문서와 썸네일을 보내며 인증 값은 제외한다', async t => {
  const sent = [];
  const f = fixture(t, { baseState: { ...makeState(), token: 'synthetic-server-token' },
    libraryClient: { async create(payload) { sent.push(payload); return { scenario_id: 'server-scene-3', name: '시나리오 3' }; } } });
  assert.equal(f.doc.querySelector('#scenario-api-token'), null);
  assert.equal(f.doc.querySelector('#analysis-api-token'), null);
  f.click('scenario-save'); await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 1); assert.equal(sent[0].thumbnail.type, 'image/png');
  assert.deepEqual(readScenario(JSON.stringify(sent[0].document), FINGERPRINT).placements, makeState().placements);
  assert.doesNotMatch(JSON.stringify(sent[0]), /synthetic-server-token/);
  assert.equal(f.downloads.length, 0); assert.equal(f.ui.isBusy(), true);
  assert.match(f.status.textContent, /시나리오 3.*서버에 저장/);
  assert.deepEqual(f.identities, ['server-scene-3'], '서버가 부여한 ID를 자동촬영 설정으로 전달한다');
  assert.deepEqual(f.identityDocuments, [sent[0].document], '사진 등록에는 서버 저장과 CCTV 등록을 마친 정확한 장면을 전달한다');
  f.click('scenario-export'); f.click('scenario-reset');
  assert.equal(f.downloads.length, 0); assert.equal(f.confirmations.length, 0);
  f.doc.querySelector('#scenario-library-dialog [data-action="close"]').click();
  assert.equal(f.ui.isBusy(), false); assert.deepEqual(f.busy, [true, false]);
  f.click('scenario-export'); assert.equal(f.downloads.length, 1);
});

test('주소 시나리오는 이전 자동 복원 뒤 기존 검사·복원을 거쳐 등록 근거를 연결한다',async t=>{
  const next=makeState();next.placements=[];next.environment.period='night';
  const loaded=JSON.parse(encoded(next)),calls=[],proof={scenario_id:'scenario-auto',camera_ids:[]};
  const f=fixture(t,{initial:encoded(),libraryClient:{
    async document(id,options){calls.push({id,options});return loaded;},
    cameraRegistration(value){assert.equal(value,loaded);return proof;},
  }});
  assert.equal(f.restores.length,1,'브라우저의 이전 장면을 먼저 복원한다');
  await f.ui.loadServerScenario('scenario-auto');
  assert.equal(f.restores.length,2);assert.equal(f.state.environment.period,'night');
  assert.equal(calls[0].id,'scenario-auto');assert.equal(calls[0].options.sceneFingerprint,FINGERPRINT);
  assert.deepEqual(f.identities,['scenario-auto']);assert.deepEqual(f.identityRegistrations,[proof]);
  assert.deepEqual(f.busy,[true,false]);assert.equal(f.ui.isBusy(),false);
  assert.equal(JSON.parse(f.storage.get(SCENARIO_STORAGE_KEY)).environment.period,'night');
  assert.equal(f.doc.querySelector('#scenario-library-dialog').open,false,'자동 로드는 보관함을 열지 않는다');
});

test('자동 촬영 탭을 닫아도 편집기의 현재·구형 초안을 그대로 복원한다', async t => {
  for (const fingerprint of [FINGERPRINT, 'b'.repeat(64)]) {
    const draft = encoded(makeState(), fingerprint), storage = new Map([[SCENARIO_STORAGE_KEY, draft]]);
    const next = makeState(); next.placements = []; next.environment.period = 'night';
    const capture = fixture(t, { browserStorage: true, sharedStorage: storage,
      url: 'https://firelane.example/scene3d/integrated/?scenario_id=scenario-auto&executor_tab_id=tab-auto',
      libraryClient: { async document() { return JSON.parse(encoded(next)); } } });
    assert.equal(capture.restores.length, 0, '자동 촬영 탭은 편집기의 초안을 읽지 않는다');
    await capture.ui.loadServerScenario('scenario-auto');
    capture.ui.flush(); capture.hide();
    assert.equal(storage.get(SCENARIO_STORAGE_KEY), draft, '서버 복원·숨김 저장 모두 편집 초안을 보존한다');
    assert.equal(JSON.parse(capture.win.sessionStorage.getItem(SCENARIO_STORAGE_KEY)).environment.period, 'night');
    capture.ui.dispose(); capture.win.close();
    const editor = fixture(t, { browserStorage: true, sharedStorage: storage });
    if (fingerprint === FINGERPRINT) assert.deepEqual(editor.state.placements, makeState().placements);
    else { assert.match(editor.status.textContent, /기존 저장본을 보존/); editor.ui.flush(); }
    assert.equal(storage.get(SCENARIO_STORAGE_KEY), draft);
  }
});

test('불완전한 자동 연결 주소도 편집기 초안을 읽거나 덮어쓰지 않는다', t => {
  for (const query of ['?scenario_id=scenario-auto', '?executor_tab_id=tab-auto', '?scenario_id=&executor_tab_id=tab-auto']) {
    const draft = encoded(), f = fixture(t, { initial: draft, browserStorage: true,
      url: `https://firelane.example/scene3d/integrated/${query}` });
    const next = f.state; next.placements = []; f.setState(next); f.ui.flush();
    assert.equal(f.restores.length, 0);
    assert.equal(f.storage.get(SCENARIO_STORAGE_KEY), draft);
  }
});

test('주소 복원은 조회 실패·지문 불일치·작업 중 편집·중지·종료 때 현재 장면을 보존한다',async t=>{
  for(const mode of ['failure','fingerprint','edited','abort','dispose']) {
    let resolve,requestSignal;
    const pending=new Promise(done=>{resolve=done;});
    const loaded=JSON.parse(encoded());loaded.placements=[];
    if(mode==='fingerprint')loaded.scene_fingerprint='b'.repeat(64);
    const f=fixture(t,{libraryClient:{async document(_id,{signal}){requestSignal=signal;
      await pending;if(mode==='failure')throw new Error('시나리오 없음');return loaded;}}});
    const controller=new AbortController();
    const loading=f.ui.loadServerScenario('scenario-auto',{signal:controller.signal});
    const rejected=assert.rejects(loading);
    if(mode==='edited'){const next=f.state;next.environment.period='night';f.setState(next);}
    const before=f.state;
    if(mode==='abort')controller.abort(new Error('중지'));
    if(mode==='dispose')f.ui.dispose();
    resolve();await rejected;
    assert.deepEqual(f.state,before,mode);assert.equal(f.restores.length,0,mode);assert.equal(f.identities.length,0,mode);
    if(['abort','dispose'].includes(mode))assert.equal(requestSignal.aborted,true);
    if(mode!=='dispose')assert.equal(f.busy.at(-1),false);
  }
});

test('서버 보관함의 선택 항목도 기존 JSON 검사·장면 복원·브라우저 저장을 거친다', async t => {
  const next = makeState(); next.placements = []; next.environment.period = 'night';
  const loaded = JSON.parse(encoded(next));
  const f = fixture(t, { libraryClient: {
    async list() { return { items: [{ scenario_id: 'server-scene', name: '시나리오 2', created_at: SAVED_AT.toISOString(),
      scene_fingerprint: FINGERPRINT, summary: { object_count: 0, virtual_camera_count: 1, period: 'night', weather: 'snow' } }], next_cursor: null }; },
    async thumbnail() { return new Blob(['preview'], { type: 'image/png' }); },
    async document() { return loaded; },
  } });
  f.click('scenario-load'); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.inputClicks, 0); assert.equal(f.restores.length, 0);
  f.doc.querySelector('#scenario-library-dialog article button').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.restores.length, 1); assert.deepEqual(f.state.placements, []);
  assert.equal(f.state.environment.period, 'night');
  assert.deepEqual(f.state.environment.weather, next.environment.weather);
  assert.deepEqual(f.state.virtual_cameras, next.virtual_cameras);
  assert.deepEqual(f.state.selection, next.selection);
  assert.equal(JSON.parse(f.storage.get(SCENARIO_STORAGE_KEY)).environment.period, 'night');
  assert.equal(f.ui.isBusy(), false);
  assert.deepEqual(f.identities, ['server-scene']);
  assert.deepEqual(f.identityDocuments, [loaded]);
});

test('현재 시나리오 삭제는 서버 연결만 해제하고 다른 항목 삭제·실패·취소는 연결을 유지한다', async t => {
  for (const mode of ['current', 'other', 'failure', 'cancel']) {
    const selectedId = 'server-current', deletedId = mode === 'other' ? 'server-other' : selectedId;
    const loaded = JSON.parse(encoded()), sent = [];
    const f = fixture(t, { libraryClient: {
      async list() { return { items: [{ scenario_id: deletedId, name: '시험 시나리오',
        scene_fingerprint: FINGERPRINT }], next_cursor: null }; },
      async create() { return { scenario_id: selectedId, name: '현재 시나리오' }; },
      async thumbnail() { return new Blob(['preview'], { type: 'image/png' }); },
      async document() { return loaded; },
      async remove(id) { sent.push(id); if (mode === 'failure') throw new Error('권한 없음'); return { scenario_id: id }; },
    } });
    const tick = () => new Promise(resolve => setImmediate(resolve));
    f.click('scenario-save'); await tick();
    f.doc.querySelector('[data-action="close"]').click();
    const before = f.state, saved = f.storage.get(SCENARIO_STORAGE_KEY);
    f.click('scenario-load'); await tick();
    f.setConfirmation(mode !== 'cancel');
    f.doc.querySelector('[data-action="delete"]').click(); await tick();
    assert.deepEqual(sent, mode === 'cancel' ? [] : [deletedId]);
    assert.deepEqual(f.identities, mode === 'current' ? [selectedId, null] : [selectedId]);
    assert.deepEqual(f.state, before); assert.equal(f.restores.length, 0);
    assert.equal(f.storage.get(SCENARIO_STORAGE_KEY), saved);
    if (mode === 'current') {
      assert.equal(f.identityDocuments.at(-1), undefined);
      assert.equal(f.identityRegistrations.at(-1), undefined);
    }
  }
});

test('불러온 서버 시나리오의 삭제도 촬영 연결을 해제한다', async t => {
  const f = fixture(t, { libraryClient: {
    async list() { return { items: [{ scenario_id: 'loaded', name: '불러온 시나리오',
      scene_fingerprint: FINGERPRINT }], next_cursor: null }; },
    async document() { return JSON.parse(encoded()); },
    async thumbnail() { return new Blob(['preview'], { type: 'image/png' }); },
    async remove() { return { scenario_id: 'loaded' }; },
  } });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  f.click('scenario-load'); await tick(); f.doc.querySelector('#scenario-library-dialog article button').click(); await tick();
  f.click('scenario-load'); await tick(); f.setConfirmation(true);
  f.doc.querySelector('[data-action="delete"]').click(); await tick();
  assert.deepEqual(f.identities, ['loaded', null]); assert.equal(f.restores.length, 1);
});

test('서버 조회의 등록 근거는 현재 세션에만 전달하고 저장 파일이나 자동 복원에 넣지 않는다', async t => {
  const loaded = JSON.parse(encoded());
  const proof = { scenario_id: 'scenario-load', api_base: 'https://firelane.example/api/v1',
    camera_ids: [loaded.virtual_cameras[0].id] };
  const f = fixture(t, { libraryClient: {
    async list() { return { items: [{ scenario_id: proof.scenario_id, name: '시나리오',
      scene_fingerprint: FINGERPRINT }], next_cursor: null }; },
    async thumbnail() { return new Blob(['preview'], { type: 'image/png' }); },
    async document() { return loaded; },
    cameraRegistration(value) { assert.equal(value, loaded); return structuredClone(proof); },
  } });
  f.click('scenario-load'); await new Promise(resolve => setImmediate(resolve));
  f.doc.querySelector('#scenario-library-dialog article button').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.identityRegistrations, [proof]);
  assert.deepEqual(f.identityDocuments, [loaded]);
  const autoSaved = f.storage.get(SCENARIO_STORAGE_KEY);
  assert.doesNotMatch(autoSaved, /camera_ids|api_base|scenario-load/);
  f.click('scenario-export');
  assert.doesNotMatch(await f.blobs.get(f.downloads.at(-1).href).text(), /camera_ids|api_base|scenario-load/);
  const restored = fixture(t, { initial: autoSaved });
  assert.equal(restored.restores.length, 1); assert.deepEqual(restored.identityRegistrations, []);
  await f.chooseFile(f.textFile(encoded()));
  assert.equal(f.identities.at(-1), null); assert.equal(f.identityRegistrations.at(-1), undefined);
});

test('저장된 장면과 다르면 카메라 등록 근거도 현재 장면으로 전달하지 않는다', async t => {
  for (const edited of [false, true]) {
    let finish;
    const result = new Promise(resolve => { finish = resolve; });
    const saved = { scenario_id: 'scenario-save', name: '시나리오' };
    const proof = { scenario_id: saved.scenario_id, api_base: 'https://firelane.example/api/v1',
      camera_ids: [makeState().virtual_cameras[0].id] };
    const f = fixture(t, { libraryClient: { create: () => result,
      cameraRegistration(value) { assert.equal(value, saved); return structuredClone(proof); } } });
    f.click('scenario-save'); await new Promise(resolve => setImmediate(resolve));
    if (edited) { const state = f.state; state.placements = []; f.setState(state); }
    finish(saved); await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.identityRegistrations, [edited ? null : proof]);
    assert.equal(f.identities[0], edited ? null : saved.scenario_id);
  }
});

test('과거 저장본의 재시도 성공은 그 뒤에 편집한 장면의 서버 ID로 쓰지 않는다', async t => {
  let attempts=0;
  const f=fixture(t,{libraryClient:{async create(){
    if(++attempts===1)throw new Error('응답 연결 끊김');
    return {scenario_id:'earlier-scene',name:'시나리오 4'};
  }}});
  f.click('scenario-save');await new Promise(resolve=>setImmediate(resolve));
  f.doc.querySelector('#scenario-library-dialog [data-action="close"]').click();
  const next=f.state;next.placements=[];f.setState(next);
  f.click('scenario-save');await new Promise(resolve=>setImmediate(resolve));
  f.doc.querySelector('#scenario-library-dialog [data-action="retry"]').click();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(attempts,2);assert.deepEqual(f.identities,[null]);
  assert.deepEqual(f.identityDocuments,[null]);
  assert.deepEqual(f.state.placements,[]);
});

test('실패한 저장을 닫고 화면 시점·선택·패널만 바꾼 뒤 재시도하면 원래 장면 연결을 유지한다', async t => {
  const sent = []; let attempts = 0;
  const f = fixture(t, { libraryClient: { async create(payload) {
    sent.push(payload);
    if (++attempts === 1) throw new Error('가상 CCTV 등록 응답 연결 끊김');
    return { scenario_id: 'same-scene', name: '시나리오 6' };
  } } });
  f.click('scenario-save'); await new Promise(resolve => setImmediate(resolve));
  f.doc.querySelector('#scenario-library-dialog [data-action="close"]').click();
  const next = f.state;
  next.view.position = [60, 80, 100]; next.view.target = [30, 0, 40];
  next.selection.direction_id = 'direction-3-2'; next.selection.object_id = null;
  next.panels.sidebar_collapsed = false; next.panels.preview_collapsed = true;
  f.setState(next);
  f.click('scenario-save'); await new Promise(resolve => setImmediate(resolve));
  f.doc.querySelector('#scenario-library-dialog [data-action="retry"]').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 2); assert.equal(sent[1], sent[0], '원래 문서·대표 이미지·요청 키를 재사용한다');
  assert.deepEqual(f.identities, ['same-scene']); assert.deepEqual(f.identityDocuments, [sent[0].document]);
  assert.deepEqual(f.state.view, next.view); assert.deepEqual(f.state.selection, next.selection);
  assert.deepEqual(f.state.panels, next.panels);
  assert.deepEqual(sent[0].document.view, makeState().view, '등록한 저장본은 새 화면 시점으로 덮어쓰지 않는다');
});

test('저장 전송 중 날씨 애니메이션 시간만 흘러도 저장된 시나리오 연결을 유지한다', async t => {
  let finish, sent;
  const response = new Promise(resolve => { finish = resolve; });
  const baseState = makeState(); baseState.environment.weather.animated = true;
  const f = fixture(t, { baseState, libraryClient: { create(payload) { sent = payload; return response; } } });
  f.click('scenario-save'); await new Promise(resolve => setImmediate(resolve));
  const next = f.state; next.environment.weather.weather.phase_s += 20; f.setState(next);
  finish({ scenario_id: 'animated-scene', name: '시나리오 5' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.identities, ['animated-scene']);
  assert.deepEqual(f.identityDocuments, [sent.document]);
  assert.equal(sent.document.environment.weather.weather.phase_s, 1.25, '서버에 보낸 스냅샷은 변경하지 않는다');
});

test('저장 전송 중 실제 날씨·카메라·배치 변경은 이전 저장본의 연결을 무효화한다', async t => {
  for (const change of [
    state => { state.environment.weather.weather.strength = 0.8; },
    state => { state.virtual_cameras[0].heading_deg = 90; },
    state => { state.placements[0].center_m[0] += 1; },
  ]) {
    let finish;
    const response = new Promise(resolve => { finish = resolve; });
    const f = fixture(t, { libraryClient: { create: () => response } });
    f.click('scenario-save'); await new Promise(resolve => setImmediate(resolve));
    const next = f.state; change(next); f.setState(next);
    finish({ scenario_id: 'older-scene', name: '시나리오 5' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.identities, [null]); assert.deepEqual(f.identityDocuments, [null]);
  }
});

test('촬영 조건이 같아도 저장 문서의 자료 지문이 다르면 서버 시나리오 연결을 거절한다', async t => {
  const f = fixture(t, { libraryClient: { async create(payload) {
    payload.document.scene_fingerprint = 'b'.repeat(64);
    return { scenario_id: 'other-data-scene', name: '시나리오 7' };
  } } });
  f.click('scenario-save'); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.identities, [null]); assert.deepEqual(f.identityDocuments, [null]);
});

test('서버 연결 미준비는 서버 성공으로 표시하지 않고 기존 파일 보관은 제공한다', t => {
  const f = fixture(t);
  f.click('scenario-save'); assert.match(f.status.textContent, /서버.*준비하지 못/);
  f.click('scenario-load'); assert.match(f.status.textContent, /서버.*준비하지 못/);
  assert.equal(f.downloads.length, 0); assert.equal(f.inputClicks, 0);
  f.click('scenario-export'); f.click('scenario-import');
  assert.equal(f.downloads.length, 1); assert.equal(f.inputClicks, 1);
});

test('파일 선택 취소는 현재 장면을 유지하고 유효한 파일은 복원 후 자동 저장한다', async t => {
  const f = fixture(t), before = f.state;
  f.click('scenario-import');
  assert.equal(f.inputClicks, 1);
  await f.chooseFile(null);
  assert.deepEqual(f.state, before);
  assert.equal(f.restores.length, 0);
  const next = makeState(); next.placements = []; next.environment.period = 'night';
  await f.chooseFile(f.textFile(encoded(next)));
  assert.equal(f.restores.length, 1);
  assert.deepEqual(f.state.placements, []);
  assert.equal(f.state.environment.period, 'night');
  assert.deepEqual(JSON.parse(f.storage.get(SCENARIO_STORAGE_KEY)).placements, []);
  assert.equal(f.doc.querySelector('#scenario-save').disabled, false);
  assert.equal(f.doc.querySelector('#scenario-load').disabled, false);
  assert.equal(f.input.value, '');
});

test('거부된 파일은 현재 장면을 보존하고 비동기 파일 읽기 중 편집 시작도 확인한다', async t => {
  const f = fixture(t), before = f.state;
  for (const text of ['{ invalid', encoded(makeState(), 'other-fingerprint'),
    JSON.stringify({ ...JSON.parse(encoded()), version: 999 })]) {
    await f.chooseFile(f.textFile(text));
    assert.deepEqual(f.state, before);
    assert.equal(f.restores.length, 0);
    assert.match(f.status.textContent, /불러오기 실패/);
    assert.equal(f.status.dataset.state, 'error');
  }
  let textRead = false;
  await f.chooseFile({ size: MAX_SCENARIO_BYTES + 1, async text() { textRead = true; return encoded(); } });
  assert.equal(textRead, false);
  assert.match(f.status.textContent, /2MB/);
  f.setRestoreError(true);
  await f.chooseFile(f.textFile(encoded()));
  assert.deepEqual(f.state, before);
  assert.match(f.status.textContent, /배치 도로 검사 실패/);
  f.setRestoreError(false);
  let resolveText;
  const file = { size: 100, text: () => new Promise(resolve => { resolveText = resolve; }) };
  await f.chooseFile(file);
  assert.equal(f.doc.querySelector('#scenario-save').disabled, true);
  assert.equal(f.doc.querySelector('#scenario-load').disabled, true);
  f.setAllowed(false); resolveText(encoded());
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.state, before);
  assert.match(f.status.textContent, /편집·촬영/);
  assert.equal(f.doc.querySelector('#scenario-load').disabled, false);
});

test('편집·촬영 중에는 파일 저장/선택을 막고 종료 뒤 다시 사용할 수 있다', t => {
  const f = fixture(t);
  f.setAllowed(false); f.click('scenario-export'); f.click('scenario-import');
  assert.equal(f.downloads.length, 0);
  assert.equal(f.inputClicks, 0);
  assert.match(f.status.textContent, /편집·촬영/);
  f.setAllowed(true); f.click('scenario-import');
  assert.equal(f.inputClicks, 1);
});

test('자동 저장은 연속 조작을 합치고 동일 상태 중복 쓰기 없이 숨김/명시 flush에서 기록한다', t => {
  const f = fixture(t);
  f.emit('change'); f.advance(200); f.emit('pointerup'); f.advance(349);
  assert.equal(f.writes.length, 0);
  f.advance(1);
  assert.equal(f.writes.length, 1);
  f.emit('click'); f.advance(350);
  assert.equal(f.writes.length, 1, '저장 시각만 바뀐 같은 장면은 다시 쓰지 않는다');
  const changed = f.state; changed.view.position[0] = 45; f.setState(changed);
  f.emit('keyup'); f.hide();
  assert.equal(f.writes.length, 2);
  assert.equal(JSON.parse(f.writes.at(-1).value).view.position[0], 45);
  const final = f.state; final.placements = []; f.setState(final);
  assert.equal(f.ui.flush(), true);
  assert.equal(f.writes.length, 3);
  f.ui.dispose(); f.emit('change'); f.advance(500); f.hide();
  assert.equal(f.writes.length, 3);
  assert.equal(f.doc.querySelector('#scenario-save').disabled, true);
});

test('새로고침 시 이전 장면을 복원하고 초기 복원 실패는 원본 저장본을 덮어쓰지 않는다', t => {
  const initial = encoded();
  const success = fixture(t, { initial });
  assert.equal(success.restores.length, 1);
  assert.deepEqual(success.state.placements, makeState().placements);
  assert.match(success.status.textContent, /이전 장면 복원됨/);
  const failed = fixture(t, { initial, restoreError: true });
  assert.match(failed.status.textContent, /자동 복원 실패/);
  assert.match(failed.status.textContent, /기존 저장본을 보존/);
  failed.emit('change'); failed.advance(1000); failed.hide(); failed.ui.flush();
  assert.equal(failed.writes.length, 0);
  assert.equal(failed.storage.get(SCENARIO_STORAGE_KEY), initial);
  failed.click('scenario-export');
  assert.equal(failed.downloads.length, 1);
  assert.equal(failed.writes.length, 1, '명시적으로 현재 장면을 파일에 저장하면 자동 저장을 재개한다');
});

test('localStorage 접근/용량 실패를 표시하면서 파일 다운로드는 계속 제공한다', async t => {
  const denied = fixture(t, { storageGetError: true });
  assert.match(denied.status.textContent, /자동 복원 실패/);
  denied.click('scenario-export');
  assert.equal(denied.downloads.length, 1);
  assert.match(denied.status.textContent, /자동 저장 불가/);
  assert.equal(denied.writes.length, 0);
  assert.doesNotThrow(() => readScenario(encoded(), FINGERPRINT));
  const full = fixture(t, { storageSetError: true });
  full.emit('change'); full.advance(350);
  assert.match(full.status.textContent, /자동 저장 불가/);
  assert.equal(full.status.dataset.state, 'error');
  full.click('scenario-export');
  assert.equal(full.downloads.length, 1);
  const downloaded = await full.blobs.get(full.downloads[0].href).text();
  assert.deepEqual(readScenario(downloaded, FINGERPRINT).placements, makeState().placements);
  full.setWriteError(false); full.ui.flush();
  assert.equal(full.writes.length, 1);
  assert.match(full.status.textContent, /자동 저장됨/);
});

test('종료 뒤 늦게 도착한 파일은 현재 장면이나 저장소를 변경하지 않는다', async t => {
  const f = fixture(t), before = f.state;
  let resolveText;
  await f.chooseFile({ size: 100, text: () => new Promise(resolve => { resolveText = resolve; }) });
  f.ui.dispose(); resolveText(encoded());
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.state, before);
  assert.equal(f.restores.length, 0);
  assert.equal(f.writes.length, 0);
  assert.equal(f.doc.querySelector('#scenario-save').disabled, true);
});

function emptyScene() {
  return { placements: [], virtual_cameras: [], faults: [],
    environment: { appearance: 'realistic', period: 'day', weather: {
      weather: { mode: 'clear', strength: 0, phase_s: 0 }, preferredStrength: 0.5, animated: true } },
    view: { mode: 'top', position: [20, 180, 40.0018], target: [20, 0, 40], up: [0, 1, 0] },
    selection: { direction_id: null, object_id: null },
    panels: { sidebar_collapsed: false, top_collapsed: false, preview_collapsed: false, objects_open: false } };
}

test('초기화 확인을 취소하면 배치·편집 복원 호출·기존 자동 저장본을 그대로 유지한다', t => {
  const initial = encoded(), f = fixture(t, { initial, baseState: emptyScene(), confirmReset: false });
  const before = f.state, restoreCount = f.restores.length;
  f.click('scenario-reset');
  assert.equal(f.confirmations.length, 1);
  assert.equal(f.restores.length, restoreCount, '편집 이력을 변경할 restoreState를 호출하지 않는다');
  assert.deepEqual(f.state, before);
  f.advance(1000);
  assert.equal(f.storage.get(SCENARIO_STORAGE_KEY), initial, '취소 클릭의 버블링도 캐시를 덮어쓰지 않는다');
  assert.equal(f.writes.length, 0);
});

test('초기화는 자동복원 전 기본 장면으로 돌아가며 다음 새로고침에서도 초기화 상태를 유지한다', async t => {
  const defaults = emptyScene(), f = fixture(t, { initial: encoded(), baseState: defaults });
  assert.equal(f.state.placements.length, 1);
  f.click('scenario-export');
  const external = f.blobs.get(f.downloads[0].href), previousDownload = await external.text();
  const priorWrites = f.writes.length;
  f.click('scenario-reset');
  assert.equal(f.confirmations.length, 1);
  assert.equal(f.restores.length, 2, '시작 시 자동복원 한 번과 초기화 복원 한 번');
  for (const key of Object.keys(defaults)) assert.deepEqual(f.state[key], defaults[key]);
  assert.equal(f.writes.length, priorWrites + 1);
  const cache = f.storage.get(SCENARIO_STORAGE_KEY), cached = readScenario(cache, FINGERPRINT);
  for (const key of Object.keys(defaults)) assert.deepEqual(cached[key], defaults[key]);
  assert.equal(await external.text(), previousDownload, '이미 내려받은 JSON 파일은 변경하지 않는다');
  assert.match(f.messages.at(-1).message, /초기화/);
  const reloaded = fixture(t, { initial: cache, baseState: emptyScene() });
  for (const key of Object.keys(defaults)) assert.deepEqual(reloaded.state[key], defaults[key]);
  assert.match(reloaded.status.textContent, /복원됨/);
});

test('초기화는 편집·촬영 중 또는 파일 읽기 대기 중이면 확인창과 상태 변경을 막는다', async t => {
  const f = fixture(t, { initial: encoded(), baseState: emptyScene() }), before = f.state;
  const restoreCount = f.restores.length;
  f.setAllowed(false); f.click('scenario-reset');
  assert.equal(f.confirmations.length, 0);
  assert.equal(f.restores.length, restoreCount);
  assert.deepEqual(f.state, before);
  assert.match(f.status.textContent, /편집·촬영/);
  f.setAllowed(true);
  let resolveText;
  await f.chooseFile({ size: 100, text: () => new Promise(resolve => { resolveText = resolve; }) });
  assert.equal(f.doc.querySelector('#scenario-reset').disabled, true);
  f.click('scenario-reset');
  // Programmatic dispatch also cannot bypass the loading guard.
  f.doc.querySelector('#scenario-reset').dispatchEvent(new f.win.Event('click', { bubbles: true }));
  assert.equal(f.confirmations.length, 0);
  assert.equal(f.restores.length, restoreCount);
  assert.deepEqual(f.state, before);
  resolveText(encoded()); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.doc.querySelector('#scenario-reset').disabled, false);
  f.ui.dispose();
  assert.equal(f.doc.querySelector('#scenario-reset').disabled, true);
});

test('초기화 저장 실패는 화면 변경과 재접속 보존 실패를 구분해 알리고 기존 파일을 보존한다', t => {
  const initial = encoded(), defaults = emptyScene();
  const f = fixture(t, { initial, baseState: defaults, storageSetError: true });
  f.click('scenario-reset');
  for (const key of Object.keys(defaults)) assert.deepEqual(f.state[key], defaults[key]);
  assert.equal(f.storage.get(SCENARIO_STORAGE_KEY), initial);
  assert.equal(f.writes.length, 0);
  assert.equal(f.status.dataset.state, 'error');
  assert.match(f.status.textContent, /저장.*(불가|실패|못)|(?:불가|실패).*저장/);
  assert.match(f.messages.at(-1).message, /저장.*(불가|실패|못)|(?:불가|실패).*저장/);
  assert.doesNotMatch(f.messages.at(-1).message, /새로고침.*유지|자동 저장됨/);
});

test('초기화 복원 자체가 거부되면 기존 장면과 자동 저장본을 유지한다', t => {
  const initial = encoded(), f = fixture(t, { initial, baseState: emptyScene() });
  const before = f.state;
  f.setRestoreError(true); f.click('scenario-reset');
  assert.equal(f.confirmations.length, 1);
  assert.deepEqual(f.state, before);
  assert.equal(f.storage.get(SCENARIO_STORAGE_KEY), initial);
  assert.equal(f.writes.length, 0);
  assert.equal(f.status.dataset.state, 'error');
  assert.match(f.status.textContent, /초기화.*실패/);
});

test('파일 불러오기와 초기화는 이전 서버 시나리오 ID를 남기지 않는다', async t => {
  const f=fixture(t);
  await f.chooseFile(f.textFile(encoded()));
  assert.deepEqual(f.identities,[null]);
  f.click('scenario-reset');
  assert.deepEqual(f.identities,[null,null]);
  f.setRestoreError(true);
  await f.chooseFile(f.textFile(encoded()));
  assert.deepEqual(f.identities,[null,null], '실패한 복원은 현재 ID를 변경하지 않는다');
});

test('장면은 적용됐지만 화면 갱신이 실패하면 오래된 서버 ID를 무효화한다', async t => {
  const f=fixture(t);
  f.setRestoreError('after-apply');
  await f.chooseFile(f.textFile(encoded()));
  assert.deepEqual(f.identities,[null]);
  assert.match(f.status.textContent,/장면은 변경/);
  f.click('scenario-reset');
  assert.deepEqual(f.identities,[null,null]);
});

test('canvas 우클릭 회전이 포인터 전파를 중단해도 확정된 방향을 자동 저장한다', t => {
  const f = fixture(t);
  const canvas = f.doc.createElement('canvas');
  f.doc.querySelector('#viewport').append(canvas);
  canvas.addEventListener('pointerup', event => {
    event.stopImmediatePropagation();
    const next = f.state;
    next.placements[0].heading_deg = 90;
    f.setState(next);
  }, { capture: true });
  canvas.dispatchEvent(new f.win.Event('pointerup', { bubbles: true }));
  assert.equal(f.writes.length, 0, '캡처 단계에서 미확정 상태를 즉시 저장하지 않는다');
  f.advance(350);
  const stored = JSON.parse(f.storage.get(SCENARIO_STORAGE_KEY));
  assert.equal(stored.placements[0].heading_deg, 90);
  f.ui.dispose();
  canvas.dispatchEvent(new f.win.Event('pointerup', { bubbles: true }));
  f.advance(350);
  assert.equal(f.writes.length, 1, 'dispose 시 capture 단계 구독도 해제한다');
});

// #459: 실제 장면 변경만 GIS 현재 화면을 갱신하며 저장 실패와 별개로 알린다.
test('배치·회전·삭제·환경 변경은 알리고 화면 이동·패널·날씨 시간 변화는 제외한다', async t => {
  const f=fixture(t);
  const display=f.state;display.view.position[0]++;display.panels.sidebar_collapsed=false;
  display.environment.weather.weather.phase_s++;
  f.setState(display);f.emit('pointerup');await flushLive();f.advance(350);
  assert.equal(f.sceneChanges.length,0);
  for(const change of [
    state=>state.placements.push({...state.placements[0],id:'trial-obstacle-2'}),
    state=>state.placements[0].center_m[0]++,
    state=>state.placements[0].heading_deg+=90,
    state=>state.placements.pop(),
    state=>state.environment.period='day',
  ]) {
    const state=f.state;change(state);f.setState(state);f.emit('pointerup');await flushLive();f.advance(350);
  }
  assert.equal(f.sceneChanges.length,5);
  f.emit('click');await flushLive();f.advance(350);assert.equal(f.sceneChanges.length,5);
});

test('자동 저장 실패·손상본 보존 중에도 실제 편집 변경을 한 번씩 알린다', async t => {
  for(const options of [{storageSetError:true},{storageGetError:true},{initial:'{broken'}]) {
    const f=fixture(t,options), previous=f.storage.get(SCENARIO_STORAGE_KEY);
    for(let i=0;i<2;i++) {
      const state=f.state;state.placements[0].heading_deg+=10;f.setState(state);
      f.emit('pointerup');await flushLive();f.advance(350);
    }
    assert.equal(f.sceneChanges.length,2);assert.equal(f.writes.length,0);
    assert.equal(f.storage.get(SCENARIO_STORAGE_KEY),previous);
  }
});

async function liveFixture(t) {
  let sender, receive;
  const sent=[], captures=[];
  const f=fixture(t,{onSceneChange:()=>sender.sceneChanged()});
  sender=createLiveViewSender({
    getContext:()=>({scenarioId:'scenario-one',version:scenarioSceneContent(f.state)}),canCapture:()=>true,
    capture:async()=>{
      captures.push(f.state);
      return [{direction_id:'direction-one',captured_at:'2026-11-18T00:00:00Z',image:new Blob(['frame'],{type:'image/png'})}];
    },
    createChannel:()=>({addEventListener:(_type,fn)=>{receive=fn;},removeEventListener(){},close(){},postMessage:value=>sent.push(value)}),
    setTimer:(fn,ms)=>f.win.setTimeout(fn,ms),clearTimer:id=>f.win.clearTimeout(id),
  });
  t.after(()=>sender.dispose());
  receive({data:{type:'watch',scenario_id:'scenario-one',camera_id:'camera-one'}});
  await new Promise(resolve=>setImmediate(resolve));assert.equal(sent.length,1);
  return {f,sent,captures};
}
const flushLive=()=>new Promise(resolve=>setImmediate(resolve));

test('실제 장면 알림과 송신 연결은 편집 확정 후 500ms에 한 번 보내며 저장은 350ms에 유지한다', async t => {
  const {f,sent}=await liveFixture(t);
  const state=f.state;state.placements[0].center_m[0]++;f.setState(state);f.emit('pointerup');
  await flushLive();
  assert.equal(f.sceneChanges.length,1,'편집 이벤트가 끝나면 저장을 기다리지 않고 장면 변경을 알린다');
  f.advance(349);assert.equal(f.writes.length,0);
  f.advance(1);assert.equal(f.writes.length,1);
  assert.equal(f.sceneChanges.length,1,'350ms 저장은 같은 장면을 다시 알리지 않는다');
  f.advance(149);await flushLive();assert.equal(sent.length,1);
  f.advance(1);await flushLive();assert.equal(sent.length,2);
  f.advance(500);await flushLive();assert.equal(sent.length,2,'저장 때문에 같은 그림을 두 번 보내지 않는다');
});

test('0ms·400ms 연속 편집은 899ms까지 보내지 않고 마지막 편집 뒤 500ms에 한 번만 보낸다', async t => {
  const {f,sent,captures}=await liveFixture(t);
  const edit=()=>{const state=f.state;state.placements[0].center_m[0]++;f.setState(state);f.emit('pointerup');};
  edit();await flushLive();
  f.advance(350);f.advance(50);
  edit();await flushLive();
  assert.equal(f.sceneChanges.length,2,'첫 저장 뒤의 새 편집도 송신 타이머를 다시 시작한다');
  f.advance(100);await flushLive();assert.equal(sent.length,1,'첫 편집의 500ms 예약은 취소된다');
  f.advance(250);assert.equal(f.writes.length,2);
  f.advance(149);await flushLive();assert.equal(sent.length,1,'마지막 편집에서 499ms까진 추가 촬영하지 않는다');
  f.advance(1);await flushLive();assert.equal(sent.length,2);
  assert.equal(captures.length,2,'최초 watch와 마지막 편집만 촬영한다');
  assert.equal(captures[1].placements[0].center_m[0],makeState().placements[0].center_m[0]+2);
  f.advance(500);await flushLive();assert.equal(sent.length,2);
});

test('root capture 이후 canvas에서 확정된 회전도 이벤트 종료부터 500ms에 보낸다', async t => {
  const {f,sent,captures}=await liveFixture(t);
  const canvas=f.doc.createElement('canvas');f.doc.querySelector('#viewport').append(canvas);
  canvas.addEventListener('pointerup',event=>{
    event.stopImmediatePropagation();
    const state=f.state;state.placements[0].heading_deg=90;f.setState(state);
  },{capture:true});
  canvas.dispatchEvent(new f.win.Event('pointerup',{bubbles:true}));
  assert.equal(f.writes.length,0,'root capture 단계에서는 아직 확정되지 않은 상태를 저장하지 않는다');
  await flushLive();assert.equal(f.sceneChanges.length,1,'canvas의 확정 결과를 이벤트 종료 뒤 확인한다');
  f.advance(350);assert.equal(f.writes.length,1);
  f.advance(149);await flushLive();assert.equal(sent.length,1);
  f.advance(1);await flushLive();assert.equal(sent.length,2);
  assert.equal(captures[1].placements[0].heading_deg,90);
  assert.equal(f.sceneChanges.length,1,'저장 이후에 회전 완료를 중복 통지하지 않는다');
});
