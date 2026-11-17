/* GIS 요청 대기의 설정·표시만 담당한다. 요청 수령·촬영·서버 보고는 실행기에 맡긴다. */
import { EXPECTED_ANALYSIS_OUTCOMES } from '../cctv/analysis-input.js';
import { isExecutorIdentifier } from './capture-executor.js';

const identifier = isExecutorIdentifier;

export function bindCaptureConnection({ root, getSettings, onStart, onStop, onContextChange = () => {} }) {
  const get = name => root.querySelector(`#capture-connection-${name}`);
  const form = get('form'), status = get('status'), start = get('start'), stop = get('stop');
  const scenario = get('scenario'), tab = get('tab'), expected = get('expected');
  const basis = get('basis'), width = get('width');
  const fields = [scenario, tab, expected, basis, width];
  if (![form, status, start, stop, ...fields].every(Boolean)
      || [getSettings, onStart, onStop, onContextChange].some(value => typeof value !== 'function')) {
    throw new Error('GIS 자동 촬영 설정 화면을 준비하지 못했습니다.');
  }
  const cleanups = [], secrets = new Set();
  let active = false, starting = false, stopping = false, disposed = false, generation = 0;
  let preparation = null;
  const context = () => ({ scenarioId: scenario.value.trim(), executorTabId: tab.value.trim() });
  function clean(value) {
    let message = String(value ?? '');
    for (const secret of secrets) if (secret) message = message.split(secret).join('[인증 정보 제거]');
    return message.replace(/Bearer\s+[^\s"<>]+/gi, 'Bearer [인증 정보 제거]').slice(0, 1000);
  }
  function report(message, error = false) {
    if (disposed) return;
    status.textContent = clean(message);
    status.dataset.state = error ? 'error' : active ? 'connected' : 'idle';
  }
  function render() {
    for (const field of fields) field.disabled = active || starting || stopping || disposed;
    start.disabled = active || starting || stopping || disposed;
    stop.disabled = !active || stopping || disposed;
  }
  function listen(node, event, handler) {
    node.addEventListener(event, handler);
    cleanups.push(() => node.removeEventListener(event, handler));
  }
  function notifyContext() {
    if (disposed) return;
    onContextChange(context());
  }
  function settings() {
    const value = context();
    if (!identifier(value.scenarioId) || !identifier(value.executorTabId)) {
      throw new Error('시나리오 ID와 촬영 탭 ID를 영문·숫자·밑줄·하이픈 128자 이내로 입력하세요.');
    }
    if (!EXPECTED_ANALYSIS_OUTCOMES.includes(expected.value) || !basis.value.trim()
        || basis.value.trim().length > 2000) {
      throw new Error('촬영 전에 기대 결과와 그 근거를 입력하세요.');
    }
    const number = width.value.trim() === '' ? null : Number(width.value);
    if (width.validity?.badInput || number !== null && (!Number.isFinite(number) || number < 0)) {
      throw new Error('기대 통행 폭은 0 이상의 숫자여야 합니다. 미확인이라면 비워 두세요.');
    }
    const shared = getSettings() ?? {};
    if (typeof shared.token === 'string' && shared.token) secrets.add(shared.token);
    return { ...shared, ...value, expectedOutcome: expected.value, expectedBasis: basis.value.trim(),
      expectedFreeWidthM: number, privacyReviewRef: shared.privacyReviewRef || 'simulation-test' };
  }
  function update(snapshot = {}) {
    if (disposed) return;
    active = snapshot.active === true;
    report(snapshot.message || (active ? 'GIS 촬영 요청을 기다리고 있습니다.' : 'GIS 자동 촬영 연결이 중지됐습니다.'),
      snapshot.status === 'error');
    render();
  }
  async function begin(event, automatic = null, prepare = null) {
    event?.preventDefault();
    if (disposed || active || starting || stopping) return;
    const epoch = ++generation;
    const before = context();
    try {
      let config;
      if (automatic) {
        if (!identifier(automatic.scenarioId) || !identifier(automatic.executorTabId) || typeof prepare !== 'function') {
          throw new Error('자동 연결의 시나리오·촬영 탭을 확인해 주세요.');
        }
        // 시나리오 ID는 실제 장면 복원이 성공한 뒤 확정한다. 실패한 URL의 ID를 수동 촬영에 남기지 않는다.
        tab.value = automatic.executorTabId;
        const shared = getSettings() ?? {};
        if (typeof shared.token === 'string' && shared.token) secrets.add(shared.token);
        config = {...shared,...automatic,expectationMode:'unassessed',expectedOutcome:null,
          expectedBasis:null,expectedFreeWidthM:null,privacyReviewRef:shared.privacyReviewRef || 'simulation-test'};
      } else config = settings();
      starting = true; active = true; render();
      report(automatic ? '서버 시나리오를 준비한 뒤 GIS 촬영 요청을 기다립니다.' : 'GIS 촬영 요청을 확인하고 있습니다.');
      if (!automatic) notifyContext();
      if (automatic) {
        preparation = new AbortController();
        await prepare(preparation.signal);
        if (disposed || epoch !== generation || preparation.signal.aborted) return {active:false,status:'stopped'};
        preparation = null;
        if (![before.scenarioId, automatic.scenarioId].includes(scenario.value.trim())
            || tab.value !== automatic.executorTabId) {
          throw new Error('시나리오·촬영 탭이 바뀌어 자동 대기를 시작하지 않았습니다.');
        }
        scenario.value = automatic.scenarioId;
        notifyContext();
      }
      const snapshot = await onStart(config);
      if (!disposed && epoch === generation && snapshot && typeof snapshot.active === 'boolean') update(snapshot);
      return !disposed && epoch === generation ? snapshot : {active:false,status:'stopped'};
    } catch (error) {
      if (!disposed && epoch === generation) {
        active = false;
        report(error?.message || 'GIS 요청 대기를 시작하지 못했습니다.', true);
        return {active:false,status:'error',message:clean(error?.message || 'GIS 요청 대기를 시작하지 못했습니다.')};
      }
      return {active:false,status:'stopped'};
    } finally {
      if (!disposed && epoch === generation) { preparation = null; starting = false; render(); }
    }
  }
  async function end() {
    if (disposed || !active || stopping) return;
    const epoch = ++generation;
    preparation?.abort(new Error('자동 연결을 중지했습니다.')); preparation = null;
    starting = false; stopping = true; render();
    report('진행 중인 요청을 정리하고 연결을 중지합니다.');
    try {
      const snapshot = await onStop();
      if (!disposed && epoch === generation) update(snapshot && typeof snapshot.active === 'boolean'
        ? snapshot : { active: false, status: 'stopped', message: 'GIS 자동 촬영 연결이 중지됐습니다.' });
    } catch (error) {
      if (!disposed && epoch === generation) report(error?.message || '연결 중지를 확인하지 못했습니다.', true);
    } finally {
      if (!disposed && epoch === generation) { stopping = false; render(); }
    }
  }
  listen(form, 'submit', event => { void begin(event); });
  listen(stop, 'click', () => { void end(); });
  for (const field of [scenario, tab]) listen(field, 'change', notifyContext);
  render();
  report('설정을 확인한 뒤 GIS 요청 대기를 시작하세요.');
  return {
    update,
    startAutomatic: (context,prepare) => begin(null,context,prepare),
    stop: end,
    getScenarioId: () => scenario.value.trim(),
    getExecutorTabId: () => tab.value.trim(),
    setScenarioId(id) {
      if (disposed) return;
      scenario.value = typeof id === 'string' ? id : '';
      // 서버 장면을 바꾸면 연결 중에도 실제 문맥이 바뀐다. 실행기가 이를 감지해 중단한다.
      notifyContext();
    },
    dispose() {
      if (disposed) return;
      disposed = true; ++generation;
      preparation?.abort(new Error('촬영 연결 화면이 종료됐습니다.')); preparation = null;
      for (const cleanup of cleanups.splice(0)) cleanup();
      secrets.clear(); render();
    },
  };
}
