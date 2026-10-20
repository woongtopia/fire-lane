/* 날씨 조작과 화면 공간의 비·눈. WebGL 장면은 설정 변경 때만 갱신한다. */
import { describeWeather, drawWeatherPrecipitation } from '../weather/weather.js';

const FRAME_INTERVAL_MS = 50;
const isPrecipitation = state => state.mode === 'rain' || state.mode === 'snow';

export function bindWeatherControls({ root, applyWeather, onFailure }) {
  const doc = root?.ownerDocument, win = doc?.defaultView;
  if (!doc || !win || typeof applyWeather !== 'function') {
    throw new TypeError('날씨 조작 화면과 장면 적용 함수가 필요합니다.');
  }
  const get = id => {
    const element = root.querySelector(`#${id}`);
    if (!element) throw new Error(`날씨 조작 요소가 없습니다: ${id}`);
    return element;
  };
  const mode = get('weather-mode'), strength = get('weather-strength');
  const strengthValue = get('weather-strength-value'), animate = get('weather-animate');
  const previewCard = get('preview-card'), previewBody = get('preview-body');
  const canvases = [get('weather-scene-overlay'), get('weather-preview-overlay')].map(canvas => {
    const context = canvas.getContext('2d');
    if (!context) throw new Error('비·눈을 표시할 화면을 준비하지 못했습니다.');
    return { canvas, context };
  });
  let state = describeWeather({ mode: 'clear', strength: 0.5, phase_s: 0 });
  let preferredStrength = 0.5;
  let animated = true, busy = false, disposed = false, frame = null, lastFrameAt = null;
  let overlaysCleared = false;
  const cleanups = [];

  function report(error) {
    if (onFailure) onFailure(error);
    else throw error;
  }

  function syncControls() {
    mode.value = state.mode;
    strength.value = String(Math.round(preferredStrength * 100));
    strengthValue.textContent = `${Math.round(preferredStrength * 100)}%`;
    animate.checked = animated;
    mode.disabled = busy;
    strength.disabled = busy || state.mode === 'clear';
    animate.disabled = busy || !isPrecipitation(state);
  }

  function draw() {
    if (disposed) return;
    const active = isPrecipitation(state);
    if (!active) {
      // 정적 날씨에서는 강수를 제거한 뒤 화면 이동마다 빈 레이어를 다시 지우지 않는다.
      // 숨겨진 동안 바뀐 크기는 다음 강수 표시 때 새로 측정한다.
      if (overlaysCleared) return;
      for (const { canvas, context } of canvases) {
        context.clearRect(0, 0, canvas.width, canvas.height);
        canvas.hidden = true;
      }
      overlaysCleared = true;
      return;
    }
    overlaysCleared = false;
    const layouts = canvases.map(entry => ({ ...entry, rect: entry.canvas.parentElement.getBoundingClientRect() }));
    const card = previewCard.hidden ? null : previewCard.getBoundingClientRect();
    for (const { canvas, context, rect } of layouts) {
      // 투명 강수 레이어의 픽셀 수를 제한한다. 캡처는 원래 촬영 해상도로 따로 그린다.
      const width = Math.max(1, Math.round(rect.width));
      const height = Math.max(1, Math.round(rect.height));
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      context.clearRect(0, 0, width, height);
      canvas.hidden = false;
      if (rect.width > 0 && rect.height > 0) {
        drawWeatherPrecipitation(context, width, height, state);
      }
    }
    // CCTV는 같은 WebGL canvas의 scissor 영역이다. 투명 카드 뒤의 전체 장면
    // 강수를 지워 미리보기 전용 강수와 두 번 겹치지 않게 한다.
    if (card && card.width > 0 && card.height > 0) {
      const viewport = layouts[0].rect;
      canvases[0].context.clearRect(card.left - viewport.left, card.top - viewport.top, card.width, card.height);
    }
  }

  function stopAnimation() {
    if (frame !== null) win.cancelAnimationFrame(frame);
    frame = null;
    lastFrameAt = null;
  }

  function shouldAnimate() {
    return !disposed && !busy && !doc.hidden && animated && isPrecipitation(state);
  }

  function tick(timestamp) {
    frame = null;
    if (!shouldAnimate()) { lastFrameAt = null; return; }
    if (lastFrameAt === null) lastFrameAt = timestamp;
    const elapsed = timestamp - lastFrameAt;
    if (elapsed >= FRAME_INTERVAL_MS) {
      state = describeWeather({ ...state, phase_s: state.phase_s + elapsed / 1000 });
      lastFrameAt = timestamp;
      try { draw(); } catch (error) { stopAnimation(); animated = false; syncControls(); report(error); return; }
    }
    frame = win.requestAnimationFrame(tick);
  }

  function syncAnimation() {
    if (!shouldAnimate()) stopAnimation();
    else if (frame === null) frame = win.requestAnimationFrame(tick);
  }

  function changeWeather() {
    if (disposed) return;
    if (busy) { syncControls(); return; }
    try {
      const amount = Number(strength.value) / 100;
      if (!Number.isFinite(amount) || amount < 0.1 || amount > 1) {
        throw new RangeError('날씨 강도는 10%부터 100% 사이여야 합니다.');
      }
      const proposed = describeWeather({ mode: mode.value, strength: amount, phase_s: state.phase_s });
      if (proposed.mode !== state.mode || proposed.strength !== state.strength) {
        applyWeather(proposed);
        state = proposed;
      }
      preferredStrength = amount;
    } catch (error) {
      syncControls();
      syncAnimation();
      report(error);
      return;
    }
    syncControls();
    try { draw(); } catch (error) { report(error); }
    syncAnimation();
  }

  function onAnimationChange() {
    if (disposed) return;
    if (!busy && isPrecipitation(state)) animated = animate.checked;
    syncControls();
    syncAnimation();
  }

  function previewStrength() {
    if (disposed) return;
    if (busy) { syncControls(); return; }
    const value = Number(strength.value);
    if (Number.isFinite(value) && value >= 10 && value <= 100) {
      strengthValue.textContent = `${Math.round(value)}%`;
    }
  }

  function listen(element, type, callback) {
    element.addEventListener(type, callback);
    cleanups.push(() => element.removeEventListener(type, callback));
  }
  listen(mode, 'change', changeWeather);
  // 드래그 중에는 숫자만 표시하고 손을 놓을 때 장면에 적용한다.
  listen(strength, 'input', previewStrength);
  listen(strength, 'change', changeWeather);
  listen(animate, 'change', onAnimationChange);
  listen(doc, 'visibilitychange', syncAnimation);
  const redraw = () => {
    if (disposed) return;
    try { draw(); } catch (error) { report(error); }
  };
  listen(previewBody, 'scroll', redraw);
  if (typeof win.ResizeObserver === 'function') {
    const observer = new win.ResizeObserver(redraw);
    for (const { canvas } of canvases) observer.observe(canvas.parentElement);
    cleanups.push(() => observer.disconnect());
  } else {
    listen(win, 'resize', redraw);
  }
  syncControls();
  draw();

  return {
    getSnapshot() { return describeWeather(state); },
    redraw,
    setBusy(value) {
      if (typeof value !== 'boolean') throw new TypeError('날씨 조작 대기 상태가 필요합니다.');
      if (disposed) return;
      busy = value;
      syncControls();
      syncAnimation();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopAnimation();
      for (const cleanup of cleanups.splice(0)) cleanup();
      for (const { canvas, context } of canvases) {
        context.clearRect(0, 0, canvas.width, canvas.height);
        canvas.hidden = true;
      }
      mode.disabled = true;
      strength.disabled = true;
      animate.disabled = true;
    },
  };
}
