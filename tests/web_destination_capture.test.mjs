import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {deriveRoadDirections} from "../scene3d/cctv/road-directions.js";
import {blockedIncidentRoads} from "../web/js/shared-incident.js";
import {CAPTURE_RADIUS_M,CAPTURE_INTERVAL_MS,DEFAULT_EXECUTOR_TAB_ID,
  selectDestinationCameras,createDestinationCapture} from "../web/js/ui/destination-capture.js";
import {createCaptureRoundTiming,createDisplayReporter,formatRoundTiming,DISPLAY_REPORT_RETRY_MS} from "../web/js/ui/capture-round-timing.js";

const uid=n=>`00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
const flush=()=>new Promise(resolve=>setImmediate(resolve));
const destination={lon:126.93,lat:35.15};
const camera=(id="CCTV-a",c=[126.93,35.15])=>({type:"Feature",properties:{cctv_site_id:id},geometry:{type:"Point",coordinates:c}});
const config=(extra={})=>({enabled:true,mode:"shared",dataset:"simulation",scenarioId:"scenario-a",executorTabId:DEFAULT_EXECUTOR_TAB_ID,
  destination:{...destination},vehicleProfileId:"vehicle-a",configId:"config-a",...extra});
const item=(extra={})=>({camera_id:"CCTV-a",direction_id:"north",road_segment_id:"road-a",client_run_id:uid(900),analysis_status:"pending",
  photo_id:null,captured_at:null,scene_version:null,analysis_photo_id:null,job_id:null,analysis_result_id:null,reason_code:null,reason_message:null,...extra});
const success=(extra={})=>item({analysis_status:"succeeded",photo_id:"photo-a",captured_at:"2026-10-29T01:00:00Z",scene_version:"scene-1",
  analysis_photo_id:"photo-a",job_id:"job-a",analysis_result_id:"result-a",...extra});
function fixture(t,options={}){
  let time=0,id=0,round=0,timerId=0,handler=options.handler;
  const timers=new Map(),calls=[],contexts=[],rounds=[],states=[],resources=new Map();
  const respond=(path,settings={})=>{
    if(settings.method==="POST"){
      const capture_request_id=`request-${++round}`;
      const resource={...structuredClone(settings.body),capture_request_id,status:"pending",version:1,
        status_path:"https://untrusted.invalid/do-not-call",created_at:"2026-10-29T01:00:00Z",updated_at:"2026-10-29T01:00:00Z",items:[]};
      resources.set(capture_request_id,resource);
      return {capture_request_id,context_id:resource.context_id,status:"pending",version:1,status_path:resource.status_path};
    }
    const resource=resources.get(path.split("/").at(-1));
    assert.ok(resource,`등록한 요청만 조회: ${path}`);
    if(settings.method==="PUT"){
      const next={...resource,status:"cancelled",version:resource.version+1};resources.set(resource.capture_request_id,next);return structuredClone(next);
    }
    return structuredClone(resource);
  };
  const api=createDestinationCapture({request:async(path,settings={})=>{calls.push({path,...settings});return handler ? handler(path,settings,respond) : respond(path,settings);},
    getCctvs:()=>[camera()],distance:()=>50,createId:()=>uid(++id),now:()=>time,
    schedule:(fn,ms)=>{timers.set(++timerId,{fn,at:time+ms});return timerId;},cancel:key=>timers.delete(key),
    onContext:value=>contexts.push(value),onState:value=>states.push(value),
    onRound:async(value,context)=>{rounds.push({value,context});await options.onRound?.(value,context);},...options,
    ...(options.handler ? {request:async(path,settings={})=>{calls.push({path,...settings});return handler(path,settings,respond);}} : {})});
  t.after(()=>api.destroy());
  return {api,calls,contexts,rounds,states,resources,timers,respond,
    setHandler:value=>{handler=value;},
    async advance(ms){
      const end=time+ms;let count=0;
      while(true){
        const entry=[...timers].filter(([,timer])=>timer.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];
        if(!entry)break;
        assert.ok(++count<500,"타이머가 겹쳐 반복하지 않는다");
        const [key,timer]=entry;timers.delete(key);time=timer.at;timer.fn();await flush();
      }
      time=end;await flush();
    },
    latest:()=>resources.get(api.getState().requestId),
  };
}

test("사진별 선택 시간 필드는 기존 회차 조회·완료·다음 촬영 요청을 바꾸지 않는다",async t=>{
  for(const timings of [{},{capture_ms:null,registration_ms:null,analysis_ms:null},
    {capture_ms:0,registration_ms:3600000,analysis_ms:30}]){
    const rig=fixture(t);await rig.api.update(config());
    Object.assign(rig.latest(),{status:"running",version:2,items:[item(timings)]});
    await rig.advance(2000);
    assert.equal(rig.api.getState().status,"running");
    assert.deepEqual(rig.rounds.at(-1).value.items,[item(timings)]);
    Object.assign(rig.latest(),{status:"completed",version:3,items:[success(timings)]});
    await rig.advance(2000);
    assert.equal(rig.api.getState().status,"completed");
    assert.deepEqual(rig.rounds.at(-1).value.items,[success(timings)]);
    await rig.advance(11000);
    assert.equal(rig.calls.filter(call=>call.method==="POST").length,2);
    assert.equal(rig.api.getState().requestId,"request-2");
  }
});

test("150m 경계·좌표·Point·지점 ID를 검증하고 같은 CCTV는 한 번만 고른다",()=>{
  const features=[camera("inside",[149.999,0]),camera("edge",[150,0]),camera("outside",[150.001,0]),
    camera("edge",[150,0]),camera("invalid",[NaN,0]),camera("range",[181,0]),camera("badlat",[0,91]),
    camera("",[0,0]),{...camera("line"),geometry:{type:"LineString",coordinates:[[0,0],[1,1]]}},camera("string",["0",0])];
  const origins=[];
  assert.deepEqual(selectDestinationCameras(features,destination,(from,to)=>{origins.push(from);return to[0];}),["edge","inside"]);
  assert.ok(origins.every(from=>from[0]===destination.lon && from[1]===destination.lat));
  assert.deepEqual(selectDestinationCameras(features,{lon:NaN,lat:35},()=>0),[]);
  assert.equal(CAPTURE_RADIUS_M,150);assert.equal(CAPTURE_INTERVAL_MS,15000);
});

test("가상 공통 모드와 필수 설정·CCTV가 준비될 때만 요청한다",async t=>{
  for(const extra of [{enabled:false},{mode:"local"},{dataset:"real"},{scenarioId:""},{executorTabId:""},
    {vehicleProfileId:null},{configId:null},{destination:{lon:0,lat:91}},{destination:null}]){
    const rig=fixture(t);await rig.api.update(config(extra));await rig.advance(60000);assert.equal(rig.calls.length,0);
  }
  const empty=fixture(t,{getCctvs:()=>[]});await empty.api.update(config());assert.equal(empty.api.getState().status,"empty");
  assert.equal(empty.calls.length,0);
});

test("도착지 선택은 동기 context 통지 후 한 회차를 접수하고 고정 경로로 진행을 조회한다",async t=>{
  const rig=fixture(t),pending=rig.api.update(config());
  assert.equal(rig.contexts.length,1);assert.equal(rig.contexts[0].contextId,uid(1));await pending;
  assert.deepEqual(rig.calls[0].body,{context_id:uid(1),executor_tab_id:"tab-demo-1",scenario_id:"scenario-a",
    destination,radius_m:150,camera_ids:["CCTV-a"],vehicle_profile_id:"vehicle-a",config_id:"config-a"});
  assert.equal(rig.calls[0].idempotencyKey,uid(2));assert.ok(rig.calls[0].signal);
  assert.equal(rig.calls[1].path,"/capture-requests/request-1");assert.equal(rig.rounds[0].value.status,"pending");
  assert.equal(rig.api.getState().resource.capture_request_id,"request-1");
  await rig.api.update(config());assert.equal(rig.calls.length,2,"같은 입력은 다시 접수하지 않는다");
});

test("담당 화면 새로고침은 같은 신고에서 진행 중인 회차만 이어 읽는다",async t=>{
  for(const same of [true,false]){
    const incidentId=uid(220);
    const rig=fixture(t,{handler:(path,opts)=>{
      if(opts.method==="POST"){
        assert.equal(opts.body.incident_id,incidentId);
        throw Object.assign(new Error("진행 중"),{status:409,fields:{capture_request_id:"request-open"}});
      }
      return {capture_request_id:"request-open",context_id:incidentId,incident_id:same ? incidentId : uid(221),
        status:"pending",version:1,executor_tab_id:DEFAULT_EXECUTOR_TAB_ID,scenario_id:"scenario-a",
        vehicle_profile_id:"vehicle-a",config_id:"config-a",destination,camera_ids:["CCTV-a"],radius_m:150,
        items:[],created_at:"2026-11-06T01:00:00Z",updated_at:"2026-11-06T01:00:00Z"};
    }});
    await rig.api.update(config({incidentId}));
    assert.equal(rig.calls.filter(call=>call.method==="POST").length,1);
    assert.equal(rig.rounds.length,same ? 1 : 0);
    assert.equal(rig.api.getState().status,same ? "pending" : "error");
  }
});

test("회차마다 반경 안의 안내 경로와 현재 차단 도로만 요청하고, 경로가 없어도 계속 재확인한다",async t=>{
  const line=(road,delta=0,kind=null)=>({type:"Feature",properties:{seg_uid:road,kind},
    geometry:{type:"LineString",coordinates:[[destination.lon+delta,destination.lat],[destination.lon+delta+.0001,destination.lat]]}});
  let selection=null;
  const rig=fixture(t,{getCaptureRoads:()=>selection});
  await rig.api.update(config());
  assert.equal(rig.calls.length,0,"경로 대기 중 전체 방향을 요청하지 않는다");
  selection={route:{ok:true,features:[line("B-part"),line("B"),line("far",.03),line("private",0,"apartment_candidate")],
    splitParents:{"B-part":"B"}},blockedRoadIds:["A","B"]};
  await rig.advance(CAPTURE_INTERVAL_MS);
  assert.deepEqual(rig.latest().road_segment_ids,["B"],"방향 수를 처음 확인하는 경로를 먼저 촬영한다");
  const first=rig.latest();
  selection={route:null,blockedRoadIds:blockedIncidentRoads({
    judgments:[],confirmed_roads:["A","C"].map(id=>({road_segment_id:id,color:"red"})),
    direction_observations:["A","C"].map(id=>({road_segment_id:id,camera_id:"CCTV-a",direction_id:"north",
      photo_id:`photo-${id}`,photo_version:1,ai_color:"red",analysis_result_id:`result-${id}`,free_width_m:1.5})),
  })};
  Object.assign(first,{version:2,status:"completed",items:[success({road_segment_id:"B"})]});
  await rig.advance(CAPTURE_INTERVAL_MS);
  assert.deepEqual(rig.latest().road_segment_ids,["A"],"경로가 없어도 첫 사진에서 차단한 도로를 다시 확인한다");
  assert.deepEqual(first.road_segment_ids,["B"],"진행 중 회차의 요청 목록은 고정한다");
  Object.assign(rig.latest(),{version:2,status:"completed",items:[success({road_segment_id:"A"})]});
  selection={route:{ok:true,features:[line("A")]},blockedRoadIds:[]};
  await rig.advance(CAPTURE_INTERVAL_MS);
  assert.deepEqual(rig.latest().road_segment_ids,["A"]);
});

const guide=roads=>({ok:true,features:roads.map(seg_uid=>({type:"Feature",properties:{seg_uid},
  geometry:{type:"LineString",coordinates:[[destination.lon,destination.lat],[destination.lon+.0001,destination.lat]]}}))});
const captured=roads=>({status:"completed",version:2,items:roads.map((road_segment_id,i)=>
  success({road_segment_id,direction_id:`direction-${i}`,client_run_id:uid(900+i)}))});

test("안내 경로가 도로 ID 상한을 넘으면 미요청 경로 도로를 다음 회차에 확인한다",async t=>{
  const roads=Array.from({length:202},(_,i)=>`road-${i}`);
  const rig=fixture(t,{getCaptureRoads:()=>({route:guide(roads)})});
  await rig.api.update(config());
  const first=rig.latest().road_segment_ids;
  assert.equal(first.length,200);
  Object.assign(rig.latest(),captured([roads[0]]));
  await rig.advance(CAPTURE_INTERVAL_MS);
  const next=rig.latest().road_segment_ids;
  assert.equal(next.length,200);assert.equal(new Set([...first,...next]).size,roads.length);
});

test("실제 방향 수로 마지막 묶음의 빈자리만 사용하고, 여러 방향이 함께 필요한 차단 도로는 한 회차 뒤 확인한다",async t=>{
  let selection={route:guide(["current","large","small-a","small-b"])};
  const rig=fixture(t,{getCaptureRoads:()=>selection});
  await rig.api.update(config());
  const observed=captured(["current","current","large","large","large","small-a","small-b"]);
  // 분석에 실패했어도 촬영 방향 자체가 확인됐으면 다음 회차의 사진 수에 포함한다.
  Object.assign(observed.items[4],{analysis_status:"failed",reason_code:"analysis_failed"});
  Object.assign(rig.latest(),observed,{status:"partial"});
  selection={route:guide(["current"]),blockedRoadIds:["large","small-a","small-b"]};
  await rig.advance(CAPTURE_INTERVAL_MS);
  assert.deepEqual(rig.latest().road_segment_ids,["current","small-a","small-b"]);
  Object.assign(rig.latest(),captured(["current","current","small-a","small-b"]));
  await rig.advance(CAPTURE_INTERVAL_MS);
  assert.deepEqual(rig.latest().road_segment_ids,["current","large"]);
});

test("경로만으로 네 장을 채우면 한 회차 미루고 이후 밀린 차단 도로를 회차마다 최대 한 곳씩 확인한다",async t=>{
  let selection={route:guide(["current","old-a","old-b"])};
  const rig=fixture(t,{getCaptureRoads:()=>selection});
  await rig.api.update(config());
  const four=Array(4).fill("current");
  Object.assign(rig.latest(),captured([...four,"old-a","old-b"]));
  selection={route:guide(["current"]),blockedRoadIds:["old-a","old-b"]};
  await rig.advance(CAPTURE_INTERVAL_MS);
  assert.deepEqual(rig.latest().road_segment_ids,["current"]);
  Object.assign(rig.latest(),captured(four));
  await rig.advance(CAPTURE_INTERVAL_MS);
  assert.deepEqual(rig.latest().road_segment_ids,["current","old-a"]);
  Object.assign(rig.latest(),captured([...four,"old-a"]));
  await rig.advance(CAPTURE_INTERVAL_MS);
  assert.deepEqual(rig.latest().road_segment_ids,["current","old-b"]);
});

test("대응 방향이 없다는 보고를 받은 도로는 0장으로 세고 새 경로 도로는 실제 회차를 먼저 확인한다",async t=>{
  let selection={route:guide(["empty","old","other"])};
  const rig=fixture(t,{getCaptureRoads:()=>selection});
  await rig.api.update(config());
  Object.assign(rig.latest(),{status:"failed",version:2,items:[item({direction_id:null,road_segment_id:null,
    analysis_status:"failed",reason_code:"no_requested_road",reason_message:"이 CCTV에 대응 방향이 없습니다."})]});
  selection={route:guide(["empty"]),blockedRoadIds:["old","other","unknown"]};
  await rig.advance(CAPTURE_INTERVAL_MS);
  assert.deepEqual(rig.latest().road_segment_ids,["empty","unknown","old","other"]);
  Object.assign(rig.latest(),captured(["unknown"]));
  selection={route:guide(["new"]),blockedRoadIds:["old","other"]};
  await rig.advance(CAPTURE_INTERVAL_MS);
  assert.deepEqual(rig.latest().road_segment_ids,["new"]);
});

test("경로만 여섯 장이면 마지막 묶음 두 자리를 쓰고, 경로가 사라지면 네 방향을 넘는 차단 도로도 다시 찍는다",async t=>{
  let selection={route:guide(["guide","large","small"])};
  const rig=fixture(t,{getCaptureRoads:()=>selection});
  await rig.api.update(config());
  const six=Array(6).fill("guide"),five=Array(5).fill("large");
  Object.assign(rig.latest(),captured([...six,...five,"small","small"]));
  selection={route:guide(["guide"]),blockedRoadIds:["large","small"]};
  await rig.advance(CAPTURE_INTERVAL_MS);
  assert.deepEqual(rig.latest().road_segment_ids,["guide","small"]);
  Object.assign(rig.latest(),captured([...six,"small","small"]));
  selection={route:null,blockedRoadIds:["large"]};
  await rig.advance(CAPTURE_INTERVAL_MS);
  assert.deepEqual(rig.latest().road_segment_ids,["large"]);
});

test("새 도착지의 첫 요청은 같은 화면 갱신에서 다시 계산한 안내 경로를 읽는다",async t=>{
  const line=road=>({ok:true,features:[{type:"Feature",properties:{seg_uid:road},
    geometry:{type:"LineString",coordinates:[[destination.lon,destination.lat],[destination.lon+.0001,destination.lat]]}}]});
  let route=line("previous");
  const rig=fixture(t,{getCaptureRoads:()=>({route})});
  const pending=rig.api.update(config());
  route=line("current");
  await pending;
  assert.deepEqual(rig.latest().road_segment_ids,["current"]);
});

test("같은 신고의 기존 회차를 이어받으면 새 경로와 달라도 서버에 저장된 촬영 범위를 지킨다",async t=>{
  const incidentId=uid(230);
  const resource={capture_request_id:"request-open",context_id:incidentId,incident_id:incidentId,status:"running",version:3,
    executor_tab_id:DEFAULT_EXECUTOR_TAB_ID,scenario_id:"scenario-a",vehicle_profile_id:"vehicle-a",config_id:"config-a",
    destination,camera_ids:["CCTV-a"],road_segment_ids:["old"],radius_m:150,items:[item({road_segment_id:"old"})],
    created_at:"2026-11-06T01:00:00Z",updated_at:"2026-11-06T01:00:00Z"};
  const rig=fixture(t,{getCaptureRoads:()=>({blockedRoadIds:["new"]}),handler:(path,settings)=>{
    if(settings.method==="POST"){
      assert.deepEqual(settings.body.road_segment_ids,["new"]);
      throw Object.assign(new Error("진행 중"),{status:409,fields:{capture_request_id:"request-open"}});
    }
    return structuredClone(resource);
  }});
  await rig.api.update(config({incidentId}));
  assert.equal(rig.rounds.length,1);assert.deepEqual(rig.rounds[0].value.road_segment_ids,["old"]);
  resource.items[0].road_segment_id="other";
  await rig.advance(2000);
  assert.equal(rig.api.getState().status,"error");assert.equal(rig.rounds.length,1);
});

test("실제 저장소 CCTV·도로에서 생성한 방향 ID를 바꾸지 않고 촬영 완료 응답에 전달한다",async t=>{
  const site=JSON.parse(readFileSync(new URL("../scene3d/gis/generated/site.json",import.meta.url),"utf8"));
  const source=JSON.parse(readFileSync(new URL("../scene3d/cctv/generated/cameras.json",import.meta.url),"utf8"))
    .cameras.find(value=>value.id==="gis-cctv-site-51");
  assert.ok(source,"등록 CCTV 51번을 사용한다");
  const directions=deriveRoadDirections([source],site).get(source.id).directions;
  assert.ok(directions.some(value=>value.id==="gis-cctv-site-51:DM-193292-283547-YR44:north"));
  const cameraId=source.source_properties.cctv_site_id;
  const items=directions.map((direction,index)=>success({camera_id:cameraId,direction_id:direction.id,
    road_segment_id:direction.source_road_ids[0],client_run_id:uid(900+index)}));
  const rig=fixture(t,{getCctvs:()=>[camera(cameraId,source.lonlat)],distance:()=>0,
    handler:async(path,settings,respond)=>{
      const value=respond(path,settings);return settings.method ? value : {...value,status:"completed",version:2,items};
    }});
  await rig.api.update(config({destination:{lon:source.lonlat[0],lat:source.lonlat[1]}}));
  assert.equal(rig.api.getState().status,"completed");
  assert.deepEqual(rig.rounds[0].value.items,items,"원래 방향·도로·카메라 식별자를 그대로 넘긴다");
});

test("같은 도로의 같은 방위로 생성한 branch-a·branch-b는 서로 다른 촬영 방향으로 보존한다",async t=>{
  // 두 북향 출구의 합성 기하로 기존 3D 생성기를 실행한다. 실제 촬영·현장 검증이 아니다.
  const directions=deriveRoadDirections([{id:"branch-site",position:[0,0]}],{roads:[{
    id:"bent-road",points:[[-10,40],[-1,0],[0,0],[1,0],[10,40]],
  }],buildings:[]}).get("branch-site").directions;
  assert.deepEqual(new Set(directions.map(value=>value.id)),new Set([
    "branch-site:bent-road:north:branch-a","branch-site:bent-road:north:branch-b",
  ]));
  const items=directions.map((direction,index)=>success({direction_id:direction.id,
    road_segment_id:direction.source_road_ids[0],client_run_id:uid(900+index)}));
  const rig=fixture(t,{handler:async(path,settings,respond)=>{
    const value=respond(path,settings);return settings.method ? value : {...value,status:"completed",version:2,items};
  }});
  await rig.api.update(config());
  assert.equal(rig.api.getState().status,"completed");assert.deepEqual(rig.rounds[0].value.items,items);
});

test("잘못된 방향 ID와 다른 식별자의 콜론은 거절하고 응답을 적용하지 않는다",async t=>{
  const malformed=[null,42,"",":north","north:","north::west","north west","north/road","north\n","x".repeat(129)];
  const items=[...malformed.map(direction_id=>item({direction_id})),
    item({direction_id:null,road_segment_id:null}),
    item({direction_id:null,road_segment_id:null,analysis_status:"failed",reason_code:null}),
    item({direction_id:null,road_segment_id:null,analysis_status:"failed",reason_code:""}),
    item({direction_id:null,road_segment_id:"road-a",analysis_status:"failed",reason_code:"no_direction"}),
    success({direction_id:null,road_segment_id:null}),
    ...["job_id","analysis_result_id","scene_version","road_segment_id"].map(key=>success({[key]:"invalid:value"})),
    success({photo_id:"photo:invalid",analysis_photo_id:"photo:invalid"}),
    success({analysis_status:"reused",analysis_photo_id:"photo:invalid"})];
  for(const entry of items){
    const rig=fixture(t,{handler:async(path,settings,respond)=>{
      const value=respond(path,settings);return settings.method ? value : {...value,items:[entry]};
    }});
    await rig.api.update(config());assert.equal(rig.api.getState().status,"error",JSON.stringify(entry));
    assert.equal(rig.rounds.length,0);assert.equal(rig.timers.size,0);
  }
  assert.deepEqual(selectDestinationCameras([camera("site:invalid")],destination,()=>0),[]);
});

test("진행 중에는 15초 tick을 건너뛰고 완료 뒤 다음 고정 tick에서 새 키로 촬영한다",async t=>{
  const rig=fixture(t);await rig.api.update(config());await rig.advance(15000);
  assert.equal(rig.calls.filter(call=>call.method==="POST").length,1);
  Object.assign(rig.latest(),{status:"completed",version:2,items:[success()]});
  await rig.advance(2000);assert.equal(rig.api.getState().status,"completed");
  await rig.advance(12999);assert.equal(rig.calls.filter(call=>call.method==="POST").length,1);
  await rig.advance(1);
  const posts=rig.calls.filter(call=>call.method==="POST");assert.equal(posts.length,2);
  assert.equal(posts[0].body.context_id,posts[1].body.context_id);assert.notEqual(posts[0].idempotencyKey,posts[1].idempotencyKey);
});

test("느린 GET 중에는 조회·촬영 회차를 겹치지 않는다",async t=>{
  const response=deferred();let hold=true;
  const rig=fixture(t,{handler:async(path,settings,respond)=>settings.method==="POST" ? respond(path,settings)
    : !settings.method && hold ? response.promise : respond(path,settings)});
  const pending=rig.api.update(config());await flush();await rig.advance(30000);
  assert.equal(rig.calls.length,2,"진행 GET 하나와 POST 하나만 유지한다");
  hold=false;response.resolve(rig.respond("/capture-requests/request-1"));await pending;
  assert.equal(rig.rounds.length,1);
});

test("화면 적용을 기다릴 때도 회차를 겹치지 않고 종료 신호로 늦은 적용을 구분한다",async t=>{
  const applying=deferred(),entered=deferred();let applicationSignal;
  const rig=fixture(t,{onRound:async(resource,context)=>{applicationSignal=context.signal;entered.resolve();await applying.promise;}});
  const pending=rig.api.update(config());await entered.promise;await rig.advance(60000);
  assert.equal(rig.calls.length,2);await rig.api.stop();assert.equal(applicationSignal.aborted,true);
  applying.resolve();await pending;
  assert.equal(rig.api.getState().status,"idle");assert.equal(rig.timers.size,0);
});

test("등록된 사진은 pending에서도 전달하고 reused·일부 실패 출처를 보존한다",async t=>{
  const rig=fixture(t);await rig.api.update(config());
  Object.assign(rig.latest(),{status:"running",version:2,items:[item({photo_id:"new-photo",captured_at:"2026-10-29T01:00:00Z",scene_version:"scene-2"})]});
  await rig.advance(2000);assert.equal(rig.rounds.at(-1).value.items[0].photo_id,"new-photo");
  Object.assign(rig.latest(),{status:"partial",version:3,items:[success({analysis_status:"reused",photo_id:"new-photo",analysis_photo_id:"old-photo"}),
    item({direction_id:"east",client_run_id:uid(901),analysis_status:"failed",road_segment_id:null,reason_code:"no_road",reason_message:"도로 대응 없음"})]});
  await rig.advance(2000);assert.equal(rig.api.getState().status,"partial");
  assert.equal(rig.rounds.at(-1).value.items[0].analysis_photo_id,"old-photo");
  assert.equal(rig.rounds.at(-1).value.items[1].reason_message,"도로 대응 없음");
});

test("방향 매핑이 없는 CCTV가 섞여도 다른 CCTV의 성공과 실패 사유를 전달하고 다음 회차를 요청한다",async t=>{
  const rig=fixture(t,{getCctvs:()=>[camera("CCTV-a"),camera("CCTV-b")]});
  await rig.api.update(config());
  const items=[success(),item({camera_id:"CCTV-b",client_run_id:uid(901),direction_id:null,road_segment_id:null,
    analysis_status:"failed",reason_code:"capture_mapping_unavailable",reason_message:"CCTV의 촬영 방향을 찾지 못했습니다."})];
  Object.assign(rig.latest(),{status:"partial",version:3,items});
  await rig.advance(2000);
  assert.equal(rig.api.getState().status,"partial");
  assert.deepEqual(rig.rounds.at(-1).value.items,items);
  await rig.advance(CAPTURE_INTERVAL_MS-2000);
  assert.equal(rig.api.getState().requestId,"request-2");
  assert.equal(rig.api.getState().status,"pending");
});

test("전체 실패 응답에 성공·재사용·대기 항목이 있으면 사진·도로 적용 전에 거절한다",async t=>{
  for(const inconsistent of [success(),success({analysis_status:"reused",analysis_photo_id:"previous-photo"}),item()]){
    const rig=fixture(t,{handler:async(path,settings,respond)=>{
      const value=respond(path,settings);
      return settings.method ? value : {...value,status:"failed",version:2,items:[inconsistent]};
    }});
    await rig.api.update(config());
    assert.equal(rig.api.getState().status,"error",inconsistent.analysis_status);
    assert.equal(rig.rounds.length,0,"모순된 전체 실패 응답의 성공색을 화면에 전달하지 않는다");
    assert.equal(rig.timers.size,0);await rig.advance(60000);
    assert.equal(rig.calls.length,2,"같은 잘못된 응답을 자동으로 반복 조회하지 않는다");
  }
});

test("전부 실패한 방향 또는 사진 등록 전 전체 실패의 빈 항목은 실패 사유와 함께 전달한다",async t=>{
  const failure=item({analysis_status:"failed",road_segment_id:null,reason_code:"capture_unavailable",reason_message:"촬영 장면 없음"});
  for(const items of [[failure],[]]){
    const rig=fixture(t,{handler:async(path,settings,respond)=>{
      const value=respond(path,settings);
      return settings.method ? value : {...value,status:"failed",version:2,items};
    }});
    await rig.api.update(config());
    assert.equal(rig.api.getState().status,"failed");assert.equal(rig.rounds.length,1);
    assert.deepEqual(rig.rounds[0].value.items,items);
  }
});

test("접수 실패·404는 반복을 멈추고 재시도 때 같은 키와 본문을 보낸다",async t=>{
  let fail=true;
  const rig=fixture(t,{handler:async(path,settings,respond)=>{
    if(fail && settings.method==="POST")throw Object.assign(new Error("아직 촬영 API 없음"),{status:404});
    return respond(path,settings);
  }});
  await rig.api.update(config());assert.equal(rig.api.getState().status,"error");
  await rig.advance(60000);assert.equal(rig.calls.length,1);assert.equal(rig.timers.size,0);
  fail=false;await rig.api.retry();assert.equal(rig.calls[1].idempotencyKey,rig.calls[0].idempotencyKey);
  assert.deepEqual(rig.calls[1].body,rig.calls[0].body);assert.equal(rig.api.getState().status,"pending");
});

test("조회 실패 재시도는 접수한 ID를 재조회하고 POST를 중복 생성하지 않는다",async t=>{
  let fail=true;
  const rig=fixture(t,{handler:async(path,settings,respond)=>{
    if(!settings.method && fail)throw new Error("연결 끊김");return respond(path,settings);
  }});
  await rig.api.update(config());fail=false;await rig.api.retry();
  assert.equal(rig.calls.filter(call=>call.method==="POST").length,1);
  assert.equal(rig.calls.filter(call=>!call.method).length,2);assert.equal(rig.rounds.length,1);
});

test("도착지·시나리오·차량·설정·촬영 탭 변경은 이전 실행을 취소하고 새 context를 만든다",async t=>{
  for(const extra of [{destination:{lon:126.94,lat:35.15}},{scenarioId:"scenario-b"},{vehicleProfileId:"vehicle-b"},
    {configId:"config-b"},{executorTabId:"tab-demo-2"}]){
    const rig=fixture(t);await rig.api.update(config());const first=rig.contexts[0],oldSignal=rig.rounds[0].context.signal;
    await rig.api.update(config(extra));await flush();
    assert.equal(oldSignal.aborted,true);assert.equal(rig.contexts[1],null);
    assert.notEqual(rig.contexts[2].contextId,first.contextId);
    const cancellation=rig.calls.find(call=>call.method==="PUT");
    assert.deepEqual(cancellation.body,{expected_version:1,status:"cancelled"});assert.ok(cancellation.idempotencyKey);
  }
});

test("종료·real 전환 뒤 늦은 GET은 사진에 적용하지 않고 반복도 재개하지 않는다",async t=>{
  const gate=deferred();let delay=false;
  const rig=fixture(t,{handler:async(path,settings,respond)=>!settings.method && delay ? gate.promise : respond(path,settings)});
  await rig.api.update(config());delay=true;await rig.advance(2000);
  const previous=rig.respond("/capture-requests/request-1"),request=rig.calls.at(-1),count=rig.rounds.length;
  await rig.api.update(config({dataset:"real"}));assert.equal(request.signal.aborted,true);
  gate.resolve({...previous,status:"completed",version:2,items:[success()]});await flush();
  await rig.advance(60000);assert.equal(rig.rounds.length,count);assert.equal(rig.timers.size,0);
  assert.equal(rig.calls.filter(call=>call.method==="POST").length,1);assert.equal(rig.api.getState().contextId,null);
});

test("취소 뒤 늦게 도착한 POST의 ID도 취소하고 결과 GET은 시작하지 않는다",async t=>{
  const gate=deferred();let acknowledged;
  const rig=fixture(t,{handler:async(path,settings,respond)=>{
    if(settings.method==="POST"){acknowledged=respond(path,settings);return gate.promise;}return respond(path,settings);
  }});
  const pending=rig.api.update(config());await rig.api.stop();gate.resolve(acknowledged);await pending;await flush();
  assert.deepEqual(rig.calls.map(call=>call.method),["POST","PUT"]);assert.equal(rig.rounds.length,0);
  assert.equal(rig.api.getState().status,"idle");assert.equal(rig.timers.size,0);
});

test("취소 409는 최신 version을 한 번 읽고 새 본문·키로 한 번만 다시 보낸다",async t=>{
  let puts=0;
  const rig=fixture(t,{handler:async(path,settings,respond)=>{
    if(settings.method==="PUT" && ++puts===1){Object.assign(rig.latest(),{status:"running",version:3});throw Object.assign(new Error("경합"),{status:409});}
    return respond(path,settings);
  }});
  await rig.api.update(config());await rig.api.stop();
  const cancellations=rig.calls.filter(call=>call.method==="PUT");assert.equal(cancellations.length,2);
  assert.deepEqual(cancellations.map(call=>call.body.expected_version),[1,3]);
  assert.notEqual(cancellations[0].idempotencyKey,cancellations[1].idempotencyKey);assert.equal(rig.timers.size,0);
});

test("취소 경합 반복은 두 번에서 멈추고 확인 실패를 남긴다",async t=>{
  const rig=fixture(t,{handler:async(path,settings,respond)=>{
    if(settings.method==="PUT")throw Object.assign(new Error("취소 경합"),{status:409});return respond(path,settings);
  }});
  await rig.api.update(config());await rig.api.stop();
  assert.equal(rig.calls.filter(call=>call.method==="PUT").length,2);
  assert.match(rig.api.getState().cancellationError,/취소 경합/);
});

test("잘못된 context·입력·사진 출처·순번 응답은 적용하지 않고 자동 조회를 멈춘다",async t=>{
  const damages=[value=>({...value,context_id:uid(800)}),value=>({...value,scenario_id:"other"}),
    value=>({...value,camera_ids:["other"]}),value=>({...value,vehicle_profile_id:"other"}),
    value=>({...value,destination:{lon:0,lat:0}}),value=>({...value,radius_m:151}),
    value=>({...value,version:0}),value=>({...value,status:"unknown"}),value=>({...value,created_at:"invalid"}),
    value=>({...value,items:[item({camera_id:"other"})]}),value=>({...value,items:[item(),item()]}),
    value=>({...value,items:[item(),item({direction_id:"east"})]}),value=>({...value,items:[success({analysis_result_id:null})]}),
    value=>({...value,items:[success({analysis_status:"reused",analysis_photo_id:null})]}),
    value=>({...value,status:"completed",items:[item()]})];
  for(const damage of damages){
    const rig=fixture(t,{handler:async(path,settings,respond)=>{const value=respond(path,settings);return !settings.method ? damage(value) : value;}});
    await rig.api.update(config());assert.equal(rig.api.getState().status,"error");assert.equal(rig.rounds.length,0);assert.equal(rig.timers.size,0);
  }
});

test("현재 요청의 version이 되돌아가면 이미 확인한 사진 상태를 덮지 않는다",async t=>{
  const rig=fixture(t);await rig.api.update(config());Object.assign(rig.latest(),{status:"running",version:4});await rig.advance(2000);
  const count=rig.rounds.length;Object.assign(rig.latest(),{status:"running",version:3});await rig.advance(2000);
  assert.equal(rig.rounds.length,count);assert.equal(rig.api.getState().status,"error");
});

test("요청한 다른 CCTV의 결과가 빠진 응답을 전체 완료로 인정하지 않는다",async t=>{
  const rig=fixture(t,{getCctvs:()=>[camera(),camera("CCTV-b")],handler:async(path,settings,respond)=>{
    const value=respond(path,settings);return settings.method ? value : {...value,status:"completed",items:[success()]};
  }});
  await rig.api.update(config());assert.equal(rig.api.getState().status,"error");assert.equal(rig.rounds.length,0);
});

test("상황 종료(hold)는 문맥과 사진 근거를 비우지 않고 반복·늦은 GET을 멈추며 같은 설정 update가 같은 문맥으로 재개한다",async t=>{
  const gate=deferred();let delay=false;
  const rig=fixture(t,{handler:async(path,settings,respond)=>!settings.method && delay ? gate.promise : respond(path,settings)});
  await rig.api.update(config());const contextId=rig.api.getState().contextId;
  delay=true;await rig.advance(2000);
  const previous=rig.respond("/capture-requests/request-1"),request=rig.calls.at(-1),rounds=rig.rounds.length,contexts=rig.contexts.length;
  await rig.api.hold();
  assert.equal(request.signal.aborted,true,"진행 중 조회를 끊는다");
  assert.equal(rig.api.getState().status,"held");
  assert.equal(rig.api.getState().contextId,contextId,"문맥을 유지한다");
  assert.equal(rig.contexts.length,contexts,"onContext(null)로 사진·도로 근거를 비우지 않는다");
  assert.equal(rig.respond("/capture-requests/request-1").status,"cancelled","접수한 회차는 서버에 취소를 보낸다");
  gate.resolve({...previous,status:"completed",version:2,items:[success()]});await flush();
  assert.equal(rig.rounds.length,rounds,"종료 전에 보낸 조회의 늦은 응답은 적용하지 않는다");
  await rig.advance(60000);
  assert.equal(rig.calls.filter(call=>call.method==="POST").length,1,"종료 중에는 새 회차를 접수하지 않는다");
  assert.equal(rig.timers.size,0);
  await rig.api.retry();assert.equal(rig.calls.filter(call=>call.method==="POST").length,1,"종료 중 재시도는 요청하지 않는다");
  delay=false;
  await rig.api.update(config());
  assert.equal(rig.api.getState().contextId,contextId,"같은 설정의 재개는 같은 문맥을 잇는다");
  assert.equal(rig.contexts.length,contexts,"재개도 문맥 통지를 다시 보내지 않아 종료 당시 사진이 남는다");
  assert.equal(rig.calls.filter(call=>call.method==="POST").length,2,"재개는 새 회차를 접수한다");
  assert.notEqual(rig.api.getState().requestId,"request-1");
  await rig.advance(15000);assert.ok(rig.timers.size>0,"재개 뒤 반복이 다시 돈다");
});

test("종료 중 바뀐 도착지는 재개 때 이전 문맥을 정리하고 새 문맥을 만든다",async t=>{
  const rig=fixture(t);
  await rig.api.update(config());const contextId=rig.api.getState().contextId;
  await rig.api.hold();const contexts=rig.contexts.length;
  await rig.api.update(config({destination:{lon:126.94,lat:35.16}}));
  assert.notEqual(rig.api.getState().contextId,contextId);
  assert.equal(rig.contexts[contexts],null,"이전 문맥을 비운 뒤");
  assert.equal(rig.contexts.at(-1)?.contextId,rig.api.getState().contextId,"새 문맥을 통지한다");
  assert.equal(rig.respond("/capture-requests/request-1").status,"cancelled");
});

for(const analysis_status of ["succeeded","reused"])test(`${analysis_status}와 건너뜀의 completed를 전달하고 다음 촬영 회차를 시작한다`,async t=>{
  const rig=fixture(t,{getCctvs:()=>[camera("CCTV-a"),camera("CCTV-b")],getCaptureRoads:()=>({route:guide(["road-a"])})});
  await rig.api.update(config());
  const items=[success({analysis_status,analysis_photo_id:analysis_status==="reused" ? "prior-photo" : "photo-a"}),
    item({camera_id:"CCTV-b",client_run_id:uid(901),direction_id:null,road_segment_id:null,
      analysis_status:"failed",reason_code:"no_requested_road",reason_message:"요청 도로를 찍는 방향이 없습니다."})];
  Object.assign(rig.latest(),{status:"completed",version:2,items});
  await rig.advance(2000);
  assert.equal(rig.api.getState().status,"completed");
  assert.equal(rig.rounds.at(-1).value.status,"completed");
  assert.deepEqual(rig.rounds.at(-1).value.items,items,"새 사진·재사용 출처와 건너뛴 항목을 결과 소비자에게 그대로 전달한다");
  assert.deepEqual(rig.api.getState().cameras,{total:2,checked:1,failed:0,skipped:1,pending:0});
  await rig.advance(CAPTURE_INTERVAL_MS-2000);
  const posts=rig.calls.filter(call=>call.method==="POST");
  assert.equal(posts.length,2,"정상 완료를 오류로 막지 않고 다음 회차를 접수한다");
  assert.equal(posts[1].body.context_id,posts[0].body.context_id);
  assert.notEqual(posts[1].idempotencyKey,posts[0].idempotencyKey);
  assert.equal(rig.api.getState().requestId,"request-2");
  assert.equal(rig.api.getState().status,"pending");
});

test("completed의 건너뜀 예외는 실제 성공·모든 CCTV 기록을 요구하며 실패와 대기를 숨기지 않는다",async t=>{
  const skipped=item({camera_id:"CCTV-b",client_run_id:uid(901),direction_id:null,road_segment_id:null,
    analysis_status:"failed",reason_code:"no_requested_road"});
  const cases=[
    ["전부 건너뜀",[item({direction_id:null,road_segment_id:null,analysis_status:"failed",reason_code:"no_requested_road"}),skipped]],
    ["다른 사유의 매핑 실패",[success(),{...skipped,reason_code:"mapping_unavailable"}]],
    ["같은 사유지만 실제 방향의 실패",[success(),{...skipped,direction_id:"south",road_segment_id:"road-a"}]],
    ["분석 대기",[success(),item({camera_id:"CCTV-b",client_run_id:uid(901),reason_code:"no_requested_road"})]],
    ["건너뛴 CCTV 기록 누락",[success()]],
  ];
  for(const [label,items] of cases){
    const rig=fixture(t,{getCctvs:()=>[camera("CCTV-a"),camera("CCTV-b")]});
    await rig.api.update(config());const delivered=rig.rounds.length;
    Object.assign(rig.latest(),{status:"completed",version:2,items});
    await rig.advance(2000);
    assert.equal(rig.api.getState().status,"error",label);
    assert.equal(rig.rounds.length,delivered,`${label}: 잘못된 완료를 결과 소비자에게 전달하지 않는다`);
    assert.equal(rig.timers.size,0,label);
    await rig.advance(CAPTURE_INTERVAL_MS);
    assert.equal(rig.calls.filter(call=>call.method==="POST").length,1,label);
  }
});

test("경로 도로를 찍지 않아 건너뛴 CCTV는 실패로 세지 않고 실제 분석 실패만 패널 문구에 남긴다",async t=>{
  const rig=fixture(t,{getCctvs:()=>[camera("CCTV-a"),camera("CCTV-b"),camera("CCTV-c")],getCaptureRoads:()=>({route:guide(["road-a"])})});
  await rig.api.update(config());
  assert.equal(rig.api.getState().cameras,null,"항목이 없는 회차는 집계가 없다");
  const skipped=item({camera_id:"CCTV-b",client_run_id:uid(901),direction_id:null,road_segment_id:null,
    analysis_status:"failed",reason_code:"no_requested_road",reason_message:"요청한 경로 도로를 촬영하는 방향이 이 CCTV에 없습니다."});
  const third=(extra={})=>({camera_id:"CCTV-c",client_run_id:uid(902),direction_id:"CCTV-c:road-a:south",...extra});
  Object.assign(rig.latest(),{status:"running",version:2,items:[item(),skipped,item(third())]});
  await rig.advance(2000);
  assert.equal(rig.api.getState().message,"촬영·분석 진행 중 · 경로 위 CCTV 2곳 · 경로 밖 1곳은 찍지 않음");
  // 경로 위 사진이 모두 정상이면 서버 상태가 partial이어도 "실패"라고 쓰지 않는다.
  Object.assign(rig.latest(),{status:"partial",version:3,items:[success(),skipped,success(third({photo_id:"photo-c",analysis_photo_id:"photo-c",job_id:"job-c",analysis_result_id:"result-c"}))]});
  await rig.advance(2000);
  assert.equal(rig.api.getState().status,"partial");
  assert.equal(rig.api.getState().message,"경로 위 2곳 확인 완료 · 경로 밖 1곳은 찍지 않음");
  assert.deepEqual(rig.api.getState().cameras,{total:3,checked:2,failed:0,skipped:1,pending:0});
  // 실제 분석 실패는 그 수만큼만 실패로 보인다.
  await rig.advance(CAPTURE_INTERVAL_MS-4000);
  assert.equal(rig.api.getState().requestId,"request-2");
  Object.assign(rig.latest(),{status:"partial",version:2,items:[success(),skipped,
    item(third({analysis_status:"failed",road_segment_id:null,reason_code:"analysis_failed",reason_message:"AI 분석 실패"}))]});
  await rig.advance(2000);
  assert.equal(rig.api.getState().message,"일부 촬영·분석 실패 · 경로 위 1곳 확인 완료 · 1곳 촬영·분석 실패 · 경로 밖 1곳은 찍지 않음");
  assert.deepEqual(rig.api.getState().cameras,{total:3,checked:1,failed:1,skipped:1,pending:0});
  // 모든 CCTV가 경로 도로를 찍지 못하면 원인을 드러내고 실패로 세지 않는다.
  await rig.advance(CAPTURE_INTERVAL_MS-2000);
  assert.equal(rig.api.getState().requestId,"request-3");
  Object.assign(rig.latest(),{status:"failed",version:2,items:[item({direction_id:null,road_segment_id:null,analysis_status:"failed",reason_code:"no_requested_road",reason_message:"없음"}),
    skipped,item({camera_id:"CCTV-c",client_run_id:uid(902),direction_id:null,road_segment_id:null,analysis_status:"failed",reason_code:"no_requested_road",reason_message:"없음"})]});
  await rig.advance(2000);
  assert.equal(rig.api.getState().status,"failed");
  assert.equal(rig.api.getState().message,"경로 위 도로를 찍는 CCTV 없음 · 경로 밖 3곳은 찍지 않음");
  // 사진 등록 전 전체 실패(빈 항목)는 서버 상태 문구를 유지한다.
  await rig.advance(CAPTURE_INTERVAL_MS-2000);
  Object.assign(rig.latest(),{status:"failed",version:2,items:[]});
  await rig.advance(2000);
  assert.equal(rig.api.getState().message,"이번 촬영 실패");
  assert.equal(rig.api.getState().cameras,null);
});

// 응답시간 계측과 표시 보고(#462 G1·G2, 09 §7.2): 촬영 요청 → 그 회차의 결과와 경로 표시 중 늦은 쪽까지.
const SHOWN_AT="2026-11-13T01:02:04.250Z";
function timingRig(){
  let time=0,pending=false;const records=[];
  const timing=createCaptureRoundTiming({now:()=>time,wallClock:()=>new Date(SHOWN_AT),isRoutePending:()=>pending,
    onRecord:value=>records.push(value)});
  return {timing,records,at:value=>{time=value;},setPending:value=>{pending=value;}};
}
const shown=(id,elapsed,results,route)=>({capture_request_id:id,outcome:"displayed",gis_displayed_at:SHOWN_AT,
  elapsed_ms:elapsed,results_ms:results,route_ms:route});
const missed=(id,outcome,elapsed,results=null,route=null)=>({capture_request_id:id,outcome,gis_displayed_at:null,
  elapsed_ms:elapsed,results_ms:results,route_ms:route});

test("회차 시간은 결과 반영과 경로 다시 그리기 중 늦은 쪽에서 끝난다",()=>{
  const rig=timingRig(),{timing,records}=rig;
  // 경로를 다시 그리지 않은 회차는 결과 반영이 끝이다.
  rig.at(100);timing.start("a");rig.at(4100);timing.resultsShown("a",{requestId:"request-1",status:"completed"});
  assert.deepEqual(records[0],shown("request-1",4000,4000,null));
  // 결과 반영 도중 경로를 그렸으면 더 늦은 결과 반영이 끝이다.
  rig.at(5000);timing.start("b");rig.at(6000);timing.routeShown();rig.at(6500.4);
  timing.resultsShown("b",{requestId:"request-2",status:"partial"});
  assert.deepEqual(records[1],shown("request-2",1500,1500,1000));
  // 미룬 경로 검토가 남아 있으면 그 경로가 그려질 때 끝난다. 촬영이 실패한 회차도 그 결과를 표시했으면 displayed다.
  rig.at(7000);timing.start("c");rig.setPending(true);rig.at(7200);timing.routeShown();
  rig.at(7300);timing.resultsShown("c",{requestId:"request-3",status:"failed"});
  assert.equal(records.length,2,"경로 검토가 끝나기 전에는 기록하지 않는다");
  rig.setPending(false);rig.at(7900);timing.routeShown();
  assert.deepEqual(records[2],shown("request-3",900,300,900));
  timing.routeShown();timing.resultsShown("c",{requestId:"request-3",status:"failed"});timing.abandoned("c","cancelled");
  assert.equal(records.length,3,"한 회차는 한 번만 기록한다");
  for(const record of records)assert.deepEqual(Object.keys(record),
    ["capture_request_id","outcome","gis_displayed_at","elapsed_ms","results_ms","route_ms"],"status는 보내지 않는다");
  assert.equal(formatRoundTiming(records[0]),
    `event=capture_round_display capture_request_id=request-1 outcome=displayed gis_displayed_at=${SHOWN_AT} elapsed_ms=4000 results_ms=4000`);
  assert.equal(formatRoundTiming(missed("request-4","expired",300)),
    "event=capture_round_display capture_request_id=request-4 outcome=expired elapsed_ms=300");
});

test("재시도는 처음 요청 시각을 유지하고, 다시 연결한 회차와 기록 오류는 넘어간다",()=>{
  const rig=timingRig(),{timing,records}=rig;
  rig.at(0);timing.start("a");rig.at(3000);timing.start("a");rig.at(5000);
  timing.resultsShown("other",{requestId:"request-9",status:"completed"});assert.equal(records.length,0,"다른 회차의 결과로 끝내지 않는다");
  timing.resultsShown("a",{requestId:"request-1",status:"completed"});assert.equal(records[0].elapsed_ms,5000);
  timing.start("b");timing.drop("b");timing.resultsShown("b",{requestId:"request-3",status:"completed"});
  timing.abandoned("b","cancelled");
  assert.equal(records.length,1);
  const broken=createCaptureRoundTiming({now:()=>0,onRecord:()=>{throw new Error("기록 실패");}});
  broken.start("a");assert.doesNotThrow(()=>broken.resultsShown("a",{requestId:"request-1",status:"completed"}));
});

test("표시하지 못한 회차는 표시 시각 없이 사유로 한 번만 기록한다",()=>{
  const rig=timingRig(),{timing,records}=rig;
  // 만료는 서버에 종료 로그가 없어 GIS 보고가 유일한 기록이다.
  rig.at(0);timing.start("a");timing.accepted("a","request-1");rig.at(60000);
  timing.resultsShown("a",{requestId:"request-1",status:"expired"});
  assert.deepEqual(records[0],missed("request-1","expired",60000));
  timing.routeShown();timing.resultsShown("a",{requestId:"request-1",status:"expired"});timing.abandoned("a","cancelled");
  assert.equal(records.length,1,"만료 회차도 한 번만 기록한다");
  // 서버가 취소됐다고 알린 회차.
  rig.at(100);timing.start("b");rig.at(700);timing.resultsShown("b",{requestId:"request-2",status:"cancelled"});
  assert.deepEqual(records[1],missed("request-2","cancelled",600));
  // GIS가 그만둔 회차(도착지 변경·상황 종료)와 오류로 멈춘 채 버린 회차.
  rig.at(1000);timing.start("c");timing.accepted("c","request-3");rig.at(1800);timing.abandoned("c","cancelled");
  assert.deepEqual(records[2],missed("request-3","cancelled",800));
  rig.at(2000);timing.start("d");timing.accepted("d","request-4");rig.at(2500);timing.abandoned("d","failed");
  assert.deepEqual(records[3],missed("request-4","failed",500));
  // 결과는 반영했지만 경로를 그리기 전에 다음 회차가 시작되면 밀린 회차다.
  rig.at(3000);timing.start("e");rig.setPending(true);rig.at(3400);
  timing.resultsShown("e",{requestId:"request-5",status:"completed"});rig.at(3900);timing.start("f");
  assert.deepEqual(records[4],missed("request-5","superseded",900,400));
  rig.setPending(false);timing.routeShown();
  assert.equal(records.length,5,"밀린 회차의 경로를 다음 회차의 표시로 세지 않는다");
  // 회차 번호를 받기 전에 그만두면 번호가 온 뒤에 기록하고, 끝내 오지 않으면 기록하지 않는다.
  rig.at(5000);timing.abandoned("f","cancelled");assert.equal(records.length,5);
  rig.at(5300);timing.accepted("f","request-6");
  assert.deepEqual(records[5],missed("request-6","cancelled",1100,null,0),"접수 응답을 기다린 300ms는 취소 시간에 포함하지 않는다");
  timing.start("g");timing.abandoned("g","cancelled");timing.drop("g");timing.accepted("g","request-7");
  timing.abandoned("g","unknown");
  assert.equal(records.length,6);
});

function reportRig(responses=[]){
  const calls=[],waits=[],lines=[];
  const report=createDisplayReporter({request:async(path,options)=>{
    calls.push({path,method:options.method,key:options.idempotencyKey,body:structuredClone(options.body)});
    const next=responses.shift();
    if(next)throw Object.assign(new Error("보고 실패"),next);
    return {capture_request_id:"request-1",outcome:options.body.outcome,recorded:true};
  },schedule:(resolve,ms)=>{waits.push(ms);resolve();},log:line=>lines.push(line),warn:line=>lines.push(line)});
  return {report,calls,waits,lines};
}

test("표시 보고는 회차마다 키 하나와 다섯 필드를 보내고 같은 키·본문으로 다시 보낸다",async()=>{
  const rig=reportRig([{status:0,code:"network_error"},{status:503,code:"unavailable"}]);
  assert.equal(await rig.report(shown("request-1",4250,4100,null)),true);
  assert.equal(rig.calls.length,3);
  assert.deepEqual(rig.waits,DISPLAY_REPORT_RETRY_MS);
  for(const call of rig.calls)assert.deepEqual(call,{path:"/capture-requests/request-1/display",method:"POST",key:"display-request-1",
    body:{outcome:"displayed",gis_displayed_at:SHOWN_AT,elapsed_ms:4250,results_ms:4100,route_ms:null}},"재전송은 처음 확정한 본문 그대로다");
  assert.match(rig.lines[0],/^event=capture_round_display capture_request_id=request-1 outcome=displayed /);
  assert.ok(rig.lines.every(line=>!line.includes("display-request-1")),"키는 로그에 남기지 않는다");
  // 만료 보고도 다섯 키를 모두 보낸다.
  const expired=reportRig();
  assert.equal(await expired.report(missed("request-2","expired",60000)),true);
  assert.deepEqual(expired.calls[0].body,{outcome:"expired",gis_displayed_at:null,elapsed_ms:60000,results_ms:null,route_ms:null});
  assert.equal(expired.calls[0].key,"display-request-2");
});

test("표시 보고는 다시 보내도 같은 거절과 상한 초과에서 멈추고 오류를 던지지 않는다",async()=>{
  for(const status of [404,409,422]){
    const rig=reportRig([{status,code:"rejected"}]);
    assert.equal(await rig.report(shown("request-1",10,10,null)),false);
    assert.equal(rig.calls.length,1,`${status}는 다시 보내지 않는다`);
    assert.match(rig.lines.at(-1),new RegExp(`result=failed attempt=1 status=${status}`));
  }
  const down=reportRig([{status:0},{status:0},{status:0}]);
  assert.equal(await down.report(shown("request-1",10,10,null)),false);
  assert.equal(down.calls.length,1+DISPLAY_REPORT_RETRY_MS.length);
  // 한 시간을 넘긴 표시 시간은 고쳐 보내지 않고, 표시하지 못한 회차는 시간만 비워 사유를 보고한다.
  const late=reportRig();
  assert.equal(await late.report(shown("request-1",3600001,10,null)),false);
  assert.equal(late.calls.length,0);
  assert.equal(await late.report(missed("request-1","cancelled",3600001,400)),true);
  assert.deepEqual(late.calls[0].body,{outcome:"cancelled",gis_displayed_at:null,elapsed_ms:null,results_ms:400,route_ms:null});
  assert.throws(()=>createDisplayReporter(),TypeError);
});

test("촬영 요청을 보낼 때 재기 시작하고 종료된 회차의 결과를 반영한 뒤에만 끝을 알린다",async t=>{
  const marks=[];let rig;
  const timing={start:key=>marks.push(["start",key,rig.calls.length]),accepted:(key,id)=>marks.push(["accepted",key,id]),
    drop:key=>marks.push(["drop",key]),
    resultsShown:(key,value)=>marks.push(["resultsShown",key,value,rig.rounds.at(-1).value.status])};
  rig=fixture(t,{timing});
  await rig.api.update(config());
  assert.deepEqual(marks,[["start",uid(2),0],["accepted",uid(2),"request-1"]],"POST 전에 시작하고 진행 중 조회로는 끝내지 않는다");
  Object.assign(rig.latest(),{status:"running",version:2});await rig.advance(2000);assert.equal(marks.length,2);
  Object.assign(rig.latest(),{status:"completed",version:3,items:[success()]});await rig.advance(2000);
  assert.deepEqual(marks[2],["resultsShown",uid(2),{requestId:"request-1",status:"completed"},"completed"]);
  assert.equal(rig.api.getState().status,"completed");
});

test("만료된 회차와 표시 전에 그만둔 회차를 사유와 함께 알린다",async t=>{
  const records=[];
  const timing=createCaptureRoundTiming({now:()=>0,onRecord:value=>records.push(value)});
  const rig=fixture(t,{timing});
  const seen=()=>records.map(record=>[record.capture_request_id,record.outcome,record.gis_displayed_at===null]);
  // 3D가 받아 가지 않아 만료된 회차.
  await rig.api.update(config());
  Object.assign(rig.latest(),{status:"expired",version:2});await rig.advance(2000);
  assert.deepEqual(seen(),[["request-1","expired",true]]);
  // 상황 종료: 진행 중인 회차는 취소로, 다시 눌러도 한 번만.
  await rig.advance(CAPTURE_INTERVAL_MS);
  await rig.api.hold();await rig.api.hold();
  assert.deepEqual(seen().slice(1),[["request-2","cancelled",true]]);
  // 도착지 변경: 이미 표시를 마친 회차는 다시 보고하지 않는다.
  await rig.api.update(config({destination:{lon:126.9301,lat:35.15}}));
  Object.assign(rig.latest(),{status:"completed",version:2,items:[success()]});await rig.advance(2000);
  assert.deepEqual(seen().slice(2),[["request-3","displayed",false]]);
  await rig.api.update(config({destination:{lon:126.9302,lat:35.15}}));
  assert.equal(records.length,3);
  // 결과 확인이 오류로 멈춘 채 끝내면 GIS 표시 실패다.
  Object.assign(rig.latest(),{status:"completed",version:2,items:[success()],context_id:uid(999)});await rig.advance(2000);
  assert.equal(rig.api.getState().status,"error");
  await rig.api.stop();
  assert.deepEqual(seen().slice(3),[["request-4","failed",true]]);
});

test("재연결한 회차의 미표시 사유는 시간 없이 한 번 보고하고 정상 표시 시간을 추정하지 않는다",async t=>{
  for(const outcome of ["expired","cancelled","completed"]){
    const incidentId=uid(230),{timing,records}=timingRig();
    let status="running";
    const rig=fixture(t,{timing,handler:(path,opts)=>{
      if(opts.method==="POST")throw Object.assign(new Error("진행 중"),{status:409,fields:{capture_request_id:"request-open"}});
      if(opts.method==="PUT")return {capture_request_id:"request-open",context_id:incidentId,status:"cancelled",version:3};
      return {capture_request_id:"request-open",context_id:incidentId,incident_id:incidentId,
        status,version:status==="running" ? 1 : 2,executor_tab_id:DEFAULT_EXECUTOR_TAB_ID,scenario_id:"scenario-a",
        vehicle_profile_id:"vehicle-a",config_id:"config-a",destination,camera_ids:["CCTV-a"],radius_m:150,
        items:status==="completed" ? [success()] : [],created_at:"2026-11-06T01:00:00Z",updated_at:"2026-11-06T01:00:00Z"};
    }});
    await rig.api.update(config({incidentId}));
    assert.equal(rig.api.getState().status,"running");
    status=outcome;await rig.advance(2000);
    assert.equal(rig.api.getState().status,outcome);
    await rig.api.stop();
    assert.deepEqual(records,outcome==="completed" ? [] : [missed("request-open",outcome,null)]);
  }
});

test("재연결 조회에서 이미 만료됐으면 받은 결과로 보고하고 다시 조회하지 않는다",async t=>{
  const incidentId=uid(230),{timing,records}=timingRig();
  const rig=fixture(t,{timing,handler:(path,opts)=>{
    if(opts.method==="POST")throw Object.assign(new Error("진행 중"),{status:409,fields:{capture_request_id:"request-open"}});
    return {capture_request_id:"request-open",context_id:incidentId,incident_id:incidentId,
      status:"expired",version:2,executor_tab_id:DEFAULT_EXECUTOR_TAB_ID,scenario_id:"scenario-a",
      vehicle_profile_id:"vehicle-a",config_id:"config-a",destination,camera_ids:["CCTV-a"],radius_m:150,
      items:[],created_at:"2026-11-06T01:00:00Z",updated_at:"2026-11-06T01:00:00Z"};
  }});
  await rig.api.update(config({incidentId}));
  assert.equal(rig.calls.filter(call=>!call.method).length,1);
  assert.deepEqual(records,[missed("request-open","expired",null)]);
});

test("접수 전에 중단한 회차는 늦은 응답으로 번호만 받아 중단 시각을 보고한다",async t=>{
  const ack=deferred(),{timing,records,at}=timingRig();
  const rig=fixture(t,{timing,handler:async(path,opts,respond)=>{
    if(opts.method==="POST")await ack.promise;
    return respond(path,opts);
  }});
  const opening=rig.api.update(config());
  at(100);await rig.api.hold();assert.equal(records.length,0);
  at(5000);ack.resolve();await opening;await flush();
  assert.deepEqual(records,[missed("request-1","cancelled",100)]);
});

test("종료 결과 패널을 그리지 못하면 failed를 한 번 보고하고 다음 회차를 계속한다",async t=>{
  const {timing,records,at}=timingRig();
  const rig=fixture(t,{timing,onState:state=>{
    if(state.requestId==="request-1" && state.status==="completed")throw new Error("패널 갱신 실패");
  }});
  await rig.api.update(config());
  Object.assign(rig.latest(),{status:"completed",version:2,items:[success()]});
  at(2000);await rig.advance(2000);
  assert.deepEqual(records,[missed("request-1","failed",2000)]);
  at(15000);await rig.advance(13000);
  Object.assign(rig.latest(),{status:"completed",version:2,items:[success()]});
  at(16000);await rig.advance(2000);
  assert.deepEqual(records[1],shown("request-2",1000,1000,null));
  assert.equal(records.length,2);
});

test("종료 결과 목록 갱신이 실패하면 즉시 failed를 기록하고 수동 재시도로 보고를 중복하지 않는다",async t=>{
  const {timing,records,at}=timingRig();
  let failItems=true;
  const rig=fixture(t,{timing,onRound:resource=>{
    if(resource.status==="completed" && failItems)throw new Error("결과 목록 갱신 실패");
  }});
  await rig.api.update(config());
  Object.assign(rig.latest(),{status:"completed",version:2,items:[success()]});
  at(2000);await rig.advance(2000);
  assert.equal(rig.api.getState().status,"error");
  assert.deepEqual(records,[missed("request-1","failed",2000)]);
  failItems=false;await rig.api.retry();
  assert.equal(rig.api.getState().status,"completed");
  assert.equal(rig.calls.filter(call=>call.method==="POST").length,1);
  assert.equal(records.length,1);
});

test("공유 신고의 이번 회차 경로만 표시 시간을 확정하며 앞선 경로 그리기는 무시한다",async t=>{
  const {timing,records,at}=timingRig(),route=deferred(),calls=[];
  const rig=fixture(t,{timing,refreshRoundRoute:(round,{signal})=>{
    calls.push([round.capture_request_id,round.version,signal]);return route.promise;
  }});
  await rig.api.update(config({incidentId:uid(230)}));
  const resource=rig.latest();Object.assign(resource,{status:"completed",version:2,items:[success()]});
  at(4800);await rig.advance(2000);
  assert.deepEqual(calls.map(([id,version])=>[id,version]),[["request-1",2]]);
  assert.equal(calls[0][2].aborted,false);
  at(4900);timing.routeShown();assert.equal(records.length,0,"이전 확정 도로를 그린 알림으로 끝내지 않는다");
  at(6100);route.resolve();await flush();
  assert.deepEqual(records,[shown("request-1",6100,4800,6100)]);
});

test("경로 응답 지연·실패가 다음 회차를 막지 않고 늦은 응답이 미표시 사유를 덮어쓰지 않는다",async t=>{
  for(const outcome of ["cancelled","superseded","failed"]){
    const {timing,records,at}=timingRig(),route=deferred();
    let signal;
    const rig=fixture(t,{timing,refreshRoundRoute:(_round,options)=>{signal=options.signal;return route.promise;}});
    await rig.api.update(config({incidentId:uid(230)}));
    Object.assign(rig.latest(),{status:"completed",version:2,items:[success()]});
    at(2000);await rig.advance(2000);
    assert.equal(records.length,0);
    at(15000);
    if(outcome==="cancelled")await rig.api.hold();
    if(outcome==="superseded")await rig.advance(13000);
    if(outcome==="failed"){route.reject(new Error("확정 도로 조회 실패"));await flush();}
    else{assert.ok(signal.aborted);route.resolve();await flush();}
    assert.deepEqual(records,[missed("request-1",outcome,15000,2000)]);
    if(outcome!=="cancelled"){
      if(outcome==="failed")await rig.advance(13000);
      assert.equal(rig.api.getState().requestId,"request-2");
    }
  }
});

test("계측 오류는 촬영을 멈추지 않는다",async t=>{
  const fail=()=>{throw new Error("계측 실패");};
  const rig=fixture(t,{timing:{start:fail,accepted:fail,drop:fail,resultsShown:fail,abandoned:fail}});
  await rig.api.update(config());
  Object.assign(rig.latest(),{status:"completed",version:2,items:[success()]});await rig.advance(2000);
  assert.equal(rig.api.getState().status,"completed");
  await rig.api.stop();
});
