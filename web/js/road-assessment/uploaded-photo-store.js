/* 이 탭에서 첨부한 사진만 실제 로컬 AI로 분석해 기존 도로 평가에 전달한다.
   DB·S3에 저장하지 않으며 사용자 출발·도착과 차량을 변경하지 않는다. */
import {decodeSegmentationPreview,decodeObstacles} from "../segmentation-preview.js";
import {estimateRoadMinimum} from "../road-minimum.js";

// One photo, two bounded model outputs. The preview-only endpoint stays separate.
const MAX_PHOTO_BYTES = 40*1024*1024, MAX_RESULT_BYTES = 32*1024*1024;
const id = value => typeof value === "string" && value.trim().length > 0;
const positive = value => typeof value === "number" && Number.isFinite(value) && value > 0;
const validSize = value => value && Number.isSafeInteger(value.width) && value.width > 0
  && Number.isSafeInteger(value.height) && value.height > 0 && value.width <= 100_000_000/value.height;
const photoSize = async file => {
  const image = await createImageBitmap(file,{imageOrientation:"from-image"});
  try { return {width:image.width,height:image.height}; } finally { image.close?.(); }
};
const digest = async bytes => [...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))]
  .map(value=>value.toString(16).padStart(2,"0")).join("");

export function createUploadedPhotoStore({baseStore,fetchImpl=(...args)=>fetch(...args),
  hash=digest,imageSize=photoSize,requestTimeoutMs=390000,
  schedule=setTimeout,cancelTimer=clearTimeout}={}){
  if(!baseStore?.get || !baseStore?.subscribe) throw new Error("기존 사진 저장소가 필요합니다.");
  const overrides = new Map(),listeners = new Set();
  let selection = null,epoch = 0,active = null,cached = null,stopped = false;
  const notify = () => {
    if(stopped) return;
    for(const listener of [...listeners]){
      try {listener();} catch { /* One view must not block other GIS subscribers. */ }
    }
  };
  const unsubscribeBase = baseStore.subscribe(notify);
  const current = version => !stopped && version === epoch;
  const requireSelection = () => {
    if(!selection?.cameraId || !selection?.roadId) throw new Error("CCTV와 연결 도로를 먼저 선택하세요.");
    return {...selection};
  };
  function empty(target,status,reason){
    overrides.set(target.roadId,{road_id:target.roadId,status,observations:[{
      road_id:target.roadId,camera_id:target.cameraId,photo_id:`uploaded-pending-${epoch}`,
      status,width_m:null,reason,reference_width_m:target.referenceWidth,
      captured_at:null,human_confirmed:false,review_required:true,
    }]});
    notify();
  }
  function invalidateJob(reason){
    epoch++;
    if(active){
      const old = active; active = null; old.controller.abort();
      empty(old.selection,"failed",reason);
    }
    cached = null;
  }
  function calculate(entry,roiPoints){
    const analysis = {schema:"firelane.photo-width.v2",source:{...entry.decoded.source},
      reference_width_m:entry.selection.referenceWidth,
      ...estimateRoadMinimum(entry.decoded,entry.selection.referenceWidth,{roiPoints})};
    const observation = {...analysis,road_id:entry.selection.roadId,camera_id:entry.selection.cameraId,
      photo_id:`uploaded-${entry.hash}-${epoch}`,source_sha256:entry.hash,
      label:"CCTV 첨부 사진 · 이 탭 실험",captured_at:null};
    overrides.set(entry.selection.roadId,{road_id:entry.selection.roadId,
      status:analysis.status === "estimated" ? "ready" : analysis.status,observations:[observation]});
    notify();
    return {ok:true,analysis,observation,preview:entry.preview,decoded:entry.decoded,reason:analysis.reason};
  }
  function checkSize(size,source){
    if(!validSize(size)) throw new Error("첨부 사진의 원본 크기·방향을 확인할 수 없습니다.");
    if(source && (size.width !== source.width || size.height !== source.height))
      throw new Error("첨부 사진 크기·방향이 AI 응답과 다릅니다.");
  }

  return {
    get(roadId){
      const road = overrides.get(roadId);
      if(road || (roadId === "" && overrides.size)) return {connection:"online",running:Boolean(active),
        pollExpired:false,source:"uploaded_photo",snapshotCapturedAt:null,road:road ?? null};
      return baseStore.get(roadId);
    },
    subscribe(listener){listeners.add(listener);return ()=>listeners.delete(listener);},
    start(){return baseStore.start?.();},
    getSelection(){return selection === null ? null : {...selection};},
    setSelection(next){
      const normalized = next && id(next.cameraId) ? {cameraId:next.cameraId,
        roadId:id(next.roadId) ? next.roadId : null,
        referenceWidth:positive(next.referenceWidth) ? next.referenceWidth : null} : null;
      if(JSON.stringify(selection) === JSON.stringify(normalized)) return;
      invalidateJob("CCTV·도로 선택이 바뀌어 이전 요청을 적용하지 않았습니다.");
      selection = normalized;
      const previous = normalized?.roadId && overrides.get(normalized.roadId);
      if(previous && (previous.observations[0].camera_id !== normalized.cameraId
        || previous.observations[0].reference_width_m !== normalized.referenceWidth))
        empty(normalized,"unavailable","선택 CCTV의 사진을 새로 분석해야 합니다.");
      notify();
    },
    cancel(){
      invalidateJob("사진이 바뀌거나 요청이 취소되어 다시 분석해야 합니다.");
      if(selection?.roadId) empty(selection,"unavailable","현재 첨부 사진의 분석이 필요합니다.");
    },
    clear(roadId=selection?.roadId){
      if(active?.selection.roadId === roadId || cached?.selection.roadId === roadId)
        invalidateJob("첨부 사진의 실험 결과를 해제했습니다.");
      overrides.delete(roadId);notify();
    },
    async analyze(file,{roiPoints=null,sourceSize=null,signal}={}){
      if(stopped) return {ok:false,reason:"종료된 사진 실험입니다."};
      let target;
      try {target = requireSelection();} catch(error){return {ok:false,reason:error.message};}
      invalidateJob("새 사진 분석 요청으로 이전 요청을 취소했습니다.");
      const version = epoch,controller = new AbortController();
      const job = {selection:target,controller};active = job;
      const abort = () => controller.abort();
      signal?.addEventListener("abort",abort,{once:true});
      if(signal?.aborted) controller.abort();
      const timeout = schedule(abort,requestTimeoutMs);timeout?.unref?.();
      empty(target,"analyzing","첨부한 사진을 실제 AI로 분석 중입니다.");
      try {
        const roi = roiPoints === null ? null : structuredClone(roiPoints);
        if(!file || !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MAX_PHOTO_BYTES
          || typeof file.arrayBuffer !== "function") throw new Error("40 MiB 이하 사진 한 장을 선택하세요.");
        const bytes = await file.arrayBuffer();
        if(bytes.byteLength !== file.size) throw new Error("첨부 사진의 바이트 수를 확인할 수 없습니다.");
        const photoHash = await hash(bytes),size = sourceSize ?? await imageSize(file);
        if(!/^[a-f0-9]{64}$/.test(photoHash)) throw new Error("첨부 사진의 SHA-256을 확인할 수 없습니다.");
        checkSize(size);
        if(!current(version)) return {ok:false,stale:true,reason:"첨부 대상이 바뀌었습니다."};
        if(controller.signal.aborted) throw new Error("사진 분석 요청을 취소했습니다.");
        const response = await fetchImpl("/api/local-photo-analysis",{method:"POST",
          headers:{"Content-Type":"application/octet-stream"},body:file,signal:controller.signal,
          credentials:"same-origin",mode:"same-origin",redirect:"error",cache:"no-store"});
        if(Number(response.headers?.get("content-length")) > MAX_RESULT_BYTES)
          throw new Error("AI 응답이 허용 크기를 넘었습니다.");
        const text = await response.text();
        if(text.length > MAX_RESULT_BYTES) throw new Error("AI 응답이 허용 크기를 넘었습니다.");
        if(!response.ok){
          let reason="";
          try {
            const failure=JSON.parse(text);
            if(typeof failure?.error === "string") reason=failure.error.slice(0,300);
          } catch { /* A proxy may return a non-JSON error page. */ }
          throw new Error(`로컬 AI 분석에 실패했습니다 (HTTP ${response.status}).${reason ? " "+reason : ""}`);
        }
        const result = JSON.parse(text),preview = result?.preview,decoded = decodeSegmentationPreview(preview);
        if(decoded.source.sha256 !== photoHash) throw new Error("첨부 사진과 다른 AI 분석 응답입니다.");
        checkSize(size,decoded.source);
        decoded.obstacles = decodeObstacles(result.obstacles,decoded);
        if(!current(version)) return {ok:false,stale:true,reason:"첨부 대상이 바뀌었습니다."};
        if(controller.signal.aborted) throw new Error("사진 분석 요청을 취소했습니다.");
        cached = {selection:target,hash:photoHash,preview,decoded};
        active = null;
        return calculate(cached,roi);
      } catch(error){
        if(!current(version)) return {ok:false,stale:true,reason:"첨부 대상이 바뀌었습니다."};
        const reason = error.name === "AbortError" ? "사진 분석 요청을 취소했습니다." : error.message;
        cached = null;active = null;empty(target,"failed",reason || "사진 분석에 실패했습니다.");
        return {ok:false,reason:reason || "사진 분석에 실패했습니다."};
      } finally {
        cancelTimer(timeout);signal?.removeEventListener("abort",abort);
        if(active === job) active = null;
      }
    },
    async recalculate({roiPoints=null,sourceSize=null}={}){
      if(stopped || !cached) return {ok:false,reason:"현재 첨부 사진을 먼저 AI로 분석하세요."};
      try {
        if(sourceSize !== null) checkSize(sourceSize,cached.decoded.source);
        return calculate(cached,roiPoints === null ? null : structuredClone(roiPoints));
      } catch(error){
        empty(cached.selection,"failed",error.message);
        return {ok:false,reason:error.message};
      }
    },
    stop(){
      invalidateJob("사진 실험을 종료했습니다.");stopped = true;
      unsubscribeBase();baseStore.stop?.();listeners.clear();
    },
  };
}
