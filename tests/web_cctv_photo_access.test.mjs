import test from "node:test";
import assert from "node:assert/strict";
import {createCctvPhotoAccess} from "../web/js/ui/cctv-photo-access.js";
import {apiFetch,readSession,SESSION_KEY,usePublicAccess} from "../web/js/api-client.js";
import {createCctvPhotoApi} from "../web/js/ui/cctv-photo-api.js";

function fakeApi(){
  let listener;
  return {list:async()=>["photo"],listAll:async()=>["photo","other-photo"],save:async()=>({ok:true}),snapshot:()=>({roads:[],running:false}),
    subscribeAnalysis(fn){listener=fn;return()=>{};},emit:event=>listener(event),reset(){},destroy(){}};
}
test("가상 CCTV 조회는 simulation 공용 서버 인증에만 전달하며 로컬·real 자료를 읽지 않는다",async t=>{
  for(const [mode,dataset,allowed] of [["local",null,false],["shared","real",false],["shared","simulation",true]]){
    const calls=[],api={...fakeApi(),list:async(...args)=>{calls.push(args);return [];}};
    const access=createCctvPhotoAccess({fetchImpl:async()=>Response.json({mode,dataset}),
      createLocal:()=>api,createShared:()=>api});
    t.after(()=>access.destroy());
    const options={scenarioId:"scene",signal:new AbortController().signal};
    const request=access.list("virtual-cctv-demo-1",options);
    if(allowed){
      assert.deepEqual(await request,[]);assert.deepEqual(calls,[["virtual-cctv-demo-1",options]]);
    }else{
      await assert.rejects(request,/공용 서버의 simulation/);assert.deepEqual(calls,[]);
    }
  }
});
test("로컬 개발 서버에서는 공통 DB API 없이 사진 저장·폭 조회·분석 알림을 연결한다",async t=>{
  const local=fakeApi(),events=[];let modeRequests=0;
  const access=createCctvPhotoAccess({fetchImpl:async()=>{modeRequests++;return Response.json({mode:"local"});},
    createLocal:()=>local,createShared:()=>assert.fail("공통 DB API 호출"),request:()=>assert.fail("DB 폭 조회")});
  t.after(()=>access.destroy());access.subscribeAnalysis(event=>events.push(event));
  const [photos,saved]=await Promise.all([access.list("camera"),access.save({})]);
  assert.deepEqual(photos,["photo"]);assert.equal(saved.ok,true);assert.equal(modeRequests,1);
  assert.deepEqual(await access.listAll(),["photo","other-photo"]);
  assert.equal((await access.readWidths()).photo_storage,"browser");
  local.emit({analysis:{status:"failed"}});assert.equal(events.length,1);
  assert.match(await access.storageNotice(),/다른 PC와 공유되지/);
});
test("명시적 공유 모드와 모드 조회가 없는 공통 API는 기존 DB 어댑터를 사용한다",async t=>{
  for(const response of [()=>Response.json({mode:"shared"}),()=>new Response(null,{status:404})]){
    const access=createCctvPhotoAccess({fetchImpl:async()=>response(),createLocal:()=>assert.fail("로컬로 우회"),
      createShared:fakeApi,request:async path=>({path})});
    t.after(()=>access.destroy());
    assert.deepEqual(await access.list("camera"),["photo"]);
    assert.deepEqual(await access.readWidths("/photo-road-widths"),{path:"/photo-road-widths"});
  }
});
test("저장 실패나 모드 조회 실패를 다른 저장소의 성공으로 숨기지 않는다",async t=>{
  const local=fakeApi();local.save=async()=>{throw new Error("저장 공간 부족");};
  const access=createCctvPhotoAccess({fetchImpl:async()=>Response.json({mode:"local"}),createLocal:()=>local,
    createShared:()=>assert.fail("서버로 자동 업로드")});
  t.after(()=>access.destroy());await assert.rejects(access.save({}),/저장 공간 부족/);
  local.listAll=async()=>{throw new Error("보관함 읽기 실패");};
  await assert.rejects(access.listAll(),/보관함 읽기 실패/);
  const failed=createCctvPhotoAccess({fetchImpl:async()=>new Response(null,{status:503}),
    createLocal:()=>assert.fail("오류시 로컬 생성"),createShared:()=>assert.fail("오류시 공유 생성")});
  t.after(()=>failed.destroy());await assert.rejects(failed.list("camera"),/저장 방식/);
});

