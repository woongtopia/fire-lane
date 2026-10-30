/* 경로 창들이 공유하는 사진 미리보기 원본 조회.
   같은 origin의 공개용 가림 처리 사본은 바로 쓰고, 공유(서버) 사진은 기존 사진창과 같은
   resolvePhotoSource(blob) 규칙으로 한 번만 받아 캐시한다. 창을 닫거나 경로가 바뀌면 release()로 blob을 돌려준다.
   노랑 구간 판단 창(route-review.js)과 경로 CCTV 격자 창(route-cctv-grid.js)이 같은 규칙을 쓴다. */
export function createPhotoThumbnails({resolvePhotoSource=null,onReady=()=>{}}={}){
  const sources = new Map();   // 공유 사진 URL → {status,url,release}
  let destroyed = false;

  function localSource(url){
    try {
      const page = document.defaultView.location, parsed = new URL(url,page.href);
      return parsed.origin === page.origin && ["http:","https:"].includes(parsed.protocol) ? parsed.href : null;
    } catch { return null; }
  }

  /* 바로 쓸 수 있는 주소를 돌려주고, 공유 사진이 아직 준비되지 않았으면 null 을 돌려준 뒤 준비되면 onReady(photo,url)을 부른다. */
  function sourceOf(photo){
    if(!photo?.shared || !resolvePhotoSource) return localSource(photo?.url);
    const cached = sources.get(photo.url);
    if(cached) return cached.status === "ready" ? cached.url : null;
    const entry = {status:"loading",url:null,release:null};
    sources.set(photo.url,entry);
    Promise.resolve().then(() => resolvePhotoSource(photo)).then(source => {
      if(destroyed || sources.get(photo.url) !== entry){ source?.release?.(); return; }
      if(!source?.url){ entry.status = "error"; return; }
      entry.status = "ready"; entry.url = source.url; entry.release = source.release ?? null;
      onReady(photo,entry.url);
    }).catch(() => { if(sources.get(photo.url) === entry) entry.status = "error"; });
    return null;
  }

  function release(){
    for(const source of sources.values()) source.release?.();
    sources.clear();
  }

  return {sourceOf,release,destroy(){ destroyed = true; release(); }};
}
