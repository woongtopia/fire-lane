/* CCTV 사진창을 별도 브라우저 창에 띄우는 호스트(2026-10-30 사용자 요청, DECISIONS §393 후속).
   사진창(dialog 요소)은 cctv-photos.js 가 본 화면 문서에 만들고, 열 때 이 호스트가 window.open 으로 연 창의 문서로
   옮긴다(adoptNode). 창을 닫으면 요소를 본 화면 문서로 되돌려 다음에 다시 쓴다. 팝업을 열지 못하면 종전처럼 본 화면
   안에 띄운다. 사용자 조작(activation)이 다른 보조 창(경로 CCTV 목록 창)에서 일어났으면 그 창에서 open 을 불러
   팝업 차단을 피한다. */
export const PHOTO_WINDOW_NAME = "firelane-cctv-photo";
const esc = value => String(value ?? "").replace(/[&<>"']/g,
  c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

// 사용자 조작이 일어날 수 있는 다른 창(목록 창). 등록한 순서대로 활성 조작이 있는 창을 찾는다.
const auxiliaryWindows = new Set();
export function registerAuxiliaryWindow(win){ if(win) auxiliaryWindows.add(win); }
export function unregisterAuxiliaryWindow(win){ auxiliaryWindows.delete(win); }

/* 사진창 크기: 가로는 화면의 45%(최대 820px), 세로는 화면의 90%(최대 820px). 화면 왼쪽 절반의 가운데에 둔다
   (목록 창이 오른쪽 절반이다). 화면 크기를 모르면 열지 않는다. */
export function photoWindowFeatures(screen){
  const width = Math.round(screen?.availWidth || 0), height = Math.round(screen?.availHeight || 0);
  if(!(width > 0 && height > 0)) return null;
  const w = Math.max(480,Math.min(820,Math.round(width*0.45))), h = Math.max(480,Math.min(820,Math.round(height*0.9)));
  const left = Math.round((screen.availLeft || 0)+Math.max(0,(width/2-w)/2)), top = Math.round((screen.availTop || 0)+(height-h)/2);
  return `popup=yes,width=${w},height=${h},left=${left},top=${top},resizable=yes,scrollbars=yes`;
}

/* 지금 사용자 조작이 살아 있는 창. 목록 창에서 칸을 눌렀으면 그 창이고, 아니면 본 화면이다. */
export function activatedWindow(candidates=auxiliaryWindows,main=globalThis){
  for(const win of candidates){
    try { if(win && win.closed !== true && win.navigator?.userActivation?.isActive) return win; } catch { /* 접근 불가 창 */ }
  }
  return main;
}

function defaultOpenWindow(){
  const features = photoWindowFeatures(globalThis.screen);
  if(!features) return null;
  const from = activatedWindow();
  if(typeof from.open !== "function") return null;
  try { return from.open("",PHOTO_WINDOW_NAME,features) || null; } catch { return null; }
}

function skeletonHTML(baseDocument){
  const links = [...baseDocument.querySelectorAll('link[rel="stylesheet"]')].map(link => link.href).filter(Boolean);
  const theme = baseDocument.documentElement?.dataset?.theme || "";
  return `<!doctype html><html lang="ko"${theme ? ` data-theme="${esc(theme)}"` : ""}><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>CCTV 사진 · Fire-Lane</title>
${links.map(href => `<link rel="stylesheet" href="${esc(href)}">`).join("\n")}</head>
<body class="cctv-photo-page" data-cctv-photo-page=""></body></html>`;
}

export function createPhotoWindow({openWindow=defaultOpenWindow,baseDocument=()=>globalThis.document}={}){
  let win = null, doc = null, mounted = null, onClosed = null, closing = false;
  const windowOpen = () => Boolean(win) && win.closed !== true;

  // 본 화면을 닫거나 떠나면 사진창도 닫는다.
  const onOpenerHide = () => close();
  if(typeof globalThis.addEventListener === "function") globalThis.addEventListener("pagehide",onOpenerHide);

  /* 브라우저에서 창을 닫으면 이미지 주소를 먼저 정리한 뒤 사진창 요소를 본 화면으로 되돌린다. */
  function onWindowHide(){
    const dialog = mounted, callback = onClosed;
    forget();
    try { if(!closing && dialog) callback?.(dialog); }
    finally { restore(dialog); }
  }

  function restore(dialog){
    const base = baseDocument();
    if(!dialog || !base || dialog.ownerDocument === base) return;
    try { base.adoptNode(dialog); base.body.append(dialog); } catch { /* 문서가 이미 사라진 경우 */ }
  }

  function forget(){
    if(win){ try { win.removeEventListener("pagehide",onWindowHide); } catch { /* 이미 닫힌 창 */ } }
    win = null; doc = null; mounted = null; onClosed = null;
  }

  function ensureWindow(){
    if(windowOpen()) return true;
    const base = baseDocument();
    if(!base) return false;
    const next = openWindow();
    if(!next || next.closed === true) return false;
    forget();
    win = next; doc = win.document;
    if(!doc?.body?.dataset || !("cctvPhotoPage" in doc.body.dataset)){
      const html = skeletonHTML(base);
      doc.open(); doc.write(html); doc.close();
      doc = win.document;
    }
    win.addEventListener("pagehide",onWindowHide);
    return true;
  }

  /* dialog 를 별도 창 문서로 옮긴다. 창을 열지 못하면 false(본 화면 안에 띄운다). */
  function mount(dialog,{onClosed:callback=null}={}){
    if(!dialog || !ensureWindow()) return false;
    const base = baseDocument();
    if(base && base.documentElement && doc.documentElement) doc.documentElement.dataset.theme = base.documentElement.dataset?.theme || "";
    if(dialog.ownerDocument !== doc){ doc.adoptNode(dialog); doc.body.append(dialog); }
    mounted = dialog; onClosed = callback;
    try { win.focus(); } catch { /* 허용하지 않는 브라우저 */ }
    return true;
  }

  /* 사진창을 닫을 때 창도 닫고 요소를 되돌린다. */
  function close(){
    if(!windowOpen()) return false;
    const target = win, dialog = mounted;
    closing = true;
    try { target.close(); } catch { /* 이미 닫힌 창 */ }
    restore(dialog);
    forget();
    closing = false;
    return true;
  }

  function destroy(){
    if(typeof globalThis.removeEventListener === "function") globalThis.removeEventListener("pagehide",onOpenerHide);
    close();
  }

  /* 이미 열린 사진창을 앞으로 가져온다(2026-11-10 사용자 요청). 다른 CCTV를 누르면 같은 창에 사진만 바꾸는데,
     Chrome 은 본 화면 뒤로 간 팝업의 focus() 를 무시해 창이 뒤에 남아 있었다. 사용자 조작이 살아 있는 창에서
     같은 이름으로 open 을 다시 부르면(빈 URL이라 탐색 없음) 브라우저가 그 창을 앞으로 올린다. */
  function bringToFront(){
    if(!windowOpen()) return;
    try { win.focus(); } catch { /* 허용하지 않는 브라우저 */ }
    const from = activatedWindow();
    if(from === win || typeof from?.open !== "function") return;
    try { if(from.open("",PHOTO_WINDOW_NAME) === win) win.focus(); } catch { /* 팝업 차단 등 */ }
  }

  return {mount,close,destroy,
    isOpen:() => windowOpen(),
    hosts:dialog => Boolean(dialog) && windowOpen() && mounted === dialog,
    window:() => (windowOpen() ? win : null),
    focus:bringToFront};
}
