/* 공통 촬영 회차 API. 로컬 /api/scene3d 큐와 혼용하지 않는다(09 §1·2.2). */
import { normalizeAnalysisApiBase } from './analysis-api.js';
import { readRequestedRoadIds } from './capture-road-filter.js';
import { captureAnalysisOutcome } from './capture-outcome.js';

const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);
const text=value=>typeof value==='string' && value.length>0 && value.length<=200 && !/[\x00-\x1f\x7f]/.test(value);
const uuid=value=>typeof value==='string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const instant=value=>typeof value==='string' && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));
const roundId=value=>typeof value==='string' && /^capture-request-[0-9a-f]{32}$/.test(value);
const statuses=new Set(['pending','running','completed','partial','failed','cancelled','expired']);
const nullable=(value,test)=>value===null || test(value);
export const CAPTURE_ITEM_KEYS=Object.freeze(['camera_id','direction_id','road_segment_id','client_run_id',
  'analysis_status','photo_id','captured_at','scene_version','analysis_photo_id','job_id','analysis_result_id',
  'reason_code','reason_message']);
export const CAPTURE_TIMING_KEYS=Object.freeze(['capture_ms','registration_ms','analysis_ms']);
// src/contracts/capture_timing.schema.json. 브라우저 원시 측정은 실행기에서 보존한다.
const MAX_STAGE_MS=3600000;

export class CaptureRequestError extends Error {
  constructor(code,message,status=null) { super(message);this.name='CaptureRequestError';this.code=code;this.http_status=status; }
}
const invalid=()=>new CaptureRequestError('invalid_response','촬영 요청의 식별자·방향·진행 상태가 올바르지 않습니다.');

/** 실행기의 UI 필드는 빼고 서버가 받는 항목만 복사한다. 잘못된 값은 PUT 전에 막는다. */
export function captureReportItems(values,{roundTimings=false}={}) {
  if(!Array.isArray(values) || values.length>500)throw invalid();
  const runs=new Set(),directions=new Set(),photos=new Set(),results=new Set();
  return values.map(value=>{
    if(!object(value) || CAPTURE_ITEM_KEYS.some(key=>!Object.hasOwn(value,key)))throw invalid();
    const item=Object.fromEntries(CAPTURE_ITEM_KEYS.map(key=>[key,value[key]]));
    for(const name of CAPTURE_TIMING_KEYS){
      const elapsed=value[name] ?? null;
      if(elapsed!==null && (typeof elapsed!=='number' || !Number.isFinite(elapsed)
        || elapsed<0 || elapsed>MAX_STAGE_MS || !roundTimings && !Number.isInteger(elapsed)))throw invalid();
      // 생략된 과거 응답도 null로 읽어 PUT 응답 대조에서 의미가 달라지지 않게 한다.
      item[name]=elapsed===null ? null : roundTimings ? Math.round(elapsed) : elapsed;
    }
    const key=JSON.stringify([item.camera_id,item.direction_id]);
    if(!text(item.camera_id) || !nullable(item.direction_id,text) || !nullable(item.road_segment_id,text)
      || !uuid(item.client_run_id) || runs.has(item.client_run_id) || directions.has(key)
      || !['pending','succeeded','reused','failed'].includes(item.analysis_status)
      || !['photo_id','scene_version','analysis_photo_id','job_id','analysis_result_id','reason_code'].every(name=>nullable(item[name],text))
      || !nullable(item.captured_at,instant)
      || !(item.reason_message===null || typeof item.reason_message==='string' && item.reason_message.length<=500 && !item.reason_message.includes('\0'))
      || item.direction_id===null && item.road_segment_id!==null
      || (item.direction_id===null || item.road_segment_id===null) && (item.analysis_status!=='failed' || !item.reason_code)
      || item.photo_id!==null && (item.captured_at===null || item.scene_version===null)
      || item.analysis_status==='failed' && !item.reason_code)throw invalid();
    const done=['succeeded','reused'].includes(item.analysis_status);
    if(done!==(item.analysis_result_id!==null) || done!==(item.analysis_photo_id!==null)
      || done && (!item.photo_id || !item.job_id)
      || item.analysis_status==='succeeded' && item.analysis_photo_id!==item.photo_id
      || item.analysis_status==='reused' && item.analysis_photo_id===item.photo_id
      || item.photo_id!==null && photos.has(item.photo_id)
      || item.analysis_result_id!==null && results.has(item.analysis_result_id))throw invalid();
    runs.add(item.client_run_id);directions.add(key);
    if(item.photo_id!==null)photos.add(item.photo_id);
    if(item.analysis_result_id!==null)results.add(item.analysis_result_id);
    return item;
  });
}

