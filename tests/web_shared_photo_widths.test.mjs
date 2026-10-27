import test from "node:test";
import assert from "node:assert/strict";
import {createSharedPhotoWidths} from "../web/js/demo/shared-photo-widths.js";
import {ANALYSIS_DEFAULTS} from "../web/js/api-client.js";
import {createCctvPhotoApi} from "../web/js/ui/cctv-photo-api.js";
import {readFileSync} from "node:fs";
import vm from "node:vm";
globalThis.CONFIG=vm.runInNewContext(readFileSync(new URL("../web/config.js",import.meta.url),"utf8")+"\nCONFIG;");
const {widthEdgePolicy}=await import("../web/js/road-assessment/width-policy.js");
const {createRoadWidths,roadWidthTooltipHTML}=await import("../web/js/demo/road-widths.js");
const vehicle={id:ANALYSIS_DEFAULTS.vehicleProfileId,name:"중형 시험차",input_width_m:2.5};
const catalog=(dataset="real")=>({dataset_id:dataset,vehicle_profiles:[vehicle]});
const status=(extra={})=>({road_segment_id:"r1",vehicle_profile_id:vehicle.id,version:2,
  observation_state:"current",analysis_result_id:"result-1",ai_color:"yellow",raw_free_width_m:3.1,
  free_width_m:2.8,effective_passability:"passable",...extra});
const page=(items,extra={})=>({items,next_cursor:null,...extra});
function pollingClock(){
  let serial=0;
  const timers=new Map();
  return {timers,
    schedule(callback,delay){const id=++serial;timers.set(id,{callback,delay});return id;},
    cancel(id){timers.delete(id);},
    async tick(){
      assert.equal(timers.size,1,"진행 요청이 끝나면 다음 조회 예약 하나만 남는다");
      const [id,timer]=timers.entries().next().value;
      assert.equal(timer.delay,15000);timers.delete(id);timer.callback();
      await new Promise(resolve=>setImmediate(resolve));
    },
  };
}
function fixture(t,request){
  let login={token:"synthetic",dataset:"real"};
  const baseValue={connection:"online",source:"snapshot",road:{road_id:"r1",observations:[{photo_id:"old"}]}};
  const calls=[];
  const store=createSharedPhotoWidths({base:{get:()=>baseValue,subscribe:()=>()=>{},start:async()=>{},stop(){}},
    request:async(path,options)=>{calls.push({path,...options});return path==="/catalog" ? catalog(login.dataset) : request(path,options);},
    session:()=>login,serverSession:false,schedule:()=>1,cancel(){}});
  t.after(()=>store.stop());return {store,baseValue,calls,setSession:value=>{login=value;}};
}
test("공통 상태는 차량별 전 페이지를 읽고 누락·미관측을 정적 사진으로 대체하지 않는다",async t=>{
  const missing=status({road_segment_id:"r2",observation_state:"missing",analysis_result_id:null,ai_color:null,raw_free_width_m:null,free_width_m:null});
  const {store,calls}=fixture(t,async(path,options)=>options.query.cursor ? page([missing]) : page([status()],{next_cursor:"next"}));
  await store.start();assert.deepEqual(calls.map(c=>c.path),["/catalog","/roads/status","/roads/status"]);
  assert.equal(calls[1].query.vehicle_profile_id,vehicle.id);assert.equal(calls[2].query.cursor,"next");
  assert.equal(store.get("r1").source,"shared");assert.equal(store.get("r2").road.road_status.observation_state,"missing");
  assert.equal(store.get("absent").road,null);assert.equal(store.get("absent").source,"shared");
});
test("서버 실패·다른 차량·중복 도로·미관측 성공값은 과거 성공으로 숨기지 않는다",async t=>{
  for(const response of [new Error("offline"),page([status({vehicle_profile_id:"wrong"})]),page([status(),status()]),page([status({observation_state:"missing"})]),page([status()],{next_cursor:"again"})]){
    let current=page([status()]);const {store}=fixture(t,async()=>{if(current instanceof Error)throw current;return current;});
    await store.start();current=response;await store.refreshShared();assert.equal(store.get("r1").connection,"unavailable");
  }
});
test("simulation 전환 뒤 실제 사진의 늦은 응답을 버린다",async t=>{
  let finish,calls=0;const {store,setSession,baseValue}=fixture(t,async()=>++calls===1 ? new Promise(resolve=>{finish=resolve;}) : page([status({analysis_result_id:"simulation-result"})]));
  const loading=store.start();await new Promise(resolve=>setImmediate(resolve));
  setSession({token:"other",dataset:"simulation"});await store.refreshShared();
  finish(page([status({analysis_result_id:"old-real"})]));await loading;
  assert.equal(store.get("r1").dataset,"simulation");assert.equal(store.get("r1").road.road_status.analysis_result_id,"simulation-result");
  setSession(null);await store.refreshShared();assert.equal(store.get("r1"),baseValue);
});
test("게시 색·차감후폭은 이중차감 없이 적용하며 다른 전폭은 미확인이다",async t=>{
  let response=page([status()]);const {store}=fixture(t,async()=>response);await store.start();
  const p={seg_uid:"r1",width_min_m:4,verdict:"clear"},evaluate=widthEdgePolicy(2.5,{photoStore:store,vehicleProfileId:vehicle.id});
  const actual=evaluate(p,{meters:100});assert.equal(actual.properties.demo_corrected_width_m,2.8);assert.equal(actual.properties.demo_margin_m,0.3);
  assert.equal(actual.properties.demo_verdict,"needs_cv");assert.equal(actual.cost,200);
  assert.equal(actual.properties.demo_status_version,2);assert.equal(actual.properties.demo_analysis_result_id,"result-1");
  assert.equal(widthEdgePolicy(2.4,{photoStore:store,vehicleProfileId:vehicle.id})(p,{meters:100}).properties.demo_verdict,"unknown");
  response=page([status({ai_color:"red",raw_free_width_m:2.4,free_width_m:2.1})]);await store.refreshShared();assert.equal(evaluate(p,{meters:100}).denied,true);
  assert.match(roadWidthTooltipHTML("r1",store),/공통 API 게시 결과/);assert.match(roadWidthTooltipHTML("r1",store),/차감 전 2.40 m · 차감 후 2.10 m/);
});
test("최초 서버 404만 정적 배포로 취급하고 연결 뒤 실패는 숨기지 않는다",async t=>{
  let offline=true;const baseValue={connection:"online",source:"snapshot",road:null};
  const store=createSharedPhotoWidths({base:{get:()=>baseValue,subscribe:()=>()=>{},start:async()=>{},stop(){}},
    request:async(path,options)=>{assert.equal(options.serverSession,true);if(offline)throw Object.assign(new Error(),{status:404});return path==="/catalog" ? catalog("simulation") : page([status()]);},schedule:()=>1,cancel(){}});
  t.after(()=>store.stop());await store.start();assert.equal(store.get("r1"),baseValue);
  offline=false;await store.refreshShared();assert.equal(store.get("r1").source,"shared");
  offline=true;await store.refreshShared();assert.equal(store.get("r1").connection,"unavailable");
});

