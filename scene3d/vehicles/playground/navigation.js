/* 관찰 카메라만 이동한다. 배치 좌표·GCTV 촬영 시점은 변경하지 않는다. */
const DIRECTIONS = { KeyW: [0, 1], KeyA: [-1, 0], KeyS: [0, -1], KeyD: [1, 0] };
const keyCode = (event) => event.code || `Key${String(event.key).toUpperCase()}`;
const editing = (target) => Boolean(target?.isContentEditable
  || target?.closest?.("input, textarea, select, [contenteditable]:not([contenteditable='false']), .preview-resize-handle"));

/**
 * OrbitControls의 지면 pan과 같은 화면 오른쪽·지면 앞 방향 및 거리/FOV 배율을 쓴다.
 * 키 입력의 기준 속도는 초당 화면 높이 한 번이다. 실제 마우스의 이동 속도를 뜻하지 않는다.
 * 키도 마우스 panSpeed와 같은 배율을 적용한다. 대각선과 프레임률은 속도를 늘리지 않는다.
 */
export function createViewNavigation({ camera, controls, element, canNavigate = () => true,
  beforeMove = () => {}, onFailure }) {
  const document = element.ownerDocument, window = document.defaultView;
  const keys = new Set();
  let frame = null, previous = 0, disposed = false;
  const allowed = () => !disposed && !document.hidden && document.hasFocus()
    && element.isConnected && controls.enabled && controls.enablePan !== false
    && !editing(document.activeElement) && canNavigate();

  function stop() {
    keys.clear();
    if (frame !== null) window.cancelAnimationFrame(frame);
    frame = null;
    previous = 0;
  }

  function applyPending(now) {
    try {
      if (!allowed() || !keys.size) { stop(); return false; }
      // 포커스 상실 외의 긴 프레임 지연도 한 번에 멀리 이동시키지 않는다.
      const seconds = Math.max(0, Math.min((now - previous) / 1000, 0.1));
      // 입력 이벤트보다 앞선 시각을 가진 첫 RAF도 누름 이전 시간을 포함하지 않는다.
      previous = Math.max(previous, now);
      let horizontal = 0, vertical = 0;
      for (const key of keys) { horizontal += DIRECTIONS[key][0]; vertical += DIRECTIONS[key][1]; }
      const length = Math.hypot(horizontal, vertical);
      if (length && seconds) {
        // 줌·관찰 중심 변경 직후에도 마우스와 같은 최신 지면 이동 배율을 사용한다.
        beforeMove();
        camera.updateMatrixWorld(true);
        const matrix = camera.matrix.elements;
        const right = { x: matrix[0], y: matrix[1], z: matrix[2] };
        // screenSpacePanning=false인 마우스 panUp과 동일한 camera.up × right.
        const up = { x: camera.up.y * right.z - camera.up.z * right.y,
          y: camera.up.z * right.x - camera.up.x * right.z,
          z: camera.up.x * right.y - camera.up.y * right.x };
        const distance = 2 * camera.position.distanceTo(controls.target)
          * Math.tan(camera.fov * Math.PI / 360) * controls.panSpeed * seconds;
        for (const point of [camera.position, controls.target]) {
          point.addScaledVector(right, horizontal / length * distance);
          point.addScaledVector(up, vertical / length * distance);
        }
        controls.update();
      }
      return !disposed;
    } catch (error) {
      stop();
      onFailure?.(error);
      return false;
    }
  }

  function step(now) {
    frame = null;
    if (applyPending(now) && keys.size) frame = window.requestAnimationFrame(step);
  }

  function down(event) {
    if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey
        || editing(event.target) || event.key === "Escape") { stop(); return; }
    const code = keyCode(event);
    if (!DIRECTIONS[code] || event.defaultPrevented || !allowed()
        || (event.repeat && !keys.has(code))) return;
    event.preventDefault();
    if (keys.has(code)) return;
    const now = window.performance.now();
    // 두 번째 방향키를 누르기 전까지는 기존 방향으로만 움직인 시간이다.
    if (keys.size && !applyPending(now)) return;
    keys.add(code);
    previous = now;
    if (frame === null) {
      frame = window.requestAnimationFrame(step);
    }
  }

  function up(event) {
    const code = keyCode(event);
    if (!keys.has(code)) return;
    // 느린 GPU에서 첫 RAF보다 먼저 키를 떼어도 짧은 누름을 버리지 않는다.
    // blur·입력창·편집 전환은 stop()으로 취소하며 이 마지막 이동을 적용하지 않는다.
    applyPending(window.performance.now());
    keys.delete(code);
    if (!keys.size) stop();
  }

  function focus(event) { if (editing(event.target)) stop(); }
  window.addEventListener("keydown", down);
  window.addEventListener("keyup", up);
  window.addEventListener("blur", stop);
  window.addEventListener("pointerdown", stop, true);
  document.addEventListener("focusin", focus);
  document.addEventListener("compositionstart", stop);
  document.addEventListener("visibilitychange", stop);
  return {
    stop,
    dispose() {
      if (disposed) return;
      disposed = true;
      stop();
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", stop);
      window.removeEventListener("pointerdown", stop, true);
      document.removeEventListener("focusin", focus);
      document.removeEventListener("compositionstart", stop);
      document.removeEventListener("visibilitychange", stop);
    },
  };
}