test("모드 조회의 시간 제한은 헤더뿐 아니라 지연되는 본문도 취소하고 재시도할 수 있다",async t=>{
  let expire,fetchCount=0;
  const access=createCctvPhotoAccess({schedule:fn=>{expire=fn;return 1;},cancel(){},
    fetchImpl:async(path,{signal})=>++fetchCount===1 ? {ok:true,status:200,json:()=>new Promise((resolve,reject)=>{
      signal.addEventListener("abort",()=>reject(new DOMException("timeout","AbortError")),{once:true});
    })} : Response.json({mode:"local"}),createLocal:fakeApi});
  t.after(()=>access.destroy());
  const pending=access.list("camera");await new Promise(resolve=>setImmediate(resolve));expire();
  await assert.rejects(pending,{name:"AbortError"});
  assert.deepEqual(await access.list("camera"),["photo"]);
});

test("공유 프록시 dataset과 직접 API의 탭 토큰 인증을 구분한다",async t=>{
  const seen=[],requests=[];
  for(const proxy of [true,false]){
    const access=createCctvPhotoAccess({fetchImpl:async()=>proxy ? Response.json({mode:"shared",dataset:"simulation"}) : new Response(null,{status:404}),
      createShared:options=>{seen.push(options);return {...fakeApi(),listAll:async()=>[]};},
      request:async(path,options)=>{requests.push(options);return {};}});
    t.after(()=>access.destroy());await access.readWidths("/roads/status",{serverSession:true});
    assert.equal(requests.at(-1).serverSession,proxy);assert.equal(seen.at(-1).serverSession,proxy);
    assert.equal(seen.at(-1).dataset,proxy ? "simulation" : null);
  }
});

test("분석 중단은 연결을 새로 열지 않고 선택된 API에만 전달하며 사진 목록을 유지한다",async t=>{
  let modeRequests=0,cancelled=0,reset=0;const calls=[],shared=fakeApi();
  shared.analyze=async(...args)=>{calls.push(args);return {status:"queued"};};
  shared.cancelAnalyses=()=>{cancelled++;};shared.reset=()=>{reset++;};
  const access=createCctvPhotoAccess({fetchImpl:async()=>{modeRequests++;return Response.json({mode:"shared"});},
    createShared:()=>shared});
  t.after(()=>access.destroy());
  access.cancelAnalyses();assert.equal(modeRequests,0);
  const photo={photoId:"photo-a",version:1},signal=new AbortController();
  await access.analyze(photo,{signal:signal.signal});
  assert.equal(calls[0][0],photo);assert.equal(calls[0][1].signal,signal.signal);
  access.cancelAnalyses();assert.equal(cancelled,1);assert.equal(reset,0);
  assert.deepEqual(await access.listAll(),["photo","other-photo"]);
  await access.analyze(photo);assert.equal(calls.length,2);assert.equal(modeRequests,1);
});

test("연결 확인 중 취소한 분석은 뒤늦게 API를 시작하지 않으며 새 분석은 가능하다",async t=>{
  let resolveMode,analyses=0;
  const shared=fakeApi();shared.analyze=async()=>{analyses++;return {status:"queued"};};
  const access=createCctvPhotoAccess({fetchImpl:()=>new Promise(resolve=>{resolveMode=resolve;}),createShared:()=>shared});
  t.after(()=>access.destroy());
  const photo={photoId:"photo-a",version:1},pending=access.analyze(photo);
  const rejected=assert.rejects(pending,{name:"AbortError"});
  access.cancelAnalyses();resolveMode(Response.json({mode:"shared"}));await rejected;
  assert.equal(analyses,0);await access.analyze(photo);assert.equal(analyses,1);
});

function memoryStorage(){
  const items=new Map();
  return {getItem:key=>items.has(key) ? items.get(key) : null,setItem:(key,value)=>items.set(key,String(value)),removeItem:key=>items.delete(key)};
}
const ACCOUNT={actor_id:"actor-a",role:"operator",datasets:["real","simulation"],expires_at:"2099-01-01T00:00:00Z"};

