import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createCaptureExample} from "../web/js/ui/capture-example.js";
import {createDestinationCapture} from "../web/js/ui/destination-capture.js";

const data=JSON.parse(await readFile(new URL("../web/data/capture-request-example.json",import.meta.url),"utf8"));
const uid=n=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");
const cameraIds=[...new Set(data.directions.map(item=>item.camera_id))];
const clone=value=>structuredClone(value);
function fixture(options={}){
  let id=0,key=0,time=0;
  const fetches=[],api=createCaptureExample(clone(data),{
    createId:()=>uid(++id),now:()=>new Date(Date.UTC(2026,9,29)+time++*1000).toISOString(),
    fetchImpl:async path=>{fetches.push(path);throw new Error("예시 요청은 실제 서버에 전송하면 안 된다.");},...options});
  const body=extra=>({context_id:uid(1000),executor_tab_id:data.executor_tab_id,scenario_id:data.scenario_id,
    destination:clone(data.destination),radius_m:150,camera_ids:[cameraIds[0]],
    vehicle_profile_id:data.catalog.vehicle_profiles[0].id,config_id:data.catalog.analysis_configs[0].id,...extra});
  const post=(extra={},idempotencyKey="post-"+(++key))=>api.request("/capture-requests",
    {method:"POST",body:body(extra),idempotencyKey});
  const get=ack=>api.request("/capture-requests/"+ack.capture_request_id);
  const complete=async extra=>{const ack=await post(extra),running=await get(ack),completed=await get(ack);return {ack,running,completed};};
  const roads=()=>api.request("/roads/status",{query:{vehicle_profile_id:body().vehicle_profile_id}});
  return {api,body,post,get,complete,roads,fetches};
}

test("실제 예시 JSON으로 접수·사진 선표시·분석 완료·도로 결과를 서버 호출 없이 연결한다",async()=>{
  const rig=fixture(),body=rig.body(),ack=await rig.post();
  assert.deepEqual(ack,{capture_request_id:"example-capreq-1",context_id:body.context_id,status:"pending",version:1,
    status_path:"/api/v1/capture-requests/example-capreq-1"});
  const running=await rig.get(ack),pending=running.items[0];
  assert.equal(running.status,"running");assert.equal(running.version,2);
  for(const [key,value] of Object.entries(body))assert.deepEqual(running[key],value);
  assert.equal(pending.analysis_status,"pending");assert.ok(pending.photo_id);
  assert.equal(pending.analysis_result_id,null);assert.equal(pending.job_id,null);
  assert.equal(pending.analysis_photo_id,null);assert.ok(pending.captured_at);assert.ok(pending.scene_version);
  const photo=await rig.api.request("/photos/"+pending.photo_id);
  assert.equal(photo.camera_id,pending.camera_id);assert.equal(photo.road_segment_id,pending.road_segment_id);
  assert.equal(photo.source_kind,"simulation");assert.equal(photo.example,true);
  assert.deepEqual((await rig.roads()).items,[],"분석이 끝나기 전에는 도로 결과가 없다");

  const completed=await rig.get(ack),item=completed.items[0];
  assert.equal(completed.status,"completed");assert.equal(completed.version,3);
  assert.equal(item.photo_id,pending.photo_id);assert.equal(item.analysis_status,"succeeded");
  const job=await rig.api.request("/analysis-jobs/"+item.job_id);
  assert.equal(job.photo_id,item.photo_id);assert.equal(job.client_run_id,item.client_run_id);
  assert.equal(job.result.analysis_result_id,item.analysis_result_id);
  assert.equal(job.result.color,data.outcomes.clear.ai_color);
  assert.equal(job.result.free_width_m,data.outcomes.clear.free_width_m);
  const road=(await rig.roads()).items[0];
  assert.equal(road.analysis_result_id,item.analysis_result_id);assert.equal(road.ai_color,job.result.color);
  assert.equal(road.captured_at,item.captured_at);
  const again=await rig.get(ack);
  assert.equal(again.status,"completed");assert.equal(again.version,3);assert.deepEqual(again.items,completed.items);
  assert.deepEqual(rig.fetches,[]);
});

