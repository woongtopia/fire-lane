/* 사진 표시 영역 안에서만 확대·이동한다. 원본 파일과 지도 카메라는 바꾸지 않는다. */
export function createPhotoZoom({stage,zoomIn,zoomOut,reset:resetButton,status}){
  const win = stage.ownerDocument.defaultView;
  const minScale = 1, maxScale = 4, scaleStep = .25;
  let image = null, ready = false, destroyed = false;
  let scale = minScale, x = 0, y = 0, drag = null;
  const controls = [zoomIn,zoomOut,resetButton];

  function isControl(target){
    return Boolean(target?.closest?.("button,input,select,a,.cctv-photo-zoom,[role=toolbar]"));
  }

  function bounds(){
    const rect = stage.getBoundingClientRect();
    if(!ready || !rect.width || !rect.height) return {x:0,y:0};
    // object-fit:contain의 실제 사진 크기를 사용해 여백 쪽으로 무한 이동하지 못하게 한다.
    const fit = Math.min(rect.width / image.naturalWidth,rect.height / image.naturalHeight);
    return {
      x:Math.max(0,(image.naturalWidth * fit * scale - rect.width) / 2),
      y:Math.max(0,(image.naturalHeight * fit * scale - rect.height) / 2),
    };
  }

  function render(){
    const limit = bounds();
    x = Math.max(-limit.x,Math.min(limit.x,x));
    y = Math.max(-limit.y,Math.min(limit.y,y));
    if(image){
      image.style.transformOrigin = "center";
      image.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    }
    stage.classList.toggle("is-zoomed",ready && scale > minScale);
    stage.classList.toggle("is-dragging",Boolean(drag));
    zoomIn.disabled = !ready || scale >= maxScale;
    zoomOut.disabled = !ready || scale <= minScale;
    resetButton.disabled = !ready || scale === minScale;
    controls.forEach(control => control.setAttribute("aria-disabled",String(control.disabled)));
    status.textContent = `${Math.round(scale * 100)}%`;
  }

  function endDrag(){
    const pointer = drag?.id;
    drag = null;
    if(pointer !== undefined){
      try {stage.releasePointerCapture?.(pointer);} catch { /* 이미 해제된 포인터 */ }
    }
    stage.classList.remove("is-dragging");
  }

  function reset(){
    if(destroyed) return;
    endDrag();
    scale = minScale; x = 0; y = 0;
    render();
  }

  function zoomTo(next,point){
    if(!ready || destroyed) return;
    const nextScale = Math.max(minScale,Math.min(maxScale,next));
    if(nextScale === scale) return;
    endDrag();
    const rect = stage.getBoundingClientRect();
    const anchor = point ? {x:point.x - rect.left - rect.width / 2,y:point.y - rect.top - rect.height / 2} : {x:0,y:0};
    const ratio = nextScale / scale;
    x = anchor.x - (anchor.x - x) * ratio;
    y = anchor.y - (anchor.y - y) * ratio;
    scale = nextScale;
    render();
  }

  const onZoomIn = () => zoomTo(scale + scaleStep);
  const onZoomOut = () => zoomTo(scale - scaleStep);
  function onWheel(event){
    // 모달 위의 휠이 뒤쪽 지도 또는 페이지를 움직이지 않도록 여기서 끝낸다.
    event.preventDefault(); event.stopPropagation();
    if(isControl(event.target) || !event.deltaY) return;
    zoomTo(scale + (event.deltaY < 0 ? scaleStep : -scaleStep),{x:event.clientX,y:event.clientY});
  }

  function onPointerDown(event){
    if(!ready || scale <= minScale || drag || isControl(event.target) || event.button !== 0 || event.isPrimary === false) return;
    event.preventDefault(); event.stopPropagation();
    drag = {id:event.pointerId,x:event.clientX,y:event.clientY};
    try {stage.setPointerCapture?.(event.pointerId);} catch { /* 포인터 캡처 미지원 환경 */ }
    render();
  }

  function onPointerMove(event){
    if(!drag || drag.id !== event.pointerId) return;
    event.preventDefault(); event.stopPropagation();
    x += event.clientX - drag.x; y += event.clientY - drag.y;
    drag.x = event.clientX; drag.y = event.clientY;
    render();
  }

  function onPointerEnd(event){
    if(drag?.id === event.pointerId) endDrag();
  }

  function onLoad(){
    ready = Boolean(image?.naturalWidth > 0 && image?.naturalHeight > 0);
    reset();
  }

  function onError(){
    ready = false;
    reset();
  }

  function setImage(next){
    if(destroyed) return;
    image?.removeEventListener("load",onLoad);
    image?.removeEventListener("error",onError);
    image = next;
    ready = Boolean(image?.complete && image?.naturalWidth > 0 && image?.naturalHeight > 0);
    if(image){
      image.draggable = false;
      image.addEventListener("load",onLoad);
      image.addEventListener("error",onError);
    }
    reset();
  }

  function onResize(){
    if(!destroyed) render();
  }

  zoomIn.addEventListener("click",onZoomIn);
  zoomOut.addEventListener("click",onZoomOut);
  resetButton.addEventListener("click",reset);
  stage.addEventListener("wheel",onWheel,{passive:false});
  stage.addEventListener("pointerdown",onPointerDown);
  stage.addEventListener("pointermove",onPointerMove);
  stage.addEventListener("pointerup",onPointerEnd);
  stage.addEventListener("pointercancel",onPointerEnd);
  stage.addEventListener("lostpointercapture",onPointerEnd);
  const observer = typeof win.ResizeObserver === "function" ? new win.ResizeObserver(onResize) : null;
  if(observer) observer.observe(stage);
  else win.addEventListener("resize",onResize);
  render();

  function destroy(){
    if(destroyed) return;
    setImage(null);
    destroyed = true;
    zoomIn.removeEventListener("click",onZoomIn);
    zoomOut.removeEventListener("click",onZoomOut);
    resetButton.removeEventListener("click",reset);
    stage.removeEventListener("wheel",onWheel);
    stage.removeEventListener("pointerdown",onPointerDown);
    stage.removeEventListener("pointermove",onPointerMove);
    stage.removeEventListener("pointerup",onPointerEnd);
    stage.removeEventListener("pointercancel",onPointerEnd);
    stage.removeEventListener("lostpointercapture",onPointerEnd);
    observer?.disconnect();
    win.removeEventListener("resize",onResize);
  }

  return {setImage,reset,destroy};
}
