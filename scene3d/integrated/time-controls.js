/* 선택한 시간대는 장면 적용에 성공한 뒤 확정한다. 조명 값은 장면 모듈이 관리한다. */
const PERIODS = Object.freeze(['morning', 'day', 'evening', 'night']);

export function validateTimePeriod(period) {
  if (!PERIODS.includes(period)) throw new RangeError('아침·낮·저녁·밤 중 시간대를 선택하세요.');
  return period;
}

export function bindTimeOfDayControls({ root, applyTimeOfDay, onFailure }) {
  if (typeof root?.querySelector !== 'function' || typeof applyTimeOfDay !== 'function') {
    throw new TypeError('시간대 조작 화면과 장면 적용 함수가 필요합니다.');
  }
  const buttons = PERIODS.map(period => {
    const button = root.querySelector(`#time-${period}`);
    if (!button) throw new Error(`시간대 조작 요소가 없습니다: time-${period}`);
    return { period, button };
  });
  let selected = 'day', busy = false, applying = false, disposed = false;
  const cleanups = [];

  function syncControls() {
    for (const { period, button } of buttons) {
      button.value = period;
      button.setAttribute('aria-pressed', String(period === selected));
      button.disabled = busy || applying || disposed;
    }
  }

  function changePeriod(period, button) {
    if (disposed) return;
    if (busy || applying || button.disabled) { syncControls(); return; }
    let failure;
    try {
      if (button.value !== period) throw new RangeError('아침·낮·저녁·밤 중 시간대를 선택하세요.');
      if (period !== selected) {
        applying = true;
        syncControls();
        applyTimeOfDay(period);
        selected = period;
      }
    } catch (error) {
      failure = error;
    } finally {
      applying = false;
      syncControls();
    }
    if (failure) {
      if (onFailure) onFailure(failure);
      else throw failure;
    }
  }

  for (const { period, button } of buttons) {
    const onClick = () => changePeriod(period, button);
    button.addEventListener('click', onClick);
    cleanups.push(() => button.removeEventListener('click', onClick));
  }
  syncControls();

  return {
    getPeriod() { return selected; },
    restorePeriod(period) {
      validateTimePeriod(period);
      if (disposed || busy || applying) throw new Error('시간대 조작을 마친 뒤 시나리오를 불러와 주세요.');
      if (period === selected) return;
      applying = true;
      syncControls();
      try {
        applyTimeOfDay(period);
        selected = period;
      } finally {
        applying = false;
        syncControls();
      }
    },
    setBusy(value) {
      if (typeof value !== 'boolean') throw new TypeError('시간대 조작 대기 상태가 필요합니다.');
      if (disposed) return;
      busy = value;
      syncControls();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const cleanup of cleanups.splice(0)) cleanup();
      syncControls();
    },
  };
}
