import test from 'node:test';
import assert from 'node:assert/strict';
import { createCaptureRequestWorker } from './capture-request-worker.js';
import { CaptureRequestError, captureReportItems } from '../cctv/capture-request-client.js';

const ID=`capture-request-${'a'.repeat(32)}`, CAMERA=`CCTV-${'b'.repeat(32)}`;
const uuid=n=>`${String(n).padStart(8,'0')}-1111-4111-8111-111111111111`;
const now=()=>Date.parse('2026-10-30T00:00:01Z');
const request=()=>({capture_request_id:ID,context_id:uuid(1),executor_tab_id:'tab-demo-1',scenario_id:'scenario-1',
  destination:{lon:126.9,lat:35.1},radius_m:150,camera_ids:[CAMERA],vehicle_profile_id:'vehicle-from-gis',config_id:'config-from-gis',
  status:'pending',version:1,status_path:`/api/v1/capture-requests/${ID}`,items:[],
  created_at:'2026-10-30T00:00:00Z',updated_at:'2026-10-30T00:00:00Z',expires_at:'2026-10-30T00:02:00Z'});
const item=i=>({camera_id:CAMERA,direction_id:`site-1:road-${i}:north`,road_segment_id:`road-${i}`,client_run_id:uuid(i+10),
  analysis_status:'pending',photo_id:null,captured_at:null,scene_version:null,analysis_photo_id:null,job_id:null,
  analysis_result_id:null,reason_code:null,reason_message:null,status:'pending'});
const settings=()=>({apiBase:'https://firelane.example',token:'private-test-token',executorTabId:'tab-demo-1',scenarioId:'scenario-1',
  privacyReviewRef:'simulation-test',expectedOutcome:'normal',expectedBasis:'사전에 고정한 시험 조건',expectedFreeWidthM:null,
  configId:'must-not-use',vehicleProfileId:'must-not-use',sceneVersion:'scene-1'});
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('자동 운영의 미설정 조건도 기존 수령·분석·완료 보고를 거친다',async()=>{
  const f=fixture();
  await f.worker.start({...settings(),expectationMode:'unassessed',expectedOutcome:null,expectedBasis:null});
  const config=f.calls.find(call=>call.method==='execute').config;
  assert.equal(config.expectationMode,'unassessed');assert.equal(config.expectedOutcome,null);
  assert.equal(config.expectedBasis,null);assert.equal(config.analyze,true);
  assert.equal(f.server().status,'completed');f.worker.dispose();
  const invalid=fixture();
  assert.throws(()=>invalid.worker.start({...settings(),expectationMode:'unassessed'}));
  assert.equal(invalid.calls.length,0);invalid.worker.dispose();
});

