/* 서버·파일 장면 보관과 브라우저 새로고침 복원. API 인증·사진·분석 결과는 저장하지 않는다. */
import { bindScenarioLibrary } from './scenario-library.js';
import { readExecutorLocation } from './capture-executor.js';
export const SCENARIO_FORMAT = 'firelane.scene3d-scenario';
export const SCENARIO_STORAGE_KEY = 'firelane.scene3d.scenario.v1';
export const MAX_SCENARIO_BYTES = 2 * 1024 * 1024;

export function scenarioDocument(state, fingerprint, now = new Date()) {
  return { format: SCENARIO_FORMAT, version: 1, scene_fingerprint: fingerprint,
    saved_at: now.toISOString(),
    placements: state.placements, virtual_cameras: state.virtual_cameras,
    environment: state.environment, view: state.view, faults: state.faults,
    selection: state.selection, panels: state.panels };
}

/** 저장 연결과 사진 등록이 같은 촬영 조건을 비교한다. 고장 기록 순서는 조건이 아니다. */
export function scenarioSceneContent(state) {
  const environment = structuredClone(state.environment);
  // 화면 시점·선택·패널·저장 시각과 움직이는 비·눈의 시간만 비교에서 제외한다.
  if (environment?.weather?.weather) delete environment.weather.weather.phase_s;
  const faults = [...state.faults].sort((a, b) => a.direction_id.localeCompare(b.direction_id)
    || a.site_id.localeCompare(b.site_id));
  // PostgreSQL JSONB에서 되돌아온 객체의 키 순서는 촬영 조건이 아니다.
  // 좌표·배치 배열의 순서와 실제 값은 유지하고 객체 키만 정규화한다.
  return JSON.stringify({ placements: state.placements, virtual_cameras: state.virtual_cameras,
    environment, faults }, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
}

export function readScenario(text, fingerprint) {
  if (typeof text !== 'string' || new TextEncoder().encode(text).length > MAX_SCENARIO_BYTES) {
    throw new Error('시나리오 파일은 2MB 이하의 JSON이어야 합니다.');
  }
  let value;
  try { value = JSON.parse(text); } catch { throw new Error('시나리오 JSON을 읽을 수 없습니다.'); }
  if (!value || value.format !== SCENARIO_FORMAT || value.version !== 1) {
    throw new Error('지원하는 FireLane 시나리오 파일이 아닙니다.');
  }
  if (value.scene_fingerprint !== fingerprint) {
    throw new Error('저장 당시의 도로·카메라·차량·고정 환경 자료와 현재 자료가 다릅니다. 같은 자료 버전에서 불러와 주세요.');
  }
  for (const key of ['placements', 'virtual_cameras', 'faults']) {
    if (!Array.isArray(value[key]) || value[key].length > 1000) throw new Error('시나리오 객체 목록이 올바르지 않습니다.');
  }
  for (const key of ['environment', 'view', 'selection', 'panels']) {
    if (!value[key] || typeof value[key] !== 'object' || Array.isArray(value[key])) throw new Error('시나리오 화면 설정이 없습니다.');
  }
  // 파일에 임의로 추가된 인증·API 필드를 다시 내보내거나 저장하지 않는다.
  return scenarioDocument(value, fingerprint, new Date(value.saved_at));
}

export function bindScenarioSession({ root, fingerprint, getState, restoreState, canUse = () => true,
  getStorage = null, onStatus = () => {},
  libraryClient = null, getThumbnail, onBusy = () => {}, onSceneIdentity = () => {}, onSceneChange = () => {} }) {
  const doc = root.ownerDocument, win = doc.defaultView;
  if (!getStorage) {
    let automatic = true;
    try { automatic = readExecutorLocation(win.location.href) !== null; }
    catch { /* 잘못된 자동 연결 주소도 수동 편집기의 초안을 건드리지 않는다. */ }
    // 이 페이지의 저장 영역은 처음에 고정한다. 촬영 탭의 복원·편집·종료 저장은 탭 안에만 남긴다.
    getStorage = () => automatic ? win.sessionStorage : win.localStorage;
  }
  const save = root.querySelector('#scenario-save'), load = root.querySelector('#scenario-load');
  const exportButton = root.querySelector('#scenario-export'), importButton = root.querySelector('#scenario-import');
  const reset = root.querySelector('#scenario-reset');
  const input = root.querySelector('#scenario-file'), status = root.querySelector('#scenario-status');
  // 자동 복원 전에 완성된 GCTV3 기본 장면을 보관한다. 현재 복원본을 초기값으로 삼지 않는다.
  const initialState = structuredClone(getState());
  let lastSceneContent = scenarioSceneContent(initialState);
  let disposed = false, loading = false, restoring = false, timer = null, storageBlocked = false;
  let lastContent = null, currentScenarioId = null;
  let serverLoad = null;
  function identify(id, saved, registration) {
    currentScenarioId = id;
    onSceneIdentity(id, saved, registration);
  }
  const cleanups = [];
  const buttons = [save, load, reset, exportButton, importButton].filter(Boolean);
  const disable = value => { for (const button of buttons) button.disabled = value; };
  const library = libraryClient ? bindScenarioLibrary({ root, client: libraryClient, fingerprint,
    getDocument: () => current(), getThumbnail, canUse: () => !loading && !restoring && canUse(), onBusy,
    restoreDocument(text, item, registration) {
      applyServerDocument(text, item?.scenario_id ?? null, registration);
    },
    onStored(item, saved, registration) {
      // 재시도는 과거 저장본일 수 있다. 다른 현재 장면에 그 서버 ID를 붙이지 않는다.
      const sameScene = saved?.scene_fingerprint === fingerprint
        && scenarioSceneContent(saved) === scenarioSceneContent(current());
      persist(true); identify(sameScene ? item?.scenario_id ?? null : null, sameScene ? saved : null,
        sameScene ? registration : null);
    },
    onDeleted(id) {
      // 서버의 촬영·사진 등록 연결만 해제하고 현재 배치와 브라우저 자동 저장본은 보존한다.
      if (id === currentScenarioId) identify(null);
    },
    onStatus(message, kind) { report(message, kind === 'error'); if (kind !== 'error') onStatus(message, kind); },
  }) : null;
  const listen = (target, type, handler, options) => {
    target.addEventListener(type, handler, options);
    cleanups.push(() => target.removeEventListener(type, handler, options));
  };
  function report(message, error = false) {
    status.textContent = message; status.title = message;
    status.dataset.state = error ? 'error' : 'ready';
    if (error) onStatus(message, 'error');
  }
  const current = () => scenarioDocument(getState(), fingerprint);
  function notifySceneChange(value) {
    const sceneContent = scenarioSceneContent(value);
    if (sceneContent === lastSceneContent) return;
    lastSceneContent = sceneContent;
    // 현재 장면 알림은 브라우저 저장 지연·성공 여부와 독립적이다(#459).
    onSceneChange();
  }
  function persist(force = false) {
    if (disposed || restoring || loading) return false;
    try {
      const value = current();
      notifySceneChange(value);
      if (storageBlocked && !force) return false;
      const content = JSON.stringify({ ...value, saved_at: null });
      if (!force && content === lastContent) return true;
      const text = JSON.stringify(value);
      if (new TextEncoder().encode(text).length > MAX_SCENARIO_BYTES) throw new Error('장면이 자동 저장 한도를 넘었습니다.');
      getStorage().setItem(SCENARIO_STORAGE_KEY, text);
      lastContent = content; storageBlocked = false;
      report('현재 브라우저에 자동 저장됨');
      return true;
    } catch {
      report('자동 저장 불가 · 서버 또는 파일로 장면을 보관하세요.', true);
      return false;
    }
  }
  function flush() { win.clearTimeout(timer); timer = null; return persist(); }
  function schedule(event) {
    if (event?.target?.closest?.('#scenario-reset')) return;
    if (disposed || restoring || loading) return;
    // pointerup의 capture 단계 뒤에 실행되는 편집 확정까지 반영한다.
    win.queueMicrotask(() => {
      if (disposed || restoring || loading) return;
      try { notifySceneChange(current()); }
      catch { report('장면 변경을 확인할 수 없습니다. 서버 또는 파일로 장면을 보관하세요.', true); }
    });
    win.clearTimeout(timer); timer = win.setTimeout(flush, 350);
  }
  function restoreText(text) {
    const value = readScenario(text, fingerprint);
    restoring = true;
    try { restoreState(value); }
    catch (error) { if (error.sceneApplied) identify(null); throw error; }
    finally { restoring = false; }
    storageBlocked = false; lastContent = null;
    return value;
  }
  function applyServerDocument(text, id, registration) {
    const saved = restoreText(text);
    persist(true); identify(id, saved, registration);
    return saved;
  }
  async function loadServerScenario(id, {signal} = {}) {
    if (disposed || loading || restoring || library?.isBusy() || !canUse()) {
      throw new Error('진행 중인 편집·촬영을 마친 뒤 시나리오를 불러와 주세요.');
    }
    if (!libraryClient || typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
      throw new Error('자동 연결에 필요한 서버 시나리오 ID를 확인해 주세요.');
    }
    const controller = new AbortController();
    const combined = AbortSignal.any([controller.signal,...(signal ? [signal] : [])]);
    if (combined.aborted) throw combined.reason;
    const before = scenarioSceneContent(current());
    serverLoad = controller; loading = true; disable(true); onBusy(true);
    report('자동 촬영에 사용할 서버 시나리오를 불러오고 있습니다.');
    let locked = true;
    try {
      const value = await libraryClient.document(id,{signal:combined,sceneFingerprint:fingerprint});
      if (combined.aborted || disposed) throw combined.reason || new Error('시나리오 연결이 종료됐습니다.');
      if (!canUse() || before !== scenarioSceneContent(current())) {
        throw new Error('불러오는 동안 장면이 변경됐습니다. 현재 장면을 유지하며 수동 연결을 기다립니다.');
      }
      const registration = libraryClient.cameraRegistration?.(value) ?? null;
      // 기존 복원 제어기는 잠긴 장면 변경을 거절하므로 동기 적용 직전에만 잠금을 푼다.
      onBusy(false); locked = false; loading = false;
      const saved = applyServerDocument(typeof value === 'string' ? value : JSON.stringify(value),id,registration);
      report('서버 시나리오를 불러왔습니다. GIS 촬영 요청 대기를 준비합니다.');
      return saved;
    } catch (error) {
      if (!disposed) report(error.sceneApplied
        ? `장면은 변경됐으나 화면 갱신에 실패했습니다. ${error.message}`
        : `자동 불러오기 실패 · ${error.message} 수동으로 시나리오를 확인해 주세요.`,true);
      throw error;
    } finally {
      if (serverLoad === controller) serverLoad = null;
      loading = false;
      if (!disposed) { if (locked) onBusy(false); disable(false); }
    }
  }
  function exportFile() {
    if (loading || disposed || library?.isBusy()) return;
    if (!canUse()) { report('진행 중인 편집·촬영을 마친 뒤 저장해 주세요.', true); return; }
    try {
      const value = current(), text = JSON.stringify(value, null, 2);
      if (new TextEncoder().encode(text).length > MAX_SCENARIO_BYTES) throw new Error('시나리오 파일이 2MB를 넘습니다.');
      const url = win.URL.createObjectURL(new win.Blob([text], { type: 'application/json' }));
      const link = doc.createElement('a');
      link.href = url; link.download = `FireLane_시나리오_${value.saved_at.replace(/[:.]/g, '-')}.json`;
      doc.body.append(link);
      try { link.click(); } finally { link.remove(); win.setTimeout(() => win.URL.revokeObjectURL(url), 1000); }
      persist(true);
      onStatus('시나리오 파일을 저장했습니다. 불러오면 배치·날씨·시간대·화면 위치를 복원합니다.');
    } catch (error) { report(`시나리오 저장 실패 · ${error.message}`, true); }
  }
  function resetScene() {
    if (disposed || loading || restoring || library?.isBusy()) return;
    if (!canUse()) { report('진행 중인 편집·촬영을 마친 뒤 초기화해 주세요.', true); return; }
    const confirmed = win.confirm('화면을 처음 상태로 초기화할까요?\n배치한 차량·장애물·가상 CCTV와 편집 이력이 비워지고, 날씨·시간대·화면 시점이 기본값으로 돌아갑니다.\n현재 장면을 보관하려면 취소하고 시나리오를 먼저 저장하세요.');
    if (!confirmed || disposed) return;
    if (!canUse()) { report('진행 중인 편집·촬영을 마친 뒤 초기화해 주세요.', true); return; }
    win.clearTimeout(timer); timer = null;
    try {
      restoring = true;
      try { restoreState(structuredClone(initialState)); identify(null); }
      catch (error) { if (error.sceneApplied) identify(null); throw error; }
      finally { restoring = false; }
      storageBlocked = false; lastContent = null;
      if (persist(true)) {
        report('초기화됨 · 새로고침해도 이 상태 유지');
        onStatus('화면을 초기화했습니다. GCTV3 시작 시점 · 맑음 · 낮 · 배치 객체 없음');
      } else {
        report('화면은 초기화했지만 자동 저장하지 못했습니다. 새로고침하면 이전 장면이 나타날 수 있습니다.', true);
      }
    } catch (error) {
      report(error.sceneApplied
        ? `장면 초기화 후 화면 갱신에 실패했습니다. ${error.message}`
        : `초기화 실패 · ${error.message} 현재 장면은 유지합니다.`, true);
    }
  }
  async function importFile() {
    const file = input.files?.[0]; input.value = '';
    if (!file || disposed || loading || library?.isBusy()) return;
    if (!canUse()) { report('진행 중인 편집·촬영을 마친 뒤 불러와 주세요.', true); return; }
    loading = true; disable(true);
    try {
      if (file.size > MAX_SCENARIO_BYTES) throw new Error('시나리오 파일은 2MB 이하여야 합니다.');
      const text = await file.text();
      if (disposed) return;
      if (!canUse()) throw new Error('진행 중인 편집·촬영을 마친 뒤 다시 불러와 주세요.');
      restoreText(text);
      identify(null);
      loading = false;
      persist(true);
      onStatus('시나리오를 불러왔습니다. 불러온 배치부터 새 편집 이력을 시작합니다.');
    } catch (error) { if (!disposed) report(error.sceneApplied
      ? `장면은 변경됐으나 화면 갱신에 실패했습니다. ${error.message} 다시 불러오거나 새로고침해 주세요.`
      : `불러오기 실패 · ${error.message} 현재 장면은 유지합니다.`, true); }
    finally { loading = false; if (!disposed) disable(false); }
  }
  listen(save, 'click', () => {
    if (disposed || loading || restoring) return;
    if (library) void library.save();
    else report('서버 시나리오 연결을 준비하지 못했습니다. 파일로 저장할 수 있습니다.', true);
  });
  listen(load, 'click', () => {
    if (disposed || loading || restoring) return;
    if (library) void library.open();
    else report('서버 시나리오 연결을 준비하지 못했습니다. 파일 불러오기를 사용할 수 있습니다.', true);
  });
  if (exportButton) listen(exportButton, 'click', exportFile);
  listen(reset, 'click', resetScene);
  if (importButton) listen(importButton, 'click', () => {
    if (disposed || loading || restoring || library?.isBusy()) return;
    if (!canUse()) { report('진행 중인 편집·촬영을 마친 뒤 불러와 주세요.', true); return; }
    input.click();
  });
  listen(input, 'change', importFile);
  // 우클릭 회전의 canvas 제어기가 전파를 중단해도 확정 뒤 저장 예약은 남긴다.
  listen(root, 'pointerup', schedule, { capture: true });
  for (const event of ['keyup', 'change', 'click', 'toggle']) listen(root, event, schedule);
  listen(doc, 'visibilitychange', () => { if (doc.hidden) flush(); });
  disable(false);
  try {
    const text = getStorage().getItem(SCENARIO_STORAGE_KEY);
    if (text) {
      restoreText(text);
      report('이전 장면 복원됨 · 변경 사항 자동 저장');
      onStatus('새로고침 전 장면을 복원했습니다. 배치·날씨·시간대·화면 위치를 유지합니다.');
    } else report('변경 사항 자동 저장 · 파일로도 보관 가능');
  } catch (error) {
    storageBlocked = true;
    report(`자동 복원 실패 · ${error.message} 기존 저장본을 보존합니다. 화면 초기화 또는 파일 저장·불러오기 후 자동 저장을 재개합니다.`, true);
  }
  return { schedule, flush, loadServerScenario, isBusy: () => loading || restoring || Boolean(library?.isBusy()), dispose() {
    if (disposed) return;
    disposed = true; serverLoad?.abort(new Error('시나리오 연결이 종료됐습니다.'));
    win.clearTimeout(timer); cleanups.splice(0).forEach(fn => fn()); library?.dispose();
    disable(true);
  } };
}
