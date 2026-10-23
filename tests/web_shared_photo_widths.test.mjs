import test from "node:test";
import assert from "node:assert/strict";
import {createSharedPhotoWidths} from "../web/js/demo/shared-photo-widths.js";

const snapshot=observations=>({schema:"firelane.road-widths.v2",running:false,
  roads:observations.length ? [{road_id:"r1",status:"ready",observations}] : []});
function fixture(t,request){
  let login={token:"synthetic",dataset:"real"};
  const baseValue={connection:"online",source:"snapshot",road:{road_id:"r1",observations:[{photo_id:"old"}]}};
  const base={get:()=>baseValue,subscribe:()=>()=>{},start:async()=>{},stop(){}};
  const store=createSharedPhotoWidths({base,request,session:()=>login,serverSession:false,schedule:()=>1,cancel:()=>{}});
  t.after(()=>store.stop());
  return {store,baseValue,setSession:value=>{login=value;}};
}
test("DB의 현재 사진 결과를 복원하고 정적 사진은 등록되지 않은 도로에서 유지한다",async t=>{
  const photo={photo_id:"p1",road_id:"r1",status:"pending",width_m:null};
  const {store,baseValue}=fixture(t,async()=>snapshot([photo]));
  await store.start();
  assert.deepEqual(store.get("r1").road.observations,[photo]);
  assert.equal(store.get("r1").source,"live");
  assert.equal(store.get("r2"),baseValue);
});
test("서버 실패·잘못된 연결은 이전 성공이나 도면 폭으로 숨기지 않는다",async t=>{
  let response=snapshot([{photo_id:"p1",road_id:"r1",status:"pending"}]);
  const {store}=fixture(t,async()=>{if(response instanceof Error) throw response;return response;});
  await store.start();
  response=new Error("offline");await store.refreshShared();
  assert.equal(store.get("r1").connection,"unavailable");
  response=snapshot([{photo_id:"p1",road_id:"wrong"}]);await store.refreshShared();
  assert.equal(store.get("r1").connection,"unavailable");
});
test("토큰 해제·가상 자료 전환 뒤 늦게 도착한 실제 사진 결과를 반영하지 않는다",async t=>{
  let finish;
  const {store,baseValue,setSession}=fixture(t,()=>new Promise(resolve=>{finish=resolve;}));
  const loading=store.start();
  setSession({token:"synthetic-2",dataset:"simulation"});
  await store.refreshShared();
  finish(snapshot([{photo_id:"secret-photo",road_id:"r1"}]));
  await loading;
  assert.equal(store.get("r1"),baseValue);
  setSession(null);await store.refreshShared();
  assert.equal(store.get("r1"),baseValue);
});
test("새 사진 결과보다 늦게 끝난 이전 조회는 현재 DB 결과를 덮지 않는다",async t=>{
  let first;let calls=0;
  const {store}=fixture(t,async()=>++calls===1 ? new Promise(resolve=>{first=resolve;})
    : snapshot([{photo_id:"new",road_id:"r1",status:"pending"}]));
  const loading=store.start();await store.refreshShared();
  first(snapshot([{photo_id:"old",road_id:"r1",status:"estimated"}]));await loading;
  assert.equal(store.get("r1").road.observations[0].photo_id,"new");
});

test("서버 연결은 토큰 입력 없이 조회하고 정적 서버 404만 기존 기록을 유지한다",async t=>{
  const baseValue={connection:"online",source:"snapshot",road:null},calls=[];
  let response=Object.assign(new Error("not found"),{status:404});
  const store=createSharedPhotoWidths({base:{get:()=>baseValue,subscribe:()=>()=>{},start:async()=>{},stop(){}},
    session:()=>{throw new Error("브라우저 토큰을 읽지 않는다");},schedule:()=>1,cancel(){},
    request:async(path,options)=>{calls.push({path,options});if(response instanceof Error)throw response;return response;}});
  t.after(()=>store.stop());await store.start();
  assert.equal(calls[0].options.serverSession,true);assert.equal(store.get("r1"),baseValue);
  response=snapshot([{photo_id:"p1",road_id:"r1",status:"pending"}]);await store.refreshShared();
  assert.equal(store.get("r1").source,"live");
  response=Object.assign(new Error("not found"),{status:404});await store.refreshShared();
  assert.equal(store.get("r1").connection,"unavailable","한 번 연결된 서버의 실패는 과거 기록으로 숨기지 않는다");
});

test("로컬 첨부는 같은 도로의 다른 원본 사진을 보존하고 수정한 원본만 대체한다",async t=>{
  const baseRoad={road_id:"r1",observations:[
    {photo_id:"old-a",photo_url:"./assets/a.jpg",status:"estimated"},
    {photo_id:"old-b",photo_url:"./assets/b.jpg",status:"failed"},
  ]};
  let current={schema:"firelane.road-widths.v2",photo_storage:"browser",running:true,
    roads:[{road_id:"r1",observations:[{photo_id:"new-a",road_id:"r1",source_photo_ref:"assets/a.jpg",status:"pending"}]}]};
  const store=createSharedPhotoWidths({base:{get:id=>({connection:"online",running:false,road:id==="r1" ? baseRoad : null}),
    subscribe:()=>()=>{},start:async()=>{},stop(){}},request:async()=>current,schedule:()=>1,cancel(){}});
  t.after(()=>store.stop());await store.start();
  assert.deepEqual(store.get("r1").road.observations.map(p=>p.photo_id),["old-b","new-a"]);
  assert.equal(store.get("r1").road.status,"unavailable");
  current={...current,roads:[{road_id:"r2",observations:[{...current.roads[0].observations[0],road_id:"r2"}]}]};
  await store.refreshShared();
  assert.deepEqual(store.get("r1").road.observations.map(p=>p.photo_id),["old-b"]);
  assert.equal(store.get("r2").road.observations[0].photo_id,"new-a");
});