function fixture({server=request(),onList,onGet,onUpdate,onCapture,runSteps,plannedItems,failAnalysis=false,unavailable=false}={}) {
  const calls=[],changes=[],timers=new Map();let timerId=0,keyId=100,gets=0,stopCount=0,disposed=0,started=0;
  let context={scenarioId:'scenario-1',ready:true},state=null,halted=false;
  const client={
    async list(options){calls.push({method:'list',options});return onList?onList(options,server):{items:server.status==='pending'?[structuredClone(server)]:[],next_cursor:null};},
    async get(id){calls.push({method:'get',id});gets++;if(onGet)await onGet(server,gets);return structuredClone(server);},
    async update(id,body,options){
      calls.push({method:'update',id,body:structuredClone(body),options});
      if(onUpdate)await onUpdate(server,body,calls.filter(call=>call.method==='update').length);
      if(body.expected_version!==server.version)throw new CaptureRequestError('version_conflict','changed',409);
      server={...server,version:server.version+1,status:body.status,items:captureReportItems(body.items),expires_at:'2026-10-30T00:10:00Z'};
      return structuredClone(server);
    },
    dispose(){disposed++;},
  };
  const executor={
    async start(round,config,hooks){
      started++;calls.push({method:'execute',config:structuredClone(config)});halted=false;
      state={capture_request_id:round.capture_request_id,context_id:round.context_id,scenario_id:round.scenario_id,status:'running',
        items:structuredClone(plannedItems ?? [item(1),item(2)])};
      if(unavailable)state.items[1]={...state.items[1],analysis_status:'failed',status:'unavailable',reason_code:'CAMERA_UNAVAILABLE',reason_message:'촬영 불가'};
      try {
        await hooks.beforeStart(structuredClone(state));
        if(runSteps)await runSteps(state,hooks);
        else for(const [index,value] of state.items.entries()) {
          if(value.analysis_status==='failed')continue;
          await hooks.beforeStep('capture',structuredClone(state));
          calls.push({method:'capture',index});if(onCapture)await onCapture(index,server);
          if(halted)break;
          await hooks.beforeStep('photo',structuredClone(state));
          Object.assign(value,{photo_id:`photo-${index}`,captured_at:'2026-10-30T00:00:01.000Z',scene_version:'scene-1'});
          calls.push({method:'photo',index});await hooks.onProgress(structuredClone(state));
          await hooks.beforeStep('analysis',structuredClone(state));calls.push({method:'analysis',index});
          if(failAnalysis && index===1)Object.assign(value,{analysis_status:'failed',reason_code:'SEGMENTATION_UNAVAILABLE',reason_message:'도로를 찾지 못했습니다.',job_id:`job-${index}`});
          else Object.assign(value,{analysis_status:'succeeded',job_id:`job-${index}`,analysis_photo_id:value.photo_id,analysis_result_id:`result-${index}`});
          await hooks.onProgress(structuredClone(state));
        }
        state.status='completed';
      } catch(error){state.status='paused';state.hook_error={code:error.code || 'HOOK_FAILED',http_status:error.http_status ?? null};}
      return structuredClone(state);
    },
    stop(){stopCount++;halted=true;},snapshot(){return structuredClone(state);},
  };
  const worker=createCaptureRequestWorker({executor,getContext:()=>context,onChange:value=>changes.push(value),createClient:()=>client,
    now,uuid:()=>uuid(keyId++),schedule:callback=>{const id=++timerId;timers.set(id,callback);return id;},cancel:id=>timers.delete(id)});
  return {worker,calls,changes,timers,server:()=>server,context:value=>{context=value;},
    stopCount:()=>stopCount,started:()=>started,disposed:()=>disposed};
}

test('수령 PUT 뒤 각 방향 사진 보고→분석→완료 보고하며 GIS의 차량·설정을 사용한다',async()=>{
  const f=fixture();await f.worker.start(settings());
  assert.equal(f.server().status,'completed');assert.equal(f.server().items.length,2);
  const updates=f.calls.filter(call=>call.method==='update');
  assert.equal(updates[0].body.status,'running');assert.ok(updates[0].body.items.every(item=>item.analysis_status==='pending'));
  assert.equal(f.calls.findIndex(call=>call.method==='capture')>f.calls.findIndex(call=>call.method==='update'),true);
  const firstPhotoReport=f.calls.findIndex(call=>call.method==='update' && call.body.items[0].photo_id==='photo-0');
  assert.ok(firstPhotoReport<f.calls.findIndex(call=>call.method==='analysis'));
  assert.equal(updates.at(-1).body.status,'completed');
  assert.ok(updates.every(call=>!Object.hasOwn(call.body.items[0],'status')));
  const config=f.calls.find(call=>call.method==='execute').config;
  assert.equal(config.configId,'config-from-gis');assert.equal(config.vehicleProfileId,'vehicle-from-gis');assert.equal(config.analyze,true);
  assert.equal(f.worker.snapshot().active,true);assert.equal(f.worker.snapshot().status,'waiting');
  assert.equal(f.worker.snapshot().last_result.status,'completed');
  assert.equal(JSON.stringify(f.changes).includes('private-test-token'),false);
  f.worker.dispose();
});

