/* 탭 수명은 합성 채널·창으로 검사한다. 실제 브라우저 팝업/3D 렌더링 확인은 별도다. */
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {CAPTURE_EXECUTOR_CHANNEL,CAPTURE_EXECUTOR_HEARTBEAT_MS,CAPTURE_EXECUTOR_SILENCE_MS,
  captureExecutorUrl,createCaptureExecutor,readExecutorStatus} from "../web/js/ui/capture-executor.js";

const scope={scenarioId:"scenario-a",executorTabId:"tab-gis-a"};
const message=(state="waiting",extra={})=>({version:1,type:"status",scenario_id:scope.scenarioId,
  executor_tab_id:scope.executorTabId,instance_id:"worker-a",state,...extra});
function fixture(t,{open=true,channel=true}={}){
  t.mock.timers.enable({apis:["setTimeout","Date"],now:10000});
  const sent=[],opened=[],changes=[],windowRef={closed:false};
  let receive,closed=false,allowOpen=open;
  class Channel {
    constructor(name){assert.equal(name,CAPTURE_EXECUTOR_CHANNEL);}
    addEventListener(name,fn){assert.equal(name,"message");receive=fn;}
    removeEventListener(name,fn){assert.equal(fn,receive);receive=null;}
    postMessage(data){sent.push(data);}
    close(){closed=true;}
  }
  const executor=createCaptureExecutor({pageUrl:"https://example.test/index.html?token=must-not-copy#private",
    Channel:channel ? Channel : null,
    openWindow:(url,name)=>{opened.push({url,name});return allowOpen ? windowRef : null;},
    onChange:state=>changes.push(state)});
  t.after(()=>executor.destroy());
  return {executor,sent,opened,changes,windowRef,emit:data=>receive?.({data}),tick:ms=>t.mock.timers.tick(ms),
    allowOpen:()=>{allowOpen=true;},get closed(){return closed;}};
}

test("주소는 같은 출처의 통합 화면과 두 식별자만 포함한다",()=>{
  const url=new URL(captureExecutorUrl("https://example.test/private/?token=secret#hash",scope));
  assert.equal(url.origin,"https://example.test");assert.equal(url.pathname,"/scene3d/integrated/");
  assert.deepEqual([...url.searchParams],[['scenario_id','scenario-a'],['executor_tab_id','tab-gis-a']]);
  assert.equal(url.hash,"");
  for(const value of ["", "../other", "a.b", "a".repeat(129)])
    assert.throws(()=>captureExecutorUrl(url.href,{...scope,scenarioId:value}));
  assert.throws(()=>captureExecutorUrl("file:///tmp/index.html",scope));
});

test("상태 메시지는 정해진 버전·필드·식별자만 받는다",()=>{
  const schema=JSON.parse(readFileSync(new URL("../src/contracts/capture_executor.schema.json",import.meta.url),"utf8"));
  const status=schema.oneOf.find(branch=>branch.properties.type.const==="status");
  assert.deepEqual(Object.keys(message()).sort(),status.required.slice().sort());
  for(const state of status.properties.state.enum)assert.ok(readExecutorStatus(message(state)));
  assert.equal(message().version,status.properties.version.const);
  assert.ok(new RegExp(schema.$defs.identifier.pattern).test(scope.executorTabId));
  assert.deepEqual(readExecutorStatus(message()),message());
  for(const patch of [{version:2},{type:"probe"},{scenario_id:""},{executor_tab_id:"other.id"},
    {instance_id:null},{state:"ready"},{message:""},{message:"x".repeat(1001)},{token:"secret"}])
    assert.equal(readExecutorStatus(message("waiting",patch)),null);
});

for(const state of ["starting","waiting","running"]){
  test(`같은 시나리오·탭이 ${state}이면 기존 탭을 재사용한다`,t=>{
    const f=fixture(t);f.executor.ensure(scope);
    assert.deepEqual(f.sent[0],{version:1,type:"probe",scenario_id:scope.scenarioId,executor_tab_id:scope.executorTabId});
    f.emit(message(state));f.tick(300);
    assert.equal(f.opened.length,0);assert.equal(f.executor.getState().status,state);
    f.emit(message("stopped",{instance_id:"duplicate-loser"}));
    assert.equal(f.executor.getState().status,state,"중복 시작에서 물러난 탭은 실제 실행 탭을 중지로 표시하지 않는다");
  });
}

test("응답이 없으면 한 번 열고 준비 중 반복 요청과 침묵으로 중복 창을 만들지 않는다",t=>{
  const f=fixture(t);f.executor.ensure(scope);f.tick(300);
  assert.equal(f.opened.length,1);assert.equal(f.executor.getState().status,"opening");
  for(let i=0;i<10;i++){f.executor.ensure({...scope});f.tick(1000);}
  assert.equal(f.opened.length,1);
  assert.equal(f.executor.getState().status,"unconfirmed");
  assert.equal(f.executor.getState().canOpen,true);
  assert.doesNotMatch(f.executor.getState().message,/닫혔/);
  f.emit(message());assert.equal(f.executor.getState().status,"waiting");
  f.tick(CAPTURE_EXECUTOR_SILENCE_MS);assert.equal(f.executor.getState().status,"unconfirmed");
  assert.equal(f.opened.length,1);
});