test("장애물 변경 회차는 새 결과를 만들고 같은 장면의 다음 회차는 원 분석 사진을 재사용한다",async()=>{
  const rig=fixture(),extra={camera_ids:cameraIds.slice(0,2)};
  const clear=(await rig.complete(extra)).completed;
  rig.api.setObstacle(true);
  const blocked=(await rig.complete(extra)).completed;
  const changed=blocked.items.find(item=>item.camera_id===cameraIds[0]);
  const before=clear.items.find(item=>item.camera_id===cameraIds[0]);
  assert.equal(changed.analysis_status,"succeeded");assert.notEqual(changed.photo_id,before.photo_id);
  assert.notEqual(changed.analysis_result_id,before.analysis_result_id);
  const job=await rig.api.request("/analysis-jobs/"+changed.job_id);
  assert.equal(job.result.color,data.outcomes.blocked.ai_color);
  assert.equal(job.result.free_width_m,data.outcomes.blocked.free_width_m);
  const unaffected=blocked.items.find(item=>item.camera_id===cameraIds[1]);
  assert.equal(unaffected.analysis_status,"reused");
  assert.equal(unaffected.analysis_photo_id,clear.items.find(item=>item.camera_id===cameraIds[1]).photo_id);

  const unchanged=(await rig.complete(extra)).completed;
  const reused=unchanged.items.find(item=>item.camera_id===cameraIds[0]);
  assert.equal(reused.analysis_status,"reused");assert.notEqual(reused.photo_id,changed.photo_id);
  assert.equal(reused.analysis_photo_id,changed.photo_id);assert.equal(reused.job_id,changed.job_id);
  assert.equal(reused.analysis_result_id,changed.analysis_result_id);
  const repeated=(await rig.complete(extra)).completed.items.find(item=>item.camera_id===cameraIds[0]);
  assert.equal(repeated.analysis_photo_id,changed.photo_id,"재사용 사진이 아닌 최초 분석 사진을 계속 가리킨다");
  assert.equal((await rig.api.request("/analysis-jobs/"+reused.job_id)).photo_id,changed.photo_id);
  const road=(await rig.roads()).items.find(item=>item.road_segment_id===changed.road_segment_id);
  assert.equal(road.ai_color,data.outcomes.blocked.ai_color);assert.equal(road.analysis_result_id,changed.analysis_result_id);
  assert.equal(road.captured_at,repeated.captured_at);assert.deepEqual(rig.fetches,[]);
});

test("한 CCTV의 여러 방향은 서로 다른 실행 ID와 사진을 만들고 방향별로 재사용한다",async()=>{
  const rig=fixture(),extra={camera_ids:[cameraIds[2]]};
  const first=(await rig.complete(extra)).completed,second=(await rig.complete(extra)).completed;
  assert.equal(first.items.length,2);
  assert.equal(new Set(first.items.map(item=>item.direction_id)).size,2);
  assert.equal(new Set([...first.items,...second.items].map(item=>item.client_run_id)).size,4);
  assert.equal(new Set(first.items.map(item=>item.photo_id)).size,2);
  assert.equal(new Set(first.items.map(item=>item.analysis_result_id)).size,2);
  for(const reused of second.items){
    const original=first.items.find(item=>item.direction_id===reused.direction_id);
    assert.equal(reused.analysis_status,"reused");assert.equal(reused.analysis_photo_id,original.photo_id);
    assert.equal(reused.analysis_result_id,original.analysis_result_id);
  }
});