test('진행 경과와 성공·재사용·실패의 최종 시간을 보내고 완료 항목의 누락 시간만 보강한다',async()=>{
  const f=fixture({plannedItems:[item(1),item(2),item(3)],runSteps:async(state,hooks)=>{
    state.items.forEach(registered);
    Object.assign(state.items[0],{capture_ms:5.2,registration_ms:110.4,analysis_ms:2.2});
    await hooks.onProgress(structuredClone(state));
    succeeded(state.items[0]);state.items[0].analysis_ms=null;
    Object.assign(state.items[1],{analysis_status:'reused',job_id:'prior-job',analysis_photo_id:'prior-photo',
      analysis_result_id:'prior-result',capture_ms:6.3,registration_ms:9.7,analysis_ms:4.8});
    Object.assign(state.items[2],{analysis_status:'failed',reason_code:'width_unavailable',reason_message:'미산출',
      capture_ms:7.4,registration_ms:8.1,analysis_ms:15.6});
    await hooks.onProgress(structuredClone(state));
    const wrong=structuredClone(state);wrong.items[0].analysis_result_id='other-result';wrong.items[0].analysis_ms=999;
    await hooks.onProgress(wrong);
    Object.assign(state.items[0],{capture_ms:99,analysis_ms:11.8});
  }});
  await f.worker.start(settings());
  const reports=f.calls.filter(call=>call.method==='update');
  assert.ok(reports[0].body.items.every(value=>value.capture_ms===null && value.registration_ms===null && value.analysis_ms===null));
  assert.ok(reports.some(call=>call.body.status==='running' && call.body.items[0].analysis_ms===2));
  assert.equal(reports.at(-1).body.status,'partial');
  assert.deepEqual(reports.at(-1).body.items.map(value=>[value.capture_ms,value.registration_ms,value.analysis_ms]),
    [[5,110,12],[6,10,5],[7,8,16]]);
  assert.equal(f.server().items[1].analysis_photo_id,'prior-photo');f.worker.dispose();
});

test('멱등 응답의 JSONB 키 순서가 달라도 같은 도착지로 수령·촬영을 계속한다',async()=>{
  const f=fixture({onUpdate:server=>{server.destination={lat:server.destination.lat,lon:server.destination.lon};}});
  await f.worker.start(settings());
  assert.equal(f.server().status,'completed');assert.equal(f.calls.filter(call=>call.method==='capture').length,2);
  assert.equal(f.worker.snapshot().last_result.status,'completed');f.worker.dispose();
});

test('도착지 숫자가 바뀐 수령 응답은 키 순서 변경과 달리 거부한다',async()=>{
  const f=fixture({onUpdate:server=>{server.destination={lat:server.destination.lat,lon:127.1};}});
  await f.worker.start(settings());
  assert.equal(f.worker.snapshot().status,'error');assert.equal(f.calls.some(call=>call.method==='capture'),false);
  f.worker.dispose();
});

test('요청 도로의 순서만 바뀐 응답은 같은 촬영 대상으로 받아들인다',async()=>{
  const source={...request(),road_segment_ids:['road-2','road-1']};
  const f=fixture({server:source,onUpdate:server=>{server.road_segment_ids=[...server.road_segment_ids].reverse();}});
  await f.worker.start(settings());
  assert.equal(f.server().status,'completed');assert.equal(f.calls.filter(call=>call.method==='capture').length,2);
  f.worker.dispose();
});

test('기존 회차의 요청 도로 생략과 null 표기는 같은 전체 방향 요청이다',async()=>{
  for(const initial of [request(),{...request(),road_segment_ids:null}]) {
    const f=fixture({server:initial,onUpdate:server=>{
      if(Object.hasOwn(server,'road_segment_ids'))delete server.road_segment_ids;
      else server.road_segment_ids=null;
    }});
    await f.worker.start(settings());
    assert.equal(f.server().status,'completed');assert.equal(f.calls.filter(call=>call.method==='capture').length,2);
    f.worker.dispose();
  }
});

