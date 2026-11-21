/* 지정 3D 탭의 공통 촬영 회차 수신·수령·진행 보고. 촬영 자체는 기존 실행기에 위임한다. */
import { createCaptureRequestClient, CaptureRequestError, captureReportItems, CAPTURE_TIMING_KEYS } from '../cctv/capture-request-client.js';
import { readRequestedRoadIds } from '../cctv/capture-road-filter.js';
import { captureAnalysisOutcome } from '../cctv/capture-outcome.js';
import { captureExpectation } from '../cctv/analysis-input.js';

const clone=value=>structuredClone(value);
const text=value=>typeof value==='string' && value.trim()===value && value.length>0 && value.length<=200 && !/[\x00-\x1f\x7f]/.test(value);
const terminal=new Set(['completed','partial','failed','cancelled','expired']);
const identityKeys=['capture_request_id','context_id','executor_tab_id','scenario_id','config_id','vehicle_profile_id','radius_m'];
const itemKey=item=>JSON.stringify([item.camera_id,item.direction_id]);
const problem=(code,message)=>new CaptureRequestError(code,message);
function requestedRoadIds(request) {
  try {return readRequestedRoadIds(request);}
  catch {throw problem('invalid_response','촬영 회차의 요청 도로 목록이 올바르지 않습니다.');}
}
const roadIdentity=request=>{
  const ids=requestedRoadIds(request);
  return JSON.stringify(ids===null?null:[...ids].sort());
};
function sameItems(left,right) {
  const canonical=items=>JSON.stringify(items.map(item=>({...item,captured_at:item.captured_at===null?null:new Date(item.captured_at).toISOString()})));
  return canonical(left)===canonical(right);
}
function mergeItems(previous,items) {
  const saved=new Map(previous.map(item=>[itemKey(item),item]));
  return items.map(item=>{
    const before=saved.get(itemKey(item));
    if(!before)return item;
    if(before.analysis_status!=='pending'){
      const sameResult=['analysis_status','photo_id','scene_version','job_id','analysis_photo_id','analysis_result_id']
        .every(key=>before[key]===item[key]);
      // 완료 결과와 이미 기록한 시간은 고정한다. 같은 결과의 뒤늦은 측정값만 보강한다.
      return {...before,...Object.fromEntries(CAPTURE_TIMING_KEYS.map(key=>[key,before[key] ?? (sameResult ? item[key] : null) ?? null]))};
    }
    return {...item,...Object.fromEntries(['photo_id','captured_at','scene_version','job_id']
      .map(key=>[key,item[key] ?? before[key]]))};
  });
}

