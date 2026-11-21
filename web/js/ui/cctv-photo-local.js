/* 이 브라우저의 사진 보관함. AI는 기존 loopback 분할 API와 같은 폭 계산을 사용한다. */
import {decodeSegmentationPreview} from "../segmentation-preview.js";
import {estimateRoadMinimum} from "../road-minimum.js";

const DB_NAME="firelane.cctv-local-photos.v1", TABLE="photos";
const MAX_PHOTO_BYTES=40*1024*1024, MAX_RESULT_BYTES=16*1024*1024;
const MEDIA=new Set(["image/jpeg","image/png","image/webp"]);
const positive=value=>typeof value==="number" && Number.isFinite(value) && value>0;
const conflict=()=>Object.assign(new Error("사진이 수정됐습니다. 목록을 새로고침한 뒤 다시 수정해 주세요."),{status:409,code:"version_conflict"});
const aborted=()=>new DOMException("사진 작업이 취소됐습니다.","AbortError");
const storageError=()=>new Error("이 브라우저에 사진을 저장하지 못했습니다. 저장 공간과 브라우저 설정을 확인해 주세요.");
const contentPath=row=>`/api/local-photos/${encodeURIComponent(row.photoId)}/content?version=${row.version}`;

// update의 검사와 쓰기는 한 readwrite 트랜잭션이다. 다른 탭의 교체도 버전 검사로 보호한다.
export function createLocalPhotoStorage(indexedDB=globalThis.indexedDB){
  let opening=null,closed=false;
  function open(){
    if(closed)return Promise.reject(aborted());
    if(!opening)opening=new Promise((resolve,reject)=>{
      if(!indexedDB){reject(storageError());return;}
      const request=indexedDB.open(DB_NAME,1);
      request.onupgradeneeded=()=>request.result.createObjectStore(TABLE,{keyPath:"photoId"});
      request.onerror=()=>reject(storageError());
      request.onblocked=()=>reject(storageError());
      request.onsuccess=()=>{
        const db=request.result;
        if(closed){db.close();reject(aborted());return;}
        db.onversionchange=()=>{db.close();opening=null;};resolve(db);
      };
    });
    return opening;
  }
  async function transact(mode,action){
    const db=await open();
    return new Promise((resolve,reject)=>{
      let tx,value,failure;
      try {
        tx=db.transaction(TABLE,mode);
        tx.oncomplete=()=>resolve(value);
        tx.onerror=tx.onabort=()=>reject(failure || storageError());
        action(tx.objectStore(TABLE),result=>{value=result;},error=>{failure=error;tx.abort();});
      } catch {reject(storageError());}
    });
  }
  return {
    list:()=>transact("readonly",(table,done)=>{const request=table.getAll();request.onsuccess=()=>done(request.result);}),
    update:(id,change)=>transact("readwrite",(table,done,fail)=>{
      const request=table.get(id);
      request.onsuccess=()=>{
        try {
          const row=change(request.result ?? null);
          if(!row || row.photoId!==id)throw new Error("사진 저장 식별자가 올바르지 않습니다.");
          table.put(row);done(row);
        } catch(error){fail(error);}
      };
    }),
    close(){closed=true;opening?.then(db=>db.close(),()=>{});},
  };
}

async function inspectImage(blob){
  const bytes=new Uint8Array(await blob.slice(0,12).arrayBuffer());
  const jpeg=bytes[0]===255 && bytes[1]===216 && bytes[2]===255;
  const png=[137,80,78,71,13,10,26,10].every((value,index)=>bytes[index]===value);
  const webp=String.fromCharCode(...bytes.slice(0,4))==="RIFF" && String.fromCharCode(...bytes.slice(8,12))==="WEBP";
  if(!({"image/jpeg":jpeg,"image/png":png,"image/webp":webp})[blob.type])throw new Error("사진의 내용과 파일 형식이 일치하지 않습니다.");
  if(typeof globalThis.createImageBitmap!=="function")throw new Error("이 브라우저에서 사진의 크기와 방향을 확인할 수 없습니다.");
  const bitmap=await globalThis.createImageBitmap(blob,{imageOrientation:"from-image"});
  try {return {width:bitmap.width,height:bitmap.height};} finally {bitmap.close();}
}