test("예시 방향이 없는 CCTV는 이유가 있는 실패로 남고 일부·전체 실패를 구별한다",async()=>{
  const rig=fixture(),missing="CCTV-example-unavailable";
  const partial=(await rig.complete({camera_ids:[cameraIds[0],missing]})).completed;
  assert.equal(partial.status,"partial");
  const failed=partial.items.find(item=>item.camera_id===missing);
  assert.equal(failed.analysis_status,"failed");assert.equal(failed.direction_id,null);assert.equal(failed.road_segment_id,null);
  for(const field of ["photo_id","captured_at","scene_version","analysis_photo_id","job_id","analysis_result_id"])assert.equal(failed[field],null);
  assert.equal(failed.reason_code,"example_direction_missing");assert.ok(failed.reason_message);
  const allFailed=(await rig.complete({camera_ids:[missing]})).completed;
  assert.equal(allFailed.status,"failed");assert.equal(allFailed.items.length,1);
  assert.equal((await rig.roads()).items.length,1,"실패 항목은 도로 판정을 만들어 넣지 않는다");
});

test("취소는 버전을 확인하고 같은 재전송 키는 한 번만 적용하며 이후 조회로 분석을 진행하지 않는다",async()=>{
  const rig=fixture(),ack=await rig.post(),path="/capture-requests/"+ack.capture_request_id;
  const running=await rig.get(ack);
  await assert.rejects(rig.api.request(path,{method:"PUT",idempotencyKey:"cancel-1",body:{expected_version:1,status:"cancelled"}}),{status:409});
  const options={method:"PUT",idempotencyKey:"cancel-1",body:{expected_version:running.version,status:"cancelled"}};
  const cancelled=await rig.api.request(path,options);
  assert.equal(cancelled.status,"cancelled");assert.equal(cancelled.version,running.version+1);
  assert.deepEqual(await rig.api.request(path,options),cancelled);
  await assert.rejects(rig.api.request(path,{...options,body:{expected_version:cancelled.version,status:"cancelled"}}),{status:409});
  for(let i=0;i<3;i++){
    const current=await rig.get(ack);
    assert.equal(current.status,"cancelled");assert.equal(current.version,cancelled.version);
    assert.equal(current.items[0].analysis_status,"pending");assert.equal(current.items[0].analysis_result_id,null);
  }
  assert.deepEqual((await rig.roads()).items,[]);
});

test("POST 재전송은 같은 접수 응답을 주고 같은 키의 다른 입력과 잘못된 예시 설정을 거부한다",async()=>{
  const rig=fixture(),first=await rig.post({},"same-post");
  await rig.get(first);await rig.get(first);
  assert.deepEqual(await rig.post({},"same-post"),first);
  await assert.rejects(rig.post({context_id:uid(2000)},"same-post"),{status:409});
  await assert.rejects(rig.post({scenario_id:"other-scenario"}),{status:422});
  await assert.rejects(rig.post({executor_tab_id:"other-tab"}),{status:422});
  await assert.rejects(rig.api.request("/capture-requests",{method:"POST",body:rig.body()}),{status:400});
  const next=await rig.post();
  assert.notEqual(next.capture_request_id,first.capture_request_id);
});

test("취소 신호·지원하지 않는 방법·잘못된 취소 입력으로 회차가 진행되지 않는다",async()=>{
  const rig=fixture(),controller=new AbortController();controller.abort();
  await assert.rejects(rig.api.request("/capture-requests",
    {method:"POST",body:rig.body(),idempotencyKey:"aborted",signal:controller.signal}),{name:"AbortError"});
  const ack=await rig.post(),path="/capture-requests/"+ack.capture_request_id;
  assert.equal(ack.capture_request_id,"example-capreq-1");
  for(const method of ["POST","DELETE","PATCH"])await assert.rejects(rig.api.request(path,{method}),{status:405});
  await assert.rejects(rig.api.request(path,{method:"PUT",body:{expected_version:1,status:"cancelled"}}),{status:400});
  await assert.rejects(rig.api.request(path,{method:"PUT",idempotencyKey:"invalid",body:{expected_version:1,status:"completed"}}),{status:422});
  const running=await rig.get(ack);
  assert.equal(running.version,2);assert.equal(running.items[0].analysis_status,"pending");
  assert.deepEqual(rig.fetches,[]);
});

