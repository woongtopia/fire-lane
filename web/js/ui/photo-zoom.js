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

  // object-fit:contain과 확대·이동을 반영한 실제 사진의 stage 안 위치.
  function imageBox(rect){
    if(!ready || !rect.width || !rect.height) return null;
    const fit = Math.min(rect.width/image.naturalWidth,rect.height/image.naturalHeight);
    const width = image.naturalWidth*fit*scale, height = image.naturalHeight*fit*scale;
    return {left:(rect.width-width)/2+x,top:(rect.height-height)/2+y,width,height};
  }

  function bounds(){
    const rect = stage.getBoundingClientRect(), box = imageBox(rect);
    return {
      x:box ? Math.max(0,(box.width-rect.width)/2) : 0,
      y:box ? Math.max(0,(box.height-rect.height)/2) : 0,
    };
  }

  // img 요소는 stage 전체를 덮으므로 object-fit 여백을 실제 사진과 구분한다.
  function containsImagePoint(clientX,clientY){
    if(!ready || image.hidden) return false;
    const rect = stage.getBoundingClientRect(), box = imageBox(rect);
    if(!box) return false;
    const localX = clientX-rect.left, localY = clientY-rect.top;
    return localX >= box.left && localX <= box.left+box.width
      && localY >= box.top && localY <= box.top+box.height;
  }

  function render(){
    const limit = bounds();
    x = Math.max(-limit.x,Math.min(limit.x,x));
    y = Math.max(-limit.y,Math.min(limit.y,y));
    if(image){
      image.style.transformOrigin = "center";
      image.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    }
    const box = imageBox(stage.getBoundingClientRect());
    // 위치 이동 아이콘은 사진 왼쪽에, 넘김 화살표는 사진 양옆 여백에 배치한다.
    for(const [name,value] of [["--photo-left",box?.left],["--photo-top",box?.top],
      ["--photo-right",box ? box.left+box.width : undefined]]){
      if(value === undefined) stage.style.removeProperty(name);
      else stage.style.setProperty(name,`${value}px`);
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
    // 사진 위의 휠이 뒤쪽 지도 또는 페이지를 움직이지 않도록 여기서 끝낸다.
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

  // 별도 창으로 옮긴 사진창은 그 창의 resize 를 받아 다시 맞춘다(본 창의 ResizeObserver 는 다른 문서를 보지 못한다).
  return {setImage,reset,destroy,containsImagePoint,refresh:onResize};
}
