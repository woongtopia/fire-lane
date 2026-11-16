import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createCaptureExecutor,readExecutorLocation,readExecutorMessage,isExecutorIdentifier,CAPTURE_EXECUTOR_STATES,
  CAPTURE_EXECUTOR_CHANNEL} from './capture-executor.js';

const url='https://firelane.example/scene3d/integrated/?scenario_id=scenario-test&executor_tab_id=tab-test';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
function network() {
  const peers=new Set(),messages=[];
  class Channel {
    constructor(name){assert.equal(name,CAPTURE_EXECUTOR_CHANNEL);this.listeners=new Set();peers.add(this);}
    addEventListener(_event,listener){this.listeners.add(listener);}
    removeEventListener(_event,listener){this.listeners.delete(listener);}
    postMessage(data){messages.push(structuredClone(data));for(const peer of peers)if(peer!==this)
      queueMicrotask(()=>{if(peers.has(peer))for(const listener of peer.listeners)listener({data:structuredClone(data)});});}
    close(){peers.delete(this);}
  }
  return {Channel,messages,peers};
}
function fixture(t,{net=network(),id='instance-b',loadScenario=async()=>{},noChannel=false}={}) {
  let scenarioId='',executorTabId='',starts=0,stops=0,controller=null;
  const updates=[],loads=[],notices=[],timers=new Map();let sequence=0;
  let executor;
  const connection={getScenarioId:()=>scenarioId,getExecutorTabId:()=>executorTabId,
    update:snapshot=>updates.push(snapshot),
    async startAutomatic(context,prepare){
      scenarioId=context.scenarioId;executorTabId=context.executorTabId;
      controller=new AbortController();await prepare(controller.signal);
      if(controller.signal.aborted)return {active:false,status:'stopped'};
      starts++;const snapshot={active:true,status:'waiting'};executor.update(snapshot);return snapshot;
    },
    async stop(){stops++;controller?.abort(new Error('중지'));const snapshot={active:false,status:'stopped'};
      executor.update(snapshot);return snapshot;},
  };
  executor=createCaptureExecutor({connection,Channel:noChannel?null:net.Channel,uuid:()=>id,
    onStatus:(message,kind)=>notices.push({message,kind}),
    loadScenario:async(id,options)=>{loads.push({id,options});return loadScenario(id,options);},
    schedule:(callback,delay)=>{const key=++sequence;timers.set(key,{callback,delay});return key;},cancel:key=>timers.delete(key)});
  t.after(()=>executor.dispose());
  return {executor,connection,updates,loads,notices,net,timers,get starts(){return starts;},get stops(){return stops;},
    run(delay){for(const [key,value] of [...timers])if(value.delay===delay){timers.delete(key);value.callback();}},
    context(scenario,tab){scenarioId=scenario;executorTabId=tab;executor.contextChanged();}};
}

test('URL은 두 ID 한 개씩만 허용하고 누락·빈값·중복·외부 경로 문자열을 거부한다',()=>{
  assert.deepEqual(readExecutorLocation(url),{scenarioId:'scenario-test',executorTabId:'tab-test'});
  assert.equal(readExecutorLocation('https://firelane.example/scene3d/integrated/'),null);
  for(const query of ['scenario_id=x','scenario_id=&executor_tab_id=t','scenario_id=x&executor_tab_id=',
    'scenario_id=x&scenario_id=y&executor_tab_id=t','scenario_id=x&executor_tab_id=t&executor_tab_id=t',
    'scenario_id=../x&executor_tab_id=t',`scenario_id=${'x'.repeat(129)}&executor_tab_id=t`]) {
    assert.throws(()=>readExecutorLocation(`https://firelane.example/?${query}`));
  }
});