test("새 촬영 문맥에서도 같은 설정으로 준비 중인 창은 다시 열지 않고 최초 대기 시간을 유지한다",t=>{
  const f=fixture(t);f.executor.ensure(scope);f.tick(300);
  f.tick(4000);f.executor.reset();f.executor.ensure({...scope});f.tick(300);
  assert.equal(f.opened.length,1,"회차 문맥 초기화는 이미 연 3D 창을 다시 탐색시키지 않는다");
  assert.equal(f.executor.getState().status,"opening");
  f.tick(4000);
  assert.equal(f.executor.getState().status,"unconfirmed","문맥 변경으로 응답 제한시간을 다시 시작하지 않는다");
  f.executor.reset();f.executor.ensure({...scope});f.tick(300);
  assert.equal(f.opened.length,1,"오래 응답하지 않은 창도 자동으로 다시 열지 않는다");
  assert.equal(f.executor.getState().canOpen,true);
  f.emit(message());assert.equal(f.executor.getState().status,"waiting");
});

test("새 문맥에서는 닫힌 창을 다시 열고 다른 시나리오는 새 주소로 준비한다",t=>{
  const f=fixture(t);f.executor.ensure(scope);f.tick(300);
  f.windowRef.closed=true;f.executor.reset();f.executor.ensure(scope);f.tick(300);
  assert.equal(f.opened.length,2);
  f.windowRef.closed=false;
  f.executor.reset();f.executor.ensure({...scope,scenarioId:"scenario-b"});f.tick(300);
  assert.equal(f.opened.length,3);
  assert.equal(new URL(f.opened.at(-1).url).searchParams.get("scenario_id"),"scenario-b");
});

for(const state of ["stopped","error"]){
  test(`최초 탐색에서 ${state}인 이전 탭만 있으면 새 연결을 연다`,t=>{
    const f=fixture(t);f.executor.ensure(scope);f.emit(message(state));f.tick(300);
    assert.equal(f.opened.length,1);
    assert.equal(f.executor.getState().status,"opening");
    f.emit(message("starting",{instance_id:"new-worker"}));
    f.emit(message(state));
    assert.equal(f.executor.getState().status,"starting","이전 종료 탭은 새 준비 탭을 덮지 않는다");
  });

  test(`연결된 탭의 ${state} 응답은 자동 재시작 없이 수동 재개를 제공한다`,t=>{
    const f=fixture(t);f.executor.ensure(scope);f.emit(message("waiting"));f.tick(300);
    f.emit(message(state));f.tick(10000);
    assert.equal(f.opened.length,0);assert.equal(f.executor.getState().status,state);
    assert.equal(f.executor.getState().canOpen,true);
  });
}

test("팝업이 막히면 사용자 클릭에서 동기적으로 같은 창을 다시 연다",t=>{
  const f=fixture(t,{open:false});f.executor.ensure(scope);f.tick(300);
  assert.equal(f.executor.getState().status,"blocked");assert.equal(f.executor.getState().canOpen,true);
  f.tick(10000);assert.equal(f.opened.length,1);
  f.allowOpen();assert.equal(f.executor.open(),true);
  assert.equal(f.opened.length,2,"타이머나 await 없이 클릭 호출 안에서 창을 연다");
  assert.deepEqual(f.opened[0],f.opened[1]);
  f.emit(message("running"));assert.equal(f.executor.getState().canOpen,false);
});

test("시나리오 전환·정리 후 이전 조회 타이머와 응답은 새 창을 열지 않는다",t=>{
  const f=fixture(t);f.executor.ensure(scope);f.tick(200);
  const next={scenarioId:"scenario-b",executorTabId:"tab-b"};f.executor.ensure(next);
  f.emit(message());f.tick(100);
  assert.equal(f.opened.length,0);assert.equal(f.executor.getState().status,"checking");
  f.tick(200);assert.equal(f.opened.length,1);
  assert.equal(new URL(f.opened[0].url).searchParams.get("scenario_id"),next.scenarioId);
  f.executor.ensure(scope);f.executor.reset();f.emit(message());f.tick(10000);
  assert.equal(f.opened.length,1);assert.equal(f.executor.getState().status,"idle");
  assert.equal(f.executor.open(),false);
});

test("종료 알림과 열린 창 닫힘은 안내하고 자동으로 재시작하지 않는다",t=>{
  const f=fixture(t);f.executor.ensure(scope);f.tick(300);f.emit(message());
  f.emit(message("stopped"));assert.equal(f.executor.getState().status,"stopped");
  f.executor.ensure(scope);f.tick(10000);assert.equal(f.opened.length,1);
  f.executor.open();f.windowRef.closed=true;f.tick(CAPTURE_EXECUTOR_HEARTBEAT_MS);
  assert.equal(f.executor.getState().status,"closed");assert.equal(f.executor.getState().canOpen,true);
  f.tick(10000);assert.equal(f.opened.length,2);
});

test("채널이 없는 브라우저도 고정 창 이름을 쓰고 연결 확인과 수동 열기를 제공한다",t=>{
  const f=fixture(t,{channel:false});f.executor.ensure(scope);f.tick(300);
  assert.equal(f.opened.length,1);f.tick(10000);
  assert.equal(f.executor.getState().status,"unconfirmed");assert.equal(f.executor.getState().canOpen,true);
  f.executor.open();assert.deepEqual(f.opened[0],f.opened[1]);
});

test("정리하면 채널·타이머를 해제하고 늦은 작업으로 창을 열지 않는다",t=>{
  const f=fixture(t);f.executor.ensure(scope);f.executor.destroy();f.tick(10000);
  assert.equal(f.closed,true);assert.equal(f.opened.length,0);
  assert.equal(f.executor.ensure(scope),false);assert.equal(f.executor.open(),false);
});
