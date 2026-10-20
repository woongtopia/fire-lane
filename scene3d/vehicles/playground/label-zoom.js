/* 캔버스 위 HTML 지점·차량 표식도 같은 관찰 휠을 사용한다. 다른 패널의 스크롤은 건드리지 않는다. */
export function bindSceneLabelZoom({ container, canvas, controls }) {
  function wheel(event) {
    if (event.defaultPrevented || controls.enabled === false || controls.enableZoom === false) return;
    const label = event.target?.closest?.(".camera-label, .vehicle-label");
    if (!label || !container.contains(label)) return;
    const WheelEvent = canvas.ownerDocument.defaultView.WheelEvent;
    const forwarded = new WheelEvent("wheel", {
      deltaX: event.deltaX, deltaY: event.deltaY, deltaZ: event.deltaZ, deltaMode: event.deltaMode,
      clientX: event.clientX, clientY: event.clientY, screenX: event.screenX, screenY: event.screenY,
      ctrlKey: event.ctrlKey, altKey: event.altKey, shiftKey: event.shiftKey, metaKey: event.metaKey,
      button: event.button, buttons: event.buttons, cancelable: event.cancelable,
      // OrbitControls의 canvas 리스너에만 전달하고 container로 다시 올라오지 않는다.
      bubbles: false,
    });
    if (!canvas.dispatchEvent(forwarded)) event.preventDefault();
  }
  container.addEventListener("wheel", wheel, { passive: false });
  return { dispose() { container.removeEventListener("wheel", wheel); } };
}