export function validateCaptureRequest(value) {
  if(!object(value) || !roundId(value.capture_request_id) || !uuid(value.context_id)
    || !statuses.has(value.status) || !Number.isSafeInteger(value.version) || value.version<1
    || ![value.executor_tab_id,value.scenario_id,value.config_id,value.vehicle_profile_id].every(text)
    || value.radius_m!==150 || !object(value.destination)
    || !Number.isFinite(value.destination.lon) || Math.abs(value.destination.lon)>180
    || !Number.isFinite(value.destination.lat) || Math.abs(value.destination.lat)>90
    || !Array.isArray(value.camera_ids) || !value.camera_ids.length || value.camera_ids.length>100
    || !value.camera_ids.every(id=>typeof id==='string' && /^CCTV-[a-f0-9]{32}$/.test(id))
    || new Set(value.camera_ids).size!==value.camera_ids.length
    || ![value.created_at,value.updated_at,value.expires_at].every(instant)
    || value.status_path!==`/api/v1/capture-requests/${value.capture_request_id}`)throw invalid();
  let roadIds;
  try {roadIds=readRequestedRoadIds(value);} catch {throw invalid();}
  const items=captureReportItems(value.items);
  if(items.some(item=>!value.camera_ids.includes(item.camera_id)
    || roadIds!==null && item.road_segment_id!==null && !roadIds.includes(item.road_segment_id)))throw invalid();
  const covered=value.camera_ids.every(id=>items.some(item=>item.camera_id===id));
  if(value.status==='pending' && items.length || value.status==='running' && !covered)throw invalid();
  if(['completed','partial','failed'].includes(value.status)) {
    if(!covered || items.some(item=>item.analysis_status==='pending'))throw invalid();
    if(value.status!==captureAnalysisOutcome(items))throw invalid();
  }
  return structuredClone({...value,items});
}