test("새 context·차량·분석 설정은 이전 결과를 재사용하지 않는다",async()=>{
  for(const extra of [{context_id:uid(2000)},{vehicle_profile_id:"vehicle-other"},{config_id:"config-other"}]){
    const rig=fixture(),first=(await rig.complete()).completed.items[0];
    const next=(await rig.complete(extra)).completed.items[0];
    assert.equal(next.analysis_status,"succeeded");assert.equal(next.analysis_photo_id,null);
    assert.notEqual(next.analysis_result_id,first.analysis_result_id);
  }
});

test("응답 객체 변경이 저장 상태에 영향을 주지 않고 원본 이미지는 지정된 예시 자원으로만 연다",async()=>{
  const fetched=[],released=[],rig=fixture({fetchImpl:async path=>{fetched.push(path);return {ok:true,blob:async()=>new Blob(["example"])};},
    urlApi:{createObjectURL:blob=>{assert.equal(blob.size,7);return "blob:example";},revokeObjectURL:url=>released.push(url)}});
  const {completed}=await rig.complete(),item=completed.items[0];
  const photo=await rig.api.request("/photos/"+item.photo_id);photo.label="changed";
  assert.notEqual((await rig.api.request("/photos/"+item.photo_id)).label,"changed");
  const catalog=await rig.api.request("/catalog");catalog.vehicle_profiles.length=0;
  assert.equal((await rig.api.request("/catalog")).vehicle_profiles.length,1);
  const source=await rig.api.loadSource({photoId:photo.photo_id,version:photo.version});
  assert.deepEqual(fetched,[data.outcomes.clear.image]);assert.equal(source.url,"blob:example");
  source.release();assert.deepEqual(released,["blob:example"]);
  await assert.rejects(rig.api.loadSource({photoId:photo.photo_id,version:photo.version+1}),{status:404});
});

test("도착지 controller가 예시의 사진 선표시·다방향 완료·실패 응답을 계약대로 받아들인다",async t=>{
  const rig=fixture(),rounds=[],timers=new Map();let timerId=0,id=5000;
  const selected=[...cameraIds,"CCTV-example-unavailable"];
  const controller=createDestinationCapture({request:rig.api.request,
    getCctvs:()=>selected.map(id=>({properties:{cctv_site_id:id},geometry:{type:"Point",coordinates:[data.destination.lon,data.destination.lat]}})),
    distance:()=>0,createId:()=>uid(++id),schedule:(fn,ms)=>{timers.set(++timerId,{fn,ms});return timerId;},cancel:key=>timers.delete(key),
    onRound:round=>rounds.push(round)});
  t.after(()=>controller.destroy());
  await controller.update({enabled:true,mode:"shared",dataset:"simulation",destination:data.destination,
    scenarioId:data.scenario_id,executorTabId:data.executor_tab_id,
    vehicleProfileId:data.catalog.vehicle_profiles[0].id,configId:data.catalog.analysis_configs[0].id});
  assert.equal(controller.getState().status,"running");
  assert.equal(rounds[0].items.filter(item=>item.photo_id).length,4);
  const poll=[...timers].find(([,timer])=>timer.ms===2000);
  assert.ok(poll);timers.delete(poll[0]);await poll[1].fn();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(controller.getState().status,"partial");assert.equal(rounds.length,2);
  assert.equal(rounds[1].items.filter(item=>item.analysis_status==="succeeded").length,4);
  assert.equal(rounds[1].items.filter(item=>item.analysis_status==="failed").length,1);
  assert.deepEqual(rig.fetches,[]);
});
