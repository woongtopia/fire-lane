import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {blockedIncidentRoads,createSharedIncident,dispatchDefinition,incidentRoadColors} from "../web/js/shared-incident.js";
import {createSharedIncidentPanel} from "../web/js/ui/shared-incident-panel.js";
import {createSharedReviewQuestion} from "../web/js/ui/shared-review-question.js";
const {JSDOM}=createRequire(import.meta.url)("jsdom");

test("출동 조회 한 건에서 방향별 최신 사진과 확정 차단 목록을 구분하고 잘못된 응답은 거부한다",async()=>{
  const observation={camera_id:"camera-a",direction_id:"north",road_segment_id:"road-a",
    photo_id:"photo-a",photo_version:1,ai_color:"red",analysis_result_id:"result-a",free_width_m:1.4};
  const first={...base,direction_observations:[observation],confirmed_roads:[
    {road_segment_id:"road-a",color:"green"},{road_segment_id:"road-b",color:"red"}]};
  let reply=first;
  const store=createSharedIncident({request:async()=>reply});
  await store.open(id,"real");
  assert.equal(store.state().snapshot.direction_observations[0].ai_color,"red");
  assert.deepEqual(blockedIncidentRoads(store.state().snapshot),["road-b"]);
  assert.deepEqual(blockedIncidentRoads({...first,judgments:[
    {...row,road_segment_id:"road-b",status:"needs_review",decision:"passable"},
    {...row,road_segment_id:"road-c",status:"active",decision:"impassable"}]}),["road-c"]);
  for(const invalid of [{...first,confirmed_roads:undefined},{...first,direction_observations:[observation,observation]},
    {...first,direction_observations:[{...observation,photo_version:0}]},{...first,confirmed_roads:[]}]){
    reply=invalid;await assert.rejects(store.refresh());
    assert.equal(store.state().online,false);
    assert.deepEqual(store.state().snapshot.confirmed_roads,first.confirmed_roads);
  }
  reply={...first,confirmed_roads:[],direction_observations:[{...observation,
    photo_id:"failed-photo",ai_color:null,analysis_result_id:null,free_width_m:null}]};
  await store.refresh();
  assert.deepEqual(blockedIncidentRoads(store.state().snapshot),[]);
  assert.equal(incidentRoadColors(store.state().snapshot).get("road-a"),"unknown");
});

test("첫 불가는 즉시 제외하고 첫 가능·주의 응답부터 해당 색으로 경로 후보에 복원한다",async()=>{
  const road="road-a";
  const snapshot=(color,width)=>({...base,confirmed_roads:[{road_segment_id:road,color}],
    direction_observations:[{camera_id:"camera-a",direction_id:"north",road_segment_id:road,
      photo_id:`photo-${color}`,photo_version:1,ai_color:color,analysis_result_id:`result-${color}`,free_width_m:width}]});
  for(const [color,width] of [["yellow",2.6],["green",3.5]]){
    let reply=snapshot("red",1.4);
    const store=createSharedIncident({request:async()=>reply});
    await store.open(id,"real");
    assert.equal(incidentRoadColors(store.state().snapshot).get(road),"red");
    assert.deepEqual(blockedIncidentRoads(store.state().snapshot),[road]);
    reply=snapshot(color,width);
    await store.refresh();
    assert.equal(incidentRoadColors(store.state().snapshot).get(road),color);
    assert.deepEqual(blockedIncidentRoads(store.state().snapshot),[]);
  }
});
const id="3adbd430-d917-4996-883f-b5b287292e59";
const selection={mode:"shared",dataset:"real",vehicle:{widthSource:"catalog",id:"team"},
  from:{name:"출발",c:[126.91,35.15]},to:{name:"도착",c:[126.92,35.15],roadC:[126.921,35.15]}};
const base={...dispatchDefinition(selection),incident_id:id,dataset:"real",judgments:[],latest_capture:null};
const row={judgment_id:"judgment-one",road_segment_id:"road-a",vehicle_profile_id:"team",photo_id:"photo-a",photo_version:1,
  version:1,status:"active",decision:"passable",reason:"관제자 확인",created_at:"2026-11-06T00:00:00Z",updated_at:"2026-11-06T00:00:00Z"};
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};