test("공유·로컬 조회가 모두 404면 자동 요청을 멈추고 명시 재조회로 복구한다",async t=>{
  const timer=pollingClock(),calls=[];let missing=true;
  const base=createRoadWidths({...timer,idlePollMs:15000,fetchImpl:async url=>{
    calls.push(url);return {ok:false,status:404};
  }});
  const store=createSharedPhotoWidths({...timer,base,request:async path=>{
    calls.push(`/api/v1${path}`);
    if(missing)throw Object.assign(new Error(),{status:404});
    return path==="/catalog" ? catalog("simulation") : page([status()]);
  }});
  t.after(()=>store.stop());await store.start();
  assert.deepEqual(calls,["/api/v1/catalog","/api/road-widths"]);
  assert.equal(store.get("r1").connection,"unavailable");assert.equal(timer.timers.size,0);
  await store.start();assert.equal(calls.length,2);
  missing=false;await store.refreshShared({reset:true});
  assert.equal(store.get("r1").source,"shared");assert.equal(store.get("r1").connection,"online");
  await timer.tick();assert.equal(calls.length,6);
  missing=true;await timer.tick();
  assert.equal(store.get("r1").connection,"unavailable");assert.equal(timer.timers.size,0);
  assert.equal(calls.filter(path=>path==="/api/road-widths").length,1);
});

test("catalog 확인 뒤 도로 상태 404는 로컬 사진으로 대체하지 않는다",async t=>{
  for(const missingInitially of [false,true]){
    const timer=pollingClock();let starts=0,missing=missingInitially;
    const store=createSharedPhotoWidths({...timer,
      base:{get:()=>({connection:"online",source:"snapshot",road:{road_id:"r1"}}),subscribe:()=>()=>{},start:async()=>{starts++;},stop(){}},
      request:async path=>{
        if(path==="/catalog" && !missing)return catalog("simulation");
        throw Object.assign(new Error(),{status:404});
      }});
    t.after(()=>store.stop());await store.start();
    if(missingInitially){missing=false;await store.refreshShared();}
    assert.equal(starts,missingInitially ? 1 : 0);
    assert.equal(store.get("r1").connection,"unavailable");
    assert.notEqual(store.get("r1").source,"snapshot");assert.equal(timer.timers.size,0);
  }
});

