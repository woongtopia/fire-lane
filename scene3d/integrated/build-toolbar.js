/* 장면 편집기의 분류·펼침만 관리한다. 배치 검증과 Undo는 기존 편집기에 맡긴다. */
const TOOLS = ['placement', 'environment', 'scenario'];
const PERIOD_LABELS = { morning: '아침', day: '낮', evening: '저녁', night: '밤' };
const WEATHER_LABELS = { clear: '맑음', overcast: '흐림', rain: '비', snow: '눈', fog: '안개' };

export function bindBuildToolbar({ root, onCancel, onDeselect, getEnvironment }) {
  const get = id => root.querySelector(`#${id}`);
  const dock = get('object-dock'), viewport = get('viewport');
  const doc = root.ownerDocument;
  const buttons = TOOLS.map(name => ({ name, button: get(`tool-${name}`), panel: get(`tool-${name}-panel`) }));
  const closeButton = get('tool-panel-close');
  const disclosures = [get('fleet-details'), root.querySelector('.object-more'), get('view-settings')].filter(Boolean);
  const cleanups = [];
  let active = null, locked = false, disposed = false;
  let previous = { objectId: null, virtualId: null, mode: 'idle', virtualMode: 'idle' };

  function listen(node, event, callback) {
    node.addEventListener(event, callback);
    cleanups.push(() => node.removeEventListener(event, callback));
  }
  function focusMapIfHidden(container) {
    if (container?.contains(doc.activeElement)) viewport.focus({ preventScroll: true });
  }
  function closeDisclosures(except = null) {
    for (const node of disclosures) if (node !== except && node.open) {
      focusMapIfHidden(node);
      node.open = false;
    }
    dock.dataset.disclosureOpen = String(disclosures.some(node => node.open));
  }
  function show(name) {
    for (const item of buttons) {
      if (item.name !== name) focusMapIfHidden(item.panel);
      item.panel.hidden = item.name !== name;
      item.button.setAttribute('aria-expanded', String(item.name === name));
    }
    active = name;
    dock.dataset.activeTool = name ?? '';
    closeButton.hidden = name === null;
  }
  function close({ focusButton = false } = {}) {
    const old = active;
    if (old === null) return false;
    show(null);
    if (focusButton) get(`tool-${old}`).focus({ preventScroll: true });
    return true;
  }
  function refreshEnvironment() {
    if (disposed) return;
    const { period, weather } = getEnvironment();
    const strength = weather.mode === 'clear' ? '' : ` ${Math.round(weather.strength * 100)}%`;
    get('environment-summary').textContent = `${PERIOD_LABELS[period]} · ${WEATHER_LABELS[weather.mode]}${strength}`;
  }
  for (const { name, button } of buttons) {
    button.disabled = false;
    listen(button, 'click', () => {
      if (locked || disposed) return;
      onCancel();
      closeDisclosures();
      show(active === name ? null : name);
      button.focus({ preventScroll: true });
    });
  }
  listen(closeButton, 'click', () => close({ focusButton: true }));
  for (const disclosure of disclosures) listen(disclosure, 'toggle', () => {
    if (disposed) return;
    dock.dataset.disclosureOpen = String(disclosures.some(node => node.open));
    if (!disclosure.open) return;
    close();
    closeDisclosures(disclosure);
  });
  for (const id of ['deselect-object', 'deselect-camera']) listen(get(id), 'click', () => {
    if (locked || disposed) return;
    onDeselect();
    viewport.focus({ preventScroll: true });
  });
  // 기존 환경 제어기가 확정한 값만 요약한다. 시나리오 복원은 아래 메서드로 갱신한다.
  listen(root, 'change', event => {
    if (event.target.id?.startsWith('weather-')) refreshEnvironment();
  });
  listen(root, 'click', event => {
    if (event.target.closest?.('.time-buttons button')) refreshEnvironment();
  });
  show(null);
  dock.dataset.disclosureOpen = String(disclosures.some(node => node.open));
  refreshEnvironment();
  return {
    close,
    refreshEnvironment,
    updateEditing(next) {
      if (disposed) return;
      const began = next.mode !== 'idle' && next.mode !== previous.mode
        || next.virtualMode !== 'idle' && next.virtualMode !== previous.virtualMode;
      const selected = next.objectId && next.objectId !== previous.objectId
        || next.virtualId && next.virtualId !== previous.virtualId;
      if (began || selected) { close(); closeDisclosures(); }
      if (!next.objectId) focusMapIfHidden(get('selection'));
      const cameraContext = get('virtual-camera-context');
      const showCamera = Boolean(next.virtualId || next.virtualMode !== 'idle');
      if (!showCamera) focusMapIfHidden(cameraContext);
      cameraContext.hidden = !showCamera;
      get('placement-guide').hidden = next.mode === 'idle';
      previous = { ...next };
    },
    setLocked(value) {
      locked = Boolean(value);
      for (const { button } of buttons) button.disabled = locked || disposed;
      for (const id of ['deselect-object', 'deselect-camera']) get(id).disabled = locked || disposed;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const cleanup of cleanups.splice(0)) cleanup();
      for (const { button } of buttons) button.disabled = true;
    },
  };
}