test("회차와 신고·버전이 일치해야 확정 도로색을 경로 계측에 넘긴다",async()=>{
  const ref={capture_request_id:"capture-1",context_id:id,version:3};
  const round={...ref,incident_id:id},signal=new AbortController().signal;
  const current={...base,dataset:"simulation",scenario_id:"scene",direction_observations:[],confirmed_roads:[],latest_capture:ref};
  let reply={...current,latest_capture:null};
  const store=createSharedIncident({request:async()=>reply});
  await store.open(id,"simulation");
  for(const updated of [{...ref,version:2},{...ref,version:"3"},{...ref,context_id:"other"},{...ref,capture_request_id:"capture-2"}]){
    reply={...current,latest_capture:updated};
    await assert.rejects(store.refreshForRound(round,signal),/도로 확정 판정/);
  }
  const pending=deferred();
  reply=pending.promise;
  const delayed=store.refreshForRound(round,signal);
  store.reset();pending.resolve(current);
  await assert.rejects(delayed,/현재 공용 신고/);
  assert.equal(store.state().snapshot,null);
});

test("상황 종료 전에 접수한 늦은 신고 조회는 재개 후의 도로 확정을 되돌리지 않는다",async()=>{
  const late=deferred(),start={...base,confirmed_roads:[],direction_observations:[]};
  const closed={...start,confirmed_roads:[{road_segment_id:"road-a",color:"red"}]};
  const replies=[start,late.promise,closed];
  const store=createSharedIncident({request:async()=>replies.shift()});
  await store.open(id,"real");
  const oldRead=store.refresh();
  store.cancelRefresh();
  await store.refresh();
  late.resolve(start);
  assert.equal(await oldRead,null);
  assert.deepEqual(blockedIncidentRoads(store.state().snapshot),["road-a"]);
});

test("통신이 늦어도 현재 신고와 최신 슬롯 버전을 보존하며 저장 응답 전에는 승인하지 않는다",async()=>{
  const responses=[],calls=[];
  const store=createSharedIncident({request:async(p,opts)=>{calls.push([p,opts]);return responses.shift()();},makeId:()=>id});
  responses.push(()=>base);await store.create("real",dispatchDefinition(selection));
  assert.equal(calls[0][1].method,"PUT");
  const old=deferred(),save=deferred();responses.push(()=>old.promise,()=>save.promise);
  const read=store.refresh(),write=store.save({road_segment_id:"road-a",expected_version:0,decision:"passable",photo_id:"photo-a",photo_version:1});
  assert.equal(store.current("road-a"),null);save.resolve(row);await write;
  assert.equal(store.current("road-a").judgment_id,row.judgment_id);
  old.resolve(base);await read;
  assert.equal(store.current("road-a").decision,"passable","서버 저장 전 시작한 조회로 판단을 지우지 않는다");
  responses.push(()=>({...base,judgments:[{...row,version:2,status:"needs_review"}]}));await store.refresh();
  assert.equal(store.current("road-a").status,"needs_review");
  const stale=deferred();responses.push(()=>stale.promise);const wrong=store.refresh();store.reset();stale.resolve(base);
  await wrong;assert.equal(store.state().snapshot,null);
});

