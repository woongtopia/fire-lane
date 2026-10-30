/* 개발 서버가 선언한 저장 방식만 사용한다. 저장 실패 시 다른 저장소로 바꾸지 않는다. */
import {createCctvPhotoApi} from "./cctv-photo-api.js";
import {createLocalCctvPhotoApi} from "./cctv-photo-local.js";
import {apiFetch,readSession} from "../api-client.js";
import {S} from "../state.js";

export function createCctvPhotoAccess({
  fetchImpl=(...args)=>globalThis.fetch(...args),
  createLocal=()=>createLocalCctvPhotoApi({getRoads:()=>S.DATA.segRaw || []}),
  createShared=options=>createCctvPhotoApi(options), request=apiFetch,
  schedule=setTimeout,cancel=clearTimeout,modeTimeoutMs=15000,
}={}){
  let selected=null, resolving=null, destroyed=false, unsubscribe=null,modeController=null;
  let analysisGeneration=0;
  const listeners=new Set();
  async function driver(){
    if(destroyed)throw new DOMException("취소됨","AbortError");
    if(selected)return selected;
    if(!resolving)resolving=(async()=>{
      const controller=new AbortController();modeController=controller;
      const timer=schedule(()=>controller.abort(),modeTimeoutMs);
      let mode="shared",serverSession=false,dataset=null;
      try{
        const response=await fetchImpl("/api/photo-mode",{credentials:"same-origin",cache:"no-store",redirect:"error",signal:controller.signal});
        if(response.status!==404){
          if(!response.ok)throw new Error("사진 저장 방식을 확인하지 못했습니다. 개발 서버를 확인해 주세요.");
          const settings=await response.json();mode=settings?.mode;
          if(!["local","shared"].includes(mode))throw new Error("사진 저장 방식 응답이 올바르지 않습니다.");
          serverSession=mode==="shared";
          dataset=settings.dataset ?? null;
          if(dataset!==null && !["real","simulation"].includes(dataset))throw new Error("사진 데이터셋 응답이 올바르지 않습니다.");
        }
      }finally{cancel(timer);if(modeController===controller)modeController=null;}
      if(destroyed)throw new DOMException("취소됨","AbortError");
      const api=mode==="local" ? createLocal() : createShared({serverSession,dataset});
      selected={mode,api,serverSession,dataset};
      unsubscribe=api.subscribeAnalysis(event=>{for(const listener of listeners)listener(event);});
      return selected;
    })();
    try{return await resolving;}finally{resolving=null;}
  }
  const result={};
  for(const name of ["list","listAll","save","loadSource","fetchEvidence"]){
    result[name]=async(...args)=>{const {api}=await driver();return api[name](...args);};
  }
  return {...result,
    // 저장된 분석 근거는 공통 API에만 있다. 브라우저 저장 모드는 이 조회를 하지 않는다.
    async fetchAnalysisRecord(resultId,kind){
      const {mode,api}=await driver();
      if(mode!=="shared")throw new Error("저장된 분석 근거는 공통 API 연결에서만 조회합니다.");
      return api.fetchAnalysisRecord(resultId,kind);
    },
    async analyze(photo,options={}){
      const generation=analysisGeneration;
      options.signal?.throwIfAborted();
      const {api}=await driver();
      options.signal?.throwIfAborted();
      if(destroyed || generation!==analysisGeneration)throw new DOMException("취소됨","AbortError");
      return api.analyze(photo,options);
    },
    cancelAnalyses(){analysisGeneration++;selected?.api.cancelAnalyses?.();},
    async connection(){
      const {mode,serverSession,dataset}=await driver();
      return {mode,serverSession,dataset:mode==="local" ? "real" : serverSession ? dataset : readSession()?.dataset ?? null};
    },
    async readWidths(path,options){
      options?.signal?.throwIfAborted();
      const {mode,api,serverSession}=await driver();
      options?.signal?.throwIfAborted();
      if(mode==="shared")return request(path,{...options,serverSession});
      await api.ready;
      return {...await api.snapshot(),photo_storage:"browser"};
    },
    async storageNotice(){
      const {mode,dataset}=await driver();
      return mode==="local"
        ? "사진과 분석 결과는 이 PC의 현재 브라우저에 저장됩니다. 다른 PC와 공유되지 않으며, 브라우저의 사이트 데이터를 지우면 삭제됩니다."
        : dataset==="simulation" || (!dataset && readSession()?.dataset==="simulation")
          ? "가상 사진은 3D 화면에서 촬영·등록한 뒤 이 창에서 조회합니다."
          : "사진과 분석 결과는 연결된 서버에 저장됩니다.";
    },
    subscribeAnalysis(listener){listeners.add(listener);return()=>listeners.delete(listener);},
    reset(){analysisGeneration++;selected?.api.reset();},
    destroy(){destroyed=true;analysisGeneration++;modeController?.abort();unsubscribe?.();selected?.api.destroy();listeners.clear();},
  };
}

export const cctvPhotoAccess=createCctvPhotoAccess();