test("팀 사이트 로그인 모드는 첫 사진 요청 전에 세션 계정·데이터셋을 정하고 토큰 방식으로 바꾸지 않는다",async t=>{
  const storage=memoryStorage(),calls=[],seen=[],requests=[];
  const access=createCctvPhotoAccess({storage,
    fetchImpl:async(path,init)=>{calls.push([path,init.credentials]);
      return path==="/api/photo-mode" ? Response.json({mode:"shared",auth:"login"}) : Response.json(ACCOUNT);},
    createLocal:()=>assert.fail("로컬로 우회"),createShared:options=>{seen.push(options);return fakeApi();},
    request:async(path,options)=>{requests.push(options);return {};}});
  t.after(()=>access.destroy());
  const connection=await access.connection();
  assert.deepEqual({...connection,account:connection.account.actor_id},
    {mode:"shared",serverSession:false,login:true,account:"actor-a",dataset:"simulation"});
  assert.deepEqual(calls,[["/api/photo-mode","same-origin"],["/api/v1/session","same-origin"]]);
  assert.deepEqual(seen,[{serverSession:false,dataset:null,storage}]);
  await access.readWidths("/roads/status");
  assert.equal(requests.at(-1).serverSession,false);
  assert.match(await access.storageNotice(),/가상 사진/);
});

test("세션이 없으면 탭에 남은 옛 토큰을 지우고 다시 로그인할 때까지 사진을 요청하지 않는다",async t=>{
  const storage=memoryStorage();
  storage.setItem(SESSION_KEY,JSON.stringify({token:"synthetic-old-token",dataset:"real"}));
  const access=createCctvPhotoAccess({storage,
    fetchImpl:async path=>path==="/api/photo-mode" ? Response.json({mode:"shared",auth:"login"})
      : Response.json({error:{code:"authentication_required",message:"x"}},{status:401}),
    createShared:fakeApi});
  t.after(()=>access.destroy());
  assert.equal((await access.connection()).dataset,null);
  assert.equal(readSession(storage),null);
  let sent=0;
  await assert.rejects(apiFetch("/photos",{storage,fetchImpl:async()=>{sent++;return Response.json({items:[]});}}),
    error=>error.code==="authentication_required");
  assert.equal(sent,0);
});

test("로그인하지 않았으면 계정 없이 연결한다",async t=>{
  const storage=memoryStorage();
  const access=createCctvPhotoAccess({storage,
    fetchImpl:async path=>path==="/api/photo-mode" ? Response.json({mode:"shared",auth:"login"})
      : Response.json({error:{code:"authentication_required",message:"x"}},{status:401}),
    createShared:fakeApi});
  t.after(()=>access.destroy());
  const connection=await access.connection();
  assert.equal(connection.login,true);assert.equal(connection.account,null);assert.equal(connection.dataset,null);
});

test("사진 인증 방식 응답이 어긋나면 다른 방식으로 바꾸지 않고 멈춘다",async t=>{
  for(const settings of [{mode:"local",auth:"login"},{mode:"shared",auth:"basic"},{mode:"shared",auth:"login",dataset:"real"},
    {mode:"local",auth:"public"},{mode:"shared",auth:"public",dataset:"real"}]){
    const access=createCctvPhotoAccess({storage:memoryStorage(),fetchImpl:async()=>Response.json(settings),
      createLocal:()=>assert.fail("로컬 생성"),createShared:()=>assert.fail("공유 생성")});
    t.after(()=>access.destroy());
    await assert.rejects(access.list("camera"),/인증 방식|데이터셋/);
  }
});

const PUBLIC_ACCESS={access_mode:"public",datasets:["real","simulation"]};
test("공개 초기 연결은 옛 토큰을 지우고 첫 사진·폭 요청과 데이터셋 전환에 비밀을 보내지 않는다",async t=>{
  const storage=memoryStorage(),calls=[];
  storage.setItem(SESSION_KEY,JSON.stringify({token:"synthetic-old-token",dataset:"real"}));
  const fetchImpl=async(path,init)=>{
    calls.push({path,...init});
    if(path==="/api/photo-mode")return Response.json({mode:"shared",auth:"public"});
    if(path==="/api/v1/session"){
      assert.equal(storage.getItem(SESSION_KEY),null,"공개 설정 확인 전에 옛 비밀을 지운다");
      return Response.json({...PUBLIC_ACCESS,actor_id:"public-demo",role:"reviewer",expires_at:null});
    }
    return Response.json({items:[],next_cursor:null});
  };
  const request=(path,options)=>apiFetch(path,{...options,fetchImpl});
  const access=createCctvPhotoAccess({storage,fetchImpl,request,
    createShared:options=>createCctvPhotoApi({...options,request})});
  t.after(()=>access.destroy());
  assert.deepEqual(await access.list("camera-a"),[]);
  const connection=await access.connection();
  assert.equal(connection.login,false);assert.equal(connection.serverSession,false);assert.equal(connection.account,null);
  assert.equal(connection.dataset,"simulation");assert.deepEqual(connection.publicAccess,PUBLIC_ACCESS);
  assert.deepEqual(readSession(storage),{public:true,dataset:"simulation"});
  await access.readWidths("/roads/status");
  usePublicAccess(connection.publicAccess,storage,"real");access.reset();
  assert.equal((await access.connection()).dataset,"real");
  await access.list("camera-a");await access.readWidths("/roads/status");
  const apiCalls=calls.filter(call=>call.path.startsWith("/api/v1/"));
  assert.ok(apiCalls.every(call=>call.credentials==="omit" && call.headers.Authorization===undefined));
  assert.deepEqual(apiCalls.slice(1).map(call=>call.headers["X-Dataset-Id"]),["simulation","simulation","real","real"]);
  assert.equal(calls.filter(call=>call.path==="/api/v1/session").length,1);
});

