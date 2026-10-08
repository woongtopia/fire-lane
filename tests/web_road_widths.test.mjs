/* API 결과와 실제 경로 팝업 연결을 검사한다. 폭은 합성 계약 표본이다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
import vm from "node:vm";
import {createRoadWidths, roadWidthTooltipHTML, roadWidths, stopRoadWidthsOnPageHide} from "../web/js/demo/road-widths.js";

const snapshot = (roads = [], running = false) => ({schema:"firelane.road-widths.v2", running, roads});
const observation = (extra = {}) => {
  const width = typeof extra.width_m === "number" ? extra.width_m : 2.68;
  const ratio = width/4.7;
  return {photo_id:"photo-4777",label:"동계천로 방향",status:"estimated",
    captured_at:"2026-09-23",width_m:width,reference_width_m:4.7,ratio,
    method:"connected-road-minimum-v1",measurement_kind:"image_roi_minimum",
    selection_policy:"widest_complete_corridor",source:{sha256:"a".repeat(64),width:200,height:1000},
    scan:{mask_y_start:10,mask_y_end:90,rows_checked:81,
      roi_points:[{x:0,y:100},{x:200,y:100},{x:200,y:900},{x:0,y:900}]},
    bottleneck:{kind:"row",mask_y:60,mask_y_other:null,reference_line:[{x:0,y:600},{x:200,y:600}],
      free_line:[{x:20,y:600},{x:20+200*ratio,y:600}],total_px:200,free_px:200*ratio,ratio},
    diagnostics:{branch_rows:0,dead_end_runs:0,far_endpoint_count:1,multiple_complete_paths:false},
    mapping_status:"candidate",human_confirmed:false,...extra};
};
const road = (extra = {}) => ({road_id:"road-43", status:"ready", observations:[observation()], ...extra});
const response = value => ({ok:true, status:200, json:async () => value});
function clock(){
  let now = 0, serial = 0;
  const timers = new Map();
  return {now:() => now, timers,
    schedule(callback, delay){ const id = ++serial; timers.set(id, {callback, delay}); return id; },
    cancel(id){ timers.delete(id); },
    async tick(delay){
      const entry = [...timers].find(([, timer]) => timer.delay === delay);
      assert.ok(entry, `Expected ${delay} ms timer`);
      timers.delete(entry[0]); now += delay; await entry[1].callback();
    },
  };
}
const view = value => ({get:() => ({connection:"online", pollExpired:false, road:value})});

test("진입 한 번에 GET → 필요할 때 POST → 진행 조회, hover 재분석 없이 완료한다", async () => {
  const timer = clock(), calls = [], notices = [];
  const values = [snapshot([road({status:"pending"})]), snapshot([road({status:"analyzing"})],true), snapshot([road()])];
  const store = createRoadWidths({...timer, fetchImpl:async (url,options) => {
    calls.push({url,options}); return response(values.shift());
  }});
  store.subscribe(() => notices.push(store.get("road-43").connection));
  await store.start();
  assert.deepEqual(calls.map(call => [call.url,call.options.method]),
    [["/api/road-widths","GET"],["/api/road-widths/analyze","POST"]]);
  assert.equal(calls[1].options.body,"{}");
  assert.equal(calls[1].options.headers["Content-Type"],"application/json");
  for(const {options} of calls){
    assert.equal(options.mode,"same-origin"); assert.equal(options.credentials,"same-origin");
  }
  for(let i=0;i<5;i++) roadWidthTooltipHTML("road-43",store);
  await store.start(); assert.equal(calls.length,2);
  await timer.tick(1000);
  assert.equal(calls.length,3); assert.equal(store.get("road-43").running,false);
  assert.equal(timer.timers.size,0); assert.equal(notices.length,4);
  assert.match(roadWidthTooltipHTML("road-43",store),/2\.68 m/);
  store.stop();
});

test("완료했거나 실행 중인 서버에는 중복 POST를 보내지 않는다", async () => {
  for(const running of [false,true]){
    const timer = clock(), methods = [];
    const store = createRoadWidths({...timer,fetchImpl:async (_url,options) => {
      methods.push(options.method); return response(snapshot([road()],running));
    }});
    await store.start(); assert.deepEqual(methods,["GET"]);
    store.stop(); assert.equal(timer.timers.size,0);
  }
});

test("정적 서버 404와 잘못된 계약은 0 m가 아닌 서버 미연결로 표시한다", async () => {
  for(const value of [{ok:false,status:404},response({schema:"other",roads:[]}),response({schema:"firelane.road-widths.v2",roads:[]}),response({...snapshot(),error:"manifest_invalid"})]){
    const store = createRoadWidths({fetchImpl:async () => value});
    await store.start();
    const html = roadWidthTooltipHTML("road-43",store);
    assert.match(html,/서버 미연결/); assert.doesNotMatch(html,/0\.00 m/);
    store.stop();
  }
});

test("poll은 제한 시간 후 멈추고 분석 지연을 표시한다", async () => {
  const timer = clock();
  const store = createRoadWidths({...timer,maxPollMs:1000,fetchImpl:async () => response(snapshot([
    road({status:"analyzing",observations:[observation({status:"analyzing",width_m:null})]})],true))});
  await store.start(); await timer.tick(1000);
  assert.equal(timer.timers.size,0); assert.equal(store.get("road-43").pollExpired,true);
  assert.match(roadWidthTooltipHTML("road-43",store),/분석 지연/); store.stop();
});

test("중지하면 진행 요청을 취소하고 늦은 응답을 반영하지 않는다", async () => {
  const timer = clock(); let complete, signal, notices=0;
  const store = createRoadWidths({...timer,fetchImpl:async (_url,options) => {
    signal=options.signal; return new Promise(resolve => {complete=resolve;});
  }});
  store.subscribe(() => notices++);
  const pending=store.start(); store.stop(); assert.equal(signal.aborted,true);
  complete(response(snapshot([road()]))); await pending;
  assert.equal(store.get("road-43").road,null); assert.equal(notices,1); assert.equal(timer.timers.size,0);
});

test("응답 없는 요청을 timeout으로 중단한다", async () => {
  const timer=clock();
  const store=createRoadWidths({...timer,requestTimeoutMs:50,fetchImpl:async (_url,options) =>
    new Promise((_resolve,reject) => options.signal.addEventListener("abort",() => reject(new Error("aborted"))))});
  const pending=store.start(); await timer.tick(50); await pending;
  assert.equal(store.get("road-43").connection,"unavailable"); assert.equal(timer.timers.size,0); store.stop();
});

test("서로 다른 촬영 방향은 각각 표시하며 도로 전체 최소 폭으로 합치지 않는다", () => {
  const html=roadWidthTooltipHTML("road-43",view(road({observations:[observation(),
    observation({photo_id:"photo-4780",label:"반대 방향",width_m:2.73})]})));
  for(const pattern of [/동계천로 방향/,/반대 방향/,/2\.68 m/,/2\.73 m/,/2026-09-23 촬영/,/사진 분석 영역 안/,/미확인/,/도로 연결 후보/])
    assert.match(html,pattern);
  assert.match(html,/최소 통행 폭\(추정\)/);
  assert.doesNotMatch(html,/전체 도로 최소|통행 가능|통행 불가/);
});

test("결측·음수·NaN·문자열과 실패·미등록 도로를 구분한다", () => {
  for(const width_m of [null,undefined,0,-1,NaN,Infinity,"2.68",5]){
    const html=roadWidthTooltipHTML("road-43",view(road({observations:[observation({width_m})]})));
    assert.match(html,/산출 불가|근거 불일치/); assert.doesNotMatch(html,/2\.68 m|NaN|Infinity|-1\.00 m/);
  }
  assert.match(roadWidthTooltipHTML("missing",view(null)),/연결 사진 없음 · 미분석/);
  assert.match(roadWidthTooltipHTML("road-43",view(road({observations:[observation({status:"failed",reason:"모델 확인 필요",width_m:null})]}))),/분석 실패.*모델 확인 필요/s);
});

test("사진명·사유의 HTML은 실행되지 않으며 촬영일을 만들어 넣지 않는다", () => {
  const html=roadWidthTooltipHTML("road-43",view(road({observations:[observation({
    label:'<img src=x onerror="bad()">',status:"failed",captured_at:null,reason:"<script>bad()</script>",
  })]})));
  assert.doesNotMatch(html,/<img|<script/);
  assert.match(html,/&lt;img/); assert.match(html,/&lt;script/); assert.match(html,/촬영일 미확인/);
});

test("실제 hover는 결과만 덧붙이고 열린 동안 갱신하며 떠난 뒤 다시 열지 않는다", async t => {
  const {JSDOM}=createRequire(import.meta.url)("jsdom");
  const dom=new JSDOM('<!doctype html><body><div id="tip"></div></body>');
  globalThis.document=dom.window.document; globalThis.innerWidth=1200; globalThis.innerHeight=800;
  globalThis.CONFIG=vm.runInNewContext(readFileSync(new URL("../web/config.js",import.meta.url),"utf8")+"\nCONFIG;");
  globalThis.location={origin:"http://localhost:8000"};
  const {S}=await import("../web/js/state.js");
  const {initComparison,clearComparison}=await import("../web/js/demo/route-comparison.js");
  const events=new Map(), sources=new Map();
  let mapBounds={left:0,top:0};
  S.map={on:(event,layer,callback) => events.set(callback ? `${event}:${layer}` : event,callback || layer),
    off:event => events.delete(event),addSource:(id,value) => sources.set(id,{...value,setData(data){this.data=data;}}),
    addLayer(){},getLayer:() => null,getSource:id => sources.get(id),setLayoutProperty(){},
    getContainer:() => ({getBoundingClientRect:() => mapBounds})};
  const oldGet=roadWidths.get,oldSubscribe=roadWidths.subscribe;
  const internalRoadId="DM-193292-283547-YR44";
  let update,unsubscriptions=0,current=observation({status:"analyzing",width_m:null});
  roadWidths.get=roadId => {
    assert.equal(roadId,internalRoadId);
    return {connection:"online",road:road({road_id:internalRoadId,observations:[current]})};
  };
  roadWidths.subscribe=callback => {update=callback;return () => {unsubscriptions++;};};
  t.after(() => {roadWidths.get=oldGet;roadWidths.subscribe=oldSubscribe;dom.window.close();});
  initComparison();
  const properties={seg_uid:internalRoadId,road_name:"장동로43번길",width_min_m:3.56,demo_verdict:"blocked",
    demo_required_width_m:3,demo_margin_m:0.56,demo_reason:"서쪽 차단 가정"};
  const before=JSON.stringify(properties),tip=document.getElementById("tip");
  Object.defineProperty(tip,"offsetWidth",{get:() => 310});
  Object.defineProperty(tip,"offsetHeight",{get:() => current.width_m === 2.73 ? 350 : 280});
  const event={features:[{properties}],point:{x:1100,y:790}};
  events.get("mousemove:compare-verdicts-line")(event);
  assert.match(tip.textContent,/도면 도로 폭.*3\.56 m.*차량 통과선.*잔여 여유/s);
  assert.match(tip.textContent,/최소 통행 폭\(추정\).*분석 중/s);
  assert.equal(tip.style.left,"882px"); assert.equal(tip.style.top,"512px");
  current=observation();update();assert.match(tip.textContent,/2\.68 m/);
  assert.match(tip.textContent,/장동로43번길/);
  assert.equal(tip.textContent.includes(internalRoadId),false);
  assert.equal(tip.innerHTML.includes(internalRoadId),false);
  assert.equal(JSON.stringify(properties),before);
  events.get("mouseleave:compare-verdicts-line")();const previous=tip.innerHTML;
  current=observation({width_m:2.73});update();assert.equal(tip.style.display,"none");assert.equal(tip.innerHTML,previous);
  events.get("mousemove:demo-overview-line")(event);assert.match(tip.textContent,/2\.73 m/);assert.equal(tip.style.top,"442px");
  // 모바일 레이아웃: 지도는 위쪽 패널 아래에 있지만 팝업은 body 직속이다.
  globalThis.innerWidth=760;globalThis.innerHeight=900;
  mapBounds={left:20,top:415.46875};
  events.get("mousemove:compare-verdicts-line")({...event,point:{x:30,y:10}});
  assert.equal(tip.style.left,"64px");assert.ok(Math.abs(parseFloat(tip.style.top)-439.46875)<0.001);
  events.get("mousemove:compare-verdicts-line")({...event,point:{x:700,y:450}});
  assert.equal(tip.style.left,"442px");assert.equal(tip.style.top,"542px");
  clearComparison();update();assert.equal(tip.style.display,"none");
  events.get("remove")();assert.equal(unsubscriptions,1);
});


test("새 진입의 실패 결과는 한 번 재시도하고 polling 중 실패에는 자동 반복하지 않는다", async () => {
  const timer=clock(), methods=[];
  const failed=snapshot([road({status:"failed",observations:[observation({status:"failed",width_m:null})]})]);
  const values=[failed,snapshot([road({status:"analyzing"})],true),failed];
  const store=createRoadWidths({...timer,fetchImpl:async (_url,options) => {
    methods.push(options.method);return response(values.shift());
  }});
  await store.start();await timer.tick(1000);await store.start();
  assert.deepEqual(methods,["GET","POST","GET"]);
  assert.match(roadWidthTooltipHTML("road-43",store),/분석 실패/);
  assert.equal(timer.timers.size,0);store.stop();
});

test("뒤로 가기 캐시는 구독을 보존하고 실제 페이지 종료에서만 중단한다", () => {
  let stopped=0;
  const store={stop(){stopped++;}};
  stopRoadWidthsOnPageHide({persisted:true},store);assert.equal(stopped,0);
  stopRoadWidthsOnPageHide({persisted:false},store);assert.equal(stopped,1);
});


test("대표선 v1 응답은 최소 통행 폭으로 재사용하지 않는다", async () => {
  const store=createRoadWidths({fetchImpl:async () => response({schema:"firelane.road-widths.v1",running:false,
    roads:[road({observations:[observation({method:"connected-road-draft-v1",width_m:3.56})]})]})});
  await store.start();
  const html=roadWidthTooltipHTML("road-43",store);
  assert.match(html,/서버 미연결/);assert.doesNotMatch(html,/3\.56 m/);store.stop();
  for(const extra of [{method:"connected-road-draft-v1"},{measurement_kind:"representative_line"},
    {selection_policy:"representative"},{bottleneck:null},{scan:null},{source:null}]){
    const rejected=roadWidthTooltipHTML("road-43",view(road({observations:[observation(extra)]})));
    assert.match(rejected,/근거 불일치 · 재분석 필요/);assert.doesNotMatch(rejected,/2\.68 m|최소 위치:/);
  }
});

test("최소 지점과 분석 영역을 원본 사진의 높이 비율로 표시한다", () => {
  const sample=observation();
  sample.diagnostics.multiple_complete_paths=true;
  let html=roadWidthTooltipHTML("road-43",view(road({observations:[sample]})));
  assert.match(html,/최소 위치: 위에서 60%/);assert.match(html,/분석 범위: 사진 위 10~90%/);
  assert.match(html,/분기 우회 후보 · 차량 통행 미검증/);
  const resize={...sample,source:{...sample.source,width:400,height:2000},
    scan:{...sample.scan,roi_points:sample.scan.roi_points.map(p => ({x:p.x*2,y:p.y*2}))},
    bottleneck:{...sample.bottleneck,kind:"row_overlap",mask_y_other:61,
      total_px:sample.bottleneck.total_px*2,free_px:sample.bottleneck.free_px*2,
      free_line:sample.bottleneck.free_line.map(p => ({x:p.x*2,y:p.y*2})),
      reference_line:sample.bottleneck.reference_line.map(p => ({x:p.x*2,y:p.y*2}))}};
  html=roadWidthTooltipHTML("road-43",view(road({observations:[resize]})));
  assert.match(html,/2\.68 m/);assert.match(html,/최소 위치: 위에서 60%/);
});

test("사진 크기와 좌표 범위·최소값 근거가 잘못되면 수치를 숨긴다", () => {
  const mutations=[
    v => {v.source.height=0;},v => {v.source.width=Infinity;},v => {v.source.height="1000";},
    v => {v.source.width=100000001;},v => {v.bottleneck.free_line[0].x=-1;},
    v => {v.bottleneck.free_line[1].y=1001;},v => {v.bottleneck.reference_line[0].x=201;},
    v => {v.scan.roi_points[0].y=NaN;},v => {v.scan.roi_points.pop();},
    v => {v.bottleneck.free_line=[{x:20,y:50},{x:40,y:50}];},
    v => {v.bottleneck.free_line=[{x:20,y:600},{x:20,y:600}];},
    v => {v.bottleneck.ratio=0.9;},v => {v.ratio=0.9;},
    v => {v.scan.rows_checked=0;},v => {v.bottleneck.mask_y=91;},
    v => {v.reference_width_m=null;},v => {v.diagnostics=null;},
  ];
  for(const mutate of mutations){
    const sample=observation();mutate(sample);
    const html=roadWidthTooltipHTML("road-43",view(road({observations:[sample]})));
    assert.match(html,/근거 불일치 · 재분석 필요/);assert.doesNotMatch(html,/2\.68 m|최소 위치:|분석 범위:/);
  }
});


test("빠진 행·범위 밖 행·인접하지 않은 겹침 근거는 최소 폭으로 표시하지 않는다", () => {
  const mutations=[
    v => {v.scan.rows_checked--;},v => {v.scan.rows_checked++;},
    v => {v.scan.rows_checked=80.5;},v => {v.scan.mask_y_start=10.5;},
    v => {v.scan.mask_y_start=-1;v.scan.rows_checked=92;},
    v => {v.scan.mask_y_end=1024;v.scan.rows_checked=1015;},
    v => {v.scan.mask_y_start=60;v.scan.mask_y_end=60;v.scan.rows_checked=1;},
    v => {v.scan.mask_y_start=91;v.scan.rows_checked=0;},
    v => {v.bottleneck.mask_y=9;},v => {v.bottleneck.mask_y=90.5;},
    v => {v.bottleneck.kind="row_overlap";v.bottleneck.mask_y_other=60;},
    v => {v.bottleneck.kind="row_overlap";v.bottleneck.mask_y_other=62;},
    v => {v.bottleneck.kind="row_overlap";v.bottleneck.mask_y_other=60.5;},
    v => {v.bottleneck.kind="row_overlap";v.bottleneck.mask_y_other=9;},
  ];
  for(const mutate of mutations){
    const sample=observation();mutate(sample);
    const html=roadWidthTooltipHTML("road-43",view(road({observations:[sample]})));
    assert.match(html,/근거 불일치 · 재분석 필요/);assert.doesNotMatch(html,/2\.68 m|최소 위치:|분석 범위:/);
  }
  for(const other of [59,61]){
    const sample=observation();sample.bottleneck.kind="row_overlap";sample.bottleneck.mask_y_other=other;
    assert.match(roadWidthTooltipHTML("road-43",view(road({observations:[sample]}))),/2\.68 m/);
  }
});

test("기준선·선택 구간·픽셀 길이가 ROI 단면과 일치하지 않으면 수치를 숨긴다", () => {
  const mutations=[
    v => {v.scan.roi_points[1].y=110;},v => {v.scan.roi_points[3].y=880;},
    v => {v.scan.roi_points.reverse();},v => {v.bottleneck.free_line[1].y++;},
    v => {v.bottleneck.reference_line[1].y++;},
    v => {v.bottleneck.free_line[1].x++;},v => {v.bottleneck.reference_line[1].x--;},
    v => {v.bottleneck.total_px/=2;v.bottleneck.free_px/=2;},
    v => {v.scan.roi_points[0].x=10;v.scan.roi_points[3].x=10;},
    v => {v.bottleneck.free_line=[{x:90,y:600},{x:90+v.bottleneck.free_px,y:600}];},
  ];
  for(const mutate of mutations){
    const sample=observation();mutate(sample);
    const html=roadWidthTooltipHTML("road-43",view(road({observations:[sample]})));
    assert.match(html,/근거 불일치 · 재분석 필요/);assert.doesNotMatch(html,/2\.68 m|최소 위치:|분석 범위:/);
  }
});


test("경로용 상태 조회는 완료 후에도 단절·입력 무효화를 감지하고 재추론하지 않는다", async () => {
  const timer=clock(), calls=[];
  const values=[response(snapshot([road()])),new Error("offline"),
    response(snapshot([road({status:"pending",observations:[observation({status:"pending",width_m:null})]})]))];
  const store=createRoadWidths({...timer,idlePollMs:15000,fetchImpl:async (_url,options)=>{
    calls.push(options.method);
    const value=values.shift();
    if(value instanceof Error) throw value;
    return value;
  }});
  await store.start();
  assert.equal(store.get("road-43").connection,"online");
  await timer.tick(15000);
  assert.equal(store.get("road-43").connection,"unavailable");
  assert.match(roadWidthTooltipHTML("road-43",store),/서버 미연결/);
  await timer.tick(15000);
  assert.equal(store.get("road-43").connection,"online");
  assert.equal(store.get("road-43").road.observations[0].width_m,null);
  assert.match(roadWidthTooltipHTML("road-43",store),/분석 대기/);
  assert.deepEqual(calls,["GET","GET","GET"]);
  store.stop();assert.equal(timer.timers.size,0);
});

test("최초 서버 단절 후 저빈도 상태 조회가 복구되며 종료 후에는 조회하지 않는다", async () => {
  const timer=clock();let calls=0;
  const store=createRoadWidths({...timer,idlePollMs:15000,fetchImpl:async ()=>{
    if(++calls===1) throw new Error("offline");
    return response(snapshot([road()]));
  }});
  await store.start();assert.equal(store.get("road-43").connection,"unavailable");
  await timer.tick(15000);assert.equal(store.get("road-43").connection,"online");
  store.stop();assert.equal(timer.timers.size,0);assert.equal(calls,2);
});


const recordedSnapshot = () => ({...snapshot([road({observations:[observation({road_id:"road-43"})]})]),
  snapshot:{kind:"recorded_demo",captured_at:"2026-09-29T04:25:00.000Z"}});

test("API 404 정적 배포는 저장 결과를 읽고 분석 POST·지속 조회를 하지 않는다", async () => {
  const timer=clock(), calls=[];
  const saved=recordedSnapshot();
  // 실패한 사진도 저장 시점의 결과로 유지하며 재분석하지 않는다.
  saved.roads[0].observations.push(observation({road_id:"road-43",photo_id:"photo-4780",status:"failed",width_m:null}));
  const store=createRoadWidths({...timer,idlePollMs:15000,snapshotUrl:"./demo-road-widths.json",
    fetchImpl:async (url,options) => {
      calls.push([url,options.method]);
      return calls.length === 1 ? {ok:false,status:404} : response(saved);
    }});
  await store.start();await store.start();
  assert.deepEqual(calls,[["/api/road-widths","GET"],["./demo-road-widths.json","GET"]]);
  assert.equal(store.get("road-43").connection,"online");
  assert.equal(store.get("road-43").source,"snapshot");
  assert.equal(store.get("road-43").snapshotCapturedAt,saved.snapshot.captured_at);
  assert.equal(store.get("road-43").road.observations.length,2);
  assert.equal(timer.timers.size,0);store.stop();
});

test("정상 API는 저장 결과를 요청하지 않고 실시간 출처를 유지한다", async () => {
  const timer=clock(),calls=[];
  const store=createRoadWidths({...timer,snapshotUrl:"./demo-road-widths.json",fetchImpl:async url => {
    calls.push(url);return response(snapshot([road()]));
  }});
  await store.start();assert.deepEqual(calls,["/api/road-widths"]);
  assert.equal(store.get("road-43").source,"live");assert.equal(store.get("road-43").snapshotCapturedAt,null);
  store.stop();
});

test("서버 오류·네트워크 실패·계약 오류는 저장 결과로 대체하지 않는다", async () => {
  for(const result of [{ok:false,status:500},{ok:false,status:403},new Error("offline"),response({schema:"other"})]){
    const timer=clock(),calls=[];
    const store=createRoadWidths({...timer,snapshotUrl:"./demo-road-widths.json",fetchImpl:async url => {
      calls.push(url);if(result instanceof Error) throw result;return result;
    }});
    await store.start();assert.deepEqual(calls,["/api/road-widths"]);
    assert.equal(store.get("road-43").connection,"unavailable");assert.equal(timer.timers.size,0);store.stop();
  }
});

test("API 시간 초과에는 저장 결과를 요청하지 않는다", async () => {
  const timer=clock(),calls=[];
  const store=createRoadWidths({...timer,requestTimeoutMs:50,snapshotUrl:"./demo-road-widths.json",
    fetchImpl:async (url,options) => {
      calls.push(url);return new Promise((_resolve,reject) => options.signal.addEventListener("abort",() => reject(new Error("aborted"))));
    }});
  const pending=store.start();await timer.tick(50);await pending;
  assert.deepEqual(calls,["/api/road-widths"]);assert.equal(store.get("road-43").connection,"unavailable");store.stop();
});

test("저장 결과가 없거나 메타·내용이 손상되면 통행 폭을 사용하지 않는다", async () => {
  const mutations=[
    value => {delete value.snapshot;},value => {value.snapshot.kind="live";},
    value => {value.snapshot.captured_at="yesterday";},value => {value.snapshot.captured_at="2026-09-29";},
    value => {value.schema="firelane.road-widths.v1";},value => {value.running=true;},
    value => {value.roads=[];},value => {value.roads.push(value.roads[0]);},
    value => {value.roads[0].observations=[];},value => {value.roads[0].observations[0].road_id="another";},
    value => {value.roads[0].observations[0].status="pending";},
    value => {delete value.roads[0].observations[0].width_m;},
    value => {value.roads[0].observations.push(value.roads[0].observations[0]);},
  ];
  for(const result of [{ok:false,status:404},...mutations.map(mutate => {
    const saved=recordedSnapshot();mutate(saved);return response(saved);
  })]){
    const timer=clock();let calls=0;
    const store=createRoadWidths({...timer,snapshotUrl:"./demo-road-widths.json",fetchImpl:async () =>
      ++calls === 1 ? {ok:false,status:404} : result});
    await store.start();assert.equal(calls,2);assert.equal(store.get("road-43").connection,"unavailable");
    assert.equal(store.get("road-43").road,null);assert.equal(store.get("road-43").source,"live");
    assert.equal(store.get("road-43").snapshotCapturedAt,null);store.stop();
  }
});

test("실시간 조회 도중 404는 저장 결과로 바꾸지 않는다", async () => {
  const timer=clock(),calls=[];
  const store=createRoadWidths({...timer,idlePollMs:15000,snapshotUrl:"./demo-road-widths.json",fetchImpl:async url => {
    calls.push(url);return calls.length === 1 ? response(snapshot([road()])) : {ok:false,status:404};
  }});
  await store.start();await timer.tick(15000);
  assert.deepEqual(calls,["/api/road-widths","/api/road-widths"]);
  assert.equal(store.get("road-43").connection,"unavailable");assert.equal(store.get("road-43").source,"live");store.stop();
});