function aborted(signal) { if(signal?.aborted)throw new CaptureRequestError('aborted','촬영 요청 조회를 중지했습니다.'); }
export function createCaptureRequestClient({apiBase,token,fetcher=fetch,timeoutMs=15000,retries=2,
  delay=ms=>new Promise(resolve=>setTimeout(resolve,ms)),pageUrl=globalThis.location?.href}={}) {
  const base=normalizeAnalysisApiBase(apiBase,pageUrl);
  const session=token===undefined || token===null || token==='';
  if(session) {
    let pageOrigin=null;
    try {pageOrigin=new URL(pageUrl).origin;} catch {pageOrigin=null;}
    if(new URL(base).origin!==pageOrigin) {
      throw new Error('다른 주소의 API는 로그인 세션을 쓸 수 없습니다. 현재 화면과 같은 주소의 /api/v1을 사용해 주세요.');
    }
  } else if(typeof token!=='string' || !/^[\x21-\x7e]{1,8192}$/.test(token)) {
    throw new Error('공백 없는 API 인증 토큰을 입력해 주세요.');
  }
  if(typeof fetcher!=='function' || typeof delay!=='function' || !Number.isFinite(timeoutMs) || timeoutMs<=0
    || !Number.isInteger(retries) || retries<0 || retries>3)throw new Error('촬영 요청 연결 설정을 확인해 주세요.');
  let secret=session?'':token,disposed=false;
  const controllers=new Set();
  async function exchange(path,{method='GET',body,idempotencyKey,signal}={}) {
    if(disposed)throw new CaptureRequestError('disposed','촬영 요청 연결이 종료됐습니다.');
    const serialized=body===undefined?undefined:JSON.stringify(body);
    for(let attempt=0;attempt<=retries;attempt++) {
      aborted(signal);
      if(disposed)throw new CaptureRequestError('disposed','촬영 요청 연결이 종료됐습니다.');
      const controller=new AbortController();controllers.add(controller);
      const abort=()=>controller.abort();signal?.addEventListener('abort',abort,{once:true});
      let rejectAbort;
      const abortedRequest=new Promise((_,reject)=>{rejectAbort=reject;});
      const abortRequest=()=>rejectAbort(new CaptureRequestError(disposed?'disposed':signal?.aborted?'aborted':'timeout',
        disposed?'촬영 요청 연결이 종료됐습니다.':signal?.aborted?'촬영 요청 조회를 중지했습니다.':'촬영 요청 서버의 응답 시간이 초과됐습니다.'));
      controller.signal.addEventListener('abort',abortRequest,{once:true});
      const timer=setTimeout(abort,timeoutMs);
      let failure;
      try {
        const response=await Promise.race([fetcher(`${base}${path}`,{method,body:serialized,signal:controller.signal,
          credentials:session?'same-origin':'omit',redirect:'error',cache:'no-store',referrerPolicy:'no-referrer',
          headers:{...(session?{}:{Authorization:`Bearer ${secret}`}),'X-Dataset-Id':'simulation',
            ...(serialized===undefined?{}:{'Content-Type':'application/json','Idempotency-Key':idempotencyKey})}}),abortedRequest]);
        aborted(signal);
        if(disposed)throw new CaptureRequestError('disposed','촬영 요청 연결이 종료됐습니다.');
        if(response.status!==200) {
          const messages={401:session?'로그인이 필요합니다. 팀 사이트에 다시 로그인한 뒤 같은 요청을 재시도해 주세요.'
            :'API 토큰이 없거나 만료됐습니다.',403:'simulation 촬영 요청을 처리할 권한이 없습니다.',
            404:'촬영 요청 API 또는 회차를 찾지 못했습니다.',409:'촬영 요청의 상태가 바뀌었습니다.',
            422:'촬영 요청의 방향·사진·분석 정보가 서버 규약과 맞지 않습니다.'};
          failure=new CaptureRequestError(response.status===409?'version_conflict':'http_error',
            messages[response.status] || '촬영 요청 서버 응답을 확인하지 못했습니다.',response.status);
          if(![408,429,500,502,503,504].includes(response.status))throw failure;
        } else {
          const payload=await Promise.race([response.text(),abortedRequest]);
          aborted(signal);
          if(disposed)throw new CaptureRequestError('disposed','촬영 요청 연결이 종료됐습니다.');
          if(payload.length>1024*1024)throw invalid();
          try {return JSON.parse(payload);} catch {throw invalid();}
        }
      } catch(error) {
        aborted(signal);
        if(error instanceof CaptureRequestError && error.code!=='timeout')throw error;
        failure=error instanceof CaptureRequestError?error:new CaptureRequestError(controller.signal.aborted?'timeout':'network_error',
          controller.signal.aborted?'촬영 요청 서버의 응답 시간이 초과됐습니다.':'촬영 요청 서버에 연결하지 못했습니다.');
      } finally {
        clearTimeout(timer);signal?.removeEventListener('abort',abort);controller.signal.removeEventListener('abort',abortRequest);controllers.delete(controller);
      }
      if(attempt===retries)throw failure;
      await delay(Math.min(2000,250*2**attempt));
    }
  }
  return {
    async list({executorTabId,status='pending',cursor=null,signal}={}) {
      if(!text(executorTabId) || !statuses.has(status) || !(cursor===null || typeof cursor==='string' && cursor.length>0 && cursor.length<=512))throw invalid();
      const query=new URLSearchParams({executor_tab_id:executorTabId,status,limit:'50'});
      if(cursor!==null)query.set('cursor',cursor);
      const data=await exchange(`/capture-requests?${query}`,{signal});
      if(!object(data) || !Array.isArray(data.items) || data.items.length>50
        || !(data.next_cursor===null || typeof data.next_cursor==='string' && data.next_cursor.length>0 && data.next_cursor.length<=512))throw invalid();
      const items=data.items.map(validateCaptureRequest);
      if(items.some(item=>item.executor_tab_id!==executorTabId || item.status!==status)
        || new Set(items.map(item=>item.capture_request_id)).size!==items.length)throw invalid();
      return {items,next_cursor:data.next_cursor};
    },
    async get(id,{signal}={}) {
      if(!roundId(id))throw invalid();
      const result=validateCaptureRequest(await exchange(`/capture-requests/${id}`,{signal}));
      if(result.capture_request_id!==id)throw invalid();
      return result;
    },
    async update(id,body,{idempotencyKey,signal}={}) {
      if(!roundId(id) || !object(body) || !Number.isSafeInteger(body.expected_version) || body.expected_version<1
        || !['running','completed','partial','failed'].includes(body.status) || !text(body.executor_tab_id)
        || typeof idempotencyKey!=='string' || !/^[\x21-\x7e]{1,128}$/.test(idempotencyKey))throw invalid();
      const fixed={expected_version:body.expected_version,executor_tab_id:body.executor_tab_id,
        status:body.status,items:captureReportItems(body.items)};
      const result=validateCaptureRequest(await exchange(`/capture-requests/${id}`,{method:'PUT',body:fixed,idempotencyKey,signal}));
      const comparable=items=>JSON.stringify(items.map(item=>({...item,captured_at:item.captured_at===null?null:new Date(item.captured_at).toISOString()})));
      if(result.capture_request_id!==id || result.version!==body.expected_version+1 || result.status!==body.status
        || result.executor_tab_id!==body.executor_tab_id || comparable(result.items)!==comparable(fixed.items))throw invalid();
      return result;
    },
    dispose() {if(disposed)return;disposed=true;secret='';for(const controller of controllers)controller.abort();controllers.clear();},
  };
}