test("공개 모드의 잘못된 access_mode는 기존 설정도 지우고 사진·폭 API 생성을 막는다",async t=>{
  for(const old of [{token:"synthetic-old-token",dataset:"real"},{public:true,dataset:"real"}]){
    const storage=memoryStorage();storage.setItem(SESSION_KEY,JSON.stringify(old));
    const access=createCctvPhotoAccess({storage,fetchImpl:async path=>Response.json(path==="/api/photo-mode"
      ? {mode:"shared",auth:"public"} : {...PUBLIC_ACCESS,access_mode:"login"}),
      createShared:()=>assert.fail("잘못된 공개 응답 뒤 API 생성"),request:()=>assert.fail("폭 요청")});
    t.after(()=>access.destroy());
    await assert.rejects(access.readWidths("/roads/status"),error=>error.code==="unexpected_response");
    assert.equal(readSession(storage),null);
  }
});

test("공개 real 선택은 연결 실패와 재시도 뒤 첫 사진·폭 요청에서도 유지한다",async t=>{
  const storage=memoryStorage(),calls=[];
  storage.setItem(SESSION_KEY,JSON.stringify({public:true,dataset:"real"}));
  let sessions=0;
  const fetchImpl=async(path,init)=>{
    calls.push({path,...init});
    if(path==="/api/photo-mode")return Response.json({mode:"shared",auth:"public"});
    if(path==="/api/v1/session")return ++sessions===1
      ? new Response(null,{status:503}) : Response.json(PUBLIC_ACCESS);
    return Response.json({items:[],next_cursor:null});
  };
  const request=(path,options)=>apiFetch(path,{...options,fetchImpl});
  const access=createCctvPhotoAccess({storage,fetchImpl,request,
    createShared:options=>createCctvPhotoApi({...options,request})});
  t.after(()=>access.destroy());
  await assert.rejects(access.list("camera-a"),error=>error.status===503);
  assert.deepEqual(readSession(storage),{public:true,dataset:"real"});
  assert.ok(calls.every(call=>["/api/photo-mode","/api/v1/session"].includes(call.path)),"연결 실패 뒤 기능 API를 요청하지 않는다");
  assert.deepEqual(await access.list("camera-a"),[]);
  assert.equal((await access.connection()).dataset,"real");
  await access.readWidths("/roads/status");
  const dataCalls=calls.filter(call=>call.path.startsWith("/api/v1/") && call.path!=="/api/v1/session");
  assert.deepEqual(dataCalls.map(call=>call.headers["X-Dataset-Id"]),["real","real"]);
  assert.ok(dataCalls.every(call=>call.credentials==="omit" && call.headers.Authorization===undefined));
});

test("공개 연결이 실패해도 이전 개인 인증은 지우고 재시도에서 승계하지 않는다",async t=>{
  for(const old of [{token:"synthetic-old-token",dataset:"real"},{login:true,dataset:"real"}]){
    const storage=memoryStorage();storage.setItem(SESSION_KEY,JSON.stringify(old));let sessions=0;
    const access=createCctvPhotoAccess({storage,fetchImpl:async path=>{
      if(path==="/api/photo-mode")return Response.json({mode:"shared",auth:"public"});
      assert.equal(readSession(storage),null,"세션 응답을 기다리기 전에 개인 인증을 지운다");
      return ++sessions===1 ? new Response(null,{status:503}) : Response.json(PUBLIC_ACCESS);
    },createShared:fakeApi});
    t.after(()=>access.destroy());
    await assert.rejects(access.connection(),error=>error.status===503);
    assert.equal(readSession(storage),null);
    assert.equal((await access.connection()).dataset,"simulation");
    assert.deepEqual(readSession(storage),{public:true,dataset:"simulation"});
  }
});
