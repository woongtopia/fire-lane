import test from "node:test";
import assert from "node:assert/strict";
import {createRealDispatchAnalysis,latestDirectionPhotos} from "../web/js/ui/real-dispatch-analysis.js";

const INCIDENT="00000000-0000-4000-8000-000000000001";
const destination={lon:126.93,lat:35.15};
const camera=(id,c=[126.93,35.15])=>({type:"Feature",properties:{cctv_site_id:id},geometry:{type:"Point",coordinates:c}});
const photo=(extra={})=>({shared:true,dataset:"real",sourceKind:"field_photo",siteId:"CCTV-a",roadId:"road-a",
  photoId:"photo-a",version:1,capturedTimestamp:"2026-11-10T01:00:00Z",...extra});
const input=(extra={})=>({incidentId:INCIDENT,destination:{...destination},vehicleProfileId:"pump_medium",observations:[],...extra});
const flush=async()=>{for(let n=0;n<6;n++)await new Promise(resolve=>setImmediate(resolve));};

function fixture({photos={"CCTV-a":[photo()]},cameras=[camera("CCTV-a")],analyze,meters=50}={}){
  const calls=[],lists=[],states=[],timers=[];
  const access={
    async list(siteId,{signal}){signal.throwIfAborted();lists.push(siteId);
      if(photos[siteId] instanceof Error)throw photos[siteId];return photos[siteId] ?? [];},
    async analyze(target,options){options.signal.throwIfAborted();calls.push({photoId:target.photoId,...options});
      return analyze ? analyze(target,options,calls.length) : {status:"queued",job_id:"job"};},
  };
  const api=createRealDispatchAnalysis({access,getCctvs:()=>cameras,distance:()=>meters,onState:state=>states.push(state),
    schedule:(fn,ms)=>{timers.push({fn,ms});return timers.length;},cancel(){}});
  return {api,calls,lists,states,timers};
}

test("real 출동은 도착지 150m 안 CCTV의 등록 사진을 신고와 방향에 연결해 한 번씩 분석 요청한다",async()=>{
  const f=fixture({cameras:[camera("CCTV-a"),camera("CCTV-b")],photos:{
    "CCTV-a":[photo({photoId:"old",capturedTimestamp:"2026-11-01T01:00:00Z"}),photo({photoId:"new"}),
      photo({photoId:"side",roadId:"road-b"}),photo({photoId:"sim",sourceKind:"simulation",dataset:"simulation"}),
      photo({photoId:"other-site",siteId:"CCTV-z"})],
    "CCTV-b":[]}});
  await f.api.update(input());
  assert.deepEqual(f.lists,["CCTV-a","CCTV-b"]);
  assert.deepEqual(f.calls.map(call=>[call.photoId,call.incidentId,call.directionId,call.vehicleProfileId]),
    [["new",INCIDENT,"road-a","pump_medium"],["side",INCIDENT,"road-b","pump_medium"]],
    "같은 CCTV·도로는 가장 최근 사진 한 장, 방향은 사진의 연결 도로");
  assert.equal(f.api.getState().status,"done");
  assert.match(f.api.getState().message,/등록 사진 2장 · 분석 요청 2장/);
  await f.api.update(input({observations:[{camera_id:"CCTV-a"}]}));
  assert.equal(f.calls.length,2,"같은 신고의 주기 조회는 다시 요청하지 않는다");
});

test("서버가 이 신고에서 이미 관측한 사진 버전은 다시 보내지 않는다",async()=>{
  const f=fixture({photos:{"CCTV-a":[photo(),photo({photoId:"photo-b",roadId:"road-b",version:2})]}});
  await f.api.update(input({observations:[{camera_id:"CCTV-a",direction_id:"road-b",road_segment_id:"road-b",photo_id:"photo-b",photo_version:2}]}));
  assert.deepEqual(f.calls.map(call=>call.photoId),["photo-a"]);
  assert.match(f.api.getState().message,/이미 접수 1장/);
});

test("대기 한도 거절은 같은 요청 신호로 기다렸다 다시 보내고 그 밖의 거절은 실패로 센다",async()=>{
  const f=fixture({photos:{"CCTV-a":[photo(),photo({photoId:"photo-b",roadId:"road-b"})]},
    analyze:(target,_options,count)=>{
      if(count===1)throw Object.assign(new Error("가득"),{code:"capacity_exceeded",status:429});
      if(target.photoId==="photo-b")throw Object.assign(new Error("권한 없음"),{code:"forbidden",status:403});
      return {status:"queued",job_id:"job"};
    }});
  const job=f.api.update(input());await flush();
  assert.equal(f.calls.length,1);assert.equal(f.timers.length,1);
  assert.match(f.api.getState().message,/순서를 기다립니다/);
  f.timers[0].fn();await job;
  assert.deepEqual(f.calls.map(call=>call.photoId),["photo-a","photo-a","photo-b"]);
  assert.equal(f.calls[0].signal,f.calls[1].signal,"재전송은 같은 실행으로 묶인다");
  assert.equal(f.api.getState().status,"partial");
  assert.match(f.api.getState().message,/분석 요청 1장 · 요청 실패 1장/);
});

