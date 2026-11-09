/* 개발 서버가 선언한 저장 방식만 사용한다. 저장 실패 시 다른 저장소로 바꾸지 않는다.
   /api/photo-mode 응답: 404(토큰 입력) · {mode:"local"} · {mode:"shared"}(serve.py가 토큰을 보관)
   · {mode:"shared",auth:"login"}(팀 사이트 로그인 세션, DECISIONS §399)
   · {mode:"shared",auth:"public"}(로그인 없는 공용 시연). */
import {createCctvPhotoApi} from "./cctv-photo-api.js";
import {createLocalCctvPhotoApi} from "./cctv-photo-local.js";
import {apiFetch,clearSession,readSession,readLoginAccount,useLoginAccount,readPublicAccess,usePublicAccess} from "../api-client.js";
import {S} from "../state.js";

export function createCctvPhotoAccess({
  fetchImpl=(...args)=>globalThis.fetch(...args),
  createLocal=()=>createLocalCctvPhotoApi({getRoads:()=>S.DATA.segRaw || []}),
  createShared=options=>createCctvPhotoApi(options), request=apiFetch,
  schedule=setTimeout,cancel=clearTimeout,modeTimeoutMs=15000,storage,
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
      let mode="shared",serverSession=false,login=false,isPublic=false,dataset=null,account=null,publicAccess=null;
      try{
        const response=await fetchImpl("/api/photo-mode",{credentials:"same-origin",cache:"no-store",redirect:"error",signal:controller.signal});
        if(response.status!==404){
          if(!response.ok)throw new Error("사진 저장 방식을 확인하지 못했습니다. 개발 서버를 확인해 주세요.");
          const settings=await response.json();mode=settings?.mode;
          if(!["local","shared"].includes(mode))throw new Error("사진 저장 방식 응답이 올바르지 않습니다.");
          if(settings.auth!==undefined && (!["login","public"].includes(settings.auth) || mode!=="shared"))throw new Error("사진 인증 방식 응답이 올바르지 않습니다.");
          login=settings.auth==="login";
          isPublic=settings.auth==="public";
          serverSession=mode==="shared" && !login && !isPublic;
          dataset=settings.dataset ?? null;
          if(dataset!==null && (login || isPublic || !["real","simulation"].includes(dataset)))throw new Error("사진 데이터셋 응답이 올바르지 않습니다.");
        }
        // 첫 사진 요청 전에 로그인 계정과 허용 데이터셋을 확인한다. 미로그인이면 탭에 남은 옛 토큰을 지워 요청을 막는다.
        if(login){account=await readLoginAccount({fetchImpl,signal:controller.signal});if(account)useLoginAccount(account,storage);else clearSession(storage);}
        if(isPublic){
          const previous=readSession(storage);
          // 공개 데이터셋 선택은 일시적인 연결 실패를 지나도 유지하고 개인 인증만 지운다.
          if(!previous?.public)clearSession(storage);
          try{
            publicAccess=await readPublicAccess({fetchImpl,signal:controller.signal});
          }catch(error){
            // HTTP 실패와 달리 클라이언트가 공개 선언 형식을 거절한 경우에는 설정을 폐기한다.
            if(error.code==="unexpected_response" && error.status===0)clearSession(storage);
            throw error;
          }
          usePublicAccess(publicAccess,storage,previous?.public ? previous.dataset : undefined);
        }
      }finally{cancel(timer);if(modeController===controller)modeController=null;}
      if(destroyed)throw new DOMException("취소됨","AbortError");
      const api=mode==="local" ? createLocal() : createShared({serverSession,dataset,...(storage===undefined ? {} : {storage})});
      selected={mode,api,serverSession,login,account,dataset,publicAccess};
      unsubscribe=api.subscribeAnalysis(event=>{for(const listener of listeners)listener(event);});
      return selected;
    })();
    try{return await resolving;}finally{resolving=null;}
  }
  const result={};
  for(const name of ["listAll","save","loadSource","fetchEvidence","fetchSegmentation","resolveAnalysisResult"]){
    result[name]=async(...args)=>{const {api}=await driver();return api[name](...args);};
  }
  return {...result,
    async list(siteId,options={}){
      options.signal?.throwIfAborted();
      const {api,mode,serverSession,dataset}=await driver();
      options.signal?.throwIfAborted();
      if(options.scenarioId!=null){
        const activeDataset=serverSession ? dataset : readSession(storage)?.dataset;
        if(mode!=="shared" || activeDataset!=="simulation")
          throw new Error("가상 CCTV 사진을 조회하려면 공용 서버의 simulation 데이터셋에 연결해 주세요.");
      }
      return api.list(siteId,options);
    },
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
      const {mode,serverSession,login,account,dataset,publicAccess}=await driver();
      return {mode,serverSession,login,account,...(publicAccess ? {publicAccess} : {}),
        dataset:mode==="local" ? "real" : serverSession ? dataset : readSession(storage)?.dataset ?? null};
    },
    async readWidths(path,options){
      options?.signal?.throwIfAborted();
      const {mode,api,serverSession}=await driver();
      options?.signal?.throwIfAborted();
      if(mode==="shared")return request(path,{...(storage===undefined ? {} : {storage}),...options,serverSession});
      await api.ready;
      return {...await api.snapshot(),photo_storage:"browser"};
    },
    async storageNotice(){
      const {mode,dataset}=await driver();
      return mode==="local"
        ? "사진과 분석 결과는 이 PC의 현재 브라우저에 저장됩니다. 다른 PC와 공유되지 않으며, 브라우저의 사이트 데이터를 지우면 삭제됩니다."
        : dataset==="simulation" || (!dataset && readSession(storage)?.dataset==="simulation")
          ? "가상 사진은 3D 화면에서 촬영·등록한 뒤 이 창에서 조회합니다."
          : "사진과 분석 결과는 연결된 서버에 저장됩니다.";
    },
    subscribeAnalysis(listener){listeners.add(listener);return()=>listeners.delete(listener);},
    reset(){analysisGeneration++;selected?.api.reset();},
    destroy(){destroyed=true;analysisGeneration++;modeController?.abort();unsubscribe?.();selected?.api.destroy();listeners.clear();},
  };
}

export const cctvPhotoAccess=createCctvPhotoAccess();