export function createLocalCctvPhotoApi({getRoads=()=>[],fetchImpl=(...args)=>fetch(...args),
  indexedDB=globalThis.indexedDB,store=createLocalPhotoStorage(indexedDB),inspect=inspectImage,
  crypto=globalThis.crypto,urlApi=()=>globalThis.URL,pageUrl=()=>globalThis.location?.href ?? "http://localhost/",
  now=()=>new Date().toISOString(),schedule=setTimeout,cancel=clearTimeout,analysisTimeoutMs=210000}={}){
  let destroyed=false,generation=0,controller=new AbortController(),loadError=null;
  let analysisController=new AbortController();
  const rows=new Map(),listeners=new Set(),urls=new Set(),runs=new Map(),saves=new Map();
  let analysisTail=Promise.resolve();
  const urlTools=()=>typeof urlApi==="function" ? urlApi() : urlApi;
  const active=epoch=>{if(destroyed || epoch!==generation)throw aborted();};
  const roadFor=id=>getRoads().map(value=>value.properties ?? value).find(value=>value.seg_uid===id);
  const referenceFor=id=>{const width=roadFor(id)?.width_min_m;return positive(width) ? width : null;};
  const digest=async blob=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",await blob.arrayBuffer())),x=>x.toString(16).padStart(2,"0")).join("");
  const fresh=row=>row.analysis?.source_sha256===row.sha256 && row.analysis?.reference_width_m===referenceFor(row.roadId);
  function analysisFor(row){
    const analysis=row.analysis;
    if(!fresh(row))return {status:"not_requested",result:null,reason:"사진 또는 도로 기준 폭이 달라 재분석이 필요합니다."};
    if(["queued","running"].includes(analysis?.status) && runs.get(row.photoId)?.runId!==analysis.runId)
      return {...analysis,status:"failed",result:null,reason:"이전 분석이 중단됐습니다. 사진을 다시 분석해 주세요."};
    return analysis || {status:"not_requested",result:null,reason:"사진 분석 대기 중입니다."};
  }
  // 촬영 방향은 등록·수정할 때 그 파일을 보고 입력한 값이라 현재 파일의 해시와 함께 내보낸다(DECISIONS §434).
  // 방향이 없는 행은 키를 넣지 않는다. 배포 사진의 교체본이 원본의 방향 기록을 null로 덮지 않게 하기 위해서다.
  const bearingOf=row=>Number.isFinite(row.viewBearingDeg)
    ? {viewBearingDeg:row.viewBearingDeg,viewBearingBasis:"로컬 등록 때 입력한 촬영 방향",viewBearingSha256:row.sha256 ?? null} : {};
  function photo(row){
    const analysis=analysisFor(row);
    return {...bearingOf(row),photoId:row.photoId,siteId:row.siteId,roadId:row.roadId,version:row.version,
      label:row.label || "설명 없음",capturedAt:row.capturedDate ?? row.capturedTimestamp ?? null,
      capturedDate:row.capturedDate,capturedTimestamp:row.capturedTimestamp,sourceKind:row.sourceKind,
      maskingStatus:row.maskingStatus,privacyReviewRef:row.privacyReviewRef,sourcePhotoRef:row.sourcePhotoRef,sha256:row.sha256 ?? null,
      url:contentPath(row),shared:true,local:true,imageWidth:row.width,imageHeight:row.height,
      analysis:{...analysis,photo_id:row.photoId,version:row.version,is_current:true}};
  }
  function notify(row,check=()=>{}){
    if(destroyed)return;
    const normalized=photo(row);
    for(const listener of [...listeners]){
      try {check();} catch {return;}
      try {listener({photo:normalized,analysis:normalized.analysis});} catch { /* 화면 오류가 사진 저장을 되돌리지 않는다. */ }
    }
  }
  const ready=store.list().then(values=>{if(!destroyed)for(const row of values)rows.set(row.photoId,row);},error=>{loadError=error;throw error;});
  ready.catch(()=>{});
  async function read(id,version){
    const epoch=generation;await ready;active(epoch);
    const values=await store.list();active(epoch);
    rows.clear();for(const row of values)rows.set(row.photoId,row);
    const row=rows.get(id);
    if(!row || row.version!==version)throw conflict();
    return row;
  }
  async function listAll(){
    const epoch=generation;await ready;active(epoch);
    const values=await store.list();active(epoch);
    rows.clear();for(const row of values)rows.set(row.photoId,row);
    return values.map(photo);
  }
  async function list(siteId){return (await listAll()).filter(photo=>photo.siteId===siteId);}
  function metadata(input){
    if(typeof input.siteId!=="string" || !input.siteId.trim() || !roadFor(input.roadId))throw new Error("CCTV와 연결 도로를 확인해 주세요.");
    if(typeof input.label!=="string" || input.label.length>2000)throw new Error("사진 설명은 2,000자 이하여야 합니다.");
    const date=input.capturedDate ?? input.capturedAt ?? null;
    if(date!==null && (typeof date!=="string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)
      || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10)!==date))throw new Error("촬영일은 YYYY-MM-DD 형식이어야 합니다.");
    const sourcePhotoRef=input.sourcePhotoRef ?? null;
    if(sourcePhotoRef!==null && (typeof sourcePhotoRef!=="string" || !/^assets\/demo\/cctv\/photo-[a-zA-Z0-9_-]+\.(?:jpg|jpeg|png|webp)$/.test(sourcePhotoRef)))
      throw new Error("기존 배포 사진의 연결 정보를 확인해 주세요.");
    const viewBearingDeg=input.viewBearingDeg ?? null;
    if(viewBearingDeg!==null && (!Number.isFinite(viewBearingDeg) || viewBearingDeg<0 || viewBearingDeg>=360))
      throw new Error("촬영 방향은 0 이상 360 미만의 방위각이어야 합니다.");
    return {siteId:input.siteId,roadId:input.roadId,label:input.label,capturedDate:date,
      capturedTimestamp:input.capturedTimestamp || null,sourceKind:input.sourceKind || "field_photo",
      maskingStatus:input.maskingStatus || null,privacyReviewRef:input.privacyReviewRef || null,sourcePhotoRef,viewBearingDeg};
  }
  async function importedFile(source,signal){
    const page=new URL(pageUrl()),url=new URL(source,page);
    if(url.origin!==page.origin || !/^https?:$/.test(url.protocol) || !/\/assets\/demo\/cctv\/photo-[a-zA-Z0-9_-]+\.(?:jpg|jpeg|png|webp)$/.test(url.pathname)
      || url.search || url.hash)throw new Error("같은 사이트의 등록된 CCTV 사진만 가져올 수 있습니다.");
    const response=await fetchImpl(url.href,{credentials:"same-origin",cache:"no-store",redirect:"error",signal});
    if(!response.ok)throw new Error("기존 사진을 불러오지 못했습니다.");
    if(Number(response.headers.get("Content-Length"))>MAX_PHOTO_BYTES)throw new Error("사진은 40 MiB 이하여야 합니다.");
    return response.blob();
  }
  async function persist(id,change,epoch,check=()=>{}){
    active(epoch);check();
    const row=await store.update(id,current=>{active(epoch);check();return change(current);});
    active(epoch);check();rows.set(id,row);notify(row,check);return row;
  }
  async function saveOnce(input){
    const epoch=generation;await ready;active(epoch);
    const details=metadata(input);
    const sourceId=details.sourcePhotoRef ? "local-photo-source-"+await digest(new Blob([details.siteId+":"+details.sourcePhotoRef])) : null;
    const id=input.photoId || sourceId || "local-photo-"+crypto.randomUUID();
    const values=await store.list();active(epoch);
    const previous=values.find(row=>row.photoId===id);
    if(input.photoId && (!Number.isSafeInteger(input.expectedVersion) || previous?.version!==input.expectedVersion))throw conflict();
    if(previous && previous.siteId!==details.siteId)throw conflict();
    // 방향을 따로 보내지 않은 저장은 파일이 그대로일 때만 앞서 기록한 방향을 유지한다.
    if(input.viewBearingDeg===undefined && !input.file && Number.isFinite(previous?.viewBearingDeg))details.viewBearingDeg=previous.viewBearingDeg;
    const blob=input.file || previous?.blob || (input.sourcePhotoUrl ? await importedFile(input.sourcePhotoUrl,controller.signal) : null);
    if(!(blob instanceof Blob) || !MEDIA.has(blob.type) || blob.size<1 || blob.size>MAX_PHOTO_BYTES)
      throw new Error("40 MiB 이하의 JPG·PNG·WebP 사진을 선택해 주세요.");
    const size=await inspect(blob);active(epoch);
    if(!Number.isSafeInteger(size.width) || !Number.isSafeInteger(size.height) || size.width<1 || size.height<1 || size.width>40000000/size.height)
      throw new Error("사진은 4,000만 픽셀 이하여야 합니다.");
    const sha256=await digest(blob);active(epoch);
    const reference=referenceFor(details.roadId);
    const row=await persist(id,current=>{
      if((current?.version ?? null)!==(previous?.version ?? null))throw conflict();
      return {...details,photoId:id,version:(current?.version ?? 0)+1,blob,sha256,width:size.width,height:size.height,
        updatedAt:now(),analysis:{status:"not_requested",result:null,source_sha256:sha256,reference_width_m:reference,
          reason:"사진 분석 대기 중입니다."}};
    },epoch);
    const saved=photo(row);
    try {
      await analyze(saved);active(epoch);
      return {ok:true,photo:photo(rows.get(id)),message:"사진과 AI 분석 결과를 이 브라우저에 저장했습니다."};
    } catch(error){
      if(error.name==="AbortError")throw error;
      const current=rows.get(id);
      if(current?.version!==saved.version)throw conflict();
      return {ok:true,photo:photo(current),message:`사진은 저장됐지만 AI 분석에 실패했습니다. ${error.message}`,
        retryAnalysis:()=>analyze(saved)};
    }
  }
  function save(input){
    // 같은 편집 제출의 중복 클릭만 합친다. 버전 충돌은 저장소 트랜잭션에서 다시 검사한다.
    if(saves.has(input))return saves.get(input);
    const operation=saveOnce(input);saves.set(input,operation);
    operation.finally(()=>{if(saves.get(input)===operation)saves.delete(input);}).catch(()=>{});
    return operation;
  }
  function analyze(selected,{signal}={}){
    if(destroyed || signal?.aborted)return Promise.reject(aborted());
    const current=runs.get(selected.photoId);
    if(current?.version===selected.version && current.externalSignal===signal)return current.promise;
    const run={version:selected.version,runId:crypto.randomUUID(),promise:null,externalSignal:signal,timer:null,
      signal:AbortSignal.any([controller.signal,analysisController.signal,...(signal ? [signal] : [])])};
    const epoch=generation;
    const check=()=>{
      active(epoch);
      if(run.signal.aborted)throw aborted();
      if(runs.get(selected.photoId)!==run)throw conflict();
    };
    let rejectCancelled;
    const cancelled=new Promise((resolve,reject)=>{rejectCancelled=reject;});
    const onAbort=()=>{if(run.timer!==null){cancel(run.timer);run.timer=null;}rejectCancelled(aborted());};
    run.signal.addEventListener("abort",onAbort,{once:true});
    runs.set(selected.photoId,run);
    const task=(async()=>{
      let source,reference;
      try {
        source=await read(selected.photoId,selected.version);check();reference=referenceFor(source.roadId);
        const patch=(status,extra={})=>({status,runId:run.runId,source_sha256:source.sha256,reference_width_m:reference,
          result:null,reason:status==="queued" ? "사진 분석 대기 중입니다." : "사진 분석 중입니다.",...extra});
        const bound=current=>{
          if(!current || current.version!==source.version || current.sha256!==source.sha256
            || referenceFor(current.roadId)!==reference || runs.get(source.photoId)!==run)throw conflict();
          return current;
        };
        await persist(source.photoId,current=>({...bound(current),analysis:patch("queued")}),epoch,check);
        const work=async()=>{
          check();
          await persist(source.photoId,current=>({...bound(current),analysis:patch("running")}),epoch,check);
          check();
          if(reference===null)throw new Error("유효한 GIS 기준 폭이 없어 미터 폭을 산출하지 않았습니다.");
          const request=new AbortController();
          const requestSignal=AbortSignal.any([run.signal,request.signal]);
          const timer=schedule(()=>request.abort(),analysisTimeoutMs);run.timer=timer;
          try {
            const response=await fetchImpl("/api/local-segmentation",{method:"POST",headers:{"Content-Type":"application/octet-stream"},
              body:source.blob,credentials:"same-origin",redirect:"error",signal:requestSignal});
            check();request.signal.throwIfAborted();
            if(Number(response.headers.get("Content-Length"))>MAX_RESULT_BYTES)throw new Error("AI 응답이 너무 큽니다.");
            const text=await response.text();check();request.signal.throwIfAborted();
            if(text.length>MAX_RESULT_BYTES)throw new Error("AI 응답이 너무 큽니다.");
            let raw;try {raw=JSON.parse(text);} catch {throw new Error("로컬 AI 서버를 찾지 못했습니다. tools/serve.py 실행 상태를 확인해 주세요.");}
            if(!response.ok)throw new Error(typeof raw.error==="string" ? raw.error : "로컬 AI 분석에 실패했습니다.");
            const decoded=decodeSegmentationPreview(raw);
            if(decoded.source.sha256!==source.sha256 || decoded.source.width!==source.width || decoded.source.height!==source.height)
              throw new Error("분석 결과의 원본 사진·크기·방향이 일치하지 않습니다.");
            const result={schema:"firelane.photo-width.v2",source:{...decoded.source},reference_width_m:reference,
              ...estimateRoadMinimum(decoded,reference)};
            const stored=await persist(source.photoId,current=>{
              const row=bound(current);if(row.analysis?.runId!==run.runId)throw conflict();
              return {...row,analysis:patch("succeeded",{result,reason:result.reason})};
            },epoch,check);
            return photo(stored).analysis;
          } catch(error){
            if(run.signal.aborted)throw aborted();
            if(request.signal.aborted)throw new Error("로컬 AI 분석 시간이 초과됐습니다. 다시 분석해 주세요.");
            throw error;
          } finally {cancel(timer);if(run.timer===timer)run.timer=null;}
        };
        const operation=Promise.race([analysisTail.catch(()=>{}).then(work),cancelled]);analysisTail=operation;
        return await operation;
      } catch(error){
        if(source && !destroyed && epoch===generation && !run.signal.aborted && runs.get(source.photoId)===run){
          try {
            await persist(source.photoId,current=>{
              if(!current || current.version!==source.version || current.sha256!==source.sha256 || current.analysis?.runId!==run.runId)throw conflict();
              return {...current,analysis:{status:"failed",runId:run.runId,source_sha256:source.sha256,reference_width_m:reference,
                result:null,reason:error.message || "사진 분석에 실패했습니다."}};
            },epoch,check);
          } catch { /* 저장 실패를 완료로 바꾸지 않는다. 원래 실패를 호출자에게 전달한다. */ }
        }
        throw error;
      }
    })();
    run.promise=Promise.race([task,cancelled]).finally(()=>{
      run.signal.removeEventListener("abort",onAbort);
      if(runs.get(selected.photoId)===run)runs.delete(selected.photoId);
    });
    return run.promise;
  }
  async function loadSource(selected){
    const epoch=generation,row=await read(selected.photoId,selected.version);active(epoch);
    const url=urlTools().createObjectURL(row.blob);urls.add(url);
    return {url,release(){if(urls.delete(url))urlTools().revokeObjectURL(url);}};
  }
  async function fetchEvidence(source,options={}){
    const page=new URL(pageUrl()),url=new URL(source,page),match=url.pathname.match(/^\/api\/local-photos\/([^/]+)\/content$/);
    if(url.origin!==page.origin || !match)return fetchImpl(source,options);
    if(options.signal?.aborted)throw aborted();
    const version=Number(url.searchParams.get("version"));
    if(!Number.isSafeInteger(version) || version<1)throw conflict();
    const row=await read(decodeURIComponent(match[1]),version);
    if(options.signal?.aborted)throw aborted();
    return new Response(row.blob,{headers:{"Content-Type":row.blob.type,"Cache-Control":"no-store"}});
  }
  async function snapshot(){
    const epoch=generation;
    try {
      await ready;active(epoch);
      const values=await store.list();active(epoch);
      rows.clear();for(const row of values)rows.set(row.photoId,row);
      loadError=null;
    } catch(error){
      if(error.name==="AbortError")throw error;
      loadError=error;
    }
    const roads=new Map();
    for(const row of rows.values()){
      const analysis=analysisFor(row),result=analysis.status==="succeeded" ? analysis.result : null;
      const status=result?.status || ({queued:"pending",running:"analyzing",not_requested:"pending"}[analysis.status] ?? "failed");
      const road=roads.get(row.roadId) || {road_id:row.roadId,road_name:roadFor(row.roadId)?.road_name || "",observations:[]};
      road.observations.push({...result,photo_id:row.photoId,photo_url:contentPath(row),road_id:row.roadId,site_id:row.siteId,
        source_photo_ref:row.sourcePhotoRef,label:row.label,captured_at:row.capturedDate ?? row.capturedTimestamp,
        source_sha256:row.sha256,reference_width_m:referenceFor(row.roadId),mapping_status:"candidate",status,
        reason:analysis.reason || result?.reason || "사진 분석 대기 중입니다.",width_m:result?.width_m ?? null,human_confirmed:false});
      roads.set(row.roadId,road);
    }
    for(const road of roads.values()){
      const states=new Set(road.observations.map(value=>value.status));
      road.status=states.has("analyzing") ? "analyzing" : states.has("pending") ? "pending" : states.has("failed") ? "failed"
        : states.has("estimated") ? "ready" : "unavailable";
    }
    return structuredClone({schema:"firelane.road-widths.v2",running:[...roads.values()].some(road=>["pending","analyzing"].includes(road.status)) && runs.size>0,
      roads:[...roads.values()],...(loadError ? {error:"로컬 사진 저장소를 불러오지 못했습니다."} : {})});
  }
  function cancelAnalyses(){
    // 사진·Blob 보관함은 유지하고 취소된 대기열이 다음 분석을 막지 않게 한다.
    analysisController.abort();analysisController=new AbortController();runs.clear();analysisTail=Promise.resolve();
  }
  function reset(){
    generation++;controller.abort();controller=new AbortController();cancelAnalyses();saves.clear();
    for(const url of urls)urlTools().revokeObjectURL(url);urls.clear();
  }
  return {ready,list,listAll,save,analyze,cancelAnalyses,loadSource,fetchEvidence,snapshot,reset,
    subscribeAnalysis(listener){listeners.add(listener);return ()=>listeners.delete(listener);},
    destroy(){if(destroyed)return;destroyed=true;reset();listeners.clear();store.close?.();}};
}