test("같은 신고 링크의 위치·차량과 재검토 요구는 복원하되 공용 신고 구역·재확인 목록은 표시하지 않는다",async t=>{
  const dom=new JSDOM('<section id="panel"></section>',{url:`https://test.invalid/gis/?incident=${id}&incidentDataset=real`});
  const w=dom.window,calls=[],bound=[],review=[],restored=[];let input={...selection,to:null};
  const pending={...row,status:"needs_review",version:2};
  const store=createSharedIncident({request:async(path,opts)=>{calls.push({path,...opts});return {...base,judgments:[pending]};}});
  const panel=createSharedIncidentPanel({host:w.document.getElementById("panel"),browser:w,store,input:()=>input,
    restore:async snap=>{restored.push(snap);input=selection;},onBound:id=>bound.push(id),
    onSnapshot(){},onReview:r=>review.push(r)});
  t.after(()=>{panel.destroy();w.close();});
  await panel.sync();
  assert.equal(bound.at(-1),id);assert.equal(store.state().observer,true);
  assert.deepEqual(restored[0].destination_road,selection.to.roadC);
  assert.equal(store.current("road-a").status,"needs_review","지도 CCTV와 사진창에서 재판단할 근거는 보존한다");
  assert.equal(w.document.querySelector("[data-review],[data-copy],[data-link]"),null);
  assert.equal(w.document.getElementById("panel").hidden,true,"정상 연결에는 별도 안내 구역이 없다");
  assert.deepEqual(review,[]);
  assert.equal(calls.length,1);assert.equal(calls[0].method,undefined);
});

test("출동 연결 오류에만 경고를 표시하고 버튼 없이 자동으로 다시 시도해 복구 뒤 숨긴다",async t=>{
  const dom=new JSDOM('<section id="panel"></section>',{url:"https://test.invalid/gis/",pretendToBeVisual:true}),w=dom.window;
  let failed=true,calls=0;
  const store=createSharedIncident({makeId:()=>id,request:async()=>{
    calls++;if(failed)throw new Error("출동 정보를 불러오지 못했습니다.");return base;
  }});
  const host=w.document.getElementById("panel");
  const panel=createSharedIncidentPanel({host,browser:w,store,input:()=>selection,pollMs:20,
    restore(){},onBound(){},onSnapshot(){}});
  t.after(()=>{panel.destroy();w.close();});
  assert.equal(host.hidden,true,"연결 전에는 불필요한 내부 안내를 표시하지 않는다");
  await panel.sync();
  assert.equal(host.hidden,false);assert.match(host.textContent,/출동 정보를 불러오지 못했습니다/);
  assert.ok(host.querySelector("[data-message] svg"),"경고 표시를 문구 앞에 둔다");
  assert.equal(host.querySelector("[data-retry]"),null,"다시 연결 버튼은 두지 않는다");
  // 서버가 계속 실패하는 동안에도 사람이 누르지 않아도 다시 시도한다.
  await new Promise(resolve=>setTimeout(resolve,70));
  assert.ok(calls>=2,"실패 뒤 자동으로 다시 요청한다");assert.equal(host.hidden,false);
  failed=false;await new Promise(resolve=>setTimeout(resolve,70));
  assert.equal(panel.boundId(),id);assert.equal(host.hidden,true);
});

test("잘못된 신고 링크에서도 오류를 알리고 새 출동으로 복구할 수 있다",async t=>{
  const dom=new JSDOM('<section></section>',{url:"https://test.invalid/gis/?incident=invalid&incidentDataset=real"}),w=dom.window;
  const store=createSharedIncident({makeId:()=>id,request:async()=>base}),host=w.document.querySelector("section");
  const panel=createSharedIncidentPanel({host,browser:w,store,input:()=>selection,
    restore(){},onBound(){},onSnapshot(){}});
  t.after(()=>{panel.destroy();w.close();});
  await panel.sync();assert.equal(host.hidden,false);assert.match(host.textContent,/올바른 신고 링크/);
  host.querySelector("[data-leave]").click();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(panel.boundId(),id);assert.equal(host.hidden,true);
  assert.equal(new URL(w.location.href).searchParams.get("incident"),id);
});