test('수령 응답에서 요청 도로가 바뀌면 첫 촬영과 추가 보고를 하지 않는다',async()=>{
  for(const roadIds of [null,[],['road-1'],['road-1','road-2','road-3']]) {
    const f=fixture({server:{...request(),road_segment_ids:['road-1','road-2']},
      onUpdate:server=>{server.road_segment_ids=roadIds;}});
    await f.worker.start(settings());
    assert.equal(f.worker.snapshot().status,'error');
    assert.equal(f.calls.some(call=>['capture','photo','analysis'].includes(call.method)),false);
    assert.equal(f.calls.filter(call=>call.method==='update').length,1);
    f.worker.dispose();
  }
});

test('수령 이후 촬영 직전 요청 도로가 바뀌면 이미지를 만들지 않고 중지한다',async()=>{
  const f=fixture({server:{...request(),road_segment_ids:['road-1','road-2']},
    onGet:server=>{server.road_segment_ids=['road-2'];}});
  await f.worker.start(settings());
  assert.equal(f.worker.snapshot().status,'error');
  assert.equal(f.calls.some(call=>['capture','photo','analysis'].includes(call.method)),false);
  assert.equal(f.calls.filter(call=>call.method==='update').length,1);
  f.worker.dispose();
});

test('방향 사이에 요청 도로가 바뀌면 다음 촬영과 변경된 회차의 덮어쓰기를 막는다',async()=>{
  let changed=false;
  const f=fixture({server:{...request(),road_segment_ids:['road-1','road-2']},
    onGet:server=>{
      if(server.items[0]?.analysis_status==='succeeded'){server.road_segment_ids=['road-1'];changed=true;}
    },onUpdate:()=>{assert.equal(changed,false,'변경된 요청에 진행 보고를 덮어쓰지 않는다');}});
  await f.worker.start(settings());
  assert.equal(changed,true);assert.equal(f.worker.snapshot().status,'error');
  assert.equal(f.calls.filter(call=>call.method==='capture').length,1);
  assert.equal(f.calls.filter(call=>call.method==='photo').length,1);
  assert.equal(f.calls.filter(call=>call.method==='analysis').length,1);
  f.worker.dispose();
});

test('요청하지 않은 도로를 계획한 실행기는 수령 PUT과 촬영 전에 거부한다',async()=>{
  const f=fixture({server:{...request(),road_segment_ids:['road-1']}});
  await f.worker.start(settings());
  assert.equal(f.worker.snapshot().status,'error');
  assert.equal(f.calls.some(call=>['update','capture','photo','analysis'].includes(call.method)),false);
  f.worker.dispose();
});

test('요청 도로를 찍을 방향이 없는 CCTV의 null 실패 항목은 그대로 보고한다',async()=>{
  const missing={...item(1),direction_id:null,road_segment_id:null,analysis_status:'failed',status:'unavailable',
    reason_code:'no_requested_road',reason_message:'요청한 도로를 촬영하는 방향이 없습니다.'};
  const f=fixture({server:{...request(),road_segment_ids:['road-3']},plannedItems:[missing]});
  await f.worker.start(settings());
  assert.equal(f.server().status,'failed');assert.equal(f.server().items[0].reason_code,'no_requested_road');
  assert.equal(f.calls.some(call=>['capture','photo','analysis'].includes(call.method)),false);
  assert.equal(f.worker.snapshot().status,'waiting');f.worker.dispose();
});

test('분석 실패가 섞이면 partial이며 등록만 된 사진을 completed로 보고하지 않는다',async()=>{
  const f=fixture({failAnalysis:true});await f.worker.start(settings());
  assert.equal(f.server().status,'partial');assert.equal(f.server().items[1].analysis_status,'failed');
  assert.equal(f.server().items[1].job_id,'job-1');f.worker.dispose();
});

