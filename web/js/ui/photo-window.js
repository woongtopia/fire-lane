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

function defaultOpenWindow({name=PHOTO_WINDOW_NAME,features=null}={}){
  features ??= photoWindowFeatures(globalThis.screen);
  if(!features) return null;
  const from = activatedWindow();
  if(typeof from.open !== "function") return null;
  try { return from.open("",name,features) || null; } catch { return null; }
}

/* 열려 있는 창의 자리와 크기. 다시 열 때 같은 곳에 띄운다. 최소화된 창(Windows 는 -32000 근처)이나
   읽을 수 없는 값이면 null 을 돌려 기본 자리로 연다. */
export function sameWindowFeatures(old){
  try {
    const w = old.innerWidth, h = old.innerHeight, x = old.screenX, y = old.screenY;
    if(![w,h,x,y].every(Number.isFinite) || w < 200 || h < 200 || x < -10000 || y < -10000) return null;
    return `popup=yes,width=${Math.round(w)},height=${Math.round(h)},left=${Math.round(x)},top=${Math.round(y)},resizable=yes,scrollbars=yes`;
  } catch { return null; }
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
  let windowName = PHOTO_WINDOW_NAME, serial = 0;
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
    win = null; doc = null; mounted = null; onClosed = null; windowName = PHOTO_WINDOW_NAME;
  }

  function adopt(next){
    win = next; doc = win.document;
    if(!doc?.body?.dataset || !("cctvPhotoPage" in doc.body.dataset)){
      const html = skeletonHTML(baseDocument());
      doc.open(); doc.write(html); doc.close();
      doc = win.document;
    }
    win.addEventListener("pagehide",onWindowHide);
  }

  function ensureWindow(){
    if(windowOpen()) return true;
    const base = baseDocument();
    if(!base) return false;
    const next = openWindow();
    if(!next || next.closed === true) return false;
    forget();
    adopt(next);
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
    try { if(from.open("",windowName) === win) win.focus(); } catch { /* 팝업 차단 등 */ }
  }

  /* 이미 열린 사진창을 같은 자리·크기의 새 창으로 다시 연다(2026-11-25 사용자 요청). 위 focus 방법으로도
     본 화면 뒤에 남는 경우가 있어, CCTV를 누르면 창이 다시 뜨는 것이 보이게 한다. 새 창을 먼저 열고
     (이름이 달라 옛 창을 재사용하지 않는다) 사진창 요소를 옮긴 뒤 옛 창을 닫는다. 새 창을 열지 못하면
     옛 창을 그대로 두고 앞으로 가져오기만 시도한다. 옮겼으면 true. */
  function reopen(){
    if(!windowOpen() || !mounted || !baseDocument()) { bringToFront(); return false; }
    const old = win, dialog = mounted, callback = onClosed, name = `${PHOTO_WINDOW_NAME}-${serial+1}`;
    let next = null;
    try { next = openWindow({name,features:sameWindowFeatures(old)}) || null; } catch { next = null; }
    if(!next || next === old || next.closed === true){ bringToFront(); return false; }
    serial += 1;
    try { old.removeEventListener("pagehide",onWindowHide); } catch { /* 이미 닫힌 창 */ }
    adopt(next);
    windowName = name;
    const base = baseDocument();
    if(base.documentElement && doc.documentElement) doc.documentElement.dataset.theme = base.documentElement.dataset?.theme || "";
    doc.adoptNode(dialog); doc.body.append(dialog);
    mounted = dialog; onClosed = callback;
    try { old.close(); } catch { /* 이미 닫힌 창 */ }
    try { win.focus(); } catch { /* 허용하지 않는 브라우저 */ }
    return true;
  }

  return {mount,close,destroy,
    isOpen:() => windowOpen(),
    hosts:dialog => Boolean(dialog) && windowOpen() && mounted === dialog,
    window:() => (windowOpen() ? win : null),
    focus:bringToFront,reopen};
}