test("공유 조회의 503·통신 단절은 저빈도로 복구하고 토큰 변경 뒤 404 중단도 해제한다",async t=>{
  const timer=pollingClock();let login={token:"first",dataset:"real"},failure=503;
  const store=createSharedPhotoWidths({...timer,serverSession:false,session:()=>login,
    base:{get:()=>({road:null}),subscribe:()=>()=>{},start:async()=>assert.fail("공통 서버 실패의 로컬 대체 금지"),stop(){}},
    request:async path=>{
      if(failure)throw Object.assign(new Error("unavailable"),{status:failure});
      return path==="/catalog" ? catalog(login.dataset) : page([status()]);
    }});
  t.after(()=>store.stop());await store.start();assert.equal(store.get("r1").connection,"unavailable");
  failure="network";await timer.tick();assert.equal(store.get("r1").connection,"unavailable");
  failure=null;await timer.tick();assert.equal(store.get("r1").connection,"online");
  failure=404;await timer.tick();assert.equal(timer.timers.size,0);
  login={token:"second",dataset:"simulation"};failure=null;
  await store.refreshShared({reset:true});
  assert.equal(store.get("r1").dataset,"simulation");assert.equal(store.get("r1").connection,"online");
  await timer.tick();
});

test("이전 404의 늦은 로컬 조회 완료는 명시 재연결 성공을 덮지 않는다",async t=>{
  const timer=pollingClock();let missing=true,finishBase;
  const store=createSharedPhotoWidths({...timer,
    base:{get:()=>({connection:"unavailable",road:null}),subscribe:()=>()=>{},
      start:()=>new Promise(resolve=>{finishBase=resolve;}),stop(){}},
    request:async path=>{
      if(missing)throw Object.assign(new Error(),{status:404});
      return path==="/catalog" ? catalog("simulation") : page([status()]);
    }});
  t.after(()=>store.stop());const first=store.start();
  await new Promise(resolve=>setImmediate(resolve));
  missing=false;await store.refreshShared({reset:true});
  assert.equal(store.get("r1").connection,"online");
  finishBase();await first;
  assert.equal(store.get("r1").connection,"online");assert.equal(store.get("r1").source,"shared");
  assert.equal(timer.timers.size,1);
});

test("인증 재설정 후 404도 이미 확인한 공통 서버를 과거 사진으로 대체하지 않는다",async t=>{
  const timer=pollingClock();let missing=false,starts=0;
  const store=createSharedPhotoWidths({...timer,
    base:{get:()=>({connection:"online",source:"snapshot",road:{road_id:"r1"}}),subscribe:()=>()=>{},start:async()=>{starts++;},stop(){}},
    request:async path=>{
      if(missing)throw Object.assign(new Error(),{status:404});
      return path==="/catalog" ? catalog("simulation") : page([status()]);
    }});
  t.after(()=>store.stop());await store.start();
  missing=true;await store.refreshShared({reset:true});
  assert.equal(starts,0);assert.equal(store.get("r1").connection,"unavailable");
  assert.notEqual(store.get("r1").source,"snapshot");assert.equal(timer.timers.size,0);
});
test("로컬 첨부는 다른 원본을 보존하고 수정한 원본만 대체한다",async t=>{
  const baseRoad={road_id:"r1",observations:[{photo_id:"old-a",photo_url:"./assets/a.jpg",status:"estimated"},{photo_id:"old-b",photo_url:"./assets/b.jpg",status:"failed"}]};
  let current={schema:"firelane.road-widths.v2",photo_storage:"browser",running:true,roads:[{road_id:"r1",observations:[{photo_id:"new-a",road_id:"r1",source_photo_ref:"assets/a.jpg",status:"pending"}]}]};
  const store=createSharedPhotoWidths({base:{get:id=>({connection:"online",running:false,road:id==="r1" ? baseRoad : null}),subscribe:()=>()=>{},start:async()=>{},stop(){}},request:async()=>current,schedule:()=>1,cancel(){}});
  t.after(()=>store.stop());await store.start();assert.deepEqual(store.get("r1").road.observations.map(p=>p.photo_id),["old-b","new-a"]);
  current={...current,roads:[{road_id:"r2",observations:[{...current.roads[0].observations[0],road_id:"r2"}]}]};await store.refreshShared();
  assert.deepEqual(store.get("r1").road.observations.map(p=>p.photo_id),["old-b"]);assert.equal(store.get("r2").road.observations[0].photo_id,"new-a");
});