test('미지원 방향도 수령 때 고정하고 실패 사유를 마지막 보고에 보존한다',async()=>{
  const f=fixture({unavailable:true});await f.worker.start(settings());
  assert.equal(f.server().status,'partial');assert.equal(f.calls.filter(call=>call.method==='capture').length,1);
  assert.equal(f.server().items[1].reason_code,'CAMERA_UNAVAILABLE');f.worker.dispose();
});

test('다른 시나리오 요청은 수령하거나 촬영하지 않는다',async()=>{
  const f=fixture({server:{...request(),scenario_id:'other'}});await f.worker.start(settings());
  assert.equal(f.started(),0);assert.equal(f.server().status,'pending');assert.match(f.worker.snapshot().message,/시나리오 ID/);f.worker.dispose();
});

test('편집 중이면 기다리며 준비된 다음 조회에서 시작한다',async()=>{
  const f=fixture();f.context({scenarioId:'scenario-1',ready:false});await f.worker.start(settings());
  assert.equal(f.started(),0);assert.equal(f.calls.length,0);
  f.context({scenarioId:'scenario-1',ready:true});await f.worker.check();assert.equal(f.server().status,'completed');f.worker.dispose();
});

test('실행기 장면 잠금으로 ready가 false가 되어도 자신의 회차를 중단하지 않는다',async()=>{
  let f;f=fixture({onCapture:()=>f.context({scenarioId:'scenario-1',ready:false})});await f.worker.start(settings());
  assert.equal(f.server().status,'completed');f.worker.dispose();
});

test('선점에서 409가 나면 촬영 없이 기다리고 다른 실행의 완료를 덮지 않는다',async()=>{
  const f=fixture({onUpdate:(server,_body,n)=>{if(n===1){server.status='running';server.version++;throw new CaptureRequestError('version_conflict','claimed',409);}}});
  await f.worker.start(settings());
  assert.equal(f.calls.some(call=>call.method==='capture'),false);assert.equal(f.calls.filter(call=>call.method==='update').length,1);
  assert.equal(f.worker.snapshot().status,'waiting');assert.equal(f.worker.snapshot().active,true);f.worker.dispose();
});

for(const endStatus of ['cancelled','expired'])test(`서버 ${endStatus} 확인 뒤 후속 촬영·등록·보고를 하지 않는다`,async()=>{
  const f=fixture({onGet:(server,n)=>{if(n===2){server.status=endStatus;server.version++;}}});
  await f.worker.start(settings());
  assert.equal(f.calls.filter(call=>call.method==='capture').length,1);
  assert.equal(f.calls.some(call=>call.method==='photo'),false);
  assert.equal(f.calls.filter(call=>call.method==='update').length,1);
  assert.equal(f.worker.snapshot().last_result.status,endStatus);f.worker.dispose();
});

test('연결 해제는 GIS 취소 권한을 사용하지 않고 남은 방향을 failed로 보고한다',async()=>{
  const gate=deferred(),f=fixture({onCapture:()=>gate.promise});const running=f.worker.start(settings());
  while(!f.calls.some(call=>call.method==='capture'))await tick();
  const stopping=f.worker.stop();assert.equal(f.worker.snapshot().status,'stopping');gate.resolve();
  await Promise.all([running,stopping]);
  assert.equal(f.server().status,'failed');assert.ok(f.server().items.every(item=>item.reason_code==='EXECUTOR_STOPPED'));
  assert.equal(f.calls.some(call=>call.method==='photo'),false);assert.equal(f.worker.snapshot().active,false);
  assert.equal(f.timers.size,0);f.worker.dispose();
});

test('수령 응답 대기 중 해제해도 뒤늦게 확보된 회차를 촬영하지 않는다',async()=>{
  const gate=deferred(),f=fixture({onUpdate:async(_server,_body,n)=>{if(n===1)await gate.promise;}});
  const running=f.worker.start(settings());while(!f.calls.some(call=>call.method==='update'))await tick();
  const stopping=f.worker.stop();gate.resolve();await Promise.all([running,stopping]);
  assert.equal(f.calls.some(call=>call.method==='capture'),false);assert.equal(f.server().status,'failed');f.worker.dispose();
});