test("출발·도착 입력 전 안내는 숨기되 출동 연결을 막는 차량 설정 오류는 표시한다",async t=>{
  const dom=new JSDOM('<section></section>',{url:"https://test.invalid/gis/"}),w=dom.window;
  let input={...selection,to:null,registered:false};
  const store=createSharedIncident({makeId:()=>id,request:async()=>base}),host=w.document.querySelector("section");
  const panel=createSharedIncidentPanel({host,browser:w,store,input:()=>input,
    restore(){},onBound(){},onSnapshot(){}});
  t.after(()=>{panel.destroy();w.close();});
  await panel.sync();assert.equal(host.hidden,true);
  input={...input,to:selection.to};await panel.sync();
  assert.equal(host.hidden,false);assert.match(host.textContent,/서버에 등록된 기준 차량/);
  assert.ok(host.querySelector("[data-message] svg"),"경고 표시를 문구 앞에 둔다");
  input={...input,registered:true};await panel.sync();
  assert.equal(panel.boundId(),id);assert.equal(host.hidden,true);
});

test("입력 변경 중 옛 신고 PUT이 끝나도 선택된 신고의 ID·URL을 오염시키지 않는다",async t=>{
  const dom=new JSDOM('<section id="panel"></section>',{url:"https://test.invalid/gis/"}),w=dom.window;
  let input=structuredClone(selection),n=0;const old=deferred(),next="2b06677d-3690-43bb-9027-f2d61c312f03";
  const store=createSharedIncident({makeId:()=>++n===1?id:next,request:async(url,opts)=>url.endsWith(id) ? old.promise
    : {...opts.body,dataset:"real",incident_id:next,judgments:[]}});
  const bound=[];
  const panel=createSharedIncidentPanel({host:w.document.querySelector("section"),browser:w,store,input:()=>input,
    restore(){},onBound:x=>bound.push(x),onSnapshot(){},onReview(){}});
  t.after(()=>{panel.destroy();w.close();});
  const first=panel.sync();input={...input,to:{...input.to,c:[126.93,35.15]}};
  await panel.sync({user:true});old.resolve(base);await first;
  assert.equal(panel.boundId(),next);assert.equal(new URL(w.location.href).searchParams.get("incident"),next);
  assert.equal(bound.includes(id),false);
});

test("공유 신고가 있는 동안만 주기적으로 조회하고 해제 뒤 늦게 끝난 요청은 타이머를 다시 만들지 않는다",async t=>{
  const dom=new JSDOM("<section></section>",{url:"https://test.invalid/gis/",pretendToBeVisual:true});
  const w=dom.window,timers=new Map(),calls=[],late=deferred();
  let input={...selection,to:null},timerId=0;
  w.setTimeout=callback=>{timers.set(++timerId,callback);return timerId;};
  w.clearTimeout=id=>timers.delete(id);
  function tick(){
    assert.equal(timers.size,1);
    const [[id,callback]]=timers;
    timers.delete(id);
    return callback();
  }
  const store=createSharedIncident({makeId:()=>id,request:async(path,{method="GET"})=>{
    calls.push(method);
    return calls.length===4 ? late.promise : base;
  }});
  const panel=createSharedIncidentPanel({host:w.document.querySelector("section"),browser:w,store,input:()=>input,
    restore(){},onBound(){},onSnapshot(){},onReview(){}});
  t.after(()=>{panel.destroy();w.close();});
  await panel.sync();
  assert.equal(timers.size,0,"출발·도착을 정하지 않은 기본 GIS에는 반복 조회가 없다");
  input=selection;
  await panel.sync();
  await tick();
  assert.deepEqual(calls,["PUT","GET"]);
  panel.pause();
  assert.equal(timers.size,0);
  panel.resume();
  await panel.sync();
  assert.deepEqual(calls,["PUT","GET","GET"],"재개하면 같은 신고를 바로 갱신한다");
  const read=tick();
  input={...selection,to:null};
  await panel.sync();
  assert.equal(timers.size,0);
  late.resolve(base);
  await read;
  assert.equal(panel.boundId(),null);
  assert.equal(timers.size,0);
});