test("직접 요청의 queued·failed는 이전 게시색을 보류하고 새 게시 결과만 복구한다",async t=>{
  let response=page([status({ai_color:"green"})]);const {store}=fixture(t,async()=>response);await store.start();
  const photo={photoId:"new-photo",roadId:"r1",version:2};
  const evaluate=()=>widthEdgePolicy(2.5,{photoStore:store,vehicleProfileId:vehicle.id})({seg_uid:"r1",width_min_m:4},{meters:10});
  store.noteAnalysis({photo,analysis:{status:"queued"}});await store.refreshShared();
  assert.equal(evaluate().properties.demo_verdict,"unknown");assert.equal(evaluate().cost,null);
  store.noteAnalysis({photo,analysis:{status:"failed"}});await store.refreshShared();
  assert.equal(evaluate().properties.demo_verdict,"unknown");
  response=page([status({analysis_result_id:"unrelated-new-result",ai_color:"green"})]);await store.refreshShared();
  assert.equal(evaluate().properties.demo_verdict,"unknown","다른 결과 게시만으로 실패한 현재 요청을 성공으로 보지 않는다");
  store.noteAnalysis({photo,analysis:{status:"succeeded",result:{publication_status:"published",analysis_result_id:"result-2"}}});
  assert.equal(evaluate().properties.demo_verdict,"unknown","조회가 아직 이전 결과면 적용하지 않는다");
  response=page([status({analysis_result_id:"result-2",ai_color:"green"})]);await store.refreshShared();
  assert.equal(evaluate().properties.demo_verdict,"clear");
});
test("같은 차량의 미관측은 회색 가중치 후보이고 다른 프로필의 색은 사용하지 않는다",async t=>{
  const {store}=fixture(t,async()=>page([]));await store.start();
  const p={seg_uid:"r1",width_min_m:4},same=widthEdgePolicy(2.5,{photoStore:store,vehicleProfileId:vehicle.id})(p,{meters:10});
  assert.equal(same.properties.demo_verdict,"unknown");assert.equal(same.cost,50);
  assert.equal(widthEdgePolicy(2.5,{photoStore:store,vehicleProfileId:"other"})(p,{meters:10}).cost,null);
});

test("공통 서버 모드는 로컬 현장 사진 분석을 함께 시작하지 않는다",async t=>{
  let starts=0;
  const store=createSharedPhotoWidths({base:{get:()=>({road:null}),subscribe:()=>()=>{},start:async()=>{starts++;},stop(){}},
    request:async path=>path==="/catalog" ? catalog("simulation") : page([]),schedule:()=>1,cancel(){}});
  t.after(()=>store.stop());await store.start();await store.refreshShared();
  assert.equal(starts,0);assert.equal(store.get("r1").dataset,"simulation");
});

test("다른 사진의 역순 완료는 같은 도로 최신 요청의 실패 보류를 해제하지 않는다",async t=>{
  let current=page([status({analysis_result_id:"result-A",ai_color:"green"})]);
  const {store}=fixture(t,async()=>current);await store.start();
  const timers=[],events=[];let finishA;
  const gate=new Promise(resolve=>{finishA=resolve;});
  const api=createCctvPhotoApi({schedule:fn=>{timers.push(fn);return timers.length;},cancel(){},request:async(path,options)=>{
    if(path==="/analysis-jobs")return {job_id:`job-${options.body.photo_id}`,photo_id:options.body.photo_id,status:"queued"};
    if(path==="/analysis-jobs/job-A")return gate;
    if(path==="/analysis-jobs/job-B")return {job_id:"job-B",photo_id:"B",status:"failed"};
    if(path==="/photos/A")return {photo_id:"A",camera_id:"camera",road_segment_id:"r1",version:1,source_kind:"field_photo"};
    assert.fail(`unexpected ${path}`);
  }});
  t.after(()=>api.destroy());api.subscribeAnalysis(event=>{events.push(event);store.noteAnalysis(event);});
  const a={photoId:"A",roadId:"r1",version:1},b={photoId:"B",roadId:"r1",version:1};
  await api.analyze(a);const lateA=timers[0]();await api.analyze(b);await timers[1]();
  assert.equal(store.get("r1").road.analysis_state,"failed");
  finishA({job_id:"job-A",photo_id:"A",status:"succeeded",result:{status:"succeeded",publication_status:"published",analysis_result_id:"result-A"}});
  await lateA;
  assert.deepEqual(events.map(event=>event.requestSequence),[1,2,2,1]);
  assert.equal(store.get("r1").road.analysis_state,"failed","A의 늦은 성공으로 B의 실패를 지우지 않는다");
  store.noteAnalysis({type:"saved",photo:a});assert.equal(store.get("r1").road.analysis_state,"failed","뒤늦은 저장 알림도 덮지 않는다");
  store.noteAnalysis({photo:b,requestSequence:2,analysis:{status:"succeeded",result:{publication_status:"published",analysis_result_id:"result-B"}}});
  current=page([status({analysis_result_id:"result-B"})]);await store.refreshShared();
  assert.equal(store.get("r1").road.analysis_state,undefined);
  store.noteAnalysis({photo:a,requestSequence:1,analysis:{status:"failed"}});
  assert.equal(store.get("r1").road.analysis_state,undefined,"B 게시 뒤에도 A의 지연 이벤트는 무시한다");
});