test('상태 메시지의 필드·상수는 공유 JSON 계약과 일치한다',()=>{
  const schema=JSON.parse(readFileSync(new URL('../../src/contracts/capture_executor.schema.json',import.meta.url),'utf8'));
  assert.deepEqual(CAPTURE_EXECUTOR_STATES,schema.oneOf[1].properties.state.enum);
  const pattern=new RegExp(schema.$defs.identifier.pattern);
  for(const value of ['', 'a', 'A_0-tab', 'x'.repeat(128), 'x'.repeat(129), '../tab', 'tab.x', 'tab x']) {
    assert.equal(isExecutorIdentifier(value),pattern.test(value));
  }
  const base={version:1,type:'probe',scenario_id:'scenario-test',executor_tab_id:'tab-test'};
  assert.deepEqual(Object.keys(base),schema.oneOf[0].required);assert.deepEqual(readExecutorMessage(base),base);
  for(const state of CAPTURE_EXECUTOR_STATES) {
    const data={...base,type:'status',instance_id:'instance-b',state};
    assert.deepEqual(Object.keys(data),schema.oneOf[1].required);assert.deepEqual(readExecutorMessage(data),data);
  }
  for(const change of [{version:2},{token:'secret'},{scenario_id:'../x'},{type:'unknown'},
    {type:'status',instance_id:'x',state:'ready'},{type:'status',instance_id:'x',state:'waiting',message:'x'.repeat(1001)}]) {
    assert.equal(readExecutorMessage({...base,...change}),null);
  }
});

test('기본 주소·잘못된 주소·채널 미지원은 수동으로 남고 장면·worker를 호출하지 않는다',async t=>{
  for(const [target,noChannel] of [['https://firelane.example/',false],[url+'&scenario_id=extra',false],[url,true]]) {
    const f=fixture(t,{noChannel});await f.executor.startFromUrl(target);
    assert.equal(f.loads.length,0);assert.equal(f.starts,0);assert.ok(f.updates.at(-1).message);
  }
});

test('경쟁 조회 후 장면 복원이 끝나야 한 번 시작하고 heartbeat·조회 응답·종료를 알린다',async t=>{
  const pending=deferred(),f=fixture(t,{loadScenario:()=>pending.promise});
  const starting=f.executor.startFromUrl(url);await tick();
  assert.equal(f.loads.length,0);assert.ok(f.net.messages.some(item=>item.type==='probe'));
  f.run(300);await tick();assert.equal(f.loads.length,1);assert.equal(f.starts,0);
  pending.resolve();await starting;assert.equal(f.starts,1);
  await f.executor.startFromUrl(url);assert.equal(f.starts,1);
  const count=f.net.messages.length;f.run(2000);assert.equal(f.net.messages.length,count+1);
  const peer=new f.net.Channel(CAPTURE_EXECUTOR_CHANNEL);
  peer.postMessage({version:1,type:'probe',scenario_id:'scenario-test',executor_tab_id:'tab-test'});await tick();
  assert.equal(f.net.messages.at(-1).state,'waiting');
  f.executor.dispose();assert.equal(f.net.messages.at(-1).state,'stopped');assert.equal(f.timers.size,0);peer.close();
});

test('바깥 안내는 준비 이후 실제 상태 전환만 표시하고 반복 조회·heartbeat는 편집 안내를 덮지 않는다',async t=>{
  const f=fixture(t),starting=f.executor.startFromUrl(url);
  assert.match(f.notices.at(-1).message,/서버 시나리오를 준비/);
  f.run(300);await starting;
  assert.match(f.notices.at(-1).message,/GIS 촬영 요청을 기다리고/);
  assert.match(f.notices.at(-1).message,/사전 기대 결과 미설정/);
  const waitingCount=f.notices.length;
  f.executor.update({active:true,status:'waiting',message:'다시 조회했지만 같은 대기 상태'});
  f.run(2000);f.run(2000);
  assert.equal(f.notices.length,waitingCount,'대기·heartbeat는 새 사용자 편집 안내를 덮지 않는다');
  f.executor.update({active:true,status:'running',message:'현재 회차 촬영·분석 중'});
  assert.equal(f.notices.at(-1).message,'현재 회차 촬영·분석 중 · 사전 기대 결과 미설정');
  f.executor.update({active:true,status:'waiting',message:'회차를 마치고 다음 요청을 기다립니다.'});
  assert.equal(f.notices.at(-1).message,'회차를 마치고 다음 요청을 기다립니다. · 사전 기대 결과 미설정');
  await f.connection.stop();assert.match(f.notices.at(-1).message,/연결을 중지/);
  const stoppedCount=f.notices.length;f.executor.update({active:false,status:'stopped'});
  assert.equal(f.notices.length,stoppedCount);
});