test("닫힌 사진창과 별개로 재검토가 요구된 실제 근거 버전을 띄우고 다시 고른 판단을 서버에 전송한다",async t=>{
  const dom=new JSDOM('<body></body>'),doc=dom.window.document;
  dom.window.HTMLImageElement.prototype.decode=async()=>{};
  const pending={...row,status:"needs_review",version:2,review_photo_id:"photo-new",review_photo_version:3,camera_id:"camera-a",
    direction_id:null,capture_request_id:null};
  const sent=[],calls=[];
  const store={state:()=>({snapshot:base}),current:()=>pending,save:async body=>{sent.push(body);return row;}};
  const request=async(path,opts)=>{
    calls.push([path,opts]);
    if(path.endsWith("/content"))return new Blob(["image"]);
    return {photo_id:"photo-new",version:3,camera_id:"camera-a",road_segment_id:"road-a"};
  };
  const ui=createSharedReviewQuestion({document:doc,store,request,proof:{inspect:async()=>({status:{version:7,analysis_result_id:null}})}});
  t.after(()=>{ui.close();dom.window.close();});await ui.open(pending);
  assert.equal(doc.querySelector("img").hidden,false);assert.equal(doc.querySelector("fieldset").disabled,false);
  assert.equal(calls[1][1].query.version,3);
  t.mock.timers.enable({apis:["setTimeout"]});
  doc.querySelector('button[value="impassable"]').click();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(sent[0].photo_id,"photo-new");assert.equal(sent[0].photo_version,3);assert.equal(sent[0].decision,"impassable");
  assert.equal(sent[0].expected_judgment_id,row.judgment_id);assert.equal(sent[0].expected_version,2);assert.equal(sent[0].expected_status_version,7);
  assert.equal(sent[0].reason,"관제자 확인","사유 입력 없이 기본 사유로 저장한다(#474)");assert.equal(doc.querySelector("[data-note]"),null);
  assert.equal(doc.querySelector("h2").textContent,"통행 판단 재확인");
  assert.equal(doc.querySelector("[data-reason],[data-new-value],.shared-review-verdicts,.cctv-photo-facts"),null,
    "이전 판단·AI 판정 줄은 두지 않는다(2026-11-13 제거)");
  const toast=doc.querySelector(".cctv-photo-review-toast");
  assert.equal(toast.hidden,false,"저장에 성공하면 사진창과 같은 반영 알림을 보인다");
  assert.equal(toast.textContent,"선택이 경로에 반영되었습니다");assert.ok(doc.querySelector("dialog"));
  t.mock.timers.tick(1000);
  assert.equal(doc.querySelector("dialog"),null,"알림 1초 뒤 창을 닫는다");
});

test("현장 재판단은 같은 방향의 최신 사진을 검토하고 다른 방향의 도로 게시값을 대신 저장하지 않는다",async t=>{
  const dom=new JSDOM("<body></body>"),doc=dom.window.document;
  dom.window.HTMLImageElement.prototype.decode=async()=>{};
  const pending={...row,status:"needs_review",version:2,camera_id:"camera-a",direction_id:"north",
    review_photo_id:"earlier",review_photo_version:1,review_request_id:null,capture_request_id:null};
  const observed={camera_id:"camera-a",road_segment_id:row.road_segment_id,direction_id:"north",photo_id:"photo-new",photo_version:3,
    analysis_result_id:"result-north",ai_color:"yellow",free_width_m:2.61};
  const snapshot={...base,direction_observations:[{...observed,direction_id:"south",analysis_result_id:"result-south"},observed]};
  const writes=[],listeners=new Set();
  const store={state:()=>({snapshot}),current:()=>pending,save:async body=>writes.push(body),
    subscribe:fn=>{listeners.add(fn);return ()=>listeners.delete(fn);}};
  const request=async path=>path.endsWith("/content") ? new Blob(["image"]) : {photo_id:"photo-new",version:3,camera_id:"camera-a",road_segment_id:row.road_segment_id};
  const ui=createSharedReviewQuestion({document:doc,store,request,proof:{inspect:async target=>{
    assert.equal(target.directionObservation,observed);
    return {status:{version:9,analysis_result_id:"result-south"}};
  }}});
  t.after(()=>{ui.close();dom.window.close();});await ui.open(pending);
  assert.equal(doc.querySelector("[data-status]").textContent,"","판단 준비가 끝나면 안내 문구를 두지 않는다");
  doc.querySelector('button[value="passable"]').click();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(writes[0].photo_id,"photo-new");assert.equal(writes[0].photo_version,3);
  assert.equal(writes[0].based_on_analysis_result_id,"result-north");
  assert.equal(writes[0].direction_id,"north");assert.equal(writes[0].capture_request_id,null);
  await ui.open(pending);
  snapshot.direction_observations[1]={...observed,photo_id:"photo-next",analysis_result_id:null,ai_color:null,free_width_m:null};
  for(const notify of listeners)notify();
  assert.equal(doc.querySelector("fieldset").disabled,true);
  assert.equal(doc.querySelector("img").hidden,true);
  await ui.open(pending);
  assert.equal(doc.querySelector("fieldset").disabled,true);
  assert.match(doc.querySelector("[data-status]").textContent,/방향에서 확인한 최신 사진/);
});

