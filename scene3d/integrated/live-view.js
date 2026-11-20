/* 같은 출처의 GIS에 보기 전용 CCTV 그림만 보낸다. 계약: CONNECT §5.4, #459. */
export const LIVE_VIEW_CHANNEL = 'firelane-live-view';
const RETRY_MS = 500;
const identifier = value => typeof value === 'string' && value.length <= 256 && value.trim().length > 0;
const sameContext = (left, right) => left.scenarioId === right.scenarioId && left.version === right.version;
const reason = error => typeof error?.message === 'string' && error.message.trim()
  ? error.message.slice(0, 500) : 'CCTV 화면을 만들지 못했습니다. 3D 탭을 확인해 주세요.';

function checkedFrames(value) {
  if (!Array.isArray(value) || !value.length) throw new Error('이 CCTV에서 보여 줄 수 있는 방향이 없습니다.');
  const directions = new Set();
  return value.map(frame => {
    if (!identifier(frame?.direction_id) || directions.has(frame.direction_id)
        || !(frame.image instanceof Blob) || !frame.image.size || !/^image\/(png|jpeg|webp)$/.test(frame.image.type)
        || typeof frame.captured_at !== 'string' || !Number.isFinite(Date.parse(frame.captured_at))
        || !/(?:Z|[+-]\d{2}:\d{2})$/.test(frame.captured_at)) {
      throw new Error('CCTV 방향·촬영 시각·그림 파일을 확인할 수 없습니다.');
    }
    directions.add(frame.direction_id);
    return { direction_id: frame.direction_id, captured_at: frame.captured_at, image: frame.image };
  });
}

/** capture는 현재 카메라의 Blob 배열만 돌려준다. 서버 저장·사진 등록·AI 실행을 연결하지 않는다. */
export function createLiveViewSender({ getContext, canCapture, capture,
  createChannel = name => new globalThis.BroadcastChannel(name), setTimer = setTimeout, clearTimer = clearTimeout,
  debounceMs = 500 } = {}) {
  if ([getContext, canCapture, capture, createChannel, setTimer, clearTimer].some(value => typeof value !== 'function')
      || !Number.isFinite(debounceMs) || debounceMs < 0) throw new TypeError('현재 화면 연결 설정을 확인해 주세요.');
  const channel = createChannel(LIVE_VIEW_CHANNEL);
  if (!channel || ['postMessage', 'addEventListener', 'removeEventListener', 'close']
    .some(key => typeof channel[key] !== 'function')) {
    try { channel?.close?.(); } catch { /* 지원하지 않는 연결도 정리를 시도한다. */ }
    throw new Error('이 브라우저에서 현재 화면 탭 연결을 사용할 수 없습니다.');
  }
  let watched = null, generation = 0, pending = false, running = false, timer = null, disposed = false;
  const current = (request, epoch) => !disposed && watched === request && generation === epoch;
  const context = () => {
    const value = getContext();
    return { scenarioId: value?.scenarioId ?? null, version: value?.version };
  };
  function cancelTimer() {
    if (timer !== null) clearTimer(timer);
    timer = null;
  }
  function schedule(delay) {
    cancelTimer();
    timer = setTimer(() => { timer = null; void drain(); }, delay);
  }
  function post(request, epoch, contents) {
    if (!current(request, epoch)) return;
    try { channel.postMessage({ type: 'frame', scenario_id: request.scenarioId, camera_id: request.cameraId, ...contents }); }
    catch { /* 탭 종료·Blob 전달 실패는 편집과 다음 요청을 막지 않는다. */ }
  }
  async function drain() {
    if (disposed || !watched || !pending || running || timer !== null) return;
    const request = watched, epoch = generation;
    let before;
    try {
      if (!canCapture()) { schedule(RETRY_MS); return; }
      before = context();
    } catch (error) {
      pending = false; post(request, epoch, { message: reason(error) }); return;
    }
    pending = false; running = true;
    try {
      if (before.scenarioId !== request.scenarioId) {
        post(request, epoch, { message: '3D 탭에서 같은 시나리오를 불러온 뒤 CCTV를 다시 확인해 주세요.' });
        return;
      }
      let frames, failure;
      const isCurrent = () => {
        if (!current(request, epoch)) return false;
        try { return Boolean(canCapture()) && sameContext(before, context()); } catch { return false; }
      };
      try { frames = await capture(request.cameraId, { isCurrent }); } catch (error) { failure = error; }
      if (!current(request, epoch)) return;
      // PNG 인코딩 중 편집·시나리오 전환·자동 회차 시작이 일어나면 옛 그림을 보내지 않는다.
      const after = context(), available = canCapture();
      if (!available || !sameContext(before, after)) {
        pending = true; schedule(available ? debounceMs : RETRY_MS); return;
      }
      if (failure !== undefined) throw failure;
      post(request, epoch, { frames: checkedFrames(frames) });
    } catch (error) {
      post(request, epoch, { message: reason(error) });
    } finally {
      running = false;
      if (pending && !disposed && timer === null) void drain();
    }
  }
  function invalidate(delay = 0) {
    if (disposed) return;
    generation++; pending = watched !== null; cancelTimer();
    if (!pending) return;
    if (delay > 0) schedule(delay);
    else void drain();
  }
  function onMessage(event) {
    const value = event?.data;
    if (disposed || value?.type !== 'watch' || !identifier(value.scenario_id) || !identifier(value.camera_id)) return;
    watched = { scenarioId: value.scenario_id, cameraId: value.camera_id };
    invalidate();
  }
  try { channel.addEventListener('message', onMessage); }
  catch (error) { try { channel.close(); } catch { /* 처음 연결 오류를 보존한다. */ } throw error; }
  return {
    sceneChanged() { invalidate(debounceMs); },
    contextChanged() { invalidate(); },
    availabilityChanged() { invalidate(); },
    dispose() {
      if (disposed) return;
      disposed = true; generation++; pending = false; watched = null; cancelTimer();
      try { channel.removeEventListener('message', onMessage); } catch { /* 닫기는 계속 시도한다. */ }
      try { channel.close(); } catch { /* 늦은 촬영 완료는 current 검사에서 버린다. */ }
    },
  };
}