test("대기 한도 거절이 세 번의 재시도 뒤에도 계속되면 남은 사진을 실패로 끝내고 이유를 알린다",async()=>{
  const f=fixture({photos:{"CCTV-a":[photo(),photo({photoId:"photo-b",roadId:"road-b"}),
    photo({photoId:"photo-c",roadId:"road-c"}),photo({photoId:"observed",roadId:"road-d"})]},
    analyze:target=>{
      if(target.photoId==="photo-b")throw Object.assign(new Error("가득"),{code:"capacity_exceeded",status:429});
      return {status:"queued",job_id:"job"};
    }});
  const dispatch=input({observations:[{camera_id:"CCTV-a",direction_id:"road-d",road_segment_id:"road-d",
    photo_id:"observed",photo_version:1}]});
  const job=f.api.update(dispatch);await flush();
  for(let retry=0;retry<3;retry++){
    assert.equal(f.api.getState().status,"running");
    assert.equal(f.timers.length,retry+1);
    assert.equal(f.timers[retry].ms,2000);
    f.timers[retry].fn();await flush();
  }
  assert.equal(f.api.getState().status,"partial","한도를 넘으면 더 기다리지 않고 종료한다");
  await job;
  assert.deepEqual(f.calls.map(call=>call.photoId),["photo-a","photo-b","photo-b","photo-b","photo-b"],
    "처음 요청과 재시도 세 번까지만 보내고 나머지 사진은 요청하지 않는다");
  assert.equal(f.timers.length,3,"재시도 한도 뒤 새 타이머를 만들지 않는다");
  const {total,requested,skipped,failed,message}=f.api.getState();
  assert.deepEqual({total,requested,skipped,failed},{total:4,requested:1,skipped:1,failed:2},
    "이미 접수한 사진은 한도 소진 뒤에도 실패로 바꾸지 않는다");
  assert.match(message,/분석 대기 한도/);
  assert.match(message,/3회/);
  assert.match(message,/분석 요청 1장 · 이미 접수 1장 · 요청 실패 2장/);
  await f.api.update(dispatch);
  assert.equal(f.calls.length,5,"같은 신고의 주기 조회로 한도에 걸린 요청을 다시 시작하지 않는다");
});

test("대기 한도 재시도는 사진마다 세 번까지 허용하고 마지막 재시도의 성공도 접수한다",async()=>{
  const attempts=new Map();
  const f=fixture({photos:{"CCTV-a":[photo(),photo({photoId:"photo-b",roadId:"road-b"})]},
    analyze:target=>{
      const count=(attempts.get(target.photoId) ?? 0)+1;attempts.set(target.photoId,count);
      if(count<=3)throw Object.assign(new Error("가득"),{code:"capacity_exceeded",status:429});
      return {status:"queued",job_id:"job"};
    }});
  const job=f.api.update(input());await flush();
  for(let retry=0;retry<6;retry++){
    assert.equal(f.timers.length,retry+1,"다음 사진도 자기 재시도 횟수를 갖는다");
    f.timers[retry].fn();await flush();
  }
  assert.equal(f.api.getState().status,"done");await job;
  assert.deepEqual([...attempts],[["photo-a",4],["photo-b",4]]);
  assert.equal(f.api.getState().requested,2);
  assert.equal(f.api.getState().failed,0);
  assert.equal(f.timers.length,6);
});

test("대상이 아니거나 상황을 끝내면 남은 요청을 보내지 않고, 끊긴 뒤 다시 시작하면 보낸 사진을 건너뛴다",async()=>{
  let release;
  const f=fixture({photos:{"CCTV-a":[photo(),photo({photoId:"photo-b",roadId:"road-b"})]},
    analyze:(target,options,count)=>count===2 ? new Promise((resolve,reject)=>{release=reject;
      options.signal.addEventListener("abort",()=>reject(new DOMException("취소됨","AbortError")));}) : {status:"queued",job_id:"job"}});
  const job=f.api.update(input());await flush();
  assert.equal(f.calls.length,2);
  release(new DOMException("취소됨","AbortError"));await job; // 도착지 변경 등 다른 곳의 분석 취소
  assert.equal(f.api.getState().status,"idle");
  await f.api.update(input());
  assert.deepEqual(f.calls.map(call=>call.photoId),["photo-a","photo-b","photo-b"],"먼저 접수한 사진은 다시 보내지 않는다");
  const g=fixture({analyze:(_target,options)=>new Promise((_resolve,reject)=>
    options.signal.addEventListener("abort",()=>reject(new DOMException("취소됨","AbortError"))))});
  const pending=g.api.update(input());await flush();
  await g.api.update(null);await pending;
  assert.equal(g.calls.length,1);assert.equal(g.calls[0].signal.aborted,true);
  await g.api.update(input({incidentId:"not-a-uuid"}));
  assert.equal(g.calls.length,1,"신고 ID가 없으면 요청하지 않는다");
});

test("150m 밖이거나 등록 사진이 없으면 요청 없이 이유를 알린다",async()=>{
  const far=fixture({meters:151});await far.api.update(input());
  assert.equal(far.lists.length,0);assert.match(far.api.getState().message,/등록된 CCTV가 없습니다/);
  const empty=fixture({photos:{}});await empty.api.update(input());
  assert.equal(empty.calls.length,0);assert.match(empty.api.getState().message,/등록된 현장 사진이 없습니다/);
  const broken=fixture({photos:{"CCTV-a":new Error("목록 실패")}});await broken.api.update(input());
  assert.equal(broken.api.getState().status,"error");assert.match(broken.api.getState().message,/목록을 읽지 못했습니다/);
});

test("방향 형식에 맞지 않는 도로 ID와 촬영 시각 없는 사진을 가린다",()=>{
  const chosen=latestDirectionPhotos([photo({photoId:"bad",roadId:"도로 1"}),
    photo({photoId:"untimed",capturedTimestamp:null}),photo({photoId:"timed"})],"CCTV-a");
  assert.deepEqual(chosen.map(item=>item.photoId),["timed"]);
});