export function createCaptureRequestWorker({executor,getContext,onChange=()=>{},createClient=createCaptureRequestClient,
  schedule=setTimeout,cancel=clearTimeout,now=()=>Date.now(),uuid=()=>crypto.randomUUID(),pollMs=2000}={}) {
  if(!executor || !['start','stop','snapshot'].every(key=>typeof executor[key]==='function')
    || ![getContext,onChange,createClient,schedule,cancel,now,uuid].every(fn=>typeof fn==='function')
    || !Number.isFinite(pollMs) || pollMs<100 || pollMs>60000)throw new Error('GIS 촬영 요청 연결 설정을 확인해 주세요.');
  let session=null,disposed=false;
  let state={active:false,status:'stopped',message:'GIS 촬영 요청 연결 꺼짐',capture_request_id:null,scenario_id:null,items:[],last_result:null};
  const snapshot=()=>clone(state);
  const publish=patch=>{state={...state,...patch};try {onChange(snapshot());} catch { /* 표시 실패로 요청을 다시 실행하지 않는다. */ }};
  const current=s=>!disposed && session===s && !s.closed;
  const clearTimer=s=>{if(s.timer!==null)cancel(s.timer);s.timer=null;};
  const key=()=>{
    const value=uuid();
    if(typeof value!=='string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value))throw problem('invalid_id','촬영 보고 식별자를 만들지 못했습니다.');
    return value;
  };
  function contextMatches(s) {
    const context=getContext();
    if(context?.scenarioId!==s.settings.scenarioId)throw problem('scenario_changed','연결한 시나리오가 바뀌어 촬영을 중단했습니다. 다시 연결해 주세요.');
    return context;
  }
  function ensure(s,{allowStopping=false}={}) {
    if(!current(s) || !allowStopping && s.stopping)throw problem('stopped','GIS 자동 촬영 연결을 중지했습니다.');
    if(!allowStopping)contextMatches(s);
  }
  function sequence(s,active,operation,{allowStopping=false}={}) {
    const pending=active.queue.then(async()=>{
      ensure(s,{allowStopping});
      if(active.ended || active.finished || s.round!==active)throw problem('request_ended','이미 끝난 촬영 회차입니다.');
      if(!allowStopping && active.hookFailure)throw active.hookFailure;
      try {return await operation();}
      catch(error){if(!allowStopping)active.hookFailure ??= error;throw error;}
    });
    // 조회와 버전 PUT을 한 묶음으로 처리한다. 실패 뒤에도 중단 기록은 정리할 수 있다.
    active.queue=pending.catch(()=>{});
    return pending;
  }
  function matchingRound(active,next) {
    const original=active.original;
    if(identityKeys.some(key=>next[key]!==original[key])
      || next.destination.lon!==original.destination.lon || next.destination.lat!==original.destination.lat
      || JSON.stringify([...next.camera_ids].sort())!==JSON.stringify([...original.camera_ids].sort())
      || roadIdentity(next)!==roadIdentity(original)
      || next.version<active.resource.version)throw problem('invalid_response','촬영 회차의 대상·조건 또는 버전이 달라졌습니다.');
    if(active.claimed && !['cancelled','expired'].includes(next.status)) {
      const targets=new Map(active.planned.map(item=>[itemKey(item),item]));
      if(next.items.length!==targets.size || next.items.some(item=>{
        const fixed=targets.get(itemKey(item));
        return !fixed || fixed.client_run_id!==item.client_run_id || fixed.road_segment_id!==item.road_segment_id;
      }))throw problem('invalid_response','수령한 촬영 방향과 서버 기록이 다릅니다.');
    }
    return next;
  }
  async function refresh(s,active,{allowStopping=false}={}) {
    ensure(s,{allowStopping});
    const next=matchingRound(active,await s.client.get(active.original.capture_request_id));
    if(!current(s))throw problem('stopped','촬영 연결이 종료됐습니다.');
    active.resource=next;
    if(terminal.has(next.status) || Date.parse(next.expires_at)<=now()) {
      active.ended=true;
      active.endStatus=Date.parse(next.expires_at)<=now() && !terminal.has(next.status)?'expired':next.status;
      throw problem('request_ended','GIS에서 취소했거나 처리 기한이 끝난 촬영 회차입니다.');
    }
    if(active.claimed && next.status!=='running')throw problem('invalid_response','수령한 촬영 회차가 실행 중 상태가 아닙니다.');
    ensure(s,{allowStopping});
    return next;
  }
  function localItems(active,value) {
    if(value?.capture_request_id!==active.original.capture_request_id || value.context_id!==active.original.context_id
      || value.scenario_id!==active.original.scenario_id)throw problem('invalid_execution','촬영 실행기의 회차 정보가 다릅니다.');
    const items=captureReportItems(value.items,{roundTimings:true});
    if(new Set(items.map(item=>item.camera_id)).size!==active.original.camera_ids.length
      || active.original.camera_ids.some(id=>!items.some(item=>item.camera_id===id)))throw problem('invalid_execution','요청한 CCTV의 촬영 방향이 빠졌습니다.');
    const roadIds=requestedRoadIds(active.original);
    if(roadIds!==null && items.some(item=>item.road_segment_id!==null && !roadIds.includes(item.road_segment_id))) {
      throw problem('invalid_execution','요청하지 않은 도로의 촬영 방향이 포함됐습니다.');
    }
    if(active.planned) {
      const targets=new Map(active.planned.map(item=>[itemKey(item),item]));
      if(items.length!==targets.size || items.some(item=>{
        const fixed=targets.get(itemKey(item));
        return !fixed || fixed.client_run_id!==item.client_run_id || fixed.road_segment_id!==item.road_segment_id;
      }))throw problem('invalid_execution','촬영 중 대상 방향·도로·실행 번호가 바뀌었습니다.');
    }
    // 다른 방향의 동시 콜백에 남은 과거 pending 값으로 사진·완료 결과를 되돌리지 않는다.
    active.local=mergeItems(active.local ?? [],items);
    return active.local;
  }
  async function report(s,active,status,items,{claim=false,allowStopping=false}={}) {
    ensure(s,{allowStopping});
    if(!claim && active.resource.status===status && sameItems(active.resource.items,items))return;
    const body={expected_version:active.resource.version,executor_tab_id:s.settings.executorTabId,status,items};
    try {
      const result=matchingRound(active,await s.client.update(active.original.capture_request_id,body,{idempotencyKey:key()}));
      active.resource=result;
      if(claim)active.claimed=true;
      if(terminal.has(result.status))active.finished=true;
      if(!current(s))return;
      publish({capture_request_id:result.capture_request_id,items:clone(result.items)});
    } catch(error) {
      if(error?.http_status===409) {
        try {
          const latest=matchingRound(active,await s.client.get(active.original.capture_request_id));
          active.resource=latest;
          if(terminal.has(latest.status)){active.ended=true;active.endStatus=latest.status;}
        } catch { /* 선점 실패를 새 실행이나 임의 성공으로 바꾸지 않는다. */ }
      }
      throw error;
    }
  }
  function failedPending(items,code,message) {
    return items.map(item=>item.analysis_status==='pending'?{...item,analysis_status:'failed',
      analysis_photo_id:null,analysis_result_id:null,reason_code:code,reason_message:message}:item);
  }
  async function interruptRound(s,active,code,message) {
    if(!active.claimed || active.ended || !current(s))return;
    // 다른 주체의 요청을 cancelled로 바꾸지 않는다. 끝나지 않은 방향만 실패로 보고한다.
    await sequence(s,active,async()=>{
      await refresh(s,active,{allowStopping:true});
      const source=mergeItems(active.resource.items,active.local ?? active.resource.items);
      const items=failedPending(source,code,message);
      await report(s,active,captureAnalysisOutcome(items),items,{allowStopping:true});
    },{allowStopping:true});
  }
  function resultOf(active) {
    return {capture_request_id:active.original.capture_request_id,status:active.endStatus ?? active.resource.status,
      items:clone(active.resource.items)};
  }
  async function runRound(s,request) {
    const active={original:clone(request),resource:clone(request),planned:null,local:null,claimed:false,ended:false,queue:Promise.resolve()};
    s.round=active;
    publish({status:'running',message:'GIS 요청의 촬영 방향을 확인하고 있습니다.',capture_request_id:request.capture_request_id,items:[]});
    let failure=null;
    const guarded=callback=>async(...args)=>{
      try {
        ensure(s);
        if(active.ended || active.finished || s.round!==active)throw problem('request_ended','이미 끝난 촬영 회차입니다.');
        if(active.hookFailure)throw active.hookFailure;
        return await callback(...args);
      } catch(error){active.hookFailure ??= error;throw error;}
    };
    try {
      const settings={...s.settings,configId:request.config_id,vehicleProfileId:request.vehicle_profile_id,analyze:true};
      delete settings.executorTabId;delete settings.scenarioId;
      const result=await executor.start(request,settings,{
        beforeStart:guarded(async value=>{
          ensure(s);active.planned=clone(localItems(active,value));
          if(active.planned.some(item=>item.photo_id!==null || item.job_id!==null || !['pending','failed'].includes(item.analysis_status))) {
            throw problem('invalid_execution','수령 전에는 촬영 전 방향과 실패 사유만 보고할 수 있습니다.');
          }
          await sequence(s,active,()=>report(s,active,'running',active.planned,{claim:true}));
          ensure(s);
          publish({message:'GIS 요청을 받아 촬영·등록·분석 중입니다.'});
        }),
        beforeStep:guarded(async(stage,value)=>{
          ensure(s);localItems(active,value);
          await sequence(s,active,()=>refresh(s,active));
          ensure(s);
        }),
        onProgress:guarded(async value=>{
          ensure(s);localItems(active,value);
          await sequence(s,active,async()=>{
            await refresh(s,active);
            await report(s,active,'running',active.local);
          });
          ensure(s);
        }),
      });
      ensure(s);
      if(result.hook_error)throw active.hookFailure ?? problem(result.hook_error.code || 'execution_paused','서버 상태 확인·보고가 실패해 촬영을 중단했습니다.');
      if(!active.claimed)throw problem('not_claimed','서버의 촬영 회차를 수령하지 못했습니다.');
      localItems(active,result);
      await sequence(s,active,async()=>{
        if(active.local.some(item=>item.analysis_status==='pending'))throw problem('execution_incomplete','분석이 끝나지 않은 방향이 있어 촬영을 중단했습니다.');
        await refresh(s,active);
        await report(s,active,captureAnalysisOutcome(active.local),active.local);
      });
    } catch(error) {
      failure=error;
      try {localItems(active,executor.snapshot());} catch { /* 잘못된 실행기 결과를 서버에 보고하지 않는다. */ }
      try {executor.stop();} catch { /* 서버 취소로 간주하지 않는다. */ }
      if(![401,403].includes(error?.http_status)) {
        try {await interruptRound(s,active,s.stopping?'EXECUTOR_STOPPED':'EXECUTION_INTERRUPTED',
          s.stopping?'3D의 요청 수신을 중지했습니다.':'촬영·등록·분석 또는 진행 보고가 중단됐습니다.');}
        catch(reportError) {if(!active.ended)failure=reportError;}
      }
    } finally {
      if(current(s)) {
        publish({last_result:resultOf(active)});
        s.round=null;
      }
    }
    if(failure && !s.stopping && !active.ended && !(failure.http_status===409 && !active.claimed))throw failure;
  }
  function later(s) {
    if(!current(s) || s.stopping)return;
    clearTimer(s);
    s.timer=schedule(()=>{s.timer=null;void check();},pollMs);
  }
  async function poll(s) {
    if(!current(s) || s.stopping)return;
    try {
      const context=contextMatches(s);
      if(!context.ready) {
        publish({status:'waiting',message:'장면 편집·촬영이 끝나면 GIS 요청을 받습니다.'});return;
      }
      let cursor=null,selected=null,mismatch=false;
      const cursors=new Set(),ids=new Set();
      for(let pages=0;pages<100;pages++) {
        const page=await s.client.list({executorTabId:s.settings.executorTabId,status:'pending',cursor});
        ensure(s);
        for(const item of page.items) {
          if(ids.has(item.capture_request_id))throw problem('invalid_response','촬영 요청 목록에 같은 회차가 반복됐습니다.');
          ids.add(item.capture_request_id);
          if(item.executor_tab_id!==s.settings.executorTabId || item.status!=='pending')throw problem('invalid_response','다른 탭의 촬영 요청이 반환됐습니다.');
          if(item.scenario_id!==s.settings.scenarioId){mismatch=true;continue;}
          if(Date.parse(item.expires_at)<=now())continue;
          selected=item;break;
        }
        if(selected || page.next_cursor===null)break;
        if(cursors.has(page.next_cursor) || pages===99)throw problem('invalid_response','촬영 요청 목록의 다음 페이지를 확인할 수 없습니다.');
        cursors.add(page.next_cursor);cursor=page.next_cursor;
      }
      if(selected) {
        if(!contextMatches(s).ready)return;
        await runRound(s,selected);
      }
      if(current(s) && !s.stopping)publish({status:'waiting',capture_request_id:null,items:[],
        message:mismatch?'GIS의 시나리오 ID와 현재 3D 시나리오가 달라 요청을 받지 않았습니다.':'GIS 촬영 요청을 기다리고 있습니다.'});
    } catch(error) {
      if(current(s) && !s.stopping) {
        s.stopping=true;
        publish({active:false,status:'error',message:error instanceof CaptureRequestError?error.message:'GIS 촬영 요청 연결에 실패했습니다.'});
      }
    } finally {
      if(current(s) && s.stopping){s.closed=true;s.client.dispose?.();s.settings.token='';}
      else later(s);
    }
  }
  function check() {
    const s=session;
    if(!s || !current(s) || s.stopping)return Promise.resolve(snapshot());
    if(s.inFlight)return s.inFlight;
    clearTimer(s);
    s.inFlight=poll(s).finally(()=>{s.inFlight=null;});
    return s.inFlight.then(snapshot);
  }
  function start(settings) {
    if(disposed)throw new Error('GIS 촬영 요청 연결이 종료됐습니다.');
    if(session && !session.closed)throw new Error('현재 요청 연결을 중지한 뒤 다시 연결해 주세요.');
    if(!settings || ![settings.executorTabId,settings.scenarioId,settings.privacyReviewRef].every(text)) {
      throw new Error('촬영 탭·시나리오 ID와 사전에 정한 기대 결과·근거를 입력해 주세요.');
    }
    captureExpectation(settings);
    const copied=clone(settings),client=createClient({apiBase:copied.apiBase,token:copied.token});
    session={settings:copied,client,timer:null,inFlight:null,round:null,closed:false,stopping:false};
    publish({active:true,status:'waiting',message:'GIS 촬영 요청을 확인하고 있습니다.',scenario_id:copied.scenarioId,capture_request_id:null,items:[],last_result:null});
    return check();
  }
  async function stop() {
    const s=session;
    if(!s || s.closed)return snapshot();
    s.stopping=true;clearTimer(s);
    publish({status:'stopping',message:'새 촬영을 중단하고 진행 기록을 정리하고 있습니다.'});
    if(s.round)try {executor.stop();} catch { /* 후속 촬영은 hooks에서도 막는다. */ }
    else s.client.dispose?.();
    await s.inFlight;
    if(session===s) {
      s.closed=true;s.client.dispose?.();s.settings.token='';
      publish({active:false,status:'stopped',message:'GIS 촬영 요청 연결을 중지했습니다.'});
    }
    return snapshot();
  }
  return {start,stop,check,snapshot,
    dispose() {
      if(disposed)return;
      const s=session;disposed=true;
      if(s){clearTimer(s);s.stopping=true;s.closed=true;s.client.dispose?.();s.settings.token='';}
      try {executor.stop();} catch { /* 페이지 종료는 이미 접수한 서버 작업을 취소하지 않는다. */ }
      state={...state,active:false,status:'stopped',message:'GIS 촬영 요청 연결 종료'};
    },
  };
}