test('목록 여러 페이지에서 같은 시나리오만 선택하고 중복 체크는 동시에 실행하지 않는다',async()=>{
  const f=fixture({onList:options=>options.cursor===null?{items:[{...request(),capture_request_id:`capture-request-${'c'.repeat(32)}`,scenario_id:'other'}],next_cursor:'next'}:
    {items:[request()],next_cursor:null}});
  const started=f.worker.start(settings());await Promise.all([started,f.worker.check(),f.worker.check()]);
  assert.equal(f.started(),1);assert.equal(f.calls.filter(call=>call.method==='list').length,2);f.worker.dispose();
});

test('반복 페이지 커서는 오류로 중지한다',async()=>{
  const f=fixture({onList:()=>({items:[],next_cursor:'loop'})});await f.worker.start(settings());
  assert.equal(f.worker.snapshot().status,'error');assert.equal(f.worker.snapshot().active,false);assert.equal(f.started(),0);f.worker.dispose();
});

for(const status of [401,403])test(`수령 HTTP ${status} 뒤 토큰을 로그에 남기거나 반복 요청하지 않는다`,async()=>{
  const f=fixture({onUpdate:()=>{throw new CaptureRequestError('http_error','권한을 확인해 주세요.',status);}});
  await f.worker.start(settings());assert.equal(f.worker.snapshot().status,'error');assert.equal(f.worker.snapshot().active,false);
  assert.equal(f.calls.filter(call=>call.method==='update').length,1);assert.equal(f.calls.some(call=>call.method==='capture'),false);
  assert.equal(JSON.stringify(f.changes).includes('private-test-token'),false);f.worker.dispose();
});

test('시나리오 변경은 새 촬영을 막고 기존 회차의 미완료 방향을 정리한다',async()=>{
  let f;f=fixture({onCapture:()=>f.context({scenarioId:'different',ready:true})});await f.worker.start(settings());
  assert.equal(f.calls.some(call=>call.method==='photo'),false);assert.equal(f.server().status,'failed');
  assert.equal(f.worker.snapshot().status,'error');f.worker.dispose();
});

test('dispose 뒤 늦게 온 목록으로 실행하지 않는다',async()=>{
  const gate=deferred(),f=fixture({onList:()=>gate.promise});const running=f.worker.start(settings());f.worker.dispose();
  gate.resolve({items:[request()],next_cursor:null});await running;
  assert.equal(f.started(),0);assert.equal(f.worker.snapshot().active,false);assert.equal(f.timers.size,0);
});

const registered=value=>Object.assign(value,{photo_id:`photo-${value.road_segment_id}`,
  captured_at:'2026-10-30T00:00:01.000Z',scene_version:'scene-1'});
const succeeded=value=>Object.assign(value,{analysis_status:'succeeded',job_id:`job-${value.road_segment_id}`,
  analysis_photo_id:value.photo_id,analysis_result_id:`result-${value.road_segment_id}`});

test('동시에 완료된 방향의 조회·PUT을 직렬화하고 낡은 snapshot이 성공을 되돌리지 않는다',async()=>{
  const reached=deferred(),release=deferred();let results;
  const f=fixture({
    onGet:async(_server,n)=>{if(n===2){reached.resolve();await release.promise;}},
    runSteps:async(state,hooks)=>{
      const stale=structuredClone(state);
      state.items.forEach(registered);await hooks.onProgress(structuredClone(state));
      const first=structuredClone(state),second=structuredClone(state);
      succeeded(first.items[0]);succeeded(second.items[1]);
      const a=hooks.onProgress(first);
      await reached.promise;
      const b=hooks.onProgress(second),c=hooks.onProgress(stale),d=hooks.beforeStep('analysis',stale);
      const all=Promise.allSettled([a,b,c,d]);
      await tick();
      assert.equal(f.calls.filter(call=>call.method==='get').length,2);
      release.resolve();results=await all;
      state.items.forEach(succeeded);
    },
  });
  await f.worker.start(settings());
  assert.ok(results.every(result=>result.status==='fulfilled'));
  assert.equal(f.server().status,'completed');
  assert.ok(f.server().items.every(value=>value.analysis_status==='succeeded'));
  const reports=f.calls.filter(call=>call.method==='update');
  assert.deepEqual(reports.map(call=>call.body.expected_version),[1,2,3,4]);
  assert.ok(reports.slice(2).every(call=>call.body.items.every(value=>value.analysis_status==='succeeded')));
  assert.equal(new Set(reports.map(call=>call.options.idempotencyKey)).size,reports.length);
  assert.equal(f.worker.snapshot().last_result.status,'completed');f.worker.dispose();
});