function simulationQuestion(t){
  const dom=new JSDOM("<body></body>"),doc=dom.window.document;
  dom.window.HTMLImageElement.prototype.decode=async()=>{};
  const questionRow={...row,status:"needs_review",version:2,camera_id:"camera-a",direction_id:"north",
    capture_request_id:"capture-a",review_request_id:"capture-c",review_photo_id:"photo-c",review_photo_version:1,
    review_analysis_result_id:"result-c",review_ai_color:"red",review_free_width_m:1.1};
  const at="2026-11-06T10:00:00Z",scene="ver-d",calls=[],writes=[],listeners=new Set();
  const ref={capture_request_id:"capture-d",context_id:"context",version:2};
  const snapshot={...base,dataset:"simulation",scenario_id:"scenario",latest_capture:ref};
  const item={camera_id:"camera-a",road_segment_id:"road-a",direction_id:"north",photo_id:"photo-d",captured_at:at,
    scene_version:scene,analysis_status:"succeeded",analysis_result_id:"result-d",job_id:"job-d",client_run_id:"run-d"};
  const capture={...ref,status:"completed",incident_id:id,scenario_id:"scenario",config_id:"cfg",vehicle_profile_id:"team",items:[item]};
  const raw={photo_id:"photo-d",version:4,camera_id:"camera-a",road_segment_id:"road-a",source_kind:"simulation",scene_version:scene,
    scenario_id:"scenario",captured_at:at};
  const result={analysis_result_id:"result-d",road_segment_id:"road-a",config_id:"cfg",vehicle_profile_id:"team",status:"succeeded",
    publication_status:"published",vehicle_width_state:"confirmed",vehicle_width_m:2.5,passage_deduction_state:"applied",
    color:"green",raw_free_width_m:4.2,free_width_m:3.9};
  const store={state:()=>({snapshot}),current:()=>questionRow,refresh:async()=>snapshot,
    subscribe:fn=>{listeners.add(fn);return ()=>listeners.delete(fn);},save:async body=>{writes.push(body);}};
  const request=async(path,options)=>{
    calls.push(path);
    if(path==="/capture-requests/capture-d")return capture;
    if(path==="/photos/photo-d")return raw;
    if(path==="/photos/source-photo")return {...raw,photo_id:"source-photo"};
    if(path==="/photos/photo-d/content"){assert.equal(options.query.version,4);return new Blob(["synthetic D"]);}
    if(path==="/analysis-jobs/job-d")return {job_id:"job-d",photo_id:item.analysis_photo_id ?? "photo-d",version:4,client_run_id:"run-d",status:"succeeded",result};
    throw Error(`현재 D 대신 다른 사진을 조회했습니다. ${path}`);
  };
  const ui=createSharedReviewQuestion({document:doc,store,request,proof:{inspect:async target=>{
    assert.equal(target.photo.photoId,"photo-d");return {status:{version:8,analysis_result_id:"other-direction"},writeError:null};
  }}});
  t.after(()=>{ui.close();dom.window.close();});
  return {doc,ui,questionRow,snapshot,capture,item,result,calls,writes,store,emit:()=>{for(const listener of listeners)listener();}};
}
test("재검토 C 다음 D가 있으면 D의 사진·방향별 새 통행값을 표시하고 D의 결과 ID로 재판단한다",async t=>{
  const {ui,doc,questionRow,calls,writes,store,emit}=simulationQuestion(t);
  store.save=async body=>{writes.push(body);questionRow.status="active";emit();};
  await ui.open(questionRow);
  assert.equal(doc.querySelector("fieldset").disabled,false);
  assert.ok(!calls.includes("/photos/photo-c") && !calls.includes("/capture-requests/capture-c"));
  doc.querySelector('button[value="passable"]').click();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(writes[0].based_on_analysis_result_id,"result-d");assert.equal(writes[0].capture_request_id,"capture-d");
  assert.equal(writes[0].photo_id,"photo-d");assert.equal(writes[0].photo_version,4);assert.equal(writes[0].expected_version,2);
  assert.equal(doc.querySelector(".cctv-photo-review-toast").hidden,false,"내 저장으로 판단이 바뀌어도 반영 알림 전에 창을 닫지 않는다");
});
test("D가 이전 방향의 history_only 분석을 재사용하면 D 원본을 보여주고 통행값을 미확인으로 둔 채 서버가 등록을 검증한다",async t=>{
  const {ui,doc,questionRow,item,result,calls,store}=simulationQuestion(t);
  Object.assign(item,{analysis_status:"reused",analysis_photo_id:"source-photo"});
  Object.assign(result,{publication_status:"history_only",publication_reason_code:"superseded_input"});
  let sent;store.save=async body=>{sent=body;throw new Error("원본 방향의 재사용 검증 실패");};
  await ui.open(questionRow);
  assert.equal(doc.querySelector("img").hidden,false);assert.equal(doc.querySelector("fieldset").disabled,false);
  assert.ok(calls.includes("/photos/source-photo"));assert.ok(!calls.includes("/photos/photo-c"));
  doc.querySelector('button[value="impassable"]').click();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(sent.photo_id,"photo-d");assert.equal(sent.capture_request_id,"capture-d");assert.equal(sent.based_on_analysis_result_id,"result-d");
  assert.match(doc.querySelector("[data-status]").textContent,/재사용 검증 실패/);assert.ok(doc.querySelector("dialog"));
  assert.equal(doc.querySelector(".cctv-photo-review-toast").hidden,true,"저장에 실패하면 반영 알림을 보이지 않는다");
});
test("D의 방향 사진이 아직 없거나 분석이 실패하면 C 값을 대신 보여주지 않고 최신 조회 뒤에만 저장할 수 있다",async t=>{
  const {ui,doc,questionRow,snapshot,capture,item,writes,emit}=simulationQuestion(t);
  capture.items=[];await ui.open(questionRow);
  assert.match(doc.querySelector("[data-status]").textContent,/같은 방향의 사진/);
  assert.equal(doc.querySelector("fieldset").disabled,true);assert.equal(doc.querySelector("img").hidden,true);
  item.analysis_status="failed";capture.items=[item];await ui.open(questionRow);
  assert.equal(doc.querySelector("img").hidden,false);assert.equal(doc.querySelector("fieldset").disabled,true);
  assert.match(doc.querySelector("[data-status]").textContent,/분석이 아직 확인되지/);
  assert.equal(doc.querySelector("[data-refresh],[data-revoke],footer"),null,"하단의 다시 확인·철회 버튼은 두지 않는다(2026-11-13 제거)");
  item.analysis_status="succeeded";await ui.open(questionRow);
  assert.equal(doc.querySelector("fieldset").disabled,false);
  snapshot.latest_capture={...snapshot.latest_capture,capture_request_id:"capture-e"};
  emit();assert.equal(doc.querySelector("fieldset").disabled,true);
  assert.equal(doc.querySelector("img").hidden,true);
  assert.equal(writes.length,0);
  questionRow.status="revoked";emit();assert.equal(doc.querySelector("dialog"),null,"다른 PC에서 취소하면 빨강 알림을 닫는다");
});