test('자동 연결의 미설정 표시는 중지·오류·문맥 변경 뒤 수동 연결에 남지 않는다',async t=>{
  for(const mode of ['stop','error','context']) {
    const f=fixture(t),starting=f.executor.startFromUrl(url);f.run(300);await starting;
    if(mode==='stop')await f.connection.stop();
    if(mode==='error') {
      f.executor.update({active:false,status:'error',message:'접속 실패'});
      assert.deepEqual(f.notices.at(-1),{message:'접속 실패',kind:'error'});
      const count=f.notices.length;f.executor.update({active:false,status:'error',message:'접속 실패'});
      assert.equal(f.notices.length,count);
    }
    if(mode==='context')f.context('scenario-manual','tab-manual');
    f.executor.update({active:true,status:'waiting',message:'수동 실험 요청 대기'});
    assert.equal(f.notices.at(-1).message,'수동 실험 요청 대기',mode);
  }
});

test('기존 대기 탭은 instance 정렬과 관계없이 우선하고 다른 문맥·자기 응답은 무시한다',async t=>{
  const net=network(),existing=fixture(t,{net,id:'instance-z'});
  existing.context('scenario-test','tab-test');existing.executor.update({active:true,status:'waiting'});
  const next=fixture(t,{net,id:'instance-a'}),starting=next.executor.startFromUrl(url);
  await tick();next.run(300);await starting;
  assert.equal(next.starts,0);assert.equal(next.loads.length,0);assert.match(next.updates.at(-1).message,/이미 연결/);
  assert.equal(existing.stops,0);
  const sender=new net.Channel(CAPTURE_EXECUTOR_CHANNEL);
  for(const change of [{scenario_id:'scenario-other',instance_id:'instance-a'},{executor_tab_id:'tab-other',instance_id:'instance-a'},
    {instance_id:'instance-z'}])sender.postMessage({version:1,type:'status',scenario_id:'scenario-test',executor_tab_id:'tab-test',
      instance_id:'instance-a',state:'waiting',...change});
  await tick();assert.equal(existing.stops,0);sender.close();
});

test('동시에 연 두 탭은 하나만 복원·대기하며 페이지 종료 뒤 늦은 복원도 시작하지 않는다',async t=>{
  const net=network(),first=fixture(t,{net,id:'instance-a'}),second=fixture(t,{net,id:'instance-b'});
  const starts=[first.executor.startFromUrl(url),second.executor.startFromUrl(url)];await tick();
  first.run(300);second.run(300);await Promise.all(starts);
  assert.equal(first.starts,1);assert.equal(second.starts,0);assert.equal(second.loads.length,0);
  const pending=deferred(),late=fixture(t,{loadScenario:()=>pending.promise});
  const loading=late.executor.startFromUrl(url);late.run(300);await tick();late.executor.dispose();
  assert.equal(late.loads[0].options.signal.aborted,true);pending.resolve();await loading;assert.equal(late.starts,0);
});

test('복원 실패와 사용자가 중지한 뒤 응답은 자동 대기를 시작하지 않는다',async t=>{
  const failed=fixture(t,{loadScenario:async()=>{throw new Error('자료 버전 불일치');}});
  const beginning=failed.executor.startFromUrl(url);failed.run(300);await beginning;
  assert.equal(failed.starts,0);assert.match(failed.updates.at(-1).message,/자료 버전/);
  const pending=deferred(),stopped=fixture(t,{loadScenario:()=>pending.promise});
  const starting=stopped.executor.startFromUrl(url);stopped.run(300);await tick();
  await stopped.connection.stop();pending.resolve();await starting;assert.equal(stopped.starts,0);
});