test('완료 보고와 GIS 취소의 409 경합 뒤 대기 중인 콜백·최종 보고를 보내지 않는다',async()=>{
  const reached=deferred(),release=deferred();let results;
  const f=fixture({
    onUpdate:async(_server,_body,n)=>{if(n===3){reached.resolve();await release.promise;}},
    runSteps:async(state,hooks)=>{
      state.items.forEach(registered);await hooks.onProgress(structuredClone(state));
      succeeded(state.items[0]);const a=hooks.onProgress(structuredClone(state));
      await reached.promise;
      succeeded(state.items[1]);const b=hooks.onProgress(structuredClone(state));
      const all=Promise.allSettled([a,b]);
      f.server().status='cancelled';f.server().version++;
      release.resolve();results=await all;
      throw results[0].reason;
    },
  });
  await f.worker.start(settings());
  assert.ok(results.every(result=>result.status==='rejected'));
  assert.equal(f.server().status,'cancelled');
  assert.equal(f.calls.filter(call=>call.method==='update').length,3);
  assert.equal(f.calls.filter(call=>call.method==='get').length,3);
  assert.equal(f.worker.snapshot().last_result.status,'cancelled');assert.ok(f.stopCount()>0);
  assert.equal(f.changes.some(change=>change.last_result?.status==='completed'),false);f.worker.dispose();
});

test('직렬 조회를 기다리는 동안 중지하면 새 진행 보고 없이 성공과 남은 실패를 정리한다',async()=>{
  const reached=deferred(),queued=deferred(),release=deferred();let results;
  const f=fixture({
    onGet:async(_server,n)=>{if(n===2){reached.resolve();await release.promise;}},
    runSteps:async(state,hooks)=>{
      state.items.forEach(registered);await hooks.onProgress(structuredClone(state));
      const stale=structuredClone(state);
      succeeded(state.items[0]);const a=hooks.onProgress(structuredClone(state));
      await reached.promise;
      const b=hooks.onProgress(stale),all=Promise.allSettled([a,b]);queued.resolve();
      results=await all;throw results[0].reason;
    },
  });
  const running=f.worker.start(settings());await queued.promise;
  const stopping=f.worker.stop();release.resolve();await Promise.all([running,stopping]);
  assert.ok(results.every(result=>result.status==='rejected'));
  assert.deepEqual(f.calls.filter(call=>call.method==='update').map(call=>call.body.status),['running','running','partial']);
  assert.equal(f.server().items[0].analysis_status,'succeeded');
  assert.equal(f.server().items[1].reason_code,'EXECUTOR_STOPPED');
  assert.equal(f.worker.snapshot().active,false);assert.equal(f.timers.size,0);f.worker.dispose();
});


