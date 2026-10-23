/* 개발 서버가 선언한 저장 방식만 사용한다. 저장 실패 시 다른 저장소로 바꾸지 않는다. */
import {createCctvPhotoApi} from "./cctv-photo-api.js";
import {createLocalCctvPhotoApi} from "./cctv-photo-local.js";
import {apiFetch} from "../api-client.js";
import {S} from "../state.js";

export function createCctvPhotoAccess({
  fetchImpl=(...args)=>globalThis.fetch(...args),
  createLocal=()=>createLocalCctvPhotoApi({getRoads:()=>S.DATA.segRaw || []}),
  createShared=()=>createCctvPhotoApi(), request=apiFetch,
  schedule=setTimeout,cancel=clearTimeout,modeTimeoutMs=15000,
}={}){
  let selected=null, resolving=null, destroyed=false, unsubscribe=null,modeController=null;
  const listeners=new Set();
  async function driver(){
    if(destroyed)throw new DOMException("취소됨","AbortError");
    if(selected)return selected;
    if(!resolving)resolving=(async()=>{
      const controller=new AbortController();modeController=controller;
      const timer=schedule(()=>controller.abort(),modeTimeoutMs);
      let mode="shared";
      try{
        const response=await fetchImpl("/api/photo-mode",{credentials:"same-origin",cache:"no-store",redirect:"error",signal:controller.signal});
        if(response.status!==404){
          if(!response.ok)throw new Error("사진 저장 방식을 확인하지 못했습니다. 개발 서버를 확인해 주세요.");
          mode=(await response.json())?.mode;
          if(!["local","shared"].includes(mode))throw new Error("사진 저장 방식 응답이 올바르지 않습니다.");
        }
      }finally{cancel(timer);if(modeController===controller)modeController=null;}
      if(destroyed)throw new DOMException("취소됨","AbortError");
      const api=mode==="local" ? createLocal() : createShared();
      selected={mode,api};
      unsubscribe=api.subscribeAnalysis(event=>{for(const listener of listeners)listener(event);});
      return selected;
    })();
    try{return await resolving;}finally{resolving=null;}
  }
  const result={};
  for(const name of ["list","save","analyze","loadSource","fetchEvidence"]){
    result[name]=async(...args)=>{const {api}=await driver();return api[name](...args);};
  }
  return {...result,
    async readWidths(path,options){
      options?.signal?.throwIfAborted();
      const {mode,api}=await driver();
      options?.signal?.throwIfAborted();
      if(mode==="shared")return request(path,options);
      await api.ready;
      return {...await api.snapshot(),photo_storage:"browser"};
    },
    async storageNotice(){
      const {mode}=await driver();
      return mode==="local"
        ? "사진과 분석 결과는 이 PC의 현재 브라우저에 저장됩니다. 다른 PC와 공유되지 않으며, 브라우저의 사이트 데이터를 지우면 삭제됩니다."
        : "사진과 분석 결과는 연결된 서버에 저장됩니다.";
    },
    subscribeAnalysis(listener){listeners.add(listener);return()=>listeners.delete(listener);},
    reset(){selected?.api.reset();},
    destroy(){destroyed=true;modeController?.abort();unsubscribe?.();selected?.api.destroy();listeners.clear();},
  };
}

export const cctvPhotoAccess=createCctvPhotoAccess();