test('성공한 요청 방향과 건너뛴 CCTV가 섞여도 completed를 보고하고 항목을 보존한다',async()=>{
  const skip={...item(2),camera_id:`CCTV-${'c'.repeat(32)}`,direction_id:null,road_segment_id:null,analysis_status:'failed',status:'unavailable',
    reason_code:'no_requested_road',reason_message:'요청한 도로를 찍는 방향이 없습니다.'};
  const f=fixture({server:{...request(),camera_ids:[CAMERA,skip.camera_id]},plannedItems:[item(1),skip]});
  await f.worker.start(settings());
  assert.equal(f.server().status,'completed');assert.equal(f.server().items.length,2);
  assert.equal(f.server().items[1].reason_code,'no_requested_road');assert.equal(f.server().items[1].direction_id,null);
  assert.equal(f.calls.filter(call=>call.method==='capture').length,1);
  assert.equal(f.worker.snapshot().last_result.status,'completed');f.worker.dispose();
});

test('건너뜀이 있어도 실제 실패·남은 pending은 성공으로 보고하지 않는다',async()=>{
  const skip={...item(3),camera_id:`CCTV-${'c'.repeat(32)}`,direction_id:null,road_segment_id:null,analysis_status:'failed',status:'unavailable',
    reason_code:'no_requested_road',reason_message:'요청한 도로를 찍는 방향이 없습니다.'};
  const f=fixture({server:{...request(),camera_ids:[CAMERA,skip.camera_id]},plannedItems:[item(1),item(2),skip],failAnalysis:true});
  await f.worker.start(settings());
  assert.equal(f.server().status,'partial');assert.equal(f.server().items[1].reason_code,'SEGMENTATION_UNAVAILABLE');f.worker.dispose();
  const pending=fixture({server:{...request(),camera_ids:[CAMERA,skip.camera_id]},plannedItems:[item(1),skip],runSteps:async()=>{}});
  await pending.worker.start(settings());
  assert.equal(pending.server().status,'failed');assert.equal(pending.server().items[0].reason_code,'EXECUTION_INTERRUPTED');
  assert.equal(pending.server().items[1].reason_code,'no_requested_road');pending.worker.dispose();
});


test('재사용한 요청 방향과 건너뜀은 completed이며 원본 분석 계보를 유지한다',async()=>{
  const skip={...item(2),camera_id:`CCTV-${'c'.repeat(32)}`,direction_id:null,road_segment_id:null,analysis_status:'failed',status:'unavailable',
    reason_code:'no_requested_road',reason_message:'요청한 도로를 찍는 방향이 없습니다.'};
  const f=fixture({server:{...request(),camera_ids:[CAMERA,skip.camera_id]},plannedItems:[item(1),skip],runSteps:async(state,hooks)=>{
    await hooks.beforeStep('capture',structuredClone(state));
    Object.assign(state.items[0],{analysis_status:'reused',photo_id:'current-photo',captured_at:'2026-10-30T00:00:01Z',
      scene_version:'scene-1',job_id:'prior-job',analysis_photo_id:'prior-photo',analysis_result_id:'prior-result'});
    await hooks.onProgress(structuredClone(state));
  }});
  await f.worker.start(settings());
  assert.equal(f.server().status,'completed');assert.equal(f.server().items[0].analysis_photo_id,'prior-photo');
  assert.equal(f.server().items[1].reason_code,'no_requested_road');f.worker.dispose();
});

for(const endStatus of ['cancelled','expired'])test(`건너뜀이 있어도 ${endStatus} 회차를 완료 보고로 덮지 않는다`,async()=>{
  const skip={...item(2),camera_id:`CCTV-${'c'.repeat(32)}`,direction_id:null,road_segment_id:null,analysis_status:'failed',status:'unavailable',
    reason_code:'no_requested_road',reason_message:'요청한 도로를 찍는 방향이 없습니다.'};
  const f=fixture({server:{...request(),camera_ids:[CAMERA,skip.camera_id]},plannedItems:[item(1),skip],onGet:(server,n)=>{if(n===2){server.status=endStatus;server.version++;}}});
  await f.worker.start(settings());
  assert.equal(f.server().status,endStatus);assert.equal(f.worker.snapshot().last_result.status,endStatus);
  assert.equal(f.calls.some(call=>call.method==='photo'),false);
  assert.equal(f.calls.filter(call=>call.method==='update').length,1);f.worker.dispose();
});
